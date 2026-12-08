/* 改英文字幕里的**一个词**（词数不变）时，整句的逐词时间必须原样不动。
 * node tests/word-time-preserve-test.mjs
 *
 * 实测事故：把 "builders" 改成 "builder"（其余 4 个词一个字都没动），
 * 旧实现走的是"文本改了 → 按字母数在块内重铺"，于是整句 5 个词的起止全变、
 * 词间真实空档被抹平，卡拉 OK 横扫整体错位。
 */
import assert from 'node:assert/strict';
import { recalcWords } from '../editor/js/karaoke.js';

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra ? ' :: ' + extra : '')); }
};

const sentence = (text, start, end, words) => ({ text, start, end, words });
const w = (word, s, e) => ({ w: word, s, e });

const base = sentence('The best builders best gatherers', 10, 13.5, [
  w('The', 10, 10.2), w('best', 10.25, 10.8), w('builders', 10.9, 11.9),
  w('best', 12.0, 12.4), w('gatherers', 12.5, 13.5),
]);
const times = (words) => words.map(x => [x.s, x.e]);
const before = times(base.words);

/* ① 换一个词（词数不变、句时间不变）→ 每个词的起止原样保留 */
{
  const out = recalcWords(base, 'The best builder best gatherers', 10, 13.5);
  ok(out.length === 5, '词数仍是 5', JSON.stringify(out));
  ok(out[2].w === 'builder', '被改的词换成新文本', out[2].w);
  ok(JSON.stringify(times(out)) === JSON.stringify(before), '五个词的起止全都没动', JSON.stringify(times(out)));
  ok(out[0].s === 10 && out[4].e === 13.5, '句首/句尾时间不变');
}

/* ② 只改标点（词数不变）也算"改文本"，时间同样不动 */
{
  const s2 = sentence('SMP,I plan to nuke it', 3, 6, [
    w('SMP,', 3, 3.4), w('I', 3.4, 3.6), w('plan', 3.7, 4.1),
    w('to', 4.1, 4.3), w('nuke', 4.4, 4.9), w('it', 5.0, 6),
  ]);
  const out = recalcWords(s2, 'SMP.I plan to nuke it', 3, 6);
  ok(out[0].w === 'SMP.' && JSON.stringify(times(out)) === JSON.stringify(times(s2.words)),
    '改标点不动时间', JSON.stringify(times(out)));
}

/* ③ 句时间变了（拖块/拖边缘）→ 仍按原相对位置缩放，不按字母数重铺 */
{
  const out = recalcWords(base, base.text, 10, 16.5);   // 拉长 3 秒，文本没动
  const oldSpan = 3.5, span = 6.5;
  const want = base.words.map(x => [10 + (x.s - 10) / oldSpan * span, 10 + (x.e - 10) / oldSpan * span]);
  ok(JSON.stringify(times(out)) === JSON.stringify(want), '块时间变了按比例缩放', JSON.stringify(times(out)));
}
{
  /* 时间与文本同时改：也走比例缩放（不能把文本改成按字母数重铺） */
  const out = recalcWords(base, 'The best builder best gatherers', 10, 16.5);
  const oldSpan = 3.5, span = 6.5;
  const want = base.words.map(x => [10 + (x.s - 10) / oldSpan * span, 10 + (x.e - 10) / oldSpan * span]);
  ok(JSON.stringify(times(out)) === JSON.stringify(want), '时间+文本同时改也按比例缩放', JSON.stringify(times(out)));
}

/* ④ 词数真的变了 → 才重新分配（仍必须落在句内、单调、末词贴句尾） */
for (const [text, name] of [
  ['The best very good builder best gatherers', '加一个词'],
  ['The best builder best', '少两个词'],
]) {
  const out = recalcWords(base, text, 10, 13.5);
  ok(out.length === text.split(' ').length, name + ' → 词数跟随新文本', String(out.length));
  ok(out[0].s >= 10 && out.at(-1).e <= 13.5 + 1e-9, name + ' → 不越出句范围');
  ok(out.every((x, i) => i === 0 || x.s >= out[i - 1].e - 1e-9), name + ' → 时间单调不重叠');
  ok(Math.abs(out.at(-1).e - 13.5) < 1e-9, name + ' → 末词贴齐句尾');
}

/* ⑤ 边界：空文本、新行（原本没有逐词） */
{
  ok(recalcWords(base, '', 10, 13.5).length === 0, '文本清空 → 没有词');
  const fresh = recalcWords(sentence('', 0, 0, []), 'one two three', 1, 2);
  ok(fresh.length === 3 && fresh[0].s === 1 && fresh.at(-1).e === 2, '新行按字母数铺满', JSON.stringify(fresh));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
