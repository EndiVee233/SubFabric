/* Verify resegWithLLM skips content_filter batches without aborting remaining batches.
 * Run: node tests/reseg-content-filter-test.mjs */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const reseg = require('../editor/reseg.js');
const { LlmError } = require('../editor/llm-text.js');

const segs = [];
for (let b = 0; b < 3; b++) {
  const words = [];
  for (let i = 0; i < 200; i++) {
    const t = b * 100 + i * 0.4;
    words.push({ word: `w${b}_${i}`, start: t, end: t + 0.35 });
  }
  segs.push({
    start: words[0].start,
    end: words.at(-1).end,
    text: words.map(w => w.word).join(' '),
    words,
  });
}

let calls = 0;
const saved = [];
const logs = [];
const stats = {};

const out = await reseg.resegWithLLM(
  async (messages) => {
    calls++;
    if (calls === 2) {
      throw new LlmError('HTTP 400：服务商内容审核拒绝了本次输入或输出', 'content_filter', { status: 400 });
    }
    const userMsg = String(messages.at(-1)?.content || '');
    const mainPart = userMsg.split(/Context|后文/)[0];
    const matched = mainPart.match(/w\d+_\d+/g) || [];
    return matched.map((w, i) => ((i + 1) % 10 === 0 ? `${w}.` : w)).join(' ');
  },
  segs,
  () => {},
  {
    stats,
    onLog: (m) => logs.push(m),
    saveCheckpoint: (idx, pairs) => saved.push({ idx, pairs }),
  },
);

assert.ok(Array.isArray(out) && out.length > 0, 'should produce segments even when a batch is content-filtered');
assert.ok(calls >= 3, `expected all batches attempted, got ${calls}`);
assert.ok(Array.isArray(stats.contentFiltered) && stats.contentFiltered.length >= 1, 'should record skipped content_filter batch');
assert.ok(logs.some(l => l.includes('内容审核拒绝') && l.includes('跳过')), 'should log skipped batch clearly');
assert.ok(!saved.some(s => s.idx === stats.contentFiltered[0].batch), 'must not persist fake checkpoint for filtered batch');

console.log(`reseg-content-filter-test: ok (calls=${calls}, filtered=${stats.contentFiltered.length}, segments=${out.length})`);
