'use strict';

// 实时识别（边说边识别）：通过 WebSocket 把声音一小段一小段地发给 OpenAI，
// 说话的同时服务器就在识别，按下结束键时文字基本已经好了。
//
// 这个文件运行在浮窗页面里（WebSocket 必须从这里发起，才能自动走系统代理）。
// 页面拿到的只是一个短期有效的临时密钥，拿不到真正的 API Key。

(function () {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function pcmToBase64(bytes) {
    let binary = '';
    const step = 0x4000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  // 把分段识别的结果拼起来：中文直接相连，两段英文之间补一个空格
  function joinSegments(parts) {
    let out = '';
    for (const part of parts) {
      const text = String(part || '').trim();
      if (!text) continue;
      if (out && /[A-Za-z0-9,.!?]$/.test(out) && /^[A-Za-z0-9]/.test(text)) out += ' ';
      out += text;
    }
    return out;
  }

  // ------------------------------------------------------------ 麦克风 → 原始音频数据

  // 两个识别引擎要求的采样率不同（OpenAI 24kHz，豆包 16kHz），各准备一个
  const pcmContexts = new Map(); // 采样率 → { ctx, ready }

  function preparePcm(rate) {
    const existing = pcmContexts.get(rate);
    if (existing) return existing;
    const ctx = new AudioContext({ sampleRate: rate });
    const ready = ctx.audioWorklet.addModule('pcm-worklet.js');
    ready.catch(() => {});
    // 平时挂起，不占用资源；录音时再唤醒
    ctx.suspend().catch(() => {});
    const entry = { ctx, ready };
    pcmContexts.set(rate, entry);
    return entry;
  }

  async function startPcmCapture(stream, onChunk, { rate = 24000, chunkMs = 100 } = {}) {
    const { ctx: pcmCtx, ready } = preparePcm(rate);
    await ready;
    if (pcmCtx.state !== 'running') await pcmCtx.resume();
    const source = pcmCtx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(pcmCtx, 'pcm-capture', {
      processorOptions: { chunkSamples: Math.round((rate * chunkMs) / 1000) },
    });
    // 接一个音量为 0 的输出，保证音频线程持续处理（不会真的发出声音）
    const sink = pcmCtx.createGain();
    sink.gain.value = 0;
    let flushed = null;
    node.port.onmessage = (event) => {
      if (event.data && event.data.type === 'flushed') {
        if (flushed) flushed();
        return;
      }
      onChunk(new Uint8Array(event.data));
    };
    source.connect(node);
    node.connect(sink);
    sink.connect(pcmCtx.destination);

    let stopped = false;
    return {
      async stop() {
        if (stopped) return;
        stopped = true;
        // 把还没凑满一小段的尾巴也发出来
        await Promise.race([
          new Promise((resolve) => {
            flushed = resolve;
            node.port.postMessage('flush');
          }),
          sleep(250),
        ]);
        try {
          source.disconnect();
          node.disconnect();
          sink.disconnect();
        } catch (_) {}
        pcmCtx.suspend().catch(() => {});
      },
    };
  }

  // ------------------------------------------------------------ 实时识别会话

  class LiveTranscriber {
    constructor() {
      this.pending = []; // 连接建立之前先攒着的音频
      this.ws = null;
      this.ready = false;
      this.failed = false;
      this.failReason = '';
      this.done = false;
      this.order = []; // 已提交的音频段，按先后顺序
      this.finals = new Map(); // 每一段的最终文字
      this.commitSent = false;
      this.commitAcked = false;
      this.waiters = [];
      this.settleTimer = null;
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

    fail(reason) {
      if (this.failed || this.done) return;
      this.failed = true;
      this.failReason = reason;
      this.pending = [];
      clearTimeout(this.settleTimer);
      try {
        if (this.ws) this.ws.close();
      } catch (_) {}
      this.notify();
    }

    sendAudio(bytes) {
      this.ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcmToBase64(bytes) }));
    }

    // 麦克风送来一小段音频
    push(bytes) {
      if (this.failed || this.done) return;
      if (this.ready) this.sendAudio(bytes);
      else this.pending.push(bytes);
    }

    markReady() {
      if (this.ready || this.failed || this.done) return;
      clearTimeout(this.settleTimer);
      this.ready = true;
      for (const chunk of this.pending) this.sendAudio(chunk);
      this.pending = [];
      this.notify();
    }

    connect({ url, token, sessionUpdate }) {
      if (this.ws || this.failed || this.done) return;
      try {
        this.ws = new WebSocket(url, ['realtime', `openai-insecure-api-key.${token}`]);
      } catch (error) {
        this.fail(`无法建立连接：${error.message}`);
        return;
      }
      this.ws.onopen = () => {
        try {
          this.ws.send(JSON.stringify(sessionUpdate));
        } catch (error) {
          this.fail(`发送配置失败：${error.message}`);
          return;
        }
        // 正常情况下服务器会回一条「配置已更新」；万一没有，稍等一下也开始发送
        this.settleTimer = setTimeout(() => this.markReady(), 1500);
      };
      this.ws.onerror = () => this.fail('连接出错');
      this.ws.onclose = (event) => {
        if (!this.done) this.fail(`连接被关闭（${event.code}）`);
      };
      this.ws.onmessage = (event) => this.onMessage(event);
    }

    onMessage(event) {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      switch (message.type) {
        case 'session.updated':
          this.markReady();
          break;
        case 'input_audio_buffer.committed':
          if (message.item_id && !this.order.includes(message.item_id)) this.order.push(message.item_id);
          if (this.commitSent) this.commitAcked = true;
          break;
        case 'conversation.item.input_audio_transcription.completed':
          this.finals.set(message.item_id, String(message.transcript || ''));
          break;
        case 'conversation.item.input_audio_transcription.failed':
          this.fail('服务器没能识别这段音频');
          return;
        case 'error': {
          const detail = String((message.error && (message.error.message || message.error.code)) || '未知错误');
          if (this.commitSent && !this.commitAcked && this.order.length > 0 && /buffer|commit|empty/i.test(detail)) {
            // 结尾没有新的声音可提交（之前的内容已经分段提交过了），不算错误
            this.commitAcked = true;
          } else {
            this.fail(detail.slice(0, 200));
            return;
          }
          break;
        }
        default:
          break;
      }
      this.notify();
    }

    isComplete() {
      return this.commitAcked && this.order.length > 0 && this.order.every((id) => this.finals.has(id));
    }

    // 录音结束：提交剩下的音频，等最终文字
    async finish(timeoutMs) {
      const deadline = performance.now() + timeoutMs;
      // 录音很短、连接还没建好（建立连接要 1–2 秒）：不等了，这种情况走原来的上传方式更快
      if (!this.ready || this.failed) {
        const reason = this.failReason || '连接没来得及建立';
        this.cancel();
        return { ok: false, reason };
      }
      try {
        this.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        this.commitSent = true;
      } catch (error) {
        this.cancel();
        return { ok: false, reason: `提交失败：${error.message}` };
      }
      while (!this.isComplete() && !this.failed && performance.now() < deadline) await this.waitUntil(deadline);
      const ok = this.isComplete() && !this.failed;
      const result = ok
        ? { ok: true, text: joinSegments(this.order.map((id) => this.finals.get(id))), segments: this.order.length }
        : { ok: false, reason: this.failReason || '等待结果超时' };
      this.cancel();
      return result;
    }

    cancel() {
      this.done = true;
      this.pending = [];
      clearTimeout(this.settleTimer);
      try {
        if (this.ws) this.ws.close();
      } catch (_) {}
      this.notify();
    }
  }

  // ------------------------------------------------------------ 测速用：把一段现成的录音按真实语速发过去，记录服务器的每个回应
  async function runBench(params) {
    const log = [];
    const t0 = performance.now();
    let commitAt = null;
    let audioEndAt = null;
    let lastEventAt = performance.now();
    let committed = 0;
    let completed = 0;
    let closed = false;
    let sessionUpdated = false;

    const mark = (type, extra = {}) => {
      lastEventAt = performance.now();
      log.push({
        t: Math.round(lastEventAt - t0),
        afterCommit: commitAt === null ? null : Math.round(lastEventAt - commitAt),
        type,
        ...extra,
      });
    };

    let ws;
    try {
      ws = new WebSocket(params.url, params.protocols);
    } catch (error) {
      return { log, error: `WebSocket 创建失败：${error.message}` };
    }

    const opened = new Promise((resolve) => {
      ws.onopen = () => {
        mark('ws.open');
        resolve(true);
      };
      ws.onerror = () => {
        mark('ws.error');
        resolve(false);
      };
      ws.onclose = (event) => {
        closed = true;
        mark('ws.close', { code: event.code, reason: String(event.reason || '').slice(0, 200) });
        resolve(false);
      };
    });

    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      const extra = {};
      if (message.item_id) extra.item = message.item_id;
      if (typeof message.delta === 'string') extra.delta = message.delta;
      if (typeof message.transcript === 'string') extra.transcript = message.transcript;
      if (message.error) extra.error = String(message.error.message || JSON.stringify(message.error)).slice(0, 300);
      if (message.type === 'session.created' || message.type === 'session.updated') {
        const input = (message.session && message.session.audio && message.session.audio.input) || {};
        extra.session = {
          type: message.session && message.session.type,
          model: input.transcription && input.transcription.model,
          turn: input.turn_detection ? input.turn_detection.type : null,
          format: input.format,
        };
        if (message.type === 'session.updated') sessionUpdated = true;
      }
      if (message.type === 'input_audio_buffer.committed') committed += 1;
      if (
        message.type === 'conversation.item.input_audio_transcription.completed' ||
        message.type === 'conversation.item.input_audio_transcription.failed'
      ) {
        completed += 1;
      }
      mark(message.type, extra);
    };

    if (!(await opened)) return { log, error: '连接没有建立' };

    if (params.sessionUpdate) ws.send(JSON.stringify(params.sessionUpdate));
    const settleUntil = performance.now() + (params.settleMs || 1500);
    while (!sessionUpdated && !closed && performance.now() < settleUntil) await sleep(20);

    const pcm = new Uint8Array(params.pcm);
    const chunkBytes = Math.round((24000 * 2 * (params.chunkMs || 100)) / 1000) & ~1;
    const pace = params.pace === undefined ? 1 : params.pace;
    mark('client.audio.start', { bytes: pcm.length });
    const streamStart = performance.now();
    for (let offset = 0, index = 0; offset < pcm.length && !closed; offset += chunkBytes, index += 1) {
      ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcmToBase64(pcm.subarray(offset, offset + chunkBytes)) }));
      if (pace > 0) {
        const due = streamStart + ((index + 1) * (params.chunkMs || 100)) / pace;
        const delay = due - performance.now();
        if (delay > 0) await sleep(delay);
      }
    }
    audioEndAt = performance.now();
    mark('client.audio.end');

    if (params.preCommitDelayMs) await sleep(params.preCommitDelayMs);
    if (params.commit !== false && !closed) {
      ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      commitAt = performance.now();
      mark('client.commit');
    }

    const deadline = performance.now() + (params.waitMs || 15000);
    while (!closed && performance.now() < deadline) {
      const quiet = performance.now() - lastEventAt > (params.quietMs || 1200);
      const settled = committed > 0 && completed >= committed;
      if (settled && quiet && performance.now() - audioEndAt > 1500) break;
      await sleep(50);
    }
    try {
      ws.close();
    } catch (_) {}
    return { log, committed, completed };
  }

  // 页面一打开就把音频处理模块准备好，第一次录音时不用再等
  for (const rate of [24000, 16000]) {
    try {
      preparePcm(rate);
    } catch (_) {}
  }

  window.ShuoxieRealtime = { runBench, pcmToBase64, joinSegments, startPcmCapture, LiveTranscriber };
})();
