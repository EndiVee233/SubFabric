/* 初稿逐词时间戳参数链路（2026-11-30 回归）。
 *
 * 事故：模型参数里 wordTimestamps=false（安装版 settings.json 残留），而初稿任务勾了
 * 「逐词：开」。初稿路径只传 { ...mp, ...whisperOptions }，任务级 wordLevel 没有进入
 * 引擎参数 → XXL 以 --word_timestamps False 运行 → JSON 无 words → toSegments 按词数
 * 均分整段（每词等长、首尾相接），逐词时间戳与句首全部失真。
 *
 * server.js 是单文件、不导出内部函数，所以这里用源码契约 + 纯逻辑行为双保险：
 *   1) 两条初稿路径（分片 / 整段）都必须透传 effectiveWordTimestamps；
 *   2) 该值必须是「任务级优先，模型参数只能在不勾逐词时生效」；
 *   3) 引擎没给词表时必须留下可诊断日志。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toSegments } from '../editor/faster-whisper.js';

const src = fs.readFileSync(new URL('../editor/server.js', import.meta.url), 'utf8');

assert.match(src, /const effectiveWordTimestamps = wordLevel \|\| mp\.wordTimestamps !== false;/,
  '任务级逐词必须优先于模型参数里的 wordTimestamps');

const passed = src.match(/whisperOptions, wordTimestamps: effectiveWordTimestamps/g) || [];
assert.equal(passed.length, 2, '分片与整段两条初稿路径都要透传任务级逐词开关');

assert.match(src, /逐词时间戳 \$\{effectiveWordTimestamps \? '开' : '关'\}/,
  '初稿日志必须打印实际生效值，而不是模型参数原值');

assert.match(src, /引擎未返回词级时间戳/, '缺少词表时要留下可诊断日志');

// 行为侧：只要 XXL 给了 words，就不能出现「每词等长」的均分特征
const raw = {
  segments: [{
    start: 0.8, end: 4.64, text: 'Ukraine shouldn\'t fight back',
    words: [
      { word: ' Ukraine', start: 0.8, end: 1.44, probability: 0.9 },
      { word: ' shouldn\'t', start: 1.44, end: 2.08, probability: 0.9 },
      { word: ' fight', start: 2.08, end: 2.72, probability: 0.9 },
      { word: ' back', start: 2.72, end: 3.36, probability: 0.9 },
    ],
  }],
};
const real = toSegments(raw).segments[0];
assert.deepEqual(real.words.map(w => [w.start, w.end]),
  [[0.8, 1.44], [1.44, 2.08], [2.08, 2.72], [2.72, 3.36]]);
assert.ok(real.start === 0.8, '有真词时间时句首取首词起点');

// 退化路径仍然保留（整段不能丢），且均分特征可被识别出来
const fallback = toSegments({ segments: [{ start: 10, end: 12, text: 'one two three four' }] }).segments[0];
const durs = fallback.words.map(w => +(w.end - w.start).toFixed(3));
assert.equal(new Set(durs).size, 1, '无词表时才允许等长均分');

console.log('draft-word-timestamps-test: ok');
