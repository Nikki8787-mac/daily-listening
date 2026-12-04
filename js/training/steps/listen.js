// 双语精听步（双模式）：顶部 [段落精听 | 单句精听] 切换（会话内记忆，默认段落精听）。
// 共享传输条：⏮/⏭（player.prev/nextSentence，段落级跳转）、▶/⏸（整篇播放，audio 事件同步按钮文字）、
// seek 进度条 + 时间码、±5s（player.nudge）、倍速下拉（'dl:training:rate'，与其它步共用键）。
// 段落模式：每段一张卡，英文整段用 follow.js createFollowReader 渲染（s.words 段级词时间，
// 无词轴时走 follow 内置词长估算）；点卡非词区 = range.play 段 start→end 播到段尾停；
// player.onTick 喂当前段 reader 逐词变蓝，整篇播放时跨段推进；段落卡不放难句/意群。
// 单句模式：保留既有实现（逐句卡、点行 playRow、查词）；
// 查词统一改为长按 500ms（bindLongPressLookup）：短点任意处=播放，长按=顶部下拉词典卡
// （摘要 +「查看详情」折叠，内容与旧浮窗完全一致）+ 词旁复制/标记气泡；标记持久化黄底。
// 头部 英文(E)/中文(Z) 独立显隐（en-off 类作用域在 .tr-listen 内）；
// 循环「⟳ 循环」/难句按钮收进英文句首右侧紧凑工具区（.tr-line-head > .tr-row-tools）。
// 模式切换统一走 modeCleanup 收口（range.stop、readers destroy、onTick=null、摘本视图 audio 监听、
// 退订订阅、查词 unbind）；本视图不绑 keydown（空格/Z/H/R 等由核心 shortcuts.js 统一处理）。

import { createFollowReader } from '../../follow.js';
import { bindLongPressLookup, consumeLongPressClick, lookup } from '../../dict.js';
import { saveVocab, deleteVocab, savedWordsFor, syncSavedWords } from '../../vocab.js';
import { listVocab, listAllVocab } from '../../cloud.js';
import { esc, fmtMs, toast, toastErr, PLAYBACK_RATES, snapToNearest } from '../../util.js';
import { buildVocabMatcher, markVocabHtml, ensureVocabMarkCss } from '../../vocab-mark.js';
import { isMarked as isWordMarked, readMarks, toggleMark, writeMarks } from '../marks.js';

const RATE_KEY = 'dl:training:rate';
// 会话内记忆精听模式（模块级：同一次页面会话内切步/刷新内容后保留；页面刷新回到默认段落精听）
let sessionMode = 'para';

export function mount(ctx, host) {
  const { rows, episode } = ctx;
  const sentences = Array.isArray(ctx.lesson.sentences) ? ctx.lesson.sentences : [];
  const startAt = Date.now();
  const playedRows = new Set();    // 单句模式点读过的行 uid
  const playedParas = new Set();   // 段落模式点读/播过的段（键 = 段下标）

  // 段下标 → 段首行 uid（段落模式点读时 setCurrentUid 用）
  const paraFirstUid = new Map();
  rows.forEach((row) => {
    if (!paraFirstUid.has(row.sentenceIdx)) paraFirstUid.set(row.sentenceIdx, row.uid);
  });
  // 段可播性：任一行有真实时间轴即可整段点读
  const paraPlayable = sentences.map((s, si) =>
    rows.some((r) => r.sentenceIdx === si && r.playable));

  // ---- 已收藏词标记 + 收藏处理器（star 按钮在查词浮窗里、浮窗挂 body 上，
  //      处理器只能 document 级委托，本步 cleanup 摘除；标记不改正文文本节点）----
  ensureVocabMarkCss();
  let vocabMatcher = null;      // 全量生词 → 词形匹配器（null = 未加载/不可用）
  let vocabRows = [];           // 全量生词行，收藏/删除后本地更新重建 matcher
  let activeListEl = null;      // 当前模式正文容器（标记刷新目标）
  let lastLookupCtx = null;     // 最近一次查词所在行/段的原句上下文 {t0,t1,en}
  const store = typeof localStorage !== 'undefined' ? localStorage : null;
  let marks = readMarks(store, episode.id);   // { uid: [词序号...] } 黄色标记

  const num = (v) => Number(v);

  function rowContext(row) {
    const t0 = num(row?.startMs);
    const t1 = num(row?.endMs);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return null;
    return { t0: Math.round(t0), t1: Math.round(t1), en: String(row.en ?? '') };
  }

  /** 查词目标元素 → 原句上下文：段落卡取整段时间轴，单句卡取行窗口；无时间轴返回 null。 */
  function lookupContextFrom(target) {
    const el = target instanceof Element ? target : null;
    if (!el) return null;
    const para = el.closest('.tr-para');
    if (para) {
      const s = sentences[num(para.dataset.si)];
      const t0 = num(s?.start_ms);
      const t1 = num(s?.end_ms);
      if (Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0) {
        return { t0: Math.round(t0), t1: Math.round(t1), en: String(s.en ?? '') };
      }
      return null;
    }
    return rowContext(ctx.getRow(el.closest('.tr-row')?.dataset.uid));
  }

  // ---- 黄色标记：按行 uid + 词序号渲染 ----
  // follow-word 自带 data-wi（follow.js 的词序号），直接加 class；
  // 无 follow-word 的降级文本按 WORD 顺序包 <span class="dl-marked">。
  const WORD_SPLIT_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

  function wrapMarkedTextNodes(rowEl, indices) {
    const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let wi = 0;
    let node = walker.nextNode();
    while (node) {
      const text = String(node.nodeValue || '');
      const start = wi;
      WORD_SPLIT_RE.lastIndex = 0;
      while (WORD_SPLIT_RE.exec(text)) wi += 1;
      nodes.push({ node, text, start });
      node = walker.nextNode();
    }
    nodes.forEach(({ node: textNode, text, start }) => {
      if (!text) return;
      let out = '';
      let last = 0;
      let index = start;
      WORD_SPLIT_RE.lastIndex = 0;
      let m = WORD_SPLIT_RE.exec(text);
      while (m) {
        if (m.index > last) out += esc(text.slice(last, m.index));
        const token = m[0];
        out += indices.has(index)
          ? `<span class="dl-marked">${esc(token)}</span>`
          : esc(token);
        last = m.index + token.length;
        index += 1;
        m = WORD_SPLIT_RE.exec(text);
      }
      if (last < text.length) out += esc(text.slice(last));
      const tpl = document.createElement('template');
      tpl.innerHTML = out;
      textNode.replaceWith(tpl.content);
    });
  }

  function applyMarks(listEl) {
    if (!listEl) return;
    listEl.querySelectorAll('.tr-row[data-uid]').forEach((rowEl) => {
      const indices = new Set(Array.isArray(marks[rowEl.dataset.uid]) ? marks[rowEl.dataset.uid] : []);
      const followWords = rowEl.querySelectorAll('.follow-word');
      // 先清旧态：follow-word 只摘 class，包裹 span 拆回文本
      rowEl.querySelectorAll('.dl-marked').forEach((el) => {
        if (el.classList.contains('follow-word')) el.classList.remove('dl-marked');
        else el.replaceWith(document.createTextNode(el.textContent || ''));
      });
      if (followWords.length) {
        followWords.forEach((el) => {
          const wi = Number(el.dataset.wi);
          el.classList.toggle('dl-marked', Number.isInteger(wi) && indices.has(wi));
        });
        return;
      }
      if (indices.size) wrapMarkedTextNodes(rowEl, indices);
    });
  }

  /** 长按查词绑定参数：收藏复用现有 saveVocab/deleteVocab 逻辑；标记读写本集 marks。 */
  function lookupBindings() {
    return {
      getSavedWords: () => savedWordsFor(episode.id),
      onToggleSave: (word, result) => toggleSavedWord(word, result),
      isMarked: ({ uid, wi }) => isWordMarked(marks, uid, wi),
      toggleMark: ({ uid, wi }) => {
        marks = toggleMark(marks, uid, wi);
        writeMarks(store, episode.id, marks);
        applyMarks(activeListEl);
        return isWordMarked(marks, uid, wi);
      },
      onLookup: ({ target }) => { lastLookupCtx = lookupContextFrom(target); },
    };
  }

  /** 段落模式：follow reader 已把英文渲染成 .follow-word span，给命中词加 class。 */
  function applyParaMarks(listEl) {
    listEl.querySelectorAll('.follow-word.vocab-mark').forEach((el) => {
      el.classList.remove('vocab-mark');
      el.removeAttribute('title');
    });
    if (!vocabMatcher) return;
    listEl.querySelectorAll('.follow-word').forEach((el) => {
      if (vocabMatcher.matches(el.textContent)) {
        el.classList.add('vocab-mark');
        el.title = '已收藏';
      }
    });
  }

  /** 单句模式：逐词 reader 渲染后容器内是 .follow-word → 加收藏 class；
   *  无 follow-word（reader 未启用/无文本）时退回按行重建 markVocabHtml。 */
  function applySingleMarks(listEl) {
    listEl.querySelectorAll('.tr-row .tr-en').forEach((enEl) => {
      if (enEl.querySelector('.follow-word')) return;   // 交给 applyParaMarks 同款 class 逻辑
      const row = ctx.getRow(enEl.closest('.tr-row')?.dataset.uid);
      if (row) enEl.innerHTML = markVocabHtml(row.en, vocabMatcher);
    });
    applyParaMarks(listEl);
  }

  function refreshVocabMarks() {
    const listEl = activeListEl;
    if (!listEl || !listEl.isConnected) return;
    if (currentMode === 'single') applySingleMarks(listEl);
    else applyParaMarks(listEl);
  }

  function rebuildVocabMatcher() {
    vocabMatcher = buildVocabMatcher(vocabRows);
  }

  /** 已收藏词解析：原词/大小写/词条 lemma 任一命中，返回存储里实际使用的词形。 */
  function resolveSavedWord(word, result = null) {
    const set = savedWordsFor(episode.id);
    const lower = String(word || '').toLowerCase();
    if (!lower) return '';
    if (set.has(word)) return word;
    for (const saved of set) {
      if (String(saved).toLowerCase() === lower) return saved;
    }
    const lemma = String(result?.lemma || lookup(word)?.lemma || '').toLowerCase();
    if (!lemma) return '';
    if (set.has(lemma)) return lemma;
    for (const saved of set) {
      if (String(saved).toLowerCase() === lemma) return saved;
    }
    return '';
  }

  /** 收藏/取消收藏（旧浮窗 star 与长按下拉卡摘要共用）；返回操作后是否已收藏。 */
  async function toggleSavedWord(word, result = null) {
    if (!word) return false;
    const existing = resolveSavedWord(word, result);
    if (existing) {
      await deleteVocab(episode.id, existing);
      vocabRows = vocabRows.filter(
        (r) => !(String(r.episode_id) === String(episode.id) && r.word === existing),
      );
      toast(`已从生词本移除：${word}`);
      rebuildVocabMatcher();
      refreshVocabMarks();
      applyMarks(activeListEl);
      return false;
    }
    const savedRow = await saveVocab({
      episode,
      word,
      result: result || lookup(word),
      context: lastLookupCtx,
    });
    const lower = word.toLowerCase();
    const dupRow = (r) => String(r.episode_id) === String(episode.id)
      && (r.word === word || String(r.word || '').toLowerCase() === lower);
    vocabRows = [savedRow, ...vocabRows.filter((r) => !dupRow(r))];
    toast(`已收藏生词：${word}`);
    rebuildVocabMatcher();
    refreshVocabMarks();
    applyMarks(activeListEl);
    return true;
  }

  const onStarClick = async (event) => {
    const star = event.target instanceof Element ? event.target.closest('.dict-star') : null;
    if (!star) return;
    const word = star.dataset.word;
    if (!word) return;
    try {
      const saved = await toggleSavedWord(word);
      star.textContent = saved ? '★' : '☆';
      star.classList.toggle('on', saved);
    } catch (err) {
      toastErr(err);
    }
  };
  document.addEventListener('click', onStarClick);

  // 本篇已收藏态（浮窗 ☆/★ 初显正确）+ 全量生词（正文标记，含词形变体）
  listVocab(episode.id).then((rows) => syncSavedWords(rows, episode)).catch(() => {});
  listAllVocab().then((rows) => {
    vocabRows = Array.isArray(rows) ? rows : [];
    rebuildVocabMatcher();
    refreshVocabMarks();
  }).catch(() => {});

  host.innerHTML = `
    <div class="tr-listen">
      <style>
        /* 训练页不加载 projection.css：跟读变蓝样式就地注入（与 projection.css 同色） */
        .tr-listen .follow-word { transition: color .15s; }
        .tr-listen .follow-word.follow-past,
        .tr-listen .follow-word.follow-cur { color: #376ad5; }
        /* 长按查词：正文禁用原生长按选词菜单，保证自定义长按可靠；短点播放不受影响 */
        .tr-listen .tr-en,
        .tr-listen .tr-para-en,
        .tr-listen .tr-zh { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
        /* 长按「标记」：黄色高亮（持久化，渲染时按行 uid + 词序号恢复） */
        .tr-listen .dl-marked,
        .tr-listen .follow-word.dl-marked,
        .tr-listen .vocab-mark.dl-marked {
          background: #ffe28a;
          border-radius: 2px;
          padding: 0 1px;
        }
        /* 精听卡英文：淡紫底 + 左侧细线（与 practice.css .tr-para-en 同步；本步不加载 practice.css） */
        .tr-listen .tr-para-en {
          background: #f6f2ff;
          border-left: 3px solid #cfc6ea;
          border-radius: 8px;
          padding: 6px 10px;
        }
        .tr-listen.zh-off .dl-line-zh { display: none; }
        .tr-listen.en-off .tr-en,
        .tr-listen.en-off .dl-line-en { display: none; }
        .tr-listen .tr-para .dl-line-en { font-size: calc(var(--size) - 2px); line-height: 1.5; }
        .tr-listen .tr-para .dl-line-zh { font-size: calc(var(--size) - 4px); color: #6d6480; }
        /* 单句卡片紧凑化：只压单句模式（:not(.tr-para)），段落卡不动 */
        .tr-listen .tr-row:not(.tr-para) { padding: 5px 8px; gap: 6px; }
        .tr-listen .tr-row:not(.tr-para) .tr-row-main { gap: 2px; }
        .tr-listen .tr-row:not(.tr-para) .tr-en { font-size: calc(var(--size) - 3px); line-height: 1.35; }
        .tr-listen .tr-row:not(.tr-para) .tr-zh { font-size: calc(var(--size) - 5px); line-height: 1.4; }
        /* 英文句首右侧的紧凑工具区：单句循环 ⟳ + 难句 */
        .tr-listen .tr-line-head { display: flex; align-items: flex-start; gap: 6px; }
        .tr-listen .tr-line-head .tr-en { flex: 1 1 auto; min-width: 0; }
        .tr-listen .tr-row-tools { flex: none; display: inline-flex; align-items: center; gap: 4px; }
        .tr-listen .tr-row-tools .tr-loop,
        .tr-listen .tr-row-tools .tr-hard {
          min-width: 24px; padding: 2px 6px;
          font-size: 11px; line-height: 1.4;
          border-radius: 8px; box-shadow: 1px 1px 0 var(--ink);
        }
        /* 段落无分行时英文整段容器：enchange 用 hidden 收起（本步不加载 practice.css，就地补规则） */
        .tr-listen .tr-para-en[hidden] { display: none; }
        /* 段落卡紧凑化（与单句卡协调）：压卡片 padding/行距与卡间距，文本框不再大片留白 */
        .tr-listen .tr-rows { gap: 8px; }
        .tr-listen .tr-para { padding: 7px 10px; gap: 4px; }
        .tr-listen .tr-para .tr-row-main { gap: 3px; }
        .tr-listen .tr-para .tr-para-en { margin-top: 0; padding: 4px 8px; }
      </style>
      <div class="row-between tr-listen-head">
        <div class="seg tr-seg" id="tlModeSeg" role="group" aria-label="精听模式">
          <button type="button" data-mode="para">段落精听</button>
          <button type="button" data-mode="single">单句精听</button>
        </div>
        <div class="row">
          <button class="btn btn-sm${ctx.showEnglish ? ' on' : ''}" id="tlEn" type="button">英文 (E)</button>
          <button class="btn btn-sm${ctx.showChinese ? ' on' : ''}" id="tlZh" type="button">中文 (Z)</button>
        </div>
      </div>
      <div class="tr-transport">
        <button class="btn ctrl" id="tlPrev" type="button" title="上一段">⏮</button>
        <button class="btn ctrl ctrl-main" id="tlPlay" type="button" title="播放/暂停（空格）">▶</button>
        <button class="btn ctrl" id="tlNext" type="button" title="下一段">⏭</button>
        <button class="btn ctrl" id="tlBack" type="button" title="后退5秒">−5s</button>
        <button class="btn ctrl" id="tlFwd" type="button" title="前进5秒">+5s</button>
        <div class="tr-transport-main">
          <input type="range" class="seek" id="tlSeek" min="0" max="0" step="0.05" value="0"
                 aria-label="播放进度" ${rows.some((r) => r.playable) ? '' : 'disabled'}>
          <div class="row-between">
            <span class="timecode" id="tlTime">0:00 / 0:00</span>
            <span class="small muted" id="tlHint"></span>
          </div>
        </div>
        <select class="rate-sel" id="tlRate" title="倍速">
          ${PLAYBACK_RATES.map((r) => `<option value="${r}">${r}x</option>`).join('')}
        </select>
      </div>
      <div id="tlBody"></div>
      <div class="row-between tr-step-foot">
        <span class="small muted" id="tlStat"></span>
        <button class="btn btn-primary" id="tlDone" type="button">完成精听，进入听写 →</button>
      </div>
    </div>
  `;

  const $ = (sel) => host.querySelector(sel);
  const rootEl = $('.tr-listen');
  const segEl = $('#tlModeSeg');
  const enBtn = $('#tlEn');
  const zhBtn = $('#tlZh');
  const bodyEl = $('#tlBody');
  const statEl = $('#tlStat');
  const hintEl = $('#tlHint');
  const prevBtn = $('#tlPrev');
  const playBtn = $('#tlPlay');
  const nextBtn = $('#tlNext');
  const backBtn = $('#tlBack');
  const fwdBtn = $('#tlFwd');
  const seekEl = $('#tlSeek');
  const timeEl = $('#tlTime');
  const rateEl = $('#tlRate');

  let currentMode = sessionMode === 'single' ? 'single' : 'para';
  let modeCleanup = null;   // 当前视图统一收口（两模式同一套形状）
  let seeking = false;

  // ---- 传输条共享逻辑（监听在各模式 render 内经 bindTransport 绑定 / 摘除）----
  function syncTime(t) {
    const dur = ctx.player.durationMs();
    if (!seeking) {
      seekEl.max = dur > 0 ? String(dur / 1000) : '0';
      seekEl.value = String(Math.max(0, t || 0) / 1000);
    }
    timeEl.textContent = `${fmtMs(t)} / ${fmtMs(dur)}`;
  }

  function syncPlayBtn() {
    // isPaused：文件模式=audio.paused，TTS 模式=朗读暂停态（TTS 合成事件同步按钮）
    playBtn.textContent = ctx.player.isPaused() ? '▶' : '⏸';
  }

  /** 整篇播放（空格/▶ 同路）：先清区间点读，避免恢复播放被旧区间截停。 */
  function toggleWhole() {
    if (ctx.player.isPaused()) {
      ctx.range.stop();
      ctx.player.togglePlay();
    } else {
      ctx.player.togglePlay();
    }
  }

  /**
   * 绑定传输条按钮 + audio 事件同步 + player.onTick（时间码；extraTick 为模式附加逻辑）。
   * 返回收口函数：摘全部本视图监听 + onTick=null + range.stop。
   */
  function bindTransport(extraTick) {
    const onPrev = () => ctx.player.prevSentence();
    const onNext = () => ctx.player.nextSentence();
    const onBack = () => { ctx.range.stop(); ctx.player.nudge(-5000); };
    const onFwd = () => { ctx.range.stop(); ctx.player.nudge(5000); };
    const onPlayClick = () => toggleWhole();
    const onSeekInput = () => {
      seeking = true;
      timeEl.textContent =
        `${fmtMs((parseFloat(seekEl.value) || 0) * 1000)} / ${fmtMs(ctx.player.durationMs())}`;
    };
    const onSeekChange = () => {
      seeking = false;
      ctx.range.stop();
      ctx.player.seekMs((parseFloat(seekEl.value) || 0) * 1000);
      syncTime(ctx.player.nowMs());
    };
    const onRateChange = () => {
      const rate = parseFloat(rateEl.value) || 1;
      ctx.player.setRate(rate);
      try { localStorage.setItem(RATE_KEY, String(rate)); } catch { /* ignore */ }
      toast(`倍速 ${rate}x`);
    };
    const onAudioPlay = () => syncPlayBtn();
    const onAudioPause = () => syncPlayBtn();
    const onAudioEnded = () => syncPlayBtn();
    const onAudioMeta = () => syncTime(ctx.player.nowMs());

    prevBtn.addEventListener('click', onPrev);
    nextBtn.addEventListener('click', onNext);
    backBtn.addEventListener('click', onBack);
    fwdBtn.addEventListener('click', onFwd);
    playBtn.addEventListener('click', onPlayClick);
    seekEl.addEventListener('input', onSeekInput);
    seekEl.addEventListener('change', onSeekChange);
    rateEl.addEventListener('change', onRateChange);
    ctx.audio.addEventListener('play', onAudioPlay);
    ctx.audio.addEventListener('pause', onAudioPause);
    ctx.audio.addEventListener('ended', onAudioEnded);
    ctx.audio.addEventListener('loadedmetadata', onAudioMeta);

    let savedRate = 1;
    try {
      const parsed = parseFloat(localStorage.getItem(RATE_KEY));
      // 已存倍速不在统一档位（如旧档 0.5）→ 吸附到最近档（0.5→0.75）；非法/缺失回默认 1
      if (Number.isFinite(parsed)) savedRate = snapToNearest(parsed, PLAYBACK_RATES);
    } catch { /* localStorage 不可用时用默认倍速 */ }
    rateEl.value = String(savedRate);
    ctx.player.setRate(savedRate);

    ctx.player.onTick = (t) => {
      syncTime(t);
      if (extraTick) extraTick(t);
    };
    syncPlayBtn();
    syncTime(ctx.player.nowMs());

    return function unbindTransport() {
      prevBtn.removeEventListener('click', onPrev);
      nextBtn.removeEventListener('click', onNext);
      backBtn.removeEventListener('click', onBack);
      fwdBtn.removeEventListener('click', onFwd);
      playBtn.removeEventListener('click', onPlayClick);
      seekEl.removeEventListener('input', onSeekInput);
      seekEl.removeEventListener('change', onSeekChange);
      rateEl.removeEventListener('change', onRateChange);
      ctx.audio.removeEventListener('play', onAudioPlay);
      ctx.audio.removeEventListener('pause', onAudioPause);
      ctx.audio.removeEventListener('ended', onAudioEnded);
      ctx.audio.removeEventListener('loadedmetadata', onAudioMeta);
      ctx.player.onTick = null;
      ctx.range.stop();
    };
  }

  function updateStat() {
    const hard = rows.filter((r) => r.difficult).length;
    statEl.textContent = currentMode === 'para'
      ? `已点读 ${playedParas.size} / ${sentences.length} 段 · 收藏 ${hard}`
      : `已点读 ${playedRows.size} / ${rows.length} 句 · 收藏 ${hard}`;
  }

  // ---- 段落精听模式 ----
  function renderParaMode() {
    const paraReaders = new Map();  // 段下标 → follow reader
    const paraEls = new Map();      // 段下标 → 卡片元素
    let lastParaIdx = -1;

    bodyEl.innerHTML = `
      <div class="tr-rows" id="tlParaRows">
        ${sentences.map((s, si) => {
          const hasLines = Array.isArray(s.lines) && s.lines.length > 0;
          const firstUid = paraFirstUid.get(si) || '';
          return `
          <div class="tr-row tr-para${paraPlayable[si] ? '' : ' noplay'}"
               data-si="${si}" data-uid="${esc(firstUid)}">
            <div class="tr-row-main">
              <div class="tr-para-en"></div>
              ${hasLines ? '' : `<div class="tr-zh" ${ctx.showChinese ? '' : 'hidden'}>${esc(s.zh)}</div>`}
            </div>
          </div>`;
        }).join('')}
      </div>
    `;

    const listEl = bodyEl.querySelector('#tlParaRows');
    listEl.querySelectorAll('.tr-para').forEach((el) => {
      const si = Number(el.dataset.si);
      paraEls.set(si, el);
      const s = sentences[si];
      const enEl = el.querySelector('.tr-para-en');
      if (!s || !enEl) return;
      // 英文整段走 follow reader：s.words 段级词时间（BBC 词轴 / 无词轴内置估算）
      paraReaders.set(si, createFollowReader({ container: enEl, sentence: s }));
    });

    // 短点=播段（下方 onListClick）；长按 500ms=查词（顶部下拉卡）+ 复制/标记气泡
    const unbindDict = bindLongPressLookup(listEl, lookupBindings());
    activeListEl = listEl;
    applyParaMarks(listEl);
    applyMarks(listEl);

    function highlightPara(si) {
      paraEls.forEach((el, key) => el.classList.toggle('on', key === si));
      const el = paraEls.get(si);
      if (el && el.scrollIntoView) {
        try { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
        catch { el.scrollIntoView(); }
      }
    }

    function markParaPlayed(si) {
      if (playedParas.has(si)) return;
      playedParas.add(si);
      paraEls.get(si)?.classList.add('heard');
      updateStat();
    }

    function applyParaZh() {
      zhBtn.classList.toggle('on', ctx.showChinese);
      rootEl.classList.toggle('zh-off', !ctx.showChinese);
      listEl.querySelectorAll('.tr-zh').forEach((el) => { el.hidden = !ctx.showChinese; });
    }

    /** 英文显隐（E）：整段无分行时英文直接落在 .tr-para-en，用 hidden 收起（本步样式块补了
     *  .tr-para-en[hidden] 规则）；有分行时英文在 .dl-line-en 内，由 .tr-listen.en-off 样式收起
     *  （中文行保留，follow 词 span 不动，逐词变蓝不受影响）。 */
    function applyParaEn() {
      listEl.querySelectorAll('.tr-para-en').forEach((enEl) => {
        enEl.hidden = !ctx.showEnglish && !enEl.querySelector('.dl-line');
      });
    }

    /** 点段落卡：range.play 段 start→end 播到段尾停；先带当前句到段首行。
     *  TTS 模式：段 ms 时间轴不可用，按段（句）下标朗读到段尾停。 */
    function playPara(si) {
      const s = sentences[si];
      const firstUid = paraFirstUid.get(si);
      if (!s || !firstUid) return;
      if (!paraPlayable[si]) {
        toast('本段暂无音频时间信息，无法点读');
        return;
      }
      ctx.setCurrentUid(firstUid);
      if (ctx.player.isTTS()) {
        ctx.range.ttsPlay(si);
        markParaPlayed(si);
        return;
      }
      const startMs = Math.max(0, Number(s.start_ms) || 0);
      let endMs = Number(s.end_ms) || 0;
      if (endMs <= startMs) {
        const row = ctx.getRow(firstUid);
        endMs = row && row.endMs > startMs ? row.endMs : startMs + 300;   // 段时间缺失退回首行窗尾
      }
      ctx.range.play(startMs, endMs, { onEnd: () => {} });
      markParaPlayed(si);
    }

    const onListClick = (event) => {
      if (consumeLongPressClick()) return;                  // 长按刚查词：吞掉补发的 click
      if (event.__dictLookup) return;                       // 旧点词路径（保留兼容）
      const target = event.target instanceof Element ? event.target : null;
      // 短点任意处（含英文单词）= 播段；查词改由长按触发，不再拦截词点击。
      const el = target ? target.closest('.tr-para') : null;
      if (!el) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;      // 划词选择不触发
      playPara(Number(el.dataset.si));
    };
    listEl.addEventListener('click', onListClick);

    const unsub = ctx.subscribe((type, payload) => {
      if (type === 'zhchange') applyParaZh();
      if (type === 'enchange') { syncEnButton(); applyParaEn(); }
      if (type === 'rowchange' && payload && payload.uid) {
        const row = ctx.getRow(payload.uid);
        if (row) highlightPara(row.sentenceIdx);
      }
    });

    const curRow = ctx.getRow(ctx.currentUid);
    applyParaZh();
    applyParaEn();
    if (curRow) highlightPara(curRow.sentenceIdx);
    const curReader = paraReaders.get(curRow ? curRow.sentenceIdx : -1);
    if (curReader) curReader.tick(ctx.player.nowMs());

    // onTick 喂当前段 reader：已读词逐词变蓝；整篇播放跨段推进（后退时清其后各段残留蓝）。
    // 词级轴来源：whisper（原声篇）/ edge-tts（TTS 合成篇）——均有精确词时间，统一逐词跟随。
    const unbindTransport = bindTransport((t) => {
      const idx = ctx.player.currentIdx;
      if (idx < 0 || !paraReaders.size) return;
      if (lastParaIdx < 0 || idx !== lastParaIdx) {
        // 跨段：旧段收尾（全部词转已读、清跟随高亮），后续段清空，只留当前段逐词
        paraReaders.forEach((reader, i) => {
          if (i < idx) reader.finish && reader.finish();
          else if (i > idx) reader.reset && reader.reset();
        });
      }
      lastParaIdx = idx;
      const reader = paraReaders.get(idx);
      if (reader) {
        reader.tick(t);
        markParaPlayed(idx);
      }
    });

    return function cleanupPara() {
      unsub();
      unbindDict();
      listEl.removeEventListener('click', onListClick);
      paraReaders.forEach((reader) => reader.destroy());
      paraReaders.clear();
      unbindTransport();   // range.stop + onTick=null + 摘本视图 audio 监听
    };
  }

  // ---- 单句精听模式（保留既有实现）----
  function renderSingleMode() {
    bodyEl.innerHTML = `
      <style>
        /* 单句模式逐词高亮：与段落模式同款变蓝（样式块两模式各持一份，随模板重建） */
        .tr-listen .follow-word { transition: color .15s; }
        .tr-listen .follow-word.follow-past,
        .tr-listen .follow-word.follow-cur { color: #376ad5; }
      </style>
      <div class="tr-rows" id="tlRows">
        ${rows.map((row) => {
          return `
          <div class="tr-row${row.difficult ? ' difficult' : ''}${row.playable ? '' : ' noplay'}"
               data-uid="${esc(row.uid)}">
            <div class="tr-row-main">
              <div class="tr-line-head">
                <div class="tr-en">${markVocabHtml(row.en, vocabMatcher)}</div>
                <span class="tr-row-tools">
                  <button class="tr-loop" type="button" title="单句循环">⟳ 循环</button>
                  <button class="tr-hard${row.difficult ? ' on' : ''}" type="button"
                          title="收藏 (H)">${row.difficult ? '★' : '☆'}</button>
                </span>
              </div>
              <div class="tr-zh" ${ctx.showChinese ? '' : 'hidden'}>${esc(row.zh)}</div>
            </div>
          </div>`;
        }).join('')}
      </div>
    `;

    const listEl = bodyEl.querySelector('#tlRows');
    const rowEls = new Map();
    listEl.querySelectorAll('.tr-row').forEach((el) => rowEls.set(el.dataset.uid, el));

    // ---- 短点=播句；长按 500ms=查词（顶部下拉卡）+ 复制/标记气泡 ----
    const unbindDict = bindLongPressLookup(listEl, lookupBindings());
    activeListEl = listEl;

    function highlight(uid) {
      rowEls.forEach((el, key) => el.classList.toggle('on', key === uid));
      const el = rowEls.get(uid);
      if (el && el.scrollIntoView) {
        try { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
        catch { el.scrollIntoView(); }
      }
    }

    function markPlayed(uid) {
      if (playedRows.has(uid)) return;
      playedRows.add(uid);
      rowEls.get(uid)?.classList.add('heard');
      updateStat();
    }

    function applyZh() {
      zhBtn.classList.toggle('on', ctx.showChinese);
      listEl.querySelectorAll('.tr-zh').forEach((el) => { el.hidden = !ctx.showChinese; });
    }

    function playRowEl(row, { loop = false } = {}) {
      ctx.playRow(row, { loop });
      markPlayed(row.uid);
    }

    // 单句循环按钮：再点同句循环钮 = 停止循环；点别的句自然切走（range 单活动区间）。
    let loopUid = '';
    function toggleLoopRow(row, btn) {
      if (loopUid === row.uid && ctx.range.active) {
        ctx.range.stop();
        loopUid = '';
        rowEls.forEach((el) => el.querySelector('.tr-loop')?.classList.remove('on'));
        return;
      }
      rowEls.forEach((el) => el.querySelector('.tr-loop')?.classList.remove('on'));
      loopUid = row.uid;
      btn?.classList.add('on');
      playRowEl(row, { loop: true });
    }

    const onListClick = (event) => {
      if (consumeLongPressClick()) return;   // 长按刚查词：吞掉补发的 click
      if (event.__dictLookup) return;        // 旧点词路径（保留兼容）
      const target = event.target instanceof Element ? event.target : null;
      const el = target ? target.closest('.tr-row') : null;
      if (!el) return;
      const uid = el.dataset.uid;
      const row = ctx.getRow(uid);
      if (!row) return;
      if (target.closest('.tr-loop')) {
        toggleLoopRow(row, target.closest('.tr-loop'));
        return;
      }
      if (target.closest('.tr-hard')) {
        ctx.toggleDifficult(row);
        return;
      }
      if (!row.playable) {
        toast('本句暂无音频时间信息，无法点读');
        return;
      }
      loopUid = '';
      playRowEl(row);
    };
    listEl.addEventListener('click', onListClick);

    const unsub = ctx.subscribe((type, payload) => {
      if (type === 'zhchange') applyZh();
      if (type === 'enchange') syncEnButton();
      if (type === 'rowchange' && payload && payload.uid) {
        highlight(payload.uid);
        const row = ctx.getRow(payload.uid);
        const el = rowEls.get(payload.uid);
        if (row && el) {
          el.classList.toggle('difficult', row.difficult);
          const hardBtn = el.querySelector('.tr-hard');
          if (hardBtn) {
            hardBtn.classList.toggle('on', row.difficult);
            hardBtn.textContent = row.difficult ? '★' : '☆';
          }
        }
        updateStat();
      }
    });

    // 逐词高亮：每行英文用 follow reader 渲染成 .follow-word span（与段落模式同一套
    // 变蓝逻辑；无词级轴时 follow 内置词长估算兜底），onTick 按当前行窗口驱动。
    const singleReaders = new Map();
    listEl.querySelectorAll('.tr-row').forEach((el) => {
      const row = ctx.getRow(el.dataset.uid);
      const enEl = el.querySelector('.tr-en');
      if (!row || !enEl) return;
      try {
        singleReaders.set(el.dataset.uid, createFollowReader({ container: enEl, sentence: row }));
      } catch (err) { console.warn('单句逐词渲染失败', err); }
    });
    applySingleMarks(listEl);   // reader 覆盖后重刷收藏标记
    applyMarks(listEl);         // 再恢复长按黄色标记（不被收藏标记重绘覆盖）

    const tickFollow = (t) => {
      let activeUid = '';
      for (const row of rows) {
        if (row.playable && t >= row.startMs && t < row.endMs) { activeUid = row.uid; break; }
      }
      singleReaders.forEach((reader, uid) => {
        if (uid === activeUid) reader.tick(t);
        else reader.reset();
      });
    };

    applyZh();
    highlight(ctx.currentUid);

    const unbindTransport = bindTransport(tickFollow);   // 时间码 + 逐词跟随

    return function cleanupSingle() {
      unsub();
      unbindDict();
      listEl.removeEventListener('click', onListClick);
      singleReaders.forEach((reader) => { try { reader.destroy(); } catch { /* ignore */ } });
      singleReaders.clear();
      unbindTransport();   // range.stop + onTick=null + 摘本视图 audio 监听
    };
  }

  // ---- 模式切换：先收口当前视图，再渲染另一模式 ----
  const HINTS = {
    para: '点段落卡播放（播到段尾停）· 长按单词查词/复制/标记 · 空格整篇播放',
    single: '点句子播放 · 长按单词查词/复制/标记 · H 收藏',
  };

  function syncSeg() {
    segEl.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('on', b.dataset.mode === currentMode);
    });
  }

  function renderMode(mode) {
    const next = mode === 'single' ? 'single' : 'para';
    if (modeCleanup) {
      modeCleanup();
      modeCleanup = null;
    }
    currentMode = next;
    sessionMode = next;
    bodyEl.innerHTML = '';
    modeCleanup = next === 'para' ? renderParaMode() : renderSingleMode();
    syncEnButton();   // 英文显隐态跨模式共用根节点类，切模式后同步一次
    hintEl.textContent = HINTS[next];
    syncSeg();
    updateStat();
  }

  segEl.addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('button[data-mode]') : null;
    if (!btn || btn.dataset.mode === currentMode) return;
    renderMode(btn.dataset.mode);
  });
  zhBtn.addEventListener('click', () => ctx.toggleChinese());
  enBtn.addEventListener('click', () => ctx.toggleEnglish());

  // 英文显隐（E）：按钮态 + 根节点 en-off 类（样式块内 .tr-listen.en-off 覆盖两模式的英文区）。
  function syncEnButton() {
    enBtn.classList.toggle('on', ctx.showEnglish);
    rootEl.classList.toggle('en-off', !ctx.showEnglish);
  }

  // ---- 完成 → 听写步 ----
  $('#tlDone').addEventListener('click', () => {
    const count = playedRows.size + playedParas.size;
    ctx.completeStep('listen', {
      count,
      played: [...playedRows, ...[...playedParas].map((si) => `p${si}`)],
      rowsPlayed: [...playedRows],
      parasPlayed: [...playedParas],
      hardCount: rows.filter((r) => r.difficult).length,
      durationMs: Date.now() - startAt,
    });
    toast(`精听完成：点读 ${count} 处`);
    ctx.goStep('cloze');
  });

  renderMode(currentMode);

  return function cleanup() {
    // 步骤级收口：当前模式 cleanup 已含订阅退订、查词 unbind、range.stop、
    // readers destroy、onTick=null、audio 监听摘除；头部/底部按钮随 host DOM 丢弃。
    // star 处理器是 document 级（浮窗挂在 body 上），这里必须摘除，训练页 setDestroy 也会走到本函数。
    document.removeEventListener('click', onStarClick);
    if (modeCleanup) {
      modeCleanup();
      modeCleanup = null;
    }
  };
}
