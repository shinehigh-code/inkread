"""后端冒烟测试：起本地服务，逐个格式走通 API。"""
from __future__ import annotations

import json
import os
import shutil
import sys
import urllib.request
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 每次跑都从干净的数据目录开始，避免上一轮测试加进去的书影响数量断言
_TESTDATA = ROOT / ".testdata"
if _TESTDATA.exists():
    import shutil

    shutil.rmtree(_TESTDATA, ignore_errors=True)

os.environ["INKREAD_HOME"] = str(_TESTDATA)

from app.server import serve  # noqa: E402

httpd, port = serve()
BASE = f"http://127.0.0.1:{port}"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

passed, failed = [], []


def check(name: str, cond: bool, detail: str = ""):
    (passed if cond else failed).append(name)
    print(("PASS " if cond else "FAIL ") + name + (f"  | {detail}" if detail and not cond else ""))


def get(path: str):
    import urllib.error

    try:
        with _opener.open(BASE + path, timeout=10) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "")


def post(path: str, body: dict):
    import urllib.error

    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with _opener.open(req, timeout=10) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": raw[:200]}


# 1. 设置
st, settings = get("/api/settings")[0], json.loads(get("/api/settings")[1])
check("GET /api/settings", st == 200 and settings["theme"] == "light")

# 2. 添加样本
samples = ROOT / "samples"
paths = [
    str(samples / "novel_gbk.txt"),
    str(samples / "traditional_big5.txt"),
    str(samples / "notes.md"),
    str(samples / "demo.epub"),
    str(samples / "demo.pdf"),
    str(samples / "comic.cbz"),
    str(samples / "comic.7z"),
    str(samples / "comic_folder"),
]
st, res = post("/api/library/add", {"paths": paths})
check("POST /api/library/add", st == 200 and len(res["added"]) == len(paths) and not res["errors"], str(res.get("errors")))

books = json.loads(get("/api/library")[1])["books"]
by_kind = {}
for b in books:
    by_kind.setdefault(b["kind"], []).append(b)
check("书库含全部样例", len(books) == len(paths), str([b["title"] for b in books]))

# 2.1 隐私阅读：临时书籍可读，但不进入书架、不写进度
library_file = _TESTDATA / "library.json"
before_private = library_file.read_bytes()
st, private_res = post("/api/private/open", {"paths": [str(samples / "notes.md")]})
private_id = str(private_res.get("book", {}).get("id") or "")
private_info = json.loads(get(f"/api/book/{private_id}")[1]) if private_id else {}
private_books = json.loads(get("/api/library")[1])["books"]
check("隐私阅读临时打开", st == 200 and private_info.get("meta", {}).get("private") is True, str(private_res)[:120])
check("隐私阅读不进入书架", len(private_books) == len(paths) and all(b["id"] != private_id for b in private_books))
if private_id:
    st, _ = post(f"/api/book/{private_id}/progress", {"chapter": 0, "page": 2, "pct": 0.8})
    check("隐私阅读不写进度", st == 200 and library_file.read_bytes() == before_private)
    st, closed = post("/api/private/close", {"id": private_id})
    check("退出后释放隐私书籍", st == 200 and closed.get("ok") is True and get(f"/api/book/{private_id}")[0] == 400)

# 隐私 EPUB 的插图仍可读取，但解析目录在关闭后必须清理。
st, private_epub_res = post("/api/private/open", {"paths": [str(samples / "demo.epub")]})
private_epub_id = str(private_epub_res.get("book", {}).get("id") or "")
private_cache = None
if private_epub_id:
    private_ch = json.loads(get(f"/api/book/{private_epub_id}/chapter/0")[1])
    handle = httpd.ctx.lib.registry._d.get(private_epub_id)
    private_cache = getattr(handle, "cache", None)
    st_asset, data_asset, _ = get(f"/api/book/{private_epub_id}/asset/cover.png")
    check("隐私 EPUB 资源可读", "html" in private_ch and st_asset == 200 and len(data_asset) > 1000)
    check("隐私 EPUB 使用临时目录", private_cache is not None and Path(private_cache).is_dir(), str(private_cache))
    post("/api/private/close", {"id": private_epub_id})
    check("隐私 EPUB 临时目录已清理", private_cache is not None and not Path(private_cache).exists(), str(private_cache))

# 2.2 选中文字的离线基础翻译
st, tr = post("/api/translate", {"text": "隐私阅读不会保存阅读进度。"})
check("离线中译英", st == 200 and tr.get("direction") == "中 → 英" and "Private reading" in tr.get("text", ""), str(tr))
st, tr = post("/api/translate", {"text": "Hello, this is a local reader."})
check("离线英译中", st == 200 and tr.get("direction") == "英 → 中" and "本地阅读器" in tr.get("text", ""), str(tr))

# 2.3 阅读界面内随时切换无痕：保持同一书籍 id，书架与进度即时生效
switch_id = next((b["id"] for b in books if b["kind"] == "md"), None)
if switch_id:
    st, on = post("/api/private/set", {"id": switch_id, "enabled": True})
    shelf = json.loads(get("/api/library")[1])["books"]
    live = json.loads(get(f"/api/book/{switch_id}")[1])
    check("无痕切换保持同一书籍 id", st == 200 and on.get("id") == switch_id)
    check("无痕开启后从书架移除", all(b["id"] != switch_id for b in shelf))
    check("无痕开启后仍可继续阅读",
          live.get("meta", {}).get("private") is True and len(live.get("toc", [])) > 0)
    disk = json.loads(library_file.read_text("utf-8"))
    check("无痕开启抹掉磁盘上的书", switch_id not in disk.get("books", {}))
    before = library_file.read_bytes()
    post(f"/api/book/{switch_id}/progress", {"chapter": 1, "page": 3, "pct": 0.6})
    check("无痕期间不写进度", library_file.read_bytes() == before)

    st, off = post("/api/private/set", {"id": switch_id, "enabled": False})
    shelf2 = json.loads(get("/api/library")[1])["books"]
    live2 = json.loads(get(f"/api/book/{switch_id}")[1])
    check("退出无痕后重回书架", st == 200 and any(b["id"] == switch_id for b in shelf2))
    check("退出无痕后恢复正常标记", live2.get("meta", {}).get("private") is False)
    post(f"/api/book/{switch_id}/progress", {"chapter": 2, "page": 1, "pct": 0.5})
    st, fl = post("/api/flush", {})
    check("显式 flush 接口", st == 200 and fl.get("ok") is True)
    after = json.loads(library_file.read_text("utf-8"))
    check("退出无痕后恢复保存进度", after["books"][switch_id]["progress"]["chapter"] == 2)

    session_file = _TESTDATA / "session.json"
    check("退出无痕后清理恢复会话",
          session_file.exists() and not json.loads(session_file.read_text("utf-8")).get("pending"))

# 3. GBK 小说
novel = next((b for b in by_kind.get("txt", []) if b["fmt"] == "txt" and b["title"] == "雾港往事"), None)
if novel:
    ch = json.loads(get(f"/api/book/{novel['id']}/chapter/1")[1])
    check("GBK 小说解码+章节", "老周" in ch["html"] and ch["title"] == "第1章 雾中的航标", ch["title"])
    check("章节标题不重复出现", not ch["html"].startswith(f"<p>{ch['title']}</p>"), ch["html"][:60])
    hits = json.loads(get(f"/api/book/{novel['id']}/search?q=" + quote("航标灯"))[1])["results"]
    check("全文搜索", len(hits) >= 1)

# 4. Big5 繁体 + 繁简转换
trad = next((b for b in by_kind.get("txt", []) if b["title"] == "霧港往事"), None)
if trad:
    ch0 = json.loads(get(f"/api/book/{trad['id']}/chapter/1")[1])
    post("/api/settings", {"convert": "t2s"})
    ch1 = json.loads(get(f"/api/book/{trad['id']}/chapter/1")[1])
    check("Big5 解码", "碼頭" in ch0["html"])
    check("繁→简转换", "码头" in ch1["html"] and "霧" not in ch1["html"], ch1["html"][:80])
    post("/api/settings", {"convert": "none"})

# 5. Markdown：按标题分章，目录与章节总数必须严格一致（旧版两者不一致导致无法切章）
md = next((b for b in by_kind.get("md", [])), None)
if md:
    info = json.loads(get(f"/api/book/{md['id']}")[1])
    toc = info["toc"]
    chapters = [json.loads(get(f"/api/book/{md['id']}/chapter/{i}")[1]) for i in range(len(toc))]
    all_html = "\n".join(c["html"] for c in chapters)
    check("md 渲染表格/公式", "<table>" in all_html and "E_{tx}" in all_html and "katex" not in all_html)
    check("md 目录锚点", len(chapters[0].get("anchors", [])) >= 3)
    check("md 按标题分章", len(toc) >= 4, f"目录 {len(toc)} 项")
    check("md 章节总数与目录一致", all(c["total"] == len(toc) for c in chapters))
    check("md 章节标题与目录一致", [c["title"] for c in chapters] == [t["title"] for t in toc])

# 5b. 分章不能有行数上限：旧版只扫前 6000 行，长篇 400 章之后全被并进末章
from app.textproc import MAX_CHAPTERS, split_chapters

_long_lines = []
for _i in range(500):
    _long_lines.append(f"第{_i}章 标题{_i}")
    _long_lines.extend([""] + ["正文一段普通叙述，用来把行数撑过六千。"] * 12)
_long = "\n".join(_long_lines)
check("长文分章不被行数截断", len(_long.splitlines()) > 6000
      and len(split_chapters(_long)) == 500, f"{len(_long.splitlines())} 行 -> {len(split_chapters(_long))} 章")
check("分章总数有上限兜底", len(split_chapters("\n".join(f"第{i}章 t" for i in range(MAX_CHAPTERS + 500)))) == MAX_CHAPTERS)

# 6. EPUB
epub = next((b for b in by_kind.get("epub", [])), None)
if epub:
    info = json.loads(get(f"/api/book/{epub['id']}")[1])
    check("epub 目录", [t["title"] for t in info["toc"]][:1] == ["第一章 铁锈味的雾"])
    ch = json.loads(get(f"/api/book/{epub['id']}/chapter/0")[1])
    check("epub 净化脚本", "<script>" not in ch["html"] and "alert" not in ch["html"])
    check("epub 图片重写", f"/api/book/{epub['id']}/asset/cover.png" in ch["html"])
    check("epub 外链图片置空", 'src="http' not in ch["html"])
    check("epub 内链转 data-goto", "data-goto" in ch["html"])
    st, data, ctype = get(f"/api/book/{epub['id']}/cover")
    check("epub 封面", st == 200 and ctype == "image/png" and len(data) > 1000)
    st, data, ctype = get(f"/api/book/{epub['id']}/asset/cover.png")
    check("epub 资源服务", st == 200 and len(data) > 1000)

# 7. 漫画 cbz / 7z / 文件夹
for b in by_kind.get("comic", []):
    st, data, ctype = get(f"/api/book/{b['id']}/page/0")
    check(f"漫画取页 {b['fmt']}", st == 200 and ctype == "image/png" and len(data) > 5000)
    info = json.loads(get(f"/api/book/{b['id']}")[1])
    check(f"漫画页数 {b['fmt']}", info["meta"]["pages"] == 8, str(info["meta"].get("pages")))
    st, data, ctype = get(f"/api/book/{b['id']}/cover")
    check(f"漫画封面 {b['fmt']}", st == 200)

# 7.1 PDF：按页渲染、大纲目录与封面
pdf = next((b for b in by_kind.get("pdf", [])), None)
if pdf:
    check("pdf 页数", pdf["pages"] == 3, str(pdf.get("pages")))
    pinfo = json.loads(get(f"/api/book/{pdf['id']}")[1])
    check("pdf 大纲目录", len(pinfo["toc"]) == 3 and pinfo["toc"][0]["title"] == "第一章 概述",
          str(pinfo["toc"])[:120])
    st, data, ctype = get(f"/api/book/{pdf['id']}/page/0")
    check("pdf 页面渲染", st == 200 and ctype == "image/png" and len(data) > 1000, str(st))
    st, data, ctype = get(f"/api/book/{pdf['id']}/cover")
    check("pdf 封面", st == 200 and ctype == "image/png")

# 8. 进度与书签
if novel:
    st, r = post(f"/api/book/{novel['id']}/progress", {"chapter": 2, "page": 3, "pct": 0.42})
    check("保存进度", st == 200 and r["progress"]["chapter"] == 2)
    st, r = post(f"/api/book/{novel['id']}/bookmarks", {"chapter": 2, "label": "测试书签", "excerpt": "雾从江面漫上来"})
    check("添加书签", st == 200 and len(r["bookmarks"]) == 1)
    st, r = post(f"/api/book/{novel['id']}/bookmarks/delete", {"id": r["bookmarks"][0]["id"]})
    check("删除书签", len(r["bookmarks"]) == 0)

# 9. 安全：静态路径穿越
st, _, _ = get("/assets/../app/config.py")
check("静态路径穿越被拒", st == 403, str(st))

# 10. 运行中打开文件（「用墨读打开」第二个文件时走这条）
st, raw, _ = get("/api/ping")
r = json.loads(raw)
check("实例存活探测", st == 200 and r.get("ok") is True, str(r)[:80])

new_book = ROOT / "samples" / "cli_open.md"
new_book.write_text("# 命令行打开测试\n\n这一章用来验证从外部打开文件。\n", "utf-8")
st, r = post("/api/open-file", {"paths": [str(new_book)]})
check("运行中打开文件", st == 200 and r.get("id") and r["added"][0]["title"] == "命令行打开测试", str(r)[:120])
check("返回跳转用的书籍 id", st == 200 and len(str(r.get("id"))) == 12, str(r.get("id")))

st, r = post("/api/open-file", {"paths": []})
check("空路径被拒", st == 400, str(st))

st, r = post("/api/open-file", {"paths": [str(ROOT / "samples" / "不存在.epub")]})
check("无效路径被拒", st == 400 and "不存在" in str(r), str(r)[:80])
try:
    new_book.unlink()
except OSError:
    pass

# 11. 设置迁移：旧默认值升级，自定义值保持不变
from app.server import Ctx  # noqa: E402

settings_file = _TESTDATA / "settings.json"
settings_file.write_text(json.dumps({"theme": "paper", "size": 19, "lineHeight": 1.9, "width": 760, "para": 0.9}), "utf-8")
migrated = Ctx().settings
check("旧版默认排版自动升级", migrated["size"] == 18 and migrated["weight"] == 400 and migrated["width"] == 780)
check("旧主题名迁移到 light", migrated["theme"] == "light", migrated["theme"])
settings_file.write_text(json.dumps({"theme": "night", "size": 22}), "utf-8")
check("旧暗色主题迁移到 dark", Ctx().settings["theme"] == "dark")
settings_file.write_text(json.dumps({"theme": "paper", "size": 22, "lineHeight": 1.9, "width": 760, "para": 0.9}), "utf-8")
custom = Ctx().settings
check("旧版自定义排版保持不变", custom["size"] == 22 and custom["lineHeight"] == 1.9 and custom["width"] == 760)

# 12. 无痕会话的崩溃恢复：强杀后重启不能把书弄丢
import tempfile  # noqa: E402
from app.library import Library  # noqa: E402

with tempfile.TemporaryDirectory() as td:
    os.environ["INKREAD_HOME"] = td
    from app.config import data_dir

    data_dir()
    lib1 = Library()
    added = lib1.add([str(samples / "notes.md")])["added"]
    crash_id = added[0]["id"]
    lib1.set_private(crash_id, True)
    sf = Path(td) / "session.json"
    check("无痕隐藏写入恢复会话",
          sf.exists() and crash_id in json.loads(sf.read_text("utf-8")).get("pending", {}))
    lib2 = Library()  # 模拟进程被强杀后重新启动
    check("强杀重启后书自动回到书架", crash_id in lib2.data["books"])
    check("恢复后不带旧进度", lib2.data["books"][crash_id]["progress"]["pct"] == 0.0)
    lib1._stop.set()
    lib2._stop.set()
os.environ["INKREAD_HOME"] = str(_TESTDATA)

# 13. 缓存占用统计与手动清空
st, cs = get("/api/cache")[0], json.loads(get("/api/cache")[1])
check("缓存占用统计", st == 200 and "parseBytes" in cs and cs["limit"] > 0, str(cs))
st, cc = post("/api/cache/clear", {})
check("清空解析缓存", st == 200 and "removed" in cc and "stats" in cc, str(cc))

# 14. 跨书全文检索
st, sr = get("/api/search/all?q=" + quote("航标灯"))[0], json.loads(get("/api/search/all?q=" + quote("航标灯"))[1])
check("跨书检索命中小说正文", st == 200 and len(sr["results"]) >= 1, str(sr)[:160])
st, raw_pdf_hit, _ = get("/api/search/all?q=" + quote("PDF 测试"))
pdf_hits = json.loads(raw_pdf_hit)["results"]
check("跨书检索覆盖 PDF 文字层", st == 200 and any("PDF" in r["chapterTitle"] or "PDF" in r["title"] for r in pdf_hits), str(pdf_hits)[:160])
st, empty_hit, _ = get("/api/search/all?q=")
check("空关键词返回空结果", st == 200 and json.loads(empty_hit)["results"] == [])

# 15. 摘录：保存、持久化、导出、删除，且无痕阅读拒绝落盘
st, ex = post("/api/excerpts", {"bid": novel["id"], "title": novel["title"],
                                "chapter": "第1章", "text": "雾从江面漫上来"})
check("保存摘录", st == 200 and len(ex["items"]) == 1, str(ex)[:120])
eid = ex["items"][0]["id"]
st, ex2 = get("/api/excerpts")[0], json.loads(get("/api/excerpts")[1])
check("摘录持久化", st == 200 and len(ex2["items"]) == 1)
st, exp = post("/api/excerpts/export", {})
check("导出摘录 Markdown", st == 200 and exp.get("count") == 1
      and Path(exp["path"]).is_file() and "雾从江面" in Path(exp["path"]).read_text("utf-8"), str(exp))
st, ex3 = post("/api/excerpts/delete", {"id": eid})
check("删除摘录", st == 200 and len(ex3["items"]) == 0)
st, pr2 = post("/api/private/open", {"paths": [str(samples / "notes.md")]})
deny_id = pr2["book"]["id"]
st, denied = post("/api/excerpts", {"bid": deny_id, "text": "不该被保存"})
check("无痕阅读拒绝保存摘录", st == 400, str(denied))
post("/api/private/close", {"id": deny_id})

# 16. 正文编辑：新建文档、读写源文件、编码回退、写前备份、目录重建
def _chapter_count(meta: dict) -> int:
    c = meta.get("chapters")
    return c if isinstance(c, int) else len(c or [])


st, created = post("/api/library/create", {"title": "冒烟新稿", "fmt": "md"})
new_id = str(created.get("book", {}).get("id") or "")
check("新建 Markdown 文档并入书架",
      st == 200 and bool(new_id) and _chapter_count(created["book"]) == 1, str(created)[:160])

st, raw = get(f"/api/book/{new_id}/text")[0], json.loads(get(f"/api/book/{new_id}/text")[1])
check("新建文档可直接读正文", st == 200 and "冒烟新稿" in raw["text"], str(raw)[:120])

st, wr = post(f"/api/book/{new_id}/text", {"text": raw["text"] + "\n## 第二节\n\n写入内容。\n"})
check("正文写回源文件并重建目录",
      st == 200 and wr.get("ok") and _chapter_count(wr["meta"]) == 2, str(wr)[:160])

# GBK 样例：换成临时副本再改，避免污染仓库里的样例文件
gbk_copy = _TESTDATA / "gbk_copy.txt"
shutil.copy(samples / "novel_gbk.txt", gbk_copy)
st, gbk_add = post("/api/library/add", {"paths": [str(gbk_copy)]})
gbk_id = gbk_add["added"][0]["id"]
st, g = get(f"/api/book/{gbk_id}/text")[0], json.loads(get(f"/api/book/{gbk_id}/text")[1])
check("GBK 正文按原编码读出", st == 200 and g["encoding"].lower() in ("gbk", "gb18030"), g["encoding"])

st, g2 = post(f"/api/book/{gbk_id}/text", {"text": g["text"]})
check("写回保持原编码", st == 200 and g2["encoding"].lower() in ("gbk", "gb18030"), g2["encoding"])

st, g3 = post(f"/api/book/{gbk_id}/text", {"text": g["text"] + "\n补一行表情符号 😀\n"})
st, back = get(f"/api/book/{gbk_id}/text")[0], json.loads(get(f"/api/book/{gbk_id}/text")[1])
check("写回后能原样读回（含表情符号）", st == 200 and "😀" in back["text"], str(back["text"][-40:]))
check("写回前留下备份文件",
      bool(g3.get("backup")) and Path(g3["backup"]).is_file(), str(g3.get("backup")))

# 编码回退本身按函数验证：GB18030 能装下全部 Unicode，换成 GBK 才真的写不出
from app.handlers import _encode_for_write  # noqa: E402

_gbk_bytes, gbk_used = _encode_for_write("中文正文", "gbk")
check("能写出的中文仍按原编码落盘", gbk_used == "gbk" and _gbk_bytes == "中文正文".encode("gbk"), gbk_used)
_fb_bytes, fb_used = _encode_for_write("表情 😀", "gbk")
check("原编码写不出时退回 UTF-8",
      fb_used == "utf-8" and "表情 😀" in _fb_bytes.decode("utf-8"), fb_used)

# 不可编辑的格式与无痕阅读必须被挡住
pdf_book = by_kind["pdf"][0]
st, denied_pdf = get(f"/api/book/{pdf_book['id']}/text")[0], None
check("PDF 拒绝编辑正文", st == 400, str(st))
st, pv2 = post("/api/private/open", {"paths": [str(samples / "notes.md")]})
st, _ = get(f"/api/book/{pv2['book']['id']}/text")[0], None
check("无痕阅读拒绝编辑正文", st == 400, str(st))
post("/api/private/close", {"id": pv2["book"]["id"]})
post("/api/library/remove", {"id": new_id})
post("/api/library/remove", {"id": gbk_id})

# 窗口几何：最小化时 Windows 回报 159x27 / (-32000,-32000)，存进设置会让
# 下次启动的窗口跑到屏幕外，表现为「双击了但界面不出来」。读回来必须过滤掉。
import main  # noqa: E402

_poisoned = main._resolve_geometry({"w": 159, "h": 27, "fullscreen": False, "px": -32000, "py": -32000})
check("最小化时写入的窗口尺寸被换成默认值",
      _poisoned.get("w") == main.DEFAULT_W and _poisoned.get("h") == main.DEFAULT_H,
      str(_poisoned))
check("屏幕外的窗口位置被丢弃", "px" not in _poisoned and "py" not in _poisoned, str(_poisoned))
check("坏几何仍保留全屏偏好", _poisoned.get("fullscreen") is False, str(_poisoned))
_good = main._resolve_geometry({"w": 1180, "h": 780, "px": 200, "py": 120})
check("正常窗口几何原样保留",
      _good.get("w") == 1180 and _good.get("px") == 200 and _good.get("py") == 120, str(_good))
_off = main._resolve_geometry({"w": 1180, "h": 780, "px": 9000, "py": 300})
check("尺寸合法但位置出屏时只丢位置",
      _off.get("w") == 1180 and "px" not in _off, str(_off))

# 异常退出留下的 _MEI 解压目录：只删「属于墨读 + 够旧 + 没人锁」的
import time as _time  # noqa: E402

from app.cleanup import sweep_stale_runtime  # noqa: E402

_fake_tmp = _TESTDATA / "fake_temp"
_fake_tmp.mkdir(parents=True, exist_ok=True)


def _make_mei(name: str, ours: bool, age: float):
    d = _fake_tmp / name
    d.mkdir(parents=True, exist_ok=True)
    if ours:
        (d / "web" / "assets" / "js").mkdir(parents=True, exist_ok=True)
        (d / "web" / "assets" / "js" / "main.js").write_text("//", "utf-8")
    (d / "python313.dll").write_text("x", "utf-8")
    ts = _time.time() - age
    os.utime(d, (ts, ts))  # 必须在写完子文件之后设，否则会被刷新
    return d


_old = _make_mei("_MEI_test_old", True, 7200)
_fresh = _make_mei("_MEI_test_fresh", True, 10)
_other = _make_mei("_MEI_test_other", False, 7200)
_self = _make_mei("_MEI_test_self", True, 7200)

# 只有 web/assets 目录、没有 main.js 的，不能当成墨读（别的 pywebview 应用长这样）
_look = _fake_tmp / "_MEI_test_lookalike"
(_look / "web" / "assets").mkdir(parents=True, exist_ok=True)
(_look / "python313.dll").write_text("x", "utf-8")
_look_ts = _time.time() - 7200
os.utime(_look, (_look_ts, _look_ts))

_res = sweep_stale_runtime(root=str(_fake_tmp), min_age=300, skip=(str(_self),))
check("陈旧且属于墨读的临时目录被清掉", not _old.exists(), str(_old))
check("刚解压的目录不动", _fresh.exists(), str(_fresh))
check("不属于墨读的目录不动", _other.exists(), str(_other))
check("当前进程自己的目录不动", _self.exists(), str(_self))
check("只有 web/assets 但没 main.js 的不算墨读", _look.exists(), str(_look))
check("清理返回删除数量", _res["removed"] == 1 and _res["freed"] > 0, str(_res))

print(f"\n===== {len(passed)} 通过, {len(failed)} 失败 =====")
if failed:
    print("失败项：", failed)
httpd.shutdown()
sys.exit(1 if failed else 0)
