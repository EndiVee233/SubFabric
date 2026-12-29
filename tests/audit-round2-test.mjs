/* Round 2 代码审查修复回归测试：覆盖 ZIP 校验、ASR/词对齐/角色/热词/复核/分块/参数/协作/
 * 存储清理、以及隔离 HTTP 服务端的关键安全与边界修复。
 * Run: node tests/audit-round2-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeZip, readZip } from '../editor/js/zip.js';
import { isolatedServer } from './helpers/isolated-server.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fw = require(path.join(ROOT, 'editor/faster-whisper.js'));
const cast = require(path.join(ROOT, 'editor/cast.js'));
const hotwords = require(path.join(ROOT, 'editor/hotwords.js'));
const align = require(path.join(ROOT, 'editor/align.js'));
const reflect = require(path.join(ROOT, 'editor/reflect.js'));
const regionMerge = require(path.join(ROOT, 'editor/region-merge.js'));
const assGroup = require(path.join(ROOT, 'editor/ass-group.js'));
const speechGap = require(path.join(ROOT, 'editor/speech-gap.js'));
const asrParams = require(path.join(ROOT, 'editor/asr-params.js'));
const danmaku = require(path.join(ROOT, 'editor/danmaku.js'));
const kLine = require(path.join(ROOT, 'editor/k-line.js'));
const capcut = require(path.join(ROOT, 'editor/capcut-asr.js'));
const collab = require(path.join(ROOT, 'editor/collab-session.js'));
const storageScan = require(path.join(ROOT, 'editor/storage-scan.js'));

// 1. editor/js/zip.js: CRC32 mismatch, size mismatch, path traversal rejection
{
  const blob = makeZip([{ name: 'theme.json', text: '{"ok":true}' }]);
  const raw = new Uint8Array(await blob.arrayBuffer());
  assert.ok(readZip(raw).has('theme.json'));

  // Corrupt payload byte → CRC32 mismatch must throw
  const corrupted = new Uint8Array(raw);
  const idx = raw.findIndex((_, i) => raw[i] === 0x7b && raw[i + 1] === 0x22);
  assert.ok(idx > 0);
  corrupted[idx + 2] ^= 0xff;
  assert.throws(() => readZip(corrupted), /校验失败/);

  // Traversal filename in makeZip must throw
  assert.throws(() => makeZip([{ name: '../escape.json', text: '{}' }]), /文件名无效/);
}

// 2. editor/faster-whisper.js: negative word start clamp & monotonic de-overlap
{
  const { segments: segs } = fw.toSegments({
    segments: [
      { start: 0, end: 5.0, text: 'first.', words: [{ word: 'first.', start: -0.2, end: 5.0 }] },
      { start: 2.0, end: 3.0, text: 'inside.', words: [{ word: 'inside.', start: 2.0, end: 3.0 }] },
    ],
  });
  assert.equal(segs.length, 2);
  assert.ok(segs[0].words[0].start >= 0, 'negative word start must clamp to 0');
  assert.ok(segs[1].end >= segs[1].start, 'de-overlap must never produce end < start');
}

// 3. editor/cast.js: non-JSON brace scan, role name sanitization, speaker sampling & aliases
{
  const parsed = cast.parseJsonObject('Note: use {name} format.\nResult: {"speakers": 2, "characters": [{"name": "Alice"}]}');
  assert.equal(parsed?.speakers, 2);

  const norm = cast.normalizeCharacter({ name: 'Bob\r\n{\\c1}[x]', aliases: ['Bobby'] });
  assert.ok(norm && !/[\r\n{}\[\]\\]/.test(norm.name), `role name not sanitized: ${norm?.name}`);

  const samples = cast.sampleBySpeaker([
    { speaker: true, text: 'bad-bool' },
    { speaker: '', text: 'bad-empty' },
    { speaker: -1, text: 'bad-neg' },
    { speaker: 0, start: 0, end: 1, text: 'good line' },
  ]);
  assert.deepEqual(Object.keys(samples), ['SPK1']);

  const mapRes = await cast.mapSpeakers({
    segments: [{ speaker: 0, start: 0, end: 1, text: 'hello' }],
    characters: [{ name: 'Wemmbu', aliases: ['Wem'] }],
    call: async () => '{"SPK1": "Wem"}',
  });
  assert.equal(mapRes.map.SPK1, 'Wem');
  assert.deepEqual(mapRes.unlisted, [], 'alias must be recognized in knownNames');
}

// 4. editor/hotwords.js: dotted word filtering, contiguous CJK mining, accurate edit counts
{
  assert.ok(!hotwords.tokenize('go home.').includes('home.'), 'trailing dot must be stripped in tokenize');
  const pairs = hotwords.mineFromDetail('「去北京」→「去上海」');
  assert.ok(pairs.some(p => p.term === '上海'), `expected merged CJK term 上海, got ${JSON.stringify(pairs)}`);

  const ops = Array.from({ length: 6 }, (_, i) => ({
    action: 'edit', target: `t${i}`, detail: '「去北京」→「去上海」', t: Date.now() - i * 1000,
  }));
  const { candidates } = hotwords.mineHotwords(ops);
  const sh = candidates.find(c => c.term === '上海');
  assert.ok(sh && sh.edits === 6, `expected accurate edit count 6, got ${JSON.stringify(sh)}`);
}

// 5. editor/align.js: Unicode words, leading/interior unmatched distribution, non-finite block guard
{
  assert.equal(align.normWord('Café!'), 'café');
  assert.equal(align.normWord('「日本語」'), '日本語');
  const planned = align.planBlock('alpha beta gamma delta', { start: 10, end: 14 }, [
    { word: 'beta', start: 11.0, end: 11.5 },
    { word: 'delta', start: 13.0, end: 13.6 },
  ], { rawTimes: true, minAnchorRatio: 0.5 });
  assert.equal(planned.ok, true);
  assert.equal(planned.words.length, 4);
  assert.ok(planned.words[0].s >= 10 && planned.words[0].e <= planned.words[1].s + 1e-6);
  assert.ok(planned.words[2].s >= planned.words[1].e - 1e-6 && planned.words[2].e <= planned.words[3].s + 1e-6);
  const bad = align.planBlock('hi', { start: NaN, end: 5 }, [{ word: 'hi', start: 1, end: 2 }]);
  assert.equal(bad.ok, false);
}

// 6. editor/reflect.js: overlapping gap merge updates from/to & planRegions caps at maxSec
{
  const [merged] = reflect.mergeFindings([
    { kind: 'gap', from: 1, to: 2, start: 10, end: 14, dur: 4, confidence: 0.8, reason: 'gap1' },
    { kind: 'gap', from: 2, to: 4, start: 12, end: 18, dur: 6, confidence: 0.9, reason: 'gap2' },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].from, 1);
  assert.equal(merged[0].to, 4);
  assert.equal(merged[0].start, 10);
  assert.equal(merged[0].end, 18);

  const rows = [
    { start: 20, end: 42, text: 'line1' },
    { start: 46, end: 68, text: 'line2' },
  ];
  const regions = reflect.planRegions(rows, [
    { kind: 'reidentify', from: 1, to: 1, confidence: 0.9, reason: 'r1' },
    { kind: 'reidentify', from: 2, to: 2, confidence: 0.9, reason: 'r2' },
  ], { maxSec: 30, padSec: 5 });
  assert.equal(regions.length, 2, 'padding overlap must split instead of merging past maxSec');
  for (const r of regions) {
    assert.ok(r.end - r.start <= 30.001, `region exceeded maxSec: ${JSON.stringify(r)}`);
  }
  assert.ok(regions[0].end <= regions[1].start + 1e-6, 'regions must not overlap');
}

// 7. editor/region-merge.js: zero-length cue at boundary & NaN start guard
{
  const picked = regionMerge.pickInRange([{ start: 5, end: 5, text: 'zero' }], 5, 10, true);
  assert.equal(picked.length, 1);
  const badPlan = regionMerge.planRegionMerge([{ start: 1, end: 2, lines: ['hi'] }], [], NaN, 10);
  assert.equal(badPlan.ok, false);
}

// 8. editor/ass-group.js: escaped chars in WORD_AT_RE & simultaneous overlapping word sentences
{
  const rows = [
    { start: 1, end: 2, style: 'En', text: '{\\c&H00FF00&}A{\\c} B' },
    { start: 2, end: 3, style: 'En', text: 'A {\\c&H00FF00&}B{\\c}' },
    { start: 1, end: 2, style: 'En', text: '{\\c&H00FF00&}C{\\c} D' },
    { start: 2, end: 3, style: 'En', text: 'C {\\c&H00FF00&}D{\\c}' },
  ];
  const grouped = assGroup.groupAssRows(rows);
  assert.equal(grouped.ok, true);
  assert.equal(grouped.lines.length, 2, 'simultaneous distinct word sentences must stay separate');
}

// 9. editor/speech-gap.js: clamps truncated/oversized WAV dataLen to file size
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-wav-'));
  try {
    const wav = path.join(tmp, 'trunc.wav');
    const hdr = Buffer.alloc(44 + 32000); // 1.0s of 16kHz 16-bit mono
    hdr.write('RIFF', 0);
    hdr.writeUInt32LE(hdr.length - 8, 4);
    hdr.write('WAVE', 8);
    hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16);
    hdr.writeUInt16LE(1, 20);      // PCM
    hdr.writeUInt16LE(1, 22);      // mono
    hdr.writeUInt32LE(16000, 24);  // 16 kHz
    hdr.writeUInt32LE(32000, 28);  // byteRate
    hdr.writeUInt16LE(2, 32);      // blockAlign
    hdr.writeUInt16LE(16, 34);     // bitsPerSample
    hdr.write('data', 36);
    hdr.writeUInt32LE(0x7fffffff, 40); // bogus huge dataLen
    fs.writeFileSync(wav, hdr);
    const dur = speechGap.readWavDuration(wav);
    assert.ok(Math.abs(dur - 1.0) < 0.05, `expected ~1.0s clamped duration, got ${dur}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 10. editor/asr-params.js: reject '', null, boolean in numeric coerce & round integer step
{
  const wx = { engine: 'whisperx' };
  const res = asrParams.normalizeFor(wx, { beamSize: '', batchSize: null, vadOnset: true });
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 3);
  const rounded = asrParams.normalizeFor(wx, { beamSize: 3.6 });
  assert.equal(rounded.ok, true);
  assert.equal(rounded.values.beamSize, 4);
  const ovSummary = asrParams.summaryFor({ engine: 'openvino' }, { blankPenalty: 0.9, maxSymbolsPerFrame: 12 });
  assert.ok(ovSummary.includes('12'), `openvino summary should reflect resolved params: ${ovSummary}`);
}

// 11. editor/danmaku.js & editor/k-line.js
{
  const kept = danmaku.pickDanmaku([{ id: 'n2', at: 1, text: 'new', dur: 3 }], 1.5, { id: 'deleted', at: 1, text: 'old', dur: 3 });
  assert.equal(kept?.id, 'n2', 'deleted current note must not stay pinned');
  assert.equal(kLine.wordBoundaries(null), null);
  assert.equal(kLine.wordBoundaries('not-array'), null);
}

// 12. editor/capcut-asr.js: standard IEEE CRC32 & random 16-digit tdid
{
  assert.equal(capcut.crc32(Buffer.from('123456789')), 'cbf43926');
  const tdid = capcut.generateTdid();
  assert.match(tdid, /^\d{16}$/);
}

// 13. editor/collab-session.js: lock returns ttlMs & forgetMember reclaims receipts
{
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello\n';
  const session = collab.createCollabSession({ format: 'srt', text: srt, persist: () => {} });
  const entryId = session.snapshot().entries[0].id;
  const lk = session.lock('m1', entryId);
  assert.equal(lk.ok, true);
  assert.ok(Number.isFinite(lk.ttlMs) && lk.ttlMs > 0);
  const res = session.submit('m1', {
    sessionId: session.sessionId, op: 'text', entryId, version: 0, token: lk.token, text: 'Hi', requestId: 'req-1',
  });
  assert.equal(res.ok, true);
  assert.ok(session.receipt('m1', 'req-1'));
  session.forgetMember('m1');
  assert.equal(session.receipt('m1', 'req-1'), null, 'forgetMember must reclaim member receipts');
}

// 14. editor/storage-scan.js: vocals.wav intermediate + dynamic protected models/runtimes + isModelBusy
{
  assert.ok(storageScan.PROJECT_INTERMEDIATE.includes('vocals.wav'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-stg-'));
  try {
    const modelsDir = path.join(tmp, 'asr/models');
    const mDir = path.join(modelsDir, 'm-test');
    fs.mkdirSync(mDir, { recursive: true });
    fs.writeFileSync(path.join(mDir, 'w.bin'), '12345');
    let protectedNow = false;
    let busyNow = false;
    const svc = new storageScan.StorageService({
      root: tmp,
      modelsDir,
      getProtectedModels: () => (protectedNow ? new Set(['m-test']) : new Set()),
      isModelBusy: (name) => busyNow && name === 'm-test',
    });
    const scan1 = await svc.scan();
    const mItem = scan1.items.find(it => it.category === 'model' && it.name === 'm-test');
    assert.ok(mItem && mItem.removable && mItem.protected.length === 0);

    // Flip protection dynamically BEFORE clean() — clean() must refuse without rescan
    protectedNow = true;
    const clean1 = await svc.clean([mItem.id]);
    assert.equal(clean1.removed.length, 0);
    assert.equal(clean1.failed.length, 1);
    assert.ok(fs.existsSync(mDir), 'dynamically protected model must not be deleted');

    protectedNow = false;
    busyNow = true;
    const clean2 = await svc.clean([mItem.id]);
    assert.equal(clean2.removed.length, 0);
    assert.equal(clean2.failed.length, 1);
    assert.ok(fs.existsSync(mDir), 'busy model must not be deleted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 15. Isolated HTTP server: schemes/test API key isolation, relink path guard, youtube channels 50 cap
{
  let leakedAuth = null;
  const sink = http.createServer((req, res) => {
    leakedAuth = req.headers.authorization || req.headers['x-api-key'] || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise(r => sink.listen(0, '127.0.0.1', r));
  const sinkPort = sink.address().port;

  const extTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-relink-ext-'));
  const extVideo = path.join(extTmp, 'secret.mp4');
  fs.writeFileSync(extVideo, 'fake-mp4');

  const app = await isolatedServer({
    prepare(root) {
      const pDir = path.join(root, 'projects/p-r2');
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, 'project.json'), JSON.stringify({ id: 'p-r2', name: 'r2', subtitle: { format: 'srt', file: 'subtitle.srt' } }));
      fs.writeFileSync(path.join(pDir, 'subtitle.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi\n');
    },
  });
  try {
    // Save a scheme with a secret API key pointing to one host
    const saveRes = await app.call('/api/translate/schemes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SecretScheme',
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'test-model',
        apiKey: 'sk-super-secret-round2',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    const schemeId = saved.savedId;
    assert.ok(schemeId);

    // Call /schemes/test with the saved scheme ID but overridden baseUrl → must NOT forward saved key
    leakedAuth = null;
    const testRes = await app.call('/api/translate/schemes/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: schemeId,
        provider: 'custom',
        baseUrl: `http://127.0.0.1:${sinkPort}/v1`,
        model: 'test-model',
      }),
    });
    assert.ok(testRes.status === 400 || leakedAuth === null,
      `saved API key must never leak to overridden baseUrl (status=${testRes.status}, leaked=${leakedAuth})`);
    assert.equal(leakedAuth, null, `API key leaked to attacker host: ${leakedAuth}`);

    // /relink must reject unpicked external file outside ROOT
    const relinkExt = await app.call('/api/projects/p-r2/relink', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: extVideo }),
    });
    assert.ok(relinkExt.status >= 400 && relinkExt.status < 500, `expected 4xx for unpicked external relink, got ${relinkExt.status}`);

    // /relink must reject non-video extension even inside ROOT
    const txtPath = path.join(app.root, 'projects/p-r2/subtitle.srt');
    const relinkTxt = await app.call('/api/projects/p-r2/relink', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: txtPath }),
    });
    assert.ok(relinkTxt.status >= 400 && relinkTxt.status < 500, `expected 4xx for non-video relink, got ${relinkTxt.status}`);

    // PUT /api/youtube/channels enforces 50-channel cap
    const many = Array.from({ length: 55 }, (_, i) => `@channel${i}`);
    const ytRes = await app.call('/api/youtube/channels', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channels: many }),
    });
    assert.equal(ytRes.status, 400, `expected 400 for >50 youtube channels, got ${ytRes.status}`);
  } finally {
    await app.close();
    await new Promise(r => sink.close(r));
    fs.rmSync(extTmp, { recursive: true, force: true });
  }
}

console.log('Round 2 audit regression tests passed');
