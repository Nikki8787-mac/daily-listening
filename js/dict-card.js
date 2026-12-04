// 训练页「长按查词」顶部下拉词典卡 / 词旁小菜单的 HTML 生成（纯函数，node --test 可跑）。
// 契约（2026-12-04 用户澄清）：下拉卡只新增「摘要层」；「查看详情」展开后的内容必须与
// 现有 dict.js 浮窗完全一致（由 dict.js 传入 renderBody 生成的 detailsHtml + footText），
// 不增不减、不改文案与交互。本模块只负责摘要与折叠外壳。
// 样式见 css/dict-longpress.css。

import { esc, posAbbr } from './util.js';

/** 英/美音标行；缺失的一侧不渲染，两侧都缺返回空串。 */
export function longPressPhonHtml(norm = {}) {
  const parts = [];
  if (norm.uk) parts.push(`<span class="dl-lp-phon-item"><b>英</b>/${esc(norm.uk)}/</span>`);
  if (norm.us && norm.us !== norm.uk) {
    parts.push(`<span class="dl-lp-phon-item"><b>美</b>/${esc(norm.us)}/</span>`);
  }
  return parts.join('');
}

/** 词性显示：命名词典全称转缩写（noun→n.），未命中保留原样。 */
function posText(pos) {
  const abbr = posAbbr(pos);
  return abbr || String(pos || '').trim();
}

/** 摘要释义：合并核心词库中文 + 牛津中文（去重；如 channel=海峡+（电视）频道），
 *  其次英文释义，再次词性。 */
function summaryText(norm = {}) {
  const zhList = [norm.zh, norm.oxZh]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const zh = [...new Set(zhList)].join('；');
  return zh || String(norm.en || norm.enFull || posText(norm.pos) || '').trim();
}

/**
 * 顶部下拉词典卡内容（塞进 .dl-lp-card）。
 * opts:
 *   word        原词（大字展示）
 *   norm        归一化词条（见 dict.js normalizeEntry）
 *   saved       是否已收藏（摘要收藏按钮初显）
 *   loading / notFound / error  占位态（与现有浮窗一致）
 *   detailsHtml 「查看详情」里的正文（dict.js 用 renderBody / renderNotFound 等原样生成）
 *   footText    「查看详情」底部来源行（与现有浮窗 .dict-foot 文案一致）
 */
export function longPressCardHtml({
  word = '', norm = {}, saved = false, loading = false, notFound = false,
  error = '', detailsHtml = '', footText = '',
} = {}) {
  const display = String(word || norm.lemma || '').replace(/\s+/g, ' ').trim();
  const lemma = String(norm.lemma || '');
  const showLemma = lemma && lemma.toLowerCase() !== display.toLowerCase();
  const phon = loading || error || notFound ? '' : longPressPhonHtml(norm);
  const summary = loading
    ? '词典加载中…'
    : error
      ? `离线词库加载失败：${error}`
      : notFound
        ? '词库中未收录该词。'
        : (summaryText(norm) || '暂无释义。');
  const disabled = loading || Boolean(error) || notFound ? ' disabled' : '';
  const saveLabel = saved ? '★ 已收藏' : '☆ 收藏';
  const speak = loading || error || notFound
    ? ''
    : `<div class="dl-lp-speak">
         <button type="button" data-role="speak" data-accent="uk" title="英式发音">英 发音</button>
         <button type="button" data-role="speak" data-accent="us" title="美式发音">美 发音</button>
       </div>`;

  return `
    <div class="dl-lp-head">
      <div class="dl-lp-wordbox">
        <div class="dl-lp-word">${esc(display)}</div>
        ${showLemma ? `<div class="dl-lp-lemma">原形 ${esc(lemma)}</div>` : ''}
        ${phon ? `<div class="dl-lp-phon">${phon}</div>` : ''}
      </div>
      <button type="button" class="dl-lp-close" data-role="close" aria-label="关闭词典卡">✕</button>
    </div>
    ${speak}
    <div class="dl-lp-summary"${notFound || error ? ' data-state="muted"' : ''}>${esc(summary)}</div>
    <div class="dl-lp-actions">
      <button type="button" class="dl-lp-save${saved ? ' on' : ''}" data-role="save"${disabled}>${saveLabel}</button>
      <button type="button" class="dl-lp-detail-btn" data-role="details" aria-expanded="false">查看详情 ▾</button>
    </div>
    <div class="dl-lp-details dict-popover" hidden>
      <div class="dict-content">${detailsHtml}</div>
      ${footText ? `<div class="dict-foot">${esc(footText)}</div>` : ''}
    </div>
  `;
}

/**
 * 词旁小菜单（复制 / 标记）。无词时只能复制所选；无词且无选区返回空串（不弹菜单）。
 * marked=true 时「标记」显示为「取消标记」。
 */
export function longPressMenuHtml({ hasWord = false, marked = false, hasSelection = false } = {}) {
  if (!hasWord && !hasSelection) return '';
  const copyLabel = hasWord ? '复制' : '复制所选';
  const markLabel = marked ? '取消标记' : '标记';
  return `
    <button type="button" data-act="copy">${copyLabel}</button>
    ${hasWord ? `<button type="button" data-act="mark"${marked ? ' class="on"' : ''}>${markLabel}</button>` : ''}
  `;
}
