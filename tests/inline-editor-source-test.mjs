/* 行内编辑必须以当前字幕模型为准，不能用过期卡片快照 —— node tests/inline-editor-source-test.mjs */
'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const editor = read('editor/js/editor.js');
const main = read('editor/js/main.js');
let pass = 0;
const ok = (condition, name) => {
  assert.ok(condition, name);
  pass++;
  console.log('  ok  ' + name);
};

console.log('== 编辑框打开时重取模型正文 ==');
ok(/this\.readEditText = null;/.test(editor), '编辑器提供可选的模型读取回调');
ok(/typeof this\.readEditText === 'function'[\s\S]{0,120}this\.readEditText\(item\)/.test(editor),
  'startEdit 在挂编辑框前调用回调');
ok(/\.ie-line\.ie-l2'\)\.textContent = editL2/.test(editor), '英文输入框填模型文本而非 item.l2 快照');
ok(/\.ie-line\.ie-l1'\)\.textContent = tagM \? editL1/.test(editor), '中文输入框同样使用模型文本');
ok(/item\.textRaw = editL1 \+ '\\n' \+ editL2/.test(editor),
  '同步更新提交基线，避免“未改动”判定使用旧快照');

console.log('\n== 主逻辑按当前 ASS 句子取文本 ==');
ok(/panel\.readEditText = \(item\) =>/.test(main), '主逻辑接上模型读取回调');
ok(/if \(sent\.words && sent\.words\.length\) return sent\.text \|\| '';/.test(main),
  '逐词行取句子当前正文');
ok(/assPlainText\(ev\.text, true\)/.test(main), '整句行保留行内换行');

console.log(`\n${pass} passed, 0 failed`);
