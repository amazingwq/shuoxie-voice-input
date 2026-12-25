'use strict';

// 与 OpenAI 通信：语音转文字（transcribe）和智能编排（polish）。
// 使用 Electron 的 net.fetch，它会自动走系统代理。

const { net } = require('electron');
const crypto = require('crypto');
const { cleanTerms, buildSttPrompt, buildPolishInstructions, buildPolishInput } = require('./prompt');

class ApiError extends Error {
  constructor(status, message, code, param) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || '';
    this.param = param || '';
  }
}

function isAbort(error) {
  return Boolean(error && error.name === 'AbortError');
}

function baseUrl(cfg) {
  return String(cfg.apiBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
}

function authHeaders(apiKey) {
  return { Authorization: `Bearer ${apiKey}` };
}

// 偶发的网络错误（连接被重置、代理刚切换等）自动再试一次
async function call(url, options = {}) {
  try {
    return await callOnce(url, options);
  } catch (error) {
    const retryable = error instanceof ApiError && error.code === 'network';
    if (!retryable || (options.signal && options.signal.aborted)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return callOnce(url, options);
  }
}

async function callOnce(url, { method = 'GET', headers = {}, body, signal, timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await net.fetch(url, { method, headers, body, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      const err = json && json.error;
      const message =
        (err && (typeof err === 'string' ? err : err.message || err.code)) || text.slice(0, 300) || res.statusText;
      throw new ApiError(res.status, String(message), err && err.code, err && err.param);
    }
    return json !== null ? json : text;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal && signal.aborted) {
      const aborted = new Error('aborted');
      aborted.name = 'AbortError';
      throw aborted;
    }
    if (timedOut) throw new ApiError(0, 'timeout', 'timeout');
    throw new ApiError(0, (error && error.message) || String(error), 'network');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// ---------- 语音转文字 ----------

function buildMultipart(fields, file) {
  const boundary = '----ShuoXie' + crypto.randomBytes(12).toString('hex');
  const chunks = [];
  for (const [name, value] of fields) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8')
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(file.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function fileInfo(mime) {
  const type = String(mime || 'audio/webm').split(';')[0].trim() || 'audio/webm';
  let ext = 'webm';
  if (/mp4|m4a|aac/.test(type)) ext = 'm4a';
  else if (/ogg/.test(type)) ext = 'ogg';
  else if (/wav/.test(type)) ext = 'wav';
  else if (/mpeg|mp3/.test(type)) ext = 'mp3';
  return { name: `speech.${ext}`, type };
}

// 同一个请求准备几种写法：最完整的放前面，接口不接受某个参数（返回 400）时自动退到下一种。
function sttVariants(cfg) {
  const model = String(cfg.sttModel || 'gpt-transcribe').trim();
  const mode = cfg.languageMode;
  const terms = cleanTerms(cfg.dictionary).slice(0, 200);
  const context = buildSttPrompt(cfg);
  const contextWithTerms = buildSttPrompt(cfg, { withTerms: true });
  const variants = [];

  if (/^gpt-transcribe/i.test(model)) {
    // 新模型：支持 languages（多语言）和 keywords（关键词）
    const languageSets =
      mode === 'zh-en' ? [['zh-cn', 'en'], ['zh', 'en']] : mode === 'zh' ? [['zh-cn'], ['zh']] : mode === 'en' ? [['en']] : [[]];
    for (const languages of languageSets) {
      const fields = [];
      if (context) fields.push(['prompt', context]);
      for (const code of languages) fields.push(['languages[]', code]);
      for (const term of terms) fields.push(['keywords[]', term]);
      variants.push(fields);
    }
  } else {
    // 旧模型：只支持单个 language，词典写进 prompt
    const language = mode === 'en' ? 'en' : mode === 'auto' ? '' : 'zh';
    const fields = [];
    if (contextWithTerms) fields.push(['prompt', contextWithTerms]);
    if (language) fields.push(['language', language]);
    variants.push(fields);
  }
  variants.push(contextWithTerms ? [['prompt', contextWithTerms]] : []);
  return { model, variants };
}

const sttVariantMemo = new Map();

async function transcribe(audio, mime, cfg, apiKey, { signal, info } = {}) {
  const { model, variants } = sttVariants(cfg);
  const fileMeta = fileInfo(mime);
  const url = baseUrl(cfg) + '/audio/transcriptions';
  const memoKey = `${url}|${model}|${cfg.languageMode}`;
  const start = Math.min(sttVariantMemo.get(memoKey) || 0, variants.length - 1);
  let lastError = null;

  for (let index = start; index < variants.length; index += 1) {
    const { body, contentType } = buildMultipart([['model', model], ...variants[index]], { ...fileMeta, data: audio });
    try {
      const json = await call(url, {
        method: 'POST',
        headers: { ...authHeaders(apiKey), 'Content-Type': contentType },
        body,
        signal,
        timeoutMs: 90000,
      });
      sttVariantMemo.set(memoKey, index);
      if (info) {
        info.variant = index;
        info.fields = variants[index].map(([name, value]) => (name === 'prompt' ? 'prompt' : `${name}=${value}`));
      }
      const text = typeof json === 'string' ? json : json && json.text;
      return String(text || '').trim();
    } catch (error) {
      lastError = error;
      const canFallBack = error instanceof ApiError && error.status === 400 && index < variants.length - 1;
      if (!canFallBack) throw error;
    }
  }
  throw lastError;
}

// ---------- 智能编排 ----------

const effortMemo = new Map(); // 模型 -> 可用的 reasoning effort（'' 表示不传）
const chatOnlyBases = new Set(); // 不支持 /responses 的接口地址（一些中转服务）

function extractResponsesText(json) {
  if (json && typeof json.output_text === 'string') return json.output_text;
  const parts = [];
  for (const item of (json && json.output) || []) {
    if (item.type !== 'message') continue;
    for (const content of item.content || []) {
      if (content.type === 'output_text' && typeof content.text === 'string') parts.push(content.text);
    }
  }
  return parts.join('');
}

// 整理不需要“深度思考”，思考强度越低越快。不同模型支持的档位不一样，所以从最低档开始试，
// 试出来之后记住（并保存到设置里），以后直接用。
const EFFORT_ORDER = ['none', 'minimal', 'low', ''];
let hintsListener = null;

function loadHints(hints) {
  for (const [model, effort] of Object.entries(hints || {})) {
    if (typeof effort === 'string') effortMemo.set(model, effort);
  }
}

function onHintsChanged(listener) {
  hintsListener = listener;
}

function rememberEffort(model, effort) {
  if (effortMemo.get(model) === effort) return;
  effortMemo.set(model, effort);
  if (hintsListener) {
    try {
      hintsListener(Object.fromEntries(effortMemo));
    } catch (_) {}
  }
}

function isEffortError(error) {
  return error instanceof ApiError && error.status === 400 && /reasoning|effort/i.test(`${error.message} ${error.param}`);
}

function rawResponses(base, apiKey, body, signal) {
  return call(base + '/responses', {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    timeoutMs: 60000,
  });
}

async function polishViaResponses(base, model, instructions, input, apiKey, signal, info) {
  const remembered = effortMemo.has(model) ? effortMemo.get(model) : null;
  const efforts = remembered !== null ? [remembered, ...EFFORT_ORDER.filter((e) => e !== remembered)] : EFFORT_ORDER;
  let lastError = null;
  let attempts = 0;
  for (const effort of efforts) {
    const body = { model, instructions, input, store: false };
    if (effort) body.reasoning = { effort };
    attempts += 1;
    try {
      const json = await rawResponses(base, apiKey, body, signal);
      rememberEffort(model, effort);
      if (info) Object.assign(info, { api: 'responses', effort: effort || 'default', attempts });
      return extractResponsesText(json);
    } catch (error) {
      lastError = error;
      if (!isEffortError(error)) throw error;
    }
  }
  throw lastError;
}

async function polishViaChat(base, model, instructions, input, apiKey, signal) {
  const json = await call(base + '/chat/completions', {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: instructions },
        { role: 'user', content: input },
      ],
    }),
    signal,
    timeoutMs: 60000,
  });
  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (Array.isArray(content)) return content.map((part) => (part && part.text) || '').join('');
  return String(content || '');
}

function tidyOutput(text, raw) {
  let out = String(text || '').trim();
  out = out.replace(/^<transcript>\s*/i, '').replace(/\s*<\/transcript>$/i, '');
  out = out.replace(/^```[a-z]*\n([\s\S]*?)\n```$/i, '$1');
  out = out.replace(/^输出[:：]\s*/, '').trim();
  if (!out) return raw;
  // 输出比原文长出一大截，多半是模型没按要求整理而是在“回答”，这时宁可用原文
  if (out.length > raw.length * 2 + 80) return raw;
  return out;
}

// 用整理模型完成一次「给指令 + 给内容 → 拿到文字」的请求。整理和自动学习词典都用它
async function complete(cfg, apiKey, instructions, input, { signal, info } = {}) {
  const model = String(cfg.polishModel || '').trim();
  const base = baseUrl(cfg);
  let text;

  if (!chatOnlyBases.has(base)) {
    try {
      text = await polishViaResponses(base, model, instructions, input, apiKey, signal, info);
    } catch (error) {
      const endpointMissing =
        error instanceof ApiError &&
        (error.status === 404 || error.status === 405) &&
        error.code !== 'model_not_found' &&
        !/model/i.test(error.message);
      if (!endpointMissing) throw error;
      chatOnlyBases.add(base);
    }
  }
  if (text === undefined) {
    text = await polishViaChat(base, model, instructions, input, apiKey, signal);
    if (info) Object.assign(info, { api: 'chat', effort: '-', attempts: 1 });
  }
  return text;
}

async function polish(raw, cfg, apiKey, ctx = {}, { signal, info } = {}) {
  const text = await complete(cfg, apiKey, buildPolishInstructions(cfg, ctx), buildPolishInput(raw), { signal, info });
  return tidyOutput(text, String(raw).trim());
}

// ---------- 测试连接 ----------

const POLISH_MODEL_PREFERENCE = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-5.6-luna', 'gpt-5.4-mini', 'gpt-6.2-sol'];

// 生成 0.8 秒几乎无声的 WAV，用来验证识别接口和参数是否可用
function silentWav() {
  const sampleRate = 16000;
  const samples = Math.floor(sampleRate * 0.8);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round((Math.random() - 0.5) * 40), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function isTextModel(id) {
  if (!/^(gpt-|o\d|chat)/i.test(id)) return false;
  return !/(transcribe|whisper|audio|realtime|live|image|tts|embedding|moderation|search|codex|cyber|rosalind)/i.test(id);
}

// 当前整理模型不可用时，从账号实际能用的模型里挑一个又快又省的作为建议
function suggestPolishModel(ids) {
  const preferred = POLISH_MODEL_PREFERENCE.find((id) => ids.includes(id));
  if (preferred) return preferred;
  const candidates = ids.filter((id) => isTextModel(id) && !/\d{4}-\d{2}-\d{2}|preview|pro\b/i.test(id));
  const newest = (pattern) => candidates.filter((id) => pattern.test(id)).sort().pop();
  return newest(/luna/i) || newest(/mini/i) || newest(/terra/i) || newest(/nano/i) || '';
}

async function testConnection(cfg, apiKey) {
  const result = {
    ok: false,
    message: '',
    models: [],
    stt: { ok: false, message: '' },
    polish: { ok: false, message: '', sample: '' },
    suggestedPolishModel: '',
  };
  if (!apiKey) {
    result.message = '还没有填写 API Key';
    return result;
  }

  let ids = [];
  try {
    const json = await call(baseUrl(cfg) + '/models', { headers: authHeaders(apiKey), timeoutMs: 20000 });
    ids = ((json && json.data) || []).map((model) => model.id).filter(Boolean);
  } catch (error) {
    result.message = describeError(error);
    return result;
  }
  result.ok = true;
  result.models = ids.filter(isTextModel).sort();
  result.suggestedPolishModel = suggestPolishModel(ids);

  const [stt, polished] = await Promise.allSettled([
    transcribe(silentWav(), 'audio/wav', cfg, apiKey),
    polish('嗯那个测试一下啊今天天气不错', cfg, apiKey, {}),
  ]);
  if (stt.status === 'fulfilled') result.stt = { ok: true, message: '' };
  else result.stt = { ok: false, message: describeError(stt.reason) };
  if (polished.status === 'fulfilled') result.polish = { ok: true, message: '', sample: polished.value };
  else result.polish = { ok: false, message: describeError(polished.reason), sample: '' };
  return result;
}

// ---------- 把错误翻译成人话 ----------

function describeError(error) {
  if (!error) return '未知错误';
  if (isAbort(error)) return '已取消';
  if (!(error instanceof ApiError)) return String(error.message || error);
  const detail = String(error.message || '').slice(0, 160);
  if (error.code === 'timeout') return '请求超时，请检查网络后重试';
  if (error.status === 0) return '连不上服务器，请检查网络或代理';
  if (error.status === 401) return 'API Key 无效或已失效';
  if (error.status === 403) return `没有权限使用该接口或模型（${detail}）`;
  if (error.status === 404) return /model/i.test(detail) || error.code === 'model_not_found' ? `模型不存在或当前账号不可用（${detail}）` : '接口地址不正确（404）';
  if (error.status === 429) {
    return /quota|billing|balance/i.test(`${error.code} ${detail}`) ? 'OpenAI 账户余额不足，请充值' : '请求太频繁，请稍后再试';
  }
  if (error.status === 413) return '录音太长，超过了大小限制';
  if (error.status >= 500) return 'OpenAI 服务暂时出错，请稍后重试';
  return `请求失败（${error.status}）：${detail}`;
}

// ---------- 边说边识别（实时接口） ----------

// 实测（2026-12）：gpt-transcribe 走实时通道，按结束键后等 1.0–1.6 秒，且准确度与原来完全一样；
// gpt-live-transcribe 再快 0.3 秒左右，但输出格式粗糙（PRD 写成 P R D、百分之二十不转成 20%），所以不用。
const STREAM_MODEL_DEFAULT = 'gpt-transcribe';

function streamModel(cfg) {
  return String(cfg.streamModel || STREAM_MODEL_DEFAULT).trim();
}

function realtimeUrl(cfg) {
  return baseUrl(cfg).replace(/^http/, 'ws') + '/realtime?intent=transcription';
}

// 连接建立后发给服务器的配置：用哪个模型、说什么语言、词典里有哪些词
function buildRealtimeSessionUpdate(cfg) {
  const transcription = { model: streamModel(cfg) };
  const prompt = buildSttPrompt(cfg);
  if (prompt) transcription.prompt = prompt;
  const mode = cfg.languageMode;
  const languages = mode === 'zh-en' ? ['zh-cn', 'en'] : mode === 'zh' ? ['zh-cn'] : mode === 'en' ? ['en'] : null;
  if (languages) transcription.languages = languages;
  const terms = cleanTerms(cfg.dictionary).slice(0, 200);
  if (terms.length) transcription.keywords = terms;
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription,
          // 不让服务器自己判断什么时候算说完，由我们在用户按下结束键时提交
          turn_detection: null,
        },
      },
    },
  };
}

// 申请一个一小时内有效的临时密钥，返回 { value, expiresAt(毫秒时间戳) }
async function createStreamSecret(cfg, apiKey) {
  const session = { type: 'transcription', audio: { input: { transcription: { model: streamModel(cfg) } } } };
  let json;
  try {
    json = await createClientSecret(cfg, apiKey, { expires_after: { anchor: 'created_at', seconds: 3600 }, session });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 400) throw error;
    json = await createClientSecret(cfg, apiKey, { session });
  }
  const value = json && json.value;
  if (!value) throw new ApiError(0, '服务器没有返回临时密钥', 'bad_response');
  const expiresAt = json.expires_at ? json.expires_at * 1000 : Date.now() + 9 * 60 * 1000;
  return { value, expiresAt };
}

// 实时识别用的临时密钥：浮窗页面只拿到这个短期有效的密钥，拿不到真正的 API Key
async function createClientSecret(cfg, apiKey, body, { signal } = {}) {
  return call(baseUrl(cfg) + '/realtime/client_secrets', {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    timeoutMs: 15000,
  });
}

async function listModels(cfg, apiKey) {
  const json = await call(baseUrl(cfg) + '/models', { headers: authHeaders(apiKey), timeoutMs: 20000 });
  return ((json && json.data) || []).map((model) => model.id).filter(Boolean);
}

module.exports = {
  transcribe,
  polish,
  complete,
  testConnection,
  silentWav,
  describeError,
  isAbort,
  ApiError,
  loadHints,
  onHintsChanged,
  // 供 ark.js（豆包整理）复用
  call,
  tidyOutput,
  listModels,
  createClientSecret,
  createStreamSecret,
  realtimeUrl,
  buildRealtimeSessionUpdate,
  streamModel,
  // 以下仅供测速工具（bench.js）使用
  rawResponses,
  extractResponsesText,
  baseUrl,
};
