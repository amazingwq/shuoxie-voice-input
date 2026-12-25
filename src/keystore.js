'use strict';

// API Key 的保存位置：macOS 系统钥匙串（加密保存，受登录密码保护）。
//
// 读写都通过系统自带的 /usr/bin/security 工具完成，而不是由「说写」自己直接访问钥匙串。
// 原因：钥匙串会记住「是哪个程序存的」，而说写每次更新后在系统眼里都是一个新程序，
// 直接访问的话每次更新都会弹窗要求输入密码。系统工具本身不会变，所以不会再弹窗。

const { execFileSync, spawnSync } = require('child_process');

const SECURITY = '/usr/bin/security';
const SERVICE = process.env.SHUOXIE_KEYSTORE_SERVICE || 'ShuoXie API Key';
// 每个服务的 Key 各存一条，用账户名区分：openai | doubao（语音识别）| ark（整理文字）
const DEFAULT_ACCOUNT = 'openai';

function read(account = DEFAULT_ACCOUNT) {
  try {
    const out = execFileSync(SECURITY, ['find-generic-password', '-a', account, '-s', SERVICE, '-w'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.replace(/\r?\n$/, '');
  } catch (_) {
    return '';
  }
}

function remove(account = DEFAULT_ACCOUNT) {
  try {
    spawnSync(SECURITY, ['delete-generic-password', '-a', account, '-s', SERVICE], { timeout: 5000, stdio: 'ignore' });
  } catch (_) {}
}

function write(key, account = DEFAULT_ACCOUNT) {
  const value = String(key);
  if (read(account) === value) return true;

  // 已经有旧条目时，先删掉再新建。
  // 不能直接「覆盖」：覆盖时系统会弹窗要求确认修改访问权限，命令会一直卡住等人点。
  remove(account);

  // 优先通过标准输入把命令交给 security，这样 Key 不会出现在进程参数里
  if (/^[A-Za-z0-9_\-.:+/=]+$/.test(value)) {
    const command = `add-generic-password -a ${account} -s "${SERVICE}" -l "${SERVICE}" -T ${SECURITY} -w "${value}"\n`;
    try {
      spawnSync(SECURITY, ['-i'], { input: command, encoding: 'utf8', timeout: 5000 });
    } catch (_) {}
    if (read(account) === value) return true;
    remove(account);
  }
  // 兜底：含特殊字符的 Key 直接作为参数传入
  try {
    execFileSync(SECURITY, ['add-generic-password', '-a', account, '-s', SERVICE, '-l', SERVICE, '-T', SECURITY, '-w', value], {
      timeout: 5000,
      stdio: 'ignore',
    });
  } catch (_) {}
  return read(account) === value;
}

module.exports = { read, write, remove };
