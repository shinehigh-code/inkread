"""跨书全文检索：按文件签名增量构建分章文本索引，压缩后落盘复用。

索引只覆盖书架里的书；无痕阅读的临时书籍不在 lib.data["books"] 里，
因此不会被索引，也不会在磁盘上留下文字。
"""
from __future__ import annotations

import gzip
import json
import re
from pathlib import Path

from . import config
from .handlers import open_handle

MAX_PART = 20000  # 单章最多索引的字符数，避免超长章节撑爆索引


def _index_path() -> Path:
    return config.data_dir() / "cache" / "search_index.json.gz"


def _signature(meta: dict) -> str:
    try:
        st = Path(meta["path"]).stat()
        return f"{st.st_size}:{int(st.st_mtime)}"
    except OSError:
        return "0:0"


def _clean(html: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html)).strip()


def _chapter_parts(meta: dict) -> list[list]:
    """返回 [[章节号, 章节标题, 文本], ...]，使用独立句柄，不干扰正在阅读的 Registry。"""
    kind = meta.get("kind")
    out: list[list] = []
    if kind not in ("txt", "md", "epub", "pdf"):
        return out
    try:
        handle = open_handle(meta)
    except Exception:
        return out
    try:
        if kind == "pdf":
            toc = handle.toc()
            total = handle.page_count()
            for i, t in enumerate(toc):
                start = max(0, int(t.get("index", 0)))
                end = int(toc[i + 1].get("index", total)) if i + 1 < len(toc) else total
                text = " ".join(handle.page_text(p) for p in range(start, min(end, start + 30)))
                text = re.sub(r"\s+", " ", text).strip()
                if text:
                    out.append([start, t.get("title", f"第 {start + 1} 页"), text[:MAX_PART]])
        else:
            for i, t in enumerate(handle.toc()):
                try:
                    text = _clean(handle.chapter(i, "none").get("html", ""))
                except Exception:
                    continue
                if text:
                    out.append([i, t.get("title", f"第 {i + 1} 节"), text[:MAX_PART]])
    finally:
        try:
            handle.close()
        except Exception:
            pass
    return out


def _load_index() -> dict:
    p = _index_path()
    if not p.exists():
        return {}
    try:
        with gzip.open(p, "rt", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def build(lib, force: bool = False) -> dict:
    idx = {} if force else _load_index()
    changed = False
    for bid, meta in list(lib.data["books"].items()):
        sig = _signature(meta)
        if not force and bid in idx and idx[bid].get("sig") == sig:
            continue
        idx[bid] = {
            "sig": sig,
            "title": meta.get("title", ""),
            "parts": _chapter_parts(meta),
        }
        changed = True
    for bid in list(idx):
        if bid not in lib.data["books"]:
            del idx[bid]
            changed = True
    if changed:
        p = _index_path()
        p.parent.mkdir(parents=True, exist_ok=True)
        try:
            with gzip.open(p, "wt", encoding="utf-8") as f:
                json.dump(idx, f, ensure_ascii=False)
        except OSError:
            pass
    return idx


def search(lib, keyword: str, limit: int = 60) -> list[dict]:
    kw = (keyword or "").strip()
    if not kw:
        return []
    idx = build(lib)
    low = kw.lower()
    hits = []
    for bid, info in idx.items():
        for part in info.get("parts", []):
            if len(part) < 3:
                continue
            ch, title, text = part[0], part[1], part[2]
            pos = text.lower().find(low)
            if pos < 0:
                continue
            excerpt = text[max(0, pos - 30):pos + len(kw) + 40]
            hits.append({
                "id": bid,
                "title": info.get("title", ""),
                "chapter": ch,
                "chapterTitle": title,
                "excerpt": excerpt,
            })
            if len(hits) >= limit:
                return hits
    return hits
