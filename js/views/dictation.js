// 单句练习视图（汉译英）：路由 #/dictation/:episodeId。
// 把 lesson 的 lines 展平成中文行，点行从该行音频起点播到行尾即停；
// 行级时间窗由 sentence.words（词级时间轴）在前端推导，后端零改动。
// 交互复刻参考项目「练」面板：夜空紫卡片、单行/全部答案、收起重开、整篇播放跟随。

import { api } from '../api.js';
import { Player } from '../player.js';
import { bindDictLookup } from '../dict.js';
import { savedWordsFor } from '../vocab.js';
import { setDestroy, rememberEpisode, audio } from '../state.js';
import { esc, fmtMs, toast, PLAYBACK_RATES, snapToNearest } from '../util.js';

const RATE_KEY = 'dl:dictation:rate';

// ===== 纯函数区（可测试） START =====
// 与后端 generate_word_timings.tokenize_reference 保持一致：
// 空白切分、去掉 token 两端非字母/数字/撇号字符、保留含字母或数字的 token。
const TOKEN_EDGE = /[\p{L}\p{N}'’]/u;
const TOKEN_BODY = /[\p{L}\p{N}]/u;

export function tokenize(text) {
  return String(text ?? '')
    .split(/\s+/)
    .map((raw) => {
      let a = 0;
      let b = raw.length;
      while (a < b && !TOKEN_EDGE.test(raw[a])) a += 1;
      while (b > a && !TOKEN_EDGE.test(raw[b - 1])) b -= 1;
      const token = raw.slice(a, b);
      return TOKEN_BODY.test(token) ? token : '';
    })
    .filter(Boolean);
}

/** 单句内每行的播放时间窗 [startMs, endMs]。
 *  返回数组与 sentence.lines（无 lines 时视为整段一行）一一对应。
 *  推导：行覆盖段内词区间 → 用 words 锚点定位 → 无锚点按前后锚点/句时间比例插值。 */
export function deriveLineWindows(sentence) {
  const src = sentence || {};
  const en = String(src.en ?? '');
  const sStart = Number(src.start_ms) || 0;
  const sEnd = Number(src.end_ms) || 0;
  const lines = Array.isArray(src.lines) && src.lines.length
    ? src.lines
    : [{ en, zh: src.zh }];
  const m = lines.length;
  const totalTokens = tokenize(en).length;
  const counts = lines.map((line) => tokenize(line && line.en).length);
  const sum = counts.reduce((a, b) => a + b, 0);

  // 0) 显式行时间优先：line.start_ms/end_ms 有效（start>=0 且 end>start）时直接采用，
  //    该行不再推导；无显式时间的行仍走下方 words 锚点/插值推导。
  const explicit = new Array(m).fill(false);
  for (let i = 0; i < m; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const ls = Number(line.start_ms);
    const le = Number(line.end_ms);
    if (Number.isFinite(ls) && Number.isFinite(le) && ls >= 0 && le > ls) explicit[i] = true;
  }

  // 1) 行覆盖的段内词区间 [w0, w1)；行词数与整段 token 数不一致时按比例缩放。
  const spans = [];
  if (sum === 0 || totalTokens === 0) {
    for (let i = 0; i < m; i += 1) {
      spans.push(sum === 0 && totalTokens > 0
        ? [Math.round(i * totalTokens / m), Math.round((i + 1) * totalTokens / m)]
        : [0, 0]);
    }
  } else {
    let acc = 0;
    for (let i = 0; i < m; i += 1) {
      spans.push([
        Math.round(acc * totalTokens / sum),
        Math.round((acc + counts[i]) * totalTokens / sum),
      ]);
      acc += counts[i];
    }
  }
  // 单调钳制，最后一行收到段尾，避免缩放取整造成区间回退。
  let prevEnd = 0;
  for (let i = 0; i < m; i += 1) {
    const w0 = Math.max(spans[i][0], prevEnd);
    let w1 = Math.max(spans[i][1], w0);
    if (i === m - 1) w1 = totalTokens;
    spans[i] = [w0, w1];
    prevEnd = w1;
  }

  // 2) idx → 真实词时间（words 可能稀疏跳号，缺号直接跳过）。
  const byIdx = new Map();
  const wordList = Array.isArray(src.words) ? src.words : [];
  wordList.forEach((word) => {
    if (!word) return;
    const idx = Number(word.idx);
    if (Number.isFinite(idx)) byIdx.set(idx, word);
  });

  // 3) 行内锚点：区间内首个 / 末个真实词。
  const anchors = spans.map(([w0, w1]) => {
    let first = null;
    let last = null;
    for (let i = w0; i < w1; i += 1) {
      const word = byIdx.get(i);
      if (!word) continue;
      if (!first) first = word;
      last = word;
    }
    return { first, last };
  });

  // 4) 有锚点的行直接用词时间（前后各留余量）；无锚点的行在前后锚点间按词数比例插值。
  //    显式行时间优先：跳过词锚点覆盖，并作为插值的边界。
  const times = new Array(m).fill(null);
  for (let i = 0; i < m; i += 1) {
    if (explicit[i]) {
      times[i] = { startMs: Number(lines[i].start_ms), endMs: Number(lines[i].end_ms) };
      continue;
    }
    const { first, last } = anchors[i];
    if (first && last) {
      times[i] = {
        startMs: Math.max(0, (Number(first.start_ms) || 0) - 30),
        endMs: (Number(last.end_ms) || 0) + 100,
      };
    }
  }
  let i = 0;
  while (i < m) {
    if (times[i]) { i += 1; continue; }
    let j = i;
    while (j < m && !times[j]) j += 1;
    const prev = i - 1;
    const next = j;
    // 前一行 end 锚点 / 后一行 start 锚点；都没有时退回句级起止时间。
    const lower = prev >= 0
      ? times[prev].endMs
      : (sEnd > sStart ? sStart : 0);
    let upper;
    if (next < m) upper = times[next].startMs;
    else if (sEnd > sStart && sEnd > lower) upper = sEnd;
    else upper = lower;
    if (upper < lower) upper = lower;

    let runWords = 0;
    for (let k = i; k < j; k += 1) runWords += Math.max(0, counts[k]);
    let before = 0;
    for (let k = i; k < j; k += 1) {
      const n = Math.max(0, counts[k]);
      const r0 = runWords > 0 ? before / runWords : (k - i) / Math.max(j - i, 1);
      const r1 = runWords > 0 ? (before + n) / runWords : (k - i + 1) / Math.max(j - i, 1);
      times[k] = {
        startMs: lower + (upper - lower) * r0,
        endMs: lower + (upper - lower) * r1,
      };
      before += n;
    }
    i = j;
  }

  // 5) 兜底：同句内 start 单调不减；end <= start 补 500ms；完全无时间轴禁播。
  //    显式行时间保持原值不钳制，且始终可播。
  const noTiming = wordList.length === 0 && sStart === 0 && sEnd === 0;
  const out = [];
  let prevStart = 0;
  for (let k = 0; k < m; k += 1) {
    if (explicit[k]) {
      const startMs = Math.round(Number(lines[k].start_ms));
      const endMs = Math.round(Number(lines[k].end_ms));
      prevStart = Math.max(prevStart, startMs);
      out.push({ startMs, endMs, playable: true });
      continue;
    }
    const t = times[k] || { startMs: 0, endMs: 0 };
    let startMs = Math.max(0, Math.round(t.startMs));
    let endMs = Math.round(t.endMs);
    if (startMs < prevStart) startMs = prevStart;
    if (endMs <= startMs) endMs = startMs + 500;
    prevStart = startMs;
    out.push({ startMs, endMs, playable: !noTiming });
  }
  return out;
}
// ===== 纯函数区（可测试） END =====

export async function render(container, episodeId) {
  let lesson;
  try {
    lesson = await api.lesson(episodeId);
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p>
      <p><a class="btn btn-sm" href="#/study/${esc(episodeId)}">← 返回精听</a>
      <a class="btn btn-sm" href="#/library">← 返回文库</a></p></section>`;
    return;
  }
  rememberEpisode(episodeId);

  const { episode, sentences, assets } = lesson;
  const hasAudio = Boolean(assets && assets.audio && assets.audio.url);
  const timed = sentences.some((s) => s.start_ms > 0 || s.end_ms > 0);

  if (!sentences.length) {
    container.innerHTML = `<section class="card">
      <h2 class="card-title">${esc(episode.title)} · 单句练习</h2>
      <p class="empty">该集暂无分句内容，无法练习。</p>
      <p><a class="btn btn-sm" href="#/study/${esc(episode.id)}">← 返回精听</a></p>
    </section>`;
    return;
  }

  // 展平行：有 lines 按行拆，无 lines 整段一行；记录每句首行供整篇播放跟随。
  const rows = [];
  const firstRowOfSentence = new Map();
  sentences.forEach((s, si) => {
    const lines = Array.isArray(s.lines) && s.lines.length
      ? s.lines
      : [{ en: s.en, zh: s.zh }];
    const windows = deriveLineWindows(s);
    firstRowOfSentence.set(si, rows.length);
    lines.forEach((line, li) => {
      const win = windows[li] || { startMs: 0, endMs: 0, playable: false };
      rows.push({
        en: line.en || '',
        zh: line.zh || '',
        sentenceIdx: si,
        startMs: win.startMs,
        endMs: win.endMs,
        playable: hasAudio && win.playable,
      });
    });
  });

  const player = new Player();
  player.setSentences(sentences);
  player.setLoopSentence(false);   // 行点读由视图内 RAF 停在行尾，禁止 tick 把播放拉回段首
  if (hasAudio) player.load(assets.audio.url);
  player.currentIdx = 0;

  let initialRate = 1;
  try {
    const saved = parseFloat(localStorage.getItem(RATE_KEY));
    // 已存倍速不在统一档位（如旧档 0.5）→ 吸附到最近档（0.5→0.75）；非法/缺失回默认 1
    if (Number.isFinite(saved)) initialRate = snapToNearest(saved, PLAYBACK_RATES);
  } catch { /* localStorage 不可用时用默认倍速 */ }

  container.innerHTML = `
    <section class="card dictation-page">
      <div class="row-between">
        <div>
          <h2 class="card-title">${esc(episode.title)} · 单句练习</h2>
          <p class="muted small">${esc(episode.title_zh || '汉译英练习：先看中文想译文，再点行听读 / 显示答案')}</p>
        </div>
        <a class="btn btn-sm" href="#/study/${esc(episode.id)}">← 返回精听</a>
      </div>
      ${hasAudio ? '' : '<div class="banner banner-warn">该集暂无音频，仍可查看中文并显示答案；点读暂不可用。</div>'}

      <div class="dictation-player">
        <input type="range" class="seek" id="seek" min="0" max="0" step="0.05" value="0"
               aria-label="播放进度" ${hasAudio ? '' : 'disabled'}>
        <div class="row-between">
          <span class="timecode" id="timecode">0:00 / 0:00</span>
          <span class="small muted">空格 播放/暂停 · ← → 快退/快进 5s</span>
        </div>
        <div class="row">
          <button class="btn ctrl" id="btnPrev" title="上一句点读" ${hasAudio ? '' : 'disabled'}>⏮</button>
          <button class="btn ctrl" id="btnBack" title="后退5秒" ${hasAudio ? '' : 'disabled'}>−5s</button>
          <button class="btn ctrl ctrl-main" id="btnPlay" title="播放/暂停" ${hasAudio ? '' : 'disabled'}>▶</button>
          <button class="btn ctrl" id="btnFwd" title="前进5秒" ${hasAudio ? '' : 'disabled'}>+5s</button>
          <button class="btn ctrl" id="btnNext" title="下一句点读" ${hasAudio ? '' : 'disabled'}>⏭</button>
          <select class="rate-sel" id="rateSel" title="倍速" ${hasAudio ? '' : 'disabled'}>
            ${PLAYBACK_RATES.map((r) => `<option value="${r}">${r}x</option>`).join('')}
          </select>
          <span class="pe-spring"></span>
          <button class="btn btn-sm on" id="peToggle" type="button"
                  title="汉译英练习：只看中文逐句点读，随时显示英文对照答案">练</button>
        </div>
      </div>

      <div class="pe-panel" id="pePanel">
        <div class="pe-head">
          <span class="pe-title">汉译英练习</span>
          <span class="pe-count" id="peCount">共 ${rows.length} 句 · 点任意一句开始点读</span>
          <span class="pe-spring"></span>
          <button class="pe-mini" id="peAllAns" type="button">显示全部答案</button>
          <button class="pe-mini" id="peClose" type="button">收起 ×</button>
        </div>
        <div class="pe-list" id="peList"></div>
      </div>
    </section>
  `;

  const $ = (sel) => container.querySelector(sel);
  const seek = $('#seek');
  const timecode = $('#timecode');
  const btnPlay = $('#btnPlay');
  const rateSel = $('#rateSel');
  const pePanel = $('#pePanel');
  const peList = $('#peList');
  const peCount = $('#peCount');
  const peAllAns = $('#peAllAns');
  const peClose = $('#peClose');
  const peToggleBtn = $('#peToggle');

  let peOpen = true;
  let peAllShown = false;
  let peRows = [];
  let stopTarget = null;   // { k, endMs } 单句点读中：k=行号，endMs=停止时刻
  let rafId = 0;
  let currentRow = 0;
  let seeking = false;

  // 英文答案区可点词查义；行点击开头检查 event.__dictLookup 防冲突。
  const unbindDict = bindDictLookup(peList, {
    getSavedWords: () => savedWordsFor(episode.id),
  });

  function cancelPeTick() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function peMarkPlaying(k) {
    peRows.forEach((row, i) => row.classList.toggle('playing', i === k));
  }

  function peFollow(k) {
    if (k >= 0) currentRow = k;
    if (!peOpen || k < 0) return;
    peRows.forEach((row, i) => row.classList.toggle('on', i === k));
    const target = peRows[k];
    if (target && target.scrollIntoView) {
      try { target.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
      catch { target.scrollIntoView(); }
    }
  }

  // 停止检查：RAF 与 timeupdate（onTick）双路径驱动，后台标签页 RAF 被节流时仍能停句。
  function checkStop() {
    if (!stopTarget) return false;
    if (audio.ended || player.nowMs() >= stopTarget.endMs) {
      stopTarget = null;
      audio.pause();
      peMarkPlaying(-1);
      cancelPeTick();
      return true;
    }
    return false;
  }

  function peTick() {
    rafId = 0;
    if (!stopTarget || checkStop()) return;
    rafId = requestAnimationFrame(peTick);
  }

  function pePlay(k) {
    const row = rows[k];
    if (!row) return;
    if (!row.playable) {
      toast('本句暂无音频时间信息，无法点读');
      return;
    }
    stopTarget = { k, endMs: row.endMs };
    player.seekMs(row.startMs);        // seekMs 内同步触发 _tick / onTick
    if (audio.paused) player.togglePlay();
    currentRow = k;
    cancelPeTick();
    rafId = requestAnimationFrame(peTick);
    peMarkPlaying(k);
    peFollow(k);
  }

  function toggleAns(k) {
    const row = peRows[k];
    if (!row) return;
    const en = row.querySelector('.pe-en');
    const btn = row.querySelector('.pe-ans');
    if (!en || !btn) return;
    const show = en.hidden;
    en.hidden = !show;
    btn.textContent = show ? '隐藏答案' : '显示答案';
    btn.classList.toggle('shown', show);
  }

  function toggleAllAns() {
    const target = !peAllShown;
    peRows.forEach((row) => {
      const en = row.querySelector('.pe-en');
      const btn = row.querySelector('.pe-ans');
      if (!en) return;
      if (en.hidden !== target) return;   // 只翻转与目标态不一致的行
      en.hidden = !target;
      if (btn) {
        btn.textContent = target ? '隐藏答案' : '显示答案';
        btn.classList.toggle('shown', target);
      }
    });
    peAllShown = target;
    peAllAns.textContent = target ? '隐藏全部答案' : '显示全部答案';
  }

  function peBuild() {
    peList.innerHTML = '';
    peRows = [];
    peAllShown = false;
    peAllAns.textContent = '显示全部答案';
    rows.forEach((row, k) => {
      const el = document.createElement('div');
      el.className = 'pe-row';

      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'pe-play';
      play.textContent = '▶';
      play.title = '点读本句';

      const main = document.createElement('div');
      main.className = 'pe-main';
      const zhEl = document.createElement('div');
      zhEl.className = 'pe-zh';
      zhEl.textContent = row.zh || '（本句暂无中文，点「显示答案」看英文）';
      const enEl = document.createElement('div');
      enEl.className = 'pe-en';
      enEl.hidden = true;
      enEl.textContent = row.en;
      main.appendChild(zhEl);
      main.appendChild(enEl);

      const ans = document.createElement('button');
      ans.type = 'button';
      ans.className = 'pe-ans';
      ans.textContent = '显示答案';

      el.appendChild(play);
      el.appendChild(main);
      el.appendChild(ans);

      el.addEventListener('click', (event) => {
        if (event.__dictLookup) return;   // 点词查义不触发行点读
        pePlay(k);
      });
      play.addEventListener('click', (event) => {
        event.stopPropagation();
        pePlay(k);
      });
      ans.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleAns(k);
      });

      peList.appendChild(el);
      peRows.push(el);
    });
    peCount.textContent = `共 ${rows.length} 句 · 点任意一句开始点读`;
    peMarkPlaying(-1);
  }

  function closePanel() {
    peOpen = false;
    pePanel.hidden = true;
    peToggleBtn.classList.remove('on');
    stopTarget = null;   // 复刻参考：收起不暂停音频，只取消点读停止目标
    cancelPeTick();
  }

  function openPanel() {
    peOpen = true;
    pePanel.hidden = false;
    peToggleBtn.classList.add('on');
    peBuild();           // 重开时重建：答案全部收起、peAllShown 复位
  }

  function mainToggle() {
    if (!hasAudio) {
      toast('该集暂无音频，无法播放');
      return;
    }
    if (audio.paused) {
      stopTarget = null;   // 整篇播放：清除单句点读的停止目标
      cancelPeTick();
      peMarkPlaying(-1);
      player.togglePlay();
    } else {
      audio.pause();
    }
  }

  function syncTimeUI(t) {
    const dur = player.durationMs();
    seek.max = dur > 0 ? String(dur / 1000) : '0';
    seek.value = String(Math.max(0, t || 0) / 1000);
    timecode.textContent = `${fmtMs(t)} / ${fmtMs(dur)}`;
  }

  function syncPlayBtn() {
    btnPlay.textContent = audio.paused ? '▶' : '⏸';
  }

  // 播放引擎回调：整篇播放时按句跟随首行；tick 更新进度条/时间码（拖动中除外）。
  player.onSentenceChange = (idx) => {
    const k = firstRowOfSentence.get(idx);
    if (k !== undefined) peFollow(k);
  };
  player.onTick = (t) => {
    if (checkStop()) return;
    if (seeking) return;
    syncTimeUI(t);
  };

  const onPlay = () => syncPlayBtn();
  const onPause = () => {
    syncPlayBtn();
    cancelPeTick();
  };
  const onEnded = () => {
    stopTarget = null;
    cancelPeTick();
    peMarkPlaying(-1);
    syncPlayBtn();
  };
  const onLoadedMeta = () => syncTimeUI(player.nowMs());
  audio.addEventListener('play', onPlay);
  audio.addEventListener('pause', onPause);
  audio.addEventListener('ended', onEnded);
  audio.addEventListener('loadedmetadata', onLoadedMeta);

  btnPlay.addEventListener('click', mainToggle);
  $('#btnBack').addEventListener('click', () => {
    stopTarget = null;
    cancelPeTick();
    peMarkPlaying(-1);
    player.nudge(-5000);
  });
  $('#btnFwd').addEventListener('click', () => {
    stopTarget = null;
    cancelPeTick();
    peMarkPlaying(-1);
    player.nudge(5000);
  });
  $('#btnPrev').addEventListener('click', () => pePlay(Math.max(0, currentRow - 1)));
  $('#btnNext').addEventListener('click', () => pePlay(Math.min(rows.length - 1, currentRow + 1)));

  peToggleBtn.addEventListener('click', () => {
    if (peOpen) closePanel();
    else openPanel();
  });
  peClose.addEventListener('click', closePanel);
  peAllAns.addEventListener('click', toggleAllAns);

  rateSel.value = String(initialRate);
  player.setRate(initialRate);
  rateSel.addEventListener('change', () => {
    const rate = parseFloat(rateSel.value) || 1;
    player.setRate(rate);
    try { localStorage.setItem(RATE_KEY, String(rate)); } catch { /* ignore */ }
    toast(`倍速 ${rate}x`);
  });

  seek.addEventListener('input', () => {
    seeking = true;
    const t = (parseFloat(seek.value) || 0) * 1000;
    timecode.textContent = `${fmtMs(t)} / ${fmtMs(player.durationMs())}`;
  });
  seek.addEventListener('change', () => {
    const t = (parseFloat(seek.value) || 0) * 1000;
    seeking = false;
    stopTarget = null;
    cancelPeTick();
    peMarkPlaying(-1);
    player.seekMs(t);
  });

  const isFormField = (el) => {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  };
  const onKeydown = (event) => {
    if (isFormField(document.activeElement)) return;
    if (event.code === 'Space') {
      event.preventDefault();
      mainToggle();
    } else if (event.code === 'ArrowLeft') {
      event.preventDefault();
      stopTarget = null;
      cancelPeTick();
      peMarkPlaying(-1);
      player.nudge(-5000);
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      stopTarget = null;
      cancelPeTick();
      peMarkPlaying(-1);
      player.nudge(5000);
    }
  };
  document.addEventListener('keydown', onKeydown);

  peBuild();
  syncPlayBtn();
  const firstStart = Number(sentences[0] && sentences[0].start_ms) || 0;
  if (hasAudio && timed) player.seekMs(firstStart);   // 无句级时间轴则不 seek
  syncTimeUI(player.nowMs());

  setDestroy(() => {
    unbindDict();
    audio.removeEventListener('play', onPlay);
    audio.removeEventListener('pause', onPause);
    audio.removeEventListener('ended', onEnded);
    audio.removeEventListener('loadedmetadata', onLoadedMeta);
    document.removeEventListener('keydown', onKeydown);
    cancelPeTick();
    stopTarget = null;
    player.stop();
  });
}
