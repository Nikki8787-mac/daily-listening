// 五步训练进度（flow）：listening（听力理解）→ listen → cloze → shadow → recall。
// localStorage 乐观缓存 + api.saveTraining 云端持久化；
// 云端失败时本地保留并在下次 complete 时重试，UI 提示不阻塞。
// 软引导不锁步：goStep 任意跳转，nextIncomplete 只决定默认落点。

import { toast } from '../util.js';

export const TRAIN_STEPS = ['listening', 'listen', 'cloze', 'shadow', 'recall'];

/** 步骤展示名（完整版用于顶部 stepper，短版用于手机播放器紧凑步骤行）。 */
export const STEP_LABELS = {
  listening: '听力理解',
  listen: '精听',
  cloze: '听写',
  shadow: '跟读',
  recall: '复习',
};

export const STEP_SHORT_LABELS = {
  listening: '听力',
  listen: '精听',
  cloze: '听写',
  shadow: '跟读',
  recall: '复习',
};

const KEY_PREFIX = 'dl:training:flow:';

function storageKey(episodeId) {
  return `${KEY_PREFIX}${episodeId}`;
}

function emptyState(episodeId) {
  return { episodeId, steps: {}, updatedAt: null };
}

/** 只接受已知 step id 的合法记录，脏数据直接丢弃。 */
function sanitizeSteps(rawSteps) {
  const steps = {};
  const src = rawSteps && typeof rawSteps === 'object' ? rawSteps : {};
  TRAIN_STEPS.forEach((step) => {
    const rec = src[step];
    if (!rec || typeof rec !== 'object') return;
    let parsedDetail = rec.detail;
    if (typeof rec.detail === 'string') {
      try { parsedDetail = JSON.parse(rec.detail); } catch { parsedDetail = rec.detail; }
    }
    steps[step] = {
      done: Boolean(rec.done),
      at: typeof rec.at === 'string' ? rec.at : null,
      detail: parsedDetail && typeof parsedDetail === 'object' ? parsedDetail : (parsedDetail ?? null),
    };
  });
  return steps;
}

export function createFlow({ episodeId, api, onChange } = {}) {
  let state = emptyState(episodeId);
  let cloudDirty = false;   // 云端失败后置位，下次成功持久化清除

  try {
    const raw = localStorage.getItem(storageKey(episodeId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        state = {
          episodeId,
          steps: sanitizeSteps(parsed.steps),
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
        };
      }
    }
  } catch { /* localStorage 不可用 / 脏数据：用空状态 */ }

  const emit = (step) => {
    if (typeof onChange === 'function') {
      try { onChange(step, flow.state); } catch (err) { console.error('flow onChange 失败', err); }
    }
  };

  /** 云端持久化：失败只提示，不清本地。 */
  function persist() {
    state.updatedAt = new Date().toISOString();
    try { localStorage.setItem(storageKey(episodeId), JSON.stringify(state)); } catch { /* 容量满等：忽略 */ }
    if (!api || typeof api.saveTraining !== 'function') return;
    api.saveTraining(episodeId, JSON.stringify(state))
      .then(() => { cloudDirty = false; })
      .catch((err) => {
        cloudDirty = true;
        console.error('训练进度云端保存失败', err);
        toast(`进度已保存在本机，云端同步失败：${err.message || err}`);
      });
  }

  const flow = {
    /** 只读快照：{episodeId, steps:{step:{done,at,detail}}, updatedAt}。 */
    get state() { return state; },

    /** 用云端/外部数据合并覆盖本地（同步已完成记录，时间戳新者胜）。 */
    hydrate(data) {
      if (!data || typeof data !== 'object') return;
      let incoming = data;
      if (typeof data === 'string') {
        try { incoming = JSON.parse(data); } catch { return; }
      }
      const steps = sanitizeSteps(incoming.steps ?? incoming);
      let changed = false;
      TRAIN_STEPS.forEach((step) => {
        const remote = steps[step];
        const local = state.steps[step];
        if (!remote) return;
        if (!local || (remote.at && (!local.at || remote.at > local.at))) {
          state.steps[step] = remote;
          changed = true;
        }
      });
      if (changed) { persist(); emit(null); }
    },

    /** 标记步骤完成。detail 记录该步统计（计数 / 停留时长等）。 */
    complete(step, detail = {}) {
      if (!TRAIN_STEPS.includes(step)) return;
      state.steps[step] = {
        done: true,
        at: new Date().toISOString(),
        detail: detail && typeof detail === 'object' ? detail : { value: detail },
      };
      persist();
      emit(step);
    },

    /** 清除单步完成记录（重做该步）。 */
    reset(step) {
      if (!TRAIN_STEPS.includes(step)) return;
      delete state.steps[step];
      persist();
      emit(step);
    },

    /** 下一个未完成步 id；全部完成返回 null。 */
    nextIncomplete() {
      return TRAIN_STEPS.find((step) => !state.steps[step] || !state.steps[step].done) || null;
    },

    isDone(step) {
      const rec = state.steps[step];
      return Boolean(rec && rec.done);
    },

    /** 云端是否有未同步的变更（页面卸载前可提示）。 */
    get pendingCloudSave() { return cloudDirty; },

    /** 立即尝试云端同步（step 切换 / 卸载前调用）。 */
    flush() { persist(); },
  };

  return flow;
}
