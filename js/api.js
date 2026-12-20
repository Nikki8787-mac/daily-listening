// API 封装：所有后端请求集中在这里。
// 后端由 FastAPI 静态托管本目录，同源直接请求。
// - JSON 接口走 fetch（含 /api/ingestion/bbc、/api/ingestion/runs）。
// - 文件上传走 XHR（POST /api/episodes/{id}/assets?kind=audio|pdf，multipart 字段 file），
//   以获得真实上传进度；不手动设置 Content-Type，boundary 由浏览器生成。
// - 上传成功的文件由后端落在 /uploads 静态挂载下。

async function request(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 响应保持 null */ }
  if (!res.ok) {
    const msg = (data && (data.detail || data.message)) || `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const get = (path) => request(path);
const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
const put = (path, body) => request(path, { method: 'PUT', body: JSON.stringify(body ?? {}) });
const del = (path) => request(path, { method: 'DELETE' });

/** FormData 上传（XHR 以支持进度回调）。错误处理与 request 保持一致。 */
function upload(path, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    });
    xhr.addEventListener('load', () => {
      const data = xhr.response ?? null;
      if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
      const msg = (data && (data.detail || data.message)) || `HTTP ${xhr.status}`;
      const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
      err.status = xhr.status;
      err.data = data;
      reject(err);
    });
    xhr.addEventListener('error', () => reject(new Error('网络错误，上传失败')));
    xhr.addEventListener('abort', () => reject(new Error('上传已取消')));
    // 不设置 Content-Type：浏览器自动生成含 boundary 的 multipart 头
    xhr.send(formData);
  });
}

const realApi = {
  health: () => get('/api/health'),

  today: () => get('/api/today'),

  episodes: ({ q = '', source = '', limit = 50, offset = 0 } = {}) =>
    get(`/api/episodes?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}&limit=${limit}&offset=${offset}`),

  lesson: (episodeId) => get(`/api/episodes/${episodeId}/lesson`),

  /** 删除篇目（连带训练记录/复习等，后端级联）。 */
  deleteEpisode: (episodeId) => del(`/api/episodes/${episodeId}`),

  saveProgress: (episodeId, body) => put(`/api/episodes/${episodeId}/progress`, body),

  updateSentence: (sentenceId, body) => put(`/api/sentences/${sentenceId}`, body),

  saveTiming: (episodeId, items) => put(`/api/episodes/${episodeId}/timing`, { items }),

  submitExercise: (exerciseId, answer) => post(`/api/exercises/${exerciseId}/submit`, { answer }),

  submitDictation: (sentenceId, draft) => post('/api/dictation', { sentence_id: sentenceId, draft }),

  /** 行级关键词听写判分：POST /api/dictation/keyword。 */
  submitKeyword: (lineUid, draft) => post('/api/dictation/keyword', { line_uid: lineUid, draft }),

  /** 背词拼写判分：POST /api/vocab-spell，词级三态（与训练 short_answer 同构）。 */
  spell: (expected, draft) => post('/api/vocab-spell', { expected, draft }),

  /** 行级标记（难句等）：PUT /api/lines/{lineUid}/mark。 */
  markLine: (lineUid, body) => put(`/api/lines/${encodeURIComponent(lineUid)}/mark`, body),

  /**
   * 训练进度云端保存：PUT /api/episodes/{id}/training，body {steps_json}。
   * state 兼容 JSON 字符串与对象；字符串解析失败时按原样传给后端，由后端报错。
   */
  saveTraining: (episodeId, state) => {
    let parsedState = state;
    if (typeof state === 'string') {
      try { parsedState = JSON.parse(state); } catch { parsedState = state; }
    }
    return put(`/api/episodes/${episodeId}/training`, { steps_json: parsedState });
  },

  /** 行编辑（批量）：POST /api/episodes/{id}/lines:edit。 */
  editLines: (episodeId, operations) =>
    post(`/api/episodes/${episodeId}/lines:edit`, { operations }),

  dueReviews: (onDate = '') => get(`/api/reviews/due${onDate ? `?on_date=${onDate}` : ''}`),

  /** SM-2 评分：lineUid 非空为句级行复习，缺省为旧段落复习。 */
  gradeReview: (episodeId, sentenceId, quality, lineUid = null) =>
    post(`/api/reviews/${episodeId}/${sentenceId}/grade`,
      lineUid ? { quality, line_uid: lineUid } : { quality }),

  /** 删除复习记录：lineUid 非空为句级行复习（同时清除困难标记），否则段落级。 */
  deleteReview: (episodeId, sentenceId, lineUid) =>
    del(`/api/reviews/${episodeId}/${sentenceId}${lineUid ? `?line_uid=${encodeURIComponent(lineUid)}` : ''}`),

  vocab: (q = '') => get(`/api/vocab${q ? `?q=${encodeURIComponent(q)}` : ''}`),

  addVocab: (body) => post('/api/vocab', body),

  deleteVocab: (id) => del(`/api/vocab/${id}`),

  stats: () => get('/api/stats/overview'),

  /** BBC 页面导入：POST /api/ingestion/bbc。成功/重复返回 JSON，失败抛错（detail 如实）。 */
  bbcImport: (url) => post('/api/ingestion/bbc', { url }),

  /** 21世纪英文报导入：POST /api/ingestion/i21st（body 同 bbc）。 */
  i21stImport: (url) => post('/api/ingestion/i21st', { url }),

  /** 手动同步 BBC 栏目：POST /api/ingestion/sync。返回真实统计，栏目级失败 HTTP 502。 */
  bbcSync: (body = {}) => post('/api/ingestion/sync', body),

  /** 同步配置（开关/栏目/条数）：GET /api/ingestion/config。 */
  ingestionConfig: () => get('/api/ingestion/config'),

  /** 开关 BBC 自动同步：PUT /api/ingestion/config，body {auto_fetch: boolean}。 */
  updateIngestionConfig: (body) => put('/api/ingestion/config', body),

  /** 最近导入记录：GET /api/ingestion/runs → {items: [...]}。 */
  ingestionRuns: () => get('/api/ingestion/runs'),

  /** 上传当前 episode 的音频/PDF。onProgress 收到 0-100 的整数百分比。 */
  uploadAsset: (episodeId, kind, file, onProgress) => {
    const fd = new FormData();
    fd.append('file', file);
    return upload(`/api/episodes/${episodeId}/assets?kind=${encodeURIComponent(kind)}`, fd, onProgress);
  },
};

// ---- 学生模式代理：班级打卡身份（class token）存在时，api 调用自动切到
// studentApi（static-pack 静态包 + 前端判分 + 云端生词本），全部 import { api }
// 的视图/训练步零改动；退出学生身份即恢复本地后端 realApi。
// 注意：import 放在文件尾，避免与 student-api/cloud 的顶层初始化顺序纠缠。
import { studentApi } from './student-api.js';
import { getCachedToken } from './class-cloud.js';

const isStudentMode = () => Boolean(getCachedToken());

export const api = new Proxy(realApi, {
  get(_target, prop) {
    if (isStudentMode() && prop in studentApi) return studentApi[prop];
    return realApi[prop];
  },
});
