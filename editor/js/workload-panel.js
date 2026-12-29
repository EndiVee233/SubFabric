import { WORKLOAD_BANDS, WORKLOAD_STANDARDS, workloadOptions, estimateWorkload } from './workload.js';
import { escapeHtml, fmtTime } from './util.js';
import { t } from './i18n.js';

const KEY = 'sf-workload-v1', PAGE_SIZE = 20;
function copy(template, ...values) {
  let index = 0;
  return t(template).replace(/◇/g, () => String(values[index++] ?? ''));
}

function segmentValue(segment, mode) {
  if (segment.operations == null) return t('无法估算');
  return mode === 'operations' ? copy('◇ 次', segment.operations) : `${Number(segment.relative.toFixed(2))}×`;
}

function chartMarkup(segments, model, { chart, mode }, { width, page, pageCount }) {
  if (!segments.length) return '';
  const relative = mode === 'relative';
  const metric = relative ? 'relative' : 'operations';
  const caption = t(relative ? '相对工作量' : '预计修改次数');
  const max = relative ? model.max / (model.baseline || 1) : model.max;
  const step = Math.max(1, Math.ceil(max / 4));
  /* 整幅图一张画完：viewBox 宽度取面板实际宽度，1 单位 = 1 像素，
   * 这样 48~144 个分段也只占一屏，文字不会被缩放得忽大忽小。 */
  const height = 190, top = 12, bottom = 162;
  const left = 56, right = Math.max(left + 120, width - 10);
  const slot = (right - left) / segments.length;
  const barWidth = Math.max(1, Math.min(24, slot * 0.64));
  const radius = Math.max(1.1, Math.min(3, slot * 0.3));
  const grid = Array.from({ length: 5 }, (_, i) => {
    const y = bottom - (bottom - top) * i / 4;
    return `<line class="workload-chart-grid" x1="${left}" x2="${right}" y1="${y}" y2="${y}"/>`
      + `<text x="${left - 6}" y="${y + 4}" text-anchor="end">${step * i}</text>`;
  }).join('');
  /* 横向时间刻度：只有首尾两个时间点看不出位置，按宽度给 3 或 5 个刻度 */
  const span = Math.max(0, segments.at(-1).end - segments[0].start);
  const tickCount = width < 520 ? 3 : 5;
  const ticks = Array.from({ length: tickCount }, (_, i) => {
    const f = i / (tickCount - 1);
    const x = left + (right - left) * f;
    const anchor = f === 0 ? 'start' : f === 1 ? 'end' : 'middle';
    const vLine = f > 0 && f < 1
      ? `<line class="workload-chart-grid" x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${top}" y2="${bottom}"/>` : '';
    return { vLine, label: `<text x="${x.toFixed(1)}" y="${height - 8}" text-anchor="${anchor}">${fmtTime(segments[0].start + span * f, 0)}</text>` };
  });
  /* 下方列表仍然分页，画一条淡色带标出「当前这 20 段」在图上的位置 */
  const band = pageCount > 1
    ? `<rect class="workload-chart-page" x="${(left + page.from * slot).toFixed(1)}" y="${top}"`
      + ` width="${((page.to - page.from) * slot).toFixed(1)}" height="${bottom - top}">`
      + `<title>${escapeHtml(copy('第 ◇ / ◇ 页', page.index + 1, pageCount))}</title></rect>`
    : '';
  let line = '', contiguous = false;
  const marks = segments.map((segment, index) => {
    const value = segment[metric];
    if (value == null) { contiguous = false; return ''; }
    const x = left + (index + 0.5) * slot;
    const y = bottom - (bottom - top) * value / (step * 4);
    const time = `${fmtTime(segment.start, 0)} – ${fmtTime(segment.end, 0)}`;
    const title = `<title>${escapeHtml(time + ' · ' + segmentValue(segment, mode))}</title>`;
    if (chart === 'bar') {
      // A baseline mark makes a measured zero distinguishable from an unknown value.
      return `<rect x="${(x - barWidth / 2).toFixed(1)}" y="${(value ? y : bottom - 2).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${Math.max(2, bottom - y).toFixed(1)}">${title}</rect>`;
    }
    line += `${contiguous ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)} `;
    contiguous = true;
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${radius.toFixed(1)}">${title}</circle>`;
  }).join('');
  const chartType = chart === 'bar' ? t('柱状图') : t('折线图');
  const gapNote = segments.some(segment => segment.operations == null)
    ? `<p class="workload-note">${escapeHtml(t('无法估算的时段在图中留空。'))}</p>` : '';
  return `<figcaption>${escapeHtml(caption)}</figcaption>`
    + `<svg viewBox="0 0 ${Math.round(width)} ${height}" role="img" aria-label="${escapeHtml(caption + ' · ' + chartType)}">`
    + grid + ticks.map(tick => tick.vLine).join('') + band
    + `<g class="workload-chart-series">${line ? `<path d="${line.trim()}"/>` : ''}${marks}</g>`
    + ticks.map(tick => tick.label).join('') + '</svg>'
    + gapNote;
}

export function initWorkloadPanel({ element, getItems, getDuration, onSeek }) {
  if (!element) return null;
  let options;
  try { options = workloadOptions(JSON.parse(localStorage.getItem(KEY) || '{}')); }
  catch { options = workloadOptions(); }
  let visible = false, dirty = true, frame = 0, page = 0, model = null;
  const expanded = new Map();
  const controls = {
    minutes: element.querySelector('#workload-minutes'), threshold: element.querySelector('#workload-threshold'),
    mode: element.querySelector('#workload-mode'), weights: element.querySelector('#workload-weights'),
    chartType: element.querySelector('#workload-chart-type'), chart: element.querySelector('#workload-chart'),
    standard: element.querySelector('#workload-standard'),
    collapse: element.querySelector('#workload-collapse'),
    summary: element.querySelector('#workload-summary'), list: element.querySelector('#workload-list'),
    status: element.querySelector('#workload-status'), pager: element.querySelector('#workload-pager'),
    previous: element.querySelector('#workload-previous'), next: element.querySelector('#workload-next'),
    page: element.querySelector('#workload-page'),
  };
  for (const key of ['minutes', 'threshold', 'mode', 'standard']) controls[key].value = String(options[key]);
  controls.chartType.value = options.chart;
  controls.collapse.checked = options.collapseDetails;
  controls.weights.innerHTML = WORKLOAD_BANDS.map(band =>
    `<label class="workload-weight"><span>${escapeHtml(band.label)}</span><select class="select" data-band="${band.id}" aria-label="${escapeHtml(copy('置信度 ◇ 的每句预计修改次数', band.label))}">`
    + `<option value="auto">${escapeHtml(copy('自动（◇ 次）', band.automatic))}</option>`
    + Array.from({ length: 6 }, (_, i) => `<option value="${i + 1}">${escapeHtml(copy('◇ 次', i + 1))}</option>`).join('')
    + '</select></label>').join('');
  const activeWeights = () => options.standard === 'regular' ? options.regularWeights : options.weights;
  function syncWeights() {
    const automatic = WORKLOAD_STANDARDS[options.standard].automatic;
    [...controls.weights.querySelectorAll('select')].forEach((select, i) => {
      select.querySelector('[value="auto"]').textContent = copy('自动（◇ 次）', automatic[i]);
      select.value = String(activeWeights()[select.dataset.band]);
    });
  }
  syncWeights();

  function renderChartOnly() {
    if (!model) return;
    const pageCount = Math.max(1, Math.ceil(model.segments.length / PAGE_SIZE));
    page = Math.max(0, Math.min(page, pageCount - 1));
    const first = page * PAGE_SIZE;
    const pageSegments = model.segments.slice(first, first + PAGE_SIZE);
    controls.chart.hidden = options.chart === 'hidden' || !model.known || !model.segments.length;
    /* 图表始终画全部分段（一屏看完），分页器只翻下面的列表；
     * 宽度按面板实测值给，隐藏/折叠时量不到宽度则退回原来的 352。 */
    const measured = Math.round((controls.chart.clientWidth || 0) - 20);
    controls.chart.innerHTML = controls.chart.hidden ? '' : chartMarkup(model.segments, model, options, {
      width: measured >= 200 ? measured : 352,
      page: { from: first, to: first + pageSegments.length, index: page }, pageCount,
    });
  }
  let chartFrame = 0;
  function scheduleChartOnly() {
    if (!visible || !model || dirty) return schedule();
    if (!chartFrame) chartFrame = requestAnimationFrame(() => {
      chartFrame = 0;
      if (visible && model && element.getClientRects().length) renderChartOnly();
    });
  }
  function render() {
    frame = 0;
    if (chartFrame) { cancelAnimationFrame(chartFrame); chartFrame = 0; }
    if (!visible || !element.getClientRects().length) return;
    if (dirty) {
      try {
        model = estimateWorkload(getItems(), getDuration(), options);
        controls.status.textContent = !model.total ? t('打开字幕后显示分段预测；没有置信度的句子会单独标出。')
          : !model.known ? t('当前字幕没有可用的逐句置信度，无法估算修改次数。')
          : model.unknown ? copy('有 ◇ 句缺少置信度，预计次数仅覆盖已有评分的句子。', model.unknown)
          : t('已按全部句子的现有置信度生成预测。');
        if (model.invalid) controls.status.textContent += ' ' + copy('另有 ◇ 句时间无效，未纳入分段。', model.invalid);
        if (model.known && Object.values(activeWeights()).includes('auto')) {
          controls.status.textContent += ' ' + (options.standard === 'regular'
            ? t('常规标准：同一句的整句和逐词时间调整合计一次，其他操作保留。自动档参考历史日志，样本不足档位沿用原估值。')
            : t('精翻标准：按日志逐次统计时间调整。自动档参考一份视频前两小时的日志与初稿对照，不等于实际点击次数。'));
        }
        if (options.standard === 'precise' && options.legacyWeights) controls.status.textContent += ' ' + t('旧手动权重已迁移；跨档采用较高的手动值，原设置已保留，可在每句预计修改次数中调整。');
        dirty = false;
      } catch (error) {
        controls.status.textContent = t(error.message); controls.summary.textContent = '';
        controls.chart.hidden = true; controls.chart.replaceChildren();
        controls.list.replaceChildren(); controls.pager.hidden = true; return;
      }
    }
    const pageCount = Math.max(1, Math.ceil(model.segments.length / PAGE_SIZE));
    page = Math.max(0, Math.min(page, pageCount - 1));
    const first = page * PAGE_SIZE;
    const pageSegments = model.segments.slice(first, first + PAGE_SIZE);
    renderChartOnly();
    controls.summary.textContent = copy('◇ 句 · ◇ 句纳入预测 · 预计修改 ◇ 次', model.total, model.belowThreshold, model.operations);
    controls.list.innerHTML = pageSegments.map(segment => {
      const color = segment.heat <= 0.5
        ? `color-mix(in srgb, var(--success) ${Math.round((1 - segment.heat * 2) * 100)}%, var(--warning))`
        : `color-mix(in srgb, var(--warning) ${Math.round((2 - segment.heat * 2) * 100)}%, var(--danger))`;
      const value = segmentValue(segment, options.mode);
      const open = expanded.get(segment.index) ?? !options.collapseDetails;
      return `<details class="workload-card" data-segment="${segment.index}"${open ? ' open' : ''}>`
        + `<summary class="workload-card-summary" title="${escapeHtml(t('点击展开或折叠分段详情'))}">`
        + `<span class="workload-card-head"><button type="button" class="workload-seek" data-start="${segment.start}" title="${escapeHtml(t('跳至此段'))}">${fmtTime(segment.start, 0)} – ${fmtTime(segment.end, 0)}</button>`
        + `<strong class="workload-value">${escapeHtml(value)}</strong></span>`
        + `<span class="workload-meter" role="meter" aria-label="${escapeHtml(t('此段预计修改次数'))}" aria-valuemin="0" aria-valuemax="${model.max || 1}" aria-valuenow="${segment.operations || 0}" aria-valuetext="${escapeHtml(segment.operations == null ? t('无法估算') : copy('◇ 次', segment.operations))}">`
        + `<span style="width:${segment.fraction * 100}%;background:${color}"></span></span></summary>`
        + `<div class="workload-card-meta">${escapeHtml(copy('◇ 句 · ◇ 句纳入预测', segment.total, segment.belowThreshold))}`
        + (segment.unknown ? ` · ${escapeHtml(copy('缺置信度 ◇ 句', segment.unknown))}` : '') + '</div>'
        + '<div class="workload-counts">' + WORKLOAD_BANDS.map((band, i) =>
          `<span><span>${escapeHtml(band.label)}</span><b>${segment.counts[i]}</b></span>`).join('') + '</div></details>';
    }).join('');
    controls.pager.hidden = pageCount <= 1;
    controls.previous.disabled = page === 0; controls.next.disabled = page >= pageCount - 1;
    controls.page.textContent = copy('列表第 ◇ / ◇ 页', page + 1, pageCount);
  }
  function schedule() { if (visible && !frame) frame = requestAnimationFrame(render); }
  element.addEventListener('change', event => {
    const select = event.target;
    if (select.dataset.band) activeWeights()[select.dataset.band] = select.value === 'auto' ? 'auto' : Number(select.value);
    else if (select === controls.minutes) options.minutes = Number(select.value);
    else if (select === controls.threshold) options.threshold = Number(select.value);
    else if (select === controls.mode) options.mode = select.value;
    else if (select === controls.chartType) options.chart = select.value;
    else if (select === controls.standard) options.standard = select.value;
    else if (select === controls.collapse) { options.collapseDetails = select.checked; expanded.clear(); }
    else return;
    if (select === controls.minutes) expanded.clear();
    options = workloadOptions(options);
    if (select !== controls.chartType) { page = 0; dirty = true; }
    if (select === controls.standard) syncWeights();
    try { localStorage.setItem(KEY, JSON.stringify(options)); } catch { /* Session preferences still work. */ }
    schedule();
  });
  controls.list.addEventListener('click', event => {
    const button = event.target.closest('[data-start]');
    if (button) { event.preventDefault(); onSeek(Number(button.dataset.start)); }
  });
  controls.list.addEventListener('toggle', event => {
    const card = event.target;
    if (visible && card.isConnected && card.matches('.workload-card')) expanded.set(Number(card.dataset.segment), card.open);
  }, true);
  controls.previous.addEventListener('click', () => { page--; schedule(); });
  controls.next.addEventListener('click', () => { page++; schedule(); });
  // 图表按实测宽度画一屏，窗口变宽变窄后只需重算图表 viewBox，避免重建下方详情卡片
  window.addEventListener('resize', scheduleChartOnly);
  return {
    invalidate() { dirty = true; schedule(); },
    setVisible(on) {
      if (on && !visible) expanded.clear();
      visible = on;
      if (on) schedule();
    },
  };
}
