'use strict';

// 历史记录：只保存在本机，最多 200 条。
// 文件位置：~/Library/Application Support/ShuoXie/history.json

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const MAX_ITEMS = 200;
let items = null;

function file() {
  return path.join(app.getPath('userData'), 'history.json');
}

function load() {
  if (items) return items;
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
    items = Array.isArray(data) ? data : [];
  } catch (_) {
    items = [];
  }
  return items;
}

function save() {
  try {
    const target = file();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(items), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (_) {
    // 历史记录写入失败不影响正常使用
  }
}

function add(entry) {
  load();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  items.unshift({ id, ts: Date.now(), ...entry });
  if (items.length > MAX_ITEMS) items.length = MAX_ITEMS;
  save();
}

function list() {
  return load().slice();
}

function remove(id) {
  load();
  items = items.filter((item) => item.id !== id);
  save();
}

function clear() {
  items = [];
  save();
}

module.exports = { add, list, remove, clear };
