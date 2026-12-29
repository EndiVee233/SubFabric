import { AssDoc } from './ass.js';
import { analyzeKaraoke, setWordHighlightColor, getWordHighlightColor } from './karaoke.js';
import { stripEffectTagsSafe, prepareAssPresentation } from './postprocess.js';
import { analyzeDamage, planRepair as planWordRepair, repairSummary } from '../repair-words.js';

const LARGE_ASS = 512 * 1024;

function parseProject(text) {
  const source = stripEffectTagsSafe(text);
  const doc = new AssDoc(source.text);
  const repair = repairWordRows(doc);
  const color = doc.getScriptInfoComment('SubFabricWordHighlightColor');
  setWordHighlightColor(/^#[0-9a-f]{6}$/i.test(color) ? color : '#00ff00');
  const fixedColors = normalizeAssColorTags(doc);
  const kar = analyzeKaraoke(doc);
  // 同一条消息保留 kar.sentences 与 doc.events 的对象引用关系。
  return { doc, kar, fixedColors, repair, cleaned: source.cleaned };
}

if (typeof globalThis.WorkerGlobalScope !== 'undefined' && globalThis.name === 'sf-ass-work') {
  globalThis.onmessage = ({ data }) => {
    const { text, options } = data;
    if (options) setWordHighlightColor(options[3]);
    globalThis.postMessage(options ? prepareAssPresentation(text, ...options) : parseProject(text));
  };
}

// 解析与预览各用独立任务。取消时终止计算，并唤醒等待方检查路由和代次。
function startJob(text, options) {
  let cancel;
  const result = new Promise((resolve, reject) => {
    const worker = new Worker(import.meta.url, { type: 'module', name: 'sf-ass-work' });
    const finish = (value, error) => {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    };
    cancel = () => finish(null);
    const timer = setTimeout(() => finish(null, new Error('ASS worker timeout')), 60000);
    worker.onmessage = event => finish(event.data);
    worker.onerror = worker.onmessageerror = event => finish(null, new Error(event.message || 'ASS worker failed'));
    try { worker.postMessage({ text, options }); } catch (e) { finish(null, e); }
  });
  return { result, cancel: () => cancel?.() };
}

let opening;
export function cancelProjectParse() {
  opening?.cancel();
  opening = null;
}

export async function prepareProjectAss(text) {
  cancelProjectParse();
  if (text.length < LARGE_ASS || typeof Worker !== 'function') return null;
  const job = opening = startJob(text);
  try {
    const prepared = await job.result;
    if (prepared) Object.setPrototypeOf(prepared.doc, AssDoc.prototype);
    return prepared;
  } catch (error) {
    console.warn('ASS worker unavailable, parsing locally', error);
    return null;
  } finally {
    if (opening === job) opening = null;
  }
}

let preview;
export function cancelPreview() {
  preview?.cancel();
  preview = null;
}

// 首次建轨、ready 回写和暂停帧重绘共用一次排版。任一配置或原文变化立即失效。
export function preparePreview(text, config, targets, order) {
  const options = [config, targets, order, getWordHighlightColor()];
  if (text.length < LARGE_ASS || typeof Worker !== 'function') {
    cancelPreview();
    return prepareAssPresentation(text, ...options);
  }
  const key = JSON.stringify(options);
  if (preview?.text === text && preview.key === key) return preview.result;
  cancelPreview();
  const job = startJob(text, options);
  const result = job.result.catch(error => {
    if (preview?.result !== result) return null;
    console.warn('ASS worker unavailable, rendering locally', error);
    return prepareAssPresentation(text, ...options);
  });
  preview = { text, key, result, cancel: job.cancel };
  return result;
}

/** 规整 ASS 颜色标签, 加载时统一为**大写**十六进制。
 *
 *  为什么要大写: 上游工具(Subforges)解析 ASS 颜色标签时只认大写十六进制,
 *  小写(&H00ff00&)会被判为不认得 → 逐词高亮在那边整体失效, 工作流无法继承。
 *  libass 本身大小写通吃, 所以这纯粹是对上游的兼容, 不影响本工具的渲染。
 *
 *  处理两类历史问题:
 *  ① 旧版服务端写出过 {\c&H&bbggrr&&}(多一层 &H/&) —— libass 解析成黑/默认色, 且
 *     颜色解析/全局换色全都匹配不上, 规整为标准的 {\c&Hbbggrr&};
 *  ② 值里含小写十六进制 —— 一律转大写。
 *
 *  覆盖 \1c(PrimaryColour) / \2c / \3c(Outline) / \4c(Shadow) 与 \c, 逐词高亮
 *  {\c&H00ff00&}词{\c} 和行首角色色 {\c&H0b0be5&} 都会被规整。
 *
 *  @returns 改动的事件数 */
export function normalizeAssColorTags(doc) {
  if (!doc) return 0;
  // ① 先修结构错误(多一层 &H/&), ② 再把所有颜色值转大写。
  // 用同一遍扫描完成: 每次替换都重新构造标签, 避免连续 replace 的匹配漂移。
  const bad = /\{\\(?:[1-4])?c&H&H?([0-9A-Fa-f]{6})&&\}/g;
  // 尾部 & 可选: 缺尾& 的 {\c&H00ff00} 同样要接上 —— karaoke.js 的 HL_RE 要求尾&,
  // 缺了就不被识别为逐词高亮。整段重建(而非局部 replace), 避免吃掉原有的尾&。
  const anyColor = /\{\\(?:[1-4])?c&H([0-9A-Fa-f]{6})&?\}/g;
  let n = 0;
  for (const ev of doc.events) {
    const t = ev.text || '';
    if (!/\{\\[1-4]?c&H/.test(t)) continue;
    bad.lastIndex = 0; anyColor.lastIndex = 0;
    if (!bad.test(t) && !anyColor.test(t)) continue;
    let next = t.replace(bad, (all, hex) => `{\\c&H${hex.toUpperCase()}&}`);
    next = next.replace(anyColor, (all, hex) => {
      const head = all.slice(0, all.indexOf('&H') + 2);   // 保留 {\c / {\1c 前缀
      return `${head}${hex.toUpperCase()}&}`;              // 统一补尾&
    });
    if (next !== t) { doc.setEventText(ev, next); n++; }
  }
  return n;
}

export function repairWordRows(doc) {
  const evs = doc.events;
  if (!evs || !evs.length) return { count: 0, msg: '' };
  const rows = evs.map(ev => ({ ev, start: ev.start, end: ev.end, text: ev.text || '' }));
  const analysis = analyzeDamage(rows);
  if (!analysis.damaged) return { count: 0, msg: '' };
  const plan = planWordRepair(analysis);
  let n = 0;
  for (const e of plan.edits) {
    try { doc.setEventText(e.row.ev, e.text); n++; }
    catch (err) { console.warn('[heal] 写入失败', err); }
  }
  if (plan.deletes.length) {
    try { doc.deleteEvents(plan.deletes.map(d => d.row.ev)); }
    catch (err) { console.warn('[heal] 删除副本失败', err); }
  }
  const msg = repairSummary(analysis, plan);
  return { count: n, msg };
}
