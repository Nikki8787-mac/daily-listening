// 班级打卡云层：直接走 PostgREST（与 cloud.js 同款直连方式，不引入 SDK）。
// 场景：12 人小班；学生首次「姓名+班级码」注册，服务端生成随机 token，
// 前端持有 token 作为身份；任何持久化都以云端为准（微信会清本地缓存，
// localStorage 只做便利缓存，丢了可重输姓名/凭 token 找回）。
// 打卡语义：上报「本会话该篇累计时长」+ upsert merge 覆盖（幂等）——同一
// (student_token, episode_id, date) 唯一行被覆盖为最新累计值，丢心跳/重发同值无害。
// 表结构与 RLS 见 backend/supabase-class-schema.sql。

// 云配置唯一真源在 cloud.js（换 key 只改一处）。
import { SUPABASE_URL, SUPABASE_KEY } from './cloud.js';

const REQUEST_TIMEOUT = 10000;

const TOKEN_CACHE_KEY = 'dl:class:token';    // 本地缓存的身份 token
const STUDENT_CACHE_KEY = 'dl:class:student'; // 本地缓存的学生档案（含 classCode，心跳免查库）

const CHECKIN_PAGE_SIZE = 1000;  // Supabase 默认单次最多返回 1000 行，按页拉满
const CHECKIN_MAX_ROWS = 5000;   // 全班打卡行数上限

function headers(prefer, hasBody) {
  const h = {
    apikey: SUPABASE_KEY,
    Accept: 'application/json',
  };
  // 新版 publishable key 不是 JWT，只能放在 apikey 头；
  // 旧版 anon JWT 才需要 Authorization: Bearer。
  if (/^eyJ/.test(SUPABASE_KEY)) h.Authorization = `Bearer ${SUPABASE_KEY}`;
  if (hasBody) h['Content-Type'] = 'application/json';
  if (prefer) h.Prefer = prefer;
  return h;
}

/** 统一错误：Error 带 status / message（message 含响应片段，status 为 HTTP 码，网络错/超时为 0）。 */
function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** 最小请求封装：method + 表名 + PostgREST 查询参数 + body + Prefer。返回解析后的 JSON（数组）。 */
async function request(method, table, params, body, prefer) {
  const qs = params ? params.toString() : '';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT) : null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${qs ? `?${qs}` : ''}`, {
      method,
      headers: headers(prefer || '', body != null),
      body: body != null ? JSON.stringify(body) : undefined,
      signal: controller?.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw httpError(res.status, `Supabase HTTP ${res.status}: ${text.slice(0, 240)}`);
    }
    if (!text) return [];
    try { return JSON.parse(text); } catch { return []; }
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw httpError(0, 'Supabase 请求超时（10 秒）');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------- 本地缓存（便利层，丢失可恢复，云端为准） ----------

function lsGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 微信清缓存/隐私模式等场景忽略 */ }
}

export function setCachedToken(token) { lsSet(TOKEN_CACHE_KEY, String(token || '')); }
export function getCachedToken() { return lsGet(TOKEN_CACHE_KEY) || ''; }
export function clearCachedToken() {
  try { localStorage.removeItem(TOKEN_CACHE_KEY); } catch { /* ignore */ }
}

export function setCachedStudent(student) { lsSet(STUDENT_CACHE_KEY, JSON.stringify(student || null)); }
export function getCachedStudent() {
  try { return JSON.parse(lsGet(STUDENT_CACHE_KEY) || 'null'); } catch { return null; }
}
export function clearCachedStudent() {
  try { localStorage.removeItem(STUDENT_CACHE_KEY); } catch { /* ignore */ }
}

const TEACHER_CACHE_KEY = 'dl:class:teacher'; // 本地缓存的教师身份 {classCode, teacherCode}

export function setCachedTeacher(teacher) { lsSet(TEACHER_CACHE_KEY, JSON.stringify(teacher || null)); }
export function getCachedTeacher() {
  try { return JSON.parse(lsGet(TEACHER_CACHE_KEY) || 'null'); } catch { return null; }
}
export function clearCachedTeacher() {
  try { localStorage.removeItem(TEACHER_CACHE_KEY); } catch { /* ignore */ }
}

// ---------- 学生身份 ----------

/** 云端 students 行 → 前端学生对象（camelCase）。 */
function mapStudentRow(row) {
  return {
    id: row?.id || '',
    name: row?.name || '',
    classCode: row?.class_code || '',
    token: row?.token || '',
  };
}

function rememberStudent(student) {
  setCachedToken(student.token);
  setCachedStudent(student);
}

/**
 * 学生注册（幂等）：同名+同班已存在则直接返回旧行（丢缓存重输姓名找回身份的关键路径）；
 * 不存在才 POST 新建，服务端生成 token。返回 {id, name, classCode, token}。
 */
export async function registerStudent(name, classCode) {
  const cleanName = String(name || '').trim();
  const cleanClass = String(classCode || '').trim();
  if (!cleanName || !cleanClass) throw httpError(400, '姓名和班级码不能为空');

  // 先查：同名+同班已有则返回旧行（取最早注册的一条，保证幂等稳定）。
  const find = new URLSearchParams();
  find.set('name', `eq.${cleanName}`);
  find.set('class_code', `eq.${cleanClass}`);
  find.set('order', 'created_at.asc');
  find.set('limit', '1');
  const found = await request('GET', 'students', find);
  if (Array.isArray(found) && found.length) {
    const old = mapStudentRow(found[0]);
    if (old.token) {
      rememberStudent(old);
      return old;
    }
  }

  const rows = await request('POST', 'students', null,
    { name: cleanName, class_code: cleanClass }, 'return=representation');
  const student = mapStudentRow(Array.isArray(rows) && rows.length ? rows[0] : null);
  if (!student.token) throw httpError(500, '注册失败：云端未返回 token');
  rememberStudent(student);
  return student;
}

/**
 * 凭 token 查学生（换设备恢复身份用）。返回 {id, name, classCode, token} 或 null。
 * 成功后回写本地缓存。
 */
export async function fetchStudentByToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return null;
  const params = new URLSearchParams();
  params.set('token', `eq.${clean}`);
  params.set('limit', '1');
  const rows = await request('GET', 'students', params);
  if (!Array.isArray(rows) || !rows.length) return null;
  const student = mapStudentRow(rows[0]);
  if (student.token) rememberStudent(student);
  return student;
}

// ---------- 打卡心跳 ----------

/**
 * 打卡心跳：累计值 + upsert merge 覆盖（幂等）。训练中每 30s 调一次。
 * - 先解析 class_code：优先本地缓存的学生档案（token 匹配才信），
 *   否则云端 fetchStudentByToken（结果回写缓存）。
 * - POST checkins on_conflict=student_token,episode_id,date
 *   resolution=merge-duplicates，同一唯一行被覆盖为最新累计值。
 * - 成功：返回保存后的云端行（snake_case，无 ok 字段）。
 * - 失败：静默返回 {ok:false}，不抛错（打点不能打断学习）。
 */
export async function heartbeatCheckin(token, { episodeId, episodeTitle = '', date, durationSec = 0, steps = {} } = {}) {
  try {
    const cleanToken = String(token || '').trim();
    const epId = String(episodeId || '');
    if (!cleanToken || !epId || !date) return { ok: false };

    let classCode = '';
    const cached = getCachedStudent();
    if (cached && cached.token === cleanToken && cached.classCode) {
      classCode = cached.classCode;
    } else {
      const student = await fetchStudentByToken(cleanToken);
      classCode = student?.classCode || '';
    }
    if (!classCode) return { ok: false };

    const params = new URLSearchParams();
    params.set('on_conflict', 'student_token,episode_id,date');
    const payload = {
      student_token: cleanToken,
      class_code: classCode,
      episode_id: epId,
      episode_title: String(episodeTitle || ''),
      date: String(date),
      duration_sec: Math.max(0, Math.round(Number(durationSec) || 0)),
      steps: (steps && typeof steps === 'object' && !Array.isArray(steps)) ? steps : {},
      updated_at: new Date().toISOString(),
    };
    const rows = await request('POST', 'checkins', params, payload,
      'resolution=merge-duplicates,return=representation');
    return Array.isArray(rows) && rows.length ? rows[0] : payload;
  } catch (err) {
    console.warn('打卡心跳上报失败（已忽略，不打断学习）', err);
    return { ok: false };
  }
}

// ---------- 班级数据 ----------

/**
 * 拉全班打卡原始行（排行榜/日历的前端聚合输入）。
 * 分页拉满（每页 1000，上限 5000 行），按 date 降序。
 */
export async function fetchClassCheckins(classCode) {
  const clean = String(classCode || '').trim();
  if (!clean) return [];
  const out = [];
  let offset = 0;
  while (out.length < CHECKIN_MAX_ROWS) {
    const params = new URLSearchParams();
    params.set('class_code', `eq.${clean}`);
    params.set('select', '*');
    params.set('order', 'date.desc');
    params.set('limit', String(CHECKIN_PAGE_SIZE));
    params.set('offset', String(offset));
    const rows = await request('GET', 'checkins', params);
    const list = Array.isArray(rows) ? rows : [];
    out.push(...list);
    if (list.length < CHECKIN_PAGE_SIZE) break;
    offset += list.length;
  }
  return out;
}

/**
 * 取当前生效的周任务：最近一期 week_start <= weekStartISO 的已发布任务。
 * 返回 weekly_tasks 原始行或 null。
 */
export async function fetchWeeklyTask(classCode, weekStartISO) {
  const clean = String(classCode || '').trim();
  if (!clean || !weekStartISO) return null;
  const params = new URLSearchParams();
  params.set('class_code', `eq.${clean}`);
  params.set('week_start', `lte.${weekStartISO}`);
  params.set('order', 'week_start.desc');
  params.set('limit', '1');
  const rows = await request('GET', 'weekly_tasks', params);
  return (Array.isArray(rows) && rows.length) ? rows[0] : null;
}

/**
 * 拉班级全部已发布篇目流水（学生端任务块数据源）：按 published_at 降序。
 * 返回 published_episodes 原始行数组（含 episode_id/week_start/published_at）；
 * 班级码为空返回 []。学生可读，无需口令校验。
 */
export async function fetchPublishedEpisodes(classCode) {
  const clean = String(classCode || '').trim();
  if (!clean) return [];
  const params = new URLSearchParams();
  params.set('class_code', `eq.${clean}`);
  params.set('select', 'episode_id,week_start,published_at');
  params.set('order', 'published_at.desc');
  const rows = await request('GET', 'published_episodes', params);
  return Array.isArray(rows) ? rows : [];
}

/**
 * 教师发布周任务（同一周重复发布 = 覆盖）。
 * 先 GET class_settings 比对 teacher_code，不匹配抛 Error('教师口令不正确')；
 * 通过后 POST weekly_tasks on_conflict=class_code,week_start merge；
 * 成功后再 upsert published_episodes（on_conflict=class_code,episode_id）——
 * published_episodes 是 append-only 发布流水，学生端按它出「老师发布过的文章」列表，
 * 多次发布并存，教师删除 weekly_tasks 行也不影响学生端文章列表。
 * 返回 weekly_tasks 保存行 + {publishedOk}（流水写失败不回滚周任务，
 * publishedOk=false 时带 publishedError 供调用方提示）；episodeIds 非数组/空串元素会被清洗。
 */
export async function publishWeeklyTask(teacherCode, classCode, weekStartISO, episodeIds) {
  const cleanClass = String(classCode || '').trim();
  const cleanCode = String(teacherCode || '').trim();
  if (!cleanClass || !weekStartISO) throw httpError(400, '班级码与周起始日期不能为空');

  // 教师口令校验：与 class_settings.teacher_code 明文比对（小班信任场景，见 schema 注释）。
  const settingParams = new URLSearchParams();
  settingParams.set('class_code', `eq.${cleanClass}`);
  settingParams.set('limit', '1');
  const settingRows = await request('GET', 'class_settings', settingParams);
  const setting = Array.isArray(settingRows) && settingRows.length ? settingRows[0] : null;
  if (!setting || String(setting.teacher_code || '') !== cleanCode) {
    throw httpError(403, '教师口令不正确');
  }

  const list = Array.isArray(episodeIds)
    ? episodeIds.map((v) => String(v || '').trim()).filter(Boolean)
    : [];
  const params = new URLSearchParams();
  params.set('on_conflict', 'class_code,week_start');
  const saved = await request('POST', 'weekly_tasks', params, {
    class_code: cleanClass,
    week_start: weekStartISO,
    episode_ids: list,
  }, 'resolution=merge-duplicates,return=representation');
  const row = Array.isArray(saved) && saved.length ? saved[0] : null;

  // 发布流水：逐篇 upsert（append-only，学生端文章列表的数据源）。
  // 显式带 published_at：merge-duplicates 更新时数据库 default 不生效，
  // 由前端写入当前时间，保证重复发布后该篇排到学生端列表最前。
  // 流水失败不回滚 weekly_tasks，只在返回值带 publishedOk:false + publishedError。
  let publishedOk = true;
  let publishedError = '';
  if (list.length) {
    try {
      const flowParams = new URLSearchParams();
      flowParams.set('on_conflict', 'class_code,episode_id');
      const publishedAt = new Date().toISOString();
      await request('POST', 'published_episodes', flowParams,
        list.map((id) => ({
          class_code: cleanClass,
          episode_id: id,
          week_start: weekStartISO,
          published_at: publishedAt,
        })), 'resolution=merge-duplicates,return=minimal');
    } catch (err) {
      publishedOk = false;
      publishedError = err?.message || String(err);
      console.warn('发布流水写入失败（weekly_tasks 已保存，学生端回退本周任务）', err);
    }
  }
  if (!row) return null;
  return publishedOk ? { ...row, publishedOk } : { ...row, publishedOk, publishedError };
}

/**
 * 拉班级全部已发布周任务（教师端历史任务列表输入）：按 week_start 降序，上限 200 行。
 * 返回 weekly_tasks 原始行数组（含 id/week_start/episode_ids）；班级码为空返回 []。
 */
export async function fetchWeeklyTasks(classCode) {
  const clean = String(classCode || '').trim();
  if (!clean) return [];
  const params = new URLSearchParams();
  params.set('class_code', `eq.${clean}`);
  params.set('order', 'week_start.desc');
  params.set('limit', '200');
  const rows = await request('GET', 'weekly_tasks', params);
  return Array.isArray(rows) ? rows : [];
}

/**
 * 教师删除周任务发布记录（只删 weekly_tasks 行，不动 checkins）。
 * 语义：仅「撤下周任务面板」的展示记录；published_episodes 发布流水保留——
 * 学生端「老师发布过的文章」仍能看到并复习该文章，打卡记录也不受影响。
 * 先 GET class_settings 比对 teacher_code，不匹配抛 Error('教师口令不正确')
 * （与 publishWeeklyTask 同款口令校验）；通过后按 (class_code, week_start) DELETE。
 * 成功返回 {ok:true}。
 */
export async function deleteWeeklyTask(teacherCode, classCode, weekStartISO) {
  const cleanClass = String(classCode || '').trim();
  const cleanCode = String(teacherCode || '').trim();
  if (!cleanClass || !weekStartISO) throw httpError(400, '班级码与周起始日期不能为空');

  const settingParams = new URLSearchParams();
  settingParams.set('class_code', `eq.${cleanClass}`);
  settingParams.set('limit', '1');
  const settingRows = await request('GET', 'class_settings', settingParams);
  const setting = Array.isArray(settingRows) && settingRows.length ? settingRows[0] : null;
  if (!setting || String(setting.teacher_code || '') !== cleanCode) {
    throw httpError(403, '教师口令不正确');
  }

  const params = new URLSearchParams();
  params.set('class_code', `eq.${cleanClass}`);
  params.set('week_start', `eq.${weekStartISO}`);
  await request('DELETE', 'weekly_tasks', params);
  return { ok: true };
}

/**
 * 教师撤回已发布篇目（发错文章的纠错路径）。
 * 语义：撤回 = 学生端「老师发布过的文章」不再显示；学生的训练记录、打卡
 * （checkins）与本机五步进度完全不受影响（只动发布流水与周面板，不碰 checkins）。
 * 口令校验与 deleteWeeklyTask 同款（GET class_settings 比对 teacher_code）。
 * 校验通过后：
 *   a. DELETE published_episodes?class_code=eq.X&episode_id=eq.Y（学生端列表数据源）；
 *   b. GET weekly_tasks 全量，逐行把 episode_ids 中的该篇剔除：有剩余 → PATCH
 *      episode_ids；剔除后为空数组 → 直接 DELETE 该周行。
 * 返回 {ok:true, removed:n}，n 为受影响（PATCH/DELETE）的 weekly_tasks 行数。
 */
export async function recallPublishedEpisode(teacherCode, classCode, episodeId) {
  const cleanClass = String(classCode || '').trim();
  const cleanCode = String(teacherCode || '').trim();
  const cleanEp = String(episodeId || '').trim();
  if (!cleanClass || !cleanEp) throw httpError(400, '班级码与篇目 ID 不能为空');

  // 教师口令校验：与 class_settings.teacher_code 明文比对（与 deleteWeeklyTask 同款）。
  const settingParams = new URLSearchParams();
  settingParams.set('class_code', `eq.${cleanClass}`);
  settingParams.set('limit', '1');
  const settingRows = await request('GET', 'class_settings', settingParams);
  const setting = Array.isArray(settingRows) && settingRows.length ? settingRows[0] : null;
  if (!setting || String(setting.teacher_code || '') !== cleanCode) {
    throw httpError(403, '教师口令不正确');
  }

  // a. 删发布流水行（学生端列表随之不再显示该篇）。
  const flowParams = new URLSearchParams();
  flowParams.set('class_code', `eq.${cleanClass}`);
  flowParams.set('episode_id', `eq.${cleanEp}`);
  await request('DELETE', 'published_episodes', flowParams);

  // b. 从各周 weekly_tasks.episode_ids 中剔除该篇（周面板保持一致）。
  const taskParams = new URLSearchParams();
  taskParams.set('class_code', `eq.${cleanClass}`);
  taskParams.set('select', 'id,episode_ids');
  const tasks = await request('GET', 'weekly_tasks', taskParams);

  let removed = 0;
  for (const task of (Array.isArray(tasks) ? tasks : [])) {
    if (!task || task.id == null) continue;
    const ids = Array.isArray(task.episode_ids)
      ? task.episode_ids.map((v) => String(v || '').trim()).filter(Boolean)
      : [];
    if (!ids.includes(cleanEp)) continue;

    const rowParams = new URLSearchParams();
    rowParams.set('id', `eq.${task.id}`);
    const next = ids.filter((id) => id !== cleanEp);
    if (!next.length) {
      await request('DELETE', 'weekly_tasks', rowParams); // 空周行无展示意义，直接删
    } else {
      await request('PATCH', 'weekly_tasks', rowParams, { episode_ids: next }, 'return=minimal');
    }
    removed += 1;
  }
  return { ok: true, removed };
}

// ---------- 班级设置（教师口令门） ----------

/**
 * 查班级设置（教师口令门复核 / 首次激活前探测）。返回 class_settings 行
 * {class_code, teacher_code} 或 null（班级码为空也返回 null，不发请求）。
 */
export async function fetchClassSettings(classCode) {
  const clean = String(classCode || '').trim();
  if (!clean) return null;
  const params = new URLSearchParams();
  params.set('class_code', `eq.${clean}`);
  params.set('limit', '1');
  const rows = await request('GET', 'class_settings', params);
  return (Array.isArray(rows) && rows.length) ? rows[0] : null;
}

/**
 * 首次激活教师码（教师码只设置一次）：班级无设置行则 POST 创建；
 * 已有则抛 Error('该班级已设置教师码')。返回创建后的行。
 */
export async function ensureClassSettings(classCode, teacherCode) {
  const cleanClass = String(classCode || '').trim();
  const cleanCode = String(teacherCode || '').trim();
  if (!cleanClass || !cleanCode) throw httpError(400, '班级码与新教师码不能为空');

  const existing = await fetchClassSettings(cleanClass);
  if (existing) throw httpError(409, '该班级已设置教师码');

  const rows = await request('POST', 'class_settings', null,
    { class_code: cleanClass, teacher_code: cleanCode }, 'return=representation');
  return (Array.isArray(rows) && rows.length)
    ? rows[0]
    : { class_code: cleanClass, teacher_code: cleanCode };
}

// ---------- 排行榜 / 周日历（纯函数，供教师端与学生端共用） ----------

function pad2(n) { return String(n).padStart(2, '0'); }

/** 'YYYY-MM-DD' → 本地 Date（校验真实存在，非法返回 null）。 */
function parseLocalDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt;
}

function formatLocalDate(dt) {
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

/** 今天（本地日期）'YYYY-MM-DD'，作为周期参照默认值。 */
function todayISO() {
  return formatLocalDate(new Date());
}

/**
 * 周期键（本地日期计算，跨年安全）：
 * - week  → 该日期所在周的周一 ISO（周一为一周起点）；
 * - month → 'YYYY-MM'；
 * - term  → 2-7 月 'YYYY-spring'，8 月-次年 1 月 'YYYY-fall'（1 月属上一年秋季）；
 * - all   → 'all'；
 * - 非法日期/未知周期 → ''（调用方过滤掉即可）。
 */
export function periodKey(dateStr, period) {
  const dt = parseLocalDate(dateStr);
  if (!dt) return '';
  switch (period) {
    case 'week': {
      const monday = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
      monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7)); // 周日=0 → 回退到周一
      return formatLocalDate(monday);
    }
    case 'month':
      return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}`;
    case 'term': {
      const mo = dt.getMonth() + 1; // 1-12
      if (mo >= 2 && mo <= 7) return `${dt.getFullYear()}-spring`;
      if (mo >= 8) return `${dt.getFullYear()}-fall`;
      return `${dt.getFullYear() - 1}-fall`;
    }
    case 'all':
      return 'all';
    default:
      return '';
  }
}

/** 按 (student_token, episode_id, date) 去重，保留 updated_at 最新的那份累计值。 */
function dedupeCheckins(checkins) {
  const byKey = new Map();
  (Array.isArray(checkins) ? checkins : []).forEach((row) => {
    if (!row || !row.student_token || !row.episode_id || !row.date) return;
    const key = `${row.student_token}\u0000${row.episode_id}\u0000${row.date}`;
    const prev = byKey.get(key);
    if (!prev || String(row.updated_at || '') > String(prev.updated_at || '')) byKey.set(key, row);
  });
  return [...byKey.values()];
}

/**
 * 排行榜聚合（纯函数）：checkins 为 fetchClassCheckins 的原始行数组，
 * students 传 [{token, name}] 做 token→名字映射（checkins 行没有 name）。
 * period ∈ 'week'|'month'|'term'|'all'；week/month/term 以 refDate（默认今天，
 * 'YYYY-MM-DD'，可注入便于测试）所在周/月/学期为窗口，'all' 不过滤。
 * count = 打卡天数×篇次（(student_token, episode_id, date) 去重数）；
 * durationSec = 累计秒；episodes = [{episodeId, episodeTitle, days}]（days=该篇打卡天数）。
 * 排序：count 降序 → durationSec 降序 → name 升序（并列时输出稳定）。
 * 名单里查不到的 token 不计入。
 */
export function computeLeaderboard(checkins, students, period, refDate = '') {
  const p = period || 'all';
  const targetKey = p === 'all' ? 'all' : periodKey(refDate || todayISO(), p);

  const nameByToken = new Map();
  (Array.isArray(students) ? students : []).forEach((s) => {
    if (s && s.token) nameByToken.set(s.token, String(s.name || ''));
  });

  const groups = new Map(); // name → 聚合器
  for (const row of dedupeCheckins(checkins)) {
    if (p !== 'all' && periodKey(row.date, p) !== targetKey) continue;
    const name = nameByToken.get(row.student_token);
    if (!name) continue;
    let g = groups.get(name);
    if (!g) {
      g = { name, count: 0, durationSec: 0, episodes: new Map() };
      groups.set(name, g);
    }
    g.count += 1;
    g.durationSec += Number(row.duration_sec) || 0;
    const epId = String(row.episode_id);
    const ep = g.episodes.get(epId)
      || { episodeId: epId, episodeTitle: '', days: new Set() };
    if (!ep.episodeTitle) ep.episodeTitle = String(row.episode_title || '');
    ep.days.add(String(row.date));
    g.episodes.set(epId, ep);
  }

  const list = [...groups.values()].map((g) => ({
    name: g.name,
    count: g.count,
    durationSec: g.durationSec,
    episodes: [...g.episodes.values()]
      .map((ep) => ({ episodeId: ep.episodeId, episodeTitle: ep.episodeTitle, days: ep.days.size }))
      .sort((a, b) => b.days - a.days || String(a.episodeId).localeCompare(String(b.episodeId))),
  }));
  list.sort((a, b) => (
    b.count - a.count
    || b.durationSec - a.durationSec
    || a.name.localeCompare(b.name, 'zh')
  ));
  return list;
}

/**
 * 某学生某周日历（纯函数）：weekStartISO 为该周周一（'YYYY-MM-DD'）。
 * 返回固定 7 天 [{date, durationSec, episodes:[标题]}]，无数据的天为零值；
 * 非该周/该学生的行不计入；episode 按 (episode_id) 去重。weekStartISO 非法返回 []。
 */
export function weeklyCalendar(checkins, token, weekStartISO) {
  const start = parseLocalDate(weekStartISO);
  const cleanToken = String(token || '');
  if (!start) return [];

  const days = [];
  for (let i = 0; i < 7; i += 1) {
    const dt = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    days.push({ date: formatLocalDate(dt), durationSec: 0, episodes: [] });
  }
  const byDate = new Map(days.map((d) => [d.date, d]));
  const seenEp = new Map(); // date → Set(episode_id)，同篇同天只列一次

  for (const row of dedupeCheckins(checkins)) {
    if (String(row.student_token || '') !== cleanToken) continue;
    const day = byDate.get(String(row.date));
    if (!day) continue;
    day.durationSec += Number(row.duration_sec) || 0;
    const epId = String(row.episode_id || '');
    const seen = seenEp.get(day.date) || new Set();
    if (!seen.has(epId)) {
      seen.add(epId);
      day.episodes.push(String(row.episode_title || epId));
    }
    seenEp.set(day.date, seen);
  }
  return days;
}
