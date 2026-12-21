'use strict';

// 简单的运行日志，出问题时方便排查。
// 文件位置：~/Library/Application Support/ShuoXie/main.log
// 只记录流程和错误信息，不记录你说的内容，也不记录 API Key。

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function file() {
  return path.join(app.getPath('userData'), 'main.log');
}

function format(value) {
  if (value instanceof Error) return value.stack || value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

function log(...args) {
  try {
    const target = file();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      if (fs.statSync(target).size > 512 * 1024) fs.renameSync(target, target + '.old');
    } catch (_) {}
    fs.appendFileSync(target, `[${new Date().toISOString()}] ${args.map(format).join(' ')}\n`);
  } catch (_) {
    // 日志写不进去不影响使用
  }
}

module.exports = { log, file };
