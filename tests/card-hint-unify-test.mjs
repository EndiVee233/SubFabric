/* 提示统一：右下角任务卡是长任务/打开流程的唯一提示出口，顶部 toast 不再重复同一事件。
 * 覆盖用户两张截图反馈：①重识别失败 toast + 卡片各报一遍、卡片脚注还残留「正在重识别这一段…」；
 * ②「打开稿件 · 完成」卡片旁又弹「ASS 渲染就绪」toast。 node tests/card-hint-unify-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';

const main = fs.readFileSync(new URL('../editor/js/main.js', import.meta.url), 'utf8');
const proj = fs.readFileSync(new URL('../editor/js/project.js', import.meta.url), 'utf8');
const between = (src, a, b) => {
  const i = src.indexOf(a), j = src.indexOf(b, i + a.length);
  assert.ok(i >= 0 && j > i, `marker: ${a} → ${b}`);
  return src.slice(i, j);
};
let pass = 0;
const ok = (cond, name, extra) => {
  assert.ok(cond, name + (extra ? ' :: ' + extra : ''));
  pass++; console.log('  ok  ' + name);
};
const near = (src, s, before = 120, after = 420) => {
  const i = src.indexOf(s);
  assert.ok(i >= 0, 'marker: ' + s);
  return src.slice(Math.max(0, i - before), i + s.length + after);
};

console.log('== 任务卡结束态收脚注 ==');
{
  const jd = between(main, 'function jobCardDone(', 'function jobCardHide(');
  ok(/e\.foot\.hidden = true/.test(jd) && /e\.foot\.(?:textContent|innerHTML) = ''/.test(jd),
    'jobCardDone 清掉运行期脚注（失败原因下不再挂「正在重识别这一段…」）');
  ok(/jc-err/.test(jd) && /jc-done/.test(jd), 'jobCardDone 仍切成功/失败样式');
}

console.log('== 同一事件不再 toast + 卡片各报一遍 ==');
{
  const poll = between(main, 'function startRerecogPoll(', 'async function startRerecog(');
  ok(!/\btoast\(/.test(poll), '重识别轮询结果只走右下角卡片（无 toast）');
  ok(/jobCardDone\('重新识别 · 完成'/.test(poll) && /jobCardDone\('重新识别 · 失败'/.test(poll)
    && /jobCardDone\('重新识别 · 写回失败'/.test(poll) && /jobCardDone\('重新识别 · 已保留当前修改'/.test(poll),
    '重识别四个结束态全部走 jobCardDone');
  ok(/jobCardShow\(isBatch \? '纠错重识别 · 逐段进行' : '重新识别 · 进行中'/.test(poll),
    '重识别进行中仍是同一张右下角卡片');
  ok(!/toast\(`重新识别已在后台开始/.test(main) && !/toast\(`纠错重识别已在后台开始/.test(main),
    '「已在后台开始」不再另弹 toast（紫区 + 1 秒内的进行中卡片已说明）');
}
{
  ok(!/toast\(`已重分句/.test(main) && !/toast\('重分句失败/.test(main)
    && /jobCardDone\('全片重分句 · 完成'/.test(main) && /jobCardDone\('全片重分句 · 失败'/.test(main),
    '全片重分句结束态走 jobCardDone（不再 hide + toast）');
}
{
  ok(!/toast\('已停止全片重校对/.test(main) && !/toast\('全片重校对失败/.test(main)
    && !/toast\('无法开始全片重校对/.test(main)
    && /jobCardDone\('全片逐词重校对 · 已停止'/.test(main) && /jobCardDone\('全片逐词重校对 · 失败'/.test(main),
    '全片逐词重校对停止/失败走 jobCardDone');
  ok(!/toast\('无法开始说话人分离/.test(main) && !/toast\('说话人分离失败/.test(main)
    && !/toast\('说话人分离轮询失败/.test(main) && !/toast\(`已给 /.test(main)
    && /jobCardDone\('说话人分离 · 完成'/.test(main) && /jobCardDone\('说话人分离 · 失败'/.test(main)
    && /jobCardDone\('说话人分离 · 已停止'/.test(main),
    '说话人分离开始失败/停止/轮询失败/写入结果走 jobCardDone');
}
{
  const rim = between(main, 'async function rimApply(', 'if (btnRegionImport) btnRegionImport');
  ok(!/toast\(sum/.test(rim) && /throw error;/.test(rim)
    && /jobCardDone\('分段导入 · 完成'/.test(rim) && /jobCardDone\('分段导入 · 失败'/.test(rim)
    && !/jobCardHide\(\);\s*rimBusy/.test(rim),
    '分段导入结束态走 jobCardDone（完成后卡片不被 finally 立刻藏掉；错误仍向上抛给调用方）');
  ok(!/rimApply\('selection'\)\.catch\([^)]*toast/.test(main),
    '清空选区导入失败不再另弹 toast（卡片已报，catch 仅吞掉拒绝）');
}
{
  ok(!/toast\('重排失败/.test(main) && !/toast\(`已重排逐词时间/.test(main),
    '单条重排逐词结束不再另弹 toast');
  ok(!/\btoast\(/.test(near(main, "jobCardDone('重排逐词时间 · 完成'"))
    && !/\btoast\(/.test(near(main, "jobCardDone('重排逐词时间 · 失败'")),
    '重排逐词卡片成功/失败文案是唯一出口');
}

console.log('== 打开稿件流程与渲染器/波形就绪提示统一 ==');
{
  const sub = between(main, 'async function loadSubUrl(', 'async function openSubFile(');
  ok(!/toast\('字幕打开失败/.test(sub) && /openCardFail\('读取失败/.test(sub),
    '打开字幕失败只在卡片报一次');
  ok(/openCardDone\(note\)/.test(main) && /function openCardDone\(note\)/.test(main)
    && /stripEffectTagsSafe\(text\)[\s\S]{0,260}openCardDone\(note\)/.test(main),
    '特效标签剥离提示并入打开卡片结束文案（不再另弹 toast）');
  const ar = between(main, 'const assRendererNotice = (msg) =>', 'const assPlayer = new AssPlayer');
  ok(/if \(ready \|\| \/\^libass 初始化中\/\.test\(msg\)\) return;/.test(ar),
    '渲染器就绪/初始化不再弹 toast（样式状态行 + 打开卡片已覆盖）');
  ok(/jobCardDone\('ASS 渲染 · 失败'/.test(ar), '渲染器失败走右下角卡片');
  ok(!/toastAfterCueIntro/.test(main) && !/toastAfterCueIntro/.test(proj) && !/cueToastQueue/.test(main),
    'toastAfterCueIntro / 入场队列已移除');
}
{
  const op = between(proj, 'async function openProject(', 'async function loadProjectMedia(');
  ok(!/toast\('项目加载失败/.test(op) && !/toast\('项目字幕读取失败/.test(op)
    && /openCardFail\('项目加载失败/.test(op) && /openCardFail\('项目字幕读取失败/.test(op),
    '项目打开失败只在卡片报一次');
  const pp = between(proj, 'function pollPrepare(', '/* ─────────── 音频源');
  ok(!/\btoast\(/.test(pp) && /cardNotice\('音频与波形 · 完成'/.test(pp) && /cardNotice\('音频与波形 · 失败'/.test(pp),
    '音频/波形提取结果走右下角卡片');
  ok(!/toast\('正在提取音频/.test(proj) && !/toast\('音频与波形已就绪/.test(proj)
    && !/toast\('音频\/波形提取失败/.test(proj) && !/toastAfterCueIntro\('波形已就绪/.test(proj),
    'project.js 不再另弹音频/波形状态 toast');
}

console.log(`\ncard-hint-unify: ${pass} passed`);
