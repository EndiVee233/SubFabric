/* node tools/project-flight-test.mjs — Chromium + ffmpeg, disposable media and data. */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isolatedServer } from '../tests/helpers/isolated-server.mjs';
import { makeSyntheticAss } from '../tests/ass-fixture.mjs';
import { launch, sleep } from './lib/cdp.mjs';

const stress = process.argv.includes('--stress');
const server = await isolatedServer({ prepare(root, editor) {
  for (const file of ['subtitles-octopus.js', 'subtitles-octopus-worker.js', 'subtitles-octopus-worker.wasm', 'fonts/NotoSansCJKsc-Regular.otf']) {
    const source = path.resolve(import.meta.dirname, '../editor/vendor', file);
    const dest = path.join(editor, 'vendor', file);
    if (fs.existsSync(source)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest);
    }
  }
  const id = 'p-flight';
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'test.webm');
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:duration=3',
    '-c:v','libvpx','-threads','2',file,'-vf','drawbox=color=lime:t=fill','-frames:v','1',path.join(dir,'cover.png')], { windowsHide: true });
  const ass = makeSyntheticAss();
  const lines = ass.slice(ass.indexOf('Dialogue:'));
  const extra = stress ? Array.from({ length: 39 }, (_, i) =>
    lines.replace(/第 (\d+) 句/g, (_, n) => '第 ' + (Number(n) + 60 * (i + 1)) + ' 句').replace(/0:(\d\d):/g, (_, m) => {
      const minutes = Number(m) + (i + 1) * 4;
      return Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') + ':';
    })).join('') : '';
  fs.writeFileSync(path.join(dir, 'subtitle.ass'), ass + extra);
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, name: 'Flight', duration: 3,
    video: { path: file, name: 'test.webm' }, cover: { file: 'cover.png' },
    subtitle: { format: 'ass', file: 'subtitle.ass', name: 'subtitle.ass' } }));
} });
let b;
async function run() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  b = await launch({ port });
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('sf-welcome-v1',JSON.stringify({done:true,vulkan:true}));
    window.EventSource = undefined;
    localStorage.setItem('subfabric-playback-v1:p-flight','1.25');
    window.events = [];
    window.assJobs = [];
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        if (options?.name === 'sf-ass-work') {
          const job = { stopped: false };
          assJobs.push(job);
          this.terminate = () => { job.stopped = true; super.terminate(); };
        }
      }
    };
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = cb => {
      const vt = start(cb);
      if (!${stress} && !events.length) vt.ready.then(() => {
        window.openAnimations = document.getAnimations().filter(a => a.effect.pseudoElement?.startsWith('::view-transition'));
        for (const a of openAnimations) a.pause();
      });
      if (${stress}) {
        const closing = document.documentElement.dataset.projectFlight === 'close';
        const frames = [];
        let finished = false;
        const tick = t => { if (!finished) { frames.push(t); requestAnimationFrame(tick); } };
        vt.ready.then(() => requestAnimationFrame(tick));
        vt.finished.then(() => {
          finished = true;
          const gaps = frames.slice(1).map((t,i) => t - frames[i]);
          window[closing ? 'returnStats' : 'stats'] = { frames: frames.length, maxGap: Math.round(Math.max(0,...gaps)),
            loadedDuringMotion: !!window.__dbg.state.project };
        });
      }
      vt.ready.then(() => events.push(document.getAnimations().map(a => [a.effect.pseudoElement,a.effect.getTiming().delay]).filter(a=>a[0])), e => events.push(e.message));
      return vt;
    };
    const get = window.fetch;
    window.fetch = async (...args) => {
      if (!${stress} && args[0] === '/api/projects/p-flight/subtitle') await new Promise(r=>window.releaseSubtitle=r);
      if (args[0] === '/api/projects' && window.returnRequested) {
        window.refreshedAfterReturn = !!window.returnStats;
      }
      return get(...args);
    };
  ` });
  await b.goto(server.origin + '/#/home');
  await b.waitFor('document.querySelector(".sf-cover img")?.naturalWidth');
  await sleep(900);
  const click = () => b.eval('document.querySelector(".proj-card").click()');
  const settled = '!document.documentElement.dataset.projectFlight';
  const home = 'document.body.dataset.workspace === "home"';
  const poster = 'document.querySelector(".sf-preview-poster")';
  const animations = async index => {
    await b.waitFor('events.length > ' + index);
    const entries = await b.eval('events[' + index + ']');
    assert.ok(Array.isArray(entries), String(entries));
    const delays = new Map(entries);
    for (const name of ['sf-card', 'sf-preview']) assert.ok(delays.has('::view-transition-group(' + name + ')'));
    return delays;
  };
  if (stress) await b.eval(`{
    const panel = window.__dbg.panel;
    const measure = panel._queueMeasure;
    panel._queueMeasure = function (...args) {
      measure.apply(this, args);
      window.hadPending = !!this._measureQueue;
    };
  }`);
  await click();
  const enter = await animations(0);
  assert.deepEqual(['tools', 'list', 'track'].map(n => enter.get('::view-transition-new(sf-' + n + ')')), [100,180,260]);
  if (stress) {
    await b.waitFor('window.stats && window.__dbg.state.project', { interval: 15 });
    await b.waitFor('assJobs.length >= 2', { interval: 15 });
    const { x, y } = await b.eval(`(() => {
      const r = document.querySelector('#btn-home').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await b.eval('window.returnRequested = true');
    const pressed = Date.now();
    await b.click(x, y);
    await b.waitFor('events.length > 1', { interval: 10 });
    console.log('mouse press to reverse ready (ms)', Date.now() - pressed);
    await b.waitFor('window.returnStats && window.refreshedAfterReturn !== undefined');
    const result = await b.eval(`({
      ...returnStats, hadPending, refreshedAfterReturn,
      pending: !!__dbg.panel._measureQueue || !!__dbg.panel._measurePending?.size
    })`);
    console.log('quick return', result);
    assert.ok(result.hadPending && !result.pending);
    assert.ok(result.refreshedAfterReturn);
    assert.ok(await b.eval('assJobs.every(job => job.stopped)'), 'outgoing workers terminated');
    assert.ok(result.frames > 2, 'reverse animation was not skipped');
    const stats = await b.eval('window.stats');
    console.log('16,800 ASS events', stats);
    assert.equal(stats.loadedDuringMotion, false);
    await click();
    await b.waitFor('window.__dbg.assPlayer.ready && window.__dbg.state.project && !document.querySelector(".sf-preview-poster")',
      { timeout: 30000 });
    assert.ok(await b.eval(`(() => {
      const { assDoc, kar } = window.__dbg.state;
      const events = new Set(assDoc.events);
      return events.size === 16800 && assDoc.serialize().includes('Dialogue:') &&
        kar.sentences.every(sentence => sentence.events.every(event => events.has(event)));
    })()`), 'reopened document keeps event identities');
    return;
  }
  // 直接采样合成后的屏幕，防止只有占位节点、实际画面却已消失。
  const checkCover = async () => {
    const shot = await b.send('Page.captureScreenshot', { format: 'png' });
    const rgb = execFileSync('ffmpeg', ['-loglevel','error','-i','pipe:0','-vf','scale=160:100',
      '-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],
    { input: Buffer.from(shot.data, 'base64'), windowsHide: true });
    let green = 0;
    for (let i = 0; i < rgb.length; i += 3) {
      if (rgb[i] < 40 && rgb[i + 1] > 210 && rgb[i + 2] < 40) green++;
    }
    assert.ok(green > 50, 'thumbnail pixels must remain visible');
    return green;
  };
  let previous = 0;
  for (const ms of [40, 260, 510]) {
    await b.eval(`openAnimations.forEach(a => a.currentTime = ${ms})`);
    const pixels = await checkCover();
    assert.ok(pixels >= previous * 0.95, 'thumbnail expands without disappearing');
    previous = pixels;
  }
  await b.eval('openAnimations.forEach(a => a.play())');
  await b.waitFor(settled + ' && window.releaseSubtitle');
  assert.ok(await checkCover() >= previous * 0.95, 'thumbnail holds until media is ready');
  assert.equal(await b.eval('document.querySelector(".sf-preview-poster canvas")?.width'), 320);
  assert.ok(await b.eval('!!' + poster), 'cover survives slow subtitle load');
  await b.eval('releaseSubtitle()');
  await b.waitFor('video.readyState >= 2 && !video.seeking && !' + poster);
  assert.ok(Math.abs(await b.eval('video.currentTime') - 1.25) < 0.1);
  await b.eval('history.back()');
  const leave = await animations(1);
  assert.deepEqual(['track', 'list', 'tools'].map(n => leave.get('::view-transition-old(sf-' + n + ')')), [0,60,120]);
  await b.waitFor(home + ' && ' + settled);
  assert.equal(await b.eval('getComputedStyle(document.querySelector(".proj-card")).animationName'), 'none');
  await b.eval('window.releaseSubtitle = null');
  await click();
  await animations(2);
  await b.waitFor('window.releaseSubtitle', { interval: 20 });
  await b.eval('location.hash="#/home"');
  await animations(3);
  await b.waitFor(home + ' && ' + settled);
  await b.eval('releaseSubtitle(); document.body.dataset.motion="off"');
  await click();
  await b.waitFor('document.body.dataset.workspace === "editor"');
  assert.equal(await b.eval('events.length'), 4);
  assert.equal(await b.eval('!!document.querySelector("[data-flight-card],.sf-preview-poster")'), false);
  console.log('project-flight: opening, delayed seek, reverse, interruption and motion off passed');
}
try { await run(); } finally {
  if (b) { await b.send('Browser.close').catch(() => {}); b.close(); }
  await server.close();
}
