import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AssDoc } from '../editor/js/ass.js';
import { orderOverlappingBilingualCues } from '../editor/js/karaoke.js';
import { prepareAssPresentation } from '../editor/js/postprocess.js';

function makeAss(lines, alignment = 2) {
  const style = (name, color) =>
    'Style: ' + name + ',Arial,30,&H00' + color + ',&H00000000,&H00000000,&H00000000,' +
    '0,0,0,0,100,100,0,0,1,0,0,' + alignment + ',10,10,18,1';
  return [
    '\uFEFF[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 480', 'PlayResY: 270',
    '; SubFabricWordStyle: English', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('English', '0000FF'), style('Chinese', 'FF0000'),
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...lines, '',
  ].join('\r\n');
}

function event(start, end, style, name, text, layer = 0) {
  return 'Dialogue: ' + layer + ',0:00:' + start + ',0:00:' + end + ',' +
    style + ',' + name + ',0,0,0,,' + text;
}

const en1 = event('00.00', '05.50', 'English', 'en1', 'First original');
const zh1 = event('00.00', '05.50', 'Chinese', 'zh1', '{\\c&HFF0000&}中文 First');
const en2 = event('02.00', '04.50', 'English', 'en2', '{\\c&H00FF00&}Second original');
const zh2 = event('02.00', '04.50', 'Chinese', 'zh2', '{\\c&H00FFFF&}中文 Second');
const note = event('02.10', '02.90', 'Chinese', 'note', '{\\pos(50,50)}译注');
const names = (text) => new AssDoc(text).events.map(ev => ev.name);
const raw = makeAss([en1, en2, zh1, zh2]);
const expected = makeAss([en1, zh1, en2, zh2]);

assert.equal(prepareAssPresentation(raw, { enabled: false }), expected,
  'preview/export orders a legacy file even with effects disabled and preserves original bytes within each line');
assert.equal(orderOverlappingBilingualCues(expected), expected, 'normalization is idempotent');
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([zh2, zh1, en1, en2]))),
  ['en1', 'zh1', 'en2', 'zh2']);
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([en1, en2, note, zh1, zh2]))),
  ['en1', 'zh1', 'note', 'en2', 'zh2'], 'positioned event stays in its original slot');
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([en1, en2, zh1, zh2], 8))),
  ['zh1', 'en1', 'zh2', 'en2'], 'top-aligned events stack downwards');
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([en1, en2, zh1, zh2]
  .map(line => line.replace(',Chinese,', ',English,'))))), ['en1', 'zh1', 'en2', 'zh2'],
  'language can be identified even when both use the same style');

const adjacent = makeAss([zh1, en1, en2.replaceAll('02.00', '05.50').replace('04.50', '07.00'),
  zh2.replace('02.00', '05.50').replace('04.50', '07.00')]);
assert.equal(orderOverlappingBilingualCues(adjacent), adjacent, 'cues that meet at a boundary do not overlap');
const single = makeAss([zh1, en1]);
assert.equal(orderOverlappingBilingualCues(single), single, 'isolated cue retains the selected track order');
const layers = makeAss([zh1, en1, en2.replace('Dialogue: 0', 'Dialogue: 1'), zh2.replace('Dialogue: 0', 'Dialogue: 1')]);
assert.equal(orderOverlappingBilingualCues(layers), layers, 'independent ASS layers retain their authored order');

const slices = [
  event('00.00', '02.80', 'English', 'en1', '{\\c&H0000FF&}First{\\c} original'),
  event('02.80', '05.50', 'English', 'en1', 'First {\\c&H0000FF&}original{\\c}'),
];
const sliced = orderOverlappingBilingualCues(makeAss([...slices, en2, zh1, zh2]));
assert.equal(sliced, makeAss([...slices, zh1, en2, zh2]),
  'all word-highlight slices travel with their Chinese cue, retaining text and timing');

const simultaneousZh2 = zh2.replace('02.00', '00.00').replace('04.50', '05.50');
const simultaneousEn2 = [
  event('00.00', '02.00', 'English', 'en2', '{\\c&H00FF00&}Second{\\c} original'),
  event('02.00', '05.50', 'English', 'en2', 'Second {\\c&H00FF00&}original{\\c}'),
];
assert.equal(orderOverlappingBilingualCues(makeAss([...slices, ...simultaneousEn2, zh1, simultaneousZh2])),
  makeAss([...slices, zh1, ...simultaneousEn2, simultaneousZh2]),
  'simultaneous bilingual cues with separate word sequences remain distinct');

const filters = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', windowsHide: true });
if (filters.status !== 0 || !/\bass\s+V->V/.test(filters.stdout)) {
  console.log('SKIP: FFmpeg libass filter unavailable for pixel verification');
} else {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-overlap-order-'));
  try {
    const width = 480, height = 270, bytes = width * height * 3;
    const colors = [[0, 0, 255], [255, 0, 0], [255, 255, 0], [0, 255, 0]];
    function frameOrder(text, timeOffset, count = 1) {
      fs.writeFileSync(path.join(temp, 'cues.ass'), text);
      const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=480x270:r=2',
        '-vf', 'setpts=PTS+' + timeOffset + '/TB,ass=cues.ass', '-frames:v', String(count),
        '-threads:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { cwd: temp, maxBuffer: bytes * count + 16384, windowsHide: true });
      assert.equal(result.status, 0, String(result.stderr));
      assert.equal(result.stdout.length, bytes * count);
      return Array.from({ length: count }, (_, i) => {
        const frame = result.stdout.subarray(i * bytes, (i + 1) * bytes);
        const sums = colors.map(() => 0), pixels = colors.map(() => 0);
        for (let offset = 0; offset < bytes; offset += 3) {
          const c = colors.findIndex(([r, g, b]) => Math.abs(frame[offset] - r) < 35
            && Math.abs(frame[offset + 1] - g) < 35 && Math.abs(frame[offset + 2] - b) < 35);
          if (c >= 0) { sums[c] += Math.floor(offset / 3 / width); pixels[c]++; }
        }
        return ['zh1', 'en1', 'zh2', 'en2'].map((name, c) => ({ name, y: sums[c] / pixels[c] }))
          .filter(row => Number.isFinite(row.y)).sort((a, b) => a.y - b.y).map(row => row.name);
      });
    }
    const order = ['zh2', 'en2', 'zh1', 'en1'];
    assert.notDeepEqual(frameOrder(raw, 2)[0], order, 'seeking directly into the old order reproduces language grouping');
    assert.deepEqual(frameOrder(expected, 2)[0], order, 'seeking into an overlap retains Chinese-English pairs');
    assert.deepEqual(frameOrder(sliced, 0, 9).slice(4), Array.from({ length: 5 }, () => order),
      'continuous playback preserves the pairing across a word-slice boundary');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
console.log('PASS: Automatic bilingual overlap order');
