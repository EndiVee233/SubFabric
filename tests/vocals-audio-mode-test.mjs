/* 人声分离音频选择（替代旧「降噪后」）与自动隐藏测试：
 * 1) fasterWhisper.buildArgs({ vocalExtract: true, dumpAudio: true }) 传 --ff_dump；
 * 2) server.js 的 metaView.hasVocals 与 GET /api/projects/:id/vocals 在有无 vocals.wav 时的表现；
 * 3) 前端 project.js 在 hasVocals=false 时隐藏 #set-audio-mode-row，在 hasVocals=true 时显示并支持切换 vocals/raw。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isolatedServer } from './helpers/isolated-server.mjs';
import { initProjects } from '../editor/js/project.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fw = require(path.join(ROOT, 'editor/faster-whisper.js'));

// 1. buildArgs --ff_dump
{
  const withDump = fw.buildArgs({
    audio: 'a.wav', modelDir: 'm', outputDir: 'o',
    vocalExtract: true, dumpAudio: true, helpText: '--ff_vocal_extract --ff_dump',
  });
  assert.ok(withDump.includes('--ff_dump'), 'vocalExtract + dumpAudio includes --ff_dump');
  const withoutVocal = fw.buildArgs({
    audio: 'a.wav', modelDir: 'm', outputDir: 'o',
    vocalExtract: false, dumpAudio: true, helpText: '--ff_vocal_extract --ff_dump',
  });
  assert.ok(!withoutVocal.includes('--ff_dump'), 'vocalExtract=false omits --ff_dump');
}

// 2. HTML 模板与生成入口已移除「降噪后」选项、使用「人声分离」
{
  const html = fs.readFileSync(path.join(ROOT, 'editor/studio.html'), 'utf8');
  assert.ok(html.includes('<option value="vocals">音频：人声分离</option>'));
  assert.ok(!html.includes('音频：降噪后'));
}

// 3. 服务端 metaView.hasVocals 与 /vocals 端点
const srv = await isolatedServer();
try {
  const pid = 'p-vocals';
  const pDir = path.join(srv.root, 'projects', pid);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, 'project.json'), JSON.stringify({
    id: pid, name: 'Vocals Test', prepare: { status: 'done' },
  }));

  const m0 = await (await srv.call(`/api/projects/${pid}`)).json();
  assert.equal(m0.hasVocals, false);
  assert.equal((await srv.call(`/api/projects/${pid}/vocals`)).status, 404);

  const fakeWav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ');
  fs.writeFileSync(path.join(pDir, 'vocals.wav'), fakeWav);
  const m1 = await (await srv.call(`/api/projects/${pid}`)).json();
  assert.equal(m1.hasVocals, true);
  const vr = await srv.call(`/api/projects/${pid}/vocals`);
  assert.equal(vr.status, 200);
  assert.deepEqual(Buffer.from(await vr.arrayBuffer()), fakeWav);
} finally {
  await srv.close();
}

// 4. 前端：无 vocals.wav 时隐藏 #set-audio-mode-row，有 vocals.wav 时显示并可切换
{
  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    return {
      id, hidden: true, value: 'raw', disabled: false, textContent: '', innerHTML: '',
      style: {}, dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      dispatchEvent(ev) { for (const fn of (listeners.get(ev.type) || [])) fn(ev); },
      querySelectorAll() { return []; }, querySelector() { return null; },
      setAttribute() {}, removeAttribute() {}, focus() {}, appendChild() {}, replaceChildren() {},
    };
  };
  globalThis.document = {
    querySelector: sel => { if (!elements.has(sel)) elements.set(sel, makeEl(sel)); return elements.get(sel); },
    querySelectorAll: () => [],
    getElementById: id => document.querySelector('#' + id),
    body: makeEl('body'),
    createElement: () => makeEl('tmp'),
    addEventListener() {},
  };
  globalThis.window = { addEventListener() {} };
  globalThis.location = { hash: '#/project/A' };
  const store = new Map([['sf-audio-mode', 'denoise']]); // 兼容旧 localStorage 残留值
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };
  globalThis.history = { replaceState() {}, back() {} };
  globalThis.requestAnimationFrame = () => {};

  const rev = 'a'.repeat(64);
  let curMeta = {
    id: 'A', name: 'A', subtitle: { file: 'subtitle.srt' }, prepare: { status: 'done' },
    videoExists: true, video: { path: 'a.mp4', name: 'a.mp4' }, hasAudio: true, hasVocals: false,
  };
  globalThis.fetch = async (url) => {
    if (url.endsWith('/subtitle')) return new Response('1\n00:00:00,000 --> 00:00:01,000\nHi\n', { headers: { ETag: '"' + rev + '"' } });
    if (url.endsWith('/peaks')) return new Response('', { status: 404 });
    return Response.json(curMeta);
  };

  const audioCalls = [];
  const state = { project: null, format: 'srt', srtCues: [] };
  const api = initProjects({
    state,
    video: { pause() {}, removeAttribute() {}, load() {} },
    timeline: { setPeaks() {} },
    panel: { showConfirm() {} },
    toast() {},
    routeSub(v) { state.srtCues = [{ start: 0, end: 1, lines: [v] }]; },
    loadVideoUrl() {},
    setPlaybackAudioMode(mode, hasVocals) { audioCalls.push({ mode, hasVocals }); },
  });

  await api.openProject('A');
  assert.equal(elements.get('#set-audio-mode-row').hidden, true, 'hasVocals=false hides #set-audio-mode-row');
  assert.deepEqual(audioCalls.at(-1), { mode: null, hasVocals: false });

  curMeta = { ...curMeta, hasVocals: true };
  await api.openProject('A');
  assert.equal(elements.get('#set-audio-mode-row').hidden, false, 'hasVocals=true shows #set-audio-mode-row');
  assert.equal(elements.get('#audio-mode').value, 'raw', 'stale denoise value normalizes to raw');
  assert.deepEqual(audioCalls.at(-1), { mode: 'raw', hasVocals: true });

  elements.get('#audio-mode').value = 'vocals';
  elements.get('#audio-mode').dispatchEvent({ type: 'change' });
  assert.equal(store.get('sf-audio-mode'), 'vocals');
  assert.deepEqual(audioCalls.at(-1), { mode: 'vocals', hasVocals: true });
}

console.log('vocals-audio-mode-test: all assertions passed');
