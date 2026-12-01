// 复习页：到期句子列表 + SM-2 评分（0-5，UI 提供 4 档），评完即刷新。

import { api } from '../api.js';
import { esc, toast, toastErr } from '../util.js';

const QUALITIES = [[0, '忘记'], [2, '困难'], [4, '良好'], [5, '简单']];

export async function render(container) {
  container.innerHTML = `
    <section class="card">
      <h2 class="card-title">🔔 复习 <span class="badge badge-purple" id="rvCount">…</span></h2>
      <p class="small muted">在精听页对句子评分后，句子会按 SM-2 间隔进入复习队列。</p>
    </section>
    <div id="rvList" style="display:flex;flex-direction:column;gap:12px"></div>
  `;

  const list = container.querySelector('#rvList');
  const count = container.querySelector('#rvCount');

  async function load() {
    let res;
    try {
      res = await api.dueReviews();
    } catch (err) { toastErr(err); return; }
    count.textContent = `${res.count} 条到期`;

    if (!res.items.length) {
      list.innerHTML = `<section class="card"><p class="empty">
        🎉 当前没有到期的复习。<br><span class="small">去精听页给句子评分，或等待到期日。</span>
        <br><a class="btn btn-sm" style="text-decoration:none;margin-top:10px" href="#/library">去文库挑一篇</a></p></section>`;
      return;
    }

    list.innerHTML = res.items.map((r) => {
      // 行级复习（kind='line'，带 line_uid）：展示行 en/zh，回训练 recall 步；旧段落复习回精听页
      const isLine = r.kind === 'line' || r.line_uid;
      const backLink = isLine
        ? `<a class="btn btn-sm" href="#/training/${esc(r.episode_id)}/recall" style="text-decoration:none">回训练复习 ›</a>`
        : `<a class="btn btn-sm" href="#/study/${esc(r.episode_id)}" style="text-decoration:none">回精听 ›</a>`;
      return `
      <section class="card review-card" data-ep="${esc(r.episode_id)}" data-sid="${r.sentence_id}"${isLine ? ` data-line-uid="${esc(r.line_uid)}"` : ''}>
        <div class="row-between">
          <span class="due-date">到期 ${esc(r.due_date)} · 间隔${r.interval_days}天 · 容易度${r.ease}${isLine ? ' · 行级' : ''}</span>
          ${backLink}
        </div>
        <p class="sent-en">${esc(r.en)}</p>
        <p class="sent-zh">${esc(r.zh)}</p>
        <p class="small muted">来自：${esc(r.title || '')}</p>
        <div class="gradebar">
          <span class="small muted">评分：</span>
          ${QUALITIES.map(([q, label]) =>
            `<button class="btn btn-sm" data-q="${q}">${label}(${q})</button>`).join('')}
          <button class="btn btn-sm rv-del-btn" type="button" style="margin-left:auto">删除</button>
        </div>
      </section>`;
    }).join('');

    list.querySelectorAll('.review-card').forEach((card) => {
      card.querySelector('.gradebar').addEventListener('click', async (e) => {
        const delBtn = e.target.closest('.rv-del-btn');
        if (delBtn) {
          if (!window.confirm('从复习列表移除这句？')) return;
          delBtn.disabled = true;
          try {
            await api.deleteReview(
              card.dataset.ep, Number(card.dataset.sid), card.dataset.lineUid || null,
            );
            card.remove();
            const remaining = list.querySelectorAll('.review-card').length;
            count.textContent = `${remaining} 条到期`;
            if (!remaining) {
              list.innerHTML = `<section class="card"><p class="empty">
                🎉 当前没有到期的复习。<br><span class="small">去精听页给句子评分，或等待到期日。</span>
                <br><a class="btn btn-sm" style="text-decoration:none;margin-top:10px" href="#/library">去文库挑一篇</a></p></section>`;
            }
            toast('已移除');
          } catch (err) {
            delBtn.disabled = false;
            toastErr(err);
          }
          return;
        }
        const btn = e.target.closest('button[data-q]');
        if (!btn) return;
        const lineUid = card.dataset.lineUid || null;   // 行级复习带 line_uid，段落复习保持 NULL
        try {
          const row = await api.gradeReview(card.dataset.ep, Number(card.dataset.sid), Number(btn.dataset.q), lineUid);
          toast(`已评分：下次 ${row.due_date}`);
          await load();
        } catch (err) { toastErr(err); }
      });
    });
  }

  await load();
}
