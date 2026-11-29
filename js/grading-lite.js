// grading-lite：学生端（静态包模式）纯函数判分层，无后端时的 JS 移植。
// 移植源与验收标准（行为逐条对齐，函数名对应关系见各注释）：
//   backend/app/services/keywords.py  segment_draft / align_tokens / normalize_word / tokenize / STOPWORDS
//   backend/app/services/grading.py   _grade_short_answer / _grade_fill_blanks / _norm_blank / _parse_blank_list
//   backend/app/utils.py              normalize_answer
// 消费方契约（形状必须与后端响应同构）：
//   training/exercise-panel.js  submitExercise 响应：choice 用 {correct,expected}；
//     short_answer 用 {correct,expected,ops,segmented,extras,score}；bank_fill/table_fill 用 blanks/score
//   training/steps/cloze.js parseGrading：{score, segmented|segmented_draft, ops|keywords, extras}
// 运行环境无 Python，规则与本文件注释中的后端口径一一对应；测试搬自 backend/tests。

// ---- tokenize / 归一（keywords.py 口径） ----

// keywords.py _WORD_RE：字母开头的词，撇号缩写整体保留、原样大小写。
const WORD_RE = /[A-Za-z][A-Za-z']*/g;

/** keywords.py tokenize：按挖空口径切词（保留原始大小写与撇号缩写）。 */
export function tokenize(text) {
  return String(text ?? '').match(WORD_RE) || [];
}

// Python str.isalnum 的近似（字母或数字，含 Unicode）；ASCII 输入下与后端完全一致。
function isAlnumCh(ch) {
  return /[\p{L}\p{N}]/u.test(ch);
}

/** keywords.py normalize_word：判分口径——小写、去标点、去撇号，仅保留字母数字。
 *（its == it's、BROWN! == brown；health-conscious → healthconscious）。 */
export function normalizeToken(word) {
  let out = '';
  for (const ch of String(word ?? '').toLowerCase()) {
    if (isAlnumCh(ch)) out += ch;
  }
  return out;
}

/** utils.py normalize_answer：choice 比对口径——trim + 小写 + 折叠空白 + 去常见中英标点，
 * 'a.'-'d.' 去尾点。仅供 choice 分支在无 options 时兜底（正常路径走 choiceExpectedIndex）。 */
export function normalizeAnswer(text) {
  let s = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/[.,!?;:'"()[\]。，！？；：“”‘’（）]/g, '');
  if (s === 'a.' || s === 'b.' || s === 'c.' || s === 'd.') s = s.slice(0, -1);
  return s;
}

/** grading.py _norm_blank：填空归一——小写、非字母数字字符替换为空格（撇号/连字符均剥掉）、
 * 空白折叠。短语整体比对：'Looks the part.' 与 'looks the part' 归一相等。 */
export function normalizeBlank(text) {
  const low = String(text ?? '').toLowerCase();
  let masked = '';
  for (const ch of low) masked += (isAlnumCh(ch) || /\s/u.test(ch)) ? ch : ' ';
  return masked.trim().split(/\s+/).join(' ');
}

// keywords.py STOPWORDS（通用功能词/停用词表，小写、不含撇号形式；只增不改序）。
export const STOPWORDS = new Set((
  'a an the and or but if then else when while of to in on at by for with from ' +
  'as is are was were be been being am do does did doing done have has had having ' +
  'will would shall should can could may might must not no nor so than too very ' +
  'just also only own same such that this these those there here it its itself ' +
  'he him his she her hers they them their theirs we us our ours you your yours ' +
  'i me my mine what which who whom whose why how all any both each few more most ' +
  'other some none one two three once twice up down out off over under about into ' +
  'through during before after above below between again further because until ' +
  'unless whether either neither ever never always often still yet upon among ' +
  'across around behind beyond plus per via'
).split(' '));

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

// ---- 无空格 DP 分词（keywords.py segment_draft 全量移植） ----

/** keywords.py _compact_draft：draft 压成小写字母数字串，附每个字符在原文中的下标。 */
function compactDraft(draft) {
  const chars = [];
  const idxMap = [];
  const src = String(draft ?? '');
  for (let pos = 0; pos < src.length; pos += 1) {
    const low = src[pos].toLowerCase();
    if (isAlnumCh(low)) {
      chars.push(low);
      idxMap.push(pos);
    }
  }
  return { compact: chars.join(''), idxMap };
}

/** keywords.py _dp_segment：目标词表 DP 分词。整串可分时返回 [start,end] 区间列表
 *（词数最少、同词数偏向先匹配的长词——vocab 已按 (长度降序, 字典序) 排序，严格小于
 * 才更新，等价于 Python 的首次命中优先）；不可分返回 null。 */
function dpSegment(text, vocab) {
  const n = text.length;
  if (n === 0) return [];
  const INF = n + 2;
  const best = new Array(n + 1).fill(INF);
  const back = new Array(n + 1).fill(-1);
  best[0] = 0;
  for (let i = 1; i <= n; i += 1) {
    for (const w of vocab) {
      const length = w.length;
      if (length > i || best[i - length] >= INF) continue;
      if (text.slice(i - length, i) === w && best[i - length] + 1 < best[i]) {
        best[i] = best[i - length] + 1;
        back[i] = i - length;
      }
    }
  }
  if (best[n] >= INF) return null;
  const out = [];
  let i = n;
  while (i > 0) {
    const j = back[i];
    out.push([j, i]);
    i = j;
  }
  out.reverse();
  return out;
}

/** keywords.py _greedy_segment：DP 不可达兜底——贪心最长匹配，吃不掉的字符并成一个垃圾段。 */
function greedySegment(text, vocab) {
  const out = [];
  let bufStart = null;
  let i = 0;
  while (i < text.length) {
    let matched = false;
    for (const w of vocab) {
      if (text.startsWith(w, i)) {
        if (bufStart !== null) {
          out.push([bufStart, i]);
          bufStart = null;
        }
        out.push([i, i + w.length]);
        i += w.length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      if (bufStart === null) bufStart = i;
      i += 1;
    }
  }
  if (bufStart !== null) out.push([bufStart, text.length]);
  return out;
}

/** keywords.py _merge_stopword_fragments（min_garbage）：≤2 字母功能词命中段只有当两侧
 * 邻居都是 vocab 命中时才独立成段；任一侧是垃圾段就并入该段，吸收后相邻垃圾段再合一。
 * 保证拼错残串（sustinable）回显为单个垃圾段，不被 in/as/on/a 打碎。 */
function mergeStopwordFragments(spans, text, vocab) {
  const vocabSet = new Set(vocab);
  const isHit = spans.map(([start, end]) => vocabSet.has(text.slice(start, end)));
  const out = spans.map(([start, end]) => [start, end]);
  let i = 0;
  while (i < out.length) {
    const word = text.slice(out[i][0], out[i][1]);
    if (isHit[i] && word.length <= 2 && STOPWORDS.has(word)) {
      if (i > 0 && !isHit[i - 1]) {
        out[i - 1][1] = out[i][1];   // 并入左垃圾段
        out.splice(i, 1);
        isHit.splice(i, 1);
        continue;                    // 重查同下标（Python del 后 continue 的语义）
      }
      if (i + 1 < out.length && !isHit[i + 1]) {
        out[i + 1][0] = out[i][0];   // 并入右垃圾段
        out.splice(i, 1);
        isHit.splice(i, 1);
        continue;
      }
    }
    i += 1;
  }
  const merged = [];
  for (let j = 0; j < out.length; j += 1) {
    const [start, end] = out[j];
    if (merged.length && !isHit[j] && !isHit[j - 1]) {
      const last = merged[merged.length - 1];
      merged[merged.length - 1] = [last[0], end];   // 相邻垃圾段合一
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** keywords.py segment_draft：把 draft 切成词段供对齐判分。
 * - draft 带空白：按空白切分，回显原始片段（含标点）；
 * - 无空白：对目标词表（归一后）做 DP 分词并映射回原始大小写片段；
 *   整串不可分时贪心 + min_garbage 兜底（残串独立成段，判分计 wrong/extra）。 */
export function segmentDraft(draft, targets) {
  const raw = String(draft ?? '');
  if (!raw.trim()) return [];
  const vocab = [...new Set(
    (Array.isArray(targets) ? targets : []).map((t) => normalizeToken(t)).filter((w) => w),
  )].sort((a, b) => (b.length - a.length) || (a < b ? -1 : a > b ? 1 : 0));
  if (/\s/.test(raw)) return raw.split(/\s+/).filter((seg) => seg);
  const { compact, idxMap } = compactDraft(raw);
  let spans = dpSegment(compact, vocab);
  if (spans === null) {
    spans = mergeStopwordFragments(greedySegment(compact, vocab), compact, vocab);
  }
  return spans.map(([start, end]) => raw.slice(idxMap[start], idxMap[end - 1] + 1));
}

// ---- Levenshtein 三态对齐（keywords.py _align / align_tokens 移植） ----

/** keywords.py _align：返回每个目标的 [op, draft 下标]，op ∈ match/sub/del；
 * 多写为 ['ins', draft 下标]（不占目标条目，由调用方收集为 extras）。
 * 回溯优先级与后端一致：对角（match/sub）> del > ins。 */
function alignOps(targetNorms, draftNorms) {
  const m = targetNorms.length;
  const k = draftNorms.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(k + 1).fill(0));
  for (let i = 1; i <= m; i += 1) dp[i][0] = i;
  for (let j = 1; j <= k; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= k; j += 1) {
      const cost = targetNorms[i - 1] === draftNorms[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j - 1] + cost, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
    }
  }
  const ops = [];
  let i = m;
  let j = k;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const cost = targetNorms[i - 1] === draftNorms[j - 1] ? 0 : 1;
      if (dp[i][j] === dp[i - 1][j - 1] + cost) {
        ops.push([cost === 0 ? 'match' : 'sub', j - 1]);
        i -= 1;
        j -= 1;
        continue;
      }
    }
    if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push(['del', null]);
      i -= 1;
      continue;
    }
    ops.push(['ins', j - 1]);
    j -= 1;
  }
  ops.reverse();
  return ops;
}

/** keywords.py align_tokens：双方先 normalizeToken 再对齐；返回 [op, draftIdx] 数组，
 * 下标对应传入 draftTokens 原始序列（不归一化、不过滤）。 */
export function alignTokens(targetTokens, draftTokens) {
  return alignOps(
    (Array.isArray(targetTokens) ? targetTokens : []).map((t) => normalizeToken(t)),
    (Array.isArray(draftTokens) ? draftTokens : []).map((d) => normalizeToken(d)),
  );
}

// ---- 简答/拼写判分（grading.py _grade_short_answer 移植） ----

// grading.py _ANSWER_MARKER_RE：题号/选项标记（1) 2. 3、1）／（1）／(2)／a) A.），前缘须为行首/空白/括号。
const ANSWER_MARKER_RE = /(?:^|(?<=[\s(（]))(?:\d{1,2}\s*[).．、。)]|[A-Za-z]\s*[).]|\(\d{1,2}\)|（\d{1,2}）)/g;

/** grading.py _answer_targets：清洗题号标记后取目标词序列（保留原始大小写与撇号）。 */
function answerTargets(expected) {
  return tokenize(String(expected ?? '').replace(ANSWER_MARKER_RE, ' '));
}

/**
 * grading.py _grade_short_answer：目标词序列与分词后的 draft 逐词对齐判分（支持不打空格连写）。
 * - draft 带空格按空白切分，无空格用「目标词 ∪ 功能词表」DP 分词（segmentDraft）；
 * - 带空格草稿里的连字符片段同步拆开（health-conscious → health/conscious，与目标词序列对齐）；
 * - 逐词 status：correct / wrong（附 draft）/ missing，多余词归 extras；
 * - score = 正确词数 / 目标词数；全部命中且无 extras 才 correct；
 * - 空 draft → 全部 missing、correct=False；空 expected → 双方都空才算对（旧全文比对语义）。
 * 返回 {correct, expected, ops, segmented, extras, score}。
 */
export function gradeShortAnswer(expected, draft) {
  const targets = answerTargets(expected);
  let segs = segmentDraft(draft, targets.concat([...STOPWORDS]));
  segs = segs.flatMap((seg) => String(seg).split(/[-‐‑–—]/)).filter((part) => part);
  const ops = [];
  const extras = [];
  let hits = 0;
  for (const [op, draftIdx] of alignOps(targets.map(normalizeToken), segs.map(normalizeToken))) {
    if (op === 'ins') {
      extras.push(segs[draftIdx]);
    } else if (op === 'match') {
      ops.push({ word: targets[ops.length], status: 'correct' });
      hits += 1;
    } else if (op === 'sub') {
      ops.push({ word: targets[ops.length], status: 'wrong', draft: segs[draftIdx] });
    } else {
      ops.push({ word: targets[ops.length], status: 'missing' });
    }
  }
  const score = targets.length ? round4(hits / targets.length) : 0.0;
  const correct = targets.length
    ? hits === targets.length && extras.length === 0
    : segs.length === 0;
  return { correct, expected, ops, segmented: segs, extras, score };
}

// ---- 填空逐空判分（grading.py _grade_fill_blanks 移植） ----

/** grading.py _parse_blank_list：标准答案/提交解析成逐空有序列表。
 * 优先 JSON 数组，其次 | 分隔、换行分隔，都不是则整体单项。 */
export function parseBlankList(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return [];
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (Array.isArray(parsed)) return parsed.map((item) => String(item));
  if (typeof parsed === 'string') text = parsed.trim();
  if (text.includes('|')) return text.split('|').map((part) => part.trim());
  if (text.includes('\n')) return text.split('\n').map((part) => part.trim()).filter((part) => part);
  return [text];
}

/** grading.py _blank_matches：单空比对——先短语归一；两边都含数字时（10,000 vs 10000）
 * 再做去空白等价，避免千分位/百分号写法误判。 */
export function blankMatches(draft, answer) {
  const normDraft = normalizeBlank(draft);
  const normAnswer = normalizeBlank(answer);
  if (normDraft === normAnswer) return true;
  if (/\d/.test(normDraft) && /\d/.test(normAnswer)) {
    return normDraft.replace(/\s+/g, '') === normAnswer.replace(/\s+/g, '');
  }
  return false;
}

/**
 * grading.py _grade_fill_blanks：bank_fill / table_fill 逐空判分。
 * exercise.expected 为 JSON 数组字符串（顺序即空顺序）；parts 为用户逐空输入数组
 *（兼容传入打包后的 JSON 数组字符串 / | 分隔字符串，与后端提交格式同口径）。
 * 逐空归一比对（大小写/标点不敏感、短语整体、顺序一致）；空位无输入记 missing；
 * 错词记 wrong（附 draft）；多出输入归 extras；score = 对空数/空总数；全对且无 extras 才 correct。
 * 返回 {correct, expected(逐空原始答案数组), blanks:[{text,status,draft?}], extras, score}。
 */
export function gradeBlanks(exercise, parts) {
  const expectedRaw = exercise && typeof exercise === 'object' ? exercise.expected : exercise;
  const answers = parseBlankList(expectedRaw);
  const inputs = Array.isArray(parts)
    ? parts.map((p) => String(p ?? ''))
    : parseBlankList(parts);
  const blanks = [];
  let correct = 0;
  for (let i = 0; i < answers.length; i += 1) {
    const answer = answers[i];
    const draft = i < inputs.length ? inputs[i] : '';
    if (!draft.trim()) {
      blanks.push({ text: answer, status: 'missing' });
    } else if (blankMatches(draft, answer)) {
      blanks.push({ text: answer, status: 'correct' });
      correct += 1;
    } else {
      blanks.push({ text: answer, status: 'wrong', draft });
    }
  }
  const extras = inputs.slice(answers.length).filter((draft) => draft.trim());
  const total = answers.length;
  const score = total ? round4(correct / total) : 0.0;
  return {
    correct: Boolean(total) && correct === total && extras.length === 0,
    expected: answers,
    blanks,
    extras,
    score,
  };
}

// choice 判分复用 exercise-panel.js 已导出的 choiceExpectedIndex（字母/选项原文命中下标），
// 不重写归一逻辑；exercise-panel → util.js 无 DOM 顶层副作用，node 测试可直接加载。
import { choiceExpectedIndex } from './training/exercise-panel.js';

// ---- choice 判分（grading.py grade_exercise choice 分支，简化为下标比对） ----

/**
 * choice 判分：expected 可能是字母（'b'/'B.'）或选项原文。
 * 用 exercise-panel.js 的 choiceExpectedIndex 分别定位 expected 与用户答案的下标，
 * 下标一致即正确（options 为空时回退 normalizeAnswer 全文比对，对齐后端 letters 空集路径）。
 * 已知口径差（学生端不触发）：expected 为选项原文而用户提交越界字母时后端判错、
 * 此处判对——exercise-panel 只提交选项原文或空串，不会走到该组合。
 * 返回 {correct, expected}，与后端 choice 响应同构。
 */
export function gradeChoice(exercise, answerText) {
  const options = exercise && Array.isArray(exercise.options) ? exercise.options : [];
  const expected = String((exercise && exercise.expected) ?? '').trim();
  const submitted = String(answerText ?? '').trim();
  let correct;
  if (options.length) {
    const expectedOi = choiceExpectedIndex(options, expected);
    const answerOi = choiceExpectedIndex(options, submitted);
    correct = expectedOi >= 0 && answerOi === expectedOi;
  } else {
    correct = normalizeAnswer(submitted) === normalizeAnswer(expected);
  }
  return { correct, expected };
}

// ---- 挖空行关键词判分（keywords.py grade_keyword_line，目标词由调用方下发） ----

/**
 * 行级关键词判分：targets 用 lesson.json 行上的 expected_words（后端下发，与 cloze 挖空
 * 同源），学生端无需复现 select_keyword_indexes 的选词逻辑。
 * 返回与后端 submitKeyword 响应同构（attempt 字段除外，学生端无落库）：
 *   {score, is_correct, keywords, ops, extras, segmented, segmented_draft}
 * - keywords/ops：与被挖词一一对应 {word, status, draft?}，status ∈ correct/wrong/missing
 *   （同一数组的两个键名别名，cloze.js parseGrading 的 ops|keywords 两分支都吃得下）；
 * - segmented/segmented_draft：分词回显（cloze.js 两形态兼容）；
 * - score = correct 数 / 目标词数（0 目标词时 0）；全部命中且无 extras 才 is_correct。
 */
export function gradeKeywordLine(expectedWords, draft) {
  const targets = (Array.isArray(expectedWords) ? expectedWords : []).map((w) => String(w ?? ''));
  const segs = segmentDraft(draft, targets);
  const keywords = [];
  const extras = [];
  let correct = 0;
  for (const [op, draftIdx] of alignOps(targets.map(normalizeToken), segs.map(normalizeToken))) {
    if (op === 'ins') {
      extras.push(segs[draftIdx]);
    } else if (op === 'match') {
      keywords.push({ word: targets[keywords.length], status: 'correct' });
      correct += 1;
    } else if (op === 'sub') {
      keywords.push({ word: targets[keywords.length], status: 'wrong', draft: segs[draftIdx] });
    } else {
      keywords.push({ word: targets[keywords.length], status: 'missing' });
    }
  }
  const score = targets.length ? round4(correct / targets.length) : 0.0;
  return {
    score,
    is_correct: Boolean(targets.length) && correct === targets.length && extras.length === 0,
    keywords,
    ops: keywords,
    extras,
    segmented: segs,
    segmented_draft: segs,
  };
}
