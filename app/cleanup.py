"""清理异常退出留下的运行时垃圾。

PyInstaller 的 onefile 打包会在启动时把自己解压到 %TEMP%\\_MEIxxxxxx，
正常退出时由启动器删掉。但被任务管理器强杀、程序崩溃、断电时，
负责清理的那一环跟着一起没了，一次就留下 69 MB，攒久了能到几个 GB
（实测本机 56 次异常退出累积 3.69 GB）。

这里在每次启动后异步扫一遍，只清同时满足三个条件的目录：

  · 名字以 _MEI 开头，且里面有 web/assets/（墨读独有的目录结构）
  · 不是当前进程正在用的那个（sys._MEIPASS）
  · 能被重命名 —— 目录里有被进程映射的 DLL 时 rename 必然失败，
    所以这一步等价于「确认没有进程正在使用」

判断顺序是先按年龄筛、再 rename 试探，最后才递归删除。删除失败不报错，
下次启动再试，绝不因为清理失败影响主流程。
"""
from __future__ import annotations

import os
import shutil
import stat
import sys
import tempfile
import time

# 解压目录的 mtime 只在解压那一刻变化，之后一直不动。刚启动的实例可能还在
# 初始化，留一段冷静期，避免和「刚解压完但程序已经没了」擦肩而过。
MIN_AGE = 300

# 墨读解压目录的指纹。用具体文件而不是 web/assets 目录 —— 目录名太常见，
# 别的 pywebview 应用也可能有，宁可漏清也不能误删别人正在用的东西。
MARKER = os.path.join("web", "assets", "js", "main.js")


def _looks_like_inkread(path: str) -> bool:
    return os.path.isfile(os.path.join(path, MARKER))


def _dir_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def _force_rmtree(path: str) -> None:
    """删只读文件时先改权限再重试，剩下的直接放弃。"""

    def _onexc(func, target, _exc):
        try:
            os.chmod(target, stat.S_IWRITE)
            func(target)
        except OSError:
            pass

    try:
        shutil.rmtree(path, onexc=_onexc)
    except TypeError:  # Python 3.11 及更早只有 onerror
        shutil.rmtree(path, onerror=lambda f, p, e: _onexc(f, p, e[1]))


def sweep_stale_runtime(root: str | None = None, min_age: float = MIN_AGE,
                        skip: tuple[str, ...] = ()) -> dict:
    """清理上次异常退出留下的解压目录。

    root    扫描目录，默认系统临时目录（测试时可指定）
    min_age 目录至少闲置多少秒才考虑删除
    skip    额外要跳过的路径（测试用，生产环境靠 sys._MEIPASS）

    返回 {"removed": 删除数, "freed": 释放字节, "skipped": 跳过数}
    """
    root = root or tempfile.gettempdir()
    protected = {os.path.normcase(os.path.abspath(p)) for p in skip if p}
    meipass = getattr(sys, "_MEIPASS", "")
    if meipass:
        protected.add(os.path.normcase(os.path.abspath(meipass)))

    removed = freed = skipped = 0
    now = time.time()
    try:
        names = os.listdir(root)
    except OSError:
        return {"removed": 0, "freed": 0, "skipped": 0}

    for name in names:
        if not name.startswith("_MEI"):
            continue
        path = os.path.join(root, name)
        if not os.path.isdir(path):
            continue
        if os.path.normcase(os.path.abspath(path)) in protected:
            continue
        if not _looks_like_inkread(path):
            continue
        try:
            if now - os.path.getmtime(path) < min_age:
                skipped += 1
                continue
        except OSError:
            continue

        # 换名试探：目录内有被进程映射的 DLL 时，Windows 不允许重命名，
        # 抛 PermissionError。能改名就说明没人用它。
        probe = path + ".deleting"
        try:
            os.rename(path, probe)
        except OSError:
            skipped += 1
            continue

        size = _dir_size(probe)
        try:
            _force_rmtree(probe)
        except OSError:
            skipped += 1
            # 删不干净就改回原名，别留个 .deleting 的尾巴
            try:
                os.rename(probe, path)
            except OSError:
                pass
            continue
        if os.path.exists(probe):
            skipped += 1
            continue
        removed += 1
        freed += size

    return {"removed": removed, "freed": freed, "skipped": skipped}
