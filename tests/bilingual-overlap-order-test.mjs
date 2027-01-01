import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AssDoc } from '../editor/js/ass.js';
import { retimeAssRow, buildWordSpecs, speakerColorOf, analyzeKaraoke, overlappingSentences, orderOverlappingBilingualCues } from '../editor/js/karaoke.js';
import { prepareAssPresentation, stripEffectTagsSafe, cloneConfig, DEFAULT_POSTPROCESS_CONFIG } from '../editor/js/postprocess.js';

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

// 方案选“英文在上 / 中文在下”时，重叠组也必须按这个方向排，不能固定英文在下。
const zhBelow = makeAss([zh1, en1, zh2, en2]);
assert.equal(prepareAssPresentation(raw, { enabled: false }, null, 'en-top'), zhBelow,
  '中文在下的方案让重叠组排成英文在上、中文在下');
assert.deepEqual(names(orderOverlappingBilingualCues(raw, null, 'en-top')),
  ['zh1', 'en1', 'zh2', 'en2'], '显式方案优先于文件旧顺序');
assert.equal(prepareAssPresentation(raw, { enabled: false }, null, 'zh-top'), expected,
  '中文在上的方案保持原方向');
// 没有显式方案（服务端导出回退）时，按同一组里已有的中英先后保留方向。
assert.equal(orderOverlappingBilingualCues(zhBelow), zhBelow,
  '已按中文在下排好的重叠组重排后保持字节不变');
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([zh2, zh1, en1, en2]))),
  ['zh1', 'en1', 'zh2', 'en2'], '中文先写表示中文在下，按对重排后方向不变');
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([en1, en2, note, zh1, zh2]))),
  ['en1', 'zh1', 'note', 'en2', 'zh2'], 'positioned event stays in its original slot');
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([en1, en2, zh1, zh2], 8))),
  ['en1', 'zh1', 'en2', 'zh2'], 'top-aligned events keep English above and stack downwards');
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
const brief = en2.replace('04.50', '02.40');
for (const extra of [[], [zh1]]) {
  const input = makeAss([...slices, brief, ...extra]);
  const output = prepareAssPresentation(input, { enabled: false });
  assert.deepEqual(names(output), ['en1', 'en2', ...extra.map(() => 'zh1')]);
  assert.match(output, /\\kf?280}First .*\\kf?270}original/);
  assert.equal(orderOverlappingBilingualCues(output), output);
}
const touching = makeAss([...slices, event('05.50', '06.00', 'English', 'next', 'Next')]);
assert.equal(orderOverlappingBilingualCues(touching), touching);
const sliced = orderOverlappingBilingualCues(makeAss([...slices, en2, zh1, zh2]));
assert.deepEqual(names(sliced), ['en1', 'zh1', 'en2', 'zh2']);
assert.ok(sliced.includes('{\\k280}First {\\k270}original'));

const simultaneousZh2 = zh2.replace('02.00', '00.00').replace('04.50', '05.50');
const simultaneousEn2 = [
  event('00.00', '02.00', 'English', 'en2', '{\\c&H00FF00&}Second{\\c} original'),
  event('02.00', '05.50', 'English', 'en2', 'Second {\\c&H00FF00&}original{\\c}'),
];
assert.deepEqual(names(orderOverlappingBilingualCues(makeAss([...slices, ...simultaneousEn2, zh1, simultaneousZh2]))),
  ['en1', 'zh1', 'en2', 'zh2'],
  'simultaneous bilingual cues with separate word sequences remain distinct');

// Mixed cumulative and color slices must advance independently, even with repeated
// words and a translation containing only a name in Latin characters.
const config = cloneConfig(DEFAULT_POSTPROCESS_CONFIG);
config.enabled = true;
Object.assign(config.glow, { enabled: true, target: 'active_word', followRole: true });
const targets = { zh: 'Chinese', en: 'English' };
const multi = (count, chain = false) => makeAss(Array.from({ length: count }, (_, i) => {
  const from = chain ? '0' + i * 2 + '.00' : '00.00';
  const to = chain ? '0' + (i * 2 + 3) + '.00' : '03.00';
  return [
    event(from, to, 'English', 'cue' + i, '{\\kf100}First {\\K100}word{\\k100}'),
    event(from, to, 'Chinese', 'cue' + i, '中文字幕'),
  ];
}).flat());
const wide = multi(2).replaceAll('First', 'Long English dialogue without horizontal compression');
const fitted = prepareAssPresentation(wide, config, targets);
assert.doesNotMatch(fitted, /\\fscx/i);
const fittedRows = new AssDoc(fitted).events.filter(ev => ev.style === 'English');
assert.equal(fittedRows.length, 2);
assert.doesNotMatch(fitted, /sfSize1|\\fs\d+/);
assert.ok(fittedRows.every(ev => ev.text.includes('{sfWrap1}\\N')));
assert.doesNotMatch(stripEffectTagsSafe(fitted).text, /sfWrap1|\\N/);
const tripleWide = multi(3).replace('First', 'Long English dialogue without horizontal compression');
const wrapped = new AssDoc(prepareAssPresentation(tripleWide, { ...config, compactOverlap: true }, targets)).events;
assert.equal(wrapped.length, 6);
assert.ok(wrapped.every(ev => ev.text.includes('{sfSize1}{\\fs24}')));
assert.equal(wrapped.filter(ev => ev.text.includes('{sfWrap1}')).length, 1);
const laneY = wrapped.map(ev => Number(ev.text.match(/\\pos\(\d+,(\d+)\)/)[1]));
assert.ok(Math.abs(laneY[0] - laneY[1]) >= 48, 'reserve height for every English line');
assert.equal(prepareAssPresentation(fitted, config, targets), fitted);
const compactConfig = cloneConfig(config);
compactConfig.compactOverlap = true;
for (const count of [2, 3, 4]) {
  const src = multi(count);
  const plain = prepareAssPresentation(src, { enabled: false }, targets);
  assert.doesNotMatch(plain, /sfSize1/, 'default compactOverlap=false keeps original font size');
  const compactPlain = prepareAssPresentation(src, { enabled: false, compactOverlap: true }, targets);
  const events = new AssDoc(compactPlain).events;
  assert.equal(events.length, 2 * count);
  assert.equal(events.filter(ev => ev.text.includes('{sfSize1}{\\fs24}')).length, count >= 3 ? 2 * count : 0);
  assert.ok(events.filter(ev => ev.style === 'English').every(ev => ev.text.includes('{\\k100}First {\\k100}word')));
  assert.doesNotMatch(compactPlain, /sfGlow1/);
  const lit = prepareAssPresentation(src, compactConfig, targets);
  assert.equal(new AssDoc(lit).events.filter(ev => ev.text.includes('{sfGlow1}')).length, count);
  assert.equal(prepareAssPresentation(lit, compactConfig, targets), lit);
  assert.equal(prepareAssPresentation(lit, { enabled: false, compactOverlap: true }, targets), compactPlain);
  assert.equal(stripEffectTagsSafe(lit).text, orderOverlappingBilingualCues(src));
}
assert.doesNotMatch(prepareAssPresentation(multi(3, true), compactConfig, targets), /sfSize1/,
  'three chained cues with only two simultaneous rows keep their font sizes');
const soloSweep = makeAss([event('00.00', '03.00', 'English', 'solo', '{\\kf100}One {\\K200}cue')]);
assert.equal(prepareAssPresentation(soloSweep, { enabled: false }, targets), soloSweep);
const soloGlow = prepareAssPresentation(makeAss([...slices, brief]), config, targets);
assert.deepEqual(names(soloGlow), ['en1', 'en2'], 'active glow must not split an overlapping English sentence');
const duet = makeAss([...slices, ...simultaneousEn2]);
assert.deepEqual(names(orderOverlappingBilingualCues(duet)), ['en1', 'en2']);
assert.ok(soloGlow.includes('{sfGlow1}'));
const growOnly = cloneConfig(config);
growOnly.glow.enabled = false;
growOnly.grow = { enabled: true, scale: 125 };
const grown = prepareAssPresentation(makeAss([...slices, ...simultaneousEn2, zh1, simultaneousZh2]), growOnly, targets);
assert.equal(grown.split('\n').filter(l => l.includes('sfGlow1') && l.includes('\\fscx125')).length, 2);
const nested = makeAss([...slices, ...simultaneousEn2.map(l => l.replace('00.00', '01.00').replace('05.50', '04.00')),
  zh1, simultaneousZh2.replace('00.00', '01.00').replace('05.50', '04.00')]);
const parsedOverlap = analyzeKaraoke(new AssDoc(nested)).sentences.filter(s => s.style === 'English');
assert.equal(overlappingSentences(parsedOverlap).size, 2);
assert.equal(prepareAssPresentation(nested, config, targets).split('\n').filter(l => l.includes('sfGlow1')).length, 2);
const repeated = slices.map(s => s.replace('original', 'First'));
const bilingual = [
  ...repeated, event('00.00', '05.50', 'English', 'en2', '{\\k200}Second {\\k350}original'),
  zh1.replace('zh1', 'en1').replace('中文 First', '[A] Bob'),
  simultaneousZh2.replace('zh2', 'en2').replace('中文 Second', '[B] 第二句'),
];
const mixed = makeAss([...bilingual,
  event('07.00', '08.00', 'English', 'en1', '{\\c&H0000FF&}First{\\c} original'),
  event('08.00', '09.00', 'English', 'en1', 'First {\\c&H0000FF&}original{\\c}'),
  event('07.00', '09.00', 'Chinese', 'en1', '{\\c&HFF0000&}[A] 中文'),
]);
// Run the real track commands on a mixed document, including reload between toggles.
const source = fs.readFileSync(new URL('../editor/js/main.js', import.meta.url), 'utf8');
const commands = source.slice(source.indexOf('function currentKaraokeStyle('), source.indexOf('/* 「设置 → 高级字幕操作」里的「逐词字幕样式」弹窗'));
const state = { format: 'ass', assStyleTargets: targets, assDoc: new AssDoc(mixed) };
const noop = () => {};
const ui = vm.createContext({ state, overlappingSentences, buildWordSpecs, speakerColorOf,
  K_STYLE_META: 'SubFabricKaraokeStyle', ASS_K_BASE_META: 'SubFabricKBaseColor',
  kBaseDefaultHex: () => '#888888', kSweepDefault: () => false, assPlayer: { updateNow: noop },
  toast: noop, rebuildItemsAndLanes: noop, clearEditPreview: noop, setAssStyleControls: noop });
vm.runInContext(commands, ui);
for (const target of ['k', 'color', 'k', 'color']) {
  state.kar = analyzeKaraoke(state.assDoc);
  ui.convertKaraokeStyle(target);
  state.assDoc = new AssDoc(state.assDoc.serialize());
  state.kar = analyzeKaraoke(state.assDoc);
  assert.equal(ui.currentKaraokeStyle(), target);
  const english = state.kar.sentences.filter(s => s.style === 'English');
  assert.equal(english.length, 3);
  assert.deepEqual(english.map(s => s.karStyle === 'k'), [true, true, target === 'k']);
  assert.equal(english[0].words[1].s, 2.8);
}
// Separate a persisted overlap by dragging one line. Both it and the stationary
// neighbour return to color at the touching boundary, unless the track is k.
for (const mode of ['color', 'k']) {
  state.assDoc = new AssDoc(mixed);
  state.assDoc.setScriptInfoComment('SubFabricKaraokeStyle', mode);
  state.kar = analyzeKaraoke(state.assDoc);
  ui.convertKaraokeStyle(mode);
  ui.refreshOverlapStyle();
  const pair = state.kar.sentences.filter(s => s.style === 'English' && s.start === 0);
  const moving = pair[1];
  const zh = state.kar.sentences.find(s => s.style === 'Chinese' && s.events[0].name === 'en2');
  retimeAssRow(state.assDoc, { en: moving, zh }, 5.5, 7);
  ui.refreshOverlapStyle();
  assert.deepEqual(pair.map(s => s.karStyle), [mode, mode]);
  assert.equal(moving.events[0].start, 5.5);
  assert.equal(moving.events.at(-1).end, 7);
  const saved = analyzeKaraoke(new AssDoc(state.assDoc.serialize())).sentences.filter(s => s.style === 'English');
  assert.deepEqual(saved.map(s => s.karStyle === 'k'), [mode === 'k', mode === 'k', mode === 'k']);
}
// Three-mode switching: color <-> k (\k word) <-> kf (\kf letter sweep), plus applyActiveWordStyle for insert/rerecog.
{
  state.assDoc = new AssDoc(mixed);
  state.kar = analyzeKaraoke(state.assDoc);
  ui.convertKaraokeStyle('k');
  assert.equal(ui.currentKaraokeMode(), 'k');
  let en = state.kar.sentences.filter(s => s.style === 'English');
  assert.ok(en.every(s => s.karStyle === 'k' && s.kTag === '\\k'));
  ui.convertKaraokeStyle('kf');
  assert.equal(ui.currentKaraokeMode(), 'kf');
  en = state.kar.sentences.filter(s => s.style === 'English');
  assert.ok(en.every(s => s.karStyle === 'k' && s.kTag === '\\kf'));
  const fresh = { style: 'English', words: [{ w: 'hello', s: 10, e: 11 }] };
  ui.applyActiveWordStyle(fresh, state);
  assert.equal(fresh.karStyle, 'k');
  assert.equal(fresh.kTag, '\\kf');
  ui.convertKaraokeStyle('k');
  const freshWord = { style: 'English', words: [{ w: 'world', s: 12, e: 13 }] };
  ui.applyActiveWordStyle(freshWord, state);
  assert.equal(freshWord.karStyle, 'k');
  assert.equal(freshWord.kTag, '\\k');
  ui.convertKaraokeStyle('color');
  assert.equal(ui.currentKaraokeMode(), 'color');
  const freshColor = { style: 'English', words: [{ w: 'plain', s: 14, e: 15 }] };
  ui.applyActiveWordStyle(freshColor, state);
  assert.equal(freshColor.karStyle, 'color');
}
// UI wiring: centered #btn-k-style, 3-option #k-style-overlay with active disabled, right-click menus cleaned.
{
  const html = fs.readFileSync(new URL('../editor/studio.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../editor/css/studio.css', import.meta.url), 'utf8');
  assert.match(html, /id="btn-k-style"[^>]*><span id="btn-k-style-label">逐词字幕样式<\/span>/);
  assert.doesNotMatch(html, /data-act="karaoke-style"/);
  assert.match(html, /id="k-style-overlay"[\s\S]*data-kstyle="color"[\s\S]*data-kstyle="k"[\s\S]*data-kstyle="kf"/);
  assert.match(css, /\.editor-advanced-actions-grid #btn-k-style\s*\{\s*justify-content:\s*center;\s*text-align:\s*center;\s*\}/);
  assert.match(source, /function addRecognizedRow[\s\S]{0,1600}applyActiveWordStyle\(en, draft\)/);
  assert.match(source, /function createRowAt[\s\S]{0,1200}applyActiveWordStyle\(appendSentence/);
}
const rendered = prepareAssPresentation(mixed, config, targets);
const lit = new AssDoc(rendered).events.filter(ev => ev.style === 'English');
const highlights = t => lit.filter(ev => ev.start <= t && t < ev.end)
  .map(ev => [...new Set([...ev.text.matchAll(/\\4c&H(\w{6})&/g)].map(m => m[1]))]);
assert.equal(lit.length, 4);
assert.deepEqual(lit.slice(0, 2).map(e => [e.start, e.end]), [[0, 5.5], [0, 5.5]]);
assert.ok(lit[0].text.includes('\\t(2799,2800,'));
assert.equal((lit[0].text.match(/\\t\(/g) || []).length, 1);
assert.ok(lit[1].text.includes('\\t(1999,2000,'));
assert.equal(new Set(new AssDoc(rendered).events.slice(0, 4).map(e => e.text.match(/\\pos\([^)]+\)/)[0])).size, 4);
assert.deepEqual(highlights(3), [['FF0000'], ['00FFFF']]);
assert.equal(highlights(8.5)[0].length, 1, 'isolated color slices remain single-word');
assert.equal(stripEffectTagsSafe(rendered).text, orderOverlappingBilingualCues(mixed));
assert.equal(prepareAssPresentation(rendered, config, targets), rendered);
// Give libass a real border to blur, otherwise it blurs the fill itself.
const bordered = makeAss([...slices, en2, zh1, zh2]).replaceAll(',1,0,0,2,10,10,18,1', ',1,2,0,2,10,10,18,1');
const colorOnly = prepareAssPresentation(bordered, config, targets);
assert.ok(colorOnly.includes('{\\k280}') && !colorOnly.includes('{sfK1:'),
  'color-only documents collapse overlapping words with a letter-level sweep');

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
    assert.deepEqual(frameOrder(colorOnly, 0, 9).slice(4), Array.from({ length: 5 }, () => order),
      'animated glow keeps the same four bands during continuous playback');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
// Pure-Latin translation track lines without a [speaker] prefix (e.g. a player name)
// must stay classified as 'zh' when zh/en live on distinct styles — otherwise a single
// bilingual cue gets misread as an English-English overlap and collapsed into \k.
{
  const latinZhCue = makeAss([
    event('01.00', '01.40', 'English', 'en1', '{\\c&H00FF00&}Train,{\\c} terrain, terrain.'),
    event('01.40', '01.90', 'English', 'en1', 'Train, {\\c&H00FF00&}terrain,{\\c} terrain.'),
    event('01.90', '02.35', 'English', 'en1', 'Train, terrain, {\\c&H00FF00&}terrain.{\\c}'),
    event('01.00', '02.35', 'Chinese', 'zh1', 'Terrain Terrain Terrain'),
  ]);
  assert.equal(orderOverlappingBilingualCues(latinZhCue, null, 'zh-top'), latinZhCue,
    'single bilingual cue with pure-Latin translation must not collapse into \\k');
  assert.equal(orderOverlappingBilingualCues(latinZhCue, null, 'en-top'), latinZhCue,
    'single bilingual cue with pure-Latin translation stays untouched under en-top');
  const renderedLatinZh = prepareAssPresentation(latinZhCue, config, targets, 'en-top');
  assert.doesNotMatch(renderedLatinZh, /\\k\d+|sfGlow1/,
    'prepareAssPresentation must not treat pure-Latin translation as overlapping English');
  assert.equal(new AssDoc(renderedLatinZh).events.filter(ev => ev.style === 'English').length, 3,
    'color word slices remain intact');

  // Genuine overlap containing a pure-Latin translation must still pair both cues cleanly.
  const latinZhOverlap = makeAss([
    event('01.00', '01.40', 'English', 'en1', '{\\c&H00FF00&}Train,{\\c} terrain.'),
    event('01.40', '02.35', 'English', 'en1', 'Train, {\\c&H00FF00&}terrain.{\\c}'),
    event('01.00', '02.35', 'Chinese', 'zh1', 'Terrain Terrain'),
    event('01.20', '02.60', 'English', 'en2', '{\\k50}Hello {\\k90}world'),
    event('01.20', '02.60', 'Chinese', 'zh2', '你好世界'),
  ]);
  assert.deepEqual(names(orderOverlappingBilingualCues(latinZhOverlap, null, 'zh-top')), ['en1', 'zh1', 'en2', 'zh2']);
  assert.deepEqual(names(orderOverlappingBilingualCues(latinZhOverlap, null, 'en-top')), ['zh1', 'en1', 'zh2', 'en2']);
  const placedLatinZh = new AssDoc(prepareAssPresentation(latinZhOverlap, config, targets, 'en-top')).events;
  assert.equal(new Set(placedLatinZh.map(ev => ev.text.match(/\\pos\([^)]+\)/)?.[0]).filter(Boolean)).size, 4,
    'genuine overlap with pure-Latin translation gets 4 distinct \\pos bands');

  // Custom non-standard style names passed via styleTargets also prevent false overlap.
  const customCue = latinZhCue.replaceAll('Chinese', 'MyTrans').replaceAll('English', 'MyOrig');
  assert.equal(prepareAssPresentation(customCue, { enabled: false }, { zh: 'MyTrans', en: 'MyOrig' }, 'en-top'),
    customCue, 'explicit styleTargets prevent pure-Latin false overlap on custom style names');
  const customGlow = prepareAssPresentation(customCue, config, { zh: 'MyTrans', en: 'MyOrig' }, 'en-top');
  assert.doesNotMatch(customGlow, /\\k\d+|sfGlow1/,
    'explicit styleTargets keep normal active-word glow without \\k collapse');
  assert.equal(new AssDoc(customGlow).events.filter(ev => ev.style === 'MyOrig').length, 3);
}
console.log('PASS: Automatic bilingual overlap order');
