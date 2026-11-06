// 新功能验证：滚轮翻页 + 语音朗读（真实引擎，headed）
const { chromium } = require('playwright');

(async () => {
  const base = `http://127.0.0.1:${process.argv[2]}`;
  const lib = await (await fetch(base + '/api/library')).json();
  const novel = lib.books.find((b) => b.title.includes('全本'));
  const comic = lib.books.find((b) => b.fmt === 'cbz');
  const md = lib.books.find((b) => b.fmt === 'md');

  const browser = await chromium.launch({
    channel: 'msedge',
    headless: process.env.INKREAD_HEADLESS === '1',
    args: ['--no-proxy-server'],
  });
  const page = await browser.newPage({ viewport: { width: 1160, height: 740 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  const ok = (n, c, extra = '') => console.log((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : '  | ' + extra));

  // 前置：确保是翻页模式、单页漫画（避免上一轮测试残留的设置干扰）
  const setSettings = async (patch) => {
    await fetch(base + '/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    await page.reload(); // 只改 hash 不会重载页面，必须强制刷新才能让前端重新拉设置
    await page.waitForTimeout(400);
  };
  await setSettings({ mode: 'page', comic: { fit: 'fit-height', spread: 'single', dir: 'ltr' } });

  await page.goto(`${base}/#/read/${novel.id}`);
  await page.waitForSelector('.flow p');
  await page.waitForTimeout(500);

  // ---------- 1. 滚轮翻页（文本）
  await page.click('[data-act="toc"]');
  await page.click('.toc-item[data-i="1"]');
  await page.waitForTimeout(900);
  const p0 = await page.textContent('#pglabel');
  await page.mouse.move(580, 400);
  await page.mouse.wheel(0, 150);
  await page.waitForTimeout(700);
  const p1 = await page.textContent('#pglabel');
  ok('滚轮向下翻页', p0 !== p1, `${p0} -> ${p1}`);
  await page.mouse.wheel(0, -150);
  await page.waitForTimeout(700);
  const p2 = await page.textContent('#pglabel');
  ok('滚轮向上翻页', p2 !== p1, `${p1} -> ${p2}`);

  // ---------- 2. 语音列表（真实引擎）
  await page.click('[data-act="font"]');
  await page.waitForTimeout(300);
  const voices = await page.evaluate(() => [...document.querySelectorAll('#t-voice option')].map((o) => o.textContent));
  ok('语音列表（中文优先）', voices.length >= 1 && /慧慧|康康|瑶瑶/.test(voices[0]), JSON.stringify(voices));
  await page.click('[data-act="font"]');

  // ---------- 3. 朗读
  await page.click('[data-act="tts"]');
  await page.waitForTimeout(2500);
  const diag = await page.evaluate(() => {
    const rd = document.getElementById('reader');
    const hint = document.getElementById('tts-hint');
    return {
      supported: typeof window.speechSynthesis !== 'undefined',
      voiceCount: (window.speechSynthesis && window.speechSynthesis.getVoices().length) || 0,
      hint: hint ? hint.textContent.slice(0, 60) : '',
      stop: (rd && rd.dataset.ttsStop) || '',
      flowChildren: document.getElementById('flow') ? document.getElementById('flow').children.length : -1,
      speaker: !!window.__speakerDbg,
    };
  });
  console.log('      诊断:', JSON.stringify(diag));
  const r1 = await page.evaluate(() => ({
    bar: !document.getElementById('ttsbar').hidden,
    spans: document.querySelectorAll('.tts-s').length,
    hl: document.querySelectorAll('.tts-on').length,
    speaking: window.speechSynthesis.speaking,
    prog: document.getElementById('ttsprog').textContent,
    btn: document.querySelector('[data-act="tts"]').classList.contains('on'),
  }));
  ok('朗读条显示', r1.bar === true, JSON.stringify(r1));
  ok('按钮进入朗读态', r1.btn === true);
  ok('句子已切分', r1.spans > 3, String(r1.spans));
  ok('当前句高亮且唯一', r1.hl === 1, String(r1.hl));
  ok('引擎正在发声', r1.speaking === true, String(r1.speaking));
  ok('进度文案', /正在朗读 \d+ \/ \d+/.test(r1.prog), r1.prog);

  const follow = await page.evaluate(() => {
    const on = document.querySelector('.tts-on');
    const pv = document.getElementById('pv').getBoundingClientRect();
    if (!on) return { ok: false, top: -1, pvTop: -1 };
    const r = on.getBoundingClientRect();
    return { ok: r.top >= pv.top - 6 && r.bottom <= pv.bottom + 6, top: Math.round(r.top), pvTop: Math.round(pv.top) };
  });
  ok('高亮句在可视区内（自动跟随）', follow.ok === true, JSON.stringify(follow));
  if (!r1.bar) {
    console.log('\n页面错误:', errs.length ? errs : '(无)');
    await browser.close();
    return;
  }

  // 观察若干秒：朗读应持续推进，且不该中途停止
  const startProg = r1.prog;
  let moved = false;
  const trace = [];
  for (let i = 0; i < 14; i++) {
    await page.waitForTimeout(600);
    const s = await page.evaluate(() => {
      const rd = document.getElementById('reader');
      return {
        prog: document.getElementById('ttsprog') ? document.getElementById('ttsprog').textContent : '-',
        bar: document.getElementById('ttsbar') ? !document.getElementById('ttsbar').hidden : false,
        stop: (rd && rd.dataset.ttsStop) || '',
        speaking: window.speechSynthesis.speaking,
      };
    });
    trace.push(`${i}s:${s.prog}${s.bar ? '' : '(条已隐藏)'}${s.stop ? ' stop=' + s.stop : ''}${s.speaking ? '' : ' 静音'}`);
    if (s.prog !== startProg && !moved) moved = true;
    if (!s.bar) break;
  }
  console.log('      轨迹:', trace.join(' | '));
  ok('朗读持续推进且不中断', moved, startProg);

  // 暂停 / 继续
  await page.click('[data-act="tts-toggle"]');
  await page.waitForTimeout(800);
  const r2 = await page.evaluate(() => ({
    paused: document.querySelector('.tts-bar').classList.contains('paused'),
    speaking: window.speechSynthesis.speaking,
    pausedFlag: window.speechSynthesis.paused,
  }));
  ok('暂停生效', r2.paused === true && (r2.speaking === false || r2.pausedFlag === true), JSON.stringify(r2));
  await page.click('[data-act="tts-toggle"]');
  await page.waitForTimeout(1500);
  const r2b = await page.evaluate(() => ({
    paused: document.querySelector('.tts-bar').classList.contains('paused'),
    speaking: window.speechSynthesis.speaking,
  }));
  ok('继续生效', r2b.paused === false && r2b.speaking === true, JSON.stringify(r2b));

  // 停止
  await page.click('[data-act="tts-stop"]');
  await page.waitForTimeout(500);
  const r3 = await page.evaluate(() => ({
    bar: document.getElementById('ttsbar').hidden,
    spans: document.querySelectorAll('.tts-s').length,
    hl: document.querySelectorAll('.tts-on').length,
    speaking: window.speechSynthesis.speaking,
    btn: document.querySelector('[data-act="tts"]').classList.contains('on'),
  }));
  ok('停止后收起朗读条', r3.bar === true && r3.btn === false, JSON.stringify(r3));
  ok('停止后还原文本', r3.spans === 0 && r3.hl === 0, JSON.stringify(r3));
  ok('停止后不再发声', r3.speaking === false, String(r3.speaking));

  // ---------- 5. 滚动模式：滚轮必须能滚
  await setSettings({ mode: 'scroll' });
  await page.goto(`${base}/#/read/${novel.id}`);
  await page.waitForSelector('.flow p');
  await page.click('[data-act="toc"]');
  await page.click('.toc-item[data-i="1"]');
  await page.waitForTimeout(900);
  const s0 = await page.evaluate(() => document.getElementById('pv').scrollTop);
  await page.mouse.move(580, 400);
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(500);
  const s1 = await page.evaluate(() => document.getElementById('pv').scrollTop);
  ok('滚动模式滚轮可滚动', s1 > s0 + 40, `${s0} -> ${s1}`);

  // ---------- 6. 设置面板与沉浸模式互斥
  await setSettings({ mode: 'page' });
  await page.goto(`${base}/#/read/${novel.id}`);
  await page.waitForSelector('.flow p');
  await page.click('[data-act="font"]');
  await page.waitForTimeout(350);
  const before = await page.evaluate(() => ({
    pop: getComputedStyle(document.getElementById('pop')).display,
    imm: document.getElementById('reader').classList.contains('immersive'),
  }));
  await page.mouse.click(560, 420);
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({
    pop: getComputedStyle(document.getElementById('pop')).display,
    imm: document.getElementById('reader').classList.contains('immersive'),
    barOpacity: getComputedStyle(document.querySelector('.r-bar')).opacity,
  }));
  ok('点正文只收起设置面板', before.pop === 'block' && after.pop === 'none', JSON.stringify({ before, after }));
  ok('收起面板后工具栏仍在', after.imm === false && after.barOpacity === '1', JSON.stringify(after));
  // 无面板时点正文应进入沉浸（用合成点击，避免测试工具的 mousemove 触发"动一下就显示工具栏"）
  await page.evaluate(() => document.querySelector('.zone.c').click());
  await page.waitForTimeout(400);
  const after2 = await page.evaluate(() => document.getElementById('reader').classList.contains('immersive'));
  ok('无面板时点正文进入沉浸', after2 === true, String(after2));

  // 沉浸模式下工具栏是移出屏幕的（pointer-events:none），先动一下鼠标把它叫回来再点
  await page.mouse.move(700, 300);
  await page.mouse.move(740, 330);
  await page.waitForTimeout(400);
  const chromeBack = await page.evaluate(() => !document.getElementById('reader').classList.contains('immersive'));
  ok('鼠标一动工具栏就回来', chromeBack === true, String(chromeBack));

  await page.click('[data-act="font"]');
  await page.waitForTimeout(250);
  await page.click('.pop-head [data-act="font"]');
  await page.waitForTimeout(300);
  const closed = await page.evaluate(() => getComputedStyle(document.getElementById('pop')).display);
  ok('面板自带关闭按钮可用', closed === 'none', closed);

  // ---------- 7. 漫画滚轮
  await setSettings({ comic: { fit: 'fit-height', spread: 'single', dir: 'ltr' } });
  await page.goto(`${base}/#/read/${comic.id}`);
  await page.waitForSelector('.cpage');
  const c0 = await page.textContent('#pglabel');
  await page.mouse.move(580, 400);
  await page.mouse.wheel(0, 150);
  await page.waitForTimeout(500);
  const c1 = await page.textContent('#pglabel');
  ok('漫画滚轮翻页', c0 !== c1, `${c0} -> ${c1}`);

  // ---------- 8. 窗口拖动区域：只能是顶部，进度条所在的底部栏绝不能算进去
  // 选择器从 /api/ping 取，保证与 main.py 实际传给 pywebview 的是同一份
  const ping = await (await fetch(base + '/api/ping')).json();
  const dragSel = ping.dragRegion || '';
  await page.goto(`${base}/#/read/${novel.id}`);
  await page.waitForSelector('#pgsld');
  await page.waitForTimeout(700); // 等章节加载与分页算完，否则拖动时还没有可跳的页
  const drag = await page.evaluate((sel) => {
    const regions = Array.from(document.querySelectorAll(sel));
    const slider = document.querySelector('#pgsld');
    const btm = document.querySelector('.r-bar.btm');
    return {
      sel,
      count: regions.length,
      topDraggable: !!document.querySelector('.r-bar:not(.btm)')?.matches(sel),
      bottomDraggable: btm ? btm.matches(sel) : null,
      sliderInRegion: slider ? regions.some((r) => r.contains(slider)) : null,
      titlebarGone: !document.querySelector('.titlebar'),
    };
  }, dragSel);
  ok('拖动区域选择器已下发', !!dragSel, JSON.stringify(drag));
  ok('自绘标题栏整行已移除', drag.titlebarGone === true, JSON.stringify(drag));
  ok('阅读器顶部栏可拖动', drag.topDraggable === true, JSON.stringify(drag));
  ok('阅读器底部栏不可拖动', drag.bottomDraggable === false, JSON.stringify(drag));
  ok('进度条不在拖动区域内', drag.sliderInRegion === false, JSON.stringify(drag));

  // 再确认真的能拖：拖滑块应当改页码，而不是把窗口移走
  const beforePage = await page.textContent('#pglabel');
  const box = await page.locator('#pgsld').boundingBox();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.85, box.y + box.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(700);
  const afterPage = await page.textContent('#pglabel');
  ok('拖动进度条能改变页码', beforePage !== afterPage, `${beforePage} -> ${afterPage}`);

  // ---------- 9. 底部进度条 = 全书进度：既能跨章，章节按钮也要真的能切章
  await page.goto(`${base}/#/read/${novel.id}`);
  await page.reload(); // 同 URL 只改 hash 不会重载，强制刷新才能拿到干净的阅读器实例
  await page.waitForSelector('#chindex');
  await page.waitForTimeout(800);
  const nav0 = await page.evaluate(() => ({
    ch: document.getElementById('chindex').textContent,
    nextDisabled: document.querySelector('[data-act="next-ch"]').disabled,
  }));
  ok('多章书下一章按钮可用', nav0.nextDisabled === false, JSON.stringify(nav0));
  await page.click('[data-act="next-ch"]');
  await page.waitForTimeout(900);
  const nav1 = await page.textContent('#chindex');
  ok('下一章按钮真的切章', nav1 !== nav0.ch, `${nav0.ch} -> ${nav1}`);

  await page.evaluate(() => {
    const s = document.getElementById('pgsld');
    s.value = '850';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(1000);
  const nav2 = await page.textContent('#chindex');
  ok('拖动进度条可跨章', nav2 !== nav1, `${nav1} -> ${nav2}`);

  // ---------- 10. 无痕开关在阅读界面内，切换不中断阅读、书架即时同步
  if (md) {
    await page.goto(`${base}/#/read/${md.id}`);
    await page.reload();
    await page.waitForSelector('#privtoggle');
    await page.waitForTimeout(800);
    const hashBefore = await page.evaluate(() => location.hash);
    const winBtns = await page.evaluate(() => ({
      fullscreen: document.querySelectorAll('[data-act="fullscreen"]').length,
      ctl: document.querySelectorAll('.win-ctl, [data-act="win"]').length,
      titlebarGone: !document.querySelector('.titlebar'),
    }));
    ok('窗口按钮不重复，统一交给系统标题栏',
      winBtns.fullscreen === 0 && winBtns.ctl === 0 && winBtns.titlebarGone,
      JSON.stringify(winBtns));
    const mdCh0 = await page.textContent('#chindex');
    await page.click('#privtoggle');
    await page.waitForTimeout(700);
    const pv = await page.evaluate(() => ({
      hash: location.hash,
      on: document.querySelector('#privtoggle').classList.contains('on'),
      label: (document.getElementById('privtext')?.textContent || '').trim(),
      bookmarkHidden: document.getElementById('bmbtn').hidden,
      stillReading: (document.getElementById('flow')?.textContent || '').trim().length > 20,
      ch: document.getElementById('chindex').textContent,
    }));
    ok('无痕开关即时生效且不中断阅读',
      pv.on && pv.label === '无痕中' && pv.bookmarkHidden && pv.stillReading && pv.hash === hashBefore && pv.ch === mdCh0,
      JSON.stringify(pv));
    const shelf1 = await (await fetch(base + '/api/library')).json();
    ok('无痕开启后书架移除该书', !shelf1.books.some((b) => b.id === md.id));
    await page.click('#privtoggle');
    await page.waitForTimeout(700);
    const shelf2 = await (await fetch(base + '/api/library')).json();
    ok('退出无痕后书重新出现', shelf2.books.some((b) => b.id === md.id));
  }

  console.log('\n页面错误:', errs.length ? errs.slice(0, 5) : '(无)');
  await browser.close();
})();
