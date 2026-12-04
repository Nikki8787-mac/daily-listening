// 训练页手机底部固定可折叠播放器（≤640px 显示；桌面隐藏，保留各步自带传输条）。
// 五步共用：元素挂在 body 上，切步不重建，播放/进度/倍速/循环状态跨步骤保持。
// 数据源统一走 ctx.player / ctx.range / ctx.audio，不接管各步的 player.onTick。
// 状态：expanded / collapsed（默认展开，localStorage 'dl:player:collapsed' 记忆）。
// 键盘弹起（body.kb-open）时由 core.css 隐藏本播放器，避免与 --vk-height 预留冲突。

import { fmtMs, PLAYBACK_RATES, snapToNearest, toast } from '../util.js';
import { TRAIN_STEPS, STEP_LABELS, STEP_SHORT_LABELS } from './flow.js';

const COLLAPSED_KEY = 'dl:player:collapsed';
const RATE_KEY = 'dl:training:rate';
const POLL_MS = 300;
const CIRCLED = ['①', '②', '③', '④', '⑤'];

export function readCollapsed(storage) {
  try { return storage?.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
}

export function writeCollapsed(storage, collapsed) {
  try { storage?.setItem(COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* ignore */ }
}

/** 手机播放器步骤行纯 HTML：紧凑药丸（序号徽标 + 短标签）。状态（done/current）由 syncSteps 更新。 */
export function stepRowHtml() {
  return TRAIN_STEPS.map((step, i) => `
        <button type="button" class="dl-mp-step" data-step="${step}" title="${STEP_LABELS[step]}">
          <span class="dl-mp-step-badge">${CIRCLED[i]}</span>
          <span class="dl-mp-step-text">${STEP_SHORT_LABELS[step]}</span>
        </button>`).join('');
}

/** 折叠态迷你条当前步骤文案：「② 精听」；未知步骤回退占位。 */
export function miniStepText(step) {
  const idx = TRAIN_STEPS.indexOf(step);
  if (idx < 0) return '步骤';
  return `${CIRCLED[idx]} ${STEP_SHORT_LABELS[step]}`;
}

/** 纯 HTML：测试可直接断言关键控件（data-role）。 */
export function playerBarHtml() {
  return `
    <div class="dl-mp-expanded">
      <div class="dl-mp-funcs">
        <button type="button" class="dl-mp-func" data-role="loop" title="区间循环开关">循环</button>
        <select class="dl-mp-rate" data-role="rate" title="倍速">
          ${PLAYBACK_RATES.map((r) => `<option value="${r}">${r}x</option>`).join('')}
        </select>
        <button type="button" class="dl-mp-func" data-role="lang" title="中文/英文显隐" style="display:none">中英</button>
        <button type="button" class="dl-mp-func" data-role="collapse" title="收起播放器">⌄ 收起</button>
      </div>
      <div class="dl-mp-steps" data-role="steps" role="group" aria-label="训练步骤">
        ${stepRowHtml()}
      </div>
      <input type="range" class="dl-mp-seek" data-role="seek" min="0" max="0" step="0.05"
             value="0" aria-label="播放进度">
      <div class="dl-mp-time"><span data-role="time">0:00 / 0:00</span></div>
      <div class="dl-mp-ctrls">
        <button type="button" data-role="prev" title="上一句">⏮</button>
        <button type="button" data-role="back" title="后退 5 秒">−5s</button>
        <button type="button" class="dl-mp-play" data-role="play" title="播放/暂停">▶</button>
        <button type="button" data-role="fwd" title="前进 5 秒">+5s</button>
        <button type="button" data-role="next" title="下一句">⏭</button>
      </div>
    </div>
    <div class="dl-mp-mini">
      <button type="button" class="dl-mp-stepbtn" data-role="mini-step" title="切换训练步骤">① 听力 ▾</button>
      <button type="button" class="dl-mp-play" data-role="mini-play" title="播放/暂停">▶</button>
      <input type="range" class="dl-mp-seek" data-role="mini-seek" min="0" max="0" step="0.05"
             value="0" aria-label="播放进度">
      <span class="dl-mp-mini-time" data-role="mini-time">0:00 / 0:00</span>
      <button type="button" class="dl-mp-expand" data-role="expand" title="展开播放器">⌃</button>
    </div>
  `;
}

/**
 * 创建并挂载底部播放器。返回 { setLangAvailable, setCollapsed, destroy }。
 * ctx 为 training.js 的 ctx（player/range/audio/subscribe/showEnglish/showChinese）。
 */
export function createPlayerBar(ctx, {
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
} = {}) {
  const el = document.createElement('div');
  el.className = 'dl-mp';
  el.dataset.state = readCollapsed(storage) ? 'collapsed' : 'expanded';
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', '底部播放器');
  el.innerHTML = playerBarHtml();
  document.body.appendChild(el);
  document.body.classList.add('training-has-mp');

  const $ = (sel) => el.querySelector(sel);
  const $$ = (sel) => [...el.querySelectorAll(sel)];
  const seekEls = $$('[data-role="seek"], [data-role="mini-seek"]');
  const timeEls = $$('[data-role="time"], [data-role="mini-time"]');
  const playBtns = $$('[data-role="play"], [data-role="mini-play"]');
  const loopBtn = $('[data-role="loop"]');
  const rateSel = $('[data-role="rate"]');
  const langBtn = $('[data-role="lang"]');
  const stepsEl = $('[data-role="steps"]');
  const miniStepBtn = $('[data-role="mini-step"]');

  let seeking = false;
  let pollId = 0;
  let ro = null;

  // ---- 尺寸 → body 底部预留（展开/折叠高度不同） ----
  function measure() {
    const h = el.offsetHeight || 0;
    document.documentElement.style.setProperty('--dl-mp-h', `${h}px`);
  }

  // ---- 时间/进度/按钮同步 ----
  function syncTime(t) {
    const dur = ctx.player.durationMs();
    const text = `${fmtMs(t)} / ${fmtMs(dur)}`;
    timeEls.forEach((node) => { node.textContent = text; });
    if (!seeking) {
      seekEls.forEach((node) => {
        node.max = dur > 0 ? String(dur / 1000) : '0';
        node.value = String(Math.max(0, t || 0) / 1000);
      });
    }
  }

  function syncPlayBtn() {
    const label = ctx.player.isPaused() ? '▶' : '⏸';
    playBtns.forEach((node) => { node.textContent = label; });
  }

  function syncLoop() {
    loopBtn.classList.toggle('on', Boolean(ctx.range.loop));
    loopBtn.setAttribute('aria-pressed', String(Boolean(ctx.range.loop)));
  }

  function syncLang() {
    if (langBtn.style.display === 'none') return;
    langBtn.classList.toggle('on', Boolean(ctx.showEnglish && ctx.showChinese));
    langBtn.setAttribute('aria-pressed', String(Boolean(ctx.showEnglish && ctx.showChinese)));
  }

  /** 五步步骤行状态：当前=实色、已完成=勾色、未到=灰；迷你条同步当前步名。 */
  function syncSteps() {
    const current = ctx.currentStep || '';
    stepsEl.querySelectorAll('.dl-mp-step').forEach((btn) => {
      const step = btn.dataset.step;
      const done = Boolean(ctx.flow && ctx.flow.isDone(step));
      btn.classList.toggle('done', done);
      btn.classList.toggle('current', step === current);
      btn.setAttribute('aria-current', step === current ? 'step' : 'false');
      const badge = btn.querySelector('.dl-mp-step-badge');
      badge.textContent = done ? '✓' : CIRCLED[TRAIN_STEPS.indexOf(step)];
    });
    miniStepBtn.textContent = `${miniStepText(current)} ▾`;
  }

  function setCollapsed(collapsed) {
    el.dataset.state = collapsed ? 'collapsed' : 'expanded';
    writeCollapsed(storage, collapsed);
    requestAnimationFrame(measure);
  }

  function setLangAvailable(available) {
    langBtn.style.display = available ? '' : 'none';
    if (available) syncLang();
  }

  // ---- 播放控制（与各步传输条同语义） ----
  function toggleWhole() {
    if (ctx.player.isPaused()) {
      ctx.range.stop();
      ctx.player.togglePlay();
    } else {
      ctx.player.togglePlay();
    }
  }

  const onPrev = () => { ctx.range.stop(); ctx.player.prevSentence(); };
  const onNext = () => { ctx.range.stop(); ctx.player.nextSentence(); };
  const onBack = () => { ctx.range.stop(); ctx.player.nudge(-5000); };
  const onFwd = () => { ctx.range.stop(); ctx.player.nudge(5000); };
  const onPlay = () => toggleWhole();

  const onSeekInput = (event) => {
    seeking = true;
    const value = event.target.value;
    seekEls.forEach((node) => { if (node !== event.target) node.value = value; });
    const t = (parseFloat(value) || 0) * 1000;
    const dur = ctx.player.durationMs();
    timeEls.forEach((node) => { node.textContent = `${fmtMs(t)} / ${fmtMs(dur)}`; });
  };
  const onSeekChange = (event) => {
    seeking = false;
    ctx.range.stop();
    ctx.player.seekMs((parseFloat(event.target.value) || 0) * 1000);
    syncTime(ctx.player.nowMs());
  };

  const onRateChange = () => {
    const rate = parseFloat(rateSel.value) || 1;
    ctx.player.setRate(rate);
    try { storage?.setItem(RATE_KEY, String(rate)); } catch { /* ignore */ }
    toast(`倍速 ${rate}x`);
  };

  const onLoop = () => {
    const on = ctx.range.toggleLoop();
    syncLoop();
    toast(on ? '区间循环：开（∞）' : '区间循环：关');
  };

  const onLang = () => {
    const bothOn = Boolean(ctx.showEnglish && ctx.showChinese);
    if (bothOn) {
      if (ctx.showEnglish) ctx.showEnglish = false;
      if (ctx.showChinese) ctx.showChinese = false;
    } else {
      if (!ctx.showEnglish) ctx.showEnglish = true;
      if (!ctx.showChinese) ctx.showChinese = true;
    }
    syncLang();
  };

  const onCollapse = () => setCollapsed(true);
  const onExpand = () => setCollapsed(false);

  // 步骤切换：复用 training.js 的 ctx.goStep（同顶部 stepper 语义，切步不重建播放器）。
  const onStepClick = (event) => {
    const btn = event.target instanceof Element ? event.target.closest('.dl-mp-step') : null;
    if (!btn) return;
    ctx.goStep(btn.dataset.step);
  };

  // 折叠态迷你条：展开播放器并把焦点定位到当前步，便于继续切换。
  const onMiniStep = () => {
    setCollapsed(false);
    requestAnimationFrame(() => {
      const current = stepsEl.querySelector('.dl-mp-step.current') || stepsEl.querySelector('.dl-mp-step');
      if (current && typeof current.focus === 'function') current.focus({ preventScroll: true });
    });
  };

  const onAudioState = () => {
    syncPlayBtn();
    syncTime(ctx.player.nowMs());
  };

  seekEls.forEach((node) => {
    node.addEventListener('input', onSeekInput);
    node.addEventListener('change', onSeekChange);
  });
  $$('[data-role="play"], [data-role="mini-play"]').forEach((node) => node.addEventListener('click', onPlay));
  $('[data-role="prev"]').addEventListener('click', onPrev);
  $('[data-role="next"]').addEventListener('click', onNext);
  $('[data-role="back"]').addEventListener('click', onBack);
  $('[data-role="fwd"]').addEventListener('click', onFwd);
  loopBtn.addEventListener('click', onLoop);
  rateSel.addEventListener('change', onRateChange);
  langBtn.addEventListener('click', onLang);
  $('[data-role="collapse"]').addEventListener('click', onCollapse);
  $('[data-role="expand"]').addEventListener('click', onExpand);
  stepsEl.addEventListener('click', onStepClick);
  miniStepBtn.addEventListener('click', onMiniStep);
  ctx.audio.addEventListener('play', onAudioState);
  ctx.audio.addEventListener('pause', onAudioState);
  ctx.audio.addEventListener('ended', onAudioState);
  ctx.audio.addEventListener('loadedmetadata', onAudioState);

  // 初始倍速（与各步传输条共用键；非法/缺失回 1，旧档吸附到最近统一档位）
  let savedRate = 1;
  try {
    const parsed = parseFloat(storage?.getItem(RATE_KEY));
    if (Number.isFinite(parsed)) savedRate = snapToNearest(parsed, PLAYBACK_RATES);
  } catch { /* ignore */ }
  rateSel.value = String(savedRate);
  ctx.player.setRate(savedRate);

  const unsub = ctx.subscribe((type) => {
    if (type === 'zhchange' || type === 'enchange') syncLang();
    else if (type === 'stepchange' || type === 'flowchange') syncSteps();
  });

  syncPlayBtn();
  syncTime(ctx.player.nowMs());
  syncLoop();
  syncLang();
  syncSteps();
  measure();
  ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  if (ro) ro.observe(el);
  window.addEventListener('resize', measure);
  pollId = setInterval(() => {
    if (!el.isConnected || el.getClientRects().length === 0) return;   // 桌面隐藏时不空转
    if (!seeking) syncTime(ctx.player.nowMs());
    syncPlayBtn();
    syncLoop();
  }, POLL_MS);

  return {
    element: el,
    setLangAvailable,
    setCollapsed,
    destroy() {
      if (pollId) { clearInterval(pollId); pollId = 0; }
      if (ro) { ro.disconnect(); ro = null; }
      window.removeEventListener('resize', measure);
      unsub();
      ctx.audio.removeEventListener('play', onAudioState);
      ctx.audio.removeEventListener('pause', onAudioState);
      ctx.audio.removeEventListener('ended', onAudioState);
      ctx.audio.removeEventListener('loadedmetadata', onAudioState);
      stepsEl.removeEventListener('click', onStepClick);
      miniStepBtn.removeEventListener('click', onMiniStep);
      el.remove();
      document.body.classList.remove('training-has-mp');
      document.documentElement.style.removeProperty('--dl-mp-h');
    },
  };
}
