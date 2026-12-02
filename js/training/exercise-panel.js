// 通用练习面板（exercise-panel）：从 steps/practice.js 提取的可复用面板，
// 供训练第一步「听力理解」（steps/listening.js）使用。
// 职责：极简播放器（showTransport 时）+ 题目列表渲染 + 统一提交判分 + 完成回调。
// 题型（跨批数据契约）：
//   choice        options: string[]（单选互斥可改选）
//   short_answer  文本框，判分返回词级 ops/segmented/extras
//   bank_fill     options:{bank:[词...]}，词库 chips + 逐空输入；answer 为 JSON 数组字符串
//   table_fill    options:{rows:[{label}...]}，label + 逐空输入（表格行）；answer 同上
//   其他未知类型   按文本框兜底（判分走通用 expected 回显）
// bank_fill/table_fill 判分返回 {correct,expected,blanks:[{text,status,draft?}],score,extras?}，
// 逐空按状态渲染 chips（绿=对 / 橙=错附草稿 / 灰=漏写附正确词）。
// 逐题跳过：题号旁「跳过」按钮可切换/撤销（撤销恢复草稿不丢答案），跳过卡即时显示徽标；
// 提交门控 = 「已作答（未跳过）+已跳过」覆盖全部题（全跳过也能提交）；跳过题提交空答案、
// 不计正确数，提交后正常显示结果与答案并额外标「已跳过」；提交成功后锁定作答与跳过切换。
// 字号/主题：全站级控件（顶栏，见 global-ui.js + app.css html[data-theme] 组），本面板不再
// 渲染控件、也不再装载/恢复持久值；EX_THEMES 与遗留键名保留供 global-ui.js 复用，
// 字号档位纯函数（normalizeExSize/webSizeSteps/mobileSizeSteps/snapToStep）已收敛到
// global-ui.js（双套设备档位 + 吸附），本模块不再定义。
// 题干中文提示可用 opts.hideQuestionZh 隐藏（听力步隐藏）。
// 引擎（player/audio/range）由调用方注入；cleanup 摘 audio 监听 / onTick=null / range.stop，
// 题目区监听均挂在 host 内元素上随 host 卸载，无 document 级残留。

import { esc, fmtMs, toastErr, toast, PLAYBACK_RATES, snapToNearest } from '../util.js';
import { bindVoiceSelect } from '../tts.js';

const RATE_KEY = 'dl:training:rate';

// ---- 题组字号/主题遗留键（全局控件 global-ui.js 迁移用；面板本身不再读写持久值，
//      字号档位纯函数已收敛到 global-ui.js） ----
export const EX_SIZE_KEY = 'dl:training:exsize';
export const EX_THEME_KEY = 'dl:training:extheme';

/** 全站主题（html[data-theme]，6 套；色值组见 app.css）：paper=现状米白卡底+紫品牌；
 * 其余 5 组浅色主题。供 global-ui.js 顶栏控件复用。 */
export const EX_THEMES = [
  { id: 'paper', label: '宣纸·默认' },
  { id: 'rose', label: '豆沙·酒红' },
  { id: 'mist', label: '雾蓝·冷静' },
  { id: 'sand', label: '暖沙·奶茶' },
  { id: 'amethyst', label: '紫韵·优雅' },
  { id: 'ink', label: '墨绿·沉稳' },
];

/** 题干中文提示 span：英文题干存在时作灰色小字辅助（hideQuestionZh 可隐藏）；
 * 英文题干为空时中文升级为正式题干（黑色同字号，去外层全角括号），返回 null 表示无辅助提示。 */
export function questionZhHtml(ex, hideQuestionZh) {
  const zh = ex && ex.question_zh ? String(ex.question_zh).trim() : '';
  const en = ex && ex.question ? String(ex.question).trim() : '';
  if (!zh) return '';
  if (en && !hideQuestionZh) return `<span class="muted small">（${esc(zh)}）</span>`;
  return null;   // 英文缺失（中文升级为题干）或 hideQuestionZh：无辅助提示
}

/** 中文升级题干文本：去掉外层全角括号（（…）/ (…)），供英文题干缺失时使用。 */
export function zhAsStem(zh) {
  return String(zh || '').trim().replace(/^[（(]\s*/, '').replace(/\s*[）)]$/, '');
}

/** 各 step 的完成按钮默认文案；调用方可用 opts.doneLabel 覆盖。 */
const DEFAULT_DONE_LABELS = {
  listening: '完成听力理解，进入精听 →',
};
const FALLBACK_DONE_LABEL = '完成本步，继续 →';

/** 动态注入 practice.css 及点选填空补充样式（幂等；与 cloze/shadow/recall 共用同一 id，避免重复 link）。 */
export function ensurePanelCss() {
  if (!document.getElementById('tr-practice-css')) {
    const link = document.createElement('link');
    link.id = 'tr-practice-css';
    link.rel = 'stylesheet';
    link.href = new URL('./practice.css', import.meta.url).href;
    document.head.appendChild(link);
  }
  if (!document.getElementById('tr-ex-pick-css')) {
    const style = document.createElement('style');
    style.id = 'tr-ex-pick-css';
    style.textContent = [
      '.tr-ex-bank-chip.bank-pick { font-family: inherit; cursor: pointer; transition: transform .08s, opacity .12s, background .12s; }',
      '.tr-ex-bank-chip.bank-pick:hover:not(:disabled) { background: var(--brand); color: #fff; }',
      '.tr-ex-bank-chip.bank-pick:active:not(:disabled) { transform: translate(1px, 1px); box-shadow: 0 0 0 var(--ink); }',
      '.tr-ex-bank-chip.bank-pick.used { opacity: .45; text-decoration: line-through; box-shadow: none; }',
      '.tr-ex-bank-chip.bank-pick:disabled { opacity: .4; cursor: default; box-shadow: none; }',
      '.tr-ex-blank-input.filled { background: var(--brand-soft); border-color: var(--brand); color: var(--brand-text); cursor: pointer; }',
    ].join('\n');
    document.head.appendChild(style);
  }
}

// ---------------- 纯函数（供测试与渲染复用） ----------------

/** 文本题里的挖空占位数：连续 2 个及以上下划线算一空。 */
export function blankMarkerCount(text) {
  const src = String(text ?? '');
  if (!src) return 0;
  const matches = src.match(/_{2,}/g);
  return matches ? matches.length : 0;
}

/** bank_fill 词库（options.bank 安全取值）。 */
export function bankOf(ex) {
  const bank = ex && ex.options && Array.isArray(ex.options.bank) ? ex.options.bank : [];
  return bank.map((w) => String(w ?? ''));
}

/** table_fill 行配置（options.rows 安全取值，只保留 {label}）。 */
export function tableRowsOf(ex) {
  const rows = ex && ex.options && Array.isArray(ex.options.rows) ? ex.options.rows : [];
  return rows.map((r) => ({ label: String((r && r.label) ?? '') }));
}

/** 某题的空位数：table_fill = 行数；bank_fill = 题干占位数（缺失时回退词库长度）。 */
export function blankCountOf(ex) {
  if (!ex || typeof ex !== 'object') return 0;
  if (ex.type === 'table_fill') return tableRowsOf(ex).length;
  if (ex.type === 'bank_fill') {
    const n = blankMarkerCount(ex.question);
    return n > 0 ? n : bankOf(ex).length;
  }
  return 0;
}

/** 逐空作答 → 提交 answer（JSON 数组字符串，按空位顺序，去首尾空白）。 */
export function packBlankAnswer(parts) {
  const list = Array.isArray(parts) ? parts : [];
  return JSON.stringify(list.map((p) => String(p ?? '').trim()));
}

/** 词库点选比对归一（trim + 小写），点选与手动输入共用。 */
function normPickWord(w) {
  return String(w ?? '').trim().toLowerCase();
}

/**
 * bank_fill 词库点选/取消纯函数：
 * - cancel=true（已选词再点）：清除该词占用的最后一个空位；
 * - cancel=false（未选词点选）：填入当前第一个空位；全满时原样返回 action='full'。
 * 不修改入参 parts。
 */
export function pickBankWord(parts, n, word, cancel = false) {
  const size = Math.max(0, Number(n) || 0);
  const next = Array.from({ length: size }, (_, i) => String((Array.isArray(parts) ? parts[i] : '') ?? ''));
  const target = normPickWord(word);
  if (!size || !target) return { parts: next, changed: false, action: 'noop', index: -1 };
  if (cancel) {
    let idx = -1;
    for (let i = size - 1; i >= 0; i -= 1) {
      if (normPickWord(next[i]) === target) { idx = i; break; }
    }
    if (idx < 0) return { parts: next, changed: false, action: 'noop', index: -1 };
    next[idx] = '';
    return { parts: next, changed: true, action: 'removed', index: idx };
  }
  const emptyIdx = next.findIndex((p) => !p.trim());
  if (emptyIdx < 0) return { parts: next, changed: false, action: 'full', index: -1 };
  next[emptyIdx] = String(word ?? '').trim();
  return { parts: next, changed: true, action: 'filled', index: emptyIdx };
}

/** bank_fill 清空指定空位（不修改入参 parts）。 */
export function clearBlankAt(parts, n, bi) {
  const size = Math.max(0, Number(n) || 0);
  const next = Array.from({ length: size }, (_, i) => String((Array.isArray(parts) ? parts[i] : '') ?? ''));
  if (!Number.isInteger(bi) || bi < 0 || bi >= size || !next[bi].trim()) {
    return { parts: next, changed: false };
  }
  next[bi] = '';
  return { parts: next, changed: true };
}

/** 判分 expected 文本归一：数组逐空以 " / " 拼装，其余转字符串。 */
export function formatExpectedText(expected) {
  if (Array.isArray(expected)) {
    return expected.map((s) => String(s ?? '').trim()).filter(Boolean).join(' / ');
  }
  return String(expected ?? '').trim();
}

/** 单题草稿是否已作答：bank/table_fill 看逐空 parts 全非空；其余看 text 非空。 */
export function isAnswerFilled(ans) {
  if (!ans) return false;
  if (ans.parts) return ans.parts.length > 0 && ans.parts.every((p) => String(p).trim());
  return Boolean(String(ans.text).trim());
}

/** 单题草稿 → 提交 answer：parts 打包 JSON 数组字符串、text 取 trim，未填/空白 → ''
 * （未填也允许提交空答案，相当于直接看答案）。不修改入参。 */
export function draftToAnswer(ans) {
  return isAnswerFilled(ans)
    ? (ans.parts ? packBlankAnswer(ans.parts) : String(ans.text ?? '').trim())
    : '';
}

/** skipped 集合归一：Set/数组 → 仅含 exercises 内有效题 id 的 Set<number>。 */
export function normalizeSkipped(exercises, skipped) {
  const list = Array.isArray(exercises) ? exercises : [];
  const valid = new Set(list.map((ex) => Number(ex && ex.id)));
  const src = skipped instanceof Set ? skipped : Array.isArray(skipped) ? skipped : [];
  const out = new Set();
  src.forEach((v) => {
    const id = Number(v);
    if (valid.has(id)) out.add(id);
  });
  return out;
}

/** 单题覆盖分类：跳过优先于作答 → 'skipped' | 'answered' | 'uncovered'。 */
export function coverageOf(ex, answers, skipped) {
  const eid = Number(ex && ex.id);
  const skippedSet = skipped instanceof Set
    ? skipped
    : new Set((Array.isArray(skipped) ? skipped : []).map((v) => Number(v)));
  if (skippedSet.has(eid)) return 'skipped';
  const ans = answers && typeof answers.get === 'function' ? answers.get(eid) : undefined;
  return isAnswerFilled(ans) ? 'answered' : 'uncovered';
}

/** 全组覆盖统计 {total, answered, skipped, uncovered}；提交门控 = uncovered === 0（全跳过也可提交）。 */
export function coverageStats(exercises, answers, skipped) {
  const skippedSet = normalizeSkipped(exercises, skipped);
  const list = Array.isArray(exercises) ? exercises : [];
  let answered = 0;
  let skippedCount = 0;
  list.forEach((ex) => {
    const cov = coverageOf(ex, answers, skippedSet);
    if (cov === 'skipped') skippedCount += 1;
    else if (cov === 'answered') answered += 1;
  });
  return {
    total: list.length,
    answered,
    skipped: skippedCount,
    uncovered: list.length - answered - skippedCount,
  };
}

/** 提交载荷：跳过题强制空答案（跳过前草稿不参与），未跳过题按草稿打包；不修改入参。 */
export function buildSubmitPayloads(exercises, answers, skipped) {
  const skippedSet = normalizeSkipped(exercises, skipped);
  const list = Array.isArray(exercises) ? exercises : [];
  return list.map((ex) => {
    const eid = Number(ex && ex.id);
    if (skippedSet.has(eid)) return { ex, answer: '', skipped: true };
    const ans = answers && typeof answers.get === 'function' ? answers.get(eid) : undefined;
    return { ex, answer: draftToAnswer(ans), skipped: false };
  });
}

/** 提交结果统计：跳过题不计正确数；results 按题序对应 exercises。 */
export function outcomeStats(exercises, results, skipped) {
  const skippedSet = normalizeSkipped(exercises, skipped);
  const list = Array.isArray(exercises) ? exercises : [];
  const res = Array.isArray(results) ? results : [];
  let correct = 0;
  list.forEach((ex, i) => {
    if (skippedSet.has(Number(ex && ex.id))) return;
    if (res[i] && res[i].correct) correct += 1;
  });
  return { correct, total: list.length, skipped: skippedSet.size };
}

/** 完成回调载荷：count = 已处理数（answered+skipped，门控通过后应达 N），correct 不含跳过。 */
export function buildDonePayload(stepId, total, correct, answered, skipped) {
  return {
    stepId: String(stepId ?? 'listening'),
    count: Number(answered || 0) + Number(skipped || 0),
    total: Number(total || 0),
    correct: Number(correct || 0),
    answered: Number(answered || 0),
    skipped: Number(skipped || 0),
  };
}

/** choice 判分命中项下标：expected 可能是字母（'b'/'B.'）或选项原文，都对得上才算命中；-1 未命中。
 * 归一与后端 normalize_answer 对齐：trim + 小写 + 折叠空白 + 去常见中英标点。 */
export function choiceExpectedIndex(options, expected) {
  const opts = Array.isArray(options) ? options : [];
  const norm = (s) => String(s ?? '').trim().toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,!?;:'"()[\]。，！？；：“”‘’（）]/g, '');
  const exp = norm(expected);
  return opts.findIndex((opt, oi) =>
    norm(opt) === exp || String.fromCharCode(65 + oi).toLowerCase() === exp);
}

/** bank_fill/table_fill 逐空判分 chips：绿=写对 / 橙=写错附草稿 / 灰=漏写附正确词与草稿。 */
export function blankChipsHtml(blanks) {
  const list = Array.isArray(blanks) ? blanks : [];
  if (!list.length) return '';
  const chips = list.map((b, bi) => {
    const status = b && b.status === 'correct' ? 'ok'
      : b && b.status === 'wrong' ? 'wrong' : 'missing';
    const word = String((b && b.text) ?? '');
    const draft = String((b && b.draft) ?? '');
    let label;
    if (status === 'wrong') label = draft ? `${word} ≠ ${draft}` : word;
    else if (status === 'missing') label = draft ? `${word}（你写了：${draft}）` : word;
    else label = word;
    return `<span class="tr-ex-word ${status}" title="第 ${bi + 1} 空">${esc(label)}</span>`;
  });
  return `<div class="tr-ex-words">${chips.join('')}</div>`;
}

/** short_answer 词级判分：ops → 逐词状态 chips（wrong 附用户词）+ 多写词 + 服务端切分灰字。 */
export function shortAnswerResultHtml(res) {
  if (!res || typeof res !== 'object') return '';
  const ops = Array.isArray(res.ops) ? res.ops : [];
  const wordChips = ops.map((op) => {
    const status = op && op.status === 'correct' ? 'ok'
      : op && op.status === 'wrong' ? 'wrong' : 'missing';
    const word = String((op && op.word) ?? '');
    const draft = String((op && op.draft) ?? '');
    const label = status === 'wrong' && draft ? `${word} ≠ ${draft}` : word;
    return `<span class="tr-ex-word ${status}">${esc(label)}</span>`;
  });
  const extras = Array.isArray(res.extras) ? res.extras : [];
  const extraChips = extras.map((w) =>
    `<span class="tr-ex-word missing">多写：${esc(String(w ?? ''))}</span>`);
  const chips = wordChips.concat(extraChips);
  const seg = Array.isArray(res.segmented) && res.segmented.length
    ? `<div class="tr-ex-seg">服务端切分：${esc(res.segmented.map((w) => String(w ?? '')).join(' '))}</div>`
    : '';
  if (!chips.length && !seg) return '';
  return (chips.length ? `<div class="tr-ex-words">${chips.join('')}</div>` : '') + seg;
}

/**
 * 挂载练习面板。opts：
 *   player/audio/range  引擎三件套（与 training ctx 同名成员同形）
 *   api                 需提供 api.submitExercise(exerciseId, answer)
 *   questions           已按 mode 过滤的练习数组（缺省 []）
 *   showTransport       是否渲染极简播放器（默认 true；false 时不触碰 player/audio/range）
 *   stepId              完成回调里的 step 标识（默认 'listening'）
 *   onDone              完成按钮回调 ({stepId,count,total,correct,answered,skipped})；count=已处理数
 *   doneLabel           完成按钮文本（缺省按 stepId 取默认文案）
 *   emptyText           空题组提示文本
 *   onSubmitted         统一提交成功后回调 ({correct,total})（供听力步揭示文稿；形状不变）
 *   hideQuestionZh      隐藏题干中文提示 question_zh（默认 false；听力理解步传 true）
 * 返回 cleanup()。
 */
export function mountExercisePanel(host, opts = {}) {
  ensurePanelCss();

  const { player, audio, range, api } = opts;
  const stepId = typeof opts.stepId === 'string' && opts.stepId ? opts.stepId : 'listening';
  const hideQuestionZh = Boolean(opts.hideQuestionZh);   // 听力步隐藏题干中文提示
  const exercises = Array.isArray(opts.questions) ? opts.questions : [];
  const N = exercises.length;
  const exById = new Map(exercises.map((ex) => [Number(ex.id), ex]));
  // eid → choice/short_answer: { text, oi? }；bank_fill/table_fill: { parts: [string...] }
  const answers = new Map();
  // eid → 跳过集合（撤销仅从集合移除，草稿保留在 answers 里不丢）
  const skipped = new Set();
  // eid → 跳过时拉取的判分结果缓存（避免撤销后重复跳过再请求）与在途 Promise
  const skipVerdicts = new Map();
  const skipPending = new Map();
  let locked = false;          // 提交成功后锁定作答与跳过切换
  let submitting = false;
  let disposed = false;        // cleanup 后置 true，忽略在途异步回调
  let correctCount = 0;        // 提交成功后的答对数（跳过题不计入，完成回调里上报）

  const doneLabel = opts.doneLabel || DEFAULT_DONE_LABELS[stepId] || FALLBACK_DONE_LABEL;
  const emptyText = opts.emptyText || '本组暂无练习题。';

  /** 题目卡：题干 = 英文优先，英文缺失时中文升级为正式题干（黑色同字号）；英文题干的中文仍作灰色小字辅助。 */
  function renderCard(ex, i) {
    const qzh = questionZhHtml(ex, hideQuestionZh) || '';   // null（无辅助提示）→ 空串，防模板渲染出 "null"
    // 英文题干缺失 → 中文升级为正式题干（黑色同字号，去外层括号）；否则英文题干 + 灰色小字辅助
    const stemText = String(ex.question ?? '').trim() || zhAsStem(ex.question_zh);
    let body = '';
    if (ex.type === 'choice') {
      body = `<div class="tr-ex-opts">
          ${(ex.options || []).map((opt, oi) => `
            <button class="tr-ex-opt" type="button" data-eid="${Number(ex.id)}" data-oi="${oi}">
              <b>${String.fromCharCode(65 + oi)}.</b> ${esc(opt)}
            </button>`).join('')}
        </div>`;
    } else if (ex.type === 'bank_fill') {
      const n = blankCountOf(ex);
      body = `<div class="tr-ex-bank">
          ${bankOf(ex).map((w, wi) => `
            <button type="button" class="tr-ex-bank-chip bank-pick" data-eid="${Number(ex.id)}"
                    data-word="${esc(w)}" data-wi="${wi}" aria-pressed="false">${esc(w)}</button>`).join('')}
        </div>
        <div class="tr-ex-blanks">
          ${Array.from({ length: n }, (_, bi) => `
            <input type="text" class="tr-input tr-ex-blank-input" data-eid="${Number(ex.id)}"
                   data-bi="${bi}" placeholder="第 ${bi + 1} 空" autocomplete="off">`).join('')}
        </div>`;
    } else if (ex.type === 'table_fill') {
      body = `<div class="tr-ex-trows">
          ${tableRowsOf(ex).map((r, bi) => `
            <div class="tr-ex-trow">
              <span class="tr-ex-tlabel">${esc(r.label)}</span>
              <input type="text" class="tr-input tr-ex-blank-input" data-eid="${Number(ex.id)}"
                     data-bi="${bi}" placeholder="填写" autocomplete="off">
            </div>`).join('')}
        </div>`;
    } else {
      // short_answer 与未知类型：文本框兜底
      body = `<input type="text" class="tr-input tr-ex-input" data-eid="${Number(ex.id)}"
                placeholder="输入答案" autocomplete="off">`;
    }
    return `
      <div class="tr-row tr-ex-card" data-eid="${Number(ex.id)}">
        <div class="tr-row-head">
          <span class="tr-idx">${i + 1}</span>
          <button class="btn btn-sm tr-ex-skip" type="button" data-eid="${Number(ex.id)}">跳过</button>
          <span class="tr-ex-chip tr-ex-skip-badge" data-eid="${Number(ex.id)}"
                style="display:none">已跳过</span>
          <span class="tr-ex-q">${esc(stemText)}${qzh}</span>
        </div>
        ${body}
        <div class="tr-ex-verdict" hidden></div>
      </div>`;
  }

  const transportHint = opts.showTransport === false ? ''
    : (player && player.isTTS && player.isTTS()
      ? 'TTS 朗读 · 先听后答 · 提交前可改答案'
      : '先听后答 · 提交前可改答案');
  const transportHtml = opts.showTransport === false ? '' : `
      <div class="tr-transport">
        <button class="btn ctrl ctrl-main" data-role="play" type="button" title="播放/暂停（空格）">▶</button>
        <button class="btn ctrl" data-role="prev" type="button" title="上一句">⏮</button>
        <button class="btn ctrl" data-role="next" type="button" title="下一句">⏭</button>
        <button class="btn ctrl" data-role="back" type="button" title="后退 5 秒">−5s</button>
        <button class="btn ctrl" data-role="fwd" type="button" title="前进 5 秒">+5s</button>
        <div class="tr-transport-main">
          <input type="range" class="seek" data-role="seek" min="0" max="0" step="0.05" value="0"
                 aria-label="播放进度">
          <div class="row-between">
            <span class="timecode" data-role="time">0:00 / 0:00</span>
            <span class="small muted">${transportHint}</span>
          </div>
        </div>
        <select class="rate-sel" data-role="rate" title="倍速">
          ${PLAYBACK_RATES.map((r) => `<option value="${r}">${r}x</option>`).join('')}
        </select>
      </div>`;

  // 底部 foot 行（统一提交 + score + 完成按钮）；空题组也渲染完成按钮（不计成绩）。
  const emptyFootHtml = `
        <div class="row-between tr-step-foot tr-ex-foot">
          <span class="small muted">本组无题目，不计成绩</span>
          <button class="btn btn-primary" data-role="done" type="button">${esc(doneLabel)}</button>
        </div>`;
  const submitFootHtml = `
        <div class="row-between tr-step-foot tr-ex-foot">
          <button class="tr-ex-submit" data-role="submit" type="button" disabled>统一提交</button>
          <span class="small muted" data-role="score"></span>
          <button class="btn btn-primary" data-role="done" type="button">${esc(doneLabel)}</button>
        </div>`;

  host.innerHTML = `
    <div class="tr-ex">
      ${transportHtml}
      ${N === 0 ? `
        <div class="tr-empty">${esc(emptyText)}</div>${emptyFootHtml}` : `
        <div class="row-between tr-ex-head">
          <span class="tr-count" data-role="count">已答 0 / ${N}</span>
        </div>
        <div class="tr-list" data-role="list">
          ${exercises.map(renderCard).join('')}
        </div>${submitFootHtml}`}
    </div>
  `;

  const $ = (role) => host.querySelector(`[data-role="${role}"]`);
  const listEl = $('list');
  const countEl = $('count');
  const submitBtn = $('submit');
  const scoreEl = $('score');
  const doneBtn = $('done');

  // ---- 极简播放器（showTransport=false 时整节跳过，不触碰引擎）----
  let unbindTransport = null;
  if (opts.showTransport !== false && player && audio && range) {
    const playBtn = $('play');
    const prevBtn = $('prev');
    const nextBtn = $('next');
    const backBtn = $('back');
    const fwdBtn = $('fwd');
    const seek = $('seek');
    const timeEl = $('time');
    const rateSel = $('rate');
    let seeking = false;

    function syncTime(t) {
      const dur = player.durationMs();
      if (!seeking) {
        seek.max = dur > 0 ? String(dur / 1000) : '0';
        seek.value = String(Math.max(0, t || 0) / 1000);
      }
      timeEl.textContent = `${fmtMs(t)} / ${fmtMs(dur)}`;
    }

    function syncPlayBtn() {
      // isPaused：文件模式=audio.paused，TTS 模式=朗读暂停态（合成事件同步按钮）
      playBtn.textContent = player.isPaused() ? '▶' : '⏸';
    }

    /** 整篇播放（空格/▶ 同路）：先清区间点读，避免恢复播放被旧区间截停。 */
    function toggleWhole() {
      if (player.isPaused()) {
        range.stop();
        player.togglePlay();
      } else {
        player.togglePlay();
      }
    }

    const onPrev = () => { range.stop(); player.prevSentence(); };
    const onNext = () => { range.stop(); player.nextSentence(); };
    const onBack = () => { range.stop(); player.nudge(-5000); };
    const onFwd = () => { range.stop(); player.nudge(5000); };
    const onSeekInput = () => {
      seeking = true;
      timeEl.textContent = `${fmtMs((parseFloat(seek.value) || 0) * 1000)} / ${fmtMs(player.durationMs())}`;
    };
    const onSeekChange = () => {
      seeking = false;
      range.stop();
      player.seekMs((parseFloat(seek.value) || 0) * 1000);
      syncTime(player.nowMs());
    };
    const onRateChange = () => {
      const rate = parseFloat(rateSel.value) || 1;
      player.setRate(rate);
      try { localStorage.setItem(RATE_KEY, String(rate)); } catch { /* ignore */ }
      toast(`倍速 ${rate}x`);
    };

    playBtn.addEventListener('click', toggleWhole);
    prevBtn.addEventListener('click', onPrev);
    nextBtn.addEventListener('click', onNext);
    backBtn.addEventListener('click', onBack);
    fwdBtn.addEventListener('click', onFwd);
    seek.addEventListener('input', onSeekInput);
    seek.addEventListener('change', onSeekChange);

    let savedRate = 1;
    try {
      const parsed = parseFloat(localStorage.getItem(RATE_KEY));
      // 已存倍速不在统一档位（如旧档 0.5）→ 吸附到最近档（0.5→0.75）；非法/缺失回默认 1
      if (Number.isFinite(parsed)) savedRate = snapToNearest(parsed, PLAYBACK_RATES);
    } catch { /* localStorage 不可用时用默认倍速 */ }
    rateSel.value = String(savedRate);
    player.setRate(savedRate);
    rateSel.addEventListener('change', onRateChange);

    // TTS 模式：传输条音色下拉（文件模式保持 hidden）
    let unbindVoice = null;
    if (player.isTTS && player.isTTS()) {
      const voiceSel = $('voice');
      if (voiceSel) {
        voiceSel.hidden = false;
        unbindVoice = bindVoiceSelect(voiceSel);
      }
    }

    player.onTick = (t) => syncTime(t);

    const onAudioPlay = () => syncPlayBtn();
    const onAudioPause = () => syncPlayBtn();
    const onAudioEnded = () => syncPlayBtn();
    const onAudioMeta = () => syncTime(player.nowMs());
    audio.addEventListener('play', onAudioPlay);
    audio.addEventListener('pause', onAudioPause);
    audio.addEventListener('ended', onAudioEnded);
    audio.addEventListener('loadedmetadata', onAudioMeta);

    syncPlayBtn();
    syncTime(player.nowMs());

    unbindTransport = function unbindTransportNow() {
      playBtn.removeEventListener('click', toggleWhole);
      prevBtn.removeEventListener('click', onPrev);
      nextBtn.removeEventListener('click', onNext);
      backBtn.removeEventListener('click', onBack);
      fwdBtn.removeEventListener('click', onFwd);
      seek.removeEventListener('input', onSeekInput);
      seek.removeEventListener('change', onSeekChange);
      rateSel.removeEventListener('change', onRateChange);
      audio.removeEventListener('play', onAudioPlay);
      audio.removeEventListener('pause', onAudioPause);
      audio.removeEventListener('ended', onAudioEnded);
      audio.removeEventListener('loadedmetadata', onAudioMeta);
      if (unbindVoice) unbindVoice();
      player.onTick = null;
      range.stop();
    };
  }

  // ---- 作答与跳过（题目区为空时跳过本节）----
  /** 同步 bank_fill 卡片 UI：逐空输入框值与 .filled 样式 + 词库按钮 .used 状态。 */
  function syncBankFillUi(eid) {
    const ex = exById.get(eid);
    if (!ex || ex.type !== 'bank_fill' || !listEl) return;
    const cardEl = listEl.querySelector(`.tr-ex-card[data-eid="${eid}"]`);
    if (!cardEl) return;
    const n = blankCountOf(ex);
    const prev = answers.get(eid);
    const parts = prev && prev.parts ? prev.parts : Array.from({ length: n }, () => '');
    const usedCounts = new Map();
    cardEl.querySelectorAll('.tr-ex-blank-input').forEach((input) => {
      const bi = Number(input.dataset.bi);
      const val = String(parts[bi] ?? '');
      if (input.value !== val) input.value = val;
      const trimmed = val.trim();
      input.classList.toggle('filled', Boolean(trimmed));
      if (trimmed) {
        const key = normPickWord(trimmed);
        usedCounts.set(key, (usedCounts.get(key) || 0) + 1);
      }
    });
    cardEl.querySelectorAll('.bank-pick').forEach((btn) => {
      const key = normPickWord(btn.dataset.word);
      const rem = usedCounts.get(key) || 0;
      const used = rem > 0;
      if (used) usedCounts.set(key, rem - 1);
      btn.classList.toggle('used', used);
      btn.setAttribute('aria-pressed', used ? 'true' : 'false');
    });
  }

  /** 切换某卡跳过态的视觉：徽标显隐、按钮文案、该题输入冻结/恢复（草稿不动）。 */
  function setCardSkippedUi(eid, on) {
    const cardEl = listEl ? listEl.querySelector(`.tr-ex-card[data-eid="${eid}"]`) : null;
    if (!cardEl) return;
    const badge = cardEl.querySelector('.tr-ex-skip-badge');
    if (badge) badge.style.display = on ? '' : 'none';
    const btn = cardEl.querySelector('.tr-ex-skip');
    if (btn) btn.textContent = on ? '撤销跳过' : '跳过';
    cardEl.querySelectorAll('.tr-ex-opt, .tr-ex-input, .tr-ex-blank-input, .bank-pick')
      .forEach((el) => { el.disabled = on; });
  }

  /** 撤销跳过时清除判分回显并恢复作答态（choice 还原已选草稿，bank_fill 同步词库状态）。 */
  function clearVerdict(ex) {
    const eid = Number(ex.id);
    const cardEl = listEl ? listEl.querySelector(`.tr-ex-card[data-eid="${eid}"]`) : null;
    if (!cardEl) return;
    if (ex.type === 'choice') {
      const picked = answers.get(eid);
      cardEl.querySelectorAll('.tr-ex-opt').forEach((btn) => {
        const oi = Number(btn.dataset.oi);
        btn.classList.remove('correct', 'wrong');
        btn.classList.toggle('picked', Boolean(picked) && picked.oi === oi);
      });
    }
    const verdict = cardEl.querySelector('.tr-ex-verdict');
    if (verdict) {
      verdict.hidden = true;
      verdict.innerHTML = '';
    }
  }

  /** 跳过某题时显示正确答案（复用 showVerdict；真后端无题面 expected 故以空答案调 submitExercise 获取并缓存）。 */
  function revealSkippedAnswer(ex) {
    const eid = Number(ex.id);
    if (skipVerdicts.has(eid)) {
      const cached = skipVerdicts.get(eid);
      showVerdict(ex, false, formatExpectedText(cached.expected), cached, true);
      return;
    }
    if (api && typeof api.submitExercise === 'function') {
      const cardEl = listEl ? listEl.querySelector(`.tr-ex-card[data-eid="${eid}"]`) : null;
      const verdict = cardEl ? cardEl.querySelector('.tr-ex-verdict') : null;
      if (verdict) {
        verdict.hidden = false;
        verdict.innerHTML = '<span class="tr-ex-chip">已跳过</span><span class="small muted">正在获取正确答案…</span>';
      }
      let req = skipPending.get(eid);
      if (!req) {
        req = Promise.resolve(api.submitExercise(eid, '')).finally(() => { skipPending.delete(eid); });
        skipPending.set(eid, req);
      }
      req.then((res) => {
        const data = res || {};
        skipVerdicts.set(eid, data);
        if (disposed || locked || !skipped.has(eid)) return;
        showVerdict(ex, false, formatExpectedText(data.expected), data, true);
      }).catch((err) => {
        if (disposed || locked || !skipped.has(eid)) return;
        const localExp = formatExpectedText(ex.expected);
        if (localExp) {
          showVerdict(ex, false, localExp, null, true);
        } else {
          if (verdict) {
            verdict.hidden = false;
            verdict.innerHTML = '<span class="tr-ex-chip">已跳过</span>';
          }
          toastErr(err);
        }
      });
      return;
    }
    const localExp = formatExpectedText(ex.expected);
    if (localExp) {
      showVerdict(ex, false, localExp, null, true);
    }
  }

  /** 切换/撤销跳过：跳过即时显示正确答案；撤销清除答案回显、恢复作答态且保留草稿。 */
  function toggleSkip(eid) {
    if (locked || submitting) return;
    const ex = exById.get(eid);
    if (!ex) return;
    if (skipped.has(eid)) {
      skipped.delete(eid);
      clearVerdict(ex);
      setCardSkippedUi(eid, false);
      if (ex.type === 'bank_fill') syncBankFillUi(eid);
    } else {
      skipped.add(eid);
      setCardSkippedUi(eid, true);
      revealSkippedAnswer(ex);
    }
    updateAnswered();
  }

  function updateAnswered() {
    if (!countEl) return;
    const stats = coverageStats(exercises, answers, skipped);
    countEl.textContent = `已答 ${stats.answered} / ${N} · 跳过 ${stats.skipped}`;
    if (!locked && !submitting && submitBtn) {
      submitBtn.disabled = stats.uncovered > 0;   // 门控：已答（未跳过）+已跳过 覆盖全部题
    }
  }

  // bank_fill 空白框支持手动打字：仅在点击「未聚焦的已填空」时取消填入，聚焦中点框内移光标不误清
  const onListMouseDown = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !target.classList.contains('tr-ex-blank-input')) return;
    if (document.activeElement === target) target.dataset.keepFocus = '1';
    else delete target.dataset.keepFocus;
  };

  const onListClick = (event) => {
    if (locked || submitting) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const skipBtn = target.closest('.tr-ex-skip');
    if (skipBtn) {
      toggleSkip(Number(skipBtn.dataset.eid));
      return;
    }
    // bank_fill 词库点选：未用词填入第一个空位；已用词再点取消填入
    const pickBtn = target.closest('.bank-pick');
    if (pickBtn) {
      const eid = Number(pickBtn.dataset.eid);
      const ex = exById.get(eid);
      if (!ex || ex.type !== 'bank_fill' || skipped.has(eid)) return;
      const n = blankCountOf(ex);
      if (n <= 0) return;
      const prev = answers.get(eid);
      const isUsed = pickBtn.classList.contains('used');
      const res = pickBankWord(prev && prev.parts, n, pickBtn.dataset.word ?? '', isUsed);
      if (res.changed) {
        answers.set(eid, { parts: res.parts });
        syncBankFillUi(eid);
        updateAnswered();
      } else if (res.action === 'full') {
        toast('空位已填满，点击已填空位或已选词可取消');
      }
      return;
    }
    // bank_fill 已填的空：点击取消填入（空框点击仍正常聚焦供手动打字）
    const blankInput = target.closest('.tr-ex-blank-input');
    if (blankInput) {
      const keepFocus = blankInput.dataset.keepFocus === '1';
      delete blankInput.dataset.keepFocus;
      if (keepFocus) return;
      const eid = Number(blankInput.dataset.eid);
      const ex = exById.get(eid);
      if (!ex || ex.type !== 'bank_fill' || skipped.has(eid)) return;
      const n = blankCountOf(ex);
      const bi = Number(blankInput.dataset.bi);
      const prev = answers.get(eid);
      const res = clearBlankAt(prev && prev.parts, n, bi);
      if (res.changed) {
        answers.set(eid, { parts: res.parts });
        syncBankFillUi(eid);
        updateAnswered();
        blankInput.blur();
      }
      return;
    }
    const optBtn = target.closest('.tr-ex-opt');
    if (!optBtn) return;
    const eid = Number(optBtn.dataset.eid);
    const ex = exById.get(eid);
    if (!ex || ex.type !== 'choice') return;
    if (skipped.has(eid)) return;   // 跳过卡不接受作答（撤销后草稿原样恢复）
    const oi = Number(optBtn.dataset.oi);
    const text = String((ex.options || [])[oi] ?? '');
    if (!text) return;
    // 单选互斥：先清同题选中，再高亮当前项（可改选）
    listEl.querySelectorAll(`.tr-ex-opt[data-eid="${eid}"]`)
      .forEach((btn) => btn.classList.remove('picked'));
    optBtn.classList.add('picked');
    answers.set(eid, { text, oi });
    updateAnswered();
  };

  const onListInput = (event) => {
    if (locked || submitting) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const eid = Number(target.dataset.eid);
    const ex = exById.get(eid);
    if (!ex) return;
    if (skipped.has(eid)) return;   // 跳过卡输入冻结（草稿保留，撤销即恢复）
    if (target.classList.contains('tr-ex-input')) {
      // short_answer / 未知类型：整题一个文本框
      const text = target.value;
      if (text.trim()) answers.set(eid, { text });
      else answers.delete(eid);
    } else if (target.classList.contains('tr-ex-blank-input')) {
      // bank_fill/table_fill：逐空输入，按空位序收集（兼容手动输入，bank_fill 同步词库已用态）
      const n = blankCountOf(ex);
      if (n <= 0) return;
      const prev = answers.get(eid);
      const parts = prev && prev.parts ? prev.parts.slice() : Array.from({ length: n }, () => '');
      const bi = Number(target.dataset.bi);
      if (!Number.isInteger(bi) || bi < 0 || bi >= n) return;
      parts[bi] = target.value;
      answers.set(eid, { parts });
      if (ex.type === 'bank_fill') syncBankFillUi(eid);
    } else {
      return;
    }
    updateAnswered();
  };

  if (N > 0 && listEl) {
    listEl.addEventListener('mousedown', onListMouseDown);
    listEl.addEventListener('click', onListClick);
    listEl.addEventListener('input', onListInput);
    if (submitBtn) submitBtn.addEventListener('click', submitAll);
  }

  /**
   * 逐题回显判分结果并锁定该题输入。
   * wasSkipped：跳过题提交的是空答案——choice 只高亮正确项（不把跳过前选择当错误），
   * 结果与答案（正确答案 / 词级 / 逐空 chips）正常显示，摘要额外标「已跳过」。
   */
  function showVerdict(ex, ok, expected, res, wasSkipped) {
    const cardEl = listEl.querySelector(`.tr-ex-card[data-eid="${Number(ex.id)}"]`);
    if (!cardEl) return;
    let resultHtml = '';
    if (ex.type === 'choice') {
      // 跳过题不读草稿：picked 视为未选，只高亮正确项
      const picked = wasSkipped ? null : answers.get(Number(ex.id));
      const expectedOi = choiceExpectedIndex(ex.options, expected);
      cardEl.querySelectorAll('.tr-ex-opt').forEach((btn) => {
        btn.disabled = true;
        const oi = Number(btn.dataset.oi);
        btn.classList.toggle('correct', oi === expectedOi);
        btn.classList.toggle('wrong', Boolean(picked) && picked.oi === oi && !ok);
        btn.classList.toggle('picked', Boolean(picked) && picked.oi === oi);
      });
    } else if (ex.type === 'bank_fill' || ex.type === 'table_fill') {
      cardEl.querySelectorAll('.tr-ex-blank-input, .bank-pick').forEach((el) => { el.disabled = true; });
      // 契约：判分返回 blanks 逐空状态；缺失时（旧后端）回退 expected 文本行
      resultHtml = res && Array.isArray(res.blanks) && res.blanks.length
        ? blankChipsHtml(res.blanks)
        : '';
    } else {
      const input = cardEl.querySelector('.tr-ex-input');
      if (input) input.disabled = true;
      if (ex.type === 'short_answer') resultHtml = shortAnswerResultHtml(res);
    }
    const verdict = cardEl.querySelector('.tr-ex-verdict');
    if (verdict) {
      verdict.hidden = false;
      const expectedHtml = expected
        ? `<span class="tr-ex-expected">正确答案：<b>${esc(expected)}</b></span>`
        : '';
      const summaryHtml = wasSkipped
        ? `<span class="tr-ex-chip">已跳过</span>${expectedHtml}`
        : ok
          ? '<span class="tr-ex-chip ok">✔ 正确</span>'
          : `<span class="tr-ex-chip wrong">✘ 不对</span><span class="tr-ex-expected">正确答案：<b>${esc(expected)}</b></span>`;
      verdict.innerHTML = summaryHtml + resultHtml;
    }
  }

  /**
   * 统一提交：全部题目逐题调 api.submitExercise；全部成功才锁定出分，失败保持可改可重试。
   * 门控 = 「已作答（未跳过）+已跳过」覆盖全部题（全跳过也能提交）；
   * 跳过题强制提交空答案、不计正确数；成功后锁定作答与跳过切换。
   */
  async function submitAll() {
    if (locked || submitting || N === 0) return;
    const stats = coverageStats(exercises, answers, skipped);
    if (stats.uncovered > 0) return;
    const payload = buildSubmitPayloads(exercises, answers, skipped);
    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '判分中…';
    try {
      const results = await Promise.all(payload.map((p) => api.submitExercise(p.ex.id, p.answer)));
      locked = true;
      const outcome = outcomeStats(exercises, results, skipped);
      correctCount = outcome.correct;
      exercises.forEach((ex, i) => {
        const res = results[i] || {};
        showVerdict(ex, Boolean(res.correct), formatExpectedText(res.expected), res,
          Boolean(payload[i] && payload[i].skipped));
      });
      // 锁定跳过切换（作答已在 showVerdict 里逐题禁用）
      listEl.querySelectorAll('.tr-ex-skip').forEach((btn) => { btn.disabled = true; });
      scoreEl.textContent = outcome.skipped > 0
        ? `答对 ${correctCount} / ${N} · 跳过 ${outcome.skipped}`
        : `答对 ${correctCount} / ${N}`;
      toast(`提交完成：答对 ${correctCount}/${N}`);
      if (typeof opts.onSubmitted === 'function') {
        try { opts.onSubmitted({ correct: correctCount, total: N }); } catch (err) { console.error(err); }
      }
    } catch (err) {
      toastErr(err);   // 保持可编辑，可重试；skipped 集合未动，跳过态原样保留
    } finally {
      submitting = false;
      if (locked) {
        submitBtn.hidden = true;   // 已提交：结果在题目区展示，foot 行右侧完成按钮接管
      } else {
        submitBtn.textContent = '统一提交';   // 失败可重试
        submitBtn.disabled = coverageStats(exercises, answers, skipped).uncovered > 0;
      }
    }
  }

  /** 完成回调载荷（空题组传 0 分）：count=已处理数（应达 N），correct 不含跳过。 */
  function donePayload() {
    const stats = coverageStats(exercises, answers, skipped);
    return buildDonePayload(stepId, stats.total, correctCount, stats.answered, stats.skipped);
  }

  if (doneBtn) {
    doneBtn.addEventListener('click', () => {
      if (typeof opts.onDone === 'function') opts.onDone(donePayload());
    });
  }

  if (N > 0) updateAnswered();

  return function cleanup() {
    disposed = true;
    if (unbindTransport) {
      unbindTransport();   // 摘 audio 监听 + onTick=null + range.stop
      unbindTransport = null;
    }
    // 题目区监听均挂在 host 内元素上，随 host.innerHTML 清空一并销毁；无 document 级残留
  };
}
