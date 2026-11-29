// 精听页：轻量段落/句子播放视图。
// 右侧详情已移除；查词浮窗与生词本由 dict.js / vocab.js 提供。

import { api } from '../api.js';
import { Player } from '../player.js';
import { setDestroy, rememberEpisode, audio } from '../state.js';
import { bindDictLookup, lookup, currentLookupContext } from '../dict.js';
import { saveVocab, deleteVocab, syncSavedWords, savedWordsFor } from '../vocab.js';
import { esc, fmtMs, toast, toastErr, originalBadge, PLAYBACK_RATES, snapToNearest } from '../util.js';
import { listVocab, listAllVocab } from '../cloud.js';
import { buildVocabMatcher, markVocabHtml, ensureVocabMarkCss } from '../vocab-mark.js';
import {
  enterProjection, exitProjection, isProjectionEnabled,
  increaseScale, decreaseScale, getScale,
} from '../projection.js';
import { createFollowReader } from '../follow.js';

const RATE_KEY = 'dl:rate';
const MODE_KEY = 'dl:subMode';

export async function render(container, episodeId) {
  let lesson;
  try {
    lesson = await api.lesson(episodeId);
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p>
      <p><a href="#/library">← 返回文库</a></p></section>`;
    return;
  }
  rememberEpisode(episodeId);

  const { episode, sentences, assets, progress } = lesson;
  const hasAudio = Boolean(assets.audio);
  const isParagraphView = episode.source === 'bbc';
  const unitLabel = isParagraphView ? '段落' : '句子';

  const player = new Player();
  player.setSentences(sentences);
  if (hasAudio) player.load(assets.audio.url);

  let subMode = localStorage.getItem(MODE_KEY) || 'both';
  let seeking = false;
  let unreportedSec = 0;

  container.innerHTML = `
    <div class="study-layout">
      <section class="card player">
        <div class="row-between">
          <div>
            <h2 class="card-title">${esc(episode.title)} ${originalBadge(episode.is_original)}</h2>
            <p class="muted small">${esc(episode.title_zh)}</p>
          </div>
          <div class="row study-actions">
            <a class="btn btn-primary" href="#/training/${esc(episode.id)}" title="五步训练：盲听 → 精听 → 听写 → 跟读 → 复习">五步训练</a>
            <a class="btn" href="#/dictation/${esc(episode.id)}" title="汉译英单句练习：看中文点读，随时显示英文答案">单句练习</a>
          </div>
        </div>
        ${hasAudio ? '' : '<div class="banner banner-warn">该集暂无音频（未生成或未上传），听写/练习仍可用。</div>'}

        <input type="range" class="seek" id="seek" min="0" max="0" step="0.05" value="0"
               aria-label="播放进度" ${hasAudio ? '' : 'disabled'}>
        <div class="row-between">
          <span class="timecode" id="timecode">0:00 / 0:00</span>
          <span class="small muted" id="sentPos">- / ${sentences.length} ${unitLabel}</span>
        </div>

        <div class="row">
          <button class="btn ctrl" id="btnPrev" title="上一${unitLabel}" ${hasAudio ? '' : 'disabled'}>⏮</button>
          <button class="btn ctrl" id="btnBack" title="后退5秒" ${hasAudio ? '' : 'disabled'}>−5s</button>
          <button class="btn ctrl ctrl-main" id="btnPlay" title="播放/暂停" ${hasAudio ? '' : 'disabled'}>▶</button>
          <button class="btn ctrl" id="btnFwd" title="前进5秒" ${hasAudio ? '' : 'disabled'}>+5s</button>
          <button class="btn ctrl" id="btnNext" title="下一${unitLabel}" ${hasAudio ? '' : 'disabled'}>⏭</button>
          <button class="btn btn-proj-toggle" id="btnProjection" title="投屏模式：隐藏练习与列表，当前段落大字显示（Esc 退出全屏）">投屏模式</button>
          <select class="rate-sel" id="rateSel" title="倍速" ${hasAudio ? '' : 'disabled'}>
            ${PLAYBACK_RATES.map((r) =>
              `<option value="${r}">${r}x</option>`).join('')}
          </select>
        </div>

        <div class="row">
          <span class="small muted">字幕</span>
          <div class="seg" id="subSeg">
            <button data-mode="en">英</button>
            <button data-mode="zh">中</button>
            <button data-mode="both">双语</button>
            <button data-mode="hidden">隐藏</button>
          </div>
        </div>

        <div class="loopbar">
          <button class="btn btn-sm" id="btnLoop" title="循环当前${unitLabel}" ${hasAudio ? '' : 'disabled'}>🔁 单${unitLabel}循环</button>
          <select class="rate-sel" id="loopCount" title="循环次数">
            <option value="2">2次</option><option value="3" selected>3次</option>
            <option value="5">5次</option><option value="10">10次</option>
            <option value="inf">∞</option>
          </select>
          <label class="small muted">句间暂停</label>
          <select class="rate-sel" id="interPause">
            <option value="0" selected>无</option><option value="1000">1s</option>
            <option value="2000">2s</option><option value="3000">3s</option>
          </select>
          <button class="btn btn-sm btn-teal" id="btnA" ${hasAudio ? '' : 'disabled'}>A点</button>
          <button class="btn btn-sm btn-teal" id="btnB" ${hasAudio ? '' : 'disabled'}>B点</button>
          <button class="btn btn-sm" id="btnABClear" ${hasAudio ? '' : 'disabled'}>清除AB</button>
          <span class="ab-time" id="abTime"></span>
        </div>
      </section>

      <div class="study-main">
        <section class="projection-stage" id="projStage" hidden aria-live="polite">
          <div class="projection-controls" role="group" aria-label="投屏控制">
            <button class="btn" id="projMinus" title="缩小投屏字号">A−</button>
            <span class="projection-scale" id="projScale" aria-live="polite">1.0x</span>
            <button class="btn" id="projPlus" title="放大投屏字号">A＋</button>
            <button class="btn" id="projExit" title="退出投屏模式">退出投屏</button>
            <span class="projection-pos" id="projPos"></span>
          </div>
          <div class="projection-paragraph mode-${subMode}" id="projPara">
            <!-- div：lines 模式下承载块级 .dl-line 成对行；无 lines 时内容不变 -->
            <div class="projection-en" id="projEn"></div>
            <p class="projection-zh" id="projZh"></p>
          </div>
        </section>

        <section class="card study-list">
          <h3 class="card-title">${unitLabel} <span class="muted small">点击${unitLabel}跳转播放 · 点词查词</span></h3>
          <div class="sent-list" id="sentList"></div>
        </section>
      </div>
    </div>
  `;

  const $ = (sel) => container.querySelector(sel);
  const seek = $('#seek');
  const timecode = $('#timecode');
  const sentPos = $('#sentPos');
  const btnPlay = $('#btnPlay');
  const sentList = $('#sentList');
  const projStage = $('#projStage');
  const projPara = $('#projPara');
  const projEn = $('#projEn');
  const projZh = $('#projZh');
  const projScale = $('#projScale');
  const projPos = $('#projPos');
  const btnProjection = $('#btnProjection');

  let savedWords = savedWordsFor(episode.id);
  let projectionOn = isProjectionEnabled();
  let projCleanup = null;         // projection.enterProjection() 返回的清理函数
  let projFollow = null;          // 投屏大字卡的跟读渲染器
  const listFollows = new Map();  // 普通模式：句子下标 → 跟读渲染器
  let lastFollowIdx = -1;

  // ---------- 已收藏生词标记 ----------
  // 正文可见文本由 follow.js 渲染成 .follow-word span（renderList 的 esc 输出会被
  // createFollowReader 覆盖），因此标记落在这些 span 上：只加 class/title，
  // 不改文本节点内容与布局，点词查词（caretRangeFromPoint）与点句播放不受影响。
  let vocabMatcher = null;        // 全量生词 → 词形匹配器（含变体）
  let vocabRows = [];             // 全量生词行，收藏/删除后本地更新重建 matcher

  function applyVocabMarks(root) {
    if (!root) return;
    root.querySelectorAll('.follow-word.vocab-mark').forEach((el) => {
      el.classList.remove('vocab-mark');
      el.removeAttribute('title');
    });
    if (!vocabMatcher) return;
    root.querySelectorAll('.follow-word').forEach((el) => {
      if (vocabMatcher.matches(el.textContent)) {
        el.classList.add('vocab-mark');
        el.title = '已收藏';
      }
    });
  }

  function refreshVocabMarks() {
    applyVocabMarks(sentList);
    if (projectionOn) applyVocabMarks(projEn);
  }

  function rebuildVocabMatcher() {
    vocabMatcher = buildVocabMatcher(vocabRows);
  }

  // ---------- 收藏定位：句级优先 ----------
  // study 页 sentences 是段落级；句级时间在 s.lines（lesson 输出，行字段
  // uid/en/zh/start_ms/end_ms）。定位链：dict 查词上下文（paragraphIdx/sentenceId
  // 同指查词所在 .sent 段落）→ 段内句级行按词边界匹配 → 退回段落级（旧行为）。
  /** 词边界正则（查词目标词在行 en 里定位，正则元字符转义）。 */
  function wordLineRegex(word) {
    const w = String(word || '').trim();
    if (!w) return null;
    return new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  }

  /** 行/段落的回放区间 {t0, t1, en}：时间缺失或倒挂返回 null。 */
  function lineClip(line) {
    const t0 = Number(line?.start_ms);
    const t1 = Number(line?.end_ms);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return null;
    return { t0: Math.round(t0), t1: Math.round(t1), en: String(line?.en ?? '') };
  }

  /** 段落内包含目标词的句级行（无行级数据返回 null）。 */
  function findLineByWord(paragraph, re) {
    const lines = Array.isArray(paragraph?.lines) ? paragraph.lines : [];
    return lines.find((line) => re.test(String(line?.en || ''))) || null;
  }

  /** 查词所在段落下标：dict 上下文（paragraphIdx/sentenceId）→ 当前播放段。 */
  function locateDictParagraph() {
    const ctx = currentLookupContext();
    if (ctx && Number.isInteger(ctx.paragraphIdx) && sentences[ctx.paragraphIdx]) {
      return ctx.paragraphIdx;
    }
    if (ctx && Number.isInteger(ctx.sentenceId)) {
      const i = sentences.findIndex((s) => s.id === ctx.sentenceId);
      if (i >= 0) return i;
    }
    return player.currentIdx;
  }

  /** 收藏时的原句上下文：查词所在句（句级行）优先，退回段落级；无时间轴返回 null（不传 context）。 */
  function starContext(word) {
    const re = wordLineRegex(word);
    const scope = sentences[locateDictParagraph()];
    if (re) {
      const cur = sentences[player.currentIdx];
      const hit = findLineByWord(scope, re) || (cur !== scope ? findLineByWord(cur, re) : null);
      const clip = lineClip(hit);
      if (clip) return clip;
    }
    return lineClip(scope);   // 段落级回退（旧行为）
  }

  function renderList() {
    sentList.className = `sent-list mode-${subMode}`;
    // 跟读容器统一是 .sent-body：有 lines 时留空由 reader 渲染 .dl-line 成对行；
    // 无 lines 时维持 .sent-en + .sent-zh 旧结构（reader 复用 .sent-body.sent-en）
    sentList.innerHTML = sentences.map((s) => {
      const hasLines = Array.isArray(s.lines) && s.lines.length > 0;
      const body = hasLines
        ? '<div class="sent-body"></div>'
        : `<p class="sent-body sent-en">${markVocabHtml(s.en, vocabMatcher)}</p>
        <p class="sent-zh">${esc(s.zh)}</p>`;
      return `
      <div class="sent ${s.difficult ? 'difficult' : ''}" data-idx="${s.idx}" data-sid="${s.id}">
        <div class="row-between">
          <span class="idx">${s.idx + 1}</span>
          ${s.difficult ? '<span class="badge badge-red">困难</span>' : ''}
        </div>
        ${body}
      </div>`;
    }).join('');
    sentList.querySelectorAll('.sent').forEach((el) => {
      el.addEventListener('click', (event) => {
        if (event.__dictLookup) return;
        player.gotoSentence(Number(el.dataset.idx));
      });
    });
    rebuildListFollows();
  }

  // 普通模式的跟读渲染器：每句一个，仅当前句随时间推进；切到上一句时清除后方句子的蓝色
  function rebuildListFollows() {
    listFollows.forEach((reader) => reader.destroy());
    listFollows.clear();
    sentList.querySelectorAll('.sent').forEach((el) => {
      const idx = Number(el.dataset.idx);
      const sentence = sentences[idx];
      const bodyEl = el.querySelector('.sent-body');
      if (!sentence || !bodyEl) return;
      listFollows.set(idx, createFollowReader({
        container: bodyEl,
        sentence,
        words: sentence.words,
      }));
    });
    // follow reader 渲染完后给已收藏词（含词形变体）打标记
    applyVocabMarks(sentList);
  }

  function resetFollowAfter(idx) {
    listFollows.forEach((reader, i) => {
      if (i > idx && reader.reset) reader.reset();
    });
  }

  // ---------- 投屏大字卡 ----------
  function renderProjection() {
    if (!projectionOn || !sentences.length) {
      clearProjection();
      return;
    }
    const idx = Math.max(0, Math.min(player.currentIdx, sentences.length - 1));
    const sentence = sentences[idx];
    const hasLines = Array.isArray(sentence.lines) && sentence.lines.length > 0;
    projStage.hidden = false;
    projPara.className = `projection-paragraph mode-${subMode}`;
    projPos.textContent = `${idx + 1} / ${sentences.length} ${unitLabel}`;
    // 有 lines：中文随 reader 的 .dl-line-zh 渲染，静态整段中文隐藏，容器挂 dl-lines
    // 供 CSS 区分（mode-zh/mode-hidden 只隐藏旧版整段容器，不隐藏对行容器）；
    // 无 lines：维持 .projection-en + .projection-zh 旧结构
    projEn.classList.toggle('dl-lines', hasLines);
    projZh.hidden = hasLines;
    projZh.textContent = hasLines ? '' : (sentence.zh || '');

    if (projFollow) projFollow.destroy();
    projEn.textContent = '';
    projFollow = createFollowReader({
      container: projEn,
      sentence,
      words: sentence.words,
    });
    projFollow.tick(player.nowMs());
    // 投屏大字卡每次切句都重建，重建后补已收藏词标记
    applyVocabMarks(projEn);
  }

  function clearProjection() {
    projStage.hidden = true;
    if (projFollow) {
      projFollow.destroy();
      projFollow = null;
    }
    projEn.textContent = '';
    projEn.classList.remove('dl-lines');
    projZh.hidden = false;
    projZh.textContent = '';
    projPos.textContent = '';
  }

  function syncProjectionScale() {
    projScale.textContent = `${getScale().toFixed(1)}x`;
  }

  function syncProjectionUi() {
    const on = isProjectionEnabled();
    const wasVisible = !projStage.hidden;
    projectionOn = on;
    btnProjection.textContent = on ? '退出投屏' : '投屏模式';
    btnProjection.classList.toggle('on', on);
    syncProjectionScale();
    if (!on) {
      clearProjection();
      // 退出投屏后让普通模式列表追上当前播放位置
      const reader = listFollows.get(player.currentIdx);
      if (reader) reader.tick(player.nowMs());
      return;
    }
    if (!wasVisible) renderProjection();
  }
  renderList();

  function highlight() {
    sentList.querySelectorAll('.sent').forEach((el) => {
      el.classList.toggle('current', Number(el.dataset.idx) === player.currentIdx);
    });
    const cur = sentList.querySelector(`.sent[data-idx="${player.currentIdx}"]`);
    if (cur) cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    sentPos.textContent = `${player.currentIdx + 1} / ${sentences.length} ${unitLabel}`;
  }

  player.onSentenceChange = (idx) => {
    // 切到更早的句子：清除其后句子的已读蓝色（seek 后退语义）
    if (lastFollowIdx >= 0 && idx < lastFollowIdx) resetFollowAfter(idx);
    lastFollowIdx = idx;
    highlight();
    if (projectionOn) renderProjection();
  };

  player.onTick = (t) => {
    if (!seeking) {
      const dur = player.durationMs();
      seek.max = dur > 0 ? String(dur / 1000) : '0';
      seek.value = String(t / 1000);
      timecode.textContent = `${fmtMs(t)} / ${fmtMs(dur)}`;
    }
    // 跟读逐词变蓝：投屏大字卡始终更新；普通模式只推进当前句
    if (projectionOn) {
      if (projFollow) projFollow.tick(t);
    } else {
      const reader = listFollows.get(player.currentIdx);
      if (reader) reader.tick(t);
    }
  };

  player.onModeChange = () => {
    $('#btnLoop').classList.toggle('on', player.loopSentence);
    $('#btnA').classList.toggle('on', player.ab.a !== null);
    $('#btnB').classList.toggle('on', player.ab.b !== null);
    $('#abTime').textContent =
      `A=${player.ab.a !== null ? fmtMs(player.ab.a) : '--'}  B=${player.ab.b !== null ? fmtMs(player.ab.b) : '--'}`;
  };

  btnPlay.addEventListener('click', () => player.togglePlay());
  const removeAudioUi = audioUi(btnPlay);
  function audioUi(btn) {
    const sync = () => { btn.textContent = audio.paused ? '▶' : '⏸'; };
    audio.addEventListener('play', sync);
    audio.addEventListener('pause', sync);
    sync();
    return () => {
      audio.removeEventListener('play', sync);
      audio.removeEventListener('pause', sync);
    };
  }

  $('#btnPrev').addEventListener('click', () => player.prevSentence());
  $('#btnNext').addEventListener('click', () => player.nextSentence());
  $('#btnBack').addEventListener('click', () => player.nudge(-5000));
  $('#btnFwd').addEventListener('click', () => player.nudge(5000));

  const rateSel = $('#rateSel');
  // 已存倍速不在统一档位（如旧档 0.5）→ 吸附到最近档（0.5→0.75）；非法/缺失回默认 1
  const storedRate = parseFloat(localStorage.getItem(RATE_KEY));
  rateSel.value = String(Number.isFinite(storedRate)
    ? snapToNearest(storedRate, PLAYBACK_RATES) : 1);
  player.setRate(parseFloat(rateSel.value) || 1);
  rateSel.addEventListener('change', () => {
    const r = parseFloat(rateSel.value) || 1;
    player.setRate(r);
    localStorage.setItem(RATE_KEY, rateSel.value);
    toast(`倍速 ${r}x`);
  });

  seek.addEventListener('input', () => {
    seeking = true;
    timecode.textContent = `${fmtMs(parseFloat(seek.value) * 1000)} / ${fmtMs(player.durationMs())}`;
  });
  seek.addEventListener('change', () => {
    player.seekMs(parseFloat(seek.value) * 1000);
    seeking = false;
  });

  const seg = $('#subSeg');
  function syncSeg() {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === subMode));
    sentList.className = `sent-list mode-${subMode}`;
    if (projPara) projPara.className = `projection-paragraph mode-${subMode}`;
  }
  seg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    subMode = btn.dataset.mode;
    localStorage.setItem(MODE_KEY, subMode);
    syncSeg();
  });
  syncSeg();

  // ---------- 投屏模式 ----------
  btnProjection.addEventListener('click', () => {
    const wantOn = !isProjectionEnabled();
    if (wantOn) projCleanup = enterProjection();
    else exitProjection();
    syncProjectionUi();
  });
  $('#projMinus').addEventListener('click', () => {
    decreaseScale();
    syncProjectionScale();
  });
  $('#projPlus').addEventListener('click', () => {
    increaseScale();
    syncProjectionScale();
  });
  $('#projExit').addEventListener('click', () => {
    exitProjection();
    syncProjectionUi();
  });

  // Esc 退出全屏等外部变化：同步按钮与舞台显隐
  const onProjectionChange = () => syncProjectionUi();
  document.addEventListener('dl:projectionchange', onProjectionChange);

  // 点击投屏大卡的非词区域：回到当前段开头；点词交给 bindDictLookup
  projPara.addEventListener('click', (event) => {
    if (event.__dictLookup) return;
    if (event.target.closest('.follow-word')) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const sentence = sentences[player.currentIdx];
    if (!sentence) return;
    player.seekMs(sentence.start_ms);
  });

  const loopCount = $('#loopCount');
  $('#btnLoop').addEventListener('click', () => {
    if (!hasAudio) return;
    const next = !player.loopSentence;
    const count = loopCount.value === 'inf' ? null : Number(loopCount.value);
    player.setLoopSentence(next, count);
    player.onModeChange();
    toast(next ? `单${unitLabel}循环（${loopCount.value === 'inf' ? '∞' : count + '次'}）` : '已退出循环');
  });
  loopCount.addEventListener('change', () => {
    if (player.loopSentence) {
      player.setLoopCount(loopCount.value === 'inf' ? null : Number(loopCount.value));
    }
  });
  $('#interPause').addEventListener('change', (e) => {
    player.interPauseMs = Number(e.target.value);
    toast(e.target.value === '0' ? '句间暂停关闭' : `句间暂停 ${Number(e.target.value) / 1000} 秒`);
  });
  $('#btnA').addEventListener('click', () => {
    const t = player.markA();
    toast(t !== null ? `A 点已设：${fmtMs(t)}` : 'A 点设置失败');
  });
  $('#btnB').addEventListener('click', () => {
    const t = player.markB();
    toast(t === null ? '请先设 A 点，且 B 在 A 之后' : `B 点已设：${fmtMs(t)}，到 B 自动回 A`);
  });
  $('#btnABClear').addEventListener('click', () => {
    player.clearAB();
    toast('已清除 AB 循环');
  });

  // 生词收藏：document 级委托（浮窗挂在 body 上），离开页面时必须摘除，避免闭包泄漏。
  const onStarClick = async (event) => {
    const star = event.target.closest('.dict-star');
    if (!star) return;
    const word = star.dataset.word;
    if (!word) return;
    try {
      if (savedWords.has(word)) {
        await deleteVocab(episode.id, word);
        vocabRows = vocabRows.filter(
          (r) => !(String(r.episode_id) === String(episode.id) && r.word === word),
        );
        star.textContent = '☆';
        star.classList.remove('on');
        toast(`已从生词本移除：${word}`);
      } else {
        const result = lookup(word);
        const savedRow = await saveVocab({ episode, word, result, context: starContext(word) });
        const dupRow = (r) => String(r.episode_id) === String(episode.id) && r.word === word;
        vocabRows = [savedRow, ...vocabRows.filter((r) => !dupRow(r))];
        star.textContent = '★';
        star.classList.add('on');
        toast(`已收藏生词：${word}`);
      }
      savedWords = savedWordsFor(episode.id);
      rebuildVocabMatcher();
      refreshVocabMarks();
    } catch (err) {
      toastErr(err);
    }
  };
  document.addEventListener('click', onStarClick);

  const unbindDict = bindDictLookup(sentList, { getSavedWords: () => savedWords });
  const unbindProjDict = bindDictLookup(projPara, { getSavedWords: () => savedWords });
  listVocab(episode.id).then((rows) => {
    syncSavedWords(rows, episode);
    savedWords = savedWordsFor(episode.id);
  }).catch(() => {});

  // 全量生词 → 正文已收藏词标记（含词形变体：收藏 influence，正文 influencers 也标记）
  ensureVocabMarkCss();
  listAllVocab().then((rows) => {
    vocabRows = Array.isArray(rows) ? rows : [];
    rebuildVocabMatcher();
    refreshVocabMarks();
  }).catch(() => {});

  // ---------- 进度：恢复 + 定时保存 ----------
  if (hasAudio) {
    if (progress && progress.position_ms > 0) {
      player.currentIdx = player.idxAt(progress.position_ms);
      player.seekMs(progress.position_ms);
      toast(`已恢复到上次进度 ${fmtMs(progress.position_ms)}`);
    } else if (sentences.length) {
      player.currentIdx = 0;
      player.seekMs(sentences[0].start_ms);
    }
    player.onModeChange();
  }
  if (sentences.length) {
    player.currentIdx = player.currentIdx >= 0 ? player.currentIdx : 0;
    highlight();
  }

  // 恢复上次投屏开关。全屏请求需要用户手势，浏览器拒绝时静默降级为普通投屏样式。
  if (isProjectionEnabled()) {
    projCleanup = enterProjection();
    syncProjectionUi();
  } else {
    syncProjectionScale();
  }

  async function reportProgress(extra = {}) {
    if (!hasAudio && extra.completed === undefined) return;
    try {
      await api.saveProgress(episode.id, {
        position_ms: Math.round(player.nowMs()),
        sentence_index: Math.max(0, player.currentIdx),
        study_seconds: unreportedSec,
        ...extra,
      });
      unreportedSec = 0;
    } catch (err) { console.error('进度保存失败', err); }
  }

  const saveTimer = setInterval(() => {
    if (!audio.paused) unreportedSec += 10;
    if (unreportedSec >= 10) reportProgress();
  }, 10000);

  const onPauseReport = () => { if (unreportedSec > 0) reportProgress(); };
  audio.addEventListener('pause', onPauseReport);

  setDestroy(() => {
    clearInterval(saveTimer);
    if (unreportedSec > 0) reportProgress();
    audio.removeEventListener('pause', onPauseReport);
    removeAudioUi();
    document.removeEventListener('click', onStarClick);
    unbindDict();
    unbindProjDict();
    document.removeEventListener('dl:projectionchange', onProjectionChange);
    clearProjection();
    listFollows.forEach((reader) => reader.destroy());
    listFollows.clear();
    // 移除投屏 body class / 全局监听 / 全屏；保留 dl:projection 开关供下次进入恢复
    if (projCleanup) projCleanup();
    projCleanup = null;
    player.stop();
  });
}
