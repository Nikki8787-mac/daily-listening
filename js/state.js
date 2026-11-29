// 全局共享状态：唯一的 audio 元素 + 播放器实例占位。
// study 页装载播放器，离开页面时由 app.js 调用 destroy 清理。

export const audio = new Audio();
audio.preload = 'metadata';

/** 当前页面注册的清理函数（切页时执行）。 */
let pageDestroy = null;

export function setDestroy(fn) {
  pageDestroy = typeof fn === 'function' ? fn : null;
}

export function runDestroy() {
  if (pageDestroy) {
    try { pageDestroy(); } catch (err) { console.error('页面清理失败', err); }
    pageDestroy = null;
  }
}

/** 记住最近一次学习的 episode，供导航「精听」直达。 */
const LAST_KEY = 'dl:lastEpisode';
export function rememberEpisode(id) { localStorage.setItem(LAST_KEY, id); }
export function lastEpisode() { return localStorage.getItem(LAST_KEY) || ''; }
