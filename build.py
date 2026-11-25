"""打包单文件 exe（Windows）。

用法：
    <venv>/Scripts/python.exe build.py           # 完整版，含 PDF，约 44 MiB
    <venv>/Scripts/python.exe build.py --lite    # 精简版，不含 PDF，约 24 MiB
产物：
    dist/墨读.exe / dist/墨读-lite.exe
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NAME = "墨读"


def main() -> int:
    # --lite 或 INKREAD_LITE=1 打不含 PyMuPDF 的精简版，体积回到约 24 MiB
    lite = "--lite" in sys.argv[1:] or os.environ.get("INKREAD_LITE") == "1"
    # INKREAD_CONSOLE=1：保留控制台窗口，用于排查打包后启动即退的问题
    console = os.environ.get("INKREAD_CONSOLE") == "1"
    name = f"{NAME}-lite" if lite else NAME
    if console:
        name += "-dbg"
    icon = ROOT / "assets" / "icon.ico"
    if not icon.exists():
        try:
            subprocess.run([sys.executable, str(ROOT / "tools" / "make_icon.py")], check=True)
        except Exception as e:
            print("图标生成失败（继续打包）：", e)

    args = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean",
        "--onefile",
        "--windowed" if not console else "--console",
        "--name", name,
        "--add-data", f"{ROOT / 'web'}{os.pathsep}web",
        "--additional-hooks-dir", str(ROOT / "tools" / "hooks"),
        "--collect-data", "opencc",               # 仅词典数据，不重复收集源码与元数据
        "--hidden-import", "markdown.extensions.extra",
        "--hidden-import", "markdown.extensions.sane_lists",
        "--hidden-import", "markdown.extensions.toc",
        "--hidden-import", "webview.platforms.edgechromium",
        "--hidden-import", "webview.platforms.winforms",
        "--optimize", "1",
    ]
    # 依赖链上被顺带拖进来、但本程序永远走不到的模块（逐个核实过引入点）：
    #   cryptography  仅在 webview 生成自签名证书时导入，本地服务走 http，不需要；
    #                它还会连坐带入 os 自带的 libssl/libcrypto 两个 DLL。
    #   lxml          bleach/bs4 的可选加速解析后端，缺失时自动退回纯 Python 解析器。
    #   fontTools     pymupdf 写回字体子集时的 fallback，本程序只读 PDF。
    #   zopfli        fontTools 的 woff 压缩依赖。
    #   setuptools     只服务于 cryptography 的构建期导入链；
    #   pydoc          帮助文档数据，界面中无入口。
    #   cffi 不能排除：pythonnet→clr_loader 靠它调 .NET 运行时，删了窗口直接起不来。
    excludes = [
        "cryptography",
        "lxml", "fontTools", "zopfli",
        "setuptools", "pydoc", "pydoc_data",
        # Windows x64/WebView2 不需要这些可选后端和图片科学计算栈
        "numpy", "PIL", "tkinter",
        "webview.platforms.android", "webview.platforms.cef",
        "webview.platforms.cocoa", "webview.platforms.gtk",
        "webview.platforms.mshtml", "webview.platforms.qt",
    ]
    for m in excludes:
        args += ["--exclude-module", m]
    if lite:
        # 运行时 PdfBook 会捕获 ImportError 并给出可读提示
        args += ["--exclude-module", "pymupdf"]
        print("精简版：不含 PDF 组件，目标体积约 24 MiB")
    else:
        # PDF 渲染：pymupdf 的原生 DLL 与扩展必须一起带进单文件包
        args += ["--collect-binaries", "pymupdf", "--collect-submodules", "pymupdf"]
    if icon.exists():
        args += ["--icon", str(icon)]
    args.append(str(ROOT / "main.py"))

    print(" ".join(args[:8]), "...")
    return subprocess.run(args, cwd=ROOT).returncode


if __name__ == "__main__":
    sys.exit(main())
