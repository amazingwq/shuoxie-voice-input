// 运行在音频线程里：把麦克风的声音切成每 100 毫秒一小段的原始数据（24kHz、16 位），交给页面发给服务器。

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2400); // 24000 采样 / 秒 × 0.1 秒
    this.length = 0;
    this.port.onmessage = (event) => {
      if (event.data === 'flush') {
        this.emit();
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  emit() {
    if (this.length === 0) return;
    const out = new Int16Array(this.length);
    for (let i = 0; i < this.length; i += 1) {
      const v = Math.max(-1, Math.min(1, this.buffer[i]));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    this.length = 0;
    this.port.postMessage(out.buffer, [out.buffer]);
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i += 1) {
        this.buffer[this.length] = channel[i];
        this.length += 1;
        if (this.length === this.buffer.length) this.emit();
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
