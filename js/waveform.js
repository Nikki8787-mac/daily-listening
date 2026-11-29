// 波形编辑纯函数与 Canvas 绘制：peaks 计算、视图映射、手柄命中、
// 零时间行窗口推导（显式时间 > words > 段内按词数比例 > 邻行兜底）、
// 结构操作（split/merge）的本地折叠、静态波形/覆盖层绘制。
// 本模块不触碰 document/window（绘制函数只吃传入的 ctx），
// 保证 node --test 可直接导入纯函数部分。

/* ---------- 常量 ---------- */
export const MIN_LINE_MS = 200;       // 行最小跨度，拖柄/±100 都不允许低于它
export const HANDLE_SLOP_PX = 16;     // 触屏友好的手柄命中半径（CSS px）
export const MIN_VIEW_MS = 1000;      // 缩放后最小可视窗口
export const DEFAULT_FILL_MS = 2000;  // 邻行兜底推导时的默认窗口宽

/** Canvas 用色（贴纸风定值，canvas 内不能用 CSS 变量）。 */
export const PALETTE = {
  ink: '#2b2633',
  wave: '#8f83d9',
  wavePlayed: '#6c5ce7',
  regionFill: 'rgba(46, 196, 182, 0.16)',
  regionStroke: 'rgba(43, 38, 51, 0.35)',
  selectedFill: 'rgba(108, 92, 231, 0.26)',
  handleFill: '#fffdf6',
  yellow: '#ffd166',
  pink: '#ef476f',
  ruler: 'rgba(43, 38, 51, 0.45)',
};

/* ---------- peaks ---------- */

/**
 * 多声道原始 PCM → 每桶 min/max。
 * @param {Float32Array[]} channels 各声道 getChannelData 结果
 * @param {number} buckets 桶数（建议 ≈ 时长毫秒数，钳到样本数内）
 * @returns {{min: Float32Array, max: Float32Array, buckets: number}}
 */
export function computePeaks(channels, buckets) {
  const chs = (channels || []).filter((c) => c && c.length > 0);
  if (!chs.length || !(buckets >= 1)) {
    return { min: new Float32Array(0), max: new Float32Array(0), buckets: 0 };
  }
  const n = chs[0].length;
  const b = Math.max(1, Math.min(Math.round(buckets), n));
  const min = new Float32Array(b);
  const max = new Float32Array(b);
  for (let i = 0; i < b; i++) {
    const s = Math.floor(i * n / b);
    const e = Math.max(s + 1, Math.floor((i + 1) * n / b));
    let lo = Infinity;
    let hi = -Infinity;
    for (const ch of chs) {
      for (let j = s; j < e; j++) {
        const v = ch[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    min[i] = lo;
    max[i] = hi;
  }
  return { min, max, buckets: b };
}

/* ---------- 视图（可视时间窗口）与映射 ---------- */

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function makeView(durationMs) {
  return { startMs: 0, endMs: Math.max(1, Math.round(durationMs || 0)) };
}

/** 以 anchorMs 为不动点缩放；factor<1 放大、>1 缩小。 */
export function zoomView(view, factor, anchorMs, durationMs, minSpanMs = MIN_VIEW_MS) {
  const span = Math.max(1, view.endMs - view.startMs);
  const anchor = clamp(anchorMs ?? view.startMs + span / 2, view.startMs, view.endMs);
  const total = Math.max(minSpanMs, durationMs || span);
  const newSpan = clamp(span * factor, minSpanMs, total);
  const ratio = (anchor - view.startMs) / span;
  const start = clamp(anchor - newSpan * ratio, 0, Math.max(0, total - newSpan));
  return { startMs: Math.round(start), endMs: Math.round(start + newSpan) };
}

export function msToX(ms, view, width) {
  const span = Math.max(1, view.endMs - view.startMs);
  return ((ms - view.startMs) / span) * width;
}

export function xToMs(x, view, width) {
  const span = Math.max(1, view.endMs - view.startMs);
  return view.startMs + (x / Math.max(1, width)) * span;
}

/**
 * 命中判定：|x-startX| 与 |x-endX| 在 slop 内优先判为手柄（近者胜），
 * 否则落在区间内为 body，区间外为 null。
 */
export function pickHandle(x, startX, endX, slop = HANDLE_SLOP_PX) {
  const dStart = Math.abs(x - startX);
  const dEnd = Math.abs(x - endX);
  if (dStart <= slop && dStart <= dEnd) return 'start';
  if (dEnd <= slop) return 'end';
  if (x > startX && x < endX) return 'body';
  return null;
}

/* ---------- 时间解析（与内容管理页口径一致：秒或 分:秒） ---------- */

/** "2.6" / "0:02.6" → 毫秒；非法返回 null。 */
export function parseTimeToMs(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const m = s.match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const sec = (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2]);
  if (!Number.isFinite(sec)) return null;
  return Math.round(sec * 1000);
}

/** 粗略词数：按空白切分（供段内比例推导用）。 */
export function estimateWordCount(en) {
  return String(en ?? '').split(/\s+/).filter(Boolean).length;
}

/* ---------- 零时间行窗口推导 ---------- */

function validWindow(s, e) {
  return Number.isFinite(s) && Number.isFinite(e) && e > s;
}

/**
 * 为时间缺失（start_ms/end_ms 为 0）的行推导初始可视窗口。
 * 优先级：显式时间 > 行内 words 首尾 > 紧随句行后按词数比例 > 邻行兜底。
 * @returns {Map<string, {startMs:number, endMs:number, source:string}>} uid → 窗口
 */
export function deriveWindows(lines) {
  const out = new Map();
  const arr = Array.isArray(lines) ? lines : [];
  const eff = arr.map((l) => {
    if (validWindow(l.start_ms, l.end_ms)) {
      return { startMs: l.start_ms, endMs: l.end_ms, source: 'explicit' };
    }
    const ws = Array.isArray(l.words) ? l.words : [];
    const starts = ws.map((w) => w.start_ms).filter(Number.isFinite);
    const ends = ws.map((w) => w.end_ms).filter(Number.isFinite);
    if (starts.length && ends.length) {
      const s = Math.min(...starts);
      const e = Math.max(...ends);
      if (validWindow(s, e)) return { startMs: s, endMs: e, source: 'words' };
    }
    return null;
  });
  eff.forEach((r, i) => { if (r) out.set(arr[i].uid, r); });

  // 段内比例：句行（带 words 的行）之后连续的无窗口行按词数切分句行窗口
  const isSentenceRow = (l) => Array.isArray(l.words) && l.words.length > 0;
  let i = 0;
  while (i < arr.length) {
    if (!eff[i] || !isSentenceRow(arr[i])) { i++; continue; }
    const head = eff[i];
    const children = [];
    let j = i + 1;
    while (j < arr.length && !eff[j] && sameGroupOptional(arr[i], arr[j])) {
      children.push(j);
      j++;
    }
    if (children.length) {
      const counts = children.map((k) => Math.max(1, estimateWordCount(arr[k].en)));
      const total = counts.reduce((a, b) => a + b, 0);
      const span = head.endMs - head.startMs;
      let acc = 0;
      children.forEach((k, ci) => {
        acc += counts[ci];
        const end = ci === children.length - 1 ? head.endMs : head.startMs + span * acc / total;
        const start = head.startMs + span * (acc - counts[ci]) / total;
        out.set(arr[k].uid, { startMs: Math.round(start), endMs: Math.round(end), source: 'group' });
        eff[k] = { startMs: Math.round(start), endMs: Math.round(end), source: 'group' };
      });
    }
    i = j;
  }

  // 邻行兜底：夹在前后已知窗口之间；单侧已知时给默认宽
  const n = arr.length;
  const nextStart = new Array(n).fill(null);
  let nxt = null;
  for (let k = n - 1; k >= 0; k--) {
    nextStart[k] = nxt;
    const r = eff[k];
    if (r) nxt = r.startMs;
  }
  let prevEnd = null;
  for (let k = 0; k < n; k++) {
    if (eff[k]) { prevEnd = eff[k].endMs; continue; }
    const s = prevEnd;
    const e = nextStart[k];
    let win = null;
    if (validWindow(s, e)) win = { startMs: s, endMs: e, source: 'neighbor' };
    else if (Number.isFinite(s)) win = { startMs: s, endMs: s + DEFAULT_FILL_MS, source: 'neighbor' };
    else if (Number.isFinite(e)) win = { startMs: Math.max(0, e - DEFAULT_FILL_MS), endMs: e, source: 'neighbor' };
    if (win) out.set(arr[k].uid, win);
  }
  return out;
}

/** 两者都带显式分组字段（sentence_id/paragraph_idx/para）时比较，否则视为同组（按连续性）。 */
function sameGroupOptional(a, b) {
  const fields = ['sentence_id', 'paragraph_idx', 'para'];
  for (const f of fields) {
    if (f in a && f in b) return a[f] === b[f];
  }
  return true;
}

/* ---------- 段落分组（合并按钮的「同段落相邻」判定） ---------- */

/**
 * 返回每行的段落标识数组。
 * 优先用显式字段（sentence_id > paragraph_idx > para）；
 * 无任何显式字段时：存在带 words 的句行 → 句行为段首、其后连续行归同段；
 * 连 words 都没有（行与句一一对应）→ 每行自成一段（合并全部禁用）。
 */
export function paragraphGroupIds(lines) {
  const arr = Array.isArray(lines) ? lines : [];
  const keyOf = (l) => {
    if ('sentence_id' in l && l.sentence_id != null) return `sid:${l.sentence_id}`;
    if ('paragraph_idx' in l && l.paragraph_idx != null) return `pid:${l.paragraph_idx}`;
    if ('para' in l && l.para != null) return `p:${l.para}`;
    return null;
  };
  if (arr.some((l) => keyOf(l) != null)) {
    return arr.map((l) => keyOf(l) ?? `own:${l.uid}`);
  }
  const hasWords = arr.some((l) => Array.isArray(l.words) && l.words.length > 0);
  if (!hasWords) return arr.map((l) => `own:${l.uid}`);
  const ids = [];
  let g = null;
  for (const l of arr) {
    if (Array.isArray(l.words) && l.words.length > 0) g = `head:${l.uid}`;
    else if (g === null) g = `own:${l.uid}`;
    ids.push(g);
  }
  return ids;
}

/* ---------- 结构操作（split/merge）的本地折叠 ---------- */

/**
 * 把结构操作按序折叠到行数组上（纯函数，不改动入参）。
 * split：左半沿用原 uid 与 words，右半拿到临时 right_uid（保存时剥离）。
 * merge：uid 行吞并 next_uid 行（文本用 op 文本，时间取并集），移除 next 行。
 */
export function applyStructural(lines, ops) {
  let arr = (Array.isArray(lines) ? lines : []).map((l) => ({ ...l }));
  for (const op of Array.isArray(ops) ? ops : []) {
    const i = arr.findIndex((l) => l.uid === op.uid);
    if (i === -1) continue;
    if (op.type === 'split') {
      const line = arr[i];
      const left = { ...line, en: op.left_en ?? '', zh: op.left_zh ?? '', end_ms: op.at_ms };
      const right = {
        uid: op.right_uid,
        idx: (Number(line.idx) || 0) + 0.5,
        en: op.right_en ?? '',
        zh: op.right_zh ?? '',
        start_ms: op.at_ms,
        end_ms: line.end_ms,
        temp: true,
      };
      arr.splice(i, 1, left, right);
    } else if (op.type === 'merge') {
      const j = i + 1;
      if (j < arr.length && arr[j].uid === op.next_uid) {
        arr[i] = {
          ...arr[i],
          en: op.en ?? '',
          zh: op.zh ?? '',
          end_ms: Math.max(arr[i].end_ms, arr[j].end_ms),
        };
        arr.splice(j, 1);
      }
    }
  }
  return arr;
}

/** 剥离客户端私有字段（right_uid/temp 等），只留契约操作字段。 */
export function stripOpForSave(op) {
  const { right_uid, rightUid, ...rest } = op || {};
  return rest;
}

/* ---------- Canvas 绘制 ---------- */

/** 静态层：min/max 波形 + 底部时间刻度。 */
export function drawWaveform(ctx, w, h, peaks, view, durationMs, opts = {}) {
  ctx.clearRect(0, 0, w, h);
  const pal = { ...PALETTE, ...opts.palette };
  if (peaks && peaks.buckets > 0) {
    const mid = h / 2;
    const amp = Math.max(4, h / 2 - 8);
    const b = peaks.buckets;
    const span = Math.max(1, view.endMs - view.startMs);
    const total = Math.max(1, durationMs || view.endMs);
    ctx.fillStyle = opts.waveColor || pal.wave;
    for (let x = 0; x < w; x++) {
      const msA = view.startMs + span * x / w;
      const msB = view.startMs + span * (x + 1) / w;
      let i0 = Math.floor(msA / total * b);
      let i1 = Math.ceil(msB / total * b);
      if (i1 <= i0) i1 = i0 + 1;
      i0 = clamp(i0, 0, b - 1);
      i1 = clamp(i1, i0 + 1, b);
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = i0; k < i1; k++) {
        if (peaks.min[k] < lo) lo = peaks.min[k];
        if (peaks.max[k] > hi) hi = peaks.max[k];
      }
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
      const yTop = mid - hi * amp;
      const yBot = mid - lo * amp;
      ctx.fillRect(x, yTop, 1, Math.max(1, yBot - yTop));
    }
  }
  drawRuler(ctx, w, h, view);
}

/** 底部时间刻度：自适应步长，标签为秒。 */
export function drawRuler(ctx, w, h, view) {
  const span = Math.max(1, view.endMs - view.startMs);
  const steps = [100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000, 120000, 300000];
  const step = steps.find((s) => span / s <= Math.max(4, w / 64)) || 600000;
  ctx.save();
  ctx.strokeStyle = PALETTE.ruler;
  ctx.fillStyle = PALETTE.ruler;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textBaseline = 'bottom';
  const first = Math.ceil(view.startMs / step) * step;
  for (let t = first; t <= view.endMs; t += step) {
    const x = Math.round(msToX(t, view, w)) + 0.5;
    if (x < 0 || x > w) continue;
    ctx.beginPath();
    ctx.moveTo(x, h - 13);
    ctx.lineTo(x, h - 1);
    ctx.stroke();
    const sec = t / 1000;
    const label = step < 1000 ? sec.toFixed(1) : String(Math.round(sec));
    ctx.fillText(label, x + 2, h - 2);
  }
  ctx.restore();
}

/**
 * 覆盖层：所有行区间（浅色）+ 当前行（高亮+拖柄）+ 播放头。
 * state: { regions:[{uid,startMs,endMs,selected,temp}], playheadMs, dragEdge }
 */
export function drawOverlay(ctx, w, h, view, state = {}) {
  ctx.clearRect(0, 0, w, h);
  const pal = PALETTE;
  const mid = h / 2;
  for (const r of state.regions || []) {
    const x0 = msToX(r.startMs, view, w);
    const x1 = msToX(r.endMs, view, w);
    if (x1 < -2 || x0 > w + 2) continue;
    const a = clamp(x0, -2, w);
    const b = clamp(x1, 0, w + 2);
    if (b - a < 0.5) continue;
    if (r.selected) {
      ctx.fillStyle = pal.selectedFill;
    } else {
      ctx.fillStyle = pal.regionFill;
    }
    ctx.fillRect(a, 4, b - a, h - 20);
    ctx.strokeStyle = r.selected ? pal.ink : pal.regionStroke;
    ctx.lineWidth = r.selected ? 2 : 1;
    ctx.strokeRect(a, 4, b - a, h - 20);
    if (r.selected) {
      for (const edge of ['start', 'end']) {
        const hx = clamp(edge === 'start' ? x0 : x1, 0, w);
        ctx.beginPath();
        ctx.arc(hx, mid, state.dragEdge === edge ? 10 : 8, 0, Math.PI * 2);
        ctx.fillStyle = state.dragEdge === edge ? pal.yellow : pal.handleFill;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = pal.ink;
        ctx.stroke();
      }
    }
  }
  // 播放头
  if (Number.isFinite(state.playheadMs)) {
    const x = clamp(msToX(state.playheadMs, view, w), 0, w);
    ctx.strokeStyle = pal.pink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h - 12);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 5, 0);
    ctx.lineTo(x + 5, 0);
    ctx.lineTo(x, 7);
    ctx.closePath();
    ctx.fillStyle = pal.pink;
    ctx.fill();
  }
}
