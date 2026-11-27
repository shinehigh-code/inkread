"""书库：元数据、阅读进度、书签、封面缓存。"""
from __future__ import annotations

import atexit
import hashlib
import json
import shutil
import threading
import time
from pathlib import Path

from .config import classify, data_dir
from .handlers import BookError, Registry


def book_id(path: str) -> str:
    return hashlib.sha1(str(Path(path).resolve()).encode("utf-8")).hexdigest()[:12]


def _fresh_progress() -> dict:
    return {"chapter": 0, "page": 0, "scroll": 0.0, "pct": 0.0, "ts": 0.0}


class Library:
    def __init__(self):
        self.file = data_dir() / "library.json"
        self.session_file = data_dir() / "session.json"
        self.data = self._load()
        self.registry = Registry(cap=10)
        # 隐私阅读书籍只存在于当前进程内存中，不写入 library.json。
        self.private: dict[str, dict] = {}
        # 进度是高频写入：只标脏，由后台线程定时 / 退出时统一落盘，
        # 避免滚动阅读时反复全量序列化整个书库。
        self._lock = threading.RLock()
        self._dirty = False
        self._stop = threading.Event()
        self._flusher = threading.Thread(target=self._flush_loop, name="inkread-flush", daemon=True)
        self._flusher.start()
        atexit.register(self.flush)
        self._restore_session()

    # ---------------- 持久化
    def _load(self) -> dict:
        if self.file.exists():
            try:
                d = json.loads(self.file.read_text("utf-8"))
                if isinstance(d, dict) and isinstance(d.get("books"), dict):
                    return d
            except Exception:
                pass
        return {"books": {}, "order": []}

    def _write(self):
        tmp = self.file.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False), "utf-8")
        tmp.replace(self.file)

    def save(self):
        """立即落盘：增删书、书签、无痕切换等低频操作用。"""
        with self._lock:
            self._write()
            self._dirty = False

    def mark_dirty(self):
        with self._lock:
            self._dirty = True

    def flush(self):
        """把累积的进度一次性写出；没有改动时什么都不做。"""
        with self._lock:
            if not self._dirty:
                return
            try:
                self._write()
                self._dirty = False
            except OSError:
                pass  # 后台线程/退出钩子里的写失败保留脏标记，下次再试

    def _flush_loop(self):
        while not self._stop.wait(2.0):
            try:
                self.flush()
            except Exception:
                pass

    # ---------------- 无痕会话恢复
    def _read_session(self) -> dict:
        try:
            d = json.loads(self.session_file.read_text("utf-8"))
            if isinstance(d, dict) and isinstance(d.get("pending"), dict):
                return d
        except Exception:
            pass
        return {"pending": {}}

    def _write_session(self, session: dict):
        try:
            tmp = self.session_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(session, ensure_ascii=False), "utf-8")
            tmp.replace(self.session_file)
        except Exception:
            pass

    def _restore_session(self):
        """上次进程在无痕状态被强杀时，把临时移出书架的书重新入库。

        只恢复原本就在书架里的书，进度保持空白；侧栏直接打开的临时文件不在此列。
        """
        session = self._read_session()
        pending = session.get("pending") or {}
        if not pending:
            return
        paths = [str(p) for p in pending.values() if p]
        if paths:
            try:
                self.add(paths)
            except Exception:
                pass
        self._write_session({"pending": {}})

    def _remember_hidden(self, bid: str, path: str | None):
        if not path:
            return
        session = self._read_session()
        session.setdefault("pending", {})[bid] = path
        self._write_session(session)

    def _forget_hidden(self, bid: str):
        session = self._read_session()
        if session.get("pending", {}).pop(bid, None) is not None:
            self._write_session(session)

    # ---------------- 增删
    def add(self, paths: list[str]) -> dict:
        added, errors = [], []
        for p in paths:
            try:
                meta = self._scan(p)
                bid = meta["id"]
                old = self.data["books"].get(bid)
                if old:
                    old.update({k: v for k, v in meta.items() if k not in ("progress", "bookmarks")})
                    meta = old
                else:
                    self.data["books"][bid] = meta
                    self.data["order"].insert(0, bid)
                added.append(meta)
            except BookError as e:
                errors.append({"path": p, "error": str(e)})
            except Exception as e:
                errors.append({"path": p, "error": f"无法读取：{e}"})
        if added:
            self.save()
        return {"added": added, "errors": errors}

    def open_private(self, paths: list[str]) -> dict:
        """临时打开文件：只保存在内存，不进入书架，也不写进度或书签。"""
        added, errors = [], []
        for raw in paths[:1]:
            try:
                resolved = str(Path(raw).resolve())
                token = f"private:{resolved}:{time.time_ns()}"
                bid = hashlib.sha1(token.encode("utf-8")).hexdigest()[:12]
                meta = self._scan(raw, bid=bid, private=True, make_cover=False)
                self.private[bid] = meta
                added.append(meta)
            except BookError as e:
                errors.append({"path": raw, "error": str(e)})
            except Exception as e:
                errors.append({"path": raw, "error": f"无法读取：{e}"})
        return {"added": added, "errors": errors}

    def close_private(self, bid: str) -> bool:
        if bid not in self.private:
            return False
        self.registry.drop(bid)
        self.private.pop(bid, None)
        return True

    def set_private(self, bid: str, enabled: bool) -> dict | None:
        """在阅读界面里随时切换无痕模式，保持同一个书籍 id，不中断当前阅读。

        开启：从书架移除，抹掉磁盘上的进度/书签/封面/EPUB 解析缓存，只留内存中的临时句柄。
        原本在书架里的书会记进 session.json，进程被强杀后下次启动自动恢复，不会永久消失。
        关闭：把临时句柄放回书架，恢复正常的进度与书签保存。
        """
        if enabled:
            meta = self.data["books"].get(bid)
            if not meta:
                return None
            self.registry.drop(bid)
            self._purge_cache(bid, meta.get("kind"))
            self._remember_hidden(bid, meta.get("path"))
            clean = dict(meta)
            clean["private"] = True
            clean["progress"] = _fresh_progress()
            clean["bookmarks"] = []
            clean["last_read"] = 0.0
            clean["has_cover"] = False
            clean["cover_type"] = ""
            self.private[bid] = clean
            del self.data["books"][bid]
            if bid in self.data["order"]:
                self.data["order"].remove(bid)
            self.save()
            return clean

        meta = self.private.get(bid)
        if not meta:
            return None
        # private 句柄关闭时会清掉自己的临时解析目录
        self.registry.drop(bid)
        self._forget_hidden(bid)
        clean = dict(meta)
        clean["private"] = False
        clean["progress"] = _fresh_progress()
        clean["bookmarks"] = []
        self.private.pop(bid, None)
        self.data["books"][bid] = clean
        self.data["order"].insert(0, bid)
        self.save()
        return clean

    def _purge_cache(self, bid: str, kind: str | None):
        covers = data_dir() / "cache" / "covers"
        for ext in (".bin", ".png"):
            f = covers / f"{bid}{ext}"
            if f.exists():
                try:
                    f.unlink()
                except OSError:
                    pass
        if kind == "epub":
            shutil.rmtree(data_dir() / "cache" / f"epub_{bid}", ignore_errors=True)

    def _scan(self, path: str, *, bid: str | None = None, private: bool = False, make_cover: bool = True) -> dict:
        p = Path(path)
        kind = classify(str(p))
        if kind is None:
            raise BookError("不支持的文件类型")
        if not p.exists():
            raise BookError("文件不存在")
        meta = {
            "id": bid or book_id(str(p)),
            "path": str(p.resolve()),
            "kind": kind,
            "fmt": p.suffix.lower().lstrip(".") if p.is_file() else "dir",
            "title": p.stem,
            "author": "",
            "size": p.stat().st_size if p.is_file() else 0,
            "added_at": time.time(),
            "last_read": 0.0,
            "progress": _fresh_progress(),
            "bookmarks": [],
            "has_cover": False,
            "cover_type": "",
            "private": bool(private),
        }
        handle = self.registry.get(meta)
        try:
            info = handle.meta()
            meta["title"] = (info.get("title") or "").strip() or meta["title"]
            meta["author"] = (info.get("author") or "").strip()
            if kind in ("comic", "pdf"):
                meta["pages"] = handle.page_count()
            elif kind in ("txt", "md", "epub"):
                meta["chapters"] = len(handle.toc())
            if make_cover:
                self._make_cover(meta, handle)
        finally:
            self.registry.drop(meta["id"])  # 扫描只是预览，句柄交还
        return meta

    def _make_cover(self, meta: dict, handle):
        """缓存原始封面字节。

        浏览器本身能解码支持的图片格式，无需在 Python 侧引入 Pillow 做缩放和转码。
        这样既避免扫描大图时的解码开销，也能显著减小单文件程序体积。
        """
        data = None
        ctype = "application/octet-stream"
        try:
            if meta["kind"] in ("comic", "pdf"):
                data, ctype = handle.page(0)
            elif meta["kind"] == "epub":
                got = handle.cover_bytes()
                if got:
                    data, ctype = got
            if not data:
                return
            out = data_dir() / "cache" / "covers" / f"{meta['id']}.bin"
            out.write_bytes(data)
            meta["cover_type"] = ctype or "application/octet-stream"
            meta["has_cover"] = True
        except Exception:
            meta["has_cover"] = False
            meta["cover_type"] = ""

    def refresh(self, bid: str) -> dict | None:
        """正文被编辑后重新扫描元数据：章节数、标题、文件大小都会变。

        阅读进度、书签、最近阅读时间属于用户状态，一律保留。
        """
        meta = self.data["books"].get(bid)
        if not meta:
            return None
        self.registry.drop(bid)  # 丢掉旧句柄，下次访问按新文件重新解析
        try:
            fresh = self._scan(meta["path"], bid=bid, make_cover=False)
        except Exception:
            return meta
        for key in ("title", "author", "kind", "fmt", "size", "chapters", "pages"):
            if key in fresh:
                meta[key] = fresh[key]
        if "chapters" not in fresh:
            meta.pop("chapters", None)
        self.save()
        return meta

    def remove(self, bid: str) -> bool:
        if bid not in self.data["books"]:
            return False
        self.registry.drop(bid)
        covers = data_dir() / "cache" / "covers"
        for ext in (".bin", ".png"):
            cover = covers / f"{bid}{ext}"
            if cover.exists():
                try:
                    cover.unlink()
                except Exception:
                    pass
        del self.data["books"][bid]
        if bid in self.data["order"]:
            self.data["order"].remove(bid)
        self.save()
        return True

    # ---------------- 查询
    def list(self, sort: str = "recent", q: str = "") -> list[dict]:
        books = list(self.data["books"].values())
        if q:
            ql = q.lower()
            books = [b for b in books if ql in b["title"].lower() or ql in b["path"].lower()]
        if sort == "title":
            books.sort(key=lambda b: b["title"].lower())
        elif sort == "added":
            books.sort(key=lambda b: b.get("added_at", 0), reverse=True)
        else:
            books.sort(key=lambda b: b.get("last_read", 0) or b.get("added_at", 0), reverse=True)
        return books

    def get(self, bid: str) -> dict | None:
        return self.data["books"].get(bid) or self.private.get(bid)

    # ---------------- 进度 / 书签
    def touch(self, bid: str):
        if bid in self.private:
            return
        b = self.data["books"].get(bid)
        if b:
            b["last_read"] = time.time()
            self.mark_dirty()

    def set_progress(self, bid: str, progress: dict):
        if bid in self.private:
            # 隐私阅读不落盘；仅返回规范化后的瞬时位置，便于 API 保持一致。
            return {
                "chapter": int(progress.get("chapter", 0)),
                "page": int(progress.get("page", 0)),
                "scroll": float(progress.get("scroll", 0.0)),
                "pct": float(progress.get("pct", 0.0)),
                "ts": 0.0,
            }
        b = self.data["books"].get(bid)
        if not b:
            return None
        b["progress"] = {
            "chapter": int(progress.get("chapter", 0)),
            "page": int(progress.get("page", 0)),
            "scroll": float(progress.get("scroll", 0.0)),
            "pct": float(progress.get("pct", 0.0)),
            "ts": time.time(),
        }
        b["last_read"] = time.time()
        # 高频位置变化只标脏，由后台线程合并成一次写盘
        self.mark_dirty()
        return b["progress"]

    def add_bookmark(self, bid: str, bm: dict) -> list:
        if bid in self.private:
            return []
        b = self.data["books"].get(bid)
        if not b:
            return []
        item = {
            "id": hashlib.sha1(f"{bid}{time.time()}".encode()).hexdigest()[:8],
            "chapter": int(bm.get("chapter", 0)),
            "loc": bm.get("loc", ""),
            "label": (bm.get("label") or "")[:40],
            "excerpt": (bm.get("excerpt") or "")[:120],
            "created": time.time(),
        }
        b.setdefault("bookmarks", []).insert(0, item)
        self.save()
        return b["bookmarks"]

    def remove_bookmark(self, bid: str, bm_id: str) -> list:
        if bid in self.private:
            return []
        b = self.data["books"].get(bid)
        if not b:
            return []
        b["bookmarks"] = [x for x in b.get("bookmarks", []) if x.get("id") != bm_id]
        self.save()
        return b["bookmarks"]
