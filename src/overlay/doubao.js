'use strict';

// 豆包（火山引擎）流式语音识别：声音边说边发，服务器边听边识别，说完只差最后零点几秒。
//
// 这个文件运行在浮窗页面里，页面本身拿不到豆包的 API Key：
// Key 由主程序在建立连接的那一刻加到请求头里（见 src/doubao.js 的 installAuth）。
//
// 协议文档：https://docs.volcengine.com/docs/6561/1354869
// 每条消息 = 4 字节头 +（可能有的 4 字节序号）+ 4 字节长度 + 内容，整数都是大端。

(function () {
  const SAMPLE_RATE = 16000; // 接口目前只支持 16kHz
  const CHUNK_MS = 200; // 官方建议每包 200 毫秒，性能最好

  const TYPE_REQUEST = 0x1;
  const TYPE_AUDIO = 0x2;
  const TYPE_RESPONSE = 0x9;
  const TYPE_ERROR = 0xf;
  const FLAG_LAST = 0x2;

  // 这两个错误码的意思是「没有听到声音」，不算故障
  const SILENCE_CODES = [45000002, 20000003];

  function frame(type, flags, serialization, payload) {
    const out = new Uint8Array(8 + payload.length);
    out[0] = 0x11; // 版本 1，头长 4 字节
    out[1] = (type << 4) | flags;
    out[2] = serialization << 4; // 低 4 位为 0：不压缩
    new DataView(out.buffer).setUint32(4, payload.length);
    out.set(payload, 8);
    return out;
  }

  async function gunzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // 解析服务器发来的一条消息
  async function parse(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    if (bytes.length < 8) return { kind: 'unknown' };
    const headerSize = (bytes[0] & 0x0f) * 4;
    const type = bytes[1] >> 4;
    const flags = bytes[1] & 0x0f;
    const zipped = (bytes[2] & 0x0f) === 1;
    let offset = headerSize;

    if (type === TYPE_ERROR) {
      const code = view.getUint32(offset);
      const size = bytes.length >= offset + 8 ? view.getUint32(offset + 4) : 0;
      let body = bytes.subarray(offset + 8, offset + 8 + size);
      if (zipped && body.length) body = await gunzip(body);
      return { kind: 'error', code, message: new TextDecoder().decode(body) };
    }
    if (type !== TYPE_RESPONSE) return { kind: 'unknown' };

    // 序号字段不一定有：以「长度字段和实际长度对得上」为准
    const fits = (at) => bytes.length >= at + 4 && view.getUint32(at) === bytes.length - at - 4;
    if (!fits(offset) && fits(offset + 4)) offset += 4;
    let body = bytes.subarray(offset + 4);
    if (zipped && body.length) body = await gunzip(body);
    let json = null;
    if (body.length) json = JSON.parse(new TextDecoder().decode(body));
    return { kind: 'result', last: Boolean(flags & FLAG_LAST), json };
  }

  // 对外的用法和 realtime.js 里的 LiveTranscriber 一样：connect → push… → finish
  class DoubaoTranscriber {
    constructor() {
      this.pending = [];
      this.ws = null;
      this.ready = false;
      this.failed = false;
      this.failReason = '';
      this.failCode = 0;
      this.done = false;
      this.finished = false; // 服务器已给出最后一条结果
      this.text = '';
      this.waiters = [];
      this.inbox = Promise.resolve(); // 保证按收到的先后顺序处理
    }

    notify() {
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    }

    waitUntil(deadline) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, remaining);
      });
    }

    fail(reason, code) {
      if (this.failed || this.done || this.finished) return;
      this.failed = true;
      this.failReason = reason;
      this.failCode = code || 0;
      this.pending = [];
      this.closeSocket();
      this.notify();
    }

    closeSocket() {
      try {
        if (this.ws) this.ws.close();
      } catch (_) {}
    }

    connect({ url, request }) {
      if (this.ws || this.failed || this.done) return;
      try {
        this.ws = new WebSocket(url);
      } catch (error) {
        this.fail(`无法建立连接：${error.message}`);
        return;
      }
      this.ws.binaryType = 'arraybuffer';
      this.ws.onopen = () => {
        if (this.failed || this.done) return;
        this.ws.send(frame(TYPE_REQUEST, 0, 1, new TextEncoder().encode(JSON.stringify(request))));
        this.ready = true;
        for (const chunk of this.pending) this.sendAudio(chunk, false);
        this.pending = [];
        this.notify();
      };
      this.ws.onerror = () => this.enqueue(() => this.fail(this.ready ? '连接出错' : '连接没有建立'));
      this.ws.onclose = (event) => this.enqueue(() => this.fail(`连接被关闭（${event.code}）`));
      this.ws.onmessage = (event) => this.enqueue(() => this.onMessage(event.data));
    }

    enqueue(task) {
      this.inbox = this.inbox.then(task).catch((error) => this.fail(`看不懂服务器的回应：${error.message}`));
    }

    async onMessage(data) {
      if (!(data instanceof ArrayBuffer) || this.done || this.failed) return;
      const message = await parse(data);
      if (message.kind === 'error') {
        if (SILENCE_CODES.includes(message.code)) this.finished = true;
        else this.fail(message.message.slice(0, 300) || '服务器返回错误', message.code);
      } else if (message.kind === 'result') {
        const raw = message.json && message.json.result;
        const result = Array.isArray(raw) ? raw[0] : raw;
        // 每次返回的都是从头到现在的全文，直接用最新的一份
        if (result && typeof result.text === 'string' && result.text) this.text = result.text;
        if (message.last) this.finished = true;
      }
      this.notify();
    }

    sendAudio(bytes, last) {
      this.ws.send(frame(TYPE_AUDIO, last ? FLAG_LAST : 0, 0, bytes));
    }

    push(bytes) {
      if (this.failed || this.done) return;
      if (this.ready) this.sendAudio(bytes, false);
      else this.pending.push(bytes);
    }

    // 录音结束：发出「说完了」的标记，等最终文字
    async finish(timeoutMs) {
      const deadline = performance.now() + timeoutMs;
      // 连接一般 0.2 秒内就能建好，很短的录音也值得等一下
      while (!this.ready && !this.failed && performance.now() < deadline) await this.waitUntil(deadline);
      if (this.ready && !this.failed) {
        // 最后一包带 100 毫秒的静音（文档没说最后一包能不能是空的）
        this.sendAudio(new Uint8Array((SAMPLE_RATE * 2) / 10), true);
        while (!this.finished && !this.failed && performance.now() < deadline) await this.waitUntil(deadline);
      }
      const result = this.finished
        ? { ok: true, text: this.text.trim(), segments: 1 }
        : {
            ok: false,
            reason: this.failReason || '等待结果超时',
            code: this.failCode,
            handshake: !this.ready, // 连接阶段就失败了：多半是 Key 或权限的问题
          };
      this.cancel();
      return result;
    }

    cancel() {
      this.done = true;
      this.pending = [];
      this.closeSocket();
      this.notify();
    }
  }

  window.ShuoxieDoubao = { DoubaoTranscriber, SAMPLE_RATE, CHUNK_MS };
})();
