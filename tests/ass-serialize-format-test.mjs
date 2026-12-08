/**
 * ASS 写出去的形状：字幕区不留空白行、文件末尾一定有行尾。
 *
 * 来源是「稿件 480 的 ASS 格式复现记录」里的两个检查点：
 *   ① `[Events]` 段的 Dialogue 之间多出一条 0 字节裸行（报告里写作"纯 LF 记录"）；
 *   ② 最后一条 Dialogue 的结尾没有写出换行（报告里写作"末行缺 LF"）。
 * 这两条每次保存都会被原样带进下一版，逐版本比对（v6965 / v6966 / v7038 / v7057 …）
 * 都能看到，所以钉在这里：AssDoc.serialize() 与预览快照走同一套 joinAssLines()。
 *
 * 同时守住不能改坏的东西：段间空行（[Script Info] 与 [V4+ Styles] 之间）要保留、
 * 事件条数/时间/文本一律不动、序列化幂等（再解析再序列化逐字相同）。
 */
import assert from 'node:assert/strict';
import { AssDoc } from './jsmod/ass.js';
import { buildCleanAss, buildLangAss, buildSpeakerAss, analyzeKaraoke } from './jsmod/karaoke.js';

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
};

/* 复刻"毛病稿"的形状：字段区有段间空行（正常）、[Events] 里两条 Dialogue 之间夹一条
 * 0 字节裸行、且整份文件末尾没有换行。 */
const BAD = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'PlayResX: 1920',
  'PlayResY: 1080',
  'WrapStyle: 3',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Default,Arial,65,&H00FFFFFF,&H0000FFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,3,2,20,20,120,1',
  'Style: 中文字幕,Arial,65,&H00FFFFFF,&H0000FFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3.0,2,2,10,10,125,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Dialogue: 0,2:41:01.77,2:41:01.87,Default,eggchan,0,0,0,,Okay, so I think {\\c&HFFFFFF&}we{\\c} just got checkmated.',
  '',
  'Dialogue: 0,2:41:01.87,2:41:01.91,Default,eggchan,0,0,0,,Okay, so I think we just got checkmated.',
  'Dialogue: 0,2:41:01.91,2:41:02.05,Default,eggchan,0,0,0,,Okay, so I think we {\\c&HFFFFFF&}just{\\c} got checkmated.',
  'Dialogue: 0,2:41:01.05,2:41:02.71,中文字幕,eggchan,0,0,0,,{\\c&HFF8000&}[eggchan] 好吧 我觉得我们刚被将死了',
].join('\r\n');          // ← 末尾没有换行，正是报告里的"缺 LF"

const doc = new AssDoc(BAD);
const out = doc.serialize();
const lines = out.split('\r\n');

console.log('== ① [Events] 段内不留空白行 ==');
const eventsAt = lines.findIndex(l => l.trim() === '[Events]');
/* 末段那个空串是"文件以行尾结尾"在 split 后的自然产物，不算一条空白行 → 排掉 */
const blankInEvents = lines.slice(eventsAt, -1).filter(l => !l.trim());
ok(eventsAt >= 0, '找到 [Events] 段');
ok(blankInEvents.length === 0, '字幕区没有 0 字节裸行', JSON.stringify(blankInEvents));

console.log('== ② 文件末尾有行尾 ==');
ok(out.endsWith('\r\n'), '序列化结果以行尾结束', JSON.stringify(out.slice(-24)));
ok(out.split('\r\n').at(-1) === '', 'split 后最后一段为空（说明确实以行尾收尾）');

console.log('== 不该被改坏的部分 ==');
ok(lines.filter(l => l.startsWith('Dialogue:')).length === 4, '事件条数不变',
  String(lines.filter(l => l.startsWith('Dialogue:')).length));
ok(lines.slice(0, eventsAt).filter(l => l === '').length === 2, '段间空行保留',
  JSON.stringify(lines.slice(0, eventsAt)));
const srcEvents = BAD.split('\r\n').filter(l => l.startsWith('Dialogue:'));
ok(JSON.stringify(lines.filter(l => l.startsWith('Dialogue:'))) === JSON.stringify(srcEvents),
  '每条 Dialogue 逐字不变（时间/样式/文本/色标都不动）');
ok(doc.events.length === 4, '解析出的事件数正确', String(doc.events.length));

console.log('== ③ 幂等：再解析再序列化逐字相同 ==');
const again = new AssDoc(out).serialize();
ok(again === out, 'serialize 幂等');

console.log('== ④ 预览快照同样收敛（它另走预览通道，不能漏）==');
const preview = doc.previewSentence(doc.events[0], doc.events[0].text);
const pLines = preview.split(/\r\n/);
const pEventsAt = pLines.findIndex(l => l.trim() === '[Events]');
ok(pEventsAt >= 0, '预览快照里有 [Events] 段');
ok(pLines.slice(pEventsAt, -1).every(l => l.trim()), '预览快照的字幕区也没有空白行');
ok(preview.endsWith('\r\n'), '预览快照以行尾结束');

console.log('== ⑤ 导出文件末尾同样有行尾 ==');
const kar = analyzeKaraoke(doc);
ok(kar.sentences.length > 0, '逐词句解析成功（导出用例成立）', String(kar.sentences.length));
for (const [name, text] of [
  ['干净版', buildCleanAss(doc, kar.sentences)],
  ['按角色', buildSpeakerAss(doc, kar.sentences)],
  ['仅中文', buildLangAss(doc, kar.sentences, kar.wordStyle, 'zh')],
  ['仅英文', buildLangAss(doc, kar.sentences, kar.wordStyle, 'en')],
]) {
  ok(text.endsWith('\r\n'), `${name}导出以行尾结束`);
}

console.log('');
console.log(pass + ' passed, ' + fail + ' failed');
if (fail) { assert.fail(`${fail} 项未通过`); }
