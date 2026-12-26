import assert from 'node:assert/strict';
import { makeSyntheticAss } from './ass-fixture.mjs';
import { AssDoc } from '../editor/js/ass.js';
import { analyzeKaraoke, buildAnchorText, pairRows, clearRoleAnnotations, withRoleColor, recolorRoleInRows,
  restoreDraftSpeakerLabels, setSpeakerTagInText } from '../editor/js/karaoke.js';

const sample = makeSyntheticAss().split('\n');
let index = 0;
const source = sample.map(line => {
  if (!line.startsWith('Dialogue:')) return line;
  const n = Math.floor(index++ / 7);
  if (n > 2) return line;
  const name = ['Alice', 'Bob', 'ALICE'][n];
  line = line.replace(',,0,0,0,,', ',' + name + ',0,0,0,,');
  if (line.includes(',中文字幕,')) line = line.replace('第 ', '{\\an8\\c&H112233&\\bord3}[' + name + '] 第 ');
  return line;
}).join('\n');
function parse(text) {
  const doc = new AssDoc(text);
  const kar = analyzeKaraoke(doc);
  return { doc, kar, rows: pairRows(kar.sentences, kar.wordStyle) };
}
const { doc, kar, rows } = parse(source);
assert.equal(rows.length, 60);
const timing = () => doc.events.map(e => [e.start, e.end, e.style, e.layer]);
const words = () => rows.flatMap(r => r.en.events.map(e => e.text));
const times = timing(), spans = words();
assert.equal(clearRoleAnnotations(doc, rows, 'alice'), 2);
for (const n of [0, 2]) {
  const { zh, en, speaker } = rows[n];
  assert.equal(speaker, '');
  assert.equal(zh.events[0].text, '{\\an8\\bord3}第 ' + (n + 1) + ' 句中文台词');
  assert.equal(zh.color, null);
  for (const s of [zh, en]) {
    assert.equal(s.proto.name, '');
    assert.ok(s.events.every(ev => ev.name === ''));
  }
}
assert.equal(rows[1].speaker, '[Bob]');
assert.equal(rows[1].zh.events[0].text, '{\\an8\\c&H112233&\\bord3}[Bob] 第 2 句中文台词');
assert.equal(clearRoleAnnotations(doc, rows, 'alice'), 0);
assert.equal(clearRoleAnnotations(doc, rows), 1);
assert.equal(clearRoleAnnotations(doc, rows), 0);
assert.deepEqual(timing(), times);
assert.deepEqual(words(), spans);
const reopened = parse(doc.serialize());
assert.ok(reopened.rows.every(row => !row.speaker));
assert.equal(restoreDraftSpeakerLabels(doc, kar.sentences, kar.wordStyle, { diarize: true }), 0);

// 指定角色、再改色、保存重开，删除后原来的主色和正文内的色标均应保留。
const original = '{\\an7\\1c&H223344&}正文 [旁白] {\\c&H00FF00&}重点{\\c}';
const tagged = withRoleColor(setSpeakerTagInText(original, '[Lin]'), '010203', true);
const custom = parse(makeSyntheticAss().replace('第 1 句中文台词', tagged));
assert.equal(recolorRoleInRows(custom.doc, custom.rows, ['Lin'], '#aa9900'), 1);
const edited = custom.rows[0].zh.events[0];
custom.doc.setEventText(edited, buildAnchorText(edited.text, '[Lin] 正文 [旁白] {\\c&H00FF00&}重点{\\c}'));
const saved = parse(custom.doc.serialize());
assert.equal(clearRoleAnnotations(saved.doc, saved.rows), 1);
assert.equal(saved.rows[0].zh.events[0].text, original);
const nested = parse(makeSyntheticAss().replace('第 1 句中文台词', '{\\pos(30,50)\\1c&H00123456&}[Alice] {\\c&H123456&}保留{\\c}'));
assert.equal(clearRoleAnnotations(nested.doc, nested.rows), 1);
assert.equal(nested.rows[0].zh.events[0].text, '{\\pos(30,50)}{\\c&H123456&}保留{\\c}');
console.log('Role removal passed: matching labels, word events, styles, timestamps and reopen');
