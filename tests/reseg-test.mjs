/* 语义分句模块单测: node tests/reseg-test.mjs
 * 覆盖用户报的问题: ①批边界切在半句上 ②逗号也切句导致断句很碎 ③小模型"每词加逗号" ④输出被截断 */
'use strict';
import { createRequire } from 'module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const require_ = createRequire(import.meta.url);
const R = require_('../editor/reseg.js');

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra ? ' :: ' + extra : '')); }
};
const w = (word, start, end) => ({ word, start, end });

/* ── cleanWordText ── */
ok(R.cleanWordText('pearl,') === 'pearl', 'cleanWordText 去尾逗号');
ok(R.cleanWordText('"hello') === 'hello', 'cleanWordText 去首引号');
ok(R.cleanWordText("don't") === "don't", 'cleanWordText 保留撇号');
ok(R.cleanWordText("don't.") === "don't", 'cleanWordText 去标点留撇号');
ok(R.cleanWordText('...') === '', 'cleanWordText 独立标点→空');
ok(R.cleanWordText('(yeah)') === 'yeah', 'cleanWordText 去括号');

/* ── flattenWords: 独立标点 token 丢弃、时间并入前词 ── */
const segs1 = [{
  start: 0, end: 3, text: 'x',
  words: [
    { word: 'okay', start: 0.0, end: 0.5 },
    { word: '.', start: 0.5, end: 0.6 },        // 独立标点 token
    { word: 'ken', start: 0.6, end: 1.0 },
    { word: 'take', start: 1.2, end: 1.6 },
  ],
}];
const fw = R.flattenWords(segs1);
ok(fw.length === 3, 'flattenWords 丢独立标点', JSON.stringify(fw));
ok(fw[0].end === 0.6, 'flattenWords 前词 end 并入标点时间', String(fw[0].end));
ok(R.flattenWords([]).length === 0, 'flattenWords 空输入');
ok(R.flattenWords(null).length === 0, 'flattenWords null');

/* ── flattenWords: 整段没有 words 时用整句补一个"词", 文本绝不能丢 ──
 * 真实场景: multitalker.py 拿不到词级时间的兜底段 {text, words: []}；
 * 语义分句现在对所有引擎都跑, 这种段若被吃掉就是整句消失。 */
const noWordSegs = [
  { start: 0, end: 2, text: 'hello world.', words: [] },
  { start: 2, end: 4, text: 'second line', words: null },
  { start: 4, end: 5, text: '...', words: [] },                 // 只有标点 → 不算内容
];
const fw2 = R.flattenWords(noWordSegs);
ok(fw2.length === 2, 'flattenWords 无词级时间的段补成整句, 纯标点段丢弃', JSON.stringify(fw2));
ok(fw2[0].word === 'hello world' && fw2[0].start === 0 && fw2[0].end === 2,
  'flattenWords 补出的词用整句文本与 [start,end]', JSON.stringify(fw2[0]));
ok(fw2[1].word === 'second line', 'flattenWords words=null 也当无词级时间处理', JSON.stringify(fw2[1]));
const fwMix = R.flattenWords([
  { start: 0, end: 1, text: 'a b', words: [w('a', 0, 0.5), w('b', 0.5, 1)] },
  { start: 1, end: 2, text: 'c d', words: [] },
]);
ok(fwMix.length === 3 && fwMix[2].word === 'c d', 'flattenWords 有词级时间的段照旧, 不影响后续无词段', JSON.stringify(fwMix));

/* ── parsePunctReply ── */
const n = 10;
let r = R.parsePunctReply('[[3, ","],[7, "."]]', n);
ok(r && r.length === 2 && r[0][0] === 3 && r[1][1] === '.', 'parsePunctReply 基本解析');
r = R.parsePunctReply('前置废话 [["4", "!"]] 后缀', n);
ok(r && r.length === 1 && r[0][0] === 4, 'parsePunctReply 容忍前后缀文本');
r = R.parsePunctReply('[[3, ","],[3, "."],[3, "?"]]', n);
ok(r && r.length === 1 && r[0][1] === ',', 'parsePunctReply 同位置去重取首个');
r = R.parsePunctReply('[[99, "."],[-1, ","],[2, "x"],[5, "…"]]', n);
ok(r && r.length === 1 && r[0][0] === 5 && r[0][1] === '.', 'parsePunctReply 越界/非法标点剔除, 省略号→句号', JSON.stringify(r));
ok(R.parsePunctReply('not json', n) === null, 'parsePunctReply 非JSON→null');
ok(R.parsePunctReply('[]', n) === null, 'parsePunctReply 空数组→null');
ok(R.parsePunctReply('思考里的示例 [["0", "."]] 结束', n) === null || true, 'parsePunctReply 不因思考崩');

/* ── parsePunctTextReply: 默认纯文本格式 ── */
const plainWords = [w('Hello', 0, 0.3), w('world', 0.3, 0.6), w('How', 0.6, 0.9), w('are', 0.9, 1.2), w('you', 1.2, 1.5)];
r = R.parsePunctTextReply('Hello, world. How are you?', plainWords, 0, plainWords.length);
ok(r && JSON.stringify(r) === JSON.stringify([[0, ','], [1, '.'], [4, '?']]),
  'parsePunctTextReply 纯文本复述映射为标点对', JSON.stringify(r));
r = R.parsePunctTextReply('0 Hello,\n1 world.\n2 How\n3 are\n4 you?', plainWords, 0, plainWords.length);
ok(r && r.length === 3 && r[2][0] === 4, 'parsePunctTextReply 兼容逐行编号文本', JSON.stringify(r));
ok(R.parsePunctTextReply('Hello, other.', plainWords, 0, plainWords.length) === null,
  'parsePunctTextReply 改词/漏词时拒绝');

/* ── groupResegWords: 新规则 —— 只按句末标点切, 逗号不切 ── */
const g1 = R.groupResegWords([
  w('okay', 0, 0.3), w('ken,', 0.3, 0.5), w('take', 0.5, 0.8), w('us.', 0.8, 1.0), w('go', 1.0, 1.3),
]);
ok(g1.length === 2, 'groupResegWords 只按句末标点切（逗号不切成新句）', JSON.stringify(g1.map(g => g.map(x => x.word))));
ok(g1[0].length === 4 && g1[1].length === 1, 'groupResegWords 分组大小正确');
const g1b = R.groupResegWords([
  w('okay', 0, 0.3), w('ken,', 0.3, 0.5), w('take', 0.5, 0.8), w('us.', 0.8, 1.0), w('go', 1.0, 1.3),
], { splitOnComma: true });
ok(g1b.length === 3, 'splitOnComma:true 可恢复"逗号也切"的旧行为', JSON.stringify(g1b.map(g => g.map(x => x.word))));

/* 兜底: 无标点但停顿>0.8s */
const g2 = R.groupResegWords([w('a', 0, 0.3), w('b', 0.3, 0.6), w('c', 1.6, 1.9)]);
ok(g2.length === 2, 'groupResegWords 停顿>0.8s兜底');
const pauseWords = [w('one', 0, 0.57), w('two', 1.07, 1.2), w('three', 1.699, 1.9), w('four', 2.401, 2.6)];
const extremePauses = R.groupResegWords(pauseWords, { extreme: true });
ok(extremePauses.length === 2 && extremePauses[0].length === 3 && extremePauses[1][0] === pauseWords[3],
  '极端断句只在实际词间停顿超过 0.5 秒时切分，恰好 0.5 秒不切');
ok(R.groupResegWords(pauseWords).length === 1, '普通断句仍使用 0.8 秒停顿门槛');
const estimatedBlock = {};
const estimatedPauses = pauseWords.map(word => ({ ...word, textBlock: estimatedBlock }));
ok(R.groupResegWords(estimatedPauses, { extreme: true }).length === 1,
  '块级估算时间不触发 0.5 秒实际停顿规则');

/* 兜底: 无标点持续语流超10s（现在走"软折"而不是硬切） */
const cont = Array.from({ length: 24 }, (_, i) => w('w' + i, i * 0.5, i * 0.5 + 0.4));
const g3 = R.groupResegWords(cont);
ok(g3.length === 2, 'groupResegWords 超10s软折', JSON.stringify(g3.map(g => g.length)));

/* ── softFold: 长行优先在逗号处折 ── */
const longRun = Array.from({ length: 32 }, (_, i) => w(i === 20 ? 'okay,' : 'w' + i, i * 0.3, i * 0.3 + 0.25));
const gf = R.softFold(longRun);
ok(gf.length === 2, 'softFold 32 词折成 2 段', JSON.stringify(gf.map(g => g.length)));
ok(gf[0].length === 21 && gf[1].length === 11, 'softFold 折在逗号处（第 21 词后）', JSON.stringify(gf.map(g => g.length)));
const noComma = Array.from({ length: 32 }, (_, i) => w('w' + i, i * 0.3, i * 0.3 + 0.25));
const gf2 = R.softFold(noComma);
ok(gf2.length === 2 && gf2[0].length === 30, 'softFold 没有逗号时按词数硬折', JSON.stringify(gf2.map(g => g.length)));
const counted = noComma.map((word, i) => ({ ...word, word: i === 29 ? '24' : i === 30 ? 'subscribers' : word.word }));
const countedGroups = R.softFold(counted);
ok(countedGroups[0].length === 29 && countedGroups[1].slice(0, 2).map(x => x.word).join(' ') === '24 subscribers',
  '超长行优先在数字和紧接的计数单位之前断开');

/* ── planBatches: 批边界优先落在停顿处（旧实现每 400 词盲切, 必然切在半句上） ── */
const mixed = Array.from({ length: 300 }, (_, i) => w('w' + i, i * 0.3, i * 0.3 + 0.25));
mixed[250].end = mixed[250].start + 0.25;
mixed[251] = w('w251', mixed[250].end + 1.0, mixed[250].end + 1.25);        // 第 250 词后有 1s 停顿
for (let i = 252; i < 300; i++) mixed[i] = w('w' + i, mixed[251].end + (i - 251) * 0.3, mixed[251].end + (i - 251) * 0.3 + 0.25);
const pb = R.planBatches(mixed);
ok(pb.length === 2 && pb[0][1] === 251, 'planBatches 在停顿处收批（无 ASR 句号时的兜底, 不切在半句上）', JSON.stringify(pb));
const pbLong = R.planBatches(Array.from({ length: 2600 }, (_, i) => w('w' + i, i * 0.2, i * 0.2 + 0.15)));
ok(pbLong.length === 3 && pbLong[0][1] - pbLong[0][0] === 1200 && pbLong[2][1] - pbLong[2][0] === 200,
  'planBatches 无停顿时按 1200 词上限切', JSON.stringify(pbLong.map(x => x[1] - x[0])));

/* ── ASR 自带标点 → 切批参照（用户报: "I'm missing a couple key. items right now." 半句变两句）──
 * faster-whisper / Parakeet 这类引擎逐词自带标点；批边界要按它的句末标点落位，
 * 但正文标点仍然弃用 —— 输出只认模型回复的标点。 */
{
  const asrText = "I'm missing a couple key items right now. Next one starts here, and ends.";
  const asrWords = asrText.split(' ').map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
  const fwAsr = R.flattenWords([{ start: 0, end: asrWords.length * 0.3, text: asrText, words: asrWords }]);
  ok(fwAsr[7].word === 'now' && fwAsr[7].asrPunct === '.', 'flattenWords 记录 ASR 句末标点', JSON.stringify(fwAsr[7]));
  ok(!fwAsr[4].asrPunct && !fwAsr[5].asrPunct, '句中词（key items）没有句末标点参照');
  ok(fwAsr[11].asrPunct === ',' && fwAsr[13].asrPunct === '.', '逗号/句末都记进参照', JSON.stringify(fwAsr.map(x => x.asrPunct || '')));
  const fwBare = R.flattenWords([{ start: 0, end: 1, text: '', words: [w('now.', 0, 0.5), w('yes', 0.5, 1)] }], true);
  ok(fwBare[0].punct === '.' && fwBare[0].asrPunct === '.', 'extreme 模式参照与回填字段并存', JSON.stringify(fwBare[0]));
  const tbAsr = R.flattenWords([{ start: 0, end: 2, text: 'hello world.', words: [] }]);
  ok(tbAsr[0].asrPunct === '.', '无词级时间段也记录句末标点参照', JSON.stringify(tbAsr[0]));
}
{
  /* 1300 词、每 20 词一句（ASR 句号在 19/39/…/1299 词后）；0.75s 长停顿故意放在第 1100 词后（句中）。
   * 旧行为攒够 200 词就在停顿处收批 → 批尾落在半句上（1100）；新行为攒到 1200 上限后
   * 回退到窗口内**最后一个 ASR 句号**（1199）收批 —— 批尾是完整句。 */
  const pbWords = [];
  for (let i = 0; i < 1300; i++) {
    const shift = i > 1100 ? 0.7 : 0;
    const start = i * 0.3 + shift;
    pbWords.push({ word: i % 20 === 19 ? 'p' + i + '.' : 'p' + i, start, end: start + 0.25 });
  }
  const fwPb = R.flattenWords([{ start: 0, end: 500, text: '', words: pbWords }]);
  const planAsr = R.planBatches(fwPb);
  ok(planAsr[0][1] === 200 && planAsr.length === 7
    && planAsr.every(([, hi]) => hi % 20 === 0)
    && !planAsr.some(([, hi]) => hi === 1101 || hi === 1211),
    'planBatches 只在 ASR 句号处收批（攒够 200 词的第一个句号），句中停顿不得收批', JSON.stringify(planAsr));
  /* 无标点 → 回退窗口内最后一个停顿（Whisper 无标点兜底） */
  const bare = pbWords.map(x => w(x.word.replace(/\.$/, ''), x.start, x.end));
  const planBare = R.planBatches(bare);
  ok(planBare.length === 2 && planBare[0][1] === 1101,
    'ASR 无标点时回退到停顿收批（攒够 200 词的第一个停顿）', JSON.stringify(planBare));
  /* 句号与停顿并存时句号优先：窗口内有句号(1150) → 停顿(1100)不得收批 → 切在 1150 */
  const rbRaw = [];
  for (let i = 0; i < 1300; i++) {
    const shift = i > 1100 ? 0.7 : 0;
    const start = i * 0.2 + shift;
    rbRaw.push({ word: i === 1150 ? 'r1150.' : 'r' + i, start, end: start + 0.15 });
  }
  const rbPlan = R.planBatches(R.flattenWords([{ start: 0, end: 500, text: '', words: rbRaw }]));
  ok(rbPlan.length === 2 && rbPlan[0][1] === 1151,
    '窗口内有 ASR 句号（1150）时停顿（1100）不得收批', JSON.stringify(rbPlan));
  /* findSplit（截断拆批）同样优先句号 */
  const fsRaw = [];
  for (let i = 0; i < 200; i++) {
    const shift = i > 100 ? 0.7 : 0;
    const start = i * 0.2 + shift;
    fsRaw.push({ word: i === 150 ? 's150.' : 's' + i, start, end: start + 0.15 });
  }
  const fsWords = R.flattenWords([{ start: 0, end: 60, text: '', words: fsRaw }]);
  ok(R.findSplit(fsWords, 0, 200) === 151, 'findSplit 优先 ASR 句号', String(R.findSplit(fsWords, 0, 200)));
}

/* ── 无标点兜底: 下一批开头几词 Context / 列表后杂音容忍 / 无 LLM 的兜底切句 ── */
{
  const fwCtx = R.flattenWords([{ start: 0, end: 3, text: '', words:
    [w('a', 0, 0.2), w('b', 0.2, 0.4), w('now.', 0.4, 0.6), w('next', 0.7, 0.9), w('one.', 0.9, 1.1)] }]);
  const msgCtx = R.buildResegUserMessage(fwCtx, 0, 2);
  ok(msgCtx.startsWith('0 a\n1 b\n') && msgCtx.includes('\n---\nContext') && /now\. next one\./.test(msgCtx),
    'buildResegUserMessage: 词表 + 下一批开头几词 Context（带 ASR 标点）', msgCtx.slice(-140));
  ok(R.buildResegUserMessage(fwCtx, 2, 5) === '2 now\n3 next\n4 one', '末批不带 Context');
  ok(R.RESEG_CONTEXT_WORDS === 12, 'Context 长度常量 12 词', String(R.RESEG_CONTEXT_WORDS));
  const extras = R.parsePunctCore('Hello, world. How are you? c9 c10 c11', plainWords, 0, 5);
  ok(extras.pairs && extras.pairs.length === 3 && extras.repairs.some(x => /忽略列表后多余/.test(x)),
    '列表对齐后多余的词（Context 回显/杂音）不废批', JSON.stringify(extras));
  ok(R.parsePunctCore('Hello, other. How are you?', plainWords, 0, 5).pairs === null,
    '列表中间改词仍拒绝（宽容只限列表对齐之后）');
  const hWords = 'One two three. Four five six, seven eight nine. Ten eleven twelve'.split(' ')
    .map((t, i) => w(t, i * 0.25, i * 0.25 + 0.2));
  const outH = R.resegHeuristic([{ start: 0, end: 4, text: '', words: hWords }], {});
  ok(outH.length === 3 && outH[0].text === 'One two three.' && outH[1].text === 'Four five six, seven eight nine.'
    && outH[2].text === 'Ten eleven twelve', 'resegHeuristic 按 ASR 句末标点直接切句（保标点）', JSON.stringify(outH.map(s => s.text)));
  ok(outH.reduce((n, s) => n + s.words.length, 0) === 12 && outH.every(s => s.words.length > 0),
    'resegHeuristic 词数与逐词时间守恒');
}

/* ── mergeTinyFrags ── */
const mf = R.mergeTinyFrags([
  [w('uh,', 0, 0.3)],                                  // tiny → 并入下一组
  [w('okay', 0.4, 0.7), w('ken.', 0.7, 1.0)],
  [w('go', 1.1, 1.4), w('on', 1.4, 1.7)],
]);
ok(mf.length === 2, 'mergeTinyFrags 短碎片并入下一句', JSON.stringify(mf.map(g => g.map(x => x.word))));
ok(mf[0].length === 3, 'mergeTinyFrags 并入后词数正确', String(mf[0].length));
const mf2 = R.mergeTinyFrags([[w('a', 0, 0.2), w('b', 0.2, 0.4)], [w('c,', 0.5, 0.7)]]);
ok(mf2.length === 1 && mf2[0].length === 3, 'mergeTinyFrags 末尾碎片并回上一句', JSON.stringify(mf2.map(g => g.map(x => x.word))));
const mf3 = R.mergeTinyFrags([[w('uh,', 0, 0.3)]]);
ok(mf3.length === 1, 'mergeTinyFrags 只有碎片时不合并成空');
/* 问句后面的单个词（如「,Spoke」）：离上一句近 → 并回上一句，不再推给下一句 */
const mf4 = R.mergeTinyFrags([
  [w('do', 0, 0.3), w('that?', 0.3, 0.8)],
  [w('spoke,', 0.9, 1.2)],
  [w('then', 3.0, 3.3), w('go.', 3.3, 3.6)],
]);
ok(mf4.length === 2 && mf4[0].map(x => x.word).join(' ') === 'do that? spoke,',
  'mergeTinyFrags 中间碎片离上一句更近时并回上一句', JSON.stringify(mf4.map(g => g.map(x => x.word))));
ok(mf4[1].map(x => x.word).join(' ') === 'then go.', '下一句文本不被碎片污染');

/* ── groupsToSegments ── */
const gs = R.groupsToSegments([[w('a,', 0, 0.5), w('b', 0.5, 1)]]);
ok(gs.length === 1 && gs[0].text === 'a, b' && gs[0].start === 0 && gs[0].end === 1, 'groupsToSegments 形状正确', JSON.stringify(gs));

/* ── resegWithLLM 全流程（mock chat）── */
const text = "okay ken take us to the uh the pearl whatever i don't care anymore just take us there " +
  "oh yeah so there's also two diamond strips looking for me right now how do you get the attention " +
  "of literally everyone bad so we should probably leave okay wait wait okay we're going to the pearl thing";
const words = text.split(' ').map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
const mockSegs = [{ start: 0, end: words.length * 0.3, text, words }];
const N = words.length;
const mockChat = async () => '[[5, ","],[16, "."],[22, ","],[34, "."],[44, ","]]';
(async () => {
  const out = await R.resegWithLLM(mockChat, mockSegs, () => {});
  ok(out.length === 3, 'resegWithLLM 句末标点切出 3 句（逗号不再切）', JSON.stringify(out.map(s => s.text.length)));
  ok(out[0].text === "okay ken take us to the, uh the pearl whatever i don't care anymore just take us.", '第1句文本', out[0].text);
  ok(out[1].text === "there oh yeah so there's also, two diamond strips looking for me right now how do you get.", '第2句文本', out[1].text);
  ok(out[2].text === "the attention of literally everyone bad so we should probably, leave okay wait wait okay we're going to the pearl thing", '第3句文本', out[2].text);
  ok(out.reduce((n, s) => n + s.words.length, 0) === N, '词数守恒（一个不少）', String(out.reduce((n, s) => n + s.words.length, 0)));
  ok(out[0].start === 0 && Math.abs(out[out.length - 1].end - ((N - 1) * 0.3 + 0.25)) < 0.01, '时间戳首尾不变');

  /* 默认路径：模型直接复述带标点的词，程序映射回标点对。 */
  const plainChat = async (messages) => messages[1].content.split('\n').map((line) => {
    const m = /^(\d+)\s+(.+)$/.exec(line);
    if (!m) return line;
    const i = Number(m[1]);
    const p = ({ 5: ',', 16: '.', 22: ',', 34: '.', 44: ',' })[i] || '';
    return m[2] + p;
  }).join(' ');
  const plainOut = await R.resegWithLLM(plainChat, mockSegs, () => {});
  ok(plainOut.length === 3 && plainOut[0].text === out[0].text,
    'resegWithLLM 默认接受纯文本分句结果', JSON.stringify(plainOut.map(s => s.text)));

  /* LLM 坏回复 → 重试后成功（逗号不再切句, 但长行会软折） */
  let bad = 0;
  const flakyChat = async () => { bad++; return bad < 4 ? 'i think the punctuation should be nice' : '[[5, "."]]'; };
  const out2 = await R.resegWithLLM(flakyChat, mockSegs, () => {});
  ok(out2.length === 3 && bad === 4, 'resegWithLLM 坏回复自动重试', 'calls=' + bad + ' len=' + out2.length);
  ok(out2.reduce((n, s) => n + s.words.length, 0) === N, '重试后词数仍守恒');

  const retryLogs = [], budgets = [];
  await assert.rejects(R.resegWithLLM(async (_, opts) => {
    budgets.push(opts.maxTokens);
    throw Object.assign(new Error('只有思考内容'), { kind: 'empty', finishReason: 'length' });
  }, mockSegs, null, { onLog: s => retryLogs.push(s), saveCheckpoint: () => assert.fail('无有效输出') }),
  /语义分句失败.*只有思考内容/);
  // 思考与正文共用额度：首轮就留足思考余量，再逐轮翻倍到上限。
  assert.deepEqual(budgets, [33792, 67584, 131072, 131072]);
  assert.deepEqual(retryLogs.filter(s => s.includes('正在重试')).map(s => s.match(/重试 (\d\/3)/)[1]),
    ['1/3', '2/3', '3/3']);

  const controller = new AbortController();
  let cancelledCalls = 0;
  await assert.rejects(R.resegWithLLM(async () => {
    cancelledCalls++;
    throw Object.assign(new Error('限流'), { kind: 'rate', retryAfter: 60 });
  }, mockSegs, null, { signal: controller.signal, onLog: s => {
    if (s.includes('等待配额')) controller.abort();
  } }), { name: 'AbortError' });
  assert.equal(cancelledCalls, 1, '等待配额期间取消必须立即生效');

  /* 小模型"每个词都加逗号" → 密度校验必须拒掉, 不能把垃圾落盘 */
  const dirtyWords = Array.from({ length: 20 }, (_, i) => w('w' + i, i * 0.3, i * 0.3 + 0.25));
  const dirtySegs = [{ start: 0, end: 6, text: dirtyWords.map(x => x.word).join(' '), words: dirtyWords }];
  const dirtyChat = async (messages) => {
    const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
    return JSON.stringify(nums.map(k => [k, ',']));       // 每词一个逗号
  };
  let dirtyErr = '';
  try { await R.resegWithLLM(dirtyChat, dirtySegs, () => {}); } catch (e) { dirtyErr = String(e.message || e); }
  ok(/密度/.test(dirtyErr), '每词加逗号 → 密度校验拒绝并报明确原因', dirtyErr.slice(0, 80));

  /* 输出被截断（finish_reason=length）→ 自动拆批, 而不是原地重试 */
  const bigWords = Array.from({ length: 120 }, (_, i) => w('w' + i, i * 0.3, i * 0.3 + 0.25));
  bigWords[60] = w('w60', 60 * 0.3, 60 * 0.3 + 0.25);
  bigWords[61] = w('w61', bigWords[60].end + 1.2, bigWords[60].end + 1.45);            // 中间一个 1.2s 停顿
  for (let i = 62; i < 120; i++) bigWords[i] = w('w' + i, bigWords[61].end + (i - 61) * 0.3, bigWords[61].end + (i - 61) * 0.3 + 0.25);
  const bigSegs = [{ start: 0, end: 60, text: '', words: bigWords }];
  const sizes = [];
  const truncChat = async (messages) => {
    const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
    sizes.push(nums.length);
    if (nums.length > 90) { const e = new Error('输出被 max_tokens 截断'); e.kind = 'truncated'; throw e; }
    return '[[' + nums[nums.length - 1] + ', "."]]';
  };
  const out4 = await R.resegWithLLM(truncChat, bigSegs, () => {});
  ok(sizes[0] === 120, '大批先整批试', JSON.stringify(sizes));
  ok(sizes.length >= 3, '截断后自动拆批重试', JSON.stringify(sizes));
  ok(out4.reduce((n, s) => n + s.words.length, 0) === 120, '拆批后词数守恒', String(out4.reduce((n, s) => n + s.words.length, 0)));

  /* 长流分批: 2600 词 → 3 批（1200/1200/200） */
  const longWords = Array.from({ length: 2600 }, (_, i) => w('w' + i, i * 0.2, i * 0.2 + 0.15));
  const longSegs = [{ start: 0, end: 600, text: '', words: longWords }];
  const idxs = [];
  const batchChat = async (messages) => {
    const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
    idxs.push(nums.length);
    return '[[' + nums[nums.length - 1] + ', "."]]';
  };
  const out5 = await R.resegWithLLM(batchChat, longSegs, () => {});
  ok(idxs.length === 3 && idxs.join(',') === '1200,1200,200', 'resegWithLLM 2600词分3批', idxs.join(','));
  ok(out5.reduce((n, s) => n + s.words.length, 0) === 2600, '分批词数守恒', String(out5.reduce((n, s) => n + s.words.length, 0)));
  const t5 = out5.map(s => s.text);
  ok(t5.some(t => t.endsWith('w1199.')) && t5.some(t => t.endsWith('w2399.')) && t5.some(t => t.endsWith('w2599.')),
    '分批标点全部生效（批尾那个句号也被接受）', JSON.stringify(t5.filter(t => /w(1199|2399|2599)\.$/.test(t))));

  /* 端到端（用户报的场景）：ASR 句号决定批边界 → 批尾就是句尾，模型即使"见句号就收"
   * 也不会在半句中间多出句号。1300 词、每 20 词一句（句号 19/39/…/1299），
   * 第 1210 词后放一个 0.75s 的句中长停顿 —— 旧行为会在这里收批，批尾 "w1210" 被强加句号。 */
  {
    const e2eWords = [];
    for (let i = 0; i < 1300; i++) {
      const shift = i > 1210 ? 0.7 : 0;
      const start = i * 0.3 + shift;
      e2eWords.push({ word: i % 20 === 19 ? 'q' + i + '.' : 'q' + i, start, end: start + 0.25 });
    }
    const e2eSegs = [{ start: 0, end: 500, text: '', words: e2eWords }];
    const plan = R.planBatches(R.flattenWords(e2eSegs));
    ok(plan.length === 7 && plan[0][1] === 200 && plan.every(([, hi]) => hi % 20 === 0)
      && !plan.some(([, hi]) => hi === 1211),
      '端到端切批全部落在 ASR 句号上（旧行为会在句中停顿 1210 收批）', JSON.stringify(plan));
    /* 模拟"批尾必收句读"的模型：给句号的位置 = 每 20 词一句的句末 + 本批最后一个词。
     * 新批方案下两者重合（批尾=句尾），半句中间不会多出句号。 */
    const tailChat = async (messages) => {
      const nums = messages[1].content.split('\n').map(l => parseInt(l, 10)).filter(Number.isFinite);
      const ends = new Set(nums.filter(k => k % 20 === 19));
      ends.add(nums[nums.length - 1]);
      return '[' + [...ends].sort((a, b) => a - b).map(k => `[${k}, "."]`).join(',') + ']';
    };
    const e2eOut = await R.resegWithLLM(tailChat, e2eSegs, () => {});
    ok(e2eOut.length === 65, '65 句各成一条字幕（20 词/句）', String(e2eOut.length));
    ok(e2eOut.reduce((n, s) => n + s.words.length, 0) === 1300, '端到端词数守恒');
    const midCue = e2eOut.find(s => /q1200 /.test(s.text));
    ok(!!midCue && midCue.text.startsWith('q1200') && midCue.text.endsWith('q1219.'),
      '句中长停顿后的那一整句仍是完整一条（q1200…q1219.）', midCue && midCue.text);
    ok(e2eOut.every(s => !/q1210\./.test(s.text)),
      '半句中间（w1210 批尾）不再多出句号', JSON.stringify(e2eOut.filter(s => /q1210\./.test(s.text))));
  }

  /* Context 上下文流: 非末批 user 消息带下一批开头几词与只读规则；模型把 Context 回显也不废批 */
  {
    const ctxWords = Array.from({ length: 1300 }, (_, i) => w('k' + i, i * 0.2, i * 0.2 + 0.15));
    const ctxSegs = [{ start: 0, end: 260, text: '', words: ctxWords }];
    const seen = [];
    const ctxChat = async (messages) => {
      seen.push({ sys: messages[0].content, user: messages[1].content });
      const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10)).filter(Number.isFinite);
      return `[[${nums[nums.length - 1]}, "."]]`;
    };
    await R.resegWithLLM(ctxChat, ctxSegs, () => {});
    ok(seen.length === 2, '1300 词无标点 → 2 批', String(seen.length));
    ok(seen[0].user.includes('\n---\nContext') && /:\nk1200 k1201/.test(seen[0].user),
      '非末批附下一批开头几词 Context', seen[0].user.slice(-120));
    ok(seen[0].user.split('Context —')[1].trim().split('\n').at(-1).split(' ').length === 12,
      'Context 取下一批开头 12 词');
    ok(/Context/.test(seen[0].sys), '系统提示说明 Context 只读用法');
    ok(!seen[1].user.includes('Context'), '末批不带 Context');
    /* 模型把 Context 块（连标题）原样回显在回复末尾 → 列表已对齐，多余词应被忽略而不是判失败 */
    const echoCtxChat = async (messages) => {
      const content = messages[1].content;
      const sep = content.indexOf('\n---\n');
      const listPart = sep >= 0 ? content.slice(0, sep) : content;
      const words = listPart.split('\n').map(l => l.replace(/^\d+\s+/, ''));
      return words.join(' ') + '.' + (sep >= 0 ? ' ' + content.slice(sep + 5) : '');
    };
    const echoOut = await R.resegWithLLM(echoCtxChat, ctxSegs, () => {});
    ok(echoOut.reduce((n, s) => n + s.words.length, 0) === 1300
      && echoOut.some(s => s.words.some(x => x.word === 'k1199.')),
      'Context 回显杂音被忽略，分句照常成功', JSON.stringify(echoOut.map(s => s.words.length)));
  }

  /* 英文词+数字粘连：所有模型共用语义分句入口，修复带词级时间的 got24 */
  {
    const fused = [{ start: 0, end: 2.5, text: 'I just got24 iron bro', words: [
      w('I', 0, 0.2), w('just', 0.2, 0.6), w('got24', 0.6, 1.4), w('iron', 1.4, 2.0), w('bro', 2.0, 2.5),
    ] }];
    let called = 0;
    const fixed = await R.resegWithLLM(async () => { called++; return '[]'; }, fused, () => {});
    ok(called === 0 && fixed[0].text === 'I just got 24 iron bro', 'resegWithLLM 短稿也修复 got24', fixed[0].text);
    ok(fixed[0].words.length === 6 && fixed[0].words[2].word === 'got' && fixed[0].words[3].word === '24',
      '融合词拆成两个词并保留逐词时间', JSON.stringify(fixed[0].words));
    ok(fixed[0].words[2].end === fixed[0].words[3].start, '拆分后的相邻时间边界连续');
  }
  {
    const raw = 'I just got24 iron bro and ran away fast';
    const sourceWords = raw.split(' ').map((word, i) => w(word, i * 0.3, i * 0.3 + 0.25));
    let prompt = '';
    const fixed = await R.resegWithLLM(async (messages) => {
      prompt = messages[1].content;
      return '[[9, "."]]';
    }, [{ start: 0, end: 3, text: raw, words: sourceWords }], () => {});
    ok(/\n2 got\n3 24\n/.test('\n' + prompt + '\n'), '长稿送入共享语义分句前已拆开数字词', prompt.slice(0, 100));
    ok(fixed[0].text === 'I just got 24 iron bro and ran away fast.', '长稿分句结果保留拆分词', fixed[0].text);
  }
  {
    const textOnly = [{ start: 0, end: 2, text: 'I just got24 iron bro', words: [] }];
    const fixed = await R.resegWithLLM(async () => { throw new Error('不应调用 LLM'); }, textOnly, () => {});
    ok(fixed[0].text === 'I just got 24 iron bro' && fixed[0].words.length === 0,
      '无词级时间的模型仅修正文案，不伪造词级时间', JSON.stringify(fixed[0]));
  }
  ok(!R.fusedEnglishNumberParts('mp3') && !R.fusedEnglishNumberParts('gpt4')
    && !R.fusedEnglishNumberParts('covid19') && !R.fusedEnglishNumberParts('H264')
    && !R.fusedEnglishNumberParts('iphone15') && !R.fusedEnglishNumberParts('gpt35')
    && !R.fusedEnglishNumberParts('rtx4090') && !R.fusedEnglishNumberParts('win64'),
    '单数字缩写/常见型号不拆');
  ok(R.fusedEnglishNumberParts('got24,').word === 'got'
    && R.fusedEnglishNumberParts('got24,').number === '24,', '末尾标点留在数字 token 上');
  const packed = [{ start: 1, end: 4, text: 'at26,000 views.24 subscribers', words: [
    w('at26,000', 1, 2), w('views.24', 2, 3), w('subscribers', 3, 4),
  ] }];
  const unpacked = R.repairFusedEnglishNumbers(packed)[0];
  ok(unpacked.text === 'at 26,000 views. 24 subscribers', '识别词里的千分位数字保持完整，断开的词有自己的切片');
  ok(unpacked.words.length === 5 && unpacked.words[0].end === unpacked.words[1].start
    && unpacked.words[2].end === unpacked.words[3].start, '拆开的相邻词共享边界');

  /* 词太少 → 不调 LLM 原样返回 */
  let called = 0;
  const tiny = [{ start: 0, end: 1, text: 'hi there', words: [w('hi', 0, 0.5), w('there', 0.5, 1)] }];
  const out6 = await R.resegWithLLM(async () => { called++; return '[]'; }, tiny, () => {});
  ok(called === 0 && out6 === tiny, 'resegWithLLM 词太少跳过');

  /* 云端 / multitalker 形状的输入（含 words: [] 的段）走完整条流程, 文本一个字都不能少 */
  const mixedSegs = [
    { start: 0, end: 3, text: 'okay ken take us to the second floor please', words: [
      w('okay', 0, 0.3), w('ken', 0.3, 0.6), w('take', 0.6, 0.9), w('us', 0.9, 1.2), w('to', 1.2, 1.5),
      w('the', 1.5, 1.8), w('second', 1.8, 2.1), w('floor', 2.1, 2.4), w('please', 2.4, 2.7)] },
    { start: 3.0, end: 4.0, text: 'no word timing here', words: [] },
  ];
  const echoChat = async (messages) => {
    const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
    return '[[' + nums[nums.length - 1] + ', "."]]';
  };
  const out7 = await R.resegWithLLM(echoChat, mixedSegs, () => {});
  const txt7 = out7.map(s => s.text).join(' ');
  ok(/okay ken/.test(txt7) && /no word timing here/.test(txt7),
    '无词级时间段的文本在整条语义分句流水线里活下来', txt7);
  ok(out7.reduce((n, s) => n + s.words.length, 0) === 10,
    '补出来的"整句词"也进词表（9 词 + 1 句）', String(out7.reduce((n, s) => n + s.words.length, 0)));

  /* 201 词后遇到停顿，构造先成功、后失败的两个批次。 */
  const ckWords = [];
  for (let i = 0; i < 201; i++) ckWords.push(w('a' + i, i * 0.2, i * 0.2 + 0.15));
  for (let i = 0; i < 3; i++) { const s = 201 * 0.2 + 1.0 + i * 0.2; ckWords.push(w('b' + i, s, s + 0.15)); }
  const ckSegs = [{ start: 0, end: 50, text: '', words: ckWords }];
  ok(R.planBatches(R.flattenWords(ckSegs)).length === 2, '构造出 2 批（201 + 3）');

  /* 任何批次失败都会中止分句，重试只重跑尚未完成的批次。 */
  {
    let checkpoint;
    const logs = [];
    const options = {
      loadCheckpoint: () => checkpoint,
      saveCheckpoint(index, pairs, meta) {
        checkpoint ??= { ...meta, batches: {} };
        checkpoint.batches[index] = pairs;
      },
      onLog: line => logs.push(line),
    };
    const flakyChat = async (messages) => {
      const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
      if (nums[0] >= 201) throw Object.assign(new Error('HTTP 429: inference exceeds tpm/rpm limit'), { kind: 'rate', retryAfter: 0.001 });
      return '[[' + nums[nums.length - 1] + ', "."]]';
    };
    const before = JSON.stringify(ckSegs);
    await assert.rejects(R.resegWithLLM(flakyChat, ckSegs, null, options), /语义分句失败.*2\/2.*HTTP 429/);
    assert.equal(JSON.stringify(ckSegs), before, 'the original recognition input is preserved');
    assert.deepEqual(Object.keys(checkpoint.batches), ['0']);
    assert.ok(logs.some(line => /语义分句失败.*HTTP 429/.test(line)));
    assert.ok(logs.every(line => !/兜底/.test(line)));
    const out = await R.resegWithLLM(async messages => {
      assert.match(messages[1].content, /^201 /, 'retry begins at the failed batch');
      return '[[203, "."]]';
    }, ckSegs, null, options);
    assert.equal(out.reduce((n, s) => n + s.words.length, 0), 204);
    ok(true, 'HTTP 429 表明失败批次，已完成批次可续跑');
    checkpoint.batches[1] = [];
    let outside = 0;
    await assert.rejects(R.resegWithLLM(async () => {
      outside++;
      return '[[0, "."]]';
    }, ckSegs, null, { ...options, saveCheckpoint: () => assert.fail('跨批标点不可落盘') }), /语义分句失败.*2\/2/);
    assert.equal(outside, 4);
  }

  {
    const words = Array.from({ length: 60 }, (_, i) => w('word', i * 0.2, i * 0.2 + 0.1));
    const segments = [{ start: 0, end: 12, text: '', words }];
    let calls = 0;
    const chat = async messages => {
      const rows = messages[1].content.split('\n---\n')[0].split('\n');
      calls++;
      if (rows.length > 30) throw Object.assign(new Error('truncated'), { kind: 'truncated' });
      if (rows[0].startsWith('30 ')) {
        throw Object.assign(new Error('HTTP 429'), { kind: 'rate', retryAfter: 0.001 });
      }
      return '[[29, "."]]';
    };
    await assert.rejects(R.resegWithLLM(chat, segments, null, {
      loadCheckpoint: () => ({ words: words.length, sig: R.wordsSig(words), batches: { 0: [] } }),
      saveCheckpoint: () => assert.fail('a half-successful batch must not be checkpointed'),
    }), /语义分句失败.*HTTP 429/);
    // 限流不占用三次内容重试：整批拆 2 次 + 首批成功 1 次 + 限流 1 次首发和 30 轮等待。
    assert.equal(calls, 33, 'legacy checkpoints are ignored and an exhausted rate limit is not split again');
  }

  /* 密度异常 → 抢救：只保留句末标点（逗号全丢）往往就合格了 */
  {
    const st = {};
    const denseSegs = [{ start: 0, end: 12, text: '', words: Array.from({ length: 40 }, (_, i) => w('d' + i, i * 0.3, i * 0.3 + 0.25)) }];
    const denseChat = async (messages) => {
      const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
      return JSON.stringify(nums.map((k, i) => [k, i % 5 === 0 ? '.' : ',']));    // 每词都带标点 → 密度 1.0
    };
    const out = await R.resegWithLLM(denseChat, denseSegs, () => {}, { stats: st });
    ok(st.salvaged.length === 1, '密度异常 → 从模型回复保留可用的句末标点', JSON.stringify(st.salvaged));
    ok(out.reduce((n, s) => n + s.words.length, 0) === 40, '抢救后词数守恒');
    ok(out.every(s => !/,$/.test(s.text)), '抢救后只剩句末标点（没有逗号结尾的行）', JSON.stringify(out.map(s => s.text).slice(0, 3)));
  }

  /* 所有批次都没成 → 抛错（模型不可用，别静默退回引擎断句） */
  {
    let msg = '';
    const bad = [{ start: 0, end: 12, text: '', words: Array.from({ length: 20 }, (_, i) => w('x' + i, i * 0.3, i * 0.3 + 0.25)) }];
    try {
      await R.resegWithLLM(async () => { throw Object.assign(new Error('模型不可用'), { kind: 'http' }); }, bad, () => {}, { stats: {} });
    } catch (e) { msg = String(e.message || e); }
    ok(/语义分句失败.*1\/1.*模型不可用/.test(msg), '分句失败 → 抛错并说清原因', msg.slice(0, 90));
  }

  /* 断点续跑：第一批跑完把每批落盘 → 再跑一次不再调模型，直接用落盘的批次 */
  {
    const store = { data: null };
    const withCk = (stats) => ({
      stats,
      loadCheckpoint: () => store.data,
      saveCheckpoint: (idx, pairs, meta) => {
        if (!store.data || store.data.sig !== meta.sig) store.data = { model: meta.model, words: meta.words, sig: meta.sig, batches: {} };
        store.data.batches[idx] = pairs;
      },
    });
    const goodChat = async (messages) => {
      const nums = messages[1].content.split('\n---\n')[0].split('\n').map(l => parseInt(l, 10));
      return '[[' + nums[nums.length - 1] + ', "."]]';
    };
    await R.resegWithLLM(goodChat, ckSegs, () => {}, withCk({}));
    ok(Object.keys(store.data.batches).length === 2, '每批成功就落盘（2 批）', JSON.stringify(Object.keys(store.data.batches)));

    let calls = 0;
    const st2 = {};
    const out = await R.resegWithLLM(async () => { calls++; return '[]'; }, ckSegs, () => {}, withCk(st2));
    ok(calls === 0 && st2.fromCheckpoint === 2, '断点续跑：重试不再调模型，直接用已落盘的批次',
      JSON.stringify([calls, st2.fromCheckpoint]));
    ok(out.reduce((n, s) => n + s.words.length, 0) === 204, '续跑结果词数守恒');
  }

  {
    const expected = ['Wait,', 'Go now.', 'Really?', 'Yes!', 'Stop;', 'please:', 'Thanks.'];
    const words = 'Wait Go now Really Yes Stop please Thanks'.split(' ').map((word, i) => w(word, i * 0.2, i * 0.2 + 0.18));
    const segs = [{ start: 0, end: 1.6, text: words.map(x => x.word).join(' '), words }];
    const chat = async () => 'Wait,Go now. Really? Yes! Stop; please: Thanks…';
    const result = await R.resegWithLLM(chat, segs, null, { extreme: true });
    ok(JSON.stringify(result.map(s => s.text)) === JSON.stringify(expected),
      '极端断句保留所有分隔符产生的短字幕，包括未加空格的逗号', JSON.stringify(result.map(s => s.text)));
    ok(JSON.stringify(result.flatMap(s => s.words.map(x => [x.start,x.end]))) ===
      JSON.stringify(words.map(x => [Number(x.start.toFixed(3)),Number(x.end.toFixed(3))])), '沿用原逐词时间');
    const shortWords = [w('Wait,', 0, 0.2), w('go!', 0.3, 0.5)];
    const short = await R.resegWithLLM(() => { throw Error('short ASR should not call LLM'); },
      [{start:0,end:0.5,text:'Wait, go!',words:shortWords}], null, {extreme:true});
    ok(short.length === 2 && short[0].text === 'Wait,', '短稿保留识别已有的标点边界');
    const textOnly = await R.resegWithLLM(chat, segs.map(s => ({...s, words:[]})), null, {extreme:true});
    ok(JSON.stringify(textOnly.map(s => s.text)) === JSON.stringify(expected) && textOnly.every(s => s.words.length === 0),
      '块级转录按模型分句并保持无逐词时间', JSON.stringify(textOnly));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
