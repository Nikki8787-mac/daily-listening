// 逐句听写组件：草稿输入 → 提交判分 → 逐词 diff 渲染（对/错/漏/多）+ 提示 + 答案。

import { api } from './api.js';
import { esc, toast, toastErr } from './util.js';

function renderOps(ops) {
  return ops.map((op) => {
    const w = esc(op.word ?? '');
    if (op.status === 'ok') return `<span class="op">${w}</span>`;
    if (op.status === 'wrong') {
      return `<span class="op op-wrong">${w}<span class="draft">→${esc(op.draft ?? '')}</span></span>`;
    }
    if (op.status === 'missing') return `<span class="op op-missing">${w}</span>`;
    return `<span class="op op-extra">${esc(op.draft ?? w)}</span>`;
  }).join('');
}

export function mountDictation(container, sentence, { onSubmitted } = {}) {
  const last = sentence.last_attempt;
  container.innerHTML = `
    <div class="row">
      <input type="text" class="dic-input" placeholder="听音写句子（Enter 提交）"
             value="${esc(last ? last.draft : '')}" aria-label="听写草稿">
      <button class="btn btn-primary btn-sm dic-submit">提交判分</button>
      <button class="btn btn-sm dic-hint">提示</button>
      <button class="btn btn-sm dic-answer">看答案</button>
    </div>
    <p class="small muted dic-hintline" hidden></p>
    <p class="small dic-answerline" hidden></p>
    <div class="dic-result"></div>
  `;

  const input = container.querySelector('.dic-input');
  const hintline = container.querySelector('.dic-hintline');
  const answerline = container.querySelector('.dic-answerline');
  const result = container.querySelector('.dic-result');

  if (last) {
    result.innerHTML = `
      <p class="small muted">上次成绩：${Math.round(last.score * 100)}%（${esc(last.created_at?.slice(0, 16).replace('T', ' ') || '')}）</p>`;
  }

  const submit = async () => {
    const draft = input.value.trim();
    if (!draft) { toast('先听一遍，再写下你听到的句子'); return; }
    try {
      const res = await api.submitDictation(sentence.id, draft);
      result.innerHTML = `
        <p><span class="score-big">${Math.round(res.score * 100)}%</span>
           <span class="badge ${res.is_correct ? 'badge-teal' : 'badge-pink'}">${res.is_correct ? '全对' : '有出入'}</span></p>
        <div class="ops">${renderOps(res.ops)}</div>`;
      if (!res.is_correct) answerline.hidden = false;
      answerline.innerHTML = `<b>答案：</b>${esc(res.answer)}`;
      if (onSubmitted) onSubmitted(res);
    } catch (err) {
      toastErr(err);
    }
  };

  container.querySelector('.dic-submit').addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  container.querySelector('.dic-hint').addEventListener('click', () => {
    hintline.hidden = false;
    hintline.textContent = `提示（中文）：${sentence.zh}`;
  });

  container.querySelector('.dic-answer').addEventListener('click', () => {
    answerline.hidden = false;
    answerline.innerHTML = `<b>答案：</b>${esc(sentence.en)}`;
  });

  return {
    focus() { input.focus(); },
  };
}
