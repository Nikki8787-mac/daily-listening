// 精读练习页：#/reading[/:episodeId]（工具栏「精读练习」独立入口）。
// 页面只负责：篇目下拉 + 拉取 lesson + 创建唯一 Player/range；阅读题
// （lesson.exercises 里 mode==='reading'）按契约交给 training/exercise-panel 的
// mountExercisePanel 挂载（面板自带传输条与作答/统一提交 UI，判分与答案展示由面板负责）。
// 本页不写训练 flow（onDone 只更新本页结果摘要），与五步训练互不影响；
// 切篇/切页先 cleanup 旧面板与播放器，防止共享 audio 上监听泄漏。

import { api } from '../api.js';
import { Player } from '../player.js';
import { audio, setDestroy, rememberEpisode, lastEpisode } from '../state.js';
import { esc, toastErr } from '../util.js';
import { createRange } from '../training/range.js';

export async function render(container, episodeId) {
  // ---- 篇目列表：未传 id 时用上次学习的篇目，再退回第一篇 ----
  let list;
  try {
    list = (await api.episodes({ limit: 200 })).items;
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p></section>`;
    return;
  }
  if (!list.length) {
    container.innerHTML = `<section class="card">
      <h2 class="card-title">📖 精读练习</h2>
      <p class="empty">文库暂无内容，先去导入文章再练。</p>
      <p><a class="btn btn-sm" href="#/library">← 返回文库</a></p>
    </section>`;
    return;
  }
  const has = (id) => list.some((e) => e.id === id);
  const wanted = has(episodeId) ? episodeId : (has(lastEpisode()) ? lastEpisode() : list[0].id);

  container.innerHTML = `
    <section class="card reading-page">
      <div class="row-between">
        <div>
          <h2 class="card-title">📖 精读练习</h2>
          <p class="muted small">阅读题独立练习 · 结果只在本页展示，不计入五步训练</p>
        </div>
        <a class="btn btn-sm" href="#/library">← 返回文库</a>
      </div>
      <div class="row" style="margin-top:8px">
        <select id="readingEpSel" style="flex:1">
          ${list.map((e) => `<option value="${esc(e.id)}">${esc(e.title)}（${e.sentence_count}句）</option>`).join('')}
        </select>
      </div>
      <p class="small muted" id="readingSummary" style="margin:8px 0"></p>
      <div class="banner banner-info" id="readingEmpty" hidden>本篇暂无精读题，可直接听力练习。</div>
      <div id="readingPanelHost"></div>
    </section>
  `;

  const sel = container.querySelector('#readingEpSel');
  const host = container.querySelector('#readingPanelHost');
  const summaryEl = container.querySelector('#readingSummary');
  const emptyEl = container.querySelector('#readingEmpty');
  sel.value = wanted;

  // 当前实例引用（切篇/切页先清旧）：setDestroy 闭包读到的总是最新实例
  let cleanupPanel = null;
  let player = null;
  let range = null;
  let loadSeq = 0;   // 序号：丢弃快速连续切篇/切页后迟到的 lesson / 动态 import 结果

  /** 清理当前面板 + range + player（切篇与切页共用）。 */
  function teardown() {
    if (cleanupPanel) {
      try { cleanupPanel(); } catch (err) { console.error('精读面板清理失败', err); }
      cleanupPanel = null;
    }
    if (range) { range.destroy(); range = null; }
    if (player) { player.stop(); player = null; }
  }

  /** onDone 回调（instant 模式每题判分成功渐进回调一次）：只更新本页结果摘要；
   * 不写训练 flow，答案泄露控制由面板负责。 */
  function onDone(result) {
    const r = result && typeof result === 'object' ? result : {};
    const skipPart = (r.skipped ?? 0) > 0 ? ` · 跳过 ${r.skipped ?? 0}` : '';
    summaryEl.textContent = `本次精读：已答 ${r.answered ?? 0} / ${r.total ?? 0} · 答对 ${r.correct ?? 0}${skipPart}`;
  }

  /** 装载一篇：清旧 → 拉 lesson → 建唯一 Player/range → 挂 exercise-panel。 */
  async function loadLesson(epId) {
    const token = ++loadSeq;
    teardown();
    host.innerHTML = '<p class="muted small">加载中…</p>';
    summaryEl.textContent = '';

    let lesson;
    try {
      lesson = await api.lesson(epId);
    } catch (err) {
      if (token !== loadSeq) return;
      host.innerHTML = `<div class="banner banner-warn">课程加载失败：${esc(err.message)}</div>`;
      return;
    }
    if (token !== loadSeq) return;
    rememberEpisode(epId);

    const { sentences, assets, exercises } = lesson;
    const audioUrl = assets && assets.audio && assets.audio.url;
    const questions = (Array.isArray(exercises) ? exercises : [])
      .filter((e) => e && e.mode === 'reading');
    emptyEl.hidden = questions.length > 0;

    // 引擎层：本次装载唯一 Player + range（传输条与作答 UI 由面板负责）
    const p = new Player();
    p.setSentences(Array.isArray(sentences) ? sentences : []);
    p.setLoopSentence(false);
    if (audioUrl) p.load(audioUrl);
    player = p;
    range = createRange();

    host.innerHTML = '';
    try {
      const mod = await import('../training/exercise-panel.js');
      if (token !== loadSeq) return;   // 期间已切篇/切页：不挂载，新装载/销毁已接管清理
      const cleanup = mod.mountExercisePanel(host, {
        player: p,
        audio,
        range,
        api,
        questions,
        showTransport: true,
        stepId: 'reading',
        instant: true,   // 即时判分：单击选项/逐题「提交」/跳过 即时出分（面板内无统一提交按钮）
        onDone,
      });
      cleanupPanel = typeof cleanup === 'function' ? cleanup : null;
    } catch (err) {
      console.error('exercise-panel 加载失败', err);
      if (token !== loadSeq) return;
      host.innerHTML = `<div class="banner banner-warn">精读面板加载失败：${esc(err.message)}</div>`;
    }
  }

  sel.addEventListener('change', () => {
    loadLesson(sel.value).catch(toastErr);
  });

  await loadLesson(sel.value);

  // 切页销毁：作废未决装载 + 清当前面板/播放器（player/range 取最新实例）
  setDestroy(() => {
    loadSeq += 1;
    teardown();
  });
}
