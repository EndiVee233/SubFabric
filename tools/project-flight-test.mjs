/* node tools/project-flight-test.mjs — Chromium + ffmpeg, disposable media and data. */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isolatedServer } from '../tests/helpers/isolated-server.mjs';
import { makeSyntheticAss } from '../tests/ass-fixture.mjs';
import { launch, sleep } from './lib/cdp.mjs';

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
    '-c:v','libvpx','-threads','2',file,'-frames:v','1',path.join(dir,'cover.png')], { windowsHide: true });
  fs.writeFileSync(path.join(dir, 'subtitle.ass'), makeSyntheticAss());
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, name: 'Flight', duration: 3,
    video: { path: file, name: 'test.webm' }, cover: { file: 'cover.png' },
    subtitle: { format: 'ass', file: 'subtitle.ass', name: 'subtitle.ass' } }));
} });
let b;
try {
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
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = cb => {
      const vt = start(cb);
      vt.ready.then(() => events.push(document.getAnimations().map(a => [a.effect.pseudoElement,a.effect.getTiming().delay]).filter(a=>a[0])), e => events.push(e.message));
      return vt;
    };
    const get = window.fetch;
    window.fetch = async (...args) => {
      if (args[0] === '/api/projects/p-flight/subtitle') await new Promise(r=>window.releaseSubtitle=r);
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
  await click();
  const enter = await animations(0);
  assert.deepEqual(['tools', 'list', 'track'].map(n => enter.get('::view-transition-new(sf-' + n + ')')), [100,180,260]);
  await b.waitFor(settled + ' && window.releaseSubtitle');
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
} finally {
  if (b) { await b.send('Browser.close').catch(() => {}); b.close(); }
  await server.close();
}
