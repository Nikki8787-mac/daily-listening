// 内容管理页：文章展示 + 句首/句尾时间校正（可编辑保存）。时间轴编辑器默认折叠，点开才加载/编辑。
// BBC 栏目同步：POST /api/ingestion/sync（服务端抓栏目页批量导入，返回真实统计；
//   栏目级失败为 HTTP 502，detail 为 {message, stats}，原样展示不掩盖）。
//   配置显示：GET /api/ingestion/config（auto_fetch / collection_url / fetch_limit）；
//   自动同步开关：PUT /api/ingestion/config（{auto_fetch}），点击切换后重渲染。
// 音频/PDF 上传：POST /api/episodes/{id}/assets?kind=audio|pdf（multipart 字段 file），
// 成功后重新拉取 lesson 刷新附件；上传的文件由后端放在 /uploads 静态挂载下。
// 最近导入记录：GET /api/ingestion/runs（前端只保留当天记录再渲染，仅显示最近 10 条）。
// AI 补全（DeepSeek，仅手动触发，不自动调用）：GET /api/episodes/{id}/ai-status 返回缺项
// （has_zh/has_exercises/has_glossary + counts）渲染「⚠ 待补全」徽标；POST /api/episodes/{id}/ai-complete
// 一次性生成中文翻译/听力理解题/词库。api.js 不在本功能改动范围，这两个端点用原生 fetch
// 直连同源后端（学生模式 static pack 无此端点，管理页仅教师使用）。
// 粘贴文本导入（2026-11 用户定案：OCR 不准确，入口换为粘贴文本；后端 pdf-ocr/pdf-build
// 路由保留未删，仅管理页不再提供入口）：POST /api/ingestion/text-build（JSON {text, title?}）
// → 服务端按空行分段（保留原始段落，每段一个 sentence）→ DeepSeek 生成段落中文/
// 听力题/词库并建篇（source='text'）。同样走原生 fetchAiJson；失败原样展示服务端真实原因。

import { api } from '../api.js';
import { esc, msToSecStr, toast, toastErr, originalBadge } from '../util.js';
import { setDestroy } from '../state.js';

const RUN_BADGE = {
  success: ['badge-teal', '成功'],
  duplicate: ['badge-yellow', '重复'],
  failed: ['badge-red', '失败'],
  rejected: ['badge-pink', '拒绝'],
};

const DOUBAO_PROMPT = `请从这份 PDF 里提取所有英语短文，整理成纯文本发给我。要求：

1. 把文件中所有短文都完整提取出来，一篇都不能漏；广告、插图、页眉页脚、页码、习题、中文译文不要。
2. 每篇短文必须带标题：第一行是标题（原文标题原样保留），标题后空一行再接正文。
3. 严格保留原文的段落划分：段落之间空一行。空行代表段落边界，一个空行都不能丢。
4. 每段段首按标准格式留出空格缩进（段首缩进 4 个空格）。
5. 段落内部是连续文字：把 PDF 每行末尾的强制换行合并掉，不要段首编号、项目符号。
6. 原样保留英文拼写、大小写和标点：不要改写、不要翻译、不要总结、不要"修正"原文。
7. 篇与篇之间用单独一行「==========」分隔，方便我逐篇复制。
8. 只输出整理后的文本，不要任何解释、开场白或结尾语。

输出格式示例：
第一篇标题

    第一段正文……

    第二段正文……

==========

第二篇标题

    第一段正文……`;

/** 栏目同步统计 → 两行摘要（计数行 + 失败明细行，失败明细原样展示）。 */
function syncStatsHtml(s) {
  const counts = `<p class="small">栏目发现 ${s.discovered ?? 0} 篇 · 尝试导入 ${s.attempted ?? 0} 篇 · `
    + `新入库 <b>${s.imported ?? 0}</b> · 重复跳过 ${s.duplicates ?? 0} · 失败 ${s.failed ?? 0}</p>`;
  const errors = Array.isArray(s.errors) ? s.errors : [];
  const ids = Array.isArray(s.episodes) ? s.episodes : [];
  const idLine = ids.length
    ? `<p class="small muted">本次入库：<a href="#/study/${esc(ids[0])}">${esc(ids[0])}</a>${ids.length > 1 ? ` 等 ${ids.length} 篇` : ''}</p>`
    : '';
  const errLine = errors.length
    ? `<p class="small" style="color:var(--red)">${errors.map((e) => esc((e.url || '') + '　' + (e.error || ''))).join('<br>')}</p>`
    : '';
  return counts + idLine + errLine;
}

function runsTable(items) {
  if (!items.length) return '<p class="empty small">今天暂无导入记录</p>';
  return `
    <div style="overflow-x:auto">
      <table class="timetable">
        <thead><tr><th>时间</th><th>状态</th><th>URL / 消息</th></tr></thead>
        <tbody>
          ${items.map((r) => {
            const [cls, label] = RUN_BADGE[r.status] || ['', r.status];
            return `<tr>
              <td style="white-space:nowrap">${esc((r.created_at || '').slice(5, 16).replace('T', ' '))}</td>
              <td><span class="badge ${cls}">${esc(label)}</span></td>
              <td class="small">${esc((r.url || '') + '　' + (r.message || ''))}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

export async function render(container) {
  let list;
  try {
    list = (await api.episodes({ limit: 200 })).items;
  } catch (err) {
    container.innerHTML = `<section class="card"><p>加载失败：${esc(err.message)}</p></section>`;
    return;
  }

  container.innerHTML = `
    <section class="card" id="editorSummary" style="cursor:pointer">
      <div class="row-between">
        <span class="card-title" style="margin:0">⏱ 时间轴编辑器 · <span id="editorSummaryTitle"></span></span>
        <span id="editorSummaryChevron" class="small muted">点开编辑 ▸</span>
      </div>
    </section>

    <div id="editorZone" hidden>
      <section class="card">
        <h2 class="card-title">🗂 内容管理</h2>
        <div class="row">
          <select id="epSel" style="flex:1">
            ${list.length
              ? list.map((e) => `<option value="${esc(e.id)}">${esc(e.title)}（${e.sentence_count}句）</option>`).join('')
              : '<option value="">库中暂无内容</option>'}
          </select>
          <button class="btn btn-sm" id="btnReload">刷新</button>
        </div>
        <p class="small muted" style="margin-top:8px">时间支持「秒（如 2.6）」或「分:秒（如 0:02.6）」，改完点保存才生效。</p>
      </section>

      <div id="detailArea"></div>
    </div>

    <section class="card">
      <h3 class="card-title">🔗 文章链接导入</h3>
      <p class="small muted">粘贴单篇文章链接即时导入（21世纪报 VIP 墙内文章正文不可获取，会明确提示）。</p>
      <div class="row" style="margin-top:8px">
        <select id="importSource" style="width:130px">
          <option value="bbc">BBC 随身英语</option>
          <option value="i21st">21世纪英文报</option>
        </select>
        <input id="importUrl" type="text" class="tr-input" style="flex:1"
               placeholder="https://paper.i21st.cn/story/189586.html 或 BBC 文章页 URL">
        <button class="btn btn-sm btn-primary" id="btnImport">导入</button>
      </div>
      <div id="importResult" style="margin-top:10px"></div>
    </section>

    <section class="card">
      <h3 class="card-title">BBC 栏目同步</h3>
      <p class="small muted" id="syncConfig">同步配置加载中…</p>
      <div class="row">
        <button class="btn btn-sm btn-primary" id="btnSync">立即同步BBC栏目</button>
        <span class="small muted">抓取真实栏目页并批量导入新文章（重复自动跳过）。</span>
      </div>
      <div id="syncResult" style="margin-top:10px"></div>
    </section>

    <section class="card">
      <h3 class="card-title">AI 补全（DeepSeek）</h3>
      <p class="small muted">为自动导入的 BBC 篇目一键补齐缺失项：句级/行级中文翻译、听力理解题、词汇表。
        点击「AI 生成」才调用 API（每篇约几分钱）；已有人工内容不会被覆盖。</p>
      <div class="row">
        <select id="aiEpSel" style="flex:1"></select>
        <button class="btn btn-sm btn-primary" id="btnAiComplete">✨ AI 生成</button>
      </div>
      <div id="aiStatus" style="margin-top:8px"></div>
      <div id="aiResult" style="margin-top:8px"></div>
    </section>

    <section class="card">
      <h3 class="card-title">📝 粘贴文本（AI 解析并生成）</h3>
      <p class="small muted">粘贴英文课文原文（段落之间用空行分隔，空行 = 段落边界，精听保留原始段落分组）；
        可选填标题，缺省取首段前缀。点「AI 解析并生成」由 DeepSeek 生成段落中文、听力理解题、词库并建篇。</p>
      <input type="text" id="textBuildTitle" placeholder="标题（可选）" style="width:100%;margin-top:8px">
      <textarea id="textBuildText" rows="10" placeholder="在此粘贴英文课文原文…&#10;&#10;段与段之间留一个空行（空行 = 段落边界）"
                style="width:100%;margin-top:8px"></textarea>
      <div class="row" style="margin-top:8px">
        <button class="btn btn-sm btn-primary" id="btnTextBuild">AI 解析并生成</button>
        <button type="button" class="btn btn-sm" id="btnDoubaoPrompt">📋 豆包提示词</button>
        <span class="small muted">真实调用 DeepSeek（约 30-120 秒）：逐段中文 + 听力题 + 词库并入库。</span>
      </div>
      <div id="doubaoPromptBox" hidden style="margin-top:8px">
        <p class="small muted">复制下面的提示词 → 打开豆包 → 上传 PDF 并粘贴发送 → 豆包会输出全部短文（每篇带标题、篇间 ======== 分隔）→ 每次导入一篇：标题行填上方标题框，其余正文贴入下方输入框（段首缩进会被系统自动清除，不用手动删）。</p>
        <pre id="doubaoPromptPre" style="white-space:pre-wrap;background:var(--surface-2, #f5f5f5);border:1px solid var(--border-2, #e2d3b3);padding:10px;border-radius:6px;font-size:13px;user-select:text;margin:6px 0 0"></pre>
        <div class="row" style="margin-top:6px"><button type="button" class="btn btn-sm" id="btnCopyDoubao">一键复制</button></div>
      </div>
      <div id="textBuildResult" style="margin-top:8px"></div>
    </section>

    <section class="card">
      <div class="row-between">
        <h3 class="card-title" style="margin:0">最近导入记录</h3>
        <button class="btn btn-sm" id="btnRuns">刷新记录</button>
      </div>
      <div id="runsArea" style="margin-top:8px"></div>
    </section>

    <section class="card">
      <h3 class="card-title">音频 / PDF 上传（当前选中篇目）</h3>
      <p class="small muted">服务端限制：音频 mp3/m4a/wav/aac ≤50MB；PDF ≤20MB。同类文件重复上传会替换旧的。</p>
      <div class="row">
        <input type="file" id="audioFile" accept=".mp3,.m4a,.wav,.aac" style="flex:1;min-width:160px">
        <button class="btn btn-sm btn-teal" id="btnUpAudio">上传音频</button>
        <span class="small" id="audioProg"></span>
      </div>
      <div id="audioOut" class="small" style="margin:6px 0 12px"></div>
      <div class="row">
        <input type="file" id="pdfFile" accept=".pdf" style="flex:1;min-width:160px">
        <button class="btn btn-sm btn-yellow" id="btnUpPdf">上传PDF</button>
        <span class="small" id="pdfProg"></span>
      </div>
      <div id="pdfOut" class="small" style="margin-top:6px"></div>
    </section>
  `;

  const sel = container.querySelector('#epSel');
  const area = container.querySelector('#detailArea');
  const current = () => sel.value;

  // 时间轴编辑器默认折叠：editorOpen 为展开态；loadedFor 记录已加载详情的篇目；episodes 供摘要行取标题/句数
  let editorOpen = false;
  let loadedFor = null;
  let episodes = list;
  let waveformHandle = null;  // 当前波形编辑器实例；loadDetail 重建前先销毁，防旧 audio/监听器泄漏
  let loadSeq = 0;            // loadDetail 序号：丢弃过期动态 import 迟到后的挂载/报错

  /** 更新摘要行：篇目标题（库为空时提示），chevron 随展开态切换。 */
  function updateSummary() {
    const it = episodes.find((e) => e.id === current());
    container.querySelector('#editorSummaryTitle').textContent = it ? `${it.title}（${it.sentence_count}句）` : '库中暂无内容';
    container.querySelector('#editorSummaryChevron').textContent = editorOpen ? '收起 ▾' : '点开编辑 ▸';
  }

  /** 点击摘要行展开/收起编辑区；首次展开（或详情未加载/篇目已变）时才拉详情。 */
  async function toggleEditor() {
    editorOpen = !editorOpen;
    container.querySelector('#editorZone').hidden = !editorOpen;
    updateSummary();
    if (editorOpen && (!area.innerHTML || loadedFor !== current())) await loadDetail();
  }

  // ---------- 篇目详情（含时间轴编辑） ----------
  async function loadDetail() {
    const episodeId = current();
    const token = ++loadSeq;
    if (!episodeId) {
      waveformHandle?.destroy();
      waveformHandle = null;
      area.innerHTML = '<section class="card"><p class="empty">没有可选内容</p></section>';
      return;
    }
    let lesson;
    try {
      lesson = await api.lesson(episodeId);
    } catch (err) { toastErr(err); return; }
    if (token !== loadSeq) return;  // 期间已有更新的 loadDetail 发起，丢弃过期结果，避免误销毁新实例
    waveformHandle?.destroy();  // 重建 area 前先销毁旧波形编辑器（audio 监听/RAF/AudioContext）
    waveformHandle = null;
    loadedFor = episodeId;  // 记录已加载篇目，供展开时惰性加载判断
    const { episode, sentences, exercises, assets } = lesson;

    const assetLine = `
      <p class="small muted" style="margin-top:8px">当前附件：
        ${assets.audio
          ? `音频 <a href="${esc(assets.audio.url)}" target="_blank">${esc(assets.audio.url)}</a>`
          : '音频无'}
         ·
        ${assets.pdf
          ? `PDF <a href="${esc(assets.pdf.url)}" target="_blank">${esc(assets.pdf.url)}</a>`
          : 'PDF 无'}
      </p>`;

    area.innerHTML = `
      <section class="card">
        <div class="row-between">
          <h3 class="card-title">${esc(episode.title)} ${originalBadge(episode.is_original)}</h3>
          <button class="btn btn-sm btn-primary" id="btnSaveTiming" ${sentences.length ? '' : 'disabled'}>保存时间轴</button>
        </div>
        <p class="muted small">${esc(episode.title_zh)} · ${esc(episode.description_zh || '')}</p>
        ${assetLine}
        ${sentences.length ? `
          <div style="overflow-x:auto">
            <table class="timetable">
              <thead><tr><th>#</th><th>英文</th><th>句首(秒)</th><th>句尾(秒)</th><th>状态</th></tr></thead>
              <tbody>
                ${sentences.map((s) => `
                  <tr data-sid="${s.id}">
                    <td>${s.idx + 1}</td>
                    <td>${esc(s.en)}<br><span class="muted small">${esc(s.zh)}</span></td>
                    <td><input type="text" data-field="start" value="${msToSecStr(s.start_ms)}"></td>
                    <td><input type="text" data-field="end" value="${msToSecStr(s.end_ms)}"></td>
                    <td class="small muted">${esc(s.timing_note || '')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : '<p class="empty">该集没有句子</p>'}
        <div id="timingResult"></div>
      </section>

      <div id="waveformArea"></div>

      <section class="card" ${exercises.length ? '' : 'hidden'}>
        <h3 class="card-title">练习（只读）</h3>
        ${exercises.map((ex, i) => `
          <p><b>${i + 1}.</b> [${esc(ex.type)}] ${esc(ex.question)}
             <span class="muted small">${esc(ex.question_zh)}</span></p>`).join('')}
      </section>
    `;

    // 标记脏行
    area.querySelectorAll('input[data-field]').forEach((input) => {
      input.addEventListener('input', () => input.closest('tr').classList.add('dirty'));
    });

    area.querySelector('#btnSaveTiming').addEventListener('click', async () => {
      const items = [];
      area.querySelectorAll('tr[data-sid]').forEach((tr) => {
        if (!tr.classList.contains('dirty')) return;
        items.push({
          sentence_id: Number(tr.dataset.sid),
          start_ms: tr.querySelector('[data-field="start"]').value.trim(),
          end_ms: tr.querySelector('[data-field="end"]').value.trim(),
        });
      });
      if (!items.length) { toast('没有改动，无需保存'); return; }
      try {
        const res = await api.saveTiming(episodeId, items);
        const out = area.querySelector('#timingResult');
        out.innerHTML = `<p class="small">✅ 已更新 ${res.updated} 条` +
          (res.errors.length ? `；<span class="badge badge-red">${res.errors.length} 条失败</span>` : '') + '</p>' +
          (res.errors.length ? `<p class="small" style="color:var(--red)">${res.errors.map(esc).join('<br>')}</p>` : '');
        toast(`时间轴已保存（${res.updated} 条）`);
        await loadDetail();  // 重新拉取，回显服务端确认值
      } catch (err) { toastErr(err); }
    });

    // ---- 波形编辑器接入 ----
    // 扁平化 sentences[].lines 供组件使用：不改动原 lesson 对象；
    // idx 重写为全篇递增（组件按 idx 排序，段落内 idx 从 0 会乱序），
    // 附 sentence_id/paragraph_idx 供段落分组（component paragraphGroupIds 优先 sentence_id）。
    let seq = 0;
    const flat = [];
    for (const s of sentences) {
      for (const l of s.lines || []) {
        flat.push({ ...l, idx: seq++, sentence_id: s.id, paragraph_idx: s.idx });
      }
    }
    const editorLesson = { ...lesson, lines: flat };

    // 动态 import 后挂载；无音频也挂载（点「加载波形」时组件如实显示真实错误）
    import('./waveform-editor.js')
      .then((mod) => {
        if (token !== loadSeq || waveformHandle) return;  // 详情已重建或重复导入时丢弃
        const host = area.querySelector('#waveformArea');
        if (!host) return;
        waveformHandle = mod.mountWaveformEditor(host, {
          episodeId,
          lesson: editorLesson,
          onSaved: async (result) => {
            const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
            if (warnings.length) toast(`已保存，注意 ${warnings.length} 条警告`);
            await loadDetail();  // 重拉 Lesson；loadDetail 会销毁并重建波形编辑器
            // 重建后的容器里保留上次保存的警告，避免刷新把提示完全冲掉
            if (warnings.length) {
              const out = area.querySelector('#timingResult');
              if (out) {
                out.innerHTML = `<p class="small" style="color:#9a6b00">上次保存警告（${warnings.length}）：<br>`
                  + `${warnings.map((w) => esc(w)).join('<br>')}</p>`;
              }
            }
          },
        });
      })
      .catch((err) => {
        console.error('waveform-editor import failed:', err);
        if (token !== loadSeq || waveformHandle) return;
        const host = area.querySelector('#waveformArea');
        if (host) {
          host.innerHTML = `<section class="card"><p class="small" style="color:var(--red)">`
            + `波形编辑器加载失败：${esc(err?.message || err)}</p></section>`;
        }
      });
  }

  /** 重建篇目下拉；selectId 存在则选中它；摘要行同步更新，仅展开状态下刷新详情。 */
  async function refreshEpisodes(selectId = null) {
    try {
      const res = await api.episodes({ limit: 200 });
      episodes = res.items;
      if (!res.items.length) {
        sel.innerHTML = '<option value="">库中暂无内容</option>';
        refreshAiSelect();
        updateSummary();
        loadedFor = null;
        if (editorOpen) await loadDetail();
        return;
      }
      sel.innerHTML = res.items
        .map((e) => `<option value="${esc(e.id)}">${esc(e.title)}（${e.sentence_count}句）</option>`).join('');
      const wanted = selectId && res.items.some((e) => e.id === selectId) ? selectId : res.items[0].id;
      sel.value = wanted;
      refreshAiSelect();
    } catch (err) { toastErr(err); return; }
    updateSummary();
    loadedFor = null;  // 列表已重建，强制下次展开时重新拉取详情
    if (editorOpen) await loadDetail();
  }

  // ---------- 最近导入记录 ----------
  async function loadRuns() {
    const runsArea = container.querySelector('#runsArea');
    try {
      const res = await api.ingestionRuns();
      const today = new Date();  // created_at 为 ISO UTC，转 Date 后按本地时区年月日与今天比较
      const items = res.items.filter((r) => {
        const d = new Date(r.created_at);
        return !Number.isNaN(d.getTime())
          && d.getFullYear() === today.getFullYear()
          && d.getMonth() === today.getMonth()
          && d.getDate() === today.getDate();
      }).slice(0, 10);
      runsArea.innerHTML = runsTable(items);
    } catch (err) {
      runsArea.innerHTML = `<p class="small" style="color:var(--red)">记录加载失败：${esc(err.message)}</p>`;
    }
  }

  container.querySelector('#btnRuns').addEventListener('click', loadRuns);

  // ---------- BBC 栏目同步 ----------
  const syncResult = container.querySelector('#syncResult');
  const syncConfigEl = container.querySelector('#syncConfig');
  let syncCfg = null;

  function renderSyncConfig(cfg) {
    syncCfg = cfg;
    const on = !!cfg.auto_fetch;
    const desc = on
      ? `每小时检查栏目最新 ${esc(String(cfg.fetch_limit))} 篇，有新文章才自动导入`
      : '不会自动导入 BBC 文章；「立即同步BBC栏目」仍可手动使用';
    syncConfigEl.innerHTML = `自动同步：<span class="badge ${on ? 'badge-teal' : 'badge-yellow'}">${on ? '已开启' : '已关闭'}</span>`
      + ` <button type="button" class="btn btn-sm" id="btnAutoFetch">${on ? '关闭自动同步' : '开启自动同步'}</button><br>`
      + `<span class="muted">${desc}</span><br>`
      + `<span class="muted">栏目：${esc(cfg.collection_url || '')}</span>`;
    syncConfigEl.querySelector('#btnAutoFetch').addEventListener('click', toggleAutoFetch);
  }

  async function toggleAutoFetch() {
    const btn = syncConfigEl.querySelector('#btnAutoFetch');
    if (!syncCfg || !btn || btn.disabled) return;
    const next = !syncCfg.auto_fetch;
    btn.disabled = true;
    btn.textContent = '处理中…';
    try {
      const updated = await api.updateIngestionConfig({ auto_fetch: next });
      renderSyncConfig(updated);
      toast(next ? '已开启自动同步' : '已关闭自动同步，不再自动导入 BBC 文章');
    } catch (err) {
      toastErr(err);
      // 失败保持原状态：仅恢复按钮可用与原文案
      btn.disabled = false;
      btn.textContent = next ? '开启自动同步' : '关闭自动同步';
    }
  }

  async function loadSyncConfig() {
    try {
      renderSyncConfig(await api.ingestionConfig());
    } catch (err) {
      syncConfigEl.innerHTML = `<span class="small" style="color:var(--red)">配置加载失败：${esc(err.message)}</span>`;
    }
  }

  // 单篇链接导入（来源：BBC / 21世纪报）
  const importResult = container.querySelector('#importResult');
  container.querySelector('#btnImport').addEventListener('click', async () => {
    const btn = container.querySelector('#btnImport');
    const url = container.querySelector('#importUrl').value.trim();
    const source = container.querySelector('#importSource').value;
    if (!url) { importResult.innerHTML = '<p class="small" style="color:var(--red)">请先粘贴文章链接</p>'; return; }
    btn.disabled = true;
    btn.textContent = '导入中…';
    importResult.innerHTML = '<p class="small muted">抓取并解析页面…</p>';
    try {
      const res = source === 'i21st' ? await api.i21stImport(url) : await api.bbcImport(url);
      if (res && res.existing) {
        importResult.innerHTML = `<p class="small">✅ 已存在（episode ${esc(res.episode_id)}），未重复导入。</p>`;
      } else {
        const audioTip = res && res.audio_localized === false ? '；⚠ 音频下载失败（可稍后重试或手动上传）' : '';
        importResult.innerHTML = `<p class="small">✅ 导入成功 episode ${esc(res.episode_id)}${esc(audioTip)}</p>`;
      }
      refreshEpisodes && refreshEpisodes();
    } catch (err) {
      importResult.innerHTML = `<p class="small" style="color:var(--red)">导入失败：${esc(err.message)}</p>`;
    } finally {
      btn.disabled = false;
      btn.textContent = '导入';
    }
  });

  container.querySelector('#btnSync').addEventListener('click', async () => {
    const btn = container.querySelector('#btnSync');
    btn.disabled = true;
    syncResult.innerHTML = '<p class="small muted">同步中…（真实网络请求，逐篇抓取，可能需要较长时间）</p>';
    try {
      const res = await api.bbcSync();
      syncResult.innerHTML = `<p class="small">✅ 同步完成</p>${syncStatsHtml(res)}`;
      toast(res.imported ? `BBC 栏目同步完成，新导入 ${res.imported} 篇` : '同步完成，没有新文章入库');
      if (res.episodes && res.episodes.length) await refreshEpisodes(res.episodes[0]);
    } catch (err) {
      // 栏目级失败为 HTTP 502，detail = {message, stats}；把服务端真实原因和已收集统计原样展示
      const detail = err.data && err.data.detail;
      const isObj = detail && typeof detail === 'object';
      const message = isObj ? detail.message : err.message;
      syncResult.innerHTML = `
        <p class="small" style="color:var(--red)">同步失败（HTTP ${err.status ?? '—'}）：${esc(message || '')}</p>
        ${isObj && detail.stats ? syncStatsHtml(detail.stats) : ''}
        <p class="small muted">以上为服务端返回的真实原因，未做任何掩盖。</p>`;
      toastErr(err);
    } finally {
      btn.disabled = false;
      await loadRuns();
    }
  });

  // ---------- 音频 / PDF 上传 ----------
  function wireUpload(kind) {
    const fileInput = container.querySelector(kind === 'audio' ? '#audioFile' : '#pdfFile');
    const btn = container.querySelector(kind === 'audio' ? '#btnUpAudio' : '#btnUpPdf');
    const prog = container.querySelector(kind === 'audio' ? '#audioProg' : '#pdfProg');
    const out = container.querySelector(kind === 'audio' ? '#audioOut' : '#pdfOut');

    btn.addEventListener('click', async () => {
      const episodeId = current();
      if (!episodeId) { toast('先在上方选择篇目'); return; }
      const file = fileInput.files && fileInput.files[0];
      if (!file) { toast(kind === 'audio' ? '先选择音频文件' : '先选择 PDF 文件'); return; }
      btn.disabled = true;
      out.innerHTML = '';
      prog.textContent = '上传中 0%';
      try {
        const res = await api.uploadAsset(episodeId, kind, file, (p) => { prog.textContent = `上传中 ${p}%`; });
        prog.textContent = '100%';
        out.innerHTML = `
          <span class="badge badge-teal">上传成功</span>
          <a href="${esc(res.local_path)}" target="_blank">${esc(res.local_path)}</a>
          （${(res.size_bytes / 1024).toFixed(1)} KB）`;
        toast(kind === 'audio' ? '音频已上传并挂到该篇' : 'PDF 已上传并挂到该篇');
        await loadDetail();  // 成功后重新拉取 lesson，刷新附件显示
      } catch (err) {
        prog.textContent = '';
        out.innerHTML = `<span style="color:var(--red)">上传失败（HTTP ${err.status ?? '—'}）：${esc(err.message)}</span>`;
      } finally {
        btn.disabled = false;
      }
    });
  }
  wireUpload('audio');
  wireUpload('pdf');

  // ---------- AI 补全（DeepSeek） ----------
  // api.js 不在本功能改动范围：这两个端点用原生 fetch（错误结构与 api.js request 保持一致）。
  const aiSel = container.querySelector('#aiEpSel');
  const aiStatusEl = container.querySelector('#aiStatus');
  const aiResultEl = container.querySelector('#aiResult');
  const AI_GEN_LABEL = '✨ AI 生成';
  let aiStatusSeq = 0;  // loadAiStatus 序号：只认最新一次请求的结果

  /** 重建 AI 补全下拉（保留当前选中项；refreshEpisodes 后同步刷新）。 */
  function refreshAiSelect() {
    if (!aiSel) return;
    const prev = aiSel.value;
    aiSel.innerHTML = episodes.length
      ? episodes.map((e) => `<option value="${esc(e.id)}">${esc(e.title)}（${e.sentence_count}句）</option>`).join('')
      : '<option value="">库中暂无内容</option>';
    if (prev && episodes.some((e) => e.id === prev)) aiSel.value = prev;
  }

  async function fetchAiJson(path, options) {
    const res = await fetch(path, options);
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 响应保持 null */ }
    if (!res.ok) {
      const msg = (data && (data.detail || data.message)) || `HTTP ${res.status}`;
      const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /** ai-status → 缺项徽标：全部齐 → 绿「已完整」；否则红「⚠ 待补全」+ 逐项徽标。 */
  function aiStatusHtml(st) {
    const items = [
      ['中文翻译', st.has_zh],
      ['听力理解题', st.has_exercises],
      ['词汇表', st.has_glossary],
    ];
    const counts = st.counts || {};
    const summary = counts.listening !== undefined
      ? `句级中文 ${counts.zh ?? 0}% · 听力题 ${counts.listening ?? 0} 道 · 词汇 ${counts.glossary ?? 0} 词`
      : '';
    if (items.every(([, ok]) => ok)) {
      return `<p class="small"><span class="badge badge-teal">✅ 该篇已完整</span>`
        + (summary ? ` <span class="muted">${esc(summary)}</span>` : '') + '</p>';
    }
    const missing = items.filter(([, ok]) => !ok).map(([label]) => label).join('、');
    const badges = items.map(([label, ok]) =>
      `<span class="badge ${ok ? 'badge-teal' : 'badge-yellow'}">${ok ? '✅' : '⚠'} ${esc(label)}</span>`).join(' ');
    return `<p class="small"><span class="badge badge-red">⚠ 待补全：缺${esc(missing)}</span></p>`
      + `<p class="small">${badges}${summary ? ` <span class="muted">${esc(summary)}</span>` : ''}</p>`;
  }

  async function loadAiStatus() {
    const id = aiSel.value;
    if (!id) { aiStatusEl.innerHTML = ''; return; }
    const seq = ++aiStatusSeq;  // 丢弃过期响应：快速切换篇目时只认最后一次
    try {
      const st = await fetchAiJson(`/api/episodes/${encodeURIComponent(id)}/ai-status`);
      if (seq !== aiStatusSeq || aiSel.value !== id) return;
      aiStatusEl.innerHTML = aiStatusHtml(st);
    } catch (err) {
      if (seq !== aiStatusSeq || aiSel.value !== id) return;
      aiStatusEl.innerHTML = `<p class="small" style="color:var(--red)">状态加载失败：${esc(err.message)}</p>`;
    }
  }

  container.querySelector('#btnAiComplete').addEventListener('click', async () => {
    const btn = container.querySelector('#btnAiComplete');  // 不用 event.currentTarget：await 后会置空
    const id = aiSel.value;
    if (!id) { toast('先选择要补全的篇目'); return; }
    btn.disabled = true;
    btn.textContent = '生成中…';
    aiResultEl.innerHTML = '<p class="small muted">生成中…（真实调用 DeepSeek，约 10-60 秒，请勿重复点击）</p>';
    try {
      const res = await fetchAiJson(`/api/episodes/${encodeURIComponent(id)}/ai-complete`, { method: 'POST' });
      const g = res.generated || {};
      const parts = [`中文 <b>${g.zh ?? 0}</b> 句`, `听力题 <b>${g.exercises ?? 0}</b> 道`, `词汇 <b>${g.glossary ?? 0}</b> 词`];
      if (g.lines) parts.push(`行级中文 <b>${g.lines}</b> 句`);
      aiResultEl.innerHTML = `
        <p class="small">✅ 补全完成：${parts.join(' · ')}${res.message ? `（${esc(res.message)}）` : ''}</p>
        <p class="small muted">模型 ${esc(res.model || 'deepseek-chat')} · 消耗 ${res.tokens_used ?? '—'} tokens。
          去<a href="#/study/${esc(id)}">学习页</a>或刷新文库即可查看新内容。</p>`;
      toast(res.message ? `AI 补全：${res.message}` : 'AI 补全完成，可到文库查看');
      await loadAiStatus();
      if (editorOpen && current() === id) await loadDetail();  // 编辑器正显示该篇时同步刷新详情
    } catch (err) {
      aiResultEl.innerHTML = `<p class="small" style="color:var(--red)">生成失败（HTTP ${err.status ?? '—'}）：${esc(err.message)}</p>
        <p class="small muted">以上为服务端返回的真实原因，未做掩盖。</p>`;
      toastErr(err);
    } finally {
      btn.disabled = false;
      btn.textContent = AI_GEN_LABEL;
    }
  });

  aiSel.addEventListener('change', () => {
    aiResultEl.innerHTML = '';
    loadAiStatus();
  });

  // ---------- 粘贴文本建篇（DeepSeek） ----------
  // 原「PDF 导入（Vision OCR）」卡入口换为粘贴文本（OCR 不准确）；后端 pdf-ocr/pdf-build
  // 路由保留未删，仅管理页不再提供入口。同 fetchAiJson 原生 fetch（错误结构同 api.js）。
  const doubaoBtn = container.querySelector('#btnDoubaoPrompt');
  const doubaoBox = container.querySelector('#doubaoPromptBox');
  const doubaoPre = container.querySelector('#doubaoPromptPre');
  doubaoBtn.addEventListener('click', () => {
    doubaoBox.hidden = !doubaoBox.hidden;
    if (!doubaoBox.hidden && !doubaoPre.textContent) {
      doubaoPre.textContent = DOUBAO_PROMPT;
    }
    doubaoBtn.textContent = doubaoBox.hidden ? '📋 豆包提示词' : '📋 收起提示词';
  });

  container.querySelector('#btnCopyDoubao').addEventListener('click', async () => {
    // 失焦场景（iframe/后台标签/刚切回窗口）writeText 会报 Document is not focused：
    // 先聚焦窗口重试一次；仍失败再退 execCommand；都不行引导手动复制
    const copyViaExec = () => {
      const ta = document.createElement('textarea');
      ta.value = DOUBAO_PROMPT;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { return document.execCommand('copy'); }
      finally { ta.remove(); }
    };
    try {
      try {
        await navigator.clipboard.writeText(DOUBAO_PROMPT);
      } catch {
        window.focus();
        await navigator.clipboard.writeText(DOUBAO_PROMPT);
      }
      toast('提示词已复制，去豆包粘贴');
    } catch {
      try {
        window.focus();
        if (!copyViaExec()) throw new Error('浏览器拒绝了自动复制，请在上方展示区手动选中复制');
        toast('提示词已复制，去豆包粘贴');
      } catch (err) {
        toastErr(err);
      }
    }
  });

  container.querySelector('#btnTextBuild').addEventListener('click', async () => {
    const btn = container.querySelector('#btnTextBuild');
    const out = container.querySelector('#textBuildResult');
    const text = container.querySelector('#textBuildText').value.trim();
    const title = container.querySelector('#textBuildTitle').value.trim();
    if (!text) { toast('先粘贴英文课文原文'); return; }
    btn.disabled = true;
    btn.textContent = '生成中…';
    out.innerHTML =
      '<p class="small muted">生成中…（DeepSeek 逐段中文 + 听力题 + 词库，约 30-120 秒，请勿重复点击）</p>';
    try {
      const res = await fetchAiJson('/api/ingestion/text-build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, title }),
      });
      if (res.existing) {
        out.innerHTML =
          `<p class="small"><span class="badge badge-yellow">重复</span> 该课文已入库：`
          + `<a href="#/study/${esc(res.episode_id)}">${esc(res.episode_id)}</a>（未重复生成）</p>`;
        toast('该课文已在库中，未重复生成');
        return;
      }
      const g = res.generated || {};
      out.innerHTML =
        `<p class="small">✅ 建篇成功：<a href="#/study/${esc(res.episode_id)}">${esc(res.episode_id)}</a>`
        + `${g.title_zh ? `「${esc(g.title_zh)}」` : ''} — 段落/句子 <b>${g.sentences ?? 0}</b>`
        + ` · 听力题 <b>${g.exercises ?? 0}</b> · 词汇 <b>${g.glossary ?? 0}</b></p>
        <p class="small muted">模型 ${esc(res.model || '')} · 消耗 ${res.tokens_used ?? '—'} tokens。`
        + ` 去<a href="#/library">文库</a>或<a href="#/study/${esc(res.episode_id)}">学习页</a>查看新课程。</p>`;
      toast('粘贴文本课程已生成，去文库查看');
      await refreshEpisodes(res.episode_id);
    } catch (err) {
      out.innerHTML =
        `<p class="small" style="color:var(--red)">生成失败（HTTP ${err.status ?? '—'}）：${esc(err.message)}</p>
         <p class="small muted">以上为服务端返回的真实原因，未做任何掩盖。</p>`;
      toastErr(err);
    } finally {
      btn.disabled = false;
      btn.textContent = 'AI 解析并生成';
    }
  });

  // ---------- 全局 ----------
  container.querySelector('#editorSummary').addEventListener('click', toggleEditor);
  sel.addEventListener('change', async () => {
    updateSummary();
    if (editorOpen) await loadDetail();
  });
  container.querySelector('#btnReload').addEventListener('click', async () => {
    await refreshEpisodes(current());
    toast('已刷新');
  });

  updateSummary();  // 初始摘要行取 list[0]；详情惰性加载，不自动拉取
  refreshAiSelect();
  await loadRuns();
  await loadSyncConfig();
  loadAiStatus();  // 不阻塞首屏：徽标异步补上

  // 路由切走时销毁波形编辑器（app.js 切页前已 runDestroy，不会覆盖其它页面的旧 destroy）
  setDestroy(() => {
    waveformHandle?.destroy();
    waveformHandle = null;
  });
}
