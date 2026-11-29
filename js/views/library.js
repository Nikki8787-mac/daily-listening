// 文库页：episode 列表，搜索 + 来源筛选 + 加载更多，进入五步训练。

import { api } from '../api.js';
import { esc, toastErr, originalBadge } from '../util.js';

const LIMIT = 20;

export async function render(container) {
  let source = '';
  let q = '';
  let offset = 0;
  let total = 0;

  container.innerHTML = `
    <section class="card">
      <h2 class="card-title">📚 文库</h2>
      <div class="searchbar">
        <input type="search" id="q" placeholder="搜索标题（中英文）" value="">
        <button class="btn btn-primary" id="btnSearch">搜索</button>
      </div>
      <div class="row" style="margin-top:10px" id="srcChips">
        <button class="btn btn-sm on" data-src="">全部</button>
        <button class="btn btn-sm" data-src="bbc">BBC</button>
      </div>
    </section>
    <div id="epList" style="display:flex;flex-direction:column;gap:12px"></div>
    <div class="row" style="justify-content:center">
      <button class="btn" id="btnMore" hidden>加载更多</button>
    </div>
  `;

  const list = container.querySelector('#epList');
  const btnMore = container.querySelector('#btnMore');

  function cardOf(item) {
    const prog = item.completed
      ? '<span class="badge badge-teal">已学完</span>'
      : (item.position_ms > 0 ? '<span class="badge badge-yellow">学到一半</span>' : '');
    return `
      <section class="card ep-card">
        <div class="row-between">
          <h3 class="ep-title">${esc(item.title)}</h3>
          <div class="row">${originalBadge(item.is_original)}${prog}</div>
        </div>
        <p class="ep-desc">${esc(item.title_zh)}</p>
        <p class="ep-desc">${esc((item.description_zh || item.description || '').slice(0, 90))}</p>
        <div class="row-between">
          <span class="small muted">${item.sentence_count} 句 · ${item.push_date || item.published_at.slice(0, 10)}</span>
          <a class="btn btn-sm btn-primary" href="#/training/${esc(item.id)}" title="五步训练：练习 → 精听 → 听写 → 跟读 → 复习" style="text-decoration:none">进入训练 ›</a>
        </div>
      </section>`;
  }

  async function load(append) {
    try {
      const res = await api.episodes({ q, source, limit: LIMIT, offset });
      total = res.total;
      const html = res.items.map(cardOf).join('');
      list.innerHTML = append ? list.innerHTML + html : html;
      offset += res.items.length;
      btnMore.hidden = offset >= total;
      if (!total) {
        list.innerHTML = '<section class="card"><p class="empty">文库还是空的：先运行后端种子脚本，或等导入接口上线。</p></section>';
      }
    } catch (err) { toastErr(err); }
  }

  container.querySelector('#btnSearch').addEventListener('click', () => {
    q = container.querySelector('#q').value.trim();
    offset = 0;
    load(false);
  });
  container.querySelector('#q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') container.querySelector('#btnSearch').click();
  });

  container.querySelector('#srcChips').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-src]');
    if (!btn) return;
    source = btn.dataset.src;
    container.querySelectorAll('#srcChips .btn').forEach((b) => b.classList.toggle('on', b === btn));
    offset = 0;
    load(false);
  });

  btnMore.addEventListener('click', () => load(true));

  await load(false);
}
