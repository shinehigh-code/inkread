// 漫画阅读器：CBZ / CBR / CB7 / CBT / 图片文件夹
import { api } from './api.js';
import { icon, esc, debounce, patchSettings, syncPrivateUI, togglePrivateMode } from './ui.js';

const FIT_MODES = [
  { key: 'fit-height', icon: 'fith', name: '适应高度' },
  { key: 'fit-width', icon: 'fitw', name: '适应宽度' },
  { key: 'original', icon: 'original', name: '原始大小' },
  { key: 'continuous', icon: 'scroll', name: '连续滚动' },
];

export class ComicReader {
  constructor(app, info) {
    this.app = app;
    this.meta = info.meta;
    this.toc = info.toc || [];
    this.total = info.meta.pages || 0;
    this.s = app.state.settings;
    this.fit = this.s.comic?.fit || 'fit-height';
    this.spread = this.s.comic?.spread || 'single';
    this.dir = this.s.comic?.dir || 'ltr';
    this.page = Math.min(info.progress?.page || 0, Math.max(0, this.total - 1));
    // 缩放只在本次阅读内有效：换一本书回到 100%，避免上次放到 300% 后又忘了
    this.zoom = 1;
    this._renderedScale = 0;
    this._save = debounce(() => this._saveNow(), 600);
    this._onScroll = debounce(() => this.trackContinuous(), 140);
    this._zoomRender = debounce(() => this.renderPaged(), 240);
    this.io = null;
  }

  $(sel) { return this.el.querySelector(sel); }

  mount() {
    document.body.insertAdjacentHTML('beforeend', this.template());
    this.el = document.getElementById('reader');
    this.$stage = this.$('#stage');
    // 界面回归脚本（samples/verify_cdp.mjs）靠它检查翻页与缩放
    window.__inkComic = this;
    this.$stage.addEventListener('scroll', this._onScroll);

    // 滚轮翻页（连续滚动模式交给系统滚动）；按住 Ctrl 变成缩放
    //
    // 与正文阅读器同一套手势判定：触摸板惯性尾巴会在末端甩出几个反向小 delta，
    // 累加到同一个低阈值上就会「想翻下一页却退回上一页」。这里方向一变即清零、
    // 间隔超过 300ms 视为新手势、翻页后的冷却期直接丢弃，刚翻过一页的 520ms 内
    // 不接受反向翻页；缩放则累计到阈值才走一步，免得一次捏合就冲到 400%。
    this._wacc = 0;
    this._wlock = 0;
    this._ztAcc = 0;
    this._ztLock = 0;
    this._wlast = 0;
    this._lastTurn = 0;
    this._turnAt = 0;
    this._onWheel = (e) => {
      const now = Date.now();
      if (e.ctrlKey) {
        e.preventDefault();
        this._ztAcc += e.deltaY;
        if (now < this._ztLock) { this._ztAcc = 0; return; }
        if (Math.abs(this._ztAcc) < 40) return;
        const zdir = this._ztAcc < 0 ? 1 : -1; // 向上滚 = 放大
        this._ztAcc = 0;
        this._ztLock = now + 120;
        this.zoomBy(zdir);
        return;
      }
      if (this.fit === 'continuous') return;
      e.preventDefault();
      const gap = now - this._wlast;
      this._wlast = now;
      if (gap > 300) this._wacc = 0;
      if (now < this._wlock) { this._wacc = 0; return; }
      if (this._wacc !== 0 && Math.sign(e.deltaY) !== Math.sign(this._wacc)) this._wacc = 0;
      this._wacc += e.deltaY;
      if (Math.abs(this._wacc) < 40) return;
      const dir = this._wacc > 0 ? 1 : -1;
      this._wacc = 0;
      if (this._lastTurn && dir !== this._lastTurn && now - this._turnAt < 520) {
        this._wlock = now + 260;
        return;
      }
      this._lastTurn = dir;
      this._turnAt = now;
      this._wlock = now + 300;
      if (dir > 0) this.next();
      else this.prev();
    };
    this.$stage.addEventListener('wheel', this._onWheel, { passive: false });

    syncPrivateUI(this);
    this.render();
    const hint = this.$('#hint');
    hint.textContent = this.meta.kind === 'pdf' ? '滚轮翻页 · Ctrl+滚轮缩放' : '滚轮翻页 · Ctrl+滚轮缩放';
    hint.classList.add('show');
    setTimeout(() => hint.classList.remove('show'), 2200);
  }

  template() {
    const fitMode = FIT_MODES.find((m) => m.key === this.fit) || FIT_MODES[0];
    return `
  <div class="reader" id="reader">
    <div class="r-bar">
      <div class="r-group left">
        <button class="icon-btn" data-act="back" title="返回书架 (Esc)">${icon('back', 17)}</button>
        ${this.meta.kind === 'pdf' ? `<button class="icon-btn" data-act="toc" title="PDF 大纲">${icon('toc', 17)}</button>` : ''}
      </div>
      <div class="r-title" id="rtitle"></div>
      <div class="r-group right">
        <button class="private-toggle ${this.meta.private ? 'on' : ''}" data-act="private-toggle" id="privtoggle" title="切换无痕阅读">
          ${icon('private', 15)}<span id="privtext">${this.meta.private ? '无痕中' : '无痕'}</span>
        </button>
      </div>
    </div>
    <div class="comic-stage" id="stage">
      <div class="comic-wrap" id="wrap"></div>
      <div class="comic-loading" id="loading" style="display:none"><div class="spin"></div></div>
      <button class="zone l" data-act="prev" tabindex="-1" aria-label="上一页"></button>
      <button class="zone r" data-act="next" tabindex="-1" aria-label="下一页"></button>
      <div class="comic-nav-hint" id="hint"></div>
    </div>
    <div class="r-bar btm r-bottom">
      <button class="icon-btn pg-btn" data-act="prev" title="上一页">${icon('chev-l', 15)}</button>
      <input type="range" id="pgsld" min="0" max="${Math.max(0, this.total - 1)}" value="${this.page}" title="页码">
      <div class="page-label" id="pglabel"></div>
      <button class="icon-btn pg-btn" data-act="next" title="下一页">${icon('chev-r', 15)}</button>
      <div class="r-sep"></div>
      <button class="icon-btn cm-btn" data-act="zoom-out" title="缩小 (Ctrl+-)">−</button>
      <button class="zoom-val" data-act="zoom-reset" id="zoomval" title="恢复 100%">${Math.round(this.zoom * 100)}%</button>
      <button class="icon-btn cm-btn" data-act="zoom-in" title="放大 (Ctrl+=)">${icon('plus', 14)}</button>
      <div class="r-sep"></div>
      <button class="icon-btn cm-btn" data-act="fit" title="缩放模式：${fitMode.name}">${icon(fitMode.icon, 16)}</button>
      <button class="icon-btn cm-btn" data-act="spread" title="单页 / 双页">${icon(this.spread === 'double' ? 'double' : 'single', 16)}</button>
      <button class="icon-btn cm-btn" data-act="dir" title="阅读方向">${icon(this.dir === 'rtl' ? 'arrow-l' : 'arrow-r', 16)}</button>
    </div>
    ${this.meta.kind === 'pdf' ? `
    <div class="drawer left" id="toc-drawer">
      <div class="drawer-hd"><div class="dt">PDF 大纲</div><div class="r-spacer"></div>
        <button class="icon-btn" data-act="close-toc">${icon('close', 15)}</button></div>
      <div class="drawer-bd" id="toclist"></div>
    </div>` : ''}
  </div>`;
  }

  destroy() {
    if (this.io) this.io.disconnect();
    this.$stage?.removeEventListener('scroll', this._onScroll);
    if (this._onWheel) this.$stage?.removeEventListener('wheel', this._onWheel);
    if (this.meta.private) api.closePrivate(this.meta.id).catch(() => {});
    else this._saveNow();
    if (this.el) this.el.remove();
  }

  // ---------------------------------------------------------------- 渲染

  render() {
    this.$stage.className = 'comic-stage ' + (this.fit === 'continuous' ? 'continuous' : this.fit);
    if (this.fit === 'continuous') this.renderContinuous();
    else this.renderPaged();
    this.updateChrome();
  }

  spreadIdx() {
    if (this.spread === 'single') return [this.page];
    if (this.page === 0) return [0];
    const base = 1 + 2 * Math.floor((this.page - 1) / 2);
    const out = [base];
    if (base + 1 < this.total) out.push(base + 1);
    return out;
  }

  /** 当前缩放下 PDF 的渲染倍率：放大后按更高倍率重渲染，文字才不会糊 */
  pageScale() {
    return Math.round(Math.min(3, 1.5 * this.zoom) * 4) / 4;
  }

  pageSrc(i) {
    if (this.meta.kind === 'pdf') return api.page(this.meta.id, i, this.pageScale());
    return api.page(this.meta.id, i);
  }

  renderPaged() {
    if (this.io) { this.io.disconnect(); this.io = null; }
    const idxs = this.spreadIdx();
    const imgs = idxs.map((i) =>
      `<img class="cpage contain" src="${this.pageSrc(i)}" alt="第 ${i + 1} 页">`);
    this.$('#wrap').innerHTML = (this.dir === 'rtl' ? imgs.reverse() : imgs).join('');
    this._renderedScale = this.pageScale();
    this.applyZoom();
    for (const off of [1, 2, -1, -2]) {
      const i = this.page + off;
      if (i >= 0 && i < this.total) {
        const im = new Image();
        im.src = this.pageSrc(i);
      }
    }
  }

  renderContinuous() {
    const wrap = this.$('#wrap');
    wrap.innerHTML = Array.from({ length: this.total }, (_, i) =>
      `<img class="cpage" data-src="${this.pageSrc(i)}" data-i="${i}" alt="第 ${i + 1} 页">`).join('');
    this.applyZoom();
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const img = en.target;
        if (img.dataset.src) {
          img.src = img.dataset.src;
          delete img.dataset.src;
        }
      }
    }, { root: this.$stage, rootMargin: '400px 0px' });
    wrap.querySelectorAll('img').forEach((img) => this.io.observe(img));
    requestAnimationFrame(() => this.scrollToPage(this.page));
  }

  scrollToPage(n) {
    const img = this.$('#wrap').querySelector(`img[data-i="${n}"]`);
    if (img) img.scrollIntoView({ block: 'start' });
  }

  trackContinuous() {
    const imgs = this.$('#wrap').querySelectorAll('img');
    const line = this.$stage.scrollTop + this.$stage.clientHeight * 0.4;
    let cur = 0;
    imgs.forEach((img) => {
      if (img.offsetTop <= line) cur = Number(img.dataset.i);
    });
    if (cur !== this.page) {
      this.page = cur;
      this.updateChrome();
      this._save();
    }
  }

  // ---------------------------------------------------------------- 翻页

  step() { return this.spread === 'double' ? 2 : 1; }

  next() {
    if (this.fit === 'continuous') {
      this.$stage.scrollBy({ top: this.$stage.clientHeight * 0.9, behavior: 'smooth' });
      return;
    }
    const st = this.step();
    let n = this.page + st;
    if (this.spread === 'double' && this.page === 0) n = 1;
    this.go(Math.min(this.total - 1, n));
  }

  prev() {
    if (this.fit === 'continuous') {
      this.$stage.scrollBy({ top: -this.$stage.clientHeight * 0.9, behavior: 'smooth' });
      return;
    }
    const st = this.step();
    let n = this.page - st;
    if (this.spread === 'double' && n < 1) n = 0;
    this.go(Math.max(0, n));
  }

  go(n) {
    this.page = Math.max(0, Math.min(this.total - 1, n));
    if (this.fit === 'continuous') this.scrollToPage(this.page);
    else this.renderPaged();
    this.updateChrome();
    this._save();
  }

  // ---------------------------------------------------------------- 缩放

  zoomBy(dir) {
    const STEPS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
    let i = STEPS.findIndex((s) => Math.abs(s - this.zoom) < 0.001);
    if (i < 0) i = STEPS.indexOf(1);
    i = Math.max(0, Math.min(STEPS.length - 1, i + (dir > 0 ? 1 : -1)));
    this.zoom = STEPS[i];
    this.applyZoom();
  }

  resetZoom() {
    if (Math.abs(this.zoom - 1) < 0.001) return;
    this.zoom = 1;
    this.applyZoom();
  }

  /** 按缩放倍数直接给出图片尺寸：fit 模式本身用百分比，放大后交给容器滚动 */
  applyZoom() {
    const stage = this.$stage;
    const wrap = this.$('#wrap');
    if (!stage || !wrap) return;
    const label = this.$('#zoomval');
    if (label) label.textContent = `${Math.round(this.zoom * 100)}%`;
    const imgs = [...wrap.querySelectorAll('img')];
    if (Math.abs(this.zoom - 1) < 0.001) {
      stage.classList.remove('zoomed');
      imgs.forEach((img) => {
        img.style.width = '';
        img.style.height = '';
        img.style.maxWidth = '';
        img.style.maxHeight = '';
      });
      // 缩回 100% 也要重渲染：否则一直挂着放大时那张高倍图，白白占内存
      this.rerenderForScale();
      return;
    }
    stage.classList.add('zoomed');
    const pad = 16;
    const baseW = Math.max(120, stage.clientWidth - pad);
    const baseH = Math.max(120, stage.clientHeight - pad);
    const z = this.zoom;
    imgs.forEach((img) => {
      img.style.maxWidth = 'none';
      img.style.maxHeight = 'none';
      if (this.fit === 'continuous') {
        img.style.width = `${Math.round(Math.min(baseW, 900) * z)}px`;
        img.style.height = 'auto';
      } else if (this.fit === 'fit-width') {
        img.style.width = `${Math.round(baseW * z)}px`;
        img.style.height = 'auto';
      } else if (this.fit === 'fit-height') {
        img.style.height = `${Math.round(baseH * z)}px`;
        img.style.width = 'auto';
      } else {
        const nw = img.naturalWidth || Math.round(baseW);
        img.style.width = `${Math.round(nw * z)}px`;
        img.style.height = 'auto';
      }
    });
    // PDF 按新倍率重新渲染，放大后文字依旧锐利；连续滚动页数太多不逐张重渲染
    this.rerenderForScale();
  }

  rerenderForScale() {
    if (this.meta.kind !== 'pdf') return;
    if (this.fit === 'continuous') return;
    if (this._renderedScale === this.pageScale()) return;
    this._zoomRender();
  }

  // ---------------------------------------------------------------- 状态

  updateChrome() {
    const t = this.$('#rtitle');
    if (t) t.innerHTML = `<b>${esc(this.meta.title)}</b> <span style="color:var(--text-3)">·</span> ${esc(this.meta.fmt.toUpperCase())}`;
    const pl = this.$('#pglabel');
    if (pl) pl.textContent = `${this.page + 1} / ${this.total} 页`;
    const sl = this.$('#pgsld');
    if (sl && document.activeElement !== sl) sl.value = String(this.page);
  }

  renderToc() {
    const list = this.$('#toclist');
    if (!list) return;
    if (!this.toc.length) {
      list.innerHTML = '<div class="sr-empty">这份 PDF 没有大纲</div>';
      return;
    }
    list.innerHTML = this.toc.map((t) => `
      <div class="toc-item ${Number(t.index) === this.page ? 'on' : ''}" data-act="toc-item" data-i="${t.index}">
        <span class="ti">${Number(t.index) + 1}</span><span class="tt">${esc(t.title)}</span>
      </div>`).join('');
    const on = list.querySelector('.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  _saveNow() {
    if (this.meta.private) return;
    api.progress(this.meta.id, {
      chapter: 0,
      page: this.page,
      scroll: 0,
      pct: this.total > 1 ? this.page / (this.total - 1) : 1,
    }).catch(() => {});
  }

  // ---------------------------------------------------------------- 事件

  onAction(name, el) {
    switch (name) {
      case 'back': location.hash = '#/library'; break;
      case 'private-toggle': togglePrivateMode(this); break;
      case 'toc':
        this.$('#toc-drawer').classList.toggle('open');
        this.renderToc();
        break;
      case 'close-toc': this.$('#toc-drawer').classList.remove('open'); break;
      case 'toc-item':
        this.go(Number(el.dataset.i));
        this.$('#toc-drawer').classList.remove('open');
        break;
      case 'prev': this.prev(); break;
      case 'next': this.next(); break;
      case 'zoom-in': this.zoomBy(1); break;
      case 'zoom-out': this.zoomBy(-1); break;
      case 'zoom-reset': this.resetZoom(); break;
      case 'fit': {
        const i = FIT_MODES.findIndex((m) => m.key === this.fit);
        const m = FIT_MODES[(i + 1) % FIT_MODES.length];
        this.fit = m.key;
        patchSettings({ comic: { ...this.s.comic, fit: m.key } });
        const btn = this.$('[data-act="fit"]');
        if (btn) {
          btn.innerHTML = icon(m.icon, 16);
          btn.title = '缩放模式：' + m.name;
        }
        this.render();
        break;
      }
      case 'spread': {
        this.spread = this.spread === 'double' ? 'single' : 'double';
        patchSettings({ comic: { ...this.s.comic, spread: this.spread } });
        const btn = this.$('[data-act="spread"]');
        if (btn) btn.innerHTML = icon(this.spread === 'double' ? 'double' : 'single', 16);
        this.render();
        break;
      }
      case 'dir': {
        this.dir = this.dir === 'rtl' ? 'ltr' : 'rtl';
        patchSettings({ comic: { ...this.s.comic, dir: this.dir } });
        const btn = this.$('[data-act="dir"]');
        if (btn) btn.innerHTML = icon(this.dir === 'rtl' ? 'arrow-l' : 'arrow-r', 16);
        this.render();
        break;
      }
      default: break;
    }
  }

  onChange(el) {
    if (el.id === 'pgsld') this.go(Number(el.value));
  }

  onKey(e) {
    if (e.target.matches('input, select, textarea')) return;
    if (e.ctrlKey && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      this.zoomBy(1);
      return;
    }
    if (e.ctrlKey && e.key === '-') {
      e.preventDefault();
      this.zoomBy(-1);
      return;
    }
    if (e.ctrlKey && e.key === '0') {
      e.preventDefault();
      this.resetZoom();
      return;
    }
    const rtl = this.dir === 'rtl';
    switch (e.key) {
      case 'ArrowRight': e.preventDefault(); rtl ? this.prev() : this.next(); break;
      case 'ArrowLeft': e.preventDefault(); rtl ? this.next() : this.prev(); break;
      case 'PageDown': e.preventDefault(); this.next(); break;
      case 'PageUp': e.preventDefault(); this.prev(); break;
      case 'Home': e.preventDefault(); this.go(0); break;
      case 'End': e.preventDefault(); this.go(this.total - 1); break;
      case 'Escape':
        if (this.$('#toc-drawer')?.classList.contains('open')) this.$('#toc-drawer').classList.remove('open');
        else location.hash = '#/library';
        break;
      default: break;
    }
  }
}
