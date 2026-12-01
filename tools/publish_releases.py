"""按版本批量发 GitHub Release：建 tag → 建/改 Release → 传 exe。

令牌只从环境变量读，不落盘：

    # bash
    GH_TOKEN=ghp_xxx python tools/publish_releases.py
    # PowerShell
    $env:GH_TOKEN="ghp_xxx"; python tools/publish_releases.py

可选：
    --only v1.5.8     只处理指定版本（可重复，逗号分隔）
    --text-only       只改已有版本的说明文字，不推送、不发新版本
    --dry-run         只打印计划

说明文字在 tools/release_notes.py 里改。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_notes as RN  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
API = "https://api.github.com"
REPO = os.environ.get("REPO_NAME", "inkread").strip()


def env(*names: str) -> str:
    for n in names:
        v = os.environ.get(n, "").strip()
        if v:
            return v
    return ""


TOKEN = env("GH_TOKEN", "GITHUB_TOKEN")
DRY = "--dry-run" in sys.argv
ONLY = set()
for i, a in enumerate(sys.argv):
    if a == "--only" and i + 1 < len(sys.argv):
        ONLY = {x.strip() for x in sys.argv[i + 1].split(",") if x.strip()}
TEXT_ONLY_MODE = "--text-only" in sys.argv


def call(method: str, url: str, data=None, raw: bytes | None = None):
    headers = {
        "Authorization": f"Bearer {TOKEN}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "inkread-release",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    body = None
    if raw is not None:
        body = raw
        headers["Content-Type"] = "application/octet-stream"
    elif data is not None:
        body = json.dumps(data).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            text = r.read().decode("utf-8", "replace")
            return r.status, (json.loads(text) if text.strip().startswith(("{", "[")) else text)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def step(msg: str):
    print(f"\n--- {msg}", flush=True)


def push_main(owner: str) -> bool:
    remote = f"https://{owner}:{TOKEN}@github.com/{owner}/{REPO}.git"
    r = subprocess.run(["git", "push", remote, "main:main", "--quiet"], cwd=ROOT)
    if r.returncode != 0:
        print("推送失败：检查令牌 scope（需要 repo）")
        return False
    return True


def asset_name(tag: str) -> str:
    # GitHub 会剥掉中文附件名，这里统一用 ASCII
    return f"inkread-{tag}-windows-x64.exe"


def ensure_tag(owner: str, tag: str, commit: str) -> str:
    """确保 tag 在远端存在，返回完整 SHA。

    GitHub 的 target_commitish 只认分支名或完整 SHA，短 SHA 会 422，
    所以先把 tag 推上去，建 Release 时就只是引用已有 tag。
    """
    full = subprocess.run(["git", "rev-parse", commit], cwd=ROOT,
                          capture_output=True, text=True)
    sha = full.stdout.strip()
    if full.returncode != 0 or not sha:
        print(f"{tag}：解析不到提交 {commit}")
        return ""
    has = subprocess.run(["git", "rev-parse", "--verify", f"refs/tags/{tag}"],
                         cwd=ROOT, capture_output=True)
    if has.returncode != 0:
        subprocess.run(["git", "tag", tag, sha], cwd=ROOT, check=True)
        print(f"{tag}：本地打 tag → {sha[:7]}")
    remote = f"https://{owner}:{TOKEN}@github.com/{owner}/{REPO}.git"
    r = subprocess.run(["git", "push", remote, f"refs/tags/{tag}"], cwd=ROOT,
                       capture_output=True, text=True)
    if r.returncode != 0 and "up-to-date" not in (r.stderr or ""):
        print(f"{tag}：推 tag 失败 {r.stderr.strip()[:160]}")
    return sha


def upsert_release(owner: str, item: dict) -> dict | None:
    tag = item["tag"]
    body = RN.NOTES[tag]
    name = f"墨读 InkRead {tag}"

    st, rel = call("GET", f"{API}/repos/{owner}/{REPO}/releases/tags/{tag}")
    if st == 200:
        changed = rel.get("body") != body or rel.get("name") != name
        if changed:
            st2, rel2 = call("PATCH", f"{API}/repos/{owner}/{REPO}/releases/{rel['id']}",
                             {"name": name, "body": body})
            print(f"{tag}：说明已更新" if st2 == 200 else f"{tag}：更新失败 {st2}")
            return rel2 if st2 == 200 else rel
        print(f"{tag}：已有，说明无变化")
        return rel

    payload = {
        "tag_name": tag,
        "target_commitish": item.get("sha") or item.get("commit", "main"),
        "name": name,
        "body": body,
        "draft": False,
        "prerelease": False,
    }
    st, rel = call("POST", f"{API}/repos/{owner}/{REPO}/releases", payload)
    if st not in (200, 201):
        print(f"{tag}：创建失败 {st} {str(rel)[:200]}")
        return None
    print(f"{tag}：已创建 {rel['html_url']}")
    return rel


def upload(owner: str, rel: dict, item: dict) -> bool:
    tag = item["tag"]
    path = (ROOT / item["asset"]).resolve()
    if not path.exists():
        print(f"{tag}：找不到 {path}，跳过附件")
        return False
    size = path.stat().st_size
    want = asset_name(tag)

    st, assets = call("GET", f"{API}/repos/{owner}/{REPO}/releases/{rel['id']}/assets")
    if st == 200:
        for a in assets:
            if a["name"] == want and a["size"] == size:
                print(f"{tag}：附件已存在（{size // 1048576} MiB），跳过")
                return True
            if a["name"] == want:
                call("DELETE", f"{API}/repos/{owner}/{REPO}/releases/assets/{a['id']}")
                print(f"{tag}：删掉同名旧附件")

    upload_url = rel["upload_url"].split("{")[0]
    st, res = call("POST", f"{upload_url}?name={urllib.parse.quote(want)}", raw=path.read_bytes())
    if st not in (200, 201):
        print(f"{tag}：上传失败 {st} {str(res)[:200]}")
        return False
    print(f"{tag}：已上传 {size // 1048576} MiB → {res['browser_download_url']}")
    return True


def main() -> int:
    if not TOKEN:
        print("缺少 GH_TOKEN")
        return 2

    step("确认账号")
    st, me = call("GET", f"{API}/user")
    if st != 200:
        print("令牌无效或权限不足：", st, str(me)[:160])
        return 1
    owner = me["login"]
    print("账号：", owner, "  仓库：", REPO)
    if DRY:
        print("（dry-run，不做任何请求）")
        return 0

    step("更新仓库简介")
    st, _ = call("PATCH", f"{API}/repos/{owner}/{REPO}", {"description": RN.DESCRIPTION})
    print("ok" if st == 200 else f"失败 {st}")

    if not TEXT_ONLY_MODE:
        step("推送代码")
        if not push_main(owner):
            return 1
        print("已推送 main")

    items = [it for it in RN.PLAN if not ONLY or it["tag"] in ONLY]
    if TEXT_ONLY_MODE:
        items = []

    for it in items:
        step(f"发版 {it['tag']}")
        it["sha"] = ensure_tag(owner, it["tag"], it["commit"])
        rel = upsert_release(owner, it)
        if rel and not DRY:
            upload(owner, rel, it)

    tags = [t for t in RN.TEXT_ONLY if not ONLY or t in ONLY]
    for tag in tags:
        step(f"改文案 {tag}")
        upsert_release(owner, {"tag": tag})

    step("完成")
    print(f"https://github.com/{owner}/{REPO}/releases")
    return 0


if __name__ == "__main__":
    sys.exit(main())
