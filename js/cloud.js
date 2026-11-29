// Supabase 云端生词本：直接走 PostgREST，不引入 SDK。
// 主存储在云端；localStorage 只做离线兜底缓存。
// 注意：publishable/anon key 只能走 REST 读写数据，不能执行 DDL；
// 建表/RLS/策略请把 docs/supabase_vocab_book.sql 贴到 SQL Editor 执行。

// 云配置唯一真源：class-cloud.js 等其余模块从这里 import，勿复制硬编码。
export const SUPABASE_URL = 'https://inmhaghiszmyamhpanxj.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_4Y-J-w92KDo4rSo3BHU5ZQ_8ykzilFd';
const TABLE = 'vocab_book';
const REQUEST_TIMEOUT = 10000;

const CACHE_PREFIX = 'dl:vocab:';

let lastState = { ok: false, fallback: false, error: null, at: 0 };

function setState(ok, fallback, error) {
  lastState = { ok, fallback, error: error || null, at: Date.now() };
}

/** 最近一次云端生词本请求的状态，供 UI 提示「显示的是本地缓存」。 */
export function getVocabCloudState() {
  return {
    ok: lastState.ok,
    fallback: lastState.fallback,
    error: lastState.error?.message || '',
    code: lastState.error?.code || '',
    at: lastState.at,
  };
}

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

function cacheKey(episodeId) {
  return CACHE_PREFIX + episodeId;
}

function readCache(episodeId) {
  try {
    const raw = localStorage.getItem(cacheKey(episodeId));
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function writeCache(episodeId, rows) {
  try { localStorage.setItem(cacheKey(episodeId), JSON.stringify(rows)); } catch { /* ignore */ }
}

async function request(path, { method = 'GET', body, prefer, timeout = REQUEST_TIMEOUT } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method,
      headers: headers(prefer, body !== undefined),
      body,
      signal: controller?.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error(`Supabase HTTP ${res.status}: ${text.slice(0, 240)}`);
      err.status = res.status;
      if (res.status === 404
        || /relation .* does not exist/i.test(text)
        || /Could not find the table/i.test(text)) {
        err.code = 'table_missing';
      } else if (res.status === 401 || res.status === 403) {
        err.code = 'permission_denied';
      }
      throw err;
    }
    if (!text) return [];
    try { return JSON.parse(text); } catch { return []; }
  } catch (err) {
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error('Supabase 请求超时（10 秒）');
      timeoutErr.code = 'timeout';
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 背词扩展列：t0/t1（原句起止毫秒）、context_en（收词原句）、srs（记忆状态 JSON 字符串）。
// srs 归一成固定形状 {due,interval,ease,reps,lapses} 后回写为 JSON 字符串存储。
function normalizeSrs(value) {
  let obj;
  if (typeof value === 'string' && value.trim()) {
    try { obj = JSON.parse(value); } catch { return null; }
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    obj = value;
  } else {
    return null;
  }
  const due = typeof obj.due === 'string' ? obj.due : null;
  const interval = Number.isFinite(obj.interval) ? obj.interval : 0;
  const ease = Number.isFinite(obj.ease) ? obj.ease : 0;
  const reps = Number.isInteger(obj.reps) ? obj.reps : 0;
  const lapses = Number.isInteger(obj.lapses) ? obj.lapses : 0;
  return JSON.stringify({ due, interval, ease, reps, lapses });
}

/** 老云端行/老本地缓存行缺新列时补齐（undefined → null），读路径统一口径。 */
function newFieldsOf(row) {
  return {
    t0: Number.isInteger(row.t0) ? row.t0 : null,
    t1: Number.isInteger(row.t1) ? row.t1 : null,
    context_en: (typeof row.context_en === 'string' && row.context_en.trim()) ? row.context_en : null,
    srs: normalizeSrs(row.srs),
  };
}

/** 整行补齐：保留原有字段，缺的新列补 null。用于 listVocab/listAllVocab 读路径。 */
function fillNewFields(row) {
  if (!row || typeof row !== 'object') return row;
  return { ...row, ...newFieldsOf(row) };
}

function normalizeRow(row) {
  return {
    episode_id: String(row.episode_id || ''),
    episode_title: row.episode_title || '',
    paragraph_idx: Number.isInteger(row.paragraph_idx) ? row.paragraph_idx : null,
    sentence_id: Number.isInteger(row.sentence_id) ? row.sentence_id : null,
    word: String(row.word || '').trim(),
    lemma: row.lemma || '',
    uk: row.uk || '',
    us: row.us || '',
    pos: row.pos || '',
    zh: row.zh || '',
    en: row.en || '',
    ex: row.ex || '',
    exz: row.exz || '',
    ph: row.ph || '',
    src: row.src || '',
    ...newFieldsOf(row),
  };
}

/** 云端行缺背词新列（ALTER 未执行/降级写入）时，用本地缓存行的新列值按唯一键补齐。 */
function overlayNewFields(list) {
  const byKey = new Map();
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(CACHE_PREFIX)) continue;
      let arr;
      try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch { continue; }
      if (Array.isArray(arr)) {
        arr.forEach((r) => {
          if (r && r.word) byKey.set(`${r.episode_id || ''}\u0000${r.word}`, r);
        });
      }
    }
  } catch { /* ignore */ }
  if (!byKey.size) return list;
  return (Array.isArray(list) ? list : []).map((row) => {
    const local = byKey.get(`${row?.episode_id || ''}\u0000${row?.word}`);
    if (!local) return row;
    const patched = { ...row };
    for (const key of SRS_COLUMNS) {
      if (patched[key] == null && local[key] != null) patched[key] = local[key];
    }
    return patched;
  });
}

export async function listVocab(episodeId) {
  if (!episodeId) return [];
  const params = new URLSearchParams();
  params.set('select', '*');
  params.set('episode_id', `eq.${episodeId}`);
  params.set('order', 'created_at.desc');
  try {
    const rows = await request(`${TABLE}?${params.toString()}`);
    const list = overlayNewFields(Array.isArray(rows) ? rows.map(fillNewFields) : []);
    writeCache(episodeId, list);
    setState(true, false, null);
    return list;
  } catch (err) {
    setState(false, true, err);
    console.warn('生词本云端读取失败，使用本地缓存', err);
    return readCache(episodeId).map(fillNewFields);
  }
}

/** 汇总所有 dl:vocab: 本地缓存，按 (episode_id, word) 去重，供全量生词页兜底。 */
function mergeLocalVocab() {
  const seen = new Set();
  const merged = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(CACHE_PREFIX)) continue;
      let arr;
      try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      for (const row of arr) {
        if (!row || !row.word) continue;
        const id = `${row.episode_id || ''}\u0000${row.word}`;
        if (seen.has(id)) continue;
        seen.add(id);
        merged.push(fillNewFields(row));
      }
    }
  } catch { /* ignore */ }
  return merged;
}

/** 全量生词（生词本页用）：不带 episode 过滤；云端失败回落本地缓存汇总。 */
export async function listAllVocab() {
  const params = new URLSearchParams();
  params.set('select', '*');
  params.set('order', 'created_at.desc');
  try {
    const rows = await request(`${TABLE}?${params.toString()}`);
    const list = overlayNewFields(Array.isArray(rows) ? rows.map(fillNewFields) : []);
    setState(true, false, null);
    return list;
  } catch (err) {
    setState(false, true, err);
    console.warn('生词本云端读取失败，使用本地缓存汇总', err);
    return mergeLocalVocab().map(fillNewFields);
  }
}

// 背词四列列名：payload 组装与「云端缺列降级」共用。
const SRS_COLUMNS = ['t0', 't1', 'context_en', 'srs'];

// 疑似云端表缺背词新列（未执行 ALTER）的报错特征：PostgREST 返回 400。
function isMissingColumnError(err) {
  if (err?.status !== 400) return false;
  const msg = err?.message || '';
  return /could not find the .* column/i.test(msg) || /column .* does not exist/i.test(msg);
}

/** 剥离背词四列（云端老表未加列时的降级 payload）。 */
function stripSrsColumns(payload) {
  const slim = { ...payload };
  for (const key of SRS_COLUMNS) delete slim[key];
  return slim;
}

export async function addVocab(row, context) {
  const base = normalizeRow(row);
  // 可选 context：{t0, t1, en}（收词时的原句起止毫秒与英文原句）。
  // 兼容两种传法：addVocab(row, context) 或 row.context。
  const ctx = (context && typeof context === 'object') ? context : (row?.context && typeof row.context === 'object' ? row.context : null);
  if (ctx) {
    if (Number.isInteger(ctx.t0)) base.t0 = ctx.t0;
    if (Number.isInteger(ctx.t1)) base.t1 = ctx.t1;
    if (typeof ctx.en === 'string' && ctx.en.trim()) base.context_en = ctx.en.trim();
  }
  // 为 null 的新列不上送：upsert（重复收藏）时保留云端已有的 srs 进度，
  // 新行这些列落库即为 null（列默认值），读路径统一归一成 null。
  // 老字段维持原行为全量上送，不在本改动范围内。
  const clean = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === null && SRS_COLUMNS.includes(key)) continue;
    clean[key] = value;
  }
  const payload = {
    ...clean,
    updated_at: new Date().toISOString(),
  };
  if (!payload.episode_id || !payload.word) {
    throw new Error('生词缺少 episode_id 或 word');
  }
  // 唯一键是 (episode_id, word)，按它做 upsert，重复收藏不会产生副本。
  const params = new URLSearchParams();
  params.set('on_conflict', 'episode_id,word');
  const send = (body) => request(`${TABLE}?${params.toString()}`, {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=representation',
    body: JSON.stringify(body),
  });
  try {
    let rows;
    try {
      rows = await send(payload);
    } catch (err) {
      if (!isMissingColumnError(err)) throw err;
      // 云端 vocab_book 还没加背词四列：剥离后重试一次。
      console.warn('云端生词表缺背词新列，已剥离降级写入', err);
      rows = await send(stripSrsColumns(payload));
    }
    let saved = Array.isArray(rows) && rows.length ? fillNewFields(rows[0]) : payload;
    if (Array.isArray(rows) && rows.length) {
      // 云端缺列降级时响应行没有新列：用本次 payload 的新列值回填本地缓存，
      // ALTER 执行前收藏的原句上下文在本地不丢（云端列建好后自然合流）。
      const rescued = {};
      for (const key of SRS_COLUMNS) {
        if (payload[key] != null) rescued[key] = payload[key];
      }
      saved = { ...saved, ...rescued };
    }
    const episodeId = payload.episode_id;
    const cache = readCache(episodeId).filter((r) => r.word !== payload.word);
    writeCache(episodeId, [saved, ...cache]);
    setState(true, false, null);
    return saved;
  } catch (err) {
    setState(false, true, err);
    throw err;
  }
}

export async function removeVocab(episodeId, word) {
  const params = new URLSearchParams();
  params.set('episode_id', `eq.${episodeId}`);
  params.set('word', `eq.${word}`);
  try {
    await request(`${TABLE}?${params.toString()}`, {
      method: 'DELETE',
      prefer: 'return=minimal',
    });
    writeCache(episodeId, readCache(episodeId).filter((r) => r.word !== word));
    setState(true, false, null);
  } catch (err) {
    setState(false, true, err);
    throw err;
  }
}

/**
 * 背词：按唯一键 (episode_id, word) 更新该词的 srs 记忆状态，双写本地 + 云端。
 * - srsObj 形如 {due:'YYYY-MM-DD', interval:1, ease:2.5, reps:0, lapses:0}，序列化为 JSON 字符串存储。
 * - 云端失败（列未建立/断网/超时）只保留本地并 console.warn，不向调用方抛错。
 * - 行不存在（本地缓存和云端都没有）静默返回 {ok:false}。
 * 返回 {ok: boolean, cloud: boolean}：ok=本次是否至少落了一边；cloud=云端是否写成功。
 */
export async function updateVocabSrs(episodeId, word, srsObj) {
  const srs = normalizeSrs(srsObj);
  const ep = String(episodeId || '');
  const cleanWord = String(word || '').trim();
  if (!ep || !cleanWord || !srs) return { ok: false, cloud: false };

  // 先写本地缓存兜底（云端失败时保留本地这份）。
  const cache = readCache(ep);
  const idx = cache.findIndex((r) => r && r.word === cleanWord);
  let localOk = false;
  if (idx >= 0) {
    cache[idx] = { ...cache[idx], srs };
    writeCache(ep, cache);
    localOk = true;
  }

  // 云端按 (episode_id, word) PATCH；return=representation 以便区分「行不存在」。
  const params = new URLSearchParams();
  params.set('episode_id', `eq.${ep}`);
  params.set('word', `eq.${cleanWord}`);
  try {
    const rows = await request(`${TABLE}?${params.toString()}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: JSON.stringify({ srs, updated_at: new Date().toISOString() }),
    });
    if (!Array.isArray(rows) || !rows.length) {
      // 行不存在：静默，不视为错误。
      return { ok: false, cloud: false };
    }
    setState(true, false, null);
    // 用云端返回的完整行刷新本地缓存（覆盖本地可能缺的字段）。
    const saved = fillNewFields(rows[0]);
    const rest = readCache(ep).filter((r) => r.word !== cleanWord);
    writeCache(ep, [saved, ...rest]);
    return { ok: true, cloud: true };
  } catch (err) {
    setState(false, true, err);
    console.warn('生词 srs 云端更新失败，仅保留本地', err);
    return { ok: localOk, cloud: false };
  }
}

export const SUPABASE_SQL = `-- 每日英语听力 · 云端生词本（vocab_book）
-- 在 Supabase Dashboard → SQL Editor 执行；全部语句可重复执行。
-- 不要用 publishable/anon key 通过 REST 执行本 DDL。

create table if not exists public.vocab_book (
  id uuid primary key default gen_random_uuid(),
  episode_id text not null,
  episode_title text default '',
  paragraph_idx int,
  sentence_id int,
  word text not null,
  lemma text default '',
  uk text default '',
  us text default '',
  pos text default '',
  zh text default '',
  en text default '',
  ex text default '',
  exz text default '',
  ph text default '',
  src text default '',
  -- 背词扩展列：原句起止毫秒 / 收词原句英文 / 记忆状态 JSON 字符串。
  t0 bigint,
  t1 bigint,
  context_en text default '',
  srs text default '',
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- 老表升级：补齐缺失字段（可重复执行）。
alter table public.vocab_book add column if not exists episode_title text default '';
alter table public.vocab_book add column if not exists paragraph_idx int;
alter table public.vocab_book add column if not exists sentence_id int;
alter table public.vocab_book add column if not exists lemma text default '';
alter table public.vocab_book add column if not exists uk text default '';
alter table public.vocab_book add column if not exists us text default '';
alter table public.vocab_book add column if not exists pos text default '';
alter table public.vocab_book add column if not exists zh text default '';
alter table public.vocab_book add column if not exists en text default '';
alter table public.vocab_book add column if not exists ex text default '';
alter table public.vocab_book add column if not exists exz text default '';
alter table public.vocab_book add column if not exists ph text default '';
alter table public.vocab_book add column if not exists src text default '';
alter table public.vocab_book add column if not exists t0 bigint;
alter table public.vocab_book add column if not exists t1 bigint;
alter table public.vocab_book add column if not exists context_en text default '';
alter table public.vocab_book add column if not exists srs text default '';
alter table public.vocab_book add column if not exists created_at timestamptz default now();
alter table public.vocab_book add column if not exists updated_at timestamptz default now();

-- 唯一键 (episode_id, word)：PostgREST upsert 依赖它。
do $$
begin
  if not exists (
    select 1
    from pg_constraint c
    where c.conrelid = 'public.vocab_book'::regclass
      and c.contype = 'u'
      and pg_get_constraintdef(c.oid) ilike '%(episode_id, word)%'
  ) then
    alter table public.vocab_book
      add constraint vocab_book_episode_id_word_key unique (episode_id, word);
  end if;
end $$;

create index if not exists vocab_book_episode_idx
  on public.vocab_book (episode_id);
create index if not exists vocab_book_created_idx
  on public.vocab_book (created_at desc);

create or replace function public.vocab_book_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists vocab_book_touch_updated_at on public.vocab_book;
create trigger vocab_book_touch_updated_at
  before update on public.vocab_book
  for each row execute function public.vocab_book_touch_updated_at();

alter table public.vocab_book enable row level security;

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table public.vocab_book to anon, authenticated;

-- 单用户学习工具：anon 可读、可写、可删。
-- 若日后多用户共享同一个 Supabase 项目，请改成按 auth.uid() 过滤的策略。
drop policy if exists "pub_read" on public.vocab_book;
drop policy if exists "pub_insert" on public.vocab_book;
drop policy if exists "pub_update" on public.vocab_book;
drop policy if exists "pub_delete" on public.vocab_book;
drop policy if exists vocab_book_public_read on public.vocab_book;
drop policy if exists vocab_book_public_insert on public.vocab_book;
drop policy if exists vocab_book_public_update on public.vocab_book;
drop policy if exists vocab_book_public_delete on public.vocab_book;

create policy vocab_book_public_read
  on public.vocab_book for select to anon, authenticated using (true);
create policy vocab_book_public_insert
  on public.vocab_book for insert to anon, authenticated with check (true);
create policy vocab_book_public_update
  on public.vocab_book for update to anon, authenticated using (true) with check (true);
create policy vocab_book_public_delete
  on public.vocab_book for delete to anon, authenticated using (true);

-- 让 PostgREST 立即感知新表/新策略。
notify pgrst, 'reload schema';
`;
