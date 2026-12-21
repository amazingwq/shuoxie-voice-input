'use strict';

// 自动学习词典：用户把说写输出的文字改了之后，判断这处修改是不是「语音识别听错了」。
// 是的话，把正确写法加进个人词典，并记下「听错的写法 → 正确写法」，以后优先按这个纠正。
//
// 判断交给整理模型来做。发给它的只有两样东西：说写输出的那段文字、用户把它改成的样子。
// 输入框里的其他内容不会发出去。

const PUNCTUATION = /[\s，。！？、；：,.!?;:"'“”‘’「」『』（）()\[\]【】\-—…·~～]/g;
const MAX_TERM_LENGTH = 30;

function stripPunctuation(text) {
  return String(text || '').replace(PUNCTUATION, '');
}

// 两段文字去掉相同的开头和结尾后，各自剩下的不同部分
function changedParts(original, edited) {
  const a = Array.from(String(original));
  const b = Array.from(String(edited));
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  return {
    removed: a.slice(head, a.length - tail).join(''),
    added: b.slice(head, b.length - tail).join(''),
  };
}

// 先在本机筛掉明显不是「改错字」的修改，省得白白请求模型
function worthJudging(original, edited) {
  const before = String(original || '').trim();
  const after = String(edited || '').trim();
  if (!before || !after || before === after) return false;
  // 只动了标点、空格
  if (stripPunctuation(before) === stripPunctuation(after)) return false;
  // 改动太大，是重写而不是改错
  if (before.length > 600 || after.length > 800) return false;
  const { removed, added } = changedParts(stripPunctuation(before), stripPunctuation(after));
  // 纯粹的补充或删除：没有「把 A 换成 B」，谈不上听错
  if (!removed || !added) return false;
  // 被替换的部分占了原文的大半，是重写
  if (removed.length > Math.max(12, stripPunctuation(before).length * 0.6)) return false;
  return true;
}

function buildJudgeInstructions() {
  return [
    '你在帮一个语音输入法学习用户的词汇。用户口述了一段话，语音识别并整理后输出了“原文”；随后用户手动把它改成了“修改后”。请找出其中属于“语音识别听错了、被用户改正”的词。',
    '',
    '同时满足下面两条才算：',
    '1. 被换掉的词和改成的词读音相同或相近（同音字、近音词、英文被听成别的词、英文被音译成了中文），或者是专有名词的拼写、大小写被改正。',
    '2. 改成的词是专有名词、产品名、人名、公司名、项目代号、行业术语、英文缩写或不常见的词，也就是值得记进个人词典、以后还会说到的词。',
    '',
    '以下情况一律不算，直接忽略：',
    '- 只改了标点、空格、换行或语气词；',
    '- 换了说法、调整了语序、换成近义词（读音并不相近）；',
    '- 补充或删除了内容；',
    '- 常见字的同音错字，例如“在/再”“的/得/地”“做/作”“他/她”，这类不值得记进词典。',
    '',
    '只输出 JSON，不要输出任何别的内容：',
    '{"corrections":[{"wrong":"原文里听错的写法","right":"用户改成的正确写法"}]}',
    '没有符合条件的就输出 {"corrections":[]}。',
    'wrong 必须是原文里原样出现的片段，right 必须是修改后里原样出现的片段，两者都只包含那个词本身，尽量短。',
    '',
    '示例 1',
    '原文：说斜已经更新到 0.3.0，边说边识别已开启。',
    '修改后：说写已经更新到 0.3.0，边说边识别已开启。',
    '输出：{"corrections":[{"wrong":"说斜","right":"说写"}]}',
    '',
    '示例 2',
    '原文：明天下午三点开会。',
    '修改后：明天下午三点开会，记得带上电脑',
    '输出：{"corrections":[]}',
    '',
    '示例 3',
    '原文：这个需求我觉得可以在看一下。',
    '修改后：这个需求我觉得可以再看一下。',
    '输出：{"corrections":[]}',
  ].join('\n');
}

function buildJudgeInput(original, edited) {
  return `原文：\n${String(original).trim()}\n\n修改后：\n${String(edited).trim()}`;
}

// 从模型的回答里取出纠正列表，并逐条核对，防止模型编造
function parseCorrections(text, original, edited) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  if (!match) return [];
  let data;
  try {
    data = JSON.parse(match[0]);
  } catch (_) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(data.corrections) ? data.corrections : []) {
    const wrong = String((item && item.wrong) || '').trim();
    const right = String((item && item.right) || '').trim();
    if (!wrong || !right || wrong === right) continue;
    if (wrong.length > MAX_TERM_LENGTH || right.length > MAX_TERM_LENGTH) continue;
    if (/[<>\r\n]/.test(wrong + right)) continue;
    if (!stripPunctuation(right)) continue;
    // 必须真的是「原文里有、修改后里有」的片段
    if (!String(original).includes(wrong) || !String(edited).includes(right)) continue;
    // 听错的写法改完还在、正确写法原文里本来就有：说明这里其实没有发生替换
    if (String(edited).includes(wrong) && String(original).includes(right)) continue;
    const key = `${wrong}\u0000${right}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 「听错的写法 → 正确写法」这一对，只有足够具体时才记：
    // 听错的写法只有一个字（比如「点 → 滑点」），或者本身就是正确写法的一部分，
    // 以后会误伤大量普通句子，所以只把正确写法加进词典，不记这一对。
    const pair = Array.from(stripPunctuation(wrong)).length >= 2 && !right.includes(wrong);
    out.push({ wrong, right, pair });
  }
  return out.slice(0, 5);
}

module.exports = { worthJudging, buildJudgeInstructions, buildJudgeInput, parseCorrections, changedParts, stripPunctuation };
