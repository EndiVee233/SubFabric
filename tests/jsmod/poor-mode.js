/* 穷人模式：付费 LLM 不可用时，把翻译/语义分句的提示词按批导出给用户复制，
 * 用户拿任意外部工作流跑出结果再粘贴回来，后端复用既有校验落盘续跑。
 * 复用 export-video 的主题弹窗类（sf-ev-*）继承进出场动效；自带最小 scoped 样式。 */
let dialogEl = null, lastFocus = null, hooks = null;
let curId = null, stage = 'translate', exData = null, busy = false, lockedStage = null;
let reqGen = 0, reqCtrl = null;
const $ = (id) => document.getElementById(id);
const RESEG_LOCKED = '语义分句已完成，无需回填';
const TRANSLATE_LOCKED = '语义分句未完成：先完成分句才能翻译（顺序不可逆）';

/* 流水线顺序固定为 语义分句→翻译。停在哪个阶段就只开放哪个页签：
   停在翻译=分句已完成（禁回分句）；停在分句=翻译未开始（禁进翻译）。 */
function stageOfDraft(d) {
  const s = (d && (d.failedStage || d.stage)) || '';
  if (s.includes('分句')) return 'reseg';
  if (s.includes('翻译')) return 'translate';
  return null;
}

function injectStyle() {
  if (document.getElementById('sf-pm-style')) return;
  const s = document.createElement('style');
  s.id = 'sf-pm-style';
  /* 主题适配说明（放在模板串外：串内中文注释会被 i18n 文案扫描当成可见文案）：
     Windows UWP 近直角、完整点击区域、主题边框与焦点，复用 .btn 的 uwp 口径；
     Material You 更圆的角。 */
  s.textContent = `
  #sf-poor-mode .sf-ev-panel{width:min(760px,100%)}
  #sf-poor-mode .sf-pm-tabs{display:flex;gap:8px;margin-bottom:4px}
  #sf-poor-mode .sf-pm-tab{flex:1;padding:8px 12px;border:1px solid var(--line,#d8ddd9);border-radius:10px;background:var(--surface,#fff);color:var(--text,#1b201c);cursor:pointer;font:inherit;font-size:12.5px;font-weight:600}
  #sf-poor-mode .sf-pm-tab:hover{background:var(--surface-2,#f3f5f3);border-color:var(--accent,#ff7a45)}
  #sf-poor-mode .sf-pm-tab[aria-selected="true"]{border-color:var(--accent,#ff7a45);color:var(--accent-text,var(--accent,#ff7a45));box-shadow:inset 0 0 0 1px var(--accent,#ff7a45)}
  #sf-poor-mode .sf-pm-info{margin:2px 0 4px;color:var(--muted,#6b756e);font-size:12px}
  #sf-poor-mode .sf-pm-sec{display:grid;gap:6px}
  #sf-poor-mode .sf-pm-lab{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:var(--muted,#6b756e)}
  #sf-poor-mode textarea{width:100%;box-sizing:border-box;min-height:120px;resize:vertical;font:12px/1.55 ui-monospace,"Cascadia Mono",Consolas,monospace;padding:9px 12px;border:1px solid var(--line,#d8ddd9);border-radius:10px;background:var(--surface-2,#f3f5f3);color:var(--text,#1b201c)}
  #sf-poor-mode textarea:focus{outline:2px solid var(--accent,#ff7a45);outline-offset:1px}
  #sf-poor-mode textarea::placeholder{color:var(--muted,#6b756e)}
  #sf-poor-mode .sf-pm-prompt{min-height:170px;max-height:260px}
  #sf-poor-mode .sf-pm-status{font-size:12px;min-height:18px;color:var(--muted,#6b756e)}
  #sf-poor-mode .sf-pm-done{color:var(--accent-text,var(--accent,#ff7a45));font-weight:600}
  #sf-poor-mode .sf-pm-tab:disabled{opacity:.45;cursor:not-allowed}
  #sf-poor-mode .sf-pm-tab:disabled:hover{background:var(--surface,#fff);border-color:var(--line,#d8ddd9)}
  .sf-studio[data-design=uwp] #sf-poor-mode .sf-pm-tab,
  .sf-studio[data-design=uwp] #sf-poor-mode textarea{border-radius:2px}
  .sf-studio[data-design=uwp] #sf-poor-mode .sf-pm-tab{min-height:32px;background:var(--surface);color:var(--text);border:1px solid var(--line);box-shadow:0 1px 2px #00000014}
  .sf-studio[data-design=uwp] #sf-poor-mode .sf-pm-tab:hover{background:var(--surface-2);border-color:var(--accent)}
  .sf-studio[data-design=uwp] #sf-poor-mode .sf-pm-tab:disabled:hover{background:var(--surface);border-color:var(--line)}
  .sf-studio[data-design=uwp] #sf-poor-mode .sf-pm-tab[aria-selected="true"]{border-color:var(--accent);color:var(--accent-text,var(--accent));box-shadow:inset 0 0 0 1px var(--accent)}
  .sf-studio[data-design=uwp] #sf-poor-mode .btn{min-height:32px;padding:7px 14px;border-radius:2px;background:var(--surface);color:var(--text);border:1px solid var(--line);box-shadow:0 1px 2px #00000014;font-size:12px;font-weight:600}
  .sf-studio[data-design=uwp] #sf-poor-mode .btn:hover{background:var(--surface-2);border-color:var(--accent)}
  .sf-studio[data-design=uwp] #sf-poor-mode .btn-mini{min-height:28px;padding:4px 9px;font-size:11px}
  .sf-studio[data-design=uwp] #sf-poor-mode .btn-accent,
  .sf-studio[data-design=uwp] #sf-poor-mode .btn-accent:hover{background:var(--accent);color:var(--on-accent);border-color:var(--accent)}
  .sf-studio[data-theme-pack="material-you"] #sf-poor-mode .sf-pm-tab,
  .sf-studio[data-theme-pack="material-you"] #sf-poor-mode textarea{border-radius:12px}
  `;
  document.head.appendChild(s);
}

function ensureDialog() {
  if (dialogEl) return dialogEl;
  injectStyle();
  const el = document.createElement('div');
  el.id = 'sf-poor-mode';
  el.className = 'sf-ev-backdrop';
  el.hidden = true;
  el.innerHTML = `
    <div class="sf-ev-panel" role="dialog" aria-modal="true" aria-labelledby="sf-pm-title">
      <div class="sf-ev-head">
        <h2 id="sf-pm-title">穷人模式 · 手动翻译 / 分句</h2>
        <button type="button" class="sf-ev-x" id="sf-pm-close" aria-label="关闭">×</button>
      </div>
      <div class="sf-ev-body">
        <div class="sf-pm-tabs" role="tablist">
          <button type="button" class="sf-pm-tab" id="sf-pm-tab-translate" role="tab" aria-selected="true">翻译</button>
          <button type="button" class="sf-pm-tab" id="sf-pm-tab-reseg" role="tab" aria-selected="false">语义分句</button>
        </div>
        <div class="sf-pm-info" id="sf-pm-info">正在读取待处理批…</div>
        <div class="sf-pm-sec">
          <div class="sf-pm-lab"><span>① 复制提示词，交给任意外部工作流</span>
            <button type="button" class="btn btn-mini" id="sf-pm-copy">复制提示词</button></div>
          <textarea class="sf-pm-prompt" id="sf-pm-prompt" readonly spellcheck="false"></textarea>
        </div>
        <div class="sf-pm-sec">
          <div class="sf-pm-lab"><span>② 把跑出的结果粘贴回来</span>
            <button type="button" class="btn btn-accent btn-mini" id="sf-pm-submit">提交回填</button></div>
          <textarea id="sf-pm-result" spellcheck="false" placeholder="粘贴外部工作流的输出（翻译：与输入等长、按序号对应的 JSON；分句：按原词顺序复述并加标点）"></textarea>
        </div>
        <div class="sf-pm-status" id="sf-pm-status"></div>
      </div>
      <div class="sf-ev-foot">
        <span class="sf-ev-status" id="sf-pm-foot"></span>
        <button type="button" class="btn" id="sf-pm-dismiss">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(el);
  $('sf-pm-close').addEventListener('click', closeDialog);
  $('sf-pm-dismiss').addEventListener('click', closeDialog);
  el.addEventListener('mousedown', (e) => { if (e.target === el) closeDialog(); });
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDialog(); });
  $('sf-pm-tab-translate').addEventListener('click', () => switchStage('translate'));
  $('sf-pm-tab-reseg').addEventListener('click', () => switchStage('reseg'));
  $('sf-pm-copy').addEventListener('click', copyPrompt);
  $('sf-pm-submit').addEventListener('click', submitResult);
  return (dialogEl = el);
}

function setStatus(msg, done) {
  const s = $('sf-pm-status');
  s.textContent = msg || '';
  s.classList.toggle('sf-pm-done', !!done);
}

async function api(action, payload, projectId = curId, signal) {
  const r = await fetch(`/api/projects/${encodeURIComponent(projectId)}/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}), signal,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}

function renderExport(ex) {
  exData = ex;
  const info = $('sf-pm-info'), prompt = $('sf-pm-prompt');
  if (ex.done) {
    info.textContent = ex.stage === 'reseg'
      ? `语义分句已全部完成（共 ${ex.batchTotal || 0} 批）。点卡片「重试」继续流水线。`
      : `翻译已全部完成（共 ${ex.totalLines || 0} 行）。点卡片「重试」收尾出稿。`;
    prompt.value = '';
    $('sf-pm-submit').disabled = true;
    $('sf-pm-copy').disabled = true;
    setStatus('本阶段没有待处理批了。', true);
    return;
  }
  $('sf-pm-submit').disabled = false;
  $('sf-pm-copy').disabled = false;
  if (ex.stage === 'reseg') {
    info.textContent = `语义分句 第 ${ex.batchIndex + 1}/${ex.batchTotal} 批 · 本批 ${ex.count} 词（${ex.fromWord}–${ex.toWord}）· 剩余 ${ex.remainingBatches} 批`;
  } else {
    info.textContent = `翻译 第 ${ex.batchIndex + 1}/${ex.batchTotal} 批 · 本批 ${ex.count} 行（第 ${ex.fromLine}–${ex.toLine} 行）· 剩余 ${ex.remainingLines} 行`;
  }
  prompt.value = `【系统指令】\n${ex.system}\n\n【输入】\n${ex.user}`;
  setStatus('');
}

async function loadExport() {
  if (reqCtrl) reqCtrl.abort();
  const ctl = reqCtrl = new AbortController();
  const gen = ++reqGen, pid = curId, targetStage = stage;
  const info = $('sf-pm-info');
  info.textContent = '正在读取待处理批…';
  setStatus('');
  try {
    const ex = await api('manual-export', { stage: targetStage }, pid, ctl.signal);
    if (gen !== reqGen || ctl.signal.aborted || curId !== pid) return;
    renderExport(ex);
  } catch (e) {
    if (gen !== reqGen || ctl.signal.aborted || curId !== pid) return;
    info.textContent = '';
    setStatus('读取失败：' + e.message);
  } finally {
    if (reqCtrl === ctl) reqCtrl = null;
  }
}

function switchStage(s) {
  if (busy || s === stage || s !== lockedStage) return;
  stage = s;
  $('sf-pm-tab-translate').setAttribute('aria-selected', String(s === 'translate'));
  $('sf-pm-tab-reseg').setAttribute('aria-selected', String(s === 'reseg'));
  $('sf-pm-result').value = '';
  loadExport();
}

async function copyPrompt() {
  const text = $('sf-pm-prompt').value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setStatus('提示词已复制，去外部工作流跑吧。');
  } catch {
    const ta = $('sf-pm-prompt'); ta.focus(); ta.select();
    try { document.execCommand('copy'); setStatus('提示词已复制。'); }
    catch { setStatus('复制失败，请手动全选复制。'); }
  }
}

async function submitResult() {
  if (busy || !exData || exData.done) return;
  const content = $('sf-pm-result').value;
  if (!content.trim()) { setStatus('请先粘贴结果。'); return; }
  if (reqCtrl) reqCtrl.abort();
  const ctl = reqCtrl = new AbortController();
  const gen = ++reqGen, pid = curId, targetStage = stage;
  busy = true;
  $('sf-pm-submit').disabled = true;
  setStatus('正在校验回填…');
  try {
    const r = await api('manual-import', { stage: targetStage, content }, pid, ctl.signal);
    if (gen !== reqGen || ctl.signal.aborted || curId !== pid) return;
    if (hooks && hooks.toast) hooks.toast(r.done ? '本阶段全部回填完成！点卡片「重试」继续。' : `已回填 ${r.filled || ''}，自动读取下一批…`);
    $('sf-pm-result').value = '';
    if (hooks && hooks.refresh) hooks.refresh();
    if (r.done) { renderExport({ done: true, stage: targetStage, batchTotal: r.batchTotal, totalLines: r.totalLines }); }
    else await loadExport();
  } catch (e) {
    if (gen !== reqGen || ctl.signal.aborted || curId !== pid) return;
    setStatus('回填失败：' + e.message);
    $('sf-pm-submit').disabled = false;
  } finally {
    if (reqCtrl === ctl) reqCtrl = null;
    if (gen === reqGen) busy = false;
  }
}

function closeDialog() {
  ++reqGen;
  if (reqCtrl) { reqCtrl.abort(); reqCtrl = null; }
  busy = false;
  if (!dialogEl) return;
  dialogEl.inert = true;
  dialogEl.hidden = true;
  document.body.classList.remove('sf-ev-open');
  if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
  lastFocus = null;
}

/** 打开穷人模式。hooks: { toast(msg), refresh() } 由稿件库注入；draft 用于判定停留阶段。 */
export async function openPoorMode(projectId, h, draft) {
  ++reqGen;
  if (reqCtrl) { reqCtrl.abort(); reqCtrl = null; }
  busy = false;
  curId = projectId; hooks = h || null;
  const el = ensureDialog();
  if (el.hidden) lastFocus = document.activeElement;
  el.inert = false; el.hidden = false;
  document.body.classList.add('sf-ev-open');
  $('sf-pm-result').value = '';
  lockedStage = stageOfDraft(draft);
  const tT = $('sf-pm-tab-translate'), tR = $('sf-pm-tab-reseg');
  tT.disabled = lockedStage !== 'translate';
  tR.disabled = lockedStage !== 'reseg';
  tT.title = lockedStage === 'translate' ? '' : TRANSLATE_LOCKED;
  tR.title = lockedStage === 'reseg' ? '' : RESEG_LOCKED;
  tT.setAttribute('aria-selected', String(lockedStage === 'translate'));
  tR.setAttribute('aria-selected', String(lockedStage === 'reseg'));
  if (!lockedStage) {
    stage = null; exData = null;
    const name = (draft && (draft.failedStage || draft.stage)) || '未知阶段';
    $('sf-pm-info').textContent = `当前停在「${name}」，穷人模式仅覆盖语义分句与翻译`;
    $('sf-pm-prompt').value = '';
    $('sf-pm-copy').disabled = true;
    $('sf-pm-submit').disabled = true;
    setStatus('先让流水线走到语义分句或翻译，再用穷人模式。');
    requestAnimationFrame(() => { const c = $('sf-pm-close'); if (c) c.focus({ preventScroll: true }); });
    return;
  }
  stage = lockedStage;
  requestAnimationFrame(() => { const t = $('sf-pm-copy'); if (t) t.focus({ preventScroll: true }); });
  await loadExport();
}