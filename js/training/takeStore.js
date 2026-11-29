// 训练录音存档（take store）：IndexedDB 按 episodeId + lineUid 保存「最新一条」录音。
// 记录形如 { episodeId, lineUid, blob, mime, durationMs, createdAt }，同键覆盖写即“只留最新”。
// 复述步骤复用同一库，lineUid 取 `retell:${sentenceId}`。
// IndexedDB 不可用（无接口 / 打开失败 / 隐私模式拒绝）时明确降级为内存 Map：
//   - isPersistent() 返回 false，页面内功能照常，刷新后丢失，首次降级 console.warn 提示。
//   - 每个接口都吞掉 IDB 异常回落内存，绝不向上抛导致步骤崩溃。

const DB_NAME = 'dl-training';
const DB_VERSION = 1;
const STORE = 'takes';

// 内存降级仓：key 用 `${episodeId}\u0000${lineUid}` 避免 id 里含分隔符时粘连。
const memory = new Map();
let dbPromise = null;        // 复用的打开 promise；失败后置 null 允许重试
let degraded = false;        // 已确认走内存降级
let warned = false;

function memKey(episodeId, lineUid) {
  return `${String(episodeId)}\u0000${String(lineUid)}`;
}

function hasIDB() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function warnDegraded(reason) {
  degraded = true;
  if (!warned) {
    warned = true;
    console.warn(`[takeStore] IndexedDB 不可用（${reason}），录音仅保留在当前页面内存中，刷新页面后会丢失`);
  }
}

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err || new Error('IndexedDB.open 抛错'));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: ['episodeId', 'lineUid'] });
        store.createIndex('episodeId', 'episodeId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    req.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用'));
  });
  // 失败后置空，允许下次调用重试（隐私模式可能中途才拒绝）
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

/**
 * 单事务封装：fn(tx, track) 里发 IDB 请求并用 track(req) 挂错误处理、自设 onsuccess。
 * 整体 promise 在事务 complete 时 resolve（无返回值，结果由闭包捕获），abort/请求错误时 reject。
 */
function withStore(mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(STORE, mode);
    } catch (err) {
      reject(err || new Error('创建 IndexedDB 事务失败'));
      return;
    }
    let reqError = null;
    let settled = false;
    const settle = (ok, value) => {
      if (settled) return;
      settled = true;
      if (ok) resolve(value);
      else reject(value);
    };
    tx.oncomplete = () => settle(!reqError, undefined);
    tx.onabort = () => settle(false, tx.error || new Error('IndexedDB 事务中止'));
    tx.onerror = () => { /* 请求错误在 track 层记录，等 oncomplete/onabort 统一结算 */ };
    try {
      fn(tx, (req) => {
        req.onerror = () => { reqError = req.error || new Error('IndexedDB 请求失败'); };
        return req;
      });
    } catch (err) {
      settle(false, err || new Error('IndexedDB 操作失败'));
    }
  }));
}

/** 把 take 写为该 (episodeId, lineUid) 的最新记录；返回完整记录。 */
export function save(episodeId, lineUid, take) {
  const record = {
    episodeId: String(episodeId),
    lineUid: String(lineUid),
    blob: take && take.blob ? take.blob : null,
    mime: (take && take.mime) || '',
    durationMs: Number(take && take.durationMs) || 0,
    createdAt: Date.now(),
  };
  memory.set(memKey(episodeId, lineUid), record);
  if (degraded || !hasIDB()) {
    warnDegraded(hasIDB() ? '已进入降级模式' : '环境不支持 IndexedDB');
    return Promise.resolve(record);
  }
  return withStore('readwrite', (tx, track) => {
    track(tx.objectStore(STORE).put(record));
  })
    .then(() => record)
    .catch((err) => {
      warnDegraded(err && err.message ? err.message : String(err));
      return record;
    });
}

/** 取该键最新 take；没有返回 null。IDB 失败回落内存。 */
export function getLatest(episodeId, lineUid) {
  if (degraded || !hasIDB()) {
    warnDegraded(hasIDB() ? '已进入降级模式' : '环境不支持 IndexedDB');
    return Promise.resolve(memory.get(memKey(episodeId, lineUid)) || null);
  }
  let found = null;
  return withStore('readonly', (tx, track) => {
    const getReq = tx.objectStore(STORE).get([String(episodeId), String(lineUid)]);
    track(getReq);
    getReq.onsuccess = () => { found = getReq.result || null; };
  })
    .then(() => found || memory.get(memKey(episodeId, lineUid)) || null)
    .catch((err) => {
      warnDegraded(err && err.message ? err.message : String(err));
      return memory.get(memKey(episodeId, lineUid)) || null;
    });
}

/** 删除该键记录（内存与 IDB 都删，删不存在的键不算错）。 */
export function remove(episodeId, lineUid) {
  memory.delete(memKey(episodeId, lineUid));
  if (degraded || !hasIDB()) {
    warnDegraded(hasIDB() ? '已进入降级模式' : '环境不支持 IndexedDB');
    return Promise.resolve();
  }
  return withStore('readwrite', (tx, track) => {
    track(tx.objectStore(STORE).delete([String(episodeId), String(lineUid)]));
  }).catch((err) => {
    warnDegraded(err && err.message ? err.message : String(err));
  });
}

/** 清掉整集所有录音（含降级内存），用 episodeId 索引 + cursor 逐条删。 */
export function clearEpisode(episodeId) {
  const prefix = `${String(episodeId)}\u0000`;
  for (const key of memory.keys()) {
    if (key.startsWith(prefix)) memory.delete(key);
  }
  if (degraded || !hasIDB()) {
    warnDegraded(hasIDB() ? '已进入降级模式' : '环境不支持 IndexedDB');
    return Promise.resolve();
  }
  return withStore('readwrite', (tx, track) => {
    const cursorReq = tx.objectStore(STORE).index('episodeId')
      .openCursor(IDBKeyRange.only(String(episodeId)));
    track(cursorReq);
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
  }).catch((err) => {
    warnDegraded(err && err.message ? err.message : String(err));
  });
}

/** 是否在用持久化 IndexedDB（false = 内存降级，刷新即失）。 */
export function isPersistent() {
  return !degraded && hasIDB();
}

// 供测试/调试：内存降级仓的记录数，只读不写。
export function debugMemoryCount() {
  return memory.size;
}
