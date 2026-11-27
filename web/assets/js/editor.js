// 正文编辑器：TXT / Markdown 整篇编辑，保存直接写回源文件
//
// 为什么编辑整篇而不是只编辑当前章：章节是按标题行切出来的，
// 只替换某一章要在原文里做精确的区间替换，改标题就会错位。
// 整篇编辑最直观，也不会因为切章规则变化而丢内容。
import { api } from './api.js';
import { icon, esc, toast } from './ui.js';

export class TextEditor {
  constructor(reader, data) {
    this.r = reader;
    this.data = data || {};
    this.saved = String(this.data.text || '');
    this.dirty = false;
    this.busy = false;
    this._armTimer = 0;
    this._armed = false;
    this._onKey = (e) => this.onKey(e);
  }

  template() {
    const md = this.data.kind === 'md';
    return `
  <div class="editor-screen" id="ink-editor">
    <div class="ed-bar">
      <div class="ed-name">
        ${icon('edit', 15)}
        <b>${esc(this.r.meta.title || this.data.title || '编辑')}</b>
        <span class="ed-kind">${md ? 'Markdown' : '纯文本'}</span>
      </div>
      <div class="ed-tools">
        <span class="ed-state" id="edstate">已保存</span>
        <button class="btn" data-ed="close" id="edclose">关闭</button>
        <button class="btn primary" data-ed="save" id="edsave">保存</button>
      </div>
    </div>
    <div class="ed-body">
      <textarea id="edtext" spellcheck="false" wrap="soft"
        placeholder="${md ? '在这里写 Markdown，用 # 一级标题分章' : '在这里写正文，独立成行的「第 X 章」会切成章节'}"></textarea>
    </div>
    <div class="ed-foot">
      <span id="edhint">Ctrl+S 保存 · Esc 关闭 · 保存会直接写回原文件</span>
      <span class="ed-count" id="edcount"></span>
    </div>
  </div>`;
  }

  mount() {
    document.body.insertAdjacentHTML('beforeend', this.template());
    this.el = document.getElementById('ink-editor');
    this.$text = this.el.querySelector('#edtext');
    this.$state = this.el.querySelector('#edstate');
    this.$count = this.el.querySelector('#edcount');
    this.$save = this.el.querySelector('#edsave');
    this.$close = this.el.querySelector('#edclose');
    this.$text.value = this.saved;

    this.$text.addEventListener('input', () => this.onInput());
    this.el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ed]');
      if (!btn) return;
      if (btn.dataset.ed === 'save') this.save();
      else this.close();
    });
    // 编辑器里的按键不再传给阅读器：Esc 关编辑，Ctrl+S 保存
    this.el.addEventListener('keydown', this._onKey);
    this.updateStats();
    this.$text.focus();
    // 打开就落在开头，避免长文一进来就停在中间
    this.$text.setSelectionRange(0, 0);
    this.$text.scrollTop = 0;
  }

  focus() {
    if (this.$text) this.$text.focus();
  }

  onInput() {
    this.dirty = this.$text.value !== this.saved;
    this.$state.textContent = this.dirty ? '未保存' : '已保存';
    this.$state.classList.toggle('dirty', this.dirty);
    if (this._armed) this.disarm();
    this.updateStats();
  }

  updateStats() {
    const v = this.$text.value;
    const chars = v.length;
    const lines = v ? v.split('\n').length : 0;
    this.$count.textContent = `${chars.toLocaleString('zh-CN')} 字符 · ${lines} 行`;
  }

  onKey(e) {
    if (e.key === 'F11') return; // 全屏仍交给外壳统一处理
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      this.save();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    }
  }

  async save() {
    if (this.busy) return;
    const text = this.$text.value;
    if (text === this.saved) {
      toast('没有修改需要保存');
      this.close();
      return;
    }
    this.busy = true;
    this.$save.disabled = true;
    this.$state.textContent = '正在保存…';
    try {
      const res = await api.saveBookText(this.r.meta.id, text);
      this.saved = text;
      this.dirty = false;
      this.$state.textContent = '已保存';
      this.$state.classList.remove('dirty');
      const enc = (res.encoding || '').toUpperCase();
      toast(enc && enc !== 'UTF-8' ? `已写回原文件（${enc} 编码）` : '已写回原文件', 2400);
      this.updateStats();
      await this.r.reloadAfterEdit();
    } catch (e) {
      this.$state.textContent = '保存失败';
      this.$state.classList.add('dirty');
      toast(e.message || '保存失败');
    } finally {
      this.busy = false;
      this.$save.disabled = false;
    }
  }

  /** 关闭：有未保存改动时先点一次「放弃修改」，再点才真的关 */
  close(force = false) {
    if (force || !this.dirty) {
      this.teardown();
      return;
    }
    if (this._armed) {
      this.teardown();
      return;
    }
    this._armed = true;
    this.$close.textContent = '放弃修改？';
    this.$close.classList.add('danger');
    this.$state.textContent = '有未保存的修改';
    clearTimeout(this._armTimer);
    this._armTimer = setTimeout(() => this.disarm(), 4000);
  }

  disarm() {
    this._armed = false;
    clearTimeout(this._armTimer);
    if (!this.$close) return;
    this.$close.textContent = '关闭';
    this.$close.classList.remove('danger');
  }

  teardown() {
    clearTimeout(this._armTimer);
    if (this.el) this.el.remove();
    this.el = null;
    this.$text = null;
    if (this.r) this.r.editor = null;
  }
}
