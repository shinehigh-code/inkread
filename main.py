"""入口：启动本地服务 + pywebview 窗口。"""
from __future__ import annotations

import os
import sys
from pathlib import Path


def _cli_paths() -> list[str]:
    """收集命令行里的文件 / 文件夹路径。

    Windows 资源管理器的「打开方式」把文件路径作为第一个参数传进来。
    早先完全没读 sys.argv，所以选「用墨读打开」只会落到书库首页。
    """
    from app.log import log

    out: list[str] = []
    for raw in sys.argv[1:]:
        arg = raw.strip().strip('"').strip("'")
        if not arg or arg.startswith("-"):
            continue
        try:
            p = Path(arg).expanduser()
        except OSError:
            continue
        if not p.exists():
            log(f"命令行参数不是有效路径，已忽略：{arg}")
            continue
        s = str(p.resolve())
        if s not in out:
            out.append(s)
    return out


def _instance_file() -> Path:
    from app import config

    return config.data_dir() / "instance.json"


# 窗口最小尺寸，与 create_window 的 min_size 保持一致
MIN_W, MIN_H = 960, 600
DEFAULT_W, DEFAULT_H = 1180, 780


def _as_int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _resolve_geometry(raw) -> dict:
    """过滤掉不可信的窗口尺寸与位置。

    Windows 对最小化窗口回报 159x27 加 (-32000, -32000)。这组数字一旦被
    存进 settings.json，下次启动 create_window 就会照它摆窗口 —— 屏幕外、
    小到看不见，用户看到的现象是「双击了，但界面不出来」。

    所以读的时候必须验一遍：尺寸不能小于最小尺寸，位置必须落在虚拟桌面里
    且标题栏抓得住。尺寸不合法就直接换成默认值（内存里始终是合法值，
    避免「跳过保存」时又把坏数据原样写回去）；位置不合法就丢掉，交给系统。
    """
    cfg = dict(raw or {})
    from app.log import log

    w, h = _as_int(cfg.get("w")), _as_int(cfg.get("h"))
    if not w or not h or w < MIN_W or h < MIN_H:
        if w or h:
            log(f"窗口尺寸 {w}x{h} 不可用（小于 {MIN_W}x{MIN_H}），改用默认 {DEFAULT_W}x{DEFAULT_H}")
        cfg["w"], cfg["h"] = DEFAULT_W, DEFAULT_H

    px, py = _as_int(cfg.get("px")), _as_int(cfg.get("py"))
    if px is None or py is None:
        cfg.pop("px", None)
        cfg.pop("py", None)
    else:
        try:
            from app import win32

            vs = win32.virtual_screen()
        except Exception:
            vs = {"x": 0, "y": 0, "w": 1920, "h": 1080}
        left, top = vs["x"], vs["y"]
        right, bottom = vs["x"] + vs["w"], vs["y"] + vs["h"]
        # 标题栏纵向要留 40px、横向留 120px，否则用户抓不到窗口也拖不回来
        if not (left <= px <= right - 120 and top <= py <= bottom - 40):
            log(f"窗口位置 ({px}, {py}) 在屏幕外，改用系统默认位置")
            cfg.pop("px", None)
            cfg.pop("py", None)

    return cfg


def _try_handoff(paths: list[str]) -> bool:
    """若已有窗口在运行，就把路径交给它打开并返回 True（本进程随后退出）。

    不转交的话会开出第二个窗口，两个进程同时写 library.json 有互相覆盖的风险。
    """
    import json
    import urllib.request

    from app.log import log

    f = _instance_file()
    if not f.is_file():
        return False
    try:
        info = json.loads(f.read_text("utf-8"))
        port = int(info["port"])
        pid = int(info.get("pid") or 0)
    except Exception:
        return False
    if pid == os.getpid():
        return False

    # 只连本机回环，必须绕开系统代理
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}/api/ping", timeout=1.5) as r:
            if r.status != 200:
                log(f"已有窗口探测返回 {r.status}，改为自行启动")
                return False
    except Exception as e:
        log(f"探测已有窗口失败（{type(e).__name__}: {e}），改为自行启动")
        return False  # 上一个实例已经退出，实例文件是残留
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/open-file",
            data=json.dumps({"paths": paths}).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with opener.open(req, timeout=8) as r:
            res = json.loads(r.read().decode("utf-8"))
        log(f"已有窗口在运行（端口 {port}），已把文件转交给它打开：{res.get('id')}")
        return True
    except Exception as e:
        log(f"转交运行中的窗口失败，改为自行启动：{e}")
        return False


def _write_instance(port: int) -> None:
    import json
    import time

    from app.log import log

    try:
        _instance_file().write_text(
            json.dumps({"pid": os.getpid(), "port": port, "ts": time.time()}), "utf-8"
        )
    except Exception as e:
        log(f"写入实例信息失败：{e}")


def _clear_instance() -> None:
    """退出时删掉实例文件，但只删属于本进程的那份。"""
    import json

    try:
        f = _instance_file()
        if f.is_file():
            info = json.loads(f.read_text("utf-8"))
            if int(info.get("pid") or 0) == os.getpid():
                f.unlink()
    except Exception:
        pass


def main():
    from app import config
    from app.api import JsApi
    from app.log import install_hooks, log
    from app.server import serve

    # 传给 WebView2 的额外启动参数：关闭窗口遮挡检测，
    # 否则窗口被完全遮住或最小化时页面会被判定为隐藏，朗读与滚动跟随可能被节流。
    os.environ.setdefault(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--disable-features=CalculateNativeWinOcclusion",
    )

    install_hooks()
    log(f"启动 {config.APP_NAME} v{config.VERSION}（frozen={getattr(sys, 'frozen', False)}）")

    # 「用墨读打开」传来的文件：已有窗口就直接交给它，本进程退出
    startup = _cli_paths()
    if startup and _try_handoff(startup):
        log("文件已交给运行中的窗口，本次启动结束")
        return

    httpd, port = serve()
    _write_instance(port)
    log(f"本地服务已监听 127.0.0.1:{port}，数据目录 {config.data_dir()}")

    # 启动参数里的文件先入库，再让窗口直接进阅读器（而不是停在书库首页）
    open_id = ""
    if startup:
        try:
            res = httpd.ctx.lib.add(startup)
            if res["added"]:
                first = res["added"][0]
                open_id = first["id"]
                log(f"命令行打开《{first.get('title', '')}》→ {open_id}")
            for err in res["errors"]:
                log(f"命令行文件无法打开：{err.get('path')}：{err.get('error')}")
        except Exception as e:
            log(f"处理命令行文件失败：{e}")
    start_url = f"http://127.0.0.1:{port}" + (f"#/read/{open_id}" if open_id else "")

    debug = bool(os.environ.get("INKREAD_DEBUG"))
    if debug:
        try:
            (Path(os.environ.get("TEMP", ".")) / "inkread-port.txt").write_text(str(port), "utf-8")
        except Exception:
            pass

    import webview

    # 低内存模式：给 WebView2 追加 --disable-gpu，关掉硬件加速。
    # 必须在启动 WebView2 环境之前写进环境变量，运行中改设置不会即时生效，
    # 所以界面上标注了「重启后生效」。
    # 注意这里只能追加：本函数开头已用 setdefault 写了 --disable-features=...，
    # 若改用「为空才设置」的判断，会把既有的窗口遮挡参数一起丢掉（也永远进不来）。
    if (httpd.ctx.settings.get("gpu") or "on") == "off":
        extra = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "")
        if "--disable-gpu" not in extra:
            os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (extra + " --disable-gpu").strip()
            log("已按设置关闭硬件加速（低内存模式）")

    gui = os.environ.get("INKREAD_GUI") or None
    if os.environ.get("INKREAD_DIAG"):
        from app.diag import start as start_diag

        start_diag()
    win_cfg = _resolve_geometry(httpd.ctx.settings.get("window"))
    # 校正结果立刻写回并落盘：磁盘上若留着最小化时写下的假坐标，
    # 只「跳过保存」是清不掉的，异常退出后下次还会读到。
    if win_cfg != (httpd.ctx.settings.get("window") or {}):
        httpd.ctx.settings["window"] = dict(win_cfg)
        httpd.ctx.save_settings()
        log("窗口几何已校正并写回设置")

    # 窗口的拖动、缩放、最小化、最大化、关闭全部交给 Windows 原生标题栏与边框。
    # 不再注册网页内拖动区：pywebview 的拖动脚本把 clientX 与 screenX 相减当作位移，
    # 有系统边框时这个差值恒为客户区原点，鼠标一动就会把窗口绝对移动到那里（瞬移）。
    # 用一个页面里不存在的选择器，让拖动区域为空。
    webview.settings["DRAG_REGION_SELECTOR"] = config.DRAG_REGION
    webview.settings["DRAG_REGION_DIRECT_TARGET_ONLY"] = True

    # 窗口控制（最小化 / 最大化 / 关闭）交给 Windows 原生标题栏，网页里不再画第二套按钮。
    # 之前 frameless=True 时，全屏还原会把 FormBorderStyle 恢复成带系统标题栏的样式，
    # 出现「系统标题栏 + 自绘标题栏」双层栏；正式使用系统边框后行为一致且可预期。
    api = JsApi()

    # 安全护栏：pywebview 会递归展开 js_api 的所有公开非函数属性
    # （见 webview/util.py 的 get_functions），一旦持有可能递归的对象就会卡死窗口。
    bad_attrs = [n for n in dir(api) if not n.startswith("_") and not callable(getattr(api, n, None))]
    if bad_attrs:
        log(f"警告：JsApi 存在公开的非函数属性，可能导致卡死：{bad_attrs}")

    window = webview.create_window(
        f"{config.APP_NAME} · 本地阅读器",
        start_url,
        js_api=api,
        frameless=False,
        easy_drag=False,
        width=int(win_cfg.get("w", DEFAULT_W)),
        height=int(win_cfg.get("h", DEFAULT_H)),
        # px/py 是 Win32 物理像素，交给 create_window 的 x/y；w/h 仍是逻辑像素
        x=int(win_cfg["px"]) if win_cfg.get("px") is not None else None,
        y=int(win_cfg["py"]) if win_cfg.get("py") is not None else None,
        fullscreen=bool(win_cfg.get("fullscreen")),
        min_size=(MIN_W, MIN_H),
    )
    # 记到模块级（不是 JsApi 属性），供原生对话框使用
    from app import api as api_module

    api_module.set_window(window)

    def _navigate(bid: str):
        """运行中收到新文件时，把窗口提到最前并跳到对应书籍。"""
        import json as _json

        from app import win32

        try:
            win32.bring_to_front()
        except Exception as e:
            log(f"置顶窗口失败：{e}")
        try:
            window.evaluate_js(f"window.__inkreadOpen && window.__inkreadOpen({_json.dumps(bid)})")
        except Exception as e:
            log(f"通知前端打开书籍失败：{e}")

    httpd.ctx.navigate = _navigate

    if open_id:
        # 从资源管理器「用墨读打开」时，确保窗口出现在最前面，别被别的程序盖住
        import threading
        import time as _time

        from app import win32 as _win32

        def _front():
            _time.sleep(1.2)
            try:
                _win32.bring_to_front()
            except Exception:
                pass

        threading.Thread(target=_front, daemon=True).start()

    def _save_window_state():
        try:
            # 进度是内存态，关窗时必须先落盘，否则最后一次阅读位置会丢
            httpd.ctx.lib.flush()
            win = dict(httpd.ctx.settings.get("window") or {})
            # 全屏偏好由前端切换时即时保存；全屏/最大化状态下不覆盖普通窗口尺寸
            if not win.get("fullscreen"):
                from app import win32 as _w

                # 最小化时 GetWindowRect 给的是 159x27 / (-32000, -32000)，
                # 存下去下次启动窗口就跑到屏幕外。这时只留原来的几何不动。
                if _w.is_minimized():
                    log("窗口处于最小化状态，跳过保存尺寸与位置")
                else:
                    b = _w.bounds()
                    win["w"], win["h"] = int(window.width), int(window.height)
                    if b.get("w"):
                        win["px"], win["py"] = b["x"], b["y"]
            httpd.ctx.settings["window"] = win
            httpd.ctx.save_settings()
            log("窗口已关闭，尺寸、位置与全屏状态已保存")
        except Exception as e:
            log(f"保存窗口状态失败：{e}")
        _clear_instance()

    def _sweep_temp():
        """收拾上次异常退出的残局：没有它就没人删 _MEI，一次留 69 MB。"""
        try:
            from app.cleanup import sweep_stale_runtime

            res = sweep_stale_runtime()
            if res["removed"]:
                log("已清理 %d 个上次异常退出留下的临时目录，释放约 %.0f MB"
                    % (res["removed"], res["freed"] / 1e6))
        except Exception as e:
            log(f"清理临时目录失败（不影响使用）：{e}")

    window.events.closing += _save_window_state
    # 只在打包态清理：开发态没有 _MEI，跑了也是空转。
    # 放后台线程，几十个目录上千文件，同步跑会把启动拖慢十几秒。
    if getattr(sys, "frozen", False):
        import threading as _threading

        _threading.Thread(target=_sweep_temp, daemon=True).start()

    log(f"开始创建窗口（后端 {gui or '自动'}）")
    webview.start(debug=debug, gui=gui)
    _clear_instance()
    log("已退出")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback

        from app.log import log

        log("启动失败：\n" + traceback.format_exc())
        sys.exit(1)
