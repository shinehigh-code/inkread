"""摘录：选中文字后存到本机，可导出为 Markdown。"""
from __future__ import annotations

import hashlib
import json
import time

from . import config


def _path():
    return config.data_dir() / "excerpts.json"


def load() -> list[dict]:
    p = _path()
    if p.exists():
        try:
            d = json.loads(p.read_text("utf-8"))
            if isinstance(d, list):
                return d
        except Exception:
            pass
    return []


def _save(items: list[dict]):
    p = _path()
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(items, ensure_ascii=False), "utf-8")
    tmp.replace(p)


def add(item: dict) -> list[dict]:
    text = (item.get("text") or "").strip()[:2000]
    if not text:
        return load()
    items = load()
    items.insert(0, {
        "id": hashlib.sha1(f"{text}{time.time_ns()}".encode()).hexdigest()[:8],
        "bid": str(item.get("bid") or ""),
        "title": str(item.get("title") or "")[:120],
        "chapter": str(item.get("chapter") or "")[:80],
        "text": text,
        "created": time.time(),
    })
    _save(items)
    return items


def export_markdown() -> tuple[str, int]:
    """导成 Markdown 写到数据目录。

    不走浏览器下载：pywebview/WebView2 对 blob 下载的处理不一致，
    直接落盘再让用户从「打开数据目录」取，行为最可靠。
    """
    items = load()
    lines = ["# 墨读摘录", ""]
    for it in items:
        ts = time.strftime("%Y-%m-%d", time.localtime(it.get("created") or time.time()))
        head = "## " + (it.get("title") or "未命名")
        if it.get("chapter"):
            head += " · " + str(it["chapter"])
        lines += [head, "", str(it.get("text") or ""), "", f"> {ts}", ""]
    out = config.data_dir() / "墨读摘录.md"
    out.write_text("\n".join(lines), "utf-8")
    return str(out), len(items)


def remove(eid: str) -> list[dict]:
    items = [x for x in load() if x.get("id") != eid]
    _save(items)
    return items
