// 背词页：#/recite（顶栏「背词」独立入口）。
// 背的是生词本里收藏的词（cloud 全量收藏，含 srs 等列），不是内置词库。
// 流程：选词（预设：今日到期 / 全部 / 按篇目）→ 段1 轻松回顾（全展示学习卡，
// 进卡自动朗读）→ 段2 看英选义（四选一 + 「看答案」兜底，答后进单词详情卡；
// 本段只记对错，不写 SRS）→ 段3 拼写自检（全拼默写 / 填空拼写双模式 +
// 屏幕键盘，判分写 SRS）→ 结束页（三段统计 + 选义/拼写两类错词合并去重 +
// 「再背错词」重跑段3 不写 SRS）。三段可从顶部标签任意进入。
// 界面复刻用户自己的手机词典项目（LeafLex V2 训练模块）：段1 = quiz/cards.js
// 轻松回顾卡（rvw-*），段2 = quiz/mc.js 看英选义 en2zh 视频式交互（mc-*），
// 段3 = quiz/spell.js 拼写自检（sp-*，KEY_ROWS 屏幕键盘原样照搬）；样式类名
// 沿用参考项目，布局/尺寸照搬，配色全部换本项目夜空紫变量（见 recite.css），
// 发声小圆钮的细线 SVG 图标照搬 cards.js。
// SRS：nextSrs 纯函数排程（SM-2 简化版）；段3 判分后逐词立即 updateVocabSrs
// 云端落库（契约：云端失败不抛错）。「待复习」= isDue(srs, today)。
// 发音：speechSynthesis 小 speak()（不改 dict.js，它归别的模块）。
// 测试：纯函数在 recite.test.mjs 用 node --test 直跑，因此本文件 import
// 顶层不得触碰 DOM；state.js 顶层有 new Audio()（Node 无 Audio），只能在
// render 内动态 import 取 setDestroy。

import * as cloud from '../cloud.js';
import { esc, posAbbr, toast, toastErr } from '../util.js';

// ---------------- SRS / 选词 纯函数（供测试与页面共用） ----------------

/** 本地时区日期 → YYYY-MM-DD（date 缺省当前时间；测试可传固定 Date）。 */
export function todayISO(date) {
  const d = date instanceof Date ? date : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** ISO 日期 + n 天（本地时区，跨月/跨年由 Date 归一；n 可为负）。 */
export function addDaysISO(iso, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return todayISO();
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(days || 0));
  return todayISO(d);
}

/** 四舍五入到 1 位小数：ease 按 0.1/0.2 步进，避免 2.7+0.1=2.8000000000000003 的浮点噪声累积。 */
const round1 = (v) => Math.round(v * 10) / 10;

/**
 * SRS 一步排程（SM-2 简化版，纯函数，不改入参）。
 * state 为 null/undefined（新词）：{due: 明天, interval: 1, ease: 2.5,
 *   reps: ok?1:0, lapses: ok?0:1}；
 * ok=true  → reps+1；interval 按「新 reps」取：1→1、2→3、其余 round(旧 interval×旧 ease)；
 *   ease=min(ease+0.1, 3.0)；
 * ok=false → lapses+1、reps=0、interval=1、ease=max(ease-0.2, 1.3)；
 * due = today + interval 天（本地时区日期，YYYY-MM-DD）。
 */
export function nextSrs(state, ok, todayStr) {
  const today = typeof todayStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayStr) ? todayStr : todayISO();
  if (!state || typeof state !== 'object') {
    return { due: addDaysISO(today, 1), interval: 1, ease: 2.5, reps: ok ? 1 : 0, lapses: ok ? 0 : 1 };
  }
  const ease = Number.isFinite(state.ease) ? state.ease : 2.5;
  const interval = Number.isFinite(state.interval) && state.interval > 0 ? state.interval : 1;
  const reps = Number.isFinite(state.reps) && state.reps > 0 ? state.reps : 0;
  const lapses = Number.isFinite(state.lapses) && state.lapses > 0 ? state.lapses : 0;
  if (ok) {
    const nextReps = reps + 1;
    const nextInterval = nextReps === 1 ? 1 : nextReps === 2 ? 3 : Math.max(1, Math.round(interval * ease));
    return {
      due: addDaysISO(today, nextInterval),
      interval: nextInterval,
      ease: Math.min(round1(ease + 0.1), 3.0),
      reps: nextReps,
      lapses,
    };
  }
  return {
    due: addDaysISO(today, 1),
    interval: 1,
    ease: Math.max(round1(ease - 0.2), 1.3),
    reps: 0,
    lapses: lapses + 1,
  };
}

/** 待复习/今日到期判定：srs 存在且 due ≤ today（YYYY-MM-DD 字符串比较）。 */
export function isDue(srs, todayStr) {
  if (!srs || typeof srs !== 'object') return false;
  const due = String(srs.due || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return false;
  const today = typeof todayStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayStr) ? todayStr : todayISO();
  return due <= today;
}

/** SRS 状态徽标文案：新词 / 待复习 / 下次 YYYY-MM-DD。纯函数。 */
export function srsLabel(srs, todayStr) {
  if (!srs || typeof srs !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(String(srs.due || ''))) return '新词';
  return isDue(srs, todayStr) ? '待复习' : `下次 ${srs.due}`;
}

/** 选词行键：(episode_id, word) 唯一。纯函数。 */
export function keyOf(row) {
  return `${(row && row.episode_id) || ''}\u0000${(row && row.word) || ''}`;
}

/**
 * srs 字段归一（cloud.js 契约：srs 以 JSON 字符串存储，也可能直接传对象/null）。
 * 对象或合法 JSON 字符串 → {due,interval,ease,reps,lapses} 对象；
 * due 缺失/格式错或解析失败 → null（按新词处理）。纯函数，不改入参。
 */
export function parseSrs(value) {
  let obj = null;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    obj = value;
  } else if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed;
    } catch { return null; }
  }
  if (!obj || !/^\d{4}-\d{2}-\d{2}$/.test(String(obj.due || ''))) return null;
  return {
    due: String(obj.due),
    interval: Number.isFinite(obj.interval) ? obj.interval : 1,
    ease: Number.isFinite(obj.ease) ? obj.ease : 2.5,
    reps: Number.isInteger(obj.reps) ? obj.reps : 0,
    lapses: Number.isInteger(obj.lapses) ? obj.lapses : 0,
  };
}

/** 今日到期过滤（选词预设「今日到期」）。纯函数，不改入参。 */
export function byDue(rows, todayStr) {
  return (Array.isArray(rows) ? rows : []).filter((r) => isDue(r && r.srs, todayStr));
}

/** 按 episode_title 分组（标题缺省「未记录篇目」；组按标题排序，组内保持原顺序）。纯函数。 */
export function groupByEpisode(rows) {
  const NO_TITLE = '未记录篇目';
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.word) continue;
    const title = String(row.episode_title || '').trim() || NO_TITLE;
    if (!map.has(title)) map.set(title, []);
    map.get(title).push(row);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh'))
    .map(([title, list]) => ({ title, rows: list }));
}

// ---------------- 段2/段3 出题纯函数（供测试与页面共用） ----------------

/** 词条中文释义（trim；空串表示无）。纯函数。 */
const zhTextOf = (row) => String((row && row.zh) || '').trim();

/**
 * 预置通用假释义池（6-8 条）：看英选义干扰项不足时的兜底，
 * 不来自任何真实词条，仅用于凑齐选项。
 */
export const FAKE_DEFS = [
  '一种常见的饮品',
  '表达情绪的词语',
  '一种动作或行为',
  '形容程度或数量的说法',
  '某个地方或场所的名称',
  '一种自然现象',
  '身体的一部分',
  '与时间有关的词',
];

/**
 * 看英选义干扰项挑选（纯函数，不改入参）。
 * 从 pool（词条数组）里按顺序取与 target 不同（keyOf 判重）、zh 释义非空、
 * 且释义文本（trim 后）与目标释义及已选干扰项互不重复的行，最多 n 条
 * （要随机由调用方先洗牌 pool）；不足 n 条时按序以 FAKE_DEFS 兜底（同样按
 * 文本去重）。返回 [{zh, fake, row}]：fake=false 时 row=来源词条（供答错时
 * 补显英文与朗读），fake=true 时 row=null（预置假释义，不来自真实词）。
 * 不足 n 条就有几条凑几条；目标释义与整个假释义池完全撞车时才可能为空。
 */
export function pickDistractors(target, pool, n = 3) {
  const want = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 3;
  const out = [];
  const seen = new Set();
  const targetKey = keyOf(target);
  const targetZh = zhTextOf(target);
  if (targetZh) seen.add(targetZh);
  for (const row of Array.isArray(pool) ? pool : []) {
    if (out.length >= want) break;
    if (!row || row === target) continue;
    if (keyOf(row) === targetKey) continue;
    const zh = zhTextOf(row);
    if (!zh || seen.has(zh)) continue;
    seen.add(zh);
    out.push({ zh, fake: false, row });
  }
  for (const fakeZh of FAKE_DEFS) {
    if (out.length >= want) break;
    const zh = String(fakeZh).trim();
    if (!zh || seen.has(zh)) continue;
    seen.add(zh);
    out.push({ zh, fake: true, row: null });
  }
  return out;
}

/**
 * 拼写判分（段3 全拼/填空共用，纯函数）：忽略大小写与首尾空白后整词比对
 * （填空模式固定字母按原词大小写拼回，同样经此处归一比较；屏幕键盘提交的
 * 全拼也只看字母内容不看 Shift 大小写）。
 */
export function spellMatches(guess, word) {
  return String(guess ?? '').trim().toLowerCase() === String(word ?? '').trim().toLowerCase();
}

// ---------------- 页面私有工具 ----------------

/** 动态注入 recite.css（幂等，重复调用只插一个 link 标签）。 */
function ensureReciteCss() {
  if (document.getElementById('recite-css')) return;
  const link = document.createElement('link');
  link.id = 'recite-css';
  link.rel = 'stylesheet';
  link.href = new URL('../../css/recite.css', import.meta.url).href;
  document.head.appendChild(link);
}

/** 细线播放图标（照搬手机词典 cards.js 的 SVG.say：圆环 + 三角，currentColor）。 */
const SVG_SAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10.2 8.5v7l5.8-3.5z" fill="currentColor"/></svg>';

/** 正则元字符转义（词边界匹配用）。 */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 例句目标词高亮：word/lemma 做词边界正则匹配（i 大小写不敏感，简化版，
 * 不做 LEMMA 归并），命中间隔包 <mark class="rvw-hl">，未命中整段转义。
 * 在原文上匹配、逐段转义，目标词含撇号也能命中。
 */
function highlightExample(en, word, lemma) {
  const raw = String(en || '');
  const forms = [String(word || '').trim(), String(lemma || '').trim()]
    .filter((f) => f && /^[A-Za-z][A-Za-z' -]*$/.test(f))
    .map(escapeRegExp);
  if (!forms.length) return esc(raw);
  let re;
  try {
    re = new RegExp(`\\b(${forms.join('|')})\\b`, 'gi');
  } catch {
    return esc(raw);
  }
  let out = '';
  let pos = 0;
  let m;
  while ((m = re.exec(raw))) {
    out += `${esc(raw.slice(pos, m.index))}<mark class="rvw-hl">${esc(m[0])}</mark>`;
    pos = m.index + m[0].length;
    if (m.index === re.lastIndex) re.lastIndex += 1;   // 零宽保护
  }
  return out + esc(raw.slice(pos));
}

/** 洗牌（纯函数：返回新数组，不改入参）。 */
function shuffle(list) {
  const a = Array.isArray(list) ? list.slice() : [];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 词条显示音标（优先美音，缺美音用英音）。 */
const ipaOf = (w) => String((w && (w.us || w.uk)) || '').trim();
/** 词条朗读口音：有美音标 us，否则 uk。 */
const accentOf = (w) => (w && w.us ? 'us' : 'uk');

/** 朗读单词（页内自足，不改 dict.js）：uk→en-GB / us→en-US，rate 0.9，选不到 voice 用默认。 */
function speak(text, accent) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)
    || typeof SpeechSynthesisUtterance !== 'function') {
    toast('当前浏览器不支持语音合成');
    return;
  }
  const u = new SpeechSynthesisUtterance(String(text || ''));
  u.lang = accent === 'us' ? 'en-US' : 'en-GB';
  u.rate = 0.9;
  const voices = window.speechSynthesis.getVoices();
  const voice = voices.find((v) => v.lang === u.lang) || voices.find((v) => /^en/i.test(v.lang));
  if (voice) u.voice = voice;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

/**
 * 全量收藏词（含 srs 新列）：cloud.listAllVocab()（全量、无参）；缺失时按
 * 契约回落 listVocab()。srs 列为 JSON 字符串，由 parseSrs 归一。
 */
async function fetchAllVocab() {
  if (typeof cloud.listAllVocab === 'function') return cloud.listAllVocab();
  if (typeof cloud.listVocab === 'function') return cloud.listVocab();
  return [];
}

/**
 * SRS 状态云端落库：契约 cloud.updateVocabSrs(episodeId, word, srsObj)——
 * 接收对象、内部序列化存储；云端失败不抛错（本地缓存兜底）。
 * 函数缺失（并行开发早期）时仅内存生效并 warn，不阻断背诵。
 */
async function persistSrs(row, srs) {
  if (typeof cloud.updateVocabSrs !== 'function') {
    console.warn('cloud.updateVocabSrs 尚未提供，SRS 状态仅本次页面生效');
    return;
  }
  try {
    await cloud.updateVocabSrs(row.episode_id, row.word, srs);
  } catch (err) {
    console.warn('SRS 云端保存失败（不影响本次背诵）', err);
  }
}

/** 段3 模式偏好（全拼 full / 填空 blank）持久化键；读写失败静默（隐私模式等）。 */
const SPELL_MODE_KEY = 'rc-spell-mode';
function loadSpellMode() {
  try {
    return localStorage.getItem(SPELL_MODE_KEY) === 'blank' ? 'blank' : 'full';
  } catch {
    return 'full';
  }
}
function saveSpellMode(mode) {
  try { localStorage.setItem(SPELL_MODE_KEY, mode === 'blank' ? 'blank' : 'full'); } catch { /* ignore */ }
}

/** 段3 屏幕键盘行（照搬手机词典 spell.js 的 KEY_ROWS）。 */
const SPELL_KEY_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
  ['shift', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'back'],
  ['-', "'", 'space', '.', 'check'],
];

// ---------------- 页面 ----------------

export async function render(container) {
  ensureReciteCss();

  // state.js 顶层有 new Audio()（Node 里没有 Audio），静态 import 会破坏
  // node --test 直跑本模块的纯函数，故在 render 内动态取 setDestroy。
  const { setDestroy } = await import('../state.js');

  let rows = [];
  try {
    const raw = await fetchAllVocab();
    // cloud 契约：srs 列以 JSON 字符串返回 → 统一归一成对象（非法/缺失 → null 新词）
    rows = (Array.isArray(raw) ? raw : [])
      .filter((r) => r && typeof r === 'object')
      .map((r) => ({ ...r, srs: parseSrs(r.srs) }));
  } catch (err) {
    toastErr(err);
  }

  // 空状态：引导去精听页收藏生词
  if (!rows.length) {
    container.innerHTML = `
      <section class="card">
        <h2 class="card-title">📒 背词</h2>
        <p class="empty">生词本还没有收藏词，背词先要有词。<br>
          <span class="small">去精听页点英文单词查词，再点 ☆ 收藏，然后回来背。</span>
          <br><a class="btn btn-sm" style="text-decoration:none;margin-top:10px" href="#/study">去精听收藏生词 →</a></p>
      </section>`;
    return;
  }

  const today = todayISO();
  let selection = new Set();   // 已选 keyOf(row)
  // 会话态：{words, stage:1|2|3, idx(段1), mc:{idx,results}(段2), spell(段3)}
  let session = null;

  // ---- 页面骨架：常驻头卡（总词数 + 待复习徽标）+ 内容区 ----
  container.innerHTML = `
    <section class="card">
      <h2 class="card-title">📒 背词
        <span class="badge badge-purple">${rows.length} 词</span>
        <span class="badge badge-red" id="rcDueBadge" hidden>待复习 0</span>
      </h2>
      <p class="muted small">背生词本里收藏的词：轻松回顾 → 看英选义 → 拼写自检；拼写结果写入复习排程（SRS）</p>
    </section>
    <div id="rcBody"></div>`;

  const body = container.querySelector('#rcBody');
  const dueBadge = container.querySelector('#rcDueBadge');

  // ---- 通用渲染小件 ----

  function srsBadgeHtml(srs) {
    const label = srsLabel(srs, today);
    const cls = label === '新词' ? 'badge-teal' : label === '待复习' ? 'badge-red' : '';
    return `<span class="badge ${cls}">${esc(label)}</span>`;
  }

  /** 卡片头（照搬参考项目 qch 结构）：‹ 返回（回选词态）+ 标题 + 右侧附件。 */
  function stageHeadHtml(title, extraHtml = '') {
    return `<div class="qch">
      <button class="qch-back" data-act="back" type="button" aria-label="返回选词">‹</button>
      <h2 class="qch-title">${esc(title)}</h2>
      ${extraHtml}
    </div>`;
  }

  function wireBack(host) {
    const back = host.querySelector('[data-act="back"]');
    if (back) back.addEventListener('click', exitSession);
  }

  // ---- ① 选词态 ----

  function updateDueBadge() {
    const n = byDue(rows, today).length;
    dueBadge.hidden = n === 0;
    dueBadge.textContent = `待复习 ${n}`;
  }

  function renderPick() {
    session = null;
    updateDueBadge();
    const groups = groupByEpisode(rows);
    const flatIndex = new Map();   // row → 组装序号（组间按标题序，组内保持原顺序）
    groups.forEach((g) => g.rows.forEach((r) => flatIndex.set(r, flatIndex.size)));
    const flat = [...flatIndex.keys()];

    body.innerHTML = `
      <section class="card">
        <div class="row" style="margin-bottom:10px">
          <button class="btn btn-sm" id="rcPresetDue" type="button">今日到期</button>
          <button class="btn btn-sm" id="rcPresetAll" type="button">全部</button>
          <button class="btn btn-sm" id="rcPresetNone" type="button">全不选</button>
          <select id="rcEpSel" aria-label="按篇目全选">
            <option value="">按篇目全选…</option>
            ${groups.map((g) => `<option value="${esc(g.title)}">${esc(g.title)}（${g.rows.length} 词）</option>`).join('')}
          </select>
        </div>
        <div class="row-between">
          <span class="small muted">已选 <b id="rcSelCount">0</b> / ${flat.length} 词</span>
          <button class="btn btn-primary" id="rcStart" type="button" disabled>开始背诵 →</button>
        </div>
      </section>
      <div id="rcGroups" style="display:flex;flex-direction:column;gap:14px;margin-top:12px">
        ${groups.map((g, gi) => `
          <section>
            <label class="row rc-group-head">
              <input type="checkbox" class="rc-group-check" data-group="${gi}">
              <b>📁 ${esc(g.title)}</b>
              <span class="small muted">${g.rows.length} 词</span>
            </label>
            <div class="rc-group-rows">
              ${g.rows.map((r) => `
                <label class="card rc-pick-row" data-i="${flatIndex.get(r)}">
                  <input type="checkbox" class="rc-pick-check">
                  <span class="rc-pick-body">
                    <span class="row"><b style="font-size:15px">${esc(r.word)}</b>
                      ${r.pos ? `<span class="badge badge-yellow">${esc(posAbbr(r.pos))}</span>` : ''}
                      ${srsBadgeHtml(r.srs)}</span>
                    ${r.zh ? `<span class="rc-pick-zh">${esc(r.zh)}</span>` : ''}
                  </span>
                </label>`).join('')}
            </div>
          </section>`).join('')}
      </div>`;

    const selCount = body.querySelector('#rcSelCount');
    const startBtn = body.querySelector('#rcStart');

    /** 依据 selection 同步计数/按钮/复选框三态（不整页重渲，保住滚动位置）。 */
    function syncSelUi() {
      selCount.textContent = String(selection.size);
      startBtn.disabled = selection.size === 0;
      body.querySelectorAll('.rc-pick-row').forEach((el) => {
        const row = flat[Number(el.dataset.i)];
        const on = selection.has(keyOf(row));
        el.querySelector('.rc-pick-check').checked = on;
        el.classList.toggle('picked', on);
      });
      groups.forEach((g, gi) => {
        const head = body.querySelector(`.rc-group-check[data-group="${gi}"]`);
        if (!head) return;
        const keys = g.rows.map(keyOf);
        const n = keys.filter((k) => selection.has(k)).length;
        head.checked = n > 0 && n === keys.length;
        head.indeterminate = n > 0 && n < keys.length;
      });
    }

    body.querySelectorAll('.rc-pick-row').forEach((el) => {
      el.querySelector('.rc-pick-check').addEventListener('change', (e) => {
        const row = flat[Number(el.dataset.i)];
        if (e.target.checked) selection.add(keyOf(row));
        else selection.delete(keyOf(row));
        syncSelUi();
      });
    });

    body.querySelectorAll('.rc-group-check').forEach((head) => {
      head.addEventListener('change', () => {
        const g = groups[Number(head.dataset.group)];
        g.rows.map(keyOf).forEach((k) => (head.checked ? selection.add(k) : selection.delete(k)));
        syncSelUi();
      });
    });

    body.querySelector('#rcPresetDue').addEventListener('click', () => {
      selection = new Set(byDue(rows, today).map(keyOf));
      syncSelUi();
    });
    body.querySelector('#rcPresetAll').addEventListener('click', () => {
      selection = new Set(flat.map(keyOf));
      syncSelUi();
    });
    body.querySelector('#rcPresetNone').addEventListener('click', () => {
      selection = new Set();
      syncSelUi();
    });
    const epSel = body.querySelector('#rcEpSel');
    epSel.addEventListener('change', () => {
      const g = groups.find((x) => x.title === epSel.value);
      if (g) selection = new Set(g.rows.map(keyOf));
      epSel.value = '';
      syncSelUi();
    });

    startBtn.addEventListener('click', () => {
      const words = flat.filter((r) => selection.has(keyOf(r)));
      if (!words.length) return;
      session = { words, stage: 1, idx: 0, mc: null, spell: null };
      renderSession();
      window.scrollTo({ top: 0 });
    });

    syncSelUi();
  }

  // ---- ② 会话态（三段递进，可从任意段进入） ----

  function newSpellBatch(list, writeSrs) {
    return { list: list.slice(), idx: 0, results: list.map(() => null), writeSrs };
  }

  /** 段2 出题态懒初始化（首次进入才建结果槽，保留回切进度）。 */
  function ensureMc() {
    if (!session.mc) session.mc = { idx: 0, results: session.words.map(() => null) };
    return session.mc;
  }

  function enterMcStage() {
    ensureMc();
    session.stage = 2;
    renderSession();
    window.scrollTo({ top: 0 });
  }

  function enterSpellStage() {
    if (!session.spell) session.spell = newSpellBatch(session.words, true);
    session.stage = 3;
    renderSession();
    window.scrollTo({ top: 0 });
  }

  /** 结束页/再背错词共用：选义 + 拼写两类错词合并去重（按 keyOf）。 */
  function collectWrongWords() {
    const s = session;
    const seen = new Set();
    const out = [];
    const push = (w) => {
      if (!w) return;
      const k = keyOf(w);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(w);
    };
    if (s.mc) s.words.forEach((w, i) => { if (s.mc.results[i] && !s.mc.results[i].ok) push(w); });
    if (s.spell) s.spell.list.forEach((w, i) => { if (s.spell.results[i] && !s.spell.results[i].ok) push(w); });
    return out;
  }

  function rerunWrong() {
    const s = session;
    const sp = s.spell;
    if (!sp) return;
    // 首轮结束页：选义+拼写错词合并重跑；重跑后再错：只重跑本轮拼写错词。
    const wrong = sp.writeSrs ? collectWrongWords() : sp.list.filter((w, i) => sp.results[i] && !sp.results[i].ok);
    if (!wrong.length) return;
    s.spell = newSpellBatch(wrong, false);   // 错词重跑：不再写 SRS
    s.stage = 3;
    renderSession();
    window.scrollTo({ top: 0 });
  }

  function exitSession() {
    session = null;
    renderPick();   // 回选词态：待复习计数随本次 SRS 写入刷新
    window.scrollTo({ top: 0 });
  }

  function renderSession() {
    const s = session;
    if (s.stage === 2) ensureMc();
    if (s.stage === 3 && !s.spell) s.spell = newSpellBatch(s.words, true);

    const total = s.words.length;
    let prog;
    if (s.stage === 3 && s.spell) {
      prog = `${s.spell.results.filter(Boolean).length} / ${s.spell.list.length}`;
    } else if (s.stage === 2 && s.mc) {
      prog = `${Math.min(s.mc.idx + 1, total)} / ${total}`;
    } else {
      prog = `${Math.min(s.idx + 1, total)} / ${total}`;
    }

    body.innerHTML = `
      <section class="card">
        <div class="row-between">
          <span class="rc-progress">进度 <b>${prog}</b></span>
          <div class="rc-tabs">
            <button class="btn btn-sm rc-tab ${s.stage === 1 ? 'active' : ''}" data-stage="1" type="button">① 轻松回顾</button>
            <button class="btn btn-sm rc-tab ${s.stage === 2 ? 'active' : ''}" data-stage="2" type="button">② 看英选义</button>
            <button class="btn btn-sm rc-tab ${s.stage === 3 ? 'active' : ''}" data-stage="3" type="button">③ 拼写自检</button>
          </div>
          <button class="btn btn-sm btn-danger" id="rcExit" type="button">✕ 退出</button>
        </div>
      </section>
      <div id="rcStage"></div>`;

    body.querySelectorAll('.rc-tab').forEach((b) => {
      b.addEventListener('click', () => {
        const st = Number(b.dataset.stage);
        if (st === s.stage) return;
        s.stage = st;
        renderSession();
      });
    });
    body.querySelector('#rcExit').addEventListener('click', exitSession);

    const stageHost = body.querySelector('#rcStage');
    if (s.stage === 1) renderReview(stageHost);
    else if (s.stage === 2) renderMc(stageHost);
    else renderSpell(stageHost);
  }

  // ---- 段1 轻松回顾：全展示学习卡（照搬参考项目 cards.js buildReview + v76 卡） ----

  /**
   * 学习卡 HTML（段1 逐词与段2 详情页共用；opts.pg 传入时渲染右下页码）：
   * 大字单词 → 美/英标签+IPA+圆形🔊钮 → 分隔线 → 词性+释义（+英文释义）→
   * 分隔线 → 「例句」tag+英文（目标词高亮）+中文译文。
   */
  function reviewCardHtml(w, opts = {}) {
    const ipa = ipaOf(w);
    const zh = zhTextOf(w);
    const defs = [];
    if (zh) {
      defs.push(`<div class="rvw-def">${w.pos ? `<span class="pos">${esc(posAbbr(w.pos))}</span>` : ''}${esc(zh)}</div>`);
    }
    if (w.en) defs.push(`<div class="rvw-def rvw-def-en">${esc(w.en)}</div>`);
    const defsHtml = defs.length
      ? `<div class="rvw-defs">${defs.join('')}</div>`
      : '<p class="muted small" style="margin:0">这条收藏没有存释义。</p>';
    let exHtml = '';
    if (w.ex) {
      exHtml = `<div class="rvw-ex">
        <span class="rvw-ex-tag">例句</span>
        <div class="rvw-ex-body">
          <div class="rvw-ex-en"><span class="rvw-ex-txt">${highlightExample(w.ex, w.word, w.lemma)}</span></div>
          ${w.exz ? `<div class="rvw-ex-zh">${esc(w.exz)}</div>` : ''}
        </div>
      </div>`;
    }
    return `<div class="rvw-card">
      <div class="rvw-word">${esc(w.word)}</div>
      <div class="rvw-pron">
        ${ipa ? `<span class="rvw-accent">${w.us ? '美' : '英'}</span><span class="rvw-ipa">[${esc(ipa)}]</span>` : ''}
        <button class="rvw-say" data-act="say" title="朗读单词" type="button">${SVG_SAY}</button>
      </div>
      <div class="rvw-line"></div>
      ${defsHtml}
      ${exHtml ? `<div class="rvw-line"></div>${exHtml}` : ''}
      ${opts.pg ? `<div class="rvw-foot"><span class="rvw-pg">${esc(opts.pg)}</span></div>` : ''}
    </div>`;
  }

  function renderReview(host) {
    const s = session;
    const total = s.words.length;
    const w = s.words[s.idx];

    host.innerHTML = `
      ${stageHeadHtml('轻松回顾')}
      <div class="rvw">
        ${reviewCardHtml(w, { pg: `${s.idx + 1}/${total}` })}
        <div class="rvw-nav">
          <button class="rvw-navbtn" data-act="prev" type="button" ${s.idx <= 0 ? 'disabled' : ''}>‹</button>
          <button class="rvw-navbtn" data-act="next" type="button" ${s.idx >= total - 1 ? 'disabled' : ''}>›</button>
        </div>
      </div>
      <div class="row rc-stage-foot">
        <button class="btn btn-primary" data-act="go-mc" type="button">进入看英选义 →</button>
      </div>`;

    wireBack(host);
    const on = (act, fn) => {
      const b = host.querySelector(`[data-act="${act}"]`);
      if (b) b.addEventListener('click', fn);
    };
    on('say', () => speak(w.word, accentOf(w)));
    on('prev', () => { if (s.idx > 0) { s.idx -= 1; renderReview(host); } });
    on('next', () => { if (s.idx < total - 1) { s.idx += 1; renderReview(host); } });
    on('go-mc', enterMcStage);

    speak(w.word, accentOf(w));   // 进卡自动朗读单词
  }

  // ---- 段2 看英选义：四选一（照搬参考项目 mc.js en2zh 视频式交互） ----

  function renderMc(host) {
    const s = session;
    const mc = ensureMc();
    const total = s.words.length;

    // 本段已答完（如答完又从标签切回）：给去往下一段的入口
    if (mc.idx >= total) {
      host.innerHTML = `
        ${stageHeadHtml('看英选义')}
        <section class="card rc-mc-done">
          <p style="margin:0">本段 ${total} 词已答完。</p>
          <div class="mc-actions">
            <button class="mc-next" data-act="go-spell" type="button">进入拼写自检 →</button>
          </div>
        </section>`;
      wireBack(host);
      const go = host.querySelector('[data-act="go-spell"]');
      if (go) go.addEventListener('click', enterSpellStage);
      return;
    }

    const w = s.words[mc.idx];
    const isLast = mc.idx >= total - 1;
    // 干扰项池 = 生词本全量词（含本会话其他词），先洗牌再按序取（pickDistractors 确定性）
    const dis = pickDistractors(w, shuffle(rows), 3);
    const opts = shuffle([
      { zh: zhTextOf(w) || '（暂无释义）', fake: false, correct: true, word: w.word, row: w },
      ...dis.map((d) => ({ zh: d.zh, fake: d.fake, correct: false, word: d.row ? d.row.word : null, row: d.row })),
    ]);

    host.innerHTML = `
      ${stageHeadHtml('看英选义')}
      <div class="mc mc-video">
        <div class="mc-prompt">
          <div class="mc-kicker">选出正确的中文释义</div>
          <div class="mc-word">${esc(w.word)}</div>
          ${ipaOf(w) ? `<div class="mc-ipa">/${esc(ipaOf(w))}/</div>` : ''}
          <button class="mc-say" data-act="say" title="听发音" type="button">${SVG_SAY}</button>
        </div>
        <div class="mc-list">
          ${opts.map((o, k) => `<button class="mc-opt" data-k="${k}" type="button"><span class="mc-txt">${esc(o.zh)}</span></button>`).join('')}
        </div>
        <div class="mc-foot">
          <button class="mc-show" data-act="show" type="button">看答案</button>
        </div>
      </div>`;

    wireBack(host);
    const sayBtn = host.querySelector('[data-act="say"]');
    if (sayBtn) sayBtn.addEventListener('click', () => speak(w.word, accentOf(w)));

    let answered = false;
    const optBtns = () => host.querySelectorAll('.mc-opt');

    /** 答后补显选项英文单词（看英选义：中文选项上方补该词英文；假释义无词不补）。 */
    function addMeaning(btn, o) {
      if (!btn || !o || !o.word) return;
      const txt = btn.querySelector('.mc-txt');
      if (txt && !txt.querySelector('.mc-opt-word')) {
        txt.insertAdjacentHTML('afterbegin', `<span class="mc-opt-word">${esc(o.word)}</span>`);
      }
    }

    /** 答后详情页：轻松回顾卡样式展示该词完整信息 + 「下一词/进入拼写自检」钮。 */
    function showDetail() {
      host.innerHTML = `
        ${stageHeadHtml('看英选义')}
        ${reviewCardHtml(w)}
        <div class="mc-actions">
          <button class="mc-next" data-act="mc-next" type="button">${isLast ? '进入拼写自检 →' : '下一词'}</button>
        </div>`;
      wireBack(host);
      const dsay = host.querySelector('.rvw-say');
      if (dsay) dsay.addEventListener('click', () => speak(w.word, accentOf(w)));
      const next = host.querySelector('[data-act="mc-next"]');
      if (next) {
        next.addEventListener('click', () => {
          mc.idx += 1;
          if (mc.idx >= total) { enterSpellStage(); return; }   // 最后一词答完 → 段3
          renderMc(host);
        });
      }
      speak(w.word, accentOf(w));
    }

    function answer(k, byShow) {
      if (answered) return;
      answered = true;
      const list = optBtns();
      const o = opts[k];
      const rightIdx = opts.findIndex((x) => x.correct);
      const rightBtn = list[rightIdx];
      if (rightBtn) rightBtn.classList.add('right');
      list.forEach((b, i) => {
        b.disabled = true;
        if (i !== rightIdx) b.classList.add('dim');
      });
      addMeaning(rightBtn, opts[rightIdx]);

      // 选对：绿色反馈停留 1.5s 再进详情页
      if (!byShow && o && o.correct) {
        mc.results[mc.idx] = { ok: true };
        setTimeout(showDetail, 1500);
        return;
      }
      if (!byShow && o) {
        // 选错：错误项标红 + 补显它的英文 + 朗读该词
        const wrongBtn = list[k];
        if (wrongBtn) {
          wrongBtn.classList.remove('dim');
          wrongBtn.classList.add('wrong');
          addMeaning(wrongBtn, o);
        }
        mc.results[mc.idx] = { ok: false };
        if (o.word) speak(o.word, o.row ? accentOf(o.row) : undefined);
      } else {
        mc.results[mc.idx] = { ok: false };   // 看答案按未掌握计
      }
      const foot = host.querySelector('.mc-foot');
      if (foot) foot.innerHTML = '<button class="mc-next" data-act="continue" type="button">继续</button>';
      const cont = host.querySelector('[data-act="continue"]');
      if (cont) cont.addEventListener('click', showDetail);
    }

    optBtns().forEach((btn) => {
      btn.addEventListener('click', () => answer(Number(btn.dataset.k), false));
    });
    const showBtn = host.querySelector('[data-act="show"]');
    if (showBtn) showBtn.addEventListener('click', () => answer(opts.findIndex((x) => x.correct), true));

    // 看英选义自动读题（对齐参考项目 quizAutoWord 默认开），与 🔊 钮等效
    setTimeout(() => speak(w.word, accentOf(w)), 200);
  }

  // ---- 段3 拼写自检：全拼默写/填空拼写（照搬参考项目 spell.js） ----

  function renderSpell(host) {
    const s = session;
    const sp = s.spell;
    if (!sp) { enterSpellStage(); return; }
    if (sp.idx >= sp.list.length) { renderDone(host); return; }

    const w = sp.list[sp.idx];
    const word = String(w.word || '');
    const lower = word.toLowerCase();
    const letters = lower.split('');
    const isAlpha = (c) => /[a-z]/.test(c);
    const mode = loadSpellMode();

    const alphaIdx = [];
    letters.forEach((c, i) => { if (isAlpha(c)) alphaIdx.push(i); });

    /** 填空布题：挖 50% 字母 + 干扰字母块池（照搬 spell.js blankSetup）。 */
    function blankSetup() {
      const n = Math.max(1, Math.min(Math.max(1, alphaIdx.length - 1), Math.round(alphaIdx.length * 0.5)));
      const blanks = shuffle(alphaIdx).slice(0, n).sort((a, b) => a - b);
      const blankSet = new Set(blanks);
      const missing = blanks.map((i) => letters[i]);
      const dist = 'abcdefghijklmnopqrstuvwxyz'.split('').filter((c) => missing.indexOf(c) < 0);
      const tiles = missing.concat(shuffle(dist).slice(0, Math.min(3, dist.length)));
      return { blanks, blankSet, tiles: shuffle(tiles).map((ch) => ({ ch, used: false })), slots: blanks.map(() => null) };
    }

    let st = blankSetup();
    let typed = '';
    let answered = false;
    let shift = false;

    const modeLabel = (m) => (m === 'blank' ? '填空拼写' : '全拼默写');
    const zhLine = [w.pos ? posAbbr(w.pos) : '', zhTextOf(w) || '（这条收藏没有存中文释义）'].filter(Boolean).join(' ');
    const noteTail = `${ipaOf(w) ? `　<span class="sp-note-ipa">/${esc(ipaOf(w))}/</span>` : ''}${zhTextOf(w) ? `　${esc(zhTextOf(w))}` : ''}`;

    host.innerHTML = `
      ${stageHeadHtml('拼写自检', `
        <div class="sp-mode">
          <button class="sp-mode-btn" id="spModeBtn" type="button">
            ${modeLabel(mode)}
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
          </button>
          <div class="sp-mode-menu" id="spModeMenu" hidden>
            <button data-v="full"${mode === 'full' ? ' class="on"' : ''} type="button">全拼默写</button>
            <button data-v="blank"${mode === 'blank' ? ' class="on"' : ''} type="button">填空拼写</button>
          </div>
        </div>`)}
      <div class="sp-wrap">
        <p class="muted small sp-meta">第 ${sp.idx + 1} / ${sp.list.length} 题${sp.writeSrs ? '' : ' · <span class="badge badge-yellow">错词重背 · 不写复习排程</span>'}</p>
        <div class="sp-card">
          <div class="sp-def">
            <button class="sp-say" id="spSay" title="听发音" type="button">${SVG_SAY}</button>
            <span>${esc(zhLine)}</span>
          </div>
          <div class="sp-answer" id="spAnswer"></div>
          <button class="sp-show" id="spShow" type="button">看答案</button>
          <div class="sp-note" id="spNote"></div>
          <button class="sp-next" id="spNext" type="button" hidden>${sp.idx >= sp.list.length - 1 ? '查看结果 →' : '下一个 →'}</button>
        </div>
        <div class="sp-kb" id="spKb"></div>
        <div class="sp-pool" id="spPool"></div>
      </div>`;

    const answerEl = host.querySelector('#spAnswer');
    const noteEl = host.querySelector('#spNote');
    const nextBtn = host.querySelector('#spNext');
    const kbEl = host.querySelector('#spKb');
    const poolEl = host.querySelector('#spPool');
    const showBtn = host.querySelector('#spShow');

    const assembledBlank = () => letters.map((ch, i) => {
      if (!st.blankSet.has(i)) return word[i];
      return st.slots[st.blanks.indexOf(i)] || '';
    }).join('');

    function renderAnswer(state) {
      if (mode === 'full') {
        answerEl.innerHTML = `<div class="sp-typed${state ? ` ${state}` : ''}">${esc(typed)}</div><div class="sp-underline"></div>`;
      } else {
        answerEl.innerHTML = `<div class="sp-blanks">${letters.map((ch, i) => {
          if (!isAlpha(ch)) return `<span class="sp-ltr fix">${esc(ch)}</span>`;
          if (!st.blankSet.has(i)) return `<span class="sp-ltr fix">${esc(word[i])}</span>`;
          const k = st.blanks.indexOf(i);
          const v = st.slots[k];
          return `<span class="sp-ltr blank${v ? ' fill' : ''}${state === 'ok' ? ' ok' : state === 'bad' ? ' bad' : state === 'reveal' ? ' reveal' : ''}" data-k="${k}">${v ? esc(v) : '&nbsp;'}</span>`;
        }).join('')}</div>`;
      }
    }

    function renderKeyboard() {
      if (mode !== 'full') { kbEl.innerHTML = ''; kbEl.hidden = true; return; }
      kbEl.hidden = false;
      kbEl.innerHTML = SPELL_KEY_ROWS.map((row) => `<div class="sp-kb-row">${row.map((k) => {
        if (k === 'shift') return `<button class="sp-key wide${shift ? ' on' : ''}" data-k="shift" type="button">⇧</button>`;
        if (k === 'back') return '<button class="sp-key wide" data-k="back" type="button">⌫</button>';
        if (k === 'space') return '<button class="sp-key space" data-k="space" type="button">空格</button>';
        if (k === 'check') return '<button class="sp-key check" data-k="check" type="button">✓</button>';
        const label = /[a-z]/.test(k) && shift ? k.toUpperCase() : k;
        return `<button class="sp-key" data-k="${esc(k)}" type="button">${esc(label)}</button>`;
      }).join('')}</div>`).join('');
    }

    function renderPool() {
      if (mode !== 'blank') { poolEl.innerHTML = ''; poolEl.hidden = true; return; }
      poolEl.hidden = false;
      poolEl.innerHTML = st.tiles.map((t, k) => `<button class="sp-tile${t.used ? ' used' : ''}" data-k="${k}" type="button">${esc(t.ch)}</button>`).join('');
    }

    function render() {
      renderAnswer('');
      renderKeyboard();
      renderPool();
    }

    function showNext() { nextBtn.hidden = false; }

    function lockInput() {
      answered = true;
      showBtn.hidden = true;
      if (mode === 'full') kbEl.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      else poolEl.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    }

    /** 记分 + SRS（仅首轮 writeSrs 时逐词写排程并云端落库）。 */
    function record(ok) {
      sp.results[sp.idx] = { ok };
      if (sp.writeSrs) {
        const next = nextSrs(w.srs, ok, today);
        w.srs = next;   // 本地内存态同步（徽标/待复习计数即时正确）
        persistSrs(w, next);   // 云端落库（失败不抛错、不阻断）
      }
    }

    function advance() {
      sp.idx += 1;
      if (sp.idx >= sp.list.length) renderDone(host);
      else renderSpell(host);
    }

    function finishCheck() {
      if (answered) return;
      if (mode === 'full') {
        if (!typed) return;
        if (typed.length < word.length) return;
      } else if (st.slots.indexOf(null) !== -1) return;
      const guess = mode === 'full' ? typed : assembledBlank();
      answered = true;
      if (spellMatches(guess, word)) {
        // 答对：绿色 + 朗读单词 + 0.8s 自动下一词
        renderAnswer('ok');
        noteEl.innerHTML = '<span class="sp-ok">✓ 拼对啦！</span>';
        record(true);
        speak(word, accentOf(w));
        lockInput();
        setTimeout(advance, 800);
      } else {
        // 答错：红色 + 正确拼写 + 释义，手动「下一个 →」
        if (mode === 'full') typed = word;
        else st.slots = st.blanks.map((i) => letters[i]);
        renderAnswer('bad');
        noteEl.innerHTML = `<span class="sp-bad">✘ 拼错了</span>，正确拼写：<b>${esc(word)}</b>${noteTail}`;
        record(false);
        lockInput();
        showNext();
      }
    }

    function revealAnswer() {
      if (answered) return;
      answered = true;
      if (mode === 'full') typed = word;
      else st.slots = st.blanks.map((i) => letters[i]);
      renderAnswer('reveal');
      noteEl.innerHTML = `答案：<b>${esc(word)}</b>${noteTail}`;
      record(false);
      lockInput();
      showNext();
    }

    wireBack(host);
    host.querySelector('#spSay').addEventListener('click', () => speak(word, accentOf(w)));
    showBtn.addEventListener('click', revealAnswer);
    nextBtn.addEventListener('click', advance);

    // 模式切换：存偏好并整题重出（清掉已输入）
    const modeBtn = host.querySelector('#spModeBtn');
    const modeMenu = host.querySelector('#spModeMenu');
    modeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      modeMenu.hidden = !modeMenu.hidden;
    });
    modeMenu.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-v]');
      if (!b) return;
      saveSpellMode(b.dataset.v);
      renderSpell(host);
    });
    document.addEventListener('click', () => {
      const m = host.querySelector('#spModeMenu');
      if (m) m.hidden = true;
    }, { once: true });

    // 全拼屏幕键盘：shift 切大小写 / back 退格 / check 提交 / space 空格，
    // 输入长度封顶 word.length（照搬 spell.js 按键交互）
    kbEl.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-k]');
      if (!b || answered) return;
      const k = b.dataset.k;
      if (k === 'shift') { shift = !shift; renderKeyboard(); return; }
      if (k === 'back') { typed = typed.slice(0, -1); renderAnswer(''); return; }
      if (k === 'check') { finishCheck(); return; }
      if (k === 'space') { if (typed.length < word.length) typed += ' '; renderAnswer(''); return; }
      if (typed.length >= word.length) return;
      typed += shift ? k.toUpperCase() : k;
      shift = false;
      renderAnswer('');
      renderKeyboard();
    });

    // 填空字母块池：点击填入首个空位，填满自动判分
    poolEl.addEventListener('click', (e) => {
      const b = e.target.closest('.sp-tile');
      if (!b || answered || b.classList.contains('used')) return;
      const empty = st.slots.indexOf(null);
      if (empty === -1) return;
      st.tiles[Number(b.dataset.k)].used = true;
      st.slots[empty] = st.tiles[Number(b.dataset.k)].ch;
      renderAnswer('');
      renderPool();
      if (st.slots.indexOf(null) === -1) finishCheck();
    });

    // 填空：点已填字母格退回字母块
    answerEl.addEventListener('click', (e) => {
      if (answered || mode !== 'blank') return;
      const box = e.target.closest('.sp-ltr[data-k]');
      if (!box) return;
      const k = Number(box.dataset.k);
      if (st.slots[k] == null) return;
      const t = st.tiles.findIndex((x) => x.used && x.ch === st.slots[k]);
      if (t >= 0) st.tiles[t].used = false;
      st.slots[k] = null;
      renderAnswer('');
      renderPool();
    });

    render();
    setTimeout(() => speak(word, accentOf(w)), 250);   // 进题自动朗读（听音拼写）
  }

  // ---- 结束页：三段统计 + 错词列表（两类错误合并去重）+ 再背错词/完成 ----

  function renderDone(host) {
    const s = session;
    const sp = s.spell;
    const total = sp.list.length;
    const okCount = sp.results.filter((r) => r && r.ok).length;
    const primary = Boolean(sp.writeSrs);
    // 首轮：选义+拼写两类错词合并去重；重跑轮：只列本轮拼写错词
    const wrong = primary
      ? collectWrongWords()
      : sp.list.filter((w, i) => sp.results[i] && !sp.results[i].ok);

    let statsHtml;
    if (primary) {
      const mcRes = s.mc ? s.mc.results : [];
      const mcOk = mcRes.filter((r) => r && r.ok).length;
      const mcBad = mcRes.filter((r) => r && !r.ok).length;
      statsHtml = `回顾 <b>${s.words.length}</b> 词 · 选义对 <b>${mcOk}</b> 错 <b>${mcBad}</b> · 拼写对 <b>${okCount}</b> 错 <b>${total - okCount}</b>`;
    } else {
      statsHtml = `错词重背 <b>${total}</b> 词 · 拼写对 <b>${okCount}</b> 错 <b>${total - okCount}</b> <span class="muted small">（重背结果不写复习排程）</span>`;
    }

    host.innerHTML = `
      <section class="card">
        <h2 class="card-title">🎉 ${primary ? '本次背诵完成' : '错词重背完成'}</h2>
        <p class="rc-done-stats">${statsHtml}</p>
        ${wrong.length ? `
          <h3 class="card-title" style="margin-top:14px">❌ 错词（${wrong.length}）</h3>
          <div class="rc-done-list">
            ${wrong.map((w) => `
              <div class="rc-done-row">
                <div class="row"><b>${esc(w.word)}</b>${srsBadgeHtml(w.srs)}</div>
                <p class="small muted" style="margin:2px 0 0">${esc(w.zh || '')}</p>
              </div>`).join('')}
          </div>` : `<p class="banner banner-info" style="margin-top:12px">${primary ? '选义与拼写全对，太棒了！' : '这次全部拼写正确，太棒了！'}</p>`}
        <div class="row" style="margin-top:14px">
          ${wrong.length ? `<button class="btn btn-primary" id="rcRerun" type="button">再背错词（${wrong.length} 词）</button>` : ''}
          <button class="btn" id="rcFinish" type="button">完成，返回选词</button>
        </div>
      </section>`;

    const rerunBtn = host.querySelector('#rcRerun');
    if (rerunBtn) rerunBtn.addEventListener('click', rerunWrong);
    host.querySelector('#rcFinish').addEventListener('click', exitSession);
  }

  renderPick();

  // 切页清理：停语音合成
  setDestroy(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  });
}
