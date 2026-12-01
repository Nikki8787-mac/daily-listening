// 跟读词级高亮：把句子英文切成 span.follow-word，按播放时间逐词变蓝。
// - 原句标点与空格原样保留（只给字母词包 span，其余仍是文本节点）；
// - 词时间优先用 sentence.words：按 item.idx 映射到词下标（backend 可能因
//   skipped 跳词导致 idx 稀疏），命中词用真实时间，缺口在相邻真实词/句子
//   边界内按词长加权估算；全部未命中才整句估算，不因稀疏丢弃真实时间轴；
// - 后退（拖动/快退）时清除当前词之后的蓝色状态；前进时已读词保持蓝色。
// - sentence.lines 非空时（[{en,zh}]），容器渲染为 .dl-line 成对行：
//   .dl-line-en 内仍是逐词 span（词序列按所有 en 行顺序跨行连续），
//   .dl-line-zh 为该行中文；无 lines 时保持原有单段渲染。
// 无 lines 时中文翻译不参与本模块（由页面自行渲染）。

const WORD_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

/** 把英文切成 token：{ text, word }，word=false 的 token 原样作为文本节点。 */
function tokenize(text) {
  const src = String(text ?? '');
  const tokens = [];
  let last = 0;
  WORD_RE.lastIndex = 0;
  let match = WORD_RE.exec(src);
  while (match) {
    if (match.index > last) tokens.push({ text: src.slice(last, match.index), word: false });
    tokens.push({ text: match[0], word: true });
    last = match.index + match[0].length;
    match = WORD_RE.exec(src);
  }
  if (last < src.length) tokens.push({ text: src.slice(last), word: false });
  return tokens;
}

/** 无词级时间戳时：按词长（+1 作为词间停顿权重）在句子时长内加权分配。 */
function estimateTimings(wordTexts, startMs, endMs) {
  const count = wordTexts.length;
  if (!count) return [];
  const start = Number(startMs) || 0;
  let end = Number(endMs) || 0;
  if (!(end > start)) end = start + Math.max(600, count * 320);
  const weights = wordTexts.map((text) => Math.max(1, text.length) + 1);
  const total = weights.reduce((sum, w) => sum + w, 0);
  const span = end - start;
  let cursor = start;
  return wordTexts.map((text, i) => {
    const duration = span * (weights[i] / total);
    const item = {
      text,
      start_ms: Math.round(cursor),
      end_ms: Math.round(cursor + duration),
    };
    cursor += duration;
    return item;
  });
}

/**
 * 规范化 sentence.words → 每个词的 {text,start_ms,end_ms}。
 * - 词条按 item.idx 映射到 wordTexts 下标（skipped 词造成 idx 稀疏）；
 *   缺/非法 idx 时按数组位置映射，兼容稠密列表；
 * - 命中且时间戳有效的词用真实时间；未命中词在相邻真实词/句子边界内估算；
 * - 全部未命中才回退 estimateTimings。
 */
function resolveTimings(rawWords, wordTexts, sentence) {
  if (!wordTexts.length) return [];
  const list = Array.isArray(rawWords) ? rawWords : [];

  const hits = new Map();
  list.forEach((item, i) => {
    if (!item || typeof item !== 'object') return;
    const rawIdx = Number(item.idx);
    const idx = Number.isInteger(rawIdx) ? rawIdx : i;
    if (idx < 0 || idx >= wordTexts.length) return;   // 越界条目丢弃，不影响其余
    const start = Number(item.start_ms);
    const end = Number(item.end_ms);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
    if (!hits.has(idx)) hits.set(idx, { start_ms: Math.round(start), end_ms: Math.round(end) });
  });

  if (!hits.size) return estimateTimings(wordTexts, sentence?.start_ms, sentence?.end_ms);

  const timings = wordTexts.map((text, i) => {
    const hit = hits.get(i);
    return hit ? { text, start_ms: hit.start_ms, end_ms: hit.end_ms }
               : { text, start_ms: null, end_ms: null };
  });

  // 逐段填补连续未命中区段 [i, j)
  let i = 0;
  while (i < timings.length) {
    if (timings[i].start_ms !== null) { i += 1; continue; }
    let j = i;
    while (j < timings.length && timings[j].start_ms === null) j += 1;
    fillGap(timings, i, j - 1,
      i > 0 ? timings[i - 1] : null,
      j < timings.length ? timings[j] : null,
      sentence);
    i = j;
  }
  return timings;
}

/** 给未命中词 [from,to]（闭区间）按词长加权填估算时间。
 * 段边界优先取相邻真实词（左锚 end_ms / 右锚 start_ms），缺锚退回句子边界；
 * 窗口不足时向前扩到每词至少 1ms：start 严格递增，且右锚真实词
 * 仍在其真实 start_ms 处成为当前词（零宽堆叠会遮住它）。 */
function fillGap(timings, from, to, leftHit, rightHit, sentence) {
  const weights = [];
  for (let k = from; k <= to; k += 1) weights.push(Math.max(1, timings[k].text.length) + 1);
  const total = weights.reduce((sum, w) => sum + w, 0);

  const sentStart = Number(sentence?.start_ms);
  const sentEnd = Number(sentence?.end_ms);
  let segStart = leftHit ? leftHit.end_ms : (Number.isFinite(sentStart) ? sentStart : null);
  let segEnd = rightHit ? rightHit.start_ms : (Number.isFinite(sentEnd) ? sentEnd : null);

  if (segStart === null && segEnd === null) {
    segEnd = Math.max(600, (to - from + 1) * 320);          // 无任何锚：固定步长外推
    segStart = 0;
  } else if (segStart === null) {
    segStart = segEnd;                                       // 只有右锚：贴句首
  } else if (segEnd === null) {
    segEnd = segStart + Math.max(600, (to - from + 1) * 320); // 句尾缺失：向句尾外推
  }
  if (segEnd < segStart) segEnd = segStart;                  // 数据倒挂：收敛为时间点

  const count = to - from + 1;
  const window = Math.max(segEnd - segStart, count);
  let cursor = segEnd - window;
  for (let k = from; k <= to; k += 1) {
    const duration = window * (weights[k - from] / total);
    timings[k].start_ms = Math.round(cursor);
    timings[k].end_ms = Math.round(cursor + duration);
    cursor += duration;
  }
}

/**
 * 创建跟读渲染器。
 * @param {object} options
 * @param {HTMLElement} options.container 承载英文的容器（会被重写内容）
 * @param {object} options.sentence 句子对象（{en, zh, start_ms, end_ms, words?, lines?:[{en,zh}]}）
 * @param {Array} [options.words] 词级时间戳（可稀疏，按 item.idx 映射），缺省取 sentence.words
 * @param {(index:number, word:string)=>void} [options.onWordChange] 当前词变化回调
 * @returns {{element:HTMLElement,tick:(timeMs:number)=>void,reset:()=>void,destroy:()=>void}}
 */
export function createFollowReader({ container, sentence, words, onWordChange } = {}) {
  if (!container) {
    return { element: null, tick() {}, reset() {}, finish() {}, destroy() {} };
  }

  let spans = [];
  let timings = [];
  let current = -1;
  let destroyed = false;
  const source = sentence || {};
  const rawWords = words !== undefined ? words : source.words;

  function render() {
    // lines 非空 → 成对行模式：每行 en 单独 tokenize（标点空格原样），
    // 词序列按行序拼接，与单段模式下整句 tokenize 的词顺序一致。
    const lineList = Array.isArray(source.lines)
      ? source.lines.filter((l) => l && typeof l === 'object')
      : [];
    const useLines = lineList.length > 0;
    const perLineTokens = useLines
      ? lineList.map((line) => tokenize(String(line.en ?? '')))
      : null;
    const tokens = useLines ? perLineTokens.flat() : tokenize(source.en || '');
    const wordTexts = tokens.filter((t) => t.word).map((t) => t.text);
    timings = resolveTimings(rawWords, wordTexts, source);

    container.textContent = '';
    const frag = document.createDocumentFragment();
    const nextSpans = [];
    let wi = 0;

    const appendTokens = (target, list) => {
      for (const token of list) {
        if (!token.word) {
          target.appendChild(document.createTextNode(token.text));
          continue;
        }
        const span = document.createElement('span');
        span.className = 'follow-word';
        span.dataset.wi = String(wi);
        span.textContent = token.text;
        target.appendChild(span);
        nextSpans.push(span);
        wi += 1;
      }
    };

    if (useLines) {
      lineList.forEach((line, i) => {
        const row = document.createElement('div');
        row.className = 'dl-line';
        const enBox = document.createElement('span');
        enBox.className = 'dl-line-en';
        appendTokens(enBox, perLineTokens[i]);
        row.appendChild(enBox);
        const zhBox = document.createElement('span');
        zhBox.className = 'dl-line-zh';
        zhBox.textContent = String(line.zh ?? '');
        row.appendChild(zhBox);
        frag.appendChild(row);
      });
    } else {
      appendTokens(frag, tokens);
    }

    container.appendChild(frag);
    spans = nextSpans;
    current = -1;
  }

  /** 二分查找当前时间所在词的下标；早于第一个词返回 -1。 */
  function indexAt(timeMs) {
    const count = timings.length;
    if (!count) return -1;
    if (timeMs < timings[0].start_ms) return -1;
    let lo = 0;
    let hi = count - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (timings[mid].start_ms <= timeMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function reset() {
    for (const span of spans) span.classList.remove('follow-past', 'follow-cur');
    if (current !== -1) {
      current = -1;
      if (onWordChange) onWordChange(-1, '');
    }
  }

  function apply(index) {
    if (index === current) return;
    if (index < current || index < 0) {
      // 后退：清除全部后重建到当前位置（未来词的蓝色不会残留）
      for (const span of spans) span.classList.remove('follow-past', 'follow-cur');
      for (let k = 0; k < index; k += 1) spans[k].classList.add('follow-past');
      if (index >= 0) spans[index].classList.add('follow-cur');
    } else {
      // 前进：旧当前词与跳过的词都转为已读
      for (let k = Math.max(0, current); k < index; k += 1) {
        spans[k].classList.remove('follow-cur');
        spans[k].classList.add('follow-past');
      }
      spans[index].classList.remove('follow-past');
      spans[index].classList.add('follow-cur');
    }
    current = index;
    if (onWordChange) onWordChange(index, index >= 0 ? spans[index].textContent : '');
  }

  function tick(timeMs) {
    if (destroyed || !spans.length) return;
    apply(indexAt(Number(timeMs) || 0));
  }

  function destroy() {
    if (destroyed) return;
    reset();
    destroyed = true;
    spans = [];
    timings = [];
  }

  render();

  /** 收尾：全部词标为已读（past），清除跟随高亮——跨段/整篇读完时用。 */
  function finish() {
    for (const span of spans) {
      span.classList.remove('follow-cur');
      span.classList.add('follow-past');
    }
    current = -1;
  }

  return { element: container, tick, reset, finish, destroy };
}
