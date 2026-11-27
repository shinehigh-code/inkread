// 图标与通用工具
import { api, bridge } from './api.js';

const P = (d, extra = '') => `<path d="${d}" ${extra}/>`;

export const ICONS = {
  back: '<polyline points="15 5 8 12 15 19"/>',
  plus: P('M12 5v14M5 12h14'),
  folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h7A1.5 1.5 0 0 1 19 9.5v8A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  close: P('M6 6l12 12M18 6L6 18'),
  book: '<path d="M12 6.5C10.6 4.8 8.2 4 5.5 4.3v13.4c2.7-.3 5.1.5 6.5 2.1 1.4-1.6 3.8-2.4 6.5-2.1V4.3c-2.7-.3-5.1.5-6.5 2.2z"/><path d="M12 6.5v13.3"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.2"/><rect x="13" y="4" width="7" height="7" rx="1.2"/><rect x="4" y="13" width="7" height="7" rx="1.2"/><rect x="13" y="13" width="7" height="7" rx="1.2"/>',
  rows: P('M4 6h16M4 12h16M4 18h16'),
  trash: '<path d="M4 7h16M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7M6.5 7l.8 12.1a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7"/>',
  toc: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1.2"/><circle cx="5" cy="12" r="1.2"/><circle cx="5" cy="18" r="1.2"/>',
  bookmark: '<path d="M7 4.5h10a1 1 0 0 1 1 1v14l-6-4-6 4v-14a1 1 0 0 1 1-1z"/>',
  'bookmark-f': '<path d="M7 4.5h10a1 1 0 0 1 1 1v14l-6-4-6 4v-14a1 1 0 0 1 1-1z" fill="currentColor"/>',
  type: '<text x="12" y="16.5" text-anchor="middle" font-size="13" font-family="Georgia, serif" fill="currentColor" stroke="none">Aa</text>',
  convert: '<text x="12" y="16.5" text-anchor="middle" font-size="13" font-family="Songti SC, SimSun, serif" fill="currentColor" stroke="none">繁</text>',
  'chev-l': '<path d="M15 5l-7 7 7 7"/>',
  'chev-r': '<path d="M9 5l7 7-7 7"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  image: '<rect x="4" y="4.5" width="16" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4.5 3.5 3 3-2.5 4.5 4"/>',
  single: '<rect x="6.5" y="4" width="11" height="16" rx="1.2"/>',
  double: '<rect x="3.5" y="4" width="8" height="16" rx="1.2"/><rect x="12.5" y="4" width="8" height="16" rx="1.2"/>',
  scroll: '<rect x="5.5" y="3.5" width="13" height="17" rx="1.5"/><path d="M9 8h6M9 12h6M9 16h3.5"/>',
  fitw: '<path d="M4 12h16M8 8l-4 4 4 4M16 8l4 4-4 4"/>',
  fith: '<path d="M12 4v16M8 8l4-4 4 4M8 16l4 4 4-4"/>',
  original: '<rect x="4.5" y="4.5" width="15" height="15" rx="1.5"/><path d="M9 9h6v6H9z"/>',
  'arrow-l': '<path d="M20 12H4M8 8l-4 4 4 4"/>',
  'arrow-r': '<path d="M4 12h16M16 8l4 4-4 4"/>',
  external: '<path d="M14 4h6v6M20 4L11 13"/><path d="M18 13.5V19a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5.5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v4h-4"/>',
  speaker: '<path d="M11 5.6v12.8L6.8 15H4.6A1.6 1.6 0 0 1 3 13.4v-2.8A1.6 1.6 0 0 1 4.6 9h2.2z"/><path d="M14.5 9.5a3.5 3.5 0 0 1 0 5"/>',
  'speaker-wave': '<path d="M11 5.6v12.8L6.8 15H4.6A1.6 1.6 0 0 1 3 13.4v-2.8A1.6 1.6 0 0 1 4.6 9h2.2z"/><path d="M14.5 9.5a3.5 3.5 0 0 1 0 5"/><path d="M17.5 7a7 7 0 0 1 0 10"/>',
  pause: '<rect x="7" y="5.5" width="3.4" height="13" rx="1"/><rect x="13.6" y="5.5" width="3.4" height="13" rx="1"/>',
  play: '<path d="M8 5.6l10.5 6.4L8 18.4z"/>',
  private: '<path d="M12 3.5l7 3v5.2c0 4.3-2.8 7.4-7 8.8-4.2-1.4-7-4.5-7-8.8V6.5z"/><path d="M9.5 12l1.7 1.7 3.6-4"/>',
  copy: '<rect x="8" y="8" width="11" height="11" rx="1.5"/><path d="M16 8V6.5A1.5 1.5 0 0 0 14.5 5h-9A1.5 1.5 0 0 0 4 6.5v9A1.5 1.5 0 0 0 5.5 17H8"/>',
  translate: '<path d="M4 6h9M8.5 4v2M6 6c.5 3.2 2.1 5.5 5 7M11.5 6c-.5 3.2-2.1 5.5-5 7M14 18l3.2-8 3.2 8M15.2 15h4"/>',
  edit: '<path d="M4 20h4.2L19 9.2a2 2 0 0 0 0-2.8l-1.4-1.4a2 2 0 0 0-2.8 0L4 15.8z"/><path d="M13.8 6.6l3.6 3.6"/>',
  zoom: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5M8.5 11h5M11 8.5v5"/>',
};

export function icon(name, size = 18) {
  const body = ICONS[name] || ICONS.book;
  return `<span class="ic"><svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg></span>`;
}

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

let toastTimer = null;
export function toast(msg, ms = 2200) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

export function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function fmtSize(n) {
  if (!n) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

export function fmtTime(ts) {
  if (!ts) return '';
  const diff = Date.now() / 1000 - ts;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
  if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
  const d = new Date(ts * 1000);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

// 生成封面的底色：压暗、去饱和的布面与皮面，配白字有足够对比。
// 暖褐与绛占多数、冷色只留藏青与石板蓝各一档——原来那几块偏紫的，
// 压在丹阙的暖棕底上会发脏，放在冷白底上也一样显闷。
const COVER_COLORS = [
  '#4A3B33', '#40352E', '#4C3A32', '#3E4A44', '#36423C',
  '#454036', '#4A3A3C', '#52343A', '#363F49', '#3C4450',
  '#453B45', '#4A4130',
];

export function coverColor(title) {
  let h = 0;
  const s = String(title || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return COVER_COLORS[h % COVER_COLORS.length];
}

export const FONTS = {
  song: '"Noto Serif SC","Source Han Serif SC","Songti SC","STSong","SimSun",Georgia,serif',
  kai: '"Kaiti SC","KaiTi","STKaiti","Noto Serif SC",serif',
  hei: '"Noto Sans SC","Source Han Sans SC","SimHei","Microsoft YaHei",sans-serif',
  yahei: '"Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif',
  georgia: 'Georgia,"Times New Roman","Noto Serif SC",serif',
};

export const FONT_NAMES = { song: '宋体', kai: '楷体', hei: '黑体', yahei: '微软雅黑', georgia: 'Georgia' };

export const CONVERT_NAMES = { none: '原文', t2s: '简体', s2t: '繁體', s2tw: '繁體·台', s2hk: '繁體·港' };

// ---------------------------------------------------------------- 主题

/** auto 跟随系统；light / dark 是主配色；royal 是黑红金。 */
export const THEME_OPTS = [
  { id: 'auto', name: '随光', hint: '跟随系统亮暗自动切换' },
  { id: 'light', name: '霜笺', hint: '冷白纸面，深靛点缀' },
  { id: 'dark', name: '夜航', hint: '深空底，雾蓝点缀' },
  { id: 'royal', name: '丹阙', hint: '暖棕黑底，旧金与朱印' },
];

// 旧版本五套主题：亮系并到 light，暗系并到 dark，老的 settings.json 不必手改
const THEME_ALIAS = { paper: 'light', sepia: 'light', moss: 'light', ink: 'dark', night: 'dark' };

export function themeId(v) {
  const id = THEME_ALIAS[v] || v;
  return THEME_OPTS.some((o) => o.id === id) ? id : 'light';
}

const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let systemDark = !!(darkQuery && darkQuery.matches);

export function resolveTheme(v) {
  const id = themeId(v);
  return id === 'auto' ? (systemDark ? 'dark' : 'light') : id;
}

/** WebView2 的 prefers-color-scheme 不一定跟着 Windows 应用模式走，
 *  启动时再问一次后端注册表，两边取到的值以系统真实设置为准。 */
export async function primeSystemTheme() {
  try {
    const r = await api.systemTheme();
    if (!r || typeof r.dark !== 'boolean' || r.dark === systemDark) return;
    systemDark = r.dark;
    if (_settingsState && themeId(_settingsState.theme) === 'auto') applySettings(_settingsState);
  } catch (e) { /* 取不到就沿用 matchMedia 的结果 */ }
}

if (darkQuery && darkQuery.addEventListener) {
  darkQuery.addEventListener('change', (e) => {
    systemDark = e.matches;
    if (_settingsState && themeId(_settingsState.theme) === 'auto') applySettings(_settingsState);
  });
}

// ---------------------------------------------------------------- 设置应用

let _settingsState = null;
let _saveTimer = null;

export function applySettings(s) {
  _settingsState = s;
  document.documentElement.dataset.theme = resolveTheme(s.theme);
  const st = document.documentElement.style;
  st.setProperty('--read-size', (s.size || 18) + 'px');
  st.setProperty('--read-weight', String(s.weight || 400));
  st.setProperty('--read-lh', String(s.lineHeight || 1.85));
  st.setProperty('--read-w', (s.width || 780) + 'px');
  st.setProperty('--read-font', FONTS[s.font] || FONTS.song);
  st.setProperty('--read-para', (s.para ?? 0.8) + 'em');
}

export function patchSettings(patch) {
  if (!_settingsState) _settingsState = {};
  Object.assign(_settingsState, patch); // 原地修改，阅读器等持有同一引用即可同步
  applySettings(_settingsState);
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    api.saveSettings(patch).catch(() => {});
  }, 250);
}

// ---------------------------------------------------------------- 全屏 / 无痕

let _fullscreen = false;

/** 全屏状态由 F11 与双击阅读器顶栏共用；界面已无全屏按钮，这里只保留状态标记 */
export function syncFullscreenUI() {
  document.documentElement.classList.toggle('is-fullscreen', _fullscreen);
}

export function toggleFullscreen() {
  return bridge('window_action', 'fullscreen').then(() => {
    _fullscreen = !_fullscreen;
    syncFullscreenUI();
    // 记住全屏偏好，下次启动直接恢复（失败不影响本次切换）
    api.saveSettings({ window: { fullscreen: _fullscreen } }).catch(() => {});
    return _fullscreen;
  }).catch(() => {
    toast('无法切换全屏');
  });
}

/** 系统或 Esc 退出全屏时，按钮状态自愈（窗口明显小于屏幕就认为已还原） */
export function probeFullscreen() {
  if (!_fullscreen) return;
  const sw = window.screen?.width || 0;
  const sh = window.screen?.height || 0;
  if (sw && sh && (window.outerWidth < sw - 60 || window.outerHeight < sh - 60)) {
    _fullscreen = false;
    syncFullscreenUI();
  }
}

/** 同步无痕开关在顶栏的视觉状态（徽标、书签按钮、按钮高亮） */
export function syncPrivateUI(view) {
  const on = !!view.meta.private;
  const bm = view.$('#bmbtn');
  if (bm) bm.hidden = on;
  const bmRow = view.$('#bmrow');
  if (bmRow) bmRow.hidden = on; // 整行收起，避免只剩一个孤零零的「书签」标签
  // 状态与操作合并到一个胶囊按钮：高亮 + 文字即表示当前处于无痕
  const btn = view.$('#privtoggle');
  if (btn) {
    btn.classList.toggle('on', on);
    btn.title = on ? '退出无痕阅读（重新加入书架）' : '开启无痕阅读（不进书架、不留进度）';
    const label = btn.querySelector('#privtext');
    if (label) label.textContent = on ? '无痕中' : '无痕';
  }
  if (view.el) view.el.classList.toggle('is-private', on);
}

/** 在阅读界面里直接切换，后端保持同一书籍 id，页面不重载、不丢当前位置 */
export async function togglePrivateMode(view) {
  const next = !view.meta.private;
  try {
    const res = await api.setPrivate(view.meta.id, next);
    view.meta.private = !!res.private;
    syncPrivateUI(view);
    toast(next
      ? '已开启无痕：本书从书架移除，不再记录进度与书签'
      : '已退出无痕：本书重新加入书架', 3000);
    // 书架数据立即同步，返回书架时不会看到已移除的书
    try {
      const d = await api.library();
      if (view.app && view.app.state) view.app.state.books = d.books;
      const c = document.getElementById('navcount');
      if (c) c.textContent = d.books.length ? String(d.books.length) : '';
    } catch { /* 书架刷新失败不影响本次切换 */ }
    return view.meta.private;
  } catch (e) {
    toast(e.message || '切换无痕阅读失败');
    return null;
  }
}
