'use strict';

// 测速工具（开发诊断用）：按照目录里的 plan.json，实测识别和整理接口各种配置的耗时，
// 结果写到同一个目录的 bench.json。用应用里已保存的 API Key，Key 本身不会写进结果。
//
// 触发方式：/Applications/说写.app/Contents/MacOS/ShuoXie --bench=<目录>
//
// plan.json 示例：
// {
//   "stt":    [ { "file": "long.wav" } ],
//   "polish": [ { "model": "gpt-6-luna", "effort": "none", "sample": "long" } ],
//   "samples": { "long": "……" },
//   "compare": [ { "file": "a.wav", "ref": "标准答案" } ]   同一段录音让两个识别引擎各跑一遍
// }

const fs = require('fs');
const path = require('path');
const { buildPolishInstructions, buildPolishInput } = require('./prompt');
const learn = require('./learn');

// 依次执行，但同时最多跑 limit 个
async function runLimited(items, limit, task) {
  const queue = items.slice();
  const worker = async () => {
    while (queue.length) await task(queue.shift());
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// 从 WAV 文件里取出原始 PCM 数据（要求 24kHz、单声道、16 位）
function wavToPcm(buffer) {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'data') return buffer.subarray(offset + 8, Math.min(buffer.length, offset + 8 + size));
    offset += 8 + size + (size % 2);
  }
  throw new Error('WAV 文件里没有找到音频数据');
}

module.exports = async function runBench({ dir, config, openai, ark, log, runRealtime, transcribeRecording }) {
  const cfg = config.load();
  const apiKey = config.getApiKey();
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
  const out = {
    startedAt: new Date().toISOString(),
    config: { sttModel: cfg.sttModel, polishModel: cfg.polishModel, languageMode: cfg.languageMode },
    models: [],
    stt: [],
    polish: [],
    realtime: [],
    judge: [],
    compare: [],
    errors: [],
    done: false,
  };
  const save = () => fs.writeFileSync(path.join(dir, 'bench.json'), JSON.stringify(out, null, 2));
  log('bench started');

  if (plan.listModels !== false) {
    try {
      out.models = (await openai.listModels(cfg, apiKey)).sort();
    } catch (error) {
      out.errors.push(`models: ${error.status || ''} ${error.code || ''} ${error.message || error}`);
    }
    save();
  }

  for (const item of plan.stt || []) {
    const started = Date.now();
    const info = {};
    const entry = { file: item.file };
    try {
      const audio = fs.readFileSync(path.join(dir, item.file));
      const sttCfg = { ...cfg, ...(item.config || {}) };
      entry.text = await openai.transcribe(audio, item.mime || 'audio/wav', sttCfg, apiKey, { info });
      entry.variant = info.variant;
      entry.fields = info.fields;
    } catch (error) {
      entry.error = `${error.status || ''} ${error.message || error}`.trim();
    }
    entry.ms = Date.now() - started;
    out.stt.push(entry);
    save();
  }

  // 每一项可以用 level 指定整理力度；engine 为 doubao 时走火山方舟，extra 是附加的请求参数
  const instructionsFor = (item) =>
    buildPolishInstructions(
      { ...cfg, ...(plan.polishConfig || {}), ...(item.level ? { polishLevel: item.level } : {}) },
      { app: plan.app || '' }
    );
  out.instructionsLength = instructionsFor({}).length;
  await runLimited(plan.polish || [], plan.polishParallel || 1, async (item) => {
    const instructions = instructionsFor(item);
    if (item.engine === 'doubao') {
      const entry = { engine: 'doubao', model: item.model, level: item.level || '', sample: item.sample, extra: item.extra };
      const info = {};
      const started = Date.now();
      try {
        const input = buildPolishInput((plan.samples || {})[item.sample] || item.sample || '');
        entry.output = await ark.complete({ doubaoPolishModel: item.model }, config.getArkKey(), instructions, input, { info, extra: item.extra });
        Object.assign(entry, { usage: info.usage, servedTier: info.tier });
      } catch (error) {
        entry.error = String(error.message || error).slice(0, 300);
      }
      entry.ms = Date.now() - started;
      out.polish.push(entry);
      save();
      return;
    }
    const body = {
      model: item.model,
      instructions,
      input: buildPolishInput((plan.samples || {})[item.sample] || item.sample || ''),
      store: false,
    };
    if (item.effort) body.reasoning = { effort: item.effort };
    if (item.tier) body.service_tier = item.tier;
    const entry = { model: item.model, effort: item.effort || '', level: item.level || '', tier: item.tier || '', sample: item.sample };
    const started = Date.now();
    try {
      const json = await openai.rawResponses(openai.baseUrl(cfg), apiKey, body);
      entry.ms = Date.now() - started;
      entry.output = openai.extractResponsesText(json);
      entry.usage = json && json.usage;
      entry.servedTier = json && json.service_tier;
    } catch (error) {
      entry.ms = Date.now() - started;
      entry.error = `${error.status || ''} ${error.message || error}`.trim().slice(0, 300);
    }
    out.polish.push(entry);
    save();
  });

  // 自动学习词典：给出「原来输出的」和「用户改成的」，看模型判断哪些是听错的词
  for (const item of plan.judge || []) {
    const entry = { name: item.name, original: item.original, edited: item.edited, expect: item.expect };
    entry.worthJudging = learn.worthJudging(item.original, item.edited);
    if (entry.worthJudging) {
      const started = Date.now();
      try {
        const answer = await openai.complete(cfg, apiKey, learn.buildJudgeInstructions(), learn.buildJudgeInput(item.original, item.edited));
        entry.ms = Date.now() - started;
        entry.answer = String(answer).slice(0, 300);
        entry.corrections = learn.parseCorrections(answer, item.original, item.edited);
      } catch (error) {
        entry.ms = Date.now() - started;
        entry.error = `${error.status || ''} ${error.message || error}`.trim().slice(0, 300);
      }
    } else {
      entry.corrections = [];
    }
    out.judge.push(entry);
    save();
  }

  // 实时识别：每一项先申请一个临时密钥，再让浮窗页面连上去把录音按真实语速发一遍
  const wsBase = openai.baseUrl(cfg).replace(/^http/, 'ws');
  let cachedSecret = null;
  for (const item of plan.realtime || []) {
    const entry = { name: item.name, file: item.file };
    try {
      if (!cachedSecret || item.newSecret !== false) {
        const started = Date.now();
        const secret = await openai.createClientSecret(cfg, apiKey, item.secretBody);
        entry.secretMs = Date.now() - started;
        entry.secretInfo = {
          prefix: String(secret.value || '').slice(0, 3),
          expires_at: secret.expires_at,
          sessionType: secret.session && secret.session.type,
        };
        cachedSecret = secret.value;
      }
      const pcm = wavToPcm(fs.readFileSync(path.join(dir, item.file)));
      const protocols = (item.protocols || ['realtime', 'openai-insecure-api-key.{secret}']).map((value) =>
        value.replace('{secret}', cachedSecret)
      );
      const started = Date.now();
      entry.result = await runRealtime({
        url: item.url || `${wsBase}/realtime?intent=transcription`,
        protocols,
        sessionUpdate: item.sessionUpdate,
        pcm: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
        chunkMs: item.chunkMs,
        pace: item.pace,
        preCommitDelayMs: item.preCommitDelayMs,
        commit: item.commit,
        waitMs: item.waitMs,
        quietMs: item.quietMs,
        settleMs: item.settleMs,
      });
      entry.totalMs = Date.now() - started;
      entry.audioSeconds = Math.round(pcm.length / 480) / 100;
    } catch (error) {
      entry.error = `${error.status || ''} ${error.message || error}`.trim().slice(0, 400);
    }
    out.realtime.push(entry);
    save();
  }

  // 两个识别引擎对比：按真实语速播放同一段录音，和平时说话走的是同一套代码。
  // ms 是「说完」到「拿到最终文字」的等待时间
  for (const item of plan.compare || []) {
    const entry = { file: item.file, ref: item.ref || '', runs: [] };
    out.compare.push(entry);
    for (let round = 0; round < (item.rounds || 1); round += 1) {
      for (const engine of item.engines || plan.engines || ['openai', 'doubao']) {
        try {
          const audio = fs.readFileSync(path.join(dir, item.file));
          const result = await transcribeRecording(engine, audio, {
            pace: 1,
            override: { ...(plan.override || {}), ...(item.override || {}) },
            request: { ...(plan.request || {}), ...(item.request || {}) },
          });
          entry.runs.push({ engine, ...result });
        } catch (error) {
          entry.runs.push({ engine, ok: false, reason: String(error.message || error) });
        }
        save();
      }
    }
  }

  out.done = true;
  out.finishedAt = new Date().toISOString();
  save();
  log('bench finished');
};
