// 离线查词：核心词库 + 短语库，弹出释义浮窗。
// 词库来自参考项目的压缩数据块；只迁移查询与展示所需部分。
// 11MB 词库数据走动态 import 后台预热：dict.js 装载即开始下载但不阻塞任何页面；
// 下载完成前同步查询（lookup/lookupPhrase）返回 null，点词/划选路径会等待就绪。
// 浮窗支持：点词/划选短语、音标、词性、中英释义、例句、收藏、点外部关闭；
// 再点同词收起、拖动词头移动并粘滞、双击词头恢复自动定位。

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

// 词典数据（11MB）惰性动态 import：不挂在模块图上，dict.js 被任何页面加载时
// 才开始后台下载，下载完成由下方预热回调 inflate 构建 core/phrases。
let dictData = null;          // dict-data.js 模块命名空间（下载完成后置位）
let dictDataPromise = null;

function loadDictData() {
  if (!dictDataPromise) {
    dictDataPromise = import('../vendor/dict-data.js')
      .then((mod) => { dictData = mod; return mod; })
      .catch((err) => {
        dictDataPromise = null;   // 下载失败清空缓存，下次点词可重试
        throw err;
      });
  }
  return dictDataPromise;
}

// 模块装载即后台预热：动态 import 不阻塞当前页面渲染，就绪后同步查询直接命中。
loadDictData().then(() => {
  ensureDict();
  ensurePhrases();
  ensurePhraseVerbs();
}).catch(() => { /* 预热失败不阻塞页面；点词路径会捕获并提示加载失败 */ });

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

function ensureDict() {
  if (core) return core;
  if (!dictData) return null;   // 数据仍在后台下载：同步查询按未就绪处理
  const data = JSON.parse(inflate(dictData.DICTDATA));
  core = {
    dict: data.dict || {},
    forms: data.forms || {},
    ox: data.ox || {},
    ec: data.ec || {},
  };
  try { Object.assign(core.dict, JSON.parse(inflate(dictData.DICTFIX))); } catch { /* ignore */ }
  return core;
}

function ensurePhrases() {
  if (phrases) return phrases;
  if (!dictData) return null;   // 数据仍在后台下载：同步查询按未就绪处理
  phrases = JSON.parse(inflate(dictData.OXPHRASEDATA));
  return phrases;
}

function ensurePhraseVerbs() {
  if (phraseVerbs) return phraseVerbs;
  if (!dictData) return null;   // 数据仍在后台下载：同步查询按未就绪处理
  phraseVerbs = JSON.parse(inflate(dictData.OXPHRASEPVDATA));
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
  if (!core) return null;   // 短语库未就绪（后台下载中）：调用方有 fallback（保存原词）
  const key = normalizePhrase(phrase);
  if (!key) return null;
  const ph = ensurePhrases();
  const pv = ensurePhraseVerbs();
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
    enFull: '', syn: '', ex: '', exz: '', ph: '', extra: '', raw: '',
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
    zh: norm.zh,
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

function renderBody(norm, { word = '', phrase = false } = {}) {
  const display = norm.lemma || word;
  const query = word && String(word).toLowerCase() !== String(display).toLowerCase()
    ? `<span class="cd-query">原词 ${esc(word)}</span>`
    : '';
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
    ${norm.zh ? `<div class="cd-def">${esc(norm.zh)}</div>` : ''}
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
    // 点词/划选入口等待词库就绪（已就绪则 loadDictData 立即返回）；
    // 等待超过 800ms 先在浮窗位置给「词典加载中」反馈，就绪后被下方正常浮窗覆盖。
    let loadingShown = false;
    const loadingTimer = core ? null : setTimeout(() => {
      loadingShown = true;
      showPopover(target, display, null, { savedWords: getSavedWords(), context, loading: true });
    }, 800);
    let result = null;
    let error = null;
    try {
      await loadDictData();
      result = isPhrase ? lookupPhrase(display) : lookup(display);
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

export function hideDictPopover() {
  hidePopover();
}
