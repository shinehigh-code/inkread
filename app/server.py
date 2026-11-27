"""本地 HTTP 服务：静态资源 + JSON API + 书籍内容。

仅监听 127.0.0.1，不发起任何外网请求。
"""
from __future__ import annotations

import json
import os
import re
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from . import cache
from . import config
from . import excerpts
from .handlers import BookError
from .library import Library
from .textproc import safe_join

DEBUG = bool(os.environ.get("INKREAD_DEBUG"))

DEFAULT_SETTINGS = {
    "settingsVersion": 2,
    "theme": "light",
    "font": "song",
    "size": 18,
    "weight": 400,
    "lineHeight": 1.85,
    "width": 780,
    "para": 0.8,
    "mode": "page",
    "convert": "none",
    # 硬件加速默认开启。设为 "off" 时启动阶段给 WebView2 加 --disable-gpu，
    # 实测常驻私有内存从约 265 MiB 降到 199 MiB，代价是改用软件合成。
    "gpu": "on",
    "comic": {"fit": "fit-height", "spread": "single", "dir": "ltr"},
    "tts": {"voice": "", "rate": 1.0, "pitch": 1.0, "volume": 1.0},
}


_BAD_NAME = re.compile(r'[\\/:*?"<>|\r\n\t\x00-\x1f]')


def system_dark() -> bool:
    """Windows 的「应用模式」是否为深色。

    WebView2 的 prefers-color-scheme 在某些版本里不跟随系统应用模式，
    所以「跟随系统」在启动时以后端读到的注册表值为准。
    """
    if os.name != "nt":
        return False
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        ) as key:
            value, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
            return value == 0
    except Exception:
        return False


def _clean_title(raw: str) -> str:
    """新建文档的标题同时用作文件名：去掉路径分隔符等非法字符。"""
    name = _BAD_NAME.sub(" ", raw or "").strip(" .")
    name = re.sub(r"\s+", " ", name)
    return (name or "未命名文档")[:60]


def _unique_path(folder: Path, title: str, fmt: str) -> Path:
    target = folder / f"{title}.{fmt}"
    n = 2
    while target.exists():
        target = folder / f"{title} ({n}).{fmt}"
        n += 1
    return target


class Ctx:
    def __init__(self):
        self.lib = Library()
        self.settings = json.loads(json.dumps(DEFAULT_SETTINGS))
        # 由 main 注入：运行中收到新文件时，通知前端跳到对应书籍
        self.navigate = None
        self._load_settings()
        # 孤立缓存清理放后台线程，不拖慢启动
        threading.Thread(
            target=lambda: cache.sweep(set(self.lib.data["books"].keys())),
            name="inkread-cache-sweep", daemon=True,
        ).start()

    def _load_settings(self):
        f = config.data_dir() / "settings.json"
        if f.exists():
            try:
                data = json.loads(f.read_text("utf-8"))
                migrated = False
                # v1 的默认排版若未被用户改过，升级时迁移到更紧凑清晰的新默认值；
                # 只要其中任一项有自定义，就完整保留用户选择。
                if int(data.get("settingsVersion") or 1) < 2:
                    legacy = {"size": 19, "lineHeight": 1.9, "width": 760, "para": 0.9}
                    untouched = all(data.get(k, v) == v for k, v in legacy.items())
                    if untouched:
                        data.update({"size": 18, "lineHeight": 1.85, "width": 780, "para": 0.8})
                    data.setdefault("weight", 400)
                    data["settingsVersion"] = 2
                    migrated = True
                # v2 的五套主题（paper/sepia/moss/ink/night）合并成 light / dark，
                # 旧 settings.json 里存的主题名在这里就地改写，界面上不必兼容两套命名。
                legacy_theme = {"paper": "light", "sepia": "light", "moss": "light",
                                "ink": "dark", "night": "dark"}
                if data.get("theme") in legacy_theme:
                    data["theme"] = legacy_theme[data["theme"]]
                    migrated = True
                for k, v in data.items():
                    if isinstance(v, dict) and isinstance(self.settings.get(k), dict):
                        self.settings[k].update(v)
                    else:
                        self.settings[k] = v
                if migrated:
                    self.save_settings()
            except Exception:
                pass

    def save_settings(self):
        f = config.data_dir() / "settings.json"
        f.write_text(json.dumps(self.settings, ensure_ascii=False, indent=1), "utf-8")


class Handler(BaseHTTPRequestHandler):
    server_version = "InkRead/" + config.VERSION
    protocol_version = "HTTP/1.1"

    @property
    def ctx(self) -> Ctx:
        return self.server.ctx  # type: ignore[attr-defined]

    # ---------------- 基础设施
    def log_message(self, fmt, *args):
        if DEBUG:
            try:
                with open(config.data_dir() / "server.log", "a", encoding="utf-8") as f:
                    f.write("%s - %s\n" % (self.address_string(), fmt % args))
            except Exception:
                pass

    def _read_body(self) -> dict:
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return {}
        if n <= 0 or n > 32 * 1024 * 1024:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def _json(self, obj, code: int = 200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _bytes(self, data: bytes, ctype: str, code: int = 200):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "max-age=3600")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    # ---------------- 路由
    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def _dispatch(self, method: str):
        try:
            u = urlparse(self.path)
            path = u.path
            if len(path) > 1 and path.endswith("/"):
                path = path.rstrip("/")
            qs = parse_qs(u.query)
            body = self._read_body() if method == "POST" else {}
            fn = self._match(method, path)
            if fn is None:
                return self._json({"error": "接口不存在"}, 404)
            result = fn(qs, body, path)
            if isinstance(result, tuple):
                return self._bytes(result[0], result[1], result[2] if len(result) > 2 else 200)
            self._json(result)
        except BookError as e:
            self._json({"error": str(e)}, 400)
        except Exception as e:
            if DEBUG:
                traceback.print_exc()
            self._json({"error": f"服务器内部错误：{e}"}, 500)

    def _match(self, method: str, path: str):
        ctx = self.ctx

        # ---- 静态资源
        if method == "GET" and (path == "/" or path.startswith("/assets/") or path == "/favicon.ico"):
            def serve_static(qs, body, p):
                rel = "index.html" if p in ("/",) else p.lstrip("/")
                if rel == "favicon.ico":
                    rel = "assets/favicon.svg"
                root = config.web_dir().resolve()
                target = safe_join(str(root), rel)
                if not target:
                    return b"forbidden", "text/plain", 403
                f = Path(target)
                if not f.is_file():
                    return b"not found", "text/plain", 404
                ctype = {
                    ".html": "text/html; charset=utf-8",
                    ".css": "text/css; charset=utf-8",
                    ".js": "text/javascript; charset=utf-8",
                    ".svg": "image/svg+xml",
                    ".woff2": "font/woff2", ".woff": "font/woff",
                    ".ttf": "font/ttf", ".png": "image/png",
                    ".json": "application/json", ".map": "application/json",
                }.get(f.suffix.lower(), "application/octet-stream")
                return f.read_bytes(), ctype

            return serve_static

        # ---- 立即把内存中累积的进度落盘（退出程序、测试断言前调用）
        if path == "/api/flush" and method == "POST":
            def flush(qs, body, p):
                ctx.lib.flush()
                return {"ok": True}

            return flush

        # ---- 缓存占用统计与手动清空（只清可重建的解析目录）
        if path == "/api/cache" and method == "GET":
            return lambda qs, body, p: cache.stats()

        if path == "/api/cache/clear" and method == "POST":
            def clear_cache(qs, body, p):
                return cache.clear()

            return clear_cache

        # ---- 实例存活探测（「用墨读打开」第二个文件时用来找已运行的窗口）
        if path == "/api/ping" and method == "GET":
            return lambda qs, body, p: {
                "ok": True,
                "app": config.APP_NAME,
                "version": config.VERSION,
                # 网页内拖动区选择器；应匹配不到任何元素，拖动由系统边框负责
                "dragRegion": config.DRAG_REGION,
            }

        # ---- 运行中打开文件：入库并让前端跳过去
        if path == "/api/open-file" and method == "POST":
            def open_file(qs, body, p):
                paths = body.get("paths") or []
                if not isinstance(paths, list) or not paths:
                    raise BookError("没有要打开的文件")
                res = ctx.lib.add([str(x) for x in paths][:200])
                if not res["added"]:
                    msg = res["errors"][0].get("error") if res["errors"] else "无法打开该文件"
                    raise BookError(msg)
                bid = res["added"][0]["id"]
                if callable(ctx.navigate):
                    try:
                        ctx.navigate(bid)
                    except Exception:
                        pass
                return {"ok": True, "id": bid, "added": res["added"], "errors": res["errors"]}

            return open_file

        # ---- 离线基础翻译（选中文字，不联网）
        if path == "/api/translate" and method == "POST":
            def translate_selection(qs, body, p):
                from .translate import translate

                text = str(body.get("text") or "")
                if not text.strip():
                    raise BookError("没有可翻译的文字")
                return translate(text)

            return translate_selection

        # ---- 跨书全文检索（索引只覆盖书架里的书）
        if path == "/api/search/all" and method == "GET":
            def search_all(qs, body, p):
                from .search import search

                kw = (qs.get("q") or [""])[0]
                return {"results": search(ctx.lib, kw)}

            return search_all

        # ---- 摘录：无痕阅读拒绝落盘
        if path == "/api/excerpts":
            if method == "GET":
                return lambda qs, body, p: {"items": excerpts.load()}
            if method == "POST":
                def add_excerpt(qs, body, p):
                    if str(body.get("bid") or "") in ctx.lib.private:
                        raise BookError("无痕阅读不会保存摘录")
                    return {"items": excerpts.add(body)}

                return add_excerpt

        if path == "/api/excerpts/delete" and method == "POST":
            def del_excerpt(qs, body, p):
                return {"items": excerpts.remove(str(body.get("id") or ""))}

            return del_excerpt

        if path == "/api/excerpts/export" and method == "POST":
            def export_excerpts(qs, body, p):
                out, count = excerpts.export_markdown()
                return {"ok": True, "path": out, "count": count}

            return export_excerpts

        # ---- 系统
        if path == "/api/system/theme":
            return lambda qs, body, p: {"dark": system_dark()}

        # ---- 设置
        if path == "/api/settings":
            if method == "GET":
                return lambda qs, body, p: ctx.settings
            if method == "POST":
                def save_settings(qs, body, p):
                    for k, v in body.items():
                        if isinstance(v, dict) and isinstance(ctx.settings.get(k), dict):
                            ctx.settings[k].update(v)
                        else:
                            ctx.settings[k] = v
                    ctx.save_settings()
                    return ctx.settings

                return save_settings

        # ---- 书库
        if path in ("/api/library", "/api/library/add"):
            if method == "GET":
                def library(qs, body, p):
                    sort = (qs.get("sort") or ["recent"])[0]
                    q = (qs.get("q") or [""])[0]
                    return {"books": ctx.lib.list(sort, q)}

                return library
            if method == "POST":
                def add(qs, body, p):
                    paths = body.get("paths") or []
                    if not isinstance(paths, list) or not paths:
                        raise BookError("没有要添加的文件")
                    return ctx.lib.add([str(x) for x in paths][:200])

                return add

        # ---- 新建空白文档：文件落在数据目录下，建好即入书架并可直接编辑
        if path == "/api/library/create" and method == "POST":
            def create_doc(qs, body, p):
                title = _clean_title(str(body.get("title") or ""))
                fmt = "md" if str(body.get("fmt") or "").lower() == "md" else "txt"
                folder = config.data_dir() / "我的文档"
                folder.mkdir(parents=True, exist_ok=True)
                target = _unique_path(folder, title, fmt)
                head = f"# {title}\n\n" if fmt == "md" else f"{title}\n\n"
                target.write_text(head, "utf-8")
                res = ctx.lib.add([str(target)])
                if not res["added"]:
                    msg = res["errors"][0].get("error") if res["errors"] else "创建失败"
                    raise BookError(msg)
                return {"ok": True, "book": res["added"][0]}

            return create_doc

        if path == "/api/library/remove" and method == "POST":
            def remove(qs, body, p):
                ok = ctx.lib.remove(str(body.get("id") or ""))
                return {"ok": ok}

            return remove

        # ---- 隐私阅读：仅在当前进程内临时注册，不进入书架、不写进度或书签
        if path == "/api/private/open" and method == "POST":
            def private_open(qs, body, p):
                paths = body.get("paths") or []
                if not isinstance(paths, list) or not paths:
                    raise BookError("没有要打开的文件")
                result = ctx.lib.open_private([str(x) for x in paths[:1]])
                if not result["added"]:
                    msg = result["errors"][0].get("error") if result["errors"] else "无法打开该文件"
                    raise BookError(msg)
                return {"ok": True, "book": result["added"][0], "errors": result["errors"]}

            return private_open

        if path == "/api/private/close" and method == "POST":
            def private_close(qs, body, p):
                return {"ok": ctx.lib.close_private(str(body.get("id") or ""))}

            return private_close

        # ---- 阅读界面内随时切换无痕：保持同一书籍 id，页面无需重载
        if path == "/api/private/set" and method == "POST":
            def private_set(qs, body, p):
                bid = str(body.get("id") or "")
                enabled = bool(body.get("enabled"))
                meta = ctx.lib.set_private(bid, enabled)
                if meta is None:
                    raise BookError("书籍不存在或状态已改变")
                return {"ok": True, "id": bid, "private": bool(meta.get("private")), "meta": meta}

            return private_set

        # ---- 书籍
        m = re.fullmatch(r"/api/book/([0-9a-f]{12})", path)
        if m and method == "GET":
            bid = m.group(1)

            def book_info(qs, body, p):
                meta = ctx.lib.get(bid)
                if not meta:
                    raise BookError("书籍不在书库中")
                handle = ctx.lib.registry.get(meta)
                try:
                    toc = handle.toc()
                except Exception:
                    toc = []
                return {
                    "meta": meta,
                    "toc": toc,
                    "progress": meta.get("progress"),
                    "bookmarks": meta.get("bookmarks", []),
                }

            return book_info

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/chapter/(\d+)", path)
        if m and method == "GET":
            bid, idx = m.group(1), int(m.group(2))

            def chapter(qs, body, p):
                meta = ctx.lib.get(bid)
                if not meta:
                    raise BookError("书籍不在书库中")
                mode = (qs.get("mode") or [ctx.settings["convert"]])[0]
                handle = ctx.lib.registry.get(meta)
                return handle.chapter(idx, mode)

            return chapter

        # ---- 正文编辑：只对 TXT / Markdown 开放，写入源文件并保留原编码
        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/text", path)
        if m:
            bid = m.group(1)

            def _editable_meta():
                meta = ctx.lib.get(bid)
                if not meta:
                    raise BookError("书籍不在书库中")
                if bid in ctx.lib.private:
                    raise BookError("无痕阅读的书籍不写回文件")
                if meta.get("kind") not in ("txt", "md"):
                    raise BookError("这种格式不支持编辑正文")
                return meta

            def raw_text(qs, body, p):
                meta = _editable_meta()
                handle = ctx.lib.registry.get(meta)
                return {
                    "text": handle.raw_text(),
                    "encoding": getattr(handle, "encoding", "utf-8"),
                    "kind": meta.get("kind"),
                    "title": meta.get("title", ""),
                }

            def save_text(qs, body, p):
                meta = _editable_meta()
                text = body.get("text")
                if not isinstance(text, str):
                    raise BookError("没有收到正文内容")
                handle = ctx.lib.registry.get(meta)
                res = handle.update_text(text)
                fresh = ctx.lib.refresh(bid) or meta
                return {
                    "ok": True,
                    "encoding": res["encoding"],
                    "bytes": res["bytes"],
                    "backup": res["backup"],
                    "meta": fresh,
                }

            return raw_text if method == "GET" else save_text

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/page/(\d+)", path)
        if m and method == "GET":
            bid, idx = m.group(1), int(m.group(2))

            def page(qs, body, p):
                meta = ctx.lib.get(bid)
                if not meta:
                    raise BookError("书籍不在书库中")
                if meta["kind"] not in ("comic", "pdf"):
                    raise BookError("该书籍不支持按页读取")
                handle = ctx.lib.registry.get(meta)
                if meta["kind"] == "pdf":
                    try:
                        scale = float((qs.get("scale") or ["1.5"])[0])
                    except ValueError:
                        scale = 1.5
                    data, ctype = handle.page(idx, scale)
                else:
                    data, ctype = handle.page(idx)
                return data, ctype

            return page

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/cover", path)
        if m and method == "GET":
            bid = m.group(1)

            def cover(qs, body, p):
                meta = ctx.lib.get(bid) or {}
                root = config.data_dir() / "cache" / "covers"
                raw = root / f"{bid}.bin"
                if raw.is_file():
                    return raw.read_bytes(), meta.get("cover_type") or "application/octet-stream"
                # 兼容旧版本已经生成的 PNG 缩略图。
                legacy = root / f"{bid}.png"
                if legacy.is_file():
                    return legacy.read_bytes(), "image/png"
                return b"", "application/octet-stream", 404

            return cover

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/asset/(.+)", path)
        if m and method == "GET":
            bid, rel = m.group(1), unquote(m.group(2))

            def asset(qs, body, p):
                meta = ctx.lib.get(bid)
                if not meta or meta["kind"] != "epub":
                    raise BookError("资源不存在")
                handle = ctx.lib.registry.get(meta)
                cache = getattr(handle, "cache", config.data_dir() / "cache" / f"epub_{bid}")
                target = safe_join(str(cache), rel)
                if not target:
                    raise BookError("非法路径")
                f = Path(target)
                if not f.is_file():
                    raise BookError("资源不存在")
                ctype = {
                    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
                    ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
                    ".bmp": "image/bmp", ".css": "text/css", ".ttf": "font/ttf",
                    ".woff": "font/woff", ".woff2": "font/woff2", ".otf": "font/otf",
                }.get(f.suffix.lower(), "application/octet-stream")
                return f.read_bytes(), ctype

            return asset

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/progress", path)
        if m and method == "POST":
            bid = m.group(1)

            def progress(qs, body, p):
                r = ctx.lib.set_progress(bid, body)
                if r is None:
                    raise BookError("书籍不在书库中")
                return {"ok": True, "progress": r}

            return progress

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/bookmarks", path)
        if m:
            bid = m.group(1)
            if method == "GET":
                def bm_list(qs, body, p):
                    meta = ctx.lib.get(bid)
                    return {"bookmarks": (meta or {}).get("bookmarks", [])}

                return bm_list
            if method == "POST":
                def bm_add(qs, body, p):
                    ctx.lib.touch(bid)
                    return {"bookmarks": ctx.lib.add_bookmark(bid, body)}

                return bm_add

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/bookmarks/delete", path)
        if m and method == "POST":
            bid = m.group(1)

            def bm_del(qs, body, p):
                return {"bookmarks": ctx.lib.remove_bookmark(bid, str(body.get("id") or ""))}

            return bm_del

        m = re.fullmatch(r"/api/book/([0-9a-f]{12})/search", path)
        if m and method == "GET":
            bid = m.group(1)

            def search(qs, body, p):
                meta = ctx.lib.get(bid)
                if not meta:
                    raise BookError("书籍不在书库中")
                kw = (qs.get("q") or [""])[0].strip()
                if len(kw) < 1:
                    return {"results": []}
                mode = (qs.get("mode") or [ctx.settings["convert"]])[0]
                handle = ctx.lib.registry.get(meta)
                if not hasattr(handle, "search"):
                    return {"results": []}
                return {"results": handle.search(kw, mode)}

            return search

        return None


def serve(host: str = "127.0.0.1", port: int = 0) -> tuple[ThreadingHTTPServer, int]:
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    httpd.ctx = Ctx()  # type: ignore[attr-defined]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, httpd.server_address[1]
