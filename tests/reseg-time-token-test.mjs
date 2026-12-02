/* 时间词不能被当成行号剥掉：node tests/reseg-time-token-test.mjs
 * 实测事故：词表里有 "2:30" / "10:40"，模型正确复述成 "2:30,"，
 * 但"容忍模型回显行号"的前缀剥离把 "2:" 当编号剥成 "30"，整批判为
 * 「未返回本批可用的标点」。同一批次每次都失败，换模型重试也一样。 */
'use strict';
import { createRequire } from 'module';
import assert from 'node:assert/strict';
const require_ = createRequire(import.meta.url);
const R = require_('../editor/reseg.js');

const segsOf = (list) => [{
  start: 0, end: list.length * 0.3, text: list.join(' '),
  words: list.map((word, i) => ({ word, start: i * 0.3, end: i * 0.3 + 0.25 })),
}];

// 原词复述，每 4 词补一个句号
const echo = (list, numbered) => list
  .map((word, i) => (numbered ? i + '. ' : '') + word + (i % 4 === 3 ? '.' : ''))
  .join(' ');

async function run(list, reply, extreme = false) {
  return R.resegWithLLM(async () => reply, segsOf(list), null, { extreme, model: 'test' });
}

const clock = ['I', 'thought', 'it', 'was', '2:30', 'so', 'I', 'got', 'food', 'right', 'and', 'it', 'was', 'good'];
for (const extreme of [false, true]) {
  const out = await run(clock, echo(clock), extreme);
  assert.ok(Array.isArray(out) && out.length, `extreme=${extreme} 含 2:30 的批次必须分句成功`);
  const text = out.map(s => s.text).join(' ');
  assert.ok(text.includes('2:30'), `extreme=${extreme} 时间词原样保留: ${text}`);
}

const clock2 = ['You', 'responded', 'to', 'him', '10:40', 'p.m.', 'on', 'a', 'Discord', 'call', 'last', 'night'];
assert.ok((await run(clock2, echo(clock2), true)).length, '10:40 同样不能被剥成 40');

// 行号回显仍要容忍（这是那条剥离规则本来的用途）
const numbered = await run(clock, echo(clock, true));
assert.ok(numbered.length, '模型回显 "0. I" 这类行号仍要能解析');
assert.ok(numbered.map(s => s.text).join(' ').includes('2:30'), '带行号时时间词也要保留');

// 不能因此放宽成"什么词都收"：真的改写了词仍要失败
await assert.rejects(() => run(clock, echo(clock).replace('2:30', '3:30')),
  /未返回本批可用的标点/, '改写原词仍必须判失败');

console.log('reseg-time-token: 时间词不被当行号剥离、行号回显仍兼容、改写仍失败 —— 通过');