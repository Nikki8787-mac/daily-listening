// 统计页：数字卡片 + 近14天 CSS 柱状图。

import { api } from '../api.js';
import { esc, fmtSeconds, toastErr } from '../util.js';

export async function render(container) {
  let s;
  try {
    s = await api.stats();
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p></section>`;
    return;
  }

  const maxSec = Math.max(1, ...s.last_14_days.map((d) => d.seconds));
  const today = s.last_14_days.length ? s.last_14_days[s.last_14_days.length - 1].date : '';
  const bars = s.last_14_days.map((d) => {
    const h = d.seconds > 0 ? Math.max(6, Math.round((d.seconds / maxSec) * 100)) : 3;
    const mmdd = d.date.slice(5).replace('-', '/');
    return `
      <div class="bar-col" title="${esc(d.date)}：${fmtSeconds(d.seconds)}">
        <div class="bar ${d.date === today ? 'bar-today' : ''}" style="height:${h}%"></div>
        <span class="bar-label">${mmdd}</span>
      </div>`;
  }).join('');

  container.innerHTML = `
    <section class="card">
      <h2 class="card-title">📈 学习统计</h2>
      <div class="statgrid">
        <div class="stat"><div class="num">${s.streak_days}</div><div class="label">连续学习（天）</div></div>
        <div class="stat"><div class="num">${fmtSeconds(s.today_seconds)}</div><div class="label">今日学习</div></div>
        <div class="stat"><div class="num">${fmtSeconds(s.study_seconds_total)}</div><div class="label">累计学习</div></div>
        <div class="stat"><div class="num">${s.episodes_completed}/${s.episodes_total}</div><div class="label">学完/全部篇目</div></div>
        <div class="stat"><div class="num">${s.vocab_total}</div><div class="label">生词</div></div>
        <div class="stat"><div class="num">${s.difficult_total}</div><div class="label">困难句</div></div>
      </div>
    </section>

    <section class="card">
      <h3 class="card-title">近 14 天学习时长</h3>
      <div class="bars">${bars}</div>
      <p class="small muted" style="margin-top:6px">最高一天 ${fmtSeconds(maxSec)} · 黄色为今天</p>
    </section>
  `;
}
