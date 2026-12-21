'use strict';

// 开发自检用：用本机的假接口代替 OpenAI（包括实时识别的 WebSocket），模拟按键，走一遍完整流程后退出。
// 平时使用不会走到这里。用法：SHUOXIE_E2E_DIR=/某个目录 npx electron .

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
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

// 一个最小的 WebSocket 服务端：只处理文本消息，够模拟实时识别接口用
function attachFakeRealtime(server, state) {
  server.on('upgrade', (req, socket) => {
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
        `Sec-WebSocket-Protocol: ${offered[0] || 'realtime'}`,
        '',
        '',
      ].join('\r\n')
    );

    const info = { url: req.url, hasToken: offered.some((p) => p.startsWith('openai-insecure-api-key.ek_')), pcmBytes: 0, commits: 0, model: '' };
    state.wsSessions.push(info);
    const shouldFail = state.failNextWs;
    state.failNextWs = false;

    const send = (obj) => {
      const data = Buffer.from(JSON.stringify(obj), 'utf8');
      let header;
      if (data.length < 126) {
        header = Buffer.from([0x81, data.length]);
      } else {
        header = Buffer.alloc(4);
        header[0] = 0x81;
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

    let buffer = Buffer.alloc(0);
    let fragments = [];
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
        if (opcode === 0 || opcode === 1) {
          fragments.push(payload);
          if (fin) {
            const text = Buffer.concat(fragments).toString('utf8');
            fragments = [];
            onMessage(text);
          }
        }
      }
    });
  });
}

module.exports = async function runE2E({ dir, app, config, openSettings, getSettingsWin, setTrigger }) {
  fs.mkdirSync(dir, { recursive: true });
  const state = { sttCount: 0, polishCount: 0, judgeCount: 0, fileStt: 0, secrets: 0, wsSessions: [], failNextWs: false };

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

  fs.writeFileSync(
    path.join(dir, 'result.json'),
    JSON.stringify({ steps, secrets: state.secrets, secretBody: state.secretBody, wsSessions: state.wsSessions }, null, 2)
  );
  server.close();
  app.quit();
};
