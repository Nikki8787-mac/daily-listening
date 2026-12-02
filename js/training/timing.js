// 训练页共享时间轴纯函数（无 DOM 依赖，可 node --test）。
// 思想来自 views/dictation.js 的 tokenize / deriveLineWindows：
// 空白切分、去掉 token 两端非字母/数字/撇号字符、保留含字母或数字的 token；
// 行窗推导：行覆盖段内词区间 → words 锚点定位 → 无锚点按前后锚点/句时间比例插值。
// 训练页新增：行带有效显式 start_ms/end_ms 时直接采用（优先级最高），
// 并把显式时间窗当作锚点参与相邻行的插值。

const TOKEN_EDGE = /[\p{L}\p{N}'’]/u;
const TOKEN_BODY = /[\p{L}\p{N}]/u;

/** 文本 → 规范 token 列表（与后端 tokenize_reference 一致）。 */
export function tokenize(text) {
  return String(text ?? '')
    .split(/\s+/)
    .map((raw) => {
      let a = 0;
      let b = raw.length;
      while (a < b && !TOKEN_EDGE.test(raw[a])) a += 1;
      while (b > a && !TOKEN_EDGE.test(raw[b - 1])) b -= 1;
      const token = raw.slice(a, b);
      return TOKEN_BODY.test(token) ? token : '';
    })
    .filter(Boolean);
}

/** 行显式时间是否有效：end > start >= 0 且 end > 0。 */
export function explicitLineTime(line) {
  const src = line && typeof line === 'object' ? line : {};
  const startMs = Number(src.start_ms);
  const endMs = Number(src.end_ms);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  if (startMs < 0 || endMs <= startMs) return null;
  return { startMs: Math.round(startMs), endMs: Math.round(endMs) };
}

/**
 * 单句内每行的播放时间窗 {startMs, endMs, playable}。
 * 返回数组与 sentence.lines（无 lines 时视为整段一行）一一对应。
 * 优先级：行显式 start/end > 行内 words 锚点（前后留余量）> 前后锚点比例插值 > 句级时间。
 */
export function deriveLineWindows(sentence) {
  const src = sentence || {};
  const en = String(src.en ?? '');
  const sStart = Number(src.start_ms) || 0;
  const sEnd = Number(src.end_ms) || 0;
  const lines = Array.isArray(src.lines) && src.lines.length
    ? src.lines
    : [{ en, zh: src.zh }];
  const m = lines.length;
  const totalTokens = tokenize(en).length;
  const counts = lines.map((line) => tokenize(line && line.en).length);
  const sum = counts.reduce((a, b) => a + b, 0);

  // 1) 行覆盖的段内词区间 [w0, w1)；行词数与整段 token 数不一致时按比例缩放。
  const spans = [];
  if (sum === 0 || totalTokens === 0) {
    for (let i = 0; i < m; i += 1) {
      spans.push(sum === 0 && totalTokens > 0
        ? [Math.round(i * totalTokens / m), Math.round((i + 1) * totalTokens / m)]
        : [0, 0]);
    }
  } else {
    let acc = 0;
    for (let i = 0; i < m; i += 1) {
      spans.push([
        Math.round(acc * totalTokens / sum),
        Math.round((acc + counts[i]) * totalTokens / sum),
      ]);
      acc += counts[i];
    }
  }
  // 单调钳制，最后一行收到段尾，避免缩放取整造成区间回退。
  let prevEnd = 0;
  for (let i = 0; i < m; i += 1) {
    const w0 = Math.max(spans[i][0], prevEnd);
    let w1 = Math.max(spans[i][1], w0);
    if (i === m - 1) w1 = totalTokens;
    spans[i] = [w0, w1];
    prevEnd = w1;
  }

  // 2) idx → 真实词时间（words 可能稀疏跳号，缺号直接跳过）。
  const byIdx = new Map();
  const wordList = Array.isArray(src.words) ? src.words : [];
  wordList.forEach((word) => {
    if (!word) return;
    const idx = Number(word.idx);
    if (Number.isFinite(idx)) byIdx.set(idx, word);
  });

  // 3) 行内锚点：显式行时间直接生效；否则取区间内首个/末个真实词。
  const times = new Array(m).fill(null);
  for (let i = 0; i < m; i += 1) {
    const explicit = explicitLineTime(lines[i]);
    if (explicit) { times[i] = { ...explicit }; continue; }
    let first = null;
    let last = null;
    for (let w = spans[i][0]; w < spans[i][1]; w += 1) {
      const word = byIdx.get(w);
      if (!word) continue;
      if (!first) first = word;
      last = word;
    }
    if (first && last) {
      times[i] = {
        startMs: Math.max(0, (Number(first.start_ms) || 0) - 30),
        endMs: (Number(last.end_ms) || 0) + 100,
      };
    }
  }

  // 4) 无锚点的行在前后锚点间按词数比例插值；都没有时退回句级起止时间。
  let i = 0;
  while (i < m) {
    if (times[i]) { i += 1; continue; }
    let j = i;
    while (j < m && !times[j]) j += 1;
    const prev = i - 1;
    const next = j;
    const lower = prev >= 0
      ? times[prev].endMs
      : (sEnd > sStart ? sStart : 0);
    let upper;
    if (next < m) upper = times[next].startMs;
    else if (sEnd > sStart && sEnd > lower) upper = sEnd;
    else upper = lower;
    if (upper < lower) upper = lower;

    let runWords = 0;
    for (let k = i; k < j; k += 1) runWords += Math.max(0, counts[k]);
    let before = 0;
    for (let k = i; k < j; k += 1) {
      const n = Math.max(0, counts[k]);
      const r0 = runWords > 0 ? before / runWords : (k - i) / Math.max(j - i, 1);
      const r1 = runWords > 0 ? (before + n) / runWords : (k - i + 1) / Math.max(j - i, 1);
      times[k] = {
        startMs: lower + (upper - lower) * r0,
        endMs: lower + (upper - lower) * r1,
      };
      before += n;
    }
    i = j;
  }

  // 5) 兜底：同句内 start 单调不减；end <= start 补 500ms；完全无时间轴禁播。
  const noTiming = wordList.length === 0
    && !(sEnd > sStart)
    && !lines.some((line) => explicitLineTime(line));
  const out = [];
  let prevStart = 0;
  for (let k = 0; k < m; k += 1) {
    const t = times[k] || { startMs: 0, endMs: 0 };
    let startMs = Math.max(0, Math.round(t.startMs));
    let endMs = Math.round(t.endMs);
    if (startMs < prevStart) startMs = prevStart;
    if (endMs <= startMs) endMs = startMs + 500;
    prevStart = startMs;
    out.push({ startMs, endMs, playable: !noTiming });
  }
  return out;
}

/**
 * 行窗句尾缓冲：比例估算/词锚点的 end_ms 普遍偏紧（点读/听写最后词尾音被切）。
 * 每行窗放宽 +tailMs；有下一行/下一句时上限为其 startMs - gapMs（防串句）；
 * 下一行紧贴（startMs <= 本行 endMs，无间隙可让）保持原窗；末行自由放宽。
 * windowsList：每句 deriveLineWindows 结果数组（句序），返回同构新数组。
 */
export function padLineWindows(windowsList, { tailMs = 350, gapMs = 80 } = {}) {
  return (Array.isArray(windowsList) ? windowsList : []).map((windows, si) =>
    (Array.isArray(windows) ? windows : []).map((win, li) => {
      if (!win || !win.playable) return win;
      // next 取本句/下一句中下一个「可播」行窗（不可播行无有效时间，不能当边界）
      const nextInSentence = windows.slice(li + 1).find((w) => w && w.playable) || null;
      const firstOfNext = si + 1 < windowsList.length
        ? ((windowsList[si + 1] || []).find((w) => w && w.playable) || null)
        : null;
      const next = nextInSentence || firstOfNext;
      if (!next) return { ...win, endMs: win.endMs + tailMs };
      if (next.startMs <= win.endMs) return win;
      const limit = next.startMs - gapMs;
      return limit > win.endMs ? { ...win, endMs: Math.min(win.endMs + tailMs, limit) } : win;
    }));
}
