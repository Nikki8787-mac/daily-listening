// 训练页全局快捷键（document 级，destroy 摘除）：
// Space=整篇播放/暂停 · ←/→=±5s · R=重听当前句 · L=区间循环开关 ·
// H=标记/取消难句 · Z=中文显隐 · E=英文显隐。
// INPUT/TEXTAREA/SELECT/contenteditable/输入法组合键（isComposing）下一律忽略。

import { toast } from '../util.js';

const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function createShortcuts(ctx) {
  const isFormTarget = (el) => Boolean(el && (FORM_TAGS.has(el.tagName) || el.isContentEditable));

  /** 整篇播放：先清掉区间点读，避免恢复播放被旧区间截停。 */
  function toggleWhole() {
    if (ctx.player.isPaused()) {   // 文件模式=audio.paused；TTS 模式=朗读暂停态
      ctx.range.stop();
      ctx.player.togglePlay();
    } else {
      ctx.player.togglePlay();
    }
  }

  function currentRowOrToast() {
    const row = ctx.getRow(ctx.currentUid);
    if (!row) toast('先点一句，再试快捷键');
    return row;
  }

  const onKeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (isFormTarget(event.target) || isFormTarget(document.activeElement)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    switch (event.code) {
      case 'Space':
        if (event.repeat) return;
        event.preventDefault();
        toggleWhole();
        return;
      case 'ArrowLeft':
        event.preventDefault();
        ctx.range.stop();
        ctx.player.nudge(-5000);
        return;
      case 'ArrowRight':
        event.preventDefault();
        ctx.range.stop();
        ctx.player.nudge(5000);
        return;
      default:
        break;
    }

    if (event.repeat) return;
    const key = String(event.key || '').toLowerCase();
    if (key === 'r') {
      const row = currentRowOrToast();
      if (row) ctx.playRow(row, { loop: ctx.range.loop });
    } else if (key === 'l') {
      const on = ctx.range.toggleLoop();
      toast(on ? '区间循环：开（∞）' : '区间循环：关');
    } else if (key === 'h') {
      const row = currentRowOrToast();
      if (row) ctx.toggleDifficult(row);
    } else if (key === 'z') {
      ctx.toggleChinese();
    } else if (key === 'e') {
      ctx.toggleEnglish();
    }
  };

  document.addEventListener('keydown', onKeydown);
  return {
    destroy() {
      document.removeEventListener('keydown', onKeydown);
    },
  };
}
