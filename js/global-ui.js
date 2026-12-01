// 全站 UI 控件（顶栏字号/主题 + 全局 TTS 音色）：从听力题组局部控件升级为全站级。
// 启动（app.js 在路由初始化前调用 initUiControls）：
//   1) 读 localStorage：优先新键 dl:ui:size / dl:ui:theme；新键缺失时回读旧键
//      dl:training:exsize / dl:training:extheme（题组控件时代的键）迁移一次并写入新键；
//   2) 应用到 <html>：style.setProperty('--size', n+'px') + dataset.theme = 主题 id——
//      字号经 var(--size) 作用于全站主要阅读文本，主题经 app.css 的 html[data-theme]
//      变量组作用于全站配色（paper 为 :root 默认组，默认外观与现状像素级一致）；
//   3) 往 index.html 顶栏预留容器 #uiThemeControls 渲染控件：
//      A− / 字号档位下拉 / A＋（端点自动 disabled）+ 主题下拉（6 套中文标签），
//      切换即应用 + 持久化（写回新键）；
//   4) 往 #ttsVoiceControls 渲染全局音色下拉（仅本地教师端：hostname 为
//      127.0.0.1/localhost 且无学生 token）：首项「自动 (Edge 优先)」+
//      GET /api/tts/voices 白名单，读写 localStorage 'dl:tts:voice'（'auto' 或 id），
//      文库「合成并打包」按此音色合成；接口失败只渲染 auto 一项不阻塞。
// 字号双套档位（按设备宽度：≤ MOBILE_BREAKPOINT 视为手机版）：
//   网页版 7 档 = 默认 17（现状）+ 22/26/30/34/36/38；手机版 7 档 = 中文标签
//   默认 17 / 特大 22 / 较大 20 / 大 19 / 小 15 / 较小 14 / 极小 13（档位数组保持
//   用户指定的展示顺序，A−/A＋ 步进沿 px 升序序列，保证「＋更大 / −更小」单调）。
//   A−/A＋ 在档位序列上步进；resize 跨断点时重建控件，当前 px 不在新套档位内则
//   snapToStep 吸附最近档（并列取小）；normalizeExSize 语义 = 吸附到当前设备档位
//   最近值（旧存储 14-26 任意整数经吸附迁移，如 15→手机版「小」15 / 网页版 17）。
// 纯函数与常量（EX_THEMES 及遗留键名）复用 training/exercise-panel.js，避免两处漂移；
// 字号档位纯函数收敛在本模块（唯一消费方）。模块导入期不做任何 DOM 访问，便于 node 测试。

import { esc, snapToNearest, toast } from './util.js';
import {
  EX_THEMES, EX_SIZE_KEY, EX_THEME_KEY,
} from './training/exercise-panel.js';
import { getCachedToken } from './class-cloud.js';

const UI_SIZE_KEY = 'dl:ui:size';
const UI_THEME_KEY = 'dl:ui:theme';
const THEME_DEFAULT = 'paper';
const EX_SIZE_DEFAULT = 17;

// 全局 TTS 音色（本地教师端顶栏下拉）：'auto' 或后端白名单 id；合成时 auto 回落 Jenny
const TTS_VOICE_KEY = 'dl:tts:voice';
const TTS_AUTO_VALUE = 'auto';

/** 手机版档位断点：视口宽度 ≤ 760px 视为手机版（用手机版字号档位）。 */
export const MOBILE_BREAKPOINT = 760;

/** 网页版字号档位（7 档，px 升序）：默认 17 即现状，其后是用户 6 档。
 * label 供顶栏下拉展示；value 一律取 px 字段。 */
export function webSizeSteps() {
  return [
    { label: '默认', px: 17 },
    { label: '22', px: 22 },
    { label: '26', px: 26 },
    { label: '30', px: 30 },
    { label: '34', px: 34 },
    { label: '36', px: 36 },
    { label: '38', px: 38 },
  ];
}

/** 手机版字号档位（7 档，中文标签）：数组保持用户指定的展示顺序
 * （默认 → 特大/较大/大 → 小/较小/极小）；步进序列另按 px 升序排（见 renderControls）。 */
export function mobileSizeSteps() {
  return [
    { label: '默认', px: 17 },
    { label: '特大', px: 22 },
    { label: '较大', px: 20 },
    { label: '大', px: 19 },
    { label: '小', px: 15 },
    { label: '较小', px: 14 },
    { label: '极小', px: 13 },
  ];
}

/** 按设备形态选字号档位套：isMobile=true → 手机版，否则网页版。 */
export function sizeStepsForMobile(isMobile) {
  return Boolean(isMobile) ? mobileSizeSteps() : webSizeSteps();
}

/** 当前视口是否手机版档位（innerWidth ≤ 760）；非浏览器环境（node 测试）按桌面处理。 */
export function isMobileViewport() {
  return typeof window !== 'undefined' && Number(window.innerWidth) <= MOBILE_BREAKPOINT;
}

/** 吸附到档位序列中 px 最近的一档；距离并列取小（委托 util.snapToNearest，与倍速吸附同规则）。 */
export function snapToStep(px, steps) {
  return snapToNearest(px, (Array.isArray(steps) ? steps : [])
    .map((s) => Number(s && s.px))
    .filter(Number.isFinite));
}

/** 字号归一（新语义 = 吸附）：非法值（空/非数值）回默认 17；合法值四舍五入取整后
 * 吸附到对应设备档位最近值（并列取小）。isMobile 缺省按当前视口判定。
 * 旧存储 14-26 任意整数经吸附迁移：如 15 → 手机版「小」15 / 网页版 17。 */
export function normalizeExSize(value, isMobile) {
  const mobile = typeof isMobile === 'boolean' ? isMobile : isMobileViewport();
  const n = value == null || value === '' ? NaN : Math.round(Number(value));
  if (!Number.isFinite(n)) return EX_SIZE_DEFAULT;
  return snapToStep(n, sizeStepsForMobile(mobile));
}

let uiSize = 17;
let uiTheme = THEME_DEFAULT;
let renderedIsMobile = null;   // 最近一次渲染控件时的设备形态（null = 尚未渲染），断点重建判定用

/** 当前全站字号（px 整数，恒为当前设备档位之一）。 */
export function getUiSize() {
  return uiSize;
}

/** 当前全站主题 id（EX_THEMES 之一，默认 'paper'）。 */
export function getUiTheme() {
  return uiTheme;
}

/** 读取持久偏好（可注入 storage 便于测试；isMobile 缺省按当前视口判定）：新键优先；
 * 新键缺失回读旧键（迁移一次写回新键）。返回归一结果 { size, theme }：字号吸附到对应
 * 设备档位最近值（非法值回默认 17），主题非法回 paper。storage 不可用时
 * （含 null/undefined 入参）安全降级为默认值，不抛错。 */
export function resolveUiPrefs(store, isMobile) {
  const hasStore = Boolean(store) && typeof store.getItem === 'function';
  const read = (key) => {
    if (!hasStore) return null;
    try { return store.getItem(key); } catch { return null; }
  };
  const write = (key, value) => {
    if (!hasStore || typeof store.setItem !== 'function') return;
    try { store.setItem(key, value); } catch { /* 写失败忽略（隐私模式等） */ }
  };
  const mobile = typeof isMobile === 'boolean' ? isMobile : isMobileViewport();

  let rawSize = read(UI_SIZE_KEY);
  let rawTheme = read(UI_THEME_KEY);
  let migrated = false;
  if (rawSize == null) {
    const legacySize = read(EX_SIZE_KEY);   // 旧键迁移：题组控件时代的 dl:training:exsize
    if (legacySize != null) {
      rawSize = legacySize;
      migrated = true;
    }
  }
  if (rawTheme == null || rawTheme === '') {
    const legacyTheme = read(EX_THEME_KEY);   // 旧键迁移：dl:training:extheme
    if (legacyTheme != null && legacyTheme !== '') {
      rawTheme = legacyTheme;
      migrated = true;
    }
  }

  const size = normalizeExSize(parseFloat(rawSize), mobile);
  const theme = EX_THEMES.some((t) => t.id === rawTheme) ? String(rawTheme) : THEME_DEFAULT;
  if (migrated) {   // 迁移一次：旧键值归一后写回新键（旧键保留不动，非破坏性迁移）
    write(UI_SIZE_KEY, String(size));
    write(UI_THEME_KEY, theme);
  }
  return { size, theme };
}

/** 应用字号到 <html>（--size 供全站阅读文本消费）。 */
function applySize() {
  document.documentElement.style.setProperty('--size', `${uiSize}px`);
}

/** 应用主题到 <html>（html[data-theme] 命中 app.css 全站变量组；paper=默认组）。 */
function applyTheme() {
  document.documentElement.dataset.theme = uiTheme;
}

/** 持久化当前值（写新键；localStorage 不可用时忽略）。 */
function persist() {
  try {
    localStorage.setItem(UI_SIZE_KEY, String(uiSize));
    localStorage.setItem(UI_THEME_KEY, uiTheme);
  } catch { /* ignore */ }
}

/** 渲染顶栏控件（#uiThemeControls，index.html 预留）并接线；容器缺失时静默跳过。
 * 按当前视口选字号档位套：下拉选项 = 档位 label；A−/A＋ 沿 px 升序步进序列切换档位。 */
function renderControls() {
  const box = document.getElementById('uiThemeControls');
  if (!box) return;
  const mobile = isMobileViewport();
  renderedIsMobile = mobile;
  const steps = sizeStepsForMobile(mobile);
  // 步进序列：按 px 升序（手机版档位数组是展示顺序，与 px 顺序解耦），保证 A＋更大 / A−更小
  const seq = steps.slice().sort((a, b) => a.px - b.px);
  const minPx = seq[0].px;
  const maxPx = seq[seq.length - 1].px;
  box.innerHTML = `
    <button class="ui-size-btn" data-role="size-minus" type="button" title="减小字号">A−</button>
    <select class="ui-size-select" data-role="size-select" title="全站字号" aria-label="全站字号">
      ${steps.map((s) => `<option value="${s.px}">${esc(s.label)}</option>`).join('')}
    </select>
    <button class="ui-size-btn" data-role="size-plus" type="button" title="增大字号">A＋</button>
    <select class="ui-theme-select" data-role="theme-select" title="全站主题" aria-label="全站主题">
      ${EX_THEMES.map((t) => `<option value="${t.id}">${esc(t.label)}</option>`).join('')}
    </select>
  `;
  const minusBtn = box.querySelector('[data-role="size-minus"]');
  const plusBtn = box.querySelector('[data-role="size-plus"]');
  const sizeSel = box.querySelector('[data-role="size-select"]');
  const themeSel = box.querySelector('[data-role="theme-select"]');
  if (!minusBtn || !plusBtn || !sizeSel || !themeSel) return;

  /** 同步控件态：端点按钮 disabled + 下拉选中项。 */
  function syncControls() {
    minusBtn.disabled = uiSize <= minPx;
    plusBtn.disabled = uiSize >= maxPx;
    sizeSel.value = String(uiSize);
    themeSel.value = uiTheme;
  }

  /** 应用档位 px（已合法）：应用 → 持久化 → 同步控件。 */
  function applySizeValue(px) {
    uiSize = px;
    applySize();
    persist();
    syncControls();
  }

  /** 任意输入切字号：吸附到当前设备档位最近值 → 应用（值不变则不动）。 */
  function setSize(value) {
    const next = normalizeExSize(value, mobile);
    if (next !== uiSize) applySizeValue(next);
  }

  /** 切主题：非法回 paper → 应用 → 持久化 → 同步控件。 */
  function setTheme(id) {
    const next = EX_THEMES.some((t) => t.id === id) ? id : THEME_DEFAULT;
    if (next === uiTheme) return;
    uiTheme = next;
    applyTheme();
    persist();
    syncControls();
  }

  /** A−/A＋：在 px 升序步进序列上移动一档（到端 disabled，此处双保险不动）。 */
  function stepBy(dir) {
    const idx = seq.findIndex((s) => s.px === uiSize);
    if (idx === -1) { setSize(uiSize); return; }   // 防御：不在档位内先吸附归位
    const next = seq[idx + dir];
    if (next) applySizeValue(next.px);
  }

  minusBtn.addEventListener('click', () => stepBy(-1));
  plusBtn.addEventListener('click', () => stepBy(1));
  sizeSel.addEventListener('change', () => setSize(sizeSel.value));
  themeSel.addEventListener('change', () => setTheme(themeSel.value));
  syncControls();
}

/** resize 跨断点（≤760px 界线）：当前 px 不在新套档位内则吸附最近档，并重建控件
 * （新套下拉选项 + 端点 disabled 重算）；未跨断点的 resize 不动控件。 */
function onViewportResize() {
  const mobile = isMobileViewport();
  if (mobile === renderedIsMobile) return;
  if (!sizeStepsForMobile(mobile).some((s) => s.px === uiSize)) {
    uiSize = normalizeExSize(uiSize, mobile);
    applySize();
    persist();
  }
  renderControls();
}

/** 启动入口（app.js 路由初始化前调用一次）：装载持久值（按当前设备档位吸附）→ 应用 →
 * 渲染顶栏控件 → 渲染全局音色下拉（仅本地教师端，异步填充）→ 监听 resize 跨断点重建。 */
export function initUiControls() {
  const prefs = resolveUiPrefs(localStorage, isMobileViewport());
  uiSize = prefs.size;
  uiTheme = prefs.theme;
  applySize();
  applyTheme();
  renderControls();
  renderTtsVoiceControl();
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onViewportResize);
  }
}

// ---------- 顶栏全局 TTS 音色（仅本地教师端） ----------

/** 当前是否本地教师端：仅 127.0.0.1/localhost 且无学生 token（学生模式用纯静态包，不渲染）。 */
function isLocalTeacher() {
  if (typeof window === 'undefined') return false;
  if (!['127.0.0.1', 'localhost'].includes(window.location.hostname)) return false;
  let token = '';
  try { token = getCachedToken(); } catch { token = ''; }
  return !token;
}

/** 读全局音色偏好（安全读；空/缺失回 'auto'）。 */
function readTtsVoicePref() {
  try {
    return String(localStorage.getItem(TTS_VOICE_KEY) || '').trim() || TTS_AUTO_VALUE;
  } catch { return TTS_AUTO_VALUE; }
}

/** 写全局音色偏好（'auto' 或白名单 id；localStorage 不可用时忽略）。 */
function writeTtsVoicePref(value) {
  try { localStorage.setItem(TTS_VOICE_KEY, String(value || TTS_AUTO_VALUE)); } catch { /* ignore */ }
}

/** 渲染顶栏全局音色下拉（#ttsVoiceControls，index.html 预留；容器缺失/非本地教师端静默跳过）：
 * 首项「自动 (Edge 优先)」+ GET /api/tts/voices 白名单（value=id）；当前值读
 * 'dl:tts:voice'（默认 auto）；change → 持久化 + toast「对所有篇目生效」。
 * 接口失败/超时只渲染 auto 一项，不报错阻塞页面。 */
async function renderTtsVoiceControl() {
  const box = typeof document === 'undefined'
    ? null
    : document.getElementById('ttsVoiceControls');
  if (!box) return;
  if (!isLocalTeacher()) { box.innerHTML = ''; return; }

  let voices = [];
  try {
    const res = await fetch('/api/tts/voices');
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 保持 null */ }
    const list = Array.isArray(data) ? data : (data?.items || []);
    if (res.ok && list.length) voices = list;
  } catch { /* 后端不可用：只渲染自动项 */ }

  const current = readTtsVoicePref();
  const known = current === TTS_AUTO_VALUE
    || voices.some((v) => String(v?.id ?? '') === current);
  const effective = known ? current : TTS_AUTO_VALUE;
  if (!known) writeTtsVoicePref(TTS_AUTO_VALUE);   // 存量脏值（如旧友好名）归一为 auto

  box.innerHTML = `
    <select class="ui-tts-select" data-role="tts-voice-select" title="TTS 音色（对所有篇目生效）" aria-label="全局 TTS 音色">
      <option value="${TTS_AUTO_VALUE}">自动 (Edge 优先)</option>
      ${voices.map((v) => {
        const id = String(v?.id ?? '');
        const name = String(v?.name ?? v?.id ?? '');
        return `<option value="${esc(id)}">${esc(name)}</option>`;
      }).join('')}
    </select>`;
  const sel = box.querySelector('[data-role="tts-voice-select"]');
  if (!sel) return;
  sel.value = effective;
  sel.addEventListener('change', () => {
    const next = sel.value || TTS_AUTO_VALUE;
    writeTtsVoicePref(next);
    const label = next === TTS_AUTO_VALUE
      ? '自动 (Edge 优先)'
      : (sel.selectedOptions[0]?.textContent || next);
    toast(`音色已设为 ${label}（对所有篇目生效）`);
  });
}
