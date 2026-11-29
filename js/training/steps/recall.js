// 训练 · 难句复述步骤（recall）：难句重听评分 + 按段中文复述（藏英文、显示/隐藏答案 + 自评）。
// 挂载协议：export mount(ctx, host) -> cleanup；不 new Player、不 setDestroy。
// - 难句列表默认取本篇 difficult=true 的行：重听 / 取消难句 / SM-2 评分
//   （忘记0 困难2 良好4 简单5）走 ctx.api.gradeReview(episodeId, sentenceId, quality, lineUid)，
//   评分成功即移出待评列表。
// - 复述：按 sentenceIdx 分段展示中文、隐藏英文；显示/隐藏答案 + 自评
//   卡住/基本完成/流利，全部自评完自动 flow.complete。
// - 无难句时给明确空态 + 返回 listen 入口，不报错。

import { esc, toast, toastErr } from '../../util.js';

// ===== 纯函数区（可测试） START =====
const GRADES = [
  { quality: 0, label: '忘记' },
  { quality: 2, label: '困难' },
  { quality: 4, label: '良好' },
  { quality: 5, label: '简单' },
];

export function gradeChoices() {
  return GRADES.map((g) => ({ ...g }));
}

/** 按 sentenceIdx 把行聚成段（复述单位）；段内中文/英文按行序拼接。 */
export function groupParagraphs(rows) {
  const map = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const key = row.sentenceIdx;
    if (!map.has(key)) map.set(key, { sentenceIdx: key, sentenceId: row.sentenceId, lines: [] });
    map.get(key).lines.push(row);
  });
  return [...map.values()].map((g) => ({
    sentenceIdx: g.sentenceIdx,
    sentenceId: g.sentenceId,
    zh: g.lines.map((r) => r.zh || '').filter(Boolean).join(' '),
    en: g.lines.map((r) => r.en || '').filter(Boolean).join(' '),
  }));
}

export const SELF_GRADES = [
  { value: 'stuck', label: '卡住' },
  { value: 'partial', label: '基本完成' },
  { value: 'fluent', label: '流利' },
];

/** 自评统计：{stuck, partial, fluent, assessed, total}。 */
export function selfAssessStats(assessed, total) {
  const stats = { stuck: 0, partial: 0, fluent: 0, assessed: 0, total };
  assessed.forEach((v) => {
    if (v in stats) stats[v] += 1;
    stats.assessed += 1;
  });
  return stats;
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

  let disposed = false;
  const gradedUids = new Set();        // 本次已评分的行
  const assessed = new Map();          // sentenceId → 'stuck'|'partial'|'fluent'
  const shownAnswers = new Set();      // 已点「显示答案」的 sentenceId
  let completed = false;

  const rowsNow = () => (Array.isArray(ctx.rows) ? ctx.rows : []);
  const difficultRows = () => rowsNow().filter((r) => r.difficult);
  const pendingDifficult = () => difficultRows().filter((r) => !gradedUids.has(r.uid));
  const paragraphs = () => groupParagraphs(rowsNow());

  function markComplete() {
    if (completed) return;
    const stats = selfAssessStats([...assessed.values()], paragraphs().length);
    const detail = {
      count: gradedUids.size,
      graded: gradedUids.size,
      difficult: difficultRows().length,
      retold: stats.assessed,
      paragraphs: stats.total,
      self: stats,
    };
    try {
      if (ctx.flow && typeof ctx.flow.complete === 'function') ctx.flow.complete('recall', detail);
      else if (typeof ctx.completeStep === 'function') ctx.completeStep('recall', detail);
      completed = true;
    } catch (err) {
      console.warn('[recall] 标记步骤完成失败', err);
    }
  }

  // ---- 难句评分 ----
  async function grade(row, quality) {
    if (!ctx.api || typeof ctx.api.gradeReview !== 'function') {
      toastErr(new Error('gradeReview 接口不可用'));
      return;
    }
    try {
      await ctx.api.gradeReview(ctx.episode.id, row.sentenceId, quality, row.uid);
      gradedUids.add(row.uid);
      toast(`已评分：${(GRADES.find((g) => g.quality === quality) || {}).label || quality}`);
      render();
    } catch (err) {
      toastErr(err);
    }
  }

  function selfAssess(para, value) {
    assessed.set(para.sentenceId, value);
    render();
    const stats = selfAssessStats([...assessed.values()], paragraphs().length);
    if (stats.assessed >= stats.total && !completed) {
      markComplete();
      toast('复述自评完成，本篇训练收工！');
    }
  }

  // ---- 渲染 ----
  function updateCount() {
    const el = host.querySelector('[data-role="count"]');
    if (el) el.textContent = `待评难句 ${pendingDifficult().length} · 本次已评 ${gradedUids.size}`;
  }

  function difficultHtml() {
    const rows = difficultRows();
    const pending = pendingDifficult();
    const showZh = ctx.showChinese !== false;
    if (!rows.length) {
      return `
        <div class="tr-empty">
          本篇没有标记难句，直接做下面的复述就行。<br>
          <button type="button" class="btn btn-sm" data-act="back-listen" style="margin-top:10px">← 返回精听（listen）</button>
        </div>`;
    }
    if (!pending.length) {
      return '<div class="tr-empty">本篇难句已全部评分完成，继续下面的复述吧。</div>';
    }
    return `
      <div class="tr-list">
        ${pending.map((row) => `
          <div class="tr-row" data-uid="${esc(row.uid)}">
            <div class="tr-row-head">
              <span class="tr-idx">${esc(String(row.lineIdx + 1))}</span>
              <span class="badge badge-yellow">难句</span>
            </div>
            ${showZh ? `<div class="tr-zh">${esc(row.zh || '')}</div>` : ''}
            <div class="tr-en">${esc(row.en || '')}</div>
            <div class="tr-actions">
              <button type="button" class="btn btn-sm" data-act="relisten">▶ 重听</button>
              <button type="button" class="btn btn-sm" data-act="undiff" title="移出难句列表">☆ 取消难句</button>
              <span class="tr-spring"></span>
              <span class="tr-muted small">评分：</span>
              ${gradeChoices().map((g) =>
                `<button type="button" class="btn btn-sm" data-act="grade" data-q="${g.quality}" title="${g.label}（${g.quality}）">${g.label}</button>`).join('')}
            </div>
          </div>`).join('')}
      </div>`;
  }

  function retellHtml() {
    const paras = paragraphs();
    if (!paras.length) return '<div class="tr-empty">本篇没有可复述的内容。</div>';
    return `
      <div class="tr-list">
        ${paras.map((p) => {
          const mine = assessed.get(p.sentenceId) || '';
          return `
          <div class="tr-row tr-para" data-sid="${esc(String(p.sentenceId))}">
            <div class="tr-row-head">
              <span class="tr-idx">段 ${esc(String(p.sentenceIdx + 1))}</span>
              ${mine ? `<span class="tr-graded">${esc((SELF_GRADES.find((s) => s.value === mine) || {}).label || '已自评')}</span>` : ''}
            </div>
            <div class="tr-para-zh">${esc(p.zh || '（本段暂无中文）')}</div>
            <div class="tr-para-en" ${shownAnswers.has(p.sentenceId) ? '' : 'hidden'}>${esc(p.en || '')}</div>
            <div class="tr-actions">
              <button type="button" class="btn btn-sm" data-act="show-en">显示 / 隐藏答案</button>
              <span class="tr-spring"></span>
              <span class="tr-muted small">自评：</span>
              ${SELF_GRADES.map((s) =>
                `<button type="button" class="btn btn-sm ${mine === s.value ? 'tr-self-on' : ''}" data-act="self" data-value="${s.value}">${s.label}</button>`).join('')}
            </div>
          </div>`;
        }).join('')}
      </div>`;
  }

  function render() {
    host.innerHTML = `
      <section class="card">
        <div class="tr-step-head">
          <h3 class="tr-step-title">难句复习</h3>
          <span class="tr-count" data-role="count">待评难句 ${pendingDifficult().length} · 本次已评 ${gradedUids.size}</span>
          <span class="tr-spring"></span>
          <span class="tr-muted small">评分：忘记 0 · 困难 2 · 良好 4 · 简单 5</span>
        </div>
        ${difficultHtml()}
      </section>
      <section class="card">
        <div class="tr-step-head">
          <h3 class="tr-step-title">复述模式</h3>
          <span class="tr-count">${paragraphs().length} 段</span>
          <span class="tr-spring"></span>
        </div>
        ${retellHtml()}
        <div class="tr-footer">
          <span class="tr-muted small">全部段落自评后自动完成本步。</span>
        </div>
      </section>`;
    bindEvents();
    updateCount();
  }

  function bindEvents() {
    host.querySelector('[data-act="back-listen"]')?.addEventListener('click', () => {
      try { ctx.goStep('listen'); } catch (err) { toastErr(err); }
    });
    host.querySelectorAll('[data-act="relisten"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = findRowByCard(btn);
        if (!row) return;
        try { ctx.playRow(row); } catch (err) { toastErr(err); }
      });
    });
    host.querySelectorAll('[data-act="undiff"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = findRowByCard(btn);
        if (!row) return;
        try { ctx.toggleDifficult(row); } catch (err) { toastErr(err); }
      });
    });
    host.querySelectorAll('[data-act="grade"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = findRowByCard(btn);
        if (!row) return;
        grade(row, Number(btn.dataset.q));
      });
    });
    host.querySelectorAll('[data-act="show-en"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('.tr-para');
        if (!card) return;
        const sid = castSentenceId(card.dataset.sid);
        if (!shownAnswers.has(sid)) shownAnswers.add(sid);
        else shownAnswers.delete(sid);
        const en = card.querySelector('.tr-para-en');
        if (en) en.hidden = !en.hidden;
      });
    });
    host.querySelectorAll('[data-act="self"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('.tr-para');
        if (!card) return;
        const para = paragraphs().find((p) => String(p.sentenceId) === String(castSentenceId(card.dataset.sid)));
        if (para) selfAssess(para, btn.dataset.value);
      });
    });
  }

  // 卡片行里反查难句行（评分/重听/取消难句共用）
  function findRowByCard(el) {
    const card = el.closest('.tr-row');
    if (!card || !card.dataset.uid) return null;
    return rowsNow().find((r) => r.uid === card.dataset.uid) || null;
  }

  // sentenceId 可能是数字也可能是字符串，data-* 出来一定是字符串；统一按原值比较
  function castSentenceId(sid) {
    const rows = rowsNow();
    const hit = rows.find((r) => String(r.sentenceId) === String(sid));
    return hit ? hit.sentenceId : sid;
  }

  // ---- 核心事件同步 ----
  const unsubscribe = (() => {
    if (typeof ctx.subscribe !== 'function') return () => {};
    return ctx.subscribe((event) => {
      if (disposed) return;
      const type = typeof event === 'string' ? event : event && event.type;
      if (type === 'rowchange' || type === 'rowschange' || type === 'zhchange') {
        render();   // 难句集合 / 中文开关变化 → 重绘
        updateCount();
      }
    });
  })();

  render();

  // ---- cleanup：停 range、摘订阅 ----
  return function cleanup() {
    if (disposed) return;
    disposed = true;
    try {
      if (ctx.range && typeof ctx.range.stop === 'function') ctx.range.stop();
    } catch { /* 忽略 */ }
    try { unsubscribe(); } catch { /* 订阅已失效则忽略 */ }
    host.innerHTML = '';
  };
}
