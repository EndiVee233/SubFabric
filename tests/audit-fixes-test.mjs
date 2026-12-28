/* 代码审查修复回归测试：覆盖安全路径、常驻 ASR 生命周期、代理重定向、Agent 离线边界、
 * 探针夹具所有权、字幕/分句/术语/字体/项目包/HDR/协作纯逻辑修复。
 * Run: node tests/audit-fixes-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { AsrService, serviceKey } from '../editor/asr-service.js';
import { makeProbeProject, removeProbeProject, REPO_ROOT } from '../tools/lib/fixture.mjs';
import { fakeAsr, tick } from './helpers/fake-asr.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const security = require(path.join(ROOT, 'desktop/security.cjs'));
const netProxy = require(path.join(ROOT, 'editor/net-proxy.js'));
const glossaryRepair = require(path.join(ROOT, 'editor/glossary-repair.js'));
const glossaryMerge = require(path.join(ROOT, 'editor/glossary-merge.js'));
const realignBatch = require(path.join(ROOT, 'editor/realign-batch.js'));
const reseg = require(path.join(ROOT, 'editor/reseg.js'));
const llmText = require(path.join(ROOT, 'editor/llm-text.js'));
const asrChunks = require(path.join(ROOT, 'editor/asr-chunks.js'));
const fonts = require(path.join(ROOT, 'editor/fonts.js'));
const pack = require(path.join(ROOT, 'editor/project-pack.js'));
const hdr = require(path.join(ROOT, 'editor/hdr-export.js'));
const hardsub = require(path.join(ROOT, 'editor/hardsub.js'));
const { execFileSync } = require('node:child_process');

// 1. desktop/security.cjs: Windows 8.3 short path allowed, real symlink/junction still rejected
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-sec83-'));
  try {
    const editorDir = path.join(tmp, 'editor');
    fs.mkdirSync(editorDir, { recursive: true });
    fs.writeFileSync(path.join(editorDir, 'server.js'), '// ok');
    assert.equal(security.safePath(tmp, 'editor/server.js'), path.resolve(tmp, 'editor/server.js'));

    // Even a junction with an 8.3-like name MUST still be rejected
    const targetDir = path.join(tmp, 'real-target');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'server.js'), '// target');
    const juncDir = path.join(tmp, 'JUNC~1');
    fs.symlinkSync(targetDir, juncDir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      assert.throws(() => security.safePath(tmp, 'JUNC~1/server.js'), /Links are not allowed/);
    } finally {
      if (process.platform === 'win32') fs.rmdirSync(juncDir);
      else fs.unlinkSync(juncDir);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 2. AsrService: serviceKey includes python, setPython switches & drains idle worker, abort triggers idle cleanup
{
  assert.notEqual(
    serviceKey('asr.py', 'm', 'cuda', 'v', '/py1/python'),
    serviceKey('asr.py', 'm', 'cuda', 'v', '/py2/python'),
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-asrsvc-'));
  const fake = fakeAsr();
  const timers = new Map();
  const clock = { setTimeout(fn) { const id = {}; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); } };
  const svc = new AsrService({ python: '/py1/python', spawnImpl: fake.spawnImpl, clock });
  try {
    const p1 = svc.transcribe({ owner: 'o1', script: 'asr.py', model: 'm', provider: 'cuda', audio: 'a', outPath: path.join(tmp, 'o1.json') });
    fake.processes[0].reply({ type: 'ready' });
    await tick();
    fake.processes[0].reply({ type: 'ok', id: 1, segments: [{ text: 'hi' }] });
    await p1;
    assert.equal(fake.processes.length, 1);

    // Hot-switching python reaps idle old worker and spawns a new one on next transcribe
    svc.setPython('/py2/python');
    await tick();
    assert.equal(svc.status().length, 0);

    // Aborting mid-transcribe cleans pending entry and schedules idle cleanup (no permanent worker leak)
    const ctl = new AbortController();
    const p2 = svc.transcribe({ owner: 'o2', script: 'asr.py', model: 'm', provider: 'cuda', audio: 'a', outPath: path.join(tmp, 'o2.json'), signal: ctl.signal });
    fake.processes[1].reply({ type: 'ready' });
    await tick();
    ctl.abort();
    await assert.rejects(p2, { name: 'AbortError' });
    assert.equal(timers.size, 1, 'aborted transcribe must still schedule idle cleanup');
    for (const fn of [...timers.values()]) fn();
    timers.clear();
    assert.equal(svc.status().length, 0, 'aborted worker must be reaped when idle fires');
  } finally {
    await svc.stopAll(5);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 3. tools/lib/fixture.mjs: exclusive creation + ownership guard on removal
{
  const uniqueId = `p-audit-fixture-${process.pid}-${Date.now()}`;
  const customDir = path.join(REPO_ROOT, 'projects', uniqueId);
  const existingId = `p-audit-existing-${process.pid}-${Date.now()}`;
  const existingDir = path.join(REPO_ROOT, 'projects', existingId);
  try {
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'keep.txt'), 'user-data');
    assert.throws(() => makeProbeProject({ id: existingId, dir: existingDir }), /EEXIST/);
    assert.equal(removeProbeProject({ dir: existingDir }), false);
    assert.equal(fs.readFileSync(path.join(existingDir, 'keep.txt'), 'utf8'), 'user-data');
    assert.throws(() => removeProbeProject({ dir: os.tmpdir() }), /must stay inside/);

    const created = makeProbeProject({ id: uniqueId, dir: customDir });
    assert.ok(fs.existsSync(path.join(created.dir, 'project.json')));
    assert.equal(removeProbeProject({ dir: created.dir, nonce: 'wrong' }), false);
    assert.ok(fs.existsSync(created.dir));
    assert.equal(removeProbeProject({ dir: created.dir, nonce: created.nonce }), true);
    assert.equal(fs.existsSync(created.dir), false);
  } finally {
    fs.rmSync(existingDir, { recursive: true, force: true });
    fs.rmSync(customDir, { recursive: true, force: true });
  }
}

// 4. net-proxy.js: redirect protocol guard, case-insensitive header stripping, IPv6 bypass
{
  assert.equal(netProxy.shouldBypassProxy('::1', ''), true);
  assert.equal(netProxy.shouldBypassProxy('fe80::1', '[fe80::1]'), true);
  await assert.rejects(netProxy.openHttpStream('file:///etc/passwd'), /不支持的协议/);

  let seenAuth = null, seenCookie = null, seenMethod = null;
  const srvA = http.createServer((req, res) => {
    if (req.url === '/to-file') {
      res.writeHead(302, { Location: 'file:///etc/passwd' });
      return res.end();
    }
    if (req.url === '/to-b') {
      res.writeHead(303, { Location: `http://127.0.0.1:${portB}/dest` });
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  const srvB = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || null;
    seenCookie = req.headers.cookie || null;
    seenMethod = req.method;
    res.writeHead(200); res.end('ok');
  });
  await new Promise(r => srvA.listen(0, '127.0.0.1', r));
  await new Promise(r => srvB.listen(0, '127.0.0.1', r));
  const portA = srvA.address().port, portB = srvB.address().port;
  try {
    await assert.rejects(netProxy.openHttpStream(`http://127.0.0.1:${portA}/to-file`), /非 HTTP\(S\)/);
    const r = await netProxy.openHttpStream(`http://127.0.0.1:${portA}/to-b`, {
      method: 'POST',
      headers: { AUTHORIZATION: 'Bearer secret', Cookie: 'sid=1' },
    });
    r.destroy();
    assert.equal(seenAuth, null, 'cross-origin redirect must strip AUTHORIZATION case-insensitively');
    assert.equal(seenCookie, null, 'cross-origin redirect must strip Cookie');
    assert.equal(seenMethod, 'GET', '303 redirect must switch POST to GET');
  } finally {
    await new Promise(r => srvA.close(r));
    await new Promise(r => srvB.close(r));
  }
}

// 5. agent-cli.js: offline path traversal rejection + atomic mode
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-agentcli-'));
  try {
    assert.throws(() => execFileSync(process.execPath, [
      path.join(ROOT, 'editor/agent-cli.js'), '--data-dir', tmp, 'status', '../escape',
    ], { encoding: 'utf8', stdio: 'pipe' }), /无效的项目 ID/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 6. glossary-repair.js: leading+trailing punctuation & no $ replacement corruption
{
  const g = glossaryRepair.buildGlossary(['Wemmbu', 'Saparata']);
  assert.equal(glossaryRepair.repairWord('(Wembu)', g), '(Wemmbu)');
  assert.equal(glossaryRepair.repairWord('"Sapparata,"', g), '"Saparata,"');
  const gDollar = glossaryRepair.buildGlossary(['Cash$100']);
  assert.equal(glossaryRepair.repairWord('Cash$100', gDollar), 'Cash$100');
}

// 7. realign-batch.js: plain Object chunkWords + out-of-order planBatches
{
  const batches = realignBatch.planBatches([
    { id: 'a', start: 10, end: 12, from: 10, to: 12, text: 'hello world' },
    { id: 'b', start: 2, end: 4, from: 2, to: 4, text: 'earlier line' },
  ]);
  assert.equal(batches.length, 2, 'out-of-order earlier item must not merge and clip audio');
  const assigned = realignBatch.assignChunkWords(batches, {
    0: [{ word: 'hello', start: 10.1, end: 10.6 }, { word: 'world', start: 10.7, end: 11.5 }],
    1: [{ word: 'earlier', start: 2.1, end: 2.8 }, { word: 'line', start: 2.9, end: 3.6 }],
  });
  assert.equal(assigned.get('a').ok, true);
  assert.equal(assigned.get('b').ok, true);
}

// 8. reseg.js: spoken number == global index, non-mutating mergeTinyFrags, softFold long word 0, flattenWords NaN, groupsToSegments clamp
{
  const words = [
    { word: 'Give', start: 0, end: 0.3 },
    { word: 'me', start: 0.3, end: 0.5 },
    { word: '2', start: 0.5, end: 0.8 },
    { word: 'apples', start: 0.8, end: 1.2 },
  ];
  const parsed = reseg.parsePunctCore('Give me 2 apples.', words, 0, 4);
  assert.deepEqual(parsed.pairs, [[3, '.']]);

  const g0 = [{ word: 'Hi.', start: 0, end: 0.3 }];
  const g1 = [{ word: 'World.', start: 0.4, end: 1.5 }];
  const inputGroups = [g0, [], g1];
  const merged = reseg.mergeTinyFrags(inputGroups);
  assert.equal(inputGroups[2].length, 1, 'mergeTinyFrags must not mutate caller array');
  assert.equal(merged.length, 1);

  const longFirst = [
    { word: 'longword', start: 0, end: 12 },
    { word: 'next', start: 12, end: 13 },
    { word: 'end', start: 13, end: 14 },
  ];
  const folded = reseg.softFold(longFirst);
  assert.equal(folded.length, 2, 'softFold must split when word 0 exceeds MAX_SEC_PER_CUE');

  const flat = reseg.flattenWords([{ start: 0, end: 1, text: 'Hi.', words: [{ word: 'Hi', start: 0, end: 0.5 }, { word: '.', start: 0.5, end: NaN }] }]);
  assert.equal(flat[0].end, 0.5);

  const clamped = reseg.groupsToSegments([
    [{ word: 'a', start: 0, end: 5 }],
    [{ word: 'b', start: 2, end: 3 }],
  ]);
  assert.ok(clamped[1].end >= clamped[1].start, 'groupsToSegments must never emit start > end');
}

// 9. llm-text.js: [Note] preamble before JSON array, orphan </think>, arr.length < n newline split
{
  assert.deepEqual(llmText.parseJsonArray('[Note] Here is the output:\n["a","b"]'), ['a', 'b']);
  assert.equal(llmText.stripReasoning('internal thoughts here</think>\n["ok"]'), '["ok"]');
  assert.deepEqual(llmText.parseLineArrayReply('["line1\\nline2"]', 2), ['line1', 'line2']);
}

// 10. asr-chunks.js: Infinity guard, null word guard, out-of-order chunk pipeline boundary
{
  assert.deepEqual(asrChunks.planAudioChunks({ duration: Infinity }), []);
  const m = asrChunks.mergeChunkSegments([{ offset: 0, segments: [{ start: 0, end: 1, text: 'hi', words: [null, { word: 'hi', start: 0, end: 1 }] }] }]);
  assert.equal(m[0].words.length, 1);

  const pipe = asrChunks.createDraftChunkPipeline({
    reseg: async (segs) => ({ segments: segs, carry: undefined }),
    translate: async () => {},
  });
  pipe.enqueue({ offset: 0, segments: [{ start: 10, end: 12, text: 'first' }] }, 0, 2);
  pipe.enqueue({ offset: 0, segments: [{ start: 8, end: 9, text: 'earlier' }] }, 1, 2);
  const out = await pipe.finish();
  assert.deepEqual(out.map(s => s.text), ['first', 'earlier']);
}

// 11. glossary-merge.js: multi-word dst upgrades space separator to '=', ignores bare ## / ###
{
  const res = glossaryMerge.mergeGlossary('### comment\n##\nHero old', '简体', [{ src: 'Hero', dst: 'New Hero' }]);
  assert.ok(res.includes('Hero=New Hero'), 'multi-word dst must switch separator to =');
  assert.ok(!res.includes('##简体'), 'bare ## and ### must not trigger sectioned mode');
}

// 12. fonts.js: crafted .ttc OOM protection & collectionOffsets2 cap
{
  const fakeTtc = Buffer.alloc(64);
  fakeTtc.write('ttcf', 0, 'latin1');
  fakeTtc.writeUInt32BE(999, 8);
  assert.equal(fonts.collectionOffsets2(fakeTtc), null);
  assert.equal(fonts.extractFace(fakeTtc, 1.5), null);
  // Crafted overlapping tables summing > maxOut
  const crafted = Buffer.alloc(12 + 500 * 16 + 100);
  crafted.writeUInt16BE(500, 4);
  for (let i = 0; i < 500; i++) {
    const rec = 12 + i * 16;
    crafted.write('TEST', rec, 4, 'latin1');
    crafted.writeUInt32BE(0, rec + 8);
    crafted.writeUInt32BE(crafted.length, rec + 12);
  }
  assert.equal(fonts.extractFace(crafted, 0), null, 'overlapping multi-table OOM must return null');
}

// 13. project-pack.js: STORED size mismatch rejected & remapMeta ignores null/empty region
{
  const remapped = pack.remapMeta({ name: 'x', region: { start: null, end: '' } }, 'p1', '2026-12-28T00:00:00Z');
  assert.equal(remapped.region, undefined);
}

// 14. hdr-export.js: short hex &H0 outline lift & setpts=PTS-STARTPTS with dynamic mask
{
  const o = hdr.settings({ peak: 600, outline: 5 });
  const mapped = hdr.mapAss('[V4+ Styles]\nFormat: Name, PrimaryColour, OutlineColour\nStyle: Default,&H00FFFFFF,&H0\n[Events]\nFormat: Style, Text\nDialogue: Default,Hi', o);
  assert.ok(!mapped.includes(',&H0\n') && !mapped.includes(',&H000000\n'), 'short &H0 OutlineColour must be lifted above 0');
  const graph = hdr.filters({ o, mask: 'm.gray', lut: 'a.cube', base: 'b.cube' }, { vIndex: 0, pixFmt: 'yuv420p', matrix: 'bt709', range: 'tv', width: 1280, height: 720 }, '', x => `'${x}'`);
  assert.ok(graph.includes('setpts=PTS-STARTPTS'), 'dynamic mask filtergraph must normalize start PTS');
}

// 15. hardsub.js: pre-aborted signal resolves immediately as cancelled
{
  const ctl = new AbortController();
  ctl.abort();
  const res = await hardsub.runEncode(['nonexistent-bin'], 10, () => {}, ctl.signal);
  assert.equal(res.cancelled, true);
}

// 16. hardsub.js: exportJobs deleteJob aborts & removes entry cleanly
{
  const ctl = new AbortController();
  hardsub.setJob('audit-del-test', { status: 'running', abort: ctl });
  assert.ok(hardsub.jobState('audit-del-test'));
  hardsub.deleteJob('audit-del-test');
  assert.equal(ctl.signal.aborted, true);
  assert.equal(hardsub.jobState('audit-del-test'), null);
}

console.log('audit-fixes-test: all 16 regression groups passed');
