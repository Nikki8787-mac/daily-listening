// 统一发声按钮图标：圆形浅紫底 + 紫色播放三角（2026-11-26 用户指定样式，
// 替代 🔊/▶ 字符图标；生词本发音钮与背词页发音/听原句钮共用）。
export function playIconHtml(size = 16) {
  return `<svg class="play-icon" width="${size}" height="${size}" viewBox="0 0 40 40" aria-hidden="true" focusable="false"><circle cx="20" cy="20" r="19" fill="#EDE9FE"/><path d="M17 14v12l10-6z" fill="#7C6FF0"/></svg>`;
}

// 学生端功能图标：细线 SVG（Lucide 风格，紫色描边线性，2026-11-30 用户选定方案 A，
// 替代区块标题 emoji）。24×24 viewBox，stroke 不写死颜色，currentColor 自动跟随主题；
// nav 用 16px、首页区块标题用 18px。
// ⚠️ 同步要求：下方 path data 与 backend/scripts/build_deploy_dist.py 的 NAV_ICON_PATHS
// 保持一致（python 侧为 dist nav 独立实现，两边任一处改动必须同步另一处）。
const NAV_ICON_PATHS = {
  // lucide: calendar-check —— 学生首页「本周任务」/ nav「任务」
  task: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="m9 16 2 2 4-4"/>',
  // lucide: headphones —— nav「训练」
  train: '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
  // lucide: book-open —— nav「生词本」
  vocab: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  // lucide: pencil-line —— nav「背词」
  recite: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  // lucide: calendar-days —— 学生首页「我的本周」
  calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/><path d="M16 18h.01"/>',
  // lucide: trophy —— 学生首页「本周排行」
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
};

/** 学生端功能图标（细线 SVG，currentColor 继承主题色）。未知 name 返回空串。 */
export function navIconHtml(name, size = 16) {
  const paths = NAV_ICON_PATHS[name];
  if (!paths) return '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

/** 删除按钮细线垃圾桶图标（Lucide trash-2 风格，currentColor 跟随按钮文字色）。 */
export function trashIconHtml(size = 16) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`;
}
