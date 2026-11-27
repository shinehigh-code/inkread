// 新建文档：起个标题、选格式，建好直接进入编辑
import { api } from './api.js';
import { toast } from './ui.js';

export function newDocDialog() {
  if (document.getElementById('newdoc-mask')) return;
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.id = 'newdoc-mask';
  mask.innerHTML = `
    <div class="modal" role="dialog" aria-label="新建文档">
      <h3>新建文档</h3>
      <label class="md-label" for="nd-title">标题</label>
      <input class="md-input" id="nd-title" maxlength="60" value="未命名文档" spellcheck="false">
      <label class="md-label">格式</label>
      <div class="seg" id="nd-fmt">
        <button data-v="md" class="on">Markdown</button>
        <button data-v="txt">纯文本</button>
      </div>
      <div class="md-hint" id="nd-hint">Markdown 用 # 一级标题分章；纯文本里独立成行的「第 X 章」会切成章节。文件保存在墨读的数据目录，也可以随时用别的编辑器打开。</div>
      <div class="md-actions">
        <button class="btn" data-nd="cancel">取消</button>
        <button class="btn primary" data-nd="create">创建并编辑</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const input = mask.querySelector('#nd-title');
  const createBtn = mask.querySelector('[data-nd="create"]');
  const hint = mask.querySelector('#nd-hint');
  let fmt = 'md';
  let busy = false;

  const close = () => {
    mask.remove();
    document.removeEventListener('keydown', onKey, true);
  };

  const create = async () => {
    if (busy) return;
    busy = true;
    createBtn.disabled = true;
    try {
      const res = await api.createBook((input.value || '').trim() || '未命名文档', fmt);
      close();
      toast(`已创建「${res.book.title}」，可以开始写了`, 2600);
      location.hash = `#/read/${res.book.id}?edit=1`;
    } catch (e) {
      busy = false;
      createBtn.disabled = false;
      toast(e.message || '创建失败');
    }
  };

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && (e.target === input || e.target === createBtn)) {
      e.preventDefault();
      e.stopPropagation();
      create();
    }
  }

  mask.addEventListener('click', (e) => {
    if (e.target === mask) return close();
    const fmtBtn = e.target.closest('#nd-fmt button');
    if (fmtBtn) {
      fmt = fmtBtn.dataset.v;
      mask.querySelectorAll('#nd-fmt button').forEach((b) => b.classList.toggle('on', b === fmtBtn));
      hint.textContent = fmt === 'md'
        ? 'Markdown 用 # 一级标题分章；支持表格、代码块、公式。文件保存在墨读的数据目录，也可以随时用别的编辑器打开。'
        : '纯文本里独立成行的「第 X 章」会切成章节。文件保存在墨读的数据目录，也可以用其他编辑器打开。';
      return;
    }
    const act = e.target.closest('[data-nd]');
    if (!act) return;
    if (act.dataset.nd === 'create') create();
    else close();
  });

  document.addEventListener('keydown', onKey, true);
  input.focus();
  input.select();
}
