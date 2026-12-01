// 听力理解步（训练第一步）：复用 exercise-panel.js 渲染 lesson.exercises 里 mode='listening' 的练习。
// 核心规则：提交前隐藏全部文稿（不渲染 rows 英文/中文，先听后答）；面板统一提交成功后
// 才出现「查看原文对照」按钮，点击展开双语 rows（点行 playRow 点读、点词 bindDictLookup 查词），
// 不自动跳转；完成按钮（面板 foot 右侧）→ completeStep('listening', 统计) → goStep('listen')。
// 空题组：面板空态明确提示，完成按钮直接带 0 分完成并进精听。
// 引擎/快捷键由核心（training.js + shortcuts.js）统一持有，本步不重复绑定。

import { savedWordsFor } from '../../vocab.js';
import { bindDictLookup } from '../../dict.js';
import { esc, toast } from '../../util.js';
import { mountExercisePanel } from '../exercise-panel.js';

/** 从 lesson.exercises 过滤听力理解题（mode==='listening'）。 */
export function pickListeningExercises(lesson) {
  const all = lesson && Array.isArray(lesson.exercises) ? lesson.exercises : [];
  return all.filter((ex) => ex && ex.mode === 'listening');
}

export function mount(ctx, host) {
  const exercises = pickListeningExercises(ctx.lesson);
  const startAt = Date.now();
  let unbindDict = null;

  host.innerHTML = `
    <div class="tr-listening">
      <div class="tr-ls-panel"></div>
      <div class="tr-ls-script"></div>
    </div>
  `;
  const panelHost = host.querySelector('.tr-ls-panel');
  const scriptEl = host.querySelector('.tr-ls-script');

  /** 提交成功后：先给「查看原文对照」按钮（文稿仍未渲染）；点击才展开双语 rows。 */
  function showRevealButton() {
    scriptEl.innerHTML = `
      <div class="tr-script">
        <div class="tr-script-reveal">
          <button class="btn btn-sm" data-role="reveal" type="button">查看原文对照</button>
          <span class="small muted">已提交，可对照原文回听</span>
        </div>
      </div>
    `;
    scriptEl.querySelector('[data-role="reveal"]').addEventListener('click', renderScript);
  }

  /** 展开原文对照：全量 rows（英文+中文），点行 playRow、点词查词。 */
  function renderScript() {
    const ttsNote = ctx.player && ctx.player.isTTS && ctx.player.isTTS();
    scriptEl.innerHTML = `
      <div class="tr-script">
        <div class="tr-script-head">
          <span class="tr-script-title">原文对照</span>
          <span class="small muted">${ttsNote ? 'TTS 模式：点句子朗读该句 · 点英文单词查词' : '点句子播放 · 点英文单词查词'}</span>
        </div>
        <div class="tr-rows tr-script-rows">
          ${ctx.rows.map((row) => `
            <div class="tr-row${row.playable ? '' : ' noplay'}" data-uid="${esc(row.uid)}">
              <div class="tr-row-main">
                <div class="tr-en">${esc(row.en)}</div>
                <div class="tr-zh">${esc(row.zh)}</div>
              </div>
            </div>`).join('')}
        </div>
      </div>
    `;
    const listEl = scriptEl.querySelector('.tr-script-rows');
    unbindDict = bindDictLookup(listEl, {
      getSavedWords: () => savedWordsFor(ctx.episode.id),
    });
    const onRowClick = (event) => {
      if (event.__dictLookup) return;   // 点词查义不触发行点读
      const target = event.target instanceof Element ? event.target : null;
      const el = target ? target.closest('.tr-row') : null;
      if (!el) return;
      const row = ctx.getRow(el.dataset.uid);
      if (!row) return;
      if (!row.playable) {
        toast('本句暂无音频时间信息，无法点读');
        return;
      }
      ctx.playRow(row);
    };
    listEl.addEventListener('click', onRowClick);
  }

  const panelCleanup = mountExercisePanel(panelHost, {
    player: ctx.player,
    audio: ctx.audio,
    range: ctx.range,
    api: ctx.api,
    questions: exercises,
    showTransport: true,
    // 听力理解步：隐藏题干中文提示（先听后答）；字号/主题控件已升级为顶栏全站控件（global-ui.js）
    hideQuestionZh: true,
    stepId: 'listening',
    doneLabel: '完成听力理解，进入精听 →',
    emptyText: '本集暂无听力理解题，可直接进入精听。',
    // 统一提交成功（面板锁定出分）后才允许揭示文稿
    onSubmitted: showRevealButton,
    // 完成按钮：写 flow 计数 → 进精听（不自动跳转，用户点按钮才走）
    onDone: (payload) => {
      const detail = payload && typeof payload === 'object'
        ? { ...payload, durationMs: Date.now() - startAt }
        : { durationMs: Date.now() - startAt };
      ctx.completeStep('listening', detail);
      ctx.goStep('listen');
    },
  });

  return function cleanup() {
    if (panelCleanup) {
      try { panelCleanup(); } catch (err) { console.error('听力理解面板清理失败', err); }
    }
    if (unbindDict) {
      unbindDict();
      unbindDict = null;
    }
    // 文稿行点击监听挂在 scriptEl 内部元素上，随 host 卸载销毁；无 document 级残留
  };
}
