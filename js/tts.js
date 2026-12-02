// 浏览器 speechSynthesis 封装（训练页 TTS 后端）：语音枚举 / 友好名 / 偏好解析
// （localStorage 'dl:tts:voice'）+ 逐句朗读队列 speakQueue（utterance 链 +
// pause/resume/stop 控制器 + Chrome 远程语音长句保活）。
// 供 player.js（TTS 后端）与传输条音色下拉复用；本模块不触碰共享 audio 元素，
// 也不 import player/state —— 合成 play/pause 事件由 player.js 派发。
// node --test 兼容：所有 window/localStorage/speechSynthesis 访问都在函数内守卫。

import { toast } from './util.js';

const VOICE_KEY = 'dl:tts:voice';          // 偏好持久化：'auto' 或 voiceURI/名称
const WATCHDOG_MS = 10000;                 // Chrome 远程语音 ~15s 截断保活节拍

/** 用户给定候选名（Edge 在线自然语音友好名，含匹配 resolve 用）。 */
export const TTS_VOICE_CANDIDATES = [
  'Jenny', 'Guy', 'Andrew', 'Ana', 'Ava Multilingual', 'Emma Multilingual',
  'Andrew Multilingual', 'Libby', 'Sonia', 'Ryan', 'Thomas', 'Maisie',
];

// ---------- 环境探测 ----------

/** 当前浏览器是否可用 speechSynthesis。 */
export function ttsSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

function synth() {
  return ttsSupported() ? window.speechSynthesis : null;
}

/** localStorage 安全读（不可用时回退 'auto'）。 */
export function getPreferredVoiceName() {
  try { return localStorage.getItem(VOICE_KEY) || 'auto'; } catch { return 'auto'; }
}

/** localStorage 安全写（'auto' 或具体 voiceURI/名称）。 */
export function setPreferredVoiceName(name) {
  try { localStorage.setItem(VOICE_KEY, String(name || 'auto')); } catch { /* ignore */ }
}

// ---------- 语音枚举与排序 ----------

let voiceCache = null;                 // [{name(友好名), voice}]，voiceschanged 时失效
let watcherOn = false;
const readyListeners = new Set();

/** voiceschanged 监听（Edge/Chrome 异步加载 voices）：失效缓存并通知订阅者。 */
function ensureVoicesWatcher() {
  if (watcherOn) return;
  const s = synth();
  if (!s || typeof s.addEventListener !== 'function') return;
  watcherOn = true;
  s.addEventListener('voiceschanged', () => {
    voiceCache = null;
    readyListeners.forEach((fn) => {
      try { fn(); } catch (err) { console.error('[tts] voiceschanged 回调失败', err); }
    });
  });
}

/** 订阅 voices 就绪/刷新（下拉框重填）。返回解绑函数。 */
export function onVoicesReady(fn) {
  if (typeof fn !== 'function') return () => {};
  ensureVoicesWatcher();
  readyListeners.add(fn);
  return () => readyListeners.delete(fn);
}

/** 语音排序优先级：Online+Natural（Edge 神经在线）≫ Jenny ≫ en-US ≫ en-GB ≫ 其他英文。 */
function voiceScore(v) {
  const name = String(v && v.name || '');
  const lang = String(v && v.lang || '');
  let s = 0;
  if (/online/i.test(name) && /natural/i.test(name)) s += 100;
  if (/jenny/i.test(name)) s += 50;
  if (/^en[-_]us/i.test(lang)) s += 10;
  else if (/^en[-_]gb/i.test(lang)) s += 5;
  return s;
}

/** 原始语音名 → 友好名：去 "Microsoft" 前缀、"Online (Natural)" 中缀与语言后缀。
 *  "Microsoft Jenny Online (Natural) - English (United States)" → "Jenny"。 */
export function friendlyVoiceName(raw) {
  let n = String(raw || '').trim();
  n = n.replace(/^Microsoft\s+/i, '');
  n = n.replace(/\s*Online\s*\(Natural\)/gi, '');
  n = n.replace(/\s+-\s+[A-Za-z][A-Za-z (),]*$/, '');   // 语言后缀，如 " - English (United States)"
  return n.trim();
}

/** 英文语音列表（排序 + 友好名去重）：[{name, voice}]。
 *  排序：Edge 神经在线（Jenny 最优先）→ 其余在线自然 → 本地；en-US 优先于 en-GB。 */
export function listVoices() {
  const s = synth();
  if (!s) return [];
  if (voiceCache) return voiceCache;
  ensureVoicesWatcher();
  const all = s.getVoices() || [];
  const seen = new Set();
  const list = [];
  all
    .filter((v) => v && /^en([-_]|$)/i.test(String(v.lang || '')))
    .sort((a, b) => voiceScore(b) - voiceScore(a)
      || String(a.name).localeCompare(String(b.name)))
    .forEach((v) => {
      const name = friendlyVoiceName(v.name);
      if (seen.has(name)) return;   // 同名（本地/在线重复）保留排序更优者
      seen.add(name);
      list.push({ name, voice: v });
    });
  voiceCache = list;
  return list;
}

/** 顶栏白名单 id 是 edge-tts ShortName，朗读链需转友好名匹配浏览器语音。
 *  如 "en-US-EmmaMultilingualNeural" → "emma multilingual"，"en-GB-SoniaNeural" → "sonia"；
 *  非 ShortName（如 'auto'、友好名、普通 voiceURI）返回 null。 */
export function shortNameToFriendly(name) {
  const raw = String(name || '').trim();
  if (!/^[a-z]{2,3}-[A-Za-z]{2,3}-[A-Za-z]+\d*$/i.test(raw) || !/Neural\d*$/i.test(raw)) {
    return null;
  }
  const body = raw
    .replace(/^[a-z]{2,3}-[A-Za-z]{2,3}-/i, '')
    .replace(/Neural\d*$/i, '');
  if (!body) return null;
  return body.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 偏好 → 具体语音对象。
 *  pref='auto'/'' → 排序头名（Jenny Online Natural > 其他 Online Natural en-US > en-GB > 任意英文）；
 *  pref=edge-tts ShortName → 转友好名精确/归一包含匹配；
 *  pref=voiceURI/友好名/原始名 → 精确或包含匹配；找不到回落 auto 逻辑。 */
export function resolveVoice(pref) {
  const list = listVoices();
  if (!list.length) return null;
  const want = String(pref || '').trim();
  if (want && want !== 'auto') {
    const byUri = list.find((e) => String(e.voice.voiceURI || '') === want);
    if (byUri) return byUri.voice;
    // 顶栏白名单 id 是 edge-tts ShortName，朗读链需转友好名匹配浏览器语音
    const friendly = shortNameToFriendly(want);
    if (friendly) {
      const hit =
        list.find((e) => e.name.toLowerCase() === friendly) ||
        list.find((e) => String(e.voice.name).toLowerCase().replace(/\s+/g, ' ').includes(friendly));
      if (hit) return hit.voice;
      return list[0].voice;
    }
    const w = want.toLowerCase();
    const hit =
      list.find((e) => e.name.toLowerCase() === w) ||
      list.find((e) => String(e.voice.name).toLowerCase() === w) ||
      list.find((e) => String(e.voice.name).toLowerCase().includes(w));
    if (hit) return hit.voice;
  }
  return list[0].voice;
}

// ---------- 传输条音色下拉 ----------

/** 填充并绑定传输条音色下拉（TTS 模式专用，显隐由调用方控制）：
 *  「自动 (Edge 优先)」+ listVoices 友好名（value=voiceURI）；
 *  change → setPreferredVoiceName（朗读队列每句重新 resolve，下一句即生效）；
 *  voiceschanged → 自动重填。返回清理函数。 */
export function bindVoiceSelect(select, { onApply } = {}) {
  if (!select) return () => {};
  const fill = () => {
    const cur = getPreferredVoiceName();
    const voices = listVoices();
    select.innerHTML =
      `<option value="auto">自动 (Edge 优先)</option>` +
      voices.map((e) => {
        const uri = String(e.voice.voiceURI || '');
        return `<option value="${uri}"${uri === cur ? ' selected' : ''}>${e.name}</option>`;
      }).join('');
    if (cur === 'auto') select.value = 'auto';
  };
  const onChange = () => {
    const val = String(select.value || 'auto');
    setPreferredVoiceName(val);
    const label = select.selectedOptions && select.selectedOptions[0]
      ? select.selectedOptions[0].textContent : val;
    toast(`TTS 音色：${label}`);
    if (typeof onApply === 'function') {
      try { onApply(val); } catch (err) { console.error('[tts] 音色应用回调失败', err); }
    }
  };
  fill();
  const offReady = onVoicesReady(fill);
  select.addEventListener('change', onChange);
  return function unbindVoiceSelect() {
    offReady();
    select.removeEventListener('change', onChange);
  };
}

// ---------- 逐句朗读队列 ----------

function clampRate(r) {
  const n = Number(r);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(10, Math.max(0.1, n));
}

/**
 * 逐句 utterance 链朗读。
 * items: [{text}]（空文本句自动跳过）；opts:
 *   startAt      起始句下标（默认 0）
 *   endAt        结束句下标（含；缺省=播到队列尾），点读"播到该句尾停"用
 *   rate         数值或 getter（每句取值 → 倍速下一句生效）
 *   voice        语音对象或 getter（缺省按 getPreferredVoiceName 每句 resolve）
 *   onItemStart(i) / onItemEnd(i) / onDone() / onStopped()
 * 返回控制器 {pause, resume, stop, isPlaying, isPaused, currentIndex}。
 * Chrome 远程（Edge 神经）语音有 ~15s 静默截断 bug：朗读中每 10s pause+resume 保活。
 */
export function speakQueue(items, opts = {}) {
  const s = synth();
  // 不过滤空句：下标与调用方 items 严格对齐（player 依赖句下标同步高亮），空句朗读时跳过
  const list = Array.isArray(items) ? items : [];
  const cb = (name, ...args) => {
    const fn = opts[name];
    if (typeof fn === 'function') {
      try { fn(...args); } catch (err) { console.error(`[tts] ${name} 回调失败`, err); }
    }
  };
  const dead = {
    pause() {}, resume() {}, stop() {},
    isPlaying: () => false, isPaused: () => false, currentIndex: () => -1,
  };
  if (!s || !list.length) { cb('onDone'); return dead; }

  const from = Math.max(0, Math.min(Number.isInteger(opts.startAt) ? opts.startAt : 0, list.length - 1));
  const endAt = Number.isInteger(opts.endAt) ? opts.endAt : null;
  let idx = from;
  let current = -1;
  let stopped = false;
  let paused = false;
  let alive = true;      // 队列仍在（未 stop / 未自然完成）
  let watchdog = null;
  let currentUtterance = null;   // 当前句 utterance（watchdog 判别语音类型用）

  const valueOf = (v) => (typeof v === 'function' ? v() : v);

  function stopWatchdog() {
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
  }

  function speakCurrent() {
    if (stopped) return;
    while (idx < list.length && !(list[idx] && String(list[idx].text ?? '').trim())) {
      idx += 1;   // 空文本句跳过（下标不回退）
    }
    if (idx >= list.length || (endAt !== null && idx > endAt)) {
      alive = false;
      stopWatchdog();
      cb('onDone');
      return;
    }
    const item = list[idx];
    // Edge 在线神经语音已知吞句尾词：文本尾补一个空格缓解（不影响发音）
    const u = new SpeechSynthesisUtterance(`${String(item.text)} `);
    const v = valueOf(opts.voice) || resolveVoice(getPreferredVoiceName());
    if (v) { u.voice = v; u.lang = v.lang || 'en-US'; } else { u.lang = 'en-US'; }
    currentUtterance = u;
    u.rate = clampRate(valueOf(opts.rate));
    current = idx;
    cb('onItemStart', current);
    u.onend = () => {
      if (stopped) return;
      const done = current;
      cb('onItemEnd', done);
      idx = done + 1;
      speakCurrent();
    };
    u.onerror = (ev) => {
      if (stopped) return;
      // 主动 cancel 引发 interrupted/canceled：由 stop() 收口，不推进队列
      const err = String((ev && ev.error) || (ev && ev.name) || '');
      if (/interrupt|cancel/i.test(err)) return;
      console.warn('[tts] utterance 出错', (ev && ev.error) || ev);
      const done = current;
      cb('onItemEnd', done);
      idx = done + 1;
      speakCurrent();
    };
    s.speak(u);
  }

  function startWatchdog() {
    if (watchdog) return;
    watchdog = setInterval(() => {
      if (stopped || paused) return;
      // Edge 在线神经语音（名称含 Online/Natural）无 15s 截断问题，且 pause/resume
      // 会丢句尾音频（听写长句必中招）——只对其他远程语音保活
      const name = String(
        (currentUtterance && currentUtterance.voice && currentUtterance.voice.name) || ''
      );
      if (/online|natural/i.test(name)) return;
      try {
        if (s.speaking) { s.pause(); s.resume(); }   // Chrome 远程语音 15s 截断保活
      } catch { /* ignore */ }
    }, WATCHDOG_MS);
  }

  // 换队列前若引擎仍在旧队列上（外部 cancel 后偶发残留 speaking），再 cancel 一次并稍候开讲
  let bootDelay = 60;
  try {
    if (s.speaking || s.pending) { s.cancel(); bootDelay = 160; }
  } catch { /* ignore */ }
  setTimeout(speakCurrent, bootDelay);
  startWatchdog();

  return {
    pause() {
      if (stopped || paused || !alive) return;
      paused = true;
      try { s.pause(); } catch { /* ignore */ }
    },
    resume() {
      if (stopped || !paused) return;
      paused = false;
      try { s.resume(); } catch { /* ignore */ }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      alive = false;
      stopWatchdog();
      try { s.cancel(); } catch { /* ignore */ }
      cb('onStopped');
    },
    isPlaying: () => alive && !stopped,
    isPaused: () => paused,
    currentIndex: () => current,
  };
}
