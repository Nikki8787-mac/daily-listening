// 播放引擎：封装唯一 audio 元素，负责句子同步、循环、AB 复读、句间暂停。
// UI 层（study 页）通过回调接收 tick / 句子切换 / 模式变化事件。

import { audio } from './state.js';

export class Player {
  constructor() {
    this.sentences = [];      // [{id, idx, en, zh, start_ms, end_ms, ...}]
    this.currentIdx = -1;
    this.loopSentence = false;
    this.loopLeft = null;     // null=∞，数字=剩余循环次数（含当前这一遍）
    this.interPauseMs = 0;
    this.ab = { a: null, b: null };
    this.onSentenceChange = null;
    this.onTick = null;
    this.onModeChange = null;
    this._interTimer = null;
    this._interArmed = false;

    // 实例绑定，stop 时成对移除，避免反复进出精听页在共享 audio 上累积监听
    this._onTimeUpdate = () => this._tick();
    this._onSeeked = () => { this._interArmed = false; };
    audio.addEventListener('timeupdate', this._onTimeUpdate);
    audio.addEventListener('seeked', this._onSeeked);
  }

  // ---- 装载 ----
  load(url) {
    if (audio.getAttribute('src') !== url) {
      audio.setAttribute('src', url);
      audio.load();
    }
  }

  setSentences(list) {
    this.sentences = list || [];
    this.currentIdx = -1;
    this.clearAB();
    this.setLoopSentence(false);
  }

  hasAudio() { return Boolean(audio.getAttribute('src')); }

  durationMs() {
    return Number.isFinite(audio.duration) ? audio.duration * 1000 : 0;
  }

  nowMs() { return audio.currentTime * 1000; }

  // ---- 基础控制 ----
  async togglePlay() {
    if (!this.hasAudio()) return false;
    if (audio.paused) {
      this._clearInterTimer();
      try { await audio.play(); } catch (err) { console.error('播放失败', err); return false; }
    } else {
      audio.pause();
    }
    return true;
  }

  seekMs(ms) {
    if (!this.hasAudio()) return;
    const clamped = Math.max(0, ms);
    this._interArmed = false;
    this._clearInterTimer();
    audio.currentTime = clamped / 1000;
    this._tick();
  }

  nudge(deltaMs) { this.seekMs(this.nowMs() + deltaMs); }

  setRate(rate) { audio.playbackRate = rate; }

  // ---- 句子导航 ----
  gotoSentence(idx, { play = true } = {}) {
    const s = this.sentences[idx];
    if (!s) return;
    this.currentIdx = idx;
    this._resetLoop();
    this.seekMs(s.start_ms);
    if (this.onSentenceChange) this.onSentenceChange(idx);
    if (play && audio.paused) this.togglePlay();
  }

  nextSentence() { this.gotoSentence(Math.min(this.currentIdx + 1, this.sentences.length - 1)); }
  prevSentence() { this.gotoSentence(Math.max(this.currentIdx - 1, 0)); }

  /** 二分查找当前时间所在句。 */
  idxAt(ms) {
    const list = this.sentences;
    if (!list.length) return -1;
    let lo = 0, hi = list.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].start_ms <= ms) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans;
  }

  /** 句子的有效结束点（时间轴缺失时用下一句起点兜底）。 */
  endOf(idx) {
    const s = this.sentences[idx];
    if (!s) return Infinity;
    if (s.end_ms > s.start_ms) return s.end_ms;
    const next = this.sentences[idx + 1];
    return next ? next.start_ms : Infinity;
  }

  // ---- 循环 / AB ----
  setLoopSentence(on, count = null) {
    this.loopSentence = on;
    this.loopLeft = on ? count : null;
    if (on) this.clearAB();
    if (this.onModeChange) this.onModeChange();
  }

  setLoopCount(count) {
    if (this.loopSentence) this.loopLeft = count;
  }

  _resetLoop() {
    // 重新进入句子时循环次数不重置（由 UI 决定），只清除句间暂停状态
    this._interArmed = false;
  }

  markA() {
    this.ab.a = Math.round(this.nowMs());
    if (this.ab.b !== null && this.ab.b <= this.ab.a) this.ab.b = null;
    this.setLoopSentence(false);
    if (this.onModeChange) this.onModeChange();
    return this.ab.a;
  }

  markB() {
    if (this.ab.a === null) return null;
    const t = Math.round(this.nowMs());
    if (t <= this.ab.a) return null;
    this.ab.b = t;
    this.setLoopSentence(false);
    if (this.onModeChange) this.onModeChange();
    return this.ab.b;
  }

  clearAB() {
    this.ab.a = null;
    this.ab.b = null;
    if (this.onModeChange) this.onModeChange();
  }

  // ---- 内部 ----
  _clearInterTimer() {
    if (this._interTimer) {
      clearTimeout(this._interTimer);
      this._interTimer = null;
    }
  }

  _tick() {
    const t = this.nowMs();
    const idx = this.sentences.length ? this.idxAt(t) : -1;

    if (idx !== this.currentIdx && idx !== -1) {
      this.currentIdx = idx;
      if (this.onSentenceChange) this.onSentenceChange(idx);
    }

    // AB 循环：到 B 回 A
    if (this.ab.b !== null && this.ab.a !== null && t >= this.ab.b) {
      this.seekMs(this.ab.a);
      return;
    }

    // 单句循环：到句尾回句首
    if (this.loopSentence && this.currentIdx >= 0 && t >= this.endOf(this.currentIdx)) {
      if (this.loopLeft !== null) {
        this.loopLeft -= 1;
        if (this.loopLeft <= 0) {
          this.setLoopSentence(false);
          this.gotoSentence(Math.min(this.currentIdx + 1, this.sentences.length - 1));
          if (this.onTick) this.onTick(t);
          return;
        }
      }
      const s = this.sentences[this.currentIdx];
      audio.currentTime = s.start_ms / 1000;
      if (this.onTick) this.onTick(t);
      return;
    }

    // 句间暂停：当前句播完（正常模式）→ 暂停 N 秒后播下一句
    const end = this.endOf(this.currentIdx);
    if (
      !audio.paused && !this.loopSentence && this.ab.b === null &&
      this.interPauseMs > 0 && this.currentIdx >= 0 &&
      t >= end && !this._interArmed && this.sentences[this.currentIdx + 1]
    ) {
      this._interArmed = true;
      audio.pause();
      const next = this.currentIdx + 1;
      this._interTimer = setTimeout(() => {
        this._interTimer = null;
        this.gotoSentence(next);
      }, this.interPauseMs);
    }

    if (this.onTick) this.onTick(t);
  }

  stop() {
    this._clearInterTimer();
    audio.pause();
    audio.removeEventListener('timeupdate', this._onTimeUpdate);
    audio.removeEventListener('seeked', this._onSeeked);
    this.onTick = null;
    this.onSentenceChange = null;
    this.onModeChange = null;
  }
}
