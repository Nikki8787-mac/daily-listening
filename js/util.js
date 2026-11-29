// 通用小工具：转义、时间格式化、toast。

/** HTML 转义（所有动态插值必须过这个函数）。 */
export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** 词性全称 → 显示缩写（noun→n.、verb→v. …），存储字段仍存全称，仅显示层转换。 */
const POS_ABBR = {
  noun: 'n.', verb: 'v.', adjective: 'adj.', adverb: 'adv.',
  preposition: 'prep.', conjunction: 'conj.', pronoun: 'pron.',
  determiner: 'det.', exclamation: 'excl.', phrase: 'phr.',
  idiom: 'idiom', auxiliary: 'aux.', numeral: 'num.',
  prefix: 'pref.', suffix: 'suf.', abbreviation: 'abbr.',
  article: 'art.', interjection: 'interj.',
};

/** 词性字符串转缩写：大小写不敏感；多词性（/ , ; · 空格分隔）逐段映射、分隔符原样拼回；未命中或空值原样返回（trim 后）。 */
export function posAbbr(pos) {
  const raw = String(pos ?? '').trim();
  if (!raw) return raw;
  return raw.split(/([,;/·\s]+)/).map((seg) => {
    if (!seg || /^[,;/·\s]+$/.test(seg)) return seg; // 分隔符原样保留
    return POS_ABBR[seg.toLowerCase()] ?? seg;
  }).join('');
}

/** 毫秒 → mm:ss（超过1小时为 h:mm:ss）。 */
export function fmtMs(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** 秒数 → 中文可读（3661 → 1小时1分钟）。 */
export function fmtSeconds(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
}

/** ms → 秒字符串（1位小数），供时间轴编辑框回显。 */
export function msToSecStr(ms) {
  return ((ms || 0) / 1000).toFixed(1);
}

let toastTimer = null;
export function toast(message, ms = 2400) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

/** 错误统一提示。 */
export function toastErr(err) {
  console.error(err);
  toast(`出错了：${err.message || err}`, 3200);
}

/** 原创标识徽章 HTML。 */
export function originalBadge(isOriginal) {
  return isOriginal
    ? '<span class="badge badge-yellow" title="原创自编内容，与 BBC 无关">原创示例 · 非BBC</span>'
    : '<span class="badge badge-purple">BBC</span>';
}

export const REASON_LABEL = {
  new: '新内容',
  continue: '继续学习',
  review: '复习到期',
  backlog: '补旧账',
  empty: '暂无任务',
};

/** 统一音频倍速档位（全站 6 档，升序）：训练面板 / 精听步 / 听写页 / 精听页共用，
 * 各处不得再本地定义倍速数组（收口于此，避免档位漂移）。 */
export const PLAYBACK_RATES = [0.75, 0.85, 1, 1.25, 1.5, 2];

/** 数值吸附：返回 list 中距 value 最近的值，距离并列取小（与字号档位吸附规则一致）；
 * value 为 null/undefined/空串/非有限数或 list 为空 → NaN（调用方自行兜底默认值）。
 * 不要求 list 升序。 */
export function snapToNearest(value, list) {
  const arr = (Array.isArray(list) ? list : []).map(Number).filter(Number.isFinite);
  const v = value == null || value === '' ? NaN : Number(value);   // null/'' 会被 Number 归 0，须显式判非法
  if (!arr.length || !Number.isFinite(v)) return NaN;
  let best = arr[0];
  for (const item of arr) {
    const d = Math.abs(item - v);
    const bestD = Math.abs(best - v);
    if (d < bestD || (d === bestD && item < best)) best = item;   // 严格更近胜出；并列取小
  }
  return best;
}
