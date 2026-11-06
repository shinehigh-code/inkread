"""缓存治理：孤立缓存清理、LRU 上限、占用统计。

可清理的是 EPUB / 7z 的**解析目录**，它们在下次打开对应书籍时会自动重建；
封面文件不参与清理，删掉后书架会显示破图且不会自动生成。
"""
from __future__ import annotations

import shutil
from pathlib import Path

from . import config

MAX_BYTES = 300 * 1024 * 1024  # 解析缓存上限 300 MiB


def root() -> Path:
    return config.data_dir() / "cache"


def _size(p: Path) -> int:
    if p.is_file():
        try:
            return p.stat().st_size
        except OSError:
            return 0
    total = 0
    for f in p.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return total


def _parse_dirs() -> list[Path]:
    r = root()
    if not r.is_dir():
        return []
    return [d for d in r.iterdir()
            if d.is_dir() and (d.name.startswith("epub_") or d.name.startswith("sevenz_"))]


def _bid(d: Path) -> str:
    return d.name.split("_", 1)[1] if "_" in d.name else ""


def stats() -> dict:
    covers = root() / "covers"
    cover_bytes = _size(covers) if covers.is_dir() else 0
    dirs = _parse_dirs()
    return {
        "bytes": cover_bytes + sum(_size(d) for d in dirs),
        "parseBytes": sum(_size(d) for d in dirs),
        "coverBytes": cover_bytes,
        "parseDirs": len(dirs),
        "limit": MAX_BYTES,
    }


def sweep(keep_ids: set[str], max_bytes: int = MAX_BYTES) -> dict:
    """启动时调用：删掉书架里已不存在的解析缓存，再按最久未使用压到上限内。"""
    removed: list[str] = []
    dirs = _parse_dirs()
    for d in dirs:
        if _bid(d) not in keep_ids:
            shutil.rmtree(d, ignore_errors=True)
            removed.append(d.name)
    remaining = [d for d in dirs if d.exists()]
    total = sum(_size(d) for d in remaining)
    if total > max_bytes:
        for d in sorted(remaining, key=lambda x: x.stat().st_mtime):
            if total <= max_bytes:
                break
            total -= _size(d)
            shutil.rmtree(d, ignore_errors=True)
            removed.append(d.name)
    return {"removed": removed, "stats": stats()}


def clear() -> dict:
    """手动清空全部解析目录；封面保留，避免书架出现破图。"""
    removed = []
    for d in _parse_dirs():
        shutil.rmtree(d, ignore_errors=True)
        removed.append(d.name)
    return {"removed": len(removed), "stats": stats()}
