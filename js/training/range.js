// 区间播放控制器：任意 [startMs,endMs] 播放 / 到点暂停 / 无限或指定次数循环。
// 直接驱动共享 audio（state.js），不触碰 Player.loopSentence / AB，避免与精听页逻辑互踩。
// 停止检查走 RAF + timeupdate 双路径：后台标签页 RAF 被节流时仍能停句 / 回环。
// 同一控制器同一时刻只有一个活动区间：再次 play 自动取消旧区间（切换句即停旧 range）。

import { audio } from '../state.js';

export function createRange() {
  let active = null;      // { startMs, endMs, onEnd, left }  left=Infinity(∞) 或剩余遍数
  let prefLoop = false;   // range.loop：当前循环偏好（toggleLoop 翻转的即它）
  let rafId = 0;
  let internalSeek = false;

  function normalizeLoop(loop) {
    if (loop === true || loop === Infinity) return Infinity;
    const n = Number(loop);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 1;
  }

  function cancelRaf() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  /** 结束当前区间：到点暂停，触发 onEnd（仅非循环自然结束时）。 */
  function finish(fireEnd = true) {
    const done = active;
    active = null;
    cancelRaf();
    if (!audio.paused) audio.pause();
    if (done && fireEnd && typeof done.onEnd === 'function') done.onEnd();
    return Boolean(done);
  }

  /** 停止检查：RAF 与 timeupdate 双路径共同调用。返回 true 表示区间已了结。 */
  function check() {
    if (!active) return true;
    const t = audio.currentTime * 1000;
    if (!audio.paused && (audio.ended || t >= active.endMs)) {
      if (active.left > 1) {
        active.left -= 1;
        internalSeek = true;
        audio.currentTime = active.startMs / 1000;
        audio.play().catch((err) => console.error('播放失败', err));
        return false;
      }
      finish();
      return true;
    }
    return false;
  }

  function rafTick() {
    rafId = 0;
    if (!active || check()) return;
    rafId = requestAnimationFrame(rafTick);
  }

  const onTimeUpdate = () => {
    if (check() || !active) {
      cancelRaf();
      return;
    }
    if (!rafId) rafId = requestAnimationFrame(rafTick);
  };

  const onEnded = () => {
    // 循环到音频自然结尾：回起点续播；否则按普通结束处理。
    if (active && active.left > 1 && audio.ended) {
      active.left -= 1;
      internalSeek = true;
      audio.currentTime = active.startMs / 1000;
      audio.play().catch((err) => console.error('播放失败', err));
      return;
    }
    finish();
  };

  const onSeeked = () => {
    if (internalSeek) { internalSeek = false; return; }
    if (!active) return;
    const t = audio.currentTime * 1000;
    // 外部 seek 落在区间外：视为放弃当前区间，静默取消（不触发 onEnd）。
    if (t < active.startMs - 50 || t > active.endMs + 50) finish(false);
  };

  audio.addEventListener('timeupdate', onTimeUpdate);
  audio.addEventListener('ended', onEnded);
  audio.addEventListener('seeked', onSeeked);

  return {
    /** 播放 [startMs, endMs]。loop: false/次数/true(∞)。返回 cancel 函数。 */
    play(startMs, endMs, { loop = false, onEnd } = {}) {
      const s = Math.max(0, Math.round(startMs) || 0);
      let e = Math.round(endMs) || 0;
      if (e <= s) e = s + 300;
      active = {
        startMs: s,
        endMs: e,
        onEnd: typeof onEnd === 'function' ? onEnd : null,
        left: normalizeLoop(loop),
      };
      cancelRaf();
      internalSeek = true;
      audio.currentTime = s / 1000;
      rafId = requestAnimationFrame(rafTick);
      audio.play().catch((err) => console.error('播放失败', err));
      return () => this.stop();
    },

    /** 停止当前区间（到点即停语义：暂停在当前位置），不触发 onEnd。 */
    stop() {
      finish(false);
    },

    /** 翻转循环偏好并应用到活动区间；返回新状态（true=∞ / false=单遍）。 */
    toggleLoop() {
      prefLoop = !prefLoop;
      if (active) active.left = prefLoop ? Infinity : 1;
      return prefLoop;
    },

    get loop() { return prefLoop; },
    set loop(on) { prefLoop = Boolean(on); if (active) active.left = prefLoop ? Infinity : 1; },

    /** 是否有活动区间。 */
    get active() { return Boolean(active); },

    /** 页面销毁：解除 audio 监听，停 RAF，不触发 onEnd。 */
    destroy() {
      finish(false);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('seeked', onSeeked);
    },
  };
}
