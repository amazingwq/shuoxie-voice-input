'use strict';

// 设置的读取与保存。文件位置：~/Library/Application Support/ShuoXie/config.json
// API Key 不写进这个文件，而是保存在系统钥匙串里（见 keystore.js）。

const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const keystore = require('./keystore');

const DEFAULTS = {
  sttEngine: 'openai', // 用哪家做语音识别：openai | doubao（火山引擎）
  apiBaseUrl: 'https://api.openai.com/v1',
  sttModel: 'gpt-transcribe',
  languageMode: 'zh-en', // zh-en | zh | en | auto
  streaming: true, // 边说边识别：说话的同时就把声音发给服务器
  polishEnabled: true,
  polishEngine: 'openai', // 用哪家的大模型整理文字：openai | doubao（火山方舟）
  polishModel: 'gpt-6-luna',
  // 2026-12 实测：turbo 错字全部改对，约 0.7–0.9 秒；mini 约 0.7 秒但会把词改错；lite 约 1.6 秒，偶尔漏改
  doubaoPolishModel: 'doubao-seed-2-2-turbo-261215',
  polishLevel: 'standard', // light | standard | deep
  cjkSpacing: true,
  appAware: true,
  customInstructions: '',
  background: '',
  dictionary: [],
  autoLearn: true, // 用户改正听错的词后，自动把正确写法加进词典
  corrections: [], // 学到的「听错的写法 → 正确写法」，每项 { wrong, right, ts }
  triggerKey: 'rightOption', // rightOption | rightCommand | rightControl | fn
  triggerMode: 'toggle', // toggle 点一下开始、再点一下结束 | hold 按住说话
  skipShortPolish: true, // 很短又很干净的句子不经过整理，直接输入（更快）
  modelHints: {}, // 程序自己记录的模型参数，不需要手动改
  micLabel: '',
  sound: true,
  duckAudio: true, // 录音时让电脑暂时静音（音乐不暂停，只是听不到），结束后恢复
  restoreClipboard: true,
  historyEnabled: true,
  launchAtLogin: false,
};

const CHOICES = {
  sttEngine: ['openai', 'doubao'],
  polishEngine: ['openai', 'doubao'],
  languageMode: ['zh-en', 'zh', 'en', 'auto'],
  polishLevel: ['light', 'standard', 'deep'],
  triggerKey: ['rightOption', 'rightCommand', 'rightControl', 'fn'],
  triggerMode: ['toggle', 'hold'],
};

let cache = null;
let apiKeyCache = null;
let doubaoKeyCache = null;
let arkKeyCache = null;
let plainKeyStorage = false;
// 旧版本把 Key 用另一种方式加密存在设置文件里，需要搬到新位置。none | pending | failed
let migrationState = 'none';

// 仅开发自检使用：不碰系统钥匙串，Key 直接写在临时设置文件里
function usePlainKeyStorage() {
  plainKeyStorage = true;
}

function file() {
  return path.join(app.getPath('userData'), 'config.json');
}

function normalizeDictionary(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const term = String(item || '').replace(/[<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length >= 500) break;
  }
  return out;
}

function normalizeCorrections(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const wrong = String((item && item.wrong) || '').replace(/[<>\r\n]/g, ' ').trim().slice(0, 40);
    const right = String((item && item.right) || '').replace(/[<>\r\n]/g, ' ').trim().slice(0, 40);
    if (!wrong || !right || wrong === right) continue;
    const key = `${wrong}\u0000${right}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ wrong, right, ts: Number(item.ts) || Date.now() });
    if (out.length >= 200) break;
  }
  return out;
}

function load() {
  if (cache) return cache;
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch (_) {
    data = {};
  }
  cache = { ...DEFAULTS, ...data };
  cache.dictionary = normalizeDictionary(cache.dictionary);
  cache.corrections = normalizeCorrections(cache.corrections);
  if (!cache.modelHints || typeof cache.modelHints !== 'object' || Array.isArray(cache.modelHints)) cache.modelHints = {};
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (!allowed.includes(cache[key])) cache[key] = DEFAULTS[key];
  }
  return cache;
}

function save() {
  const target = file();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function set(patch) {
  load();
  for (const [key, value] of Object.entries(patch || {})) {
    if (!(key in DEFAULTS)) continue;
    if (key === 'dictionary') {
      cache.dictionary = normalizeDictionary(value);
      continue;
    }
    if (key === 'corrections') {
      cache.corrections = normalizeCorrections(value);
      continue;
    }
    if (typeof value !== typeof DEFAULTS[key]) continue;
    if (key === 'modelHints') {
      cache.modelHints = value && !Array.isArray(value) ? { ...value } : {};
      continue;
    }
    if (CHOICES[key] && !CHOICES[key].includes(value)) continue;
    cache[key] = typeof value === 'string' ? value.slice(0, 4000) : value;
  }
  if (!String(cache.apiBaseUrl || '').trim()) cache.apiBaseUrl = DEFAULTS.apiBaseUrl;
  if (!String(cache.sttModel || '').trim()) cache.sttModel = DEFAULTS.sttModel;
  if (!String(cache.polishModel || '').trim()) cache.polishModel = DEFAULTS.polishModel;
  if (!String(cache.doubaoPolishModel || '').trim()) cache.doubaoPolishModel = DEFAULTS.doubaoPolishModel;
  save();
  return getPublic();
}

// ---------------------------------------------------------------- API Key

function getApiKey() {
  if (apiKeyCache !== null) return apiKeyCache;
  load();
  apiKeyCache = plainKeyStorage ? String(cache.apiKeyPlain || '') : keystore.read();
  return apiKeyCache;
}

function setApiKey(value) {
  load();
  const key = String(value || '').trim();
  // 用户重新填写了 Key，旧版本留下的加密数据就不需要了
  delete cache.apiKeyEnc;
  delete cache.apiKeyPlain;
  migrationState = 'none';
  if (plainKeyStorage) {
    if (key) cache.apiKeyPlain = key;
  } else if (key) {
    if (!keystore.write(key)) throw new Error('无法把 Key 保存到系统钥匙串');
  } else {
    keystore.remove();
  }
  apiKeyCache = key;
  save();
  return getPublic();
}

// 豆包（火山引擎）的 API Key，和 OpenAI 的分开保存
function getDoubaoKey() {
  if (doubaoKeyCache !== null) return doubaoKeyCache;
  load();
  doubaoKeyCache = plainKeyStorage ? String(cache.doubaoKeyPlain || '') : keystore.read('doubao');
  return doubaoKeyCache;
}

function setDoubaoKey(value) {
  load();
  const key = String(value || '').trim();
  if (plainKeyStorage) {
    cache.doubaoKeyPlain = key;
    save();
  } else if (key) {
    if (!keystore.write(key, 'doubao')) throw new Error('无法把 Key 保存到系统钥匙串');
  } else {
    keystore.remove('doubao');
  }
  doubaoKeyCache = key;
  return getPublic();
}

// 火山方舟（豆包大模型）的 API Key，整理文字用。和豆包语音识别的 Key 是两个服务，分开保存
function getArkKey() {
  if (arkKeyCache !== null) return arkKeyCache;
  load();
  arkKeyCache = plainKeyStorage ? String(cache.arkKeyPlain || '') : keystore.read('ark');
  return arkKeyCache;
}

function setArkKey(value) {
  load();
  const key = String(value || '').trim();
  if (plainKeyStorage) {
    cache.arkKeyPlain = key;
    save();
  } else if (key) {
    if (!keystore.write(key, 'ark')) throw new Error('无法把 Key 保存到系统钥匙串');
  } else {
    keystore.remove('ark');
  }
  arkKeyCache = key;
  return getPublic();
}

// 实际用哪家整理文字。选了豆包但还没填 Key 时先用 OpenAI；都没有就返回空，表示不整理
function activePolishEngine() {
  if (load().polishEngine === 'doubao' && getArkKey()) return 'doubao';
  return getApiKey() ? 'openai' : '';
}

// 实际会用哪个引擎：选了豆包但还没填 Key 时，先继续用 OpenAI
function activeEngine() {
  return load().sttEngine === 'doubao' && getDoubaoKey() ? 'doubao' : 'openai';
}

// 语音识别能不能用（有没有对应的 Key）
function sttReady() {
  return activeEngine() === 'doubao' || Boolean(getApiKey());
}

// 旧版本（0.2 及以前）的 Key 是否还没搬到新位置
function needsKeyMigration() {
  load();
  return !plainKeyStorage && Boolean(cache.apiKeyEnc) && !getApiKey();
}

// 把旧版本保存的 Key 搬到新位置。这一步会最后一次触发系统的钥匙串确认弹窗。
async function migrateKey() {
  if (!needsKeyMigration()) return 'none';
  migrationState = 'pending';
  try {
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(cache.apiKeyEnc, 'base64'));
    const key = String(result || '').trim();
    if (!key) throw new Error('empty');
    if (!keystore.write(key)) throw new Error('keystore write failed');
    apiKeyCache = key;
    delete cache.apiKeyEnc;
    save();
    migrationState = 'none';
    return 'ok';
  } catch (error) {
    migrationState = 'failed';
    return `failed: ${(error && error.message) || error}`;
  }
}

function mask(key) {
  if (key.length <= 10) return '••••';
  return key.slice(0, 3) + '••••' + key.slice(-4);
}

// 给设置界面用的版本：不包含 API Key 本身
function getPublic() {
  const { apiKeyEnc, apiKeyPlain, doubaoKeyPlain, arkKeyPlain, modelHints, ...rest } = load();
  const key = getApiKey();
  const doubaoKey = getDoubaoKey();
  const arkKey = getArkKey();
  return {
    ...rest,
    hasApiKey: Boolean(key),
    apiKeyHint: key ? mask(key) : '',
    hasDoubaoKey: Boolean(doubaoKey),
    doubaoKeyHint: doubaoKey ? mask(doubaoKey) : '',
    hasArkKey: Boolean(arkKey),
    arkKeyHint: arkKey ? mask(arkKey) : '',
    activeEngine: activeEngine(),
    activePolishEngine: activePolishEngine(),
    keyMigration: migrationState,
  };
}

module.exports = {
  DEFAULTS,
  load,
  set,
  getApiKey,
  setApiKey,
  getDoubaoKey,
  setDoubaoKey,
  getArkKey,
  setArkKey,
  activeEngine,
  activePolishEngine,
  sttReady,
  getPublic,
  usePlainKeyStorage,
  needsKeyMigration,
  migrateKey,
  keyMigrationState: () => migrationState,
};
