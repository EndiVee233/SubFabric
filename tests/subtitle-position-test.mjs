import assert from 'node:assert/strict';
import { AssDoc } from '../editor/js/ass.js';
import { buildWordSpecs } from '../editor/js/karaoke.js';
import { batchPositionLines, positionLines, moveLines, resetLines, positionChanges, commitPositions, positionText } from '../editor/js/subtitle-position.js';

const sample = String.raw`[Script Info]
PlayResX: 1280
PlayResY: 720
[V4+ Styles]
Format: Name, Fontsize, Alignment, MarginL, MarginR, MarginV
Style: Default,40,2,10,10,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 1,0:00:00.00,0:00:02.00,Default,A,0,0,100,,{\b1}你好
Dialogue: 0,0:00:00.00,0:00:01.00,Default,A,0,0,0,,{\c&HFF&}Hi{\c} there
Dialogue: 0,0:00:01.00,0:00:02.00,Default,A,0,0,0,,Hi {\c&HFF&}there{\c}`;
const doc = new AssDoc(sample);
const row = {zh:{events:doc.events.slice(0,1)},en:{events:doc.events.slice(1)}};
const lines = positionLines(doc,row);
assert.deepEqual(lines.map(l=>l.point),[{x:640,y:620},{x:640,y:680}]);
const original = doc.serialize();
moveLines(lines,'y',120,720);
moveLines(lines,'x',-125,1280);
assert.deepEqual(lines.map(l=>l.point),[{x:515,y:660},{x:515,y:720}]);
assert.equal(positionChanges(lines).size,3);
assert.equal(doc.serialize(),original);
assert.ok(commitPositions(doc,lines));
assert.ok(new AssDoc(doc.serialize()).events[2].text.startsWith('{\\pos(515,720)}'));
const specs = buildWordSpecs({...row.en, text:'Hi there',proto:{},words:[{s:0,e:1},{s:1,e:2}],start:0,end:2,highlightTag:'{\\c&HFF&}'});
assert.ok(specs.length >= 2 && specs.every(s=>s.text.startsWith('{\\pos(515,720)}')));
const reopen=()=>positionLines(doc,row);
let next=reopen();
resetLines(next,'x');
assert.ok(commitPositions(doc,next));
assert.deepEqual(reopen()[1].point,{x:640,y:720});
next=reopen();
resetLines(next,'y');
assert.ok(commitPositions(doc,next));
assert.equal(doc.serialize(),original);
assert.equal(positionText('{\\an7\\pos(2,3)\\b1}test',null),'{\\an7\\b1}test');
for (const tag of ['\\move(1,2,3,4)','\\p1','\\pos(0,0)\\pos(0,2)']) {
  row.zh.events[0].text='{'+tag+'}A';
  assert.ok(reopen()[0].locked);
}
row.zh.events[0].text='{\\an7}A';
assert.deepEqual(reopen()[0].point,{x:10,y:100});
next=reopen();
moveLines(next,'x',12,1280);
row.en.events[0].text='changed';
assert.throws(()=>commitPositions(doc,next));
assert.equal(doc.serialize(),original);
// 两行双语、独立中文及锁定行。批量处理不能改变未选语言或未改动的轴。
const batchDoc = new AssDoc(sample + String.raw`
Dialogue: 1,0:00:02.00,0:00:04.00,Default,B,0,0,150,,{\pos(100,240)\b1}第二行
Dialogue: 0,0:00:02.00,0:00:04.00,Default,B,0,0,0,,Second
Dialogue: 0,0:00:04.00,0:00:06.00,Default,B,0,0,0,,{\move(1,2,3,4)}动画
Dialogue: 0,0:00:06.00,0:00:08.00,Default,B,0,0,0,,独立中文`);
const sentence = (...ids) => ({events:ids.map(i=>batchDoc.events[i])});
const rows = [{zh:sentence(0),en:sentence(1,2)}, {zh:sentence(3),en:sentence(4)}, {zh:sentence(5)}, {zh:sentence(6)}];
const source = () => positionLines(batchDoc,rows[0]);
const batch = selected => batchPositionLines(batchDoc,rows,null,selected);
const clean = batchDoc.serialize();
let selected = source().slice(0,1);
moveLines(selected,'x',40,1280);
const pending = batch(selected);
assert.equal(positionChanges(pending).size,3);
assert.equal(batchDoc.serialize(),clean);
assert.ok(commitPositions(batchDoc,pending));
assert.equal(batchDoc.events[3].text,'{\\pos(680,240)\\b1}第二行');
assert.equal(batchDoc.events[4].text,'Second');
assert.equal(batchDoc.events[5].text,'{\\move(1,2,3,4)}动画');
assert.equal(batchDoc.events[6].text,'{\\pos(680,680)}独立中文');
assert.ok(commitPositions(batchDoc,batch(source())));
assert.equal(batchDoc.events[3].text,'{\\pos(680,620)\\b1}第二行');
selected = source();
moveLines(selected,'y',-100,720);
assert.ok(commitPositions(batchDoc,batch(selected)));
assert.equal(batchDoc.events[3].text,'{\\pos(680,520)\\b1}第二行');
for (const i of [1,2,4]) assert.ok(batchDoc.events[i].text.startsWith('{\\pos(640,580)}'));
selected = source();
resetLines(selected,'y');
commitPositions(batchDoc,batch(selected));
assert.equal(batchDoc.events[3].text,'{\\pos(680,570)\\b1}第二行');
selected = source();
resetLines(selected,'x');
resetLines(selected,'y');
assert.ok(commitPositions(batchDoc,batch(selected)));
assert.equal(batchDoc.serialize(),clean.replace('\\pos(100,240)',''));
console.log('PASS subtitle position');
