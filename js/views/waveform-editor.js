// 波形字幕编辑组件（独立挂载，供内容管理页接入；不改 manage/api/app）。
// 用法：mountWaveformEditor(container, { episodeId, lesson, onSaved }) → { destroy }。
// - lesson 按主 Agent 契约：episode/sentences/assets/lines；lines 行含 uid/idx/en/zh/start_ms/end_ms，
//   句行另带 words（用于零时间行推导）。assets.audio.url 可 fetch。
// - 惰性加载：点「加载波形」才 fetch + decodeAudioData，生成 min/max peaks 后立即
//   释放 AudioBuffer 并关闭 AudioContext；失败原样显示真实错误。
// - 编辑只产生本地操作（timing 污 map + split/merge 结构操作），保存时一次性提交
//   api.editLines(episodeId, operations)，响应 { lines, warnings, updated }；失败保留本地修改。
// - 提交顺序：结构操作（split/merge 按发生顺序）在前，timing 在后——服务端先做结构再改时间，
//   原 uid 在 split 后即左半行，timing 落在最终行上，与本地展示一致。
// - 播放复用 state.js 共享 audio；rAF 巡检到选区 endMs 立即暂停并取消 rAF。
// - destroy：停播放、abort 全部 signal 监听、断开 ResizeObserver、关 AudioContext，不影响其它页面。

import { audio } from '../state.js';
import { api } from '../api.js';
import { esc, msToSecStr, toast, toastErr } from '../util.js';
import {
  MIN_LINE_MS,
  HANDLE_SLOP_PX,
  computePeaks,
  makeView,
  zoomView,
  msToX,
  xToMs,
  pickHandle,
  parseTimeToMs,
  deriveWindows,
  paragraphGroupIds,
  applyStructural,
  stripOpForSave,
  drawWaveform,
  drawOverlay,
} from '../waveform.js';

/* ---------- 样式注入（index.html 不参与本批改动，仿 projection.js） ---------- */
const STYLE_HREF = new URL('../../css/waveform.css', import.meta.url).href;
function ensureStylesheet() {
  if (document.querySelector('link[data-dl-waveform]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = STYLE_HREF;
  link.dataset.dlWaveform = '';
  document.head.appendChild(link);
}

/* ---------- 挂载 ---------- */
export function mountWaveformEditor(container, { episodeId, lesson, onSaved } = {}) {
  ensureStylesheet();

  const audioUrl = lesson?.assets?.audio?.url || '';
  const title = lesson?.episode?.title || episodeId || '';

  // ---- 基线与本地修改 ----
  let originalLines = normalizeLines(lesson?.lines);
  let originalByUid = new Map(originalLines.map((l) => [l.uid, l]));
  let structuralOps = [];                 // [{type:'split'|'merge', ...op, right_uid?}]
  let timingMap = new Map();              // uid → {start_ms, end_ms}（仅原 uid，服务端可表达）
  const undoStack = [];                   // [{structuralOps, timingMap}] 快照
  let tmpCounter = 0;

  // ---- 波形 / 视图 ----
  let loadState = 'idle';                 // idle | loading | done
  let peaks = null;
  let durationMs = 0;
  let view = null;                        // {startMs, endMs}，加载后才有
  let playheadMs = 0;
  let cssW = 0;                           // 画布 CSS 宽（与 view 映射配套）
  let audioCtxRef = null;                 // 仅解码期间存在

  // ---- 交互状态 ----
  let selectedUid = null;
  let drag = null;                        // {uid, edge}
  let playing = null;                     // {endMs, raf}
  let lastRefillUid = null;               // 拆分面板只在换行时重填，避免覆盖输入

  const ac = new AbortController();       // 本组件全部 DOM/audio 监听都挂这个 signal
  const signal = { signal: ac.signal };

  /* ---------- DOM 骨架 ---------- */
  const root = document.createElement('div');
  root.innerHTML = `
    <section class="card wv-card">
      <div class="row-between">
        <h3 class="card-title">🌊 波形字幕编辑 · ${esc(title)}</h3>
        <span class="wv-status" id="wvStatus"></span>
      </div>
      <p class="small muted" style="margin:0">只编辑字幕与时间，不裁剪音频。改动先留在本地，点「保存」才写库。</p>
      <div class="wv-toolbar">
        <button class="btn btn-sm btn-primary" id="wvLoad">加载波形</button>
        <span class="seg">
          <button id="wvZoomIn" title="放大">🔍+</button>
          <button id="wvZoomOut" title="缩小">🔍−</button>
          <button id="wvZoomReset" title="复位">复位</button>
        </span>
        <button class="btn btn-sm" id="wvPlay">▶ 播放选区</button>
        <button class="btn btn-sm" id="wvStop">■ 停</button>
        <button class="btn btn-sm" id="wvUndo" disabled>撤销</button>
        <button class="btn btn-sm btn-teal" id="wvSave" disabled>保存</button>
      </div>
      <p class="small muted" id="wvLoadState" hidden style="margin:8px 0 0"></p>
      <p class="small wv-error" id="wvError" hidden></p>
      <div class="wv-wave-wrap" id="wvWaveWrap">
        <canvas id="wvWaveStatic"></canvas>
        <canvas class="wv-wave-overlay" id="wvWaveOverlay"></canvas>
        <div class="wv-wave-empty" id="wvWaveEmpty">点「加载波形」下载并解码音频（约数秒）</div>
      </div>
      <p class="wv-hint">点行选中；拖所选行两端圆点手柄调句首/句尾（触屏可用），也可用 ±100ms 微调。放大后拖动更精准。</p>
      <div class="wv-result" id="wvResult"></div>
    </section>

    <section class="card" id="wvEditCard">
      <div class="wv-edit-head">
        <p class="wv-edit-title" id="wvEditTitle">未选择行</p>
        <span id="wvEditBadges" class="row" style="gap:6px"></span>
      </div>
      <div class="wv-time-row">
        <div class="wv-time-cell">
          <label for="wvStartInput">句首(秒)</label>
          <input type="text" id="wvStartInput" placeholder="—">
          <button class="btn btn-sm" id="wvStartMinus" title="句首 -100ms">−100</button>
          <button class="btn btn-sm" id="wvStartPlus" title="句首 +100ms">+100</button>
        </div>
        <div class="wv-time-cell">
          <label for="wvEndInput">句尾(秒)</label>
          <input type="text" id="wvEndInput" placeholder="—">
          <button class="btn btn-sm" id="wvEndMinus" title="句尾 -100ms">−100</button>
          <button class="btn btn-sm" id="wvEndPlus" title="句尾 +100ms">+100</button>
        </div>
        <button class="btn btn-sm btn-yellow" id="wvAudition">▶ 试听本行</button>
      </div>
      <p class="small muted" id="wvEditHint" style="margin:6px 0 0"></p>

      <div class="wv-split">
        <b class="small">✂ 拆分当前行</b>
        <div class="wv-split-at">
          <label for="wvSplitAt" class="small"><b>拆分点(秒)</b></label>
          <input type="text" id="wvSplitAt" placeholder="—">
          <button class="btn btn-sm" id="wvSplitAtPlay">用播放头</button>
          <button class="btn btn-sm" id="wvSplitAtMid">区间中点</button>
          <button class="btn btn-sm btn-primary" id="wvSplitGo">执行拆分</button>
        </div>
        <div class="wv-split-grid">
          <div class="wv-split-col">
            <b>左行 EN</b><textarea id="wvLeftEn" placeholder="左行英文"></textarea>
            <b>左行 ZH</b><textarea id="wvLeftZh" placeholder="左行中文"></textarea>
          </div>
          <div class="wv-split-col">
            <b>右行 EN</b><textarea id="wvRightEn" placeholder="右行英文"></textarea>
            <b>右行 ZH</b><textarea id="wvRightZh" placeholder="右行中文"></textarea>
          </div>
        </div>
        <p class="small muted" style="margin:0">拆分点左侧文本填左行、右侧填右行；拆分只改字幕，不动音频。</p>
      </div>

      <div class="row" style="margin-top:12px">
        <button class="btn btn-sm" id="wvMergeGo">⇪ 与下一行合并</button>
        <span class="small muted" id="wvMergeHint"></span>
      </div>
    </section>

    <section class="card">
      <div class="row-between">
        <h3 class="card-title" style="margin:0">📃 行列表</h3>
        <span class="small muted" id="wvListMeta"></span>
      </div>
      <div class="wv-list" id="wvList"></div>
    </section>
  `;
  container.appendChild(root);

  const qs = (id) => root.querySelector(`#${id}`);
  const el = {
    status: qs('wvStatus'), loadBtn: qs('wvLoad'), loadState: qs('wvLoadState'),
    error: qs('wvError'), wrap: qs('wvWaveWrap'), static: qs('wvWaveStatic'),
    overlay: qs('wvWaveOverlay'), empty: qs('wvWaveEmpty'), result: qs('wvResult'),
    zoomIn: qs('wvZoomIn'), zoomOut: qs('wvZoomOut'), zoomReset: qs('wvZoomReset'),
    playBtn: qs('wvPlay'), stopBtn: qs('wvStop'), undoBtn: qs('wvUndo'), saveBtn: qs('wvSave'),
    editTitle: qs('wvEditTitle'), editBadges: qs('wvEditBadges'), editHint: qs('wvEditHint'),
    startInput: qs('wvStartInput'), endInput: qs('wvEndInput'),
    startMinus: qs('wvStartMinus'), startPlus: qs('wvStartPlus'),
    endMinus: qs('wvEndMinus'), endPlus: qs('wvEndPlus'), audition: qs('wvAudition'),
    splitAt: qs('wvSplitAt'), splitAtPlay: qs('wvSplitAtPlay'), splitAtMid: qs('wvSplitAtMid'),
    splitGo: qs('wvSplitGo'), leftEn: qs('wvLeftEn'), leftZh: qs('wvLeftZh'),
    rightEn: qs('wvRightEn'), rightZh: qs('wvRightZh'),
    mergeGo: qs('wvMergeGo'), mergeHint: qs('wvMergeHint'),
    list: qs('wvList'), listMeta: qs('wvListMeta'),
  };

  /* ---------- 数据派生 ---------- */
  // 契约：传入的 lines 必须是扁平等序数组且带全篇递增 idx（manage.js 扁平化时已重写），
  // 组件按 idx 排序（稳定排序，idx 相同/缺失时保持输入顺序），不自行假设后端 lesson 嵌套结构。
  function normalizeLines(lines) {
    const arr = Array.isArray(lines) ? lines : [];
    const out = [];
    let skipped = 0;
    for (const l of arr) {
      if (!l || l.uid == null) { skipped++; continue; }
      out.push({ ...l, start_ms: Number(l.start_ms) || 0, end_ms: Number(l.end_ms) || 0 });
    }
    out.sort((a, b) => (Number(a.idx) || 0) - (Number(b.idx) || 0));
    if (skipped) console.warn(`waveform-editor: ${skipped} 行缺少 uid，已跳过`);
    return out;
  }

  const displayLines = () => applyStructural(originalLines, structuralOps);
  const selectedLine = () => displayLines().find((l) => l.uid === selectedUid) || null;
  const neighborOf = (line, dir) => {
    const arr = displayLines();
    const i = arr.findIndex((l) => l.uid === line.uid);
    return arr[i + dir] || null;
  };

  /** 行的生效时间：本地 timing 覆盖 > 原始显式时间；零时间返回 null（由推导表兜底显示）。 */
  function effTime(line) {
    if (timingMap.has(line.uid)) return timingMap.get(line.uid);
    if (line.start_ms > 0 || line.end_ms > 0) return { start_ms: line.start_ms, end_ms: line.end_ms };
    return null;
  }

  function windowOf(line) {
    const eff = effTime(line);
    if (eff && eff.end_ms > eff.start_ms) return { startMs: eff.start_ms, endMs: eff.end_ms };
    const win = deriveCache().get(line.uid);
    return win ? { startMs: win.startMs, endMs: win.endMs } : null;
  }

  /** 推导表按需缓存；任何修改后由 renderAll 失效。 */
  let derivedCacheMap = null;
  function deriveCache() {
    if (!derivedCacheMap) derivedCacheMap = deriveWindows(displayLines());
    return derivedCacheMap;
  }

  const isDirtyLine = (line) =>
    timingMap.has(line.uid) ||
    structuralOps.some((op) => op.uid === line.uid || op.next_uid === line.uid);

  /* ---------- 撤销 ---------- */
  function pushUndo() {
    undoStack.push({
      structuralOps: structuralOps.map((o) => ({ ...o })),
      timingMap: new Map(timingMap),
    });
    if (undoStack.length > 100) undoStack.shift();
  }

  function undo() {
    const snap = undoStack.pop();
    if (!snap) return;
    structuralOps = snap.structuralOps;
    timingMap = snap.timingMap;
    if (!displayLines().some((l) => l.uid === selectedUid)) {
      selectedUid = displayLines()[0]?.uid ?? null;
      lastRefillUid = null;
    }
    renderAll();
  }

  /* ---------- 播放（共享 audio，选区到点即停） ---------- */
  function ensureAudioSrc() {
    if (!audioUrl) return false;
    if (audio.getAttribute('src') !== audioUrl) {
      audio.setAttribute('src', audioUrl);
      audio.load();
    }
    return true;
  }

  function stopPlayback() {
    if (playing) {
      cancelAnimationFrame(playing.raf);
      playing = null;
    }
    if (!audio.paused) audio.pause();
  }

  function playSelection() {
    const line = selectedLine();
    if (!line) { toast('先在列表或波形上选择一行'); return; }
    const win = windowOf(line);
    if (!win) { toast('该行没有可用时间'); return; }
    if (!ensureAudioSrc()) { toast('该集没有音频附件'); return; }
    stopPlayback();
    try { audio.currentTime = Math.max(0, win.startMs / 1000); } catch { /* 元数据未就绪时浏览器会忽略 */ }
    const endMs = win.endMs;
    const tick = () => {
      if (!playing) return;
      playheadMs = audio.currentTime * 1000;
      drawOverlayNow();
      if (playheadMs >= endMs || audio.ended) {
        stopPlayback();
        drawOverlayNow();
        return;
      }
      playing.raf = requestAnimationFrame(tick);
    };
    audio.play().then(() => {
      playing = { endMs, raf: requestAnimationFrame(tick) };
      drawOverlayNow();
    }).catch((err) => toastErr(err));
  }

  audio.addEventListener('ended', stopPlayback, signal);
  // timeupdate 兜底：后台标签页 rAF 暂停时也保证在选区 endMs 停下（监听随 signal 清理）
  audio.addEventListener('timeupdate', () => {
    if (playing && audio.currentTime * 1000 >= playing.endMs) stopPlayback();
  }, signal);

  /* ---------- 惰性加载波形 ---------- */
  function decode(ctx, arrayBuffer) {
    // 兼容旧 Safari 回调式与标准 Promise 式 decodeAudioData
    return new Promise((resolve, reject) => {
      let settled = false;
      const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
      const bad = (e) => { if (!settled) { settled = true; reject(e || new Error('解码失败')); } };
      const p = ctx.decodeAudioData(arrayBuffer, ok, bad);
      if (p && typeof p.then === 'function') p.then(ok, bad);
    });
  }

  async function loadWave() {
    if (loadState === 'loading' || loadState === 'done') return;
    if (!audioUrl) { showLoadError('该集没有音频附件，无法生成波形'); return; }
    loadState = 'loading';
    el.loadBtn.disabled = true;
    el.error.hidden = true;
    el.loadState.hidden = false;
    let ctx = null;
    try {
      el.loadState.textContent = '下载音频中…';
      const res = await fetch(audioUrl);
      if (!res.ok) throw new Error(`音频下载失败 HTTP ${res.status}`);
      const raw = await res.arrayBuffer();

      el.loadState.textContent = '解码音频中…';
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('当前浏览器不支持 Web Audio API');
      ctx = new Ctx();
      audioCtxRef = ctx;
      const buffer = await decode(ctx, raw);
      if (!buffer || !buffer.duration) throw new Error('解码结果为空（音频文件可能损坏）');

      el.loadState.textContent = '生成波形中…';
      const channels = [];
      for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
      // 桶数 ≈ 每毫秒 1 桶：放大到最小窗口（1s / 千余像素）时仍有足够分辨率
      const buckets = Math.round(Math.min(240000, Math.max(4000, buffer.duration * 1000)));
      peaks = computePeaks(channels, buckets);
      durationMs = Math.round(buffer.duration * 1000);
      view = makeView(durationMs);
      loadState = 'done';
      // peaks 已持有 min/max，AudioBuffer 可回收；关掉 AudioContext 释放底层资源
      audioCtxRef = null;
      try { await ctx.close(); } catch { /* 已关闭时忽略 */ }
      ctx = null;

      el.loadState.hidden = true;
      el.empty.hidden = true;
      sizeCanvases();
      drawStatic();
      renderStatus();
      drawOverlayNow();
    } catch (err) {
      loadState = 'idle';
      showLoadError(`波形加载失败：${err?.message || err}`);
      console.error('waveform load failed:', err);
    } finally {
      if (audioCtxRef) {
        try { await audioCtxRef.close(); } catch { /* 忽略 */ }
        audioCtxRef = null;
      }
      el.loadBtn.disabled = loadState === 'done';
      if (loadState === 'idle') el.loadState.hidden = true;
    }
  }

  function showLoadError(message) {
    el.error.textContent = message;
    el.error.hidden = false;
  }

  /* ---------- 画布尺寸与绘制 ---------- */
  function sizeCanvases() {
    const rect = el.wrap.getBoundingClientRect();
    cssW = Math.max(1, Math.round(rect.width));
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const cssH = Math.max(40, Math.round(rect.height));
    for (const c of [el.static, el.overlay]) {
      c.width = Math.round(cssW * dpr);
      c.height = Math.round(cssH * dpr);
      const ctx = c.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function drawStatic() {
    const ctx = el.static.getContext('2d');
    drawWaveform(ctx, cssW, el.static.clientHeight, peaks, view || makeView(durationMs || 1), durationMs);
  }

  function drawOverlayNow() {
    const ctx = el.overlay.getContext('2d');
    if (!view) { ctx.clearRect(0, 0, cssW, el.overlay.clientHeight); return; }
    const regions = [];
    for (const line of displayLines()) {
      const win = windowOf(line);
      if (!win) continue;
      regions.push({
        uid: line.uid,
        startMs: win.startMs,
        endMs: win.endMs,
        selected: line.uid === selectedUid,
        temp: Boolean(line.temp),
      });
    }
    drawOverlay(ctx, cssW, el.overlay.clientHeight, view, {
      regions,
      playheadMs: Number.isFinite(playheadMs) ? playheadMs : null,
      dragEdge: drag ? drag.edge : null,
    });
  }

  const ro = new ResizeObserver(() => {
    sizeCanvases();
    drawStatic();
    drawOverlayNow();
  });
  ro.observe(el.wrap);

  /* ---------- 缩放 ---------- */
  function zoom(factor) {
    if (!view) { toast('先加载波形'); return; }
    const line = selectedLine();
    const win = line ? windowOf(line) : null;
    const anchor = win
      ? (win.startMs + win.endMs) / 2
      : (playheadMs >= view.startMs && playheadMs <= view.endMs ? playheadMs : null);
    view = zoomView(view, factor, anchor, durationMs);
    drawStatic();
    drawOverlayNow();
  }

  /* ---------- 选中 ---------- */
  function selectLine(uid) {
    selectedUid = uid;
    lastRefillUid = null;
    // 选中行不在可视窗口内时平移/缩放窗口容纳它
    const line = selectedLine();
    if (line && view) {
      const win = windowOf(line);
      if (win && (win.endMs < view.startMs || win.startMs > view.endMs)) {
        const margin = Math.max(200, (win.endMs - win.startMs) * 0.15);
        const startMs = Math.max(0, win.startMs - margin);
        const endMs = Math.min(durationMs || win.endMs + margin, win.endMs + margin);
        view = { startMs: Math.round(startMs), endMs: Math.max(startMs + MIN_LINE_MS, Math.round(endMs)) };
        drawStatic();
      }
    }
    renderAll();
  }

  /* ---------- 指针拖拽（触屏 pointer capture + 命中测试） ---------- */
  /** 找 x 处的行：优先包含 x 的最小窗口行，否则取 slop 内最近边缘的行。 */
  function findLineAt(x) {
    let best = null;
    let bestSpan = Infinity;
    let edgePick = null;
    let edgeDist = Infinity;
    for (const line of displayLines()) {
      const win = windowOf(line);
      if (!win) continue;
      const x0 = msToX(win.startMs, view, cssW);
      const x1 = msToX(win.endMs, view, cssW);
      const span = x1 - x0;
      if (x >= x0 && x <= x1 && span < bestSpan) {
        best = line;
        bestSpan = span;
      } else {
        const d = Math.min(Math.abs(x - x0), Math.abs(x - x1));
        if (d <= HANDLE_SLOP_PX && d < edgeDist) {
          edgePick = line;
          edgeDist = d;
        }
      }
    }
    return best || edgePick;
  }

  function edgeBlocked(line, edge) {
    if (line.temp) return '新拆分的行先保存后再调时间';
    const prev = neighborOf(line, -1);
    const next = neighborOf(line, 1);
    if (edge === 'start' && prev && prev.temp) return '左邻是新拆分行，先保存后再调该边界';
    if (edge === 'end' && next && next.temp) return '右邻是新拆分行，先保存后再调该边界';
    return null;
  }

  function applyDrag(x) {
    if (!drag || !view) return;
    const line = displayLines().find((l) => l.uid === drag.uid);
    if (!line) return;
    const t = effTime(line) || { start_ms: 0, end_ms: 0 };
    const maxMs = durationMs || Infinity;
    const ms = Math.round(Math.max(0, Math.min(maxMs, xToMs(x, view, cssW))));
    if (drag.edge === 'start') {
      const s = Math.max(0, Math.min(ms, t.end_ms - MIN_LINE_MS));
      timingMap.set(line.uid, { start_ms: s, end_ms: t.end_ms });
    } else {
      const e2 = Math.min(maxMs, Math.max(ms, t.start_ms + MIN_LINE_MS));
      timingMap.set(line.uid, { start_ms: t.start_ms, end_ms: e2 });
    }
    derivedCacheMap = null;
    fillTimeInputs(line);
    drawOverlayNow();
  }

  el.overlay.addEventListener('pointerdown', (e) => {
    if (loadState !== 'done' || drag || !view) return;
    const rect = el.overlay.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const line = findLineAt(x);
    if (!line) return;
    const win = windowOf(line);
    if (!win) { selectLine(line.uid); return; }
    const x0 = msToX(win.startMs, view, cssW);
    const x1 = msToX(win.endMs, view, cssW);
    const edge = pickHandle(x, x0, x1);
    if (!edge || edge === 'body') { selectLine(line.uid); return; }
    const blocked = edgeBlocked(line, edge);
    if (blocked) { toast(blocked); return; }
    pushUndo();
    drag = { uid: line.uid, edge };
    try { el.overlay.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    applyDrag(x);
  }, signal);

  el.overlay.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const rect = el.overlay.getBoundingClientRect();
    applyDrag(e.clientX - rect.left);
  }, signal);

  const endDrag = () => {
    if (!drag) return;
    drag = null;
    renderList();
    renderStatus();
    renderEdit();
    drawOverlayNow();
  };
  el.overlay.addEventListener('pointerup', endDrag, signal);
  el.overlay.addEventListener('pointercancel', endDrag, signal);

  /* ---------- 时间编辑（输入框 / ±100ms） ---------- */
  function fillTimeInputs(line) {
    const win = windowOf(line);
    const eff = effTime(line);
    el.startInput.value = win ? msToSecStr(win.startMs) : '';
    el.endInput.value = win ? msToSecStr(win.endMs) : '';
    const derived = win && !eff;
    el.editHint.textContent = derived
      ? '该行时间为 0，当前显示按 words/邻行推导的初始窗口；拖动或输入后即成为真实修改。'
      : '';
  }

  function upsertTiming(line, startMs, endMs) {
    timingMap.set(line.uid, { start_ms: Math.round(startMs), end_ms: Math.round(endMs) });
    derivedCacheMap = null;
  }

  /** 从输入框提交句首/句尾。 */
  function commitTimeInput(edge) {
    const line = selectedLine();
    if (!line) return;
    const blocked = edgeBlocked(line, edge);
    if (blocked) { toast(blocked); renderEdit(); return; }
    const t = effTime(line) || { start_ms: 0, end_ms: 0 };
    const parsed = parseTimeToMs(edge === 'start' ? el.startInput.value : el.endInput.value);
    if (parsed == null) { toast('时间格式：秒（2.6）或 分:秒（0:02.6）'); renderEdit(); return; }
    pushUndo();
    if (edge === 'start') {
      upsertTiming(line, Math.max(0, Math.min(parsed, t.end_ms - MIN_LINE_MS)), t.end_ms);
    } else {
      const maxEnd = durationMs || Infinity;
      upsertTiming(line, t.start_ms, Math.min(maxEnd, Math.max(parsed, t.start_ms + MIN_LINE_MS)));
    }
    renderAll();
  }

  function nudge(edge, delta) {
    const line = selectedLine();
    if (!line) { toast('先选择一行'); return; }
    const blocked = edgeBlocked(line, edge);
    if (blocked) { toast(blocked); return; }
    const t = effTime(line) || { start_ms: 0, end_ms: 0 };
    pushUndo();
    if (edge === 'start') {
      const s = Math.max(0, Math.min(t.start_ms + delta, t.end_ms - MIN_LINE_MS));
      upsertTiming(line, s, t.end_ms);
    } else {
      const maxEnd = durationMs || t.end_ms + Math.abs(delta) * 10;
      const e2 = Math.min(maxEnd, Math.max(t.end_ms + delta, t.start_ms + MIN_LINE_MS));
      upsertTiming(line, t.start_ms, e2);
    }
    renderAll();
  }

  /* ---------- 拆分 ---------- */
  function refillSplitPanel() {
    const line = selectedLine();
    if (!line) {
      for (const ta of [el.leftEn, el.leftZh, el.rightEn, el.rightZh]) ta.value = '';
      el.splitAt.value = '';
      lastRefillUid = null;
      return;
    }
    lastRefillUid = line.uid;
    el.leftEn.value = line.en || '';
    el.leftZh.value = line.zh || '';
    el.rightEn.value = '';
    el.rightZh.value = '';
    const win = windowOf(line);
    el.splitAt.value = win ? msToSecStr((win.startMs + win.endMs) / 2) : '';
  }

  function splitAtPlayhead() {
    const line = selectedLine();
    const win = line ? windowOf(line) : null;
    if (!win) { toast('先选择一行'); return; }
    if (!(playheadMs > win.startMs && playheadMs < win.endMs)) {
      toast('播放头不在所选行区间内'); return;
    }
    el.splitAt.value = msToSecStr(playheadMs);
  }

  function splitAtMidpoint() {
    const line = selectedLine();
    const win = line ? windowOf(line) : null;
    if (!win) { toast('先选择一行'); return; }
    el.splitAt.value = msToSecStr((win.startMs + win.endMs) / 2);
  }

  function doSplit() {
    const line = selectedLine();
    if (!line) { toast('先选择一行'); return; }
    if (line.temp) { toast('新拆分的行先保存后再拆'); return; }
    const win = windowOf(line);
    if (!win) { toast('该行没有可用时间，无法确定拆分点'); return; }
    const at = parseTimeToMs(el.splitAt.value);
    if (at == null || at <= win.startMs || at >= win.endMs) {
      toast(`拆分点需在 ${msToSecStr(win.startMs)} 与 ${msToSecStr(win.endMs)} 之间`); return;
    }
    pushUndo();
    structuralOps.push({
      type: 'split',
      uid: line.uid,
      at_ms: Math.round(at),
      left_en: el.leftEn.value,
      left_zh: el.leftZh.value,
      right_en: el.rightEn.value,
      right_zh: el.rightZh.value,
      right_uid: `tmp-${++tmpCounter}`,
    });
    derivedCacheMap = null;
    renderAll();
    refillSplitPanel();
    toast('已拆分（本地，待保存）');
  }

  /* ---------- 合并 ---------- */
  function mergeState() {
    const arr = displayLines();
    const i = arr.findIndex((l) => l.uid === selectedUid);
    if (i === -1 || i + 1 >= arr.length) return { ok: false, reason: '先选择一行（且不是最后一行）' };
    const cur = arr[i];
    const next = arr[i + 1];
    if (cur.temp || next.temp) return { ok: false, reason: '新拆分的行先保存后再合并' };
    const groups = paragraphGroupIds(arr);
    if (groups[i] !== groups[i + 1]) return { ok: false, reason: '下一行属于不同段落，不能合并' };
    return { ok: true, cur, next };
  }

  function doMerge() {
    const st = mergeState();
    if (!st.ok) { toast(st.reason); return; }
    pushUndo();
    const en = `${(st.cur.en || '').trim()} ${(st.next.en || '').trim()}`.trim();
    const zh = `${(st.cur.zh || '').trim()}${(st.next.zh || '').trim()}`;
    structuralOps.push({ type: 'merge', uid: st.cur.uid, next_uid: st.next.uid, en, zh });
    derivedCacheMap = null;
    renderAll();
    toast('已合并（本地，待保存）');
  }

  /* ---------- 保存 ---------- */
  function buildSaveOps() {
    const struct = structuralOps.map(stripOpForSave);
    const present = new Set(displayLines().map((l) => l.uid));
    const timings = [];
    for (const [uid, t] of timingMap) {
      const orig = originalByUid.get(uid);
      if (!orig || !present.has(uid)) continue;   // 临时行 / 已被合并掉的行不产生 timing
      if (Math.round(t.start_ms) === orig.start_ms && Math.round(t.end_ms) === orig.end_ms) continue;
      timings.push({ type: 'timing', uid, start_ms: Math.round(t.start_ms), end_ms: Math.round(t.end_ms) });
    }
    return [...struct, ...timings];
  }

  async function save() {
    const ops = buildSaveOps();
    if (!ops.length) { toast('没有改动，无需保存'); return; }
    el.saveBtn.disabled = true;
    try {
      if (typeof api.editLines !== 'function') {
        throw new Error('api.editLines 尚未接入（等待集成），本地修改已保留');
      }
      const result = await api.editLines(episodeId, ops);
      const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
      let extraHtml = '';
      // 成功：以服务端返回重建基线，清空本地操作（失败路径不会到这里，本地修改保留）
      if (Array.isArray(result?.lines) && result.lines.length) {
        const rebuilt = normalizeLines(result.lines);
        if (rebuilt.length) {
          originalLines = rebuilt;
          originalByUid = new Map(originalLines.map((l) => [l.uid, l]));
          if (!originalByUid.has(selectedUid)) selectedUid = originalLines[0]?.uid ?? null;
          lastRefillUid = null;
        } else {
          // 防御：响应行结构与输入不同（如嵌套 sentences，顶层解析不出 uid 行）。
          // 不假设后端 lesson 嵌套结构，保留原基线视图，由 manage 的 onSaved 重载负责刷新。
          extraHtml = '<p class="small" style="color:#9a6b00">保存成功但响应行结构与编辑器不符，已保留当前视图，等待列表刷新。</p>';
        }
      } else {
        // 防御：响应未带 lines。同样清空操作避免重复提交，但提示刷新拿最新数据。
        extraHtml = '<p class="small" style="color:#9a6b00">保存成功但响应未含 lines，建议刷新后继续编辑。</p>';
      }
      structuralOps = [];
      timingMap = new Map();
      undoStack.length = 0;
      showResult(
        `<p class="small">✅ 已保存，服务端更新 ${esc(String(result?.updated ?? ops.length))} 条。</p>${extraHtml}`,
        warnings,
      );
      toast(`已保存（更新 ${result?.updated ?? ops.length} 条）`);
      renderAll();
      refillSplitPanel();
      if (typeof onSaved === 'function') onSaved(result);
    } catch (err) {
      toastErr(err);
      showResult(`<p class="small" style="color:var(--red)">保存失败：${esc(err?.message || err)}（本地修改已保留，可修改后重试）</p>`, []);
    } finally {
      el.saveBtn.disabled = false;
      renderStatus();
    }
  }

  function showResult(html, warnings) {
    const warnHtml = warnings.length
      ? `<p class="small" style="color:#9a6b00"><span class="badge badge-yellow">警告 ${warnings.length}</span><br>${warnings.map((w) => esc(w)).join('<br>')}</p>`
      : '';
    el.result.innerHTML = html + warnHtml;
  }

  /* ---------- 渲染 ---------- */
  function renderStatus() {
    const pending = structuralOps.length + timingMap.size;
    const parts = [];
    parts.push(loadState === 'done'
      ? `波形 ${msToSecStr(durationMs)}s`
      : (loadState === 'loading' ? '波形加载中…' : '波形未加载'));
    if (pending) parts.push(`<span class="badge badge-yellow">${pending} 条待保存</span>`);
    if (undoStack.length) parts.push(`可撤销 ${undoStack.length} 步`);
    el.status.innerHTML = parts.map((p) => `<span>${p}</span>`).join(' ');
    el.undoBtn.disabled = !undoStack.length;
    el.saveBtn.disabled = !pending || loadState === 'loading';
    el.loadBtn.disabled = loadState !== 'idle';
    el.listMeta.textContent = `共 ${displayLines().length} 行`;
  }

  function renderList() {
    const arr = displayLines();
    const groups = paragraphGroupIds(arr);
    el.list.innerHTML = arr.map((line, i) => {
      const eff = effTime(line);
      const win = windowOf(line);
      const timeTxt = eff
        ? `${msToSecStr(eff.start_ms)}–${msToSecStr(eff.end_ms)}`
        : (win ? `<span class="derived">≈${msToSecStr(win.startMs)}–${msToSecStr(win.endMs)}</span>` : '无时间');
      const badges = [];
      if (line.temp) badges.push('<span class="badge badge-teal">新行</span>');
      else if (isDirtyLine(line)) badges.push('<span class="badge badge-yellow">待保存</span>');
      const paraEnd = groups[i] !== groups[i + 1] ? '<span class="derived">段尾</span>' : '';
      const selectedCls = line.uid === selectedUid ? ' selected' : '';
      const stateCls = line.temp ? ' new' : (isDirtyLine(line) ? ' dirty' : '');
      return `
        <button type="button" class="wv-row${selectedCls}${stateCls}" data-uid="${esc(String(line.uid))}">
          <span class="wv-row-idx">${i + 1}</span>
          <span class="wv-row-main">
            <span class="wv-row-en">${esc(line.en)}</span>
            <span class="wv-row-zh">${esc(line.zh)}</span>
          </span>
          <span class="wv-row-time">${timeTxt}<br>${badges.join(' ')} ${paraEnd}</span>
        </button>`;
    }).join('');
  }

  function renderEdit() {
    const line = selectedLine();
    if (!line) {
      el.editTitle.textContent = '未选择行';
      el.editBadges.innerHTML = '';
      el.editHint.textContent = '从下方列表或波形选择一行后编辑。';
      el.startInput.value = '';
      el.endInput.value = '';
      for (const b of [el.startMinus, el.startPlus, el.endMinus, el.endPlus, el.audition, el.splitGo, el.splitAtPlay, el.splitAtMid]) b.disabled = true;
      el.mergeGo.disabled = true;
      el.mergeHint.textContent = '';
      return;
    }
    for (const b of [el.startMinus, el.startPlus, el.endMinus, el.endPlus, el.audition, el.splitGo, el.splitAtPlay, el.splitAtMid]) b.disabled = false;
    const arr = displayLines();
    const i = arr.findIndex((l) => l.uid === line.uid);
    el.editTitle.textContent = `第 ${i + 1} 行`;
    const badges = [];
    if (line.temp) badges.push('<span class="badge badge-teal">新行（待保存）</span>');
    if (isDirtyLine(line)) badges.push('<span class="badge badge-yellow">时间已改</span>');
    if (arr[i] && !line.temp && structuralOps.some((op) => op.type === 'split' && op.uid === line.uid)) {
      badges.push('<span class="badge badge-yellow">已拆分</span>');
    }
    el.editBadges.innerHTML = badges.join(' ');
    fillTimeInputs(line);
    if (lastRefillUid !== line.uid) refillSplitPanel();

    const st = mergeState();
    el.mergeGo.disabled = !st.ok;
    el.mergeHint.textContent = st.ok
      ? `将与「${st.next.en || st.next.uid}」合并（同段落相邻）`
      : st.reason;
  }

  function renderAll() {
    derivedCacheMap = null;
    renderStatus();
    renderList();
    renderEdit();
    drawOverlayNow();
  }

  /* ---------- 事件接线 ---------- */
  el.loadBtn.addEventListener('click', () => { loadWave(); }, signal);
  el.zoomIn.addEventListener('click', () => zoom(0.5), signal);
  el.zoomOut.addEventListener('click', () => zoom(2), signal);
  el.zoomReset.addEventListener('click', () => {
    if (!view) { toast('先加载波形'); return; }
    view = makeView(durationMs);
    drawStatic();
    drawOverlayNow();
  }, signal);
  el.playBtn.addEventListener('click', playSelection, signal);
  el.stopBtn.addEventListener('click', stopPlayback, signal);
  el.undoBtn.addEventListener('click', undo, signal);
  el.saveBtn.addEventListener('click', save, signal);

  el.list.addEventListener('click', (e) => {
    const row = e.target.closest('.wv-row');
    if (!row) return;
    // dataset 里 uid 已是字符串，按字符串还原真实 uid（可能是数字）
    const line = displayLines().find((l) => String(l.uid) === row.dataset.uid);
    if (line) selectLine(line.uid);
  }, signal);

  el.startMinus.addEventListener('click', () => nudge('start', -100), signal);
  el.startPlus.addEventListener('click', () => nudge('start', 100), signal);
  el.endMinus.addEventListener('click', () => nudge('end', -100), signal);
  el.endPlus.addEventListener('click', () => nudge('end', 100), signal);
  el.audition.addEventListener('click', playSelection, signal);
  el.startInput.addEventListener('change', () => commitTimeInput('start'), signal);
  el.endInput.addEventListener('change', () => commitTimeInput('end'), signal);
  el.splitAtPlay.addEventListener('click', splitAtPlayhead, signal);
  el.splitAtMid.addEventListener('click', splitAtMidpoint, signal);
  el.splitGo.addEventListener('click', doSplit, signal);
  el.mergeGo.addEventListener('click', doMerge, signal);

  /* ---------- 启动与销毁 ---------- */
  renderAll();

  return {
    destroy() {
      stopPlayback();
      ro.disconnect();
      ac.abort();          // 一次性移除本组件全部 DOM/audio 监听
      if (audioCtxRef) {
        try { audioCtxRef.close(); } catch { /* 忽略 */ }
        audioCtxRef = null;
      }
      root.remove();
    },
  };
}
