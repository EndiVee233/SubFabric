import assert from 'node:assert/strict';
import { createDraftChunkPipeline, runChunks } from '../editor/asr-chunks.js';
import { resegWithLLM } from '../editor/reseg.js';

function cue(text, start, step = 0.1) {
  const words = text.split(' ').map((word, i) => ({
    word, start: start + i * step, end: start + (i + 1) * step,
  }));
  return { text, start, end: words.at(-1).end, words };
}

const finished = 'The group stopped here after leaving the base';
const beginning = Array(8).fill('They were walking towards the gate').join(' ');
const ending = 'when a few more people arrived from the north';
const final = 'The group continued travelling on the following day';
const prompts = [
  finished + '. ' + beginning,
  beginning + ' ' + ending + '.',
  beginning + ' ' + ending + '. ' + final + '.',
];
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const events = [];
const translating = deferred();
const releaseTranslation = deferred();
const records = [];
const pipeline = createDraftChunkPipeline({
  onPhase(index, phase) { events.push(phase + index); },
  async reseg(input, index, keepTail) {
    let carry = [];
    const onCarry = keepTail ? value => { carry = value; } : undefined;
    const segments = await resegWithLLM(async () => prompts[index], input, null, { onCarry });
    records.push({ input, carry });
    return { segments, carry };
  },
  async translate(prefix, rows, index) {
    assert.ok(prefix.every(row => row.zh));
    if (!index) {
      assert.equal(rows.map(row => row.text).join(' '), finished + '.');
      translating.resolve();
      await releaseTranslation.promise;
    }
    for (const row of rows) row.zh = '译文';
  },
});
const asr = runChunks({
  chunks: [{ start: 0, end: 1500 }, { start: 1500, end: 3000 }, { start: 3000, end: 3400 }],
  onPart: pipeline.enqueue,
  async runOne(_part, index) {
    if (index === 1) await translating.promise;
    events.push('asr' + index);
    const local = [
      [cue(finished, 1494.4), cue(beginning, 1495.2)],
      [cue(ending, 0)],
      [cue(final, 0)],
    ];
    return { segments: local[index] };
  },
});
await asr;
assert.deepEqual(events, ['asr0', 'reseg0', 'translate0', 'asr1', 'asr2']);
releaseTranslation.resolve();
const result = await pipeline.finish();
assert.deepEqual(events, [
  'asr0', 'reseg0', 'translate0', 'asr1', 'asr2', 'done0', 'reseg1', 'done1', 'reseg2', 'translate2', 'done2',
]);
assert.equal(records[0].carry[0].words.length, 48, 'long sentence remains intact across the large-chunk boundary');
assert.equal(records[1].input[0].text, beginning);
assert.equal(records[1].input[1].start, 1500);
assert.equal(records[2].input[0].text, beginning + ' ' + ending + '.');
assert.equal(result.map(row => row.text).join(' '), finished + '. ' + beginning + ' ' + ending + '. ' + final + '.');
assert.ok(result.every(row => row.zh));
assert.equal(result.at(-1).words[0].start, 3000);
assert.ok(result.every((row, index) => !index || row.start >= result[index - 1].end));

const simpleReseg = rows => Promise.resolve({ segments: rows, carry: [] });
const duplicate = cue('Keep the recognized words exactly where they belong', 1);
const dedup = createDraftChunkPipeline({ reseg: simpleReseg, translate: async () => {} });
dedup.enqueue({ offset: 0, segments: [duplicate] }, 0, 3);
dedup.enqueue({ offset: 1, segments: [cue(duplicate.text, 0), cue('two', 2)] }, 1, 3);
dedup.enqueue({ offset: 3, segments: [] }, 2, 3);
assert.deepEqual((await dedup.finish()).map(row => row.text), [duplicate.text, 'two']);

let shortTail;
const shortRows = await resegWithLLM(async () => assert.fail('short input should not call cloud'), [
  cue('Okay.', 0), cue('We could', 0.2), cue('start now', 0.4),
], null, { onCarry: tail => { shortTail = tail; } });
assert.deepEqual(shortRows.map(row => row.text), ['Okay.']);
assert.deepEqual(shortTail.map(row => row.text), ['We could', 'start now']);

let flushed = false;
const emptyFinal = createDraftChunkPipeline({
  async reseg(rows, _i, keepTail) {
    return keepTail ? { segments: [], carry: rows } : { segments: rows, carry: [] };
  },
  async translate() { flushed = true; },
});
emptyFinal.enqueue({ segments: [duplicate] }, 0, 3);
emptyFinal.enqueue({ segments: [] }, 1, 3);
emptyFinal.enqueue({ segments: [] }, 2, 3);
assert.deepEqual((await emptyFinal.finish()).map(row => row.text), [duplicate.text]);
assert.ok(flushed);

const failed = createDraftChunkPipeline({
  async reseg() { throw new Error('Cloud unavailable'); },
  async translate() { assert.fail('translation after failure'); },
});
failed.enqueue({ segments: [duplicate] }, 0, 2);
failed.enqueue({ segments: [duplicate] }, 1, 2);
await assert.rejects(failed.finish(), /Cloud unavailable/);

const cancel = new AbortController();
const cancelled = createDraftChunkPipeline({
  signal: cancel.signal,
  async reseg() { cancel.abort(); return simpleReseg([duplicate]); },
  async translate() { assert.fail('translation after cancellation'); },
});
cancelled.enqueue({ segments: [duplicate] }, 0, 1);
await assert.rejects(cancelled.finish(), { name: 'AbortError' });

// Verify resegWithLLM emits onPlan and batch info in onProgress.
let planned = null;
const batchInfos = [];
await resegWithLLM(
  async () => 'Okay. Keep the recognized words right there and keep going now.',
  [cue('Okay keep the recognized words right there and keep going now', 0)],
  (_frac, _msg, info) => { batchInfos.push(info); },
  { onPlan: (info) => { planned = info; } },
);
assert.ok(planned && planned.words > 0 && planned.batches >= 1);
assert.equal(batchInfos.length, planned.batches);
assert.equal(batchInfos[0].batch, 1);
assert.equal(batchInfos[0].total, planned.batches);

// Verify server.js forwards (part, index, total) to post.enqueue (no NaN chunk index)
// and project.js handles batch sub-labels, ETA suppression, and log scroll respect.
const fs = await import('node:fs');
const serverSrc = fs.readFileSync(new URL('../editor/server.js', import.meta.url), 'utf8');
assert.equal((serverSrc.match(/post\.enqueue\(part, index, total\);/g) || []).length, 2);
assert.doesNotMatch(serverSrc, /post\.enqueue\(part\);/);
assert.match(serverSrc, /分句批次增加到/);
assert.match(serverSrc, /已完成 ' \+ done \+ '\/' \+ total \+ ' 片，准备第 ' \+ \(done \+ 1\)/);
const projectSrc = fs.readFileSync(new URL('../editor/js/project.js', import.meta.url), 'utf8');
assert.match(projectSrc, /等待分片分句和翻译\|\(\?:分句\|翻译\)第/);
assert.match(projectSrc, /const nearBottom = logEl\.scrollHeight - logEl\.scrollTop - logEl\.clientHeight < 48;/);

console.log('draft-chunk-pipeline-test: overlap, FIFO, long carry, dedup, final flush, failure, cancel, plan/progress & NaN guard');
