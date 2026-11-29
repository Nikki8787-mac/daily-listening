// 云端生词本：按文章分组，增删走 Supabase。
// 本地缓存仅用于云不可达时的兜底显示。

import { listVocab, addVocab, removeVocab, SUPABASE_SQL, getVocabCloudState } from './cloud.js';
import { entryFields, lookup, lookupPhrase, currentLookupContext } from './dict.js';
import { esc, toast, toastErr } from './util.js';

let modal = null;
let currentEpisode = null;
let currentRows = [];
let savedWords = new Set();
let loading = false;

function ensureModal() {
  if (modal) return modal;
  modal = document.createElement('div');
  modal.className = 'vocab-overlay';
  modal.innerHTML = `
    <div class="vocab-modal">
      <div class="vocab-modal-head">
        <h3>生词本</h3>
        <button class="vocab-close" aria-label="关闭生词本">&times;</button>
      </div>
      <div class="vocab-meta small muted"></div>
      <div class="vocab-status small" hidden></div>
      <div class="vocab-list"></div>
      <details class="vocab-sql">
        <summary>云端表初始化 SQL</summary>
        <pre></pre>
      </details>
    </div>
  `;
  modal.querySelector('.vocab-close').addEventListener('click', closeVocabModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeVocabModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.classList.contains('show')) closeVocabModal();
  });
  modal.querySelector('.vocab-sql pre').textContent = SUPABASE_SQL;
  document.body.appendChild(modal);
  return modal;
}

/** 例句入库规范：首字母大写、结尾句号，避免生词本里出现小写碎片。 */
export function vocabFixEx(text) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^([^A-Za-z]*)([a-z])/, (m, pre, ch) => pre + ch.toUpperCase());
  if (!/[.!?…。！？]["'”’)\]]*$/.test(s)) s += '.';
  return s;
}

function srcLabel(src) {
  if (src === 'core') return '核心词库';
  if (src === 'ox') return '牛津';
  if (src === 'ec') return '简明英汉';
  if (src === 'phrase') return '短语';
  return src || '';
}

function renderItem(row) {
  const phon = [
    row.uk ? `英/${esc(row.uk)}/` : '',
    row.us && row.us !== row.uk ? `美/${esc(row.us)}/` : '',
  ].filter(Boolean).join(' ');
  const posBadge = row.pos ? `<span class="badge badge-yellow">${esc(row.pos)}</span>` : '';
  const srcBadge = row.src ? `<span class="vocab-src">${esc(srcLabel(row.src))}</span>` : '';
  const loc = [];
  if (Number.isInteger(row.paragraph_idx)) loc.push(`第 ${row.paragraph_idx + 1} 段`);
  if (Number.isInteger(row.sentence_id)) loc.push(`句 ${row.sentence_id}`);
  const foot = loc.join(' · ') || row.episode_title || '';
  return `
    <div class="vocab-item" data-episode="${esc(row.episode_id || '')}" data-word="${esc(row.word || '')}">
      <div class="vocab-word">
        <b>${esc(row.word)}</b>
        ${phon ? `<span class="vocab-phon muted">${phon}</span>` : ''}
        ${posBadge}
        ${srcBadge}
      </div>
      ${row.zh ? `<div class="vocab-zh">${esc(row.zh)}</div>` : ''}
      ${row.en ? `<div class="vocab-en">${esc(row.en)}</div>` : ''}
      ${row.ex ? `<div class="vocab-ex">${esc(row.ex)}${row.exz ? `<span class="vocab-exz"> ${esc(row.exz)}</span>` : ''}</div>` : ''}
      <div class="vocab-foot row-between">
        <span class="small muted">${esc(foot)}</span>
        <button class="btn btn-sm btn-danger vocab-del">删除</button>
      </div>
    </div>
  `;
}

function groupsOf(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.episode_id || currentEpisode?.id || '';
    if (!groups.has(key)) {
      groups.set(key, {
        title: row.episode_title || (key === currentEpisode?.id ? currentEpisode?.title : '') || '未命名文章',
        rows: [],
      });
    }
    groups.get(key).rows.push(row);
  }
  return [...groups.values()];
}

function renderRows() {
  const modalEl = ensureModal();
  const list = modalEl.querySelector('.vocab-list');
  const meta = modalEl.querySelector('.vocab-meta');
  const statusEl = modalEl.querySelector('.vocab-status');
  const title = currentEpisode?.title || '';

  if (loading) {
    meta.textContent = `${title ? `${title} · ` : ''}正在同步云端…`;
    statusEl.hidden = true;
    list.innerHTML = '<p class="empty small">正在同步云端生词本…</p>';
    return;
  }

  const groups = groupsOf(currentRows);
  meta.textContent = currentEpisode
    ? `${title || '当前文章'} · ${currentRows.length} 词`
    : `${currentRows.length} 词`;

  const state = getVocabCloudState();
  if (state.fallback) {
    statusEl.hidden = false;
    statusEl.classList.add('warn');
    statusEl.textContent = state.code === 'table_missing'
      ? '云端表 vocab_book 尚未创建：请到 Supabase SQL Editor 执行 docs/supabase_vocab_book.sql。当前显示本地缓存。'
      : `云端不可达，当前显示本地缓存${state.error ? `（${state.error}）` : ''}`;
  } else {
    statusEl.hidden = true;
    statusEl.classList.remove('warn');
    statusEl.textContent = '';
  }

  if (!currentRows.length) {
    list.innerHTML = `<p class="empty small">${esc(title || '当前文章')}暂无生词。点英文单词查词后，再点 ☆ 收藏；划选短语也可收藏。</p>`;
    return;
  }

  list.innerHTML = groups.map((group) => `
    <section class="vocab-group">
      <h4 class="vocab-group-head">
        <span>${esc(group.title)}</span>
        <span class="small muted">${group.rows.length} 词</span>
      </h4>
      ${group.rows.map(renderItem).join('')}
    </section>
  `).join('');

  list.querySelectorAll('.vocab-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('.vocab-item');
      const episodeId = item.dataset.episode;
      const word = item.dataset.word;
      if (!episodeId || !word) return;
      btn.disabled = true;
      try {
        await removeVocab(episodeId, word);
        currentRows = currentRows.filter(
          (row) => !(String(row.episode_id) === String(episodeId) && row.word === word),
        );
        if (String(currentEpisode?.id) === String(episodeId)) savedWords.delete(word);
        renderRows();
        toast(`已删除生词：${word}`);
      } catch (err) {
        btn.disabled = false;
        toastErr(err);
      }
    });
  });
}

export function savedWordsFor(episodeId) {
  if (!currentEpisode || String(currentEpisode.id) !== String(episodeId)) return new Set();
  return savedWords;
}

export function openVocabModal(episode) {
  if (episode) currentEpisode = episode;
  const modalEl = ensureModal();
  modalEl.classList.add('show');
  if (!currentEpisode) {
    loading = false;
    currentRows = [];
    renderRows();
    return;
  }
  const targetId = currentEpisode.id;
  loading = true;
  renderRows();
  listVocab(targetId).then((rows) => {
    if (String(currentEpisode?.id) !== String(targetId)) return;
    currentRows = Array.isArray(rows) ? rows : [];
    savedWords = new Set(currentRows.map((row) => row.word));
    loading = false;
    renderRows();
  }).catch((err) => {
    if (String(currentEpisode?.id) !== String(targetId)) return;
    loading = false;
    toastErr(err);
    renderRows();
  });
}

export function closeVocabModal() {
  if (modal) modal.classList.remove('show');
}

/**
 * 收藏生词。context = { t0, t1, en }（全部可选）：
 * t0/t1 = 原句起止毫秒（int），en = 原句英文，落库为 t0/t1/context_en 三列，
 * 缺省 null（无时间轴篇目取不到时间就不传 context，按钮收藏仍工作）。
 */
export async function saveVocab({ episode, word, result, paragraphIdx = null, sentenceId = null, context = null }) {
  if (!episode || !episode.id) throw new Error('缺少文章信息，无法收藏生词');
  const clean = String(word || '').trim();
  if (!clean) throw new Error('缺少单词');

  let resolved = result;
  if (!resolved || !resolved.entry) {
    try { resolved = lookupPhrase(clean) || lookup(clean) || resolved; } catch { /* 词库不可用时仍保存原词 */ }
  }
  const fields = entryFields(resolved, clean);
  const ctx = currentLookupContext();
  const pIdx = Number.isInteger(paragraphIdx)
    ? paragraphIdx
    : (Number.isInteger(ctx?.paragraphIdx) ? ctx.paragraphIdx : null);
  const sId = Number.isInteger(sentenceId)
    ? sentenceId
    : (Number.isInteger(ctx?.sentenceId) ? ctx.sentenceId : null);

  const srcCtx = context && typeof context === 'object' ? context : {};
  // null/undefined 显式排除（Number(null)===0 会误判有效）
  const toMs = (v) => {
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
  };
  const contextEn = String(srcCtx.en ?? '').trim();
  const row = {
    episode_id: String(episode.id),
    episode_title: episode.title || '',
    paragraph_idx: pIdx,
    sentence_id: sId,
    word: clean,
    lemma: fields.lemma || clean,
    uk: fields.uk || '',
    us: fields.us || '',
    pos: fields.pos || '',
    zh: fields.zh || '',
    en: fields.en || '',
    ex: vocabFixEx(fields.ex),
    exz: fields.exz || '',
    ph: fields.ph || '',
    src: fields.src || '',
    t0: toMs(srcCtx.t0),
    t1: toMs(srcCtx.t1),
    context_en: contextEn || null,
  };

  const saved = await addVocab(row);
  const savedRow = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : row;

  if (currentEpisode && String(currentEpisode.id) !== String(episode.id)) {
    currentRows = [];
    savedWords = new Set();
  }
  currentEpisode = episode;
  const dup = (r) => String(r.episode_id) === String(row.episode_id) && r.word === row.word;
  currentRows = [savedRow, ...currentRows.filter((r) => !dup(r))];
  savedWords.add(clean);
  if (fields.lemma) savedWords.add(fields.lemma);
  if (modal?.classList.contains('show')) {
    loading = false;
    renderRows();
  }
  return savedRow;
}

export async function deleteVocab(episodeId, word) {
  await removeVocab(episodeId, word);
  const eid = String(episodeId);
  if (String(currentEpisode?.id) === eid) {
    currentRows = currentRows.filter(
      (row) => !(String(row.episode_id) === eid && row.word === word),
    );
    savedWords.delete(word);
  }
  if (modal?.classList.contains('show')) renderRows();
}

export function syncSavedWords(rows, episode) {
  currentRows = Array.isArray(rows) ? rows : [];
  if (episode) currentEpisode = episode;
  savedWords = new Set(currentRows.map((row) => row.word));
  if (modal?.classList.contains('show')) {
    loading = false;
    renderRows();
  }
}
