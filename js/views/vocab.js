// 生词本页：全量云端生词按收藏日期分组倒序展示，支持逐卡删除。
// 每条词卡带「发音」按钮（icons.playIconHtml 图标）：speechSynthesis 朗读
// 单词（页内自足小 speak()，有美音标→en-US、仅英音标→en-GB、都无默认
// en-US，rate 0.9；播前先 cancel，朗读中再点 = 取消重播）。原句回放
// 入口已整体移除（t0/t1/context_en 数据列保留，背词页仍在用）。

import { listAllVocab, removeVocab, getVocabCloudState } from '../cloud.js';
import { cachedPartCount, downloadFullDict, DICT_PART_TOTAL } from '../dict.js';
import { playIconHtml } from '../icons.js';
import { setDestroy } from '../state.js';
import { esc, posAbbr, toast, toastErr } from '../util.js';

const NO_DATE = '未记录日期';

// ---- 单词发音（speechSynthesis，页内自足；播前先 cancel，朗读中再点 = 取消重播）----

/** 朗读单词（逻辑同 recite.js 的 speak）：accent 'uk'→en-GB，其余→en-US；rate 0.9，选不到 voice 用默认。 */
function speak(word, accent) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)
    || typeof SpeechSynthesisUtterance !== 'function') {
    toast('当前浏览器不支持语音合成');
    return;
  }
  const u = new SpeechSynthesisUtterance(String(word || ''));
  u.lang = accent === 'uk' ? 'en-GB' : 'en-US';
  u.rate = 0.9;
  const voices = window.speechSynthesis.getVoices();
  const voice = voices.find((v) => v.lang === u.lang) || voices.find((v) => /^en/i.test(v.lang));
  if (voice) u.voice = voice;
  window.speechSynthesis.cancel();   // 朗读中再点 = 取消重播（播新的停旧的）
  window.speechSynthesis.speak(u);
}

/** created_at → YYYY-MM-DD；无时间戳的行归入 NO_DATE。 */
function dayOf(row) {
  const t = String(row?.created_at || '');
  return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : NO_DATE;
}

/** 日期倒序分组；组内按时间倒序，无时间戳的排最后。 */
function groupsOf(rows) {
  const byDay = new Map();
  for (const row of rows) {
    const day = dayOf(row);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(row);
  }
  return [...byDay.keys()]
    .sort((a, b) => (a === NO_DATE ? 1 : b === NO_DATE ? -1 : b.localeCompare(a)))
    .map((day) => ({
      day,
      rows: byDay.get(day).sort((a, b) =>
        String(b.created_at || '').localeCompare(String(a.created_at || ''))),
    }));
}

function renderItem(row) {
  const phon = [
    row.uk ? `英/${esc(row.uk)}/` : '',
    row.us && row.us !== row.uk ? `美/${esc(row.us)}/` : '',
  ].filter(Boolean).join(' ');
  const lemma = row.lemma && row.lemma !== row.word
    ? `<span class="small muted">${esc(row.lemma)}</span>` : '';
  // 发音按钮：所有词都有 word，恒显（不再依赖 t0/t1 条件）；内联 flex 对齐图标与文字
  const speakBtnHtml = `<button class="btn btn-sm vb-speak" type="button" title="播放单词发音" style="display:inline-flex;align-items:center;gap:4px">${playIconHtml(16)}<span>发音</span></button>`;
  return `
    <section class="card" data-episode="${esc(row.episode_id || '')}" data-word="${esc(row.word || '')}">
      <div class="row-between">
        <div class="row"><b style="font-size:16px">${esc(row.word)}</b> ${lemma}
          ${phon ? `<span class="small muted">${phon}</span>` : ''}
          ${row.pos ? `<span class="badge badge-yellow">${esc(posAbbr(row.pos))}</span>` : ''}</div>
        <div class="row">${speakBtnHtml}
          <button class="btn btn-sm btn-danger vb-del">删除</button></div>
      </div>
      ${row.zh ? `<p style="margin:8px 0 0;font-size:calc(var(--size) - 1px)">${esc(row.zh)}</p>` : ''}
      ${row.en ? `<p style="margin:4px 0 0;font-size:calc(var(--size) - 5px)">${esc(row.en)}</p>` : ''}
      ${row.ex ? `<p style="margin:4px 0 0;font-size:calc(var(--size) - 5px)">${esc(row.ex)}${row.exz ? `<span class="muted"> ${esc(row.exz)}</span>` : ''}</p>` : ''}
      ${row.episode_title ? `<p class="small muted" style="margin:8px 0 0">来源：${esc(row.episode_title)}</p>` : ''}
    </section>
  `;
}

export async function render(container) {
  container.innerHTML = `
    <section class="card" id="vbDictCard">
      <div class="row-between">
        <h2 class="card-title">📚 离线词典</h2>
        <span class="badge badge-yellow" id="vbDictState">检查中…</span>
      </div>
      <p class="small muted" style="margin:8px 0 10px">下载后无网络也能查词；按首字母分片缓存，27 片齐全即完整离线。</p>
      <div class="row" style="align-items:center;gap:10px">
        <button class="btn btn-sm" id="vbDictDownload" type="button">下载离线词典（约 8MB，建议 WiFi）</button>
        <span class="small muted" id="vbDictProgress"></span>
      </div>
    </section>
    <section class="card">
      <h2 class="card-title">📖 生词本 <span class="badge badge-purple" id="vbCount">…</span></h2>
      <p class="small muted" id="vbStatus" hidden></p>
    </section>
    <div id="vbList" style="display:flex;flex-direction:column;gap:12px"></div>
  `;

  const list = container.querySelector('#vbList');
  const count = container.querySelector('#vbCount');
  const statusEl = container.querySelector('#vbStatus');
  const dictState = container.querySelector('#vbDictState');
  const dictBtn = container.querySelector('#vbDictDownload');
  const dictProgress = container.querySelector('#vbDictProgress');
  let rows = [];
  let dictBusy = false;

  /** 顶部离线词典卡：IDB 已缓存片数 → 状态/按钮文案。 */
  async function refreshDictCard() {
    const cached = await cachedPartCount();
    const complete = cached >= DICT_PART_TOTAL;
    dictState.textContent = complete
      ? '完整离线已就绪'
      : cached > 0 ? `已缓存 ${cached}/${DICT_PART_TOTAL} 片` : '未下载';
    if (!dictBusy) {
      dictBtn.disabled = complete;
      dictBtn.textContent = complete ? '已就绪' : '下载离线词典（约 8MB，建议 WiFi）';
    }
    return cached;
  }

  async function onDownloadDict() {
    if (dictBusy) return;
    dictBusy = true;
    dictBtn.disabled = true;
    dictProgress.textContent = '准备下载…';
    try {
      await downloadFullDict((done, total) => {
        const pct = Math.round((done / total) * 100);
        dictProgress.textContent = `${pct}%（${done}/${total}）`;
        dictBtn.textContent = `下载中 ${pct}%`;
      });
      toast('离线词典已就绪，无网络也能查词');
      dictProgress.textContent = '';
    } catch (err) {
      toastErr(err);
      dictProgress.textContent = '下载失败，可重试';
    }
    dictBusy = false;
    await refreshDictCard().catch(() => {});
  }

  dictBtn.addEventListener('click', onDownloadDict);
  refreshDictCard().catch(() => {
    dictState.textContent = '状态未知';
  });

  // 清理注册先于下方任何 await：listAllVocab 拉取期间切路由时，
  // 下一页的 setDestroy 不至于被本页迟到的注册覆盖。
  // 切页停掉还没读完的发音。
  setDestroy(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  });

  const state = getVocabCloudState();
  if (state.fallback) {
    statusEl.hidden = false;
    statusEl.textContent = `云端不可达，当前显示本地缓存${state.error ? `（${state.error}）` : ''}`;
  }

  function renderList() {
    count.textContent = `${rows.length} 词`;
    if (!rows.length) {
      list.innerHTML = `<section class="card"><p class="empty">
        还没有收藏生词。<br><span class="small">去精听页点英文单词查词，再点 ☆ 收藏，就会出现在这里；划选短语也可收藏。</span>
        <br><a class="btn btn-sm" style="text-decoration:none;margin-top:10px" href="#/library">去文库挑一篇</a></p></section>`;
      return;
    }
    list.innerHTML = groupsOf(rows).map((group) => `
      <section>
        <h3 class="card-title" style="margin:4px 0 8px">📅 ${esc(group.day)}
          <span class="small muted">${group.rows.length} 词</span></h3>
        ${group.rows.map(renderItem).join('')}
      </section>
    `).join('');

    list.querySelectorAll('.vb-speak').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('[data-word]');
        const episodeId = card?.dataset.episode;
        const word = card?.dataset.word;
        if (!episodeId || !word) return;
        const row = rows.find(
          (r) => String(r.episode_id) === String(episodeId) && r.word === word,
        );
        if (!row) return;
        speak(row.word, row.us || !row.uk ? 'us' : 'uk');   // 有美音标→en-US；仅英音标→en-GB；都无→默认 en-US
      });
    });

    list.querySelectorAll('.vb-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('[data-word]');
        const episodeId = card?.dataset.episode;
        const word = card?.dataset.word;
        if (!episodeId || !word) return;
        btn.disabled = true;
        try {
          await removeVocab(episodeId, word);
          rows = rows.filter(
            (r) => !(String(r.episode_id) === String(episodeId) && r.word === word),
          );
          renderList();
          toast(`已删除生词：${word}`);
        } catch (err) {
          btn.disabled = false;
          toastErr(err);
        }
      });
    });
  }

  try {
    rows = await listAllVocab();
    if (!Array.isArray(rows)) rows = [];
  } catch (err) { toastErr(err); }
  renderList();
}
