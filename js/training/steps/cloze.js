// 训练 · 听写挖空步骤（cloze）：整句英文中挖空处直接内联输入（实线下划线），
// 无大输入框/提交按钮；判分后正确空绿字、错误空保持黑字；底部固定工具栏
// （上一句/播放/下一句/查看答案/收藏）。参考每日英语听力 App 听写界面。
// 挂载协议：export mount(ctx, host) -> cleanup；不 new Player、不 setDestroy（由核心统一清理）。
// 判分走 ctx.api.submitKeyword(uid, draft)（答案不下发，服务端按关键词比对）；
// 草稿按 episodeId + lineUid 存 localStorage（仍存整行文本，空格连接各空）；
// Enter 提交，再 Enter 下一句。纯函数区（可测试）放文件头部。

import { esc, toast, toastErr } from '../../util.js';
import { trainingIconHtml } from '../../icons.js';

// ===== 纯函数区（可测试） START =====
const DRAFT_PREFIX = 'dl:training:cloze';
const DEFAULT_BLANK_WIDTH_CH = 6;

export function draftStorageKey(episodeId, lineUid) {
  return `${DRAFT_PREFIX}:${episodeId}:${lineUid}`;
}

/**
 * 把 row.cloze.tokens 规整成 [{text, blank}]。
 * 兼容三种形态：字符串数组（''/纯下划线为空位）、对象数组（{text|w|word, blank|isBlank|hidden}）、
 * 混合数组。空位不携带答案文本（不下发答案），渲染为下划线输入位。
 */
export function normalizeClozeTokens(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  return list.map((token) => {
    if (token && typeof token === 'object') {
      const text = String(token.text ?? token.w ?? token.word ?? '');
      const flag = Boolean(token.blank ?? token.isBlank ?? token.hidden);
      return { text, blank: flag || text === '' };
    }
    const text = String(token ?? '');
    return { text, blank: text === '' || /^_+$/.test(text) };
  });
}

export function blankCount(tokens) {
  return normalizeClozeTokens(tokens).filter((t) => t.blank).length;
}

/** 得分 → 百分数（后端 0-1 则放大，>1 视为已是百分数；缺省返回 null）。 */
export function scoreToPercent(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return null;
  const pct = n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function classifyStatus(status) {
  if (status === 'ok' || status === 'correct') return 'correct';
  if (status === 'wrong') return 'wrong';
  return 'missing';
}

function blankFromWordish(wordish) {
  const w = wordish && typeof wordish === 'object' ? wordish : {};
  const item = {
    status: classifyStatus(w.status),
    answer: String(w.answer ?? w.expected ?? w.word ?? w.text ?? ''),
  };
  const rawDraft = w.draft ?? w.user ?? w.input;
  if (rawDraft !== undefined && rawDraft !== null) {
    item.draft = String(rawDraft);
  }
  return item;
}

/**
 * 判分结果归一，兼容三种服务端形态：
 * 1) { blanks: [{status,answer?,draft?}|'correct'|...] , extras?: [...] } —— 已按空给结果；
 * 2) { ops: [{word,status,draft?}], score, segmented_draft } —— 词级 diff：
 *    非 extra 的 op 依次落进每个空（submitKeyword 只对关键词判分），extra 单列划线展示；
 * 3) { keywords: [{word,status,draft?}], extras, score, ... } —— 后端关键词判分：
 *    keywords 与被挖词一一对应，依次落进每个空；多写的词在独立的 extras 里。
 * 返回 { blanks:[{status,answer,draft?}], extras:[word], segmented, scorePct }。
 */
export function parseGrading(result, nBlanks) {
  const res = result && typeof result === 'object' ? result : {};
  const rawSegmented = res.segmented_draft ?? res.segmented;
  const segmented = Array.isArray(rawSegmented)
    ? rawSegmented.join(' ')
    : String(rawSegmented ?? '');
  const scorePct = scoreToPercent(res.score);

  let blanks;
  let extras;
  if (Array.isArray(res.blanks)) {
    blanks = res.blanks.map((b) => (typeof b === 'string'
      ? { status: classifyStatus(b), answer: '' }
      : blankFromWordish(b)));
    extras = Array.isArray(res.extras) ? res.extras.map((w) => String(w ?? '')) : [];
  } else {
    const ops = Array.isArray(res.ops ?? res.keywords) ? (res.ops ?? res.keywords) : [];
    blanks = [];
    extras = [];
    for (const op of ops) {
      if (op && op.status === 'extra') extras.push(String(op.word ?? op.draft ?? ''));
      else blanks.push(blankFromWordish(op));
    }
    // keywords 形态的 extra 独立给出（不混在判分序列里）
    if (Array.isArray(res.extras)) {
      extras = extras.concat(res.extras.map((w) => String(w ?? '')));
    }
  }
  while (blanks.length < nBlanks) blanks.push({ status: 'missing', answer: '' });
  return { blanks, extras, segmented, scorePct };
}

/**
 * 从原句反推各空的正确答案词（仅用于估算行内输入宽度，不改变「答案不下发」的判分链路）。
 * cloze tokens 的非空 token 是原句的精确切片，空位 token 为 '____'；
 * 用非空切片拼正则、空位捕获一个词，即可在 row.en 上还原被挖词。
 * 还原失败或数量不符时返回等长空串数组，调用方回退默认宽度。
 */
export function clozeBlankAnswers(tokens, en) {
  const norm = normalizeClozeTokens(tokens);
  const n = norm.filter((t) => t.blank).length;
  const empty = () => new Array(n).fill('');
  if (!n || typeof en !== 'string' || !en) return empty();

  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let pattern = '^';
  for (const token of norm) {
    pattern += token.blank ? '(.+?)' : escapeRe(token.text);
  }
  pattern += '$';

  let match;
  try { match = new RegExp(pattern).exec(en); } catch { return empty(); }
  if (!match) return empty();
  return match.slice(1, n + 1).map((word) => String(word ?? '').trim());
}

/** 行内输入宽度（ch）：答案词长 + 1，至少 2ch；答案未知时用 fallback 默认宽。 */
export function blankInputWidthCh(answer, fallbackCh = DEFAULT_BLANK_WIDTH_CH) {
  const len = String(answer ?? '').replace(/\s+/g, '').length;
  const fallback = Number(fallbackCh);
  const base = len > 0 ? len + 1 : (Number.isFinite(fallback) && fallback > 0
    ? fallback
    : DEFAULT_BLANK_WIDTH_CH);
  return Math.max(2, Math.round(base));
}

/** 判分状态 → 行内输入类名：正确附加 ok（绿字），其余保持默认黑字。 */
export function blankInputState(status) {
  return classifyStatus(status) === 'correct' ? 'ok' : '';
}

/** 草稿字符串 → 各空的值数组（按空格切分，缺位补空串；answer 均单词，一空一词）。 */
export function draftValuesFromString(draft, nBlanks) {
  const parts = String(draft ?? '').trim().split(/\s+/).filter(Boolean);
  const n = Math.max(0, Number(nBlanks) || 0);
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(parts[i] || '');
  return out;
}

/** 各空值数组 → 整行草稿（提交给 submitKeyword；空格连接，空值忽略）。 */
export function joinDraftValues(values) {
  return (Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean)
    .join(' ');
}

/**
 * 挖空卡的 HTML：非空位原文（转义）+ 每个空一个行内输入框。
 * - drafts：当前各空输入值；blanks：parseGrading 结果（判分后传）；
 * - reveal=true（查看答案）：全部填入正确答案并标绿、只读；
 * - 判分后：正确空绿字 ok，错误空保持黑字，missing 清空；整句只读。
 */
export function clozeInlineHtml(tokens, {
  answers = [],
  drafts = [],
  blanks = null,
  reveal = false,
  readonly = false,
} = {}) {
  const norm = normalizeClozeTokens(tokens);
  // 后端 tokens 是原句的精确切片（词间空格单列成 token），此时不能额外插入连接空格，
  // 否则词距被放大；仅字符串数组等无显式空格的旧形态才用空格连接。
  const sep = norm.some((token) => /\s/.test(token.text)) ? '' : ' ';
  let bi = 0;
  return norm.map((token) => {
    if (!token.blank) {
      return `<span class="tr-tok">${esc(token.text)}</span>`;
    }
    const idx = bi;
    bi += 1;
    const graded = Array.isArray(blanks) ? blanks[idx] : null;
    const status = graded ? classifyStatus(graded.status) : '';
    const answer = String((graded && graded.answer) || answers[idx] || '');
    let value = String(drafts[idx] ?? '');
    let cls = '';
    let ro = Boolean(readonly);

    if (reveal) {
      value = answer;
      cls = answer ? ' ok' : '';
      ro = true;
    } else if (graded) {
      if (status === 'correct') {
        value = value || answer;
        cls = ' ok';
      } else if (status === 'wrong') {
        value = value || String(graded.draft ?? '');
      } else {
        value = '';
      }
      ro = true;
    }

    const width = blankInputWidthCh(answer);
    return `<input type="text" class="tr-blank-input${cls}" data-bi="${idx}"`
      + ' autocomplete="off" autocapitalize="off" spellcheck="false"'
      + ` aria-label="第 ${idx + 1} 个空" style="width:${width}ch"`
      + ` value="${esc(value)}"${ro ? ' readonly' : ''}>`;
  }).join(sep);
}

/** 底部工具栏 HTML（五个图标按钮；playing 决定播放/暂停图标，difficult 决定星标实心）。 */
export function clozeToolbarHtml({ difficult = false, playing = false } = {}) {
  const playIcon = trainingIconHtml(playing ? 'pause' : 'play');
  const playLabel = playing ? '暂停' : '播放';
  return `
    <div class="tr-cloze-toolbar" role="toolbar" aria-label="听写工具栏">
      <button type="button" class="tr-cloze-tool" data-act="prev" aria-label="上一句" title="上一句">${trainingIconHtml('prev')}</button>
      <button type="button" class="tr-cloze-tool" data-act="play" aria-label="${playLabel}" aria-pressed="${playing}" title="播放/暂停">${playIcon}</button>
      <button type="button" class="tr-cloze-tool" data-act="next" aria-label="下一句" title="下一句">${trainingIconHtml('next')}</button>
      <button type="button" class="tr-cloze-tool" data-act="answer" aria-label="查看答案" title="查看答案">${trainingIconHtml('bulb')}</button>
      <button type="button" class="tr-cloze-tool${difficult ? ' on' : ''}" data-act="star" aria-label="收藏难句" aria-pressed="${difficult}" title="收藏 / 取消收藏">${trainingIconHtml('star')}</button>
    </div>`;
}
// ===== 纯函数区（可测试） END =====

/** 动态注入 practice.css（幂等；三个步骤共用同一 id）。 */
function ensurePracticeCss() {
  if (document.getElementById('tr-practice-css')) return;
  const link = document.createElement('link');
  link.id = 'tr-practice-css';
  link.rel = 'stylesheet';
  link.href = new URL('../practice.css', import.meta.url).href;
  document.head.appendChild(link);
}

export function mount(ctx, host) {
  ensurePracticeCss();

  // ---- 步骤内状态 ----
  let disposed = false;
  let gradedMode = false;          // 当前行已判分：Enter 变为“下一句”
  let submitting = false;
  const gradings = new Map();      // uid → parseGrading 结果
  const practiced = new Set();     // 已提交过的 uid
  const revealed = new Set();      // 「查看答案」的 uid（全部填答案并锁定）
  const draftCache = new Map();    // uid → 各空输入值数组（避免每次重绘读 localStorage）

  const rowsNow = () => (Array.isArray(ctx.rows) ? ctx.rows : []);

  // ---- 完成标记（flow 优先，缺省回落 completeStep） ----
  function markComplete() {
    const total = rowsNow().length;
    const scores = [...gradings.values()]
      .map((g) => g.scorePct)
      .filter((n) => n !== null);
    const avgScore = scores.length
      ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
      : null;
    const detail = { count: practiced.size, practiced: practiced.size, total, avgScore };
    try {
      if (ctx.flow && typeof ctx.flow.complete === 'function') ctx.flow.complete('cloze', detail);
      else if (typeof ctx.completeStep === 'function') ctx.completeStep('cloze', detail);
    } catch (err) {
      console.warn('[cloze] 标记步骤完成失败', err);
    }
  }

  // ---- 当前句 ----
  function initialUid() {
    const rows = rowsNow();
    if (ctx.currentUid && rows.some((r) => r.uid === ctx.currentUid)) return ctx.currentUid;
    return rows.length ? rows[0].uid : '';
  }
  let currentUid = initialUid();

  function currentRow() {
    return rowsNow().find((r) => r.uid === currentUid) || null;
  }

  function gotoRow(uid) {
    currentUid = uid;
    gradedMode = Boolean(gradings.get(uid) || revealed.has(uid));
    if (typeof ctx.setCurrentUid === 'function') {
      try { ctx.setCurrentUid(uid); } catch { /* 核心不可用时仅本地生效 */ }
    }
    render();
    focusInput();
  }

  function nextRow() {
    const rows = rowsNow();
    const i = rows.findIndex((r) => r.uid === currentUid);
    if (i >= 0 && i + 1 < rows.length) gotoRow(rows[i + 1].uid);
    else toast('已是最后一句');
  }

  function prevRow() {
    const rows = rowsNow();
    const i = rows.findIndex((r) => r.uid === currentUid);
    if (i > 0) gotoRow(rows[i - 1].uid);
    else toast('已是第一句');
  }

  function loadDraft(row) {
    try { return localStorage.getItem(draftStorageKey(ctx.episode.id, row.uid)) || ''; }
    catch { return ''; }
  }

  function saveDraft(row, text) {
    try { localStorage.setItem(draftStorageKey(ctx.episode.id, row.uid), text); }
    catch { /* localStorage 不可用时不影响作答 */ }
  }

  function readDrafts(row) {
    const n = blankCount(row.cloze && row.cloze.tokens);
    if (!draftCache.has(row.uid)) {
      draftCache.set(row.uid, draftValuesFromString(loadDraft(row), n));
    }
    const cached = draftCache.get(row.uid);
    while (cached.length < n) cached.push('');
    cached.length = n;
    return cached;
  }

  function readInputValues() {
    return [...host.querySelectorAll('.tr-blank-input')].map((input) => input.value);
  }

  // ---- 提交（viewAnswer=true 即「查看答案」：无论草稿有无，一律按空草稿走判分，
  //      服务端返回全部 missing + 正确词，顺带保留打点/尝试记录） ----
  async function submit(viewAnswer = false) {
    const row = currentRow();
    if (!row || submitting || (gradedMode && !viewAnswer)) return;
    const values = readInputValues();
    const draft = viewAnswer ? '' : joinDraftValues(values);
    if (!viewAnswer && !draft) {
      toast('先输入挖空的词再提交');
      return;
    }
    if (!ctx.api || typeof ctx.api.submitKeyword !== 'function') {
      toastErr(new Error('submitKeyword 接口不可用'));
      return;
    }
    submitting = true;
    setBusy(true);
    try {
      const result = await ctx.api.submitKeyword(row.uid, draft);
      if (disposed) return;
      const parsed = parseGrading(result, blankCount(row.cloze && row.cloze.tokens));
      gradings.set(row.uid, parsed);
      practiced.add(row.uid);
      draftCache.set(row.uid, viewAnswer ? [] : values); // 查看答案=放弃本次作答，清除本地草稿
      saveDraft(row, viewAnswer ? '' : draft);
      if (viewAnswer) revealed.add(row.uid);
      gradedMode = true;
      render();
      markComplete();
    } catch (err) {
      if (!disposed) toastErr(err);
    } finally {
      submitting = false;
      if (!disposed) setBusy(false);
    }
  }

  function setBusy(busy) {
    host.querySelectorAll('.tr-blank-input, .tr-cloze-tool').forEach((el) => {
      el.disabled = busy;
    });
    host.querySelector('.tr-cloze-card')?.classList.toggle('is-busy', busy);
  }

  // ---- 播放控制（工具栏 ▶/⏸：播放当前行，播放中再点暂停） ----
  function togglePlay() {
    const row = currentRow();
    if (!row) return;
    try {
      if (!ctx.player.isPaused()) {
        ctx.player.togglePlay();
        ctx.range.stop();
      } else {
        ctx.playRow(row);
      }
    } catch (err) {
      toastErr(err);
    }
    syncPlayButton();
  }

  function syncPlayButton() {
    if (disposed) return;
    const btn = host.querySelector('[data-act="play"]');
    if (!btn) return;
    const playing = !ctx.player.isPaused();
    btn.innerHTML = trainingIconHtml(playing ? 'pause' : 'play');
    btn.setAttribute('aria-label', playing ? '暂停' : '播放');
    btn.setAttribute('aria-pressed', String(playing));
  }

  // ---- 查看答案（工具栏灯泡）：已判分直接用答案；未判分走空草稿提交链路 ----
  async function revealAnswer() {
    const row = currentRow();
    if (!row || submitting) return;
    const graded = gradings.get(row.uid);
    const hasAnswers = graded && graded.blanks.some((b) => b.answer);
    if (hasAnswers) {
      revealed.add(row.uid);
      gradedMode = true;
      render();
      return;
    }
    await submit(true);
  }

  // ---- 渲染 ----
  function render() {
    const row = currentRow();
    const rows = rowsNow();
    const total = rows.length;
    if (!row) {
      host.innerHTML = `
        <section class="card">
          <div class="tr-step-head">
            <h3 class="tr-step-title">听写挖空</h3>
            <span class="tr-count">已练习 ${practiced.size} / 共 ${total}</span>
          </div>
          <p class="tr-empty">本篇没有可练的句子。</p>
        </section>`;
      return;
    }

    const tokens = row.cloze && row.cloze.tokens;
    const graded = gradings.get(row.uid) || null;
    const reveal = revealed.has(row.uid);
    const answers = clozeBlankAnswers(tokens, row.en);
    const drafts = reveal ? [] : readDrafts(row);
    const playing = !ctx.player.isPaused();

    host.innerHTML = `
      <section class="card tr-cloze-step">
        <div class="tr-step-head">
          <h3 class="tr-step-title">听写挖空</h3>
          <span class="tr-count">已练习 ${practiced.size} / 共 ${total}</span>
          <span class="tr-spring"></span>
          <span class="tr-muted small">Enter 提交 · 判分后再按 Enter 下一句</span>
        </div>
        <div class="tr-cloze-card" data-uid="${esc(row.uid)}">
          <div class="tr-row-head tr-cloze-head">
            <span class="tr-idx">${esc(String(row.lineIdx + 1))}</span>
            ${row.difficult ? '<span class="badge badge-yellow">难句</span>' : ''}
            ${graded ? `<span class="tr-graded">已练习${graded.scorePct !== null ? ` · ${graded.scorePct} 分` : ''}</span>` : ''}
          </div>
          <div class="tr-cloze-text${graded ? ' is-graded' : ''}">${clozeInlineHtml(tokens, {
            answers,
            drafts,
            blanks: graded ? graded.blanks : null,
            reveal,
            readonly: Boolean(graded),
          })}</div>
        </div>
        ${clozeToolbarHtml({ difficult: Boolean(row.difficult), playing })}
      </section>`;

    bindRowEvents();
    syncPlayButton();
  }

  function focusInput() {
    const input = host.querySelector('.tr-blank-input:not([readonly]):not(:disabled)');
    if (input) input.focus();
  }

  function bindRowEvents() {
    const row = currentRow();
    if (!row) return;

    const inputs = [...host.querySelectorAll('.tr-blank-input')];
    inputs.forEach((input) => {
      input.addEventListener('input', () => {
        const values = readInputValues();
        draftCache.set(row.uid, values);
        saveDraft(row, joinDraftValues(values));
      });
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (gradedMode) nextRow();
        else submit();
      });
    });

    host.querySelector('[data-act="prev"]')?.addEventListener('click', prevRow);
    host.querySelector('[data-act="next"]')?.addEventListener('click', nextRow);
    host.querySelector('[data-act="play"]')?.addEventListener('click', togglePlay);
    host.querySelector('[data-act="answer"]')?.addEventListener('click', () => { revealAnswer(); });
    host.querySelector('[data-act="star"]')?.addEventListener('click', () => {
      try { ctx.toggleDifficult(row); } catch (err) { toastErr(err); }
    });

    // 点句子任意处重听（输入框/按钮冒泡除外）
    host.querySelector('.tr-cloze-card')
      ?.addEventListener('click', (event) => {
        if (event.target.closest('input, button')) return;
        try { ctx.playRow(row); } catch (err) { toastErr(err); }
      });
  }

  // ---- 核心事件同步 ----
  const unsubscribe = (() => {
    if (typeof ctx.subscribe !== 'function') return () => {};
    return ctx.subscribe((event) => {
      if (disposed) return;
      // 核心以 fn(type, payload) 回调；兼容对象事件形态
      const type = typeof event === 'string' ? event : event && event.type;
      if (type === 'rowchange' || type === 'rowschange') {
        // 难句标记 / 行集变化：重绘当前卡；若核心切换了 currentUid 则跟随
        let moved = false;
        const uid = ctx.currentUid;
        if (uid && uid !== currentUid && rowsNow().some((r) => r.uid === uid)) {
          currentUid = uid;
          gradedMode = Boolean(gradings.get(uid) || revealed.has(uid));
          moved = true;
        }
        render();
        if (moved) focusInput();
      }
    });
  })();

  // 播放状态同步（文件音频走事件，TTS 无 audio 事件，用轻量轮询兜底）
  const onAudioState = () => syncPlayButton();
  const audioEl = ctx.audio;
  ['play', 'pause', 'ended', 'loadedmetadata'].forEach((name) => {
    try { audioEl?.addEventListener(name, onAudioState); } catch { /* 无 audio 时忽略 */ }
  });
  const playPoll = setInterval(syncPlayButton, 500);

  render();
  focusInput();

  // ---- cleanup：摘订阅/监听；DOM 随 host 清空，异步回包用 disposed 丢弃 ----
  return function cleanup() {
    disposed = true;
    clearInterval(playPoll);
    ['play', 'pause', 'ended', 'loadedmetadata'].forEach((name) => {
      try { audioEl?.removeEventListener(name, onAudioState); } catch { /* 忽略 */ }
    });
    try { unsubscribe(); } catch { /* 订阅已失效则忽略 */ }
  };
}
