// 统一发声按钮图标：圆形浅紫底 + 紫色播放三角（2026-11-26 用户指定样式，
// 替代 🔊/▶ 字符图标；生词本发音钮与背词页发音/听原句钮共用）。
export function playIconHtml(size = 16) {
  return `<svg class="play-icon" width="${size}" height="${size}" viewBox="0 0 40 40" aria-hidden="true" focusable="false"><circle cx="20" cy="20" r="19" fill="#EDE9FE"/><path d="M17 14v12l10-6z" fill="#7C6FF0"/></svg>`;
}
