/* Verify opt-in broadcast-style star masking in llm-text.js and reseg.js.
 * Run: node tests/profanity-mask-test.mjs */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const llmText = require('../editor/llm-text.js');
const reseg = require('../editor/reseg.js');

const m1 = llmText.maskProfanityText('get the fuck out of here, shit!');
assert.equal(m1.count, 2);
assert.equal(m1.text, 'get the **** out of here, ****!');
assert.equal(llmText.formatMaskedSummary(m1.maskedWords), 'fuck→****、shit→****');

const m2 = llmText.maskProfanityText('clean minecraft pearl chase');
assert.equal(m2.count, 0);
assert.equal(m2.text, 'clean minecraft pearl chase');
assert.equal(llmText.formatMaskedSummary(m2.maskedWords), '');

const m3 = llmText.maskProfanityText('fuck this shit, fuck it');
assert.equal(m3.count, 3);
assert.equal(llmText.formatMaskedSummary(m3.maskedWords), 'fuck→****×2、shit→****');

const words = [
  { word: 'get', start: 0, end: 0.2 },
  { word: 'the', start: 0.2, end: 0.4 },
  { word: 'fuck', start: 0.4, end: 0.7 },
  { word: 'out', start: 0.7, end: 0.9 },
  { word: 'of', start: 0.9, end: 1.1 },
  { word: 'here', start: 1.1, end: 1.4 },
  { word: 'right', start: 1.4, end: 1.7 },
  { word: 'now', start: 1.7, end: 2.0 },
];
const segs = [{ start: 0, end: 2, text: words.map(w => w.word).join(' '), words }];
const stats = {};
const logs = [];
let sawPromptNote = false;
let sawStars = false;

const out = await reseg.resegWithLLM(
  async (messages) => {
    const sys = String(messages[0]?.content || '');
    const usr = String(messages[1]?.content || '');
    if (sys.includes(llmText.STAR_MASK_RESEG_NOTE)) sawPromptNote = true;
    if (usr.includes('****')) sawStars = true;
    assert.ok(!/fuck/i.test(usr), 'masked prompt must not contain original profanity');
    return 'get the **** out of here right now.';
  },
  segs,
  () => {},
  { censorProfanity: true, stats, onLog: m => logs.push(m) },
);

assert.equal(sawPromptNote, true, 'prompt must instruct LLM to preserve star masking');
assert.equal(sawStars, true, 'reseg prompt must send ****');
assert.equal(stats.maskedCount, 1);
assert.ok(out.map(s => s.text).join(' ').includes('****'), 'output segments keep ****');
assert.ok(!/fuck/i.test(out.map(s => s.text).join(' ')), 'output does not re-inject original word');
assert.ok(logs.some(l => l.includes('已将 1 处词语替换为星号') && l.includes('fuck→****')), 'should log masked count and word list');

console.log('profanity-mask-test: ok');
