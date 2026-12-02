// 训练 · 听写挖空步骤（cloze）：按 row.cloze.tokens 渲染挖空卡，单一连续输入框作答。
// 挂载协议：export mount(ctx, host) -> cleanup；不 new Player、不 setDestroy（由核心统一清理）。
// 判分走 ctx.api.submitKeyword(uid, draft)（答案不下发，服务端按关键词比对）；
// 草稿按 episodeId + lineUid 存 localStorage；Enter 提交，再 Enter 下一句。
// 纯函数区（可测试）放文件头部：token 规整 / 判分结果归一 / 得分换算。

import { esc, toast, toastErr } from '../../util.js';

// ===== 纯函数区（可测试） START =====
const DRAFT_PREFIX = 'dl:training:cloze';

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
 * 判分后单个挖空的对照栈 HTML（纯函数）：
 * - 上行 .cloze-cmp-user：用户输入词（.ok 绿 / .bad 红删线 / .miss 灰「—」）；
 * - 下行 .cloze-cmp-ans：正确答案小字（仅错/漏且有答案词时显示；正确不重复）。
 */
export function clozeBlankCompareHtml(graded, index = 0) {
  const g = graded && typeof graded === 'object' ? graded : { status: 'missing', answer: '' };
  const status = classifyStatus(g.status);
  const answer = String(g.answer ?? '');
  const draft = String(g.draft ?? '').trim();

  let userCls;
  let userText;
  if (status === 'correct') {
    userCls = 'ok';
    userText = draft || answer || '✓';
  } else if (status === 'wrong') {
    userCls = 'bad';
    userText = draft || '—';
  } else {
    userCls = 'miss';
    userText = '—';
  }

  const ansHtml = status !== 'correct' && answer
    ? `<span class="cloze-cmp-ans">${esc(answer)}</span>`
    : '';

  return `<span class="tr-blank ${status} cloze-cmp" data-bi="${esc(String(index))}">`
    + `<span class="cloze-cmp-user ${userCls}">${esc(userText)}</span>`
    + ansHtml
    + '</span>';
}

/** 挖空卡的 HTML：非空位原文（转义），未判分空位为下划线占位；判分后渲染用户输入/正确答案对照栈。 */
export function clozeCardHtml(tokens, blanks) {
  const norm = normalizeClozeTokens(tokens);
  let bi = 0;
  return norm.map((token) => {
    if (!token.blank) {
      return `<span class="tr-tok">${esc(token.text)}</span>`;
    }
    const idx = bi;
    bi += 1;
    const graded = Array.isArray(blanks) ? blanks[idx] : null;
    if (graded) {
      return clozeBlankCompareHtml(graded, idx);
    }
    return `<span class="tr-blank" data-bi="${idx}">${'＿'.repeat(4)}</span>`;
  }).join(' ');
}

/** 中文提示遮罩的类名：默认模糊态，revealed 时切清晰（版式不跳动，仅听写卡内生效）。 */
export function zhMaskClass(revealed) {
  return `tr-zh tr-zh-mask${revealed ? ' revealed' : ''}`;
}

/**
 * 中文遮罩点击后的状态流转（纯函数）：
 * revealed 取反；提示小字「点击查看中文」首次点击后随 revealed=true 永久隐藏。
 * 每句进入时重置为 { revealed:false, hintDismissed:<会话级> }。
 */
export function toggleZhMaskState(state) {
  const s = state && typeof state === 'object' ? state : {};
  const revealed = !s.revealed;
  return { revealed, hintDismissed: Boolean(s.hintDismissed) || revealed };
}

/** 「查看答案」按钮：未判分时显示；点击以空草稿走提交链路，判分后由「下一句」接替。 */
export function viewAnswerButtonHtml(gradedHere) {
  return gradedHere
    ? ''
    : '<button type="button" class="btn btn-sm" data-act="skip" title="放弃本次作答，直接查看正确答案">查看答案</button>';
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
  let zhRevealed = false;          // 中文提示遮罩：每句重置为模糊态（仅内存，不入 localStorage）
  let zhHintDismissed = false;     // 「点击查看中文」小字：首次点击后整步隐藏
  const gradings = new Map();      // uid → parseGrading 结果
  const practiced = new Set();     // 已提交过的 uid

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
    gradedMode = Boolean(gradings.get(uid)); // 上一句返回已判分句时进入展示态（含「查看答案」后的句）
    zhRevealed = false;                      // 每句重置中文遮罩为模糊态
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

  function loadDraft(row) {
    try { return localStorage.getItem(draftStorageKey(ctx.episode.id, row.uid)) || ''; }
    catch { return ''; }
  }

  function saveDraft(row, text) {
    try { localStorage.setItem(draftStorageKey(ctx.episode.id, row.uid), text); }
    catch { /* localStorage 不可用时不影响作答 */ }
  }

  // ---- 提交（viewAnswer=true 即「查看答案」：无论草稿有无，一律按空草稿走判分，服务端返回全部 missing + 正确词） ----
  async function submit(viewAnswer = false) {
    const row = currentRow();
    if (!row || submitting || gradedMode) return;
    const input = host.querySelector('.tr-input');
    const draft = viewAnswer ? '' : (input ? input.value : '').trim();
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
      saveDraft(row, viewAnswer ? '' : input.value); // 查看答案=放弃本次作答，清除本地草稿
      gradedMode = true;
      render();
      markComplete();
      if (parsed.scorePct !== null && parsed.scorePct < 80 && !row.difficult) {
        // 低分自动给难句提示（不强制，由用户一键加入）
        renderHardHint(parsed.scorePct);
      }
    } catch (err) {
      if (!disposed) toastErr(err);
    } finally {
      submitting = false;
      if (!disposed) setBusy(false);
    }
  }

  function setBusy(busy) {
    const btn = host.querySelector('[data-act="submit"]');
    const skipBtn = host.querySelector('[data-act="skip"]');
    const input = host.querySelector('.tr-input');
    if (btn) btn.disabled = busy;
    if (skipBtn) skipBtn.disabled = busy;
    if (input) input.disabled = busy;
  }

  function renderHardHint(scorePct) {
    const row = currentRow();
    if (!row || host.querySelector('.tr-hard-hint')) return;
    const hint = document.createElement('div');
    hint.className = 'tr-hard-hint';
    hint.innerHTML = `
      <span>得分 ${scorePct}（低于 80），建议加入难句复习</span>
      <button type="button" class="btn btn-sm tr-star" data-act="hard">★ 加入难句</button>`;
    hint.querySelector('[data-act="hard"]').addEventListener('click', () => {
      try { ctx.toggleDifficult(row); } catch (err) { toastErr(err); }
      hint.remove();
    });
    const card = host.querySelector('.tr-row');
    if (card) card.appendChild(hint);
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

    const graded = gradings.get(row.uid) || null;
    const gradedHere = Boolean(graded);
    // 中文提示是本步的题面（spec：每句中文提示），不受全局中文开关影响；
    // 默认模糊遮罩态，点击该区域切换清晰/模糊（每句重置），提示小字首次点击后隐藏
    const zhText = esc(row.zh || '（本句暂无中文提示，凭听到的原声填空）');
    const zhHtml = `
      <div class="tr-zh-wrap">
        ${zhHintDismissed ? '' : '<div class="tr-muted tr-zh-hint">点击查看中文</div>'}
        <div class="${zhMaskClass(zhRevealed)}" data-act="zh-toggle" role="button" aria-pressed="${zhRevealed}" title="点击切换中文显隐">${zhText}</div>
      </div>`;

    host.innerHTML = `
      <section class="card">
        <div class="tr-step-head">
          <h3 class="tr-step-title">听写挖空</h3>
          <span class="tr-count">已练习 ${practiced.size} / 共 ${total}</span>
          <span class="tr-spring"></span>
          <span class="tr-muted small">Enter 提交 · 判分后再按 Enter 下一句 · 点句子可重听</span>
        </div>
        <div class="tr-row tr-cloze-card" data-uid="${esc(row.uid)}">
          <div class="tr-row-head">
            <span class="tr-idx">${esc(String(row.lineIdx + 1))}</span>
            ${row.difficult ? '<span class="badge badge-yellow">难句</span>' : ''}
            ${gradedHere ? `<span class="tr-graded">已练习${graded.scorePct !== null ? ` · ${graded.scorePct} 分` : ''}</span>` : ''}
          </div>
          ${zhHtml}
          <div class="tr-cloze-text${gradedHere ? ' is-graded' : ''}">${clozeCardHtml(row.cloze && row.cloze.tokens, gradedHere ? graded.blanks : null)}</div>
          ${gradedHere && graded.extras.length
            ? `<div class="tr-result"><span class="tr-muted">多写：</span>${graded.extras.map((w) => `<span class="tr-chip extra">${esc(w)}</span>`).join(' ')}</div>`
            : ''}
          ${gradedHere && graded.segmented
            ? `<div class="tr-muted small">你的分词：${esc(graded.segmented)}</div>`
            : ''}
          <div class="tr-input-line">
            <input type="text" class="tr-input" autocomplete="off" autocapitalize="off"
                   spellcheck="false" placeholder="依次输入挖空的词（空格可省略）"
                   value="${esc(loadDraft(row))}" ${gradedHere ? 'disabled' : ''}>
            ${gradedHere
              ? '<button type="button" class="btn btn-primary" data-act="next">下一句 ⏎</button>'
              : '<button type="button" class="btn btn-primary" data-act="submit">提交 ⏎</button>'}
            <button type="button" class="btn btn-sm" data-act="replay" title="重听本句">▶ 重听</button>
            ${viewAnswerButtonHtml(gradedHere)}
            <button type="button" class="btn btn-sm" data-act="prev" title="上一句">← 上一句</button>
          </div>
        </div>
        <div class="tr-footer">
          <span class="tr-muted small">不做全对要求：每句提交一次即计入练习。</span>
        </div>
      </section>`;

    bindRowEvents();
  }

  function focusInput() {
    const input = host.querySelector('.tr-input');
    if (input && !input.disabled) input.focus();
  }

  function bindRowEvents() {
    const row = currentRow();
    if (!row) return;

    const input = host.querySelector('.tr-input');
    if (input) {
      input.addEventListener('input', () => saveDraft(row, input.value));
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (gradedMode) nextRow();
        else submit();
      });
    }

    host.querySelector('[data-act="submit"]')
      ?.addEventListener('click', () => submit());
    host.querySelector('[data-act="next"]')
      ?.addEventListener('click', () => nextRow());
    host.querySelector('[data-act="skip"]')
      ?.addEventListener('click', () => submit(true)); // 查看答案：空草稿走提交链路
    // 中文遮罩：点击切换清晰/模糊；stopPropagation 隔离卡片「点句子重听」委托，
    // 只就地改类不整卡重绘（保住输入框焦点与未保存草稿的视觉状态）
    host.querySelector('[data-act="zh-toggle"]')
      ?.addEventListener('click', (event) => {
        event.stopPropagation();
        const next = toggleZhMaskState({ revealed: zhRevealed, hintDismissed: zhHintDismissed });
        zhRevealed = next.revealed;
        zhHintDismissed = next.hintDismissed;
        const mask = event.currentTarget;
        mask.classList.toggle('revealed', zhRevealed);
        mask.setAttribute('aria-pressed', String(zhRevealed));
        host.querySelector('.tr-zh-hint')?.remove();
      });
    host.querySelector('[data-act="prev"]')
      ?.addEventListener('click', () => {
        const rows = rowsNow();
        const i = rows.findIndex((r) => r.uid === currentUid);
        if (i > 0) gotoRow(rows[i - 1].uid);
        else toast('已是第一句');
      });
    host.querySelector('[data-act="replay"]')
      ?.addEventListener('click', (event) => {
        event.stopPropagation();
        try { ctx.playRow(row); } catch (err) { toastErr(err); }
      });

    // 点句子任意处重听（输入框/按钮/中文遮罩冒泡除外）
    host.querySelector('.tr-cloze-card')
      ?.addEventListener('click', (event) => {
        if (event.target.closest('input, button, .tr-zh-mask')) return;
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
        const uid = ctx.currentUid;
        if (uid && uid !== currentUid && rowsNow().some((r) => r.uid === uid)) {
          currentUid = uid;
          gradedMode = Boolean(gradings.get(uid));
          zhRevealed = false; // 换句后中文遮罩重置为模糊态
        }
        render();
        focusInput();
      }
    });
  })();

  render();
  focusInput();

  // ---- cleanup：摘订阅；DOM 随 host 清空，异步回包用 disposed 丢弃 ----
  return function cleanup() {
    disposed = true;
    try { unsubscribe(); } catch { /* 订阅已失效则忽略 */ }
  };
}
