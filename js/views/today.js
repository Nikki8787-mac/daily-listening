// 今日页：今日任务卡片 + 开始学习 + 本段简况。

import { api } from '../api.js';
import { esc, toastErr, toast, originalBadge, REASON_LABEL, fmtSeconds } from '../util.js';

export async function render(container) {
  let task, stats;
  try {
    [task, stats] = await Promise.all([api.today(), api.stats()]);
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p></section>`;
    return;
  }

  const ep = task.episode;
  container.innerHTML = `
    <section class="card hero">
      <h2 class="card-title">🌙 今日任务 <span class="badge reason-chip badge-yellow">${esc(REASON_LABEL[task.reason] || task.reason)}</span></h2>
      ${ep ? `
        <h3 style="margin:6px 0">${esc(ep.title)}</h3>
        <p class="muted">${esc(ep.title_zh)}</p>
        <p class="small">${esc(ep.description_zh || ep.description || '')}</p>
        <p class="small">${originalBadge(ep.is_original)}
           <span class="badge">${ep.push_date || ''}</span>
           ${task.audio_url ? '<span class="badge badge-teal">有音频</span>' : '<span class="badge">无音频</span>'}</p>
        <div class="row" style="margin-top:10px">
          <a class="btn btn-primary" href="#/training/${esc(ep.id)}" style="text-decoration:none" title="五步训练：盲听 → 精听 → 听写 → 跟读 → 复习">五步训练</a>
          <a class="btn btn-sm btn-yellow" href="#/study/${esc(ep.id)}" style="text-decoration:none">▶ 开始学习</a>
          <a class="btn btn-sm" href="#/library" style="text-decoration:none">去文库逛逛</a>
        </div>
      ` : `
        <p class="muted">库中暂无内容。请到「内容管理」导入，或先运行后端种子脚本。</p>
        <a class="btn btn-yellow" href="#/manage" style="text-decoration:none">去内容管理</a>
      `}
    </section>

    <section class="card">
      <h3 class="card-title">今日简况</h3>
      <div class="statgrid">
        <div class="stat"><div class="num">${stats.streak_days}</div><div class="label">连续学习（天）</div></div>
        <div class="stat"><div class="num">${fmtSeconds(stats.today_seconds)}</div><div class="label">今日已学</div></div>
        <div class="stat"><div class="num">${stats.reviews_due}</div><div class="label">待复习</div></div>
        <div class="stat"><div class="num">${stats.vocab_total}</div><div class="label">生词总数</div></div>
      </div>
      <div class="row" style="margin-top:12px">
        ${stats.reviews_due > 0 ? '<a class="btn btn-sm btn-teal" href="#/review" style="text-decoration:none">去复习</a>' : ''}
        <a class="btn btn-sm" href="#/stats" style="text-decoration:none">看统计</a>
      </div>
    </section>

    <section class="card">
      <h3 class="card-title">最后一步</h3>
      <p class="small muted">接口自检：</p>
      <div class="row">
        <button class="btn btn-sm" id="btnHealth">检查后端 /api/health</button>
        <span class="small" id="healthOut"></span>
      </div>
    </section>
  `;

  container.querySelector('#btnHealth').addEventListener('click', async () => {
    try {
      const h = await api.health();
      container.querySelector('#healthOut').textContent =
        `状态 ${h.status}，数据库 ${h.database ? '正常' : '异常'}，共 ${h.episodes} 篇`;
      toast('后端正常');
    } catch (err) { toastErr(err); }
  });
}
