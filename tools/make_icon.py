"""生成应用图标 assets/icon.ico。

设计：深靛渐变方底 + 象牙白的 M 形。
M 取「墨读」的首字母，同时是从侧面看一本摊开的书——两翼是书页，中间深 V 是书脊。
不用文字、不用双框：字在 16px 会糊成一团，双框会让图标看着像纪念币。
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "icon.ico"
LOGO = ROOT / "web" / "assets" / "logo.png"

S = 2048                 # 绘制分辨率，最后缩到各档
MARGIN = 0.012           # 四周留白，别让图形顶到边
CORNER_N = 4.6           # 超椭圆指数：4.6 接近 iOS 那种连续曲率，比圆角矩形更耐看

# 底盘：158° 三段渐变
C0 = np.array([30, 52, 84], dtype=np.float64)    # #1E3454
C1 = np.array([20, 36, 64], dtype=np.float64)    # #142440
C2 = np.array([16, 28, 51], dtype=np.float64)    # #101C33

INK_TOP = (249, 246, 239)
INK_BOT = (236, 231, 219)

STROKE = 11.0                   # 笔画宽度（按 100 的坐标系）

# M 的路径：左竖 → 四段二次贝塞尔 → 右竖
P = [(25, 76), (25, 33)]
BEZ = [
    ((25, 33), (25, 25), (32, 29.5)),
    ((32, 29.5), (41, 36), (50, 47)),
    ((50, 47), (59, 36), (68, 29.5)),
    ((68, 29.5), (75, 25), (75, 33)),
]
TAIL = (75, 76)


def bezier(p0, p1, p2, n=40):
    out = []
    for i in range(1, n + 1):
        t = i / n
        u = 1 - t
        out.append((
            u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
            u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
        ))
    return out


def m_points():
    pts = list(P)
    for p0, p1, p2 in BEZ:
        pts += bezier(p0, p1, p2)
    pts.append(TAIL)
    return [(x / 100 * S, y / 100 * S) for x, y in pts]


def build_base():
    """渐变底 + 左上角柔光，返回 (rgb, 覆盖率)。"""
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float64)
    u = (xx / (S - 1)) - 0.5
    v = (yy / (S - 1)) - 0.5

    # 158°：方向向量 (sin158, -cos158) ≈ (0.375, 0.927)
    t = np.clip(0.5 + (0.375 * u + 0.927 * v) / 1.30, 0, 1)[..., None]
    rgb = np.where(
        t < 0.5,
        C0 + (C1 - C0) * (t / 0.5),
        C1 + (C2 - C1) * ((t - 0.5) / 0.5),
    )

    # 左上柔光：让纯色块有一点「光从上面来」的体积感
    d = np.sqrt(((u + 0.32) / 1.05) ** 2 + ((v + 0.48) / 0.95) ** 2)
    glow = np.clip(1 - d, 0, 1) ** 2 * 0.115
    rgb = rgb * (1 - glow[..., None]) + 255 * glow[..., None]

    # 超椭圆覆盖率（边缘做 1.2px 过渡，缩放后自带抗锯齿）
    r = 0.5 - MARGIN / 2
    q = ((np.abs(u) / r) ** CORNER_N + (np.abs(v) / r) ** CORNER_N) ** (1.0 / CORNER_N)
    cover = np.clip((1.0 - q) / (1.2 / S) + 0.5, 0, 1)

    return np.clip(rgb, 0, 255), cover


def build_m():
    """把 M 画成一张 8 位蒙版。"""
    layer = Image.new("L", (S, S), 0)
    d = ImageDraw.Draw(layer)
    w = STROKE / 100 * S
    pts = m_points()
    d.line(pts, fill=255, width=int(round(w)), joint="curve")
    for x, y in (pts[0], pts[-1]):
        rad = w / 2
        d.ellipse([x - rad, y - rad, x + rad, y + rad], fill=255)
    return layer


def compose():
    rgb, cover = build_base()
    m = np.array(build_m(), dtype=np.float64) / 255.0

    # 图形给一点点上下渐变，避免整块死白
    yy = (np.mgrid[0:S, 0:S][0] / (S - 1))[..., None]
    ink = np.array(INK_TOP) + (np.array(INK_BOT) - np.array(INK_TOP)) * yy

    out = rgb * (1 - m[..., None]) + ink * m[..., None]
    arr = np.dstack([np.clip(out, 0, 255), cover * 255]).astype(np.uint8)
    return Image.fromarray(arr, "RGBA")


def main():
    img = compose()

    sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
    frames = []
    for s in sizes:
        small = img.resize((s, s), Image.LANCZOS)
        # 小尺寸轻微提高对比，抵消缩小后的发虚
        if s <= 32:
            a = np.array(small, dtype=np.float64)
            a[..., :3] = np.clip((a[..., :3] - 128) * 1.06 + 128, 0, 255)
            small = Image.fromarray(a.astype(np.uint8), "RGBA")
        frames.append(small)

    OUT.parent.mkdir(exist_ok=True)
    frames[-1].save(OUT, format="ICO", sizes=[(s, s) for s in sizes])
    img.resize((256, 256), Image.LANCZOS).save(LOGO)

    print("图标已生成：", OUT, "尺寸", sizes)
    print("站点 logo：", LOGO)


if __name__ == "__main__":
    main()
