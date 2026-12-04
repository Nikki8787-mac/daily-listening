// 教师端学情看板：口令门（进入 / 首次激活 / 退出）+ 待发布区（文库页「+ 发布」
// 暂存的篇目 chips + 自定义起始日期 + 确认发布）+ 历史任务区（新→旧列表 + 删除
// 发布记录）+ 周期统计卡 + 打卡排名（行点开该生明细）+ CSV 导出。
// 教师身份缓存 localStorage 'dl:class:teacher'（便利层：进入后 fetchClassSettings
// 复核，表被清/口令被改即回门）。数据走 class-cloud.js（云端为准）；名册按
// student-home.js 先例直查 students 表；待发布暂存读 localStorage 'dl:pending-publish'
// （library.js 写入，解析复用其导出的纯函数）。
// 纯函数导出供测试：toCsv / periodRangeLabel / summarize / periodDetailRows /
// studentDetailRows / normalizeManifest / resolveGate / resolveTeacherCache /
// historyRowLabel。

import {
  fetchClassSettings, ensureClassSettings,
  fetchClassCheckins, fetchWeeklyTasks, deleteWeeklyTask, publishWeeklyTask,
  fetchPublishedEpisodes, recallPublishedEpisode,
  computeLeaderboard, periodKey,
} from '../class-cloud.js';
import { SUPABASE_URL, SUPABASE_KEY } from '../cloud.js';
import { api } from '../api.js';
import { esc, toast, toastErr, fmtSeconds } from '../util.js';
import {
  todayISOStr, mondayISOOf, addDaysISO, isoWeekNumber, buildTitleMap,
} from './student-home.js';
import { PENDING_PUBLISH_KEY, pendingPublishList, togglePendingPublish } from './library.js';

const TEACHER_CACHE_KEY = 'dl:class:teacher';  // 教师身份缓存 {classCode, teacherCode}

const PERIODS = [
  { key: 'week', label: '本周' },
  { key: 'month', label: '本月' },
  { key: 'term', label: '本学期' },
  { key: 'all', label: '全部' },
];

const CSV_HEADER = ['姓名', '日期', '篇目', '时长秒'];

// ---------- 纯函数（导出供测试） ----------

/**
 * 行数组 → CSV 文本：BOM(\uFEFF) 开头防 Excel 乱码；含逗号/引号/换行的单元格
 * 用双引号包裹并双写内部引号（RFC 4180）；行间 CRLF。rows 为二维数组，首行表头。
 */
export function toCsv(rows) {
  const cell = (v) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = (Array.isArray(rows) ? rows : [])
    .map((r) => (Array.isArray(r) ? r : [r]).map(cell).join(','));
  return `\uFEFF${lines.join('\r\n')}`;
}

/**
 * 周期展示标签：week → 「11-23 ~ 11-29」（该周周一~周日，不含年份）；month → 'YYYY-MM'；
 * term → 'YYYY 春季/秋季学期'（与 class-cloud.periodKey 同口径，1 月属上年秋季）；
 * all → '全部'；非法日期/未知周期 → ''。
 */
export function periodRangeLabel(period, refDate = '') {
  if (period === 'all') return '全部';
  const date = refDate || todayISOStr();
  if (period === 'week') {
    const monday = mondayISOOf(date);
    if (!monday) return '';
    return `${monday.slice(5)} ~ ${addDaysISO(monday, 6).slice(5)}`;
  }
  const key = periodKey(date, period); // month → 'YYYY-MM'；term → 'YYYY-spring'/'YYYY-fall'
  if (!key) return '';
  if (period === 'month') return key;
  return key.endsWith('-spring') ? `${key.slice(0, 4)} 春季学期` : `${key.slice(0, 4)} 秋季学期`;
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * 历史任务行标签（纯函数，导出供测试）：'YYYY-MM-DD'（周任务的 week_start，
 * 周一锚定）→ {dateLabel:'MM-DD', weekNo: ISO 周序号（student-home.isoWeekNumber
 * 口径，跨年归下一年第 1 周）, weekday:'周一' 等中文星期}。非法日期返回 null。
 */
export function historyRowLabel(weekStartISO) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(weekStartISO || ''));
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (dt.getFullYear() !== Number(m[1]) || dt.getMonth() !== Number(m[2]) - 1 || dt.getDate() !== Number(m[3])) return null;
  return {
    dateLabel: `${m[2]}-${m[3]}`,
    weekNo: isoWeekNumber(weekStartISO),
    weekday: WEEKDAY_ZH[dt.getDay()],
  };
}

/**
 * 统计卡聚合（纯函数）：与 computeLeaderboard 同一口径（同名聚合、名单外 token 不计）。
 * 返回 {sessions 打卡人次, students 打卡人数(去重), durationSec 总时长秒,
 * episodeCount 篇目覆盖(去重 episode_id 数)}。
 */
export function summarize(checkins, students, period, refDate = '') {
  const board = computeLeaderboard(checkins, students, period, refDate);
  let sessions = 0;
  let durationSec = 0;
  const episodes = new Set();
  board.forEach((r) => {
    sessions += r.count;
    durationSec += r.durationSec;
    r.episodes.forEach((ep) => episodes.add(ep.episodeId));
  });
  return { sessions, students: board.length, durationSec, episodeCount: episodes.size };
}

/**
 * 当前周期全班打卡明细（纯函数，CSV 导出与行详情共用）：
 * 返回 [{name, date, episodeTitle, durationSec}]。唯一键 (token, episode, date)
 * 去重取 updated_at 最新；period 过滤与 computeLeaderboard 同口径；名单外 token 不计；
 * 标题空时兜底 episode_id。排序：date 降序 → 姓名升序 → 篇目升序。
 */
export function periodDetailRows(checkins, students, period, refDate = '') {
  const targetKey = period === 'all' ? 'all' : periodKey(refDate || todayISOStr(), period);
  const nameByToken = new Map();
  (Array.isArray(students) ? students : []).forEach((s) => {
    if (s && s.token) nameByToken.set(s.token, String(s.name || ''));
  });

  const byKey = new Map();
  (Array.isArray(checkins) ? checkins : []).forEach((row) => {
    if (!row || !row.student_token || !row.episode_id || !row.date) return;
    const key = `${row.student_token}\u0000${row.episode_id}\u0000${row.date}`;
    const prev = byKey.get(key);
    if (!prev || String(row.updated_at || '') > String(prev.updated_at || '')) byKey.set(key, row);
  });

  const out = [];
  byKey.forEach((row) => {
    if (period !== 'all' && periodKey(row.date, period) !== targetKey) return;
    const name = nameByToken.get(row.student_token);
    if (!name) return;
    out.push({
      name,
      date: String(row.date),
      episodeTitle: String(row.episode_title || row.episode_id),
      durationSec: Number(row.duration_sec) || 0,
    });
  });
  out.sort((a, b) => (
    b.date.localeCompare(a.date)
    || a.name.localeCompare(b.name, 'zh')
    || a.episodeTitle.localeCompare(b.episodeTitle, 'zh')
  ));
  return out;
}

/** 某学生某周期打卡明细（纯函数，重名学生合并）：[{date, episodeTitle, durationSec}]，date 降序。 */
export function studentDetailRows(checkins, students, name, period, refDate = '') {
  return periodDetailRows(checkins, students, period, refDate)
    .filter((r) => r.name === String(name || ''));
}

/**
 * 门提交判定（纯异步，不碰 DOM）：查 class_settings 比对教师码。返回
 * - {action:'enter'}     口令匹配，可进入（调用方写缓存 + 渲染看板）；
 * - {action:'activate'}  班级无设置行，需首次激活；
 * - {action:'badcode', message}  参数缺失或口令不匹配。
 */
export async function resolveGate(classCode, teacherCode) {
  const cls = String(classCode || '').trim();
  const code = String(teacherCode || '').trim();
  if (!cls || !code) return { action: 'badcode', message: '请填写班级码和教师码' };
  const settings = await fetchClassSettings(cls);
  if (!settings) return { action: 'activate' };
  if (String(settings.teacher_code || '') !== code) {
    return { action: 'badcode', message: '教师口令不正确' };
  }
  return { action: 'enter' };
}

/**
 * 缓存身份复核（纯异步）：cached 为 localStorage 里的 {classCode, teacherCode}。
 * 有效（设置行存在且口令一致）→ 返回身份对象；缓存缺失/表被清/口令被改 → null。
 * 网络错误向上抛（调用方显示错误条重试，不静默清缓存）。
 */
export async function resolveTeacherCache(cached) {
  if (!cached || !cached.classCode || !cached.teacherCode) return null;
  const settings = await fetchClassSettings(String(cached.classCode));
  if (!settings || String(settings.teacher_code || '') !== String(cached.teacherCode)) return null;
  return { classCode: String(cached.classCode), teacherCode: String(cached.teacherCode) };
}

// ---------- 教师身份本地缓存（便利层，丢了重输班级码+教师码即可） ----------

function readTeacherCache() {
  try { return JSON.parse(localStorage.getItem(TEACHER_CACHE_KEY) || 'null'); } catch { return null; }
}

function writeTeacherCache(identity) {
  try { localStorage.setItem(TEACHER_CACHE_KEY, JSON.stringify(identity || null)); } catch { /* ignore */ }
}

function clearTeacherCache() {
  try { localStorage.removeItem(TEACHER_CACHE_KEY); } catch { /* ignore */ }
}

// ---------- 名册 / 篇目清单 ----------

/** 学生名册（[{token, name}]）：class-cloud 未导出名册接口，按 student-home.js 同款直查 students 表。 */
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

/**
 * manifest 归一（纯函数，导出供测试）：manifest JSON → [{id, title, durationSec,
 * sentenceCount}]（audio/lesson 等预览用不到的字段丢弃）；无 id 条目剔除；
 * data 非对象或无 episodes 数组 → 空数组。
 */
export function normalizeManifest(data) {
  const list = data && Array.isArray(data.episodes) ? data.episodes : [];
  return list
    .map((e) => ({
      id: String(e?.id ?? ''),
      title: String(e?.title ?? ''),
      durationSec: Number(e?.durationSec) || 0,
      sentenceCount: Number(e?.sentenceCount) || 0,
    }))
    .filter((e) => e.id);
}

/** CSV 下载：Blob + 临时 <a download>（点击后释放 URL）。 */
function downloadCsv(filename, csvText) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- render 入口（与 views/ 其他页同形） ----------

/**
 * 口令门先行：有缓存身份 → fetchClassSettings 复核（表被清/口令被改回门）；
 * 无缓存 → 门页。复核网络失败 → 错误条 + 重试（不静默清缓存）。
 */
export async function render(container) {
  const cached = readTeacherCache();
  if (cached) {
    container.innerHTML = '<section class="card"><p class="muted">正在复核教师身份…</p></section>';
    let identity = null;
    try {
      identity = await resolveTeacherCache(cached);
    } catch (err) {
      console.warn('教师身份复核失败', err);
      container.innerHTML = `
        <section class="card" style="max-width:520px;margin:0 auto;width:100%">
          <p class="empty" id="tdVerifyRetry" style="cursor:pointer">教师身份复核失败：${esc(err.message)}，点击重试</p>
        </section>`;
      container.querySelector('#tdVerifyRetry').addEventListener('click', () => render(container));
      return;
    }
    if (identity) {
      renderDashboard(container, identity);
      return;
    }
    clearTeacherCache();
  }
  renderGate(container);
}

// ---------- 口令门 ----------

/** 门页：班级码 + 教师码进入；班级无设置时展开「首次激活」（教师码只设置一次）。 */
function renderGate(container) {
  container.innerHTML = `
    <section class="card" style="max-width:520px;margin:0 auto;width:100%">
      <h3 class="card-title">🔐 教师入口</h3>
      <p class="muted small">输入班级码与教师码查看学情看板、发布每周任务。</p>
      <div style="display:flex;flex-direction:column;gap:10px;margin-top:10px">
        <input id="tdGateClass" type="text" placeholder="班级码" autocomplete="off" style="font-size:16px;padding:12px">
        <input id="tdGateCode" type="text" placeholder="教师码" autocomplete="off" style="font-size:16px;padding:12px">
        <button id="tdGateEnter" class="btn btn-primary" style="padding:12px;font-size:16px">进入</button>
      </div>
      <p class="small muted" style="margin:12px 0 0">教师码首次使用时设置，<b>只设置一次，请牢记</b>。</p>
      <div id="tdGateActivate" hidden style="margin-top:14px;border-top:1px solid var(--border);padding-top:12px">
        <p class="small">该班级还没有教师码，首次使用请设置（仅此一次）：</p>
        <div style="display:flex;gap:8px">
          <input id="tdGateNewCode" type="text" placeholder="新教师码" autocomplete="off" style="flex:1;min-width:0;font-size:16px;padding:12px">
          <button id="tdGateActivateBtn" class="btn btn-primary" style="padding:12px">激活并进入</button>
        </div>
      </div>
    </section>`;

  const classEl = container.querySelector('#tdGateClass');
  const codeEl = container.querySelector('#tdGateCode');
  const btn = container.querySelector('#tdGateEnter');
  const activateBox = container.querySelector('#tdGateActivate');
  const newCodeEl = container.querySelector('#tdGateNewCode');
  const activateBtn = container.querySelector('#tdGateActivateBtn');

  let activatedClass = ''; // 触发「首次激活」的班级码（激活只对该班级生效）

  async function submit() {
    const cls = classEl.value.trim();
    const code = codeEl.value.trim();
    btn.disabled = true;
    try {
      const result = await resolveGate(cls, code);
      if (result.action === 'enter') {
        const identity = { classCode: cls, teacherCode: code };
        writeTeacherCache(identity);
        renderDashboard(container, identity);
        return;
      }
      if (result.action === 'activate') {
        activatedClass = cls;
        activateBox.hidden = false;
        newCodeEl.focus();
        toast('该班级还没有教师码，请先设置（只此一次）');
        return;
      }
      toast(result.message || '进入失败');
    } catch (err) {
      toastErr(err);
    } finally {
      btn.disabled = false;
    }
  }

  async function activate() {
    const cls = activatedClass || classEl.value.trim();
    const code = newCodeEl.value.trim();
    if (!cls) { toast('请先填写班级码'); classEl.focus(); return; }
    if (!code) { toast('请先填写新教师码'); newCodeEl.focus(); return; }
    activateBtn.disabled = true;
    try {
      await ensureClassSettings(cls, code);
      const identity = { classCode: cls, teacherCode: code };
      writeTeacherCache(identity);
      renderDashboard(container, identity);
    } catch (err) {
      toastErr(err); // 含「该班级已设置教师码」：回主表单输入正确口令即可
    } finally {
      activateBtn.disabled = false;
    }
  }

  btn.addEventListener('click', submit);
  activateBtn.addEventListener('click', activate);
  [classEl, codeEl].forEach((el) => el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  }));
  newCodeEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') activate(); });
  classEl.focus();
}

// ---------- 看板 ----------

function renderDashboard(container, identity) {
  const { classCode, teacherCode } = identity;
  const todayStr = todayISOStr();
  let period = 'week';      // 当前周期（'week'|'month'|'term'|'all'）
  let loadSeq = 0;          // 周期切换序号：丢弃迟到响应，防止旧周期数据覆盖新视图
  let loadedCheckins = [];  // 最近一次成功加载的全班打卡原始行（排名/明细/CSV 共用）
  let loadedRoster = [];    // 最近一次成功加载的名册

  container.innerHTML = `
    <section class="card">
      <h3 class="card-title">📊 学情看板 · 班级 ${esc(classCode)}
        <span style="margin-left:auto;display:flex;gap:8px">
          <button id="tdLogout" class="btn btn-sm">退出教师</button>
        </span>
      </h3>
      <div class="seg" id="tdPeriodSeg" style="margin-top:6px">
        ${PERIODS.map((p) => `<button type="button" data-period="${p.key}">${p.label}</button>`).join('')}
      </div>
      <p class="muted small" id="tdPeriodLabel" style="margin:8px 0 0"></p>
    </section>
    <section class="card" id="tdPendingCard" hidden>
      <h3 class="card-title">📤 待发布</h3>
      <div class="stu-block"></div>
    </section>
    <section class="card" id="tdHistoryCard">
      <h3 class="card-title">🗂 历史任务</h3>
      <div class="stu-block"><p class="muted small">加载中…</p></div>
    </section>
    <section class="card" id="tdStatsCard">
      <h3 class="card-title">📈 周期统计</h3>
      <div class="stu-block"><p class="muted small">加载中…</p></div>
    </section>
    <section class="card" id="tdBoardCard">
      <h3 class="card-title">🏆 打卡排名
        <button id="tdCsv" class="btn btn-sm" style="margin-left:auto">导出 CSV</button>
      </h3>
      <div class="stu-block"><p class="muted small">加载中…</p></div>
    </section>
  `;

  const pendingCard = container.querySelector('#tdPendingCard');
  const historyCard = container.querySelector('#tdHistoryCard');
  const statsCard = container.querySelector('#tdStatsCard');
  const boardCard = container.querySelector('#tdBoardCard');
  const seg = container.querySelector('#tdPeriodSeg');
  const periodLabel = container.querySelector('#tdPeriodLabel');

  function paintPeriod() {
    seg.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('on', b.dataset.period === period);
    });
    periodLabel.textContent = `统计范围：${periodRangeLabel(period, todayStr)}`;
  }

  /** 区块执行器：loading → loader 填充；失败 → 「加载失败，点击重试」（点整块重跑）。 */
  async function runBlock(card, loader) {
    const body = card.querySelector('.stu-block');
    body.onclick = null;
    body.innerHTML = '<p class="muted small">加载中…</p>';
    try {
      await loader(body);
    } catch (err) {
      console.warn('教师看板区块加载失败', err);
      body.innerHTML = '<p class="empty" style="cursor:pointer">加载失败，点击重试</p>';
      body.onclick = () => { body.onclick = null; runBlock(card, loader); };
    }
  }

  // 区块一「周期统计」：四张统计卡（与排名表同源同口径）。
  async function loadStats(body) {
    const seq = loadSeq;
    const [checkins, roster] = await Promise.all([
      fetchClassCheckins(classCode), fetchRoster(classCode),
    ]);
    if (seq !== loadSeq) return; // 迟到响应：丢弃
    loadedCheckins = checkins;
    loadedRoster = roster;
    const s = summarize(checkins, roster, period, todayStr);
    body.innerHTML = `
      <div class="statgrid">
        <div class="stat"><div class="num">${s.sessions}</div><div class="label">打卡人次</div></div>
        <div class="stat"><div class="num">${s.students}</div><div class="label">打卡人数</div></div>
        <div class="stat"><div class="num">${Math.round(s.durationSec / 60)}</div><div class="label">总时长（分钟）</div></div>
        <div class="stat"><div class="num">${s.episodeCount}</div><div class="label">篇目覆盖</div></div>
      </div>`;
  }

  // 区块二「打卡排名」：computeLeaderboard 表格 + 行点开该生打卡明细。
  async function loadBoard(body) {
    const seq = loadSeq;
    const [checkins, roster] = await Promise.all([
      fetchClassCheckins(classCode), fetchRoster(classCode),
    ]);
    if (seq !== loadSeq) return;
    loadedCheckins = checkins;
    loadedRoster = roster;
    paintBoard(body);
  }

  function paintBoard(body) {
    const board = computeLeaderboard(loadedCheckins, loadedRoster, period, todayStr);
    if (!board.length) {
      body.innerHTML = '<p class="empty">该周期还没有打卡记录</p>';
      return;
    }
    body.innerHTML = `
      <table class="timetable">
        <thead><tr><th>#</th><th>姓名</th><th>打卡次数</th><th>累计时长</th><th>已听篇目</th></tr></thead>
        <tbody>
          ${board.map((row, i) => `
            <tr class="td-board-row" data-name="${esc(row.name)}" style="cursor:pointer" title="点击查看打卡明细">
              <td>${i + 1}</td>
              <td>${esc(row.name)}</td>
              <td>${row.count}</td>
              <td>${esc(fmtSeconds(row.durationSec))}</td>
              <td>${row.episodes.length}</td>
            </tr>`).join('')}
        </tbody>
      </table>
      <p class="small muted" style="margin:8px 0 0">按打卡次数排序（并列看总时长）；点击行展开该生打卡明细</p>`;

    const tbody = body.querySelector('tbody');
    tbody.querySelectorAll('.td-board-row').forEach((tr) => {
      tr.addEventListener('click', () => {
        const wasOpen = tr.nextElementSibling?.classList.contains('td-detail-row');
        tbody.querySelectorAll('.td-detail-row').forEach((el) => el.remove());
        if (wasOpen) return; // 再点一次收起
        const rows = studentDetailRows(loadedCheckins, loadedRoster, tr.dataset.name, period, todayStr);
        const detail = document.createElement('tr');
        detail.className = 'td-detail-row';
        detail.innerHTML = `<td colspan="5">${
          rows.length
            ? `<div style="display:flex;flex-direction:column;gap:4px;padding:4px 0">${rows.map((r) => `
                <div class="small">${esc(r.date.slice(5))} · ${esc(r.episodeTitle)} · ${esc(fmtSeconds(r.durationSec))}</div>`).join('')}</div>`
            : '<p class="muted small">无明细</p>'
        }</td>`;
        tr.after(detail);
      });
    });
  }

  // ---------- 待发布区：文库页「+ 发布」的暂存篇目 → 选起始日期 → 确认发布 ----------

  function readPending() {
    try {
      return pendingPublishList(localStorage.getItem(PENDING_PUBLISH_KEY));
    } catch { return []; }
  }

  function writePending(list) {
    try { localStorage.setItem(PENDING_PUBLISH_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  }

  // 同步重绘（无网络请求，不走 runBlock）：暂存为空 → 整区隐藏不占位。
  function paintPending() {
    const list = readPending();
    pendingCard.hidden = !list.length;
    if (!list.length) return;
    const monday = mondayISOOf(todayStr);
    pendingCard.querySelector('.stu-block').innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:6px">
        ${list.map((it) => `
          <span style="display:inline-flex;align-items:center;gap:6px;border:2px solid var(--border);border-radius:999px;padding:4px 10px;background:var(--surface-2)">
            <b class="small">${esc(it.title || it.id)}</b>
            <button class="td-pub-remove" data-id="${esc(it.id)}" type="button" title="移出待发布" style="border:none;background:none;cursor:pointer;padding:0;font-size:14px;line-height:1">×</button>
          </span>`).join('')}
        <button id="tdPubClear" class="btn btn-sm" type="button">清空</button>
      </div>
      <div class="row" style="margin-top:10px;align-items:center">
        <span class="small">目标起始日期</span>
        <input id="tdPubDate" type="date" value="${monday}" min="${monday}" style="font-size:15px;padding:8px">
        <button id="tdPubConfirm" class="btn btn-primary" type="button">确认发布</button>
      </div>
      <p class="small muted" id="tdPubHint" style="margin:6px 0 0"></p>
      <p class="small muted" style="margin:6px 0 0">同一起始日期重复发布 = 覆盖该周任务；起始日期不能早于本周一。</p>`;

    const dateEl = pendingCard.querySelector('#tdPubDate');
    const confirmBtn = pendingCard.querySelector('#tdPubConfirm');
    const hintEl = pendingCard.querySelector('#tdPubHint');

    // 日期校验：不得早于本周一（min 之外，手动输入也拦），不合法禁用发布按钮 + 提示。
    function validateDate() {
      const bad = !dateEl.value || dateEl.value < monday;
      confirmBtn.disabled = bad;
      hintEl.textContent = bad ? '起始日期不能是过去的周' : '';
    }

    confirmBtn.addEventListener('click', async () => {
      const ids = readPending().map((it) => it.id);
      if (!ids.length || !dateEl.value || dateEl.value < monday) { validateDate(); return; }
      confirmBtn.disabled = true;
      try {
        await publishWeeklyTask(teacherCode, classCode, dateEl.value, ids); // upsert 覆盖语义
        writePending([]); // 成功才清暂存；失败保留（口令错/网络断可重试）
        toast(`已发布 ${dateEl.value} 起一周的任务（共 ${ids.length} 篇）`);
        paintPending();
        runBlock(historyCard, loadHistory); // 刷新历史任务区
      } catch (err) {
        toastErr(err);
        confirmBtn.disabled = false;
      }
    });

    pendingCard.querySelectorAll('.td-pub-remove').forEach((btn) => {
      btn.addEventListener('click', () => {
        writePending(togglePendingPublish(readPending(), { id: btn.dataset.id }));
        paintPending();
      });
    });
    pendingCard.querySelector('#tdPubClear').addEventListener('click', () => {
      writePending([]);
      paintPending();
    });

    dateEl.addEventListener('change', validateDate);
    dateEl.addEventListener('input', validateDate);
    validateDate();
  }

  // ---------- 历史任务区：全部周任务新→旧 + 删除发布记录 + 已发布文章撤回 ----------

  async function loadHistory(body) {
    const tasks = await fetchWeeklyTasks(classCode); // 失败 → 整块错误条（runBlock 兜底）
    const rows = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => t && t.week_start)
      .sort((a, b) => String(b.week_start).localeCompare(String(a.week_start)));

    // 已发布流水（学生端「老师发布过的文章」数据源）：含已从历史任务删除的散落篇目。
    // 读取失败不拖垮历史任务区，只在区块内提示。
    let published = [];
    let publishedErr = '';
    try {
      published = await fetchPublishedEpisodes(classCode);
    } catch (err) {
      publishedErr = err?.message || String(err);
    }

    // 篇目标题：优先读文库 episodes 接口（与文库列表同源、含全部篇目，没人打卡的
    // 篇目也能显示标题）；本地不可用/失败再回退打卡行映射，最后兜底 episode_id。
    let titleMap = new Map();
    try {
      const resp = await api.episodes({ limit: 200 });
      (Array.isArray(resp?.items) ? resp.items : []).forEach((e) => {
        if (e && e.id) titleMap.set(String(e.id), String(e.title || ''));
      });
    } catch { /* 本地后端不可用（公网教师端）时走下方打卡映射 */ }
    if (!titleMap.size) {
      try {
        const source = loadedCheckins.length ? loadedCheckins : await fetchClassCheckins(classCode);
        titleMap = buildTitleMap(source);
      } catch { /* 标题兜底失败 → id 兜底 */ }
    }

    const titleOf = (id) => titleMap.get(String(id)) || String(id || '');
    // 篇目 chip + 撤回按钮（历史区与「已发布文章」区共用）。
    const chipsHtml = (ids) => ids.map((id) => `
      <span class="small" style="display:inline-flex;align-items:center;gap:4px;border:1px solid var(--border);border-radius:999px;padding:2px 4px 2px 8px;background:var(--surface-2)">${esc(titleOf(id))}<button class="btn btn-sm td-recall" data-ep="${esc(id)}" type="button" style="padding:0 6px;font-size:12px;line-height:1.5">撤回</button></span>`).join('');

    const historyHtml = rows.length
      ? `<div style="display:flex;flex-direction:column;gap:8px">
          ${rows.map((t) => {
            const label = historyRowLabel(String(t.week_start))
              || { dateLabel: String(t.week_start), weekNo: 0, weekday: '' };
            const ids = (Array.isArray(t.episode_ids) ? t.episode_ids : [])
              .map((v) => String(v || '').trim()).filter(Boolean);
            return `
              <div style="border:2px solid var(--border);border-radius:10px;padding:8px 10px;background:var(--surface-2)">
                <div class="row-between">
                  <b>${esc(label.dateLabel)} · 第 ${label.weekNo} 周 · ${esc(label.weekday)}</b>
                  <button class="btn btn-sm td-hist-del" data-week="${esc(String(t.week_start))}" type="button">删除</button>
                </div>
                <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:6px">
                  ${ids.length ? chipsHtml(ids) : '<span class="small muted">（无篇目）</span>'}
                </div>
              </div>`;
          }).join('')}
        </div>`
      : '<p class="empty">还没有发布过任务</p>';

    const publishedIds = published
      .map((r) => String(r?.episode_id || '').trim()).filter(Boolean);
    const publishedHtml = `
      <details class="td-published" style="margin-top:10px">
        <summary class="small" style="cursor:pointer">已发布文章（学生可见）${publishedIds.length ? ` · ${publishedIds.length} 篇` : ''}</summary>
        <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:6px">
          ${publishedIds.length ? chipsHtml(publishedIds) : '<span class="small muted">（暂无）</span>'}
        </div>
        ${publishedErr ? `<p class="small muted" style="margin:6px 0 0">流水读取失败：${esc(publishedErr)}</p>` : ''}
      </details>`;

    body.innerHTML = `${historyHtml}${publishedHtml}
      <p class="small muted" style="margin:8px 0 0">删除只移除发布记录，学生已练的打卡记录保留；撤回后学生端不再显示该文章，学生的训练记录与打卡同样不受影响。</p>`;

    body.querySelectorAll('.td-recall').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const epId = btn.dataset.ep;
        if (!confirm(`撤回后学生端不再显示《${titleOf(epId)}》；学生的训练记录与打卡不受影响。确定撤回？`)) return;
        btn.disabled = true;
        try {
          await recallPublishedEpisode(teacherCode, classCode, epId);
          toast('已撤回，学生端已同步移除');
          runBlock(historyCard, loadHistory);
        } catch (err) {
          toastErr(err); // 含口令错误提示（教师码被改等）
          btn.disabled = false;
        }
      });
    });

    body.querySelectorAll('.td-hist-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`确定删除 ${btn.dataset.week} 起的发布记录？删除只是撤下本周面板，学生端仍保留该文章可复习，打卡记录不受影响。`)) return;
        btn.disabled = true;
        try {
          await deleteWeeklyTask(teacherCode, classCode, btn.dataset.week);
          toast('已删除');
          runBlock(historyCard, loadHistory);
        } catch (err) {
          toastErr(err); // 含口令错误提示（教师码被改等）
          btn.disabled = false;
        }
      });
    });
  }

  // 周期切换：重跑统计 + 排名两个区块（待发布/历史任务独立，不随周期变）。
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-period]');
    if (!b || b.dataset.period === period) return;
    period = b.dataset.period;
    loadSeq += 1;
    paintPeriod();
    runBlock(statsCard, loadStats);
    runBlock(boardCard, loadBoard);
  });

  // CSV 导出：全班当前周期明细（BOM + 表头，Excel 直接打开不乱码）。
  container.querySelector('#tdCsv').addEventListener('click', () => {
    const rows = periodDetailRows(loadedCheckins, loadedRoster, period, todayStr)
      .map((r) => [r.name, r.date, r.episodeTitle, r.durationSec]);
    downloadCsv(`checkins-${period}-${todayStr}.csv`, toCsv([CSV_HEADER, ...rows]));
  });

  // 退出教师：清缓存回门（经 hashchange 走 route() 重渲染）。
  container.querySelector('#tdLogout').addEventListener('click', () => {
    clearTeacherCache();
    window.dispatchEvent(new Event('hashchange'));
  });

  paintPeriod();
  paintPending(); // 同步渲染（暂存为空整区隐藏）
  runBlock(statsCard, loadStats);
  runBlock(boardCard, loadBoard);
  runBlock(historyCard, loadHistory);
}
