// 文本阅读器：TXT / MD / EPUB
import { api, bridge } from './api.js';
import { icon, esc, toast, debounce, patchSettings, themeId, THEME_OPTS,
  FONT_NAMES, CONVERT_NAMES, syncPrivateUI, togglePrivateMode } from './ui.js';
import { Speaker, ttsSupported, listVoices, onVoicesReady } from './tts.js';
import { TextEditor } from './editor.js';

let mathAssetsPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const found = document.querySelector(`script[src="${src}"]`);
    if (found) {
      if (found.dataset.ready === '1') resolve();
      else found.addEventListener('load', resolve, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.addEventListener('load', () => { script.dataset.ready = '1'; resolve(); }, { once: true });
    script.addEventListener('error', reject, { once: true });
    document.head.appendChild(script);
  });
}

function ensureMathAssets() {
  if (window.renderMathInElement) return Promise.resolve();
  if (!mathAssetsPromise) {
    if (!document.getElementById('katex-style')) {
      const link = document.createElement('link');
      link.id = 'katex-style';
      link.rel = 'stylesheet';
      link.href = '/assets/vendor/katex/katex.min.css';
      document.head.appendChild(link);
    }
    mathAssetsPromise = loadScript('/assets/vendor/katex/katex.min.js')
      .then(() => loadScript('/assets/vendor/katex/contrib/auto-render.min.js'));
  }
  return mathAssetsPromise;
}

export class TextReader {
  constructor(app, info) {
    this.app = app;
    this.meta = info.meta;
    this.toc = info.toc || [];
    this.s = app.state.settings;
    this.progress = info.progress || {};
    this.bookmarks = info.bookmarks || [];
    this.ch = Math.min(this.progress.chapter || 0, Math.max(0, this.toc.length - 1));
    this.curPage = this.progress.page || 0;
    this.scrollRatio = this.progress.scroll || 0;
    // 单页章节没有「当前页 / 总页」可算，用滑块拖出的比例表达章内位置
    this.seekRatio = 0;
    this.total = Math.max(1, this.toc.length);
    this.pages = 1;
    this.step = 0;
    this.kw = '';
    this.popOpen = false;
    this.drawer = null;
    this.rightTab = 'bm';
    this.loading = false;
    this.selectedText = '';
    // 滚动模式把前后章节拼进同一个滚动容器，实现跨章无缝续读
    this.chain = [];              // [{ch, el}]，按 DOM 顺序
    this._blockCache = new Map(); // 章节号 -> 接口返回，避免来回滚动重复请求
    this._chainSeq = 0;           // 章节整块重建时递增，丢弃过期的异步拼接
    this._chainBusy = false;
    this._scrollRaf = 0;
    this.editor = null;
    this.editable = (this.meta.kind === 'txt' || this.meta.kind === 'md') && !this.meta.private;
    this._save = debounce(() => this._saveNow(), 700);
    this._onResize = debounce(() => this.relayout(), 180);
  }

  $(sel) { return this.el.querySelector(sel); }

  // ---------------------------------------------------------------- 界面

  template() {
    return `
  <div class="reader" id="reader">
    <div class="r-bar">
      <div class="r-group left">
        <button class="icon-btn" data-act="back" title="返回书架 (Esc)">${icon('back', 17)}</button>
        <button class="icon-btn" data-act="toc" title="目录">${icon('toc', 17)}</button>
      </div>
      <div class="r-title" id="rtitle"></div>
      <div class="r-group right">
        <button class="icon-btn" data-act="search" title="搜索 (Ctrl+F)">${icon('search', 17)}</button>
        <button class="icon-btn" data-act="tts" title="语音朗读">${icon('speaker', 17)}</button>
        ${this.editable ? `<button class="icon-btn" data-act="edit" title="编辑正文 (Ctrl+E)">${icon('edit', 17)}</button>` : ''}
        <div class="r-sep"></div>
        <button class="private-toggle ${this.meta.private ? 'on' : ''}" data-act="private-toggle" id="privtoggle" title="切换无痕阅读">
          ${icon('private', 15)}<span id="privtext">${this.meta.private ? '无痕中' : '无痕'}</span>
        </button>
        <button class="icon-btn" data-act="font" id="fontbtn" title="阅读设置">${icon('type', 17)}</button>
      </div>
    </div>

    <div class="stage" id="stage">
      <div class="page-view" id="pv"><div class="flow" id="flow"></div></div>
      <div class="r-rail" id="rrail" title="全书进度：拖动可跳到任意位置">
        <div class="r-rail-track"></div>
        <div class="r-rail-fill" id="rrailfill"></div>
        <div class="r-rail-dot" id="rraildot"></div>
      </div>
      <button class="zone l" data-act="prev" tabindex="-1" aria-label="上一页"></button>
      <button class="zone c" data-act="chrome" tabindex="-1" aria-label="显示或隐藏工具栏"></button>
      <button class="zone r" data-act="next" tabindex="-1" aria-label="下一页"></button>
      <div class="comic-loading" id="loading" style="display:none"><div class="spin"></div></div>
    </div>

    <div class="selection-menu" id="selmenu" hidden>
      <div class="selection-actions">
        <button data-act="sel-speak" title="朗读选中文字">${icon('speaker', 14)}<span>朗读</span></button>
        <button data-act="sel-translate" title="本地词库查词，不会联网">${icon('translate', 14)}<span>离线查词</span></button>
        <button data-act="sel-excerpt" title="保存到本机摘录">${icon('bookmark', 14)}<span>存摘录</span></button>
        <button data-act="sel-copy" title="复制选中文字">${icon('copy', 14)}<span>复制</span></button>
      </div>
      <div class="selection-result" id="selresult" hidden>
        <div class="selection-result-head"><span id="seldir">离线查词</span><button data-act="sel-close" title="关闭">${icon('close', 12)}</button></div>
        <div class="selection-result-text" id="seltext"></div>
        <div class="selection-result-note" id="selnote">只覆盖常见词句，未收录内容保留原文，文字不会上传。</div>
      </div>
    </div>

    <div class="tts-bar" id="ttsbar" hidden>
      <button class="icon-btn" data-act="tts-toggle" title="暂停">${icon('pause', 15)}</button>
      <button class="icon-btn" data-act="tts-prev" title="上一句">${icon('chev-l', 15)}</button>
      <button class="icon-btn" data-act="tts-next" title="下一句">${icon('chev-r', 15)}</button>
      <div class="tts-info"><span class="tts-dot"></span><span id="ttsprog">正在朗读</span></div>
      <div class="r-spacer"></div>
      <button class="icon-btn" data-act="tts-stop" title="停止朗读">${icon('close', 15)}</button>
    </div>

    <div class="r-bar btm r-bottom">
      <button class="chapter-nav" data-act="prev-ch" title="快速跳到上一章">${icon('chev-l', 15)}<span>上一章</span></button>
      <button class="chapter-current" data-act="toc" title="打开目录，快速选择章节">
        <span class="chapter-index" id="chindex"></span>
        <span class="ch-name" id="chname"></span>
      </button>
      <div class="chapter-progress">
        <input type="range" id="pgsld" min="0" max="1000" value="0" title="全书进度：拖动可跨章，也可在当前章内微调" aria-label="全书阅读进度">
      </div>
      <div class="page-label" id="pglabel"></div>
      <button class="chapter-nav" data-act="next-ch" title="快速跳到下一章"><span>下一章</span>${icon('chev-r', 15)}</button>
    </div>

    <div class="drawer left" id="toc-drawer">
      <div class="drawer-hd"><div class="dt">目录</div><div class="r-spacer"></div>
        <button class="icon-btn" data-act="close-toc">${icon('close', 15)}</button></div>
      <div class="drawer-bd" id="toclist"></div>
    </div>

    <div class="drawer right" id="right-drawer">
      <div class="drawer-hd"><div class="dt" id="rdt">书签</div>
        <div class="seg" style="margin-left:auto">
          <button data-act="rtab" data-v="bm" class="on">书签</button>
          <button data-act="rtab" data-v="sr">搜索</button>
        </div>
        <button class="icon-btn" data-act="close-rd">${icon('close', 15)}</button></div>
      <div class="drawer-bd" id="rbody"></div>
    </div>

    <div class="pop" id="pop" style="display:none">
      <div class="pop-head"><span>阅读设置</span>
        <button class="icon-btn" data-act="font" title="关闭">${icon('close', 14)}</button></div>
      <h4>阅读偏好</h4>
      <div class="pop-row"><label>繁简</label>
        <select class="sel" id="cvt">${Object.entries(CONVERT_NAMES).map(([k, v]) => `<option value="${k}" ${this.s.convert === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div class="pop-row" id="bmrow" ${this.meta.private ? 'hidden' : ''}><label>书签</label>
        <button class="btn" data-act="bookmark" id="bmbtn" ${this.meta.private ? 'hidden' : ''}>添加书签</button></div>
      <h4>主题</h4>
      <div class="theme-opts">${THEME_OPTS.map((t) => `<button class="theme-opt ${themeId(this.s.theme) === t.id ? 'on' : ''}" data-t="${t.id}" data-act="ptheme" title="${t.hint}"><span class="prev ${t.id}"></span>${t.name}</button>`).join('')}</div>
      <h4>字体</h4>
      <div class="pop-row"><label>字形</label>
        <select class="sel" id="f-font">${Object.entries(FONT_NAMES).map(([k, v]) => `<option value="${k}" ${this.s.font === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div class="pop-row"><label>字号</label><input type="range" id="f-size" min="14" max="30" value="${this.s.size}"><span class="val" id="v-size">${this.s.size}</span></div>
      <div class="pop-row"><label>字重</label><input type="range" id="f-weight" min="300" max="700" step="100" value="${this.s.weight || 400}"><span class="val" id="v-weight">${this.s.weight || 400}</span></div>
      <div class="pop-row"><label>行距</label><input type="range" id="f-lh" min="1.4" max="2.4" step="0.05" value="${this.s.lineHeight}"><span class="val" id="v-lh">${this.s.lineHeight}</span></div>
      <div class="pop-row"><label>页宽</label><input type="range" id="f-w" min="520" max="1000" step="20" value="${this.s.width}"><span class="val" id="v-w">${this.s.width}</span></div>
      <div class="pop-row"><label>段距</label><input type="range" id="f-para" min="0" max="2" step="0.1" value="${this.s.para}"><span class="val" id="v-para">${this.s.para}</span></div>
      <h4>朗读</h4>
      <div class="pop-row"><label>语音</label><select class="sel" id="t-voice"></select></div>
      <div class="pop-row"><label>语速</label><input type="range" id="t-rate" min="0.5" max="2" step="0.05" value="${(this.s.tts && this.s.tts.rate) || 1}"><span class="val" id="v-rate">${((this.s.tts && this.s.tts.rate) || 1).toFixed(2)}</span></div>
      <div class="pop-row"><label>音调</label><input type="range" id="t-pitch" min="0.5" max="1.6" step="0.05" value="${(this.s.tts && this.s.tts.pitch) || 1}"><span class="val" id="v-pitch">${((this.s.tts && this.s.tts.pitch) || 1).toFixed(2)}</span></div>
      <div class="pop-row"><label>音量</label><input type="range" id="t-vol" min="0" max="1" step="0.05" value="${this.s.tts && this.s.tts.volume != null ? this.s.tts.volume : 1}"><span class="val" id="v-vol">${(this.s.tts && this.s.tts.volume != null ? this.s.tts.volume : 1).toFixed(2)}</span></div>
      <div class="tts-hint" id="tts-hint">语音来自系统，离线可用。想更自然可在此添加语音：Windows 设置 → 时间和语言 → 语音</div>
      <h4>排版</h4>
      <div class="seg" id="f-mode">
        <button data-act="fmode" data-v="page" class="${this.s.mode === 'page' ? 'on' : ''}">翻页</button>
        <button data-act="fmode" data-v="scroll" class="${this.s.mode === 'scroll' ? 'on' : ''}">滚动</button>
      </div>
      <div class="pop-keys">
        <span><kbd>←</kbd><kbd>→</kbd> 翻页</span>
        <span><kbd>空格</kbd> 下一页</span>
        <span><kbd>Ctrl</kbd>+<kbd>F</kbd> 搜索</span>
        <span><kbd>F11</kbd> 全屏</span>
      </div>
    </div>
  </div>`;
  }

  mount() {
    document.body.insertAdjacentHTML('beforeend', this.template());
    this.el = document.getElementById('reader');
    this.$stage = this.$('#stage');
    this.$pv = this.$('#pv');
    this.$flow = this.$('#flow');
    // 界面回归脚本（samples/verify_cdp.mjs）靠它检查章节拼接与进度计算
    window.__inkReader = this;

    this.$flow.addEventListener('click', (e) => this.onFlowClick(e));
    this.$('#selmenu').addEventListener('mousedown', (e) => e.preventDefault());
    this._onSelectionChange = () => requestAnimationFrame(() => this.updateSelectionMenu());
    document.addEventListener('selectionchange', this._onSelectionChange);
    this.$pv.addEventListener('scroll', () => {
      if (this.s.mode !== 'scroll') return;
      this.hideSelectionMenu();
      // 滚动时每帧只做一次进度计算，避免长文里频繁读取 layout 拖慢滚动
      if (!this._scrollRaf) {
        this._scrollRaf = requestAnimationFrame(() => {
          this._scrollRaf = 0;
          this.trackChain();
          this.updateChrome();
          this._save();
        });
      }
      this.maybeExtendChain();
    });
    this.el.addEventListener('mousemove', () => this.poke());
    window.addEventListener('resize', this._onResize);

    this.speaker = new Speaker(this);
    this.fillVoices();
    this.bindWheel();
    this.bindRail();
    syncPrivateUI(this);

    this.loadChapter(this.ch, this.curPage, this.scrollRatio);
  }

  /** 滚轮：翻页模式翻页，滚动模式自己滚（点击区挡住了原生滚动，必须手动转发）
   *
   * 翻页模式最容易踩的坑是「想翻下一页却退回上一页」：触摸板惯性滚动在末端
   * 会甩出几个反向的小 delta，旧实现把它们累加到同一个低阈值上就触发了上一页。
   * 这里按「一次手势」判定：间隔超过 300ms 清零、方向一变立刻清零、
   * 翻页后的冷却期内所有事件直接丢弃，不再累计。
   *
   * 光有冷却期还不够：尾巴可能拖到 400ms 之后，那时每个 delta 都小于阈值，
   * 但连着几个负值加起来照样能凑够一页。所以再记一个「刚翻过哪边」，
   * 520ms 内不接受反向翻页——真人不可能刚往下翻完半秒内又往上翻。
   */
  /** 右侧全书进度轨：拖动跳转
   *
   * 滚动模式的容器里只装相邻几章（拼接窗口），原生滚动条的比例表示的是
   * 「这几章里的位置」而不是全书，所以它永远不会随阅读变短，拖到顶端也只是
   * 回到当前窗口开头，回不到书首。这里自绘一条按全书进度排布的轨，
   * 拖动直接换算成「第几章 + 章内比例」，复用底部滑块那套 seekBook。
   */
  bindRail() {
    const rail = this.$('#rrail');
    if (!rail) return;
    let dragging = false;
    const valueAt = (clientY) => {
      const r = rail.getBoundingClientRect();
      if (!r.height) return null;
      const v = Math.min(1, Math.max(0, (clientY - r.top) / r.height));
      return String(Math.round(v * 1000));
    };
    const apply = (clientY, commit) => {
      const val = valueAt(clientY);
      if (val == null) return;
      if (commit) this.seekBook(val);
      else this.previewBook(val);
    };
    rail.addEventListener('pointerdown', (e) => {
      if (this.s.mode !== 'scroll') return;
      e.preventDefault();
      dragging = true;
      rail.classList.add('drag');
      try {
        rail.setPointerCapture(e.pointerId);
      } catch {}
      apply(e.clientY, false);
    });
    rail.addEventListener('pointermove', (e) => {
      if (dragging) apply(e.clientY, false);
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      rail.classList.remove('drag');
      try {
        rail.releasePointerCapture(e.pointerId);
      } catch {}
      apply(e.clientY, true);
    };
    rail.addEventListener('pointerup', end);
    rail.addEventListener('pointercancel', end);
  }

  bindWheel() {
    let acc = 0;
    let lastT = 0;
    this._wheelLock = 0;
    this._lastTurn = 0;
    this._turnAt = 0;
    this.$stage.addEventListener('wheel', (e) => {
      if (e.ctrlKey) return; // Ctrl+滚轮留给缩放
      if (this.drawer || this.popOpen) return;
      if (this.s.mode === 'scroll') {
        const step = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? this.$pv.clientHeight : 1;
        this.$pv.scrollTop += e.deltaY * step;
        e.preventDefault();
        return;
      }
      e.preventDefault();
      const now = performance.now();
      const gap = now - lastT;
      lastT = now;
      if (gap > 300) acc = 0;                    // 上一段手势已经结束
      if (now < this._wheelLock) { acc = 0; return; } // 冷却期内不累计
      // 行/整页模式统一换算成像素，阈值才有可比性
      const d = e.deltaMode === 1
        ? e.deltaY * 18
        : e.deltaMode === 2 ? e.deltaY * this.$pv.clientHeight : e.deltaY;
      if (acc !== 0 && Math.sign(d) !== Math.sign(acc)) acc = 0; // 换向即重来
      acc += d;
      if (Math.abs(acc) < 48) return;
      const dir = acc > 0 ? 1 : -1;
      acc = 0;
      // 刚翻过一页就别急着往回翻：惯性尾巴全落在窗口里，丢掉即可
      if (this._lastTurn && dir !== this._lastTurn && now - this._turnAt < 520) {
        this._wheelLock = now + 260;
        return;
      }
      this._lastTurn = dir;
      this._turnAt = now;
      this._wheelLock = now + 360;
      if (dir > 0) this.nextPage();
      else this.prevPage();
    }, { passive: false });
  }

  // ---------------------------------------------------------------- 朗读
  fillVoices() {
    const sel = this.$('#t-voice');
    if (!sel) return;
    const hint = this.$('#tts-hint');
    const DEFAULT_HINT = '语音来自系统，离线可用。想更自然可在此添加语音：Windows 设置 → 时间和语言 → 语音';
    const cur = (this.s.tts && this.s.tts.voice) || '';
    const fill = (list) => {
      if (list.length) {
        if (hint) hint.textContent = DEFAULT_HINT;
      } else if (hint) {
        hint.textContent = '正在读取系统语音…';
      }
      if (!list.length) {
        if (sel.options.length <= 1) sel.innerHTML = '<option value="">（正在读取系统语音…）</option>';
        // 语音列表是异步就绪的，稍后再试
        setTimeout(() => {
          const again = listVoices();
          if (again.length) fill(again);
          else if (hint) hint.textContent = '没有检测到可用语音。请在 Windows 设置 → 时间和语言 → 语音 中添加语音包。';
        }, 1200);
        return;
      }
      sel.innerHTML = list
        .map((v) => `<option value="${esc(v.id)}" ${v.id === cur ? 'selected' : ''}>${esc(v.label)}</option>`)
        .join('');
      if (!cur || !list.some((v) => v.id === cur)) {
        sel.value = list[0].id;
        this.saveTts({ voice: list[0].id });
      }
    };
    if (ttsSupported()) onVoicesReady(fill);
    else fill([]);
  }

  saveTts(patch) {
    patchSettings({ tts: { ...(this.s.tts || {}), ...patch } });
  }

  notify(msg) {
    toast(msg, 2600);
  }

  onSpeakState() {
    const sp = this.speaker;
    const bar = this.$('#ttsbar');
    if (bar) bar.hidden = !sp.active;
    const btn = this.$('[data-act="tts"]');
    if (btn) {
      btn.innerHTML = icon(sp.active ? 'speaker-wave' : 'speaker', 17);
      btn.classList.toggle('on', !!sp.active);
      btn.title = sp.active ? '停止朗读' : '语音朗读';
    }
    const tg = this.$('[data-act="tts-toggle"]');
    if (tg) {
      tg.innerHTML = icon(sp.paused ? 'play' : 'pause', 15);
      tg.title = sp.paused ? '继续' : '暂停';
    }
    if (bar) bar.classList.toggle('paused', !!sp.paused);
  }

  updateSpeakUI(cur, total) {
    const p = this.$('#ttsprog');
    if (!p) return;
    p.textContent = cur && total ? `正在朗读 ${cur} / ${total}` : '正在朗读';
  }

  /** 朗读跟随：滚动模式滚动到可见，翻页模式自动翻到该段落所在页 */
  followSpeak(el) {
    if (!el) return;
    const pv = this.$pv;
    const box = pv.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (this.s.mode === 'scroll') {
      if (r.top < box.top + 40 || r.bottom > box.bottom - 40) {
        const target = pv.scrollTop + (r.top - box.top) - box.height * 0.35;
        pv.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
      }
      return;
    }
    if (this.loading) return;
    const step = this.step || 1;
    if (r.top < box.top - 2 || r.bottom > box.bottom + 2 || r.left < box.left - 2 || r.right > box.right + 2) {
      const delta = Math.round((r.left - box.left) / step);
      const page = Math.max(0, Math.min(this.pages - 1, this.curPage + delta));
      if (page !== this.curPage) this.goPage(page);
    }
  }

  /** 本章读完：还有下一章就自动续读 */
  speakNextChapter() {
    // 滚动模式下容器里可能已经拼进后面几章，续读要从最后一块往后接，
    // 否则会重新读一遍已经在屏幕上的内容。
    const last = this.s.mode === 'scroll' && this.chain.length
      ? this.chain[this.chain.length - 1].ch
      : this.ch;
    if (last >= this.total - 1) {
      this.notify('已读完全书');
      return false;
    }
    this._keepSpeaking = true;
    this.loadChapter(last + 1, 0);
    return true;
  }

  destroy() {
    clearTimeout(this._imt);
    if (this._scrollRaf) cancelAnimationFrame(this._scrollRaf);
    window.removeEventListener('resize', this._onResize);
    document.removeEventListener('selectionchange', this._onSelectionChange);
    if (this.editor) this.editor.close(true);
    if (this.speaker) this.speaker.stop('destroy');
    if (this.meta.private) api.closePrivate(this.meta.id).catch(() => {});
    else this._saveNow();
    if (this.el) this.el.remove();
  }

  // ---------------------------------------------------------------- 编辑正文

  async openEditor() {
    if (!this.editable) {
      toast('这种格式不支持编辑正文');
      return;
    }
    if (this.editor) {
      this.editor.focus();
      return;
    }
    if (this.speaker && this.speaker.active) this.speaker.stop('edit');
    let data;
    try {
      data = await api.bookText(this.meta.id);
    } catch (e) {
      toast(e.message || '读取正文失败');
      return;
    }
    this.editor = new TextEditor(this, data);
    this.editor.mount();
  }

  /** 保存后重新取目录：改过标题或增删章节时，章节号和总章数都会变 */
  async reloadAfterEdit() {
    this._blockCache.clear();
    try {
      const info = await api.book(this.meta.id);
      this.meta = info.meta;
      this.toc = info.toc || [];
      this.total = Math.max(1, this.toc.length);
      this.bookmarks = info.bookmarks || this.bookmarks;
    } catch { /* 目录取不到就沿用旧结构，正文已经落盘 */ }
    this.loadChapter(Math.max(0, Math.min(this.ch, this.total - 1)), 0);
  }

  // ---------------------------------------------------------------- 章节加载与分页

  /** 章头：Markdown 正文自带标题（含锚点 id），不再重复渲染 */
  blockHead(data) {
    if (this.meta.kind === 'md') return '';
    return `<div class="ch-head"><div class="ch-title">${esc(data.title)}</div><div class="ch-rule"></div></div>`;
  }

  /** 滚动模式：把本章作为第一块渲染，之后由 fillChain 前后补齐 */
  buildChain(idx, data) {
    this._chainSeq += 1;
    this.$flow.innerHTML = '';
    const sec = this.makeBlock(idx, data);
    this.$flow.appendChild(sec);
    this.chain = [{ ch: idx, el: sec }];
  }

  makeBlock(ch, data) {
    const sec = document.createElement('section');
    sec.className = 'ch-block';
    sec.dataset.ch = String(ch);
    sec.dataset.title = data.title || '';
    sec.innerHTML = this.blockHead(data) + data.html;
    return sec;
  }

  /** 把滚动位置落到某一章的指定比例处 */
  scrollToBlock(ch, ratio = 0) {
    const block = this.chain.find((b) => b.ch === ch);
    if (!block) return;
    const pv = this.$pv;
    const top = block.el.offsetTop;
    const h = block.el.offsetHeight || 0;
    const r = Math.min(1, Math.max(0, Number(ratio) || 0));
    if (r <= 0) {
      pv.scrollTop = Math.max(0, top - 20);
      return;
    }
    // 比例按「可滚动的距离」算，拖到底才是这一章真正看完
    const span = h - pv.clientHeight;
    pv.scrollTop = Math.max(0, span > 8 ? top + r * span : top + r * h);
  }

  /** 滚到了全书最后一个字的位置（容器末端且最后一章已经在里面） */
  atBookEnd() {
    const pv = this.$pv;
    if (!pv) return false;
    const last = this.chain[this.chain.length - 1];
    if (!last || last.ch !== this.total - 1) return false;
    if (pv.scrollHeight - pv.clientHeight <= 2) return false; // 一屏放得下，谈不上「到底」
    return pv.scrollTop + pv.clientHeight >= pv.scrollHeight - 4;
  }

  async fetchBlock(ch) {
    if (ch < 0 || ch >= this.total) return null;
    if (this._blockCache.has(ch)) return this._blockCache.get(ch);
    try {
      const data = await api.chapter(this.meta.id, ch, this.s.convert);
      this._blockCache.set(ch, data);
      if (this._blockCache.size > 8) {
        // 只淘汰与当前阅读位置无关的旧块
        for (const key of this._blockCache.keys()) {
          if (Math.abs(key - this.ch) > 2) {
            this._blockCache.delete(key);
            break;
          }
        }
      }
      return data;
    } catch {
      return null;
    }
  }

  /** 滚动模式：向前/向后各补一章，滚到边缘时正文自然接上，不用手动切换 */
  async fillChain() {
    if (this.s.mode !== 'scroll' || this._chainBusy || !this.chain.length) return;
    this._chainBusy = true;
    const seq = this._chainSeq;
    let changed = false;
    try {
      // 只在真的接近某一端时才补，否则会「补了又裁、裁了又补」空转
      if (this.needsMoreBelow()) {
        const last = this.chain[this.chain.length - 1].ch;
        if (last < this.total - 1) {
          const data = await this.fetchBlock(last + 1);
          if (seq === this._chainSeq && data && this.s.mode === 'scroll'
            && !this.chain.some((b) => b.ch === last + 1)) {
            const sec = this.makeBlock(last + 1, data);
            this.$flow.appendChild(sec);
            this.chain.push({ ch: last + 1, el: sec });
            this.renderMath(sec);
            changed = true;
          }
        }
      }
      if (this.needsMoreAbove()) {
        const first = this.chain[0].ch;
        if (first > 0) {
          const data = await this.fetchBlock(first - 1);
          if (seq === this._chainSeq && data && this.s.mode === 'scroll'
            && !this.chain.some((b) => b.ch === first - 1)) {
            const sec = this.makeBlock(first - 1, data);
            const pv = this.$pv;
            const before = pv.scrollHeight;
            this.$flow.insertBefore(sec, this.$flow.firstChild);
            this.chain.unshift({ ch: first - 1, el: sec });
            this.renderMath(sec);
            // 上面补进来的内容会把视野往下推，必须立刻按增量抵消。
            // 读一次 scrollHeight 会强制重排，拿到的是插入后的真实高度；
            // 不能放进 rAF —— 同一轮里的 trimChain 也会改 scrollTop，两者会互相抵消。
            pv.scrollTop += pv.scrollHeight - before;
            changed = true;
          }
        }
      }
      this.trimChain();
    } finally {
      this._chainBusy = false;
      // 补完还不够就接着补，但要设上限：万一两个阈值又因某种原因对不上，
      // 这层保险能兜住，不至于把主线程锁死。真正的用户滚动会重置计数。
      this._chainRuns = (this._chainRuns || 0) + 1;
      if (changed && this._chainRuns < 8
        && (this.needsMoreAbove() || this.needsMoreBelow())) {
        setTimeout(() => this.fillChain(), 0);
      }
    }
  }

  maybeExtendChain() {
    if (this._chainBusy) return;
    if (this.needsMoreAbove() || this.needsMoreBelow()) {
      this._chainRuns = 0;   // 新的一轮，重新给自续次数
      this.fillChain();
    }
  }

  /** 快到底了：提前不到一屏就把下一章接上，滚动时看不到接缝。
   *
   * 预留距离绝不能超过一屏：超过了就意味着「无论滚到哪都算接近底部」。
   * 短章节的文档（笔记里每个小标题都算一章）会因此每帧补一章，
   * 补满又立刻被 trimChain 裁掉，主线程被死循环占满。
   */
  needsMoreBelow() {
    const pv = this.$pv;
    if (!pv) return false;
    const margin = Math.max(240, pv.clientHeight * 0.9);
    return pv.scrollTop + pv.clientHeight > pv.scrollHeight - margin;
  }

  needsMoreAbove() {
    const pv = this.$pv;
    if (!pv) return false;
    return pv.scrollTop < Math.max(300, pv.clientHeight * 0.5);
  }

  /** 裁剪上方块：按「保留多少像素」算，不按块数。
   *
   * 按块数裁剪会跟 needsMoreBelow 的像素阈值打架 —— 短章节时 3 块加起来
   * 还不到一屏，补一章立刻又得裁一章，两边互相触发形成死循环。
   * 这里保证当前章上方始终留着两屏内容，长章节一块两块就够，短章节多留几块。
   */
  trimChain() {
    const pv = this.$pv;
    if (!pv) return;
    const keepAbove = Math.max(pv.clientHeight * 2, 1200);
    while (this.chain.length > 2) {
      const idx = this.chain.findIndex((b) => b.ch === this.ch);
      if (idx <= 0) break;
      const first = this.chain[0];
      const cur = this.chain[idx];
      // 首块底部到当前块顶部的距离，够两屏才裁
      const above = cur.el.offsetTop - (first.el.offsetTop + first.el.offsetHeight);
      if (above < keepAbove) break;
      // 先记下滚动位置和总高，再移除；移除后浏览器会把 scrollTop 直接钳到新的上限，
      // 所以必须自己按「总高实际减少了多少」重新算，不能只减块高
      // （块之间的分隔线会跟着增删，差几十像素）。
      const before = pv.scrollTop;
      const sh = pv.scrollHeight;
      const block = this.chain.shift();
      block.el.remove();
      const delta = sh - pv.scrollHeight;
      pv.scrollTop = Math.max(0, before - delta);
    }
  }

  /** 滚动时判断视口顶部落在哪一章，并据此更新章节号与进度 */
  trackChain() {
    if (this.s.mode !== 'scroll' || !this.chain.length) return;
    const pv = this.$pv;
    const box = pv.getBoundingClientRect();
    const line = box.top + Math.min(box.height * 0.34, 240);
    // 读到最后时视口里只剩最后几行的前一章，按「读到末尾」算最后一章
    let cur = this.chain[0];
    for (const b of this.chain) {
      if (b.el.getBoundingClientRect().top <= line) cur = b;
    }
    if (this.atBookEnd()) cur = this.chain[this.chain.length - 1];
    if (cur.ch === this.ch) return;
    this.ch = cur.ch;
    this.chTitle = cur.el.dataset.title || this.toc[cur.ch]?.title || '';
    this.renderToc();
  }

  async loadChapter(idx, page = 0, scrollRatio = 0, withinRatio = null) {
    if (this.loading) {
      // 正在加载：延后重试，不丢操作
      setTimeout(() => this.loadChapter(idx, page, scrollRatio, withinRatio), 150);
      return;
    }
    if (this.speaker && this.speaker.active && !this._keepSpeaking) this.speaker.stop('chapter-change');
    this.loading = true;
    this.$('#loading').style.display = 'grid';
    try {
      const data = await api.chapter(this.meta.id, idx, this.s.convert);
      // 目录长度与章节总数必须严格对齐：旧版 Markdown 的 toc 列出全部标题、
      // chapter 却固定 total=1，导致目录点击报错、底部章节按钮一直禁用。
      const total = Math.max(1, Number(data.total) || this.toc.length);
      if (total !== this.total || this.toc.length !== total) {
        this.total = total;
        while (this.toc.length < total) {
          this.toc.push({ title: `第 ${this.toc.length + 1} 节`, index: this.toc.length });
        }
        if (this.toc.length > total) this.toc.length = total;
      }
      this.ch = idx;
      this.seekRatio = withinRatio == null ? 0 : Math.min(1, Math.max(0, withinRatio));
      this.chTitle = data.title;
      this._blockCache.set(idx, data);
      this.el.classList.toggle('scroll-mode', this.s.mode === 'scroll');
      if (this.s.mode === 'scroll') {
        this.$stage.classList.add('scroll');
        this.buildChain(idx, data);
        const ratio = withinRatio == null ? scrollRatio : withinRatio;
        requestAnimationFrame(() => {
          this.scrollToBlock(idx, ratio);
          this.updateChrome();
          this._save();
          this.fillChain();
        });
      } else {
        this.$stage.classList.remove('scroll');
        this.chain = [];
        this.$flow.innerHTML = this.blockHead(data) + data.html;
        this.relayout();
        const target = withinRatio == null ? page : Math.round(withinRatio * Math.max(0, this.pages - 1));
        this.goPage(target, true);
      }
      this.renderMath();
      this.renderToc();
      this.updateChrome();
      this._save();
    } catch (e) {
      toast(e.message);
    } finally {
      this.loading = false;
      this.$('#loading').style.display = 'none';
      // 章节刚换好，挡一下滚动惯性，免得立刻又翻过一页
      this._wheelLock = performance.now() + 320;
      if (this._keepSpeaking) {
        this._keepSpeaking = false;
        if (this.speaker) this.speaker.continueAfterChapter();
      }
    }
  }

  relayout() {
    if (this.s.mode === 'scroll') {
      this.pages = 1;
      return;
    }
    const flow = this.$flow;
    const cs = getComputedStyle(flow);
    // 真正可用于排字的内宽 = 元素宽度 - 左右内边距（内边距就是纸面留白）
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const w = Math.max(200, flow.clientWidth - padX);
    flow.style.columnWidth = w + 'px';
    const gap = parseFloat(cs.columnGap) || 0;
    this.step = w + gap;
    // scrollWidth 含左右内边距，先减掉再算栏数
    const content = Math.max(0, flow.scrollWidth - padX);
    this.pages = Math.max(1, Math.ceil(content / this.step));
    this.goPage(Math.min(this.curPage, this.pages - 1), true);
  }

  goPage(n, silent = false) {
    this.curPage = Math.max(0, Math.min(this.pages - 1, n));
    if (this.s.mode !== 'scroll' && this.step) {
      this.$flow.style.transform = `translateX(${-this.curPage * this.step}px)`;
    }
    this.updateChrome();
    if (!silent) this._save();
  }

  nextPage() {
    if (this.s.mode === 'scroll') {
      this.$pv.scrollBy({ top: this.$pv.clientHeight * 0.92, behavior: 'smooth' });
      this.maybeExtendChain();
      return;
    }
    // 加载中直接忽略，不排队：排队会让一次惯性连翻好几页
    if (this.loading) return;
    if (this.curPage < this.pages - 1) this.goPage(this.curPage + 1);
    else if (this.ch < this.total - 1) this.loadChapter(this.ch + 1, 0);
  }

  prevPage() {
    if (this.s.mode === 'scroll') {
      this.$pv.scrollBy({ top: -this.$pv.clientHeight * 0.92, behavior: 'smooth' });
      this.maybeExtendChain();
      return;
    }
    if (this.loading) return;
    if (this.curPage > 0) this.goPage(this.curPage - 1);
    else if (this.ch > 0) this.loadChapter(this.ch - 1, 99999);
  }

  reloadKeepPos() {
    const ratio = this.s.mode === 'scroll' ? this.withinPct() : 0;
    this.loadChapter(this.ch, this.curPage, ratio);
  }

  // ---------------------------------------------------------------- 状态显示

  withinPct() {
    if (this.s.mode === 'scroll') {
      // 拼接后滚动容器里有好几章，进度必须相对「当前这一块」算
      const block = this.chain.find((b) => b.ch === this.ch);
      if (!block) return 0;
      const pv = this.$pv;
      const max = pv.scrollHeight - pv.clientHeight;
      // 一屏就放得下的内容没有可滚距离，只能用滑块拖出的比例表达
      if (max <= 2) return Math.min(1, Math.max(0, this.seekRatio));
      if (this.atBookEnd() && this.ch === this.total - 1) return 1;
      const box = pv.getBoundingClientRect();
      const r = block.el.getBoundingClientRect();
      const h = block.el.offsetHeight || 1;
      const span = h - box.height;
      const ratio = span > 8 ? (box.top - r.top) / span : (box.top - r.top) / h;
      return Math.min(1, Math.max(0, ratio));
    }
    // 只有一页时用滑块拖出的比例，避免刚打开就显示该章已读完（全书百分比虚高）
    return this.pages > 1 ? this.curPage / (this.pages - 1) : this.seekRatio;
  }

  pct() {
    const within = this.withinPct();
    if (this.total <= 1) return Math.min(1, Math.max(0, within));
    return Math.min(1, Math.max(0, (this.ch + within) / this.total));
  }

  seekWithin(value, save = false) {
    const within = Math.min(1, Math.max(0, Number(value) / 1000));
    this.seekRatio = within;
    if (this.s.mode === 'scroll') {
      this.scrollToBlock(this.ch, within);
      this.updateChrome();
    } else {
      this.goPage(Math.round(within * Math.max(0, this.pages - 1)), !save);
    }
    if (save) this._save();
  }

  /** 把滑块值（0..1000）换算成「第几章 + 章内比例」 */
  bookPosition(value) {
    const v = Math.min(1, Math.max(0, Number(value) / 1000));
    const pos = v * this.total;
    const ch = Math.min(this.total - 1, Math.floor(pos));
    const within = Math.min(1, Math.max(0, pos - ch));
    return { v, ch, within };
  }

  /** 松手提交：跨章就加载目标章并按比例定位，同章直接微调页/滚动位置 */
  seekBook(value) {
    const { ch, within } = this.bookPosition(value);
    if (ch !== this.ch) {
      this.loadChapter(ch, 0, 0, within);
      return;
    }
    this.seekWithin(String(Math.round(within * 1000)), true);
  }

  /** 拖动过程中：同章实时跟随，跨章只显示目标，避免每帧都触发章节加载 */
  previewBook(value) {
    const { v, ch, within } = this.bookPosition(value);
    if (ch === this.ch) {
      this.seekWithin(String(Math.round(within * 1000)), false);
      return;
    }
    const pl = this.$('#pglabel');
    if (pl) pl.textContent = `跳至 ${ch + 1} / ${this.total} 章 · 全书 ${Math.round(v * 100)}%`;
  }

  updateChrome() {
    const t = this.$('#rtitle');
    if (t) t.innerHTML = `<b>${esc(this.meta.title)}</b> <span style="color:var(--text-3)">·</span> ${esc(this.chTitle || '')}`;
    const cn = this.$('#chname');
    if (cn) cn.textContent = this.chTitle || '';
    const ci = this.$('#chindex');
    if (ci) ci.textContent = `${this.ch + 1} / ${this.total}`;
    const bookPct = Math.round(this.pct() * 100);
    const pl = this.$('#pglabel');
    if (pl) pl.textContent = this.s.mode === 'scroll'
      ? `本章 ${Math.round(this.withinPct() * 100)}% · 全书 ${bookPct}%`
      : `${this.curPage + 1} / ${this.pages} 页 · 全书 ${bookPct}%`;
    const sl = this.$('#pgsld');
    // 滑块代表全书进度（不是章内进度），这样单章书拖到底是停在末尾而不是跳回开头
    if (sl && document.activeElement !== sl) sl.value = String(Math.round(this.pct() * 1000));
    // 右侧进度轨：填充高度与圆点位置都按全书百分比走，滚动中每帧刷新
    const fill = this.$('#rrailfill');
    if (fill) {
      const p = (this.pct() * 100).toFixed(2) + '%';
      fill.style.height = p;
      const dot = this.$('#rraildot');
      if (dot) dot.style.top = p;
    }
    const prev = this.$('[data-act="prev-ch"]');
    const next = this.$('[data-act="next-ch"]');
    if (prev) prev.disabled = this.ch <= 0;
    if (next) next.disabled = this.ch >= this.total - 1;
    this.el.querySelectorAll('.toc-item').forEach((n) => {
      n.classList.toggle('on', Number(n.dataset.i) === this.ch);
    });
  }

  _saveNow() {
    if (this.meta.private) return;
    api.progress(this.meta.id, {
      chapter: this.ch,
      page: this.curPage,
      scroll: this.withinPct(),
      pct: this.pct(),
    }).catch(() => {});
  }

  // ---------------------------------------------------------------- 目录 / 书签 / 搜索

  renderToc() {
    const list = this.$('#toclist');
    if (!list) return;
    list.innerHTML = this.toc.map((t, i) => `
      <div class="toc-item ${i === this.ch ? 'on' : ''}" data-act="toc-item" data-i="${i}">
        <span class="ti">${i + 1}</span><span class="tt">${esc(t.title)}</span>
      </div>`).join('');
    const on = list.querySelector('.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  renderBookmarks() {
    this.$('#rdt').textContent = '书签';
    const body = this.$('#rbody');
    if (!this.bookmarks.length) {
      body.innerHTML = `<div class="sr-empty">还没有书签<br>阅读时点顶栏的书签图标即可留下标记</div>`;
      return;
    }
    body.innerHTML = `<div class="search-res">${this.bookmarks.map((b) => `
      <div class="bm-item" data-act="bm-item" data-ch="${b.chapter}">
        <div class="bm-label">${icon('bookmark-f', 12)}${esc(b.label || '书签')}</div>
        <div class="bm-ex">${esc(b.excerpt)}</div>
        <div class="bm-meta">${new Date(b.created * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          <button class="bm-del" data-act="bm-del" data-id="${b.id}" title="删除">${icon('trash', 13)}</button>
        </div>
      </div>`).join('')}</div>`;
  }

  async addBookmark() {
    if (this.meta.private) {
      toast('无痕阅读不会保存书签');
      return;
    }
    if (this.popOpen) this.togglePop(false);
    const label = this.s.mode === 'scroll'
      ? `${this.chTitle} · ${Math.round(this.pct() * 100)}%`
      : `${this.chTitle} · 第 ${this.curPage + 1} 页`;
    try {
      const res = await api.addBookmark(this.meta.id, {
        chapter: this.ch,
        loc: label,
        label: '书签',
        excerpt: this.visibleText(60),
      });
      this.bookmarks = res.bookmarks;
      this.openRight('bm');
      toast('已添加书签');
    } catch (e) {
      toast(e.message);
    }
  }

  visibleText(n) {
    const txt = this.$flow.textContent.replace(/\s+/g, ' ').trim();
    const ratio = this.pct();
    const pos = Math.floor(txt.length * ratio);
    return txt.slice(Math.max(0, pos - 8), pos + n) || txt.slice(0, n);
  }

  openRight(tab) {
    this.drawer = 'right';
    this.rightTab = tab;
    this.$('#toc-drawer').classList.remove('open');
    this.$('#right-drawer').classList.add('open');
    this.el.querySelectorAll('[data-act="rtab"]').forEach((b) => b.classList.toggle('on', b.dataset.v === tab));
    if (tab === 'bm') this.renderBookmarks();
    else this.renderSearchBox();
    this.pokeClear();
  }

  renderSearchBox() {
    this.$('#rdt').textContent = '搜索';
    this.$('#rbody').innerHTML = `
      <div style="display:flex;gap:8px;padding:4px 2px 12px">
        <div class="search-box" style="flex:1;width:auto">${icon('search', 15)}<input id="srinput" placeholder="在本书中搜索" value="${esc(this.kw)}"></div>
        <button class="btn primary" data-act="do-search">搜索</button>
      </div>
      <div class="search-res" id="srres"><div class="sr-empty">输入关键词后回车</div></div>`;
    const input = this.$('#srinput');
    input.focus();
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') this.runSearch();
    });
    input.addEventListener('input', () => { this.kw = input.value; });
  }

  async runSearch() {
    const kw = (this.$('#srinput')?.value || '').trim();
    if (!kw) return;
    this.kw = kw;
    const res = this.$('#srres');
    res.innerHTML = `<div class="sr-empty"><div class="spin"></div></div>`;
    try {
      const { results } = await api.search(this.meta.id, kw, this.s.convert);
      if (!results.length) {
        res.innerHTML = `<div class="sr-empty">没有找到「${esc(kw)}」</div>`;
        return;
      }
      res.innerHTML = results.map((r) => `
        <div class="sr-item" data-act="sr-jump" data-ch="${r.chapter}">
          <div class="sr-ch">${esc(r.title)}</div>
          <div class="sr-ex">${this.hl(r.excerpt, kw)}</div>
        </div>`).join('');
    } catch (e) {
      res.innerHTML = `<div class="sr-empty">${esc(e.message)}</div>`;
    }
  }

  hl(text, kw) {
    const idx = text.toLowerCase().indexOf(kw.toLowerCase());
    if (idx < 0) return esc(text);
    return esc(text.slice(0, idx)) + '<mark>' + esc(text.slice(idx, idx + kw.length)) + '</mark>' + esc(text.slice(idx + kw.length));
  }

  highlightInFlow(kw) {
    const flow = this.$flow;
    flow.querySelectorAll('mark.hl').forEach((m) => m.replaceWith(document.createTextNode(m.textContent)));
    flow.normalize();
    const lower = kw.toLowerCase();
    const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT);
    const targets = [];
    while (walker.nextNode()) {
      const n = walker.currentNode;
      if (n.nodeValue && n.nodeValue.toLowerCase().includes(lower)) targets.push(n);
    }
    for (const n of targets) {
      const text = n.nodeValue;
      const idx = text.toLowerCase().indexOf(lower);
      const after = n.splitText(idx);
      const rest = after.splitText(kw.length);
      const mark = document.createElement('mark');
      mark.className = 'hl';
      mark.textContent = after.nodeValue;
      after.replaceWith(mark);
      void rest;
    }
    this.relayout();
  }

  // ---------------------------------------------------------------- 选中文字操作

  updateSelectionMenu() {
    const menu = this.$('#selmenu');
    if (!menu || !this.$flow) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount < 1 || sel.isCollapsed) {
      this.hideSelectionMenu();
      return;
    }
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
      ? range.commonAncestorContainer.parentElement
      : range.commonAncestorContainer;
    if (!node || !this.$flow.contains(node)) {
      this.hideSelectionMenu();
      return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text) {
      this.hideSelectionMenu();
      return;
    }
    const changed = text !== this.selectedText;
    this.selectedText = text.slice(0, 2000);
    const rect = range.getBoundingClientRect();
    const host = this.el.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      this.hideSelectionMenu();
      return;
    }
    menu.hidden = false;
    if (changed) this.$('#selresult').hidden = true;
    const x = Math.min(host.width - 12, Math.max(12, rect.left - host.left + rect.width / 2));
    const above = rect.top - host.top - 10;
    if (above > 54) {
      menu.style.left = `${x}px`;
      menu.style.top = `${above}px`;
      menu.style.transform = 'translate(-50%, -100%)';
    } else {
      menu.style.left = `${x}px`;
      menu.style.top = `${rect.bottom - host.top + 10}px`;
      menu.style.transform = 'translate(-50%, 0)';
    }
    this.pokeClear();
  }

  hideSelectionMenu(clear = false) {
    const menu = this.$('#selmenu');
    if (menu) menu.hidden = true;
    if (clear) {
      this.selectedText = '';
      const sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    }
  }

  async copySelection() {
    const text = this.selectedText;
    if (!text) return;
    try {
      if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('已复制所选文字');
    this.hideSelectionMenu(true);
  }

  async saveExcerpt() {
    if (!this.selectedText) return;
    if (this.meta.private) {
      toast('无痕阅读不会保存摘录');
      return;
    }
    try {
      await api.addExcerpt({
        bid: this.meta.id,
        title: this.meta.title,
        chapter: this.chTitle || '',
        text: this.selectedText,
      });
      toast('已保存到摘录');
      this.hideSelectionMenu(true);
    } catch (e) {
      toast(e.message || '保存摘录失败');
    }
  }

  async translateSelection() {
    const text = this.selectedText;
    if (!text) return;
    const result = this.$('#selresult');
    const out = this.$('#seltext');
    const note = this.$('#selnote');
    result.hidden = false;
    out.textContent = '正在本地查词…';
    note.textContent = '文字只在本机处理，不会上传。';
    try {
      const data = await api.translate(text);
      this.$('#seldir').textContent = data.direction || '中英互译';
      out.textContent = data.text || '本地词库没有找到对应译文';
      note.textContent = data.limited
        ? '本地基础词库未覆盖部分词句，未识别内容会保留原文。'
        : '使用本地基础词库，文字不会上传。';
    } catch (e) {
      out.textContent = e.message || '翻译失败';
      note.textContent = '没有向网络发送任何内容。';
    }
  }

  // ---------------------------------------------------------------- 链接与公式

  onFlowClick(e) {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    const goto = a.dataset.goto;
    if (goto !== undefined && goto !== '') {
      const [chStr, frag] = String(goto).split(':');
      const ch = parseInt(chStr, 10);
      if (!isNaN(ch) && ch !== this.ch) {
        this.loadChapter(ch, 0);
        return;
      }
      if (frag) this.jumpAnchor(frag);
      return;
    }
    const href = a.getAttribute('href') || '';
    if (/^https?:/i.test(href)) bridge('open_external', href).catch(() => {});
  }

  jumpAnchor(frag) {
    let el = null;
    try {
      el = this.$flow.querySelector('#' + CSS.escape(frag));
    } catch {
      el = this.$flow.querySelector(`[id="${frag}"]`);
    }
    if (!el) return;
    if (this.s.mode === 'scroll') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    this.goPage(Math.max(0, Math.round(el.offsetLeft / this.step)));
  }

  renderMath(root = null) {
    const target = root || this.$flow;
    if (!target) return;
    const source = target.textContent || '';
    if (!source.includes('$') && !source.includes('\\(') && !source.includes('\\[')) return;
    ensureMathAssets().then(() => {
      if (!window.renderMathInElement || !target.isConnected) return;
      try {
        window.renderMathInElement(target, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
          ],
          throwOnError: false,
        });
        // 公式换成排版盒后高度会变：翻页模式要重新数栏，滚动模式自然撑高即可
        if (!root && this.s.mode !== 'scroll') this.relayout();
      } catch { /* 公式渲染失败不影响阅读 */ }
    }).catch(() => { /* 资源加载失败不影响普通阅读 */ });
  }

  // ---------------------------------------------------------------- 沉浸模式

  poke() {
    if (this.drawer || this.popOpen) return;
    this.el.classList.remove('immersive');
    clearTimeout(this._imt);
    this._imt = setTimeout(() => {
      if (!this.drawer && !this.popOpen) this.el.classList.add('immersive');
    }, 2800);
  }

  pokeClear() {
    clearTimeout(this._imt);
    this.el.classList.remove('immersive');
  }

  // ---------------------------------------------------------------- 事件

  onAction(name, el) {
    switch (name) {
      case 'back': location.hash = '#/library'; break;
      case 'toc':
        if (this.drawer === 'toc') this.closeDrawers();
        else {
          this.drawer = 'toc';
          this.$('#right-drawer').classList.remove('open');
          this.$('#toc-drawer').classList.add('open');
          this.renderToc();
          this.pokeClear();
        }
        break;
      case 'search': this.openRight('sr'); break;
      case 'edit': this.openEditor(); break;
      case 'bookmark': this.addBookmark(); break;
      case 'sel-speak':
        if (this.selectedText) {
          this.speaker.speakText(this.selectedText);
          this.hideSelectionMenu(true);
        }
        break;
      case 'sel-translate': this.translateSelection(); break;
      case 'sel-excerpt': this.saveExcerpt(); break;
      case 'sel-copy': this.copySelection(); break;
      case 'sel-close': this.hideSelectionMenu(true); break;
      case 'tts':
        if (this.speaker.active) this.speaker.stop('user');
        else {
          this.speaker.startFromVisible();
          if (this.speaker.active) this.pokeClear();
        }
        break;
      case 'tts-toggle':
        if (this.speaker.paused) this.speaker.resume();
        else this.speaker.pause();
        break;
      case 'tts-prev': this.speaker.prev(); break;
      case 'tts-next': this.speaker.next(); break;
      case 'tts-stop': this.speaker.stop(); break;
      case 'font': this.togglePop(); break;
      case 'private-toggle': togglePrivateMode(this); break;
      case 'prev': this.prevPage(); break;
      case 'next': this.nextPage(); break;
      case 'chrome':
        // 面板/抽屉开着时，点正文先收起面板，而不是把工具栏一起藏掉
        if (this.popOpen) {
          this.togglePop(false);
          break;
        }
        if (this.drawer) {
          this.closeDrawers();
          break;
        }
        this.el.classList.add('immersive');
        clearTimeout(this._imt);
        break;
      case 'prev-ch': if (this.ch > 0) this.loadChapter(this.ch - 1, 0); break;
      case 'next-ch': if (this.ch < this.total - 1) this.loadChapter(this.ch + 1, 0); break;
      case 'close-toc':
      case 'close-rd': this.closeDrawers(); break;
      case 'toc-item':
        this.loadChapter(Number(el.dataset.i), 0);
        this.closeDrawers();
        break;
      case 'rtab': this.openRight(el.dataset.v); break;
      case 'do-search': this.runSearch(); break;
      case 'sr-jump': {
        const ch = Number(el.dataset.ch);
        this.closeDrawers();
        this.loadChapter(ch, 0).then(() => this.kw && this.highlightInFlow(this.kw));
        break;
      }
      case 'bm-del': {
        const id = el.dataset.id;
        api.delBookmark(this.meta.id, id).then((res) => {
          this.bookmarks = res.bookmarks;
          this.renderBookmarks();
        }).catch(() => {});
        break;
      }
      case 'bm-item': {
        const ch = Number(el.dataset.ch);
        this.closeDrawers();
        this.loadChapter(ch, 0);
        break;
      }
      case 'ptheme': {
        const t = el.dataset.t;
        patchSettings({ theme: t });
        this.el.querySelectorAll('.theme-opt').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
        break;
      }
      case 'fmode': {
        const mode = el.dataset.v;
        patchSettings({ mode });
        this.el.querySelectorAll('#f-mode button').forEach((b) => b.classList.toggle('on', b.dataset.v === mode));
        this.reloadKeepPos();
        break;
      }
      default: break;
    }
  }

  closeDrawers() {
    this.drawer = null;
    this.$('#toc-drawer').classList.remove('open');
    this.$('#right-drawer').classList.remove('open');
  }

  togglePop(force) {
    this.popOpen = force === undefined ? !this.popOpen : !!force;
    const pop = this.$('#pop');
    if (pop) pop.style.display = this.popOpen ? 'block' : 'none';
    const btn = this.$('[data-act="font"]');
    if (btn) btn.classList.toggle('on', this.popOpen);
    if (this.popOpen) this.pokeClear();
  }

  onChange(el) {
    if (el.id === 'cvt') {
      patchSettings({ convert: el.value });
      this.reloadKeepPos();
    } else if (el.id === 'f-font') {
      patchSettings({ font: el.value });
    } else if (el.id === 't-voice') {
      this.saveTts({ voice: el.value });
      if (this.speaker && this.speaker.active) this.speaker.play(this.speaker.idx);
    } else if (el.id === 'pgsld') {
      this.seekBook(el.value);
    }
  }

  onInput(el) {
    if (el.id === 'pgsld') {
      this.previewBook(el.value);
      return;
    }
    const ttsMap = {
      't-rate': ['rate', 'v-rate'],
      't-pitch': ['pitch', 'v-pitch'],
      't-vol': ['volume', 'v-vol'],
    };
    if (ttsMap[el.id]) {
      const [key, valId] = ttsMap[el.id];
      const val = parseFloat(el.value);
      this.saveTts({ [key]: val });
      const v = this.$('#' + valId);
      if (v) v.textContent = val.toFixed(2);
      if (this.speaker && this.speaker.active) this.speaker.play(this.speaker.idx); // 立即生效
      return;
    }
    const map = {
      'f-size': ['size', 'v-size', false],
      'f-weight': ['weight', 'v-weight', false],
      'f-lh': ['lineHeight', 'v-lh', true],
      'f-w': ['width', 'v-w', false],
      'f-para': ['para', 'v-para', true],
    };
    const m = map[el.id];
    if (!m) return;
    const [key, valId, isFloat] = m;
    const val = isFloat ? parseFloat(el.value) : parseInt(el.value, 10);
    patchSettings({ [key]: val });
    const v = this.$('#' + valId);
    if (v) v.textContent = val;
    this.relayout();
  }

  onKey(e) {
    if (e.target.matches('input, select, textarea')) return;
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      this.openRight('sr');
      return;
    }
    if (e.ctrlKey && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      this.openEditor();
      return;
    }
    switch (e.key) {
      case 'ArrowRight':
      case ' ':
      case 'PageDown':
        e.preventDefault();
        this.nextPage();
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        this.prevPage();
        break;
      case 'Home': e.preventDefault(); this.loadChapter(0, 0); break;
      case 'End': e.preventDefault(); this.loadChapter(this.total - 1, 99999); break;
      case 'Escape':
        // 逐级退出：先收面板/抽屉/选区/朗读，最后才返回书架
        if (this.popOpen) this.togglePop(false);
        else if (this.drawer) this.closeDrawers();
        else if (this.$('#selmenu') && !this.$('#selmenu').hidden) this.hideSelectionMenu(true);
        else if (this.speaker && this.speaker.active) this.speaker.stop('user');
        else location.hash = '#/library';
        break;
      case '+':
      case '=':
        patchSettings({ size: Math.min(30, this.s.size + 1) });
        this.relayout();
        break;
      case '-':
        patchSettings({ size: Math.max(14, this.s.size - 1) });
        this.relayout();
        break;
      default: break;
    }
  }
}
