// 精听行内「黄色标记」的本地持久化（纯函数，node --test 可直接跑）。
// 存储形态：localStorage 'dl:marks:{episodeId}' → { uid: [wordIndex, ...] }。
// wordIndex 与 follow.js 的 span.dataset.wi 一致（整句英文的词序号，0 起）。
// 只做本地保存，不引云端：学生跨设备不同步是可接受的。

const PREFIX = 'dl:marks:';

/** 某集的 localStorage 键。 */
export function marksKey(episodeId) {
  return `${PREFIX}${episodeId}`;
}

/**
 * 宽松解析存储值：接受 JSON 字符串或已解析对象；剔除非法 uid / 非整数下标 /
 * 负数，去重升序；空数组的行直接丢弃。永远返回新对象。
 */
export function parseMarks(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return {}; }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const out = {};
  for (const [uid, list] of Object.entries(data)) {
    if (!uid || !Array.isArray(list)) continue;
    const nums = [...new Set(list
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0))]
      .sort((a, b) => a - b);
    if (nums.length) out[uid] = nums;
  }
  return out;
}

/** 某行某词是否已标记。 */
export function isMarked(marks, uid, wi) {
  if (!uid || !Number.isInteger(wi) || wi < 0) return false;
  const list = marks && typeof marks === 'object' ? marks[uid] : null;
  return Array.isArray(list) && list.includes(wi);
}

/**
 * 切换标记，返回新对象（不改入参）：已标记则移除，未标记则加入并保持升序。
 * 非法 uid / 下标原样返回入参，调用方可安全直传。
 */
export function toggleMark(marks, uid, wi) {
  const base = marks && typeof marks === 'object' ? marks : {};
  if (!uid || !Number.isInteger(wi) || wi < 0) return base;
  const list = Array.isArray(base[uid]) ? base[uid] : [];
  const nextList = list.includes(wi)
    ? list.filter((x) => x !== wi)
    : [...list, wi].sort((a, b) => a - b);
  const next = { ...base };
  if (nextList.length) next[uid] = nextList;
  else delete next[uid];
  return next;
}

export function serializeMarks(marks) {
  return JSON.stringify(marks && typeof marks === 'object' ? marks : {});
}

/** 从 storage（localStorage 或测试替身）读某集标记；异常/损坏一律空对象。 */
export function readMarks(storage, episodeId) {
  try {
    return parseMarks(storage?.getItem(marksKey(episodeId)) || '{}');
  } catch {
    return {};
  }
}

/** 写入某集标记；storage 不可用（隐私模式等）时静默失败。 */
export function writeMarks(storage, episodeId, marks) {
  try {
    storage?.setItem(marksKey(episodeId), serializeMarks(marks));
  } catch { /* ignore */ }
}
