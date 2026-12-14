/* 「打开」不能被后台下载劫持到详情页 —— node tests/project-open-route-test.mjs */
'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { projectCreationActive, projectOpenTarget } from '../editor/js/project-open.js';

let pass = 0;
const ok = (condition, name) => {
  assert.ok(condition, name);
  pass++;
  console.log('  ok  ' + name);
};

console.log('== 已有字幕：后台还在下载也能进编辑器 ==');
const importing = { format: 'ass', fetching: true, prepare: { status: 'none' } };
ok(projectCreationActive(importing), '下载中仍算活动任务');
ok(projectOpenTarget(importing) === 'editor', '点卡片直接进编辑器，不再改道更多');
ok(projectOpenTarget(importing) === 'editor', '点「打开」直接进编辑器');

const preparing = { format: 'ass', prepare: { status: 'running' } };
ok(projectOpenTarget(preparing) === 'editor', '提取音频/波形期间也能进编辑器');

const ready = { format: 'ass', prepare: { status: 'done' } };
ok(projectOpenTarget(ready) === 'editor', '就绪稿件正常打开');

console.log('\n== 没有字幕：先去详情页看进度，打开按钮不可用 ==');
const draft = { format: '', draft: { status: 'running', progress: 20 }, prepare: { status: 'done' } };
ok(projectCreationActive(draft), '识别中算活动任务');
ok(projectOpenTarget(draft) === 'none', '没有字幕时不能强行进编辑器');
ok(projectOpenTarget(draft) === 'none', '「打开」也不会绕过字幕缺失');

const fresh = { format: '', prepare: { status: 'none' } };
ok(projectOpenTarget(fresh) === 'details', '刚创建的空白稿件先去详情页');

console.log('\n== 同一张卡的「更多」仍是详情页 ==');
const project = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'editor', 'js', 'project.js'), 'utf8');
ok(/\.pc-details'\)\.addEventListener\('click'[\s\S]{0,120}openProjectDetails\(p\)/.test(project),
  '「更多」保留 openProjectDetails');
ok(/\.pc-open'\)\.addEventListener\('click'[\s\S]{0,120}openCard\(\)/.test(project),
  '「打开」与卡片共用同一去向判定');
ok(project.includes("import { projectCreationActive as isCreating, projectOpenTarget }"),
  '项目列表使用共享判定，不再维护第二份 isCreating');

console.log(`\n${pass} passed, 0 failed`);
