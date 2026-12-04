// 文库页：episode 列表，搜索 + 来源筛选 + 加载更多，进入五步训练。
// 「+ 发布」：把篇目暂存进 localStorage['dl:pending-publish']（仅本地版文库页有此入口），
// 教师再去学情页（teacher-dashboard）确认起始日期后发布到云端。
// TTS 合成（仅本地教师端）：音色由顶栏全局下拉控制（localStorage 'dl:tts:voice'），
// 「合成并打包」走后端 edge-tts 生成整篇 mp3 供学生端静态包使用。

import { api } from '../api.js';
import { esc, toast, toastErr, originalBadge } from '../util.js';
import { getCachedToken } from '../class-cloud.js';
import { trashIconHtml } from '../icons.js';
import { shortNameToFriendly } from '../tts.js';

const LIMIT = 20;

// 全局音色键：'auto' 或白名单 id；auto 回落 en-US-JennyNeural。
const TTS_VOICE_KEY = 'dl:tts:voice';
const TTS_AUTO_ID = 'en-US-JennyNeural';

function readGlobalTtsVoice() {
  let stored = '';
  try { stored = String(localStorage.getItem(TTS_VOICE_KEY) || '').trim(); } catch { /* ignore */ }
  return (!stored || stored === 'auto') ? TTS_AUTO_ID : stored;
}

/**
 * 顶栏音色偏好 → 合成按钮显示名（纯函数，导出供测试）：
 * 'auto'/空 → 'Jenny'（默认回落音色）；edge-tts ShortName → 剥前缀尾缀拆词并
 * 首字母大写（en-US-EmmaMultilingualNeural → 'Emma Multilingual'）；其余杂值 → '所选音色'。
 */
export function voiceLabel(stored) {
  const raw = String(stored ?? '').trim();
  if (!raw || raw === 'auto') return 'Jenny';
  const friendly = shortNameToFriendly(raw);
  if (!friendly) return '所选音色';
  return friendly.split(/\s+/).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** 音频来源徽标（audio_kind 来自 GET /api/episodes 列表）：'tts'=已合成 /
 *  'external'=外部原声 / null=无音频。badge 类现成色只有 yellow/teal/pink/red/purple，
 *  绿与蓝项目里没有，用内联 style 保证三色可辨；统一挂 audio-kind-badge 便于合成后原地刷新。 */
function audioKindBadge(item) {
  if (item.audio_kind === 'tts') {
    return '<span class="badge audio-kind-badge" style="background:var(--ok);color:#fff">🔊 已合成</span>';
  }
  if (item.audio_kind === 'external') {
    return '<span class="badge audio-kind-badge" style="background:#e4f2ff">🎙 BBC 原声</span>';
  }
  return '<span class="badge badge-yellow audio-kind-badge">⚠ 无音频</span>';
}

// ---------- 待发布暂存（纯函数导出供测试 / 教师端复用） ----------

export const PENDING_PUBLISH_KEY = 'dl:pending-publish';

/**
 * 安全解析待发布暂存：JSON 文本 → [{id, title}]。非数组/坏 JSON → []；
 * 无 id（trim 后为空）条目剔除、按 id 去重，title 归一为字符串。
 */
export function pendingPublishList(raw) {
  let parsed = null;
  try { parsed = JSON.parse(String(raw ?? '')); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const it of parsed) {
    const id = String(it?.id ?? '').trim();
    if (!id || out.some((k) => k.id === id)) continue;
    out.push({ id, title: String(it?.title ?? '') });
  }
  return out;
}

/**
 * 待发布增删切换（纯函数）：list 中已含 item.id → 移除该条；否则追加 {id, title}。
 * 顺带上清洗（剔除无 id、按 id 去重），始终返回新数组，不改入参。
 */
export function togglePendingPublish(list, item) {
  const id = String(item?.id ?? '').trim();
  const out = [];
  let removed = false;
  for (const it of (Array.isArray(list) ? list : [])) {
    const itId = String(it?.id ?? '').trim();
    if (!itId || out.some((k) => k.id === itId)) continue;
    if (id && itId === id) { removed = true; continue; }
    out.push({ id: itId, title: String(it?.title ?? '') });
  }
  if (id && !removed) out.push({ id, title: String(item?.title ?? '') });
  return out;
}

function readPendingPublish() {
  try { return pendingPublishList(localStorage.getItem(PENDING_PUBLISH_KEY)); } catch { return []; }
}

function writePendingPublish(list) {
  try { localStorage.setItem(PENDING_PUBLISH_KEY, JSON.stringify(list)); } catch { /* 隐私模式等忽略 */ }
}

export async function render(container) {
  let source = '';
  let q = '';
  let offset = 0;
  let total = 0;

  container.innerHTML = `
    <section class="card">
      <h2 class="card-title">📚 文库</h2>
      <div class="searchbar">
        <input type="search" id="q" placeholder="搜索标题（中英文）" value="">
        <button class="btn btn-primary" id="btnSearch">搜索</button>
      </div>
      <div class="row" style="margin-top:10px" id="srcChips">
        <button class="btn btn-sm on" data-src="">全部</button>
        <button class="btn btn-sm" data-src="bbc">BBC</button>
      </div>
    </section>
    <div id="epList" style="display:flex;flex-direction:column;gap:12px"></div>
    <div class="row" style="justify-content:center">
      <button class="btn" id="btnMore" hidden>加载更多</button>
    </div>
  `;

  const list = container.querySelector('#epList');
  const btnMore = container.querySelector('#btnMore');

  // TTS 控件只给本地教师端渲染；学生模式（class token 存在）用纯静态包，不显示。
  const localOnly = !getCachedToken();

  async function synthEpisode(row) {
    const episodeId = row.dataset.ep;
    const btn = row.querySelector('.tts-synth');
    // BBC 教材原声篇：合成将整篇覆盖原声且不可恢复，先确认；tts/无音频篇保持一键直合。
    if (row.dataset.kind === 'external'
      && !window.confirm('这篇用的是 BBC 教材原声。点「确定」将用顶栏所选音色重新合成整篇 mp3，并覆盖替换原声（原声不可恢复）。继续吗？')) {
      return;
    }
    const voice = readGlobalTtsVoice();
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '合成中…';
    try {
      const res = await fetch(`/api/episodes/${encodeURIComponent(episodeId)}/tts-synth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice }),
      });
      let data = null;
      try { data = await res.json(); } catch { /* 非 JSON 保持 null */ }
      if (!res.ok) {
        throw new Error((data && (data.detail || data.message)) || `HTTP ${res.status}`);
      }
      const seconds = data?.duration_ms ? (data.duration_ms / 1000).toFixed(1) : '?';
      toast(`合成完成：${seconds}s，已更新该篇音频（可导出静态包）`);
      // 徽标原地刷新：合成后该篇 audio 资产必为本次 /media/tts- mp3，external/null 都变「已合成」
      const badge = btn.closest('.ep-card')?.querySelector('.audio-kind-badge');
      if (badge) badge.outerHTML = audioKindBadge({ audio_kind: 'tts' });
    } catch (err) {
      toastErr(err);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  function ttsControlsHtml(item) {
    if (!localOnly) return '';
    return `
      <div class="row tts-controls" data-ep="${esc(item.id)}" data-kind="${esc(item.audio_kind ?? '')}" style="margin-top:8px">
        <button class="btn btn-sm tts-synth" type="button" title="用顶栏所选音色重新合成整篇 mp3 并替换当前音频">✨ 用 ${esc(voiceLabel(readGlobalTtsVoice()))} 合成并打包</button>
      </div>`;
  }

  function publishBtnHtml(item, pendingIds) {
    const on = pendingIds.has(String(item.id));
    return `<button class="btn btn-sm td-pub-btn${on ? ' btn-primary' : ''}" data-id="${esc(item.id)}" data-title="${esc(item.title)}" type="button">${on ? '✓ 已在待发布' : '+ 发布'}</button>`;
  }

  function deleteBtnHtml(item) {
    return `<button class="btn btn-sm ep-del-btn" data-id="${esc(item.id)}" data-title="${esc(item.title)}" type="button" title="删除该篇及全部训练/复习记录" style="display:inline-flex;align-items:center;gap:4px">${trashIconHtml(14)}<span>删除</span></button>`;
  }

  function cardOf(item, pendingIds) {
    const prog = item.completed
      ? '<span class="badge badge-teal">已学完</span>'
      : (item.position_ms > 0 ? '<span class="badge badge-yellow">学到一半</span>' : '');
    return `
      <section class="card ep-card">
        <div class="row-between">
          <h3 class="ep-title">${esc(item.title)}</h3>
          <div class="row">${originalBadge(item.is_original)}${prog}</div>
        </div>
        <p class="ep-desc">${esc(item.title_zh)}</p>
        <p class="ep-desc">${esc((item.description_zh || item.description || '').slice(0, 90))}</p>
        ${ttsControlsHtml(item)}
        <div class="row-between">
          <span class="small muted">${item.sentence_count} 句 · ${item.push_date || item.published_at.slice(0, 10)} ${audioKindBadge(item)}</span>
          <div class="row">
            ${publishBtnHtml(item, pendingIds)}
            ${deleteBtnHtml(item)}
            <a class="btn btn-sm btn-primary" href="#/training/${esc(item.id)}" title="五步训练：练习 → 精听 → 听写 → 跟读 → 复习" style="text-decoration:none">进入训练 ›</a>
          </div>
        </div>
      </section>`;
  }

  async function load(append) {
    try {
      const res = await api.episodes({ q, source, limit: LIMIT, offset });
      total = res.total;
      const pendingIds = new Set(readPendingPublish().map((it) => it.id));
      const html = res.items.map((item) => cardOf(item, pendingIds)).join('');
      list.innerHTML = append ? list.innerHTML + html : html;
      offset += res.items.length;
      btnMore.hidden = offset >= total;
      if (!total) {
        list.innerHTML = '<section class="card"><p class="empty">文库还是空的：先运行后端种子脚本，或等导入接口上线。</p></section>';
      }
    } catch (err) { toastErr(err); }
  }

  /** 按当前暂存重绘所有发布按钮的态（增删任一篇只影响本卡按钮，整列表刷新即可）。 */
  function paintPublishButtons() {
    const pendingIds = new Set(readPendingPublish().map((it) => it.id));
    list.querySelectorAll('.td-pub-btn').forEach((btn) => {
      const on = pendingIds.has(btn.dataset.id);
      btn.textContent = on ? '✓ 已在待发布' : '+ 发布';
      btn.classList.toggle('btn-primary', on);
    });
  }

  // 「+ 发布」：暂存增删切换（不离开文库页），教师去学情页确认后发布。
  list.addEventListener('click', async (e) => {
    const synth = e.target.closest('.tts-synth');
    if (synth) {
      const row = synth.closest('.tts-controls');
      if (row) synthEpisode(row);
      return;
    }
    const delBtn = e.target.closest('.ep-del-btn');
    if (delBtn) {
      const title = delBtn.dataset.title || '';
      if (!window.confirm(`确定删除《${title}》？训练记录、复习进度等将一并删除，不可恢复`)) return;
      delBtn.disabled = true;
      try {
        await api.deleteEpisode(delBtn.dataset.id);
        delBtn.closest('.ep-card')?.remove();
        toast('已删除');
        if (!list.querySelector('.ep-card')) { offset = 0; await load(false); }
      } catch (err) {
        delBtn.disabled = false;
        toastErr(err);
      }
      return;
    }
    const btn = e.target.closest('.td-pub-btn');
    if (!btn) return;
    const next = togglePendingPublish(readPendingPublish(), { id: btn.dataset.id, title: btn.dataset.title });
    writePendingPublish(next);
    paintPublishButtons();
    toast(next.some((it) => it.id === btn.dataset.id)
      ? '已加入待发布，去学情页确认'
      : '已移出待发布');
  });

  container.querySelector('#btnSearch').addEventListener('click', () => {
    q = container.querySelector('#q').value.trim();
    offset = 0;
    load(false);
  });
  container.querySelector('#q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') container.querySelector('#btnSearch').click();
  });

  container.querySelector('#srcChips').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-src]');
    if (!btn) return;
    source = btn.dataset.src;
    container.querySelectorAll('#srcChips .btn').forEach((b) => b.classList.toggle('on', b === btn));
    offset = 0;
    load(false);
  });

  btnMore.addEventListener('click', () => load(true));

  await load(false);
}
