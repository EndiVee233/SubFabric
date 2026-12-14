/* 旧 Git 索引工作区的桌面载荷必须显式补齐远端模块 —— node tests/stage-payload-completeness-test.mjs */
'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const stage = fs.readFileSync(path.join(root, 'desktop', 'stage.mjs'), 'utf8');
const required = [
  'asr/fetch/README.md', 'asr/qwen_align.py', 'asr/qwen_asr.py',
  'editor/asr-params.js', 'editor/faster-whisper.js', 'editor/glossary-merge.js', 'editor/glossary-repair.js',
  'editor/js/glass-contrast.js', 'editor/js/glossary-review.js', 'editor/js/monet.js', 'editor/js/storage.js',
  'editor/js/welcome-boot.js', 'editor/js/welcome-model.js', 'editor/js/zip.js',
  'editor/realign-batch.js', 'editor/srt-ass.js', 'editor/storage-scan.js', 'editor/js/project-open.js',
];
for (const file of required) {
  assert.ok(stage.includes(`'${file}'`), `stage.mjs 缺少 ${file}`);
}
assert.match(stage, /'ls-files'/, '正常仓库仍按 Git 跟踪清单打包');
console.log(`stage-payload-completeness: ${required.length} modules explicitly covered`);
