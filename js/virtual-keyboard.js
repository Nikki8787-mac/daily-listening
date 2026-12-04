// 手机端英文内置键盘：训练页（.training-page）与背词页（#/recite）的英文文本框
// 聚焦时弹出页面内置 QWERTY 键盘，并给输入框设 inputmode="none" 抑制系统键盘。
// 桌面端（非窄屏且无触摸）完全不初始化，物理键盘输入零侵入。
//
// 调试开关（仅验收用，生产无副作用）：
//   localStorage['dl:kb:force'] === '1' → 无条件初始化并自动聚焦首个可附着输入框；
//   URL 查询串 ?kb=1（或 ?kb-test=1）→ 初始化后轮询聚焦首个可附着输入框。
//   自动化截图用查询串，避免往 hash 里加标记破坏路由匹配。

/** 字母主布局：10 / 9 / 9 / 10 键。1/2 行字母，3 行 ⇧+字母+⌫，4 行符号/空格/Enter/收起。 */
const LETTER_ROWS = [
  ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
  ['shift', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'backspace'],
  ['123', '.', ',', "'", '-', '?', '!', 'space', 'enter', 'hide'],
];

/** 数字/符号布局：数字行 1234567890 + 常用符号与功能键（含返回字母的 abc）。 */
const NUMBER_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['abc', '.', ',', "'", '-', '?', '!', 'space', 'enter', 'hide'],
];

export const KEYBOARD_LAYOUTS = {
  letters: LETTER_ROWS,
  numbers: NUMBER_ROWS,
};

/** 把 text 插入 value 的 [start, end) 区间；end 省略时按光标插入。返回新值与光标位置。 */
export function insertAtCursor(value, start, end, text) {
  const source = String(value ?? '');
  const insertion = String(text ?? '');
  const clamp = (n, fallback) => {
    const num = Number.isFinite(n) ? Math.trunc(n) : fallback;
    return Math.min(Math.max(num, 0), source.length);
  };
  const s = clamp(start, source.length);
  let e = clamp(end, s);
  if (e < s) e = s;
  return {
    value: source.slice(0, s) + insertion + source.slice(e),
    caret: s + insertion.length,
  };
}

/** 退格：有选区时删选区，否则删光标前一个字符。返回新值与光标位置。 */
export function backspaceAt(value, start, end = start) {
  const source = String(value ?? '');
  const clamp = (n, fallback) => {
    const num = Number.isFinite(n) ? Math.trunc(n) : fallback;
    return Math.min(Math.max(num, 0), source.length);
  };
  const s = clamp(start, source.length);
  let e = clamp(end, s);
  if (e < s) e = s;
  if (e > s) return { value: source.slice(0, s) + source.slice(e), caret: s };
  if (s <= 0) return { value: source, caret: 0 };
  return { value: source.slice(0, s - 1) + source.slice(s), caret: s - 1 };
}

/** 启用条件：窄屏（≤640px）或触屏设备；桌面物理键盘不启用。 */
export function shouldEnableVirtualKeyboard(win) {
  const w = win || (typeof window !== 'undefined' ? window : null);
  if (!w) return false;
  try {
    if (typeof w.matchMedia === 'function' && w.matchMedia('(max-width: 640px)').matches) return true;
  } catch { /* matchMedia 异常按未命中处理 */ }
  return 'ontouchstart' in w;
}

const STYLE_ID = 'vk-style';
const KEYBOARD_ID = 'virtualKeyboard';

/** 各特殊键的标签与样式（字符键走默认分支）。 */
const SPECIAL_KEYS = {
  shift: { label: '⇧', cls: 'vk-key vk-wide' },
  backspace: { label: '⌫', cls: 'vk-key vk-wide' },
  '123': { label: '123', cls: 'vk-key vk-wide' },
  abc: { label: 'ABC', cls: 'vk-key vk-wide' },
  space: { label: '空格', cls: 'vk-key vk-space' },
  enter: { label: '⏎', cls: 'vk-key vk-enter' },
  hide: { label: '⌨', cls: 'vk-key vk-wide' },
};

let initialized = false;
let kbEl = null;
let activeInput = null;
let shift = false;   // ⇧ 一次性大写：点击后下一个字母键大写，输入后自动复位
let numbersMode = false;
// 保存输入框原有的 inputmode，失焦/收起时恢复；用 WeakMap 避免污染 DOM dataset。
const originalInputModes = new WeakMap();

/** 初始化（幂等）：app.js 调用一次；不满足启用条件时直接返回。 */
export function initVirtualKeyboard() {
  if (initialized) return;
  const force = readForceFlag();
  const autoFocus = readAutoFocusFlag();
  if (!force && !autoFocus && !shouldEnableVirtualKeyboard(window)) return;

  initialized = true;
  injectStyle();
  kbEl = buildKeyboard();
  document.body.appendChild(kbEl);
  renderLayout();

  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);
  document.addEventListener('pointerdown', onPointerDownCapture, true);
  window.addEventListener('hashchange', closeKeyboard);

  if (force || autoFocus) scheduleDebugFocus();
}

function readForceFlag() {
  try { return localStorage.getItem('dl:kb:force') === '1'; } catch { return false; }
}

function readAutoFocusFlag() {
  try {
    const params = new URLSearchParams(location.search);
    return params.get('kb') === '1' || params.get('kb-test') === '1';
  } catch {
    return false;
  }
}

/** 仅调试：轮询等待路由渲染出首个可附着输入框再聚焦（截图/手工验收用）。 */
function scheduleDebugFocus() {
  const deadline = Date.now() + 10000;
  const tick = () => {
    if (!initialized) return;
    const el = document.querySelector('.training-page input[type="text"]:not(:disabled):not([readonly])')
      || document.querySelector('#view input[type="text"]:not(:disabled):not([readonly])');
    if (el) {
      el.focus();
      return;
    }
    if (Date.now() < deadline) setTimeout(tick, 150);
  };
  tick();
}

/** 目标范围：训练页内，或背词路由下的文本输入框；排除禁用/只读与其它页面的搜索/表单。 */
function isAttachableInput(el) {
  if (!(el instanceof Element) || !el.matches('input[type="text"]')) return false;
  if (el.disabled || el.readOnly) return false;
  if (el.closest('.training-page')) return true;
  return location.hash.startsWith('#/recite') && Boolean(el.closest('#view'));
}

function onFocusIn(event) {
  const el = event.target;
  if (!(el instanceof Element) || !isAttachableInput(el)) return;
  activate(el);
}

function onFocusOut(event) {
  const el = event.target;
  if (el !== activeInput) return;
  // 延迟一拍：若焦点转到另一个可附着输入框，activeInput 已切换，不收起键盘。
  setTimeout(() => {
    if (activeInput === el && document.activeElement !== el) closeKeyboard();
  }, 0);
}

/** 触摸/点击输入框时先于 focus 设 inputmode=none，尽量阻止系统键盘闪出。 */
function onPointerDownCapture(event) {
  const el = event.target instanceof Element ? event.target.closest('input[type="text"]') : null;
  if (el && isAttachableInput(el)) suppressNativeKeyboard(el);
}

function activate(el) {
  if (activeInput === el) {
    showKeyboard();
    return;
  }
  if (activeInput) restoreNativeKeyboard(activeInput);
  activeInput = el;
  suppressNativeKeyboard(el);
  shift = false;
  numbersMode = false;
  renderLayout();
  showKeyboard();
}

function suppressNativeKeyboard(el) {
  if (!originalInputModes.has(el)) originalInputModes.set(el, el.getAttribute('inputmode'));
  el.setAttribute('inputmode', 'none');
}

function restoreNativeKeyboard(el) {
  if (!originalInputModes.has(el)) return;
  const prev = originalInputModes.get(el);
  originalInputModes.delete(el);
  if (prev == null) el.removeAttribute('inputmode');
  else el.setAttribute('inputmode', prev);
}

function showKeyboard() {
  if (!kbEl || !activeInput) return;
  kbEl.hidden = false;
  document.body.classList.add('kb-open');
  // 先显示再量高：用实际高度给 body 预留 padding，避免输入框被键盘遮住。
  const height = Math.max(kbEl.offsetHeight, 240);
  document.documentElement.style.setProperty('--vk-height', `${height}px`);
  requestAnimationFrame(() => {
    if (activeInput) activeInput.scrollIntoView({ block: 'nearest' });
  });
}

function closeKeyboard() {
  const el = activeInput;
  activeInput = null;
  if (el) {
    if (document.activeElement === el) el.blur();
    restoreNativeKeyboard(el);
  }
  shift = false;
  numbersMode = false;
  if (kbEl) kbEl.hidden = true;
  document.body.classList.remove('kb-open');
  document.documentElement.style.removeProperty('--vk-height');
}

function buildKeyboard() {
  const el = document.createElement('div');
  el.id = KEYBOARD_ID;
  el.hidden = true;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', '英文虚拟键盘');
  el.addEventListener('pointerdown', onKeyPointerDown);
  return el;
}

function renderLayout() {
  if (!kbEl) return;
  const rows = numbersMode ? KEYBOARD_LAYOUTS.numbers : KEYBOARD_LAYOUTS.letters;
  kbEl.innerHTML = rows
    .map((row) => `<div class="vk-row">${row.map(keyHtml).join('')}</div>`)
    .join('');
}

function keyHtml(key) {
  const special = SPECIAL_KEYS[key];
  if (special) {
    const on = key === 'shift' && shift ? ' vk-on' : '';
    return `<button type="button" class="${special.cls}${on}" data-key="${key}" tabindex="-1">${special.label}</button>`;
  }
  const label = shift && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
  return `<button type="button" class="vk-key" data-key="${escapeAttr(key)}" tabindex="-1">${escapeHtml(label)}</button>`;
}

/** pointerdown 而非 click：防 300ms 延迟，preventDefault 保持输入框焦点不丢。 */
function onKeyPointerDown(event) {
  event.preventDefault();
  const keyEl = event.target instanceof Element ? event.target.closest('.vk-key') : null;
  if (!keyEl) return;
  handleKey(keyEl.dataset.key ?? '');
}

function handleKey(key) {
  const el = activeInput;
  if (!el || !el.isConnected) {
    closeKeyboard();
    return;
  }
  switch (key) {
    case 'shift':
      shift = !shift;
      renderLayout();
      return;
    case '123':
      numbersMode = true;
      renderLayout();
      return;
    case 'abc':
      numbersMode = false;
      renderLayout();
      return;
    case 'backspace':
      applyBackspace(el);
      return;
    case 'space':
      applyInsert(el, ' ');
      return;
    case 'enter':
      // 现有听写/简答的提交逻辑挂在 keydown(Enter) 上。
      el.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      }));
      return;
    case 'hide':
      closeKeyboard();
      return;
    default: {
      if (!key) return;
      const upper = shift && /^[a-z]$/.test(key);
      applyInsert(el, upper ? key.toUpperCase() : key);
      if (upper) {
        shift = false;
        renderLayout();
      }
    }
  }
}

function applyInsert(el, text) {
  const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
  const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
  const { value, caret } = insertAtCursor(el.value, start, end, text);
  el.value = value;
  setCaret(el, caret);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function applyBackspace(el) {
  const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
  const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
  const { value, caret } = backspaceAt(el.value, start, end);
  if (value === el.value) return;
  el.value = value;
  setCaret(el, caret);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function setCaret(el, caret) {
  try { el.setSelectionRange(caret, caret); } catch { /* 非文本输入框忽略 */ }
}

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
#virtualKeyboard {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 9999;
  padding: 8px 6px calc(8px + env(safe-area-inset-bottom, 0px));
  background: linear-gradient(180deg, #3b2d63 0%, #2c2148 100%);
  border-top: 2px solid #6d5aa8;
  border-radius: 16px 16px 0 0;
  box-shadow: 0 -8px 28px rgba(30, 20, 60, .45);
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  font-family: inherit;
}
#virtualKeyboard[hidden] { display: none; }
#virtualKeyboard .vk-row {
  display: flex;
  gap: 5px;
  justify-content: center;
  margin-bottom: 6px;
}
#virtualKeyboard .vk-row:last-child { margin-bottom: 0; }
#virtualKeyboard .vk-key {
  flex: 1 1 0;
  min-width: 0;
  height: 44px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, .18);
  border-radius: 8px;
  background: #f7f0e1;
  color: #2c2148;
  font: inherit;
  font-size: 18px;
  font-weight: 800;
  line-height: 1;
  cursor: pointer;
  box-shadow: 0 2px 0 rgba(0, 0, 0, .35);
}
#virtualKeyboard .vk-key:active {
  transform: translateY(1px);
  background: #e7dcc4;
  box-shadow: none;
}
#virtualKeyboard .vk-wide { flex: 1.4 1 0; font-size: 15px; background: #cbbce8; }
#virtualKeyboard .vk-space { flex: 4.2 1 0; font-size: 13px; background: #f7f0e1; }
#virtualKeyboard .vk-enter { flex: 1.8 1 0; font-size: 16px; background: #b9a7e8; }
#virtualKeyboard .vk-on { background: #ffd76a; }
body.kb-open { padding-bottom: var(--vk-height, 280px); }
/* scrollIntoView 时把键盘高度计入底部留白，聚焦框不被 fixed 键盘盖住 */
body.kb-open input[type="text"] { scroll-margin-bottom: calc(var(--vk-height, 240px) + 12px); }
`;
  document.head.appendChild(style);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function escapeAttr(s) {
  return escapeHtml(s);
}
