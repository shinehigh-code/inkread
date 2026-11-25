"""测量打包版 exe 的冷启动耗时与常驻内存。

用法：
    python samples/measure_startup.py dist/墨读.exe [--runs 3]

每次用独立的数据目录启动，等 /api/ping 通后计时，再静置数秒统计
Python 侧 + WebView2 子进程的 RSS，最后强杀进程。
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import psutil

QUIET_SECONDS = 8.0


def _wait_port(proc: subprocess.Popen, home: Path, timeout: float = 60.0) -> tuple[float, int]:
    """等实例登记文件出现并探测 /api/ping，返回 (耗时, 端口)。"""
    start = time.perf_counter()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    inst = home / "instance.json"
    while time.perf_counter() - start < timeout:
        if inst.is_file():
            try:
                port = int(json.loads(inst.read_text("utf-8"))["port"])
                with opener.open(f"http://127.0.0.1:{port}/api/ping", timeout=1.0) as r:
                    if r.status == 200:
                        return time.perf_counter() - start, port
            except Exception:
                pass
        if proc.poll() is not None:
            raise RuntimeError("进程已退出，启动失败")
        time.sleep(0.05)
    raise RuntimeError("等待服务超时")


def _mem(proc: psutil.Process) -> tuple[float, float, int]:
    total = 0
    private = 0
    n = 0
    for p in [proc] + proc.children(recursive=True):
        try:
            m = p.memory_info()
        except Exception:
            continue
        total += m.rss
        private += m.private
        n += 1
    return total / 1048576, private / 1048576, n


def run_once(exe: Path) -> dict:
    home = Path(tempfile.mkdtemp(prefix="inkread-bench-"))
    env = {k: v for k, v in __import__("os").environ.items()}
    # 不能设 INKREAD_DEBUG：它会让 pywebview 打开开发者工具，多出一个 renderer 进程，
    # 内存会被抬高约 200 MiB。端口改从实例登记的 instance.json 里读。
    env.pop("INKREAD_DEBUG", None)
    env["INKREAD_HOME"] = str(home)
    proc = subprocess.Popen([str(exe)], env=env, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        ps = psutil.Process(proc.pid)
        elapsed, port = _wait_port(proc, home)
        time.sleep(QUIET_SECONDS)
        rss, priv, nproc = _mem(ps)
        return {"seconds": round(elapsed, 2), "rss": round(rss, 1),
                "private": round(priv, 1), "procs": nproc, "port": port}
    finally:
        try:
            for p in psutil.Process(proc.pid).children(recursive=True) + [psutil.Process(proc.pid)]:
                p.kill()
        except Exception:
            pass
        time.sleep(1.5)
        shutil.rmtree(home, ignore_errors=True)


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    exe = Path(args[0] if args else "dist/墨读.exe").resolve()
    runs = 3
    if "--runs" in sys.argv:
        runs = int(sys.argv[sys.argv.index("--runs") + 1])
    if not exe.is_file():
        print("找不到 exe:", exe)
        return 2
    size = exe.stat().st_size / 1048576
    print(f"{exe.name}  {size:.2f} MiB")
    rows = []
    for i in range(runs):
        r = run_once(exe)
        rows.append(r)
        print(f"  第 {i + 1} 次: 启动 {r['seconds']}s  RSS {r['rss']} MiB "
              f"私有 {r['private']} MiB  进程 {r['procs']}")
        time.sleep(1.0)
    # 首次为冷启动，后续取平均作为热启动
    cold = rows[0]
    warm = rows[1:] or rows
    print(f"冷启动 {cold['seconds']}s | 热启动均 {sum(x['seconds'] for x in warm) / len(warm):.2f}s"
          f" | 常驻 RSS {sum(x['rss'] for x in warm) / len(warm):.1f} MiB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
