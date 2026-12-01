// 播放引擎：双后端封装，公开接口保持不变。
// 文件后端：唯一 audio 元素（state.js），负责句子同步、循环、AB 复读、句间暂停。
//   —— hasAudio=true 的篇目走文件后端，行为与改造前逐字节一致。
// TTS 后端：speechSynthesis（tts.js）逐句朗读，服务无音频篇目（training.js 判定后
//   调 loadTTS 进入）。估算时间轴（句时长=词数×均值，首读实测回填校准）支撑
//   durationMs/nowMs/seekMs/进度条；点读（range.ttsPlay）按句播放。
//   TTS 播放起停在共享 audio 元素上派发合成 play/pause/ended 事件：
//   checkin-reporter 打点器与各步传输条按钮监听零改动兼容（audio 无 src，
//   合成事件不会与原生事件重叠）。
// UI 层通过回调接收 tick / 句子切换 / 模式变化事件。

import { audio } from './state.js';
import { speakQueue } from './tts.js';

/** TTS 首遍估算：rate=1 时每词朗读毫秒（实测回填后按均值校准）。 */
const TTS_MS_PER_WORD = 340;
/** TTS 播放中进度 tick 节拍。 */
const TTS_TICK_MS = 500;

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

    // ---- TTS 后端状态（_ttsMode=false 时完全闲置，不影响文件后端）----
    this._ttsMode = false;
    this._ttsCtl = null;        // speakQueue 控制器
    this._ttsItems = [];        // [{text, words}]
    this._ttsNorm = [];         // 每句实测时长（归一 rate=1，null=未测）
    this._ttsStart = [];        // 估算时间轴：每句起点 ms
    this._ttsDur = [];          // 估算时间轴：每句时长 ms
    this._ttsRate = 1;
    this._ttsPlaying = false;
    this._ttsPaused = false;
    this._ttsPending = 0;       // play()/resume() 的起始句下标
    this._ttsRange = null;      // 点读区间 {si, loop, onEnd}（range.js 驱动），null=整篇
    this._ttsTickTimer = null;  // 500ms 进度 tick
    this._ttsSentT0 = 0;        // 当前句朗读开始墙钟
    this._ttsPauseAt = 0;       // 最近一次暂停时刻墙钟
    this._ttsPauseAccum = 0;    // 当前句内累计暂停 ms
    this._ttsRateUsed = 1;      // 当前句 utterance 使用的倍速（实测归一用）
    this._ttsRestartTimer = null; // 点读循环重播（cancel 后隔拍防丢音）

    // 实例绑定，stop 时成对移除，避免反复进出精听页在共享 audio 上累积监听
    this._onTimeUpdate = () => this._tick();
    this._onSeeked = () => { this._interArmed = false; };
    audio.addEventListener('timeupdate', this._onTimeUpdate);
    audio.addEventListener('seeked', this._onSeeked);
  }

  // ---- 装载 ----
  load(url) {
    if (this._ttsMode) this._ttsExit();   // 有文件可播时退出 TTS 后端
    if (audio.getAttribute('src') !== url) {
      audio.setAttribute('src', url);
      audio.load();
    }
  }

  /** 进入 TTS 后端：sentences=[{en,...}]。估算时间轴在此建立（setSentences 内触发）。 */
  loadTTS(sentences) {
    this._ttsMode = true;
    this.setSentences(sentences);
  }

  /** 是否 TTS 后端（各步 UI 判断退化行为用）。 */
  isTTS() { return this._ttsMode; }

  /** 统一暂停态：文件后端 = audio.paused；TTS 后端 = 未播或已暂停。 */
  isPaused() { return this._ttsMode ? (!this._ttsPlaying || this._ttsPaused) : audio.paused; }

  setSentences(list) {
    this.sentences = list || [];
    this.currentIdx = -1;
    this.clearAB();
    this.setLoopSentence(false);
    if (this._ttsMode) this._ttsInit(this.sentences);   // 重建 TTS 估算时间轴（停播）
  }

  hasAudio() { return this._ttsMode || Boolean(audio.getAttribute('src')); }

  durationMs() {
    if (this._ttsMode) return this._ttsTotalMs();
    return Number.isFinite(audio.duration) ? audio.duration * 1000 : 0;
  }

  nowMs() {
    if (this._ttsMode) return this._ttsNowMs();
    return audio.currentTime * 1000;
  }

  // ---- 基础控制 ----
  async togglePlay() {
    if (this._ttsMode) return this._ttsToggle();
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
    if (this._ttsMode) { this._ttsSeek(ms); return; }
    if (!this.hasAudio()) return;
    const clamped = Math.max(0, ms);
    this._interArmed = false;
    this._clearInterTimer();
    audio.currentTime = clamped / 1000;
    this._tick();
  }

  nudge(deltaMs) { this.seekMs(this.nowMs() + deltaMs); }

  setRate(rate) {
    const r = Number(rate);
    if (this._ttsMode) {
      if (!Number.isFinite(r) || r <= 0) return;
      this._ttsRate = r;          // 当前句不变，下一句 utterance.rate 生效
      this._ttsRebuild();          // 时间轴时长按倍速缩放
      return;
    }
    audio.playbackRate = rate;
  }

  // ---- 句子导航 ----
  gotoSentence(idx, { play = true } = {}) {
    const s = this.sentences[idx];
    if (!s) return;
    this.currentIdx = idx;
    this._resetLoop();
    if (this._ttsMode) {
      this._ttsSeek(this._ttsStartOf(idx));
    } else {
      this.seekMs(s.start_ms);
    }
    if (this.onSentenceChange) this.onSentenceChange(idx);
    if (play && this.isPaused()) this.togglePlay();
  }

  nextSentence() { this.gotoSentence(Math.min(this.currentIdx + 1, this.sentences.length - 1)); }
  prevSentence() { this.gotoSentence(Math.max(this.currentIdx - 1, 0)); }

  /** 二分查找当前时间所在句（TTS 后端走估算时间轴）。 */
  idxAt(ms) {
    const list = this.sentences;
    if (!list.length) return -1;
    if (this._ttsMode) return this._ttsIdxAt(ms);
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
    if (this._ttsMode) {
      const start = this._ttsStart[idx];
      const dur = this._ttsDur[idx];
      if (Number.isFinite(start) && Number.isFinite(dur)) return start + dur;
      return Infinity;
    }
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

  // ---- 内部（文件后端） ----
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
    if (this._ttsMode) this._ttsAbort();   // cancel 朗读 + 合成 pause 事件
    this._clearInterTimer();
    audio.pause();
    audio.removeEventListener('timeupdate', this._onTimeUpdate);
    audio.removeEventListener('seeked', this._onSeeked);
    this.onTick = null;
    this.onSentenceChange = null;
    this.onModeChange = null;
  }

  // ==================== TTS 后端 ====================

  /** 装载/刷新：重建朗读条目与估算时间轴，停掉旧朗读。 */
  _ttsInit(list) {
    this._ttsAbortQueue();
    this._ttsPlaying = false;
    this._ttsPaused = false;
    this._ttsRange = null;
    this._ttsPending = 0;
    this._ttsItems = (Array.isArray(list) ? list : []).map((s) => {
      const text = String((s && s.en) ?? '').trim();
      const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
      return { text, words };
    });
    this._ttsNorm = this._ttsItems.map(() => null);
    this._ttsRebuild();
  }

  /** 退出 TTS 后端（有文件可播时 load() 调用）。 */
  _ttsExit() {
    this._ttsAbort();       // 含合成 pause + cancel
    this._ttsMode = false;
    this._ttsItems = [];
    this._ttsNorm = [];
    this._ttsStart = [];
    this._ttsDur = [];
  }

  /** 估算时间轴重建：实测句用实测（归一 rate=1），未测句用词数×均值。
   *  均值 = 已实测句 norm/words 的平均；无实测回退 TTS_MS_PER_WORD。时长随倍速缩放。 */
  _ttsRebuild() {
    const items = this._ttsItems;
    let sum = 0, n = 0;
    items.forEach((it, i) => {
      const norm = this._ttsNorm[i];
      if (norm && it.words > 0) { sum += norm / it.words; n += 1; }
    });
    const perWord = n ? sum / n : TTS_MS_PER_WORD;
    const rate = this._ttsRate > 0 ? this._ttsRate : 1;
    let cursor = 0;
    this._ttsStart = [];
    this._ttsDur = [];
    items.forEach((it, i) => {
      const norm = this._ttsNorm[i] ?? Math.max(300, it.words * perWord);
      const dur = Math.max(200, Math.round(norm / rate));
      this._ttsStart.push(Math.round(cursor));
      this._ttsDur.push(dur);
      cursor += dur;
    });
  }

  _ttsTotalMs() {
    const n = this._ttsDur.length;
    return n ? this._ttsStart[n - 1] + this._ttsDur[n - 1] : 0;
  }

  _ttsStartOf(idx) {
    const i = Number.isInteger(idx) ? idx : 0;
    return Number.isFinite(this._ttsStart[i]) ? this._ttsStart[i] : 0;
  }

  /** ms → 估算时间轴句下标（二分）。 */
  _ttsIdxAt(ms) {
    const starts = this._ttsStart;
    if (!starts.length) return -1;
    const t = Math.max(0, Number(ms) || 0);
    let lo = 0, hi = starts.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= t) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans;
  }

  /** 当前句内纯朗读墙钟 ms（扣除暂停段）。 */
  _ttsSpeakingMs() {
    const end = this._ttsPaused ? this._ttsPauseAt : Date.now();
    return Math.max(0, end - this._ttsSentT0 - this._ttsPauseAccum);
  }

  /** TTS 当前进度估算：播放中 = 句起点 + min(句内已读, 句时长)；停播 = 挂起句起点。 */
  _ttsNowMs() {
    if (!this._ttsItems.length) return 0;
    if (this._ttsPlaying && this.currentIdx >= 0) {
      const i = this.currentIdx;
      return this._ttsStart[i] + Math.min(this._ttsSpeakingMs(), this._ttsDur[i]);
    }
    const anchor = Math.min(Math.max(0, this._ttsPending), this._ttsItems.length - 1);
    return this._ttsStartOf(anchor);
  }

  _ttsFireTick() { if (this.onTick) this.onTick(this._ttsNowMs()); }

  _ttsEnsureTick() {
    if (this._ttsTickTimer || this._ttsPaused) return;
    this._ttsTickTimer = setInterval(() => {
      if (!this._ttsPlaying || this._ttsPaused) { this._ttsStopTick(); return; }
      this._ttsFireTick();
    }, TTS_TICK_MS);
  }

  _ttsStopTick() {
    if (this._ttsTickTimer) { clearInterval(this._ttsTickTimer); this._ttsTickTimer = null; }
  }

  /** 停旧朗读队列（cancel + 清定时器），不动 playing/paused/range 状态，不发事件。 */
  _ttsAbortQueue() {
    if (this._ttsRestartTimer) { clearTimeout(this._ttsRestartTimer); this._ttsRestartTimer = null; }
    if (this._ttsCtl) {
      try { this._ttsCtl.stop(); } catch { /* ignore */ }
      this._ttsCtl = null;
    }
    this._ttsStopTick();
  }

  /** 全量停止 TTS 播放（stop/点读停止/退出后端）：发合成 pause 收口打点。 */
  _ttsAbort() {
    const wasPlaying = this._ttsPlaying;
    this._ttsAbortQueue();
    this._ttsPlaying = false;
    this._ttsPaused = false;
    this._ttsRange = null;
    if (wasPlaying) audio.dispatchEvent(new Event('pause'));
  }

  /** 播放 / 继续 / 暂停（▶/空格统一入口）。 */
  _ttsToggle() {
    if (!this._ttsItems.length) return false;
    if (!this._ttsPlaying) {
      this._ttsBegin(this._ttsPending, null);
      return true;
    }
    if (this._ttsPaused) { this._ttsResume(); return true; }
    this._ttsPause();
    return true;
  }

  /** 开新朗读队列（整篇或点读句）。silent=true 用于播放中无缝续播（不打断打点段）。 */
  _ttsBegin(idx, range, { silent = false } = {}) {
    const wasPlaying = this._ttsPlaying;
    const last = this._ttsItems.length - 1;
    const start = Math.max(0, Math.min(Number.isInteger(idx) ? idx : 0, Math.max(0, last)));
    this._ttsAbortQueue();
    this._ttsRange = range || null;
    this._ttsPending = start;
    this._ttsPlaying = true;
    this._ttsPaused = false;
    this._ttsPauseAccum = 0;
    this._ttsRateUsed = this._ttsRate;
    this._ttsCtl = speakQueue(this._ttsItems, {
      startAt: start,
      endAt: range ? start : null,      // 点读只播该句；整篇播到队列尾
      rate: () => this._ttsRate,        // 每句取值：倍速下一句生效
      onItemStart: (i) => this._ttsOnStart(i),
      onItemEnd: (i) => this._ttsOnEnd(i),
      onDone: () => this._ttsOnDone(),
    });
    if (!silent && !wasPlaying) audio.dispatchEvent(new Event('play'));
    this._ttsFireTick();
  }

  _ttsOnStart(i) {
    this.currentIdx = i;
    this._ttsSentT0 = Date.now();
    this._ttsPauseAccum = 0;
    this._ttsRateUsed = this._ttsRate;
    if (this.onSentenceChange) this.onSentenceChange(i);
    this._ttsEnsureTick();
    this._ttsFireTick();
  }

  _ttsOnEnd(i) {
    this._ttsStopTick();   // 句间空隙不 tick，下句 onItemStart 再起
    // 实测回填：纯朗读耗时归一到 rate=1，校准本句与后续估算
    const elapsed = this._ttsSpeakingMs();
    const it = this._ttsItems[i];
    if (it && it.words > 0 && this._ttsRateUsed > 0) {
      this._ttsNorm[i] = Math.max(200, Math.round(elapsed * this._ttsRateUsed));
      this._ttsRebuild();
    }
    this._ttsFireTick();
  }

  _ttsOnDone() {
    const range = this._ttsRange;
    if (range) {
      if (range.loop) {
        // 点读循环：稍候重播同句（cancel 后立刻 speak 偶发丢音）
        if (this._ttsRestartTimer) clearTimeout(this._ttsRestartTimer);
        const si = range.si;
        this._ttsRestartTimer = setTimeout(() => {
          this._ttsRestartTimer = null;
          if (!this._ttsRange || this._ttsRange.si !== si) return;   // 已被新操作取代
          this._ttsBegin(si, this._ttsRange, { silent: true });      // 连续播放，不打点
        }, 140);
        return;
      }
      this._ttsRange = null;
      this._ttsFinish();
      if (typeof range.onEnd === 'function') {
        try { range.onEnd(); } catch (err) { console.error('[tts] 点读 onEnd 失败', err); }
      }
      return;
    }
    // 整篇播完：进度定格全长，下次 ▶ 从头
    if (this.onTick) this.onTick(this._ttsTotalMs());
    this._ttsPending = 0;
    this._ttsFinish();
  }

  /** 自然结束收口（整篇尾/点读句尾）。 */
  _ttsFinish() {
    this._ttsPlaying = false;
    this._ttsPaused = false;
    this._ttsStopTick();
    audio.dispatchEvent(new Event('ended'));
  }

  _ttsPause() {
    if (!this._ttsPlaying || this._ttsPaused) return;
    this._ttsPaused = true;
    this._ttsPauseAt = Date.now();
    if (this._ttsCtl) {
      try { this._ttsCtl.pause(); } catch { /* ignore */ }
    }
    this._ttsStopTick();
    audio.dispatchEvent(new Event('pause'));
    this._ttsFireTick();
  }

  _ttsResume() {
    if (!this._ttsPaused) return;
    this._ttsPauseAccum += Math.max(0, Date.now() - this._ttsPauseAt);
    this._ttsPauseAt = 0;
    this._ttsPaused = false;
    audio.dispatchEvent(new Event('play'));
    if (this._ttsCtl) {
      try { this._ttsCtl.resume(); } catch { /* ignore */ }
      this._ttsEnsureTick();
    } else {
      // 队列已丢（暂停中 seek/切句）：从挂起句重开
      this._ttsBegin(this._ttsPending, null, { silent: true });
    }
  }

  /** TTS seek：估算时间轴定位到句。播放中从该句重开；暂停中挂起待 resume。 */
  _ttsSeek(ms) {
    if (!this._ttsItems.length) return;
    const idx = this._ttsIdxAt(ms);
    if (idx >= 0) this._ttsPending = idx;
    if (this._ttsPlaying) {
      if (this._ttsPaused) {
        // 暂停中定位：speechSynthesis 无法句内跳，丢队列保持暂停态
        this._ttsAbortQueue();
        this._ttsRange = null;
      } else {
        this._ttsBegin(this._ttsPending, null, { silent: true });
      }
    }
    if (this.onTick) this.onTick(this._ttsStartOf(this._ttsPending));
  }

  // ---- TTS 点读（range.js 驱动）----

  /** 点读某句（播到该句尾停；loop=∞ 循环该句）。 */
  ttsPlaySentence(si, { loop = false, onEnd } = {}) {
    if (!this._ttsItems.length) return;
    const idx = Math.max(0, Math.min(Number.isInteger(si) ? si : 0, this._ttsItems.length - 1));
    this._ttsBegin(idx, {
      si: idx,
      loop: Boolean(loop),
      onEnd: typeof onEnd === 'function' ? onEnd : null,
    });
  }

  /** 停点读（range.stop 用）。 */
  ttsStopSentence() { this._ttsAbort(); }
}
