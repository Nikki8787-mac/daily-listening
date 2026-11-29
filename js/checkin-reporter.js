// 学生端打卡打点器（零侵入）：不碰 training.js / steps / app.js，应用启动处接一行
// initCheckinReporter() 即生效。原理：共享 audio 单例（state.js）是训练页所有播放
// 的必经之路，在其 play/pause/ended 上按「实际流逝秒数」累计今日该篇时长；
// 今日累计达 30s 起以「今日累计总量」心跳上报（class-cloud.heartbeatCheckin 的
// merge 覆盖幂等，最多每 30s 一次）；播放中每 30s 结算一拍；篇目切换/离开训练
// 路由结算并 flush 旧篇；页面隐藏/关闭用 keepalive fetch 尽力送达。上报失败
// 静默，绝不打断学习。
//
// 日期口径：本地 YYYY-MM-DD（与服务端约定一致），跨天自动清空今日累计重算。

import { heartbeatCheckin, getCachedStudent } from './class-cloud.js';
import { SUPABASE_URL, SUPABASE_KEY } from './cloud.js';

// state.js 顶层 new Audio() 在 node --test（无 Audio 构造器）下会抛错：动态加载
// 并吞错，浏览器端拿到真实共享 audio；测试环境经 deps 注入假 audio。
let sharedAudio = null;
try {
  ({ audio: sharedAudio } = await import('./state.js'));
} catch { /* Node 测试环境：忽略，走 deps 注入 */ }

const MANIFEST_URL = './static-pack/manifest.json';
const REPORT_THRESHOLD_SEC = 30; // 今日累计达 30s 起报
const REPORT_MIN_GAP_MS = 30000; // 上报节流：最多每 30s 一次
const TICK_MS = 30000;           // 播放中的心跳节拍：每 30s 结算一次

/**
 * 纯函数：从 hash 解析训练路由。#/training/{episodeId}/{step} →
 * { episodeId, step }；step 可省略；非训练路由（含裸 #/training）→ null。
 */
export function parseEpisodeFromHash(hash) {
  const m = /^#\/training\/([\w-]+)(?:\/([\w-]*))?/.exec(String(hash || '').trim());
  return m ? { episodeId: m[1], step: m[2] || '' } : null;
}

/** 本地日期 YYYY-MM-DD（跨天/跨年以本地时区为准）。 */
function localDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function defaultGetHash() {
  try { return (globalThis.location && globalThis.location.hash) || ''; } catch { return ''; }
}

function defaultIsHidden() {
  try { return !!(typeof document !== 'undefined' && document.hidden); } catch { return false; }
}

/** 全局事件挂载：visibilitychange 挂 document，其余挂 window；不可用时返回空解绑。 */
function defaultAddListener(type, handler) {
  const target = type === 'visibilitychange' && typeof document !== 'undefined'
    ? document
    : (typeof globalThis.addEventListener === 'function' ? globalThis : null);
  if (!target || typeof target.addEventListener !== 'function') return () => {};
  target.addEventListener(type, handler);
  return () => target.removeEventListener(type, handler);
}

/**
 * 卸载场景的直连上报：与 class-cloud.heartbeatCheckin 同一 POST 形状，但 fetch
 * 带 keepalive:true（页面关闭后浏览器仍会尽力发出）。class-cloud.request 未导出
 * 且不收 keepalive，这里按其现行实现镜像（表结构见
 * backend/supabase-class-schema.sql）——字段/头有变需两处同改。
 */
async function defaultKeepaliveSend(fetchFn, payload) {
  try {
    const params = new URLSearchParams();
    params.set('on_conflict', 'student_token,episode_id,date');
    const headers = {
      apikey: SUPABASE_KEY,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation',
    };
    // 与 class-cloud 同款：旧版 anon JWT 才需要 Authorization 头。
    if (/^eyJ/.test(SUPABASE_KEY)) headers.Authorization = `Bearer ${SUPABASE_KEY}`;
    const res = await fetchFn(`${SUPABASE_URL}/rest/v1/checkins?${params}`, {
      method: 'POST',
      keepalive: true,
      headers,
      body: JSON.stringify(payload),
    });
    if (!res || !res.ok) return { ok: false };
    return payload; // merge 覆盖语义，行内容即 payload
  } catch {
    return { ok: false };
  }
}

/**
 * 创建打点器实例（initCheckinReporter 的实体；deps 可注入以便 node --test）。
 * 返回 { flushCheckin, todayStats, tick, stop, stopped }。
 */
export function createCheckinReporter(deps = {}) {
  const {
    audioEl = sharedAudio,
    heartbeat = heartbeatCheckin,
    getStudent = getCachedStudent,
    fetchFn = (...args) => fetch(...args),
    getHash = defaultGetHash,
    isHidden = defaultIsHidden,
    addListener = defaultAddListener,
    scheduleTick = (fn) => {
      const id = setInterval(fn, TICK_MS);
      return () => clearInterval(id);
    },
    now = () => Date.now(),
  } = deps;

  let stopped = false;
  let playing = false;   // 计时器在走（而非 audio 是否出声）
  let startTs = 0;       // 当前未结算段起点
  let playingEp = '';    // 计时归属篇目（play 时快照）
  let curDate = '';      // 今日累计 Map 的归属日期
  let lastReportAt = 0;  // 上次成功上报时刻（节流；失败不推进）
  let manifestPromise = null;
  const totals = new Map();     // episodeId → 今日累计秒
  const sentTotals = new Map(); // episodeId → 今日已成功上报的累计秒
  const titles = new Map();     // episodeId → manifest 标题（查不到回退 episodeId）

  rolloverDate();

  // ---------- 今日累计（date 变化重置） ----------

  function rolloverDate() {
    const d = localDate(now());
    if (d !== curDate) {
      curDate = d;
      totals.clear();
      sentTotals.clear();
    }
  }

  function addSec(epId, sec) {
    totals.set(epId, (totals.get(epId) || 0) + sec);
  }

  function pendingTotal(epId) {
    return (totals.get(epId) || 0) - (sentTotals.get(epId) || 0);
  }

  // ---------- 篇目标题（manifest，Map 缓存；失败回退 episodeId） ----------

  function loadManifest() {
    if (!manifestPromise) {
      manifestPromise = (async () => {
        try {
          const res = await fetchFn(MANIFEST_URL);
          if (!res || !res.ok) return;
          const data = await res.json();
          for (const ep of (data && Array.isArray(data.episodes)) ? data.episodes : []) {
            if (ep && ep.id) {
              titles.set(String(ep.id), String(ep.title || '') || String(ep.id));
            }
          }
        } catch { /* manifest 拉不到：标题回退 episodeId，不打扰 */ }
      })();
    }
    return manifestPromise;
  }

  function titleFor(epId) {
    return titles.get(epId) || epId;
  }

  // ---------- 计时与上报 ----------

  /** 结算当前未结算段（实际流逝秒数）并续段（flush/心跳共用；停表场景随后手动清）。 */
  function settleSegment() {
    if (!playing || !startTs) return;
    const sec = Math.max(0, Math.round((now() - startTs) / 1000));
    startTs = now();
    if (sec > 0 && playingEp) addSec(playingEp, sec);
  }

  /**
   * 上报某篇「今日累计总量」（merge 覆盖幂等）。
   * 常规路径：累计 ≥30s 且已过节流窗；flush 路径：有未报累计即发（不受 30s/节流约束）。
   * 失败（{ok:false}）静默：不推进 sent/lastReportAt，下次结算自动重试。
   */
  async function reportTotal(epId, { flush = false, keepalive = false } = {}) {
    if (stopped || !epId) return false;
    const total = totals.get(epId) || 0;
    const student = getStudent();
    if (!student || !student.token) return false; // 无身份不打点
    if (pendingTotal(epId) <= 0) return false;
    if (!flush && (total < REPORT_THRESHOLD_SEC || now() - lastReportAt < REPORT_MIN_GAP_MS)) {
      return false;
    }
    const base = { episodeId: epId, episodeTitle: titleFor(epId), date: curDate, durationSec: total };
    let result;
    if (keepalive && student.classCode) {
      // 卸载场景：不等 manifest（fetch 已在 onAudioPlay 预热），同步把请求发出去
      result = await defaultKeepaliveSend(fetchFn, {
        student_token: student.token,
        class_code: student.classCode,
        episode_id: base.episodeId,
        episode_title: base.episodeTitle,
        date: base.date,
        duration_sec: Math.max(0, Math.round(Number(base.durationSec) || 0)),
        steps: {},
        updated_at: new Date(now()).toISOString(),
      });
    } else {
      await loadManifest(); // 确保首报前标题已就位
      result = await heartbeat(student.token, { ...base, steps: {} });
    }
    if (!result || result.ok === false) return false;
    sentTotals.set(epId, total);
    lastReportAt = now();
    return true;
  }

  /** 旧篇 flush（篇目切换/离开路由用）：有未报累计即发，不受 30s 阈值与节流约束。 */
  function flushEpisode(epId) {
    if (!epId || pendingTotal(epId) <= 0) return Promise.resolve(false);
    return reportTotal(epId, { flush: true });
  }

  // ---------- 事件处理 ----------

  function onAudioPlay() {
    if (stopped) return;
    rolloverDate();
    const ep = parseEpisodeFromHash(getHash());
    if (!ep) return; // 不在训练路由不打点
    loadManifest(); // 预热标题（fire-and-forget，卸载 flush 时大概率已就位）
    if (playing) {
      if (ep.episodeId === playingEp) return; // 同篇重复 play 事件
      // 极端情况：漏收 hashchange 直接换篇播了——结算旧篇再转新篇
      settleSegment();
      const oldEp = playingEp;
      playing = false;
      startTs = 0;
      if (oldEp) quiet(flushEpisode(oldEp));
    }
    playing = true;
    startTs = now();
    playingEp = ep.episodeId;
  }

  function onAudioStop() {
    if (stopped || !playing) return;
    rolloverDate(); // 先滚日再结算，避免跨天秒数被清
    settleSegment();
    playing = false;
    startTs = 0;
    quiet(reportTotal(playingEp, { flush: false })); // 刚结算：达标且过节流窗即报
  }

  /** 播放中心跳：每 30s 结算一拍 + 达标上报（持续播放也有节拍，不依赖 pause）。 */
  function tick() {
    if (stopped || !playing) return;
    rolloverDate();
    settleSegment();
    quiet(reportTotal(playingEp, { flush: false }));
  }

  function onHashChange() {
    if (stopped) return;
    rolloverDate();
    const cur = parseEpisodeFromHash(getHash());
    const curEp = cur ? cur.episodeId : '';
    if (curEp === playingEp) return; // 同篇换步（#/training/x/1 → 2）：不打断计时
    if (playing) {
      settleSegment();
      playing = false;
      startTs = 0;
    }
    const oldEp = playingEp;
    playingEp = '';
    if (oldEp) quiet(flushEpisode(oldEp)); // 旧篇结算 flush（有未报累计才发）
    if (curEp && audioEl && audioEl.paused === false) {
      // 已在新训练篇且音频在播：不等下一个 play 事件，直接为新篇起表
      playing = true;
      startTs = now();
      playingEp = curEp;
      loadManifest();
    }
  }

  /** 页面隐藏（转后台/遮挡）：结算 flush，keepalive 尽力送达。 */
  function onVisibilityChange() {
    if (stopped || !isHidden()) return; // 只在转 hidden 时 flush，回前台不重复
    quiet(flushCheckin({ keepalive: true }));
  }

  /** 页面关闭/跳转：结算 flush，keepalive 尽力送达。 */
  function onBeforeUnload() {
    if (stopped) return;
    quiet(flushCheckin({ keepalive: true }));
  }

  // 上报均为 fire-and-forget：契约内 heartbeat/manifest 自吞错，这里再兜一层防未处理 rejection。
  const quiet = (promise) => { Promise.resolve(promise).catch(() => {}); };

  // ---------- 实例 API ----------

  /**
   * 手动结算：先落账当前段，再 flush 所有有未报累计的篇目。
   * opts.keepalive=true 用于页面隐藏/关闭（直连 fetch，keepalive:true）。
   */
  async function flushCheckin(opts = {}) {
    if (stopped) return false;
    const keepalive = !!(opts && opts.keepalive);
    rolloverDate();
    if (playing) settleSegment(); // playing 保持：回来继续计时
    let sent = false;
    for (const ep of [...totals.keys()]) {
      if (pendingTotal(ep) > 0) sent = (await reportTotal(ep, { flush: true, keepalive })) || sent;
    }
    return sent;
  }

  /** 今日累计只读快照（学生首页「今日时长」展示用）。 */
  function todayStats() {
    rolloverDate();
    return [...totals.entries()].map(([episodeId, durationSec]) => ({
      episodeId,
      episodeTitle: titleFor(episodeId),
      date: curDate,
      durationSec,
    }));
  }

  function stop() {
    stopped = true;
    for (const fn of unbind) fn();
    if (cancelTick) cancelTick();
  }

  // ---------- 装配监听 ----------

  const unbind = [];
  if (audioEl && typeof audioEl.addEventListener === 'function') {
    audioEl.addEventListener('play', onAudioPlay);
    audioEl.addEventListener('pause', onAudioStop);
    audioEl.addEventListener('ended', onAudioStop);
    unbind.push(() => {
      audioEl.removeEventListener('play', onAudioPlay);
      audioEl.removeEventListener('pause', onAudioStop);
      audioEl.removeEventListener('ended', onAudioStop);
    });
  }
  unbind.push(addListener('hashchange', onHashChange));
  unbind.push(addListener('visibilitychange', onVisibilityChange));
  unbind.push(addListener('beforeunload', onBeforeUnload));
  const cancelTick = scheduleTick(tick);

  return { flushCheckin, todayStats, tick, stop, stopped: () => stopped };
}

// ---------- 单例入口（应用启动处接一行） ----------

let singleton = null;

/**
 * 启动打点器（幂等：重复调用返回已建实例；stop 后可重建）。
 * deps 仅测试注入用，生产零参调用。
 */
export function initCheckinReporter(deps = {}) {
  if (singleton && !singleton.stopped()) return singleton;
  singleton = createCheckinReporter(deps);
  return singleton;
}

/** 手动结算当前累计（供外部触发；beforeunload 场景内部已自带 keepalive flush）。 */
export function flushCheckin(opts = {}) {
  return singleton ? singleton.flushCheckin(opts) : Promise.resolve(false);
}

/** 今日累计只读快照 → [{episodeId, episodeTitle, date, durationSec}]（未初始化为 []）。 */
export function todayStats() {
  return singleton ? singleton.todayStats() : [];
}
