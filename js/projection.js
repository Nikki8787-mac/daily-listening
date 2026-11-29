// 投屏模式：body 加 dl-projection、请求元素全屏、持久化开关与投影字号。
// 投影字号写入 html 的 --dl-proj-scale（1.0–2.0，步进 0.1），
// projection.css 里用 calc(基准 * var(--dl-proj-scale, 1)) 统一放大。
// 全屏请求/退出做兼容与异常吞掉：浏览器不支持或用户拒绝时不抛错，投屏样式照常生效。

const LS_ON = 'dl:projection';
const LS_SCALE = 'dl:projection-scale';
const BODY_CLASS = 'dl-projection';
const SCALE_VAR = '--dl-proj-scale';
const SCALE_MIN = 10;   // 以 0.1 为单位：10 = 1.0x
const SCALE_MAX = 20;   // 20 = 2.0x
const CHANGE_EVENT = 'dl:projectionchange';
const STYLE_HREF = new URL('../css/projection.css', import.meta.url).href;

let cleanup = null;     // 当前投屏会话的清理函数；null 表示未进入投屏

/* ---------- 样式注入（index.html 不参与本批改动） ---------- */
function ensureStylesheet() {
  if (document.querySelector('link[data-dl-projection]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = STYLE_HREF;
  link.dataset.dlProjection = '';
  document.head.appendChild(link);
}
ensureStylesheet();

/* ---------- 投影字号 ---------- */
function clampTenths(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return SCALE_MIN;
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, n));
}

function readTenths() {
  try {
    const raw = parseFloat(localStorage.getItem(LS_SCALE) || '');
    if (Number.isFinite(raw)) return clampTenths(raw * 10);
  } catch { /* localStorage 不可用时按默认值 */ }
  return SCALE_MIN;
}

function writeScale(tenths) {
  const t = clampTenths(tenths);
  const scale = t / 10;
  document.documentElement.style.setProperty(SCALE_VAR, scale.toFixed(1));
  try { localStorage.setItem(LS_SCALE, scale.toFixed(1)); } catch { /* 忽略 */ }
  notify({ scale });
  return scale;
}

export function getScale() {
  return readTenths() / 10;
}

export function setScale(scale) {
  const n = Number(scale);
  return writeScale(Number.isFinite(n) ? n * 10 : SCALE_MIN);
}

export function increaseScale() {
  return writeScale(readTenths() + 1);
}

export function decreaseScale() {
  return writeScale(readTenths() - 1);
}

/* ---------- 全屏（不支持 / 被拒绝一律静默） ---------- */
function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function requestFullscreenSafe() {
  try {
    const el = document.documentElement;
    const fn = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!fn) return;
    const result = fn.call(el);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch { /* 不支持或被拒绝：投屏模式继续可用 */ }
}

function exitFullscreenSafe() {
  try {
    if (!fullscreenElement()) return;
    const fn = document.exitFullscreen || document.webkitExitFullscreen;
    if (!fn) return;
    const result = fn.call(document);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch { /* 忽略 */ }
}

/* ---------- 开关 ---------- */
export function isProjectionEnabled() {
  if (cleanup) return true;
  try { return localStorage.getItem(LS_ON) === '1'; } catch { return false; }
}

/**
 * 进入投屏模式。重复调用返回同一个清理函数。
 * 返回的 cleanup 只移除全局监听与 body class（不改 localStorage 开关），
 * 供页面销毁时调用；用户主动退出请用 exitProjection()。
 */
export function enterProjection() {
  if (cleanup) return cleanup;
  document.body.classList.add(BODY_CLASS);
  try { localStorage.setItem(LS_ON, '1'); } catch { /* 忽略 */ }

  const onFullscreenChange = () => {
    // 用户按 Esc 等方式退出全屏：同步退出投屏模式
    if (!fullscreenElement() && cleanup) exitProjection();
  };
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  requestFullscreenSafe();

  const runCleanup = () => {
    if (cleanup !== runCleanup) return;
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    document.body.classList.remove(BODY_CLASS);
    cleanup = null;
    exitFullscreenSafe();
    notify();
  };
  cleanup = runCleanup;
  notify();
  return runCleanup;
}

/** 退出投屏模式（同时把开关记为关闭）。 */
export function exitProjection() {
  // 先落盘再清理：cleanup 里会发变更通知，此时 isProjectionEnabled() 必须已经是 false
  try { localStorage.setItem(LS_ON, '0'); } catch { /* 忽略 */ }
  if (cleanup) cleanup();
  notify();
}

/** 切换投屏模式，返回切换后的状态。 */
export function toggleProjection() {
  if (isProjectionEnabled()) {
    exitProjection();
    return false;
  }
  enterProjection();
  return true;
}

/* ---------- 变更通知（Esc 退出全屏时让页面 UI 同步） ---------- */
function notify(detail = {}) {
  try {
    document.dispatchEvent(new CustomEvent(CHANGE_EVENT, {
      detail: { enabled: isProjectionEnabled(), scale: getScale(), ...detail },
    }));
  } catch { /* 忽略 */ }
}

// 模块初始化即恢复投影字号（投影 CSS 变量始终可用，不影响普通模式）
writeScale(readTenths());
