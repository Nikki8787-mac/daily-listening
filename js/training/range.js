// 区间播放控制器：任意 [startMs,endMs] 播放 / 到点暂停 / 无限或指定次数循环。
// 直接驱动共享 audio（state.js），不触碰 Player.loopSentence / AB，避免与精听页逻辑互踩。
// 停止检查走 RAF + timeupdate 双路径：后台标签页 RAF 被节流时仍能停句 / 回环。
// 同一控制器同一时刻只有一个活动区间：再次 play 自动取消旧区间（切换句即停旧 range）。
// TTS 后端（player.isTTS()）：走 ttsPlay/ttsPlaySentence 按句朗读退化——
// 行时间轴属于原声音频（无音频篇目不可用），ms 无法映射朗读进度，点读按句下标直达；
// RAF/timeupdate 路径不启用（无 audio 事件），active 语义与文件模式一致（stop/onEnd）。

import { audio } from '../state.js';

export function createRange(player) {
  let active = null;      // { startMs, endMs, onEnd, left } 或 TTS { si, onEnd, left, tts:true }
  let prefLoop = false;   // range.loop：当前循环偏好（toggleLoop 翻转的即它）
  let rafId = 0;
  let internalSeek = false;
  const isTTS = () => Boolean(player && player.isTTS());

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
    if (done && done.tts) {
      // TTS：停朗读由调用方（stop/ttsPlay）先行处理，这里只收区间状态
      if (done.onEnd && fireEnd) { try { done.onEnd(); } catch (err) { console.error(err); } }
      return Boolean(done);
    }
    if (!audio.paused) audio.pause();
    if (done && fireEnd && typeof done.onEnd === 'function') done.onEnd();
    return Boolean(done);
  }

  /** TTS 点读自然结束（player 播到句尾回调）：清区间再触发 onEnd。 */
  function ttsFinish() {
    const done = active;
    active = null;
    cancelRaf();
    if (done && typeof done.onEnd === 'function') {
      try { done.onEnd(); } catch (err) { console.error(err); }
    }
    return Boolean(done);
  }

  /** 停止检查：RAF 与 timeupdate 双路径共同调用。返回 true 表示区间已了结。 */
  function check() {
    if (!active) return true;
    if (active.tts) return false;   // TTS 区间的了结由 player onEnd 回调收口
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
    if (active && !active.tts && active.left > 1 && audio.ended) {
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
    if (active.tts) return;   // TTS 无 audio seek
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
      cancelRaf();
      if (isTTS()) {
        // TTS 兜底路径：正常点读走 ttsPlay（句下标），ms 进来退化为"该 ms 所在句"
        const si = player.idxAt(s);
        active = {
          si: Math.max(0, si),
          onEnd: typeof onEnd === 'function' ? onEnd : null,
          left: normalizeLoop(loop),
          tts: true,
        };
        player.ttsPlaySentence(active.si, {
          loop: active.left === Infinity,
          onEnd: () => ttsFinish(),
        });
        return () => this.stop();
      }
      active = {
        startMs: s,
        endMs: e,
        onEnd: typeof onEnd === 'function' ? onEnd : null,
        left: normalizeLoop(loop),
      };
      internalSeek = true;
      audio.currentTime = s / 1000;
      rafId = requestAnimationFrame(rafTick);
      audio.play().catch((err) => console.error('播放失败', err));
      return () => this.stop();
    },

    /** TTS 点读入口：朗读第 si 句到句尾（loop=∞ 循环该句）。 */
    ttsPlay(si, { loop = false, onEnd } = {}) {
      if (!isTTS()) return;
      cancelRaf();
      active = {
        si: Math.max(0, Number.isInteger(si) ? si : 0),
        onEnd: typeof onEnd === 'function' ? onEnd : null,
        left: normalizeLoop(loop),
        tts: true,
      };
      player.ttsPlaySentence(active.si, {
        loop: active.left === Infinity,
        onEnd: () => ttsFinish(),
      });
    },

    /** 停止当前区间（到点即停语义：暂停在当前位置），不触发 onEnd。 */
    stop() {
      const done = active;
      if (done && done.tts) {
        active = null;
        cancelRaf();
        if (player && typeof player.ttsStopSentence === 'function') player.ttsStopSentence();
        return;
      }
      finish(false);
    },

    /** 翻转循环偏好并应用到活动区间；返回新状态（true=∞ / false=单遍）。 */
    toggleLoop() {
      prefLoop = !prefLoop;
      if (active) {
        active.left = prefLoop ? Infinity : 1;
        if (active.tts && isTTS()) {
          // TTS 队列无法热切循环：按新偏好重播当前句区间
          player.ttsPlaySentence(active.si, {
            loop: prefLoop,
            onEnd: () => ttsFinish(),
          });
        }
      }
      return prefLoop;
    },

    get loop() { return prefLoop; },
    set loop(on) {
      prefLoop = Boolean(on);
      if (active) {
        active.left = prefLoop ? Infinity : 1;
        if (active.tts && isTTS()) {
          player.ttsPlaySentence(active.si, { loop: prefLoop, onEnd: () => ttsFinish() });
        }
      }
    },

    /** 是否有活动区间。 */
    get active() { return Boolean(active); },

    /** 页面销毁：解除 audio 监听，停 RAF，不触发 onEnd。 */
    destroy() {
      if (active && active.tts) {
        const done = active;
        active = null;
        if (player && typeof player.ttsStopSentence === 'function') player.ttsStopSentence();
        return;
      }
      finish(false);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('seeked', onSeeked);
    },
  };
}

