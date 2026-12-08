/* 分段工作量预测：图表必须一屏画完，不跟着列表分页。
 * 改动前图表只画当前页 20 段，4 小时 / 5 分钟稿子要翻 3 页才看得全。
 * 这里跑真实的 workload-panel.js（DOM 用最小桩），断言：
 *   ① 48 段全部进同一张 SVG；② viewBox 宽度取面板实测宽度；
 *   ③ 翻页只移动「当前页」色带，数据序列一字不改；④ 柱状图同样一屏。 */
import assert from 'node:assert/strict';
import { initWorkloadPanel } from '../editor/js/workload-panel.js';

globalThis.requestAnimationFrame = (fn) => { fn(0); return 0; };   // 同步执行，返回 0 表示没有待执行帧
globalThis.window = { addEventListener() {} };

function node() {
  const listeners = new Map();
  return {
    value: '', checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '',
    clientWidth: 0, dataset: {},
    addEventListener(type, fn) { listeners.set(type, fn); },
    fire(type, event = {}) { listeners.get(type)?.(event); },
    querySelectorAll: () => [], querySelector: () => ({ textContent: '' }),
    getClientRects: () => [{ width: 1 }], isConnected: true, matches: () => false, open: true,
  };
}
const ids = ['#workload-minutes', '#workload-threshold', '#workload-mode', '#workload-weights',
  '#workload-chart-type', '#workload-chart', '#workload-standard', '#workload-collapse',
  '#workload-summary', '#workload-list', '#workload-status', '#workload-pager',
  '#workload-previous', '#workload-next', '#workload-page'];
const map = new Map(ids.map(id => [id, node()]));
const chart = map.get('#workload-chart');
chart.clientWidth = 820;                     // 面板实测宽 820，减去 figure 内边距 20
const element = { ...node(), querySelector: (sel) => map.get(sel) || node() };

/* 8 小时 / 每段 10 分钟 = 48 段（默认 10 分钟档），足够复现「三页」 */
const items = Array.from({ length: 240 }, (_, i) => ({
  start: i * 120, end: i * 120 + 90, text: 'x',
  confidence: { score: [0.55, 0.72, 0.83, 0.95][i % 4] },
}));
initWorkloadPanel({ element, getItems: () => items, getDuration: () => 28800, onSeek() {} }).setVisible(true);

const svg = chart.innerHTML;
assert.ok(!chart.hidden, '图表可见');
assert.equal((svg.match(/<circle /g) || []).length, 48, '48 个分段全部画进同一张图，不再按页切');
assert.match(svg, /viewBox="0 0 800 190"/, 'viewBox 宽度取面板实测宽度（820 - 20），高度固定 190');
assert.equal((svg.match(/<text /g) || []).length, 10, '5 个纵轴刻度 + 5 个时间刻度');
assert.match(svg, />08:00:00</, '右端时间刻度覆盖到片尾');
assert.match(svg, /class="workload-chart-page" x="56.0"/, '多页时当前页色带从左侧开始');
assert.equal(map.get('#workload-page').textContent, '列表第 1 / 3 页', '下方列表仍分 3 页');

const series = (html) => html.slice(html.indexOf('<g class="workload-chart-series">'), html.indexOf('</g>'));
const band = (html) => /<rect class="workload-chart-page"[^>]*>/.exec(html)[0];
const before = series(svg), beforeBand = band(svg);

map.get('#workload-next').fire('click', {});
assert.equal(series(chart.innerHTML), before, '翻页不重画数据序列');
assert.notEqual(band(chart.innerHTML), beforeBand, '色带随当前页右移');
assert.equal(map.get('#workload-page').textContent, '列表第 2 / 3 页');

map.get('#workload-chart-type').value = 'bar';
element.fire('change', { target: map.get('#workload-chart-type') });   // change 由面板根节点代理
assert.equal((chart.innerHTML.match(/<rect x="[\d.]+" y=/g) || []).length, 48, '柱状图同样一屏 48 根');

map.get('#workload-chart-type').value = 'hidden';
element.fire('change', { target: map.get('#workload-chart-type') });
assert.ok(chart.hidden && chart.innerHTML === '', '隐藏图表仍然生效');

console.log('workload-chart: 48 段一屏、宽度自适应、翻页只动色带、柱状图同样一屏 —— 通过');
