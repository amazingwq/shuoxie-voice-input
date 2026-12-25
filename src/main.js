'use strict';

// 说写 · 主程序
// 负责：菜单栏图标、设置窗口、录音浮窗，以及「按键 → 录音 → 识别 → 整理 → 粘贴」整个流程。

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  nativeImage,
  systemPreferences,
  screen,
  shell,
  session,
  clipboard,
  nativeTheme,
} = require('electron');
const path = require('path');
const os = require('os');

const config = require('./config');
const history = require('./history');
const openai = require('./openai');
const doubao = require('./doubao');
const ark = require('./ark');
const { Helper } = require('./helper');
const { log } = require('./log');
const { shouldSkipPolish, quickTidy, buildPolishInstructions, buildPolishInput } = require('./prompt');
const learn = require('./learn');

// 开发自检（自动截图）模式：使用临时数据目录，不碰真实设置
const SHOT_DIR = process.env.SHUOXIE_SHOT_DIR || '';
const E2E_DIR = process.env.SHUOXIE_E2E_DIR || '';
if (SHOT_DIR || E2E_DIR) {
  app.setPath('userData', path.join(os.tmpdir(), `shuoxie-dev-${process.pid}`));
  config.usePlainKeyStorage();
}

process.on('uncaughtException', (error) => log('uncaughtException', error));
process.on('unhandledRejection', (error) => log('unhandledRejection', error));

function watchWebContents(name, contents) {
  contents.on('console-message', (event, level, message) => {
    const lvl = event && event.level !== undefined ? event.level : level;
    const text = event && event.message !== undefined ? event.message : message;
    if (lvl === 'error' || lvl === 'warning' || lvl === 2 || lvl === 3) log(`[${name}] console ${lvl}:`, text);
  });
  contents.on('render-process-gone', (_event, details) => log(`[${name}] render-process-gone`, details));
  contents.on('preload-error', (_event, preloadPath, error) => log(`[${name}] preload-error`, preloadPath, error));
  contents.on('did-fail-load', (_event, code, description) => log(`[${name}] did-fail-load`, code, description));
}

const APP_TITLE = '说写';
const OWN_BUNDLE_ID = 'local.shuoxie.app';
const KEY_LABELS = {
  rightOption: '右 Option',
  rightCommand: '右 Command',
  rightControl: '右 Control',
  fn: 'Fn',
};

const TAP_MS = 300; // 「按住说话」模式：按下不到这个时间就松开，算「点按」
const TOGGLE_TAP_MAX_MS = 500; // 「点按」模式：按下后这么久还没松开，就不算点按
const DOUBLE_TAP_MS = 400; // 两次点按之间的最长间隔
const MIN_AUDIO_MS = 250; // 短于这个时间的录音直接丢弃
const MAX_RECORD_MS = 10 * 60 * 1000; // 单次最长录音
const OVERLAY_SIZE = { width: 380, height: 96 };

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let tray = null;
let overlayWin = null;
let settingsWin = null;
let helper = null;

// idle 空闲 | recording 录音中 | finishing 等录音数据 | processing 识别整理中
let state = 'idle';
// 点按模式：armed 刚按下，等松开确认 | toggle 录音中，再按一下结束
// 按住模式：hold 按住说话 | tapPending 刚点按了一下，等第二下 | handsFree 免提
let mode = null;
let sessionId = 0;
let downAt = 0;
let downTs = null; // 小助手记录的按下时刻（毫秒）
let ignoreNextUp = false;
let overlayShownForSession = false;
let targetApp = { name: '', bundle: '' };
let abortCtrl = null;
let lastResult = null;
let lastFailed = null;
let untrustedPolls = 0;

// 边说边识别
// 录音结束后等实时识别结果的最长时间。正常情况下浮窗页面会在 1–2 秒内给出结果或告知失败，
// 这个上限只是防止它完全没有回音。
const STREAM_WAIT_MS = 11000;
let streamSecret = null; // { value, expiresAt }
let streamSecretPromise = null;
let streamBlockedUntil = 0; // 实时接口不可用时，暂停尝试到这个时间
let sessionStream = false; // 本次录音是否启用了边说边识别
let streamWaiter = null; // { id, promise, resolve }
let streamFailures = 0; // 连续失败次数

// 自动学习词典：粘贴之后观察用户的修改
let editWatchSeq = 0;
let editWatch = null; // { id, original, app, lastJudged }

function startEditWatch(text, appName) {
  const cfg = config.load();
  if (!cfg.autoLearn || !helper || helper.status !== 'ready') return;
  editWatchSeq += 1;
  editWatch = { id: editWatchSeq, original: text, app: appName || '', lastJudged: '' };
  helper.watchEdits(editWatch.id, text);
}

// 小助手报告：用户把我们输出的那段文字改成了别的样子
async function onUserEdit(message) {
  const watch = editWatch;
  if (!watch || !message || message.id !== watch.id) return;
  const edited = String(message.edited || '');
  if (edited === watch.lastJudged) return;
  watch.lastJudged = edited;
  const cfg = config.load();
  if (!cfg.autoLearn || !config.activePolishEngine()) return;
  if (!learn.worthJudging(watch.original, edited)) {
    log('learn: edit ignored (not a word replacement)');
    return;
  }
  try {
    const { text: answer } = await askModel(cfg, learn.buildJudgeInstructions(), learn.buildJudgeInput(watch.original, edited));
    const found = learn.parseCorrections(answer, watch.original, edited);
    if (!found.length) {
      log('learn: edit judged, nothing to learn');
      return;
    }
    const latest = config.load();
    const dictionary = latest.dictionary.slice();
    const corrections = latest.corrections.slice();
    const added = [];
    for (const item of found) {
      const known = dictionary.some((term) => term.toLowerCase() === item.right.toLowerCase());
      if (!known) dictionary.push(item.right);
      const paired = !item.pair || corrections.some((c) => c.wrong === item.wrong && c.right === item.right);
      if (!paired) corrections.unshift({ wrong: item.wrong, right: item.right, ts: Date.now() });
      if (!known || !paired) added.push(item.right);
    }
    if (!added.length) return;
    config.set({ dictionary, corrections });
    log(`learn: ${added.length} term(s) learned from an edit in ${watch.app || 'unknown app'}`);
    pushState();
    if (state === 'idle') flashOverlay('notice', `已记住：${Array.from(new Set(added)).join('、')}`, 2600);
  } catch (error) {
    log('learn: judge failed:', friendlyError(error));
  }
}

function friendlyError(error) {
  return (error && error.friendly) || openai.describeError(error);
}

// 让大模型处理一段文字（整理、判断是不是听错了）。
// 用设置里选的那家；豆包出错而又填了 OpenAI Key 时，自动换 OpenAI 再做一次。
async function askModel(cfg, instructions, input, { signal, info } = {}) {
  let problem = null;
  if (config.activePolishEngine() === 'doubao') {
    try {
      return { text: await ark.complete(cfg, config.getArkKey(), instructions, input, { signal, info }), problem };
    } catch (error) {
      if (openai.isAbort(error) || !config.getApiKey()) throw error;
      log('ark unavailable, used openai instead:', error.message);
      problem = error;
    }
  }
  return { text: await openai.complete(cfg, config.getApiKey(), instructions, input, { signal, info }), problem };
}

async function polishText(raw, cfg, ctx, options) {
  const { text, problem } = await askModel(cfg, buildPolishInstructions(cfg, ctx), buildPolishInput(raw), options);
  return { text: openai.tidyOutput(text, String(raw).trim()), problem };
}

// 豆包整理的连接测试：真的整理一小句话
async function testArk() {
  const key = config.getArkKey();
  if (!key) return { ok: false, message: '还没有填写火山方舟 API Key' };
  const cfg = config.load();
  const raw = '嗯那个测试一下啊今天天气不错';
  const started = Date.now();
  try {
    const text = await ark.complete(cfg, key, buildPolishInstructions(cfg), buildPolishInput(raw));
    return { ok: true, ms: Date.now() - started, sample: openai.tidyOutput(text, raw) };
  } catch (error) {
    log('ark test failed:', error.message);
    return { ok: false, message: friendlyError(error) };
  }
}

// 录音时让电脑暂时静音
let duckTimer = null;
let ducked = false;

function duckAudio() {
  const cfg = config.load();
  if (!cfg.duckAudio || ducked) return;
  clearTimeout(duckTimer);
  // 有提示音时等它响完再静音，否则提示音自己也被静掉了
  duckTimer = setTimeout(
    () => {
      duckTimer = null;
      if (state !== 'recording') return;
      helper.duck(true);
      ducked = true;
    },
    cfg.sound ? 220 : 0
  );
}

// 恢复声音。返回 true 表示刚才确实处于静音状态
function unduckAudio() {
  clearTimeout(duckTimer);
  duckTimer = null;
  if (!ducked) return false;
  ducked = false;
  helper.duck(false);
  return true;
}

// 实时识别连续失败两次，就暂停十分钟，这期间直接走上传文件的方式，免得每句话都白等
function noteStreamOutcome(ok, reason) {
  if (ok) {
    streamFailures = 0;
    return;
  }
  streamFailures += 1;
  if (streamFailures >= 2) {
    streamFailures = 0;
    streamBlockedUntil = Date.now() + 10 * 60 * 1000;
    log(`stream paused for 10 minutes after repeated failures: ${reason}`);
  }
}

const timers = { tap: null, show: null, max: null, finish: null, hide: null };

function clearFlowTimers() {
  for (const key of ['tap', 'show', 'max', 'finish']) {
    clearTimeout(timers[key]);
    timers[key] = null;
  }
}

// ---------------------------------------------------------------- 浮窗

function createOverlay() {
  overlayWin = new BrowserWindow({
    ...OVERLAY_SIZE,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    type: 'panel',
    webPreferences: {
      preload: path.join(__dirname, 'preload-overlay.js'),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  overlayWin.setIgnoreMouseEvents(true);
  watchWebContents('overlay', overlayWin.webContents);
  overlayWin.loadFile(path.join(__dirname, 'overlay', 'overlay.html'));
  overlayWin.on('closed', () => {
    overlayWin = null;
  });
}

function overlaySend(channel, payload) {
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send(channel, payload);
}

function positionOverlay() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  overlayWin.setBounds({
    x: Math.round(area.x + (area.width - OVERLAY_SIZE.width) / 2),
    y: Math.round(area.y + area.height - OVERLAY_SIZE.height - 36),
    ...OVERLAY_SIZE,
  });
}

function showOverlay(payload) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  clearTimeout(timers.hide);
  timers.hide = null;
  if (!overlayWin.isVisible()) positionOverlay();
  overlaySend('overlay:state', payload);
  if (!overlayWin.isVisible()) overlayWin.showInactive();
}

function hideOverlay(delay = 0) {
  clearTimeout(timers.hide);
  timers.hide = setTimeout(() => {
    timers.hide = null;
    if (!overlayWin || overlayWin.isDestroyed()) return;
    overlaySend('overlay:state', { state: 'hidden' });
    overlayWin.hide();
  }, delay);
}

function flashOverlay(kind, message, ms = 2600) {
  showOverlay({ state: kind, message });
  hideOverlay(ms);
}

// ---------------------------------------------------------------- 录音流程

function micStatus() {
  try {
    return systemPreferences.getMediaAccessStatus('microphone');
  } catch (_) {
    return 'unknown';
  }
}

function showRecordingOverlay() {
  const cfg = config.load();
  showOverlay({
    state: 'recording',
    mode: mode === 'hold' ? 'hold' : 'toggle',
    key: KEY_LABELS[cfg.triggerKey] || '',
    sound: cfg.sound && !overlayShownForSession,
  });
  if (!overlayShownForSession) {
    log(`recording started: mode=${mode} key=${cfg.triggerKey}`);
    duckAudio();
  }
  overlayShownForSession = true;
  helper.setEscCapture(true);
}

function startRecording(message) {
  if (!config.sttReady()) {
    if (config.keyMigrationState() === 'pending') {
      flashOverlay('error', '请先在钥匙串弹窗里点「始终允许」', 3500);
      return;
    }
    flashOverlay('error', '还没有填写 API Key，请先到设置里填写');
    openSettings('start');
    return;
  }
  const mic = micStatus();
  if (mic !== 'granted') {
    if (mic === 'not-determined') systemPreferences.askForMediaAccess('microphone').then(() => pushState());
    flashOverlay('error', '请先允许「说写」使用麦克风');
    openSettings('start');
    return;
  }

  const cfg = config.load();
  sessionId += 1;
  const toggle = cfg.triggerMode !== 'hold';
  state = 'recording';
  mode = toggle ? 'armed' : 'hold';
  downAt = Date.now();
  ignoreNextUp = false;
  overlayShownForSession = false;
  targetApp = { name: (message && message.app) || '', bundle: (message && message.bundle) || '' };

  const engine = config.activeEngine();
  // 豆包只有边说边识别这一种方式；OpenAI 可以在设置里关掉
  sessionStream = engine === 'doubao' || (Boolean(cfg.streaming) && Date.now() >= streamBlockedUntil);
  streamWaiter = null;
  overlaySend('rec:start', {
    id: sessionId,
    micLabel: cfg.micLabel || '',
    stream: sessionStream,
    engine,
    auth: engine === 'doubao' ? doubao.connection(cfg) : null,
  });
  if (sessionStream && engine === 'openai') {
    const id = sessionId;
    ensureStreamSecret().then((token) => {
      if (id !== sessionId) return;
      overlaySend(
        'rec:streamAuth',
        token
          ? { id, token, url: openai.realtimeUrl(cfg), sessionUpdate: openai.buildRealtimeSessionUpdate(cfg) }
          : { id, token: null }
      );
    });
  }

  clearFlowTimers();
  if (toggle) {
    // 点按模式：按下的瞬间就悄悄开始录音（不丢开头的字），
    // 等松开、确认是「点了一下」之后才显示浮窗；按着不放或同时按了别的键都不算。
    // 「按住不放」由小助手判断后通知（见 onTriggerHold）。这里只留一个保险，防止小助手没有回音。
    timers.tap = setTimeout(() => {
      if (state === 'recording' && mode === 'armed') cancelFlow();
    }, 5000);
  } else {
    // 按住模式：按住超过 TAP_MS 才显示浮窗，避免误碰一下按键就闪一下
    timers.show = setTimeout(() => {
      if (state === 'recording') showRecordingOverlay();
    }, TAP_MS);
  }
  timers.max = setTimeout(() => {
    if (state === 'recording') finishRecording();
  }, MAX_RECORD_MS);

  // 提前和服务器建立连接，录完就能马上发送
  warmUpConnection();
}

// 提前把到整理服务器的连接建好。
// 结束录音时也要调一次：开着「边说边识别」时，说话期间这条连接一直闲着，会被断开，
// 等到要发「整理」请求时再重新连就要多花 1 秒左右（实测整理从 1.2 秒变成 2.1–2.4 秒）。
function warmUpConnection() {
  try {
    const url = config.activePolishEngine() === 'doubao' ? ark.origin() : new URL(config.load().apiBaseUrl).origin;
    session.defaultSession.preconnect({ url, numSockets: 1 });
  } catch (_) {}
}

function finishRecording() {
  if (state !== 'recording') return;
  clearFlowTimers();
  state = 'finishing';
  mode = null;
  const cfg = config.load();
  if (sessionStream) {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    const timer = setTimeout(() => resolve(null), STREAM_WAIT_MS);
    streamWaiter = {
      id: sessionId,
      promise,
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
    };
  }
  overlaySend('rec:stop', { id: sessionId });
  warmUpConnection();
  // 先恢复电脑的声音，再响结束提示音
  const wasDucked = unduckAudio();
  showOverlay({ state: 'transcribing', sound: cfg.sound, soundDelayMs: wasDucked ? 120 : 0 });
  helper.setEscCapture(true);
  timers.finish = setTimeout(() => {
    if (state === 'finishing') endFlow('error', '录音失败，请再试一次');
  }, 5000);
}

// 结束一次流程并回到空闲。kind 为空表示直接隐藏浮窗。
function endFlow(kind, message, ms) {
  clearFlowTimers();
  unduckAudio();
  state = 'idle';
  mode = null;
  abortCtrl = null;
  helper.setEscCapture(false);
  if (!kind) hideOverlay(0);
  else flashOverlay(kind, message, ms);
  rebuildTray();
  // 临时密钥快过期的话，趁空闲换一个新的，下次按键时就不用等
  keepStreamSecretFresh();
}

// ---------------------------------------------------------------- 边说边识别用的临时密钥

function ensureStreamSecret() {
  if (streamSecret && streamSecret.expiresAt - Date.now() > 90 * 1000) return Promise.resolve(streamSecret.value);
  if (streamSecretPromise) return streamSecretPromise;
  const apiKey = config.getApiKey();
  if (!apiKey) return Promise.resolve(null);
  const started = Date.now();
  streamSecretPromise = openai
    .createStreamSecret(config.load(), apiKey)
    .then((secret) => {
      streamSecret = secret;
      log(`stream secret ready in ${Date.now() - started}ms`);
      return secret.value;
    })
    .catch((error) => {
      // 接口不支持（比如用了中转服务）或网络有问题：先停用十分钟，这期间直接走上传文件的方式
      streamSecret = null;
      streamBlockedUntil = Date.now() + 10 * 60 * 1000;
      log('stream secret failed:', error && error.status, error && error.message);
      return null;
    })
    .finally(() => {
      streamSecretPromise = null;
    });
  return streamSecretPromise;
}

function keepStreamSecretFresh() {
  const cfg = config.load();
  if (config.activeEngine() !== 'openai') return;
  if (!cfg.streaming || !config.getApiKey() || Date.now() < streamBlockedUntil) return;
  if (streamSecret && streamSecret.expiresAt - Date.now() > 15 * 60 * 1000) return;
  ensureStreamSecret();
}

function cancelFlow() {
  if (state === 'idle') return;
  if (state === 'recording' || state === 'finishing') {
    overlaySend('rec:cancel', { id: sessionId });
    endFlow(null);
    return;
  }
  // processing：中止网络请求，runPipeline 里会收尾
  if (abortCtrl) abortCtrl.abort();
}

function onTriggerDown(message) {
  downTs = message && typeof message.ts === 'number' ? message.ts : null;
  if (state === 'idle') {
    startRecording(message);
    return;
  }
  if (state !== 'recording') return;
  if (mode === 'toggle') {
    // 点按模式：再按一下就结束
    ignoreNextUp = true;
    finishRecording();
    return;
  }
  if (mode === 'tapPending') {
    // 第二下：进入免提模式
    clearTimeout(timers.tap);
    timers.tap = null;
    mode = 'handsFree';
    ignoreNextUp = true;
    showRecordingOverlay();
  } else if (mode === 'handsFree') {
    ignoreNextUp = true;
    finishRecording();
  }
}

function onTriggerUp(message) {
  if (ignoreNextUp) {
    ignoreNextUp = false;
    return;
  }
  if (state !== 'recording') return;
  if (mode === 'armed') {
    // 点按模式：确认是「点了一下」，正式开始
    clearTimeout(timers.tap);
    timers.tap = null;
    mode = 'toggle';
    showRecordingOverlay();
    return;
  }
  if (mode !== 'hold') return;
  // 按住了多久：优先用小助手记录的时间，主程序自己的时钟在它忙的时候不准
  const upTs = message && typeof message.ts === 'number' ? message.ts : null;
  const held = downTs !== null && upTs !== null ? upTs - downTs : Date.now() - downAt;
  if (held < TAP_MS) {
    // 只是点了一下：等等看会不会有第二下（双击 = 免提）
    clearTimeout(timers.show);
    timers.show = null;
    mode = 'tapPending';
    timers.tap = setTimeout(() => {
      if (state === 'recording' && mode === 'tapPending') cancelFlow();
    }, DOUBLE_TAP_MS);
    return;
  }
  finishRecording();
}

// 小助手通知：触发键按下超过半秒还没松开
function onTriggerHold() {
  // 点按模式下，按住不放不算「点一下」，这次作废
  if (state === 'recording' && mode === 'armed') cancelFlow();
}

function onOtherKey() {
  // 按住触发键的同时按了别的键，说明用户是在用组合键，不是要说话
  if (state === 'recording' && (mode === 'armed' || mode === 'hold' || mode === 'tapPending')) cancelFlow();
}

function appNameForPrompt(target) {
  if (!target || !target.name) return '';
  if (target.bundle === OWN_BUNDLE_ID || target.bundle === 'com.github.Electron') return '';
  return target.name;
}

async function insertText(text) {
  const cfg = config.load();
  if (E2E_DIR && !(settingsWin && !settingsWin.isDestroyed() && settingsWin.isFocused())) {
    // 自检时只往自己的窗口里粘贴，避免把测试文字贴到用户正在用的应用里
    log('e2e: paste skipped, settings window not focused');
    return false;
  }
  if (!helper || helper.status !== 'ready') {
    clipboard.writeText(text);
    return false;
  }
  const ok = await helper.paste(text, cfg.restoreClipboard);
  if (!ok) clipboard.writeText(text);
  return ok;
}

// 请浮窗页面做一件事并等它回话（页面里才有音频解码和能走系统代理的 WebSocket）
let overlayCallSeq = 0;
function overlayCall(channel, replyChannel, params, timeoutMs) {
  return new Promise((resolve) => {
    const id = (overlayCallSeq += 1);
    const finish = (result) => {
      clearTimeout(timer);
      ipcMain.removeListener(replyChannel, onReply);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: '等待结果超时' }), timeoutMs);
    function onReply(event, payload) {
      if (!overlayWin || overlayWin.isDestroyed() || event.sender !== overlayWin.webContents) return;
      if (payload && payload.id === id) finish(payload.result);
    }
    ipcMain.on(replyChannel, onReply);
    overlaySend(channel, { id, params });
  });
}

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

// 把一段现成的录音交给指定引擎的流式接口识别
// override / request 只有测速工具会用：临时换一套设置或识别参数，不影响用户保存的设置
async function transcribeRecording(engine, audio, { pace = 0, override = {}, request = {} } = {}) {
  const cfg = { ...config.load(), ...override };
  let auth;
  if (engine === 'doubao') {
    auth = doubao.connection(cfg);
    Object.assign(auth.request.request, request);
  } else {
    const token = await ensureStreamSecret();
    if (!token) return { ok: false, reason: '没有拿到临时密钥' };
    auth = { token, url: openai.realtimeUrl(cfg), sessionUpdate: openai.buildRealtimeSessionUpdate(cfg) };
  }
  const result = await overlayCall(
    'stt:transcribe',
    'stt:transcribeResult',
    { engine, audio: toArrayBuffer(audio), auth, pace },
    pace === 1 ? MAX_RECORD_MS + 60000 : 90000
  );
  if (engine === 'doubao' && result.ok) result.text = doubao.fixTerms(result.text, cfg.dictionary);
  return result;
}

// 豆包连接测试：先真的识别一小段静音，不行再查原因
async function testDoubao() {
  const key = config.getDoubaoKey();
  if (!key) return { ok: false, message: '还没有填写豆包 API Key' };
  const started = Date.now();
  const result = await transcribeRecording('doubao', openai.silentWav());
  if (result.ok) return { ok: true, ms: Date.now() - started };
  const error = await doubao.explain(result, key);
  log('doubao test failed:', error.message);
  return { ok: false, message: error.friendly };
}

// 整段录音重新识别一遍（没开边说边识别，或者边说边识别失败之后）。
// 豆包刚失败过时先换 OpenAI 试，这样最快出结果；没有 OpenAI Key 才再试一次豆包。
async function transcribeWhole(job, cfg, engine, liveFailed, signal, info) {
  const apiKey = config.getApiKey();
  const viaOpenai = async () => {
    const text = await openai.transcribe(job.audio, job.mime, cfg, apiKey, { signal, info });
    return { text, note: `file,v${info.variant}`, engine: 'openai' };
  };
  if (engine === 'openai') return viaOpenai();

  const viaDoubao = async () => {
    const cancelled = new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
    const result = await Promise.race([transcribeRecording('doubao', job.audio), cancelled]);
    if (signal.aborted) return { text: '', note: 'aborted', engine: 'doubao' };
    if (!result.ok) throw await doubao.explain(result, config.getDoubaoKey());
    return { text: String(result.text || '').trim(), note: 'doubao,retry', engine: 'doubao' };
  };
  if (!apiKey) return viaDoubao();
  if (liveFailed) return viaOpenai();
  try {
    return await viaDoubao();
  } catch (error) {
    log('doubao retry failed:', error.message);
    return viaOpenai();
  }
}

// job: { audio: Buffer, mime, app: {name, bundle}, durationMs, engine }
async function runPipeline(job) {
  state = 'processing';
  abortCtrl = new AbortController();
  const signal = abortCtrl.signal;
  const cfg = config.load();
  helper.setEscCapture(true);
  showOverlay({ state: 'transcribing' });

  const t0 = Date.now();
  try {
    const sttInfo = {};
    const polishInfo = {};
    let raw = null;
    let sttNote = '';
    let liveFailed = false;
    let doubaoProblem = null; // Promise：豆包没能识别的原因
    const engine = job.engine || config.activeEngine();
    let sttEngine = engine; // 最终是哪家识别出来的（豆包失败时会换成 OpenAI）
    if (job.stream) {
      // 边说边识别：文字大多已经在路上了，等它送到
      const live = await job.stream;
      job.stream = null;
      if (signal.aborted) {
        endFlow(null);
        return;
      }
      if (live && live.ok) {
        raw = String(live.text || '').trim();
        if (engine === 'doubao') raw = doubao.fixTerms(raw, cfg.dictionary);
        sttNote = `${engine === 'doubao' ? 'doubao' : 'stream'},seg=${live.segments},wait=${live.ms}ms`;
        if (engine === 'openai') noteStreamOutcome(true);
      } else {
        const reason = live ? live.reason : 'timeout';
        sttNote = `${engine === 'doubao' ? 'doubaoFail' : 'streamFail'}=${reason}; `;
        liveFailed = true;
        if (engine === 'doubao') {
          if (reason !== '录音太短') doubaoProblem = doubao.explain(live || { reason }, config.getDoubaoKey());
        } else if (reason !== '录音太短' && reason !== '连接没来得及建立') {
          // 录音太短来不及建立连接不算故障
          noteStreamOutcome(false, reason);
        }
      }
    }
    if (raw === null) {
      // 原来的方式：把整段录音上传后识别（也是边说边识别失败时的兜底）
      const whole = await transcribeWhole(job, cfg, engine, liveFailed && Boolean(doubaoProblem), signal, sttInfo);
      if (signal.aborted) {
        endFlow(null);
        return;
      }
      raw = whole.text;
      sttEngine = whole.engine;
      sttNote += whole.note;
      if (whole.engine !== 'openai') doubaoProblem = null; // 重试成功了
    }
    // 豆包需要用户去处理（Key 无效、没开通、没额度）时，输入完成后要说一声，免得一直不知道
    const problem = doubaoProblem ? await doubaoProblem : null;
    if (problem) log('doubao unavailable, used openai instead:', problem.message);
    const doubaoNotice = problem && problem.setup ? `${problem.friendly}，这次改用了 OpenAI` : '';
    const t1 = Date.now();
    if (!raw) {
      log(`pipeline empty: audio=${Math.round((job.durationMs || 0) / 100) / 10}s stt=${t1 - t0}ms(${sttNote})`);
      endFlow('error', '没有听清，请再说一次');
      return;
    }

    let finalText = raw;
    let polishError = '';
    let polishNotice = '';
    // 两家整理用的 Key 都没填时，直接输入识别结果
    const skipPolish = !cfg.polishEnabled || !config.activePolishEngine() || shouldSkipPolish(raw, cfg, sttEngine);
    if (skipPolish) {
      finalText = quickTidy(raw, cfg);
    } else {
      showOverlay({ state: 'polishing' });
      try {
        const polished = await polishText(raw, cfg, { app: appNameForPrompt(job.app) }, { signal, info: polishInfo });
        finalText = polished.text;
        if (polished.problem && polished.problem.setup) polishNotice = `${polished.problem.friendly}，这次改用 OpenAI 整理`;
      } catch (error) {
        if (openai.isAbort(error)) throw error;
        polishError = friendlyError(error);
      }
    }
    const t2 = Date.now();
    if (signal.aborted) {
      endFlow(null);
      return;
    }

    const pasted = await insertText(finalText);
    if (pasted) startEditWatch(finalText, job.app ? job.app.name : '');
    lastResult = { text: finalText };
    lastFailed = null;
    if (cfg.historyEnabled) {
      history.add({
        app: job.app ? job.app.name : '',
        raw,
        final: finalText,
        durationMs: Math.round(job.durationMs || 0),
        sttMs: t1 - t0,
        polishMs: skipPolish ? 0 : t2 - t1,
        note: polishError ? `整理失败：${polishError}` : '',
      });
      notifySettings('history:changed');
    }

    log(
      `pipeline ok: audio=${Math.round((job.durationMs || 0) / 100) / 10}s stt=${t1 - t0}ms(${sttNote}) ` +
        `polish=${skipPolish ? 'skipped' : `${t2 - t1}ms(${polishInfo.api || '?'},effort=${polishInfo.effort || '-'},tries=${polishInfo.attempts || 1})`} ` +
        `chars=${finalText.length} pasted=${pasted}` +
        (polishError ? ` polishError=${polishError}` : '')
    );

    if (!pasted) endFlow('notice', '已复制到剪贴板，按 ⌘V 粘贴', 3000);
    else if (polishError) endFlow('notice', `整理失败，已输入原文（${polishError}）`, 3500);
    else if (doubaoNotice || polishNotice) endFlow('notice', doubaoNotice || polishNotice, 4000);
    else endFlow('done', '', 450);
  } catch (error) {
    if (openai.isAbort(error)) {
      endFlow(null);
      return;
    }
    job.stream = null;
    lastFailed = job;
    const friendly = friendlyError(error);
    log('pipeline failed:', friendly, '|', error && error.status, error && error.message);
    endFlow('error', friendly, 4000);
  }
}

function registerRecordingIpc() {
  const fromOverlay = (event) => overlayWin && !overlayWin.isDestroyed() && event.sender === overlayWin.webContents;

  ipcMain.on('rec:data', (event, payload) => {
    if (!fromOverlay(event) || !payload || payload.id !== sessionId || state !== 'finishing') return;
    clearTimeout(timers.finish);
    timers.finish = null;
    const audio = Buffer.from(payload.audio || []);
    if ((payload.durationMs || 0) < MIN_AUDIO_MS || audio.length < 1200) {
      endFlow(null);
      return;
    }
    runPipeline({
      audio,
      mime: payload.mime || 'audio/webm',
      app: targetApp,
      durationMs: payload.durationMs,
      engine: config.activeEngine(),
      stream: streamWaiter && streamWaiter.id === sessionId ? streamWaiter.promise : null,
    });
  });

  ipcMain.on('rec:streamResult', (event, payload) => {
    if (!fromOverlay(event) || !payload || !streamWaiter || payload.id !== streamWaiter.id) return;
    streamWaiter.resolve(payload);
  });

  ipcMain.on('rec:error', (event, payload) => {
    if (!fromOverlay(event) || !payload || payload.id !== sessionId) return;
    if (state !== 'recording' && state !== 'finishing') return;
    log('recording error:', payload.message);
    endFlow('error', `无法使用麦克风：${payload.message || '未知原因'}`, 4000);
  });
}

// 测速工具用：让浮窗页面跑一次实时识别测试，返回服务器的全部回应
function benchRealtime(params) {
  return overlayCall('bench:realtime', 'bench:realtimeResult', params, (params.waitMs || 15000) + 120000);
}

// ---------------------------------------------------------------- 小助手（快捷键 + 粘贴）

function helperPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'shuoxie-helper');
  return path.join(__dirname, '..', 'native', 'bin', 'shuoxie-helper');
}

function startHelper() {
  helper = new Helper(helperPath());
  helper.triggerKey = config.load().triggerKey;
  // 用 Fn 做触发键时独占这个键，尽量不让其他也监听 Fn 的应用（比如微信的语音输入）同时被触发
  helper.swallow = helper.triggerKey === 'fn';
  helper.on('down', onTriggerDown);
  helper.on('up', onTriggerUp);
  helper.on('esc', cancelFlow);
  helper.on('other', onOtherKey);
  helper.on('hold', onTriggerHold);
  helper.on('axedit', onUserEdit);
  helper.on('axwatch', (message) => {
    // 只记录这个应用能不能读到，不记录任何内容
    if (editWatch && editWatch.id === message.id && message.app) editWatch.app = message.app;
    log(`learn: watch ${message.ok ? 'started' : 'unavailable'} app=${message.app || '-'} role=${message.role || '-'}${message.reason ? ` reason=${message.reason}` : ''}`);
  });
  helper.on('status', (status) => {
    log('helper status:', status);
    untrustedPolls = 0;
    pushState();
    rebuildTray();
  });
  helper.start();

  // 用户在系统设置里打开「辅助功能」开关后，小助手有时需要重启才能生效
  setInterval(() => {
    if (!helper || helper.status !== 'untrusted') return;
    if (!systemPreferences.isTrustedAccessibilityClient(false)) return;
    untrustedPolls += 1;
    if (untrustedPolls >= 2) {
      untrustedPolls = 0;
      helper.restart();
    }
  }, 2000);
}

// ---------------------------------------------------------------- 设置窗口

function publicState() {
  const cfg = config.getPublic();
  return {
    config: cfg,
    version: app.getVersion(),
    keyLabels: KEY_LABELS,
    triggerLabel: KEY_LABELS[cfg.triggerKey] || cfg.triggerKey,
    permissions: {
      mic: micStatus(),
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    },
    helper: helper ? helper.status : 'starting',
    packaged: app.isPackaged,
  };
}

function notifySettings(channel, payload) {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send(channel, payload);
}

function pushState() {
  notifySettings('app:state', publicState());
}

function openSettings(page) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    if (page) notifySettings('nav:goto', page);
    return;
  }
  if (app.dock) app.dock.show().catch(() => {});
  settingsWin = new BrowserWindow({
    width: 900,
    height: 660,
    minWidth: 760,
    minHeight: 520,
    title: APP_TITLE,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload-settings.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  watchWebContents('settings', settingsWin.webContents);
  settingsWin.loadFile(path.join(__dirname, 'settings', 'settings.html'), page ? { hash: page } : undefined);
  settingsWin.once('ready-to-show', () => {
    settingsWin.show();
    app.focus({ steal: true });
  });
  settingsWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  settingsWin.on('closed', () => {
    settingsWin = null;
    if (app.dock) app.dock.hide();
  });
}

function openPrivacyPane(which) {
  const anchor = which === 'mic' ? 'Privacy_Microphone' : 'Privacy_Accessibility';
  shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${anchor}`);
}

function registerSettingsIpc() {
  ipcMain.handle('app:getState', () => publicState());

  ipcMain.handle('config:set', (_event, patch) => {
    const before = config.load().triggerKey;
    const result = config.set(patch);
    const cfg = config.load();
    if (cfg.triggerKey !== before && helper) {
      helper.setKey(cfg.triggerKey);
      helper.setSwallow(cfg.triggerKey === 'fn');
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin') && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: Boolean(cfg.launchAtLogin) });
    }
    rebuildTray();
    return result;
  });

  ipcMain.handle('config:setApiKey', (_event, key) => {
    let result;
    try {
      result = config.setApiKey(key);
    } catch (error) {
      log('setApiKey failed:', error);
      result = { ...config.getPublic(), saveError: String((error && error.message) || error) };
    }
    rebuildTray();
    return result;
  });

  ipcMain.handle('config:setDoubaoKey', (_event, key) => {
    let result;
    try {
      result = config.setDoubaoKey(key);
    } catch (error) {
      log('setDoubaoKey failed:', error);
      result = { ...config.getPublic(), saveError: String((error && error.message) || error) };
    }
    rebuildTray();
    return result;
  });

  ipcMain.handle('config:setArkKey', (_event, key) => {
    let result;
    try {
      result = config.setArkKey(key);
    } catch (error) {
      log('setArkKey failed:', error);
      result = { ...config.getPublic(), saveError: String((error && error.message) || error) };
    }
    return result;
  });

  ipcMain.handle('ark:test', () => testArk());
  ipcMain.handle('ark:openConsole', () => shell.openExternal(ark.CONSOLE_URL));
  ipcMain.handle('doubao:test', () => testDoubao());
  ipcMain.handle('doubao:openConsole', () => shell.openExternal(doubao.CONSOLE_URL));

  ipcMain.handle('api:test', () => openai.testConnection(config.load(), config.getApiKey()));

  ipcMain.handle('api:polishPreview', async (_event, text) => {
    const raw = String(text || '').trim();
    if (!raw) return { ok: false, message: '请先输入一段文字' };
    if (!config.activePolishEngine()) return { ok: false, message: '还没有填写 API Key' };
    try {
      const started = Date.now();
      const { text: output } = await polishText(raw, config.load(), {});
      return { ok: true, output, ms: Date.now() - started };
    } catch (error) {
      return { ok: false, message: friendlyError(error) };
    }
  });

  ipcMain.handle('perm:requestMic', async () => {
    const status = micStatus();
    if (status === 'not-determined') await systemPreferences.askForMediaAccess('microphone');
    else if (status !== 'granted') openPrivacyPane('mic');
    return publicState();
  });

  ipcMain.handle('perm:requestAccessibility', () => {
    // 第一次调用会弹出系统提示，并把「说写」加入辅助功能列表
    const trusted = systemPreferences.isTrustedAccessibilityClient(true);
    if (!trusted) openPrivacyPane('accessibility');
    return publicState();
  });

  ipcMain.handle('history:list', () => history.list());
  ipcMain.handle('history:remove', (_event, id) => {
    history.remove(String(id));
    return history.list();
  });
  ipcMain.handle('history:clear', () => {
    history.clear();
    return [];
  });
  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

// ---------------------------------------------------------------- 菜单栏图标

function statusLine() {
  if (!config.sttReady() && config.keyMigrationState() === 'pending') {
    return '⚠️ 请在钥匙串弹窗里输入密码并点「始终允许」（只需这一次）';
  }
  if (!config.sttReady()) return '⚠️ 还没有填写 API Key';
  if (micStatus() !== 'granted') return '⚠️ 还没有麦克风权限';
  if (!helper || helper.status === 'untrusted') return '⚠️ 还没有「辅助功能」权限';
  if (helper.status === 'missing') return '⚠️ 缺少小助手程序，请重新安装';
  if (helper.status !== 'ready') return '正在启动…';
  const cfg = config.load();
  const key = KEY_LABELS[cfg.triggerKey] || '';
  return cfg.triggerMode === 'hold' ? `就绪 · 按住 ${key} 说话` : `就绪 · 按一下 ${key} 开始说话`;
}

function rebuildTray() {
  if (!tray) return;
  const cfg = config.load();
  const menu = Menu.buildFromTemplate([
    { label: statusLine(), enabled: false },
    { type: 'separator' },
    { label: '打开设置…', click: () => openSettings() },
    {
      label: '智能编排',
      type: 'checkbox',
      checked: Boolean(cfg.polishEnabled),
      click: (item) => {
        config.set({ polishEnabled: item.checked });
        pushState();
      },
    },
    { type: 'separator' },
    {
      label: '复制上一次的结果',
      enabled: Boolean(lastResult),
      click: () => lastResult && clipboard.writeText(lastResult.text),
    },
    {
      label: '重试上一次失败的识别',
      enabled: Boolean(lastFailed) && state === 'idle',
      click: () => {
        if (lastFailed && state === 'idle') runPipeline(lastFailed);
      },
    },
    { label: '历史记录…', click: () => openSettings('history') },
    { type: 'separator' },
    { label: '退出说写', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`${APP_TITLE} · ${statusLine()}`);
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  rebuildTray();
}

function buildAppMenu() {
  // 菜单栏里的「编辑」菜单必须存在，设置窗口里的 ⌘C / ⌘V 才能用
  const template = [
    {
      label: APP_TITLE,
      submenu: [
        { label: '关闭设置窗口', accelerator: 'Cmd+Q', click: () => settingsWin && settingsWin.close() },
        { type: 'separator' },
        { label: '完全退出说写', click: () => app.quit() },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '拷贝', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭窗口', accelerator: 'Cmd+W', click: () => settingsWin && settingsWin.close() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------- 启动

function needsSetup() {
  if (!config.sttReady()) return true;
  if (micStatus() !== 'granted') return true;
  if (!systemPreferences.isTrustedAccessibilityClient(false)) return true;
  return false;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    // 开发诊断：`说写 --bench=<目录>` 让正在运行的应用按目录里的 plan.json 测一遍接口速度
    const bench = (argv || []).find((arg) => typeof arg === 'string' && arg.startsWith('--bench='));
    if (bench) {
      require('./bench')({ dir: bench.slice('--bench='.length), config, openai, ark, log, runRealtime: benchRealtime, transcribeRecording }).catch((error) =>
        log('bench failed', error)
      );
      return;
    }
    openSettings();
  });

  app.whenReady().then(() => {
    if (app.dock) app.dock.hide();
    config.load();
    if (config.needsKeyMigration()) {
      log('api key: migrating from old storage (keychain prompt expected once)');
      config.migrateKey().then((result) => {
        log(`api key migration: ${result}`);
        rebuildTray();
        pushState();
      });
    }
    // 记住每个模型可用的「思考强度」，下次启动不用再试探
    openai.loadHints(config.load().modelHints);
    openai.onHintsChanged((hints) => config.set({ modelHints: hints }));

    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media');
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

    // 连接豆包时附上 Key（网页自己加不了请求头，也不该拿到 Key）
    const installDoubaoAuth = () =>
      doubao.installAuth(
        session.defaultSession,
        () => config.getDoubaoKey(),
        (id) => Boolean(overlayWin) && !overlayWin.isDestroyed() && id === overlayWin.webContents.id
      );
    installDoubaoAuth();

    buildAppMenu();
    registerRecordingIpc();
    registerSettingsIpc();
    createOverlay();
    startHelper();
    createTray();

    // 边说边识别：提前准备好临时密钥，并保持它不过期
    setTimeout(keepStreamSecretFresh, 1500);
    setInterval(keepStreamSecretFresh, 10 * 60 * 1000);

    // 设置窗口打开时，定时刷新权限状态
    setInterval(() => {
      if (settingsWin && !settingsWin.isDestroyed()) pushState();
    }, 1500);

    log(`started v${app.getVersion()} packaged=${app.isPackaged} mic=${micStatus()} ax=${systemPreferences.isTrustedAccessibilityClient(false)}`);

    if (SHOT_DIR) {
      require('./devshots')({
        dir: SHOT_DIR,
        app,
        config,
        history,
        openSettings,
        getSettingsWin: () => settingsWin,
        getOverlayWin: () => overlayWin,
        showOverlay,
      }).catch((error) => {
        log('devshots failed', error);
        app.quit();
      });
      return;
    }

    if (E2E_DIR) {
      const setTrigger = (key) => {
        // 自检用的键（右 Shift）不在设置的可选项里，直接告诉小助手即可
        helper.setKey(key);
        helper.setSwallow(key === 'fn');
      };
      const useFakeDoubao = (url) => {
        doubao.useEndpointForTest(url);
        installDoubaoAuth();
      };
      require('./deve2e')({
        dir: E2E_DIR,
        app,
        config,
        openSettings,
        getSettingsWin: () => settingsWin,
        setTrigger,
        useFakeDoubao,
        useFakeArk: ark.useBaseUrlForTest,
        testDoubao,
      }).catch((error) => {
        log('e2e failed', error);
        app.quit();
      });
      return;
    }

    if (needsSetup() || process.argv.includes('--settings')) openSettings('start');
  });

  app.on('activate', () => openSettings());
  // 关掉设置窗口后继续在后台运行
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    if (helper) unduckAudio();
    if (helper) helper.stop();
  });
}
