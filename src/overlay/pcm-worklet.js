// 运行在音频线程里：把麦克风的声音切成一小段一小段的原始数据（16 位），每段多长由页面指定，交给页面发给服务器。

class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const wanted = options && options.processorOptions && options.processorOptions.chunkSamples;
    this.buffer = new Float32Array(wanted || 2400); // 默认 24000 采样 / 秒 × 0.1 秒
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
