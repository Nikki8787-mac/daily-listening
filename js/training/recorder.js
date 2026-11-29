// 录音器：MediaRecorder 薄封装，供跟读（shadow）与复述（recall）步骤共用。
// - start() 必须由用户手势触发（点击回调里 await getUserMedia 属合法手势链）。
// - stop() resolves { blob, mime, durationMs }；durationMs 为墙钟时长（含起停开销）。
// - MIME 依次探测 audio/mp4（Safari）→ audio/webm;codecs=opus → audio/webm（Chrome）。
// - 不可用（无 MediaRecorder / 非安全上下文 / 无麦克风）时 start 直接抛明确中文错误，
//   绝不静默假装成功；调用方用 isSupported / unsupportedReason 预先渲染禁用态。
// - destroy() 停止录音、关闭所有 tracks、摘掉事件监听；销毁后 start 拒绝。

const MIME_CANDIDATES = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];

/** 依次探测可用录音 MIME；都不支持返回 ''（纯函数，可静态检查）。 */
export function pickMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch { /* 个别实现可能对未知容器抛错，继续探测下一个 */ }
  }
  return '';
}

/** 当前环境不可录音的中文原因；可用返回 ''。 */
export function unsupportedReason() {
  if (typeof MediaRecorder === 'undefined') {
    return '当前浏览器不支持 MediaRecorder 录音，请使用较新版本的 Safari 或 Chrome';
  }
  const ctx = typeof window !== 'undefined' ? window : globalThis;
  if (ctx.isSecureContext === false) {
    return '录音需要在 https 或 localhost 的安全环境下才能使用';
  }
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
  if (!md || typeof md.getUserMedia !== 'function') {
    return '当前环境没有麦克风采集接口，无法录音';
  }
  if (!pickMime()) {
    return '当前浏览器不支持所需的录音格式（mp4 / webm），无法录音';
  }
  return '';
}

/** 把 getUserMedia / MediaRecorder 的异常翻译成用户能行动的中文提示。 */
function humanizeMediaError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '麦克风权限被拒绝：请在浏览器地址栏允许使用麦克风后重试';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return '未检测到可用的麦克风设备，请检查系统输入设备设置';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风被其他应用占用，请关闭占用程序后重试';
  }
  if (name === 'AbortError') {
    return '麦克风启动被系统中断，请重试';
  }
  const msg = err && err.message ? err.message : String(err);
  return `无法启动录音：${msg}`;
}

export function createRecorder() {
  let stream = null;        // getUserMedia 拿到的 MediaStream
  let rec = null;           // MediaRecorder 实例
  let chunks = [];          // dataavailable 收集的 Blob 片段
  let recording = false;    // start 与 stop 之间为 true
  let startAt = 0;          // 录音开始墙钟，算 durationMs
  let destroyed = false;
  let onData = null;        // 实例内 handler 引用，destroy 时成对移除
  let onError = null;
  let onStop = null;
  let pending = null;       // { resolve, reject } stop() 挂起的兑现器

  const reason = unsupportedReason();
  const isSupported = reason === '';

  /** 关闭所有 track 并丢掉 stream 引用（stop / destroy 共用）。 */
  function releaseStream() {
    if (stream) {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* 已停止的 track 可能再抛，忽略 */ }
      });
      stream = null;
    }
  }

  /** 清理本次录音状态（不影响 destroyed 判定）。 */
  function resetSession() {
    if (rec && onData) rec.removeEventListener('dataavailable', onData);
    if (rec && onError) rec.removeEventListener('error', onError);
    if (rec && onStop) rec.removeEventListener('stop', onStop);
    onData = null;
    onError = null;
    onStop = null;
    rec = null;
    chunks = [];
    recording = false;
    pending = null;
  }

  /** 终态收尾：拼 blob、关 tracks、兑现 stop() 的 promise。 */
  function finish() {
    const durationMs = startAt ? Math.max(0, Date.now() - startAt) : 0;
    const type = (rec && rec.mimeType) || pickMime() || 'audio/webm';
    const blob = new Blob(chunks, { type });
    const mime = blob.type || type;
    const settle = pending;
    resetSession();
    releaseStream();
    startAt = 0;
    if (settle) settle.resolve({ blob, mime, durationMs });
  }

  /** 终态失败：释放资源并拒绝挂起的 stop()。 */
  function fail(err) {
    const settle = pending;
    resetSession();
    releaseStream();
    startAt = 0;
    if (settle) settle.reject(err);
  }

  /** 用户手势里调用：请求麦克风并开始录音；出错抛中文错误。 */
  async function start() {
    if (destroyed) throw new Error('录音器已销毁，无法开始录音');
    const why = unsupportedReason();
    if (why) throw new Error(why);
    if (recording) throw new Error('已在录音中，请先停止当前录音');

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      stream = null;
      throw new Error(humanizeMediaError(err));
    }

    const mime = pickMime();
    try {
      rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch (err) {
      releaseStream();
      rec = null;
      throw new Error(`无法创建录音器：${err && err.message ? err.message : err}`);
    }

    chunks = [];
    onData = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    onError = () => {
      fail(new Error('录音过程中出错，本次录音已丢弃，请重试'));
    };
    onStop = () => finish();

    rec.addEventListener('dataavailable', onData);
    rec.addEventListener('error', onError);
    rec.addEventListener('stop', onStop);

    try {
      // 250ms timeslice：即使页面被杀也留有已收片段，stop 前数据持续落盘
      rec.start(250);
    } catch (err) {
      resetSession();
      releaseStream();
      throw new Error(`无法开始录音：${err && err.message ? err.message : err}`);
    }
    startAt = Date.now();
    recording = true;
  }

  /** 停止录音；resolves { blob, mime, durationMs }。没有进行中的录音时 rejects。 */
  function stop() {
    return new Promise((resolve, reject) => {
      if (!recording || !rec) {
        reject(new Error('当前没有进行中的录音'));
        return;
      }
      pending = { resolve, reject };
      try {
        rec.stop(); // 触发 stop 事件 → finish() 兑现
      } catch (err) {
        pending = null;
        fail(new Error(`停止录音失败：${err && err.message ? err.message : err}`));
      }
    });
  }

  /** 停止录音、关闭 tracks、摘事件；销毁后 start/stop 永久拒绝。 */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (recording && rec) {
      try { rec.stop(); } catch { /* destroy 时片段不再需要 */ }
      // stop 事件可能不会再来（实现差异），兜底直接清理
      resetSession();
    } else {
      resetSession();
    }
    releaseStream();
  }

  return {
    isSupported,
    unsupportedReason: () => (destroyed ? '录音器已销毁' : reason),
    isRecording: () => recording,
    start,
    stop,
    destroy,
  };
}
