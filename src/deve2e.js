'use strict';

// 开发自检用：用本机的假接口代替 OpenAI（包括实时识别的 WebSocket），模拟按键，走一遍完整流程后退出。
// 平时使用不会走到这里。用法：SHUOXIE_E2E_DIR=/某个目录 npx electron .

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, value) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

function keytap(bin, args) {
  return new Promise((resolve) => execFile(bin, args.map(String), () => resolve()));
}

// 假的识别结果，两种识别方式共用同一个序列。第 2 段是又短又干净的句子，用来验证「短句跳过整理」
const FAKE_TRANSCRIPTS = [
  '嗯这是第一段自检录音',
  '明天下午开会',
  '嗯这是第三段自检录音',
  '嗯这是第四段自检录音',
  '嗯这是第五段自检录音',
  '嗯这是第六段自检录音',
  '嗯这是第七段自检录音',
  '嗯这是第八段自检录音',
  '嗯这是第九段自检录音',
];

// 假的豆包服务器：按官方协议解析每一包，边收边回「目前听到的全文」，收到最后一包后给最终结果
// state.doubaoMode：ok 正常 | error 开始识别后报错 | badKey 握手时拒绝 | errorOnce 只在下一次报错
function fakeDoubaoSession(req, state, send) {
  const info = {
    key: req.headers['x-api-key'] || '',
    resource: req.headers['x-api-resource-id'] || '',
    origin: req.headers.origin || '',
    request: null,
    packets: 0,
    pcmBytes: 0,
    packetSizes: [],
    last: false,
    badFrames: 0,
  };
  state.doubaoSessions.push(info);
  const zipped = state.doubaoSessions.length % 2 === 0; // 一半的回应用压缩格式，两种都要能读
  const mode = state.doubaoMode;
  if (mode === 'errorOnce') state.doubaoMode = 'ok';
  let sequence = 0;

  const respond = (text, last) => {
    sequence += 1;
    let body = Buffer.from(JSON.stringify({ audio_info: { duration: 1 }, result: { text } }));
    if (zipped) body = zlib.gzipSync(body);
    const head = Buffer.alloc(12);
    head[0] = 0x11;
    head[1] = 0x90 | (last ? 3 : 1);
    head[2] = 0x10 | (zipped ? 1 : 0);
    head.writeInt32BE(sequence, 4);
    head.writeUInt32BE(body.length, 8);
    send(Buffer.concat([head, body]));
  };

  return (data) => {
    const type = data[1] >> 4;
    const flags = data[1] & 0x0f;
    const size = data.readUInt32BE(4);
    const body = data.subarray(8);
    if (data[0] !== 0x11 || size !== body.length) info.badFrames += 1;
    if (type === 1) {
      info.request = JSON.parse(body.toString('utf8'));
      respond('', false);
      return;
    }
    if (type !== 2) {
      info.badFrames += 1;
      return;
    }
    info.packets += 1;
    info.pcmBytes += body.length;
    if (!info.packetSizes.includes(body.length)) info.packetSizes.push(body.length);
    if (mode === 'error' || mode === 'errorOnce') {
      const message = Buffer.from('fake server busy');
      const head = Buffer.alloc(12);
      head[0] = 0x11;
      head[1] = 0xf0;
      head.writeUInt32BE(55000031, 4);
      head.writeUInt32BE(message.length, 8);
      send(Buffer.concat([head, message]));
      return;
    }
    if (flags & 2) {
      info.last = true;
      setTimeout(() => respond(state.doubaoText, true), 60);
    } else if (info.packets === 2) {
      respond(state.doubaoText.slice(0, 3), false);
    }
  };
}

// 一个最小的 WebSocket 服务端：只处理文本消息，够模拟实时识别接口用
function attachFakeRealtime(server, state) {
  server.on('upgrade', (req, socket) => {
    const isDoubao = req.url.includes('/sauc/bigmodel_async');
    if (isDoubao && state.doubaoMode === 'badKey') {
      const body = '{"error":"Invalid X-Api-Key"}';
      socket.end(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    const offered = String(req.headers['sec-websocket-protocol'] || '').split(',').map((p) => p.trim());
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        ...(offered[0] ? [`Sec-WebSocket-Protocol: ${offered[0]}`] : []),
        '',
        '',
      ].join('\r\n')
    );

    const info = { url: req.url, hasToken: offered.some((p) => p.startsWith('openai-insecure-api-key.ek_')), pcmBytes: 0, commits: 0, model: '' };
    state.wsSessions.push(info);
    const shouldFail = state.failNextWs;
    state.failNextWs = false;

    const send = (obj) => {
      const binary = Buffer.isBuffer(obj);
      const data = binary ? obj : Buffer.from(JSON.stringify(obj), 'utf8');
      const first = binary ? 0x82 : 0x81;
      let header;
      if (data.length < 126) {
        header = Buffer.from([first, data.length]);
      } else {
        header = Buffer.alloc(4);
        header[0] = first;
        header[1] = 126;
        header.writeUInt16BE(data.length, 2);
      }
      socket.write(Buffer.concat([header, data]));
    };

    const onMessage = (text) => {
      let message;
      try {
        message = JSON.parse(text);
      } catch (_) {
        return;
      }
      if (message.type === 'session.update') {
        const input = message.session.audio.input;
        info.model = input.transcription.model;
        info.languages = input.transcription.languages;
        info.keywords = input.transcription.keywords;
        info.turn = input.turn_detection;
        if (shouldFail) send({ type: 'error', error: { message: 'fake realtime failure' } });
        else send({ type: 'session.updated', session: message.session });
      } else if (message.type === 'input_audio_buffer.append') {
        info.pcmBytes += Buffer.from(message.audio, 'base64').length;
      } else if (message.type === 'input_audio_buffer.commit') {
        info.commits += 1;
        const item = `item_${state.sttCount}`;
        const transcript = FAKE_TRANSCRIPTS[state.sttCount % FAKE_TRANSCRIPTS.length];
        state.sttCount += 1;
        send({ type: 'input_audio_buffer.committed', item_id: item });
        send({ type: 'conversation.item.input_audio_transcription.delta', item_id: item, delta: transcript.slice(0, 3) });
        setTimeout(() => send({ type: 'conversation.item.input_audio_transcription.completed', item_id: item, transcript }), 60);
      }
    };

    const onBinary = isDoubao ? fakeDoubaoSession(req, state, send) : () => {};
    if (isDoubao) state.wsSessions.pop();

    let buffer = Buffer.alloc(0);
    let fragments = [];
    let fragmentsBinary = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const fin = buffer[0] & 0x80;
        const opcode = buffer[0] & 0x0f;
        const masked = buffer[1] & 0x80;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLength = masked ? 4 : 0;
        if (buffer.length < offset + maskLength + length) return;
        let payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buffer = buffer.subarray(offset + maskLength + length);
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode === 0 || opcode === 1 || opcode === 2) {
          if (opcode !== 0) fragmentsBinary = opcode === 2;
          fragments.push(payload);
          if (fin) {
            const whole = Buffer.concat(fragments);
            fragments = [];
            if (fragmentsBinary) onBinary(whole);
            else onMessage(whole.toString('utf8'));
          }
        }
      }
    });
  });
}

module.exports = async function runE2E({ dir, app, config, openSettings, getSettingsWin, setTrigger, useFakeDoubao, useFakeArk, testDoubao }) {
  fs.mkdirSync(dir, { recursive: true });
  const state = { sttCount: 0, polishCount: 0, judgeCount: 0, fileStt: 0, secrets: 0, wsSessions: [], failNextWs: false, doubaoSessions: [], doubaoMode: 'ok', doubaoText: '', arkRequests: [], arkMode: 'ok' };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url.endsWith('/audio/transcriptions')) {
        state.fileStt += 1;
        sendJson(res, { text: FAKE_TRANSCRIPTS[state.sttCount % FAKE_TRANSCRIPTS.length] });
        state.sttCount += 1;
      } else if (req.url.endsWith('/realtime/client_secrets')) {
        state.secrets += 1;
        state.secretBody = JSON.parse(body.toString('utf8'));
        sendJson(res, { value: `ek_fake_${state.secrets}`, expires_at: Math.floor(Date.now() / 1000) + 3600 });
      } else if (req.url.endsWith('/ark/chat/completions')) {
        // 假的火山方舟。state.arkMode：ok 正常 | notOpen 模型没开通 | down 服务器出错
        const request = JSON.parse(body.toString('utf8'));
        state.arkRequests.push({
          auth: req.headers.authorization || '',
          model: request.model,
          thinking: request.thinking,
          roles: request.messages.map((m) => m.role),
          hasTranscript: request.messages[1].content.includes('<transcript>'),
        });
        if (state.arkMode === 'ok') {
          sendJson(res, { choices: [{ message: { role: 'assistant', content: `【豆包整理${state.arkRequests.length}】` } }] });
        } else {
          res.statusCode = state.arkMode === 'notOpen' ? 404 : 500;
          sendJson(res, { error: { code: state.arkMode === 'notOpen' ? 'ModelNotOpen' : 'InternalServiceError', message: 'fake ark error' } });
        }
      } else if (req.url.endsWith('/responses')) {
        const request = JSON.parse(body.toString('utf8'));
        if (String(request.instructions || '').startsWith('你在帮一个语音输入法学习用户的词汇')) {
          // 「是不是听错」的判断请求
          state.judgeCount += 1;
          state.judgeInput = request.input;
          sendJson(res, {
            output: [{ type: 'message', content: [{ type: 'output_text', text: '{"corrections":[{"wrong":"整理","right":"政理"}]}' }] }],
          });
        } else {
          state.polishCount += 1;
          state.lastPolishHasLearned = String(request.instructions || '').includes('整理 → 政理');
          sendJson(res, { output: [{ type: 'message', content: [{ type: 'output_text', text: `【整理${state.polishCount}】` }] }] });
        }
      } else {
        res.statusCode = 404;
        sendJson(res, { error: { message: 'not found' } });
      }
    });
  });
  attachFakeRealtime(server, state);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // 自检默认关掉「录音时静音」，只在专门的一步里打开验证，免得反复让电脑静音
  config.set({ apiBaseUrl: `http://127.0.0.1:${port}/v1`, dictionary: ['说写', 'Typeless'], sound: false, duckAudio: false });
  config.setApiKey('e2e-fake-key');
  // 用哪个键来模拟：要和已安装的说写正在用的触发键不同，否则会把它一起触发
  // 默认用右 Shift：说写、微信、飞书都不用它，不会互相触发
  const E2E_KEY = 'rightShift';
  const K = ['rshift'];
  setTrigger(E2E_KEY);
  await wait(300);
  const systemMuted = () =>
    new Promise((resolve) =>
      execFile('/usr/bin/osascript', ['-e', 'output muted of (get volume settings)'], (_error, stdout) => resolve(String(stdout).trim() === 'true'))
    );

  openSettings('start');
  await wait(2000);
  const win = getSettingsWin();
  const tryBoxValue = () => win.webContents.executeJavaScript("document.getElementById('tryBox').value");
  const focusTryBox = async () => {
    win.show();
    win.focus();
    app.focus({ steal: true });
    await win.webContents.executeJavaScript("document.getElementById('tryBox').focus(); true");
    await wait(300);
  };

  const bin = path.join(__dirname, '..', 'build', 'keytap');
  const steps = [];
  const record = async (name) => {
    const last = state.wsSessions[state.wsSessions.length - 1];
    steps.push({
      name,
      tryBox: await tryBoxValue(),
      ws: state.wsSessions.length,
      lastWsPcmBytes: last ? last.pcmBytes : 0,
      fileStt: state.fileStt,
      polish: state.polishCount,
    });
  };

  // 可以只跑其中一段：SHUOXIE_E2E_PART=openai、doubao 或 polish。几段都要模拟按键、占用窗口焦点，不能同时跑
  const part = process.env.SHUOXIE_E2E_PART || 'all';
  const runs = (name) => part === 'all' || part === name;
  if (runs('openai')) {
  // ① 点按模式 + 边说边识别：点一下开始，1.5 秒后再点一下结束 → 应输入「【整理1】」，且不走上传文件
  await focusTryBox();
  await keytap(bin, [...K, 80, 1500, 80]);
  await wait(2500);
  await record('toggle + stream');

  // ② 点按模式下按住不放 0.8 秒 → 不算点按，什么都不该发生
  await keytap(bin, [...K, 800]);
  await wait(1200);
  await record('toggle: long hold ignored');

  // ③ 短句：识别结果又短又干净 → 不调用整理，直接输入原文
  await focusTryBox();
  await keytap(bin, [...K, 80, 1200, 80]);
  await wait(2500);
  await record('stream + short clean sentence skips polish');

  // ④ 「按住说话」模式：按住 1.6 秒后松开 → 应输入「【整理2】」
  config.set({ triggerMode: 'hold' });
  await focusTryBox();
  await keytap(bin, [...K, 1600]);
  await wait(2500);
  await record('hold + stream');

  // ⑤ 录音时让电脑静音：录音中应处于静音，结束后应恢复 → 应输入「【整理3】」
  config.set({ triggerMode: 'toggle', duckAudio: true });
  const mutedBefore = await systemMuted();
  await focusTryBox();
  const tapping = keytap(bin, [...K, 80, 1500, 80]);
  await wait(900);
  const mutedDuring = await systemMuted();
  await tapping;
  await wait(600);
  const mutedAfter = await systemMuted();
  await wait(1900);
  await record(`duck audio: before=${mutedBefore} during=${mutedDuring} after=${mutedAfter}`);
  config.set({ duckAudio: false });

  // ⑥ 实时接口出错 → 应自动改用上传文件的方式，仍然输入「【整理4】」
  state.failNextWs = true;
  await focusTryBox();
  await keytap(bin, [...K, 80, 1300, 80]);
  await wait(3500);
  await record('stream fails -> falls back to file upload');

  // ⑦ 在设置里关掉边说边识别 → 只走上传文件
  config.set({ streaming: false });
  await focusTryBox();
  await keytap(bin, [...K, 80, 1300, 80]);
  await wait(3000);
  await record('streaming disabled');

  // ⑧ 自动学习词典：输入之后把其中一个词改掉 → 应被判断为听错并加进词典
  await focusTryBox();
  await keytap(bin, [...K, 80, 1300, 80]);
  await wait(3200);
  const beforeEdit = await tryBoxValue();
  await win.webContents.executeJavaScript(
    "(() => { const box = document.getElementById('tryBox'); const at = box.value.lastIndexOf('整理'); box.value = box.value.slice(0, at) + '政理' + box.value.slice(at + 2); return true; })()"
  );
  await wait(7000);
  const learned = config.load();
  steps.push({
    name: 'auto-learn from user edit',
    before: beforeEdit.slice(-12),
    after: (await tryBoxValue()).slice(-12),
    judgeRequests: state.judgeCount,
    judgeInput: state.judgeInput,
    dictionary: learned.dictionary,
    corrections: learned.corrections.map((c) => `${c.wrong}→${c.right}`),
  });

  // ⑨ 学到之后再说一句：整理请求里应带上学到的纠正
  await focusTryBox();
  await keytap(bin, [...K, 80, 1300, 80]);
  await wait(3000);
  steps.push({ name: 'next dictation carries learned corrections', polishPromptHasLearned: Boolean(state.lastPolishHasLearned) });

  }

  useFakeDoubao(`ws://127.0.0.1:${port}/api/v3/sauc/bigmodel_async`);
  useFakeArk(`http://127.0.0.1:${port}/ark`);
  const box = async () => (await tryBoxValue()).slice(-24);
  const counts = () => ({ doubao: state.doubaoSessions.length, openaiWs: state.wsSessions.length, fileStt: state.fileStt, polish: state.polishCount });
  const speak = async (ms, settle = 3000) => {
    await focusTryBox();
    await keytap(bin, [...K, 80, ms, 80]);
    await wait(settle);
  };

  if (runs('doubao')) {
  // ---------- 豆包识别引擎 ----------
  // ⑩ 选了豆包但没填 Key → 继续用 OpenAI
  config.set({ sttEngine: 'doubao', streaming: true });
  await speak(1300);
  steps.push({ name: 'doubao selected without key -> openai', active: config.activeEngine(), ...counts() });

  // ⑪ 填好 Key：短句直接输入，全程不碰 OpenAI 的识别
  config.setDoubaoKey('fake-doubao-key');
  state.doubaoText = '豆包短句测试';
  await speak(1500, 1500);
  steps.push({ name: 'doubao live, short', tryBox: await box(), ...counts() });

  // ⑫ 需要整理的句子：识别走豆包，整理走 OpenAI
  state.doubaoText = '嗯这是豆包识别的一段话';
  await speak(1500, 2500);
  steps.push({ name: 'doubao live + polish', tryBox: await box(), ...counts() });

  // ⑬ 豆包中途报错 → 自动改用 OpenAI 上传
  state.doubaoMode = 'error';
  await speak(1300);
  steps.push({ name: 'doubao error -> openai file', tryBox: await box(), ...counts() });

  // ⑭ Key 无效 → 改用 OpenAI；连接测试要能说出原因
  state.doubaoMode = 'badKey';
  await speak(1300);
  steps.push({ name: 'doubao bad key -> openai file', tryBox: await box(), test: await testDoubao(), ...counts() });

  // ⑮ 没有 OpenAI Key，豆包第一次出错 → 自动重试豆包，且不整理
  config.setApiKey('');
  state.doubaoMode = 'errorOnce';
  state.doubaoText = '嗯没有整理的原话';
  await speak(1300);
  steps.push({ name: 'no openai key: doubao retry', tryBox: await box(), ...counts() });

  // ⑯ 连接测试通过；通过设置界面保存 Key 的整个过程
  state.doubaoMode = 'ok';
  state.doubaoText = '';
  await win.webContents.executeJavaScript(
    "(() => { document.querySelector('[data-page=model]').click(); document.getElementById('doubaoKeyInput').value = 'key-from-ui'; document.getElementById('btnDoubaoSave').click(); return true; })()"
  );
  await wait(2500);
  steps.push({
    name: 'settings: save key and test',
    shown: await win.webContents.executeJavaScript("document.getElementById('doubaoTest').textContent"),
    savedKey: config.getDoubaoKey(),
    lastSessionKey: state.doubaoSessions[state.doubaoSessions.length - 1].key,
    keyLeaksToPage: JSON.stringify(config.getPublic()).includes('key-from-ui'),
  });
  }

  if (runs('polish')) {
  // ---------- 豆包整理引擎 ----------
  const snap = async (name, more = {}) =>
    steps.push({ name, tryBox: await box(), active: config.activePolishEngine(), ark: state.arkRequests.length, openaiPolish: state.polishCount, ...more });
  await win.webContents.executeJavaScript("document.querySelector('[data-page=start]').click(); true");
  config.setApiKey('e2e-fake-key');
  config.setDoubaoKey('fake-doubao-key');
  config.set({ sttEngine: 'doubao', polishEngine: 'doubao', polishLevel: 'standard' });
  state.doubaoMode = 'ok';
  state.doubaoText = '嗯这一句需要整理';

  // ⑰ 选了豆包整理但没填 Key → 继续用 OpenAI 整理
  await speak(1300, 2000);
  await snap('ark selected without key -> openai polish');

  // ⑱ 填好 Key → 识别和整理都走豆包，不碰 OpenAI
  config.setArkKey('fake-ark-key');
  await speak(1300, 2000);
  await snap('ark polish', { request: state.arkRequests[0], openaiStt: state.wsSessions.length + state.fileStt });

  // ⑲ 41–80 字的干净句子直接输入，不整理；「深度」整理时仍然要整理
  state.doubaoText = '新版首页把搜索框挪到了顶部，下面依次是推荐内容和最近浏览，这样用户打开之后不用往下滑，就能看到最常用的几个入口。';
  await speak(1300, 2000);
  await snap('long clean sentence skips polish', { chars: state.doubaoText.length });
  config.set({ polishLevel: 'deep' });
  await speak(1300, 2000);
  await snap('deep level still polishes');
  config.set({ polishLevel: 'standard' });

  // ⑳ 模型没开通 → 改用 OpenAI 整理；没有 OpenAI Key 时输入原文
  state.doubaoText = '嗯这一句需要整理';
  state.arkMode = 'notOpen';
  await speak(1300, 2500);
  await snap('ark model not open -> openai polish');
  config.setApiKey('');
  state.arkMode = 'down';
  await speak(1300, 2500);
  await snap('ark down, no openai key -> raw text');

  // ㉑ 在设置界面保存 Key 并测试；自动学习词典也能用豆包来判断（请求格式相同，这里只验证保存）
  state.arkMode = 'ok';
  await win.webContents.executeJavaScript(
    "(() => { document.querySelector('[data-page=model]').click(); document.getElementById('arkKeyInput').value = 'ark-key-from-ui'; document.getElementById('btnArkSave').click(); return true; })()"
  );
  await wait(1500);
  steps.push({
    name: 'settings: save ark key and test',
    shown: await win.webContents.executeJavaScript("document.getElementById('arkTest').textContent"),
    sentAuth: state.arkRequests[state.arkRequests.length - 1].auth,
    keyLeaksToPage: JSON.stringify(config.getPublic()).includes('ark-key-from-ui'),
  });
  }

  fs.writeFileSync(
    path.join(dir, 'result.json'),
    JSON.stringify(
      { steps, secrets: state.secrets, secretBody: state.secretBody, wsSessions: state.wsSessions, doubaoSessions: state.doubaoSessions },
      null,
      2
    )
  );
  server.close();
  app.quit();
};
