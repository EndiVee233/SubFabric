import assert from 'node:assert/strict';
import { pq, pixel } from '../editor/js/hdr-curve.js';
import { clipData, luminance, monitorFrame } from '../editor/js/hdr-monitor.js';
import hdr from '../editor/hdr-export.js';

const values = [0, 5, 50, 150, 300, 500, 800, 1500];
const codes = values.map((n) => Math.round(pq(n) * 1023));
const rgb = Uint16Array.from([...codes, ...codes, ...codes]);
const pixels = new Uint8ClampedArray(values.length * 4);
const trace = new Uint16Array(128 * values.length);
for (const [i, v] of values.entries()) assert.ok(Math.abs(luminance(codes[i]) - v) < 0.01 * v + 0.01);
const max = monitorFrame(rgb, pixels, 203, 1000, true, trace, values.length);
assert.ok(max > 1490 && max < 1510);
assert.equal(
  trace.reduce((x, y) => x + y, 0),
  values.length
);
assert.equal(trace[7], 1);
assert.equal(trace[127 * values.length], 1);
assert.deepEqual([...pixels.slice(12, 16)], [56, 188, 130, 255]);
assert.deepEqual([...pixels.slice(-4)], [255, 255, 255, 255]);
monitorFrame(rgb, pixels, 203, 1000, false, null, values.length);
for (let i = 4; i < pixels.length; i += 4) assert.ok(pixels[i] >= pixels[i - 4]);
assert.equal(pixels[0], 0);
assert.equal(hdr.pixel, pixel);
const bytes = new Uint8Array(1 + rgb.byteLength + 24);
bytes.set(new Uint8Array(rgb.buffer), 1);
const info = { count: 1, sw: 4, sh: 2, video: 1, rgb: rgb.byteLength };
const sample = clipData(bytes.buffer, info);
assert.deepEqual(sample.frame(0).pq, rgb);
assert.equal(sample.blob.type, 'video/webm');
assert.throws(() => clipData(bytes.buffer.slice(1), info));
console.log('PQ decoding, waveform, false color, SDR mapping and clip alignment passed');

// Neutral probes and compensation use the same PQ path as the preview.
const sim = n => {
  const triplet = new Uint16Array(3).fill(Math.round(pq(n) * 1023));
  const rgba = new Uint8ClampedArray(4);
  const peak = monitorFrame(triplet, rgba, 203, 1000, false, null, 1, true);
  assert.ok(Math.abs(peak - n) < 1 + n * 0.01);
  assert.equal(rgba[0], rgba[2]);
  return rgba[0];
};
for (const [n, code] of [[0,0], [7.27,49], [37.95,98], [126.64,159], [395.16,215], [646.24,235]])
  assert.ok(Math.abs(sim(n) - code) <= 2);
const base = hdr.settings({peak:1000, zh:300});
const boosted = {...base, biliEnabled:true};
const gray = [0.5,0.5,0.5];
assert.ok(pixel(gray, boosted)[0] > pixel(gray, base)[0]);
assert.deepEqual(pixel(gray, {...boosted,biliStrength:0}), pixel(gray,base));
assert.deepEqual(pixel([1,1,1], boosted), pixel([1,1,1], base));
for (const biliPeak of [true, false]) for (const zones of [[40,90,20],[100,0,100],[0,100,0]]) {
  const [biliDark,biliMid,biliBright] = zones;
  let prev = 0;
  for (let i = 0; i <= 1024; i++) {
    const v = pixel(Array(3).fill(i/1024), {...boosted,biliStrength:100,biliDark,biliMid,biliBright,biliPeak})[0];
    assert.ok(v >= prev - 1e-10 && v <= pq(1000)+1e-10);
    prev = v;
  }
}
const ass = '[Events]\nFormat: Style, Text\nDialogue: Chinese,中文';
assert.equal(hdr.mapAss(ass,boosted),hdr.mapAss(ass,base));
assert.notEqual(hdr.mapAss(ass,{...boosted,biliSubs:false}),hdr.mapAss(ass,base));
assert.throws(() => hdr.settings({biliDark:101}));
