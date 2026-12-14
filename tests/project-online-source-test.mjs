/* 在线播放源晚就绪时不得立刻弹“没有可用的视频播放源” —— node tests/project-online-source-test.mjs */
'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const project = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'editor', 'js', 'project.js'), 'utf8');
let pass = 0;
const ok = (condition, name) => {
  assert.ok(condition, name);
  pass++;
  console.log('  ok  ' + name);
};

console.log('== 在线源解析失败先重试，不急着弹窗 ==');
ok(/const retryDelays = \[1500, 3000, 6000\]/.test(project), '三次退避重试');
ok(/setTimeout\(\(\) => void tryPlayback\(attempt \+ 1\), retryDelays\[attempt\]\)/.test(project),
  '失败后按计划重试');
ok(/在线播放源还没准备好，正在重试/.test(project), '重试期间只提示一次，不打断编辑');
ok(/void tryPlayback\(\);/.test(project), '载入项目立即尝试首轮播放源解析');

console.log('\n== 只有确实没有绑定播放源时才弹重新关联 ==');
ok(/if \(!m\.playbackSource\) promptRelink\(m\);/.test(project),
  'fallback 不因暂态失败弹“没有可用的视频播放源”');
ok(/m\.playbackSource[\s\S]{0,100}稍后重新打开稿件会再试/.test(project),
  '重试耗尽后仍保留在线源，只提示稍后再试');
ok(/项目「\$\{m\.name\}」没有本地视频，也没有可用的在线播放源/.test(project),
  '真正无源时的提示仍保留');

console.log(`\n${pass} passed, 0 failed`);
