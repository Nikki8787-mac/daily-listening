// 学生端首页：身份门（注册 / token 恢复 / 退出）+ 四区块（问候 / 老师发布过的文章 / 我的本周 / 本周排行）。
// 数据全部走 class-cloud.js（云端为准，localStorage 只做便利缓存）；各区块独立异步加载，
// 失败只在该区块显示「加载失败，点击重试」，不整页炸。身份变化后统一派发 hashchange，
// 由 app.js 的 route() 重走 render（顺带刷新导航裁剪状态）。

import {
  getCachedToken, setCachedToken, clearCachedToken,
  fetchStudentByToken, registerStudent,
  fetchWeeklyTask, fetchPublishedEpisodes, fetchClassCheckins,
  computeLeaderboard, weeklyCalendar,
} from '../class-cloud.js';
import { SUPABASE_URL, SUPABASE_KEY } from '../cloud.js';
import { esc, toast, toastErr, fmtSeconds } from '../util.js';
import { navIconHtml } from '../icons.js';

// ---------- 纯工具（导出供测试 / 教师端复用） ----------

function pad2(n) { return String(n).padStart(2, '0'); }

/** 'YYYY-MM-DD' → 本地 Date（非法返回 null）。 */
function parseISODate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (dt.getFullYear() !== Number(m[1]) || dt.getMonth() !== Number(m[2]) - 1 || dt.getDate() !== Number(m[3])) return null;
  return dt;
}

function formatISO(dt) {
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

/** 今天（本地日期）'YYYY-MM-DD'。 */
export function todayISOStr() { return formatISO(new Date()); }

/**
 * 某日期所在周的周一 ISO（周一为一周起点，本地时间计算）。
 * 与 class-cloud.js periodKey('week') 同规则。非法输入返回 ''。
 */
export function mondayISOOf(dateStr) {
  const dt = parseISODate(dateStr);
  if (!dt) return '';
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7)); // 周日=0 → 回退到周一
  return formatISO(dt);
}

/** 周一 ISO + n 天 → 'YYYY-MM-DD'。非法输入返回 ''。 */
export function addDaysISO(dateStr, n) {
  const dt = parseISODate(dateStr);
  if (!dt) return '';
  dt.setDate(dt.getDate() + n);
  return formatISO(dt);
}

/**
 * ISO 周序号（1-53，周一为一周起点，第 1 周含当年第一个周四）。
 * 「本周第几周」的取值口径。非法输入返回 0。
 */
export function isoWeekNumber(dateStr) {
  const dt = parseISODate(dateStr);
  if (!dt) return 0;
  const utc = new Date(Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate()));
  utc.setUTCDate(utc.getUTCDate() - ((utc.getUTCDay() + 6) % 7) + 3); // 移到本周周四（ISO 周归属看周四）
  const firstThursday = new Date(Date.UTC(utc.getUTCFullYear(), 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);
  return 1 + Math.round((utc - firstThursday) / (7 * 86400000));
}

/**
 * 从打卡原始行构建 episode_id → 标题映射（标题取首个非空值）。
 * 局限：学生没打过卡的篇目拿不到标题，调用方需用 id 兜底。
 */
export function buildTitleMap(checkins) {
  const map = new Map();
  (Array.isArray(checkins) ? checkins : []).forEach((row) => {
    if (!row || !row.episode_id) return;
    const id = String(row.episode_id);
    const title = String(row.episode_title || '').trim();
    if (title && !map.has(id)) map.set(id, title);
  });
  return map;
}

/**
 * 发布流水行 → 去重后的篇目 id 数组（按 published_at 倒序，最新发布的排最前）。
 * 同一 episode_id 被多次发布时取 published_at 最新的一条；同一时间并列按 id 升序稳定。
 * 行缺 episode_id / 空串丢弃；非数组返回 []。
 */
export function uniqueByLatest(rows) {
  const latest = new Map(); // id → published_at
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    if (!row || !row.episode_id) return;
    const id = String(row.episode_id).trim();
    if (!id) return;
    const at = String(row.published_at || '');
    const prev = latest.get(id);
    if (prev === undefined || at > prev) latest.set(id, at);
  });
  return [...latest.entries()]
    .sort((a, b) => b[1].localeCompare(a[1]) || a[0].localeCompare(b[0]))
    .map(([id]) => id);
}

const FLOW_KEY_PREFIX = 'dl:training:flow:'; // 与 training/flow.js 的 KEY_PREFIX 同值（该模块未导出，改前缀须两处同步）
/**
 * 五步训练进度：localStorage 乐观缓存里该篇的已完成步数（0-5）。
 * 无记录（含 localStorage 不可用 / 脏数据）返回 null，调用方据此隐藏进度。
 */
export function localFlowDoneCount(episodeId) {
  let raw = null;
  try { raw = localStorage.getItem(`${FLOW_KEY_PREFIX}${episodeId}`); } catch { return null; }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const steps = parsed && typeof parsed === 'object' ? parsed.steps : null;
    if (!steps || typeof steps !== 'object') return null;
    return Object.values(steps).filter((s) => s && s.done).length;
  } catch { return null; }
}

/** 学生名册（[{token, name}]）：class-cloud 未导出名册接口，按契约直查 students 表。 */
async function fetchRoster(classCode) {
  const params = new URLSearchParams();
  params.set('class_code', `eq.${String(classCode || '').trim()}`);
  params.set('select', 'token,name');
  const h = { apikey: SUPABASE_KEY, Accept: 'application/json' };
  if (/^eyJ/.test(SUPABASE_KEY)) h.Authorization = `Bearer ${SUPABASE_KEY}`; // 旧版 anon JWT 才需要
  const res = await fetch(`${SUPABASE_URL}/rest/v1/students?${params}`, { headers: h });
  if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

// ---------- 身份门 ----------

/** 身份页：欢迎语 + 学生注册表单 + 教师入口（#/teacher 路由由 D4 建，暂由路由兜底页承接）。 */
function renderIdentity(container) {
  container.innerHTML = `
    <section class="card hero" style="max-width:520px;margin:0 auto;width:100%">
      <h2 class="card-title">🌙 每日英语听力</h2>
      <p class="muted">课堂听力训练 · 打卡与排行存在云端，换设备输入姓名 + 班级码即可找回进度。</p>
    </section>
    <section class="card" style="max-width:520px;margin:0 auto;width:100%">
      <h3 class="card-title">我是学生</h3>
      <div style="display:flex;flex-direction:column;gap:10px">
        <input id="stuName" type="text" placeholder="我的姓名" autocomplete="name" style="font-size:16px;padding:12px">
        <input id="stuClass" type="text" placeholder="班级码（老师发给你）" autocomplete="off" style="font-size:16px;padding:12px">
        <button id="stuEnter" class="btn btn-primary" style="padding:12px;font-size:16px">进入</button>
      </div>
      <p class="small" style="margin:16px 0 0;text-align:right"><a href="#/teacher">教师入口</a></p>
    </section>
  `;

  const nameEl = container.querySelector('#stuName');
  const classEl = container.querySelector('#stuClass');
  const btn = container.querySelector('#stuEnter');

  async function submit() {
    const name = nameEl.value.trim();
    const code = classEl.value.trim();
    if (!name) { toast('请先填写姓名'); nameEl.focus(); return; }
    if (!code) { toast('请先填写班级码'); classEl.focus(); return; }
    btn.disabled = true;
    btn.textContent = '进入中…';
    try {
      const student = await registerStudent(name, code);
      setCachedToken(student.token); // registerStudent 内部已缓存，这里按契约显式兜底
      // 身份变化 → 派发 hashchange 让 route() 重走 render 并刷新导航
      window.dispatchEvent(new Event('hashchange'));
    } catch (err) {
      toastErr(err);
    } finally {
      btn.disabled = false;
      btn.textContent = '进入';
    }
  }

  btn.addEventListener('click', submit);
  [nameEl, classEl].forEach((el) => el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  }));
  nameEl.focus();
}

/**
 * render 入口（与 views/ 其他页同形）：先过身份门。
 * - 有缓存 token → fetchStudentByToken 恢复身份，成功进首页；
 * - 失败（含网络错 / token 失效）→ 清缓存回身份页；
 * - 无缓存 → 直接身份页。
 */
export async function render(container) {
  const cachedToken = getCachedToken();
  if (cachedToken) {
    container.innerHTML = '<section class="card"><p class="muted">正在恢复身份…</p></section>';
    try {
      const student = await fetchStudentByToken(cachedToken);
      if (student) {
        renderHome(container, student);
        return;
      }
    } catch (err) {
      console.warn('学生身份恢复失败（按未登录处理）', err);
    }
    clearCachedToken();
  }
  renderIdentity(container);
}

// ---------- 学生首页 ----------

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function renderHome(container, student) {
  const todayStr = todayISOStr();
  const mondayISO = mondayISOOf(todayStr);
  const weekNo = isoWeekNumber(todayStr);

  container.innerHTML = `
    <section class="card hero">
      <h2 class="card-title">你好，${esc(student.name)}
        <button id="stuLogout" class="btn btn-sm" style="margin-left:auto">退出</button></h2>
      <p class="muted">班级 ${esc(student.classCode)} · 第 ${weekNo} 周（按周一起算）</p>
    </section>
    <section class="card" id="stuTaskCard">
      <h3 class="card-title">${navIconHtml('task', 18)} 老师发布过的文章</h3>
      <div class="stu-block"><p class="muted small">加载中…</p></div>
    </section>
    <section class="card" id="stuWeekCard">
      <h3 class="card-title">${navIconHtml('calendar', 18)} 我的本周</h3>
      <div class="stu-block"><p class="muted small">加载中…</p></div>
    </section>
    <section class="card" id="stuBoardCard">
      <h3 class="card-title">${navIconHtml('trophy', 18)} 本周排行</h3>
      <div class="stu-block"><p class="muted small">加载中…</p></div>
    </section>
  `;

  // 退出：清 token 回身份页（经 hashchange 走 route()，顺带恢复导航裁剪）
  container.querySelector('#stuLogout').addEventListener('click', () => {
    clearCachedToken();
    window.dispatchEvent(new Event('hashchange'));
  });

  // 三区块独立异步：各自失败各自重试，骨架始终在
  runBlock(container.querySelector('#stuTaskCard'),
    (body) => loadTaskBlock(body, student, mondayISO, todayStr));
  runBlock(container.querySelector('#stuWeekCard'),
    (body) => loadWeekBlock(body, student, mondayISO));
  runBlock(container.querySelector('#stuBoardCard'),
    (body) => loadBoardBlock(body, student, todayStr));
}

/** 区块执行器：loading → loader 填充；失败 → 「加载失败，点击重试」（点整块重跑）。 */
async function runBlock(card, loader) {
  const body = card.querySelector('.stu-block');
  body.innerHTML = '<p class="muted small">加载中…</p>';
  try {
    await loader(body);
  } catch (err) {
    console.warn('学生首页区块加载失败', err);
    body.innerHTML = '<p class="empty" style="cursor:pointer">加载失败，点击重试</p>';
    body.onclick = () => { body.onclick = null; runBlock(card, loader); };
  }
}

/** 区块一「老师发布过的文章」：发布流水篇目卡片（标题 + 我的打卡状态 + 五步进度），点击进五步训练。 */
async function loadTaskBlock(body, student, mondayISO, todayStr) {
  const checkinsPromise = fetchClassCheckins(student.classCode);
  checkinsPromise.catch(() => {}); // 防「未处理拒绝」告警；真正错误在下方 await 抛出

  let ids = [];
  let fallbackNotice = '';
  try {
    // 数据源 = 发布流水（多次发布并存，教师删周任务也不消失），按 published_at 倒序去重。
    ids = uniqueByLatest(await fetchPublishedEpisodes(student.classCode));
  } catch (err) {
    // 流水表未建（用户尚未执行 SQL）/ 网络失败：回退旧逻辑（本周单条周任务），不白屏。
    console.warn('发布流水加载失败，回退本周任务', err);
    const task = await fetchWeeklyTask(student.classCode, mondayISO);
    ids = (task && Array.isArray(task.episode_ids))
      ? task.episode_ids.map((v) => String(v || '').trim()).filter(Boolean)
      : [];
    fallbackNotice = '<p class="small muted" style="margin:0 0 10px">任务列表加载失败，已显示本周任务</p>';
  }
  const checkins = await checkinsPromise;

  if (!ids.length) {
    body.innerHTML = `${fallbackNotice}<p class="empty">老师还没有发布文章</p>`;
    return;
  }

  const titles = buildTitleMap(checkins);
  // 未打卡过的篇目从 static-pack manifest 取标题兜底（否则学生看到「篇目 {id}」）
  try {
    const mres = await fetch(new URL('static-pack/manifest.json', location.href));
    if (mres.ok) {
      const m = await mres.json();
      (Array.isArray(m.episodes) ? m.episodes : []).forEach((e) => {
        if (e && e.id && !titles.has(String(e.id))) titles.set(String(e.id), String(e.title || ''));
      });
    }
  } catch { /* manifest 不可用时保留 id 兜底 */ }
  const sundayISO = addDaysISO(mondayISO, 6);
  const todaySecByEp = new Map();   // episode_id → 今日打卡累计秒
  const weekEpSet = new Set();      // 本周（周一~周日）打卡过的 episode_id
  (Array.isArray(checkins) ? checkins : []).forEach((row) => {
    if (!row || row.student_token !== student.token || !row.episode_id) return;
    const epId = String(row.episode_id);
    if (row.date === todayStr) todaySecByEp.set(epId, Number(row.duration_sec) || 0);
    if (row.date >= mondayISO && row.date <= sundayISO) weekEpSet.add(epId);
  });

  body.innerHTML = `${fallbackNotice}<div style="display:flex;flex-direction:column;gap:10px">${ids.map((id) => {
    const todayMin = todaySecByEp.has(id) ? Math.round(todaySecByEp.get(id) / 60) : null;
    const done = localFlowDoneCount(id); // null = 本机无训练记录，不显示进度
    return `
      <a href="#/training/${esc(id)}/listening" style="text-decoration:none;color:inherit">
        <div class="ep-card" style="border:2.5px solid var(--border);border-radius:12px;padding:10px 12px;background:var(--surface-2);box-shadow:var(--shadow-sm)">
          <div style="font-weight:800">${esc(titles.get(id) || `篇目 ${id}`)}</div>
          <div class="small muted" style="margin-top:4px">
            今日 ${todayMin == null ? '—' : `${todayMin} 分钟`}
            ${weekEpSet.has(id) ? ' · 本周已打卡 ✓' : ''}
            ${done != null ? ` · 五步 ${done}/5 ✓` : ''}
          </div>
        </div>
      </a>`;
  }).join('')}</div>`;
}

/** 区块二「我的本周」：周一~周日 7 天横条（时长分钟 / —，有打卡高亮）+ 本周累计。 */
async function loadWeekBlock(body, student, mondayISO) {
  const checkins = await fetchClassCheckins(student.classCode);
  const days = weeklyCalendar(checkins, student.token, mondayISO);
  const total = days.reduce((sum, d) => sum + (Number(d.durationSec) || 0), 0);

  body.innerHTML = `
    <div class="row" style="align-items:stretch">
      ${days.map((d, i) => {
        const hot = (Number(d.durationSec) || 0) > 0 || (d.episodes && d.episodes.length > 0);
        const min = Math.round((Number(d.durationSec) || 0) / 60);
        return `
          <div style="flex:1;min-width:0;text-align:center;border:2px solid var(--border);border-radius:10px;padding:8px 2px;background:${hot ? 'var(--accent-soft)' : 'transparent'}">
            <div class="small" style="font-weight:700">${WEEKDAY_NAMES[i]}</div>
            <div class="small muted">${esc(d.date.slice(5))}</div>
            <div style="font-weight:800;margin-top:2px">${hot ? `${min} 分钟` : '—'}</div>
          </div>`;
      }).join('')}
    </div>
    <p class="small" style="margin:10px 0 0">本周累计：<b>${esc(fmtSeconds(total))}</b></p>
  `;
}

/** 区块三「本周排行」：全班打卡 + 名册 → computeLeaderboard('week') 前 12 名，自己高亮。 */
async function loadBoardBlock(body, student, refDate) {
  const [checkins, roster] = await Promise.all([
    fetchClassCheckins(student.classCode),
    fetchRoster(student.classCode),
  ]);
  const list = computeLeaderboard(checkins, roster, 'week', refDate).slice(0, 12);
  if (!list.length) {
    body.innerHTML = '<p class="empty">本周还没有打卡记录，去完成本周任务吧</p>';
    return;
  }

  body.innerHTML = `
    <table class="timetable">
      <thead><tr><th>#</th><th>姓名</th><th>次数</th><th>时长</th></tr></thead>
      <tbody>
        ${list.map((row, i) => {
          const me = row.name === student.name; // 排行按姓名聚合，重名会同高亮（小班可接受）
          return `
            <tr style="${me ? 'background:var(--yellow)' : ''}">
              <td>${i + 1}</td>
              <td>${esc(row.name)}${me ? ' <span class="badge badge-purple">我</span>' : ''}</td>
              <td>${row.count}</td>
              <td>${esc(fmtSeconds(row.durationSec))}</td>
            </tr>`;
        }).join('')}
      </tbody>
    </table>
    <p class="small muted" style="margin:8px 0 0">按打卡次数排序（并列看总时长），仅显示前 12 名</p>
  `;
}
