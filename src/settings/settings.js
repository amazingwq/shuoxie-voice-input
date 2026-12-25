'use strict';

// 设置窗口的交互逻辑。所有改动即时保存。

const api = window.shuoxie;

let appState = null;
let historyItems = [];
let lastDictJson = '';
let lastLearnedJson = '';
let testing = false;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

let toastTimer = null;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 1400);
}

// ---------------------------------------------------------------- 导航

function currentPage() {
  const active = $('.nav-item.active');
  return active ? active.dataset.page : 'start';
}

function goto(page) {
  if (!$(`#page-${page}`)) return;
  $$('.nav-item').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
  $$('.page').forEach((section) => section.classList.toggle('active', section.id === `page-${page}`));
  $('main').scrollTop = 0;
  if (page === 'history') loadHistory();
  if (page === 'input') loadMics();
}

// ---------------------------------------------------------------- 设置项

const LEVEL_DESC = {
  light: '只去口头禅、处理改口、加标点，尽量保留你的原话。',
  standard: '在轻度的基础上，自动分段、把列举整理成列表、规范数字写法。',
  deep: '在标准的基础上，把口语化的句子润色得更通顺、更书面。',
};

const ENGINE_DESC = {
  openai: 'OpenAI 的识别模型。需要能连上 OpenAI 的网络。',
  doubao: '火山引擎的豆包流式语音识别 2.0，国内直连。录音会发给字节跳动的服务器，按录音时长收费（1 元/小时）；连不上时自动改用 OpenAI。',
};

const POLISH_ENGINE_DESC = {
  openai: '用 OpenAI 的大模型整理文字。',
  doubao: '用火山方舟的豆包大模型整理文字，国内直连。识别出的文字会发给字节跳动的服务器，按用量收费；出错时自动改用 OpenAI。',
};

async function save(patch, quiet) {
  appState.config = await api.setConfig(patch);
  applyConfig();
  if (!quiet) toast('已保存');
}

function bindConfigControls() {
  $$('[data-key]').forEach((node) => {
    const key = node.dataset.key;
    if (node.classList.contains('segmented')) {
      $$('button', node).forEach((button) => {
        button.addEventListener('click', () => save({ [key]: button.dataset.value }));
      });
    } else if (node.type === 'checkbox') {
      node.addEventListener('change', () => save({ [key]: node.checked }));
    } else if (node.tagName === 'SELECT') {
      node.addEventListener('change', () => save({ [key]: node.value }));
    } else {
      node.addEventListener('change', () => save({ [key]: node.value.trim() }));
    }
  });
}

function triggerLabel() {
  const cfg = appState.config;
  return (appState.keyLabels && appState.keyLabels[cfg.triggerKey]) || cfg.triggerKey;
}

// 把「……{key}……」这样的句子填进节点，{key} 的位置显示成按键样式
function fillWithKey(node, template, label) {
  const parts = template.split('{key}');
  const children = [];
  parts.forEach((part, index) => {
    if (part) children.push(document.createTextNode(part));
    if (index < parts.length - 1) children.push(el('kbd', { text: label }));
  });
  node.replaceChildren(...children);
}

const USAGE_TEXT = {
  toggle: {
    lead: '按一下 {key} 开始说话，说完再按一下。文字会自动整理好，直接输入到光标所在的位置，任何应用里都能用。',
    tryHint: '先点一下下面的输入框，按一下 {key} 开始说话，说完再按一下。',
    tip1: ['按一下开始', '按一下 {key}，听到提示音就可以说了，不用一直按着。'],
    tip2: ['再按一下结束', '说完再按一下 {key}，稍等片刻文字就会出现在光标处。'],
    modeDesc: '点一下开始，再点一下结束。',
    ready: '按一下 {key} 开始说话',
  },
  hold: {
    lead: '按住 {key} 说话，松开后文字会自动整理好，直接输入到光标所在的位置，任何应用里都能用。',
    tryHint: '先点一下下面的输入框，然后按住 {key} 说一段话。',
    tip1: ['按住说话', '按住 {key} 开始说，松开就结束。适合一两句话。'],
    tip2: ['双击免提', '快速连按两下 {key} 开始，不用一直按着；说完再按一下结束。'],
    modeDesc: '按住说话，松开结束；连按两下进入免提。',
    ready: '按住 {key} 说话',
  },
};

function usageText() {
  return USAGE_TEXT[appState.config.triggerMode === 'hold' ? 'hold' : 'toggle'];
}

function applyConfig() {
  const cfg = appState.config;
  $$('[data-key]').forEach((node) => {
    const value = cfg[node.dataset.key];
    if (node.classList.contains('segmented')) {
      $$('button', node).forEach((button) => button.classList.toggle('active', button.dataset.value === value));
    } else if (node.type === 'checkbox') {
      node.checked = Boolean(value);
    } else if (document.activeElement !== node) {
      node.value = value === undefined || value === null ? '' : value;
    }
  });

  const label = triggerLabel();
  const usage = usageText();
  fillWithKey($('#startLead'), usage.lead, label);
  fillWithKey($('#tryHint'), usage.tryHint, label);
  $('#tip1Title').textContent = usage.tip1[0];
  fillWithKey($('#tip1Desc'), usage.tip1[1], label);
  $('#tip2Title').textContent = usage.tip2[0];
  fillWithKey($('#tip2Desc'), usage.tip2[1], label);
  $('#modeDesc').textContent = usage.modeDesc;
  $('#levelDesc').textContent = LEVEL_DESC[cfg.polishLevel] || '';
  $('#triggerDesc').textContent =
    cfg.triggerKey === 'fn'
      ? '用 Fn 时注意两点：① 到「系统设置 → 键盘」把“按下 🌐 键时”改为“不执行任何操作”，否则会同时切换输入法；② 微信等应用如果也用 Fn 做语音输入，请在那个应用的设置里关掉或换一个键，否则两边会一起被触发。'
      : '用来开始和结束录音的按键。';
  $('#engineDesc').textContent = ENGINE_DESC[cfg.sttEngine] || '';
  $$('[data-engine]').forEach((node) => {
    node.hidden = node.dataset.engine !== cfg.sttEngine;
  });
  if (cfg.hasDoubaoKey) $('#doubaoKeyHint').textContent = `已保存：${cfg.doubaoKeyHint}`;
  else $('#doubaoKeyHint').textContent = cfg.hasApiKey ? '尚未填写。填好之前会继续用 OpenAI 识别。' : '尚未填写';
  $('#polishEngineDesc').textContent = POLISH_ENGINE_DESC[cfg.polishEngine] || '';
  $$('[data-polish-engine]').forEach((node) => {
    node.hidden = node.dataset.polishEngine !== cfg.polishEngine;
  });
  if (cfg.hasArkKey) $('#arkKeyHint').textContent = `已保存：${cfg.arkKeyHint}`;
  else $('#arkKeyHint').textContent = cfg.hasApiKey ? '尚未填写。填好之前会继续用 OpenAI 整理。' : '尚未填写';
  $('#keyStepNote').hidden = cfg.activeEngine !== 'doubao';
  $('#keyStepNote').textContent =
    cfg.activePolishEngine === 'doubao'
      ? '你现在识别和整理都用豆包，OpenAI 只在豆包出错时备用，可以不填。'
      : '你现在用豆包识别，OpenAI 只负责整理文字；不填也能用，只是不会整理。';
  $('#keyHint').textContent = cfg.hasApiKey ? `已保存：${cfg.apiKeyHint}` : '尚未填写';
  $('#tryBox').placeholder = `文字会出现在这里…`;

  const micSelect = $('#micSelect');
  if (document.activeElement !== micSelect && micSelect.options.length) micSelect.value = cfg.micLabel || '';

  const dictJson = JSON.stringify(cfg.dictionary || []);
  if (dictJson !== lastDictJson) {
    lastDictJson = dictJson;
    renderDict();
  }
  const learnedJson = JSON.stringify(cfg.corrections || []);
  if (learnedJson !== lastLearnedJson) {
    lastLearnedJson = learnedJson;
    renderLearned();
  }
}

// ---------------------------------------------------------------- 权限与状态

function setBadge(node, ok, okText, badText) {
  node.textContent = ok ? okText : badText;
  node.classList.toggle('ok', ok);
}

function applyStatus() {
  const { permissions, helper, config } = appState;
  const micOk = permissions.mic === 'granted';
  const axOk = Boolean(permissions.accessibility) && helper === 'ready';
  const axPending = Boolean(permissions.accessibility) && helper !== 'ready';
  const keyOk = Boolean(config.hasApiKey);

  setBadge($('#badgeMic'), micOk, '已允许', '未允许');
  $('#btnMic').hidden = micOk;
  $('#stepMic').classList.toggle('done', micOk);

  setBadge($('#badgeAx'), axOk, '已打开', axPending ? '正在生效…' : '未打开');
  $('#btnAx').hidden = axOk || axPending;
  $('#stepAx').classList.toggle('done', axOk);

  const keyPending = !keyOk && config.keyMigration === 'pending';
  setBadge($('#badgeKey'), keyOk, '已填写', keyPending ? '等待钥匙串确认' : '未填写');
  $('#keyMigrationHint').hidden = !keyPending;
  $('#stepKey').classList.toggle('done', keyOk);

  // 用豆包识别时，OpenAI Key 不是必填的
  const sttOk = keyOk || config.activeEngine === 'doubao';
  const missing = [micOk, axOk, sttOk].filter((ok) => !ok).length;
  $('#footDot').classList.toggle('ok', missing === 0);
  $('#footText').textContent =
    missing === 0
      ? `一切就绪，${usageText().ready.replace('{key}', triggerLabel())}`
      : `还差 ${missing} 步设置，见「开始使用」`;
}

function applyAll() {
  applyConfig();
  applyStatus();
}

// ---------------------------------------------------------------- API Key 与测试连接

function testLine(kind, text, extra) {
  const mark = kind === 'ok' ? '✓' : kind === 'bad' ? '✕' : '…';
  return el('div', { class: `test-line ${kind}` }, [el('div', { class: 'mark', text: mark }), el('span', { text }), extra]);
}

function setTestOutput(lines) {
  $$('[data-test-output]').forEach((node) => {
    node.replaceChildren(...lines.map((line) => line.cloneNode(true)));
    // cloneNode 不会复制事件，给按钮重新绑定
    $$('button[data-use-model]', node).forEach((button) => {
      button.addEventListener('click', async () => {
        await save({ polishModel: button.dataset.useModel });
        runTest();
      });
    });
  });
}

function fillModelList(models) {
  if (!models || !models.length) return;
  $('#polishModels').replaceChildren(...models.map((id) => el('option', { value: id })));
}

async function runTest() {
  if (testing) return;
  testing = true;
  $('#btnTest').disabled = true;
  setTestOutput([testLine('pending', '正在测试连接，大约需要几秒…')]);
  try {
    const result = await api.testConnection();
    const cfg = appState.config;
    const lines = [];
    if (!result.ok) {
      lines.push(testLine('bad', `连接失败：${result.message}`));
    } else {
      lines.push(testLine('ok', '已连接，API Key 有效'));
      lines.push(
        result.stt.ok
          ? testLine('ok', `语音识别（${cfg.sttModel}）可用`)
          : testLine('bad', `语音识别（${cfg.sttModel}）不可用：${result.stt.message}`)
      );
      if (result.polish.ok) {
        lines.push(testLine('ok', `智能编排（${cfg.polishModel}）可用，示例输出：“${result.polish.sample}”`));
      } else {
        const suggestion = result.suggestedPolishModel;
        const button =
          suggestion && suggestion !== cfg.polishModel
            ? el('button', { class: 'btn', 'data-use-model': suggestion, text: `改用 ${suggestion}` })
            : null;
        lines.push(testLine('bad', `智能编排（${cfg.polishModel}）不可用：${result.polish.message}`, button));
      }
      fillModelList(result.models);
    }
    setTestOutput(lines);
  } catch (error) {
    setTestOutput([testLine('bad', `测试失败：${(error && error.message) || error}`)]);
  } finally {
    testing = false;
    $('#btnTest').disabled = false;
  }
}

function bindApiKey() {
  $$('.apikey-save').forEach((button) => {
    const input = $('.apikey-input', button.parentElement);
    const submit = async () => {
      const key = input.value.trim();
      if (!key && !appState.config.hasApiKey) {
        toast('请先粘贴 API Key');
        input.focus();
        return;
      }
      if (key) {
        appState.config = await api.setApiKey(key);
        if (appState.config.saveError) {
          toast(appState.config.saveError);
          return;
        }
        input.value = '';
        applyAll();
        toast('已保存');
      }
      runTest();
    };
    button.addEventListener('click', submit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submit();
    });
  });
  $('#btnTest').addEventListener('click', runTest);
}

// ---------------------------------------------------------------- 豆包 Key

// 一个「输入框 + 保存并测试」组合：保存 Key，然后真的调用一次看能不能用
function bindKeyTest({ input, button, output, hasKey, saveKey, test, askFor, pending, success, failure }) {
  const submit = async () => {
    if (button.disabled) return;
    const key = input.value.trim();
    if (!key && !hasKey()) {
      toast(askFor);
      input.focus();
      return;
    }
    button.disabled = true;
    try {
      if (key) {
        appState.config = await saveKey(key);
        if (appState.config.saveError) {
          toast(appState.config.saveError);
          return;
        }
        input.value = '';
        applyAll();
      }
      output.replaceChildren(testLine('pending', pending));
      const result = await test();
      output.replaceChildren(
        result.ok ? testLine('ok', success(result)) : testLine('bad', `${failure}：${result.message}`)
      );
    } catch (error) {
      output.replaceChildren(testLine('bad', `测试失败：${(error && error.message) || error}`));
    } finally {
      button.disabled = false;
    }
  };
  button.addEventListener('click', submit);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submit();
  });
}

function bindDoubao() {
  bindKeyTest({
    input: $('#doubaoKeyInput'),
    button: $('#btnDoubaoSave'),
    output: $('#doubaoTest'),
    hasKey: () => appState.config.hasDoubaoKey,
    saveKey: api.setDoubaoKey,
    test: api.testDoubao,
    askFor: '请先粘贴豆包 API Key',
    pending: '正在测试豆包识别…',
    success: (result) => `豆包识别可用，用时 ${(result.ms / 1000).toFixed(1)} 秒`,
    failure: '豆包识别不可用',
  });
  $('#btnDoubaoConsole').addEventListener('click', () => api.openDoubaoConsole());

  bindKeyTest({
    input: $('#arkKeyInput'),
    button: $('#btnArkSave'),
    output: $('#arkTest'),
    hasKey: () => appState.config.hasArkKey,
    saveKey: api.setArkKey,
    test: api.testArk,
    askFor: '请先粘贴火山方舟 API Key',
    pending: '正在测试豆包整理…',
    success: (result) => `豆包整理可用，用时 ${(result.ms / 1000).toFixed(1)} 秒，示例输出：“${result.sample}”`,
    failure: '豆包整理不可用',
  });
  $('#btnArkConsole').addEventListener('click', () => api.openArkConsole());
}

// ---------------------------------------------------------------- 整理效果预览

function bindPreview() {
  const button = $('#btnPreview');
  const output = $('#previewOutput');
  const meta = $('#previewMeta');
  button.addEventListener('click', async () => {
    button.disabled = true;
    meta.textContent = '整理中…';
    const result = await api.polishPreview($('#previewInput').value);
    button.disabled = false;
    output.hidden = false;
    output.classList.toggle('error', !result.ok);
    output.textContent = result.ok ? result.output : result.message;
    meta.textContent = result.ok ? `用时 ${(result.ms / 1000).toFixed(1)} 秒` : '';
  });
}

// ---------------------------------------------------------------- 麦克风

async function loadMics() {
  const select = $('#micSelect');
  const current = appState.config.micLabel || '';
  const listInputs = async () => {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  };
  let devices = [];
  try {
    devices = await listInputs();
    // 浏览器内核在用过一次麦克风之前不给设备名称：已有权限时短暂打开一下再读取
    if (devices.some((d) => !d.label) && appState.permissions.mic === 'granted') {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      devices = await listInputs();
    }
  } catch (_) {
    devices = [];
  }
  devices = devices.filter((d) => d.label);
  const options = [el('option', { value: '', text: '跟随系统默认' })];
  for (const device of devices) options.push(el('option', { value: device.label, text: device.label }));
  if (current && !devices.some((d) => d.label === current)) {
    options.push(el('option', { value: current, text: `${current}（未连接）` }));
  }
  select.replaceChildren(...options);
  select.value = current;
}

// ---------------------------------------------------------------- 个人词典

function renderDict() {
  const terms = appState.config.dictionary || [];
  const chips = $('#chips');
  if (!terms.length) {
    chips.replaceChildren(el('div', { class: 'empty', text: '还没有词条。把常被听错的人名、产品名、术语加进来吧。' }));
    $('#dictCount').textContent = '';
    return;
  }
  chips.replaceChildren(
    ...terms.map((term) =>
      el('span', { class: 'chip' }, [
        el('span', { text: term }),
        el('button', {
          title: '删除',
          text: '×',
          onclick: () => save({ dictionary: appState.config.dictionary.filter((item) => item !== term) }),
        }),
      ])
    )
  );
  $('#dictCount').textContent = `共 ${terms.length} 个词条`;
}

// 自动学到的「听错的写法 → 正确写法」
function renderLearned() {
  const items = appState.config.corrections || [];
  $('#learnedBox').hidden = items.length === 0;
  $('#learnedChips').replaceChildren(
    ...items.map((item) =>
      el('span', { class: 'chip' }, [
        el('span', { class: 'wrong', text: item.wrong }),
        el('span', { class: 'arrow', text: '→' }),
        el('span', { text: item.right }),
        el('button', {
          title: '删除这条纠正',
          text: '×',
          onclick: () =>
            save({
              corrections: appState.config.corrections.filter((c) => !(c.wrong === item.wrong && c.right === item.right)),
            }),
        }),
      ])
    )
  );
}

function bindDict() {
  const input = $('#termInput');
  const add = async () => {
    const parts = input.value
      .split(/[,，;；\n]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (!parts.length) return;
    input.value = '';
    await save({ dictionary: [...(appState.config.dictionary || []), ...parts] });
  };
  $('#btnAddTerm').addEventListener('click', add);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) add();
  });
  // 粘贴多行文字时直接拆成多个词条
  input.addEventListener('paste', (event) => {
    const text = (event.clipboardData && event.clipboardData.getData('text')) || '';
    if (!/\n/.test(text)) return;
    event.preventDefault();
    input.value = text.replace(/\n+/g, '，');
    add();
  });
}

// ---------------------------------------------------------------- 历史记录

function formatTime(ts) {
  const date = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return `今天 ${time}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function renderHistoryItem(item) {
  const rawNode = el('div', { class: 'history-raw', text: `原始识别：${item.raw}`, hidden: true });
  const differs = item.raw && item.raw !== item.final;
  const meta = el('div', { class: 'history-meta' }, [
    el('span', { text: formatTime(item.ts) }),
    item.app ? el('span', { text: `· ${item.app}` }) : null,
    item.durationMs ? el('span', { text: `· 说了 ${Math.max(1, Math.round(item.durationMs / 1000))} 秒` }) : null,
    el('span', { class: 'spacer' }),
    differs
      ? el('button', {
          class: 'btn',
          text: '看原话',
          onclick: (event) => {
            rawNode.hidden = !rawNode.hidden;
            event.currentTarget.textContent = rawNode.hidden ? '看原话' : '收起';
          },
        })
      : null,
    el('button', {
      class: 'btn',
      text: '复制',
      onclick: async () => {
        await api.copy(item.final);
        toast('已复制');
      },
    }),
    el('button', {
      class: 'btn',
      text: '删除',
      onclick: async () => {
        historyItems = await api.historyRemove(item.id);
        renderHistory();
      },
    }),
  ]);
  return el('div', { class: 'history-item' }, [
    meta,
    el('div', { class: 'history-text', text: item.final }),
    item.note ? el('div', { class: 'history-note', text: item.note }) : null,
    differs ? rawNode : null,
  ]);
}

function renderHistory() {
  const list = $('#historyList');
  if (!historyItems.length) {
    list.replaceChildren(el('div', { class: 'empty', text: '还没有记录。说一段话试试看。' }));
    return;
  }
  list.replaceChildren(...historyItems.map(renderHistoryItem));
}

async function loadHistory() {
  historyItems = await api.historyList();
  renderHistory();
}

// ---------------------------------------------------------------- 启动

async function init() {
  appState = await api.getState();

  $$('.nav-item').forEach((button) => button.addEventListener('click', () => goto(button.dataset.page)));
  bindConfigControls();
  bindApiKey();
  bindDoubao();
  bindPreview();
  bindDict();

  $('#btnMic').addEventListener('click', async () => {
    appState = await api.requestMic();
    applyAll();
  });
  $('#btnAx').addEventListener('click', async () => {
    appState = await api.requestAccessibility();
    applyAll();
  });
  $('#micSelect').addEventListener('change', (event) => save({ micLabel: event.target.value }));
  $('#btnClearHistory').addEventListener('click', async () => {
    if (!historyItems.length) return;
    if (!window.confirm('确定清空全部历史记录吗？清空后无法恢复。')) return;
    historyItems = await api.historyClear();
    renderHistory();
  });

  applyAll();

  const initial = location.hash.replace('#', '');
  if (initial) goto(initial);

  api.onState((next) => {
    appState = next;
    applyAll();
  });
  api.onHistoryChanged(() => {
    if (currentPage() === 'history') loadHistory();
  });
  api.onNavigate(goto);
}

init();
