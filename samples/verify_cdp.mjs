// 零依赖界面回归：Node 22 原生 fetch + WebSocket 直连 CDP，不需要 playwright / puppeteer。
//
// 用法：
//   python samples/run_dev.py                 # 另一个终端起服务，记下 PORT
//   node samples/verify_cdp.mjs <PORT>
//
// 说明：Windows 版 Edge 是「启动即交接」，puppeteer.launch 会因首进程退出误报失败，
// 因此这里 spawn 带调试端口的浏览器，再轮询 /json/version 直连 CDP。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.argv[2] || 8899);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function ok(name, cond, extra = '') {
  results.push({ name, cond: !!cond });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (!cond && extra ? `  | ${extra}` : ''));
}

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error('CDP 连接失败: ' + (e.message || ''))), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(`${msg.error.message} (${msg.error.code})`)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify(payload));
    return p;
  }
  close() { try { this.ws.close(); } catch { /* 忽略 */ } }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitForCDP(port, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(120);
  }
  throw new Error('CDP 端口未就绪');
}

async function waitExpr(cdp, sid, expr, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `(()=>{try{return !!(${expr})}catch(e){return false}})()`,
      returnByValue: true, awaitPromise: true,
    }, sid);
    if (r?.result?.value === true) return true;
    await sleep(150);
  }
  throw new Error('等待超时: ' + expr);
}

async function evalJs(cdp, sid, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  }, sid);
  if (r.exceptionDetails) throw new Error('页面 JS 异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result?.value;
}

const EDGE = [
  process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find((p) => p && existsSync(p));

if (!EDGE) { console.error('找不到 Edge/Chrome，可设 CHROME_PATH'); process.exit(2); }

let lib;
try {
  lib = await (await fetch(`${BASE}/api/library`)).json();
} catch (e) {
  console.error(`连不上 ${BASE}，先运行 python samples/run_dev.py`, e.message);
  process.exit(2);
}
const novel = lib.books.find((b) => b.title.includes('全本')) || lib.books.find((b) => b.kind === 'txt');
const md = lib.books.find((b) => b.fmt === 'md');
const single = lib.books.find((b) => b.kind === 'txt' && b.id !== novel?.id);
const pdf = lib.books.find((b) => b.fmt === 'pdf');
if (!novel || !md) { console.error('样例书不全，先运行 python samples/make_samples.py'); process.exit(2); }
console.log(`服务 ${BASE} | 书库 ${lib.books.length} 本 | 小说 ${novel.id} | Markdown ${md.id}`);

const profile = mkdtempSync(join(tmpdir(), 'inkread-cdp-'));
const debugPort = await freePort();
const child = spawn(EDGE, [
  '--headless=new', '--do-not-de-elevate', '--no-sandbox', '--disable-dev-shm-usage',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*',
  '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
  '--window-size=1280,820', 'about:blank',
], { stdio: 'ignore', windowsHide: true });
child.on('error', () => {});

let cdp;
const pageErrors = [];
try {
  const version = await waitForCDP(debugPort);
  cdp = new CDP(version.webSocketDebuggerUrl);
  await cdp.ready;
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sid);
  await cdp.send('Runtime.enable', {}, sid);
  await cdp.send('Network.enable', {}, sid);
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sid);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 820, deviceScaleFactor: 1, mobile: false,
  }, sid);
  cdp.ws.addEventListener('message', (ev) => {
    try {
      const m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params?.exceptionDetails;
        pageErrors.push(d?.exception?.description || d?.text || 'exception');
      }
    } catch { /* 忽略 */ }
  });

  const reset = (id) => fetch(`${BASE}/api/book/${id}/progress`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chapter: 0, page: 0, scroll: 0, pct: 0 }),
  });
  const nav = async (hash, resetId) => {
    if (resetId) await reset(resetId);
    await cdp.send('Page.navigate', { url: `${BASE}/${hash}` }, sid);
    await waitExpr(cdp, sid, "document.readyState==='complete'");
    await waitExpr(cdp, sid, "!!document.querySelector('#chindex, #pglabel')");
    await sleep(900);
  };

  // 1. 多章导航：按钮切章、进度条跨章、拖到底停末尾
  await nav(`#/read/${novel.id}`, novel.id);
  const t1 = await evalJs(cdp, sid, `(async () => {
    const ch = () => document.getElementById('chindex').textContent.trim();
    const before = ch();
    const nextDisabled = document.querySelector('[data-act="next-ch"]').disabled;
    document.querySelector('[data-act="next-ch"]').click();
    await new Promise(r => setTimeout(r, 1100));
    const afterBtn = ch();
    const s = document.getElementById('pgsld');
    s.value = '880';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 1200));
    const afterSlider = ch();
    s.value = '1000';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 1200));
    return { before, nextDisabled, afterBtn, afterSlider,
             label: document.getElementById('pglabel').textContent };
  })()`);
  ok('多章书下一章按钮可用', t1.nextDisabled === false, JSON.stringify(t1));
  ok('下一章按钮真的切章', t1.before !== t1.afterBtn, JSON.stringify(t1));
  ok('拖动进度条可跨章', t1.afterBtn !== t1.afterSlider, JSON.stringify(t1));
  ok('进度条拖到底停在末尾', /100%/.test(t1.label), t1.label);

  // 2. Markdown 分章：目录与章节数一致，目录点击不报错
  await nav(`#/read/${md.id}`, md.id);
  const t2 = await evalJs(cdp, sid, `(async () => {
    const ch = () => document.getElementById('chindex').textContent.trim();
    const before = ch();
    const nextDisabled = document.querySelector('[data-act="next-ch"]').disabled;
    document.querySelector('[data-act="toc"]').click();
    await new Promise(r => setTimeout(r, 200));
    const tocCount = document.querySelectorAll('.toc-item').length;
    document.querySelector('.toc-item[data-i="2"]')?.click();
    await new Promise(r => setTimeout(r, 1100));
    return { before, nextDisabled, tocCount, afterToc: ch(),
             flowLen: (document.getElementById('flow')?.textContent || '').trim().length,
             errBanner: document.querySelector('.toast')?.textContent || '' };
  })()`);
  ok('Markdown 按标题分章', t2.tocCount >= 4, String(t2.tocCount));
  ok('Markdown 下一章按钮可用', t2.nextDisabled === false, JSON.stringify(t2));
  ok('目录点第三项可跳转', t2.before !== t2.afterToc, JSON.stringify(t2));
  ok('章节正文非空', t2.flowLen > 20, String(t2.flowLen));
  ok('无「章节不存在」报错', !/章节不存在/.test(t2.errBanner), t2.errBanner);

  // 3. 无痕开关：即时切换、不中断阅读、书架同步
  // 上一次运行（或手工截图）可能把书留在无痕态，先确保回到普通态
  await fetch(`${BASE}/api/private/set`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: md.id, enabled: false }),
  }).catch(() => {});
  await nav(`#/read/${md.id}`, md.id);
  const t3 = await evalJs(cdp, sid, `(async () => {
    const hashBefore = location.hash;
    const chBefore = document.getElementById('chindex').textContent.trim();
    const fsCount = document.querySelectorAll('[data-act="fullscreen"]').length;
    const winCtlCount = document.querySelectorAll('.win-ctl, [data-act="win"]').length;
    document.getElementById('privtoggle').click();
    await new Promise(r => setTimeout(r, 900));
    const on = {
      hash: location.hash,
      btnOn: document.querySelector('#privtoggle').classList.contains('on'),
      label: (document.getElementById('privtext')?.textContent || '').trim(),
      bookmarkHidden: document.getElementById('bmbtn').hidden,
      bookmarkRowHidden: document.getElementById('bmrow').hidden,
      stillReading: (document.getElementById('flow')?.textContent || '').trim().length > 20,
      ch: document.getElementById('chindex').textContent.trim(),
    };
    const shelfOn = await (await fetch('/api/library')).json();
    document.getElementById('privtoggle').click();
    await new Promise(r => setTimeout(r, 900));
    const shelfOff = await (await fetch('/api/library')).json();
    return { hashBefore, chBefore, fsCount, winCtlCount, on,
      removed: !shelfOn.books.some(b => b.id === '${md.id}'),
      restored: shelfOff.books.some(b => b.id === '${md.id}'),
      btnOff: !document.querySelector('#privtoggle').classList.contains('on') };
  })()`);
  ok('网页内不再重复提供窗口按钮', t3.fsCount === 0 && t3.winCtlCount === 0,
    `fullscreen=${t3.fsCount}, win-ctl=${t3.winCtlCount}`);
  ok('无痕开关即时生效',
    t3.on.btnOn && t3.on.label === '无痕中' && t3.on.bookmarkHidden && t3.on.bookmarkRowHidden,
    JSON.stringify(t3.on));
  ok('无痕切换不中断阅读',
    t3.on.stillReading && t3.on.hash === t3.hashBefore && t3.on.ch === t3.chBefore, JSON.stringify(t3.on));
  ok('无痕开启后书架移除', t3.removed);
  ok('退出无痕后书重新出现', t3.restored && t3.btnOff);

  // 3b. 按钮分层：窗口操作交给系统标题栏，阅读偏好收进设置面板
  const t3b = await evalJs(cdp, sid, `({
    topCvt: !!document.querySelector('.r-bar:not(.btm) #cvt'),
    topBookmark: !!document.querySelector('.r-bar:not(.btm) #bmbtn'),
    popCvt: !!document.querySelector('#pop #cvt'),
    popBookmark: !!document.querySelector('#pop #bmbtn'),
    groups: document.querySelectorAll('.r-bar:not(.btm) .r-group').length,
    fsInReader: document.querySelectorAll('.r-bar [data-act="fullscreen"]').length,
    titlebarGone: !document.querySelector('.titlebar'),
    windowBtns: document.querySelectorAll('#app [data-act="win"], #app [data-act="fullscreen"], #app .win-ctl').length,
    shellTop: !!document.querySelector('#app > .shell'),
    readerTop: getComputedStyle(document.querySelector('.reader')).top,
    shellHidden: getComputedStyle(document.querySelector('#app > .shell')).display === 'none',
  })`);
  ok('繁简与书签收进阅读设置',
    !t3b.topCvt && !t3b.topBookmark && t3b.popCvt && t3b.popBookmark, JSON.stringify(t3b));
  ok('顶栏三段式分组', t3b.groups === 2, String(t3b.groups));
  ok('自绘标题栏整行移除，页面不再有窗口按钮',
    t3b.titlebarGone && t3b.windowBtns === 0 && t3b.fsInReader === 0 && t3b.shellTop,
    JSON.stringify(t3b));
  // 回归：删除品牌栏后阅读器必须从 0 铺满，否则书库顶栏会从上方露出来
  ok('阅读器铺满窗口，书库外壳不再露出',
    t3b.readerTop === '0px' && t3b.shellHidden,
    JSON.stringify({ top: t3b.readerTop, hidden: t3b.shellHidden }));

  // 3c. 回归：阅读 → 返回书库 → 再进阅读（同一页面内切换，不重载），不得叠出两层栏
  const t3c = await evalJs(cdp, sid, `(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    location.hash = '#/library';
    await wait(700);
    const back = {
      readerGone: !document.querySelector('.reader'),
      shellShown: getComputedStyle(document.querySelector('#app > .shell')).display !== 'none',
    };
    location.hash = '#/read/${md.id}';
    await wait(1100);
    const r = document.querySelector('.reader');
    const shell = document.querySelector('#app > .shell');
    return { back,
      readers: document.querySelectorAll('.reader').length,
      top: r ? getComputedStyle(r).top : null,
      shellHidden: shell ? getComputedStyle(shell).display === 'none' : false };
  })()`);
  ok('返回书库后外壳恢复、旧阅读器已销毁',
    t3c.back.readerGone && t3c.back.shellShown, JSON.stringify(t3c.back));
  ok('再次进入阅读器不叠加两层栏',
    t3c.readers === 1 && t3c.top === '0px' && t3c.shellHidden, JSON.stringify(t3c));

  // 3d. 回归：网页内不得注册拖动区或自绘缩放热区。
  // 有系统边框时 pywebview 的拖动坐标会错位，鼠标一动就把窗口绝对移动（瞬移）。
  const t3d = await evalJs(cdp, sid, `(async () => {
    const ping = await (await fetch('/api/ping')).json();
    const sel = ping.dragRegion || '';
    let matched = -1;
    try { matched = document.querySelectorAll(sel).length; } catch (e) { matched = -2; }
    return { sel, matched, resizeLayer: !!document.querySelector('.resize-layer') };
  })()`);
  ok('网页内无拖动区与自绘缩放热区',
    t3d.matched === 0 && !t3d.resizeLayer, JSON.stringify(t3d));

  // 4. 进度条到底不回开头
  if (single) {
    await nav(`#/read/${single.id}`, single.id);
    const t4 = await evalJs(cdp, sid, `(async () => {
      const s = document.getElementById('pgsld');
      s.value = '1000';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 900));
      return { slider: Number(s.value), label: document.getElementById('pglabel').textContent };
    })()`);
    ok('进度条拖到底不回开头', t4.slider >= 950, JSON.stringify(t4));
  }

  // 5. 新增能力：设置页控件、全库检索、PDF 按页渲染与大纲
  const goto = async (hash, expr) => {
    await cdp.send('Page.navigate', { url: `${BASE}/${hash}` }, sid);
    await waitExpr(cdp, sid, "document.readyState==='complete'");
    await waitExpr(cdp, sid, expr);
    await sleep(700);
  };

  await goto('#/settings', "!!document.querySelector('#cache-size')");
  await waitExpr(cdp, sid, `(() => {
    const t = (document.getElementById('cache-size')?.textContent || '').trim();
    return !!t && !t.includes('读取中') && !t.includes('读取失败');
  })()`, 12000).catch(() => {});
  const t5 = await evalJs(cdp, sid, `({
    cache: !!document.querySelector('#cache-size'),
    excerpt: !!document.querySelector('#excerpt-count'),
    exportBtn: !!document.querySelector('[data-act="export-excerpts"]'),
    cacheText: (document.getElementById('cache-size')?.textContent || '').trim(),
  })`);
  ok('设置页缓存与摘录控件齐全', t5.cache && t5.excerpt && t5.exportBtn, JSON.stringify(t5));
  ok('缓存占用已读出', !!t5.cacheText && !t5.cacheText.includes('读取中'), t5.cacheText);

  // 回归：设置页的分段控件曾经漏写 data-act（点击不生效），
  // 且阅读方向那一行的 class 少一个引号，把后续卡片挤出了文档流。
  const t5b = await evalJs(cdp, sid, `(async () => {
    const seg = document.getElementById('set-gpu');
    const btns = seg ? [...seg.querySelectorAll('button')] : [];
    if (!btns.length) return { found: false };
    btns[1].click();                       // 关闭硬件加速
    await new Promise((r) => setTimeout(r, 700));
    const after = await (await fetch('/api/settings')).json();
    btns[0].click();                       // 还原，避免影响后续用例
    await new Promise((r) => setTimeout(r, 500));
    const modeSeg = document.getElementById('set-mode');
    const modeBtns = modeSeg ? [...modeSeg.querySelectorAll('button')] : [];
    modeBtns[1]?.click();                  // 切到滚动
    await new Promise((r) => setTimeout(r, 700));
    const after2 = await (await fetch('/api/settings')).json();
    modeBtns[0]?.click();                  // 还原成翻页
    await new Promise((r) => setTimeout(r, 500));
    const cards = [...document.querySelectorAll('.set-card')];
    const overflow = cards.some((c) => c.getBoundingClientRect().right > document.documentElement.clientWidth + 1);
    return { found: true, gpuOff: after.gpu === 'off', modeScroll: after2.mode === 'scroll', cards: cards.length, overflow };
  })()`);
  ok('分段控件点击能写入设置', t5b.found && t5b.gpuOff && t5b.modeScroll, JSON.stringify(t5b));
  ok('设置卡片没有溢出视口', t5b.found && !t5b.overflow, JSON.stringify(t5b));

  // 配色：三套固定主题 + 随光跟随系统
  const t5c = await evalJs(cdp, sid, `(async () => {
    const opts = [...document.querySelectorAll('.theme-opt')];
    const ids = opts.map((b) => b.dataset.t);
    const names = opts.map((b) => b.textContent.trim());
    const royal = opts.find((b) => b.dataset.t === 'royal');
    royal?.click();
    await new Promise((r) => setTimeout(r, 800));
    const royalOn = document.documentElement.dataset.theme;
    const bgs = getComputedStyle(document.body).backgroundColor;
    const rgb = (bgs.match(/[0-9]+/g) || []).map(Number);
    const savedRoyal = await (await fetch('/api/settings')).json();
    const auto = opts.find((b) => b.dataset.t === 'auto');
    auto?.click();
    await new Promise((r) => setTimeout(r, 800));
    const autoOn = document.documentElement.dataset.theme;
    const sys = await (await fetch('/api/system/theme')).json();
    const savedAuto = await (await fetch('/api/settings')).json();
    // 还原成亮色，后面的用例按浅底看书
    await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }) });
    const light = opts.find((b) => b.dataset.t === 'light');
    light?.click();
    await new Promise((r) => setTimeout(r, 500));
    const darkBg = rgb.length >= 3 && (rgb[0] + rgb[1] + rgb[2]) < 120;
    return { ids: ids.join(','), names: names.join('/'), royalOn, darkBg, bgs,
             savedRoyal: savedRoyal.theme, autoOn, sysDark: !!sys.dark, savedAuto: savedAuto.theme,
             backLight: document.documentElement.dataset.theme };
  })()`);
  ok('设置页有四套配色', t5c.ids === 'auto,light,dark,royal', t5c.ids);
  ok('配色名读得出来', /霜笺/.test(t5c.names) && /夜航/.test(t5c.names) && /丹阙/.test(t5c.names) && /随光/.test(t5c.names), t5c.names);
  ok('切到丹阙后整页转为黑底', t5c.royalOn === 'royal' && t5c.darkBg && t5c.savedRoyal === 'royal', JSON.stringify(t5c));
  ok('随光按系统亮暗解析', t5c.autoOn === (t5c.sysDark ? 'dark' : 'light') && t5c.savedAuto === 'auto', JSON.stringify(t5c));
  ok('切回亮色后底色恢复', t5c.backLight === 'light', t5c.backLight);

  // 丹阙最容易走偏的一点：深底配暖黄字会发虚，纯黑配亮字又太刺眼。
  // 这里直接把 --read-text / --read-bg 取出来算对比度，锁在舒适区里。
  const t5d = await evalJs(cdp, sid, `(async () => {
    const b = [...document.querySelectorAll('.theme-opt')].find((x) => x.dataset.t === 'royal');
    b && b.click();
    await new Promise((r) => setTimeout(r, 700));
    const cs = getComputedStyle(document.documentElement);
    const get = (n) => cs.getPropertyValue(n).trim();
    const lum = (hex) => {
      const h = hex.replace('#', '');
      const v = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    };
    const cr = (a, c) => {
      const la = lum(a), lc = lum(c);
      return Math.round(((Math.max(la, lc) + 0.05) / (Math.min(la, lc) + 0.05)) * 100) / 100;
    };
    const out = {
      read: cr(get('--read-text'), get('--read-bg')),
      body: cr(get('--text'), get('--surface')),
      minor: cr(get('--text-3'), get('--surface')),
      gold: cr(get('--accent'), get('--surface')),
      bg: get('--bg'),
    };
    await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }) });
    const light = [...document.querySelectorAll('.theme-opt')].find((x) => x.dataset.t === 'light');
    light && light.click();
    await new Promise((r) => setTimeout(r, 400));
    return out;
  })()`);
  ok('丹阙正文对比落在舒适区', t5d.read >= 9 && t5d.read <= 12.5, JSON.stringify(t5d));
  ok('丹阙背景不是纯黑', /^#(1|2)/i.test(t5d.bg), t5d.bg);
  ok('丹阙三级小字达标', t5d.minor >= 4.5, String(t5d.minor));
  ok('丹阙金色文字达标', t5d.gold >= 6.5, String(t5d.gold));

  await goto('#/library', "!!document.querySelector('[data-act=\"search-all\"]')");
  const t6 = await evalJs(cdp, sid, `(async () => {
    document.getElementById('libq').value = '航标灯';
    document.querySelector('[data-act="search-all"]').click();
    await new Promise(r => setTimeout(r, 2600));
    const items = document.querySelectorAll('[data-act="sr-open"]');
    return { count: items.length, hasCh: items.length ? items[0].getAttribute('data-ch') !== null : false };
  })()`);
  ok('全库检索返回结果', t6.count >= 1, JSON.stringify(t6));
  ok('检索结果带章节跳转', t6.hasCh, JSON.stringify(t6));

  // 书库网格 / 列表切换：这两个按钮曾经只有 data-v 没有 data-act，
  // 全局点击委托在 closest('[data-act]') 处直接 return，点了毫无反应。
  await goto('#/library', "!!document.querySelector('#liblayout')");
  const t6b = await evalJs(cdp, sid, `(async () => {
    const seg = document.getElementById('liblayout');
    const btns = seg.querySelectorAll('button');
    const out = { btns: btns.length };
    seg.querySelector('[data-v="grid"]').click();
    await new Promise(r => setTimeout(r, 250));
    out.grid = !!document.querySelector('.grid');
    out.gridOn = seg.querySelector('[data-v="grid"]').classList.contains('on');
    seg.querySelector('[data-v="list"]').click();
    await new Promise(r => setTimeout(r, 250));
    out.list = !!document.querySelector('.list-rows');
    out.gridGone = !document.querySelector('.grid');
    out.listOn = seg.querySelector('[data-v="list"]').classList.contains('on');
    out.saved = localStorage.getItem('inkread.layout');
    seg.querySelector('[data-v="grid"]').click();
    await new Promise(r => setTimeout(r, 250));
    out.backGrid = !!document.querySelector('.grid');
    return out;
  })()`);
  ok('书库工具栏有网格/列表两个按钮', t6b.btns === 2, JSON.stringify(t6b));
  ok('点列表切换到列表视图', t6b.list && t6b.gridGone && t6b.listOn, JSON.stringify(t6b));
  ok('布局选择写进本地存储', t6b.saved === 'list', String(t6b.saved));
  ok('点网格切回封面墙', t6b.backGrid && t6b.gridOn, JSON.stringify(t6b));

  if (pdf) {
    await reset(pdf.id); // 清掉上一轮保存的页码，保证从第 1 页开始
    await goto(`#/read/${pdf.id}`, "!!document.querySelector('.cpage')");
    const t7 = await evalJs(cdp, sid, `(async () => {
      const label0 = document.getElementById('pglabel').textContent;
      const tocBtn = document.querySelector('[data-act="toc"]');
      tocBtn?.click();
      await new Promise(r => setTimeout(r, 300));
      const items = document.querySelectorAll('.toc-item');
      items[1]?.click();
      await new Promise(r => setTimeout(r, 700));
      return { label0, tocBtn: !!tocBtn, items: items.length,
               label1: document.getElementById('pglabel').textContent };
    })()`);
    ok('PDF 按页渲染', /\/ 3 页/.test(t7.label0), JSON.stringify(t7));
    ok('PDF 大纲可跳转', t7.items >= 3 && t7.label0 !== t7.label1, JSON.stringify(t7));
  }

  // 6. 翻页滚轮：一次手势只翻一页，触摸板惯性尾巴不得把页面拽回上一页
  //
  // hash 变化不会重载文档，改了 mode 必须整页重载才生效，所以这里在 URL 上加时间戳。
  const hardNav = async (hash, expr = '#stage') => {
    await cdp.send('Page.navigate', { url: `${BASE}/?t=${Date.now()}${hash}` }, sid);
    await waitExpr(cdp, sid, "document.readyState==='complete'");
    await waitExpr(cdp, sid, `!!document.querySelector('${expr}')`);
    await sleep(1000);
  };
  await fetch(`${BASE}/api/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'page' }),
  });
  const wheelBook = lib.books.find((b) => b.chapters >= 3 && b.kind === 'txt') || novel;
  await reset(wheelBook.id);
  await fetch(`${BASE}/api/book/${wheelBook.id}/progress`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chapter: 1, page: 0, scroll: 0, pct: 0 }),
  });
  await hardNav(`#/read/${wheelBook.id}`, '.page-view');
  const t8 = await evalJs(cdp, sid, `(async () => {
    const r = window.__inkReader;
    const stage = document.getElementById('stage');
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    const wheel = (dy) => stage.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, bubbles: true, cancelable: true }));
    // 记「翻了几次」比记页码精确：跨章时页码会归零
    let nNext = 0, nPrev = 0;
    const _n = r.nextPage.bind(r), _p = r.prevPage.bind(r);
    r.nextPage = () => { nNext++; _n(); };
    r.prevPage = () => { nPrev++; _p(); };
    const snap = () => ({ ch: r.ch, page: r.curPage, pages: r.pages, nNext, nPrev });
    const s0 = snap();
    for (let i = 0; i < 3; i++) { wheel(120); await wait(30); }
    const g1 = snap();
    // 惯性尾巴：紧接着甩出，正向衰减后反转，净值为负
    for (const d of [70, 46, 30, 20, 12, -14, -18, -22, -26, -14, -18, -20]) { wheel(d); await wait(38); }
    await wait(700);
    const tail = snap();
    for (let g = 0; g < 2; g++) {
      for (let i = 0; i < 3; i++) { wheel(120); await wait(30); }
      await wait(600);
    }
    const g2 = snap();
    await wait(600);
    for (let i = 0; i < 3; i++) { wheel(-120); await wait(30); }
    await wait(700);
    const rev = snap();
    r.nextPage = _n; r.prevPage = _p;
    return { s0, g1, tail, g2, rev };
  })()`);
  ok('一次滚轮手势只翻一页', t8.g1.nNext === 1 && t8.tail.nNext === 1,
    JSON.stringify({ g1: t8.g1, tail: t8.tail }));
  ok('惯性尾巴不会退回上一页', t8.tail.nPrev === 0 && t8.tail.page >= t8.g1.page,
    JSON.stringify(t8.tail));
  ok('两次手势各翻一页', t8.g2.nNext === 3, JSON.stringify(t8.g2));
  ok('停顿后反向滚动仍能回退', t8.rev.nPrev === 1, JSON.stringify(t8.rev));

  // 7. PDF 缩放：Ctrl+滚轮放大后按更高倍率重渲染，点百分比回到 100%
  if (pdf) {
    await reset(pdf.id);
    await hardNav(`#/read/${pdf.id}`, '.cpage');
    const t9 = await evalJs(cdp, sid, `(async () => {
      const stage = document.getElementById('stage');
      const wait = (ms) => new Promise((x) => setTimeout(x, ms));
      const read = () => {
        const img = document.querySelector('.cpage');
        return {
          zoom: document.getElementById('zoomval')?.textContent.trim(),
          zoomed: stage.classList.contains('zoomed'),
          w: Math.round(img?.getBoundingClientRect().width || 0),
          scale: Number((img?.getAttribute('src') || '').match(/scale=([\\d.]+)/)?.[1] || 0),
        };
      };
      const ctrlWheel = (dy) => stage.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, ctrlKey: true, bubbles: true, cancelable: true }));
      const base = read();
      for (let i = 0; i < 2; i++) { ctrlWheel(-120); await wait(60); }
      await wait(900);
      const up = read();
      document.querySelector('[data-act="zoom-reset"]').click();
      await wait(1100);
      const reset = read();
      for (let i = 0; i < 2; i++) { ctrlWheel(120); await wait(60); }
      await wait(900);
      const down = read();
      document.querySelector('[data-act="zoom-reset"]').click();
      await wait(600);
      return { base, up, reset, down };
    })()`);
    ok('Ctrl+滚轮可放大 PDF', t9.up.zoomed && t9.up.w > t9.base.w && t9.up.zoom !== t9.base.zoom,
      JSON.stringify(t9.up));
    ok('放大后按更高倍率重渲染', t9.up.scale > t9.base.scale, JSON.stringify([t9.base, t9.up]));
    ok('点百分比回到 100% 并重渲染回基础倍率',
      t9.reset.zoomed === false && t9.reset.scale === t9.base.scale, JSON.stringify(t9.reset));
    ok('Ctrl+滚轮可缩小 PDF', t9.down.zoomed && t9.down.w < t9.base.w, JSON.stringify(t9.down));
  }

  // 8. 正文编辑：TXT/MD 打开后可改、保存写回源文件、阅读器同步刷新
  if (md) {
    const before = await (await fetch(`${BASE}/api/book/${md.id}/text`)).json();
    await reset(md.id);
    await hardNav(`#/read/${md.id}`, '.page-view');
    const t10 = await evalJs(cdp, sid, `(async () => {
      const wait = (ms) => new Promise((x) => setTimeout(x, ms));
      const btn = document.querySelector('[data-act="edit"]');
      if (!btn) return { noBtn: true };
      btn.click();
      for (let i = 0; i < 40 && !document.getElementById('edtext'); i++) await wait(150);
      const ta = document.getElementById('edtext');
      if (!ta) return { noEditor: true };
      const loaded = ta.value.length;
      const lines = ta.value.split('\\n');
      lines.splice(1, 0, '【回归标记】');
      ta.value = lines.join('\\n');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const dirty = document.getElementById('edstate').textContent.trim();
      document.getElementById('edsave').click();
      for (let i = 0; i < 60; i++) {
        await wait(150);
        if (document.getElementById('edstate')?.textContent.includes('已保存')) break;
      }
      await wait(900);
      return { loaded, dirty, state: document.getElementById('edstate')?.textContent.trim(),
               refreshed: (document.getElementById('flow')?.textContent || '').includes('回归标记') };
    })()`);
    const after = await (await fetch(`${BASE}/api/book/${md.id}/text`)).json();
    ok('正文编辑器能载入全文', t10.loaded > 100 && t10.dirty === '未保存', JSON.stringify(t10));
    ok('保存写回源文件', String(after.text || '').includes('回归标记'), after.encoding);
    ok('保存后阅读器正文同步刷新', t10.refreshed, JSON.stringify(t10));
    // 还原样例内容，避免下次运行基线漂移
    await fetch(`${BASE}/api/book/${md.id}/text`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: before.text }),
    });
  }

  // 9. 新建文档：书架弹窗创建，建好直接进编辑
  await goto('#/library', "!!document.querySelector('[data-act=\"new-doc\"]')");
  const t11 = await evalJs(cdp, sid, `(async () => {
    const wait = (ms) => new Promise((x) => setTimeout(x, ms));
    document.querySelector('[data-act="new-doc"]').click();
    await wait(300);
    const mask = document.getElementById('newdoc-mask');
    if (!mask) return { noMask: true };
    mask.querySelector('#nd-title').value = '回归新建文档';
    mask.querySelector('#nd-fmt button[data-v="txt"]').click();
    mask.querySelector('[data-nd="create"]').click();
    for (let i = 0; i < 60; i++) {
      await wait(200);
      if (location.hash.startsWith('#/read/')) break;
    }
    for (let i = 0; i < 40 && !document.getElementById('edtext'); i++) await wait(150);
    return { hash: location.hash, maskGone: !document.getElementById('newdoc-mask'),
             editorOpen: !!document.getElementById('edtext'),
             text: (document.getElementById('edtext')?.value || '').trim() };
  })()`);
  const lib2 = await (await fetch(`${BASE}/api/library`)).json();
  const made = lib2.books.find((b) => b.title === '回归新建文档');
  ok('书架可新建文档并直接进编辑',
    !t11.noMask && t11.maskGone && t11.editorOpen && t11.hash.startsWith('#/read/'),
    JSON.stringify(t11));
  ok('新建的文档进入书架', !!made && t11.text.includes('回归新建文档'), JSON.stringify({ made: made?.fmt }));
  if (made) {
    await fetch(`${BASE}/api/library/remove`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: made.id }),
    }).catch(() => {});
  }

  // 10. 滚动模式跨章无缝衔接：滚到底自动接下一章，章节块连续不跳号
  await fetch(`${BASE}/api/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'scroll' }),
  });
  await reset(novel.id);
  await hardNav(`#/read/${novel.id}`, '.page-view');
  const t12 = await evalJs(cdp, sid, `(async () => {
    const wait = (ms) => new Promise(x => setTimeout(x, ms));
    const r = window.__inkReader;
    const pv = document.getElementById('pv');
    const stage = document.getElementById('stage');
    const ch0 = r.ch;
    const chain0 = r.chain.map(b => b.ch).join(',');
    // 滚动模式下滚轮必须真的能让容器滚起来（点击区挡住了原生滚动）
    const top0 = pv.scrollTop;
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 300, bubbles: true, cancelable: true }));
    await wait(150);
    const wheeled = pv.scrollTop > top0;
    const seen = [];
    for (let i = 0; i < 16; i++) {
      pv.scrollTop += pv.clientHeight * 0.9;
      await wait(260);
      if (seen[seen.length - 1] !== r.ch) seen.push(r.ch);
    }
    const chain = r.chain.map(b => b.ch);
    const contiguous = chain.every((v, i) => i === 0 || v === chain[i - 1] + 1);
    const s = document.getElementById('pgsld');
    s.value = '1000';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(1500);
    return { ch0, chain0, seen, chain, contiguous, wheeled,
             chEnd: r.ch, label: document.getElementById('pglabel').textContent };
  })()`);
  ok('滚动模式滚轮直接滚动正文', t12.wheeled, JSON.stringify({ chain: t12.chain }));
  ok('滚动到底自动接上下一章',
    t12.chEnd > t12.ch0 && t12.chain.length > 1, JSON.stringify({ ch0: t12.ch0, chEnd: t12.chEnd, seen: t12.seen }));
  ok('拼接章节连续不跳号', t12.contiguous, JSON.stringify(t12.chain));
  ok('滚动模式拖到底到全书末尾', /100%/.test(t12.label), t12.label);

  // 10a. 右侧全书进度轨：容器只装相邻几章，原生滚动条比例是「当前窗口」，
  // 曾经它既不变短、拖到顶端也回不到书首；现在换成按全书进度排布的自绘轨。
  const t12r = JSON.parse(await evalJs(cdp, sid, `(async () => {
    const wait = (ms) => new Promise(x => setTimeout(x, ms));
    const r = window.__inkReader;
    const rail = document.getElementById('rrail');
    const sl = document.getElementById('pgsld');
    const railShown = getComputedStyle(rail).display !== 'none' && rail.offsetHeight > 100;
    // 滑块被挪到屏幕外（left:-9999px），用「完全落在视口左侧」判断已隐藏
    const slHidden = sl.getBoundingClientRect().right < 0;
    const read = () => ({
      pct: Math.round(r.pct() * 100),
      fill: parseFloat(document.getElementById('rrailfill').style.height) || 0,
    });
    // 拖到顶端：必须回到书首
    const dragTo = async (ratio) => {
      const box = rail.getBoundingClientRect();
      const y = box.top + box.height * ratio;
      const ev = (type) => rail.dispatchEvent(new PointerEvent(type,
        { clientY: y, clientX: box.left + 9, pointerId: 1, bubbles: true, cancelable: true }));
      ev('pointerdown');
      await wait(60);
      ev('pointerup');
      await wait(900);
    };
    await dragTo(0.5);
    const mid = { ch: r.ch, pct: read().pct, total: r.total };
    const shown = read();
    await dragTo(0);
    const top = { ch: r.ch, pct: read().pct, scrollTop: Math.round(document.getElementById('pv').scrollTop) };
    return JSON.stringify({ railShown, slHidden, mid, shown, top });
  })()`));
  ok('右侧进度轨在滚动模式可见', t12r.railShown, JSON.stringify(t12r));
  ok('底栏滑块已隐藏（与进度轨不再重复）', t12r.slHidden, JSON.stringify(t12r));
  ok('进度轨填充跟随全书进度', Math.abs(t12r.shown.fill - t12r.shown.pct) <= 3 && t12r.shown.pct > 0,
    JSON.stringify(t12r.shown));
  ok('进度轨拖到中间跳到全书一半', t12r.mid.pct >= 40 && t12r.mid.pct <= 60, JSON.stringify(t12r.mid));
  ok('进度轨拖到顶端回到书首', t12r.top.ch === 0 && t12r.top.pct <= 1 && t12r.top.scrollTop <= 2,
    JSON.stringify(t12r.top));

  // 10b. 回归：短章节密集文档（笔记里每个小标题都算一章）不得陷入补裁死循环。
  // 曾经的 bug：needsMoreBelow 的预留距离是 1200px，而 trimChain 只留 3 块
  // （约 750px），条件恒为真 —— 每秒补裁 2500 次，scrollTop 被补偿拉回原点，
  // 表现为滚不动、回退闪屏、主线程卡死。
  const dense = lib.books.find((b) => b.title.includes('长笔记'));
  if (dense) {
    await reset(dense.id);
    await hardNav(`#/read/${dense.id}`, '.page-view');
    const t12b = await evalJs(cdp, sid, `(async () => {
      const wait = (ms) => new Promise(x => setTimeout(x, ms));
      const r = window.__inkReader;
      const pv = document.getElementById('pv');
      let fills = 0, trims = 0;
      const of = r.fillChain.bind(r);
      r.fillChain = function () { fills++; return of(); };
      const ot = r.trimChain.bind(r);
      r.trimChain = function () { trims++; return ot(); };
      for (let i = 0; i < 20; i++) {
        pv.scrollTop += 300;
        await wait(70);
      }
      return { fills, trims, ch: r.ch, total: r.total, chain: r.chain.map(b => b.ch) };
    })()`);
    ok('密集短章节不会反复补裁', t12b.fills < 80 && t12b.trims < 80,
      JSON.stringify({ fills: t12b.fills, trims: t12b.trims, chain: t12b.chain }));
    ok('密集短章节能连续滚到后段', t12b.ch >= 8,
      JSON.stringify({ ch: t12b.ch, total: t12b.total }));
  }
  await fetch(`${BASE}/api/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'page' }),
  });

  ok('页面无 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join('; '));
  await cdp.send('Target.closeTarget', { targetId });
} catch (e) {
  console.error('验证中断:', e.message);
  results.push({ name: '验证流程完整执行', cond: false });
} finally {
  try { await cdp?.send('Browser.close'); } catch { /* 忽略 */ }
  cdp?.close();
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    try {
      await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(800) });
      await sleep(200);
    } catch { break; }
  }
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* 忽略 */ } }
  for (let i = 0; i < 8; i++) {
    try { rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(300); }
  }
}

const failed = results.filter((r) => !r.cond);
console.log(`\n===== ${results.length - failed.length} 通过, ${failed.length} 失败 =====`);
if (failed.length) console.log('失败项:', failed.map((r) => r.name));
process.exitCode = failed.length ? 1 : 0;
