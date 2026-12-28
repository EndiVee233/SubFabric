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
