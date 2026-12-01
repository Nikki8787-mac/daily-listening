// 训练 · 录音跟读步骤（shadow）：逐句「原声 → 我的录音 → 对比」，自评不搞假 AI 评分。
// 挂载协议：export mount(ctx, host) -> cleanup；不 new Player、不 setDestroy。
// - 录音走 recorder.js（用户手势启动），成片存 takeStore（episodeId + lineUid 只留最新），
//   页面重载后仍可回放历史 take。
// - 对比：ctx.playRow(row,{onEnd}) 原声结束后用局部 Audio 播我的录音；可随时停止，重复点击不叠加。
// - cleanup 必须停 recorder/tracks、range、局部 audio、revokeObjectURL、摘订阅。

import { esc, fmtMs, toast, toastErr } from '../../util.js';
import { createRecorder } from '../recorder.js';
import * as takeStore from '../takeStore.js';

// ===== 纯函数区（可测试） START =====
/** take 的展示文案：时长 + 保存时间；无时间则只显示时长。 */
export function takeLabel(take) {
  if (!take) return '';
  const dur = fmtMs(take.durationMs || 0);
  const at = take.createdAt ? new Date(take.createdAt).toLocaleString() : '';
  return at ? `我的录音 ${dur} · ${at}` : `我的录音 ${dur}`;
}

/** 行卡上跟读按钮组的展示状态：record/compare 的文案与样式由 state 决定。 */
export function recordButtonState({ isRecording, recordingThis, isSupported, hasTake, comparingThis }) {
  if (!isSupported) return { label: '● 录音', disabled: true, title: '当前环境不支持录音' };
  if (recordingThis) return { label: '■ 停止录音', disabled: false, title: '点击停止并保存' };
  if (isRecording) return { label: '● 录音', disabled: true, title: '正在录另一句' };
  return { label: hasTake ? '● 重录' : '● 录音', disabled: false, title: '点击开始录音' };
}

export function compareButtonState({ comparingThis, hasTake }) {
  if (comparingThis) return { label: '■ 停止对比', cls: ' tr-comparing' };
  return { label: '▶▶ 对比', cls: hasTake ? '' : ' tr-muted' };
}
// ===== 纯函数区（可测试） END =====

/** 动态注入 practice.css（幂等；三个步骤共用同一 id）。 */
function ensurePracticeCss() {
  if (document.getElementById('tr-practice-css')) return;
  const link = document.createElement('link');
  link.id = 'tr-practice-css';
  link.rel = 'stylesheet';
  link.href = new URL('../practice.css', import.meta.url).href;
  document.head.appendChild(link);
}

export function mount(ctx, host) {
  ensurePracticeCss();

  const recorder = createRecorder();
  let disposed = false;
  const takes = new Map();        // uid → {blob, mime, durationMs, createdAt, url}
  let recordingUid = null;        // 正在录音的行
  let comparingUid = null;        // 正在对比（原声→我的录音）的行
  let localAudio = null;          // 局部 Audio（播我的录音）
  let takesLoaded = false;

  const rowsNow = () => (Array.isArray(ctx.rows) ? ctx.rows : []);

  function markComplete() {
    const detail = { count: takes.size, recorded: takes.size, total: rowsNow().length };
    try {
      if (ctx.flow && typeof ctx.flow.complete === 'function') ctx.flow.complete('shadow', detail);
      else if (typeof ctx.completeStep === 'function') ctx.completeStep('shadow', detail);
    } catch (err) {
      console.warn('[shadow] 标记步骤完成失败', err);
    }
  }

  // ---- 局部 Audio：播我方录音 ----
  function stopLocalAudio() {
    if (localAudio) {
      try { localAudio.pause(); } catch { /* 忽略 */ }
      localAudio.onended = null;
      localAudio = null;
    }
  }

  function playTakeBlob(row, onEnded) {
    const take = takes.get(row.uid);
    if (!take || !take.url) return;
    stopLocalAudio();
    const a = new Audio(take.url);
    localAudio = a;
    a.onended = () => {
      if (localAudio === a) localAudio = null;
      patchButtons();
      if (onEnded) onEnded();
    };
    a.play().catch((err) => toastErr(err));
  }

  // ---- 对比：原声结束接我的录音；重复点击=停止，不叠加 ----
  function toggleCompare(row) {
    if (comparingUid === row.uid) { stopCompare(); return; }
    stopCompare();
    if (!takes.get(row.uid)) {
      toast('先给本句录一段，再对比');
      return;
    }
    comparingUid = row.uid;
    try {
      ctx.playRow(row, { onEnd: () => {
        if (disposed || comparingUid !== row.uid) return;
        playTakeBlob(row, () => patchButtons());
      } });
    } catch (err) {
      comparingUid = null;
      toastErr(err);
    }
    patchButtons();
  }

  function stopCompare() {
    if (comparingUid === null && !localAudio) return;
    comparingUid = null;
    stopLocalAudio();
    try {
      if (ctx.range && typeof ctx.range.stop === 'function') ctx.range.stop();
    } catch { /* 核心清理失败不阻塞 UI */ }
    patchButtons();
  }

  // ---- 录音 ----
  async function toggleRecord(row) {
    if (disposed) return;
    if (!recorder.isSupported) {
      toast(recorder.unsupportedReason());
      return;
    }
    if (recorder.isRecording()) {
      if (recordingUid === row.uid) {
        await stopAndSave(row);
      } else {
        const prev = rowsNow().find((r) => r.uid === recordingUid);
        if (prev) await stopAndSave(prev);
        await startRecord(row);
      }
      return;
    }
    await startRecord(row);
  }

  async function startRecord(row) {
    try {
      await recorder.start();   // 点击回调里 await getUserMedia，属用户手势链
      recordingUid = row.uid;
      patchButtons();
    } catch (err) {
      recordingUid = null;
      toastErr(err);
    }
  }

  async function stopAndSave(row) {
    try {
      const take = await recorder.stop();
      recordingUid = null;
      if (!take || !take.blob || !take.blob.size) {
        toast('这次录音是空的，请再试一次');
        patchButtons();
        return;
      }
      const prev = takes.get(row.uid);
      if (prev && prev.url) URL.revokeObjectURL(prev.url);
      takes.set(row.uid, { ...take, url: URL.createObjectURL(take.blob) });
      try {
        await takeStore.save(ctx.episode.id, row.uid, take);
        if (!disposed) toast(`已保存本句录音（${fmtMs(take.durationMs)}）`);
      } catch (err) {
        if (!disposed) toastErr(err);   // takeStore 理论上不抛，兜底
      }
      updateCount();
      if (!disposed) patchButtons();
    } catch (err) {
      recordingUid = null;
      patchButtons();
      if (!disposed) toastErr(err);
    }
  }

  async function deleteTake(row) {
    const prev = takes.get(row.uid);
    if (prev && prev.url) URL.revokeObjectURL(prev.url);
    takes.delete(row.uid);
    try { await takeStore.remove(ctx.episode.id, row.uid); } catch { /* remove 不抛，兜底 */ }
    updateCount();
    render();
  }

  // ---- 难句 ----
  function toggleDifficult(row) {
    try { ctx.toggleDifficult(row); } catch (err) { toastErr(err); }
  }

  // ---- 渲染 ----
  function updateCount() {
    const el = host.querySelector('[data-role="count"]');
    if (el) el.textContent = `已录音 ${takes.size} / 共 ${rowsNow().length}`;
  }

  function patchButtons() {
    if (disposed) return;
    rowsNow().forEach((row) => {
      const card = host.querySelector(`.tr-row[data-uid="${CSS.escape(row.uid)}"]`);
      if (!card) return;
      const recBtn = card.querySelector('[data-act="record"]');
      if (recBtn) {
        const st = recordButtonState({
          isSupported: recorder.isSupported,
          isRecording: recorder.isRecording(),
          recordingThis: recordingUid === row.uid,
          hasTake: takes.has(row.uid),
        });
        recBtn.textContent = st.label;
        recBtn.disabled = st.disabled;
        recBtn.title = st.title;
        recBtn.classList.toggle('tr-rec', true);
        recBtn.classList.toggle('recording', recordingUid === row.uid);
      }
      const cmpBtn = card.querySelector('[data-act="compare"]');
      if (cmpBtn) {
        const st = compareButtonState({ comparingThis: comparingUid === row.uid, hasTake: takes.has(row.uid) });
        cmpBtn.textContent = st.label;
        cmpBtn.classList.toggle('tr-comparing', comparingUid === row.uid);
      }
      const cmpTag = card.querySelector('[data-role="cmp-tag"]');
      if (cmpTag) cmpTag.hidden = comparingUid !== row.uid;
    });
  }

  function rowHtml(row, idx) {
    const take = takes.get(row.uid) || null;
    const recSt = recordButtonState({
      isSupported: recorder.isSupported,
      isRecording: recorder.isRecording(),
      recordingThis: recordingUid === row.uid,
      hasTake: Boolean(take),
    });
    const cmpSt = compareButtonState({ comparingThis: comparingUid === row.uid, hasTake: Boolean(take) });
    const showZh = ctx.showChinese !== false;
    return `
      <div class="tr-row" data-uid="${esc(row.uid)}">
        <div class="tr-row-head">
          <span class="tr-idx">${esc(String(idx + 1))}</span>
          ${row.difficult ? '<span class="badge badge-yellow">难句</span>' : ''}
          ${take ? `<span class="tr-take-info">${esc(takeLabel(take))}</span>` : ''}
          <span class="tr-comparing" data-role="cmp-tag" ${comparingUid === row.uid ? '' : 'hidden'}>对比中</span>
        </div>
        ${showZh ? `<div class="tr-zh">${esc(row.zh || '（本句暂无中文）')}</div>` : ''}
        <div class="tr-en">${esc(row.en || '')}</div>
        <div class="tr-actions">
          <button type="button" class="btn btn-sm" data-act="orig" title="点读本句原声">▶ 原声</button>
          <button type="button" class="btn btn-sm tr-rec ${recordingUid === row.uid ? 'recording' : ''}"
                  data-act="record" ${recSt.disabled ? 'disabled' : ''} title="${esc(recSt.title)}">${esc(recSt.label)}</button>
          <button type="button" class="btn btn-sm${cmpSt.cls}" data-act="compare"
                  ${take ? '' : 'disabled title="先录一段再对比"'}>${esc(cmpSt.label)}</button>
          ${take ? '<button type="button" class="btn btn-sm" data-act="play-take" title="只听我的录音">▷ 我的</button>' : ''}
          ${take ? '<button type="button" class="btn btn-sm" data-act="del-take" title="删除本句录音">删除</button>' : ''}
          <button type="button" class="btn btn-sm ${row.difficult ? 'tr-star' : ''}" data-act="star"
                  title="加入/移出难句复习">${row.difficult ? '★ 已是难句' : '☆ 难句'}</button>
          <button type="button" class="btn btn-sm" data-act="fb-follow" title="标记没跟上，加入难句">没跟上</button>
        </div>
      </div>`;
  }

  function render() {
    const rows = rowsNow();
    const degradeNote = takeStore.isPersistent()
      ? ''
      : '<div class="banner banner-warn">录音存储不可用：本次录音只保留在当前页面，刷新后会丢失。</div>';
    const recNote = recorder.isSupported
      ? ''
      : `<div class="banner banner-warn">${esc(recorder.unsupportedReason())}。仍可听原声与回放已存录音。</div>`;
    // TTS 模式：无原声音频，"原声"由语音合成朗读（录音/对比流程不变）
    const ttsNote = ctx.player && ctx.player.isTTS && ctx.player.isTTS()
      ? '<div class="banner banner-warn">本篇无原声音频：▶ 原声 / 对比由 TTS 语音朗读。</div>'
      : '';

    host.innerHTML = `
      <section class="card">
        <div class="tr-step-head">
          <h3 class="tr-step-title">录音跟读</h3>
          <span class="tr-count" data-role="count">已录音 ${takes.size} / 共 ${rows.length}</span>
          <span class="tr-spring"></span>
          <span class="tr-muted small">原声 → 录我的 → 对比；没有 AI 评分，自己听自己判</span>
        </div>
        ${recNote}
        ${ttsNote}
        ${degradeNote}
        <div class="tr-list" data-role="list">
          ${rows.map(rowHtml).join('')}
        </div>
        <div class="tr-footer">
          <span class="tr-muted small">录音只留每句最新一条。</span>
          <span class="tr-spring"></span>
          <button type="button" class="btn btn-primary" data-act="done">完成，进入难句复述 →</button>
        </div>
      </section>`;
    bindEvents();
    updateCount();
  }

  function bindEvents() {
    const list = host.querySelector('[data-role="list"]');
    if (list) {
      list.addEventListener('click', (event) => {
        const card = event.target.closest('.tr-row');
        if (!card) return;
        const row = rowsNow().find((r) => r.uid === card.dataset.uid);
        if (!row) return;
        const act = event.target.closest('[data-act]');
        if (!act) return;
        handleAction(act.dataset.act, row);
      });
    }
    host.querySelector('[data-act="done"]')?.addEventListener('click', () => {
      markComplete();
      try { ctx.goStep('recall'); } catch (err) { toastErr(err); }
    });
  }

  function handleAction(act, row) {
    if (disposed) return;
    switch (act) {
      case 'orig':
        stopCompare();
        try { ctx.playRow(row); } catch (err) { toastErr(err); }
        break;
      case 'record':
        toggleRecord(row);
        break;
      case 'compare':
        toggleCompare(row);
        break;
      case 'play-take':
        stopCompare();
        playTakeBlob(row);
        break;
      case 'del-take':
        deleteTake(row);
        break;
      case 'star':
        toggleDifficult(row);
        break;
      case 'fb-follow':
        toggleDifficult(row);
        break;
      default:
        break;
    }
  }

  // ---- 装载历史 take（页面重载后仍可回放） ----
  async function loadTakes() {
    const rows = rowsNow();
    for (const row of rows) {
      if (disposed) return;
      try {
        const rec = await takeStore.getLatest(ctx.episode.id, row.uid);
        if (disposed) return;
        if (rec && rec.blob && !takes.has(row.uid)) {
          takes.set(row.uid, {
            blob: rec.blob,
            mime: rec.mime,
            durationMs: rec.durationMs,
            createdAt: rec.createdAt,
            url: URL.createObjectURL(rec.blob),
          });
        }
      } catch (err) {
        console.warn('[shadow] 读取历史录音失败', err);
      }
    }
    takesLoaded = true;
    if (!disposed) render();
  }

  // ---- 核心事件同步 ----
  const unsubscribe = (() => {
    if (typeof ctx.subscribe !== 'function') return () => {};
    return ctx.subscribe((event) => {
      if (disposed) return;
      const type = typeof event === 'string' ? event : event && event.type;
      if (type === 'rowchange' || type === 'rowschange' || type === 'zhchange') {
        render();       // 难句徽标 / 行集 / 中文开关变化 → 重绘（录音与播放状态独立于 DOM）
        updateCount();
      }
    });
  })();

  render();
  loadTakes();

  // ---- cleanup：停录音与设备、停对比/局部 audio、range、revoke、摘订阅 ----
  return function cleanup() {
    if (disposed) return;
    disposed = true;
    try { recorder.destroy(); } catch (err) { console.warn('[shadow] recorder 清理失败', err); }
    recordingUid = null;
    comparingUid = null;
    stopLocalAudio();
    try {
      if (ctx.range && typeof ctx.range.stop === 'function') ctx.range.stop();
    } catch { /* 忽略 */ }
    takes.forEach((take) => {
      if (take.url) {
        try { URL.revokeObjectURL(take.url); } catch { /* 忽略 */ }
      }
    });
    takes.clear();
    try { unsubscribe(); } catch { /* 订阅已失效则忽略 */ }
    host.innerHTML = '';
  };
}
