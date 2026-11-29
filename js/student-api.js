// student-api：学生端（静态包模式）api 适配层。接口形状与 api.js 的 api 对象完全一致
//（25 个方法逐一对应），数据源与判分全部本地化：
//   - lesson/episodes：读 frontend/static-pack/（manifest.json + {id}/lesson.json，无后端参与）；
//   - submitExercise/submitKeyword/submitDictation/spell：grading-lite.js 纯函数本地判分
//     （规则与后端 grading.py / keywords.py 对齐，答案来自静态包 lesson.json 的 expected/
//     expected_words 增强字段——真后端不下发，静态包导出时注入）；
//   - markLine/saveTraining/saveProgress/updateSentence/saveTiming/editLines：localStorage
//     持久化（key 前缀 dl:st:），训练流程照常走通；
//   - vocab/addVocab/deleteVocab：透传 cloud.js 云端生词本（Supabase），字段语义适配见各方法；
//   - bbcImport/bbcSync/ingestionConfig/ingestionRuns/uploadAsset：教师端写操作，学生端不可用。
// 消费方（读码确认）：views/library.js(items 行字段)、views/today.js(task.episode/stats 字段/
//   health 字段)、views/stats.js(last_14_days.map 等)、views/review.js(res.count/res.items)、
//   training/flow.js(saveTraining(episodeId, JSON 字符串))、training/training.js(markLine(uid,
//   {difficult}))、views/manage.js(saveTiming 响应 {updated,errors})、views/waveform-editor.js
//   (editLines 响应 {lines,warnings,updated}，缺 lines 有兜底)、dictation.js(res.score/
//   is_correct/ops[ok|wrong|missing|extra]/answer)、training/steps/cloze.js(parseGrading)、
//   training/steps/recall.js(gradeReview 不读返回值)。

import { gradeBlanks, gradeChoice, gradeKeywordLine, gradeShortAnswer } from './grading-lite.js';
import { addVocab as cloudAddVocab, listAllVocab, removeVocab as cloudRemoveVocab } from './cloud.js';

// ---- 基础设施 ----

/** 页面基地址：浏览器用 location.href；node 测试可给 globalThis.location 赋值桩。 */
function locationHref() {
  try {
    if (typeof location !== 'undefined' && location && typeof location.href === 'string') {
      return location.href;
    }
  } catch { /* 某些环境的 location 访问受限 */ }
  return import.meta.url;
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}：${url}`);
  return res.json();
}

function lsGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function lsSet(key, value) {
  try { localStorage.setItem(key, value); return true; } catch { return false; }
}

function lsParseJson(key) {
  try { return JSON.parse(lsGet(key) || '{}') || {}; } catch { return {}; }
}

function localTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// manifest.json 模块级缓存（Promise 复用；失败清空允许重试）。
let manifestPromise = null;
function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetchJson(new URL('static-pack/manifest.json', locationHref()).href)
      .catch((err) => { manifestPromise = null; throw err; });
  }
  return manifestPromise;
}

// lesson.json 缓存：Map<episodeId, Promise>（并发调用共享同一个 Promise）。
const lessonPromises = new Map();

// 当前 lesson 索引：判分类方法按 id/uid 查题、行、句（每次 lesson() 成功后重建）。
const current = { episodeId: null, exercises: new Map(), linesByUid: new Map(), sentencesById: new Map() };

function indexLesson(episodeId, lesson) {
  current.episodeId = episodeId;
  current.exercises = new Map();
  current.linesByUid = new Map();
  current.sentencesById = new Map();
  const exercises = lesson && Array.isArray(lesson.exercises) ? lesson.exercises : [];
  const sentences = lesson && Array.isArray(lesson.sentences) ? lesson.sentences : [];
  for (const ex of exercises) {
    if (ex && ex.id !== undefined && ex.id !== null) current.exercises.set(Number(ex.id), ex);
  }
  for (const sentence of sentences) {
    if (sentence && sentence.id !== undefined && sentence.id !== null) {
      current.sentencesById.set(Number(sentence.id), sentence);
    }
    const lines = sentence && Array.isArray(sentence.lines) ? sentence.lines : [];
    for (const line of lines) {
      if (line && line.uid) current.linesByUid.set(String(line.uid), line);
    }
  }
}

/** 拉取并归一 lesson.json：assets.audio.url（包内相对地址）解析成绝对地址。
 * assets.pdf.url 为外部绝对地址时 new URL 原样透传，本方法按契约只处理 audio。 */
async function loadLesson(episodeId) {
  const packBase = new URL(`static-pack/${encodeURIComponent(episodeId)}/`, locationHref());
  const data = await fetchJson(new URL('lesson.json', packBase).href);
  const audio = data && data.assets && data.assets.audio;
  if (audio && typeof audio.url === 'string' && audio.url) {
    audio.url = new URL(audio.url, packBase).href;
  }
  return data;
}

function requireCurrent(kind, key) {
  if (!current.episodeId) {
    throw new Error('lesson 未加载，请先调用 studentApi.lesson(episodeId)');
  }
  throw new Error(`${kind} 不存在: ${key}`);
}

// 学生端不可用的教师端写操作：与真 api 同形返回 Promise（rejected），teacher 页会隐藏入口。
const unavailable = () => Promise.reject(new Error('学生端不可用'));

export const studentApi = {
  // ---- 只读数据 ----

  /** api.health 同形。学生端无后端：静态自检恒 ok；manifest 已加载时顺带汇报篇目数。 */
  async health() {
    let episodes = 0;
    try {
      if (manifestPromise) {
        const manifest = await manifestPromise;
        episodes = manifest && Array.isArray(manifest.episodes) ? manifest.episodes.length : 0;
      }
    } catch { episodes = 0; }
    return { ok: true, status: 'ok', database: true, episodes };
  },

  /** api.today 同形。返回后端「库为空」同形结构而非 null——today.js 直接读
   * task.episode/task.reason，null 会让渲染崩掉（读码后的适配，见文件头）。 */
  async today() {
    return {
      task_date: localTodayStr(),
      episode: null,
      reason: 'empty',
      message: '学生端静态包模式暂无每日任务，请从文库选择篇目',
    };
  },

  /** api.episodes 同形：{total, items}。items 字段名对齐后端 SQL 行（sentence_count 等
   * snake_case）；manifest 没有的字段补学生端合理默认；排序保持 manifest 生成序。 */
  async episodes({ q = '', source = '', limit = 50, offset = 0 } = {}) {
    const manifest = await loadManifest();
    const all = manifest && Array.isArray(manifest.episodes) ? manifest.episodes : [];
    const needle = String(q ?? '').trim().toLowerCase();
    let items = all.map((e) => ({
      id: String(e.id ?? ''),
      title: String(e.title ?? ''),
      title_zh: '',
      source: 'pack',
      is_original: false,
      published_at: '',
      push_date: '',
      ingestion_status: '',
      description: '',
      description_zh: '',
      completed: false,
      position_ms: 0,
      last_studied_at: null,
      sentence_count: Number.isFinite(e.sentenceCount) ? e.sentenceCount : 0,
      duration_sec: Number.isFinite(e.durationSec) ? e.durationSec : 0,
      has_audio: Boolean(e.audio),
    }));
    if (needle) {
      items = items.filter((it) => `${it.title} ${it.title_zh}`.toLowerCase().includes(needle));
    }
    if (source) items = items.filter((it) => it.source === source);
    // 与后端一致：total 为全量篇目数（不含 q/source 过滤），items 再做分页。
    return { total: all.length, items: items.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(0, limit)) };
  },

  /** api.lesson 同形：fetch static-pack/{id}/lesson.json（Promise 缓存去并发），返回前把
   * assets.audio.url 绝对化；同时索引 exercises/lines/sentences 供本地判分使用。 */
  async lesson(episodeId) {
    const id = String(episodeId ?? '').trim();
    if (!id) throw new Error('lesson 需要 episodeId');
    if (!lessonPromises.has(id)) {
      const promise = loadLesson(id);
      lessonPromises.set(id, promise);
      promise.catch(() => lessonPromises.delete(id));   // 失败清缓存，允许重试
    }
    const lesson = await lessonPromises.get(id);
    indexLesson(id, lesson);
    return lesson;
  },

  // ---- 本地判分 ----

  /** api.submitExercise 同形（异步 Promise）。按题型本地分发：
   * choice → gradeChoice（expected 为字母/选项原文）；bank_fill/table_fill → gradeBlanks；
   * short_answer 与未知类型 → gradeShortAnswer（与后端 grade_exercise 分发一致）。 */
  async submitExercise(exerciseId, answer) {
    const ex = current.exercises.get(Number(exerciseId));
    if (!ex) requireCurrent('exercise', exerciseId);
    if (ex.type === 'choice') return gradeChoice(ex, answer);
    if (ex.type === 'bank_fill' || ex.type === 'table_fill') return gradeBlanks(ex, answer);
    return gradeShortAnswer(ex.expected, answer);
  },

  /** api.submitDictation 同形：整句听写近似判分（gradeShortAnswer），并把响应整成
   * 后端 /api/dictation 形状——dictation.js 读 res.score/is_correct/ops(status ok|wrong|
   * missing|extra)/answer，其中 correct→ok、extras→extra op。 */
  async submitDictation(sentenceId, draft) {
    const sentence = current.sentencesById.get(Number(sentenceId));
    if (!sentence) requireCurrent('sentence', sentenceId);
    const en = String(sentence.en ?? '');
    const result = gradeShortAnswer(en, draft);
    const ops = result.ops.map((op) => (op.status === 'correct' ? { word: op.word, status: 'ok' } : op));
    for (const extra of result.extras) ops.push({ word: extra, status: 'extra' });
    return {
      episode_id: current.episodeId,
      sentence_id: sentence.id,
      score: result.score,
      is_correct: result.correct,
      ops,
      answer: en,
    };
  },

  /** api.submitKeyword 同形：从当前 lesson 的 sentences[].lines 找 uid 行，
   * 用行上 expected_words（与 cloze 挖空同源）做关键词判分。 */
  async submitKeyword(lineUid, draft) {
    const line = current.linesByUid.get(String(lineUid ?? ''));
    if (!line) requireCurrent('line', lineUid);
    return gradeKeywordLine(line.expected_words, draft);
  },

  /** api.spell 同形：背词拼写判分完全复用 short_answer 链路（与后端 vocab-spell 一致）。 */
  async spell(expected, draft) {
    return gradeShortAnswer(expected, draft);
  },

  // ---- 本地持久化（localStorage，key 前缀 dl:st:） ----

  /** api.markLine 同形：行级难句标记存 dl:st:difficult 集合（uid → {difficult, note}）。 */
  async markLine(lineUid, body = {}) {
    const key = 'dl:st:difficult';
    const map = lsParseJson(key);
    const uid = String(lineUid ?? '');
    const difficult = Boolean(body && body.difficult);
    if (difficult) {
      map[uid] = {
        difficult,
        note: String((body && body.note) ?? ''),
        text_snapshot: String((body && body.text_snapshot) ?? ''),
      };
    } else {
      delete map[uid];
    }
    lsSet(key, JSON.stringify(map));
    return { line_uid: uid, difficult };
  },

  /** api.saveTraining 同形：state 兼容 JSON 字符串与对象（与 api.js 同一解析规则），
   * 存 {steps_json} 供训练页恢复（flow.js 传 JSON 字符串）。 */
  async saveTraining(episodeId, state) {
    let parsedState = state;
    if (typeof state === 'string') {
      try { parsedState = JSON.parse(state); } catch { parsedState = state; }
    }
    lsSet(`dl:st:training:${episodeId}`, JSON.stringify({
      steps_json: parsedState,
      updated_at: new Date().toISOString(),
    }));
    return { ok: true };
  },

  /** api.saveProgress 同形：按 episode 增量合并进度字段（position_ms 等）。 */
  async saveProgress(episodeId, body) {
    const key = `dl:st:progress:${episodeId}`;
    const prev = lsParseJson(key);
    lsSet(key, JSON.stringify({
      ...prev,
      ...((body && typeof body === 'object') ? body : {}),
      updated_at: new Date().toISOString(),
    }));
    return { ok: true };
  },

  /** api.updateSentence 同形：句级修改本地暂存（学生端无后端写通道）。 */
  async updateSentence(sentenceId, body) {
    const key = `dl:st:sentence:${sentenceId}`;
    const prev = lsParseJson(key);
    lsSet(key, JSON.stringify({
      ...prev,
      ...((body && typeof body === 'object') ? body : {}),
      updated_at: new Date().toISOString(),
    }));
    return { ok: true, updated: 1 };
  },

  /** api.saveTiming 同形：manage.js 读响应 {updated, errors}。 */
  async saveTiming(episodeId, items) {
    const list = Array.isArray(items) ? items : [];
    lsSet(`dl:st:timing:${episodeId}`, JSON.stringify({ items: list, updated_at: new Date().toISOString() }));
    return { updated: list.length, errors: [] };
  },

  /** api.editLines 同形：行编辑操作本地暂存；waveform-editor 对空 lines 有兜底提示。 */
  async editLines(episodeId, operations) {
    const key = `dl:st:lineedits:${episodeId}`;
    const prev = lsParseJson(key);
    const ops = Array.isArray(prev.operations) ? prev.operations : [];
    ops.push(...(Array.isArray(operations) ? operations : []));
    lsSet(key, JSON.stringify({ operations: ops, updated_at: new Date().toISOString() }));
    return { lines: [], warnings: [], updated: 0 };
  },

  // ---- 复习 ----

  /** api.dueReviews 同形：学生端复习队列恒空（review.js 读 res.count/res.items）。 */
  async dueReviews() {
    return { items: [], count: 0 };
  },

  /** api.gradeReview 同形：空实现，recall 步评分不炸。 */
  async gradeReview() {
    return { ok: true };
  },

  // ---- 生词本（透传云端） ----

  /** api.vocab 同形：后端返回 {items: rows}；学生端改用云端 listAllVocab，
   * q 在 word/zh/en 上做包含过滤（对齐后端 word/meaning_zh LIKE 的用途）。 */
  async vocab(q = '') {
    const rows = await listAllVocab();
    const needle = String(q ?? '').trim().toLowerCase();
    const items = needle
      ? rows.filter((r) => `${r.word ?? ''} ${r.zh ?? ''} ${r.en ?? ''}`.toLowerCase().includes(needle))
      : rows;
    return { items };
  },

  /** api.addVocab 同形（body 语义适配）：后端 body 是 {episode_id, sentence_id, word,
   * meaning_zh, note}，云端行字段是 zh/en——meaning_zh→zh、note→en，其余透传
   * （云端行本身支持 uk/us/pos/ex 等扩展字段，原样带过去）。 */
  async addVocab(body) {
    const src = body && typeof body === 'object' ? body : {};
    const row = {
      episode_id: src.episode_id ?? '',
      sentence_id: Number.isInteger(src.sentence_id) ? src.sentence_id : null,
      word: String(src.word ?? '').trim(),
      zh: src.zh ?? src.meaning_zh ?? '',
      en: src.en ?? src.note ?? '',
    };
    return cloudAddVocab(row, src.context);
  },

  /** api.deleteVocab 适配：后端按数字 id 删，云端生词本唯一键是 (episode_id, word)——
   * 支持传整行对象 deleteVocab(row) 或两个参数 deleteVocab(episodeId, word)；
   * 两者都不是时明确报错（前端生词页走 cloud.js 原生 removeVocab，不经此适配）。 */
  async deleteVocab(target, word) {
    if (target && typeof target === 'object' && (target.episode_id !== undefined || target.word !== undefined)) {
      const ep = String(target.episode_id ?? '');
      const w = String(target.word ?? '');
      await cloudRemoveVocab(ep, w);
      return { deleted: w };
    }
    if (typeof target === 'string' && target && word !== undefined) {
      await cloudRemoveVocab(target, String(word));
      return { deleted: String(word) };
    }
    throw new Error('学生端生词删除按 (episode_id, word)：传整行对象或 (episodeId, word) 两个参数');
  },

  // ---- 统计 ----

  /** api.stats 同形：静态零值（stats.js 遍历 last_14_days、today.js 读
   * streak_days/reviews_due/vocab_total，空数组+零值保证两页渲染不炸）。 */
  async stats() {
    return {
      streak_days: 0,
      today_seconds: 0,
      reviews_due: 0,
      study_seconds_total: 0,
      episodes_completed: 0,
      episodes_total: 0,
      vocab_total: 0,
      difficult_total: 0,
      last_14_days: [],
    };
  },

  // ---- 教师端写操作：学生端不可用 ----

  bbcImport: unavailable,
  bbcSync: unavailable,
  ingestionConfig: unavailable,
  ingestionRuns: unavailable,
  uploadAsset: unavailable,
};
