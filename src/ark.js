'use strict';

// 豆包大模型（火山引擎「火山方舟」）：负责整理文字。
// 和语音识别（doubao.js）是火山引擎上的两个不同服务，各用各的 API Key。

const { call, isAbort, ApiError } = require('./openai');

const BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
const CONSOLE_URL = 'https://ark.volcengine.com/region:cn-beijing/apiKey';

let baseUrl = BASE_URL;
// 仅开发自检使用：改为连接本机的假服务器
function useBaseUrlForTest(url) {
  baseUrl = url;
}

class ArkError extends Error {
  constructor(friendly, { setup = false, detail = '', status = 0, code = '' } = {}) {
    super(detail || friendly);
    this.name = 'ArkError';
    this.friendly = friendly;
    this.setup = setup; // 需要用户去处理的问题（Key 无效、没开通、欠费、额度用完）
    this.status = status;
    this.code = code;
  }
}

function explain(error) {
  if (!(error instanceof ApiError)) return new ArkError(String((error && error.message) || error));
  const code = String(error.code || '');
  const extra = { status: error.status, code, detail: `${error.status} ${code} ${String(error.message || '').slice(0, 200)}`.trim() };
  if (code === 'timeout') return new ArkError('豆包整理超时', extra);
  if (error.status === 0) return new ArkError('连不上火山方舟，请检查网络', extra);
  if (error.status === 401) return new ArkError('火山方舟 API Key 无效', { ...extra, setup: true });
  if (code === 'ModelNotOpen') return new ArkError('火山方舟还没有开通这个豆包模型', { ...extra, setup: true });
  if (/Overdue/i.test(code)) return new ArkError('火山引擎账户欠费', { ...extra, setup: true });
  if (code === 'QuotaExceeded' || code === 'SetLimitExceeded') {
    return new ArkError('豆包整理的额度已用完', { ...extra, setup: true });
  }
  if (error.status === 404) return new ArkError('豆包模型名称不对，或者账号不能用这个模型', { ...extra, setup: true });
  if (error.status === 403) return new ArkError('火山方舟拒绝了请求，请检查 Key 的权限', { ...extra, setup: true });
  if (error.status === 429) return new ArkError('豆包请求太频繁，请稍后再试', extra);
  if (error.status >= 500) return new ArkError('豆包服务暂时出错', extra);
  return new ArkError(`豆包拒绝了请求（${error.status}）`, extra);
}

// 给指令 + 给内容 → 拿到文字
async function complete(cfg, apiKey, instructions, input, { signal, info, extra } = {}) {
  let json;
  try {
    json = await call(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: String(cfg.doubaoPolishModel || '').trim(),
        messages: [
          { role: 'system', content: instructions },
          { role: 'user', content: input },
        ],
        thinking: { type: 'disabled' }, // 整理文字不需要「深度思考」，不关掉会慢很多
        temperature: 0.1, // 越低越老实，不自由发挥
        ...(extra || {}),
      }),
      signal,
      timeoutMs: 15000,
    });
  } catch (error) {
    if (isAbort(error)) throw error;
    throw explain(error);
  }
  if (info) Object.assign(info, { api: 'ark', effort: 'off', attempts: 1, usage: json && json.usage, tier: json && json.service_tier });
  const choice = json && json.choices && json.choices[0];
  return String((choice && choice.message && choice.message.content) || '');
}

module.exports = { CONSOLE_URL, ArkError, useBaseUrlForTest, complete, origin: () => new URL(baseUrl).origin };
