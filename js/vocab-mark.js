// 已收藏生词标记：纯函数模块（node --test 可直接跑，无 DOM 依赖）。
// 三个入口：
// - buildVocabIndex(rows)：生词本行 → 小写词集合（word + lemma）；
// - expandForms(word)：词形还原候选链（-s/-es/-ies/-ed/-ing/-er/-est、
//   双写辅音回退 running→run、-r 回退 influencer→influence、's 所有格），
//   多步闭包（限深 3），供「收藏 influence 时正文 influencers 也命中」；
// - buildVocabMatcher(rows)：index + expandForms 组成 matches(token)；
// - markVocabHtml(en, matcher)：整段英文 → 命中词包 <span class="vocab-mark">。
// span 只改下划线样式、不改文本内容/布局，dict.js 的 caretRangeFromPoint
// 点词查词依赖文本节点与 getClientRects，包裹后不受影响。
// ensureVocabMarkCss()：浏览器端幂等注入 vocab-mark.css（node 下是 no-op）。

import { esc } from './util.js';

/** 与 follow.js / dict.js 一致的词边界：字母词，内部可含撇号（含弯撇号）与连字符。 */
const WORD_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

/** 双写尾辅音（runn/stopp/bigg）：元音对（如 ee）不算，ss/ll 这类按普通候选处理。 */
const DOUBLED_TAIL_RE = /([b-df-hj-np-tv-z])\1$/;
/** CVC+ed/ing（stop→stopped→stopping）：切掉后缀再回退一个辅音。 */
const CVC_ED_RE = /[^aeiou][aeiou][^aeiou]ed$/;

/** 小写 + 弯撇号归一为直撇号；不去内部字符（短语行原样收录，不会误命中单词 token）。 */
function normWord(word) {
  return String(word ?? '').toLowerCase().replace(/’/g, "'").trim();
}

/**
 * 词形还原单步规则：输入小写词，输出再剥一层后缀的候选（≥2 字符，去重）。
 * 只做常规后缀还原，不做不规则变形表（went→go 这类靠生词本的 lemma 列兜底）。
 */
function stepForms(w) {
  const out = [];
  const add = (s) => { if (s && s.length >= 2 && !out.includes(s)) out.push(s); };
  const n = w.length;
  if (n < 3) return out;
  if (w.endsWith("'s")) add(w.slice(0, -2));            // influence's → influence
  if (w.endsWith("s'")) add(w.slice(0, -2));             // influences' → influencer…
  if (n >= 4 && w.endsWith('ies')) add(`${w.slice(0, -3)}y`);   // studies → study
  if (n >= 4 && w.endsWith('ied')) add(`${w.slice(0, -3)}y`);   // carried → carry
  if (n >= 4 && w.endsWith('es')) {                      // goes → go / goes → goe
    add(w.slice(0, -2));
    add(w.slice(0, -1));
  }
  if (w.endsWith('s') && !w.endsWith('ss')) add(w.slice(0, -1));  // blends → blend
  if (n >= 4 && w.endsWith('ed')) {
    add(w.slice(0, -2));                                 // worked → work
    add(w.slice(0, -1));                                 // hoped → hope
    if (CVC_ED_RE.test(w)) add(w.slice(0, -3));          // stopped → stop（双写辅音）
  }
  if (n >= 5 && w.endsWith('ing')) {
    const base = w.slice(0, -3);
    add(base);                                           // working → work
    add(`${base}e`);                                     // hoping → hope
    if (DOUBLED_TAIL_RE.test(base)) add(w.slice(0, -4)); // running → run（双写辅音）
  }
  if (n >= 5 && w.endsWith('est')) {                     // largest → large / biggest → bigg
    add(w.slice(0, -3));
    add(w.slice(0, -2));
  }
  if (n >= 5 && w.endsWith('er')) add(w.slice(0, -2));   // bigger → bigg
  if (n >= 4 && w.endsWith('r') && w[n - 2] === 'e') add(w.slice(0, -1)); // influencer → influence
  if (n >= 4 && DOUBLED_TAIL_RE.test(w)) add(w.slice(0, -1)); // bigg → big
  return out;
}

/**
 * 词形还原候选链：本词 + 最多 3 步后缀还原的闭包（去重）。
 * 例：influencers → influencer → influence；bigger → bigg → big。
 */
export function expandForms(word) {
  const start = normWord(word);
  if (!start) return [];
  const out = new Set([start]);
  let frontier = [start];
  for (let round = 0; round < 3 && frontier.length; round += 1) {
    const next = [];
    for (const w of frontier) {
      for (const cand of stepForms(w)) {
        if (!out.has(cand)) {
          out.add(cand);
          next.push(cand);
        }
      }
    }
    frontier = next;
  }
  return [...out];
}

/** 生词本行 → 小写词索引（word 与非空 lemma 都收录，自动去重）。 */
export function buildVocabIndex(rows) {
  const set = new Set();
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    if (!row) continue;
    for (const key of [row.word, row.lemma]) {
      const w = normWord(key);
      if (w) set.add(w);
    }
  }
  return set;
}

/**
 * 组合匹配器：matches(token) = token（小写归一后）在索引，
 * 或其 expandForms 候选任一在索引。带结果缓存，整篇正文标记只算一次/词。
 */
export function buildVocabMatcher(rows) {
  const index = buildVocabIndex(rows);
  const cache = new Map();
  return {
    index,
    matches(token) {
      const w = normWord(token);
      if (!w || !/[a-z]/.test(w)) return false;
      if (index.has(w)) return true;
      let hit = cache.get(w);
      if (hit === undefined) {
        hit = expandForms(w).some((cand) => index.has(cand));
        cache.set(w, hit);
      }
      return Boolean(hit);
    },
  };
}

/**
 * 整段英文 → HTML：先整体思路上的 esc（按段转义），命中词包
 * <span class="vocab-mark" title="已收藏">…</span>（span 内是连续文本节点，
 * 原大小写保留，不影响 caretRangeFromPoint 查词与点句播放）。
 * matcher 为空时退化为纯转义输出，调用方可安全直传。
 */
export function markVocabHtml(enText, matcher) {
  const text = String(enText ?? '');
  if (!matcher || typeof matcher.matches !== 'function') return esc(text);
  if (!text) return '';
  let out = '';
  let last = 0;
  WORD_RE.lastIndex = 0;
  let m = WORD_RE.exec(text);
  while (m) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    const token = m[0];
    // 单字母词不标（与 dict.js extractWord 的 ≥2 约定一致）
    out += token.length >= 2 && matcher.matches(token)
      ? `<span class="vocab-mark" title="已收藏">${esc(token)}</span>`
      : esc(token);
    last = m.index + token.length;
    m = WORD_RE.exec(text);
  }
  if (last < text.length) out += esc(text.slice(last));
  return out;
}

/** vocab-mark.css 幂等注入（跟随 dict.js ensureDictCss 的模式）；node 测试环境 no-op。 */
let cssLinked = false;
export function ensureVocabMarkCss() {
  if (cssLinked || typeof document === 'undefined') return;
  cssLinked = true;
  if (document.querySelector('link[data-vocab-mark-css]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('../css/vocab-mark.css', import.meta.url).href;
  link.dataset.vocabMarkCss = '1';
  document.head.appendChild(link);
}
