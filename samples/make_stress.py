"""生成各格式的超长测试文本，统一输出到 samples/stress/。

用途：压力测试滚动模式（章节拼接窗口）、章节数上限、检索、目录树。

- stress-short-chapters.md  密集短章节（每节三四行，最容易触发补裁震荡）
- stress-novel.txt          400 章小说，纯文本无分章标记（按字数切）
- stress-long-md.md         60 节长章节 Markdown（含标题层级、表格、代码块）
- stress.epub               150 章 EPUB3，带目录
- stress.pdf                300 页 PDF，带文本层
- stress.cbz                60 页漫画压缩包
- stress-folder/            漫画文件夹（12 张）
"""
from __future__ import annotations

import shutil
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent
OUT = HERE / "stress"

POOL = [
    "雾从江面漫上来的时候，码头上的灯一盏一盏亮了。老周把最后一只木箱摞好，直起身，捶了捶后腰。",
    "他在这座港口活了五十七年，见过三十种雾，每一种的味道都不一样。今天的雾里有铁锈气，还有一点说不清的甜。",
    "年轻的记账员探进头来，又缩了回去，像是怕被这雾咬了一口。",
    "江面上的雾浓得像化不开的豆浆，只有航标灯在雾墙后面一明一灭。",
    "他忽然想起父亲临终前的话：起雾的日子，别去看水。",
    "可是不去看水，又怎么看得清自己这一辈子呢。",
    "货单上的数字一排排压下来，压得人喘不过气，像雾压着江面。",
    "远处传来汽笛，闷闷的，一声接一声，是那种从水底下冒出来的声音。",
    "老周把马灯举高了些，光晕在雾里散成一团黄，照不见三米之外。",
    "他知道再往前就是三号仓，可脚下的木板在雾里看着一模一样，走错一步就是水。",
]


def para(i: int) -> str:
    return POOL[i % len(POOL)]


def short_chapters_md(path: Path, sections: int = 600) -> None:
    lines = ["# 超长笔记（密集短章节）", "", "每个小标题都独立成章，用来压测滚动拼接。", ""]
    for i in range(1, sections + 1):
        lines += [f"## 第 {i} 节 记录", "", para(i), para(i + 3), "- 要点一", "- 要点二", ""]
    path.write_text("\n".join(lines), "utf-8")


def novel_txt(path: Path, chapters: int = 400) -> None:
    lines = ["长夜航标", "作者：沈砚", ""]
    for i in range(1, chapters + 1):
        lines += [f"第{i}章 雾里的第{i}次潮", ""]
        for k in range(8):
            lines += [para(i * 7 + k), ""]
    path.write_text("\n".join(lines), "utf-8")


def long_md(path: Path, sections: int = 60) -> None:
    lines = ["# 长章节文档", "", "每节内容较长，用来测长章节下滚动窗口的裁剪。", ""]
    for i in range(1, sections + 1):
        lines += [f"## 第 {i} 章 长节", ""]
        for k in range(28):
            lines += [para(i * 3 + k), ""]
        if i % 10 == 0:
            lines += ["| 项目 | 数值 |", "| --- | --- |", "| 章节 | %d |" % i, "| 字数 | 约 2000 |", ""]
        if i % 15 == 0:
            lines += ["```python", "def f(n):", "    return n * 2", "```", ""]
        lines += ["> 引用：这一段用于测试引用块排版。", "", "---", ""]
    path.write_text("\n".join(lines), "utf-8")


def epub(path: Path, chapters: int = 150) -> None:
    cover = Image.new("RGB", (600, 850), (38, 52, 74))
    d = ImageDraw.Draw(cover)
    d.rectangle([28, 28, 572, 822], outline=(232, 226, 212), width=3)
    try:
        f = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 46)
        d.text((80, 360), "长夜航标", fill=(240, 236, 226), font=f)
    except Exception:
        pass
    items, spine, nav, files = [], [], [], []
    for i in range(1, chapters + 1):
        body = "".join(f"<p>{para(i * 5 + k)}</p>" for k in range(10))
        files.append((
            f"chap{i}.xhtml",
            '<?xml version="1.0" encoding="utf-8"?>\n'
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第%d章</title></head>'
            '<body><h1>第%d章 雾里的第%d次潮</h1>%s</body></html>' % (i, i, i, body),
        ))
        items.append(f'<item id="c{i}" href="chap{i}.xhtml" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="c{i}"/>')
        nav.append(f'<li><a href="chap{i}.xhtml">第{i}章</a></li>')

    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pid">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        '<dc:title>长夜航标（超长测试）</dc:title><dc:creator>沈砚</dc:creator>'
        '<dc:language>zh-CN</dc:language>'
        '<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>'
        '<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        '<item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/>'
        + "".join(items) + "</manifest><spine>" + "".join(spine) + "</spine></package>"
    )
    navdoc = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
        "<head><title>目录</title></head><body><nav epub:type=\"toc\"><ol>"
        + "".join(nav) + "</ol></nav></body></html>"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" '
        'media-type="application/oebps-package+xml"/></rootfiles></container>'
    )
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr("META-INF/container.xml", container)
        zf.writestr("OEBPS/content.opf", opf)
        zf.writestr("OEBPS/nav.xhtml", navdoc)
        buf = path.parent / "_cover_tmp.png"
        cover.save(buf)
        zf.write(buf, "OEBPS/cover.png")
        buf.unlink()
        for name, text in files:
            zf.writestr(f"OEBPS/{name}", text)


def pdf(path: Path, pages: int = 300) -> None:
    import pymupdf as fitz

    doc = fitz.open()
    for i in range(1, pages + 1):
        page = doc.new_page(width=595, height=842)
        page.insert_text((60, 70), f"第 {i} 页 / 共 {pages} 页", fontname="china-s", fontsize=13)
        y = 110
        for k in range(14):
            rect = fitz.Rect(60, y, 535, y + 46)
            page.insert_textbox(rect, para(i * 4 + k), fontname="china-s", fontsize=10.5, lineheight=1.5)
            y += 48
    doc.save(path)
    doc.close()


def comic(path: Path, pages: int = 60, folder: Path | None = None) -> None:
    def page_img(idx: int) -> Image.Image:
        im = Image.new("RGB", (800, 1200), (244, 241, 234))
        d = ImageDraw.Draw(im)
        d.rectangle([20, 20, 780, 1180], outline=(60, 60, 60), width=3)
        for k in range(3):
            top = 60 + k * 360
            d.rectangle([50, top, 750, top + 320], outline=(90, 90, 90), width=2)
            d.text((70, top + 20), f"P{idx} 第{k + 1}格", fill=(30, 30, 30))
        d.ellipse([560, 1000, 740, 1140], fill=(200, 180, 150))
        return im

    tmp = path.parent / "_comic_tmp"
    tmp.mkdir(exist_ok=True)
    names = []
    for i in range(1, pages + 1):
        p = tmp / f"{i:03d}.jpg"
        page_img(i).save(p, quality=72)
        names.append(p)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as zf:
        for p in names:
            zf.write(p, p.name)
    if folder:
        folder.mkdir(exist_ok=True)
        for p in names[:12]:
            shutil.copy2(p, folder / p.name)
    shutil.rmtree(tmp, ignore_errors=True)


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)

    short_chapters_md(OUT / "超长笔记-密集短章节.md")
    novel_txt(OUT / "超长小说-400章.txt")
    long_md(OUT / "超长文档-长章节.md")
    epub(OUT / "超长小说-150章.epub")
    pdf(OUT / "超长PDF-300页.pdf")
    comic(OUT / "超长漫画-60页.cbz", folder=OUT / "超长漫画文件夹")

    for p in sorted(OUT.rglob("*")):
        if p.is_file():
            print(f"{p.relative_to(OUT)}  {p.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
