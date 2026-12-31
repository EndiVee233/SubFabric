/**
 * 「导出视频」对话框：选导出目录 + 勾选导出内容（双语硬字幕 / 生肉原片 / ASS 字幕）。
 *
 * 设计取舍：
 *   · **样式不在这里配** —— 压制直接烧项目里的 subtitle.ass，用户在设置里调过的
 *     字体/字号/颜色/特效都写在那份文件里，这里再放一套样式控件只会和稿件打架。
 *     所以对话框只问"编码怎么压"，不问"长什么样"（压制效果默认继承稿件设置）。
 *   · 目录选择走服务端原生对话框（/api/pick kind=folder），浏览器拿不到绝对路径；
 *     原生对话框超时/不可用时退回手输路径（服务端会校验并允许新建）。
 *   · 进度靠轮询 /export-video/status（1 秒一次），比 SSE 简单且够用。
 */

import { openHdrStudio, hdrPresetLibrary } from './hdr-studio.js';

let hdrCapabilities;
const CHECK_KEY = 'subfabric.exportVideo.prefs';

function $(id) { return document.getElementById(id); }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

/** 记住用户上次的选择（目录与编码参数），下次打开不用重配。 */
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(CHECK_KEY) || '{}') || {}; } catch { return {}; }
}
function savePrefs(p) {
  try { localStorage.setItem(CHECK_KEY, JSON.stringify(p)); } catch { /* 隐私模式 */ }
}

/* 后处理特效（微光/淡入）的配置存在浏览器 localStorage 里，服务端读不到。
 * 但"压制效果要和编辑器里看到的一致"是硬要求 —— 所以把**已经应用过特效的字幕正文**
 * 随导出请求一起送过去。取不到（没开项目/还没加载字幕）就留空，服务端回退到磁盘上的稿件。
 *
 * ⚠ 必须在**调用时**才去读 window.__sfExportContext：本模块的顶层代码先于 main.js 末尾的
 *   赋值执行，顶层缓存下来会永远是 undefined（这句是踩过的坑，别"优化"回模块级常量）。 */
function exportCtx() { return window.__sfExportContext || null; }

function currentSubtitle() {
  const ctx = exportCtx();
  if (!ctx || typeof ctx.getAssDoc !== 'function') return null;
  try {
    const doc = ctx.getAssDoc();
    if (!doc) return null;
    const raw = doc.serialize();
    if (typeof ctx.applyPostProcess !== 'function') return raw;
    const cfg = typeof ctx.getPostProcessConfig === 'function' ? ctx.getPostProcessConfig() : null;
    const targets = typeof ctx.getStyleTargets === 'function' ? ctx.getStyleTargets() : null;
    return ctx.applyPostProcess(raw, cfg, targets);
  } catch { return null; }
}

function toast(msg, ms) {
  if (typeof window.__sfToast === 'function') return window.__sfToast(msg, ms);
  // 退化：没有全局 toast 时用编辑器自己的（main.js 里那个不导出）
  const el = $('toast');
  if (!el) { console.log('[export-video]', msg); return; }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms || 2600);
}

const ACCEL_LABEL = {
  auto: '自动（优先独显）', nvidia: 'NVIDIA NVENC', amd: 'AMD AMF', intel: 'Intel QSV', cpu: 'CPU 软编码',
};
const CODEC_LABEL = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };

let dialogEl = null;
let pollTimer = null;
let dialogSeq = 0;
let currentProjectId = null;
let lastFocus = null;
/** 最近一次能力探测的结果（toolsOk 用于在没 ffmpeg 时禁用"开始导出"）。 */
const capabilities = { toolsOk: true, loaded: false, error: '' };

function ensureDialog() {
  if (dialogEl) return dialogEl;
  const el = document.createElement('div');
  el.id = 'sf-export-video';
  el.className = 'sf-ev-backdrop';
  el.hidden = true;
  el.innerHTML = `
    <div class="sf-ev-panel" role="dialog" aria-modal="true" aria-labelledby="sf-ev-title">
      <div class="sf-ev-head">
        <h2 id="sf-ev-title">导出视频</h2>
        <button type="button" class="sf-ev-x" id="sf-ev-close" aria-label="关闭">×</button>
      </div>
      <div class="sf-ev-body">
        <div class="sf-ev-row">
          <label class="sf-ev-label" for="sf-ev-dir">导出目录</label>
          <div class="sf-ev-dirrow">
            <input type="text" id="sf-ev-dir" class="sf-ev-input" placeholder="选择或输入一个绝对路径" spellcheck="false">
            <button type="button" class="btn btn-mini" id="sf-ev-browse">浏览…</button>
          </div>
        </div>

        <button type="button" class="btn btn-accent" id="sf-ev-studio" disabled>HDR 全窗口调色与双屏预览</button>
        <fieldset class="sf-ev-kinds">
          <legend class="sf-ev-label">导出内容</legend>
          <label class="sf-ev-kind"><input type="checkbox" id="sf-ev-k-bilingual" value="bilingual">
            <span><b>双语言硬字幕视频</b><em>把稿件字幕永久烧进画面，效果与编辑器里看到的一致</em></span></label>
          <label class="sf-ev-kind"><input type="checkbox" id="sf-ev-k-raw" value="raw">
            <span><b>生肉（原视频）</b><em>复制一份原片；链接下载的视频就在项目目录里</em></span></label>
          <label class="sf-ev-kind"><input type="checkbox" id="sf-ev-k-hdrRaw" value="hdrRaw">
            <span><b>HDR 生肉</b><em>将 SDR 原片上变换为 10bit HDR，不烧字幕</em></span></label>
          <label class="sf-ev-kind"><input type="checkbox" id="sf-ev-k-hdrBurn" value="hdrBurn">
            <span><b>HDR 熟肉</b><em>烧入双语字幕，英文高亮词跟随目标峰值</em></span></label>
          <label class="sf-ev-kind"><input type="checkbox" id="sf-ev-k-subtitle" value="subtitle">
            <span><b>字幕文件</b><em>当前稿件的 ASS，含你在设置里调好的样式</em></span></label>
        </fieldset>

        <section id="sf-hdr" hidden>
          <label class="sf-ev-field"><span>HDR 逆色调映射</span><select id="sf-hdr-preset"></select></label>
          <p class="sf-ev-hint" id="sf-hdr-note"></p>
          <p class="sf-ev-hint">仅限 SDR。H.264 自动改用 HEVC。启用场景或界面保护时会先扫描视频。英文高亮词固定使用目标峰值。</p>
          <div id="sf-hdr-fields"></div>
        </section>

        <details class="sf-ev-adv" id="sf-ev-adv">
          <summary>压制参数（可选，不改字幕样式）</summary>
          <div class="sf-ev-grid">
            <label class="sf-ev-field"><span>编码</span>
              <select id="sf-ev-codec"><option value="h264">H.264</option><option value="h265">H.265</option><option value="av1">AV1</option></select>
            </label>
            <label class="sf-ev-field"><span>加速</span>
              <select id="sf-ev-accel"><option value="auto">自动</option></select>
            </label>
            <label class="sf-ev-field"><span>画质（越小越清晰）</span>
              <input type="number" id="sf-ev-quality" min="0" max="63" step="1">
            </label>
            <label class="sf-ev-field"><span>线程（0=自动）</span>
              <input type="number" id="sf-ev-threads" min="0" max="64" step="1" value="0">
            </label>
          </div>
          <label class="sf-ev-check"><input type="checkbox" id="sf-ev-scenes" checked> 场景翻译（仅 SDR 双语硬字幕）</label>
          <label class="sf-ev-check"><input type="checkbox" id="sf-ev-overwrite"> 覆盖同名文件</label>
          <p class="sf-ev-hint" id="sf-ev-cap"></p>
        </details>

        <div class="sf-ev-progress" id="sf-ev-progress" hidden>
          <div class="sf-ev-step" data-kind="bilingual" hidden>
            <div class="sf-ev-stephead"><span>双语硬字幕</span><span class="sf-ev-stepmsg"></span></div>
            <div class="sf-ev-bar"><i></i></div>
          </div>
          <div class="sf-ev-step" data-kind="raw" hidden>
            <div class="sf-ev-stephead"><span>生肉</span><span class="sf-ev-stepmsg"></span></div>
            <div class="sf-ev-bar"><i></i></div>
          </div>
          <div class="sf-ev-step" data-kind="hdrRaw" hidden>
            <div class="sf-ev-stephead"><span>HDR 生肉</span><span class="sf-ev-stepmsg"></span></div>
            <div class="sf-ev-bar"><i></i></div>
          </div>
          <div class="sf-ev-step" data-kind="hdrBurn" hidden>
            <div class="sf-ev-stephead"><span>HDR 熟肉</span><span class="sf-ev-stepmsg"></span></div>
            <div class="sf-ev-bar"><i></i></div>
          </div>
          <div class="sf-ev-step" data-kind="subtitle" hidden>
            <div class="sf-ev-stephead"><span>字幕</span><span class="sf-ev-stepmsg"></span></div>
            <div class="sf-ev-bar"><i></i></div>
          </div>
          <ul class="sf-ev-notes" id="sf-ev-notes" hidden></ul>
        </div>

        <div class="sf-ev-outputs" id="sf-ev-outputs" hidden>
          <div class="sf-ev-out-title">导出文件</div>
          <ul class="sf-ev-out-list" id="sf-ev-out-list"></ul>
        </div>
      </div>
      <div class="sf-ev-foot">
        <span class="sf-ev-status" id="sf-ev-status"></span>
        <button type="button" class="btn" id="sf-ev-cancel" hidden>取消压制</button>
        <button type="button" class="btn" id="sf-ev-dismiss">关闭</button>
        <button type="button" class="btn btn-accent" id="sf-ev-start">开始导出</button>
      </div>
    </div>`;
  document.body.appendChild(el);
  return (dialogEl = el);
}

/** 拉一次能力探测，填充加速选项并说明这台机器能跑什么。 */
async function loadCapabilities(pid) {
  try {
    const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/export-video/capabilities`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || r.status);

    /* ffmpeg/ffprobe 根本跑不起来：整块禁用，并说清楚要装什么。
     * 这种情形下 accelerators 全是 false、cpu 全是 null —— 若照常拼提示会变成
     * "未检测到可用硬件编码，将用 CPU"，让人以为只是慢，实际点下去必然失败。 */
    const toolsOk = !(d.tools && d.tools.ok === false);
    capabilities.toolsOk = toolsOk;
    if (!toolsOk) {
      const miss = (d.tools && d.tools.missing) || ['ffmpeg', 'ffprobe'];
      $('sf-ev-cap').textContent =
        `找不到 ${miss.join(' 与 ')}：压制字幕需要它。请安装 ffmpeg 并加入 PATH，`
        + '或用环境变量 FFMPEG_PATH / FFPROBE_PATH 指定完整路径（装好后重开本窗口）。';
      $('sf-ev-accel').innerHTML = '<option value="auto">自动</option>';
      $('sf-ev-accel').disabled = true;
      const b = $('sf-ev-k-bilingual');
      b.disabled = true; b.checked = false;
      return d;
    }

    const sel = $('sf-ev-accel');
    const keep = sel.value;
    // 上一次打开时可能因 ffmpeg 缺失被禁用；此时已确认工具可用，必须恢复。
    sel.disabled = false;
    sel.innerHTML = '';
    const order = ['auto'];
    for (const k of ['nvidia', 'amd', 'intel']) if (d.accelerators && d.accelerators[k]) order.push(k);
    order.push('cpu');
    for (const k of order) {
      const o = document.createElement('option');
      o.value = k; o.textContent = ACCEL_LABEL[k] || k;
      sel.appendChild(o);
    }
    // 记住的选择在新探测里不存在时退回 auto
    sel.value = order.includes(keep) ? keep : 'auto';

    const bits = [];
    if (d.hdr?.missing?.length) bits.push('FFmpeg 缺少 HDR 滤镜 · ' + d.hdr.missing.join(', '));
    bits.push(d.ffmpeg ? `ffmpeg ${d.ffmpeg}` : 'ffmpeg 版本未知');
    if (d.gpus && d.gpus.length) bits.push(d.gpus.join(' / '));
    const accels = ['nvidia', 'amd', 'intel'].filter(k => d.accelerators && d.accelerators[k]);
    // GPU 优先：直接把"这个格式会用哪个方案"讲明白
    if (accels.length) {
      const auto = d.autoChoice || {};
      const perCodec = ['h264', 'h265', 'av1']
        .filter(c => auto[c] && auto[c].usable)
        .map(c => `${CODEC_LABEL[c]}→${ACCEL_LABEL[auto[c].accel] || auto[c].accel}`)
        .join('、');
      bits.push('GPU 优先：' + accels.map(k => ACCEL_LABEL[k] || k).join('、') + (perCodec ? `（${perCodec}）` : ''));
    } else {
      bits.push('未检测到可用的 GPU 编码器，将用 CPU');
    }
    if (d.cpu) {
      const cpuOk = Object.entries(d.cpu).filter(([, v]) => v && v.usable).map(([k]) => CODEC_LABEL[k] || k);
      if (cpuOk.length) bits.push('CPU 可用：' + cpuOk.join('、'));
    }
    $('sf-ev-cap').textContent = bits.join(' · ');
    return d;
  } catch (e) {
    capabilities.error = String((e && e.message) || e);
    $('sf-ev-cap').textContent = '能力探测失败：' + capabilities.error;
    return null;
  }
}

function setQualityDefault() {
  const codec = $('sf-ev-codec').value;
  const accel = $('sf-ev-accel').value;
  // 与后端 defaultQualityFor 保持一致：AV1 的合理 CRF 明显更大
  const q = codec === 'av1' ? (accel === 'cpu' ? 35 : 30) : 23;
  $('sf-ev-quality').value = String(q);
}

function readHdr() {
  const values = {};
  for (const input of $('sf-hdr-fields').querySelectorAll('[data-param]')) {
    values[input.dataset.param] = input.type === 'checkbox' ? input.checked
      : input.tagName === 'SELECT' ? Number(input.value)
      : Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : input._initial;
  }
  return values;
}

function renderHdr(schema, prefs) {
  const box = $('sf-hdr-fields'), presets = $('sf-hdr-preset');
  box.replaceChildren();
  presets.replaceChildren();
  if (!schema) return;
  const library = hdrPresetLibrary(schema);
  for (const key of [...library.builtins, ...library.names()]) presets.add(new window.Option(key,key));
  presets.add(new window.Option('自定义',''));
  if (prefs.hdr) presets.value = library.values(prefs.hdrPreset) ? prefs.hdrPreset : '';
  function fill(values) {
    for (const input of box.querySelectorAll('[data-param]')) {
      const key = input.dataset.param;
      const v = values[key] ?? input._initial;
      if (input.type === 'checkbox') input.checked = v;
      else input.value = v;
    }
    refreshHdr();
  }
  for (const [title,fields] of Object.entries(schema.groups)) {
    const section = document.createElement('details');
    section.className = 'sf-ev-adv';
    section.open = !box.childElementCount;
    section.innerHTML = '<summary>'+esc(title)+'</summary><div class="sf-ev-grid"></div>';
    const grid = section.lastChild;
    for (const [key,[label,initial,min,max,step,options]] of Object.entries(fields)) {
      const row = document.createElement('label'), input = document.createElement(options ? 'select' : 'input');
      input.dataset.param = key;
      input._initial = initial;
      if (options) {
        row.className = 'sf-ev-field';
        options.forEach((name,i) => {
          const option = new window.Option(name,String(i));
          option.disabled = (key === 'aiEngine' && schema.aiAvailable?.[i] === false) ||
            (key === 'aiStrategy' && i > 0 && schema.aiAccelerated === false);
          if (key === 'aiStrategy' && option.disabled) option.textContent += '（未安装）';
          input.add(option);
        });
        row.append(label,input);
      } else if (typeof initial === 'boolean') {
        row.className = 'sf-ev-check';
        input.type = 'checkbox';
        row.append(input,label);
      } else {
        row.className = 'sf-ev-field';
        Object.assign(input,{type:'number',min,max,step,required:true});
        const caption = document.createElement('span');
        caption.textContent = label;
        input.title = min+' – '+max;
        row.append(caption,input);
      }
      grid.append(row);
    }
    box.append(section);
  }
  presets.onchange = () => { if (presets.value) fill(library.values(presets.value)); };
  box.oninput = () => { presets.value = ''; refreshHdr(); };
  fill(prefs.hdr || {});
}

function refreshHdr() {
  const enabled = $('sf-ev-k-hdrRaw').checked || $('sf-ev-k-hdrBurn').checked;
  $('sf-hdr').hidden = !enabled;
  if (!enabled) return;
  const inputs = $('sf-hdr-fields');
  const field = key => inputs.querySelector('[data-param="'+key+'"]');
  if (field('independent')) {
    for (const key of ['en','zh','unsung']) field(key).disabled = !field('independent').checked;
    for (const key of ['adapt','percentile']) field(key).disabled = !field('adaptive').checked;
    const ai = Number(field('aiEngine')?.value || 0);
    for (const el of inputs.querySelectorAll('[data-param]')) {
      const key = el.dataset.param;
      el.closest('label').hidden = key === 'aiDevice' ? ai < 2 :
        key === 'aiStrategy' ? ai < 2 || field('aiDevice')?.value !== '4' :
        !!ai && !key.startsWith('bili') && !['aiEngine','peak','exposure','independent','colors','zh','en','unsung','outline','glow'].includes(key);
    }
    for (const section of inputs.children) {
      section.hidden = !section.querySelector('label:not([hidden])') ||
        (!!section.querySelector('[data-param="zh"]') && !$('sf-ev-k-hdrBurn').checked);
    }
  }
  const codec = $('sf-ev-codec').value === 'av1' ? 'AV1 10bit' : 'HEVC Main10';
  const peak = readHdr().peak;
  $('sf-hdr-note').textContent = codec+' · BT.2020 PQ · '+(Number.isFinite(peak)?peak:'—')+' nit';
}

function collectKinds() {
  return [...document.querySelectorAll('#sf-export-video input[type=checkbox][id^=sf-ev-k-]')]
    .filter(cb => cb.checked).map(cb => cb.value);
}

function updateStartState(job) {
  const kinds = collectKinds();
  const dir = $('sf-ev-dir').value.trim();
  const running = job && job.status === 'running';
  refreshHdr();
  $('sf-ev-studio').disabled = !!running || !capabilities.loaded || $('sf-ev-k-hdrRaw').disabled;
  const blockedByTools = !capabilities.toolsOk && kinds.some(k=>['bilingual','hdrRaw','hdrBurn'].includes(k));
  let why = '';
  if (!running && !capabilities.loaded) why = '正在检测本机的编码器…';
  else if (capabilities.error) why = '编码器检测失败：' + capabilities.error + '（仍可尝试导出）';
  else if (!kinds.length) why = '请至少选择一种导出内容';
  else if (!dir) why = '请先选择导出目录';
  else if (blockedByTools) why = '视频压制需要 ffmpeg，仍可复制原片或导出字幕';
  $('sf-ev-start').disabled = running || !capabilities.loaded || !kinds.length || !dir || blockedByTools;
  $('sf-ev-status').textContent = running ? '正在导出…' : why;
  $('sf-ev-start').textContent = running ? '导出中…' : (job && job.status === 'done' ? '再次导出' : '开始导出');
  $('sf-ev-cancel').hidden = !running;
  $('sf-ev-dismiss').hidden = running;
}

function renderSteps(job) {
  const box = $('sf-ev-progress');
  if (!job || !job.steps) { box.hidden = true; return; }
  box.hidden = false;
  for (const step of job.steps) {
    const el = box.querySelector(`.sf-ev-step[data-kind="${step.kind}"]`);
    if (!el) continue;
    el.hidden = false;
    const msg = el.querySelector('.sf-ev-stepmsg');
    const bar = el.querySelector('.sf-ev-bar > i');
    const pct = step.status === 'done' ? 100 : (step.pct || 0);
    bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
    el.dataset.status = step.status;
    const label = step.status === 'done' ? '✓ ' : (step.status === 'error' ? '✗ ' : '');
    msg.textContent = label + (step.message || '');
  }
  const notes = $('sf-ev-notes');
  const list = (job.notes || []).filter(Boolean);
  notes.hidden = !list.length;
  notes.innerHTML = list.map(n => `<li>${esc(n)}</li>`).join('');

  const outBox = $('sf-ev-outputs');
  const outList = $('sf-ev-out-list');
  const outputs = (job.outputs || []).filter(o => o && o.path);
  outBox.hidden = !outputs.length;
  outList.innerHTML = outputs.map((o) => {
    const name = o.path.split(/[\\/]/).pop();
    return `<li><b>${esc(name)}</b><code title="${esc(o.path)}">${esc(o.path)}</code></li>`;
  }).join('');
}

function stopPolling() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
}

function startPolling(pid, seq = dialogSeq) {
  stopPolling();
  const tick = async () => {
    if (seq !== dialogSeq || !dialogEl || dialogEl.hidden || currentProjectId !== pid) {
      stopPolling();
      return;
    }
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/export-video/status`);
      if (seq !== dialogSeq || !dialogEl || dialogEl.hidden || currentProjectId !== pid) return;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const job = await r.json();
      if (seq !== dialogSeq || !dialogEl || dialogEl.hidden || currentProjectId !== pid) return;
      renderSteps(job);
      updateStartState(job);
      if (job.status !== 'running') {
        stopPolling();
        if (job.status === 'done') {
          toast('导出完成：' + (job.outputs || []).map(o => o.path.split(/[\\/]/).pop()).join('、'), 6000);
        } else if (job.status === 'error') {
          toast('导出失败：' + (job.error || '未知错误'), 7000);
        } else if (job.status === 'cancelled') {
          toast('已取消导出', 3000);
        }
        $('sf-ev-status').textContent = job.status === 'done' ? '已完成' : (job.error || '');
      } else {
        pollTimer = setTimeout(tick, 1000);
      }
    } catch {
      stopPolling();
      if (seq !== dialogSeq || !dialogEl || dialogEl.hidden) return;
      const status = $('sf-ev-status');
      if (status) status.textContent = '进度读取失败，请关闭后重新打开导出窗口确认结果';
    }
  };
  tick();
}

/** 打开对话框。pid 为空时按钮全禁用（没打开项目就没有可导出的东西）。 */
export async function openExportVideoDialog(projectId) {
  const seq = ++dialogSeq;
  stopPolling();
  currentProjectId = projectId || null;
  const el = ensureDialog();
  if (el.hidden) lastFocus = document.activeElement;
  el.inert = false;
  el.hidden = false;
  document.body.classList.add('sf-ev-open');
  requestAnimationFrame(() => {
    const target = currentProjectId ? $('sf-ev-dir') : $('sf-ev-close');
    if (target) target.focus({ preventScroll: true });
  });

  const prefs = loadPrefs();
  if (prefs.outDir) $('sf-ev-dir').value = prefs.outDir;
  if (prefs.codec) $('sf-ev-codec').value = prefs.codec;
  $('sf-ev-threads').value = String(prefs.threads || 0);
  $('sf-ev-overwrite').checked = !!prefs.overwrite;
  const savedKinds = Array.isArray(prefs.kinds) && prefs.kinds.length ? prefs.kinds : ['bilingual'];
  for (const k of ['bilingual', 'raw', 'subtitle', 'hdrRaw', 'hdrBurn']) {
    const cb = $(`sf-ev-k-${k}`);
    if (cb) cb.checked = savedKinds.includes(k);
  }
  $('sf-ev-progress').hidden = true;
  for (const stepEl of el.querySelectorAll('.sf-ev-step')) stepEl.hidden = true;
  $('sf-ev-notes').hidden = true;
  $('sf-ev-outputs').hidden = true;
  $('sf-ev-out-list').innerHTML = '';
  $('sf-ev-cap').textContent = '正在检测本机的编码器…';
  $('sf-hdr').hidden = true;
  $('sf-ev-studio').disabled=true;
  capabilities.loaded = false;
  capabilities.error = '';
  capabilities.toolsOk = true;
  $('sf-ev-start').disabled = true;
  $('sf-ev-status').textContent = '正在检测本机的编码器…';

  if (!currentProjectId) {
    $('sf-ev-start').disabled = true;
    $('sf-ev-status').textContent = '请先在编辑器里打开一个项目';
    return;
  }

  const cap = await loadCapabilities(currentProjectId);
  if (seq !== dialogSeq || el.hidden) return;
  capabilities.loaded = true;
  for (const kind of ['hdrRaw','hdrBurn']) {
    const cb = $('sf-ev-k-'+kind);
    cb.disabled = !cap?.hasVideo || !cap.hdr || !!cap.hdr.missing?.length || !capabilities.toolsOk;
    if (cb.disabled) cb.checked = false;
  }
  hdrCapabilities=cap;
  renderHdr(cap?.hdr,prefs);
  if (cap) {
    $('sf-ev-k-bilingual').dataset.hasVideo = cap.hasVideo ? '1' : '';
    $('sf-ev-k-raw').dataset.hasVideo = cap.hasVideo ? '1' : '';
    const kbd = $('sf-ev-k-bilingual'), kr = $('sf-ev-k-raw');
    kbd.disabled = !cap.hasVideo || !capabilities.toolsOk; kr.disabled = !cap.hasVideo;
    if (!cap.hasVideo) {
      kbd.checked = false; kr.checked = false;
      const note = document.createElement('li');
      note.textContent = '这个项目没有关联视频，只能导出字幕文件。';
      $('sf-ev-notes').innerHTML = '';
      $('sf-ev-notes').appendChild(note);
      $('sf-ev-notes').hidden = false;
      $('sf-ev-progress').hidden = false;
    }
    $('sf-ev-k-subtitle').checked = $('sf-ev-k-subtitle').checked || !cap.hasVideo;
  }
  setQualityDefault();
  updateStartState(null);

  // 有正在跑的任务就直接接上进度
  try {
    const r = await fetch(`/api/projects/${encodeURIComponent(currentProjectId)}/export-video/status`);
    if (seq !== dialogSeq || el.hidden) return;
    if (!r.ok) return;
    const job = await r.json();
    if (seq !== dialogSeq || el.hidden) return;
    if (job && job.status === 'running') { renderSteps(job); updateStartState(job); startPolling(currentProjectId, seq); }
  } catch { /* 忽略 */ }
}

function closeDialog() {
  dialogSeq++;
  if (!dialogEl) return;
  dialogEl.inert = true;
  dialogEl.hidden = true;
  document.body.classList.remove('sf-ev-open');
  stopPolling();
  if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
  lastFocus = null;
}

async function browseFolder() {
  const btn = $('sf-ev-browse');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '打开选择框…';
  let killer = null;
  try {
    const ctl = new AbortController();
    // 服务端原生对话框 35s 超时，这里多留一点余量
    killer = setTimeout(() => ctl.abort(), 40000);
    const r = await fetch('/api/pick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'folder', purpose: 'video-export' }),
      signal: ctl.signal,
    });
    const d = await r.json();
    if (d && d.path) {
      $('sf-ev-dir').value = d.path;
      updateStartState(null);
    } else if (d && d.error) {
      toast(d.error + '（可以直接在输入框里粘贴路径）', 4200);
    }
  } catch {
    toast('系统对话框不可用，请直接在输入框里粘贴路径', 4200);
  } finally {
    if (killer) clearTimeout(killer);
    btn.disabled = false; btn.textContent = old;
  }
}

function launchStudio() {
  const pid=currentProjectId;
  if (!pid || !hdrCapabilities || $('sf-ev-studio').disabled) return;
  const raw=$('sf-ev-k-hdrRaw').checked, burn=$('sf-ev-k-hdrBurn').checked;
  const qRaw = $('sf-ev-quality').value.trim();
  const codec = $('sf-ev-codec').value, accel = $('sf-ev-accel').value;
  const defaultQ = codec === 'av1' ? (accel === 'cpu' ? 35 : 30) : 23;
  const quality = qRaw !== '' && Number.isFinite(Number(qRaw)) ? Number(qRaw) : defaultQ;
  const initial={
    remember:(hdr,name)=>{
      const hdrPreset=name==='自定义'?'':name;
      renderHdr(hdrCapabilities.hdr,{hdr,hdrPreset});
      savePrefs({...loadPrefs(),hdr,hdrPreset});
    },
    values:readHdr(),preset:$('sf-hdr-preset').value,name:hdrCapabilities.videoName,
    dir:$('sf-ev-dir').value,raw,burn:burn||(!raw&&!!hdrCapabilities.subtitleFile),
    codec,accel,
    accelerators:[...$('sf-ev-accel').options].map(o=>o.value),
    quality,threads:Number($('sf-ev-threads').value) || 0,
    overwrite:$('sf-ev-overwrite').checked,
  };
  if(!initial.raw&&!initial.burn)initial.raw=true;
  openHdrStudio({pid,schema:hdrCapabilities.hdr,initial,editorVideo:$('video'),subtitle:currentSubtitle,
    browse:async()=>{await browseFolder();return $('sf-ev-dir').value},
    submit:config=>{
      if (currentProjectId!==pid) return;
      for(const kind of ['raw','bilingual','subtitle','hdrRaw','hdrBurn'])
        $('sf-ev-k-'+kind).checked=kind==='hdrRaw'?config.raw:kind==='hdrBurn'&&config.burn;
      for(const key of ['dir','codec','accel','quality','threads'])$('sf-ev-'+key).value=config[key];
      $('sf-ev-overwrite').checked=config.overwrite;
      renderHdr(hdrCapabilities.hdr,{hdr:config.hdr,hdrPreset:config.preset});
      updateStartState(null);
      startExport();
    },
  });
}

async function startExport() {
  const pid = currentProjectId;
  if (!pid) return;
  const kinds = collectKinds();
  const outDir = $('sf-ev-dir').value.trim();
  const hdrEnabled = kinds.includes('hdrRaw') || kinds.includes('hdrBurn');
  if (hdrEnabled) {
    const invalid = $('sf-hdr-fields').querySelector('input:invalid');
    if (invalid) {
      invalid.closest('details').hidden = false;
      invalid.closest('details').open = true;
      invalid.reportValidity();
      return;
    }
  }
  const body = {
    kinds, outDir, hdr: hdrEnabled ? readHdr() : undefined,
    codec: $('sf-ev-codec').value,
    accel: $('sf-ev-accel').value,
    quality: Number($('sf-ev-quality').value),
    threads: Number($('sf-ev-threads').value) || 0,
    burnScenes: kinds.includes('bilingual') && $('sf-ev-scenes').checked,
    overwrite: $('sf-ev-overwrite').checked,
  };
  // 只在真的要压/要导字幕时带上正文（几 MB 的字幕没必要为"只导生肉"传一遍）
  if (kinds.includes('bilingual') || kinds.includes('hdrBurn') || kinds.includes('subtitle')) {
    const text = currentSubtitle();
    if (text) body.subtitleText = text;
  }
  savePrefs({
    outDir, codec: body.codec, threads: body.threads,
    overwrite: body.overwrite, kinds,
    hdr: body.hdr || loadPrefs().hdr, hdrPreset: hdrEnabled ? $('sf-hdr-preset').value : loadPrefs().hdrPreset,
  });

  $('sf-ev-start').disabled = true;
  $('sf-ev-studio').disabled = true;
  $('sf-ev-status').textContent = '启动中…';
  const seq = dialogSeq;
  try {
    if (body.burnScenes) await window.sfSaveScenes?.(pid);
    const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/export-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok) {
      const msg = d.error || ('导出失败：' + r.status);
      if (seq === dialogSeq && !dialogEl?.hidden) {
        updateStartState(null);
        $('sf-ev-status').textContent = msg;
      }
      toast(msg, 6000);
      return;
    }
    if (seq === dialogSeq && !dialogEl?.hidden) startPolling(pid, seq);
  } catch (e) {
    const msg = '导出请求失败：' + ((e && e.message) || e);
    if (seq === dialogSeq && !dialogEl?.hidden) {
      updateStartState(null);
      $('sf-ev-status').textContent = msg;
    }
    toast(msg, 5000);
  }
}

async function cancelExport() {
  const pid = currentProjectId;
  if (!pid) return;
  try {
    await fetch(`/api/projects/${encodeURIComponent(pid)}/export-video/cancel`, { method: 'POST' });
    $('sf-ev-status').textContent = '正在取消…';
  } catch { /* 轮询会把最终状态带回来 */ }
}

let bound = false;
function bindOnce() {
  if (bound) return;
  bound = true;
  const el = ensureDialog();
  el.addEventListener('click', (e) => {
    const t = e.target;
    if (t === el) return closeDialog();               // 点遮罩关闭
    if (t.id === 'sf-ev-close' || t.id === 'sf-ev-dismiss') return closeDialog();
    if (t.id === 'sf-ev-studio') return launchStudio();
    if (t.id === 'sf-ev-browse') return browseFolder();
    if (t.id === 'sf-ev-start') return startExport();
    if (t.id === 'sf-ev-cancel') return cancelExport();
  });
  el.addEventListener('change', (e) => {
    if (e.target.matches('input[type=checkbox][id^=sf-ev-k-]')) return updateStartState(null);
    if (e.target.id === 'sf-ev-codec') { setQualityDefault(); refreshHdr(); return; }
  });
  el.addEventListener('input', (e) => {
    if (e.target.id === 'sf-ev-dir') updateStartState(null);
  });
  document.addEventListener('keydown', (e) => {
    if (!$('sf-hdr-studio') && e.key === 'Escape' && dialogEl && !dialogEl.hidden) closeDialog();
  });
}

/** main.js 在项目打开时调用它把按钮点亮。 */
export function initExportVideoButton() {
  const btn = document.getElementById('btn-export-video');
  if (!btn) return;
  bindOnce();
  btn.addEventListener('click', () => {
    const pid = (window.__sfCurrentProjectId && window.__sfCurrentProjectId()) || null;
    openExportVideoDialog(pid);
  });
}
