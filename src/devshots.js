'use strict';

// 开发自检用：自动打开各个界面并截图，然后退出。平时使用不会走到这里。
// 用法：SHUOXIE_SHOT_DIR=/某个目录 npx electron .

const fs = require('fs');
const path = require('path');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function capture(win, file) {
  const image = await win.webContents.capturePage();
  fs.writeFileSync(file, image.toPNG());
}

module.exports = async function runShots({ dir, app, config, history, openSettings, getSettingsWin, getOverlayWin, showOverlay }) {
  fs.mkdirSync(dir, { recursive: true });

  config.set({
    dictionary: ['说写', 'Typeless', 'PRD', 'GitHub', 'Figma', 'Claude'],
    background: '我是互联网产品经理，常聊 PRD、需求评审、埋点、A/B 测试。',
    corrections: [
      { wrong: '说斜', right: '说写' },
      { wrong: '菲格玛', right: 'Figma' },
      { wrong: 'Chipless', right: 'Typeless' },
    ],
  });
  history.add({
    app: '飞书',
    raw: '嗯那个这次版本主要有三个改动第一个是首页改版第二个是 swap 流程优化第三个是修了几个 bug',
    final: '这次版本主要有三个改动：\n1. 首页改版\n2. swap 流程优化\n3. 修了几个 bug',
    durationMs: 9200,
    note: '',
  });
  history.add({ app: '微信', raw: '明天下午四点开会', final: '明天下午四点开会', durationMs: 2300, note: '' });

  openSettings('start');
  await wait(1800);
  const settings = getSettingsWin();
  for (const page of ['start', 'model', 'input', 'dict', 'history']) {
    settings.webContents.send('nav:goto', page);
    await wait(600);
    await capture(settings, path.join(dir, `settings-${page}.png`));
    if (page === 'model' || page === 'start') {
      await settings.webContents.executeJavaScript("document.querySelector('main').scrollTop = 99999; true");
      await wait(300);
      await capture(settings, path.join(dir, `settings-${page}-2.png`));
    }
  }

  // 切到豆包识别引擎后的样子
  for (const [name, key] of [['doubao-nokey', ''], ['doubao', '12345678-abcd-4321-abcd-1234567890ab']]) {
    config.set({ sttEngine: 'doubao' });
    config.setDoubaoKey(key);
    config.set({ polishEngine: 'doubao' });
    config.setArkKey(key);
    settings.webContents.send('nav:goto', 'model');
    await wait(1800);
    await capture(settings, path.join(dir, `settings-model-${name}.png`));
    await settings.webContents.executeJavaScript("document.getElementById('polishEngineDesc').scrollIntoView({ block: 'center' }); true");
    await wait(300);
    await capture(settings, path.join(dir, `settings-model-${name}-polish.png`));
  }
  settings.webContents.send('nav:goto', 'start');
  await wait(600);
  await capture(settings, path.join(dir, 'settings-start-doubao.png'));

  const overlay = getOverlayWin();
  const states = [
    ['recording-hold', { state: 'recording', mode: 'hold', key: '右 Option' }],
    ['recording-toggle', { state: 'recording', mode: 'toggle', key: '右 Option' }],
    ['transcribing', { state: 'transcribing' }],
    ['polishing', { state: 'polishing' }],
    ['done', { state: 'done' }],
    ['notice', { state: 'notice', message: '已复制到剪贴板，按 ⌘V 粘贴' }],
    ['error', { state: 'error', message: '连不上服务器，请检查网络或代理' }],
  ];
  for (const [name, payload] of states) {
    showOverlay(payload);
    await wait(450);
    await capture(overlay, path.join(dir, `overlay-${name}.png`));
  }

  fs.writeFileSync(path.join(dir, 'done.txt'), 'ok');
  app.quit();
};
