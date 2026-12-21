'use strict';

// 管理原生小助手进程（native/helper.swift 编译出来的程序）：
// 负责启动它、读取它报告的按键事件、向它发送「粘贴」指令。

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const readline = require('readline');
const fs = require('fs');

class Helper extends EventEmitter {
  constructor(binPath) {
    super();
    this.binPath = binPath;
    this.proc = null;
    this.stopped = false;
    this.status = 'starting'; // starting | ready | untrusted | missing
    this.triggerKey = 'rightOption';
    this.escCapture = false;
    this.swallow = false;
    this.pendingPastes = [];
    this.restartTimer = null;
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }

  start() {
    clearTimeout(this.restartTimer);
    if (this.proc) return;
    if (!fs.existsSync(this.binPath)) {
      this.setStatus('missing');
      return;
    }
    this.stopped = false;
    this.setStatus('starting');

    const proc = spawn(this.binPath, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc = proc;

    const lines = readline.createInterface({ input: proc.stdout });
    lines.on('line', (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch (_) {
        return;
      }
      this.handleMessage(message);
    });

    proc.stdin.on('error', () => {});
    proc.on('error', () => {});
    proc.on('exit', () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.flushPastes(false);
      if (this.stopped) return;
      this.setStatus('starting');
      this.restartTimer = setTimeout(() => this.start(), 1000);
    });

    this.send(`key ${this.triggerKey}`);
    this.send(`esc ${this.escCapture ? 1 : 0}`);
    this.send(`swallow ${this.swallow ? 1 : 0}`);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    const proc = this.proc;
    this.proc = null;
    this.flushPastes(false);
    if (proc) {
      try {
        proc.stdin.end();
      } catch (_) {}
      try {
        proc.kill();
      } catch (_) {}
    }
  }

  restart() {
    const proc = this.proc;
    if (!proc) {
      this.start();
      return;
    }
    // 进程退出后 exit 事件里会自动重新启动
    try {
      proc.kill();
    } catch (_) {}
  }

  handleMessage(message) {
    switch (message.t) {
      case 'ready':
        this.setStatus('ready');
        break;
      case 'untrusted':
        this.setStatus('untrusted');
        break;
      case 'pasted': {
        const pending = this.pendingPastes.shift();
        if (pending) {
          clearTimeout(pending.timer);
          pending.resolve(Boolean(message.ok));
        }
        break;
      }
      case 'axwatch':
      case 'axedit':
      case 'duck':
      case 'hold':
      case 'down':
      case 'up':
      case 'esc':
      case 'other':
        this.emit(message.t, message);
        break;
      default:
        break;
    }
  }

  send(line) {
    if (!this.proc || !this.proc.stdin.writable) return false;
    try {
      this.proc.stdin.write(line + '\n');
      return true;
    } catch (_) {
      return false;
    }
  }

  setKey(name) {
    this.triggerKey = name;
    this.send(`key ${name}`);
  }

  setEscCapture(on) {
    this.escCapture = Boolean(on);
    this.send(`esc ${this.escCapture ? 1 : 0}`);
  }

  // 粘贴之后观察用户有没有改动这段文字（用于自动学习词典）
  watchEdits(id, text) {
    const payload = Buffer.from(String(text), 'utf8').toString('base64');
    this.send(`axwatch ${id} ${payload}`);
  }

  stopWatchingEdits() {
    this.send('axstop');
  }

  // 录音时让电脑暂时静音（true 静音，false 恢复）。小助手退出时会自己恢复，不会让电脑一直静音
  duck(on) {
    this.send(`duck ${on ? 1 : 0}`);
  }

  // 是否独占触发键（不让别的应用也收到这个键的按下 / 松开）
  setSwallow(on) {
    this.swallow = Boolean(on);
    this.send(`swallow ${this.swallow ? 1 : 0}`);
  }

  flushPastes(ok) {
    const pending = this.pendingPastes;
    this.pendingPastes = [];
    for (const item of pending) {
      clearTimeout(item.timer);
      item.resolve(ok);
    }
  }

  // 把文字粘贴到光标处。返回 true 表示已模拟按下 ⌘V；false 表示只是放进了剪贴板（或失败）。
  paste(text, restoreClipboard) {
    return new Promise((resolve) => {
      const payload = Buffer.from(String(text), 'utf8').toString('base64');
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const index = this.pendingPastes.indexOf(entry);
        if (index >= 0) this.pendingPastes.splice(index, 1);
        resolve(false);
      }, 4000);
      this.pendingPastes.push(entry);
      if (!this.send(`paste ${restoreClipboard ? 1 : 0} ${payload}`)) {
        clearTimeout(entry.timer);
        this.pendingPastes.pop();
        resolve(false);
      }
    });
  }
}

module.exports = { Helper };
