// 离线查词：核心词库 + 短语库，弹出释义浮窗。
// 词库来自参考项目的压缩数据块；只迁移查询与展示所需部分。
// 11MB 词库数据走动态 import 后台预热：dict.js 装载即开始下载但不阻塞任何页面；
// 下载完成前同步查询（lookup/lookupPhrase）返回 null，点词/划选路径会等待就绪。
// 浮窗支持：点词/划选短语、音标、词性、中英释义、例句、收藏、点外部关闭；
// 再点同词收起、拖动词头移动并粘滞、双击词头恢复自动定位。
// 训练页（精听）另用 bindLongPressLookup：长按 500ms 弹顶部下拉词典卡 + 词旁复制/标记气泡，
// 短点放行给行点读；旧 bindDictLookup 保持原样，study/dictation 零影响。

import { longPressCardHtml, longPressMenuHtml } from './dict-card.js';
import { toast } from './util.js';

const POS_LINE_RE = /^(adjective|adverb|noun|verb|preposition|conjunction|pronoun|determiner|exclamation|phrase|idiom|prefix|suffix|abbreviation|auxiliary|numeral|article)\b/i;
const CJK_RE = /[\u3400-\u9fff]/;

let core = null;
let phrases = null;
let phraseVerbs = null;
let popover = null;
let current = null;
let lastDictShow = null;      // 当前浮窗对应的词次（文本节点 + 起止偏移），用于“再点同一词收起”
let lastSelectionText = '';   // 上一次划选取词，用于“同一短语不重复弹窗”
let manualPos = null;         // 拖动后的粘滞位置（双击词头清除）
let lastShow = null;          // 最近一次展示的 target/word/result，供双击词头恢复自动定位
let dictCssLinked = false;
const lookupRoots = new Set();  // 绑定了查词的容器，点外关闭时要豁免其中的正文点词

// 词典分片（用户拍板：按需 + 查过即离线）：
// 主文件 dict-data.js 只留版本号 v / forms / DICTFIX（约 0.15MB）；
// 词条 dict/ox/ec 按首字母拆到 vendor/dict-parts/d-{letter}.js，短语单独 phrases.js。
// 所有分片都可被 IndexedDB（库 dl-dict / store parts）缓存，词典版本 v 变化时整体失效。
let dictData = null;          // dict-data.js 模块命名空间（基础文件下载完成后置位）
let dictFix = {};             // DICTFIX 解析结果（合并分片后需重放，保持覆盖语义）
let dictVersion = null;       // 主文件 JSON 的 v；用于 IDB 缓存版本校验
let basePromise = null;       // 基础文件（forms/fix）加载 promise
let phrasePromise = null;     // 短语两段（phrases.js）加载 promise
const loadedParts = new Set();       // 已并入 core 的片名（a-z / other）
const partPromises = new Map();      // 片名 → 进行中的加载 promise（防重复下载）
const loadedPartTexts = new Map();   // 片名 → 解压后 JSON 文本（内存已加载但 IDB 缺失时补写）
const idbWritten = new Set();        // 本次会话已确认写入 IDB 的 key
let phraseText = null;               // phrases.js 解压后 JSON 文本（补写 IDB 用）

export const DICT_PART_NAMES = Object.freeze([
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'other',
]);
export const DICT_PART_TOTAL = DICT_PART_NAMES.length;

/** 词条首字母归桶：a-z 原样小写，其余（数字/符号/非拉丁）归 other。 */
export function partOfWord(word) {
  const first = String(word || '').trim().toLowerCase().charAt(0);
  return first >= 'a' && first <= 'z' ? first : 'other';
}

/** 一个词（含 forms 映射与屈折候选）可能命中的所有分片名。纯函数便于单测。 */
export function partsForWord(word, forms = core?.forms || {}) {
  const w = cleanWord(word);
  if (!w) return [];
  const out = new Set();
  const add = (value) => { if (value) out.add(partOfWord(value)); };
  add(w);
  if (forms[w]) add(forms[w]);
  for (const candidate of deriveForms(w)) {
    add(candidate);
    if (forms[candidate]) add(forms[candidate]);
  }
  return [...out];
}

/** 基础文件（瘦身 dict-data.js：v/forms/DICTFIX）只加载一次。 */
function ensureBase() {
  if (basePromise) return basePromise;
  basePromise = import('../vendor/dict-data.js')
    .then((mod) => {
      dictData = mod;
      // 瘦身主文件只有 {v, forms}；dict/ox/ec 为空壳，由各分片 Object.assign 补入。
      const data = JSON.parse(inflate(mod.DICTDATA));
      dictVersion = Number.isInteger(data.v) ? data.v : 0;
      core = {
        dict: data.dict || {},
        forms: data.forms || {},
        ox: data.ox || {},
        ec: data.ec || {},
      };
      try {
        dictFix = JSON.parse(inflate(mod.DICTFIX)) || {};
        Object.assign(core.dict, dictFix);
      } catch { dictFix = {}; /* DICTFIX 损坏不阻塞主词典 */ }
      return core;
    })
    .catch((err) => {
      basePromise = null;   // 下载失败清空缓存，下次点词可重试
      throw err;
    });
  return basePromise;
}

// ---- IndexedDB 缓存（不可用时静默降级为纯内存 + 网络）----
const IDB_NAME = 'dl-dict';
const IDB_STORE = 'parts';
const IDB_VERSION_KEY = '__version';
let idbPromise = null;
let idbVersionPromise = null;

function openIdb() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) { resolve(null); return; }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
  return idbPromise;
}

async function idbRead(key) {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function idbWrite(key, value) {
  const db = await openIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

async function idbClear() {
  const db = await openIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

async function idbKeys() {
  const db = await openIdb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).getAllKeys();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch { resolve([]); }
  });
}

/** 版本是否一致（纯函数，便于单测）。 */
export function partCacheVersionMatches(stored, current) {
  return stored != null && current != null && Number(stored) === Number(current);
}

/** 词典版本变化时清空旧分片；同一版本只校验一次。 */
function ensureIdbVersion() {
  if (idbVersionPromise) return idbVersionPromise;
  idbVersionPromise = (async () => {
    const meta = await idbRead(IDB_VERSION_KEY);
    const stored = meta && typeof meta === 'object' ? meta.version : meta;
    if (partCacheVersionMatches(stored, dictVersion)) return true;
    await idbClear();
    idbWritten.clear();
    await idbWrite(IDB_VERSION_KEY, { version: dictVersion });
    return true;
  })().catch(() => false);
  return idbVersionPromise;
}

async function readCachedPart(name) {
  await ensureIdbVersion();
  const rec = await idbRead(name);
  if (!rec || typeof rec !== 'object') return null;
  if (!partCacheVersionMatches(rec.version, dictVersion)) return null;
  return typeof rec.text === 'string' ? rec.text : null;
}

function writeCachedPart(name, text) {
  return idbWrite(name, { version: dictVersion, text }).then((ok) => {
    if (ok) idbWritten.add(name);
    return ok;
  });
}

/** 内存已加载但 IDB 尚未写入（如刚清过缓存）时补写，保证“下载全量”真的落盘。 */
async function cacheLoadedPart(name) {
  if (idbWritten.has(name)) return;
  const text = loadedPartTexts.get(name);
  if (text) await writeCachedPart(name, text);
}

/** 已缓存的分片数（0..27）；node/隐私模式无 IndexedDB 时返回 0。 */
export async function cachedPartCount() {
  const db = await openIdb();
  if (!db) return 0;
  if (dictVersion == null) {
    try { await ensureBase(); } catch { return 0; }
  }
  await ensureIdbVersion();
  const keys = await idbKeys();
  return keys.filter((key) => DICT_PART_NAMES.includes(key)).length;
}

function mergePart(part) {
  if (!part || !core) return;
  Object.assign(core.dict, part.dict || {});
  Object.assign(core.ox, part.ox || {});
  Object.assign(core.ec, part.ec || {});
  // DICTFIX 是主词库的覆盖补丁：分片合并后重放，避免被分片原值回冲。
  if (Object.keys(dictFix).length) Object.assign(core.dict, dictFix);
}

/**
 * 按需加载一片词条：内存 → IndexedDB → 网络（dict-parts/d-{letter}.js）。
 * 同一片并发只下载一次；失败清掉 promise 便于重试。
 */
export function loadDictPart(letter) {
  const name = DICT_PART_NAMES.includes(letter) ? letter : partOfWord(letter);
  if (loadedParts.has(name)) return Promise.resolve(core);
  if (partPromises.has(name)) return partPromises.get(name);
  const task = (async () => {
    await ensureBase();
    let text = await readCachedPart(name);
    if (!text) {
      const mod = await import(`../vendor/dict-parts/d-${name}.js`);
      text = inflate(mod.PART);
      await writeCachedPart(name, text);
    }
    loadedPartTexts.set(name, text);
    mergePart(JSON.parse(text));
    loadedParts.add(name);
    return core;
  })().catch((err) => {
    partPromises.delete(name);
    throw err;
  });
  partPromises.set(name, task);
  return task;
}

/** 短语库懒加载：两段合并的 phrases.js，查短语时才下载（可被 IDB 缓存）。 */
export function loadPhrases() {
  if (phrases && phraseVerbs) return Promise.resolve({ phrases, phraseVerbs });
  if (phrasePromise) return phrasePromise;
  phrasePromise = (async () => {
    await ensureBase();
    let text = await readCachedPart('phrases');
    if (!text) {
      const mod = await import('../vendor/dict-parts/phrases.js');
      text = inflate(mod.PHRASE_PART);
      await writeCachedPart('phrases', text);
    }
    const data = JSON.parse(text);
    phraseText = text;
    phrases = data.ph || {};
    phraseVerbs = data.pv || {};
    return { phrases, phraseVerbs };
  })().catch((err) => {
    phrasePromise = null;
    throw err;
  });
  return phrasePromise;
}

/** 全量加载：瘦身主文件 + 27 片并发（本地桌面预热走这条；不再阻塞任何页面）。 */
function loadDictData() {
  return ensureBase().then(() => Promise.all(DICT_PART_NAMES.map((name) => loadDictPart(name))))
    .then(() => core);
}

/**
 * 全量下载离线词典：27 片 + phrases（默认包含），写 IDB 并回调进度。
 * options.loaders 仅供单测注入假加载器；正常调用勿传。
 */
export async function downloadFullDict(onProgress, options = {}) {
  const { includePhrases = true, loaders = null } = options;
  const loadPart = loaders?.part || loadDictPart;
  const loadPhrase = loaders?.phrases || loadPhrases;
  const total = DICT_PART_NAMES.length + (includePhrases ? 1 : 0);
  let done = 0;
  const tick = () => {
    done += 1;
    try { onProgress?.(done, total); } catch { /* 进度回调异常不影响下载 */ }
  };
  const runPart = async (name) => {
    await loadPart(name);
    if (!loaders) await cacheLoadedPart(name);   // 内存已命中的片也补写 IDB
    tick();
  };
  await Promise.all(DICT_PART_NAMES.map((name) => Promise.resolve().then(() => runPart(name))));
  if (includePhrases) {
    await Promise.resolve().then(loadPhrase);
    if (!loaders && phraseText && !idbWritten.has('phrases')) {
      await writeCachedPart('phrases', phraseText);
    }
    tick();
  }
  return { parts: DICT_PART_NAMES.length, phrases: includePhrases ? 1 : 0 };
}

/** 当前词所需分片是否都已就绪（决定是否显示「词典加载中」）。 */
export function isWordReady(word) {
  if (!core) return false;
  return partsForWord(word).every((name) => loadedParts.has(name));
}

export function isPhraseReady() {
  return Boolean(core && phrases && phraseVerbs);
}

/**
 * 是否自动预热词库：仅本地桌面教师端。
 * 公网（github.io 等非本地主机）与 ≤640px 手机不预热——避免抢占有限带宽拖慢
 * 页面内容与音频下载；这些环境走点词/长按按需加载（lookupAsync）即有「加载中」反馈。
 */
export function shouldWarmupDict(hostname, isMobile) {
  const local = hostname === '127.0.0.1' || hostname === 'localhost';
  return local && !isMobile;
}

export const SHOULD_WARMUP = (() => {
  try {
    const host = typeof location !== 'undefined' ? location.hostname : '';
    const mobile = typeof matchMedia === 'function'
      && matchMedia('(max-width:640px)').matches;
    return shouldWarmupDict(host, mobile);
  } catch {
    return false;
  }
})();

// 模块装载即后台预热（仅本地桌面）：全量 27 片并发 + 短语，不阻塞当前页面渲染。
if (SHOULD_WARMUP) {
  loadDictData()
    .then(() => loadPhrases())
    .catch(() => { /* 预热失败不阻塞页面；点词路径会捕获并提示加载失败 */ });
}

function str(value) {
  return value == null ? '' : String(value);
}

function inflate(b64) {
  if (!window.pako || typeof window.pako.inflate !== 'function') {
    throw new Error('pako 未加载：请确认 index.html 先引入 vendor/pako.min.js');
  }
  const bin = atob(str(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(window.pako.inflate(bytes));
}

/** 基础词典是否已构建（瘦身主文件 inflate 完成）；分片由 loadDictPart 并入。 */
function ensureDict() {
  return core;
}

/** 短语库未加载时返回 null，由 lookupPhraseAsync 负责先加载。 */
function ensurePhrases() {
  return phrases;
}

function ensurePhraseVerbs() {
  return phraseVerbs;
}

export function cleanWord(word) {
  return String(word || '')
    .toLowerCase()
    .replace(/[^a-z0-9'-]/g, '')
    .replace(/^'+|'+$/g, '');
}

function normalizePhrase(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/^["“”'']+|["“”'']+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveForms(word) {
  const out = new Set();
  const add = (w) => { if (w) out.add(w); };
  const w = word;
  if (/'s$/.test(w)) add(w.slice(0, -2));
  if (/s'$/.test(w)) { add(w.slice(0, -1)); add(w.slice(0, -2)); }
  if (/ies$/.test(w) || /ied$/.test(w)) add(`${w.slice(0, -3)}y`);
  if (/es$/.test(w)) { add(w.slice(0, -2)); add(w.slice(0, -1)); }
  if (/ed$/.test(w)) {
    add(w.slice(0, -2));
    add(w.slice(0, -1));
    if (/[^aeiou][aeiou][^aeiou]ed$/.test(w)) add(w.slice(0, -3));
  }
  if (/ing$/.test(w)) {
    add(w.slice(0, -3));
    add(`${w.slice(0, -3)}e`);
    if (/[^aeiou][aeiou][^aeiou]ing$/.test(w)) add(w.slice(0, -4));
  }
  if (/s$/.test(w) && !/ss$/.test(w)) add(w.slice(0, -1));
  return [...out];
}

function rawHit(word) {
  const d = ensureDict();
  if (!d) return null;   // 词库未就绪
  if (d.dict[word]) {
    const hit = { lemma: word, entry: d.dict[word], src: 'core' };
    if (d.ox[word]) hit.ox = d.ox[word];
    return hit;
  }
  if (d.ox[word]) return { lemma: word, entry: d.ox[word], src: 'ox' };
  if (d.ec[word]) return { lemma: word, entry: d.ec[word], src: 'ec' };
  return null;
}

export function lookup(word) {
  if (!core) return null;   // 词库未就绪（后台下载中）：调用方有 fallback（保存原词）
  const w = cleanWord(word);
  if (!w) return null;
  const d = ensureDict();
  const direct = rawHit(w);
  if (direct) return direct;
  const mapped = d.forms[w];
  if (mapped) {
    const hit = rawHit(mapped);
    if (hit) return hit;
  }
  for (const candidate of deriveForms(w)) {
    const hit = rawHit(candidate) || rawHit(d.forms[candidate] || '');
    if (hit) return hit;
  }
  return null;
}

export function lookupPhrase(phrase) {
  if (!core) return null;   // 词库未就绪：调用方有 fallback（保存原词）
  const key = normalizePhrase(phrase);
  if (!key) return null;
  const ph = ensurePhrases();
  const pv = ensurePhraseVerbs();
  if (!ph || !pv) return null;   // 短语分片未加载：由 lookupPhraseAsync 先加载
  if (ph[key]) return { lemma: key, entry: ph[key], src: 'phrase' };
  if (pv[key]) return { lemma: key, entry: pv[key], src: 'phrase' };
  const words = key.split(' ').filter(Boolean);
  if (words.length > 4) return null;
  const forms = words.map((w) => [w, ...deriveForms(w)]);
  let combos = [[]];
  for (const list of forms) {
    const next = [];
    for (const combo of combos) {
      for (const form of list) next.push([...combo, form]);
    }
    combos = next;
    if (combos.length > 80) return null;
  }
  for (const combo of combos) {
    const candidate = combo.join(' ');
    if (candidate === key) continue;
    if (ph[candidate]) return { lemma: candidate, entry: ph[candidate], src: 'phrase' };
    if (pv[candidate]) return { lemma: candidate, entry: pv[candidate], src: 'phrase' };
  }
  return null;
}

/**
 * 按需查词入口：先确保基础文件 + 该词可能命中的分片就绪，再走同步 lookup。
 * UI 查词/长按必须走这个；同步 lookup 只查已加载进内存的部分。
 */
export async function lookupAsync(word) {
  await ensureBase();
  const w = cleanWord(word);
  if (!w) return null;
  const parts = partsForWord(w);
  await Promise.all(parts.map((name) => loadDictPart(name)));
  return lookup(w);
}

/** 按需查短语：懒加载 phrases.js（含 IDB 缓存）后再查。 */
export async function lookupPhraseAsync(phrase) {
  await ensureBase();
  await loadPhrases();
  return lookupPhrase(phrase);
}

function splitExample(raw) {
  const parts = str(raw).split('|');
  return {
    ex: str(parts[0]).trim(),
    exz: parts.slice(1).join('|').trim(),
  };
}

/** 短语词条是带换行的纯文本，尽量拆成音标/词性/英中释义/例句。 */
function parsePhraseText(text) {
  const out = { uk: '', us: '', pos: '', zh: '', en: '', enFull: '', syn: '', ex: '', exz: '', ph: '' };
  const lines = str(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const enLines = [];
  const zhLines = [];
  let inDerivatives = false;
  for (const line of lines) {
    if (/^(派生|derivatives?)$/i.test(line)) {
      inDerivatives = true;
      continue;
    }
    if (inDerivatives) continue;
    if (!out.uk && /^\[[^\]]+\]$/.test(line)) {
      out.uk = line.slice(1, -1).trim();
      continue;
    }
    if (!out.pos && line.length <= 48 && POS_LINE_RE.test(line)) {
      out.pos = line;
      continue;
    }
    if (CJK_RE.test(line)) zhLines.push(line);
    else enLines.push(line);
  }
  out.en = enLines[0] || '';
  out.zh = zhLines[0] || '';
  out.ex = enLines[1] || '';
  out.exz = zhLines[1] || '';
  return out;
}

/** 牛津数组：[英音, 美音, 词性, 空缺, 简明英文释义, 空缺, 空缺, 近义词,
 *            牛津英文释义, 中文释义, 补充, 标记] */
function oxFields(entry) {
  return {
    uk: str(entry[0]),
    us: str(entry[1]),
    pos: str(entry[2]),
    en: str(entry[4]) || str(entry[8]),
    syn: str(entry[7]).split(',').map((s) => s.trim()).filter(Boolean).join(', '),
    enFull: str(entry[8]),
    zh: str(entry[9]),
    extra: str(entry[10]),
  };
}

/**
 * 统一词条结构。核心词库 {p,d,e,ph}；牛津/简明词库是数组；
 * 短语库是纯文本，字段位置与旧版展示代码不同，必须在这里校正。
 */
function normalizeEntry(result) {
  const out = {
    lemma: result?.lemma || '', uk: '', us: '', pos: '', zh: '', en: '',
    enFull: '', syn: '', ex: '', exz: '', ph: '', extra: '', raw: '', oxZh: '',
  };
  const entry = result?.entry;
  if (Array.isArray(entry)) {
    if (result?.src === 'ec') {
      // 简明英汉：[音标, 中文释义]
      out.uk = str(entry[0]);
      out.zh = str(entry[1]);
      const m = out.zh.match(/^([a-z]{1,8}\.)/i);
      if (m) {
        out.pos = m[1];
        out.zh = out.zh.slice(m[1].length).trim();
      }
    } else {
      Object.assign(out, oxFields(entry));
    }
  } else if (entry && typeof entry === 'object') {
    // 核心词库：{p:音标, d:中文, e:'英文例句|中文例句', ph:习语}
    out.uk = str(entry.p || entry.uk);
    out.us = str(entry.us);
    out.pos = str(entry.pos);
    out.zh = str(entry.d || entry.zh);
    out.en = str(entry.en);
    out.enFull = str(entry.enFull);
    const example = splitExample(entry.e || entry.ex);
    out.ex = example.ex;
    out.exz = str(entry.exz) || example.exz;
    out.ph = str(entry.ph);
    // 核心词库没有词性/英文释义时，用同词的牛津条目补全。
    if (Array.isArray(result.ox)) {
      const ox = oxFields(result.ox);
      if (!out.uk) out.uk = ox.uk;
      if (!out.us) out.us = ox.us;
      if (!out.pos) out.pos = ox.pos;
      if (!out.en) out.en = ox.en;
      if (!out.enFull) out.enFull = ox.enFull;
      if (!out.syn) out.syn = ox.syn;
      if (!out.extra) out.extra = ox.extra;
      // 牛津中文释义单独暴露（长按摘要合并展示全部中文义项；详情区仍分区渲染，不改 zh）
      out.oxZh = ox.zh;
    }
  } else if (typeof entry === 'string') {
    Object.assign(out, parsePhraseText(entry));
    out.raw = entry;
  }
  return out;
}

/** 供生词本落库：把任意词条压平成数据库字段。 */
export function entryFields(result, fallbackWord = '') {
  const norm = normalizeEntry(result);
  return {
    lemma: norm.lemma || cleanWord(fallbackWord) || str(fallbackWord),
    uk: norm.uk,
    us: norm.us,
    pos: norm.pos,
    zh: mergedZh(norm),   // 收藏生词落库也保存全部中文义项（核心+牛津去重合并）
    en: norm.en || norm.enFull || '',
    enFull: norm.enFull,
    ex: norm.ex,
    exz: norm.exz,
    ph: norm.ph,
    src: result?.src || '',
    raw: norm.raw,
  };
}

function sourceLabel(src) {
  if (src === 'core') return '离线核心词库';
  if (src === 'ox') return '牛津扩展词库';
  if (src === 'ec') return '简明英汉词库';
  if (src === 'phrase') return '牛津短语库 · 离线';
  return '离线词库';
}

function asSavedSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) {
    return new Set(value.map((item) => (typeof item === 'string' ? item : item?.word)).filter(Boolean));
  }
  return new Set();
}

function hidePopover() {
  if (popover) popover.classList.remove('show', 'dragging', 'arrow-up', 'arrow-right');
  document.body.classList.remove('dict-dragging');
  current = null;
  lastDictShow = null;
}

/** dict.css 不写进 index.html（本批次不改该文件），首次弹窗时按需挂载。 */
function ensureDictCss() {
  if (dictCssLinked) return;
  dictCssLinked = true;
  if (document.querySelector('link[data-dict-css]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('../css/dict.css', import.meta.url).href;
  link.dataset.dictCss = '1';
  document.head.appendChild(link);
}

function isFontControl(el) {
  // study.js 投屏工具条的 A−/A＋ 是 #projMinus/#projPlus，没有 font-ctrl 类；
  // 该文件不在本批次可改范围，豁免选择器在这里补 id 锚点。
  return Boolean(el?.closest?.(
    '.font-ctrl,[data-font-ctrl],.font-size-ctrl,.dict-font-ctrl,#projMinus,#projPlus',
  ));
}

/** 正文点词交给 bindDictLookup 处理，点外关闭时豁免。 */
function isBoundTextTarget(el) {
  if (!el) return false;
  if (el.closest?.('button,a,input,textarea,select,label,summary')) return false;
  for (const root of lookupRoots) {
    if (root && root.isConnected !== false && root.contains(el)) return true;
  }
  return false;
}

/** 选区未折叠时（划词刚结束）不关闭浮窗，避免把刚弹出的卡片点掉。 */
function hasLiveSelection() {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
  const node = sel.anchorNode;
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (!el) return false;
  if (el.closest('input,textarea,button,a,select,label')) return false;
  for (const root of lookupRoots) {
    if (root && root.isConnected !== false && root.contains(el)) return true;
  }
  return false;
}

function ensurePopover() {
  if (popover) return popover;
  ensureDictCss();
  popover = document.createElement('div');
  popover.className = 'dict-popover';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', '查词结果');
  popover.innerHTML = `
    <button type="button" class="dict-close" aria-label="关闭查词">&times;</button>
    <div class="dict-content"></div>
    <div class="dict-foot"></div>
  `;
  popover.querySelector('.dict-close').addEventListener('click', hidePopover);

  // 点外关闭豁免：字号控制（A−/A＋）、未折叠选区、浮窗内部、正文点词。
  document.addEventListener('click', (e) => {
    if (!popover.classList.contains('show')) return;
    if (popover.contains(e.target)) return;
    if (isFontControl(e.target)) return;
    if (hasLiveSelection()) return;
    if (isBoundTextTarget(e.target)) return;
    hidePopover();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hidePopover();
  });
  window.addEventListener('resize', hidePopover);

  // 短语「更多短语 (N)」展开 / 收起（事件委托，内容重渲染后依然有效）。
  popover.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('.cd-ph-more') : null;
    if (!btn) return;
    e.stopPropagation();
    const box = btn.closest('.cd-ph');
    if (!box) return;
    const brief = box.querySelector('.cd-ph-c');
    const full = box.querySelector('.cd-ph-full');
    if (!full) return;
    const open = !full.hidden;
    full.hidden = open;
    if (brief) brief.hidden = open;
  });

  // 拖动：抓手只认词头 .cd-word；拖动期间禁止选中文本；松手后位置粘滞。
  let drag = null;
  let lastPressAt = 0;
  popover.addEventListener('pointerdown', (ev) => {
    const t = ev.target instanceof Element ? ev.target : null;
    if (!t || !t.closest('.cd-word')) return;
    if (t.closest('.dict-star,.dict-close,button,a,summary,input,textarea,select')) return;
    const now = Date.now();
    if (lastPressAt && now - lastPressAt < 380) {
      // 双击词头：清除粘滞，恢复自动定位。
      lastPressAt = 0;
      drag = null;
      manualPos = null;
      popover.classList.remove('dragging');
      document.body.classList.remove('dict-dragging');
      if (lastShow) {
        const t = lastShow.target;
        const alive = !t || !t.nodeType || t.isConnected !== false;
        positionPopover(popover, alive ? t : popover.getBoundingClientRect());
      }
      ev.preventDefault();
      return;
    }
    lastPressAt = now;
    const rect = popover.getBoundingClientRect();
    drag = { id: ev.pointerId, dx: ev.clientX - rect.left, dy: ev.clientY - rect.top };
    popover.classList.add('dragging');
    document.body.classList.add('dict-dragging');
    try { popover.setPointerCapture(ev.pointerId); } catch { /* 忽略 */ }
  });
  popover.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const w = popover.offsetWidth || 340;
    let x = Math.round(ev.clientX - drag.dx);
    let y = Math.round(ev.clientY - drag.dy);
    x = Math.max(4, Math.min(Math.max(4, window.innerWidth - w - 4), x));
    y = Math.max(4, Math.min(Math.max(4, window.innerHeight - 56), y));
    popover.style.left = `${x}px`;
    popover.style.top = `${y}px`;
    manualPos = { x, y };
    popover.classList.remove('arrow-up', 'arrow-right');
    ev.preventDefault();
  });
  const endDrag = (ev) => {
    if (!drag) return;
    if (ev && ev.pointerId !== undefined && ev.pointerId !== drag.id) return;
    drag = null;
    popover.classList.remove('dragging');
    document.body.classList.remove('dict-dragging');
  };
  popover.addEventListener('pointerup', endDrag);
  popover.addEventListener('pointercancel', endDrag);
  popover.addEventListener('lostpointercapture', endDrag);

  document.body.appendChild(popover);
  return popover;
}

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function phonHtml(norm) {
  const parts = [];
  if (norm.uk) parts.push(`<span class="cd-phon"><b>英</b>/${esc(norm.uk)}/</span>`);
  if (norm.us && norm.us !== norm.uk) parts.push(`<span class="cd-phon"><b>美</b>/${esc(norm.us)}/</span>`);
  return parts.join('');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 例句中把目标词 / lemma 及其屈折形式加粗（短语保留空格）。 */
function highlightExample(text, lemma, word) {
  const safe = esc(text);
  const seen = new Set();
  const candidates = [];
  for (const raw of [lemma, word]) {
    const w = String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9' -]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[-' ]+|[-' ]+$/g, '');
    if (!w || !/[a-z]/.test(w) || seen.has(w)) continue;
    seen.add(w);
    candidates.push(w);
  }
  if (!candidates.length) return safe;
  candidates.sort((a, b) => b.length - a.length);
  const pattern = candidates.map((w) => escapeRegExp(w).replace(/ /g, '\\s+')).join('|');
  const re = new RegExp(`\\b(?:${pattern})\\w*`, 'gi');
  return safe.replace(re, (m) => `<b>${m}</b>`);
}

/** 核心词库的 ph 是每行「短语|中文」的纯文本。 */
function phItems(ph) {
  return str(ph).split(/\r?\n/).map((line) => {
    const raw = line.trim();
    if (!raw) return null;
    const cut = raw.indexOf('|');
    const en = (cut >= 0 ? raw.slice(0, cut) : raw).trim();
    const zh = cut >= 0 ? raw.slice(cut + 1).trim() : '';
    return en ? { en, zh } : null;
  }).filter(Boolean);
}

function phraseBlock(ph) {
  const list = phItems(ph);
  if (!list.length) return '';
  const cap = 4;
  const brief = list.slice(0, cap)
    .map((it) => `<b>${esc(it.en)}</b>${it.zh ? ` ${esc(it.zh)}` : ''}`)
    .join('；');
  if (list.length <= cap) {
    return `<div class="cd-ph"><span class="cd-lab">短语</span>${brief}</div>`;
  }
  const full = list
    .map((it) => `<div class="cd-ph-line"><b>${esc(it.en)}</b>${it.zh ? ` ${esc(it.zh)}` : ''}</div>`)
    .join('');
  return `<div class="cd-ph"><span class="cd-lab">短语</span><span class="cd-ph-c">${brief}</span>
    <button type="button" class="cd-ph-more">更多短语 (${list.length}) ▾</button>
    <div class="cd-ph-full" hidden>${full}<button type="button" class="cd-ph-more">收起 ▴</button></div>
  </div>`;
}

/** 合并全部中文义项：核心词库 zh + 牛津中文 oxZh（去重，如 channel=海峡；（电视）频道）。
 *  详情区与摘要共用，保证与原浮窗结构一致、内容更完整。 */
export function mergedZh(norm = {}) {
  const seen = new Set();
  const parts = [];
  [norm.zh, norm.oxZh].forEach((s) => {
    const t = String(s || '').trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      parts.push(t);
    }
  });
  return parts.join('；');
}

function renderBody(norm, { word = '', phrase = false } = {}) {
  const display = norm.lemma || word;
  const query = word && String(word).toLowerCase() !== String(display).toLowerCase()
    ? `<span class="cd-query">原词 ${esc(word)}</span>`
    : '';
  const zhAll = mergedZh(norm);
  return `
    <div class="dict-head">
      <div class="cd-word">
        <span class="cd-w">${esc(display)}</span>
        ${phonHtml(norm)}
        ${query}
      </div>
      <button type="button" class="dict-star" data-word="${esc(display)}" title="收藏到生词本">☆</button>
    </div>
    ${norm.pos ? `<div class="cd-pos">${esc(norm.pos)}</div>` : ''}
    ${zhAll ? `<div class="cd-def">${esc(zhAll)}</div>` : ''}
    ${norm.en ? `<div class="cd-en"><span class="cd-lab">EN</span>${esc(norm.en)}</div>` : ''}
    ${norm.ex ? `<div class="cd-ex"><span class="cd-lab">例</span>${highlightExample(norm.ex, norm.lemma, display)}</div>` : ''}
    ${norm.exz ? `<div class="cd-exz">${esc(norm.exz)}</div>` : ''}
    ${norm.syn ? `<div class="cd-syn"><span class="cd-lab">近义</span>${esc(norm.syn)}</div>` : ''}
    ${norm.extra ? `<div class="cd-extra">${esc(norm.extra)}</div>` : ''}
    ${norm.enFull && norm.enFull !== norm.en
      ? `<details class="cd-more"><summary>牛津原文释义</summary><p>${esc(norm.enFull)}</p></details>`
      : ''}
    ${norm.ph ? phraseBlock(norm.ph) : ''}
    ${phrase && norm.raw
      ? `<details class="cd-more"><summary>完整释义</summary><pre>${esc(norm.raw)}</pre></details>`
      : ''}
  `;
}

function renderNotFound(word) {
  return `
    <div class="dict-head">
      <div class="cd-word"><span class="cd-w">${esc(word)}</span></div>
    </div>
    <div class="dict-notfound">词库中未收录，可换个拼写，或划选更完整的短语再试。</div>
  `;
}

function renderLoadError(word, err) {
  return `
    <div class="dict-head">
      <div class="cd-word"><span class="cd-w">${esc(word)}</span></div>
    </div>
    <div class="dict-notfound">离线词库加载失败：${esc(err?.message || err)}</div>
  `;
}

/** 词库仍在后台下载时占位：就绪后由正常查词浮窗覆盖同一位置。 */
function renderLoading(word) {
  return `
    <div class="dict-head">
      <div class="cd-word"><span class="cd-w">${esc(word)}</span></div>
    </div>
    <div class="dict-notfound">词典加载中…（首次使用需下载数据包）</div>
  `;
}

function contextFromNode(node) {
  let el = node?.nodeType === 1 ? node : node?.parentElement;
  while (el && !el.classList?.contains('sent') && !el.classList?.contains('para')) el = el.parentElement;
  if (!el) return null;
  const paragraphIdx = Number(el.dataset.idx);
  const sentenceId = Number(el.dataset.sid);
  return {
    paragraphIdx: Number.isInteger(paragraphIdx) ? paragraphIdx : null,
    sentenceId: Number.isInteger(sentenceId) ? sentenceId : null,
    episodeId: el.dataset.episode || null,
  };
}

function contextFromTarget(target) {
  if (!target) return null;
  if (target.nodeType) return contextFromNode(target);
  return null;
}

function positionPopover(pop, target) {
  const rect = target && typeof target.getBoundingClientRect === 'function'
    ? target.getBoundingClientRect()
    : target;
  if (!rect) return;
  const margin = 8;
  const gap = 10;
  pop.style.left = '0px';
  pop.style.top = '0px';
  pop.classList.remove('arrow-up', 'arrow-right');
  const width = pop.offsetWidth || 340;
  const height = pop.offsetHeight || 180;

  // 拖动过就沿用粘滞位置（双击词头清除 manualPos 后回到自动定位）。
  if (manualPos) {
    const mx = Math.max(4, Math.min(Math.max(4, window.innerWidth - width - 4), manualPos.x));
    const my = Math.max(4, Math.min(Math.max(4, window.innerHeight - 56), manualPos.y));
    pop.style.left = `${Math.round(mx)}px`;
    pop.style.top = `${Math.round(my)}px`;
    return;
  }

  const idealX = rect.left + (rect.width || 0) / 2 - width / 2;
  let x = idealX;
  let y = rect.bottom + gap;
  const flipped = y + height > window.innerHeight - margin && rect.top - height - gap >= margin;
  if (flipped) y = rect.top - height - gap;
  x = Math.max(margin, Math.min(window.innerWidth - width - margin, x));
  y = Math.max(margin, Math.min(window.innerHeight - height - margin, y));
  if (flipped) pop.classList.add('arrow-up');
  if (flipped && Math.abs(x - idealX) > 1) pop.classList.add('arrow-right');
  pop.style.left = `${Math.round(x)}px`;
  pop.style.top = `${Math.round(y)}px`;
}

export function showPopover(target, word, result, { savedWords = new Set(), context = null, error = null, loading = false } = {}) {
  const pop = ensurePopover();
  const content = pop.querySelector('.dict-content');
  const foot = pop.querySelector('.dict-foot');
  const displayWord = String(word || '').replace(/\s+/g, ' ').trim();
  const norm = normalizeEntry(result);
  if (!norm.lemma) norm.lemma = cleanWord(displayWord) || displayWord;
  const saved = asSavedSet(savedWords);

  if (error) {
    content.innerHTML = renderLoadError(displayWord, error);
    foot.textContent = '离线词库未就绪';
  } else if (loading) {
    content.innerHTML = renderLoading(displayWord);
    foot.textContent = '词典数据下载中';
  } else if (result) {
    content.innerHTML = renderBody(norm, { word: displayWord, phrase: result.src === 'phrase' });
    foot.textContent = sourceLabel(result.src);
  } else {
    content.innerHTML = renderNotFound(displayWord);
    foot.textContent = '离线词库 · 未收录';
  }

  const star = content.querySelector('.dict-star');
  if (star) {
    const starWord = star.dataset.word || '';
    const isSaved = saved.has(starWord)
      || saved.has(starWord.toLowerCase())
      || saved.has(displayWord);
    star.textContent = isSaved ? '★' : '☆';
    star.classList.toggle('on', isSaved);
  }

  current = {
    word: norm.lemma || cleanWord(displayWord) || displayWord,
    result: result || null,
    context: context || contextFromTarget(target) || null,
  };
  lastShow = { target, word: displayWord, result: result || null };
  const head = content.querySelector('.cd-word');
  if (head) head.title = '按住标题可拖动浮窗 · 双击标题恢复自动定位';
  positionPopover(pop, target);
  pop.classList.add('show');
}

export function currentPopoverWord() {
  return current?.word || '';
}

/** 最近一次查词所在句子的定位信息，供生词本落库。 */
export function currentLookupContext() {
  return current?.context || null;
}

function extractWord(node, offset) {
  const text = node.nodeValue || '';
  if (!text) return null;
  let start = Math.min(Math.max(0, offset), text.length);
  let end = start;
  while (start > 0 && /[a-zA-Z'-]/.test(text[start - 1])) start -= 1;
  while (end < text.length && /[a-zA-Z'-]/.test(text[end])) end += 1;
  const word = text.slice(start, end);
  if (word.length < 2 || word.length > 50) return null;
  if (!/[a-zA-Z]/.test(word)) return null;
  return { word, node, start, end };
}

const HIT_TOLERANCE = 2;   // 点击坐标相对真实字形矩形的容差（px）

/** 点击坐标是否落在单词的真实字形矩形内（含 HIT_TOLERANCE 容差）。 */
function hitWordRects(range, x, y) {
  let rects;
  try { rects = range.getClientRects(); } catch { return false; }
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
    if (x >= rect.left - HIT_TOLERANCE && x <= rect.right + HIT_TOLERANCE
        && y >= rect.top - HIT_TOLERANCE && y <= rect.bottom + HIT_TOLERANCE) {
      return true;
    }
  }
  return false;
}

function getWordAtPoint(event) {
  const x = event.clientX;
  const y = event.clientY;
  let info = null;
  if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(x, y);
    if (range && range.startContainer.nodeType === 3) {
      info = extractWord(range.startContainer, range.startOffset);
    }
  }
  if (!info && document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos && pos.offsetNode.nodeType === 3) {
      info = extractWord(pos.offsetNode, pos.offset);
    }
  }
  if (!info) return null;
  // 严格命中：caret 吸附会把词间空格/行尾/周边空白带到最近词，
  // 用单词自身的字形矩形复核，点空白处一律不算查词（交还行点读）。
  const hitRange = document.createRange();
  hitRange.setStart(info.node, info.start);
  hitRange.setEnd(info.node, info.end);
  if (!hitWordRects(hitRange, x, y)) return null;
  return info;
}

function selectionRect(selection) {
  if (!selection.rangeCount) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (rect.width || rect.height) return rect;
  const node = selection.anchorNode;
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return el?.getBoundingClientRect?.() || null;
}

export function bindDictLookup(root, options = {}) {
  if (!root) return () => {};
  let suppressClickUntil = 0;
  const getSavedWords = () => {
    const value = options.getSavedWords?.() ?? options.savedWords;
    return asSavedSet(value);
  };

  const openLookup = async (target, text, context) => {
    const display = String(text || '').replace(/\s+/g, ' ').trim();
    if (!display) return;
    const isPhrase = /\s/.test(display);
    // 点词/划选入口等待按需分片就绪；等待超过 800ms 先给「词典加载中」反馈，
    // 就绪后被下方正常浮窗覆盖。已就绪的回忆命中不闪加载态。
    let loadingShown = false;
    const ready = isPhrase ? isPhraseReady() : isWordReady(display);
    const loadingTimer = ready ? null : setTimeout(() => {
      loadingShown = true;
      showPopover(target, display, null, { savedWords: getSavedWords(), context, loading: true });
    }, 800);
    let result = null;
    let error = null;
    try {
      result = isPhrase ? await lookupPhraseAsync(display) : await lookupAsync(display);
    } catch (err) {
      console.error('查词失败', err);
      error = err;
    }
    if (loadingTimer) clearTimeout(loadingTimer);
    // 等待期间用户已把浮窗关掉（Esc/点外/换页），就绪后不再强行弹出。
    if (loadingShown && popover && !popover.classList.contains('show')) return;
    showPopover(target, display, result, { savedWords: getSavedWords(), context, error });
  };

  const markLookupClick = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    if (Date.now() < suppressClickUntil) return;
    const el = event.target instanceof Element ? event.target : null;
    if (el?.closest('button,a,input,textarea,select,label,summary')) return;
    const info = getWordAtPoint(event);
    if (!info) return;
    const word = cleanWord(info.word);
    if (word.length < 2) return;
    event.__dictLookup = true;
  };

  const clickHandler = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    if (Date.now() < suppressClickUntil) return;
    const el = event.target instanceof Element ? event.target : null;
    if (el?.closest('button,a,input,textarea,select,label,summary')) return;
    const info = getWordAtPoint(event);
    if (!info) return;
    const word = cleanWord(info.word);
    if (word.length < 2) return;
    event.__dictLookup = true;
    // 同一个词次再点一次 = 收起（点同一词的不同字母也算同一词次）。
    const same = lastDictShow
      && lastDictShow.node === info.node
      && lastDictShow.start === info.start
      && lastDictShow.end === info.end
      && lastDictShow.node.isConnected !== false;
    if (same && popover?.classList.contains('show')) {
      hidePopover();
      return;
    }
    const context = contextFromNode(info.node) || contextFromNode(el);
    openLookup(el || event.target, info.word, context);
    lastDictShow = { node: info.node, start: info.start, end: info.end, word };
  };

  const mouseupHandler = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const el = event.target instanceof Element ? event.target : null;
    if (el?.closest('.dict-popover')) return;   // 浮窗内松手（含关闭钮）不触发划词
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const raw = String(selection).replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 80) return;
    const text = raw
      .replace(/[^A-Za-z' -]+/g, ' ')
      .replace(/^[\s'-]+|[\s'-]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text || !/[A-Za-z]{2}/.test(text)) return;
    if (text.split(' ').filter(Boolean).length > 6) return;
    // 同一选区不重复弹窗（浮窗已展示时）。
    if (popover?.classList.contains('show') && text === lastSelectionText) return;
    lastSelectionText = text;
    const rect = selectionRect(selection);
    if (!rect) return;
    const context = contextFromNode(selection.anchorNode) || contextFromNode(selection.focusNode);
    suppressClickUntil = Date.now() + 450;
    lastDictShow = null;      // 划词卡片与“同词收起”互不干扰
    openLookup(rect, text, context);
  };

  // 划选短语后浏览器还会补发一次 click；拦掉它，避免浮窗被单词查询覆盖，
  // 也避免 study.js 的句子点击把播放位置带走。
  const suppressClick = (event) => {
    if (Date.now() >= suppressClickUntil) return;
    event.stopPropagation();
    event.preventDefault();
  };

  lookupRoots.add(root);
  root.addEventListener('click', suppressClick, true);
  root.addEventListener('click', markLookupClick, true);
  root.addEventListener('click', clickHandler);
  root.addEventListener('mouseup', mouseupHandler);
  return () => {
    lookupRoots.delete(root);
    root.removeEventListener('click', suppressClick, true);
    root.removeEventListener('click', markLookupClick, true);
    root.removeEventListener('click', clickHandler);
    root.removeEventListener('mouseup', mouseupHandler);
    hidePopover();
  };
}

// ==================== 训练页长按查词（顶部下拉卡 + 复制/标记气泡） ====================
// 与旧 bindDictLookup 完全隔离：旧浮窗与旧页绑定不改；本段只服务训练页精听步。
// 短点（<500ms / 位移>10px）一律放行给行点读；长按弹出顶部下拉卡与词旁小菜单，
// 并把随后浏览器补发的 click 标记为抑制（listen.js 的行点读委托读一次即清）。

const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_TOL = 10;
const LP_WORD_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

let lpCard = null;
let lpMenu = null;
let lpCurrent = null;        // { word, target, result, norm, saved }
let lpMenuState = null;      // { word, uid, wi } 或 { copyText }
let lpOpts = null;           // 当前生效的 bindLongPressLookup options
let lpToken = 0;             // 异步查词代次：切换/关闭后丢弃过期结果
let lpSuppressUntil = 0;
let lpCssLinked = false;
let lpDocBound = false;

function ensureLongPressCss() {
  if (lpCssLinked) return;
  lpCssLinked = true;
  if (document.querySelector('link[data-dict-longpress-css]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('../css/dict-longpress.css', import.meta.url).href;
  link.dataset.dictLongpressCss = '1';
  document.head.appendChild(link);
}

function lpSavedSet(opts = lpOpts) {
  return asSavedSet(opts?.getSavedWords?.());
}

/** 已收藏判定：原词/小写/词条 lemma 任一命中（与旧浮窗 star 判定一致）。 */
function lpSavedHas(word, norm = null) {
  const set = lpSavedSet();
  const w = String(word || '');
  const lemma = String(norm?.lemma || '');
  return set.has(w)
    || set.has(w.toLowerCase())
    || Boolean(lemma && (set.has(lemma) || set.has(lemma.toLowerCase())));
}

/** 朗读单词（与 views/vocab.js、recite.js 同逻辑）：uk→en-GB，其余 en-US。 */
function lpSpeak(word, accent) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)
    || typeof SpeechSynthesisUtterance !== 'function') {
    toast('当前浏览器不支持语音合成');
    return;
  }
  const u = new SpeechSynthesisUtterance(String(word || ''));
  u.lang = accent === 'uk' ? 'en-GB' : 'en-US';
  u.rate = 0.9;
  const voices = window.speechSynthesis.getVoices();
  const voice = voices.find((v) => v.lang === u.lang) || voices.find((v) => /^en/i.test(v.lang));
  if (voice) u.voice = voice;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

function lpSelectionText() {
  try {
    const sel = window.getSelection?.();
    return String(sel && !sel.isCollapsed ? sel.toString() : '').replace(/\s+/g, ' ').trim();
  } catch { return ''; }
}

async function lpCopy(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  try {
    await navigator.clipboard.writeText(value);
    toast(`已复制：${value}`);
    return true;
  } catch { /* 回退 execCommand */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) toast(`已复制：${value}`);
    else toast('复制失败');
    return ok;
  } catch {
    toast('复制失败');
    return false;
  }
}

/** 「查看详情」里的 .dict-star 初显与收藏态同步（与旧 showPopover 同规则）。 */
function lpSyncStar() {
  const star = lpCard?.querySelector('.dl-lp-details .dict-star');
  if (!star) return;
  const w = star.dataset.word || lpCurrent?.word || '';
  const saved = lpSavedHas(w);
  star.textContent = saved ? '★' : '☆';
  star.classList.toggle('on', saved);
}

function lpUpdateSavedUi() {
  if (!lpCurrent) return;
  const saved = lpSavedHas(lpCurrent.word, lpCurrent.norm);
  lpCurrent.saved = saved;
  const btn = lpCard?.querySelector('[data-role="save"]');
  if (btn) {
    btn.textContent = saved ? '★ 已收藏' : '☆ 收藏';
    btn.classList.toggle('on', saved);
  }
  lpSyncStar();
}

function lpToggleDetails(btn) {
  const details = lpCard?.querySelector('.dl-lp-details');
  if (!details) return;
  const open = details.hidden;
  details.hidden = !open;
  btn.textContent = open ? '收起详情 ▴' : '查看详情 ▾';
  btn.setAttribute('aria-expanded', String(open));
  if (open) lpSyncStar();   // star 状态以当前收藏集为准
}

async function lpToggleSave(btn) {
  if (!lpCurrent || typeof lpOpts?.onToggleSave !== 'function') return;
  const word = lpCurrent.word;
  const result = lpCurrent.result;
  btn.disabled = true;
  try {
    await lpOpts.onToggleSave(word, result);
  } catch (err) {
    console.error('收藏生词失败', err);
    toast(`收藏失败：${err.message || err}`);
  }
  btn.disabled = false;
  lpUpdateSavedUi();
}

function lpOnCardClick(event) {
  // 详情区「更多短语 (N)」展开/收起（与旧浮窗同逻辑，事件委托，重渲染后依然有效）
  if (event.target instanceof Element && event.target.closest('.cd-ph-more')) {
    const btn = event.target.closest('.cd-ph-more');
    const box = btn.closest('.cd-ph');
    const brief = box ? box.querySelector('.cd-ph-c') : null;
    const full = box ? box.querySelector('.cd-ph-full') : null;
    if (full) {
      const open = !full.hidden;
      full.hidden = open;
      if (brief) brief.hidden = open;
    }
    return;
  }
  // 旧浮窗 star 由 listen.js 的 document 委托处理；点后稍候回同步摘要收藏态。
  if (event.target instanceof Element && event.target.closest('.dict-star')) {
    setTimeout(() => { if (lpCurrent) lpUpdateSavedUi(); }, 0);
    return;
  }
  const btn = event.target instanceof Element ? event.target.closest('[data-role]') : null;
  if (!btn || !lpCard || !lpCard.contains(btn)) return;
  const role = btn.dataset.role;
  if (role === 'close') { hideLongPressUi(); return; }
  if (role === 'speak') { lpSpeak(lpCurrent?.word || '', btn.dataset.accent); return; }
  if (role === 'save') { lpToggleSave(btn); return; }
  if (role === 'details') { lpToggleDetails(btn); return; }
  // 旧浮窗 star 由 listen.js 的 document 委托处理；点后稍候回同步摘要收藏态。
  if (btn.closest('.dict-star')) {
    setTimeout(() => { if (lpCurrent) lpUpdateSavedUi(); }, 0);
  }
}

function lpOnMenuClick(event) {
  const btn = event.target instanceof Element ? event.target.closest('[data-act]') : null;
  if (!btn || !lpMenuState) return;
  const act = btn.dataset.act;
  if (act === 'copy') {
    lpCopy(lpMenuState.copyText || lpMenuState.word);
    hideLongPressMenu();
    return;
  }
  if (act === 'mark') {
    const { uid, wi, word } = lpMenuState;
    if (typeof lpOpts?.toggleMark !== 'function') return;
    const next = lpOpts.toggleMark({ uid, wi, word });
    toast(next ? '已标记（黄色高亮）' : '已取消标记');
    hideLongPressMenu();
  }
}

function lpOnDocClick(event) {
  if (!lpCard) return;
  if (Date.now() < lpSuppressUntil) return;   // 长按自身补发的 click：不当作点外关闭
  if (lpCard.contains(event.target) || lpMenu?.contains(event.target)) return;
  hideLongPressUi();
}

function lpOnDocKey(event) {
  if (event.key === 'Escape') hideLongPressUi();
}

function lpOnScroll() {
  if (lpMenu?.classList.contains('show')) hideLongPressMenu();
}

function ensureLongPressUi() {
  if (lpCard) return;
  ensureLongPressCss();
  lpCard = document.createElement('div');
  lpCard.className = 'dl-lp-card';
  lpCard.setAttribute('role', 'dialog');
  lpCard.setAttribute('aria-label', '长按查词');
  lpMenu = document.createElement('div');
  lpMenu.className = 'dl-lp-menu';
  lpMenu.setAttribute('role', 'menu');
  document.body.append(lpCard, lpMenu);
  lpCard.addEventListener('click', lpOnCardClick);
  lpMenu.addEventListener('click', lpOnMenuClick);
  if (!lpDocBound) {
    lpDocBound = true;
    document.addEventListener('click', lpOnDocClick, true);
    document.addEventListener('keydown', lpOnDocKey);
    window.addEventListener('scroll', lpOnScroll, true);
  }
}

export function hideLongPressMenu() {
  if (lpMenu) lpMenu.classList.remove('show');
  lpMenuState = null;
}

/** 只收卡片（取不到词但仍有选区复制菜单时用），不动菜单。 */
function hideLongPressCardOnly() {
  lpToken += 1;
  lpCard?.classList.remove('show');
  lpCurrent = null;
}

export function hideLongPressUi() {
  hideLongPressCardOnly();
  hideLongPressMenu();
}

/** 显示词旁小菜单（复制 / 标记）。无词且无选区时自动隐藏。 */
function showLongPressMenu(x, y, state) {
  if (!lpMenu) return;
  const html = longPressMenuHtml(state);
  lpMenu.innerHTML = html;
  if (!html.trim()) { lpMenu.classList.remove('show'); return; }
  lpMenu.classList.add('show');
  const w = lpMenu.offsetWidth || 0;
  const h = lpMenu.offsetHeight || 0;
  const margin = 8;
  let left = x - w / 2;
  left = Math.max(margin, Math.min(window.innerWidth - w - margin, left));
  let top = y - h - 10;
  if (top < margin) top = Math.min(window.innerHeight - h - margin, y + 18);
  lpMenu.style.left = `${Math.round(left)}px`;
  lpMenu.style.top = `${Math.round(top)}px`;
}

/** 词序号回退：无 follow-word 时按行内文本节点顺序数词。 */
function lpWordIndexInRow(rowEl, node, offset) {
  if (!rowEl || !node) return -1;
  const parent = node.nodeType === 1 ? node : node.parentElement;
  const wf = parent?.closest?.('.follow-word');
  if (wf && wf.dataset.wi != null) return Number(wf.dataset.wi);
  const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
  let wi = 0;
  let n = walker.nextNode();
  while (n) {
    if (n === node) {
      const pre = String(n.nodeValue || '').slice(0, Math.max(0, Number(offset) || 0));
      LP_WORD_RE.lastIndex = 0;
      while (LP_WORD_RE.exec(pre)) wi += 1;
      return wi;
    }
    const text = String(n.nodeValue || '');
    LP_WORD_RE.lastIndex = 0;
    while (LP_WORD_RE.exec(text)) wi += 1;
    n = walker.nextNode();
  }
  return -1;
}

/** 长按点取词：优先 follow-word / vocab-mark 命中的词，再退回旧 caret 严格命中。 */
function lpWordInfoAt(x, y, root) {
  let el = null;
  try {
    const hit = document.elementFromPoint?.(x, y);
    if (hit instanceof Element) {
      const wordEl = hit.closest('.follow-word, .vocab-mark');
      if (wordEl && root.contains(wordEl)) el = wordEl;
    }
  } catch { /* ignore */ }
  if (el) {
    const word = String(el.textContent || '').trim();
    if (word) {
      const row = el.closest('.tr-row');
      let wi = el.dataset.wi != null ? Number(el.dataset.wi) : -1;
      if (!Number.isInteger(wi) || wi < 0) {
        const node = el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild : null;
        wi = node ? lpWordIndexInRow(row, node, 0) : -1;
      }
      return { word, el, row, wi };
    }
  }
  const caret = getWordAtPoint({ clientX: x, clientY: y });
  if (!caret) return null;
  const node = caret.node;
  const parent = node?.nodeType === 1 ? node : node?.parentElement;
  const row = parent?.closest?.('.tr-row') || null;
  return { word: caret.word, el: parent, row, wi: lpWordIndexInRow(row, node, caret.start) };
}

/** 顶部下拉卡：先出摘要 +「查看详情」折叠（内容与旧浮窗一致），词库就绪后补全。 */
async function openLongPressCard(word, target, opts) {
  ensureLongPressUi();
  const token = ++lpToken;
  lpOpts = opts;
  lpCurrent = {
    word,
    target,
    result: null,
    norm: { lemma: cleanWord(word) || word },
    saved: lpSavedHas(word),
  };
  lpCard.innerHTML = longPressCardHtml({
    word,
    norm: lpCurrent.norm,
    saved: lpCurrent.saved,
    loading: true,
    detailsHtml: renderLoading(word),
    footText: '词典数据下载中',
  });
  lpCard.classList.add('show');
  lpSyncStar();

  let result = null;
  let error = null;
  try {
    result = await lookupAsync(word);
  } catch (err) {
    console.error('查词失败', err);
    error = err;
  }
  if (token !== lpToken) return;   // 已关闭/已切换目标词
  const norm = normalizeEntry(result);
  if (!norm.lemma) norm.lemma = cleanWord(word) || word;
  lpCurrent = { word, target, result, norm, saved: lpSavedHas(word, norm) };
  const head = { word, norm, saved: lpCurrent.saved };
  if (error) {
    lpCard.innerHTML = longPressCardHtml({
      ...head,
      error: error.message || String(error),
      detailsHtml: renderLoadError(word, error),
      footText: '离线词库未就绪',
    });
  } else if (result) {
    lpCard.innerHTML = longPressCardHtml({
      ...head,
      detailsHtml: renderBody(norm, { word, phrase: result.src === 'phrase' }),
      footText: sourceLabel(result.src),
    });
  } else {
    lpCard.innerHTML = longPressCardHtml({
      ...head,
      notFound: true,
      detailsHtml: renderNotFound(word),
      footText: '离线词库 · 未收录',
    });
  }
  lpCard.classList.add('show');
  lpSyncStar();
  opts.onLookup?.({ word, result, target });
}

/**
 * 训练页长按查词绑定。短点放行；长按 500ms（位移 <10px）弹顶部下拉卡 + 复制/标记气泡。
 * options:
 *   getSavedWords()           → Set，收藏按钮/star 初显
 *   onToggleSave(word, result) → Promise（复用 listen.js 现有收藏/取消逻辑）
 *   isMarked({uid, wi, word})  → boolean
 *   toggleMark({uid, wi, word})→ boolean（新标记态）
 *   onLookup({word, result, target}) 查词结果回调（listen.js 记录原句上下文）
 * 返回 cleanup；旧 bindDictLookup 不受影响。
 */
export function bindLongPressLookup(root, options = {}) {
  if (!root) return () => {};
  let press = null;

  const onDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button,a,input,textarea,select,label,summary')) {
      press = null;
      return;
    }
    press = { x: event.clientX, y: event.clientY, t: Date.now() };
  };

  const onMove = (event) => {
    if (!press) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_MOVE_TOL) press = null;
  };

  const onUp = (event) => {
    const p = press;
    press = null;
    if (!p) return;
    if (Date.now() - p.t < LONG_PRESS_MS) return;   // 短点：放行行点读
    if (Math.hypot(event.clientX - p.x, event.clientY - p.y) > LONG_PRESS_MOVE_TOL) return;

    lpSuppressUntil = Date.now() + 500;   // 随后补发的 click 不触发行点读
    ensureLongPressUi();
    const info = lpWordInfoAt(p.x, p.y, root);
    const word = info?.word ? String(info.word).trim() : '';
    const uid = info?.row?.dataset.uid || '';
    const wi = Number.isInteger(info?.wi) ? info.wi : -1;
    const hasWord = Boolean(word);
    const marked = hasWord && Boolean(uid) && wi >= 0
      && Boolean(options.isMarked?.({ uid, wi, word }));
    const selection = hasWord ? '' : lpSelectionText();
    lpMenuState = hasWord
      ? { word, uid, wi }
      : (selection ? { copyText: selection } : null);
    showLongPressMenu(p.x, p.y, { hasWord, marked, hasSelection: Boolean(selection) });
    if (hasWord) openLongPressCard(word, info.el, options);
    else hideLongPressCardOnly();
    options.onLongPress?.({ word, uid, wi, x: p.x, y: p.y });
  };

  const onCancel = () => { press = null; };
  const preventContext = (event) => event.preventDefault();

  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onCancel);
  root.addEventListener('contextmenu', preventContext);
  return () => {
    press = null;
    root.removeEventListener('pointerdown', onDown);
    root.removeEventListener('pointermove', onMove);
    root.removeEventListener('pointerup', onUp);
    root.removeEventListener('pointercancel', onCancel);
    root.removeEventListener('contextmenu', preventContext);
    if (lpOpts === options) {
      lpOpts = null;
      hideLongPressUi();
    }
  };
}

/** 读一次「长按刚触发」标志：true 表示本次 click 应被吞掉（行点读委托检查）。 */
export function consumeLongPressClick() {
  if (Date.now() >= lpSuppressUntil) return false;
  lpSuppressUntil = 0;
  return true;
}

export function hideDictPopover() {
  hidePopover();
}
