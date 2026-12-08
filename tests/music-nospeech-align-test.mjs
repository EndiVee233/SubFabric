/* Music / no-speech hallucination alignment contract.
 * Run: node tests/music-nospeech-align-test.mjs [path/to/server.js]
 *
 * Product rule:
 *   - A chunk where every gpt-transcribe attempt returned empty text AND the forced
 *     aligner produced no words is a local-fallback hallucination on music/silence.
 *     It is dropped (loudly logged) so the draft never stays stuck at alignment.
 *   - Real speech the aligner recovers is kept even if OpenAI heard nothing.
 *   - OpenAI-has-text + aligner-fail still throws (no silent heuristic fallback).
 *
 * Deterministic: extracts the three functions from editor/server.js and runs them in a
 * vm sandbox with stubbed fs/aligner. No GPU, network, or real project needed.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'editor/server.js');
const src = fs.readFileSync(SRC, 'utf8');
const start = src.indexOf('function noSpeechChunkRanges(id)');
const endMarker = src.indexOf('/** 对一批字幕块做重对齐', start);
if (start < 0 || endMarker < 0) {
  console.log('FAIL  找不到 noSpeechChunkRanges / alignAsrSegments 区域（修复未就位？）');
  process.exit(1);
}
const region = src.slice(start, endMarker);
const BS = String.fromCharCode(92);
const norm = (p) => String(p).split(BS).join('/');

function makeFs(files) {
  const store = {};
  for (const k of Object.keys(files)) store[norm(k)] = files[k];
  return {
    readFileSync: (p) => { const k = norm(p); if (!(k in store)) { const e = new Error('ENOENT ' + k); e.code = 'ENOENT'; throw e; } return store[k]; },
    writeFileSync: (p, data) => { store[norm(p)] = data; },
    renameSync: (a, b) => { const ka = norm(a), kb = norm(b); store[kb] = store[ka]; delete store[ka]; },
    existsSync: (p) => norm(p) in store,
    _store: store,
  };
}
const logs = [];
function build(files, alignItems) {
  const ffs = makeFs(files);
  const sandbox = {
    fs: ffs, path,
    projDir: (id) => 'proj/' + id,
    readMeta: () => ({ audio: { file: 'audio.wav' }, duration: 200 }),
    safeProjectFile: () => 'proj/x/audio.wav',
    detectMutedAudio: async () => [],
    isMutedRange: () => false,
    hasAlignedWords: (s) => Array.isArray(s.words) && s.words.length > 0,
    checkAsrOwner: () => {},
    pushDraftLog: (id, m) => logs.push(m),
    // server.js 的日志前缀统一走 logTime()（MM-DD HH:mm:ss），沙箱里给个固定值
    logTime: () => '12-09 00:00:00',
    openAiChunkRange: (c) => '[' + c.start + '-' + c.end + ']',
    realignPrep: async () => ({}),
    realignAlignBatch: async (prep, segs) => ({ items: segs.map((s, i) => alignItems[i]) }),
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(region + '\nthis.__api={alignAsrSegments,alignDraftAsrJson,noSpeechChunkRanges};', sandbox);
  return { api: sandbox.__api, ffs };
}
const W = (w, s, e) => ({ word: w, start: s, end: e });
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok  ' + m); } else { fail++; console.log('FAIL  ' + m); } };

const chunks = JSON.stringify({ engine: 'openai-asr', chunks: [
  { index: 0, start: 0, end: 60, attempts: [{ model: 'gpt-transcribe', textChars: 0 }, { model: 'gpt-transcribe', textChars: 0 }, { model: 'qwen3-asr-1.7b', textChars: 7 }] },
  { index: 1, start: 60, end: 120, attempts: [{ model: 'gpt-transcribe', textChars: 0 }, { model: 'parakeet-tdt-0.6b-v2-vulkan', textChars: 40 }] },
  { index: 2, start: 120, end: 180, attempts: [{ model: 'gpt-transcribe', textChars: 55 }] },
] });

console.log('\n== 1. 纯音乐幻觉块：剔除且不抛错 ==');
{
  logs.length = 0;
  const asr = JSON.stringify({ segments: [{ start: 0, end: 60, text: 'Oh, oh,', words: [] }] });
  const { api, ffs } = build({ 'proj/x/asr.json': asr, 'proj/x/asr-chunks.json': chunks }, [{ ok: true, words: [] }]);
  const changed = await api.alignDraftAsrJson('x', true);
  const out = JSON.parse(ffs._store['proj/x/asr.json']);
  ok(changed === 0, 'changed=0');
  ok(out.segments.length === 0, '★ 音乐幻觉块被剔除');
  ok(logs.some(l => l.includes('剔除') && l.includes('无语音')), '★ 有明确剔除日志');
}

console.log('\n== 2. OpenAI 听空但对齐器恢复的真实语音：保留 ==');
{
  logs.length = 0;
  const asr = JSON.stringify({ segments: [{ start: 60, end: 120, text: 'real speech here', words: [] }] });
  const { api, ffs } = build({ 'proj/x/asr.json': asr, 'proj/x/asr-chunks.json': chunks }, [{ ok: true, words: [W('real', 60, 61), W('speech', 61, 62)] }]);
  const changed = await api.alignDraftAsrJson('x', true);
  const out = JSON.parse(ffs._store['proj/x/asr.json']);
  ok(changed === 1, 'changed=1');
  ok(out.segments.length === 1 && out.segments[0].words.length === 2, '★ 真实语音保留并补词');
  ok(!logs.some(l => l.includes('剔除')), '未误剔除');
}

console.log('\n== 3. OpenAI 有文本但对齐器失败：仍然报错 ==');
{
  logs.length = 0;
  const asr = JSON.stringify({ segments: [{ start: 120, end: 180, text: 'openai text', words: [] }] });
  const { api } = build({ 'proj/x/asr.json': asr, 'proj/x/asr-chunks.json': chunks }, [{ ok: false, note: 'aligner empty' }]);
  let threw = null; try { await api.alignDraftAsrJson('x', true); } catch (e) { threw = e.message; }
  ok(threw && threw.includes('分块对齐失败'), '★ 真实失败仍抛错: ' + threw);
}

console.log('\n== 4. 混合：音乐剔除 + 真实失败仍报错，音乐剔除已落盘 ==');
{
  logs.length = 0;
  const asr = JSON.stringify({ segments: [
    { start: 0, end: 60, text: 'Oh, oh,', words: [] },
    { start: 120, end: 180, text: 'openai text', words: [] },
  ] });
  const { api, ffs } = build({ 'proj/x/asr.json': asr, 'proj/x/asr-chunks.json': chunks }, [{ ok: true, words: [] }, { ok: false, note: 'x' }]);
  let threw = null; try { await api.alignDraftAsrJson('x', true); } catch (e) { threw = e.message; }
  ok(threw && threw.includes('分块对齐失败'), '★ 真实失败仍抛错');
  const out = JSON.parse(ffs._store['proj/x/asr.json']);
  ok(out.segments.length === 1 && out.segments[0].start === 120, '★ 音乐块落盘剔除，真实失败块保留待重试');
}

console.log('\n== 5. 无 asr-chunks.json：退化为原行为 ==');
{
  const asr = JSON.stringify({ segments: [{ start: 0, end: 60, text: 'x', words: [] }] });
  const { api } = build({ 'proj/x/asr.json': asr }, [{ ok: false }]);
  let threw = null; try { await api.alignDraftAsrJson('x', true); } catch (e) { threw = e.message; }
  ok(threw && threw.includes('分块对齐失败'), '★ 无分块报告时不静默跳过');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);