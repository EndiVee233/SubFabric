/* 翻译不可用时重新识别只回英文：手动补写中文并回车必须落盘。
 * node tests/missing-zh-edit-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { AssDoc, findStyleForLang } from '../editor/js/ass.js';
import * as karaoke from '../editor/js/karaoke.js';
import { escapeAssUser } from '../editor/js/segment.js';

const styles = '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
  + 'Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1\n'
  + 'Style: 中文,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1\n';
const head = '[Script Info]\nTitle: missing zh\n' + styles + '[Events]\n'
  + 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
const dialogue = (style, text, start = '0:00:01.00', end = '0:00:03.00') =>
  `Dialogue: 0,${start},${end},${style},,0,0,0,,${text}`;
// 六个逐词切片 = analyzeKaraoke 识别逐词样式所需的最小规模
const wordCues = ['They', 'offered', 'me', 'hospitality', 'here', 'today']
  .map((w, i) => dialogue('Default', `{\\c&H00FF00&}${w}{\\c}`,
    `0:00:0${1 + Math.floor(i / 2)}.00`, `0:00:0${2 + Math.floor(i / 2)}.50`));

const main = fs.readFileSync(new URL('../editor/js/main.js', import.meta.url), 'utf8');
const fn = name => {
  const start = main.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' exists');
  return main.slice(start, main.indexOf('\n}', start) + 2);
};
const extracted = fn('applyAssRow') + '\n' + fn('appendSentence') + '\n' + main.match(/const escAss = .*;/)[0];

function runCase(label, extraEvents) {
  const doc = new AssDoc(head + extraEvents.join('\n') + '\n' + wordCues.join('\n'));
  const model = karaoke.analyzeKaraoke(doc);
  assert.equal(model.wordStyle, 'Default', label + ': word style detected');
  const en = model.sentences.find(s => s.style === 'Default');
  assert.ok(en && en.words.length, label + ': English word sentence present');
  // 模拟“翻译不可用”：这一行没有中文句子（pairRows 把逐词句单列成行）。
  const row = karaoke.pairRows(model.sentences, 'Default').find(r => !r.zh && r.en);
  assert.ok(row, label + ': English-only row from re-recognition');
  const state = {
    format: 'ass', assDoc: doc,
    kar: { ...model, wordStyle: 'Default', rows: [row] },
  };
  const context = vm.createContext({ ...karaoke, state, findStyleForLang, escapeAssUser,
    logOp() {}, fmtTime: String, previewTrack: null, clearEditPreview() {}, editRowVisible: () => true,
    assPlayer: { updateNow() {} }, pendingPlaybackRows: new Set() });
  vm.runInContext(extracted, context);
  context.item = { ref: row };
  vm.runInContext("applyAssRow(item, 1, 3, '他们热情款待了我\\nThey offered me hospitality');", context);

  assert.ok(row.zh, label + ': Chinese sentence was created');
  assert.equal(row.zh.style, '中文', label + ': uses the draft Chinese style');
  assert.equal(row.zh.text, '他们热情款待了我', label + ': typed Chinese persisted in model');
  assert.equal(en.text, 'They offered me hospitality', label + ': English commit still works');
  assert.equal(row.zh.events.length, 1, label + ': exactly one anchor event');
  assert.equal(row.zh.events[0].start, 1, label + ': event timing written');
  assert.equal(row.zh.events[0].end, 3, label + ': event timing written');

  const reloaded = karaoke.analyzeKaraoke(new AssDoc(doc.serialize()));
  const zhReloaded = reloaded.sentences.find(s => s.style === '中文');
  assert.ok(zhReloaded, label + ': Chinese event survives serialize/reload');
  assert.equal(zhReloaded.text, '他们热情款待了我', label + ': round-trip text intact');
}

console.log('== 缺中文行手动补写 ==');
// ① 稿件里还有别的中文行 → 直接沿用那份样式
runCase('有其它中文行可取样式', [dialogue('中文', '已有的一句中文', '0:00:10.00', '0:00:12.00')]);
// ② 整轨只剩英文 → 按样式名线索找到中文轨
runCase('只有英文行、按样式名找中文轨', []);
console.log('missing-zh-edit: 2 cases passed');
