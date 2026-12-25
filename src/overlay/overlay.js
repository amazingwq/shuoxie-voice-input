'use strict';

// 录音浮窗：负责真正的录音（麦克风 → 音频数据），并显示当前状态。

const api = window.shuoxie;
const pill = document.getElementById('pill');
const titleEl = document.getElementById('title');
const subEl = document.getElementById('sub');
const timerEl = document.getElementById('timer');
const bars = Array.from(document.querySelectorAll('#bars span'));
const BAR_WEIGHTS = [0.45, 0.7, 0.9, 1, 0.9, 0.7, 0.45];

let session = null;
// 正在使用「边说边识别」的那次录音（录音结束后还要等它出结果，所以单独记着）
let liveTarget = null;
// 等实时识别结果的上限：实测 2 秒录音约等 1 秒、41 秒录音约等 1.6 秒，这里留出两倍以上的余量
function streamFinishTimeout(s) {
  const seconds = s.startedAt ? (performance.now() - s.startedAt) / 1000 : 0;
  return finishTimeout(s.engine, seconds);
}
// 豆包是边说边出结果的，结束时只差最后一点，等待时间和录音长短基本无关
function finishTimeout(engine, seconds) {
  if (engine === 'doubao') return 5000;
  return Math.min(10000, 2800 + seconds * 40);
}

// 两个识别引擎：用法相同，只是要求的声音格式不同
function engineSpec(engine) {
  if (engine === 'doubao') {
    const doubao = window.ShuoxieDoubao;
    return { Transcriber: doubao.DoubaoTranscriber, rate: doubao.SAMPLE_RATE, chunkMs: doubao.CHUNK_MS };
  }
  return { Transcriber: window.ShuoxieRealtime.LiveTranscriber, rate: 24000, chunkMs: 100 };
}
let audioCtx = null;
let timerHandle = null;
let timerStartedAt = 0;

function ensureAudioCtx() {
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function beep(frequency) {
  try {
    const ctx = ensureAudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    osc.type = 'sine';
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.07, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.11);
  } catch (_) {
    // 提示音失败不影响录音
  }
}

// ---------------------------------------------------------------- 录音

function explain(error) {
  const name = (error && error.name) || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return '没有麦克风权限';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '找不到麦克风';
  if (name === 'NotReadableError') return '麦克风被其他程序占用';
  return (error && error.message) || '未知原因';
}

function resetBars() {
  for (const bar of bars) bar.style.transform = 'scaleY(0.16)';
}

function release(s) {
  clearInterval(s.meter);
  s.meter = null;
  if (s.source) {
    try {
      s.source.disconnect();
    } catch (_) {}
    s.source = null;
  }
  if (s.stream) {
    for (const track of s.stream.getTracks()) track.stop();
    s.stream = null;
  }
  resetBars();
}

function startMeter(s) {
  try {
    const ctx = ensureAudioCtx();
    s.source = ctx.createMediaStreamSource(s.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    s.source.connect(analyser);
    const buffer = new Uint8Array(analyser.fftSize);
    let level = 0;
    s.meter = setInterval(() => {
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const v = (buffer[i] - 128) / 128;
        sum += v * v;
      }
      const target = Math.min(1, Math.sqrt(sum / buffer.length) * 7);
      level += (target - level) * 0.45;
      bars.forEach((bar, index) => {
        const jitter = 0.75 + Math.random() * 0.25;
        bar.style.transform = `scaleY(${Math.min(1, 0.16 + level * BAR_WEIGHTS[index] * jitter)})`;
      });
    }, 60);
  } catch (_) {
    // 音量条失败不影响录音
  }
}

async function pickDeviceId(label) {
  if (!label) return '';
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const match = devices.find((d) => d.kind === 'audioinput' && d.label === label && d.deviceId !== 'default');
    return match ? match.deviceId : '';
  } catch (_) {
    return '';
  }
}

async function finalize(s) {
  const durationMs = s.startedAt ? performance.now() - s.startedAt : 0;
  const type = (s.recorder && s.recorder.mimeType) || 'audio/webm';
  release(s);
  if (session === s) session = null;
  if (s.cancelled) return;
  try {
    const blob = new Blob(s.chunks, { type });
    const audio = await blob.arrayBuffer();
    api.recData({ id: s.id, audio, mime: type, durationMs });
  } catch (error) {
    api.recError({ id: s.id, message: explain(error) });
  }
}

// ---------------------------------------------------------------- 边说边识别

// 建立到识别服务器的连接。和打开麦克风同时进行，互不等待
function openLive(s) {
  try {
    s.live = new (engineSpec(s.engine).Transcriber)();
  } catch (_) {
    s.live = null;
    return;
  }
  if (s.authFailed) s.live.fail('没有拿到临时密钥');
  else if (s.auth) s.live.connect(s.auth);
}

function startLive(s) {
  if (!s.live) return;
  const { rate, chunkMs } = engineSpec(s.engine);
  window.ShuoxieRealtime
    .startPcmCapture(
      s.stream,
      (bytes) => {
        if (s.live) s.live.push(bytes);
      },
      { rate, chunkMs }
    )
    .then((pcm) => {
      s.pcm = pcm;
      if (s.cancelled || s.liveFinishing) pcm.stop();
    })
    .catch(() => {
      if (s.live) s.live.fail('无法读取麦克风数据');
    });
}

// 录音结束：把剩下的声音交上去，等服务器给出最终文字，然后告诉主程序
async function finishLive(s) {
  if (!s.wantStream || s.liveFinishing) return;
  s.liveFinishing = true;
  const started = performance.now();
  let result;
  if (!s.live) {
    result = { ok: false, reason: '实时识别没有启动' };
  } else if (!s.pcm) {
    s.live.cancel();
    result = { ok: false, reason: '录音太短' };
  } else {
    try {
      await s.pcm.stop();
      result = await s.live.finish(streamFinishTimeout(s));
    } catch (error) {
      s.live.cancel();
      result = { ok: false, reason: String((error && error.message) || error) };
    }
  }
  if (liveTarget === s) liveTarget = null;
  if (!s.cancelled) api.streamResult({ id: s.id, ...result, ms: Math.round(performance.now() - started) });
}

api.onStreamAuth((auth) => {
  const s = liveTarget;
  if (!s || !auth || s.id !== auth.id) return;
  if (!auth.token) {
    s.authFailed = true;
    if (s.live) s.live.fail('没有拿到临时密钥');
    return;
  }
  s.auth = auth;
  if (s.live) s.live.connect(auth);
});

// 把一段现成的录音完整识别一遍。用于：边说边识别失败后的补救、重试、连接测试、两个引擎的对比测试。
// pace：按真实语速的几倍发送，1 = 模拟真人说话，0 = 尽快发完
async function transcribeRecording({ engine, audio, auth, pace = 0 }) {
  const { Transcriber, rate, chunkMs } = engineSpec(engine);
  const live = new Transcriber();
  live.connect(auth);
  try {
    const decoded = await new OfflineAudioContext(1, 1, rate).decodeAudioData(audio);
    const samples = decoded.getChannelData(0);
    const size = Math.round((rate * chunkMs) / 1000);
    const startedAt = performance.now();
    for (let offset = 0, index = 0; offset < samples.length && !live.failed; offset += size, index += 1) {
      const part = samples.subarray(offset, offset + size);
      const pcm = new Int16Array(part.length);
      for (let i = 0; i < part.length; i += 1) {
        const v = Math.max(-1, Math.min(1, part[i]));
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      live.push(new Uint8Array(pcm.buffer));
      if (pace > 0) {
        const wait = startedAt + ((index + 1) * chunkMs) / pace - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    const endedAt = performance.now();
    // OpenAI 的连接没建好时会直接放弃，这里先等它一下
    while (!live.ready && !live.failed && performance.now() - endedAt < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // 不是按真实语速发送时，服务器要花时间追上进度，多等一会儿
    const extra = pace === 1 ? 0 : 5000 + decoded.duration * 200;
    const result = await live.finish(finishTimeout(engine, decoded.duration) + extra);
    return { ...result, ms: Math.round(performance.now() - endedAt), seconds: Math.round(decoded.duration * 10) / 10 };
  } catch (error) {
    live.cancel();
    return { ok: false, reason: String((error && error.message) || error) };
  }
}

async function startSession({ id, micLabel, stream: wantStream, engine, auth }) {
  cancelSession();
  const s = {
    id,
    chunks: [],
    cancelled: false,
    stopRequested: false,
    stream: null,
    recorder: null,
    source: null,
    meter: null,
    startedAt: 0,
    wantStream: Boolean(wantStream),
    engine: engine || 'openai',
    live: null,
    pcm: null,
    auth: auth || null, // 豆包的连接信息直接带过来；OpenAI 的临时密钥稍后由主程序补上
    authFailed: false,
    liveFinishing: false,
  };
  session = s;
  if (s.wantStream) {
    liveTarget = s;
    openLive(s);
  }

  try {
    const base = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true };
    const deviceId = await pickDeviceId(micLabel);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { ...base, deviceId: { exact: deviceId } } : base,
      });
    } catch (error) {
      if (!deviceId) throw error;
      stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    }
    if (s.cancelled || session !== s) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    s.stream = stream;

    const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 32000 } : undefined);
    s.recorder = recorder;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) s.chunks.push(event.data);
    };
    recorder.onstop = () => finalize(s);
    recorder.start(250);
    s.startedAt = performance.now();
    startMeter(s);
    if (s.wantStream) startLive(s);
    if (s.stopRequested) {
      finishLive(s);
      recorder.stop();
    }
  } catch (error) {
    release(s);
    if (s.live) s.live.cancel();
    if (session === s) session = null;
    if (!s.cancelled) api.recError({ id, message: explain(error) });
  }
}

function stopSession({ id }) {
  const s = session;
  if (!s || s.id !== id) return;
  if (!s.recorder) {
    // 麦克风还没准备好就要求结束：等准备好后立刻结束
    s.stopRequested = true;
    return;
  }
  finishLive(s);
  if (s.recorder.state !== 'inactive') s.recorder.stop();
}

function cancelSession() {
  const s = session || liveTarget;
  if (!s) return;
  s.cancelled = true;
  session = null;
  liveTarget = null;
  if (s.live) s.live.cancel();
  if (s.pcm) s.pcm.stop();
  if (s.recorder && s.recorder.state !== 'inactive') {
    try {
      s.recorder.stop();
    } catch (_) {}
  }
  release(s);
}

api.onRecStart(startSession);
api.onBenchRealtime(async ({ id, params }) => {
  let result;
  try {
    result = await window.ShuoxieRealtime.runBench(params);
  } catch (error) {
    result = { error: String((error && error.message) || error) };
  }
  api.benchRealtimeResult({ id, result });
});
api.onTranscribe(async ({ id, params }) => {
  api.transcribeResult({ id, result: await transcribeRecording(params) });
});
api.onRecStop(stopSession);
api.onRecCancel(cancelSession);

// ---------------------------------------------------------------- 状态显示

function formatElapsed(ms) {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function startTimer() {
  if (timerHandle) return;
  timerStartedAt = Date.now();
  timerEl.textContent = '0:00';
  timerHandle = setInterval(() => {
    timerEl.textContent = formatElapsed(Date.now() - timerStartedAt);
  }, 250);
}

function stopTimer() {
  clearInterval(timerHandle);
  timerHandle = null;
  timerEl.textContent = '';
}

api.onState((payload) => {
  const state = (payload && payload.state) || 'hidden';
  pill.dataset.state = state;

  if (state === 'recording') {
    const key = payload.key || '按键';
    titleEl.textContent = '正在听…';
    subEl.textContent = payload.mode === 'hold' ? `松开 ${key} 结束` : `再按一下 ${key} 结束 · Esc 取消`;
    startTimer();
    if (payload.sound) beep(880);
    return;
  }

  stopTimer();
  switch (state) {
    case 'transcribing':
      titleEl.textContent = '识别中…';
      subEl.textContent = 'Esc 取消';
      if (payload.sound) setTimeout(() => beep(620), payload.soundDelayMs || 0);
      break;
    case 'polishing':
      titleEl.textContent = '整理中…';
      subEl.textContent = 'Esc 取消';
      break;
    case 'done':
      titleEl.textContent = payload.message || '已输入';
      subEl.textContent = '';
      break;
    case 'notice':
    case 'error':
      titleEl.textContent = payload.message || '';
      subEl.textContent = '';
      break;
    default:
      titleEl.textContent = '';
      subEl.textContent = '';
      break;
  }
});
