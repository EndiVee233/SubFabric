/* 分句不再因词表里的碎片 token 整批失败：node tests/reseg-join-test.mjs
 *
 * 实测事故：4 小时稿子卡在第 35 批，报「未返回本批可用的标点」。模型其实正常返回了
 * 1028 字的标点文本（HTTP 200 / finish_reason=stop），只有一格对不上 ——
 * ASR 把「100 %」切成了两个词，模型只会写成「100%」。200 多个词里 202 个都对，
 * 也整批判废；同一批每次重试都拿到同样的连写，于是永远过不去。
 * 同一份稿子里还有 1,000 / Elytra-ing / y'all 这类同族碎片，外加复读、漏词两种模型行为。
 *
 * 这里锁死修复后的口径：
 *   ① 连写只在**两半都逐字对上相邻源词**时才拆（不能放宽成"什么都能收"）；
 *   ② 复读 / 漏词只有最后一次重试才给 2 格额度，且漏掉的词仍留在字幕文字里；
 *   ③ 真的改写过的词照旧判失败，错误信息带上第一格失配。
 */
'use strict';
import { createRequire } from 'module';
const require_ = createRequire(import.meta.url);
const R = require_('../editor/reseg.js');

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra ? ' :: ' + extra : '')); }
};

const wordsOf = list => list.map((word, i) => ({ word, start: i * 0.5, end: i * 0.5 + 0.4 }));
const segsOf = list => [{ start: 0, end: list.length * 0.5, text: list.join(' '), words: wordsOf(list) }];
const parse = (list, reply, opts) => R.parsePunctCore(reply, wordsOf(list), 0, list.length, R.SENT_PUNCT, opts);
const textOf = segs => segs.map(s => s.text).join(' ');

/* ── ① 连写还原：碎片 token 被模型粘到前一个词上 ── */
const joinCases = [
  { list: ['Are', 'you', '100', '%', 'sure'], reply: 'Are you 100% sure.', name: '100% ← 100 + %' },
  { list: ['There', 'are', '1', '000', 'people'], reply: 'There are 1,000 people.', name: '1,000 ← 1 + 000' },
  { list: ['an', 'Elytra', 'ing', 'flight'], reply: 'an Elytra-ing flight.', name: 'Elytra-ing ← Elytra + ing' },
  { list: ['y', 'all', 'know'], reply: "y'all know.", name: "y'all ← y + all" },
];
for (const { list, reply, name } of joinCases) {
  const r = parse(list, reply);
  ok(r.pairs && r.pairs.length, '连写能解析: ' + name, JSON.stringify(r));
  ok(r.repairs.some(x => x.startsWith('连写')), '连写记进 repairs: ' + name, JSON.stringify(r.repairs));
}

/* ── ①b 术语表把融合词改写成多词词条 → flattenWords 拆成两个词 ── */
{
  const segs = [{ start: 0, end: 3, text: "x", words: [
    { word: "earlier", start: 0, end: 0.5 },
    { word: "Jumper Who", start: 1.0, end: 1.7 },   // 词条原文含空格
    { word: "Um", start: 2, end: 2.5 },
  ] }];
  const fw = R.flattenWords(segs, false);
  ok(fw.length === 4 && fw[1].word === "Jumper" && fw[2].word === "Who",
    "含空格的词条拆成两个词", JSON.stringify(fw.map(x => x.word)));
  ok(Math.abs(fw[1].start - 1) < 1e-9 && Math.abs(fw[2].end - 1.7) < 1e-9
    && Math.abs(fw[1].end - fw[2].start) < 1e-9, "时间按比例切开且首尾不变", JSON.stringify(fw));
  /* 模型把词条粘回一个词、或写成两个词，两种都要收 */
  const one = R.parsePunctCore("earlier Jumperwho. Um", fw, 0, fw.length, R.SENT_PUNCT);
  const two = R.parsePunctCore("earlier Jumper Who. Um", fw, 0, fw.length, R.SENT_PUNCT);
  ok(one.pairs && two.pairs, "词条融写/分写都能解析", JSON.stringify([one.pairs, two.pairs]));
}

/* 反例：真的改写过的词不能靠"拆"混过去 */
const rewritten = parse(['100', '%'], '200%.');
ok(rewritten.pairs === null, '改写过的词仍然判失败（200% 不能拆成 100 + %）', JSON.stringify(rewritten));
ok(rewritten.mismatch && rewritten.mismatch.index === 0 && rewritten.mismatch.token === '200%.',
  '失败时带上第一格失配的位置与 token', JSON.stringify(rewritten.mismatch));

/* 没有下一格可对时不能乱拆 */
ok(parse(['100'], '100%').pairs === null, '末尾没有下一格源词时不拆');

/* ── ② 复读 / 漏词：不给额度必须失败，给了额度才收 ── */
const dupList = ['I', 'got', 'one', 'I', 'got', 'one', 'I', 'got', 'I', 'got', 'the', 'rest'];
const dupReply = 'I got one, I got one, I got one, I got the rest.';
ok(parse(dupList, dupReply).pairs === null, '复读在没有额度时判失败');
const dupSoft = parse(dupList, dupReply, { skip: 2, repeat: 2 });
ok(dupSoft.pairs && dupSoft.pairs.length, '复读在额度内能走下去', JSON.stringify(dupSoft));
ok(dupSoft.repairs.some(x => x.startsWith('复读')), '复读记进 repairs', JSON.stringify(dupSoft.repairs));

const dropList = ['Locked', 'What', 'is', 'this'];
const dropReply = 'What is this.';
ok(parse(dropList, dropReply).pairs === null, '漏词在没有额度时判失败');
const dropSoft = parse(dropList, dropReply, { skip: 2, repeat: 2 });
ok(dropSoft.pairs && dropSoft.pairs.length, '漏词在额度内能走下去', JSON.stringify(dropSoft));
ok(dropSoft.repairs.some(x => x.includes('Locked')), '漏掉的词单独记一笔', JSON.stringify(dropSoft.repairs));

/* ── ③ 端到端：resegWithLLM 不再因为一格连写把整批丢掉 ── */
async function run(list, reply, onLog) {
  let calls = 0;
  const segs = await R.resegWithLLM(async () => { calls++; return reply; }, segsOf(list), null,
    { extreme: false, model: 'test', onLog });
  return { segs, calls };
}

{
  const list = ['Are', 'you', '100', '%', 'sure', 'about', 'that', 'Bro'];
  const logs = [];
  const { segs, calls } = await run(list, 'Are you 100% sure about that Bro.', m => logs.push(m));
  ok(segs.length === 1, '连写批次一次成功（不再重试到判死）', JSON.stringify(segs));
  ok(calls === 1, '连写不需要重试，只发一次请求', String(calls));
  ok(textOf(segs).includes('100 %'), '两个字都还在字幕文字里', textOf(segs));
  ok(logs.some(x => x.includes('已按原词对齐')), '日志记下这次连写还原', JSON.stringify(logs));
}

{
  const logs = [];
  const { segs, calls } = await run(dupList, dupReply, m => logs.push(m));
  ok(segs.length > 0 && calls === 3, '复读批次在第 3 次（最后一次）容错通过', `calls=${calls} segs=${segs.length}`);
  ok(logs.some(x => x.includes('复读')), '日志写明是复读', JSON.stringify(logs));
}

{
  const logs = [];
  const { segs, calls } = await run(['Locked', 'What', 'is', 'this', 'Oh', 'get', 'past', 'it'],
    'What is this. Oh, get past it.', m => logs.push(m));
  ok(segs.length > 0 && calls === 3, '漏词批次在第 3 次容错通过', `calls=${calls}`);
  ok(textOf(segs).includes('Locked'), '漏掉的词仍留在字幕文字里（只是没有标点）', textOf(segs));
  ok(logs.some(x => x.includes('漏词')), '日志写明是漏词', JSON.stringify(logs));
}

{
  let calls = 0;
  let error = null;
  try {
    await R.resegWithLLM(async () => { calls++; return 'Totally different words here.'; },
      segsOf(['Locked', 'What', 'is', 'this', 'Oh', 'get', 'past', 'it']), null, { extreme: false, model: 'test' });
  } catch (e) { error = e; }
  ok(!!error, '整体改写的回复仍然失败');
  ok(calls === 4, '失败前发满 1 次首试 + 3 次重试', String(calls));
  ok(error && /第 0 词应为「Locked」/.test(error.message), '错误信息带上第一格失配：' + (error && error.message));
}

/* 极端断句模式沿用同一套还原 */
{
  const r = parse(['Wait', 'go', 'now'], 'Wait,go! now.', { extreme: true });
  ok(r.pairs && r.pairs.length, '极端模式仍能还原 "Wait,go!"');
}

console.log(`\nreseg-join: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
