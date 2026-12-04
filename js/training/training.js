// 训练页核心（五步训练）：#/training/:episodeId/:step。
// 职责：装载 lesson → 建唯一 Player/range/rows/flow/shortcuts；
// 五步软引导 stepper（完成✓/当前态/计数，不锁步）；切步只卸旧挂新（不重新拉 lesson/new Player）；
// history.replaceState 更新 hash 不触发 hashchange；唯一 setDestroy 统一清理。
// 查词、每步 UI 由各 step 模块负责：mount(ctx, host) → cleanup()。

import { api } from '../api.js';
import { Player } from '../player.js';
import { audio, setDestroy, rememberEpisode } from '../state.js';
import { getCachedToken } from '../class-cloud.js';
import { ttsSupported } from '../tts.js';
import { esc, toast } from '../util.js';
import { deriveLineWindows, padLineWindows } from './timing.js';
import { createFlow, TRAIN_STEPS, STEP_LABELS } from './flow.js';
import { createRange } from './range.js';
import { createShortcuts } from './shortcuts.js';
import { createPlayerBar } from './player-bar.js';

// 缺模块时给出可读占位（mountStep 统一报错兜底）。
const STEP_MODULES = {
  listening: () => import('./steps/listening.js'),
  listen: () => import('./steps/listen.js'),
  cloze: () => import('./steps/cloze.js'),
  shadow: () => import('./steps/shadow.js'),
  recall: () => import('./steps/recall.js'),
};

const CORE_CSS_KEY = 'trainingCoreCss';

/** 本地教师端：仅 127.0.0.1/localhost 且无学生 token。学生端/公网不显示教师向头部按钮。 */
function isLocalTeacher() {
  if (typeof location === 'undefined') return false;
  if (!['127.0.0.1', 'localhost'].includes(location.hostname)) return false;
  // 手机视口不显示教师向按钮（学生手机场景；教师端为桌面）
  if (typeof matchMedia === 'function' && matchMedia('(max-width:640px)').matches) return false;
  let token = '';
  try { token = getCachedToken(); } catch { token = ''; }
  return !token;
}

/** core.css 动态注入（不改 index.html），幂等。 */
function ensureCoreCss() {
  if (document.querySelector(`link[data-css="${CORE_CSS_KEY}"]`)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./core.css', import.meta.url).href;
  link.dataset.css = CORE_CSS_KEY;
  document.head.appendChild(link);
}

/** location.hash 末段解析 step：#/training/{id}/{step}。 */
export function stepFromHash() {
  const parts = String(location.hash || '').replace(/^#\//, '').split('/').filter(Boolean);
  const step = parts[parts.length - 1];
  return TRAIN_STEPS.includes(step) ? step : null;
}

/** lesson.sentences → 展平 rows（与 dictation 页同思路，句内行窗由 timing 推导）。 */
export function buildRows(lesson, hasAudio, { ttsPlayable = false } = {}) {
  const sentences = Array.isArray(lesson && lesson.sentences) ? lesson.sentences : [];
  // 行窗句尾缓冲（padLineWindows）：点读/听写切片到点即停，end_ms 偏紧会切掉最后词尾音
  const paddedWindows = padLineWindows(sentences.map((s) => deriveLineWindows(s)));
  const rows = [];
  sentences.forEach((s, si) => {
    const lines = Array.isArray(s.lines) && s.lines.length
      ? s.lines
      : [{ en: s.en, zh: s.zh }];
    const windows = paddedWindows[si];
    lines.forEach((line, li) => {
      const win = windows[li] || { startMs: 0, endMs: 0, playable: false };
      const lineObj = line && typeof line === 'object' ? line : {};
      rows.push({
        // 后端稳定 uid 优先（行级接口按 uid 寻址），缺失才回退本地合成键
        uid: lineObj.uid || `s${s.id}-l${li}`,
        idx: rows.length,
        sentenceId: s.id,
        sentenceIdx: si,
        lineIdx: li,
        en: String((line && line.en) ?? '') || String(s.en ?? ''),
        zh: String((line && line.zh) ?? '') || String(s.zh ?? ''),
        startMs: win.startMs,
        endMs: win.endMs,
        // TTS 模式：句有英文即可朗读（行时间轴属原声，不可用）；文件模式看原声行窗
        playable: ttsPlayable
          ? Boolean(String((line && line.en) ?? s.en ?? '').trim())
          : Boolean(hasAudio && win.playable),
        difficult: Boolean(lineObj.difficult ?? s.difficult),
        last_attempt: lineObj.last_attempt ?? s.last_attempt ?? null,
        cloze: (line && line.cloze) ?? s.cloze ?? null,
      });
    });
  });
  return rows;
}

export async function render(container, episodeId) {
  let lesson;
  try {
    lesson = await api.lesson(episodeId);
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p>
      <p><a class="btn btn-sm" href="#/library">← 返回文库</a></p></section>`;
    return;
  }
  if (!lesson || !Array.isArray(lesson.sentences) || !lesson.sentences.length) {
    container.innerHTML = `<section class="card"><p class="empty">该集暂无分句内容，无法训练。</p>
      <p><a class="btn btn-sm" href="#/library">← 返回文库</a></p></section>`;
    return;
  }
  rememberEpisode(episodeId);
  ensureCoreCss();

  const { episode, sentences, assets } = lesson;
  const audioUrl = assets && assets.audio && assets.audio.url;
  // 可用性判定：url 非空且带路径（'/media/…'、'https://…'）才算有原声；
  // 裸文件名（无 '/'，如 ingestion 存的 local_path）页面加载必 404，视为无音频。
  const hasAudio = Boolean(audioUrl) && String(audioUrl).includes('/');
  // 无音频篇目自动切 TTS 后端：浏览器支持 speechSynthesis 且有可朗读文本
  const useTTS = !hasAudio && ttsSupported()
    && Array.isArray(sentences) && sentences.some((s) => s && String(s.en || '').trim());

  // ---- 数据层：rows（引用保持不变，refreshLesson 原地重建）----
  const rows = buildRows(lesson, hasAudio, { ttsPlayable: useTTS });
  const rowByUid = new Map(rows.map((row) => [row.uid, row]));
  const firstRowOfSentence = new Map();
  rows.forEach((row) => {
    if (!firstRowOfSentence.has(row.sentenceIdx)) firstRowOfSentence.set(row.sentenceIdx, row.uid);
  });

  // ---- 引擎层：唯一 Player / range / flow / shortcuts ----
  const player = new Player();
  player.setSentences(sentences);
  player.setLoopSentence(false);   // 区间点读由 range 负责停点，禁止 tick 拉回段首
  if (hasAudio) {
    // 训练页后台预缓冲音频（283KB 小文件）：进入页面即拉流，点播放时通常已就绪。
    // 其他页面依赖默认 metadata，销毁时恢复，见 setDestroy。
    audio.preload = 'auto';
    window.__dlAudioPreload = audio.preload;   // 测试钩子：断言实际装载态
    player.load(audioUrl);
  } else if (useTTS) player.loadTTS(sentences);   // 无音频 → TTS 后端（逐句朗读）
  player.currentIdx = 0;

  const range = createRange(player);
  const flow = createFlow({ episodeId, api });
  // 后端 steps_json 与本地进度合并（时间戳新者胜），缺失时兜底旧 progress 对象
  flow.hydrate(lesson.progress?.steps_json || lesson.progress || {});

  // ---- UI 骨架 ----
  container.innerHTML = `
    <section class="card training-page">
      <div class="row-between training-head">
        <div class="training-title">
          <h2 class="card-title">${esc(episode.title)} · 五步训练</h2>
          <p class="muted small">${esc(episode.title_zh || '听力理解 → 精听 → 听写 → 跟读 → 复习')}</p>
        </div>
        ${isLocalTeacher() ? `<div class="row">
          <button class="btn btn-sm" id="trRefresh" type="button" title="重新拉取课程内容">刷新内容</button>
          <a class="btn btn-sm" href="#/library">← 文库</a>
        </div>` : ''}
      </div>
      <nav class="tr-stepper" id="trStepper" aria-label="训练步骤">
        ${TRAIN_STEPS.map((step, i) => `
          <button class="tr-step" data-step="${step}" type="button">
            <span class="tr-step-badge">${i + 1}</span>
            <span class="tr-step-label">${esc(STEP_LABELS[step])}</span>
            <span class="tr-step-count" data-count="${step}"></span>
          </button>`).join('<span class="tr-step-arrow" aria-hidden="true">→</span>')}
      </nav>
      <div class="tr-host" id="trHost"></div>
      <p class="small muted tr-keys">空格 整篇播放/暂停 · ← → ±5s · R 重听当前句 · L 循环 · H 标难句 · Z 中文显隐 · E 英文显隐</p>
    </section>
  `;

  const host = container.querySelector('#trHost');
  const stepperEl = container.querySelector('#trStepper');
  const keysEl = container.querySelector('.tr-keys');   // 快捷键提示行：复述步不需要（用户定案）

  // ---- ctx 状态 ----
  let currentUid = rows.length ? rows[0].uid : '';
  let showChinese = true;        // 精听双语默认开；各步可按需接管
  let showEnglish = true;        // 英文显隐与中文独立（E 键 / 头部按钮共用）
  let currentStep = 'listening';
  let stepCleanup = null;
  const subscribers = new Set();

  function emit(type, payload) {
    subscribers.forEach((fn) => {
      try { fn(type, payload); } catch (err) { console.error('订阅回调失败', err); }
    });
  }

  function renderStepper() {
    stepperEl.querySelectorAll('.tr-step').forEach((btn) => {
      const step = btn.dataset.step;
      const done = flow.isDone(step);
      btn.classList.toggle('done', done);
      btn.classList.toggle('current', step === currentStep);
      btn.querySelector('.tr-step-badge').textContent = done ? '✓' : String(TRAIN_STEPS.indexOf(step) + 1);
      const countEl = btn.querySelector('.tr-step-count');
      const detail = flow.state.steps[step] && flow.state.steps[step].detail;
      const n = detail && Number.isFinite(Number(detail.count)) ? Number(detail.count) : null;
      if (n === null) { countEl.textContent = ''; return; }
      // 听力理解步的计数单位是题数（detail.total），其余步骤是句数（rows.length）
      const denom = step === 'listening' && Number.isFinite(Number(detail.total))
        ? Number(detail.total) : rows.length;
      countEl.textContent = `${n}/${denom}`;
    });
  }

  // ---- step 装载/卸载：只换 host 内容，不重新拉 lesson / new Player ----
  async function mountStep(step) {
    if (stepCleanup) {
      try { stepCleanup(); } catch (err) { console.error('步骤清理失败', err); }
      stepCleanup = null;
    }
    range.stop();
    currentStep = step;
    // 听写步自带底部固定工具栏，与全局 player-bar 二选一（其余步骤不变）
    document.body.classList.toggle('training-cloze', step === 'cloze');
    if (keysEl) keysEl.hidden = step === 'recall';
    host.innerHTML = '<p class="muted small tr-loading">加载中…</p>';
    renderStepper();
    // 步骤深链：app.js 路由已包含 listening，刷新/书签均可直接恢复当前步
    history.replaceState(null, '', `#/training/${episodeId}/${step}`);
    emit('stepchange', { step });
    try {
      const mod = await STEP_MODULES[step]();
      if (!mod || typeof mod.mount !== 'function') throw new Error('步骤模块缺少 mount');
      host.innerHTML = '';
      const cleanup = mod.mount(ctx, host);
      stepCleanup = typeof cleanup === 'function' ? cleanup : null;
      // 底部播放器「中英显隐」只在有该功能的步骤显示（当前仅精听步有 tlEn/tlZh）
      playerBar.setLangAvailable(Boolean(host.querySelector('#tlEn, #tlZh')));
      renderStepper();
    } catch (err) {
      console.error(`步骤 ${step} 加载失败`, err);
      host.innerHTML = `<div class="banner banner-warn">「${esc(STEP_LABELS[step])}」步骤暂不可用：${esc(err.message)}</div>`;
      playerBar.setLangAvailable(false);
      stepCleanup = null;
    }
  }

  const ctx = {
    episode,
    lesson,
    rows,
    player,
    audio,
    api,
    range,
    flow,

    get currentUid() { return currentUid; },
    set currentUid(uid) { ctx.setCurrentUid(uid); },

    /** 当前步骤 id（底部播放器步骤行与顶部 stepper 共用）。 */
    get currentStep() { return currentStep; },

    getRow(uid) {
      return rowByUid.get(uid) || null;
    },

    /** 设置当前句：同步 player.currentIdx 供句级跟随；发 rowchange。 */
    setCurrentUid(uid) {
      if (!uid || !rowByUid.has(uid) || uid === currentUid) return;
      currentUid = uid;
      const row = rowByUid.get(uid);
      player.currentIdx = row.sentenceIdx;
      emit('rowchange', { uid, row });
    },

    /** 行点读统一入口：range 驱动（到点停/循环），切句自动停旧区间。
     *  TTS 后端：ms 时间轴不可用，直接按句下标朗读到句尾。 */
    playRow(row, { loop = false, onEnd } = {}) {
      if (!row) return;
      if (!row.playable) {
        toast('本句暂无音频时间信息，无法点读');
        return;
      }
      ctx.setCurrentUid(row.uid);
      if (player.isTTS()) {
        range.ttsPlay(row.sentenceIdx, { loop, onEnd });
        return;
      }
      range.play(row.startMs, row.endMs, { loop, onEnd });
    },

    /** 难句标记（行级：只切换当前 row）。失败回滚当前 row。 */
    toggleDifficult(row) {
      if (!row) return;
      const next = !row.difficult;
      row.difficult = next;
      emit('rowchange', { uid: row.uid, row, difficult: next });
      toast(next ? '已标记难句' : '已取消难句标记');
      if (typeof api.markLine !== 'function') return;   // api 由主 Agent 集成时提供
      Promise.resolve(api.markLine(row.uid, { difficult: next })).catch((err) => {
        row.difficult = !next;
        emit('rowchange', { uid: row.uid, row, difficult: !next });
        toast(`标记失败：${err.message || err}`);
      });
    },

    goStep(step) {
      if (!TRAIN_STEPS.includes(step) || step === currentStep) return;
      mountStep(step);
    },

    completeStep(step, detail = {}) {
      flow.complete(step, detail);
      renderStepper();
      emit('flowchange', { step });   // 底部播放器步骤行同步 done 勾色
    },

    /** 重新拉 lesson：原地重建 rows，保持当前句与当前步。 */
    async refreshLesson() {
      let fresh;
      try {
        fresh = await api.lesson(episodeId);
      } catch (err) {
        toast(`刷新失败：${err.message || err}`);
        return;
      }
      lesson.sentences = fresh.sentences;
      lesson.assets = fresh.assets;
      lesson.progress = fresh.progress;
      episode.title = fresh.episode.title;
      const freshAudioUrl = fresh.assets && fresh.assets.audio && fresh.assets.audio.url;
      const freshHasAudio = Boolean(freshAudioUrl) && String(freshAudioUrl).includes('/');
      const freshTTS = !freshHasAudio && ttsSupported()
        && Array.isArray(fresh.sentences)
        && fresh.sentences.some((s) => s && String(s.en || '').trim());
      const freshRows = buildRows(lesson, freshHasAudio, { ttsPlayable: freshTTS });
      rows.length = 0;
      rows.push(...freshRows);
      rowByUid.clear();
      firstRowOfSentence.clear();
      rows.forEach((row) => {
        rowByUid.set(row.uid, row);
        if (!firstRowOfSentence.has(row.sentenceIdx)) firstRowOfSentence.set(row.sentenceIdx, row.uid);
      });
      if (!rowByUid.has(currentUid)) currentUid = rows.length ? rows[0].uid : '';
      // 后端切换：refresh 后有原声 → 退出 TTS；仍无 → 保持/进入 TTS
      if (freshHasAudio) {
        audio.preload = 'auto';
        window.__dlAudioPreload = audio.preload;
        player.load(freshAudioUrl);            // 内部 _ttsExit
        player.setSentences(fresh.sentences);
      } else {
        if (!player.isTTS() && freshTTS) player.loadTTS(fresh.sentences);
        else player.setSentences(fresh.sentences);   // TTS 模式下重建估算时间轴
      }
      player.currentIdx = currentUid ? rowByUid.get(currentUid).sentenceIdx : 0;
      emit('rowschange', { rows });
      await mountStep(currentStep);   // 重新挂载当前步（保持 step 不变）
    },

    get showChinese() { return showChinese; },
    set showChinese(on) { showChinese = Boolean(on); emit('zhchange', { showChinese }); },

    toggleChinese() {
      showChinese = !showChinese;
      emit('zhchange', { showChinese });
    },

    get showEnglish() { return showEnglish; },
    set showEnglish(on) { showEnglish = Boolean(on); emit('enchange', { showEnglish }); },

    /** 英文显隐开关（E 键 / 精听头部按钮），与中文 Z 独立。 */
    toggleEnglish() {
      showEnglish = !showEnglish;
      emit('enchange', { showEnglish });
    },

    /** fn(type, payload)：type = rowchange | rowschange | stepchange | zhchange | enchange。 */
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  };

  // ---- 手机底部播放器（≤640px 显示；桌面由 CSS 隐藏，保留各步自带传输条）----
  // 挂在 body 上随步切换不重建，播放/进度/倍速/循环状态跨步骤保持。
  const playerBar = createPlayerBar(ctx);

  // ---- 引擎回调 ----
  // 整篇播放时句级跟随：把当前句带到该句首行；区间点读中（range.active）不抢高亮。
  player.onSentenceChange = (idx) => {
    if (range.active) return;
    const uid = firstRowOfSentence.get(idx);
    if (uid) ctx.setCurrentUid(uid);
  };

  const shortcuts = createShortcuts(ctx);

  stepperEl.addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('.tr-step') : null;
    if (!btn) return;
    ctx.goStep(btn.dataset.step);
  });
  const refreshBtn = container.querySelector('#trRefresh');
  if (refreshBtn) refreshBtn.addEventListener('click', () => ctx.refreshLesson());

  // ---- 初始步：hash step 优先，否则默认落在听力理解步（点导航进训练页即从听力理解开始）----
  const initialStep = stepFromHash() || 'listening';
  setDestroy(() => {
    if (stepCleanup) {
      try { stepCleanup(); } catch (err) { console.error('步骤清理失败', err); }
      stepCleanup = null;
    }
    playerBar.destroy();
    document.body.classList.remove('training-cloze');
    subscribers.clear();
    shortcuts.destroy();
    range.destroy();
    player.stop();
    // 恢复全局 audio 的默认预加载策略，避免影响其他页面（study 等）。
    audio.preload = 'metadata';
    window.__dlAudioPreload = audio.preload;
  });

  await mountStep(initialStep);
}
