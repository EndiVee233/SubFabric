import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const code = fs.readFileSync(new URL('../editor/js/main.js', import.meta.url), 'utf8');
const block = (first, end) => {
  const i = code.indexOf(first), j = code.indexOf(end, i);
  assert.ok(i >= 0 && j > i);
  return code.slice(i, j);
};
const video = new EventTarget();
const timeline = { setVideo() {}, setDuration(d) { this.duration = d; } };
const state = { project: { meta: { prepare: { duration: 2217.901 } } } };
let retry;
const noop = () => {};
const ctx = vm.createContext({
  video, timeline, state, tlDuration: {}, fmtTime: String, document: { hidden: false },
  stageHint: { classList: { add: noop } }, overlay: { fitToVideo: noop },
  setTimeout(fn) { retry = fn; }, clearTimeout: noop, toast: noop, waveLoadGen: 0,
  setPlaybackAudioMode: noop, stopWaveToast: noop, loadWaveformFromServer: noop,
});
vm.runInContext(block('function setTimelineDuration(', 'function loadVideoFile(') +
  block('function syncTimelineDuration()', "window.addEventListener('resize'"), ctx);
const url = '/api/media?path=test';
ctx.loadVideoUrl(url);
assert.equal(timeline.duration, 2217.901);
assert.equal(ctx.tlDuration.textContent, '2217.901');
video.duration = Infinity;
video.dispatchEvent(new Event('durationchange'));
assert.equal(timeline.duration, 2217.901);
retry();
assert.match(video.src, /&retry=/);
video.duration = 2218;
video.dispatchEvent(new Event('durationchange'));
assert.equal(timeline.duration, 2218);
ctx.loadVideoUrl(url);
const stale = retry;
state.project = { meta: {} };
ctx.loadVideoUrl(url);
stale();
assert.equal(video.src, url);
assert.equal(timeline.duration, 0);
video.readyState = 1;
video.duration = 100;
video.dispatchEvent(new Event('loadedmetadata'));
retry();
assert.equal(video.src, url);
assert.equal(timeline.duration, 100);
console.log('PASS project timeline metadata fallback, retry and switching');
