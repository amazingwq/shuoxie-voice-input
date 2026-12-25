'use strict';

// 豆包（火山引擎「豆包流式语音识别模型 2.0」）在主程序这一侧的部分：
// 准备识别参数和热词、在建立连接时附上 API Key、检查 Key 是否可用、把错误翻译成人话。
// 真正收发声音的代码在 overlay/doubao.js。

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { cleanTerms } = require('./prompt');

const ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
const RESOURCE_ID = 'volc.seedasr.sauc.duration'; // 2.0 模型，按录音时长计费
const CONSOLE_URL = 'https://console.volcengine.com/speech/new/setting/apikeys';

let endpoint = ENDPOINT;
// 仅开发自检使用：改为连接本机的假服务器
function useEndpointForTest(url) {
  endpoint = url;
}

class DoubaoError extends Error {
  constructor(friendly, extra = {}) {
    super(extra.detail || friendly);
    this.name = 'DoubaoError';
    this.friendly = friendly;
    this.code = extra.code || 0;
    this.status = extra.status || 0;
    this.setup = Boolean(extra.setup); // 需要用户去处理的问题（Key 无效、没开通、余额不足）
  }
}

// ---------------------------------------------------------------- 识别参数

// 热词直传的上限是 100 个 token。官方没给算法，这里按「一个汉字算 1 个、约 3 个字母算 1 个」保守估计
const HOTWORD_TOKEN_BUDGET = 80;

function estimateTokens(term) {
  const cjk = (term.match(/[\u3400-\u9fff]/g) || []).length;
  const other = term.replace(/[\u3400-\u9fff\s]/g, '').length;
  return cjk + Math.ceil(other / 3) + 1;
}

// 词典放不下时优先保留最近加的词（新词加在末尾）
function pickHotwords(dictionary) {
  const picked = [];
  let used = 0;
  for (const term of cleanTerms(dictionary).slice().reverse()) {
    const cost = estimateTokens(term);
    if (used + cost > HOTWORD_TOKEN_BUDGET) continue;
    used += cost;
    picked.push(term);
  }
  return picked.reverse();
}

function buildRequest(cfg) {
  const request = {
    model_name: 'bigmodel',
    enable_nonstream: true, // 每说完一句，服务器会把这句再精修一遍（官方叫「二遍识别」）
    enable_itn: true, // 百分之二十 → 20%
    enable_punc: true, // 加标点
    enable_ddc: true, // 去掉口头禅和重复
    show_utterances: true,
    result_type: 'full',
  };
  const hotwords = pickHotwords(cfg.dictionary);
  const context = {};
  if (hotwords.length) context.hotwords = hotwords.map((word) => ({ word }));
  // 设置里的「我的背景」：知道说话人平时聊什么，行业用语更容易听对（实测 FOMO 从 FAMO / fomo 变成写法正确）
  const background = String(cfg.background || '').trim().slice(0, 300);
  if (background) {
    context.context_type = 'dialog_ctx';
    context.context_data = [{ text: background }];
  }
  // 文档要求：这个字段本身是一段 JSON 文字，不是对象
  if (Object.keys(context).length) request.corpus = { context: JSON.stringify(context) };
  return {
    user: { uid: 'shuoxie' },
    audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
    request,
  };
}

// 修正豆包输出里英文术语的写法（实测它会把 PRD 写成「P R D」，把 Typeless 写成「TypeLess」）：
// ① 逐个字母念的缩写去掉中间的空格；② 词典里有的英文词，一律换成词典里的写法
function fixTerms(text, dictionary) {
  let out = String(text || '').replace(/(?<![A-Za-z])[A-Z](?: [A-Z])+(?![A-Za-z])/g, (letters) => letters.replace(/ /g, ''));
  for (const term of cleanTerms(dictionary)) {
    const chars = term.replace(/[\s\-_/.]/g, '');
    // 太短的词（如 Go、AI）容易误伤普通单词，不处理
    if (!/^[A-Za-z0-9]{3,}$/.test(chars) || !/[A-Za-z]/.test(chars)) continue;
    const pattern = new RegExp(`(?<![A-Za-z0-9])${chars.split('').join('[\\s\\-_/.]?')}(?![A-Za-z0-9])`, 'gi');
    out = out.replace(pattern, () => term);
  }
  return out;
}

// 交给浮窗页面的连接信息。不含 Key
function connection(cfg) {
  return { url: endpoint, request: buildRequest(cfg) };
}

// ---------------------------------------------------------------- 身份验证

function authHeaders(apiKey) {
  return {
    'X-Api-Key': apiKey,
    'X-Api-Resource-Id': RESOURCE_ID,
    'X-Api-Request-Id': crypto.randomUUID(),
    'X-Api-Connect-Id': crypto.randomUUID(),
    'X-Api-Sequence': '-1',
  };
}

// 网页里的 WebSocket 不能自己加请求头，所以由主程序在请求发出前加上。
// 只对「浮窗页面 → 豆包服务器」这一种请求生效。
function installAuth(session, getApiKey, isOverlay) {
  const { protocol, host } = new URL(endpoint);
  session.webRequest.onBeforeSendHeaders({ urls: [`${protocol}//${host}/*`] }, (details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    const key = isOverlay(details.webContentsId) ? getApiKey() : '';
    if (key) {
      delete requestHeaders.Origin;
      Object.assign(requestHeaders, authHeaders(key));
    }
    callback({ requestHeaders });
  });
}

// ---------------------------------------------------------------- 错误说明

function errorFromStatus(status, detail) {
  const extra = { status, detail: `HTTP ${status} ${detail}` };
  if (status === 401) return new DoubaoError('豆包 API Key 无效', { ...extra, setup: true });
  if (status === 403) return new DoubaoError('豆包账号没有开通「流式语音识别 2.0」', { ...extra, setup: true });
  if (status === 429) return new DoubaoError('豆包请求太频繁或额度已用完', { ...extra, setup: true });
  if (status >= 500) return new DoubaoError('豆包服务暂时出错', extra);
  return new DoubaoError(`豆包拒绝了请求（${status}）`, extra);
}

function errorFromResult(result) {
  const code = (result && result.code) || 0;
  const reason = String((result && result.reason) || '没有回应');
  const extra = { code, detail: `${code || ''} ${reason}`.trim() };
  if (/quota|balance|arrear|overdue|insufficient|exceed/i.test(reason)) {
    return new DoubaoError('豆包额度已用完或账户欠费', { ...extra, setup: true });
  }
  if (/not granted|permission|denied|unauthorized/i.test(reason)) {
    return new DoubaoError('豆包账号没有开通「流式语音识别 2.0」', { ...extra, setup: true });
  }
  if (code === 55000031) return new DoubaoError('豆包服务器繁忙', extra);
  if (code) return new DoubaoError(`豆包返回错误 ${code}`, extra);
  return new DoubaoError(`豆包识别失败：${reason}`, extra);
}

// 单独发一次握手请求，看服务器怎么说。
// 网页里的 WebSocket 连接失败时拿不到原因，靠这个区分「Key 不对」和「网络不通」。
function probe(apiKey) {
  return new Promise((resolve) => {
    const url = new URL(endpoint.replace(/^ws/, 'http'));
    const request = (url.protocol === 'http:' ? http : https).request(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        ...authHeaders(apiKey),
      },
    });
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      resolve(null);
    });
    request.on('response', (response) => {
      let body = '';
      response.on('data', (chunk) => {
        if (body.length < 2000) body += chunk;
      });
      response.on('end', () => resolve(errorFromStatus(response.statusCode, body.slice(0, 200))));
      response.on('error', () => resolve(errorFromStatus(response.statusCode, '')));
    });
    request.on('error', (error) => resolve(new DoubaoError('连不上豆包服务器，请检查网络', { detail: error.message })));
    request.setTimeout(5000, () => request.destroy(new Error('timeout')));
    request.end();
  });
}

// 识别失败后找出原因。连接阶段就失败的，再问一次服务器
async function explain(result, apiKey) {
  if (result && result.handshake) {
    const reason = await probe(apiKey);
    if (reason) return reason;
  }
  return errorFromResult(result);
}

module.exports = {
  CONSOLE_URL,
  DoubaoError,
  useEndpointForTest,
  connection,
  buildRequest,
  pickHotwords,
  fixTerms,
  installAuth,
  explain,
};
