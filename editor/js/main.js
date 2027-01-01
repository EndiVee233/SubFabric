/** 主逻辑: 状态管理 + 视频/字幕加载 + 各模块联动 */
import { fmtTime, parseTime, escapeHtml } from './util.js';
import { parseSRT, serializeSRT, splitBilingual, editSrtCue } from './srt.js';
import { AssDoc, assPlainText, isAssSubtitle, ASS_STYLE_PRESET_KIND, assStylePresetOf, parseAssStylePreset, applyAssStylePreset, findStyleForLang } from './ass.js';
import { overlappingSentences, analyzeKaraoke, pairRows, recalcWords, allocateWordTimes, buildWordSpecs, buildCleanAss, buildSpeakerAss, buildLangAss, sameTime, sentenceFromEvent, assColorToHex, speakerColorOf, speakerTagOf, speakerTextTagOf, HIGHLIGHT_COLORS, replaceWordHighlightColor, replaceKaraokeTag, normalizeKaraokeBaseColor, stripInlineFontSizeOverrides, resetEventMarginV, normalizeRoleGap, splitEnglishWords, kLineTokens, eligibleForWordConversion, mergeRowParts, setSpeakerTagInText, UNASSIGNED_ROLE, isUnassignedRole, stripSpeakerTag, ghostZhRows,
  // ── 上游 2.1.13 新增的导出（角色换色串色修复 / 中文标点归一 / 中文行预览 / 角色排序）──
  // 这些纯函数放在 karaoke.js 里以便单测；main.js 必须**显式导入**，
  // 否则下面的调用会在运行时 ReferenceError（fork 一直没导入 → 上游改动无从生效）。
  speakerNames, sortRoles, normalizeZhPunctuation, normalizeZhPunctuationInSentences,
  buildAnchorText, clearRoleAnnotations, withRoleColor, recolorRoleInRows, setWordHighlightColor, getWordHighlightColor,
  highlightTagForRebuild, applyRealignItems, realignTargetKey, ROLE_PALETTE, speakerSpansForRows,
  sentenceSpeakerNames, filterSentencesBySpeakers, continuousWordTimes, restoreDraftSpeakerLabels } from './karaoke.js';
import { editAnchorSentence, editWordSentence, editAssRow, retimeAssRow,
  WORD_MIN_GAP, moveAssWordBoundary, rebuildAssWordEvents } from './karaoke.js';
import { SrtOverlay } from './overlay.js';
// 分段导入（多人协作）：把一段字幕并进已有稿件的**纯逻辑**判定（有 tests/region-merge-test.mjs）
import { planRegionMerge, rowLabel, mergeSummary, resolveFillOnly, resolveReplace, eventsForReplacement } from '../region-merge.js';
import { parseChangeLog, changedCues, modificationWindow, localProtection, planLogImport, resolveLogImport,
  captureLogScope, attachImportEvents, stageAssLogMerge } from './log-import.js';
import { parseRegionTime } from '../region.js';
// 逐词字幕修复：把"被清空/错位"的逐词文本搬回来（有 tests/repair-words-test.mjs）。
// 用户实测过这种损坏：逐词行变空、文本连高亮标签一起跑到了同时间戳的另一行上。
import { prepareProjectAss, cancelProjectParse, preparePreview, cancelPreview, repairWordRows, normalizeAssColorTags } from './ass-work.js';
// 分段导入的 ASS 解析：**必须把逐词行按"句"聚合**。
// 逐词 ASS 里一句英文是"每词一条 Dialogue"，一条当一行会把它拆成上千行
// （用户实测：226 句的稿件被读成「区间内 43 行」、逐词高亮全丢）。
import { groupAssRows } from '../ass-group.js';
import { openPosition } from './subtitle-position.js';
import { initDisplayLayout, timelineLimit } from './display-layout.js';
import { AssPlayer } from './assplayer.js';
import { loadPostProcessConfig, savePostProcessConfig, prepareAssPresentation, stripEffectTagsSafe, cloneConfig } from './postprocess.js';
import { initEffectSchemes } from './effect-schemes.js';
import { initScreenOverlayUI } from './screen-overlay-ui.js';
import { OVERLAY_META_KEY, serializeOverlaysMeta } from './screen-overlay.js';
// 字幕样式预设库：命名保存 / 导入 / 导出（样式 + 后处理特效，纯逻辑见 tests/style-preset-test.mjs）
import {
  schemeKBase, makeStylePreset, presetSummary, parsePresetFile, serializePresetFile, loadPresetLibrary, savePresetLibrary,
  uniquePresetName, upsertPreset, removePresetById, renamePresetById, newPresetId, cleanPresetName
} from './style-preset.js';
import { Timeline } from './timeline.js';
import { EditorPanel } from './editor.js';
import { shortcuts, comboFromEvent } from './shortcuts.js';
import { initProjects } from './project.js';
import { initI18n, t } from './i18n.js';
import { ico } from './icons.js';
import { pickDanmaku, danmakuDuration, DUR_DEFAULT } from '../danmaku.js';
import { bindModalDrags } from './modal.js';
import { enhanceFontInput, loadFontNames } from './font-picker.js';
import { VideoCueEditor, CueTextDialog } from './videoedit.js';
import { splitSegments, replaceSegmentInRaw, escapeAssUser, leadPrefixLen, htmlPlainAndMap } from './segment.js';
import { initScenes } from './scene-editor.js';
import { initExportVideoButton } from './export-video.js';
import { initGlossaryReview } from './glossary-review.js';

/* ─────────── DOM ─────────── */
const video = document.getElementById('video');
const stage = document.getElementById('video-stage');
const stageHint = document.getElementById('stage-hint');
const statusFile = document.getElementById('status-file');
const btnExport = document.getElementById('btn-export');
const btnExportPack = document.getElementById('btn-export-pack');
const btnRegionImport = document.getElementById('btn-region-import');
const tlCursor = document.getElementById('tl-cursor-time');
const tlDuration = document.getElementById('tl-duration');
const rngFont = document.getElementById('rng-font');
const btnExportClean = document.getElementById('btn-export-clean');
const btnExportJson = document.getElementById('btn-export-json');
const btnExportZh = document.getElementById('btn-export-zh');
const btnExportEn = document.getElementById('btn-export-en');
const btnExportFull = document.getElementById('btn-export-full');
const btnExportAdvanced = document.getElementById('btn-export-advanced');
// 导出视频（硬字幕压制 / 生肉 / 字幕）—— 见 js/export-video.js
const btnExportVideo = document.getElementById('btn-export-video');
const btnDiarize = document.getElementById('btn-diarize');
const wordConvertStyle = document.getElementById('word-convert-style');
const wordConvertScope = document.getElementById('word-convert-scope');
const btnConvertWords = document.getElementById('btn-convert-words');
const btnWordContinuity = document.getElementById('btn-word-continuity');
const wordConvertLoading = document.getElementById('word-convert-loading');
const wordConvertHint = document.getElementById('word-convert-hint');
const assStyleEls = {
  group: document.getElementById('ass-style-group'),
  status: document.getElementById('ass-style-status'),
  zhName: document.getElementById('ass-style-zh-name'),
  enName: document.getElementById('ass-style-en-name'),
  zhFont: document.getElementById('ass-style-zh-font'),
  enFont: document.getElementById('ass-style-en-font'),
  zhSize: document.getElementById('ass-style-zh-size'),
  enSize: document.getElementById('ass-style-en-size'),
  zhBold: document.getElementById('ass-style-zh-bold'),
  enBold: document.getElementById('ass-style-en-bold'),
  zhItalic: document.getElementById('ass-style-zh-italic'),
  enItalic: document.getElementById('ass-style-en-italic'),
  wordColor: document.getElementById('ass-style-word-color'),
  wordColorVal: document.getElementById('ass-style-word-color-val'),
  kBase: document.getElementById('ass-style-k-base'),
  kBaseVal: document.getElementById('ass-style-k-base-val'),
  kSweep: document.getElementById('ass-style-k-sweep'),
  kSweepVal: document.getElementById('ass-style-k-sweep-val'),
  zhColor: document.getElementById('ass-style-zh-color'),
  zhColorVal: document.getElementById('ass-style-zh-color-val'),
  zhColor2: document.getElementById('ass-style-zh-color2'),
  zhColor2Val: document.getElementById('ass-style-zh-color2-val'),
  enColor: document.getElementById('ass-style-en-color'),
  enColorVal: document.getElementById('ass-style-en-color-val'),
  enColor2: document.getElementById('ass-style-en-color2'),
  enColor2Val: document.getElementById('ass-style-en-color2-val'),
  order: document.getElementById('ass-style-order'),
  orderVal: document.getElementById('ass-style-order-val'),
  zhFontNote: document.getElementById('ass-style-zh-font-note'),
  enFontNote: document.getElementById('ass-style-en-font-note'),
  zhFontMark: document.getElementById('ass-style-zh-font-mark'),
  enFontMark: document.getElementById('ass-style-en-font-mark'),
  zhFontFile: document.getElementById('ass-style-zh-font-file'),
  enFontFile: document.getElementById('ass-style-en-font-file'),
  presetExport: document.getElementById('ass-style-preset-export'),
  presetImport: document.getElementById('ass-style-preset-import'),
  presetFile: document.getElementById('ass-style-preset-file'),
  presetHint: document.getElementById('ass-style-preset-hint')
};

/* 双击视频默认会触发浏览器的原生全屏, 编辑字幕时很容易误触。这里禁掉：
 * ① controlsList 加 nofullscreen(控制条上不再有全屏按钮)
 * ② dblclick 阻止默认行为并记一个时间窗
 * ③ 兜底：万一浏览器还是进了全屏(不同版本对 preventDefault 的处理不一样), 立刻退出 */
let suppressVideoFsUntil = 0;
try {
  if (video.controlsList && typeof video.controlsList.add === 'function') video.controlsList.add('nofullscreen');
  else if ('controlsList' in video) video.setAttribute('controlslist', 'nofullscreen');
} catch {}
video.addEventListener('dblclick', (e) => {
  e.preventDefault();
  e.stopPropagation();
  suppressVideoFsUntil = Date.now() + 600;
  if (videoClickTimer) { clearTimeout(videoClickTimer); videoClickTimer = 0; }   // 双击: 取消单击的播放切换
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}, true);
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement && Date.now() < suppressVideoFsUntil) {
    document.exitFullscreen().catch(() => {});
  }
});

/* 点击视频区 = 播放/暂停（禁全屏不能把单击播放也禁掉）。
 * 双击已不再触发全屏，所以单击要等 ~240ms 排除双击，否则双击会连切两次等于没切。
 * 底部控制条区域交给原生控件，字幕上的单击与画面其余区域一致。 */
let videoClickTimer = 0;
let videoEditor = null;      // 视频区就地编辑器；实例在下面创建(见"视频区就地编辑"一节)
video.addEventListener('click', (e) => {
  if (!video.currentSrc) return;
  // 这一下点击是用来关掉视频区编辑框的 → 先把这个记号清掉（带在手上会把下一次正常单击吞掉）
  const swallowed = videoEditor ? videoEditor.consumeClick() : false;
  const r = video.getBoundingClientRect();
  if (r.bottom - e.clientY < 72) return;                       // 底部控制条: 原生控件自己处理
  if (videoClickTimer) { clearTimeout(videoClickTimer); videoClickTimer = 0; }
  if (swallowed) return;                                       // 这一下本来就只负责"关框"
  videoClickTimer = setTimeout(() => {
    videoClickTimer = 0;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }, 240);
});

/* ─────────── 模块实例 ─────────── */
const overlay = new SrtOverlay(document.getElementById('srt-overlay'), video);
/* ASS 渲染状态统一：就绪/初始化只写样式状态行（不再叠顶部 toast 抢「打开稿件 · 完成」的卡）；
 * 失败走右下角任务卡 —— 与其它任务同一种提示（用户截图：卡片与「ASS 渲染就绪」toast 叠在一起）。 */
const assRendererNotice = (msg) => {
  const ready = msg === 'ASS 渲染就绪';
  if (state.format === 'ass' && assStyleEls.status) {
    assStyleEls.status.textContent = ready
      ? (pendingFontNotice ? `ASS 预览已就绪；${pendingFontNotice}。` : 'ASS 预览已就绪，当前稿件样式已同步。')
      : msg;
    if (ready) pendingFontNotice = '';
  }
  if (ready || /^libass 初始化中/.test(msg)) return;
  if (jobCardEls.box) { jobCardShow('ASS 渲染 · 失败', msg, 100, ''); jobCardDone('ASS 渲染 · 失败', msg, false); }
  else toast(msg);
};
const assPlayer = new AssPlayer(video, assRendererNotice);
/* 预览通道：带上编辑器已解析好的中英样式名（比纯样式名推断更准 —— 它会结合逐词分析） */
function presentAss(text) {
  /* 方案里选过“中文在下/英文在上”时，重叠组也必须按同一方向排。
   * 没选过才让 overlap 重排从稿件现有双语对反推。 */
  return prepareAssPresentation(text, state.postProcessConfig, state.assStyleTargets, state.zhEnOrder);
}
assPlayer.postProcessor = text => location.hash === '#/home' ? null
  : preparePreview(text, state.postProcessConfig, state.assStyleTargets, state.zhEnOrder);
assPlayer.cancelPreparation = cancelPreview;
const timeline = new Timeline(document.getElementById('timeline'), video);
const panel = new EditorPanel();
bindModalDrags();
/* 诊断用(见 initDiag): 暴露实例供页面状态快照读取 */
window.__timeline = timeline;
window.__panel = panel;

/* ─────────── 状态 ─────────── */
const legacyFxConfig = loadPostProcessConfig();
// 词生长入口已关闭。保留旧样式预设中的参数，但原本的本机偏好照旧禁用该效果。
legacyFxConfig.grow.enabled = false;
const state = {
  format: null,          // 'srt' | 'ass'
  fileName: '',
  srtCues: [],
  assDoc: null,
  assStyleTargets: null,
  zhEnOrder: null,        // 'zh-top' | 'en-top'；用户/方案显式选择后，重叠组也按它排
  postProcessConfig: cloneConfig(legacyFxConfig),
  items: [],             // 编辑面板视图模型
  itemByRef: new Map(),  // ref(cue|event) → item
  newRows: new Set(),    // 新建但还没输入内容的行(用户不输入就离开 → 撤销)
  extraRoles: [],        // 用户手动添加、还没用到任何字幕上的角色 [{name, color}]
  trackMode: 'single',   // 字幕轨模式: 'single'=单行轨(所有块挤一条) | 'double'=双行轨(重叠块自动分到第 2 条)
  selected: null,
  videoLoaded: false,
  videoName: '',
  project: null          // 项目模式: { id, meta, loadPeaks } (project.js 维护; null=未用项目管理)
};
// Session-only acknowledgements; sentence signatures survive ASS row reconciliation.
const realignFailureKeys = new Set();

/** 调试出口：URL 里带 debug（如 #/project/xxx?debug）时把 state 挂到 window。
 *  为什么留着：自动化测试（CDP）读不到模块内的 state，就只能靠 DOM 文字反推 ——
 *  而"列表里明明有字、程序却读成空"这类问题，光看 DOM 是查不出来的（本次就踩了）。
 *  带条件判断，平时不影响行为，也不会被误用。 */
if (/[#?&/]debug\b/.test(location.href || '')) window.__state = state;

// 行内编辑的临时轨道只存在内存中；ASS 文档及导出始终是最后一次提交的数据。
let editPreview = null;
let previewTrack = null;
let previewFrame = 0;
const pendingPlaybackRows = new Set(); // 非播放句已提交，但视频轨等待播放到该句才同步
const EDIT_SETTLE_MS = 260;

/* ─────────── Toast ───────────
 * 分四级(成功/警告/失败/信息)：按文案里的关键词自动判级, 所以 100+ 个调用点不用改；
 * 想强制某级就把第 2 参传成 'ok'|'warn'|'err'|'info'。图标 + 左侧色条见 studio.css 的 #toast。 */
let toastTimer = null;
function toast(msg, ms = 2600, forceKind) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';                 // 定位/动画/分级样式都在 studio.css 的 #toast 里
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  const text = t(msg);                    // 显示出口统一翻译(含服务端返回的中文消息)
  const kind = forceKind
    || (/^(✗|×)/.test(text) ? 'err'
      : /^(⚠)/.test(text) ? 'warn'
        : /^(✓|✅)/.test(text) ? 'ok'
          : /失败|错误|无法|不存在|未配置|超时/.test(text) ? 'err'
            : /警告|为空|注意|重试|跳过/.test(text) ? 'warn'
              : /完成|成功|已就绪|已保存|已删除|已恢复|已放回/.test(text) ? 'ok'
                : 'info');
  const icon = kind === 'err' ? 'xCircle' : kind === 'warn' ? 'alert' : kind === 'ok' ? 'checkCircle' : 'info';
  el.classList.remove('toast-ok', 'toast-warn', 'toast-err', 'toast-info');
  el.classList.add('toast-' + kind);
  el.innerHTML = ico(icon) + '<span></span>';   // 图标与文案分成两个节点: 文案仍可被词典整体替换
  el.lastElementChild.textContent = text;
  /* 单行保持胶囊；换行撑高后改用大圆角矩形，避免长报错变成椭圆。 */
  el.classList.toggle('toast-tall', el.offsetHeight > 46);
  el.classList.remove('toast-out');
  el.classList.add('toast-in');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('toast-in');
    el.classList.add('toast-out');            // 动画结束后不用手动隐藏: 停在最后一帧(opacity 0)
  }, ms);
}

/* ─────────── 图标注入 ───────────
 * studio.html / 动态模板里用 data-ico="名字" 声明图标（见 js/icons.js），运行时统一插成内联 SVG。
 * 为什么插在**最前面**：SVG 与文案是两个节点，i18n 按文本节点查词典不受影响；
 * 千万别把图标塞进文案中间（会拆散文本，词典匹配不上）。重复调用是安全的（已注入会跳过）。 */
function applyIcons(root = document) {
  for (const el of root.querySelectorAll('[data-ico]')) {
    const first = el.firstElementChild;
    if (first && first.classList && first.classList.contains('ico')) continue;
    const svg = ico(el.dataset.ico);
    if (svg) el.insertAdjacentHTML('afterbegin', svg);
  }
}
/* 动态模板（设置页入口卡、运行时环境卡等由 project.js 渲染）插完 HTML 后要能补图标 ——
 * applyIcons 只扫**调用时已存在**的 [data-ico]，启动时跑过一次就再也不管新节点了。
 * 挂到 window 供其它模块在渲染后调用（与 __refreshBadCat / __notesReload 同一套路）。 */
window.__applyIcons = applyIcons;

/* ─────────── 可拖动分割线: 视频/时间轴(横) 与 左区/字幕列表(竖) ─────────── */
/* 右侧字幕面板宽度：拖动 #vsplit 后写 localStorage，下次打开编辑器（含刷新）沿用。
   区间与拖动时一致 280~720；时间轴高度另有 ss-tl-h 一套（见 setTlHeight）。 */
const PANEL_W_KEY = 'ss-panel-w';
const PANEL_W_MIN = 280;
const PANEL_W_MAX = 720;
const clampPanelW = (w) => Math.round(Math.max(PANEL_W_MIN, Math.min(PANEL_W_MAX, w)));
/* 磁吸：候选值离 target 在 radius 内时按平方衰减靠近（越近越“黏”，手感是阻尼），
   出了 radius 立刻回到 1:1 跟手。用于“视频刚好铺满播放区”的那一条比例线。 */
function magSnap(value, target, radius = 32) {
  if (!Number.isFinite(target) || !(radius > 0)) return value;
  const d = value - target;
  const t = Math.abs(d) / radius;
  if (t >= 1) return value;
  return target + Math.sign(d) * radius * t * t;
}
function bindSplit(el, onMove, onEnd) {
  if (!el) return;
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const app = document.getElementById('app');
    const cs = getComputedStyle(app);
    const startTl = document.getElementById('timeline-panel').getBoundingClientRect().height || 232;
    const startPw = parseFloat(cs.getPropertyValue('--panel-w')) || 400;
    const x0 = e.clientX, y0 = e.clientY;
    /* 拖拽起点的画面几何：拖动过程中逐步测量会把“吸附点”带着走，所以一次定死。 */
    const videoEl = document.getElementById('video');
    const ctx = {
      vw: videoEl ? videoEl.clientWidth : 0,
      vh: videoEl ? videoEl.clientHeight : 0,
      ar: videoEl && videoEl.videoWidth && videoEl.videoHeight ? videoEl.videoWidth / videoEl.videoHeight : 0,
    };
    const move = (ev) => onMove(app, ev.clientY - y0, ev.clientX - x0, startTl, startPw, ctx);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      overlay.fitToVideo();
      if (typeof onEnd === 'function') onEnd();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}
bindSplit(document.getElementById('hsplit'), (app, dy, dx, startTl, startPw, ctx) => {
  let h = startTl - dy;
  /* 视频刚好铺满（画面宽高比 = 播放区宽高比）时的高度：吸到这条线上。 */
  if (!app.dataset.layout && ctx && ctx.vh > 0 && ctx.ar > 0) {
    const fitH = startTl + ctx.vh - ctx.vw / ctx.ar;
    if (fitH >= TLH_MIN && fitH <= TLH_MAX()) h = magSnap(h, fitH, 32);
  }
  setTlHeight(h, true);    // 拖动即记住, 下次打开保持这个比例
});
bindSplit(document.getElementById('vsplit'), (app, dy, dx, startTl, startPw, ctx) => {
  let w = startPw - dx;
  /* 视频刚好铺满（宽度吃到刚好）时的面板宽：吸到这条线上。 */
  if (!app.dataset.layout && ctx && ctx.vh > 0 && ctx.ar > 0) {
    const fitW = ctx.vw + startPw - ctx.ar * ctx.vh;
    if (fitW >= PANEL_W_MIN && fitW <= PANEL_W_MAX) w = magSnap(w, fitW, 32);
  }
  app.style.setProperty('--panel-w', clampPanelW(w) + 'px');
  overlay.fitToVideo();
}, () => {
  const w = parseFloat(getComputedStyle(document.getElementById('app')).getPropertyValue('--panel-w'));
  if (isFinite(w) && w > 0) localStorage.setItem(PANEL_W_KEY, String(clampPanelW(w)));
});

/* ─────────── 波形图(ffmpeg 服务端提取; 视频不在服务端保存) ───────────
 * 本机 ffmpeg 对管道不流式输出进度, 进度提示用客户端计时: "波形生成中… 已用 Ns" */
let waveToastTimer = null;
function stopWaveToast() {
  clearInterval(waveToastTimer);
  waveToastTimer = null;
}
function startWaveToast() {
  const t0 = performance.now();
  stopWaveToast();
  const id = setInterval(() => {
    toast('波形生成中… 已用 ' + Math.round((performance.now() - t0) / 1000) + 's（视频越长耗时越久）', 120000);
  }, 500);
  waveToastTimer = id;
  toast('波形生成中… 已用 0s', 120000);
  return () => {
    if (waveToastTimer === id) {
      clearInterval(id);
      waveToastTimer = null;
    }
  };
}
/** 等视频元数据就绪拿到时长(波形分辨率按时长自适应, 必须在拿到 duration 后请求) */
function waitDuration(timeoutMs = 10000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      if (isFinite(video.duration) && video.duration > 0) return resolve(video.duration);
      if (performance.now() - t0 > timeoutMs) return resolve(0);
      setTimeout(tick, 120);
    };
    tick();
  });
}

/* 波形加载的"代次"守卫: 切视频/换项目后, 旧请求回来不能再往新状态上挂波形。
 * (曾出现: 切视频的瞬间旧 peaks 返回 → 新视频的时间轴挂上旧视频的波形, 怎么都对不上) */
let waveLoadGen = 0;
window.__projectAsyncReset = () => { ++waveLoadGen; stopWaveToast(); };

async function loadWaveformFromServer() {
  const gen = ++waveLoadGen;
  stopWaveToast();
  timeline.setPeaks(null);
  timeline.setWaveform(null);
  // 项目模式: 波形来自项目缓存(peaks.bin), 不再对视频重新生成
  if (state.project && state.project.loadPeaks) {
    state.project.loadPeaks();
    return;
  }
  const stop = startWaveToast();
  try {
    const dur = await waitDuration();
    if (gen !== waveLoadGen) return;
    try {
      const name = decodeURIComponent(state.videoUrl.split('/').pop() || '');
      // 首选峰值数据(矢量绘制, 任意缩放都锐利)
      const rp = await fetch('/api/peaks?name=' + encodeURIComponent(name) + '&dur=' + dur + '&rate=100');
      if (gen !== waveLoadGen) return;
      if (rp.ok) {
        const data = new Uint8Array(await rp.arrayBuffer());
        if (gen !== waveLoadGen) return;
        timeline.setPeaks({ data, rate: parseFloat(rp.headers.get('X-Peak-Rate') || '100'), ch: +(rp.headers.get('X-Peak-Ch') || 2) });
        toast('波形已就绪', 2000);
        return;
      }
      throw new Error('peaks HTTP ' + rp.status);
    } catch {
      if (gen !== waveLoadGen) return;
      // 兜底: 整段波形 PNG
      try {
        const name = decodeURIComponent(state.videoUrl.split('/').pop() || '');
        const resp = await fetch('/api/waveform?name=' + encodeURIComponent(name) + '&dur=' + dur);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const blob = await resp.blob();
        if (gen !== waveLoadGen) return;
        timeline.setWaveform(URL.createObjectURL(blob));
        toast('波形图已生成', 2000);
      } catch { if (gen === waveLoadGen) toast('波形生成失败'); }
    }
  } finally {
    stop();
  }
}
async function uploadWaveform(file) {
  const gen = ++waveLoadGen;
  stopWaveToast();
  timeline.setPeaks(null);
  timeline.setWaveform(null);
  const stop = startWaveToast();
  try {
    const dur = await waitDuration();
    if (gen !== waveLoadGen) return;
    try {
      // 首选峰值数据: 视频流式上传到服务端临时文件, 生成后立即删除(不保存)
      const rp = await fetch('/api/peaks-upload?dur=' + dur + '&rate=100', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file
      });
      if (gen !== waveLoadGen) return;
      if (!rp.ok) throw new Error('peaks HTTP ' + rp.status);
      const data = new Uint8Array(await rp.arrayBuffer());
      if (gen !== waveLoadGen) return;
      timeline.setPeaks({ data, rate: parseFloat(rp.headers.get('X-Peak-Rate') || '100'), ch: +(rp.headers.get('X-Peak-Ch') || 2) });
      toast('波形已就绪', 2000);
      return;
    } catch {
      if (gen !== waveLoadGen) return;
      try {
        const resp = await fetch('/api/waveform-upload?dur=' + dur, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file
        });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const blob = await resp.blob();
        if (gen !== waveLoadGen) return;
        timeline.setWaveform(URL.createObjectURL(blob));
        toast('波形图已生成', 2000);
      } catch { if (gen === waveLoadGen) toast('波形生成失败'); }
    }
  } finally {
    stop();
  }
}

/* ═══════════ 视频加载 ═══════════ */
function setTimelineDuration(seconds) {
  const duration = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  timeline.setDuration(duration);
  tlDuration.textContent = fmtTime(duration);
}

let mediaRetryTimer;
function loadVideoUrl(url, name, streaming = false) {
  clearTimeout(mediaRetryTimer);
  const project = state.project;
  const meta = project?.meta;
  // 先用本稿已提取的音频时长画字幕和波形，换稿时不能沿用上一稿的时长。
  setTimelineDuration(meta?.prepare?.duration || meta?.duration || 0);
  ++waveLoadGen;
  stopWaveToast();
  if (!streaming) setPlaybackAudioMode(null, false);
  // 换视频源前, 释放上一个已确定不再使用的 blob URL(本地文件用完后防泄漏); 同一 URL 不重复 revoke
  const old = state.videoUrl;
  if (old && old !== url && String(old).startsWith('blob:')) URL.revokeObjectURL(old);
  video.preload = streaming ? 'metadata' : 'auto';
  video.src = url;
  state.videoUrl = url;
  if (project && !streaming && url.startsWith('/api/media?')) {
    // 本地媒体首个 Range 请求卡住时，仅对仍在打开的同一视频重试一次。
    const src = video.src;
    mediaRetryTimer = setTimeout(() => {
      if (state.project !== project || video.src !== src || video.readyState > 0 || document.hidden) return;
      state.videoUrl = url + '&retry=' + Date.now();
      video.src = state.videoUrl;
    }, 6000);
  }
  state.videoName = name || '';
  state.videoLoaded = true;
  timeline.setVideo(video);
  stageHint.classList.add('hidden');
  toast('正在打开视频：' + name);
  // 服务端直读磁盘原文件提取波形(示例视频是站内相对路径), 不产生任何视频副本
  if (url && !/^blob:/i.test(url)) loadWaveformFromServer();
}

function loadVideoFile(file) {
  if (state.project && typeof Projects?.bindVideoFile === 'function') {
    void Projects.bindVideoFile(file);
    return;
  }
  loadVideoUrl(URL.createObjectURL(file), file.name);
  // 本地文件: 流式上传到服务端临时文件提取波形, 用完立即删除(服务端不保存视频)
  uploadWaveform(file);
}

/* 跳转预览：视频 seek 往往要 100~800ms（大文件要解码到关键帧），但时间轴/列表/字幕
 * 预览不必等它。点一下字幕块就先把 UI 和 libass 切到目标时间，seeked 后再交回视频。
 *
 * ⚠ 关键约束：**同一时刻只允许一个 seek 在飞**。
 * 拖进度条/连点时间轴时 input 事件是连串来的，每次都直接写 video.currentTime 会让
 * 浏览器反复中止上一个 seek 再去找关键帧 —— 实测（4 小时 7GB 的 AV1 稿件）一次拖动
 * 20 步能触发 21 次 seek、主线程被切成十来个 50ms+ 的长任务，表现就是"进度条点了
 * 半天不动、画面卡住"。这里的做法是：
 *   · UI/字幕立刻跳到目标时间（previewSeekT，tick 用它驱动时间轴与列表）
 *   · 元素 seek 合并到一帧一次；上一个还没落地就先不发，只留最后一个目标
 *   · seeked 之后再补发最后那个目标（最多多一次 seek，不是 N 次） */
let previewSeekT = null;
let previewSeekToken = 0;
let previewSeekTimer = 0;
let seekInflight = false;              // 元素上已有 seek 在飞
let seekPendingT = null;               // 等落地后再发的"最后一枪"
let seekFlushRaf = 0;
let seekInflightTimer = 0;
let seekStartedAt = 0;                 // 当前这枪发出的时刻
let seekWarmup = false;                // 正在为"冷元素"预热首段数据
let seekWarmupTimer = 0;
let seekWarmupAttempted = false;       // 一批跳转最多预热一次，超时后必须真正发出 seek

function scheduleSeekFlush() {
  if (seekFlushRaf) return;
  seekFlushRaf = requestAnimationFrame(() => { seekFlushRaf = 0; flushSeek(); });
}

/* 元素里是否已经有可用数据。readyState<2 且 buffered 为空 = 冷元素。
 * 冷元素上直接写 currentTime，Chromium 会把 seek 退化成**从第 0 字节顺序读**：
 * 实测 4 小时 7GB 的 AV1 稿件，点 3h30m 之后先取尾部 Cues，接着从 0 灌了 2GB，
 * 20 秒才走到 7964s（约 400 秒视频/秒），根本到不了目标；期间 seeking 恒为 true。
 * 有哪怕 2 秒缓冲时，同一操作 200~660ms 落地。 */
function seekHasData() {
  if (video.buffered.length > 0) return true;
  return video.readyState >= 2;
}

function endSeekWarmup() {
  if (!seekWarmup) return;
  seekWarmup = false;
  clearTimeout(seekWarmupTimer);
  video.removeEventListener('progress', onWarmupProgress);
  video.removeEventListener('loadeddata', onWarmupProgress);
  scheduleSeekFlush();
}
function onWarmupProgress() {
  if (video.buffered.length > 0 || video.readyState >= 2) endSeekWarmup();
}

/* 冷元素预热：把 preload 提到 auto 让首段数据先落地，最多等 1.2s（超时也照样发枪，
 * 交给下面的硬超时兜底）。UI/字幕早已跳到目标时间，用户感知仍是即时的。 */
function startSeekWarmup() {
  if (seekWarmup) return;
  seekWarmup = true;
  seekWarmupAttempted = true;
  try { if (video.preload !== 'auto') video.preload = 'auto'; } catch {}
  video.addEventListener('progress', onWarmupProgress);
  video.addEventListener('loadeddata', onWarmupProgress);
  seekWarmupTimer = setTimeout(endSeekWarmup, 1200);
}

function flushSeek() {
  if (seekInflight || seekWarmup || seekPendingT == null) return;
  const target = seekPendingT;
  /* 冷元素先热身，这一枪留在 seekPendingT 里，预热结束（或超时）后由 endSeekWarmup 补发。 */
  if (!seekHasData() && !seekWarmupAttempted && Math.abs(video.currentTime - target) > 1e-3) { startSeekWarmup(); return; }
  seekPendingT = null;
  seekWarmupAttempted = false;
  if (Math.abs(video.currentTime - target) <= 1e-3 && !video.seeking) return;
  seekInflight = true;
  seekStartedAt = performance.now();
  clearTimeout(seekInflightTimer);
  /* 兜底两级：
   * ① seeked 丢了（换轨/解码器异常）→ 1.5s 后元素不再 seeking 就放行；
   * ② 元素一直在 seeking 且超过 3.5s（就是上面那种退化扫描，4 小时稿件能卡 30s）→
   *    **硬放行**。原来这里写着 `if (video.seeking) return`，扫描期间 Seeking 恒为 true，
   *    seekInflight 永不解除 → 之后每次点击只进 seekPendingT 不发出，UI 被 previewSeekT 钉住，
   *    表现就是"再点别处也没反应"。放行后新一枪赋值 currentTime 会中止那次扫描。 */
  const armInflightTimer = () => {
    clearTimeout(seekInflightTimer);
    seekInflightTimer = setTimeout(() => {
      if (!video.seeking) {
        seekInflight = false;
        if (seekPendingT != null) scheduleSeekFlush();
        return;
      }
      if (performance.now() - seekStartedAt < 3500) { armInflightTimer(); return; }
      seekInflight = false;
      if (seekPendingT != null) scheduleSeekFlush();
    }, 1500);
  };
  armInflightTimer();
  try { video.currentTime = target; } catch {
    seekInflight = false;
    clearTimeout(seekInflightTimer);
  }
}

function requestSeek(t) {
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
  const target = Math.max(0, Math.min(duration, Number(t) || 0));
  if (!Number.isFinite(target) || !video.currentSrc) return 0;
  previewSeekT = target;
  const token = ++previewSeekToken;
  assPlayer.seek(target);                    // 字幕/逐词先跳到目标时间（worker 未就绪时忽略）
  seekPendingT = target;
  if (Math.abs(video.currentTime - target) <= 1e-3 && !video.seeking && !seekInflight) {
    /* 已经站在目标位置上：不会有 seeked 来收尾，必须当场交还给 video.currentTime。
     * 否则播放中 previewSeekT 会一直压着 tick，游标和列表会"冻"在点击那一刻。 */
    seekPendingT = null;
    previewSeekT = null;
  } else {
    scheduleSeekFlush();
  }
  /* 兜底：解码失败/seeked 丢失时不能让 UI 永远停在目标时间 */
  clearTimeout(previewSeekTimer);
  previewSeekTimer = setTimeout(() => { if (!seekInflight && seekPendingT == null) previewSeekT = null; }, 5000);
  return token;
}
video.addEventListener('seeked', () => {
  if (video.seeking) return;                 // 还有新的 seek 在路上
  seekInflight = false;
  clearTimeout(seekInflightTimer);
  if (seekPendingT != null) { scheduleSeekFlush(); return; }   // 还有"最后一枪"，UI 继续停在目标时间
  /* 落地了就把 UI 交回 video.currentTime。这里**不能**再比 0.05 的容差：
   * 播放中 seeked 有时会晚到几帧，currentTime 已经越过目标，容差会让 previewSeekT
   * 一直挂着 —— 表现是播放中跳转一次后进度条和游标冻住好几秒。 */
  previewSeekT = null;
  clearTimeout(previewSeekTimer);
});
video.addEventListener('emptied', () => {
  previewSeekT = null; seekPendingT = null; seekInflight = false;
  clearTimeout(previewSeekTimer); clearTimeout(seekInflightTimer);
  /* 换源时预热的监听/计时器一起收掉，否则旧的 progress 监听会一直挂着 */
  seekWarmup = false;
  seekWarmupAttempted = false;
  clearTimeout(seekWarmupTimer);
  video.removeEventListener('progress', onWarmupProgress);
  video.removeEventListener('loadeddata', onWarmupProgress);
});
window.__sfSeek = requestSeek;

/* ─────────── 播放音频源(项目模式) ───────────
 * 音频源=人声分离: 视频静音, 用模型分离后的 vocals.wav 同步发声;
 * 音频源=原视频: 视频正常出声。 */
const altAudio = new Audio();
altAudio.preload = 'auto';
let altMode = null;                    // null=视频原声 | 'vocals'=vocals.wav | 'online'=分离的在线音轨
let altUrl = '';                       // 当前已加载的音频地址(避免重复 reload)
let muteVideoForAlt = false;
function setPlaybackAudioMode(mode, hasVocals, bustCache, onlineTrack) {
  altMode = !state.project ? null : mode === 'vocals' && hasVocals ? 'vocals' : onlineTrack ? 'online' : null;
  const wasForced = muteVideoForAlt;
  muteVideoForAlt = altMode === 'vocals' && !onlineTrack;
  if (muteVideoForAlt || wasForced) video.muted = muteVideoForAlt;
  altAudio.volume = video.volume;
  altAudio.muted = !muteVideoForAlt && video.muted;
  if (altMode) {
    const url = altMode === 'online' ? onlineTrack
      : `/api/projects/${state.project.id}/vocals` + (bustCache ? '?v=' + Date.now() : '');
    if (altUrl !== url) {              // 重新生成后带时间戳参数强制换新音频
      altUrl = url;
      altAudio.preload = altMode === 'online' ? 'metadata' : 'auto';
      altAudio.src = url;
    }
    if (!video.paused && video.readyState >= 3) { altSync(true); altAudio.play().catch(() => {}); }
  } else {
    altAudio.pause();
    if (altUrl) { altUrl = ''; altAudio.removeAttribute('src'); }
  }
}
function altSync(hard) {
  if (!altMode || !altUrl || altAudio.readyState === 0) return;
  if (hard || Math.abs(altAudio.currentTime - video.currentTime) > 0.18) {
    try { altAudio.currentTime = video.currentTime; } catch {}
  }
}
video.addEventListener('play', () => {
  if (!altMode) return;
  altAudio.playbackRate = video.playbackRate;
});
video.addEventListener('playing', () => {   // 视频已在播时才挂上 altAudio 的兜底
  if (altMode && altAudio.paused) { altSync(true); altAudio.play().catch(() => {}); }
});
altAudio.addEventListener('loadedmetadata', () => altSync(true));
video.addEventListener('pause', () => altAudio.pause());
video.addEventListener('waiting', () => { if (altMode && !muteVideoForAlt) altAudio.pause(); });
video.addEventListener('seeking', () => altSync(true));
video.addEventListener('seeked', () => altSync(true));
video.addEventListener('ratechange', () => { if (altMode) altAudio.playbackRate = video.playbackRate; });
video.addEventListener('timeupdate', () => altSync(false));   // 软同步: 漂移 >0.18s 才对齐
video.addEventListener('volumechange', () => {
  if (muteVideoForAlt && !video.muted) { video.muted = true; return; }
  altAudio.volume = video.volume;
  altAudio.muted = !muteVideoForAlt && video.muted;
});

function syncTimelineDuration() {
  if (Number.isFinite(video.duration) && video.duration > 0 && video.duration !== timeline.duration) {
    setTimelineDuration(video.duration);
  }
}
video.addEventListener('durationchange', syncTimelineDuration);
video.addEventListener('loadedmetadata', () => {
  clearTimeout(mediaRetryTimer);
  syncTimelineDuration();
  timeline.setVideo(video);
  overlay.fitToVideo();
});
window.addEventListener('resize', () => overlay.fitToVideo());
/* 上面这个 window resize 收不到"面板挤压"：拖分栏/收展侧栏只改 CSS grid 轨道，窗口本身没变。
 * 而 SRT 叠加层的位置是 fitToVideo 用 inline style 算出来的 —— 不重算就留在旧位置，
 * 画面上的字幕（以及视频区就地编辑框）会集体错位。直接盯 stage 的元素尺寸（与 videoedit 同一素材）。 */
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => overlay.fitToVideo()).observe(document.getElementById('video-stage'));
}

/* ═══════════ 字幕加载 ═══════════ */
const ASS_WORD_COLOR_META = 'SubFabricWordHighlightColor';
/** 卡拉OK(\k)行的两个形态参数（元数据 + 本地记住的默认值，与 SubFabricWordStyle 同一惯例） */
const ASS_K_BASE_META = 'SubFabricKaraokeBaseColor';
const K_BASE_KEY = 'sf-k-base';        // localStorage: 未唱默认色（新建/转换 k 行时用）
const K_SWEEP_KEY = 'sf-k-sweep';      // localStorage: 是否用 \kf 扫过（新建/转换 k 行时用）
const K_STYLE_META = 'SubFabricKaraokeStyle';

/** 记住的「未唱默认色」：没有记录时用英文样式的默认色（= 与普通英文字幕观感连续），再兜底白 */
function kBaseDefaultHex() {
  const saved = (() => { try { return localStorage.getItem(K_BASE_KEY) || ''; } catch { return ''; } })();
  if (/^#[0-9a-f]{6}$/i.test(saved)) return saved.toLowerCase();
  const en = state.assDoc && state.assStyleTargets && state.assDoc.getStyle(state.assStyleTargets.en);
  const hex = (en && assBgrToHex(en.primarycolour, null)) || null;
  return hex || '#ffffff';
}
/** 记住的「\kf 扫过」偏好 */
function kSweepDefault() {
  try { return localStorage.getItem(K_SWEEP_KEY) === '1'; } catch { return false; }
}
function rememberKDefaults(hex, sweep) {
  try {
    if (/^#[0-9a-f]{6}$/i.test(hex || '')) localStorage.setItem(K_BASE_KEY, hex.toLowerCase());
    localStorage.setItem(K_SWEEP_KEY, sweep ? '1' : '0');
  } catch { /* 隐私模式下写不了, 不影响本次会话 */ }
}
/** 当前稿件里 k 卡拉OK行（指定逐词样式）*/
function karaokeSentencesOf(style) {
  const t = String(style || '').toLowerCase();
  return ((state.kar && state.kar.sentences) || []).filter(s => s.karStyle === 'k' && String(s.style).toLowerCase() === t);
}
/* ASR 置信度元数据（server.js 写入 Script Info 注释；其它播放器会忽略这些 `;` 注释）。
 * 格式 `行号:分数:最差词下标` 逗号分隔 —— 行号对应字幕行顺序。
 * 阈值必须与 asr/confidence.py 的 LOW_CONFIDENCE 保持一致（后端判定与前端筛选同一口径）。
 * 注意：它声明在解析函数**之前** —— const 在声明前被引用会抛 TDZ 错误。 */
const ASS_CONFIDENCE_META = 'SubFabricConfidence';
const LOW_CONFIDENCE_UI = 0.60;   // 与 asr/confidence.py 的 LOW_CONFIDENCE 一致（真实样本扫出来的）

/** 解析置信度注释 → Map(行号 -> {score, low, worstWord})。
 *  容错优先：格式不对就跳过该条 —— 元数据坏了不能让整个字幕打不开。 */
function parseConfidenceMeta(assDoc) {
  const out = new Map();
  const raw = assDoc && assDoc.getScriptInfoComment
    ? assDoc.getScriptInfoComment(ASS_CONFIDENCE_META) : '';
  if (!raw) return out;
  for (const piece of String(raw).split(',')) {
    const f = piece.split(':');
    if (f.length < 2) continue;
    const idx = parseInt(f[0], 10);
    const score = parseFloat(f[1]);
    if (!Number.isInteger(idx) || idx < 0 || !Number.isFinite(score)) continue;
    const w = parseInt(f[2], 10);
    out.set(idx, {
      score: Math.max(0, Math.min(1, score)),
      low: score < LOW_CONFIDENCE_UI,
      worstWord: Number.isInteger(w) && w >= 0 ? w : null,
    });
  }
  return out;
}

function readWorkloadItems(text, name) {
  if (!isAssSubtitle(text, name)) return parseSRT(text);
  const doc = new AssDoc(stripEffectTagsSafe(text).text);
  const kar = analyzeKaraoke(doc);
  const rows = pairRows(kar.sentences, kar.wordStyle);
  const scores = parseConfidenceMeta(doc);
  const ghosts = new Set(ghostZhRows(rows));
  return rows.flatMap((row, i) => ghosts.has(row) ? [] : [
    { start: row.start, end: row.end, confidence: scores.get(i) || null },
  ]);
}

function resolveAssStyleTargets(doc, kar) {
  const names = (doc.styleNames || []).filter((name, i, all) => all.findIndex(n => n.toLowerCase() === name.toLowerCase()) === i);
  if (names.length < 2) return null;
  const has = (name) => name && names.some(n => n.toLowerCase() === name.toLowerCase());
  let en = has(kar && kar.wordStyle) ? names.find(n => n.toLowerCase() === kar.wordStyle.toLowerCase()) : '';
  if (!en) en = names.find(n => /^(default|english|en|eng|英文)$/i.test(n))
    || names.find(n => /english|英文|(^|[-_])en([-_]|$)/i.test(n)) || '';
  let zh = names.find(n => n.toLowerCase() !== String(en).toLowerCase()
    && /chinese|中文|mandarin|(^|[-_])zh([-_]|$)|^(cn|chi)$/i.test(n)) || '';
  if (!en && zh) en = names.find(n => n.toLowerCase() !== zh.toLowerCase()) || '';
  if (!zh && en) zh = names.find(n => n.toLowerCase() !== en.toLowerCase()) || '';
  // 两个样式都没有可识别的语言线索时不按声明顺序猜，避免静默改错轨道。
  if (!en || !zh || en.toLowerCase() === zh.toLowerCase()) return null;
  return { zh, en };
}

function assHexToTag(hex) {
  const rgb = String(hex || '').replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}$/.test(rgb) ? `{\\c&H${rgb.slice(4, 6)}${rgb.slice(2, 4)}${rgb.slice(0, 2)}&}` : '{\\c&H00FF00&}';
}

/** 这份稿件该用的逐词高亮色（'#rrggbb'）。**唯一**的解析处：
 *    ① 稿件元数据 SubFabricWordHighlightColor
 *    ② 没有元数据 → 从已有的逐词 span 反推（老稿件/外部工具产出的文件常常没有元数据）
 *    ③ 都没有 → 默认绿
 *
 *  ⚠ 以前两处各写一份、口径还不一样：设置面板那处会走 ②，**载入那处直接回默认绿**。
 *    于是"没有元数据、但 span 是自定义色"的稿件，载入后新建/重建的 span 会变绿 ——
 *    界面显示的是白、新加出来的却是绿，直到打开设置面板才被纠正。
 *    与"修复字幕写死绿"是同一类问题：**把用户已有的值当成默认值**。现在只有这一份。 */
function resolveWordHighlightColor() {
  const meta = state.assDoc && state.assDoc.getScriptInfoComment(ASS_WORD_COLOR_META);
  if (/^#[0-9a-f]{6}$/i.test(meta)) return meta.toLowerCase();
  const sentence = ((state.kar && state.kar.sentences) || [])
    .find(s => s.style === state.kar.wordStyle && s.words && s.words.length);
  const m = sentence && /^\{\\c&H([0-9A-Fa-f]{6})&\}/.exec(sentence.highlightTag || '');
  return m ? assColorToHex(m[1].toUpperCase()) : '#00ff00';
}

/** '#rrggbb' → ASS 的&HAABBGGRR(注意 BGR 顺序)。样式 Primary/SecondaryColour 直接吃这个值。 */
function assHexToBgr(hex) {
  const rgb = String(hex || '').replace(/^#/, '').toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(rgb)) return null;
  return `&H00${rgb.slice(4, 6)}${rgb.slice(2, 4)}${rgb.slice(0, 2)}`.toUpperCase();
}

/** ASS 里的 &HAABBGGRR(常见 8 位) / &HBBGGRR(6 位) → '#rrggbb'，认不出来时返回 fallback。
   *  必须取**末尾 6 位**: 8 位格式前面还有 2 位 alpha，直接取前 6 位会把 RGB 整体错位。 */
function assBgrToHex(raw, fallback) {
  const m = /&H([0-9A-Fa-f]{6,8})/i.exec(String(raw || ''));
  if (!m) return fallback;
  const h = m[1].slice(-6).toUpperCase();
  return assColorToHex(h);
}

/** hex 为 null 表示稿件里没读到有效颜色, 此时不动控件(保留 HTML 上的默认值)。 */
function setColorControl(input, label, hex) {
  if (!hex || !input) return;
  input.value = hex;
  if (label) label.textContent = hex.toUpperCase();
}

function assStyleFields(name) {
  const style = state.assDoc && state.assDoc.getStyle(name);
  if (!style) return null;
  const num = Number(style.fontsize);
  return {
    font: style.fontname || '', size: isFinite(num) && num > 0 ? num : 48,
    bold: Number(style.bold) < 0 || style.bold === '1',
    italic: Number(style.italic) < 0 || style.italic === '1',
    color: assBgrToHex(style.primarycolour, null),
    color2: assBgrToHex(style.secondarycolour, null),
    marginv: style.marginv,          // 底部留白 —— 决定这一轨在画面上的高低
  };
}

/* ─── 中英哪一轨在上：靠 [Events] 里 **Dialogue 行的先后** ──────────────
 *
 * 两条样式都是「置底」（Alignment 2），落在同一位置；libass 从底部往上摆，
 * **先写的事件贴 margin（渲染在下面）**，后写的被自动上推（渲染在上面）。
 * 所以"谁在上"= "谁的事件在文件里靠后"。
 *
 * ⚠ 我为此返工两次，两次都想错：
 *   ① 先用"交换两条样式的 MarginV" —— 错。两条本来就都置底，换完只是整体平移，
 *      上下并没有对调（用户反馈"不生效"）。
 *   ② 再用"重排 [V4+ Styles] 的样式声明顺序" —— 也错。
 *      用最小 ASS 做了四组对照实测（就是预览用的那个 libass-wasm）：
 *          样式[ZH,EN] 事件[ZH,EN] → 中文在下、英文在上
 *          样式[EN,ZH] 事件[ZH,EN] → 中文在下、英文在上   ← 换样式顺序，结果没变
 *          样式[任意]  事件[EN,ZH] → 中文在上、英文在下   ← 只有事件顺序起作用
 *      项目里 videoedit.js 早就写下了正确的规则（"行号升序 = 由下到上"），
 *      我一开始没去找这条笔记，白绕了两圈。
 *
 * 所以真正要做的是：把**要显示在下面**的那种样式的事件排到前面去。
 */
const ZH_ORDER_KEY = 'ss-zh-en-order';   // 'zh-top'（默认）| 'en-top'

/** 读当前稿件的实际顺序（按对话事件的行序反推）：
 *  取一对"时间重叠的中英事件"，谁的行号小谁在下面。 */
function currentOrderInfo() {
  if (state.format !== 'ass' || !state.assDoc || !state.assStyleTargets) return null;
  const t = state.assStyleTargets;
  const evs = state.assDoc.events;
  const zh = String(t.zh).toLowerCase(), en = String(t.en).toLowerCase();
  /* 先看**不和时间上别的行重叠**的双语对。重叠组本身的旧顺序可能正是要修的
   * “中英中英”，拿它反推会把用户刚选的方案又读回去。 */
  const rows = (state.kar && state.kar.rows) || [];
  for (const row of rows) {
    if (!row.zh || !row.en || !row.zh.events?.length || !row.en.events?.length) continue;
    const busy = rows.some(other => other !== row
      && row.start < other.end - 1e-6 && other.start < row.end - 1e-6);
    if (busy) continue;
    const zhBelow = row.zh.events[0].lineIdx < row.en.events[0].lineIdx;
    return { order: zhBelow ? 'en-top' : 'zh-top', pair: [row.zh.events[0].lineIdx, row.en.events[0].lineIdx] };
  }
  // 全片都在重叠时再退回旧办法：找第一对时间重叠的中英事件
  for (let i = 0; i < evs.length; i++) {
    const a = evs[i];
    const as = String(a.style || '').toLowerCase();
    if (as !== zh && as !== en) continue;
    for (let j = 0; j < evs.length; j++) {
      const b = evs[j];
      const bs = String(b.style || '').toLowerCase();
      if (bs === as || (bs !== zh && bs !== en)) continue;
      if (b.start < a.end - 1e-6 && a.start < b.end - 1e-6) {
        /* 行号小的**渲染在下面**（libass 从底部往上摆，先写的贴 margin）。
         * 所以"中文在下"= 中文那条行号更小 → 顺序是 'en-top'（英文在上面）。 */
        const zhBelow = (as === zh) === (a.lineIdx < b.lineIdx);
        return { order: zhBelow ? 'en-top' : 'zh-top', pair: [a.lineIdx, b.lineIdx] };
      }
    }
  }
  return null;
}

/** 按「谁在上」重排 Dialogue 行序，并清理非排版行的行级 MarginV 覆盖。@returns 是否改动过 */
function applyZhEnOrder(order) {
  if (state.format !== 'ass' || !state.assDoc || !state.assStyleTargets) return false;
  const prevOrder = state.zhEnOrder;
  state.zhEnOrder = order === 'en-top' ? 'en-top' : 'zh-top';
  const t = state.assStyleTargets;
  // 清理外部导入 ASS 残留的逐行 MarginV（如 188/354 vs 120/286），避免其压过行序把重叠字幕钉反
  const marginCleared = resetEventMarginV(state.assDoc, [t.zh, t.en], state.kar?.sentences) > 0;
  // 要显示在下面的是谁：'zh-top' → 英文在下面 → 英文事件排前面
  const bottomStyle = state.zhEnOrder === 'zh-top' ? t.en : t.zh;
  const orderChanged = state.assDoc.orderDialoguesByStyle(bottomStyle);
  const changed = marginCleared || orderChanged;
  if (!changed && prevOrder === state.zhEnOrder) return false;
  /* 顺序或 state.zhEnOrder 变了必须自己把新文本推给预览 —— 即使 Dialogue 原先已同序，
   * 也要刷新重叠排版的展示顺序。 */
  assPlayer.updateNow(state.assDoc.serialize());
  if (changed && timeline && timeline.touch) timeline.touch();
  if (changed && state.project && Projects && Projects.scheduleSave) Projects.scheduleSave();
  return changed;
}

/** 把「中英上下顺序」下拉同步成**当前稿件实际的样子**（读两条样式的 MarginV 反推），
 *  而不是读 localStorage 里的偏好 —— 打开别人的稿件时偏好不该覆盖人家的样式。
 *  两条 MarginV 相同时 libass 按声明顺序排，无法判定 → 右侧写明原因，不硬猜。 */
/** 把「中英上下顺序」下拉同步成**当前稿件实际的样子** —— 读 Dialogue 事件的行序反推
 *  （不读 localStorage 里的偏好，打开别人的稿件不该覆盖人家的文件）。 */
function refreshOrderControl() {
  const el = assStyleEls.order, val = assStyleEls.orderVal;
  if (!el) return;
  const info = currentOrderInfo();
  if (!info && !state.zhEnOrder) { if (val) val.textContent = '未找到中英重叠的句子'; return; }
  // 用户/方案刚显式选过就以下拉值为准；否则才按稿件实际行序反推。
  el.value = state.zhEnOrder || info.order;
  if (val) val.textContent = el.value === 'en-top'
    ? '多句重叠时，每句英文在对应中文的上方（中文在下）。'
    : '多句重叠时，每句中文在对应英文的上方（英文在下）。';
}

/** 把稿件样式的字体名推给时间轴 —— 字幕块上的字要跟视频里真播出来的字一致。
 *  用户用"猫啃什锦黑"时，块上的中文也应当是猫啃什锦黑，否则改字时对不上字宽。
 *  样式取不到（非 ASS / 还没解析）就传空串，时间轴用回内置字体。
 *  **缺字的判定是异步的**（要拉系统字体清单），所以本函数会先按"没缺"推一次
 *  （打开稿件立刻有字形），拿到清单后再按真实情况推第二次 —— 缺字时第二次会
 *  显式回退到微软雅黑，并把红感叹号挂上。 */
function syncBlockFonts() {
  if (!timeline || typeof timeline.setBlockFonts !== 'function') return;
  const t = state.format === 'ass' && state.assDoc ? state.assStyleTargets : null;
  if (!t) { timeline.setBlockFonts('', ''); return; }
  const zh = (state.assDoc.getStyle(t.zh) || {}).fontname || '';
  const en = (state.assDoc.getStyle(t.en) || {}).fontname || '';
  timeline.setBlockFonts(zh, en);                 // 先按本机装着来（不阻塞）
  const snapshot = `${zh}\u0000${en}`;
  Promise.all([fontInstalled(zh), fontInstalled(en)]).then(([zm, em]) => {
    // 期间换了稿件/改了字体 → 这次结果作废
    if (state.format !== 'ass' || !state.assDoc || !state.assStyleTargets) return;
    const now = `${(state.assDoc.getStyle(state.assStyleTargets.zh) || {}).fontname || ''}`
      + `\u0000${(state.assDoc.getStyle(state.assStyleTargets.en) || {}).fontname || ''}`;
    if (now !== snapshot) return;
    /* 缺字 → zh/en 传空 + missing 标记：时间轴显式回退到微软雅黑（而不是靠 generics
     * 撞一个默认字体），设置页也据此挂红感叹号。 */
    timeline.setBlockFonts(zh, en, { zhMissing: zm === false, enMissing: em === false });
  }).catch(() => { /* 判定失败就按"没缺"处理，不改动 */ });
}

/* ── 字体"本机装了没"的判定 ────────────────────────────────────────────
 * 以 /api/fonts 返回的**系统字体清单**为唯一依据（与设置页的字体选择器同一份数据）。
 * 为什么不换别的办法：
 *   · document.fonts.check()  实测对 __no_such_font__ 这类不存在的名字也返回 true，判不出来
 *   · 中文字形不能靠量字宽区分 —— CJK 的 advance width 恒为 1em/字（15px × 11 字 = 165），
 *     跟字形无关（这条踩过，写下来免得以后又走一遍）
 *   · assPlayer.isFontAvailable() 查的是"用户手动载入"的字体（IndexedDB），
 *     对系统字体一律 false —— 拿它当"没装"会误报一片
 * 另外把用户点过「载入字体」的名字也算已装（自载字体 libass 与 canvas 都能用）。 */
const _loadedFontNames = new Set();      // 用户「载入字体」载进来的名字
const _sysFontKeys = new Set();

function rememberLoadedFont(name) {
  const k = String(name || '').trim().toLowerCase();
  if (k) _loadedFontNames.add(k);
}

/** 本机是否装了该字体（系统清单 ∪ 用户手动载入）。清单还没拉到时返回 null = 未知，
 *  调用方据此**不要**乱报警（否则打开页面瞬间会闪一片红感叹号）。 */
async function fontInstalled(name) {
  const nm = String(name || '').trim();
  if (!nm) return true;                                  // 空 = 用内置字体，不算缺
  if (nm.toLowerCase() === 'noto sans cjk sc') return true;   // 内置兜底字体
  if (_loadedFontNames.has(nm.toLowerCase())) return true;
  const list = await loadFontNames();
  if (!list || !list.length) return null;                // 清单不可用 → 未知
  if (!_sysFontKeys.size) for (const n of list) _sysFontKeys.add(String(n).toLowerCase());
  return _sysFontKeys.has(nm.toLowerCase());
}

/* ─────────── 本机字体库(服务端读系统字体, 见 editor/fonts.js) ───────────
 * libass 在 Worker 里跑, 拿不到系统字体 —— 由本地服务把字体文件读出来喂给它。
 * 于是用户只要填字体名, 不用自己找 .ttf: 填「微软雅黑」就用微软雅黑。 */
const SYSTEM_FONTS = { promise: null, names: new Set() };
let pendingFontNotice = '';

/** 缓存的是**同一个 Promise**, 不是"已加载"布尔量 ——
 *  打开稿件时 setAssStyleControls 与 autoLoadSystemFonts 会同时要这份清单,
 *  若先置位再 await, 后到的那次会拿到还没填好的空集合, 于是"本机明明装了"却判成没装。 */
function loadSystemFontList() {
  if (SYSTEM_FONTS.promise) return SYSTEM_FONTS.promise;
  SYSTEM_FONTS.promise = (async () => {
    try {
      const r = await fetch('/api/fonts');
      if (!r.ok) return SYSTEM_FONTS;
      const j = await r.json();
      const list = Array.isArray(j.fonts) ? j.fonts : [];
      SYSTEM_FONTS.names = new Set(list.map(n => String(n).trim().toLowerCase()));
      const dl = document.getElementById('ass-font-list');
      if (dl && list.length) {
        dl.innerHTML = '';
        for (const n of list) {
          const o = document.createElement('option');
          o.value = n;
          dl.appendChild(o);
        }
      }
    } catch { /* 拿不到就用内置那几个候选 */ }
    return SYSTEM_FONTS;
  })();
  return SYSTEM_FONTS.promise;
}

/** 让这个字体名在预览里可用。
 *  @returns 'present'(本来就有) | 'loaded'(刚从本机字体库取来) | 'missing'(本机没装) */
async function ensureSystemFont(name, player = assPlayer) {
  const key = String(name || '').trim();
  if (!key) return 'missing';
  if (await player.isFontAvailable(key)) return 'present';
  const lib = await loadSystemFontList();
  if (!lib.names.has(key.toLowerCase())) return 'missing';
  try {
    const r = await fetch('/api/font-file?name=' + encodeURIComponent(key));
    if (!r.ok) return 'missing';
    const blob = await r.blob();
    await player.cacheFont(key, new File([blob], key + '.ttf', { type: 'font/ttf' }), false);
    return 'loaded';
  } catch { return 'missing'; }
}

/** 改完字体名: 先把它从本机字体库备好, 再套用样式(只重载一次预览)。
 *
 * ⚠ 三种结果都要给**明确反馈**，不能只处理 'loaded'。
 *   踩过的坑：这里先写「正在查找本机字体「X」…」，然后只在 `res === 'loaded'` 时
 *   更新成"已载入"。而**打开稿件时 autoLoadSystemFonts 已经把样式里用到的字体
 *   都载进内存了**，于是用户再手动改字体名时 ensureSystemFont 走的是
 *   `isFontAvailable → true` 那条路、返回 `'present'`（不是 'loaded'）——
 *   两个 if 都不成立，状态就**永远停在"正在查找…"**，看着像"改了没生效"。
 *   （实测：改英文字体后状态卡 6 秒以上不动，而 ASS 里其实早就改好了。） */
async function onFontNameChange(track) {
  const el = track === 'zh' ? assStyleEls.zhFont : assStyleEls.enFont;
  const name = (el.value || '').trim();
  if (!name) { applyAssStyleSettings(); return; }
  const label = track === 'zh' ? '中文字幕' : '英文字幕';
  if (assStyleEls.status) assStyleEls.status.textContent = `正在查找本机字体「${name}」…`;
  const res = await ensureSystemFont(name);
  if (res === 'loaded') pendingFontNotice = `已从本机字体库载入「${name}」`;
  applyAssStyleSettings();
  if (!assStyleEls.status) return;
  if (res === 'loaded') {
    assStyleEls.status.textContent = assPlayer.ready
      ? `已从本机字体库载入「${name}」，并套用到${label}`
      : `已从本机字体库载入「${name}」，预览重建中…`;
  } else if (res === 'present') {
    // 字体本来就在（多半是打开稿件时 autoLoadSystemFonts 载的）—— 也要说清楚，别让它停在"正在查找"
    assStyleEls.status.textContent = `${label}字体已切换为「${name}」（该字体已在预览里可用）`;
  } else {
    // 'missing'：本机没装 → 预览会回退。这正是用户最容易误判成"改了没生效"的情况。
    assStyleEls.status.textContent = `本机没装「${name}」：名字已写进样式，但预览会回退到内置字体；`
      + `点「载入字体」手动挑一个 .ttf/.otf 也能用`;
  }
  refreshFontNotes();
}

/** 打开稿件后自动补齐: 样式里写的字体若本机装了, 直接喂给预览(用户不必手动选文件) */
async function autoLoadSystemFonts() {
  const gen = assRenderGen;
  if (state.format !== 'ass' || !state.assStyleTargets) return;
  const targets = state.assStyleTargets;
  const names = [assStyleEls.zhFont.value, assStyleEls.enFont.value]
    .map(v => String(v || '').trim()).filter(Boolean);
  const loaded = [];
  for (const n of names) {
    const r = await ensureSystemFont(n);
    if (state.assStyleTargets !== targets) return;   // 期间换了稿件 → 作废
    if (gen !== assRenderGen) return;
    if (r === 'loaded') loaded.push(n);
  }
  if (!loaded.length) { refreshFontNotes(); return; }
  pendingFontNotice = `已从本机字体库载入「${loaded.join('、')}」`;
  // 字体换了 → 整轨重建, 让新字体真正生效
  applyAssStyleSettings(true);
}

/** 如实标注每轨字体在**预览**里到底有没有字形。
 *  libass 只用自己 FS 里的字体文件: 只改字体名而没「载入字体」时, 它会回退到内置字体,
 *  画面看着"没变"并不是没同步, 而是压根没有那个字体 —— 这里把原因写在控件下面。 */
async function refreshFontNotes() {
  if (!state.assStyleTargets || !state.assDoc) return;
  const targets = state.assStyleTargets;
  const zhName = (assStyleEls.zhFont.value || '').trim();
  const enName = (assStyleEls.enFont.value || '').trim();
  /* 两个来源都要看：
   *   installed —— 本机系统字体清单里有（决定"会不会回退"）
   *   ok        —— libass 预览那边真能取到字形（系统字体或手动载入的都算） */
  const [zhInstalled, enInstalled, zhOk, enOk] = await Promise.all([
    fontInstalled(zhName), fontInstalled(enName),
    assPlayer.isFontAvailable(zhName), assPlayer.isFontAvailable(enName)
  ]);
  // 期间换了稿件/改了名字 → 这次结果作废
  if (state.assStyleTargets !== targets) return;
  if ((assStyleEls.zhFont.value || '').trim() !== zhName) return;
  const paint = (el, installed, ok, name) => {
    if (!el) return;
    el.className = 'ass-style-font-note ' + (installed === false ? 'warn' : (ok ? 'ok' : 'warn'));
    if (installed === false) {
      /* 缺字：说清两件事 —— 画面会回退到哪个字体、以及怎么补上。
       *  原话只说"预览会回退到内置字体"，没说回退成什么，用户看到块上的字
       *  跟设置里写的不一样会以为是 bug（实测反馈过）。 */
      el.textContent = '本机没装这个字体 → 画面与时间轴都会回退到 微软雅黑；'
        + '想用原字体请点「载入字体」挑一个 .ttf/.otf';
    } else if (ok || installed === true) {
      el.textContent = (name.toLowerCase() === 'noto sans cjk sc') ? '预览已载入（内置字体）' : '预览已载入该字体';
    } else {
      el.textContent = '预览暂未载入该字体（点「载入字体」可载入 .ttf/.otf）';
    }
  };
  paint(assStyleEls.zhFontNote, zhInstalled, zhOk, zhName);
  paint(assStyleEls.enFontNote, enInstalled, enOk, enName);
  /* 缺字时在轨道标题旁挂一个红色感叹号 —— 用户要求"在设置页显示一个小红色感叹号"。
   *  放在标题行而不是 note 里：标题行一眼可见，note 的文字容易看漏。 */
  markFontMissing(assStyleEls.zhFontMark, zhInstalled, zhName);
  markFontMissing(assStyleEls.enFontMark, enInstalled, enName);
}

/** 缺字时显示红感叹号（带 tooltip 说明），否则隐藏 */
function markFontMissing(el, installed, name) {
  if (!el) return;
  const missing = installed === false;
  el.hidden = !missing;
  el.textContent = missing ? '\u2757' : '';
  el.title = missing ? `本机没装「${name}」→ 画面与时间轴已回退到 微软雅黑` : '';
}

function setAssStyleControls() {
  const targets = state.format === 'ass' && state.assDoc
    ? resolveAssStyleTargets(state.assDoc, state.kar) : null;
  state.assStyleTargets = targets;
  refreshKStyleButton();       // 整轨切换按钮的文案/禁用态跟着稿件形态走
  const enabled = !!targets && !!state.assDoc.getStyle(targets.zh) && !!state.assDoc.getStyle(targets.en);
  if (assStyleEls.group) assStyleEls.group.classList.toggle('ass-style-disabled', !enabled);
  const controls = [assStyleEls.zhFont, assStyleEls.enFont, assStyleEls.zhSize, assStyleEls.enSize,
    assStyleEls.zhBold, assStyleEls.enBold, assStyleEls.zhItalic, assStyleEls.enItalic, assStyleEls.wordColor,
    assStyleEls.kBase, assStyleEls.kSweep,
    assStyleEls.zhColor, assStyleEls.zhColor2, assStyleEls.enColor, assStyleEls.enColor2,
    document.getElementById('ass-style-zh-font-file-btn'), document.getElementById('ass-style-en-font-file-btn'),
    assStyleEls.presetExport, assStyleEls.presetImport];
  controls.forEach(el => { if (el) el.disabled = !enabled; });
  if (!enabled) {
    if (assStyleEls.zhName) assStyleEls.zhName.textContent = '';
    if (assStyleEls.enName) assStyleEls.enName.textContent = '';
    for (const note of [assStyleEls.zhFontNote, assStyleEls.enFontNote]) {
      if (note) { note.className = 'ass-style-font-note'; note.textContent = ''; }
    }
    if (assStyleEls.status) assStyleEls.status.textContent = state.format === 'srt'
      ? '当前是 SRT 字幕；ASS 样式只适用于 ASS/SSA。'
      : '此 ASS 未找到可分别设置的中英两种样式。';
    return;
  }
  const zh = assStyleFields(targets.zh), en = assStyleFields(targets.en);
  if (assStyleEls.zhName) assStyleEls.zhName.textContent = `(${targets.zh})`;
  if (assStyleEls.enName) assStyleEls.enName.textContent = `(${targets.en})`;
  if (assStyleEls.zhFont) assStyleEls.zhFont.value = zh.font;
  if (assStyleEls.enFont) assStyleEls.enFont.value = en.font;
  if (assStyleEls.zhSize) assStyleEls.zhSize.value = zh.size;
  if (assStyleEls.enSize) assStyleEls.enSize.value = en.size;
  if (assStyleEls.zhBold) assStyleEls.zhBold.checked = zh.bold;
  if (assStyleEls.enBold) assStyleEls.enBold.checked = en.bold;
  if (assStyleEls.zhItalic) assStyleEls.zhItalic.checked = zh.italic;
  if (assStyleEls.enItalic) assStyleEls.enItalic.checked = en.italic;
  // 样式里认不出的颜色(老稿件缺字段)别覆盖控件默认值, 保持HTML 上的初始值。
  setColorControl(assStyleEls.zhColor, assStyleEls.zhColorVal, zh.color);
  setColorControl(assStyleEls.zhColor2, assStyleEls.zhColor2Val, zh.color2);
  setColorControl(assStyleEls.enColor, assStyleEls.enColorVal, en.color);
  setColorControl(assStyleEls.enColor2, assStyleEls.enColor2Val, en.color2);
  let wordColor = resolveWordHighlightColor();
  // 让 karaoke.js 记住这份稿件的逐词高亮色 —— 新建字幕/重新识别/修复字幕写回的高亮 span
  // 都要取它，否则用户选了白色高亮、新加出来的仍是绿的（用户报过的 bug）。
  setWordHighlightColor(wordColor);
  if (assStyleEls.wordColor) assStyleEls.wordColor.value = wordColor;
  if (assStyleEls.wordColorVal) assStyleEls.wordColorVal.textContent = wordColor.toUpperCase();
  // 卡拉OK行两项: 未唱默认色（元数据 → 稿件里第一条 k 行的 \2c → 记住的默认值）
  let kBase = state.assDoc.getScriptInfoComment(ASS_K_BASE_META);
  if (!/^#[0-9a-f]{6}$/i.test(kBase)) {
    const kSent = karaokeSentencesOf(targets.en).find(s => s.kBaseHex);
    kBase = (kSent && kSent.kBaseHex) || kBaseDefaultHex();
  }
  kBase = kBase.toLowerCase();
  if (assStyleEls.kBase) assStyleEls.kBase.value = kBase;
  if (assStyleEls.kBaseVal) assStyleEls.kBaseVal.textContent = kBase.toUpperCase();
  // 逐词扫过: 以稿件里 k 行的实际标签为准（有 \kf 就是开），没有 k 行时用记住的偏好
  const kSents = karaokeSentencesOf(targets.en);
  const sweep = kSents.length ? kSents.some(s => s.kTag === '\\kf') : kSweepDefault();
  if (assStyleEls.kSweep) assStyleEls.kSweep.checked = sweep;
  if (assStyleEls.kSweepVal) assStyleEls.kSweepVal.textContent = sweep ? '开' : '关';
  if (assStyleEls.status) assStyleEls.status.textContent = '修改会立即预览并写入文稿；项目自动保存，普通字幕请导出保存。';
  loadSystemFontList();      // 顺手把本机字体填进候选, 用户打字就有补全
  refreshOrderControl();     // 「中英上下顺序」按下稿件的实际 MarginV 显示
  refreshFontNotes();
  syncBlockFonts();          // 块内字体跟稿件样式同步（改字体后时间轴立刻跟着变）
}

/** 某条样式轨上的**全部**事件 —— 换色/换 \k 形态时的 scope 一律用这个，不要用
 *  `state.kar.sentences[].events`。
 *
 *  为什么（用户报的 bug，实测）：逐词**切片**形态下一句 = N 条事件（每词一条），
 *  而 kar 只把其中一部分挂进 `sentence.events` —— 拿它当 scope 会只改到那几条，
 *  同一句里剩下的词保持旧色，画面上就是"同一句话有的词白、有的词绿"（叠上中英两轨
 *  看着像两行重叠）。实测最小复现件（2 句 / 14 个切片）：改色后文档里同时存在
 *  `&H00FF00&` 与 `&HFFFFFF&` 两个色标。
 *  按整条样式轨取则一次性换净（replaceWordHighlightColor 内部还会按 style 过滤一次，
 *  所以多传不会误伤别的轨）。 */
function eventsOfStyle(style) {
  const want = String(style || '').toLowerCase();
  if (!want || !state.assDoc) return [];
  return state.assDoc.events.filter(ev => String(ev.style || '').toLowerCase() === want);
}

function applyAssStyleSettings(forceFontReload = false) {
  if (state.format !== 'ass' || !state.assDoc || !state.assStyleTargets) return false;
  const el = assStyleEls, targets = state.assStyleTargets;
  const oldZhFont = (state.assDoc.getStyle(targets.zh).fontname || '').trim();
  const oldEnFont = (state.assDoc.getStyle(targets.en).fontname || '').trim();
  const zhFont = (el.zhFont.value || '').trim(), enFont = (el.enFont.value || '').trim();
  const zhSize = Number(el.zhSize.value), enSize = Number(el.enSize.value);
  if (!zhFont || !enFont) { toast('字体名称不能为空'); return false; }
  if (!Number.isFinite(zhSize) || zhSize < 1 || zhSize > 200 || !Number.isFinite(enSize) || enSize < 1 || enSize > 200) {
    toast('字号请设置为 1–200'); return false;
  }
  const oldZhSize = Number(state.assDoc.getStyle(targets.zh)?.fontsize);
  const oldEnSize = Number(state.assDoc.getStyle(targets.en)?.fontsize);
  let changed = state.assDoc.setStyleFields(targets.zh, {
    fontname: zhFont, fontsize: Math.round(zhSize), bold: el.zhBold.checked ? -1 : 0, italic: el.zhItalic.checked ? -1 : 0
  });
  changed = state.assDoc.setStyleFields(targets.en, {
    fontname: enFont, fontsize: Math.round(enSize), bold: el.enBold.checked ? -1 : 0, italic: el.enItalic.checked ? -1 : 0
  }) || changed;
  const fsStyles = [];
  if (Math.round(zhSize) !== oldZhSize) fsStyles.push(targets.zh);
  if (Math.round(enSize) !== oldEnSize) fsStyles.push(targets.en);
  if (fsStyles.length && stripInlineFontSizeOverrides(state.assDoc, fsStyles, state.kar?.sentences) > 0) changed = true;
  // 只改样式轨的 Primary/SecondaryColour 默认色, 不动行内\1c/\c 等覆盖标签 ——
  // 逐词高亮色与角色色是行内标签, 会在下面单独处理。
  const colorFields = [
    [targets.zh, el.zhColor, 'primarycolour'], [targets.zh, el.zhColor2, 'secondarycolour'],
    [targets.en, el.enColor, 'primarycolour'], [targets.en, el.enColor2, 'secondarycolour']
  ];
  for (const [styleName, input, key] of colorFields) {
    const bgr = assHexToBgr(input && input.value);
    if (bgr) changed = state.assDoc.setStyleFields(styleName, { [key]: bgr }) || changed;
  }
  for (const [input, label] of [[el.zhColor, el.zhColorVal], [el.zhColor2, el.zhColor2Val],
    [el.enColor, el.enColorVal], [el.enColor2, el.enColor2Val]]) {
    if (input && label) label.textContent = input.value.toUpperCase();
  }
  const color = (el.wordColor.value || '#00ff00').toLowerCase();
  setWordHighlightColor(color);      // 同步给 karaoke.js: 之后新建/重建的逐词 span 都用这个色
  /* 换色要覆盖到**这条样式轨上的所有事件**，不能只用 `state.kar.sentences` 里挂着的那些。
   * 原因见 eventsOfStyle() 的注释（逐词切片形态下 kar 只挂了一部分，会漏色）。 */
  const wordEvents = eventsOfStyle(targets.en);
  const wordColorChanged = replaceWordHighlightColor(state.assDoc, targets.en, color, wordEvents);
  const colorMetaChanged = state.assDoc.setScriptInfoComment(ASS_WORD_COLOR_META, color);
  if (state.kar && state.kar.sentences) {
    const tag = assHexToTag(color);
    for (const sentence of state.kar.sentences) if (sentence.style.toLowerCase() === targets.en.toLowerCase()) sentence.highlightTag = tag;
  }
  if (el.wordColorVal) el.wordColorVal.textContent = color.toUpperCase();
  // ── 卡拉OK(\k)行: 未唱默认色 + 段标签形态 ──
  // 未唱位与角色色无关：所有 k 行统一使用「未唱默认色」，角色色只写中文行首。
  const kSents = karaokeSentencesOf(targets.en);
  const kBaseHex = (el.kBase && el.kBase.value || '').toLowerCase();
  const kBaseChanged = normalizeKaraokeBaseColor(state.assDoc, kSents, kBaseHex);
  const kBaseMetaChanged = kSents.length ? state.assDoc.setScriptInfoComment(ASS_K_BASE_META, kBaseHex) : false;
  if (el.kBaseVal) el.kBaseVal.textContent = kBaseHex.toUpperCase();
  const kTag = (el.kSweep && el.kSweep.checked) ? '\\kf' : '\\k';
  const kTagEvents = [...new Set(kSents.flatMap(s => s.events || []))];
  const kTagChanged = kTagEvents.length ? replaceKaraokeTag(state.assDoc, targets.en, kTag, kTagEvents) : 0;
  for (const s of kSents) s.kTag = kTag;
  if (el.kSweepVal) el.kSweepVal.textContent = (el.kSweep && el.kSweep.checked) ? '开' : '关';
  rememberKDefaults(kBaseHex, kTag === '\\kf');
  const anyChanged = changed || wordColorChanged > 0 || colorMetaChanged || kBaseChanged > 0 || kBaseMetaChanged || kTagChanged > 0;
  if (!anyChanged && !forceFontReload) return false;
  const text = state.assDoc.serialize();
  if (forceFontReload || oldZhFont.toLowerCase() !== zhFont.toLowerCase() || oldEnFont.toLowerCase() !== enFont.toLowerCase()) {
    assPlayer.load(text, [zhFont, enFont]);
  } else {
    assPlayer.updateNow(text);
  }
  if (state.project) Projects.scheduleSave();
  refreshFontNotes();
  /* ⚠ 块内字体必须在这里也同步一次。
   *  这个函数**不调 setAssStyleControls**（那是另一条路：打开稿件/初次装配时走），
   *  所以只在那边调 syncBlockFonts 的话，用户在设置页改字体名就**不会**传到时间轴
   *  （实测踩过：文档里的 fontname 改了，时间轴还是旧字体）。 */
  syncBlockFonts();
  if (assStyleEls.status) {
    const saveHint = state.project ? '项目字幕将自动保存。' : '点击“导出字幕”保存到文件。';
    assStyleEls.status.textContent = assPlayer.ready
      ? `样式已应用，视频预览已刷新；${saveHint}`
      : `样式已写入，ASS 渲染器就绪后同步预览；${saveHint}`;
  }
  return true;
}

/* ═══════════ ASS 双语样式的导入 / 导出（样式预设）═══════════
 * 把「中英两条 Style 轨 + 逐词高亮色 + 卡拉OK 两项」存成一个 json，换稿件时一键套用。
 * 纯逻辑（导出/校验/写回）在 ass.js 里，有单测（tests/ass-style-preset-test.mjs）；
 * 这里只做"取界面上的值 / 弹下载 / 读文件 / 回显"。 */
function assStylePresetMeta() {
  const kSents = karaokeSentencesOf(state.assStyleTargets && state.assStyleTargets.en);
  return {
    wordColor: getWordHighlightColor(),
    kBase: (assStyleEls.kBase && assStyleEls.kBase.value) || kBaseDefaultHex(),
    // 以稿件里 k 行的实际标签为准（有 \kf 就是"扫过"），没有 k 行时用记住的偏好
    kSweep: kSents.length ? kSents.some(s => s.kTag === '\\kf') : kSweepDefault(),
  };
}

function exportAssStylePreset() {
  if (state.format !== 'ass' || !state.assDoc || !state.assStyleTargets) {
    toast('请先打开一份 ASS/SSA 双语稿件'); return;
  }
  const preset = assStylePresetOf(state.assDoc, state.assStyleTargets, assStylePresetMeta());
  if (!preset) { toast('当前稿件里没有可导出的中英两条样式'); return; }
  const base = String(state.fileName || 'subtitle').replace(/\.(ass|ssa)$/i, '');
  download(`${base}.style-preset.json`,
    JSON.stringify(preset, null, 2) + '\n',
    'application/json;charset=utf-8');
  if (assStyleEls.presetHint) {
    assStyleEls.presetHint.textContent =
      `已导出：${preset.tracks.zh.styleName} + ${preset.tracks.en.styleName}` +
      (preset.wordColor ? `，逐词高亮 ${preset.wordColor.toUpperCase()}` : '');
  }
}

/** 把一条「ASS 双语样式预设」对象写进当前稿件并刷新预览。
 *  导入文件与套用预设库都走这里 —— 两条路必须完全同款，否则会出现
 *  「文件导入会让时间轴块内字体跟着换、预设库套用却不换」这种只在一侧出现的偏差。
 *  @returns {{ok:boolean, zh?:string, en?:string, wordColor?:string, error?:string}} */
function applyAssStylePresetObject(preset) {
  if (state.format !== 'ass' || !state.assDoc) {
    return {
      ok: false,
      error: state.format === 'srt' ? '当前是 SRT 字幕；ASS 样式只适用于 ASS/SSA 稿件' : '请先打开一份 ASS/SSA 稿件',
    };
  }
  // 先确认两条轨都有落点：no-op 要提前报，不能先**清掉**逐词色再失败
  const zhDest = (state.assStyleTargets && state.assStyleTargets.zh) || findStyleForLang(state.assDoc, 'zh');
  const enDest = (state.assStyleTargets && state.assStyleTargets.en) || findStyleForLang(state.assDoc, 'en');
  if (!zhDest || !enDest) {
    return { ok: false, error: '当前稿件里找不到可分别设置的中英两种样式，无法套用预设' };
  }
  const res = applyAssStylePreset(state.assDoc, preset, { zh: zhDest, en: enDest });
  if (!res.ok) return { ok: false, error: res.error };
  // 清理外部导入 ASS 里残留在非排版行上的行内 {\fs...} / {sfSize1} 及逐行 MarginV，确保同方案下重叠行与普通行字号和上下顺序一致
  stripInlineFontSizeOverrides(state.assDoc, [zhDest, enDest], state.kar?.sentences);
  resetEventMarginV(state.assDoc, [zhDest, enDest], state.kar?.sentences);
  // 元数据：与面板那条路径同一套常量与语义。
  // ⚠ 未唱默认色只在稿件**确实有 k 卡拉OK行**时才写（面板那边也是这个条件，见
  //   applyAssStyleSettings 的 `kSents.length ? setScriptInfoComment(...) : false`）——
  //   否则导入一次就给没有 k 行的稿件塞一条用不上的 SubFabricKaraokeBaseColor 注释
  //   （实测：验收脚本导入后稿件里凭空多出这一行）。
  if (/^#[0-9a-f]{6}$/i.test(preset.wordColor || '')) {
    state.assDoc.setScriptInfoComment(ASS_WORD_COLOR_META, preset.wordColor.toLowerCase());
  }
  const kSentsAtImport = karaokeSentencesOf(enDest);
  if (/^#[0-9a-f]{6}$/i.test(preset.kBase || '') && kSentsAtImport.length) {
    state.assDoc.setScriptInfoComment(ASS_K_BASE_META, preset.kBase.toLowerCase());
  }

  setAssStyleControls();                       // 文档 → 控件：整块面板跟着变成新样式
  const text2 = state.assDoc.serialize();
  // 字体名变了必须走 load()（内部重灌字体表），否则预览仍在用旧字体 ——
  // 与 applyAssStyleSettings() 里那段判断同一个理由。
  const zhFont = (assStyleEls.zhFont && assStyleEls.zhFont.value || '').trim();
  const enFont = (assStyleEls.enFont && assStyleEls.enFont.value || '').trim();
  if (zhFont || enFont) assPlayer.load(text2, [zhFont, enFont]);
  else assPlayer.updateNow(text2);

  // 逐词高亮色 / 未唱色：setAssStyleControls 已经同步给 karaoke 与控件；
  // 这里再按稿件现有的逐词行与 k 行把**行内标签**也换成新颜色（只改行内标签，不动文本）。
  // scope 用 eventsOfStyle（整条样式轨）—— 与设置面板那条路径同一口径，别用 kar 的子集。
  const wordColor = (assStyleEls.wordColor && assStyleEls.wordColor.value || '').toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(wordColor)) {
    const wordEvents = eventsOfStyle(enDest);
    if (wordEvents.length) replaceWordHighlightColor(state.assDoc, enDest, wordColor, wordEvents);
    if (state.kar && state.kar.sentences) {
      const tag = assHexToTag(wordColor);
      for (const s of state.kar.sentences) {
        if (String(s.style).toLowerCase() === String(enDest).toLowerCase()) s.highlightTag = tag;
      }
    }
  }
  const kBaseHex = (assStyleEls.kBase && assStyleEls.kBase.value || '').toLowerCase();
  const kSents = karaokeSentencesOf(enDest);
  if (/^#[0-9a-f]{6}$/.test(kBaseHex) && kSents.length) {
    normalizeKaraokeBaseColor(state.assDoc, kSents, kBaseHex);
  }
  if (typeof preset.kSweep === 'boolean' && kSents.length) {
    const kTag = preset.kSweep ? '\\kf' : '\\k';
    const evs = [...new Set(kSents.flatMap(s => s.events || []))];
    if (evs.length) replaceKaraokeTag(state.assDoc, enDest, kTag, evs);
    for (const s of kSents) s.kTag = kTag;
    if (assStyleEls.kSweep) assStyleEls.kSweep.checked = preset.kSweep;
    if (assStyleEls.kSweepVal) assStyleEls.kSweepVal.textContent = preset.kSweep ? '开' : '关';
    rememberKDefaults(kBaseHex, preset.kSweep);
  }
  // 行内标签改完之后再落盘 + 刷一次预览
  if (wordColor || kBaseHex) assPlayer.updateNow(state.assDoc.serialize());
  if (state.project) Projects.scheduleSave();
  syncBlockFonts();                            // 时间轴块内字体跟着换（与设置页同款联动）
  refreshFontNotes();
  loadSystemFontList();
  if (assStyleEls.status) {
    assStyleEls.status.textContent = assPlayer.ready
      ? '样式预设已套用，视频预览已刷新；项目字幕将自动保存。'
      : '样式预设已写入；ASS 渲染器就绪后同步预览。';
  }
  return {
    ok: true,
    zh: res.applied.zh,
    en: res.applied.en,
    wordColor: /^#[0-9a-f]{6}$/i.test(preset.wordColor || '') ? String(preset.wordColor).toLowerCase() : '',
  };
}

/** 导入旧版「ASS 双语样式预设」文件并**立即套用**（「ASS 双语样式」组里那条入口）。
 *  只含样式、不含特效；要连特效一起带走请用「字幕样式预设」组。 */
async function importAssStylePreset(file) {
  if (!file) return;
  if (state.format !== 'ass' || !state.assDoc) { toast('请先打开一份 ASS/SSA 稿件再导入样式'); return; }
  let text = '';
  try { text = await file.text(); }
  catch (e) { toast('读取文件失败：' + e.message); return; }
  const parsed = parseAssStylePreset(text);
  if (!parsed.ok) { toast('样式预设无法导入：' + parsed.error, 4200); return; }
  const r = applyAssStylePresetObject(parsed.preset);
  if (!r.ok) { toast('样式预设无法导入：' + r.error, 4200); return; }
  if (assStyleEls.presetHint) {
    assStyleEls.presetHint.textContent =
      `已导入：${r.zh} + ${r.en}` + (r.wordColor ? `，逐词高亮 ${r.wordColor.toUpperCase()}` : '');
  }
  toast('样式预设已套用');
}

/* ═══════════ 字幕样式预设库（样式 + 特效：命名保存 / 导入 / 导出）═══════════
 * 纯逻辑在 js/style-preset.js（有 tests/style-preset-test.mjs）；这里只做
 * 「取当前面板 → 存库 → 渲染下拉 → 套用 → 下载 / 读文件」。
 *
 * 与上面「ASS 双语样式」那条预设的区别：
 *   · 那条只带样式，文件格式旧版本也认（kind = subfabric.ass-style-preset）；
 *   · 这条带整套观感 —— 中英样式 + 中英上下顺序 + 全部后处理特效 + 视频区字号缩放，
 *     并且能在本机存多条命名预设，换稿件时从下拉框里挑。
 * 保存位置是 localStorage（本机偏好，不进 project.json）；跨机器靠导出的 json。 */
const presetEls = {
  group: document.getElementById('sf-preset-group'),
  select: document.getElementById('sf-preset-select'),
  name: document.getElementById('sf-preset-name'),
  apply: document.getElementById('sf-preset-apply'),
  save: document.getElementById('sf-preset-save'),
  rename: document.getElementById('sf-preset-rename'),
  del: document.getElementById('sf-preset-delete'),
  exportBtn: document.getElementById('sf-preset-export'),
  importBtn: document.getElementById('sf-preset-import'),
  file: document.getElementById('sf-preset-file'),
  hint: document.getElementById('sf-preset-hint')
};

let presetLibrary = loadPresetLibrary();
let presetActiveId = '';

const presetById = (id) => presetLibrary.find(p => p && p.id === id) || null;
const setPresetHint = (text) => { if (presetEls.hint) presetEls.hint.textContent = text; };

/** 下拉框重建。**不动名称输入框**（那是用户正在打字的地方），只在换选时预填。 */
function renderPresetSelect() {
  const sel = presetEls.select;
  if (!sel) return;
  if (!presetLibrary.length) {
    sel.innerHTML = `<option value="">${escapeHtml(t('还没有保存的预设'))}</option>`;
    presetActiveId = '';
  } else {
    sel.innerHTML = presetLibrary.map(p => {
      const label = `${p.name} · ${presetSummary(p)}`;
      return `<option value="${escapeHtml(p.id)}">${escapeHtml(label)}</option>`;
    }).join('');
    if (!presetLibrary.some(p => p.id === presetActiveId)) presetActiveId = presetLibrary[0].id;
    sel.value = presetActiveId;
  }
  updatePresetButtons();
}

/** 选中项才可用的按钮（应用/重命名/删除）；导出在没选中时退化成"导出全部" */
function updatePresetButtons() {
  const has = !!presetById(presetActiveId);
  for (const el of [presetEls.apply, presetEls.rename, presetEls.del]) if (el) el.disabled = !has;
  if (presetEls.exportBtn) presetEls.exportBtn.title = has ? '导出选中的预设' : '导出本机全部预设';
}

/** 把库写回 localStorage。写不进去要说出来（隐私模式 / 存储满），不能静默丢。 */
function persistPresetLibrary() {
  if (savePresetLibrary(presetLibrary)) return true;
  toast('预设没能存到本机：浏览器存储不可用或已满', 4200);
  return false;
}

/**
 * 抓当前面板成一条预设。
 * 样式部分只在 ASS 稿件且能认出中英两条样式时才有 —— 认不出就存"仅特效"，
 * 而不是硬塞一份半成品（applyAssStylePreset 会拒绝单轨预设，那等于存了用不上）。
 */
function captureStylePreset(name) {
  let style = null;
  if (state.format === 'ass' && state.assDoc && state.assStyleTargets) {
    style = assStylePresetOf(state.assDoc, state.assStyleTargets, assStylePresetMeta());
  }
  const orderInfo = currentOrderInfo();
  return makeStylePreset({
    name,
    style,
    order: (assStyleEls.order && assStyleEls.order.value) || (orderInfo && orderInfo.order) || undefined,
    fx: state.postProcessConfig,
    // 视频区字幕字号缩放（SRT 叠加层用；ASS 的观感由样式字号决定，两边都存着不冲突）
    overlayFontScale: rngFont ? parseFloat(rngFont.value) : undefined,
  });
}

/** 保存当前面板为预设。名称与已有预设相同 = 覆盖那一条（同 id，不新增）。 */
function saveCurrentStylePreset() {
  const raw = (presetEls.name && presetEls.name.value) || '';
  const want = cleanPresetName(raw, `预设 ${presetLibrary.length + 1}`);
  const same = presetLibrary.find(p => p && p.name.toLowerCase() === want.toLowerCase());
  const preset = captureStylePreset(same ? same.name : want);
  if (same) {
    preset.id = same.id;
    preset.createdAt = same.createdAt;
  }
  presetLibrary = upsertPreset(presetLibrary, preset);
  presetActiveId = preset.id;
  if (!persistPresetLibrary()) return;
  renderPresetSelect();
  if (presetEls.name) presetEls.name.value = preset.name;
  const tail = preset.style ? '' : '（当前不是 ASS 稿件，只存了特效与字号缩放）';
  setPresetHint(`${same ? '已更新' : '已保存'}「${preset.name}」：${presetSummary(preset)}${tail}`);
  toast(`${same ? '已更新' : '已保存'}预设「${preset.name}」`, 2800);
}

/** 初稿默认样式：切回「关闭特效」时恢复中英字体、字号、颜色、高亮色与距底部距离，仅保留逐词。 */
const DEFAULT_ASS_STYLE_FORMAT = [
  'Name', 'Fontname', 'Fontsize', 'PrimaryColour', 'SecondaryColour', 'OutlineColour', 'BackColour',
  'Bold', 'Italic', 'Underline', 'StrikeOut', 'ScaleX', 'ScaleY', 'Spacing', 'Angle',
  'BorderStyle', 'Outline', 'Shadow', 'Alignment', 'MarginL', 'MarginR', 'MarginV', 'Encoding',
];
const DEFAULT_DRAFT_STYLE_PRESET = {
  style: {
    kind: ASS_STYLE_PRESET_KIND,
    version: 1,
    tracks: {
      zh: {
        track: 'zh',
        styleName: '中文字幕',
        format: DEFAULT_ASS_STYLE_FORMAT,
        values: [
          '中文字幕', 'Comic Sans MS', '65', '&H00FFFFFF', '&H00FFFFFF', '&H00000000', '&H00000000',
          '-1', '0', '0', '0', '100', '100', '0', '0', '1', '3', '2', '2', '10', '10', '125', '1',
        ],
      },
      en: {
        track: 'en',
        styleName: 'Default',
        format: DEFAULT_ASS_STYLE_FORMAT,
        values: [
          'Default', 'Comic Sans MS', '65', '&H00FFFFFF', '&H0000FFFF', '&H00000000', '&H00000000',
          '-1', '0', '0', '0', '100', '100', '0', '0', '1', '3', '3', '2', '20', '20', '120', '1',
        ],
      },
    },
    wordColor: '#00ff00',
    kBase: '#ffffff',
    kSweep: false,
  },
  order: 'zh-top',
};

/** 套用选中的预设：样式写进稿件 → 重排中英顺序 → 换特效配置 → 换字号缩放。scheme 为空时恢复初稿默认样式。 */
function applySubtitleSchemeStyle(preset) {
  const target = preset || DEFAULT_DRAFT_STYLE_PRESET;
  const doc = state.assDoc;
  if (doc.styleNames.length === 1) {
    const styleName = doc.styleNames[0];
    const hasChinese = findStyleForLang(doc, 'zh') || doc.events.some(event => /\p{Script=Han}/u.test(assPlainText(event.text)));
    const lang = hasChinese ? 'zh' : 'en';
    const result = applyAssStylePreset(doc, target.style, { [lang]: styleName }, [lang]);
    if (result.ok) {
      stripInlineFontSizeOverrides(doc, [styleName], state.kar?.sentences);
      const font = doc.getStyle(styleName)?.fontname;
      ensureSystemFont(font).then(() => {
        if (state.assDoc === doc && doc.getStyle(styleName)?.fontname === font) assPlayer.load(doc.serialize(), [font]);
      });
    }
    return result;
  }
  // 先更新方案指定的上下方向（或清空以沿用稿件顺序），避免首次 assPlayer.load 用到上一个方案的旧方向
  state.zhEnOrder = target.order === 'en-top' || target.order === 'zh-top' ? target.order : null;
  const result = applyAssStylePresetObject(target.style);
  if (result.ok) {
    if (target.order) applyZhEnOrder(target.order);
    const styles = [result.zh, result.en];
    const fonts = styles.map(style => doc.getStyle(style)?.fontname);
    Promise.all(fonts.map(font => ensureSystemFont(font))).then(loaded => {
      if (loaded.includes('loaded') && state.assDoc === doc &&
          styles.every((style, i) => doc.getStyle(style)?.fontname === fonts[i])) assPlayer.load(doc.serialize(), fonts);
    });
  }
  return result;
}

function applyStylePresetFromLibrary() {
  const preset = presetById(presetActiveId);
  if (!preset) { toast('先在下拉框里选一条预设'); return; }
  const notes = [];
  let styleOk = false;
  if (preset.style) {
    const r = applyAssStylePresetObject(preset.style);
    if (r.ok) { styleOk = true; notes.push(`样式 ${r.zh} + ${r.en}`); }
    else notes.push(r.error);
  }
  if (styleOk && preset.order) {
    try { localStorage.setItem(ZH_ORDER_KEY, preset.order); } catch { /* 隐私模式写不了，忽略 */ }
    // applyZhEnOrder 内部会推预览 + 存盘；顺序本来就是这样时它返回 false
    notes.push(applyZhEnOrder(preset.order) ? '中英顺序已重排' : '中英顺序未变');
    refreshOrderControl();
  }
  if (preset.fx) {
    state.postProcessConfig = cloneConfig(preset.fx);
    savePostProcessConfig(state.postProcessConfig);
    syncFxUi(state.postProcessConfig);
    notes.push(state.postProcessConfig.enabled ? '特效已开启' : '特效已关闭');
  }
  if (typeof preset.overlayFontScale === 'number' && rngFont) {
    rngFont.value = String(preset.overlayFontScale);
    // 派发 input 复用那一处唯一的处理（同步 overlay 与右侧数值），别再抄一遍
    rngFont.dispatchEvent(new Event('input'));
    notes.push(`字幕字号 ${preset.overlayFontScale.toFixed(2)}×`);
  }
  if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
  if (state.project && Projects && Projects.scheduleSave) Projects.scheduleSave();
  setPresetHint(`已套用「${preset.name}」：${notes.join('；')}`);
  toast(`已套用预设「${preset.name}」`, 2800);
}

function renameSelectedPreset() {
  const cur = presetById(presetActiveId);
  if (!cur) { toast('先选一条预设'); return; }
  const want = (presetEls.name && presetEls.name.value) || '';
  if (!want.trim()) { toast('先在名称框里填一个新名字'); return; }
  const r = renamePresetById(presetLibrary, cur.id, want);
  presetLibrary = r.list;
  if (!persistPresetLibrary()) return;
  renderPresetSelect();
  if (presetEls.name) presetEls.name.value = r.name;
  setPresetHint(`已重命名为「${r.name}」`);
}

function deleteSelectedPreset() {
  const cur = presetById(presetActiveId);
  if (!cur) { toast('先选一条预设'); return; }
  panel.showConfirm('删除预设', `从本机预设库里删除「${cur.name}」？\n\n只删预设，不改当前稿件。`, '删除', '取消', () => {
    presetLibrary = removePresetById(presetLibrary, cur.id);
    presetActiveId = '';
    if (!persistPresetLibrary()) return;
    renderPresetSelect();
    setPresetHint(`已删除「${cur.name}」`);
  });
}

/** 导出：选中了就导那一条，没选就导整库（按钮 title 会跟着变）。 */
function exportStylePresetFile() {
  const one = presetById(presetActiveId);
  const list = one ? [one] : presetLibrary;
  if (!list.length) { toast('本机还没有保存任何预设'); return; }
  const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'preset';
  const base = one ? safe(one.name) : 'subfabric-style-presets';
  download(`${base}.style-preset.json`, serializePresetFile(list), 'application/json;charset=utf-8');
  setPresetHint(`已导出 ${list.length} 条预设：${base}.style-preset.json`);
}

/** 导入：只往库里加，**不动已有预设**（重名自动加「（2）」后缀，id 一律重新生成）。 */
async function importStylePresetFile(file) {
  if (!file) return;
  let text = '';
  try { text = await file.text(); }
  catch (e) { toast('读取文件失败：' + (e && e.message ? e.message : e), 4200); return; }
  const parsed = parsePresetFile(text);
  if (!parsed.ok) { toast('预设无法导入：' + parsed.error, 4200); return; }
  const names = [];
  for (const p of parsed.presets) {
    const name = uniquePresetName(presetLibrary, p.name);
    const next = { ...p, id: newPresetId(), name };
    presetLibrary = upsertPreset(presetLibrary, next);
    presetActiveId = next.id;
    names.push(name);
  }
  if (!persistPresetLibrary()) return;
  renderPresetSelect();
  if (presetEls.name) presetEls.name.value = presetById(presetActiveId)?.name || '';
  const skipped = parsed.skipped ? `，跳过 ${parsed.skipped} 条无法识别的` : '';
  setPresetHint(`已导入 ${names.length} 条：${names.join('、')}${skipped}`);
  toast(`已导入 ${names.length} 条预设`, 2800);
}

function initStylePresetControls() {
  if (!presetEls.group) return;
  renderPresetSelect();
  if (presetEls.select) {
    presetEls.select.addEventListener('change', () => {
      presetActiveId = presetEls.select.value || '';
      const cur = presetById(presetActiveId);
      // 换选时预填名字：想改名直接改这一格再点「重命名」
      if (presetEls.name) presetEls.name.value = cur ? cur.name : '';
      updatePresetButtons();
      if (cur) setPresetHint(`${cur.name}：${presetSummary(cur)}` +
        (cur.style ? '' : '（这条预设只有特效与字号缩放）'));
      else setPresetHint('应用预设会写进当前稿件（自动保存）；特效与字号缩放立即作用到视频预览与导出。');
    });
  }
  if (presetEls.apply) presetEls.apply.addEventListener('click', applyStylePresetFromLibrary);
  if (presetEls.save) presetEls.save.addEventListener('click', () => saveCurrentStylePreset());
  if (presetEls.rename) presetEls.rename.addEventListener('click', () => renameSelectedPreset());
  if (presetEls.del) presetEls.del.addEventListener('click', () => deleteSelectedPreset());
  if (presetEls.exportBtn) presetEls.exportBtn.addEventListener('click', () => exportStylePresetFile());
  if (presetEls.importBtn && presetEls.file) {
    presetEls.importBtn.addEventListener('click', () => presetEls.file.click());
    presetEls.file.addEventListener('change', async () => {
      const file = presetEls.file.files && presetEls.file.files[0];
      presetEls.file.value = '';       // 先清空：同一个文件连选两次也要能触发 change
      try { await importStylePresetFile(file); }
      catch (e) { toast('预设导入失败：' + (e && e.message ? e.message : e), 4200); }
    });
  }
}

async function loadAssStyleFont(language) {
  if (!state.assStyleTargets || state.format !== 'ass') return;
  const input = language === 'zh' ? assStyleEls.zhFontFile : assStyleEls.enFontFile;
  const family = (language === 'zh' ? assStyleEls.zhFont.value : assStyleEls.enFont.value).trim();
  const file = input && input.files && input.files[0];
  if (!file) return;
  if (!family) { toast('请先填写该字体的字体名称'); input.value = ''; return; }
  if (!/\.(?:ttf|otf)$/i.test(file.name)) { toast('字体文件仅支持 .ttf 或 .otf'); input.value = ''; return; }
  try {
    await assPlayer.cacheFont(family, file);
    rememberLoadedFont(family);      // 登记为"已载入"，缺字红感叹号据此消失
    applyAssStyleSettings(true);
    toast(`已载入字体：${family}`);
  } catch (e) { toast('字体载入失败：' + (e && e.message || e)); }
  finally { input.value = ''; }
}

/* ─────────── 字幕后处理特效 (微光 Glow / 词生长 Grow / 柔和淡入 Fade In) ─────────── */
const FX_LANGS = ['zh', 'en'];
const FX_CHANNELS = ['shadow', 'outline', 'both'];
const FX_TARGETS = ['zh', 'en', 'all', 'active_word'];

/** 某个生效范围下，哪些语言的参数块真的会被用到 */
const FX_SCOPE = {
  zh: { zh: true, en: false },
  en: { zh: false, en: true },
  all: { zh: true, en: true },
  active_word: { zh: false, en: true }   // 逐词高亮词在英文轨上，用英文参数
};

function fxLangEls(lang) {
  const $ = (suffix) => document.getElementById(`fx-${lang}-${suffix}`);
  return {
    group: $( 'group'),
    head: $('head'),
    fields: $('fields'),
    colorLabel: $('color-label'),
    enable: $('enable'),
    channel: $('channel'),
    color: $('color'),
    radius: $('radius'),
    intensity: $('intensity'),
  };
}

const fxEls = {
  enable: document.getElementById('fx-enable'),
  controls: document.getElementById('fx-controls'),
  options: document.getElementById('fx-options'),
  roleHint: document.getElementById('fx-role-hint'),
  glowEnable: document.getElementById('fx-glow-enable'),
  glowTarget: document.getElementById('fx-glow-target'),
  followRole: document.getElementById('fx-glow-follow-role'),
  statusNote: document.getElementById('fx-status-note'),
  lang: { zh: fxLangEls('zh'), en: fxLangEls('en') },
  glow: {
    block: document.getElementById('fx-glow-block')
  },
  grow: {
    block: document.getElementById('fx-grow-block'),
    enable: document.getElementById('fx-grow-enable'),
    scale: document.getElementById('fx-grow-scale'),
  },
  fadein: {
    block: document.getElementById('fx-fadein-block'),
    enable: document.getElementById('fx-fadein-enable'),
    target: document.getElementById('fx-fadein-target'),
    from: document.getElementById('fx-fadein-from'),
    duration: document.getElementById('fx-fadein-duration'),
    ratio: document.getElementById('fx-fadein-ratio'),
  }
};

function fxNormLang(block) {
  const b = block || {};
  return {
    enabled: b.enabled !== false,
    channel: FX_CHANNELS.includes(b.channel) ? b.channel : 'shadow',
    color: (b.color || '#00ff88').toLowerCase(),
    radius: Number(b.radius != null ? b.radius : 4.0),
    intensity: Number(b.intensity != null ? b.intensity : 100)
  };
}

/**
 * 词生长参数归一化（与 postprocess.js 的 normGrow 同一套夹取区间）。
 * 注意：旧存档的 scale 是「起始缩放」（恒 <100，配 `\t` 长到 100%）；
 * 新语义是「放大倍数」（恒 ≥100）。见到 <100 的旧值换成新默认，
 * 免得老用户升级后活动词反而变小。
 */
function fxNormGrow(block) {
  const b = block || {};
  const raw = Number.isFinite(+b.scale) ? Math.round(+b.scale) : 130;
  return {
    enabled: b.enabled === true,
    scale: raw < 100 ? 130 : Math.min(250, Math.max(100, raw))
  };
}

/** 柔和淡入参数归一化（\fade 是事件级标签，生效范围只有整行三档） */
function fxNormFadeIn(block) {
  const b = block || {};
  const cl = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? Math.round(+v) : d));
  return {
    enabled: b.enabled === true,
    target: (b.target === 'en' || b.target === 'all') ? b.target : 'zh',
    from: cl(b.from, 0, 100, 55),
    duration: cl(b.duration, 20, 3000, 300),
    ratio: cl(b.ratio, 5, 100, 70)
  };
}

// 滑块是参数的唯一写入入口。数值框编辑期间允许暂时留空，提交时用滑块校正范围和步长。
function syncFxMeter(slider, value) {
  slider.value = value;
  const number = document.getElementById(slider.id + '-val');
  if (document.activeElement !== number) number.value = slider.value;
}

function syncFxUi(cfg) {
  if (!fxEls.enable) return;
  const glow = cfg.glow || {};
  const target = FX_TARGETS.includes(glow.target) ? glow.target : 'active_word';
  const scope = FX_SCOPE[target];
  const grow = fxNormGrow(cfg.grow);
  const fade = fxNormFadeIn(cfg.fadein);
  const active = !!cfg.enabled;
  fxEls.enable.checked = active;
  fxEls.options.disabled = !active;
  fxEls.controls.hidden = !active;
  fxEls.glowEnable.checked = glow.enabled !== false;
  fxEls.glow.block.hidden = !fxEls.glowEnable.checked;
  fxEls.glowTarget.value = target;
  fxEls.followRole.checked = !!glow.followRole;
  fxEls.roleHint.hidden = !glow.followRole;
  let hasGlow = false;
  for (const lang of FX_LANGS) {
    const els = fxEls.lang[lang];
    const b = fxNormLang(glow[lang]);
    els.group.hidden = !scope[lang];
    els.enable.checked = b.enabled;
    els.fields.hidden = !b.enabled;
    if (scope[lang] && b.enabled && b.intensity > 0) hasGlow = true;
    if (lang === 'en') els.head.textContent = t(target === 'active_word' ? '英文高亮词' : '英文字幕');
    els.channel.value = b.channel;
    els.color.value = b.color;
    els.colorLabel.textContent = t(glow.followRole ? '备用颜色' : '微光颜色');
    syncFxMeter(els.radius, b.radius);
    syncFxMeter(els.intensity, b.intensity);
  }
  const g = fxEls.grow;
  g.enable.checked = grow.enabled;
  g.block.hidden = !grow.enabled;
  syncFxMeter(g.scale, grow.scale);
  const fd = fxEls.fadein;
  fd.enable.checked = fade.enabled;
  fd.block.hidden = !fade.enabled;
  fd.target.value = fade.target;
  syncFxMeter(fd.from, fade.from);
  syncFxMeter(fd.duration, fade.duration);
  syncFxMeter(fd.ratio, fade.ratio);
  const hint = !active ? '开启后可组合使用多种效果，字幕原文和时间轴保持不变。'
    : !fxEls.glowEnable.checked && !grow.enabled && !fade.enabled ? '请选择至少一种特效。'
    : fxEls.glowEnable.checked && !hasGlow ? '当前范围没有可见微光，请勾选对应语言并调高发光强度。'
    : grow.enabled && grow.scale === 100 ? '放大比例为 100%，高亮词保持原字号。'
    : fade.enabled && fade.from === 100 ? '起始不透明度为 100%，字幕将直接显示。' : '';
  fxEls.statusNote.hidden = !hint;
  if (fxEls.statusNote.textContent !== hint) fxEls.statusNote.textContent = t(hint);
}

function updateFxConfig(mutateFn) {
  if (effectSchemes) {
    effectSchemes.editConfig(mutateFn);
    return;
  }
  if (typeof mutateFn === 'function') mutateFn(state.postProcessConfig);
  savePostProcessConfig(state.postProcessConfig);
  syncFxUi(state.postProcessConfig);
  // 及时更新视频区 ASS 渲染
  if (state.format === 'ass' && state.assDoc) {
    assPlayer.updateNow(state.assDoc.serialize());
  }
}

/** 确保 cfg.glow[lang] 存在后执行 mutate */
function mutateFxLang(lang, mutateFn) {
  updateFxConfig(cfg => {
    if (!cfg.glow) cfg.glow = {};
    if (!cfg.glow[lang]) cfg.glow[lang] = {};
    mutateFn(cfg.glow[lang], cfg.glow);
  });
}

/** 确保 cfg.<key> 存在后执行 mutate（词生长/柔和淡入共用） */
function mutateFxEffect(key, mutateFn) {
  updateFxConfig(cfg => {
    if (!cfg[key] || typeof cfg[key] !== 'object') cfg[key] = {};
    mutateFn(cfg[key]);
  });
}

function initFxControls() {
  if (!fxEls.enable) return;

  syncFxUi(state.postProcessConfig);

  for (const slider of fxEls.controls.querySelectorAll('input[type="range"]')) {
    const number = document.getElementById(slider.id + '-val');
    const commit = () => {
      if (number.value !== '') slider.value = number.value;
      if (number.value !== slider.value) number.value = slider.value;
      slider.dispatchEvent(new Event('input', { bubbles:true }));
    };
    number.addEventListener('input', () => { if (number.value && number.validity.valid) commit(); });
    number.addEventListener('change', commit);
    number.addEventListener('blur', () => { number.value = slider.value; });
    number.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); commit(); number.blur(); }
    });
  }

  fxEls.enable.addEventListener('change', () => {
    updateFxConfig(cfg => { cfg.enabled = fxEls.enable.checked; });
  });

  if (fxEls.glowEnable) {
    fxEls.glowEnable.addEventListener('change', () => {
      updateFxConfig(cfg => {
        if (!cfg.glow) cfg.glow = {};
        cfg.glow.enabled = fxEls.glowEnable.checked;
      });
    });
  }

  if (fxEls.glowTarget) {
    fxEls.glowTarget.addEventListener('change', () => {
      updateFxConfig(cfg => {
        if (!cfg.glow) cfg.glow = {};
        cfg.glow.target = fxEls.glowTarget.value;
      });
    });
  }
  if (fxEls.followRole) {
    fxEls.followRole.addEventListener('change', () => {
      updateFxConfig(cfg => {
        if (!cfg.glow) cfg.glow = {};
        cfg.glow.followRole = fxEls.followRole.checked;
      });
    });
  }

  for (const lang of FX_LANGS) {
    const els = fxEls.lang[lang];

    if (els.enable) {
      els.enable.addEventListener('change', () => {
        mutateFxLang(lang, (b) => { b.enabled = els.enable.checked; });
      });
    }

    if (els.channel) {
      els.channel.addEventListener('change', () => {
        mutateFxLang(lang, (b) => { b.channel = els.channel.value; });
      });
    }

    if (els.color) {
      const onColor = () => mutateFxLang(lang, (b) => { b.color = els.color.value; });
      els.color.addEventListener('input', onColor);
      els.color.addEventListener('change', onColor);
    }

    if (els.radius) {
      const onRadius = () => mutateFxLang(lang, (b) => { b.radius = parseFloat(els.radius.value) || 4.0; });
      els.radius.addEventListener('input', onRadius);
      els.radius.addEventListener('change', onRadius);
    }

    if (els.intensity) {
      const onIntensity = () => mutateFxLang(lang, (b) => { b.intensity = parseFloat(els.intensity.value); });
      els.intensity.addEventListener('input', onIntensity);
      els.intensity.addEventListener('change', onIntensity);
    }
  }

  // ── 词生长（静态放大）──
  const g = fxEls.grow;
  if (g.enable) {
    g.enable.addEventListener('change', () => mutateFxEffect('grow', (b) => { b.enabled = g.enable.checked; }));
  }
  if (g.scale) {
    const onScale = () => mutateFxEffect('grow', (b) => { b.scale = parseInt(g.scale.value, 10) || 130; });
    g.scale.addEventListener('input', onScale);
    g.scale.addEventListener('change', onScale);
  }

  // ── 柔和淡入 ──
  const fd = fxEls.fadein;
  if (fd.enable) {
    fd.enable.addEventListener('change', () => mutateFxEffect('fadein', (b) => { b.enabled = fd.enable.checked; }));
  }
  if (fd.target) {
    fd.target.addEventListener('change', () => mutateFxEffect('fadein', (b) => { b.target = fd.target.value; }));
  }
  if (fd.from) {
    const onFrom = () => mutateFxEffect('fadein', (b) => { b.from = parseInt(fd.from.value, 10); });
    fd.from.addEventListener('input', onFrom);
    fd.from.addEventListener('change', onFrom);
  }
  if (fd.duration) {
    const onDur = () => mutateFxEffect('fadein', (b) => { b.duration = parseInt(fd.duration.value, 10) || 300; });
    fd.duration.addEventListener('input', onDur);
    fd.duration.addEventListener('change', onDur);
  }
  if (fd.ratio) {
    const onRatio = () => mutateFxEffect('fadein', (b) => { b.ratio = parseInt(fd.ratio.value, 10) || 70; });
    fd.ratio.addEventListener('input', onRatio);
    fd.ratio.addEventListener('change', onRatio);
  }
}

async function loadSubUrl(url, name) {
  // 卡片先上墙，再开始读：读文件/解析这一段是同步的，不先等一帧就什么都看不见
  await openCardBegin(name, '正在读取字幕文件…');
  try {
    const resp = await fetch(url);
    if (!resp.ok) {
      openCardFail('读取失败：HTTP ' + resp.status);
      return;
    }
    const text = await resp.text();
    routeSub(text, name);
  } catch (e) {
    // fetch reject(示例字幕 URL 失败) → 避免 unhandledrejection, 给出用户提示
    const msg = (e && e.message ? e.message : e);
    openCardFail('读取失败：' + msg);
  }
}

/** 本地选文件 / 拖放打开字幕的统一入口（卡片 → 读文本 → routeSub）。
 *  抽出这一个函数是因为「选文件」和「拖放」两条路原来各写一遍，
 *  加了进度卡后再各写一遍就很容易漏掉其中一条（漏掉的那条就完全没有反馈）。 */
async function openSubFile(file) {
  await openCardBegin(file.name, '正在读取字幕文件…');
  let text;
  try {
    text = await file.text();
  } catch (e) {
    openCardFail('读取文件失败：' + (e && e.message ? e.message : e));
    return;
  }
  routeSub(text, file.name);
}

function routeSub(text, name, prepared = null) {
  let note = '';
  if (isAssSubtitle(text, name)) {
    // 带特效的导出文件（微光/生长/淡入）直接进来会"字幕块破碎"：逐词 span 被特效标签污染,
    // 切片识别失败, 一句话的每个词都变成独立的块。先转成普通字幕再加载;
    // 转换异常/结果可疑 → stripEffectTagsSafe 会原样返回（硬塞, 宁可回到旧行为也不丢内容）。
    const { text: t, cleaned } = prepared || stripEffectTagsSafe(text);
    // 剥离提示并入打开卡片的结束文案（同一件事只在卡片里说一次，不再另弹 toast）
    if (cleaned) note = '已把带特效的字幕转成普通字幕（微光/生长/淡入标签已剥离）';
    setAss(t, name, { prepared });
  }
  else setSrt(text, name);
  // 打开走完（解析 + 首次构建都在上面同步做完）→ 卡片收尾
  openCardDone(note);
}

/* ─────────── SRT ─────────── */
function setSrt(text, name) {
  // 换了稿子 → 就地编辑框必须收掉（它指向的是旧数据）。用 window 上的引用，避开 let 的 TDZ
  if (window.__videoEditor && window.__videoEditor.isOpen) window.__videoEditor.close();
  clearEditPreview(false);
  clearWordPreview(false);
  pendingPlaybackRows.clear();
  assPlayer.dispose();
  state.format = 'srt';
  state.fileName = name;
  state.zhEnOrder = null;
  state.assDoc = null;
  effectSchemes?.loadSelection();
  screenOverlayUI?.syncProject();
  state.kar = null;
  updateWordConvertStyles();
  state.assStyleTargets = null;
  setAssStyleControls();
  state.srtCues = parseSRT(text);

  overlay.setCues(state.srtCues);
  overlay.show();

  panel.setBadge('SRT 双语', 'srt');
  panel.setFileName(name);
  panel.setRolesEnabled(false);   // SRT 没有角色(说话人)概念 → 禁用角色 Tab 与角色筛选
  frSetRolesAvailable(false);     // 批量替换里的角色页签同样不可进入
  panel.setModeOptions([
    { v: 'bi', t: '双语双行' },
    { v: 'first', t: '仅主语言' },
    { v: 'second', t: '仅副语言' }
  ], 'bi');
  timeline.clearRangeSel();      // 新文件 → 顺带取消批量选区
  realignFailureKeys.clear();
  timeline.resetView();          // 新文件 → 时间轴回到"默认 30s 跨度"
  rebuildItemsAndLanes(true);
  if (btnRegionImport) btnRegionImport.disabled = false;
  btnExport.disabled = false;
  if (btnExportPack) btnExportPack.disabled = false;
  if (btnExportVideo) btnExportVideo.disabled = false;
  btnExportClean.disabled = true;
  btnExportJson.disabled = true;
  if (btnExportAdvanced) btnExportAdvanced.disabled = true;
  /* 项目模式才有的低频操作。SRT 稿件也能点「全片逐词重校对」（确认后转逐词 ASS），
   * 所以这里只按有没有项目判；说话人分离由点击处理里给 SRT 明确提示。 */
  if (typeof realignEls !== 'undefined' && realignEls.btn) realignEls.btn.disabled = !state.project;
  if (btnDiarize) btnDiarize.disabled = !state.project;
  statusFile.textContent = t(`${name} · ${state.srtCues.length} 条`);
  timeline.restartBlockEntrance?.();   // 解析完成后再起算入场，避免大稿件解析期间把动画窗口耗掉
  toast(`已打开 SRT：${state.srtCues.length} 条（双语）`);
}

/* ─────────── ASS ─────────── */
function updateWordConvertStyles() {
  if (!wordConvertStyle) return;
  wordConvertStyle.replaceChildren();
  const first = document.createElement('option');
  first.value = '';
  first.textContent = state.format === 'ass'
    ? '请选择英文样式（未确认不转换）' : '先打开 ASS 文件';
  wordConvertStyle.append(first);
  const styles = state.assDoc
    ? [...new Set([...state.assDoc.styleNames, ...state.assDoc.events.map(ev => ev.style)])]
    : [];
  for (const name of styles) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    wordConvertStyle.append(opt);
  }
  // 只有文件中真实存在逐词颜色 span 才自动沿用；纯时间关系的推断不能算用户确认。
  const hasTagged = state.assDoc && state.assDoc.events.some(ev =>
    ev.style === (state.kar && state.kar.wordStyle) && /\{\\c&H[0-9A-Fa-f]{6}&\}[^{}]+?\{\\c\}/.test(ev.text));
  wordConvertStyle.value = hasTagged ? state.kar.wordStyle : '';
  wordConvertStyle.disabled = !state.assDoc;
  if (btnConvertWords) btnConvertWords.disabled = !state.assDoc;
  if (wordConvertHint) wordConvertHint.textContent = wordConvertStyle.value
    ? `已检测到逐词颜色标签，英文样式为「${wordConvertStyle.value}」。仅转换尚未逐词化的英文句。`
    : '无法可靠判定英文样式：请先在上方明确选择，未选择时一律跳过，绝不猜测转换；中文和已转换行不改动。';
}
let assRenderTimer = 0, assRenderGen = 0;
/** 首屏后再把整份 ASS 交给 libass（见 setAss 末尾的调用说明）。
 *  doc/fonts 在调用时捕获，代次/文档不符就作废。 */
function scheduleAssRender(doc, fonts) {
  if (!doc) return;
  const gen = ++assRenderGen;
  clearTimeout(assRenderTimer);
  const run = () => {
    if (gen !== assRenderGen || state.assDoc !== doc || location.hash === '#/home') return;
    assPlayer.load(doc.serialize(), fonts);
    autoLoadSystemFonts();     // 样式里写的字体若本机装了 → 自动喂给预览
  };
  // 先让浏览器把编辑器/列表画出来，再在下一轮事件循环做 serialize + worker 初始化。
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { assRenderTimer = setTimeout(run, 0); });
  } else {
    assRenderTimer = setTimeout(run, 0);
  }
}

function setAss(text, name, options = {}) {
  // 换了稿子 → 就地编辑框必须收掉（它指向的是旧数据）。用 window 上的引用，避开 let 的 TDZ
  if (window.__videoEditor && window.__videoEditor.isOpen) window.__videoEditor.close();
  clearEditPreview(false);
  clearWordPreview(false);
  pendingPlaybackRows.clear();
  overlay.hide();
  overlay.setCues([]);
  state.format = 'ass';
  state.fileName = name;
  state.zhEnOrder = null;
  state.srtCues = [];
  state.extraRoles = [];
  const prepared = options.prepared;
  state.assDoc = prepared?.doc ?? new AssDoc(text);
  effectSchemes?.loadSelection(state.assDoc);
  screenOverlayUI?.syncProject();
  /* ★ 载入即自愈：先修"逐词行被清空/文本错位"再往下分析。
   *   必须在下面 normalizeAssColorTags / analyzeKaraoke **之前** ——
   *   修好之后再分析，配对看到的才是干净数据；
   *   放在后面的话，行已经按坏数据配好对了，修了也白修。 */
  healWordRows('载入字幕', prepared?.repair);
  const savedWordColor = state.assDoc.getScriptInfoComment(ASS_WORD_COLOR_META);
  // 载入即确定本稿件的逐词高亮色(无元数据 → 回到默认绿, 不能沿用上一个文件的颜色)。
  // 注：这里不"从 span 反推"——`setAssStyleControls()` 随后会把颜色解析一遍
  // （元数据 → 稿件里第一条逐词 span → 默认，见 resolveWordHighlightColor），
  // 并把结果同步给 karaoke 与控件；在这里再推一次是重复代码。
  setWordHighlightColor(/^#[0-9a-f]{6}$/i.test(savedWordColor) ? savedWordColor : '#00ff00');
  const fixedColors = prepared?.fixedColors ?? normalizeAssColorTags(state.assDoc);   // 必须在分析/渲染之前
  // 同一批返回的句子直接引用当前文档事件。
  state.kar = prepared?.kar ?? analyzeKaraoke(state.assDoc);
  // 旧版曾把角色色写进英文 \2c；有未唱色元数据时，载入即统一回真正未唱色。
  let savedKBase = state.assDoc.getScriptInfoComment(ASS_K_BASE_META);
  // 已经切换过方案的稿件可能把同色写入元数据和每句 \2c。只修带方案的逐词稿。
  if (state.kar.wordStyle && state.assDoc.getScriptInfoComment('SubFabricSubtitleScheme')
      && state.kar.sentences.some(s => s.karStyle === 'k' && s.style === state.kar.wordStyle)) {
    const primary = state.assDoc.getStyle(state.kar.wordStyle)?.primarycolour;
    const base = schemeKBase(savedKBase, savedWordColor, primary, state.postProcessConfig?.wordColorFollowRole);
    if (base !== savedKBase) {
      savedKBase = base;
      state.assDoc.setScriptInfoComment(ASS_K_BASE_META, base);
    }
  }
  if (/^#[0-9a-f]{6}$/i.test(savedKBase)) {
    normalizeKaraokeBaseColor(state.assDoc, state.kar.sentences, savedKBase);
  }
  const speakerLabelsFixed = restoreDraftSpeakerLabels(state.assDoc, state.kar.sentences,
    state.kar.wordStyle, state.project?.meta?.draft);
  if (/^#[0-9a-f]{6}$/i.test(savedWordColor)) {
    const tag = assHexToTag(savedWordColor);
    for (const sentence of state.kar.sentences) if (sentence.style === state.kar.wordStyle) sentence.highlightTag = tag;
  }
  // 载入自愈: 把中文整句行的标点归一为空格。外部工具(WhisperX 等)导入的存量稿件
  // 常带这些标点, 而本项目的约定是中文用空格分词。必须在 analyzeKaraoke 之后(wordStyle 已知,
  // 逐词样式行不能碰)、pairRows 之前(配对看到的就是干净文本)。
  const punctFixed = normalizeZhPunctuationInSentences(state.assDoc, state.kar.sentences, state.kar.wordStyle);
  // 跨语言配对: 中文整句 + 英文逐词句 → 一行(中英双行)
  state.kar.rows = pairRows(state.kar.sentences, state.kar.wordStyle);
  // 置信度：按行号挂到 row 上（界面据此显示徽标 / 筛选）。行数对不上就不挂，
  // 宁可没有置信度显示，也不能把分数标到错误的行上。
  const confMap = parseConfidenceMeta(state.assDoc);
  if (confMap.size) {
    state.kar.rows.forEach((row, i) => { if (confMap.has(i)) row.confidence = confMap.get(i); });
  }
  state.lowConfOnly = false;
  updateWordConvertStyles();
  // 角色名标签与正文之间恒为一个空格(用户要求 '[wato] 我') —— 老文件里粘在一起的先规范掉
  const gapFixed = normalizeAllRoleGaps();
  // 载入即自动对齐"中英起止不一致"(云端识别的存量文件常带这个毛病) —— 只挪时间、不动文本,
  // 后面的 rebuildItemsAndLanes + 自动保存会把结果写回项目文件。
  const spanAligned = autoAlignEnSpans();
  // 载入自愈: 清理「中文整句样式里残留的逐词切片」行(旧版脏数据, 画面上同一句中文出现两遍、
  // 列表里挤着几条没有英文的重复中文行)。判定从严(见 ghostZhRows): 漏判不影响播放, 误判才是事故。
  const ghosts = ghostZhRows(state.kar.rows);
  for (const g of ghosts) {
    state.assDoc.deleteEvents(g.zh.events);
    const si = state.kar.sentences.indexOf(g.zh);
    if (si !== -1) state.kar.sentences.splice(si, 1);
    const ri = state.kar.rows.indexOf(g);
    if (ri !== -1) state.kar.rows.splice(ri, 1);
  }
  if (ghosts.length) state.kar.rows.forEach((r, i) => r.no = i + 1);
  // 同源病灶: 1 号切片被改写成整句时继承了行首逐词绿标 → 整行中文被染成高亮绿。
  // 但说话人色**也可能就是绿色**（用户明确点名 JamatoP 本应是绿色），不能再"见绿即剥"。
  // 先收集每个角色已知的**非逐词绿**角色色：绿色只有在角色没有其它颜色证据时才按角色色保留；
  // 若角色已有其它颜色，则这份绿是切片泄漏，替换回角色色。无角色标签的绿仍按泄漏剥掉。
  const leadColorOf = (text) => {
    const m = /^\s*\{\\c&H([0-9A-Fa-f]{6})&\}/.exec(text || '');
    return m ? assColorToHex(m[1].toUpperCase()) : null;
  };
  const roleColorMap = new Map();
  const roleColorAll = new Map();
  for (const r of state.kar.rows) {
    const role = r.zh ? speakerTextTagOf(r.zh) : '';
    if (!role) continue;
    for (const ev of (r.zh && r.zh.events) || []) {
      const hex = leadColorOf(ev.text);
      if (!hex) continue;
      const key = role.toLowerCase();
      if (!roleColorAll.has(key)) roleColorAll.set(key, hex);
      if (!HIGHLIGHT_COLORS.has(hex)) { roleColorMap.set(key, hex); break; }
    }
  }
  let leadFixed = 0, leadRestored = 0, leadKept = 0;
  for (const r of state.kar.rows) {
    if (!r.zh || !r.en || !r.zh.events || !r.zh.events.length) continue;
    const ev = r.zh.events[0];
    const m = /^\s*(\{\\c&H([0-9A-Fa-f]{6})&\})/.exec(ev.text || '');
    const hex = m ? assColorToHex(m[2].toUpperCase()) : null;
    if (!m || !HIGHLIGHT_COLORS.has(hex)) continue;
    const role = speakerTextTagOf(r.zh);
    if (!role) {
      state.assDoc.setEventText(ev, (ev.text || '').slice(m[1].length));   // 无角色标签 → 切片泄漏
      leadFixed++;
      continue;
    }
    const known = roleColorMap.get(role.toLowerCase());
    if (known) {
      // 角色另有已知颜色 → 绿色是逐词高亮泄漏，替换成真正的角色色
      state.assDoc.setEventText(ev, assHexToTag(known) + (ev.text || '').slice(m[1].length));
      leadRestored++;
    } else {
      // 没有其它颜色证据 → 很可能角色本身就是绿色（JamatoP），保留
      leadKept++;
    }
  }
  // 已被旧版"见绿即剥"或编辑路径弄丢角色色标的行：若同角色在别处有颜色，补回。
  let leadRepaired = 0;
  for (const r of state.kar.rows) {
    if (!r.zh || !r.zh.events) continue;
    const role = speakerTextTagOf(r.zh);
    if (!role) continue;
    const key = role.toLowerCase();
    const color = roleColorMap.get(key) || roleColorAll.get(key);
    if (!color) continue;
    for (const ev of r.zh.events) {
      const text = ev.text || '';
      if (leadColorOf(text)) continue;          // 已有行首色标
      state.assDoc.setEventText(ev, assHexToTag(color) + text);
      leadRepaired++;
    }
  }
  if (ghosts.length || leadFixed || leadRestored || leadRepaired) {
    const msg = [];
    if (ghosts.length) msg.push(`清理 ${ghosts.length} 条重复的中文切片残留行`);
    if (leadFixed) msg.push(`剥掉 ${leadFixed} 行无角色绿标`);
    if (leadRestored) msg.push(`按角色色修正 ${leadRestored} 行绿标`);
    if (leadKept) msg.push(`保留 ${leadKept} 行角色本身为绿色`);
    if (leadRepaired) msg.push(`补回 ${leadRepaired} 行丢失的角色色标`);
    toast('已修复旧版逐词切片脏数据：' + msg.join('，'), 6000);
  }

  /* 逐词健康检查：**报告**而不是静默继续。
   * 起因：分段导入曾经有一条路径（fork.5 之前）会让英文逐词行变成**空行**、
   * 英文整句跑到中文行里 —— 一旦落盘就永久留在文件里，而且用户看不出来
   * （列表里显示"中英双行"，但英文列是空的）。
   * 这里只**报**不自动改：怎么修取决于内容，猜着改比报出来更危险。
   * 提示里给出条数，用户就知道该不该用导出包/备份回退。 */
  {
    const isEmptyEn = r => r.en && !r.en.words.length && !String(r.en.text || '').trim();
    const blankWordRows = state.kar.rows.filter(isEmptyEn);
    const blankTimes = new Set(blankWordRows.map(r =>
      `${Number(r.en.start).toFixed(3)}|${Number(r.en.end).toFixed(3)}`));
    const enInZhRows = state.kar.rows.filter(r =>
      r.zh && !r.zh.words.length
      && (isEmptyEn(r) || blankTimes.has(`${Number(r.zh.start).toFixed(3)}|${Number(r.zh.end).toFixed(3)}`))
      && /^[A-Za-z]/.test(String(r.zh.text || '').trim())
      && !/[\u3400-\u9fff]/.test(String(r.zh.text || '')));
    if (blankWordRows.length || enInZhRows.length) {
      const parts = [];
      if (blankWordRows.length) parts.push(`${blankWordRows.length} 行英文是空的`);
      if (enInZhRows.length) parts.push(`${enInZhRows.length} 行的英文跑到了中文行里`);
      console.error('[字幕健康] 这份字幕的逐词格式像是被旧版导入写坏过：' + parts.join('，')
        + '（在编辑器里搜这些行确认；需要的话用导出的项目包回退）');
      toast('⚠ 这份字幕有逐词格式损坏：' + parts.join('，')
        + '。建议从项目包或备份恢复；重新导入那一段也能修', 12000);
    }
  }

  panel.setBadge('ASS 特效', 'ass');
  panel.setFileName(name);
  applyRoleAnnot(false);    // 重读开关(初稿勾了「区分说话人」时创建页会帮用户打开) + 同步角色 Tab/筛选
  if (fixedColors) toast(`已把 ${fixedColors} 行的颜色标签统一为大写（兼容 Subforges 等只认大写的工具）`, 5000);
  if (punctFixed) toast(`已规范 ${punctFixed} 行中文译文标点`, 5000);
  if (gapFixed) toast(`已规范 ${gapFixed} 行的角色名间距（[角色] 与正文之间一个空格）`, 4000);
  if (speakerLabelsFixed) toast(`已恢复 ${speakerLabelsFixed} 行说话人的可见标签与角色色`, 5000);
  if (spanAligned) toast(`已自动对齐 ${spanAligned} 行的中英起止（英文逐词原来比中文行短一截）`, 5000);
  panel.setModeOptions([
    { v: 'bi', t: '中英双行' },
    { v: 'first', t: '仅中文' },
    { v: 'second', t: '仅英文' }
  ], 'bi');
  if (!options.preserveView) {
    timeline.clearRangeSel();      // 新文件 → 顺带取消批量选区
    realignFailureKeys.clear();
    timeline.resetView();          // 新文件 → 时间轴回到"默认 30s 跨度"
  }
  rebuildItemsAndLanes(true);
  setAssStyleControls();
  const renderFonts = state.assStyleTargets
    ? [state.assDoc.getStyle(state.assStyleTargets.zh).fontname, state.assDoc.getStyle(state.assStyleTargets.en).fontname]
    : [];
  /* 懒加载 libass 整轨：serialize 整份 ASS（大字幕 3~4MB）并初始化 worker 是打开稿件尾部的
   * 一大块同步开销，但它只影响视频区叠字，不影响编辑器/字幕列表能不能先出现。
   * 延到首帧绘制之后再做；期间换了稿件由代次作废，不会把旧稿渲染出来。 */
  scheduleAssRender(state.assDoc, renderFonts);
  btnExport.disabled = false;
  if (btnExportPack) btnExportPack.disabled = false;
  if (btnExportFull) btnExportFull.disabled = false;
  if (btnExportVideo) btnExportVideo.disabled = false;
  // 反思纠错：只在项目模式可用（要用项目里保存的 audio.wav 重识别那几段）
  if (reflectEls.btn && !reflectEls.btn.hidden) reflectEls.btn.disabled = !state.project;
  // 分段导入：只要有稿件就能用（它不依赖音频，纯字幕合并）
  if (btnRegionImport) btnRegionImport.disabled = !state.format;
  /* 全片逐词重校对：同样要项目模式。**不**在这里判"有没有逐词行"——
   * 这段是热路径（每次重建列表都跑），而判重要遍历全部句子；
   * 真没有逐词行时点击后服务端会给出明确原因。
   * 用 typeof 保护：realignEls 声明在文件更靠后（见下），而 rebuildItemsAndLanes 可能在
   * 它初始化前就被调用（启动阶段）。
   * ⚠ 必须是 var 而不是 const —— `typeof x` 对 **TDZ 里的 let/const 会抛 ReferenceError**，
   *   起不到保护作用（这里原来写的就是 const，注释以为 typeof 能挡住，其实挡不住）。
   *   var 会被提升并初始化为 undefined，typeof 才真的返回 'undefined'。 */
  if (typeof realignEls !== 'undefined' && realignEls.btn) realignEls.btn.disabled = !state.project;
  // 说话人分离同样需要项目（要有 audio.wav）；SRT 由点击处理提示先转 ASS
  if (btnDiarize) btnDiarize.disabled = !state.project;
  const hasKar = !!state.kar.wordStyle;
  btnExportClean.disabled = !hasKar;
  btnExportJson.disabled = !hasKar;
  if (btnExportAdvanced) btnExportAdvanced.disabled = state.format !== 'ass' || !state.kar;
  btnExportZh.disabled = !hasKar;
  btnExportEn.disabled = !hasKar;
  // 拼接出来的状态行要分段过词典：整段拼接后无法命中任何键（词典层是整段匹配）
  statusFile.textContent = t(`${name} · ${state.kar.rows.length} 行 / ${state.kar.sentences.length} 句`)
    + (hasKar ? t('（逐词特效）') : '');
  /* 解析/自愈可能耗时超过入场窗口：等这一帧的内容真正建好后再重新起算块入场。 */
  timeline.restartBlockEntrance?.();
}

// 字体名: 先去本机字体库把字体备好再套用(用户不必手动选 .ttf)
for (const [el, track] of [[assStyleEls.zhFont, 'zh'], [assStyleEls.enFont, 'en']]) {
  if (el) el.addEventListener('change', () => onFontNameChange(track));
}

/* 字体名输入框加「带预览的下拉」（见 font-picker.js）：
 * 每个字体名用它自己的字形渲染，选之前就能看到长什么样 —— 原生 datalist 只能显示纯文字。
 * 输入框本身保留（仍可手打本机没装的字体名），只在右侧多一个 ▾ 按钮。
 * 组件内部是"设 value + 派发 change"，所以上面那个 change 监听照常工作，这里不用重复接线。 */
for (const el of [assStyleEls.zhFont, assStyleEls.enFont]) {
  if (el) enhanceFontInput(el);
}
for (const el of [assStyleEls.zhSize, assStyleEls.enSize,
  assStyleEls.zhBold, assStyleEls.enBold, assStyleEls.zhItalic, assStyleEls.enItalic]) {
  if (el) el.addEventListener('change', () => applyAssStyleSettings());
}
if (assStyleEls.wordColor) assStyleEls.wordColor.addEventListener('input', () => applyAssStyleSettings());
/* 块内字体变了 → 时间轴重画。
 * 位置计算依赖字体度量（fontMetrics 按 font 字符串缓存，setBlockFonts 里已清），
 * 所以这里要连**轨道一起重建**，不能只 touch 一下。 */
if (timeline) timeline.onBlockFonts = () => { rebuildItemsAndLanes(false, true); };
/* 中英上下顺序（**管的是 ASS 文件在视频里显示的上下**，不是时间轴块里的版面）：
 * 切换即重排 [Events] 里 **Dialogue 行的先后** —— 两个样式都置底、落在同一位置，
 * libass 从底部往上摆，先写的那行贴 margin（在下面）、后写的被上推（在上面）。
 * 值本身存 localStorage（"我想怎么看"的偏好，不是稿件内容），
 * 但真正生效的是稿件里的对话行序；打开别人的稿件时按该稿件的实际行序反推显示
 * （见 refreshOrderControl），不会硬套这个偏好。 */
if (assStyleEls.order) {
  assStyleEls.order.addEventListener('change', () => {
    const want = assStyleEls.order.value === 'en-top' ? 'en-top' : 'zh-top';
    try { localStorage.setItem(ZH_ORDER_KEY, want); } catch { /* 隐私模式下写不了，忽略 */ }
    // applyZhEnOrder 内部已经负责把新文本推给预览 / 存盘 —— 这里不再重复
    const ok = applyZhEnOrder(want);
    refreshOrderControl();
    toast(ok ? (want === 'en-top' ? '已改为英文在上' : '已改为中文在上') : '顺序没有变化', 2600);
  });
}
/* 上游 2.3.0 新增的卡拉OK两项（未唱默认色 / 逐词扫过）—— 与上面的顺序设置互不相干，各留各的 */
if (assStyleEls.kBase) assStyleEls.kBase.addEventListener('input', () => applyAssStyleSettings());
if (assStyleEls.kSweep) assStyleEls.kSweep.addEventListener('change', () => applyAssStyleSettings());
for (const el of [assStyleEls.zhColor, assStyleEls.zhColor2, assStyleEls.enColor, assStyleEls.enColor2]) {
  if (el) el.addEventListener('input', () => applyAssStyleSettings());
}
for (const [language, buttonId] of [['zh', 'ass-style-zh-font-file-btn'], ['en', 'ass-style-en-font-file-btn']]) {
  const button = document.getElementById(buttonId);
  const input = language === 'zh' ? assStyleEls.zhFontFile : assStyleEls.enFontFile;
  if (button && input) button.addEventListener('click', () => input.click());
  if (input) input.addEventListener('change', () => loadAssStyleFont(language));
}
/* 样式预设：导出直接下载，导入走隐藏的 file input（与上面「载入字体」同一套路）。
 * 选同一个文件两次也要能触发 change —— 所以处理前先把 value 取出来、随手清空。 */
if (assStyleEls.presetExport) assStyleEls.presetExport.addEventListener('click', () => exportAssStylePreset());
if (assStyleEls.presetImport && assStyleEls.presetFile) {
  assStyleEls.presetImport.addEventListener('click', () => assStyleEls.presetFile.click());
  assStyleEls.presetFile.addEventListener('change', async () => {
    const file = assStyleEls.presetFile.files && assStyleEls.presetFile.files[0];
    assStyleEls.presetFile.value = '';       // 先清空：await 回来时 files 可能已被浏览器回收
    try { await importAssStylePreset(file); }
    catch (e) { toast('样式预设导入失败：' + (e && e.message ? e.message : e), 4200); }
  });
}

/* ─────────── 异常行 ─────────── */
/** 汇总一句的异常原因(供列表 ⚠ 标记的 tooltip) */
function badReasonOf(sent) {
  if (!sent) return '';
  const parts = [];
  if (sent.end <= sent.start) parts.push('句时长≤0');
  for (const ev of (sent.events || [])) {
    if (!ev.bad) continue;
    if (ev.bad.start) parts.push(`开始时间 "${ev.bad.start}" 无法解析`);
    if (ev.bad.end) parts.push(`结束时间 "${ev.bad.end}" 无法解析`);
    if (ev.bad.order) parts.push(`结束早于开始(${ev.bad.order})`);
  }
  return parts.slice(0, 3).join('; ');
}

/* ─────────── 异常行的**类别**（供筛选） ───────────
 * 为什么需要：`badReason` 是给人看的拼接字符串，直接拿它当筛选键太脆
 * （改一个字筛选就失效）。这里把原因文本映射成稳定的类别键。
 * 文案与 markBadRows() 里 push 的那些必须对得上 —— 有单测盯着（tests/bad-cats-test.mjs）。
 */
const BAD_CATS = [
  { k: 'time',   t: '时间异常',   hint: '句时长≤0 / 时间解析失败 / 结束早于开始 / 中英时间不一致' },
  { k: 'overlap', t: '字幕重叠',  hint: '与其它字幕时间相交，或英文行内部有重复切片' },
  { k: 'lang',   t: '缺语言行',   hint: '其中一种语言缺少正文，包括中文行只有人物名称' },
  { k: 'role',   t: '角色问题',   hint: '英文行首有角色标签，或中文字幕行首没标 [人物]' },
  { k: 'words',  t: '逐词异常',   hint: '逐词数量不足，或逐词高亮不是 0→1→2… 的对角线顺序' },
];

/** 原因文本 → 类别键。返回 null 表示认不出来（会归入「其它」，仍可被「只看异常行」筛到）。 */
function classifyBadReason(reason) {
  const s = String(reason || '');
  if (!s) return null;
  // 时间类：4 种文案
  if (/句时长≤0/.test(s)) return 'time';
  if (/无法解析/.test(s)) return 'time';
  if (/结束早于开始/.test(s)) return 'time';
  if (/中英时间不一致/.test(s)) return 'time';
  // 重叠类
  if (/英文行重叠/.test(s)) return 'overlap';
  if (/^字幕重叠$/.test(s)) return 'overlap';
  // 缺语言行
  if (/单中文行|单英文行|中文行只有人物名称/.test(s)) return 'lang';
  // 角色 / 方括号
  if (/英文行首有角色标签/.test(s)) return 'role';
  if (/未标注角色/.test(s)) return 'role';
  // 逐词缺词 / 逐词高亮顺序
  if (/英文行缺词|逐词高亮/.test(s)) return 'words';
  return null;
}

/** 把 badReason（可能含多条，用 '; ' 或 ' / ' 分隔）拆成类别集合。 */
function badCatsOf(reason) {
  const out = new Set();
  for (const piece of String(reason || '').split(/;|\s\/\s/)) {
    const k = classifyBadReason(piece.trim());
    if (k) out.add(k);
  }
  return out;
}

/* ─────────── 坏行判定 ─────────── */
/**
 * 一条字幕句子的切片是否**时间交叠**(复制粘贴常造成 → 画面叠字)。
 * 按当前事件现算: 修复/编辑换了事件后徽标即时刷新, 不依赖分析时写入的 sent.overlap。
 */
function enSlicesOverlap(sent) {
  if (!sent || !sent.events || sent.events.length < 2) return false;
  const evs = sent.events.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < evs.length; i++) if (evs[i].start < evs[i - 1].end - 1e-3) return true;
  return false;
}

/**
 * 逐词切片是否符合“对角线”：
 *   0: 1 0 0 … / 1: 0 1 0 … / 2: 0 0 1 …
 * 每个高亮切片必须只亮一个词，且高亮词下标从 0 连续递增到 W-1；
 * 词间无高亮的 gap 事件忽略，不参与计数。
 */
function wordHighlightIssue(sent) {
  if (!sent || sent.karStyle === 'k' || !(sent.words && sent.words.length) || !(sent.events && sent.events.length)) return '';
  const color = (String(sent.highlightTag || '').match(/\\c&H([0-9A-Fa-f]{6})&/) || [])[1];
  /* 高亮块不只含 \c，常叠 \3c/\3a/\blur；关闭块也可能带这些标签。
     匹配开头的 \c 色标 + 任意标签，直到以 \c 重置开始的关闭块。 */
  const open = color
    ? String.raw`\{\\c&H${color}&[^}]*\}`
    : String.raw`\{\\c&H[0-9A-Fa-f]{6}&[^}]*\}`;
  const close = String.raw`\{\\c(?:&H[0-9A-Fa-f]{6}&)?[^}]*\}`;
  const re = new RegExp(open + String.raw`([^{}]*?)` + close, 'g');
  const total = splitEnglishWords(String(sent.text || '')).length;
  if (!total) return '';
  const indices = [];
  let multi = false;
  for (const ev of sent.events) {
    const text = String(ev.text || '');
    const spans = [...text.matchAll(re)];
    if (!spans.length) continue;                    // 词间 gap：无高亮，正常
    if (spans.length > 1) { multi = true; continue; }
    const m = spans[0];
    const highlighted = splitEnglishWords(assPlainText(m[1] || ''));
    if (highlighted.length !== 1) { multi = true; continue; }
    const before = splitEnglishWords(assPlainText(text.slice(0, m.index))).length;
    indices.push(before);
  }
  if (multi) return '逐词高亮重复（同一逐词切片含多个高亮词）';
  if (!indices.length) return '';
  const duplicated = indices.find((v, i) => indices.indexOf(v) !== i);
  if (duplicated !== undefined) return `逐词高亮重复（第 ${duplicated + 1} 词被高亮多次）`;
  if (indices.length > total) {
    const sequential = indices.slice(0, total).every((v, i) => v === i);
    return sequential
      ? `逐词高亮重复（多出 ${indices.length - total} 个高亮切片）`
      : `逐词高亮数量异常（${indices.length} 个高亮 / ${total} 词）`;
  }
  if (indices.length !== total) return `逐词高亮数量异常（${indices.length} 个高亮 / ${total} 词）`;
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] !== i) return `逐词高亮不连续（第 ${i + 1} 个高亮切片指向第 ${indices[i] + 1} 词，应为第 ${i + 1} 词）`;
  }
  return '';
}

/**
 * 汇总坏行原因(供列表 ⚠ 筛选与 tooltip):
 *   · 字幕重叠 —— 与其它条目时间相交(两种格式都检测)
 *   · 仅 ASS: 时间异常(解析失败 / 结束早于开始) / 英文行首有角色标签 / 单中文行 / 单英文行
 *             / 未标注角色 / 英文行缺词 / 英文行重叠
 *   · SRT 只检测重叠(用户要求: SRT 的坏行检测重叠就好)
 */
function markBadRows(items) {
  // 重叠: 按开始时间扫描, 用"当前最大结束时间"一次扫出所有相交对
  const overlap = new Set();
  const order = items.map((_, i) => i).sort((a, b) => items[a].start - items[b].start || items[a].end - items[b].end);
  let curI = -1, curEnd = -Infinity;
  for (const i of order) {
    const it = items[i];
    if (curI !== -1 && it.start < curEnd - 1e-3) { overlap.add(i); overlap.add(curI); }
    if (curI === -1 || it.end > curEnd) { curI = i; curEnd = it.end; }
  }

  const isAss = state.format === 'ass';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const reasons = [];
    if (isAss) {
      // 中文行(anchor)——**必须先声明**: 下面的"中英时间不一致"校验要用到它。
      //   （1.9.2 初版把它写在用到之后 → const 的暂时性死区抛 ReferenceError
      //     → 整个列表渲染中断, ASS 项目一条字幕都不显示, 而且不报错。已修。）
      const zhS = it.ref && it.ref.zh;
      const enS = it.ref && it.ref.en;
      if (it.badReason) reasons.push(it.badReason);
      const rolePrefix = englishRolePrefix(it.ref);
      if (rolePrefix) reasons.push('英文行首有角色标签');
      const hasL1 = !!it.l1, hasL2 = !!it.l2;
      if (hasL1 && !hasL2) reasons.push('单中文行(缺英文)');
      if (!hasL1 && hasL2) reasons.push('单英文行(缺中文)');
      // 中英时间不一致: 配成双行的中文整句与英文逐词句必须**同起止**。
      //   注意别拿 en.start/en.end 来比 —— analyzeKaraoke 分组时是直接把中文行(anchor)的
      //   时间赋给英文句的(见 karaoke.js 第 253 行), 所以界面上永远"看起来一致"、永远不报。
      //   要比就比英文**切片事件自己写在文件里的时间**: 那才是导出给播放器/别人看到的真值。
      //   常见来源: 云端识别(必剪/剪映)首词起点晚于句首 → 英文行整段比中文行短一截
      //   (用户报: 中文 0.00-2.88 / 英文 0.04-0.32, 却没标坏行)。已在 server.js 生成端贴齐,
      //   这里兜住存量脏文件与手工改过的行。
      const enS2 = it.ref && it.ref.en;
      if (zhS && enS2 && (enS2.events || []).length) {
        let eS = Infinity, eE = -Infinity;
        for (const ev of enS2.events) { if (ev.start < eS) eS = ev.start; if (ev.end > eE) eE = ev.end; }
        // 容差半厘秒: ASS 只写到厘秒, 同源写入的两条不该有更大差异
        if (Math.abs(eS - zhS.start) > 0.005 || Math.abs(eE - zhS.end) > 0.005) {
          const ds = eS - zhS.start, de = eE - zhS.end;
          reasons.push(`中英时间不一致(起${ds >= 0 ? '+' : ''}${ds.toFixed(2)}s 止${de >= 0 ? '+' : ''}${de.toFixed(2)}s)`);
        }
      }
      // 未标注角色: 角色身份 = 中文行文本行首可见的 [人物] 标记(见 karaoke.js speakerTextTagOf)。
      //   · 文本里没有该标记(如 "你知道" / 拼错的 "[Spoke}") → 画面上不显示角色, 标坏行;
      //   · 整行连 Name 栏裸名都没有(row.speaker 为空) → 同样算未标注。
      // 新建的空行(isNew)在用户输入前不算 —— 否则刚拖出来的块立刻变坏行。
      // 用户在设置里禁用角色标注时(state.roleAnnot === false)整类跳过。
      const hasRoleTag = !!speakerTextTagOf(zhS);
      // 人物标签不算译文正文，角色标注开关不影响这项缺译文检查。
      const zhEventText = zhS?.events?.[0]?.text || '';
      const zhName = String(zhS?.proto?.name || '').trim();
      const zhBody = hasRoleTag ? stripSpeakerTag(zhEventText) : null;
      if ((zhBody?.removed && !assPlainText(zhBody.text).trim())
          || (!hasRoleTag && zhName && assPlainText(zhEventText).trim() === zhName)) {
        reasons.push('中文行只有人物名称');
      }
      if (state.roleAnnot !== false && !it.isNew && (!it.speaker || (zhS && !hasRoleTag))) reasons.push('未标注角色');
      // 英文行逐词缺词(切片数 < 单词数) —— 用户报的 bug#3(缺词无警告)。
      // 注: 反向的「逐词多余」(同一词被重复高亮) 在真实文件里很常见(本示例 57 行),
      //     全量点亮会淹掉 ⚠ 徽标, 因此不并入坏行; 交给「修复字幕」按需深度检测。
      if (!rolePrefix && it.enWordCount && it.enTokenCount && it.enWordCount < it.enTokenCount) {
        reasons.push(`英文行缺词（逐词 ${it.enWordCount} 个 / 文本 ${it.enTokenCount} 词）`);
      }
      // 数量齐或多词时再校验高亮顺序；少词已单独报“缺词”，避免同一条重复刷屏。
      if (!rolePrefix && enS && it.enWordCount && it.enWordCount >= it.enTokenCount) {
        const wordIssue = wordHighlightIssue(enS);
        if (wordIssue) reasons.push(wordIssue);
      }
      // 英文行内部切片交叠(同一条字幕有两份事件互相压住 → 画面叠字)
      if (it.enOverlap) reasons.push('英文行重叠(重复字幕)');
    }
    if (overlap.has(i)) reasons.push('字幕重叠');
    it.bad = reasons.length > 0;
    it.badReason = reasons.join('; ');
    // 结构化类别（供「异常行筛选」多选）。刻意不解析 badReason 字符串再分类 ——
    // 这里直接拿刚刚 push 进去的 reasons，最准（badReason 是拼给人看的，格式会变）。
    it.badCats = it.bad ? [...badCatsOf(reasons.join('; '))] : [];
  }
}

/* ═══════════ 视图模型重建 ═══════════ */
/**
 * 把字幕行按「时间重叠」分装到多条轨上(双行字幕轨模式用):
 * 按开始时间依次放进**第一条不冲突的轨** —— 上轨那段时间已经被占了, 才落到下一条。
 * 贪心 = 最少轨数; 于是同一条轨里的块互不重叠, 每个块都完整可见。
 * 注意: 上轨那个位置能放下就**留在上轨**, 只有真正被挡住的块才往下掉
 * (重叠的两块 = 前者留在上轨、后者掉到下轨, 不是两块都下去)。
 * 返回 { laneOf: Map<行, 轨序号>, count }。
 */
function packTracks(rows) {
  const order = rows.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const ends = [];                       // 每条轨当前的"最后结束时间"
  const laneOf = new Map();
  for (const r of order) {
    let k = ends.findIndex(e => r.start >= e - 1e-3);   // 第一条接得上的轨
    if (k < 0) { k = ends.length; ends.push(-Infinity); }
    ends[k] = r.end;
    laneOf.set(r, k);
  }
  return { laneOf, count: Math.max(1, ends.length) };
}

/** 时间轴块正文：只去掉行首的 [角色名]。
 *  这里的文本已经过 assPlainText（不含 ASS 覆盖标签），所以不能直接复用 stripLeadSpeakerTag ——
 *  后者会把行首的 {...} 一并剥掉，而正文里的 {音效} 是用户可见文字。颜色由 cue.color 保留。 */
function timelineBlockBody(text) {
  return String(text == null ? '' : text).replace(/^\s*\[[^\]]+\]\s*/, '');
}

/** 按当前「字幕轨模式」把 cue 装到 1 条(或 N 条)轨上; label = 单行轨时用的轨道名 */
function buildTimelineLanes(rows, cues, label) {
  const one = [{ label, merged: true, cues, color: '#5b6472' }];
  if (state.trackMode !== 'double' || !rows.length || !cues.length) return one;
  const { laneOf, count } = packTracks(rows);
  if (count <= 1) return one;
  const lanes = [];
  for (let i = 0; i < count; i++) lanes.push({
    /* 溢出轨命名：**全部带序号**（重叠2 / 重叠3 / 重叠4…）。
     * ⚠ 早先是 `'重叠' + (i > 1 ? ' ' + (i + 1) : '')` —— 第 2 条轨（i=1）不带号，
     *   于是三条溢出轨显示成「重叠 / 重叠 3 / 重叠 4」，看起来像缺了个"重叠2"，
     *   用户实测就问过"为什么没有重叠2"（标签在序号上自相矛盾）。
     *   这里改成从 2 开始连续编号（1 号轨就是主轨，用 label）。 */
    label: i === 0 ? label : ('重叠' + (i + 1)),
    merged: true, cues: [], color: '#5b6472'
  });
  for (const c of cues) {
    const k = laneOf.has(c.row) ? laneOf.get(c.row) : 0;
    lanes[Math.min(k, count - 1)].cues.push(c);
  }
  for (const l of lanes) l.cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return lanes.filter(l => l.cues.length);
}

/**
 * 重建视图模型.
 * rebuildItems=true 时重建条目对象(改时间/改文本/增删后调用);
 * keepView=true 时列表保持当前滚动位置, 否则回到顶部(载入新文件时用)。
 */
function rebuildItemsAndLanes(rebuildItems, keepView = false) {
  if (rebuildItems) refreshOverlapStyle();
  const keepRef = state.selected ? state.selected.ref : null;
  const clearRoles = document.getElementById('set-clear-roles');
  if (clearRoles) clearRoles.disabled = state.format !== 'ass' || !state.kar ||
    (!state.extraRoles.length && !state.kar.rows.some(row => row.speaker || row.zh?.speaker || row.en?.speaker));
  if (btnWordContinuity) btnWordContinuity.disabled = state.format !== 'ass'
    || !state.kar || !state.kar.sentences.some(s => s.words.length > 1);

  if (rebuildItems) {
    state.itemByRef = new Map();
    if (state.format === 'srt') {
      state.items = state.srtCues.map((c, i) => {
        const { main, subs } = splitBilingual(c.lines);
        const it = {
          kind: 'srt', ref: c, no: i + 1,
          start: c.start, end: c.end,
          l1: main ? main.replace(/<[^>]+>/g, '') : '',
          l2: subs.map(l => l.replace(/<[^>]+>/g, '')).join(' / '),
          badge1: '主语言', badge2: subs.length ? '副语言' : '',
          textRaw: c.lines.join('\n'),
          speaker: '',
          isNew: state.newRows.has(c),
          realignSkip: isRealignSkipped(c),
          bad: !!c.bad,
          badReason: c.bad ? ('结束早于开始(' + c.bad.order + ')') : ''
        };
        state.itemByRef.set(c, it);
        return it;
      });
    } else if (state.format === 'ass' && state.kar) {
      // 双轨: 列表显示"中英双行"干净整句块, 视频区保持逐词特效
      state.kar.rows.sort((a, b) => a.start - b.start || a.end - b.end);
      state.kar.rows.forEach((r, i) => r.no = i + 1);
      state.items = state.kar.rows.map((row) => {
        const zhS = row.zh, enS = row.en;
        const zhText = zhS ? (zhS.words.length ? zhS.text : assPlainText(zhS.events[0].text, true)) : '';
        const enText = enS ? (enS.words.length ? enS.text : assPlainText(enS.events[0].text, true)) : '';
        const it = {
          kind: 'ass-row', ref: row, no: row.no,
          start: row.start, end: row.end,
          l1: zhText, l2: enText,
          badge1: zhS ? zhS.style : '', badge2: enS ? enS.style : '',
          color: row.color || null,                 // 角色(说话人)色: 卡片文字/徽标/时间值都跟着它走
          speaker: row.speaker || '',               // 角色筛选用: 字幕 Name 栏的 [人物]
          isNew: state.newRows.has(row),            // 新建未输入 → 卡片显示占位, 空着离开则撤销
          realignSkip: isRealignSkipped(row),      // 左下角「已校对」标签：跳过全片逐词重校对
          textRaw: zhText + '\n' + enText,
          bad: !!((zhS && zhS.bad) || (enS && enS.bad)),
          badReason: [badReasonOf(zhS), badReasonOf(enS)].filter(Boolean).join(' / '),
          // 英文逐词缺词/重复/交叠检测用(用户报: 重复字幕被并成一句、缺词无警告)
          enWordCount: enS && enS.words ? enS.words.length : 0,
          enTokenCount: enS ? splitEnglishWords(enS.text).length : 0,
          enOverlap: enSlicesOverlap(enS),
          confidence: row.confidence || null      // ASR 置信度（没有该元数据时为 null）
        };
        state.itemByRef.set(row, it);
        return it;
      });
    } else {
      state.items = [];
    }
    markBadRows(state.items);      // 时间异常 + 重叠 + 英文行首有角色标签 + 单语行
    const markedSkip = markEditedRealignRows(state.items);   // 文本变了的行默认标成「已校对」
    if (markedSkip.size) {
      for (const it of state.items) {
        if (markedSkip.has(Number(it.start).toFixed(3))) it.realignSkip = true;
      }
    }
    panel.setItems(state.items, keepView);
    panel.setRoles(computeRoles()); // 角色 Tab: 解析所有说话人(字幕 Name 栏的 [人物]); computeRoles 见模块级定义
  }

  // 低置信度计数 → 工具栏的「只看低置信度」按钮（没有该元数据时恒为 0，按钮自动禁用）
  if (window.__refreshBadCat) setTimeout(window.__refreshBadCat, 0);   // 异常类别计数跟着列表刷新
  refreshKStyleButton();                                             // 整轨切换按钮的文案/禁用态跟着稿件刷新
  panel.setLowCount(state.items.filter(i => i.confidence && i.confidence.low).length,
    '只显示 ASR 置信度偏低的行（识别可能不准，建议复核）');

  // 坏行计数 → 搜索框旁的 ⚠ 按钮
  panel.setBadCount(state.items.filter(i => i.bad).length,
    state.format === 'ass'
      ? '时间异常 / 重叠 / 未标注角色 / 单语行 / 中英时间不一致 / 英文行首有角色标签 / 英文缺词 / 英文行重叠'
      : '字幕重叠');

  // 时间轴车道: 每个样式一条轨道(中文 / 英文各归其位); 块内带文本
  if (state.format === 'srt') {
    // SRT 与 ASS 同款块样式: 一条合并轨(高度撑满), 块内中间灰色分隔线切两半
    //   · 上半区 = 主语言(lines[0])
    //   · 下半区 = 副语言(其余行)
    // SRT 不做逐词(无 words → 块内只画"主语言 / 分隔线 / 副语言")
    const cues = state.srtCues.map(c => {
      const { main, subs } = splitBilingual(c.lines);
      const it = state.itemByRef.get(c);
      return {
        start: c.start, end: c.end, ref: c, row: c,
        text2: (main || '').replace(/<[^>]+>/g, '').slice(0, 60),                 // 上半: 主语言
        text: subs.map(l => l.replace(/<[^>]+>/g, '')).join(' / ').slice(0, 60),  // 下半: 副语言
        bad: !!(it && it.bad), badReason: it ? (it.badReason || '') : ''
      };
    });
    // 兜底色用与 ASS 相同的中性石板灰(SRT 没有说话人颜色)
    timeline.setLanes(buildTimelineLanes(state.srtCues, cues, '双语字幕'));
  } else if (state.format === 'ass' && state.kar) {
    // 所有 ASS 字幕都画在**同一条轨**上(不再为中/英单行另开轨道):
    //   · 中英「同开始同结束」→ 整轨一个块(块内英文在上、中文在下, 中间无空隙)
    //   · 只有中文的孤行     → 画在该轨的**上半区**
    //   · 只有英文的孤行     → 画在该轨的**下半区**
    // 这样沿用「中文在上、英文在下」的位置感, 又不会多出一条空荡荡的轨道。
    // 块的背景用说话人颜色(半透明), 颜色取自 ASS 里该行 {\c&H......&} 的覆盖色。
    const cues = [];
    let zhStyle = '', enStyle = state.kar.wordStyle || '';
    let hasFull = false, hasTop = false;
    for (const row of state.kar.rows) {
      const zh = row.zh, en = row.en;
      if (zh) zhStyle = zh.style;
      const zhText = zh ? (zh.words.length ? zh.text : assPlainText(zh.events[0].text)) : '';
      const enText = en ? (en.words.length ? en.text : assPlainText(en.events[0].text)) : '';
      const color = row.color || null;
      // 坏行(含重叠)标记下传到每个 cue, 时间轴据此在块上画警告(用户报的 bug#2:
      // 英文行重叠要在下半区也能看到)
      const item = state.itemByRef.get(row);
      const bad = !!(item && item.bad);
      const badReason = item ? (item.badReason || '') : '';
      if (zh && en && sameTime(zh, en)) {
        hasFull = true;
        cues.push({
          start: row.start, end: row.end, ref: row, row,
          /* 时间轴块只显示正文：行首 [角色名] 是列表/角色筛选用的标签，画在块里既占位置
           * 又和「谁在说话」的颜色表达重复（用户要求"字幕块不显示名字、但保留颜色"）。
           * 颜色仍来自 row.color，块边框/底色不变；列表卡片仍保留名字，不影响检索。 */
          text: timelineBlockBody((enText || '').slice(0, 60)),
          text2: timelineBlockBody((zhText || '').slice(0, 60)),
          words: (en && en.words && en.words.length) ? en.words : null,   // 词级时间: 时间轴块内逐词平铺
          color, speaker: row.speaker || '', bad, badReason
        });
      } else {
        if (zh) { hasTop = true; cues.push({ start: zh.start, end: zh.end, ref: row, row, text: timelineBlockBody(zhText.slice(0, 60)), color, half: 'top', bad, badReason }); }
        if (en) cues.push({
          start: en.start, end: en.end, ref: row, row,
          text: timelineBlockBody(enText.slice(0, 60)), color: en.color || color, half: 'bottom',
          words: (en.words && en.words.length) ? en.words : null,
          bad, badReason
        });
      }
    }
    // 命中测试/绘制都依赖按开始时间有序
    cues.sort((a, b) => a.start - b.start || a.end - b.end);
    if (cues.length) {
      // 纯单行文件里"中英双语"这个名字会不对, 按实际内容取标签
      const label = hasFull ? '中英双语' : (hasTop ? (zhStyle || '中文字幕') : (enStyle || 'Default'));
      // 兜底色用中性石板灰: 有说话人内联色时逐块覆盖, 没有时不至于被误读为某个说话人的颜色
      timeline.setLanes(buildTimelineLanes(state.kar.rows, cues, label));
    } else {
      timeline.setLanes([]);
    }
  } else {
    timeline.setLanes([]);
  }
  if (state.editorMode === 'overlay') rebuildOverlayLanes();
  if (state.editorMode === 'overlay') rebuildOverlayLanes();

  syncRealignFailureMarks();
  // 恢复选中(重建后行序号可能变化); 'keep' = 仅在完全不可见时才滚, 保持阅读位置稳定
  if (keepRef && state.itemByRef.has(keepRef)) {
    state.selected = state.itemByRef.get(keepRef);
    panel.select(state.selected, 'keep');
    timeline.setSelected(keepRef);
  } else {
    state.selected = null;
  }
  // 批量选区的条目数可能因增删/改时间而变 → 重建后同步一下浮条(没有选区时什么都不做)
  if (timeline.rangeSel) refreshRangeBar();
  // 没载入字幕时「刷新字幕」不可点
  if (btnRefresh) btnRefresh.disabled = !state.format;
  // 项目模式: 数据真的变了(文本/时间/增删/角色) → 计划一次自动保存(内部脏检查, 重复触发无害)
  if (rebuildItems && state.project) Projects.scheduleSave();
}

/* ═══════════ 分段导入：把一段字幕并进已有稿件（多人协作）═══════════
 *
 * 场景：一个稿件分给几个人做，各人拿同一份参考视频、各自导出一份字幕。
 * **每份文件的时间轴都从 0 开始**，所以要显式告诉程序"我这份的 0:00 对应本稿的第几秒"。
 *
 * 做法（三条约定见 region-merge.js）：
 *   · 默认**只填空档** —— 碰到已有字幕就列出来问，绝不静默覆盖别人的成果
 *   · 平移量是显式输入，程序不猜
 *   · 写回**复用 addRecognizedRow**（反思纠错用的同一条路径），不另造一套
 */
const rimEls = {
  overlay: document.getElementById('rim-overlay'),
  fileName: document.getElementById('rim-file-name'),
  pick: document.getElementById('rim-pick'),
  file: document.getElementById('rim-file'),
  start: document.getElementById('rim-start'),
  end: document.getElementById('rim-end'),
  fromSel: document.getElementById('rim-from-sel'),
  rangeNote: document.getElementById('rim-range-note'),
  summary: document.getElementById('rim-summary'),
  list: document.getElementById('rim-list'),
  cancel: document.getElementById('rim-cancel'),
  recheck: document.getElementById('rim-recheck'),
  apply: document.getElementById('rim-apply'),
  applyForce: document.getElementById('rim-apply-force'),
  applySelection: document.getElementById('rim-apply-selection'),
};
/** 当前待导入的内容（解析一次、多次重算计划，避免每次改区间都重读文件） */
let rimCues = null;      // [{start, end, lines}]（**完整时间轴**，不做平移）
let rimName = '';
let rimPlan = null;
let rimSelTimer = 0;     // 盯着时间轴选区，拖完自动填（对话框不挡时间轴，用户随时能拖）
let rimBusy = false;     // 正在写入（防止连点两次导入）

// Log-assisted review is separate from the ordinary fill/replace controls.
const rimLog = {
  enabled: document.getElementById('rim-log-enabled'), file: document.getElementById('rim-log-file'),
  pick: document.getElementById('rim-log-pick'), name: document.getElementById('rim-log-name'),
  since: document.getElementById('rim-log-since'), until: document.getElementById('rim-log-until'), prepare: document.getElementById('rim-log-prepare'),
  apply: document.getElementById('rim-log-apply'), review: document.getElementById('rim-log-review'),
  status: document.getElementById('rim-log-status'), pager: document.getElementById('rim-log-pager'),
  prev: document.getElementById('rim-log-prev'), next: document.getElementById('rim-log-next'),
};
let rimLogHistory = null, rimLogGroups = null, rimLogSnapshot = '', rimLogProject = null;
let rimLogPage = 0, rimLogGeneration = 0, rimLogReading = false;
let rimLogAbort = null;
const rimLogSnapshotNow = () => state.format === 'ass' ? state.assDoc.serialize() : serializeSRT(state.srtCues);
function rimLogInvalidate() {
  rimLogGeneration++;
  rimLogAbort?.abort(); rimLogAbort = null;
  rimLogReading = false; rimLog.prepare.disabled = false;
  rimLogGroups = null;
  rimLog.apply.disabled = true;
  rimLog.review.hidden = true;
  rimLog.pager.hidden = true;
}
function rimClose() {
  rimEls.overlay.hidden = true;
  if (rimSelTimer) { clearInterval(rimSelTimer); rimSelTimer = 0; }
  rimLogInvalidate();
  rimCues = null; rimName = ''; rimPlan = null;
  rimLogHistory = null; rimLogSnapshot = ''; rimLogProject = null;
  rimLog.review.replaceChildren(); rimEls.list.replaceChildren();
}
function rimLogMode() {
  rimLogInvalidate();
  rimEls.overlay.classList.toggle('rim-log-mode', rimLog.enabled.checked);
  document.getElementById('rim-log-controls').hidden = !rimLog.enabled.checked;
  rimRecheck();
}

function rimLogRender() {
  const groups = rimLogGroups || [], from = rimLogPage * 20;
  rimLog.review.innerHTML = groups.slice(from, from + 20).map(g => {
    const rows = (list, side, keep) => list.map(c => `<label class="rim-log-row"><input type="checkbox" data-group="${g.key}" data-side="${side}" data-row="${c.key}"${keep.has(c.key) ? ' checked' : ''}>`
      + `<span><small>${fmtTime(c.start)} → ${fmtTime(c.end)}</small><br>${escapeHtml((c.lines || [c.l1, c.l2]).filter(Boolean).join('\n'))}</span></label>`).join('');
    const why = g.protected ? '本稿有修改记录或历史定位不明，默认保留本稿' : g.partial ? '导入只覆盖本稿句子的一部分，请人工选择' : g.review ? '日志定位涉及多句，请人工核对' : '本稿没有相关修改记录，默认采用导入版';
    return `<section class="rim-log-group"><p>${escapeHtml(why)}</p><div class="rim-log-columns"><div><b>SubFabric 本稿 · 勾选保留</b>${rows(g.current, 'current', g.keepCurrent) || '<p>此处没有本稿字幕</p>'}</div>`
      + `<div><b>导入版本 · 勾选保留</b>${rows(g.incoming, 'incoming', g.keepIncoming)}</div></div></section>`;
  }).join('');
  rimLog.review.hidden = !groups.length;
  rimLog.pager.hidden = !groups.length;
  rimLog.prev.disabled = rimLogPage === 0;
  rimLog.next.disabled = from + 20 >= groups.length;
  document.getElementById('rim-log-page').textContent = `${rimLogPage + 1} / ${Math.max(1, Math.ceil(groups.length / 20))}`;
  const chosen = resolveLogImport(groups);
  rimLog.apply.textContent = `合并所选（导入 ${chosen.add.length} 句 / 移除本稿 ${chosen.remove.length} 句）`;
  rimLog.apply.disabled = !chosen.add.length && !chosen.remove.length;
}

async function rimLogPrepare() {
  if (rimLogReading || rimBusy) return;
  rimLogInvalidate();
  if (!rimLogHistory || !rimCues?.length) { rimLog.status.textContent = '请先选择字幕文件和操作日志'; return; }
  if (!rimLog.since.validity.valid || !rimLog.until.validity.valid) {
    rimLog.status.textContent = '修改时间格式无效，请重新选择日期和时间'; return;
  }
  let window;
  try { window = modificationWindow(rimLog.since.value, rimLog.until.value); }
  catch (e) { rimLog.status.textContent = e.message; return; }
  const rg = rimReadRange();
  if (!rg.ok) { rimLog.status.textContent = rg.error; return; }
  panel.stashInlineEdit();
  const generation = rimLogGeneration, project = state.project, snapshot = rimLogSnapshotNow();
  const request = new AbortController(); rimLogAbort = request;
  rimLogReading = true; rimLog.prepare.disabled = true;
  rimLog.status.textContent = '正在读取本稿日志并检查冲突…';
  try {
    if (!project) throw Error('请先把当前字幕保存为项目，才能核对本稿操作日志');
    await flushOpLog();
    if (generation !== rimLogGeneration) return;
    const r = await fetch(`/api/projects/${project.id}/oplog`, { cache: 'no-store', signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]) });
    if (!r.ok) throw Error('读取本稿操作日志失败，已停止自动覆盖');
    const j = await r.json(), protection = localProtection(j.entries);
    if (generation !== rimLogGeneration || state.project !== project || snapshot !== rimLogSnapshotNow()) throw Error('本稿或导入条件已变化，请重新检查');
    const selected = changedCues(rimCues, rimLogHistory, window.since, window.until);
    const cues = selected.items.filter(c => c.end > rg.start && c.start < rg.end);
    // Never replace a sentence crossing the chosen video range without explicit review.
    for (const c of cues) if (c.start < rg.start || c.end > rg.end) c.uncertain = true;
    const rows = state.items.map((it, key) => ({ key, start: it.start, end: it.end, l1: it.l1, l2: it.l2, item: it }));
    rimLogGroups = planLogImport(cues, rows, protection);
    rimLogSnapshot = snapshot; rimLogProject = project; rimLogPage = 0;
    rimLog.status.textContent = `时间范围内 ${cues.length} 句有修改记录；${rimLogGroups.filter(g => g.review).length} 组需人工核对。`
      + `未定位操作 ${selected.unresolved} 个，未匹配最终字幕 ${selected.unmatched} 个；本稿定位不明记录 ${protection.unknown} 条。`
      + '删除操作不直接重放；请核对最终字幕。两边都勾选会同时保留，两边都取消会删除该处字幕。';
    rimLogRender();
  } catch (e) { if (generation === rimLogGeneration) { rimLogInvalidate(); rimLog.status.textContent = e.message; } }
  finally { if (rimLogAbort === request) { rimLogAbort = null; rimLogReading = false; rimLog.prepare.disabled = false; } }
}

async function rimLogApply() {
  if (!rimLogGroups || rimBusy) return;
  panel.stashInlineEdit();
  if (state.project !== rimLogProject || rimLogSnapshot !== rimLogSnapshotNow()) {
    rimLogInvalidate(); rimLog.status.textContent = '本稿已变化，请重新检查后合并'; return;
  }
  const res = resolveLogImport(rimLogGroups);
  if (!res.add.length && !res.remove.length) return;
  rimBusy = true; rimLog.apply.disabled = true;
  try {
    // Stage a complete replacement document first. Failures cannot leave a partially deleted draft.
    let doc = null, kar = null, srt = null;
    if (state.format === 'ass') {
      const events = [...new Set(res.remove.flatMap(c => [c.item.ref.zh, c.item.ref.en].filter(Boolean).flatMap(s => s.events)))];
      doc = stageAssLogMerge(state.assDoc, events, res.add, {
        zh: state.kar.sentences.find(s => s.style !== state.kar.wordStyle)?.style,
        en: state.kar.wordStyle,
      });
      kar = analyzeKaraoke(doc); kar.rows = pairRows(kar.sentences, kar.wordStyle);
    } else {
      const remove = new Set(res.remove.map(c => c.item.ref));
      srt = state.srtCues.filter(c => !remove.has(c)).concat(res.add.map(c => ({ start: c.start, end: c.end, lines: c.lines.slice() })))
        .sort((a, b) => a.start - b.start).map((c, i) => ({ ...c, id: i + 1 }));
    }
    clearEditPreview(false); clearWordPreview(false); pendingPlaybackRows.clear();
    if (doc) { state.assDoc = doc; state.kar = kar; assPlayer.updateNow(doc.serialize()); }
    else { state.srtCues = srt; overlay.setCues(srt); }
    state.selected = null;
    rebuildItemsAndLanes(true, true); timeline.touch();
    const ranges = [...res.add, ...res.remove].map(c => ({ start: c.start, end: c.end }));
    logOp('import', '按日志合并字幕', `导入 ${res.add.length} 句，移除本稿 ${res.remove.length} 句`, '',
      { version: 1, global: ranges.length > 32, ranges: ranges.length > 32 ? [] : ranges });
    toast(`日志字幕合并完成：导入 ${res.add.length} 句，移除本稿 ${res.remove.length} 句`, 6000);
    rimEls.overlay.hidden = true; rimLogInvalidate();
  } catch (e) { rimLog.status.textContent = '日志字幕合并失败：' + e.message; rimLog.apply.disabled = false; }
  finally { rimBusy = false; }
}

rimLog.enabled?.addEventListener('change', rimLogMode);
rimLog.prepare?.addEventListener('click', rimLogPrepare);
rimLog.apply?.addEventListener('click', rimLogApply);
rimLog.pick?.addEventListener('click', () => rimLog.file.click());
rimLog.since?.addEventListener('input', rimLogInvalidate);
rimLog.until?.addEventListener('input', rimLogInvalidate);
rimLog.file?.addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  rimLogInvalidate(); rimLogHistory = null;
  const generation = rimLogGeneration;
  try {
    if (file.size > 64 * 1024 * 1024) throw Error('操作日志超过 64 MB，请先按时间拆分');
    const parsed = parseChangeLog(await file.text());
    if (generation !== rimLogGeneration) return;
    rimLogHistory = parsed; rimLog.name.textContent = `${file.name}（${parsed.ops} 个操作）`;
    rimLog.status.textContent = `日志修改时间：${new Date(parsed.first).toLocaleString()} → ${new Date(parsed.last).toLocaleString()}。可手动选择修改时间范围后重新检查。`;
  } catch (err) { if (generation === rimLogGeneration) { rimLog.name.textContent = '日志未加载'; rimLog.status.textContent = err.message; } }
});
rimLog.review?.addEventListener('change', e => {
  const cb = e.target.closest('input[data-group]'); if (!cb || !rimLogGroups) return;
  const group = rimLogGroups[Number(cb.dataset.group)], keep = cb.dataset.side === 'incoming' ? group.keepIncoming : group.keepCurrent;
  if (cb.checked) keep.add(Number(cb.dataset.row)); else keep.delete(Number(cb.dataset.row));
  const res = resolveLogImport(rimLogGroups);
  rimLog.apply.textContent = `合并所选（导入 ${res.add.length} 句 / 移除本稿 ${res.remove.length} 句）`;
  rimLog.apply.disabled = !res.add.length && !res.remove.length;
});
rimLog.prev?.addEventListener('click', () => { rimLogPage--; rimLogRender(); });
rimLog.next?.addEventListener('click', () => { rimLogPage++; rimLogRender(); });

/** 从 SRT / ASS 文本里取出「一行字幕 = 起止时间 + 主/副语言」，交给 region-merge 做判定 */
function rimParseCues(text, name) {
  const isAss = /\.(ass|ssa)$/i.test(name || '');
  if (isAss) {
    const doc = new AssDoc(text);
    const evs = doc.events.filter(e => Number.isFinite(e.start) && Number.isFinite(e.end));
    if (!evs.length) return [];
    /* ⚠ 这里**不能**"一条 Dialogue 当一行字幕"。
     * 逐词 ASS 里一句英文是**每词一条 Dialogue**，一条当一行会把整句拆成上千行：
     * 用户实测 226 句的稿件被读成「区间内 43 行」、中英配对错乱、逐词高亮全丢。
     * 交给 ass-group.js 按"句"聚合（判据只看文本与时间，不依赖样式名）。 */
    const rows = evs.map(ev => ({
      start: ev.start, end: ev.end, style: ev.style || '',
      name: ev.name || '', text: ev.text || '', lineIdx: ev.lineIdx,
    }));
    const g = groupAssRows(rows);
    if (!g.ok) return [];
    // 解析统计走 console.debug（带 ?debug 时浏览器控制台才显示），别每次导入都刷生产日志
    console.debug(`[rim] ASS 解析：${rows.length} 条 Dialogue → ${g.lines.length} 句`
      + `（逐词 ${g.stats.wordRows} 条 / 整句 ${g.stats.sentRows} 条，逐词样式 ${JSON.stringify(g.stats.wordStyles)}）`);
    return attachImportEvents(g.lines, doc);
  }
  const cues = parseSRT(text);
  return cues.map(c => ({ start: c.start, end: c.end, lines: c.lines }));
}

/** 读当前填的「这一段」。返回 { ok, start, end, error } */
function rimReadRange() {
  const rawS = String((rimEls.start || {}).value || '').trim();
  const rawE = String((rimEls.end || {}).value || '').trim();
  if (!rawS && !rawE) return { ok: false, empty: true, error: '先填「这一段」的起止时间（也可以先在时间轴上拖个选区，再点「用选区」）' };
  const s = parseRegionTime(rawS), e = parseRegionTime(rawE);
  if ((rawS && s === null) || (rawE && e === null)) {
    return { ok: false, error: '时间看不懂，用 秒（300）、分:秒（5:00）或 时:分:秒（1:02:03）' };
  }
  const a = s === null ? 0 : s;
  if (e === null) return { ok: false, error: '「这一段」需要一个结束时间' };
  if (e <= a) return { ok: false, error: `结束时间（${e}s）必须大于开始时间（${a}s）` };
  return { ok: true, start: a, end: e, error: '' };
}

/** 用当前区间重算计划并刷新预览 */
function rimRecheck() {
  rimPlan = null;
  rimEls.applySelection.hidden = true;
  if (rimLog.enabled?.checked) {
    rimLogInvalidate();
    rimEls.apply.hidden = true; rimEls.applyForce.hidden = true; rimEls.recheck.hidden = true;
    rimEls.list.hidden = true; rimEls.summary.hidden = true;
    return;
  }
  rimEls.apply.hidden = false;
  if (!rimCues) {
    rimEls.apply.disabled = true; rimEls.applyForce.hidden = true;
    rimEls.recheck.hidden = true;
    rimEls.list.hidden = true;
    rimShowSummary('', false);
    return;
  }
  const rg = rimReadRange();
  if (!rg.ok) {
    if (rimEls.rangeNote) { rimEls.rangeNote.textContent = rg.empty ? '' : rg.error; rimEls.rangeNote.className = 'np-region-note' + (rg.empty ? '' : ' bad'); }
    rimShowSummary('', false);
    if (rimEls.list) { rimEls.list.innerHTML = ''; rimEls.list.hidden = true; }
    rimEls.apply.disabled = true; rimEls.applyForce.hidden = true;
    return;
  }
  if (rimEls.rangeNote) { rimEls.rangeNote.textContent = ''; rimEls.rangeNote.className = 'np-region-note'; }
  const rows = (state.items || []).map(it => ({ start: it.start, end: it.end, text: it.l1 || it.l2 || '' }));
  rimPlan = planRegionMerge(rimCues, rows, rg.start, rg.end);
  if (!rimPlan.ok) {
    rimShowSummary(rimPlan.error, true);
    if (rimEls.list) { rimEls.list.innerHTML = ''; rimEls.list.hidden = true; }
    rimEls.apply.disabled = true; rimEls.applyForce.hidden = true;
    return;
  }
  rimShowSummary(mergeSummary(rimPlan), !rimPlan.picked);
  rimRenderList(rimPlan);
  const canFill = rimPlan.items.length > 0;
  rimEls.apply.disabled = !canFill;
  rimEls.apply.textContent = canFill ? `只导入空档（${rimPlan.items.length} 行）` : '没有可导入的行';
  // 有冲突才给"覆盖"这个选项 —— 平时不该出现破坏性按钮
  const hasClash = rimPlan.conflicts.length > 0;
  rimEls.applyForce.hidden = !hasClash;
  rimEls.applyForce.textContent = hasClash ? `重叠处也覆盖（${rimPlan.conflicts.length} 行）` : '';
  rimEls.applySelection.hidden = !canFill && !hasClash;
  rimEls.recheck.hidden = false;
}

function rimShowSummary(text, bad) {
  if (!rimEls.summary) return;
  rimEls.summary.textContent = text;
  rimEls.summary.hidden = !text;
  rimEls.summary.classList.toggle('rim-bad', !!bad);
}

/** 预览用的行标签：双语行要把主/副语言都显示出来。
 *  只显示一行的话，用户看不出中英有没有配对上（而这正是分段导入最容易出错的地方）。 */
function rimRowLabel(r, max = 40) {
  const zh = String((r && r.zh) || '').trim();
  const en = String((r && r.en) || '').trim();
  if (zh && en) return rowLabel({ zh }, max) + ' ／ ' + rowLabel({ zh: en }, max);
  return rowLabel(r, max * 2);
}

function rimRenderList(plan) {
  const box = rimEls.list;
  if (!box) return;
  const rows = [];
  for (const r of plan.items.slice(0, 60)) {
    rows.push(`<div class="rim-item"><span class="rim-ok">可导入</span>`
      + `<span class="rim-t">${fmtTime(r.start)} → ${fmtTime(r.end)}</span>`
      + `<span class="rim-x">${escapeHtml(rimRowLabel(r, 40))}</span>`
      + (r.stretched ? '<span class="rim-note">零长行已撑宽</span>' : '') + '</div>');
  }
  for (const r of plan.conflicts.slice(0, 60)) {
    rows.push(`<div class="rim-item rim-clash"><span class="rim-no">重叠</span>`
      + `<span class="rim-t">${fmtTime(r.start)} → ${fmtTime(r.end)}</span>`
      + `<span class="rim-x">${escapeHtml(rimRowLabel(r, 40))}</span>`
      + `<span class="rim-note">本稿此处已有：${escapeHtml(rowLabel(r.with, 22))}</span></div>`);
  }
  const more = (plan.items.length + plan.conflicts.length) - rows.length;
  if (more > 0) rows.push(`<div class="rim-item"><span class="rim-note">另有 ${more} 行未列出</span></div>`);
  box.innerHTML = rows.join('');
  box.hidden = !rows.length;
}

/** 逐词字幕自愈：把"被清空 / 错位"的逐词文本搬回来。
 *
 *  用户实测过这种损坏（逐行对比正常稿件与坏文件，时间戳一模一样）：
 *    · 逐词行的**文本被清空**（画面上英文永远整句亮着、没有逐词推进）
 *    · 那份文本（连 `{\c&H..&}` 高亮标签一起丢了）跑到了**同时间戳**的另一行上
 *  本函数按"同一时间戳 + 文本非空 + 唯一 + 非中文"把文本搬回去，
 *  任何不确定的情况都跳过（`analyzeDamage` 里已保证）。
 *
 *  安全性：**正常稿件里没有空行**，所以这里在正常稿件上是 no-op。
 *  实测：你的真实项目（3676 行）与 Downloads 里 140 多个 .ass 中，
 *  只有 1 个真坏的命中 —— 其余全部空转。
 *  调用点：分段导入之后（主要防线）+ 载入字幕之后（兜底）。
 *
 *  @returns {number} 实际修复的行数
 */
function healWordRows(where, prepared) {
  if (state.format !== 'ass' || !state.assDoc) return 0;
  const { count: n, msg } = prepared ?? repairWordRows(state.assDoc);
  if (msg) {
    console.warn(`[heal] ${where || ''} ${msg}`);
    toast(`⚠ 检测到逐词字幕错位，已自动修好：${msg}`, 9000);
  }
  return n;
}

/** 打开对话框 */
function rimOpen() {
  if (!state.format) { toast('先打开一份字幕', 3600); return; }
  rimCues = null; rimName = ''; rimPlan = null;
  rimLog.enabled.checked = false; rimLogHistory = null; rimLog.since.value = ''; rimLog.until.value = '';
  rimLog.name.textContent = '还没选'; rimLog.status.textContent = ''; rimLogMode();
  if (rimEls.fileName) { rimEls.fileName.textContent = '还没选'; rimEls.fileName.classList.remove('filled'); }
  if (rimEls.rangeNote) { rimEls.rangeNote.textContent = ''; rimEls.rangeNote.className = 'np-region-note'; }
  rimFillFromSel(true);
  rimShowSummary('', false);
  if (rimEls.list) { rimEls.list.innerHTML = ''; rimEls.list.hidden = true; }
  rimEls.apply.disabled = true; rimEls.applyForce.hidden = true; rimEls.recheck.hidden = true;
  rimEls.overlay.hidden = false;
  // 这个对话框不挡时间轴，用户随时可以拖选区 —— 每秒看一眼，拖完自动填进来
  if (rimSelTimer) clearInterval(rimSelTimer);
  rimSelTimer = setInterval(() => {
    if (rimEls.overlay.hidden) { clearInterval(rimSelTimer); rimSelTimer = 0; return; }
    rimFillFromSel(false);
  }, 500);
}

/** 时间轴上拖了选区就自动填进「这一段」（用户不用再找「用选区」按钮）。
 *  @param {boolean} force 打开对话框时用：有选区就填，没有就清空 */
function rimFillFromSel(force) {
  const sel = timeline.rangeSel;
  const btn = rimEls.fromSel;
  const has = !!(sel && sel.b > sel.a);
  if (btn) {
    btn.disabled = !has;
    btn.title = has ? '用时间轴上已拖出的选区填这两个框' : '先在时间轴上拖一段选区';
  }
  if (!has) { if (force) { if (rimEls.start) rimEls.start.value = ''; if (rimEls.end) rimEls.end.value = ''; } return; }
  const a = fmtTime(sel.a), b = fmtTime(sel.b);
  if (rimEls.start && rimEls.start.value === a && rimEls.end && rimEls.end.value === b) return;  // 没变就别动
  if (rimEls.start) rimEls.start.value = a;
  if (rimEls.end) rimEls.end.value = b;
  rimRecheck();
}

/** 执行导入。force=true 时把冲突处也覆盖（用户点了那个按钮才算数）。
 *  长段落（几百上千行）会持续几秒：用右下角进度卡显示进度，并定期让出一帧，避免界面像卡死。 */
async function rimApply(force) {
  if (!rimPlan || !rimPlan.ok || rimBusy) return;
  const clearSelection = force === 'selection';
  const range = rimReadRange();
  if (clearSelection && !range.ok) return;
  const res = clearSelection
    ? { add: rimPlan.items.concat(rimPlan.conflicts), replace: [range] }
    : force ? resolveReplace(rimPlan) : resolveFillOnly(rimPlan);
  const add = res.add || [];
  if (!add.length) { toast('没有可导入的行', 3600); return; }
  rimBusy = true;
  const replaceSteps = (force && res.replace && res.replace.length) ? res.replace.length : 0;
  const total = replaceSteps + add.length;
  let step = 0;
  const project = state.project;
  const fileName = state.fileName;
  let inlineEdit;
  const note = () => {
    const rg = rimReadRange();
    return `区间 ${rg.ok ? fmtTime(rg.start) + '~' + fmtTime(rg.end) : '?'}，来源 ${rimName}`;
  };
  jobCardShow('分段导入', '正在合并字幕…', 0, note());
  try {
    // 先提交编辑，再撤掉临时预览，防止旧草稿在异步导入结束后覆盖新轨。
    inlineEdit = panel.stashInlineEdit();
    clearEditPreview(false);
    clearWordPreview(false);
    pendingPlaybackRows.clear();
    const snapshot = clearSelection ? rimLogSnapshotNow() : null;
    const assertCurrent = () => {
      if (clearSelection && (state.project !== project || state.fileName !== fileName || snapshot !== rimLogSnapshotNow())) {
        throw Error('稿件或导入范围已变化，请重新确认');
      }
    };
    // 覆盖可能删掉一种样式的最后一句，目标样式必须在删除前记住。
    const targetStyles = state.format === 'ass' && state.kar ? {
      zh: (state.kar.sentences.find(x => x.style !== state.kar.wordStyle) || {}).style || '',
      en: state.kar.wordStyle || '',
    } : null;
    /* ── 分角色配色 ────────────────────────────────────────────────
     * 角色色只存在于中文行行首的内联色标 `{\c&H......&}` 里（时间轴块底色、视频区文字色、
     * 角色页色块都读它）。源文件里的那份色标在解析阶段被 plain() 洗掉了，所以这里重新定色，
     * 优先级：**本稿同名角色已有的色** → 源文件这一行原来的色 → 调色板里还没用过的色。
     *   · 同名角色沿用本稿的色：同一个人在一份稿子里必须恒为一种颜色，否则整屏花掉；
     *   · 新角色优先沿用源文件的色：作者已经选好的身份色不该被我们改掉；
     *   · 都没有才从 ROLE_PALETTE 里挑一个**没被占用**的，避免和已有角色撞色。
     * 必须先于「删冲突行」计算 —— 被覆盖的行可能正是某些角色唯一的颜色来源。 */
    const roleColor = new Map();
    const usedColors = new Set();
    for (const r of computeRoles()) {
      if (!r.color) continue;
      roleColor.set(String(r.name).toLowerCase(), r.color);
      usedColors.add(String(r.color).toLowerCase());
    }
    let paletteCursor = 0;
    const nextColor = () => {
      for (let k = 0; k < ROLE_PALETTE.length; k++) {
        const c = ROLE_PALETTE[paletteCursor++ % ROLE_PALETTE.length];
        if (usedColors.has(c.toLowerCase()) || HIGHLIGHT_COLORS.has(c.toLowerCase())) continue;
        usedColors.add(c.toLowerCase());
        return c;
      }
      return ROLE_PALETTE[paletteCursor++ % ROLE_PALETTE.length];
    };
    /* 行首可见的 [角色名]（前面的 {\...} 覆盖标签不算）—— 与 karaoke.js 的
     * speakerTextTagOf 同一口径，这里只需要第一个名字（多角色行以第一个身份定色）。 */
    const roleNameOf = (text) => {
      const m = /^\[([^\]]+)\]/.exec(String(text || '').replace(/^\s*(?:\{[^}]*\})*/, ''));
      return m ? m[1].trim() : '';
    };
    const coloredRoles = new Set();
    const colorForRow = (r) => {
      const name = roleNameOf(r.zh) || roleNameOf(r.en);
      if (!name) return '';                       // 没有角色标签就不该凭空上色
      const key = name.toLowerCase();
      if (roleColor.has(key)) return roleColor.get(key);
      // Explicit speaker colors, including green, belong to the source; word highlights were excluded while parsing.
      const raw = String(r.color || '').toLowerCase();
      const src = /^#[0-9a-f]{6}$/.test(raw) ? raw : '';
      const c = src || nextColor();
      roleColor.set(key, c);
      return c;
    };
    const before = state.items.length;
    let added = 0;
    const rawAss = state.format === 'ass' && add.every(row => row.importEvents?.length
      && row.importEvents.every(ev => state.assDoc.styleNames.some(style => style.toLowerCase() === ev.style.toLowerCase())));
    const removing = new Set();
    for (const rg of res.replace || []) for (const item of itemsInRange(rg.start, rg.end)) removing.add(item);
    const edited = inlineEdit && state.items.find(item => item.ref === inlineEdit.ref);
    const events = (rawAss || (clearSelection && state.format === 'ass'))
      ? eventsForReplacement(state.assDoc.events, res.replace || []) : [];
    if (clearSelection && state.format === 'ass') {
      for (const item of removing) {
        for (const sentence of [item.ref.zh, item.ref.en]) if (sentence) events.push(...sentence.events);
      }
    }
    let replacedAss = false;
    if (rawAss) {
      const incoming = add.map(row => {
        const color = colorForRow(row);
        if (color) coloredRoles.add((roleNameOf(row.zh) || roleNameOf(row.en)).toLowerCase());
        if (!color || color.toLowerCase() === String(row.color).toLowerCase()) return row;
        const tag = `{\\c&H${hexToAss(color)}&}`;
        return { ...row, importEvents: row.importEvents.map(ev => {
          // Keep word-highlight spans and original k timing intact; recolor only a
          // visible leading speaker label, where the project already knows this role.
          if (!roleNameOf(ev.text) || /\\(?:[kK]|1?c&H[0-9a-f]{6}&[^}]*\}[^{}]*\{\\1?c)/i.test(ev.text)) return ev;
          return { ...ev, text: ev.text.replace(/^(?:\s*\{[^}]*\})*/, head => head + tag) };
        }) };
      });
      jobCardShow('分段导入', '正在合并字幕…', 50, note());
      await new Promise(resolve => setTimeout(resolve, 0));
      // Construct and validate once before committing. This preserves the source's
      // real word timings/empty gaps and avoids thousands of whole-document sorts.
      assertCurrent();
      const next = stageAssLogMerge(state.assDoc, events, incoming, targetStyles);
      setAss(next.serialize(), state.fileName, { preserveView: true });
      replacedAss = true;
      added = incoming.length;
    } else {
      let draft = state;
      if (clearSelection) {
        if (state.format === 'ass') {
          const assDoc = stageAssLogMerge(state.assDoc, events, [], targetStyles);
          draft = { format: 'ass', assDoc, kar: { rows: [], sentences: [] } };
        } else {
          const oldCues = new Set([...removing].map(item => item.ref));
          draft = { format: 'srt', srtCues: state.srtCues.filter(cue => !oldCues.has(cue)) };
        }
        step = replaceSteps;
      } else if (replaceSteps) {
        // A malformed import can contain tens of thousands of slices. Remove its events
        // once instead of repeatedly sorting the entire ASS document for every tiny row.
        if (state.format === 'ass') removeAssItemsData([...removing], res.replace);
        else for (const item of removing) removeItemData(item, false);
        step = replaceSteps;
        jobCardShow('分段导入', `正在清理冲突行 ${step}/${replaceSteps}…`, (step / total) * 100, note());
        await new Promise(r => setTimeout(r, 0));
      }
      for (let i = 0; i < add.length; i++) {
        const r = add[i];
        try {
          /* ★ 传**原文件的真实词级时间**（ass-group 从逐词行里提取的：那一行的起止就是那个词的时间）。
           * 不传的话 addRecognizedRow 会调 recalcWords 按字母数铺开 ——
           * 词序看着对，但节奏是假的（用户实测："逐词不准确，这不是原字幕里的逐词顺序吧"）。 */
          const color = colorForRow(r);
          if (color) coloredRoles.add((roleNameOf(r.zh) || roleNameOf(r.en)).toLowerCase());
          const row = addRecognizedRow({
            start: r.start, end: r.end, zh: r.zh, text: r.en, color,
            words: (r.words || []).map(w => ({ word: w.word, start: w.start, end: w.end })),
          }, targetStyles, draft);
          if (clearSelection && (!row || (draft.format === 'ass'
              && ((r.zh && !row.zh) || (r.en && !row.en))))) {
            throw Error('本稿缺少对应语言样式，请先配置字幕样式');
          }
          if (row) added++;
        } catch (e) {
          if (clearSelection) throw e;
          console.warn('[rim] 插入一行失败', e);
        }
        if (i % 20 === 0 || i === add.length - 1) {
          jobCardShow('分段导入', `正在写入 ${i + 1}/${add.length} 行…`, ((step + i + 1) / total) * 100, note());
          await new Promise(r => setTimeout(r, 0));   // 让出一帧，进度条能刷新
        }
      }
      if (clearSelection) {
        assertCurrent();
        if (draft.format === 'ass') {
          setAss(draft.assDoc.serialize(), state.fileName, { preserveView: true });
          replacedAss = true;
        } else {
          draft.srtCues.sort((a, b) => a.start - b.start || a.end - b.end);
          draft.srtCues.forEach((cue, idx) => { cue.id = idx + 1; });
          for (const item of removing) state.newRows.delete(item.ref);
          state.srtCues = draft.srtCues;
          overlay.setCues(state.srtCues);
        }
      }
    }
    if (replacedAss && inlineEdit) {
      const match = edited && !removing.has(edited) ? state.items.filter(item =>
        item.start === edited.start && item.end === edited.end && item.l1 === edited.l1 && item.l2 === edited.l2) : [];
      inlineEdit.ref = match.length === 1 ? match[0].ref : null;
    }
    // ★ 导入后自动自愈：把"被清空/错位"的逐词文本搬回来。
    //   放在这个位置的原因：损坏一旦写进文件就会永久留下（列表里看不出、画面只是
    //   "整句一直亮着"），所以每次导入都顺手体检一遍，而不是等用户发现再处理。
    const healed = replacedAss ? 0 : healWordRows('分段导入后');
    /* ★ 视频区（libass 渲染层）拿的是**序列化后的整份 ASS**，不重喂就一直是导入前的那份：
     * 列表和时间轴有新行、画面上却什么都没有，非得刷新一次才出现（用户报的
     * 「视频预览区这些字幕不显示」）。与重识别写回、说话人分离同一做法。 */
    if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
    rebuildItemsAndLanes(true);
    timeline.touch();
    panel.resumeInlineEdit(inlineEdit);
    const rg = clearSelection ? range : rimReadRange();
    const sum = `分段导入：进来 ${added} 行（原 ${before} 行 → 现 ${state.items.length} 行）`
      + (clearSelection ? `，清空选区时删除 ${removing.size} 条`
        : force && res.replace ? `，覆盖 ${res.replace.length} 处` : '')
      + (coloredRoles.size ? `，按角色配色 ${coloredRoles.size} 个` : '')
      + (healed ? `；顺带修好 ${healed} 行错位的逐词文本` : '')
      + `；区间 ${rg.ok ? fmtTime(rg.start) + '~' + fmtTime(rg.end) : '?'}，来源 ${rimName}`;
    jobCardDone('分段导入 · 完成', sum, true);
    if (typeof logOp === 'function') logOp('导入', '分段字幕', sum);
    rimEls.overlay.hidden = true;
  } catch (error) {
    if (clearSelection && state.project === project && state.fileName === fileName) panel.resumeInlineEdit(inlineEdit);
    jobCardDone('分段导入 · 失败', String((error && error.message) || error).slice(0, 160), false);
    throw error;
  } finally {
    rimBusy = false;
  }
}

if (btnRegionImport) btnRegionImport.addEventListener('click', rimOpen);
if (rimEls.cancel) rimEls.cancel.addEventListener('click', rimClose);
if (rimEls.pick) rimEls.pick.addEventListener('click', () => rimEls.file.click());
if (rimEls.file) rimEls.file.addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  rimLogInvalidate();
  const generation = rimLogGeneration;
  rimCues = null; rimName = '';
  rimRecheck();
  rimEls.fileName.textContent = '正在读取字幕文件…';
  let text;
  try { text = await f.text(); }
  catch (err) { if (generation === rimLogGeneration) rimShowSummary('读取字幕文件失败：' + err.message, true); return; }
  if (generation !== rimLogGeneration) return;
  // 带特效的导出行会污染解析（与创建页导入同一处理）
  if (/\.(ass|ssa)$/i.test(f.name)) {
    const { text: cleanedText } = stripEffectTagsSafe(text);
    text = cleanedText;
  }
  try {
    rimCues = rimParseCues(text, f.name);
  } catch (err) {
    rimCues = null;
    rimShowSummary('这个文件解析不了：' + (err && err.message ? err.message : err), true);
    return;
  }
  if (!rimCues.length) { rimShowSummary('这个文件里没解析出字幕行', true); return; }
  rimName = f.name;
  rimEls.fileName.textContent = `${f.name}（${rimCues.length} 行）`;
  rimEls.fileName.classList.add('filled');
  rimRecheck();
});
if (rimEls.start) rimEls.start.addEventListener('input', rimRecheck);
if (rimEls.end) rimEls.end.addEventListener('input', rimRecheck);
if (rimEls.fromSel) rimEls.fromSel.addEventListener('click', () => {
  const sel = timeline.rangeSel;
  if (!sel || sel.b <= sel.a) { toast('先在时间轴上拖出一段选区', 4200); return; }
  if (rimEls.start) rimEls.start.value = fmtTime(sel.a);
  if (rimEls.end) rimEls.end.value = fmtTime(sel.b);
  rimRecheck();
});
if (rimEls.recheck) rimEls.recheck.addEventListener('click', rimRecheck);
if (rimEls.apply) rimEls.apply.addEventListener('click', () => rimApply(false));
if (rimEls.applyForce) rimEls.applyForce.addEventListener('click', () => {
  rimApply(true);
});
rimEls.applySelection.addEventListener('click', () => {
  if (rimBusy || rimLog.enabled.checked) return;
  rimRecheck();
  const count = (rimPlan?.items.length || 0) + (rimPlan?.conflicts.length || 0);
  if (!count) return;
  const { start, end } = rimReadRange();
  const source = rimCues;
  const project = state.project;
  const fileName = state.fileName;
  const snapshot = rimLogSnapshotNow();
  const removing = itemsInRange(start, end).length;
  panel.showConfirm('清空选区后导入',
    `将删除 ${fmtTime(start)} ~ ${fmtTime(end)} 选区内的 ${removing} 条字幕，然后导入 ${count} 条。与选区部分重叠的字幕也会整条移除。`,
    '清空并导入', '取消', () => {
      const range = rimReadRange();
      if (rimEls.overlay.hidden || rimLog.enabled.checked || rimCues !== source || state.project !== project
          || state.fileName !== fileName || snapshot !== rimLogSnapshotNow() || range.start !== start || range.end !== end) {
        toast('稿件或导入范围已变化，请重新确认', 5000);
        return;
      }
      rimRecheck();
      rimApply('selection').catch(() => {});
    });
});

/* ═══════════ 角色(说话人) ═══════════ */
/* speakerNames(取 Name 栏里的人物名列表) 已挪到 karaoke.js 并导出 —— 换色纯函数 recolorRoleInRows
 * 也要用它, 放在纯逻辑模块里才可单测。这里直接用导入的那份（见文件顶部 import）。 */

function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** '#rrggbb' → ASS 的 'BBGGRR' */
function hexToAss(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const h = m[1].toUpperCase();
  return h[4] + h[5] + h[2] + h[3] + h[0] + h[1];
}

/**
 * 解析所有角色(说话人): 取每行字幕 Name 栏里的 [人物] 标记(如 [Spoke])。
 * 注意: 只解析 Name 栏, 不碰字幕文本 —— 英文行文本里若出现 [xxx] 会被 markBadRows 判为坏行。
 * 返回 [{name, raw, color, count}] 按出现次数降序。
 */
function computeRoles() {
  if (state.format !== 'ass' || !state.kar) return [];
  const map = new Map();
  for (const row of state.kar.rows) {
    const raw = (row.speaker || '').trim();
    if (!raw) continue;
    for (const name of speakerNames(raw)) {
      const key = name.toLowerCase();
      if (!map.has(key)) map.set(key, { name, raw, color: row.color || null, count: 0 });
      const e = map.get(key);
      e.count++;
      if (row.color && !e.color) e.color = row.color;
    }
  }
  // 合并用户手动添加的角色(还没用上时 count = 0, 也会出现在角色栏/筛选里)
  for (const ex of state.extraRoles) {
    const key = ex.name.toLowerCase();
    if (!map.has(key)) map.set(key, { name: ex.name, raw: '[' + ex.name + ']', color: ex.color || null, count: 0, custom: true });
  }
  // 排序统一交给 karaoke.js 的 sortRoles(按名称首字母升序, 大小写不敏感) ——
  // 以前这里按"出现次数降序", 高频角色会跳来跳去, 找一个不常出现的角色要扫全表(上游 2.1.13 改)。
  return sortRoles([...map.values()]);
}

function confirmRoleRemoval(name = null) {
  if (state.format !== 'ass' || !state.kar) return;
  const doc = state.assDoc, kar = state.kar;
  const all = name === null;
  const matches = n => all || n.toLowerCase() === name.toLowerCase();
  const count = kar.rows.filter(row => all ? row.zh?.speaker || row.en?.speaker :
    speakerNames(row.speaker).some(matches)).length;
  const title = all ? '清空所有角色标注' : '删除角色';
  const label = all ? '当前字幕的所有角色' : '角色「' + name + '」';
  panel.showConfirm(title, '确定移除' + label + '吗？将清除 ' + count +
    ' 条字幕的角色前缀、角色名和角色色，保留正文、分词、时间和逐词高亮。此操作无法撤销。',
    all ? '全部清空' : '删除角色', '取消', () => {
      if (state.assDoc !== doc || state.kar !== kar) return;
      const changed = clearRoleAnnotations(doc, kar.rows, name);
      state.extraRoles = state.extraRoles.filter(role => !matches(role.name));
      if (matches(panel.getSpeakerFilter())) panel.setSpeakerFilter('');
      if (fr.tab === 'role') {
        fr.matches = []; fr.cur = -1; fr.srcRole = '';
        if (fr.el['fr-src']) fr.el['fr-src'].value = '';
      }
      frCommit();
      toast(changed ? '已清除 ' + changed + ' 条字幕的角色标注' : '已删除未使用的角色');
    });
}
panel.onDeleteRole = confirmRoleRemoval;
document.getElementById('set-clear-roles')?.addEventListener('click', () => confirmRoleRemoval());

/** 角色栏“＋ 添加角色”: 登记一个新角色, 之后单击它即可应用到播放头所在字幕 */
panel.onAddRole = () => {
  if (state.format !== 'ass' || !state.kar) { toast('角色仅支持 ASS 字幕'); return; }
  panel.showAddRoleDialog(({ name, color }) => {
    const exists = computeRoles().some(r => r.name.toLowerCase() === name.toLowerCase());
    if (exists) { toast(`角色「${name}」已存在，请换个名字`); return false; }   // false → 弹窗不关闭
    state.extraRoles.push({ name, color });
    panel.showTab('roles');
    rebuildItemsAndLanes(true, true);
    toast(`已添加角色「${name}」，点它就能应用到当前播放的那句`);
  });
};

/** 把事件文本行首可见的 [旧tag] 换成 tag(没有则补上); 不动 {\...} 覆盖标签 */
function setEventSpeakerTag(ev, tag) {
  // 纯逻辑在 karaoke.js 的 setSpeakerTagInText: "替换"与"插入"两条分支都保证标签与正文之间一个空格。
  // 以前插入分支直接拼 tag + 正文 → 初稿(没做说话人分离、没有角色名)后在编辑器里指定角色,
  // 会得到 "[Spoke]正文"(用户报的 bug)。
  state.assDoc.setEventText(ev, setSpeakerTagInText(ev.text || '', tag));
  return true;
}

/** 把某一行字幕的说话人改成 name(含标签/Name 栏/颜色), 不含重建与提示 —— 供单行与"角色合并"复用。
 *  colorHex 由调用方给出时直接用（批量写角色时避免每行重新 computeRoles，几千行会卡）。
 *  颜色即身份: 目标角色已有颜色时, 连该块行首色标一起换成目标角色的颜色。 */
function applyRoleToRowWith(hit, name, colorHex) {
  const tag = '[' + name + ']';
  const newAss = colorHex ? hexToAss(colorHex) : null;
  const hexNorm = colorHex ? ('#' + String(colorHex).replace(/^#/, '').toLowerCase()) : null;
  for (const s of [hit.zh, hit.en]) {
    if (!s) continue;
    if (s.proto) s.proto.name = name;     // 重建逐词切片时沿用新 Name
    s.speaker = tag;
    for (const ev of s.events) state.assDoc.setEventName(ev, name);
  }
  // 中文行文本行首的可见 [Spoke] 才是用户看到/导出的说话人标记, 必须一起换;
  // 颜色即身份: 行首没有内联色标时(会渲染成样式默认色)要**补上**目标角色的颜色
  if (hit.zh) {
    for (const ev of hit.zh.events) {
      const first = !speakerTextTagOf({ events: [ev] });
      setEventSpeakerTag(ev, tag);
      if (newAss) state.assDoc.setEventText(ev, withRoleColor(ev.text, newAss, first));
    }
    hit.zh.text = assPlainText(hit.zh.events[0].text, true);
    if (hexNorm) hit.zh.color = hexNorm;
  }
  if (hexNorm) hit.color = hexNorm;
  hit.speaker = tag;
}

/** 单行/合并路径：颜色从现有角色里查（找不到就只写标签，不改色）。 */
function applyRoleToRow(hit, name) {
  const role = computeRoles().find(r => r.name.toLowerCase() === String(name).toLowerCase());
  applyRoleToRowWith(hit, name, role && role.color ? role.color : null);
}

/** 角色栏单击(单行): 改完重建 + 提示 */
function doAssignSpeaker(hit, name) {
  applyRoleToRow(hit, name);
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  toast(`已将 #${hit.no} 说话人改为 [${name}]`);
}

/** 角色合并: 把 fromName 名下所有台词(含颜色)改成 toName, 并删除原角色 */
function mergeRoleInto(fromName, toName) {
  const key = String(fromName).toLowerCase();
  let n = 0;
  for (const row of state.kar.rows) {
    const names = speakerNames(row.speaker).map(x => x.toLowerCase());
    if (!names.includes(key)) continue;
    applyRoleToRow(row, toName);
    n++;
  }
  state.extraRoles = state.extraRoles.filter(e => e.name.toLowerCase() !== key);
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  toast(`已将「${fromName}」的 ${n} 条台词继承到「${toName}」`);
}

/** 离开角色栏时: 用户添加但**从未分配过任何台词**的新角色判定作废并移除 */
function pruneUnusedRoles(onRolesTab) {
  if (onRolesTab || !state.extraRoles.length) return;
  const used = new Set();
  for (const row of state.kar.rows) for (const nm of speakerNames(row.speaker)) used.add(nm.toLowerCase());
  const dropped = state.extraRoles.filter(e => !used.has(e.name.toLowerCase())).length;
  // 用上的角色已由字幕内容派生(不再需要额外登记), 没用上的判定作废 —— 离开角色栏时一律清除
  state.extraRoles = [];
  panel.setRoles(computeRoles());
  if (dropped) toast(`已移除 ${dropped} 个未使用的新角色`);
}

/**
 * 角色栏单击: 把播放头所在的字幕块说话人改成 name。
 * 播放头同时落在**多条重叠字幕**上时(源文件常有重复行), 弹窗让用户选是哪一条。
 */
function assignSpeakerAtPlayhead(name) {
  const t = video.currentTime;
  const hits = state.kar.rows.filter(r => t >= r.start - 1e-3 && t <= r.end + 1e-3);
  if (!hits.length) { toast('播放头不在任何字幕块内。先用播放或点一下定位到要改的那句，再点角色'); return; }
  if (hits.length === 1) { doAssignSpeaker(hits[0], name); return; }
  hits.sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start));
  panel.showRowPicker('这里重叠了好几条字幕，选一条设置角色：', hits.map(r => ({
    label: (r.zh ? r.zh.text : (r.en ? r.en.text : '')) || '(空)',
    name: (r.speaker || '').replace(/[[\]]/g, ''),
    color: r.color || null,
    row: r
  })), (row) => doAssignSpeaker(row, name));
}

/** 事件文本行首可见 [old] → [new]; 返回是否变更 */
function swapEventSpeakerTag(ev, fromRe, newTag) {
  const t = String(ev.text || '');
  const head = /^(?:\s*\{[^}]*\})*/.exec(t)[0];
  const rest = t.slice(head.length);
  const m = /^\s*\[([^\]]*)\]/.exec(rest);
  if (!m || !fromRe.test(m[1])) return false;
  fromRe.lastIndex = 0;
  state.assDoc.setEventText(ev, head + newTag + rest.slice(m[0].length));
  return true;
}

/** 全局重命名: 文本行首可见 [old] 与 Name 栏([old] 或裸名) → 新名; 并同步句子/行缓存 */
function renameRoleGlobally(oldName, newName) {
  const re = new RegExp('^(?:' + escapeReg(oldName) + ')$', 'i');      // Name 栏裸名整字段匹配
  const tagRe = new RegExp('^(?:\\s*' + escapeReg(oldName) + '\\s*)$', 'i'); // [ ] 内的名字
  const sub = '[' + newName + ']';
  let n = 0;
  for (const ev of state.assDoc.events) {
    let changed = false;
    if (ev.name) {
      const nm = String(ev.name).trim();
      if (re.test(nm)) { state.assDoc.setEventName(ev, newName); changed = true; }
      else if (/^\[.+\]$/.test(nm) && tagRe.test(nm.slice(1, -1))) { state.assDoc.setEventName(ev, newName); changed = true; }
    }
    if (swapEventSpeakerTag(ev, tagRe, sub)) changed = true;
    if (changed) n++;
  }
  for (const s of state.kar.sentences) {
    if (s.proto && s.proto.name && re.test(String(s.proto.name).trim())) s.proto.name = newName;
    if (s.speaker) s.speaker = s.speaker.replace(new RegExp('\\[' + escapeReg(oldName) + '\\]', 'gi'), sub);
    if (!s.words || !s.words.length) {
      const t = assPlainText(s.events[0].text);
      if (t !== s.text) s.text = t;
    }
  }
  for (const r of state.kar.rows) if (r.speaker) r.speaker = r.speaker.replace(new RegExp('\\[' + escapeReg(oldName) + '\\]', 'gi'), sub);
  return n;
}

/** 全局换色: 把该角色**名下所有中文字幕行**的行首色标换成新色(原本没色标的补上)。
 *  核心逻辑在 karaoke.js 的 recolorRoleInRows(纯函数, 有单测) —— 按**角色名**定位,
 *  不按"旧颜色值"匹配: 旧实现在两个角色撞色时会改到别人身上(上游 2.1.13 修的 bug)。 */
function recolorRoleGlobally(role, newHex) {
  const names = speakerNames(role.raw);
  names.push(role.name);
  return recolorRoleInRows(state.assDoc, state.kar.rows, names, newHex);
}

/* ═══════════ 选中 / 编辑 ═══════════ */
function selectItem(item, seek = true) {
  state.selected = item;
  panel.select(item);
  timeline.setSelected(item.ref);
  if (seek && item) {
    requestSeek(item.start + 0.001);
  }
}

// 右列表: 单击仅选中(不再跳转); 双击非文字区域才跳转到该条开始时间
panel.onSelect = (item) => selectItem(item, false);
panel.onSeek = (item) => {
  selectItem(item, false);
  if (item) requestSeek(item.start + 0.001);
};
timeline.onSelect = (ref, opts) => {
  if (state.editorMode === 'overlay') {
    if (ref?.ovKind === 'scene') {
      expandOverlayCard('scene', ref.index, opts?.seek !== false);
      timeline.selected = ref;
      timeline.touch();
    } else if (ref?.ovKind === 'overlay') {
      expandOverlayCard('overlay', ref.id, opts?.seek !== false);
      timeline.selected = ref;
      timeline.touch();
    }
    return;
  }
  if (ref?.en && realignFailureKeys.delete(realignTargetKey(ref.en))) syncRealignFailureMarks();
  const item = state.itemByRef.get(ref);
  if (item) selectItem(item, opts && opts.seek);
};
timeline.onSeek = (t) => { requestSeek(t); };

// 角色卡片单击 → 把播放头所在字幕块的说话人标签(Name 栏)改成该角色
panel.onAssignRole = (name) => {
  if (state.format !== 'ass' || !state.kar) { toast('角色标记仅支持 ASS 字幕'); return; }
  assignSpeakerAtPlayhead(name);
};
// 角色卡片右键 → 全局重命名: 所有 Name 栏 [旧] → [新]
panel.onRenameRole = (oldName, newName) => {
  if (state.format !== 'ass' || !state.kar) return;
  // 目标名称已存在 → 先确认: 是 = 继承并合并(台词+颜色都改成目标角色), 否 = 取消本次改名
  const target = computeRoles().find(r =>
    r.name.toLowerCase() === String(newName).toLowerCase() &&
    r.name.toLowerCase() !== String(oldName).toLowerCase());
  if (target) {
    panel.showConfirm('目标角色已存在',
      `「${target.name}」已经存在（${target.count} 条）。是否把角色「${oldName}」的台词全部继承到「${target.name}」，并合并为一个角色？`,
      '是，继承并合并', '取消', () => mergeRoleInto(oldName, target.name));
    return;
  }
  const n = renameRoleGlobally(oldName, newName);
  for (const ex of state.extraRoles) {
    if (ex.name.toLowerCase() === String(oldName).toLowerCase()) ex.name = newName;
  }
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  toast(`已将 [${oldName}] 重命名为 [${newName}]（${n} 行）`);
};
// 角色卡片右键 → 全局换色: 行首 {\c&H...} 为旧色的所有行 → 新色
panel.onRecolorRole = (name, hex) => {
  if (state.format !== 'ass' || !state.kar) return;
  const role = computeRoles().find(r => r.name.toLowerCase() === String(name).toLowerCase());
  if (!role) return;
  const n = recolorRoleGlobally(role, hex);
  for (const ex of state.extraRoles) {
    if (ex.name.toLowerCase() === role.name.toLowerCase()) ex.color = hex;
  }
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  toast(`已将 [${role.name}] 颜色改为 ${hex}（${n} 行）`);
};

timeline.isEditable = () => true;

/* ═══════════ 查找与批量替换 ═══════════
 * 顶部搜索框只做实时过滤; 这个弹窗做逐条定位与批量替换:
 *  正文 tab: 按关键词在中文/英文明文里查(范围/区分大小写/全词匹配), 逐条跳转或批量替换;
 *  角色 tab: 源角色必须是已有角色, 把它的台词替换成目标角色(可输入新名字=新建)。 */
const fr = { el: {}, tab: 'text', matches: [], cur: -1, srcRole: '' };

function frInit() {
  const ids = ['fr-overlay', 'fr-close', 'fr-tab-text', 'fr-tab-role', 'fr-text-opts',
    'fr-scope', 'fr-case', 'fr-word', 'fr-pane-text', 'fr-pane-role', 'fr-find', 'fr-repl',
    'fr-src', 'fr-src-dd', 'fr-src-menu', 'fr-dst', 'fr-dst-dd', 'fr-dst-menu',
    'fr-status', 'fr-prev', 'fr-next', 'fr-locate', 'fr-replace-one', 'fr-replace-all'];
  for (const id of ids) fr.el[id] = document.getElementById(id);
  if (!fr.el['fr-overlay']) return;
  fr.el['fr-tab-text'].addEventListener('click', () => frSetTab('text'));
  fr.el['fr-tab-role'].addEventListener('click', () => frSetTab('role'));
  fr.el['fr-close'].addEventListener('click', frClose);
  fr.el['fr-overlay'].addEventListener('pointerdown', (e) => { if (e.target === fr.el['fr-overlay']) frClose(); });
  fr.el['fr-find'].addEventListener('input', frScan);
  for (const id of ['fr-scope', 'fr-case', 'fr-word']) fr.el[id].addEventListener('change', frScan);
  fr.el['fr-find'].addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); frGo(1); } });
  fr.el['fr-prev'].addEventListener('click', () => frGo(-1));
  fr.el['fr-next'].addEventListener('click', () => frGo(1));
  fr.el['fr-locate'].addEventListener('click', frLocate);
  fr.el['fr-replace-one'].addEventListener('click', frReplaceCurrent);
  fr.el['fr-replace-all'].addEventListener('click', frReplaceAll);
  // 角色组合框: 输入(回车/失焦确认源角色) + 下拉候选
  fr.el['fr-src'].addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); frConfirmSrc(); } });
  fr.el['fr-src'].addEventListener('change', frConfirmSrc);
  fr.el['fr-src-dd'].addEventListener('click', (e) => { e.stopPropagation(); frToggleMenu('src'); });
  fr.el['fr-dst-dd'].addEventListener('click', (e) => { e.stopPropagation(); frToggleMenu('dst'); });
  document.addEventListener('click', (e) => {
    for (const w of ['src', 'dst']) {
      const menu = fr.el[w + '-menu'];
      if (menu && !menu.hidden && !menu.contains(e.target) && e.target !== fr.el[w + '-dd']) menu.hidden = true;
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !fr.el['fr-overlay'].hidden) { e.preventDefault(); e.stopPropagation(); frClose(); }
  }, true);
}

/** 角色标注关闭时, "查找与批量替换"里的角色页签**不可进入**（用户要求）。 */
function frSetRolesAvailable(on) {
  const btn = fr.el['fr-tab-role'];
  if (!btn) return;
  btn.disabled = !on;
  btn.title = on ? '' : t('已在设置里关闭「角色标注」，这个页签不可用');
  if (!on && fr.tab === 'role') frSetTab('text');
}

function frOpen() {
  if (state.format !== 'ass' || !state.kar) { toast('查找与批量替换仅支持 ASS 字幕'); return; }
  fr.el['fr-overlay'].hidden = false;
  frSetRolesAvailable(!!panel._rolesEnabled);
  frSetTab('text');
  setTimeout(() => fr.el['fr-find'].focus(), 0);
}
function frClose() { fr.el['fr-overlay'].hidden = true; }

function frStatus(msg, hasMatch) {
  fr.el['fr-status'].textContent = msg;
  fr.el['fr-status'].classList.toggle('has-match', !!hasMatch);
}

function frSetTab(tab) {
  fr.tab = tab;
  fr.el['fr-tab-text'].classList.toggle('active', tab === 'text');
  fr.el['fr-tab-role'].classList.toggle('active', tab === 'role');
  fr.el['fr-text-opts'].hidden = tab !== 'text';
  fr.el['fr-pane-text'].hidden = tab !== 'text';
  fr.el['fr-pane-role'].hidden = tab !== 'role';
  fr.matches = []; fr.cur = -1;
  if (tab === 'text') frScan();
  else {
    fr.srcRole = '';
    fr.el['fr-src'].value = '';
    frStatus(t('输入或展开候选并确认一个源角色'));
  }
}

/** 由查找输入构造正则(已转义, 含大小写/全词选项), 无关键词返回 null */
function frRegex() {
  const q = fr.el['fr-find'].value;
  if (!q) return null;
  let src = escapeReg(q);
  if (fr.el['fr-word'].checked) src = '\\b(?:' + src + ')\\b';
  try { return new RegExp(src, fr.el['fr-case'].checked ? 'g' : 'gi'); } catch { return null; }
}

/** 重新扫描匹配(正文: 按关键词; 角色: 按已确认的源角色) */
function frScan() {
  fr.matches = []; fr.cur = -1;
  if (fr.tab === 'text') {
    const re = frRegex();
    if (!re) { frStatus(t('输入正文关键词后开始查找')); return; }
    const scope = fr.el['fr-scope'].value;
    const fields = scope === 'zh' ? ['zh'] : scope === 'en' ? ['en'] : ['zh', 'en'];
    let occ = 0;
    for (const row of state.kar.rows) {
      for (const f of fields) {
        const s = row[f] && row[f].text;
        if (!s) continue;
        const m = s.match(new RegExp(re.source, 'g' + (fr.el['fr-case'].checked ? '' : 'i')));
        if (m) { fr.matches.push({ row, field: f }); occ += m.length; }
      }
    }
    frStatus(fr.matches.length
      ? t(`找到 ${fr.matches.length} 行 / 共 ${occ} 处`)
      : t('没有找到匹配的字幕。试试关掉「区分大小写」或「全词匹配」'), fr.matches.length > 0);
  } else {
    if (!fr.srcRole) { frStatus(t('输入或展开候选并确认一个源角色')); return; }
    frScanRole();
  }
}

function frScanRole() {
  const key = fr.srcRole.toLowerCase();
  // 「未分配角色」是虚拟角色: 指代所有没有 [角色] 标签的行（不在角色列表里, 只在这个页签可选）
  fr.matches = (key === UNASSIGNED_ROLE.toLowerCase())
    ? state.kar.rows.filter(r => isUnassignedRole(r)).map(r => ({ row: r, field: null }))
    : state.kar.rows
      .filter(r => speakerNames(r.speaker).map(x => x.toLowerCase()).includes(key))
      .map(r => ({ row: r, field: null }));
  fr.cur = -1;
  frStatus(t(`「${fr.srcRole}」共 ${fr.matches.length} 行，可逐条跳转或替换`), fr.matches.length > 0);
}

function frGoto(m) {
  const item = state.itemByRef.get(m.row);
  if (item) selectItem(item, true);          // 选中 + 播放头跳过去
  else requestSeek(m.row.start + 0.001);
}

function frGo(dir) {
  if (!fr.matches.length) { frScan(); if (!fr.matches.length) return; }
  fr.cur = ((fr.cur + dir) % fr.matches.length + fr.matches.length) % fr.matches.length;
  frGoto(fr.matches[fr.cur]);
  frStatus(t(`第 ${fr.cur + 1}/${fr.matches.length} 条`), true);
}
function frLocate() {
  if (!fr.matches.length) { frScan(); if (!fr.matches.length) return; }
  const time = video.currentTime;
  let idx = fr.matches.findIndex(m => time >= m.row.start - 1e-3 && time <= m.row.end + 1e-3);
  if (idx < 0) idx = fr.matches.findIndex(m => m.row.start > time);
  if (idx < 0) idx = fr.matches.length - 1;
  fr.cur = idx;
  frGoto(fr.matches[idx]);
  frStatus(t(`第 ${idx + 1}/${fr.matches.length} 条`), true);
}

/** 对一行的某个语言字段执行替换(在明文上替换, 经 apply*Sentence 重建事件/逐词); 返回替换处数 */
function frReplaceField(row, field, re, replText) {
  const sent = row[field];
  if (!sent) return 0;
  const txt = sent.text || '';
  if (!txt) return 0;
  const ms = txt.match(new RegExp(re.source, 'g' + (re.flags.includes('i') ? 'i' : '')));
  if (!ms) return 0;
  const nt = txt.replace(new RegExp(re.source, 'g' + (re.flags.includes('i') ? 'i' : '')), () => replText);
  if (field === 'zh') applyAnchorSentence(sent, row.start, row.end, nt);
  else applyWordSentence(sent, row.start, row.end, nt);
  return ms.length;
}

function frCommit() {
  if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
}

function frReplaceCurrent() {
  if (fr.tab === 'role') return frReplaceRole(false);
  if (!fr.matches.length) { frScan(); if (!fr.matches.length) { toast('没有可替换的匹配'); return; } }
  if (fr.cur < 0) fr.cur = 0;
  const re = frRegex();
  if (!re) { toast('先输入查找内容'); return; }
  const prevCur = fr.cur;
  const m = fr.matches[prevCur];
  const n = frReplaceField(m.row, m.field, re, fr.el['fr-repl'].value);
  if (n) {
    frCommit();
    frScan();
    if (fr.matches.length) {
      // 保留替换前的游标位置：当前行已被移出列表时退一格，使紧接着点「下一个」落到原下一条而非跳回第 1 条
      const curRow = fr.matches[Math.min(prevCur, fr.matches.length - 1)]?.row;
      if (prevCur < fr.matches.length && curRow && curRow.start === m.row.start && curRow.end === m.row.end) {
        fr.cur = prevCur;
      } else {
        fr.cur = Math.max(-1, Math.min(prevCur - 1, fr.matches.length - 1));
      }
      const remainingText = fr.cur >= 0
        ? `已替换 ${n} 处（当前第 ${fr.cur + 1}/${fr.matches.length} 条）`
        : `已替换 ${n} 处（剩余 ${fr.matches.length} 行）`;
      frStatus(t(remainingText), true);
    }
    toast(t(`已替换 ${n} 处`));
  } else toast('该行没有匹配');
}

function frReplaceAll() {
  if (fr.tab === 'role') return frReplaceRole(true);
  const re = frRegex();
  if (!re) { toast('先输入查找内容'); return; }
  if (!fr.matches.length) frScan();
  if (!fr.matches.length) { toast('没有找到匹配的字幕'); return; }
  const repl = fr.el['fr-repl'].value;
  let occ = 0;
  for (const m of fr.matches) occ += frReplaceField(m.row, m.field, re, repl);
  frCommit();
  frScan();
  toast(t(`全部替换完成，共 ${occ} 处`));
}

/* ── 角色 tab ── */
function frToggleMenu(which) {
  const menu = fr.el['fr-' + which + '-menu'];
  if (!menu.hidden) { menu.hidden = true; return; }
  const other = fr.el[which === 'src' ? 'fr-dst-menu' : 'fr-src-menu'];
  if (other) other.hidden = true;
  const roles = computeRoles();
  // 虚拟角色「未分配角色」永远排在最前: 指代所有没有 [角色] 标签的行。
  // 它**不进** computeRoles / 角色列表 / 角色筛选, 只在这里可选(用户要求"角色列表不显示")。
  const unassigned = `<button type="button" class="fr-menu-item fr-menu-unassigned" data-name="${escapeHtml(t(UNASSIGNED_ROLE))}">
        <span class="pick-dot" style="background:#5b6472"></span>
        <span>${escapeHtml(t(UNASSIGNED_ROLE))}</span><span class="fr-menu-n">${unassignedCount()}</span>
      </button>`;
  menu.innerHTML = unassigned + (roles.length
    ? roles.map(r => `<button type="button" class="fr-menu-item" data-name="${escapeHtml(r.name)}">
        <span class="pick-dot" style="background:${r.color || '#5b6472'}"></span>
        <span>${escapeHtml(r.name)}</span><span class="fr-menu-n">${r.count}</span>
      </button>`).join('')
    : '');
  menu.hidden = false;
  menu.querySelectorAll('.fr-menu-item').forEach(btn => {
    btn.addEventListener('click', () => {
      menu.hidden = true;
      const input = fr.el[which === 'src' ? 'fr-src' : 'fr-dst'];
      input.value = btn.dataset.name;
      if (which === 'src') frConfirmSrc();
    });
  });
}

function frConfirmSrc() {
  const name = fr.el['fr-src'].value.trim();
  if (!name) { fr.srcRole = ''; fr.matches = []; frStatus(t('输入或展开候选并确认一个源角色')); return; }
  // 虚拟角色「未分配角色」不是真角色, 但要能当源角色用
  if (name.toLowerCase() === t(UNASSIGNED_ROLE).toLowerCase()) {
    fr.srcRole = t(UNASSIGNED_ROLE);
    fr.el['fr-src'].value = fr.srcRole;
    frScanRole();
    return;
  }
  const role = computeRoles().find(r => r.name.toLowerCase() === name.toLowerCase());
  if (!role) {
    fr.srcRole = ''; fr.matches = [];
    frStatus(t(`「${name}」不是已有角色，源角色要从已有角色里选`));
    return;
  }
  fr.srcRole = role.name;
  fr.el['fr-src'].value = role.name;
  frScanRole();
}

/** 未分配角色 = 中文行没有 [角色] 标签的行数 */
function unassignedCount() {
  return state.kar ? state.kar.rows.filter(r => isUnassignedRole(r)).length : 0;
}

/** 把一行的角色标签去掉（"设为未分配角色"）：中文行去掉行首 [..]、Name 栏清空、speaker 字段清空。
 *  颜色**不动**（颜色不是标签的一部分, 要不要改色是另一件事）。 */
function clearRoleFromRow(row) {
  for (const s of [row.zh, row.en]) {
    if (!s) continue;
    if (s.proto) s.proto.name = '';
    s.speaker = '';
    for (const ev of s.events) {
      state.assDoc.setEventName(ev, '');
      if (s === row.zh) {
        const r = stripSpeakerTag(ev.text || '');
        if (r.removed) state.assDoc.setEventText(ev, r.text);
      }
    }
  }
  if (row.zh) row.zh.text = assPlainText(row.zh.events[0].text, true);
  row.speaker = '';
}

function frReplaceRole(all) {
  const dst = fr.el['fr-dst'].value.trim();
  if (!fr.srcRole) { toast('先确认一个源角色（输入后回车，或点 ▼ 选择）'); return; }
  if (!dst) { toast('先填写目标角色'); return; }
  if (!fr.matches.length) frScanRole();
  if (!fr.matches.length) { toast(`「${fr.srcRole}」没有台词`); return; }
  if (!all && fr.cur < 0) fr.cur = 0;
  const prevCur = fr.cur;
  // 目标是虚拟角色「未分配角色」→ 去掉角色标签（而不是写一个叫"未分配角色"的标签）
  const toUnassigned = dst.toLowerCase() === t(UNASSIGNED_ROLE).toLowerCase();
  const targets = all ? fr.matches.map(m => m.row) : [fr.matches[prevCur].row];
  let n = 0;
  for (const row of targets) { if (toUnassigned) clearRoleFromRow(row); else applyRoleToRow(row, dst); n++; }
  frCommit();
  const srcGone = !computeRoles().some(r => r.name.toLowerCase() === fr.srcRole.toLowerCase());
  const dstLabel = toUnassigned ? t(UNASSIGNED_ROLE) : dst;
  if (all) {
    frStatus(t(`已把「${fr.srcRole}」的 ${n} 行替换为「${dstLabel}」`), true);
    toast(t(`已把「${fr.srcRole}」的 ${n} 行替换为「${dstLabel}」`));
    fr.srcRole = ''; fr.matches = []; fr.cur = -1;
    if (srcGone) fr.el['fr-src'].value = '';
  } else {
    frScanRole();
    if (fr.matches.length) {
      fr.cur = Math.max(-1, Math.min(prevCur - 1, fr.matches.length - 1));
      frStatus(fr.cur >= 0
        ? t(`已将 1 行替换为「${dstLabel}」（当前第 ${fr.cur + 1}/${fr.matches.length} 条）`)
        : t(`已将 1 行替换为「${dstLabel}」（剩余 ${fr.matches.length} 行）`), true);
    }
    toast(t(`已将 1 行替换为「${dstLabel}」`));
  }
}
frInit();
panel.onFindReplace = frOpen;

/** 自动对齐跨度时跳过互相重叠的行。 */
function computeOverlapRows() {
  const rows = state.kar.rows;
  const set = new Set();
  const order = rows.map((r, i) => i)
    .sort((a, b) => rows[a].start - rows[b].start || rows[a].end - rows[b].end);
  let curI = -1, curEnd = -Infinity;
  for (const i of order) {
    const r = rows[i];
    if (curI !== -1 && r.start < curEnd - 1e-3) { set.add(r); set.add(rows[curI]); }
    if (curI === -1 || r.end > curEnd) { curI = i; curEnd = r.end; }
  }
  return set;
}

/** 拖动英文逐词的开始标记: 该词的起点 + 前一个词的结束一起移动(两词共享边界)。
 *  严格夹取——不越过前后词、不超出字幕块范围; **按住 Shift 也不放宽**。
 *  结果写回 ASS 的逐词切片(视频区高亮与导出都跟着变)。 */
let wordPreviewFrame = 0;
let wordPreviewTrackRow = null;
function clearWordPreview(restore = true) {
  if (wordPreviewFrame) cancelAnimationFrame(wordPreviewFrame);
  wordPreviewFrame = 0;
  if (restore && wordPreviewTrackRow && state.format === 'ass' && state.assDoc) {
    assPlayer.updateNow(state.assDoc.serialize());
    pendingPlaybackRows.clear();
  }
  wordPreviewTrackRow = null;
}
timeline.onBeforeWordDrag = (row, cue) => {
  // document 的 pointerdown 处理发生在画布命中之后，必须在此同步提交而非等待失焦。
  if (panel.editItem) panel.commitEdit({ switching: true });
  if (row && row.en && cue) cue.words = row.en.words; // 词数变化时旧 cue 数组已失效
};

timeline.onWordRetime = (row, idx, t, done, edge, hiLimit, loLimit) => {
  if (!moveAssWordBoundary(state.assDoc, row, idx, t, edge, video?.duration || Infinity, hiLimit, loLimit)) return;
  const en = row.en;
  if (done) {
    const hadTransient = !!wordPreviewTrackRow;
    clearWordPreview(false);
    /* 逐词把柄拖动也记一次；批量重校对/重分句/术语表不是逐次拖动，不能在这里记。 */
    logOp('adjust', `第 ${row.no || '?'} 条`);
    // mouseup / pointercancel 一律做最终单句重建，即使上一帧尚未送到渲染器。
    rebuildAssWordEvents(state.assDoc, en);
    if (editRowVisible(row) || hadTransient) {
      assPlayer.updateNow(state.assDoc.serialize());
      pendingPlaybackRows.clear();
    } else pendingPlaybackRows.add(row);
    rebuildItemsAndLanes(true, true);
  } else if (!wordPreviewFrame && editRowVisible(row)) {
    const doc = state.assDoc;
    wordPreviewFrame = requestAnimationFrame(() => {
      wordPreviewFrame = 0;
      if (state.format === 'ass' && state.assDoc === doc && row.en && editRowVisible(row)) {
        wordPreviewTrackRow = row;
        // 词级边界拖动也走增量防抖刷新。整块边界使用同一策略；此前这里
        // 每个 pointermove 都 updateNow() 重建 libass 轨道，UWP 下尤其容易
        // 把主线程和 worker 调度压满，表现为“只改首/末词时”拖拽发涩。
        // 松手分支仍会 updateNow()，所以最终位置不会延迟或丢失。
        assPlayer.update(doc.previewEvents(row.en, buildWordSpecs(row.en)));
        pendingPlaybackRows.clear();
      }
    });
  }
};

const opRetimeOrigins = new WeakMap();
timeline.onRetime = (row, s, e, done) => {
  if (state.editorMode === 'overlay') {
    if (row?.ovKind === 'scene') window.__sfScenes?.retimeByIndex(row.index, s, e, done);
    else if (row?.ovKind === 'overlay') screenOverlayUI?.retimeById(row.id, s, e, done);
    return;
  }
  const item = state.itemByRef.get(row);
  if (!item) return;
  if (!opRetimeOrigins.has(row)) opRetimeOrigins.set(row, { start: item.start, end: item.end });
  item.start = s; item.end = e;
  if (state.format === 'srt') {
    editSrtCue(row, s, e);
  } else {
    retimeAssRow(state.assDoc, row, s, e);
    if (row.zh || row.en) assPlayer.update(state.assDoc.serialize());
  }
  if (state.selected === item) panel.select(item, false);
  if (!done) return;
  /* 拖动字幕块调整起止时间也进操作日志；只记被调整的句子。 */
  const origin = opRetimeOrigins.get(row); opRetimeOrigins.delete(row);
  logOp('adjust', `第 ${item.no || row.no || '?'} 条`, '', '',
    { version: 1, global: false, ranges: [origin, { start: s, end: e }].filter(r => r && r.end > r.start) });

  rebuildItemsAndLanes(true, true);
};

/** 整句样式和逐词样式共用文档命令，UI 仅提供当前字幕文档。 */
function applyAnchorSentence(sent, s, e, text) {
  editAnchorSentence(state.assDoc, sent, s, e, text);
}

function applyWordSentence(sent, s, e, text) {
  if (sent && (!sent.words || !sent.words.length) && sent.style === state.kar?.wordStyle) {
    applyActiveWordStyle(sent, state);
  }
  editWordSentence(state.assDoc, state.kar?.wordStyle, sent, s, e, text);
}

/** 应用一行(中英双行)编辑: 中文整句 + 英文逐词句同步更新, 视频区立即重渲染 */
/** 用户文本 → ASS 安全文本(花括号/反斜杠转义): ASS 里 {…} 是覆盖标签, 不转义会被吃掉 */
const escAss = (s) => escapeAssUser(String(s == null ? '' : s).replace(/\\N/g, '\n'));

/** 该行此刻在视频区可见吗(播放头落在它时间范围内) —— 中/英任一有就算(以前只认英文行,
 *  于是中文单行块编辑时拿不到实时预览)。 */
function editRowVisible(row) {
  if (!row || state.format !== 'ass') return false;
  const sent = row.en || row.zh;
  return !!sent && video.currentTime >= sent.start && video.currentTime < sent.end;
}

/** 中文整句行的预览文本: 与 applyAnchorSentence **落盘时的构造完全一致**
 *  (补回被编辑框隐藏的 [角色] 标签 → 继承行首 {\c..&} 色标 → 换行转 \N),
 *  这样"预览看到的"和"提交后的"必然一致 —— 两者共用 karaoke.js 的 buildAnchorText。 */
function zhPreviewText(sent, text, tag) {
  const ev = sent && sent.events && sent.events[0];
  return buildAnchorText(ev ? ev.text : '', String(tag || '') + String(text == null ? '' : text));
}

/** 撤掉临时预览轨, 把真实字幕重新送进渲染器 */
function restoreRealTrack() {
  if (state.format !== 'ass' || !state.assDoc) return;
  assPlayer.updateNow(state.assDoc.serialize());
  pendingPlaybackRows.clear();
}

function clearEditPreview(restore = true) {
  if (editPreview) clearTimeout(editPreview.timer);
  editPreview = null;
  if (previewFrame) cancelAnimationFrame(previewFrame);
  previewFrame = 0;
  if (previewTrack && restore) restoreRealTrack();
  previewTrack = null;
}

function renderEditPreview() {
  previewFrame = 0;
  const draft = editPreview;
  if (!draft || draft.doc !== state.assDoc || !editRowVisible(draft.row)) {
    if (previewTrack) {
      previewTrack = null;
      if (state.format === 'ass' && state.assDoc) {
        assPlayer.updateNow(state.assDoc.serialize());
        pendingPlaybackRows.clear();
      }
    }
    return;
  }
  /* 中英两行**一起**预览 —— 不能"编辑哪行只预览哪行",
   * 否则按 Tab 切到另一行时前一行的草稿会在画面上消失(上游 2.1.13 的改进)。
   * 草稿结构 editPreview = { row, doc, version, timer, zh, en, specs, specsText, builtVersion }:
   *   zh = { text, tag }  中文行草稿(tag = 编辑框里被隐藏的 [角色] 标签，预览时要补回)
   *   en = { text }       英文行草稿
   * 兼容旧字段 draft.text / draft.specs（只有英文时）。 */
  const entries = [];
  const draftEnText = draft.en ? draft.en.text : draft.text;
  const wordsReady = draft.specs && draft.builtVersion === draft.version
    && (!draft.en || draft.specsText === draft.en.text);
  if (draft.row.zh && draft.zh) {
    entries.push({ sentence: draft.row.zh, text: zhPreviewText(draft.row.zh, draft.zh.text, draft.zh.tag) });
  }
  if (draft.row.en && draftEnText != null) {
    entries.push(wordsReady
      ? { sentence: draft.row.en, specs: draft.specs }
      : { sentence: draft.row.en, text: escAss(draftEnText) });
  }
  if (!entries.length) {
    if (previewTrack) { previewTrack = null; restoreRealTrack(); }
    return;
  }
  const mode = (draft.zh && draft.row.zh ? 'zh' : '')
    + (draft.row.en && draftEnText != null ? (wordsReady ? '+words' : '+plain') : '');
  if (previewTrack && previewTrack.row === draft.row && previewTrack.version === draft.version
      && previewTrack.mode === mode) return;
  const track = draft.doc.previewMulti(entries);
  // 唯一的可见版本；逐帧合并输入，永不把临时事件写回 AssDoc。
  if (draft === editPreview && draft.doc === state.assDoc && editRowVisible(draft.row)) {
    previewTrack = { row: draft.row, version: draft.version, mode };
    assPlayer.updateNow(track);
    pendingPlaybackRows.clear();
  }
}

function queueEditPreview() {
  if (!previewFrame) previewFrame = requestAnimationFrame(renderEditPreview);
}

function settleEditPreview(draft) {
  if (!draft || draft !== editPreview || draft.doc !== state.assDoc) return;
  const en = draft.row.en;
  if (!draft.en || !en) return;      // 没改英文行 → 不需要词级切片
  // 只计算这句的临时词时间与事件；提交之前不修改正文、时间或原始 ASS。
  if (state.kar && state.kar.wordStyle && en.style === state.kar.wordStyle) {
    const text = normalizeRoleGap(draft.en.text);
    const words = recalcWords(en, text, en.start, en.end);
    draft.specs = buildWordSpecs({ ...en, text, words });
    draft.specsText = draft.en.text;      // 这份切片对应的英文文本(文本没变就一直有效)
  } else { draft.specs = null; draft.specsText = null; }
  // 记下"这份切片是按哪个版本算的" —— renderEditPreview 靠它判断能否走词级预览
  draft.builtVersion = draft.version;
  if (draft === editPreview && editRowVisible(draft.row)) queueEditPreview();
}

/** 行内编辑打开时，以当前模型为准重取中英两行正文。
 *  卡片上的 l1/l2 是列表构建时的快照；重叠句的配对、逐词预览或自动保存可能让快照过期。
 *  编辑框若拿旧快照开局，下一次拖动字幕块时会被全局 commitEdit 写回旧文本。 */
panel.readEditText = (item) => {
  const row = item && item.ref;
  if (state.format !== 'ass' || !row) return null;
  const zhS = row.zh, enS = row.en;
  const textOf = (sent) => {
    if (!sent) return '';
    if (sent.words && sent.words.length) return sent.text || '';
    const ev = sent.events && sent.events[0];
    return ev ? assPlainText(ev.text, true) : '';
  };
  return { l1: textOf(zhS), l2: textOf(enS) };
};

/** 英文行行内草稿变化 → 临时预览(与中文行共用同一份 editPreview) */
panel.onEnglishInput = (item, text) => {
  if (state.format !== 'ass' || !state.assDoc || !item || !item.ref.en) return;
  const row = item.ref;
  if (editPreview && editPreview.row !== row) clearEditPreview();
  const normalized = String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const draft = editPreview || { row, doc: state.assDoc, version: 0, timer: 0, specs: null, specsText: null, zh: null, en: null };
  if (draft.en && draft.en.text === normalized) return;
  draft.en = { text: normalized };
  draft.version++;
  draft.specs = null; draft.specsText = null;
  clearTimeout(draft.timer);
  editPreview = draft;
  if (editRowVisible(row)) queueEditPreview();
  else if (previewTrack) queueEditPreview(); // 播放头离开原句时撤销临时轨
  draft.timer = setTimeout(() => settleEditPreview(draft), EDIT_SETTLE_MS);
};

/** 中文行行内草稿变化 → 临时预览(以前中文要等退出编辑框才更新)。
 *  tag = 编辑框里被隐藏的 [角色] 标签, 预览时要补回, 否则角色名会在预览里消失。 */
panel.onChineseInput = (item, text, tag) => {
  if (state.format !== 'ass' || !state.assDoc || !item || !item.ref.zh) return;
  const row = item.ref;
  if (editPreview && editPreview.row !== row) clearEditPreview();
  const normalized = String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const draft = editPreview || { row, doc: state.assDoc, version: 0, timer: 0, specs: null, specsText: null, zh: null, en: null };
  if (draft.zh && draft.zh.text === normalized && draft.zh.tag === (tag || '')) return;
  draft.zh = { text: normalized, tag: tag || '' };
  draft.version++;
  clearTimeout(draft.timer);
  editPreview = draft;
  if (editRowVisible(row)) queueEditPreview();
  else if (previewTrack) queueEditPreview(); // 播放头离开原句时撤销临时轨
  draft.timer = setTimeout(() => settleEditPreview(draft), EDIT_SETTLE_MS);
};
panel.onEditCancel = () => clearEditPreview();
panel.onEditFinish = () => clearEditPreview();

function applyAssRow(item, s, e, text) {
  const row = item.ref;
  /* 翻译不可用时「重新识别」只回英文：这一行只有 row.en、没有中文整句。
   * 用户在中文行补写并回车时，editAssRow 只在 row.zh 已存在时落盘，中文会被静默丢弃
   * （截图里回车后仍只有英文）。先用稿件的中文样式补一条空整句事件，再走既有写回路径，
   * 这样文本、角色标签、颜色与导出都跟正常双语行同一套口径。 */
  if (!row.zh && state.format === 'ass' && state.kar && state.assDoc) {
    const zhText = String(text || '').replace(/\r\n?/g, '\n').split('\n')[0].trim();
    if (zhText) {
      const zhStyle = (state.kar.sentences.find(x => x.style !== state.kar.wordStyle) || {}).style
        || findStyleForLang(state.assDoc, 'zh') || '';
      if (zhStyle) {
        const zh = appendSentence(zhStyle, s, e, '');
        if (zh) {
          row.zh = zh;
          row.color = row.color || zh.color || null;
          row.speaker = row.speaker || zh.speaker || '';
        }
      }
    }
  }
  const { zhChanged, enChanged, timeChanged, oldZh, oldEn, oldStart, oldEnd, zhText, enText } =
    editAssRow(state.assDoc, state.kar?.wordStyle, row, s, e, text);
  /* 操作日志：**编辑字幕文本**这一路以前完全没记（`logOp` 只在切分/合并/重排/重识别里调），
   * 而"我改了哪句、改成什么"恰恰是用户最想看的那一栏。
   * 只记真的变了的，并把「改前 → 改后」写进去（why 里带时间是否也动了）。 */
  if (zhChanged || enChanged || timeChanged) {
    const clip = (t) => String(t || '').replace(/\s+/g, ' ').slice(0, 60);
    const parts = [];
    if (zhChanged) parts.push(`中文「${clip(oldZh)}」→「${clip(zhText)}」`);
    if (enChanged) parts.push(`英文「${clip(oldEn)}」→「${clip(enText)}」`);
    logOp('edit',
      `第 ${row.no || '?'} 条 ${fmtTime(s)}~${fmtTime(e)}`,
      parts.length ? parts.join('；') : '只改了时间',
      timeChanged ? `时间 ${fmtTime(oldStart)}~${fmtTime(oldEnd)} → ${fmtTime(s)}~${fmtTime(e)}`
        : '在字幕列表里直接改的文本');
  }
  const hadTransient = !!previewTrack;
  clearEditPreview(false);
  if (editRowVisible(row) || hadTransient) {
    // 正在显示该句，或必须清掉残留的临时轨：立即切回真实逐词事件。
    assPlayer.updateNow(state.assDoc.serialize());
    pendingPlaybackRows.clear();
  } else {
    // 修改非播放句只更新 ASS 数据；播到该句时再把最新整轨送到 libass。
    pendingPlaybackRows.add(row);
  }
  return timeChanged;
}

panel.onApply = ({ item: editItem, start, end, dur, text, switching = false }) => {
  // 以"正在编辑的那一条"为准(编辑期间选中项可能已被点走), 回退到当前选中项
  const item = editItem || state.selected;
  if (!item) return;
  let s = parseTime(start);
  const eForm = parseTime(end);
  const d = parseFloat(dur);
  if (isNaN(s)) { toast('开始时间格式无效'); return; }
  // 结束时间以输入框为准; 若用户改了"时长"(与 end-start 不一致)则以时长为准
  let e = eForm;
  if (!isNaN(d) && !isNaN(eForm) && Math.abs(d - (eForm - s)) > 1e-3) e = s + d;
  if (isNaN(e) && !isNaN(d)) e = s + d;
  if (isNaN(e)) { toast('结束时间格式无效'); return; }
  if (e <= s) { toast('结束时间必须大于开始时间'); e = s + 0.05; }

  if (item.kind === 'srt') {
    const cue = item.ref;
    const oldStart = cue.start, oldEnd = cue.end, oldText = cue.lines.join('\n');
    editSrtCue(cue, s, e, text);
    if (oldStart !== s || oldEnd !== e || oldText !== cue.lines.join('\n')) logOp('edit', `第 ${item.no} 条`, '编辑 SRT 字幕', '',
      { version: 1, global: false, ranges: [{ start: oldStart, end: oldEnd }, { start: s, end: e }] });
    state.srtCues.sort((a, b) => a.start - b.start || a.end - b.end);
    state.srtCues.forEach((c, i) => c.id = i + 1);
    overlay.setCues(state.srtCues);
  } else {
    const timeChanged = applyAssRow(item, s, e, text);
    if (switching && timeChanged) refreshOverlapStyle();
  }
  state.newRows.delete(item.ref);     // 有内容了 → 不再是"待输入的新字幕"
  if (!switching) {
    rebuildItemsAndLanes(true, true);
    toast('已应用 #' + item.no);
  } else {
    const [zh, ...en] = text.split('\n');
    item.l1 = zh || '';
    item.l2 = en.join(' ');
    item.textRaw = text;
    if (state.project) Projects.scheduleSave();
  }
};

/* ═══════════ 视频区整行字幕编辑（双击或右键） ═
 * 交互与"画面几何怎么估"见 videoedit.js 头部注释；这里只负责**给数据**和**落盘**。
 * 落盘仍然只有两条老路：中文整句行改事件原文（最小替换）/ 英文逐词行重建切片 ——
 * 不新增第三套写盘逻辑，导出内容与左侧列表编辑完全等价。 */
let cueEditOpen = false;

/** 画面矩形（去掉黑边），与 SrtOverlay.fitToVideo 同一套算法；坐标相对 #video-stage */
function pictureRect() {
  const vw = video.videoWidth, vh = video.videoHeight;
  const vr2 = video.getBoundingClientRect();
  const w = vr2.width, h = vr2.height;
  if (!vw || !vh || !w || !h) return null;
  const vr = vw / vh, er = w / h;
  let rw = w, rh = h;
  if (er > vr) rw = h * vr; else rh = w / vr;
  // video 在 stage 里通常压在 (0,0)，但不写死：拿真实偏移补齐，返回值才真的"相对 #video-stage"
  const st = stage.getBoundingClientRect();
  const ox = vr2.left - st.left, oy = vr2.top - st.top;
  return { left: ox + (w - rw) / 2, top: oy + (h - rh) / 2, width: rw, height: rh };
}

/** libass 的字幕画布（只有字幕、背景透明）→ videoedit.js 直接读它的 alpha 拿**真实墨迹** */
function assCanvasEl() {
  return (assPlayer && assPlayer.instance && assPlayer.instance.canvas) || null;
}

/** 该句此刻的可见纯文本（口径与列表 rebuildItemsAndLanes 一致：逐词行用 sent.text） */
function sentencePlain(sent, side) {
  if (!sent) return '';
  const ev = sent.events && sent.events[0];
  if (side === 'en') return (sent.words && sent.words.length) ? sent.text.replace(/\\[Nn]/g, ' ') : assPlainText(ev ? ev.text : '');
  return assPlainText(ev ? ev.text : '');
}

/** 逐词英文行的"文本"由流水线重建（事件里的 Text 是切片产物，不是源），
 *  所以给它纯文本；整句中文行直接改事件原文，才能保留行内变色标签。 */
function sentenceSource(sent, side) {
  return side === 'en' ? sentencePlain(sent, 'en') : ((sent.events && sent.events[0]) ? sent.events[0].text : '');
}

function cueEditItemOf(sent, side) {
  const plain = sentencePlain(sent, side);
  return {
    kind: 'ass', side, sent, styleName: sent.style,
    plain, raw: sentenceSource(sent, side),
    prefix: plain.slice(0, leadPrefixLen(plain)),
    segs: splitSegments(plain).segs           // 片段区间是相对**纯文本**的下标
  };
}

/** 播放头所在的字幕行（画面上看不见的行不可能被点中，所以只收当前可见的） */
function cueEditItemsAt(t) {
  const out = [];
  if (state.format === 'ass' && state.kar) {
    for (const row of state.kar.rows) {
      if (row.zh && row.zh.start <= t && t < row.zh.end) out.push(cueEditItemOf(row.zh, 'zh'));
      if (row.en && row.en.start <= t && t < row.en.end) out.push(cueEditItemOf(row.en, 'en'));
    }
  } else if (state.format === 'srt') {
    for (const cue of state.srtCues) {
      if (t < cue.start || t >= cue.end) continue;
      cue.lines.forEach((line, i) => {
        const plain = htmlPlainAndMap(line).plain;
        if (!plain.trim()) return;
        out.push({
          kind: 'srt', side: 'srt', cue, lineIdx: i, raw: line, styleName: '',
          plain, prefix: plain.slice(0, leadPrefixLen(plain)),
          segs: splitSegments(plain).segs
        });
      });
    }
  }
  return out;
}

/** 就地编辑落盘后：把最新字幕推给视频区 → 刷新列表 → 记自动保存 */
function afterCueEdit(sent) {
  if (state.format === 'ass' && state.assDoc) {
    clearEditPreview(false);
    assPlayer.updateNow(state.assDoc.serialize());
    pendingPlaybackRows.clear();
  }
  rebuildItemsAndLanes(true, true);
  if (state.project) Projects.scheduleSave();
  void sent;
}

/* 就地编辑的实时预览：把"如果现在按 Enter 会写成什么样"推给播放器/叠加层。
 * 只预览、绝不改文档 —— 草稿全是临时对象（ASS 走 previewMulti 临时轨，SRT 走浅拷贝的 cues），
 * 取消/提交时 endCuePreview 还原。用的是与提交**同一批函数**，预览即所得。 */
let cuePreviewOn = false;

function previewCueEdit(item, seg, text) {
  if (!item) return;
  if (item.kind === 'srt') {
    const cur = item.cue.lines[item.lineIdx];
    const raw = replaceSegmentInRaw(cur, 'srt', seg, text);
    if (raw == null) return;
    const lines = item.cue.lines.slice();
    lines[item.lineIdx] = raw;
    overlay.setCues(state.srtCues.map(c => (c === item.cue ? Object.assign({}, c, { lines }) : c)));
    cuePreviewOn = true;
    return;
  }
  if (state.format !== 'ass' || !state.assDoc) return;
  const ev = item.sent.events && item.sent.events[0];
  if (!ev) return;
  let entry;
  if (item.side === 'zh') {
    const raw = replaceSegmentInRaw(ev.text, 'ass', seg, text);
    if (raw == null) return;
    entry = { sentence: item.sent, text: raw };        // 原文整行替换 → 行内色标照样在画面上
  } else {
    // 逐词行：文本变了就按当前词表重算切片（与 applyWordSentence 同一套，词数不变则时间不变）
    const plain = normalizeRoleGap(item.plain.slice(0, seg.start)
      + escapeAssUser(text).replace(/\\N/g, ' ') + item.plain.slice(seg.end));
    if (state.kar && state.kar.wordStyle && item.sent.style === state.kar.wordStyle) {
      const words = recalcWords(item.sent, plain, item.sent.start, item.sent.end);
      entry = { sentence: item.sent, specs: buildWordSpecs({ ...item.sent, text: plain, words }) };
    } else {
      entry = { sentence: item.sent, text: escAss(plain) };
    }
  }
  assPlayer.updateNow(state.assDoc.previewMulti([entry]));
  pendingPlaybackRows.clear();
  cuePreviewOn = true;
}

function endCuePreview() {
  if (!cuePreviewOn) return;
  cuePreviewOn = false;
  if (state.format === 'srt') { overlay.setCues(state.srtCues); return; }
  if (state.format === 'ass' && state.assDoc) {
    assPlayer.updateNow(state.assDoc.serialize());
    pendingPlaybackRows.clear();
  }
}

/** 只替换被点中的那一段 → 新文本；区间对不上（文档已变）返回 null */
function commitCueSegment(item, seg, text) {
  if (item.kind === 'srt') {
    const raw = replaceSegmentInRaw(item.cue.lines[item.lineIdx], 'srt', seg, text);
    if (raw == null) return false;
    item.cue.lines[item.lineIdx] = raw;
    overlay.setCues(state.srtCues);
    rebuildItemsAndLanes(true, true);
    if (state.project) Projects.scheduleSave();
    return true;
  }
  if (item.side === 'zh') {
    // 中文整句行：最小替换事件原文，行内其它变色标签/换行一律不动
    const ev = item.sent.events[0];
    const raw = replaceSegmentInRaw(ev.text, 'ass', seg, text);
    if (raw == null) return false;
    state.assDoc.setEventText(ev, normalizeRoleGap(raw));
    item.sent.text = assPlainText(ev.text, true);
    afterCueEdit(item.sent);
    return true;
  }
  // 逐词英文行：词数不变 → 逐词时间不变；打了空格拆词 → 按新词数重算词级时间
  const plain = item.plain.slice(0, seg.start) + escapeAssUser(text).replace(/\\N/g, ' ') + item.plain.slice(seg.end);
  applyWordSentence(item.sent, item.sent.start, item.sent.end, plain);
  afterCueEdit(item.sent);
  return true;
}

/** 整行文本弹窗保存：行首只读前缀（[角色] + 颜色前缀）自动补回 */
function commitCueWhole(item, body) {
  const user = item.kind === 'srt' ? String(body || '').replace(/\r\n?/g, '\n').replace(/\n/g, ' ')
    : String(body || '').replace(/\r\n?/g, '\n');
  const full = item.prefix + user;
  if (item.kind === 'srt') {
    const plain = htmlPlainAndMap(item.cue.lines[item.lineIdx]).plain;
    if (plain === full) return false;
    // SRT 行内可能有 <i>/<b>：整行替换会丢标签，所以这里只按纯文本整行改写
    item.cue.lines[item.lineIdx] = full;
    overlay.setCues(state.srtCues);
    rebuildItemsAndLanes(true, true);
    if (state.project) Projects.scheduleSave();
    return true;
  }
  if (item.side === 'zh') {
    const ev = item.sent.events[0];
    // 整行弹窗允许直接写 ASS 内联标签 → 不做转义，沿用原行首颜色标签并把换行转成 \N
    state.assDoc.setEventText(ev, buildAnchorText(ev.text, item.prefix + user));
    item.sent.text = assPlainText(ev.text, true);
    afterCueEdit(item.sent);
    return true;
  }
  applyWordSentence(item.sent, item.sent.start, item.sent.end, normalizeRoleGap(full.replace(/\n/g, ' ')));
  afterCueEdit(item.sent);
  return true;
}

const cueSegBox = document.getElementById('cue-seg-box');
const cueInlineBox = document.getElementById('cue-inline-editor');
const cueInput = document.getElementById('cie-input');
videoEditor = new VideoCueEditor(
  { video, stage, layer: document.getElementById('cue-edit-layer'), segBox: cueSegBox, box: cueInlineBox, input: cueInput },
  {
    pictureRect, itemsAt: cueEditItemsAt,
    assCanvas: assCanvasEl,
    styleOf: (name) => (state.assDoc ? state.assDoc.getStyle(name) : null),
    playResX: () => state.assDoc?.playResX,
    playResY: () => (state.assDoc ? state.assDoc.playResY : 1080),
    commit: commitCueSegment,
    commitWhole: commitCueWhole,
    preview: previewCueEdit,
    endPreview: endCuePreview,
    toast: (msg) => toast(msg),
    onOpenChange: (open) => { cueEditOpen = open; }
  }
);

const cueTextDialog = new CueTextDialog({
  overlay: document.getElementById('cue-text-overlay'),
  title: document.querySelector('#cue-text-overlay .rn-title'),
  preview: document.getElementById('ctd-preview'),
  hint: document.getElementById('ctd-hint'),
  input: document.getElementById('ctd-input'),
  cancelBtn: document.getElementById('ctd-cancel'),
  okBtn: document.getElementById('ctd-ok')
}, { commitWhole: commitCueWhole, toast: (msg) => toast(msg) });
videoEditor.dialog = cueTextDialog;            // 片段框内 Ctrl+Enter 升级为整行编辑
/* 诊断用(与 __timeline/__panel 一致): 供探针读取编辑状态 */
window.__videoEditor = videoEditor;
window.__cueTextDialog = cueTextDialog;

/* 双击字幕打开整行弹窗。底部原生控制条保留自己的鼠标事件。 */
video.addEventListener('dblclick', (e) => {
  if (!video.currentSrc || !state.format) return;
  videoEditor.dblClickAt(e.clientX, e.clientY);
}, true);

/* 视频区右键某条字幕 = 整行文本弹窗；空白处保留浏览器原生菜单。 */
function openCueTextAt(clientX, clientY) {
  if (videoEditor.isOpen || !video.currentSrc || !state.format) return false;
  const st = stage.getBoundingClientRect();
  const hit = videoEditor.hitTestAt(clientX - st.left, clientY - st.top);
  if (!hit) return false;
  cueTextDialog.show(hit.item);
  return true;
}
video.addEventListener('contextmenu', (e) => {
  if (openCueTextAt(e.clientX, e.clientY)) e.preventDefault();
});

panel.onDeleteCard = (item) => deleteItem(item);   // 字幕列表右键删除(与时间轴右键同一套逻辑)
panel.onTabChange = (name) => {
  pruneUnusedRoles(name === 'roles' || panel.dualSidebar);
  if (name === 'logs' && window.__onLogsTabShown) window.__onLogsTabShown();
};

/* ═══════════ 修复字幕(右键菜单) ═══════════ */
/* ─────────── 中英起止对齐 ───────────
 * 云端识别(必剪/剪映)常给出"首词起点晚于句首"或"整段英文只覆盖一小截"的结果：
 *   中文行 0.00–2.88 / 英文逐词 0.04–2.88（首词晚 40ms）
 *   中文行 0.00–2.88 / 英文逐词 0.04–0.32（整段只覆盖一小段）
 * 在 ASS 里这就是"中英时间不一致"的坏行，时间轴上也切不出整块。
 * 这里把英文逐词的时间**按比例映射到中文行的 [start, end]** —— 只改时间，不动文本与高亮标签。
 */
const SPAN_TOL = 0.005;      // ASS 只写到厘秒，同源写入的两条不该有更大差异

/** 读一行的中英跨度信息（不改任何东西）；没有中英双行/退化数据返回 null */
function enSpanInfo(row) {
  const zh = row && row.zh, en = row && row.en;
  if (!zh || !en || !en.words || !en.words.length) return null;
  if (!(zh.end > zh.start)) return null;
  let es = Infinity, ee = -Infinity;
  for (const w of en.words) { if (w.s < es) es = w.s; if (w.e > ee) ee = w.e; }
  if (!isFinite(es) || !isFinite(ee)) return null;
  // 显式的句首/句尾空档也是有效字幕时间：颜色形态有无高亮 filler，k 形态由整行事件承载。
  // 词尾独立调整后重载，不能再把有完整事件覆盖的停顿误当成中英错位并拉伸词时间。
  const events = en.events || [];
  const covered = events.length > 0
    && Math.abs(Math.min(...events.map(e => e.start)) - zh.start) <= SPAN_TOL
    && Math.abs(Math.max(...events.map(e => e.end)) - zh.end) <= SPAN_TOL;
  return {
    zh, en, zs: zh.start, ze: zh.end, es, ee,
    mismatch: !covered && (Math.abs(es - zh.start) > SPAN_TOL || Math.abs(ee - zh.end) > SPAN_TOL),
  };
}

/** 该行中英起止是否不一致（坏行判定与修复检测共用一处算法） */
function enSpanMismatch(row) { const i = enSpanInfo(row); return !!(i && i.mismatch); }

/** 把英文逐词的时间对齐到中文行的 [start, end]（按比例，保留词间相对关系）。
 *  返回 true 表示确实改过。**只动时间**：文本、高亮标签、样式一律不碰。 */
function alignEnSpanToZh(row) {
  const info = enSpanInfo(row);
  if (!info || !info.mismatch) return false;
  const { en, zs, ze, es, ee } = info;
  const n = en.words.length;
  const span = ee - es;
  if (span <= WORD_MIN_GAP * n) {
    // 退化成一根线（几乎所有词都挤在一点上）→ 按字母数把中文行时长铺开
    const allocated = allocateWordTimes(en.words.map(w => w.w), zs, ze);
    en.words.forEach((w, i) => { w.s = allocated[i].s; w.e = allocated[i].e; });
  } else {
    // 按比例映射：首词晚 40ms 这种，前段微调、后段几乎不动
    const k = (ze - zs) / span;
    for (const w of en.words) {
      w.s = +(zs + (w.s - es) * k).toFixed(3);
      w.e = +(zs + (w.e - es) * k).toFixed(3);
    }
  }
  // 保底：首词贴句首、末词收句尾，且词与词之间不出现零宽/逆序
  en.words[0].s = zs;
  for (let i = 0; i < n; i++) {
    const w = en.words[i];
    if (i) w.s = Math.max(w.s, en.words[i - 1].e);
    if (w.e - w.s < WORD_MIN_GAP) w.e = +(w.s + WORD_MIN_GAP).toFixed(3);
  }
  en.words[n - 1].e = ze;
  en.start = zs;
  en.end = ze;
  if (en.karStyle === 'k') {
    // k 卡拉OK行是**单事件**整行（events.length === 1 ≠ 词数 n）→ 走不了下面"逐条切片改时间"，
    // 必须按新词时间**重建**整行，否则文件里的 \k 时间还是旧的、模型却说已对齐（重载又报坏行）。
    en.events = state.assDoc.replaceEvents(en.events, buildWordSpecs(en));
  } else if (en.events && en.events.length === n) {
    for (let i = 0; i < n; i++) state.assDoc.setEventTime(en.events[i], en.words[i].s, en.words[i].e);
  }
  en.overlap = enSlicesOverlap(en);
  return true;
}

/** 载入时规范"角色名标签 ↔ 正文"的间距（用户要求：'[wato] 我'，不许连着也不许两个空格）。
 *  做法：**每一条事件的明文都过一遍**（纯文本操作，不动时间、不动词表）；
 *  整句行（中文锚点）额外同步模型明文 —— 列表/时间轴/坏行检查看的是 `sent.text`。
 *  为什么逐词行不重建：加一个空格会改变词数 → 触发词级时间重排，反而把用户的逐词时间抹掉。 */
function normalizeAllRoleGaps() {
  if (state.format !== 'ass' || !state.kar || !state.kar.sentences) return 0;
  let n = 0;
  for (const sent of state.kar.sentences) {
    let ch = false;
    for (const ev of (sent.events || [])) {
      const fixed = normalizeRoleGap(ev.text);
      if (fixed !== ev.text) { state.assDoc.setEventText(ev, fixed); ch = true; }
    }
    if (!(sent.words && sent.words.length)) {
      const fixedTxt = normalizeRoleGap(sent.text || '');
      if (fixedTxt !== sent.text) { sent.text = fixedTxt; ch = true; }
    }
    if (ch) n++;
  }
  return n;
}

/** 载入时自动对齐（用户要求：以后遇到这种字幕直接自动修复）。返回修好的行数。
 *
 *  **只对"除起止不一致外没别的毛病"的双行动手**（用户明确要求：别误触重叠行与单语行）：
 *   · 与其它字幕重叠的行 → 一律跳过（这类行的逐词本来就不碰，避免两句话高亮糊在一起）；
 *   · 单语行（只有中文或只有英文）/ 没有中文锚点 → 跳过（没有对齐基准，也没必要改）；
 *   · 英文切片自己就重叠、词数与文本不符、英文行混进角色名 → 跳过（这些需要用户确认句子，
 *     交给右键「🛠 修复字幕」按需处理）。
 *  另：双行的块时间取自中文锚点（见 karaoke.js makeRow），所以这里只挪英文词的时间，
 *  **不会改变任何行的重叠关系**。 */
function autoAlignEnSpans() {
  if (state.format !== 'ass' || !state.kar || !state.kar.rows) return 0;
  const overlap = computeOverlapRows();
  let n = 0;
  for (const row of state.kar.rows) {
    if (overlap.has(row)) continue;
    const en = row.en;
    if (!row.zh || !en || !en.words || !en.words.length) continue;
    if (enSlicesOverlap(en)) continue;
    const clean = (en.text || '').replace(/^\s*\[[^\]]+\]\s*/, '').trim();
    // k 行用文件侧的 \k 段数比对（见 detectRowProblems 同款说明）——否则外来 k 文件永远不进对齐。
    const toks = en.karStyle === 'k' ? kLineTokens(en) : splitEnglishWords(clean).length;
    if (toks && en.words.length !== toks) continue;
    if (/\[[^\]]+\]/.test(en.text || '')) continue;
    if (alignEnSpanToZh(row)) n++;
  }
  return n;
}

/** 只有能与角色元数据核对的英文行首标签才可移除，方括号正文和高亮色不参与判定。 */
function englishRolePrefix(row) {
  const text = row?.en?.text || '';
  const match = /^\s*\[([^\]\r\n]+)\]\s*/.exec(text);
  if (!match || match[0].length === text.length) return '';
  const label = match[1].trim().toLowerCase();
  const names = [row.en.proto?.name, row.zh?.proto?.name, speakerTextTagOf(row.zh)];
  return label && names.some(name => name?.trim().toLowerCase() === label) ? match[0] : '';
}

/**
 * 检测一行字幕有哪些问题(供右键「修复字幕」).
 * 返回 { issues, needConfirm, prefill }：
 *   issues 子集 { karaokeMissing(自动加逐词), roleName(待移除的角色前缀),
 *                 wordsMismatch(逐词与文本不一致), enOverlap(英文行重复/交叠) }
 *   needConfirm=true 表示 wordsMismatch/enOverlap —— 必须让用户确认这句话到底是什么再修。
 */
function detectRowProblems(row) {
  const issues = {};
  const en = row.en;
  let needConfirm = false, prefill = '';
  // ① 没有逐词效果
  if (en && (!en.words || !en.words.length)) {
    issues.karaokeMissing = true;
  }
  const rolePrefix = englishRolePrefix(row);
  if (rolePrefix) issues.roleName = rolePrefix;

  // ③ 英文行逐词与文本不一致(缺词/多余) 或 英文行内部切片交叠(重复字幕) —— 都是英文行脏了,
  //    需要用户确认这句话到底是什么(用户明确要求), 才能重建出正确的逐词。
  if (en && en.words && en.words.length) {
    const clean = (en.text || '').slice(rolePrefix.length).trim();
    // k 卡拉OK行的分词由文件自身的 \k 段序列决定（一段一音节），与本应用"按 , . ? ! 再切一刀"
    // 的 splitEnglishWords 口径本就不同 —— 拿后者去判会一打开外来 k 文件就整轨误报"英文缺词"。
    // 对 k 行改比"内存模型 ⟷ 落盘段数": 两者不一致才是真漂移。
    const toks = en.karStyle === 'k' ? kLineTokens(en) : splitEnglishWords(clean).length;
    // 旧文件可能把角色前缀也做成了逐词。只要正文与带前缀两种计数之一吻合，先按角色问题修复。
    const includesRole = rolePrefix && en.karStyle !== 'k' && splitEnglishWords(en.text).length === en.words.length;
    if (toks && en.words.length !== toks && !includesRole) {
      issues.wordsMismatch = { text: clean, have: en.words.length, need: toks };
    }
    if (enSlicesOverlap(en)) issues.enOverlap = true;
    if (issues.wordsMismatch || issues.enOverlap) {
      needConfirm = true;
      prefill = (issues.wordsMismatch && issues.wordsMismatch.text) || clean || en.words.map(w => w.w).join(' ');
    }
  }
  // ④ 中英起止不一致：英文逐词句的跨度与中文行不等（云端识别的存量文件常见）。
  //    这一项**不需要**用户确认 —— 只挪时间、不动文本，按比例对齐即可（载入时已自动修过一轮，
  //    这里是给"载入后被手工改坏"的情况留的手动入口）。
  if (en && row.zh && enSpanMismatch(row)) issues.spanMismatch = true;
  return { issues, needConfirm, prefill };
}

/** 用目标文本重建英文逐词行: 并整体替换该句全部切片。
 *  replaceEvents 会**换掉该句所有事件** → 重复/交叠的脏切片一并清除。
 *  clearName=true 时把角色名从 Name 栏也删掉(角色名在英文行时)。 */
function rebuildEnglishFromText(en, text, { clearName, addWords }) {
  if (clearName && en.proto) en.proto.name = '';
  en.text = text;
  /* ⚠ 这里以前写死 `{\c&H00FF00&}`（注释还写着"逐词高亮回绿"）—— 用户报的正是这个：
   *   点「修复字幕」后逐词高亮色变成绿色，**重开稿件才恢复**（重开时会从
   *   SubFabricWordColor 元数据读回配置色并 setWordHighlightColor）。
   *   修复字幕的语义是修坏掉的逐词/文本，**不该顺手改颜色** —— 优先沿用这一行原有的
   *   高亮色，行上没有/非法才退回当前配置色。与"新增字幕 / 重新识别不得写死绿"同一类修复。 */
  en.highlightTag = highlightTagForRebuild(en.highlightTag);
  if (addWords) en.words = recalcWords(en, en.text, en.start, en.end);
  en.events = state.assDoc.replaceEvents(en.events, buildWordSpecs(en));
  en.bad = false;   // 重建后时间一律合法, 清掉分析时可能留下的时间异常标记
  en.overlap = enSlicesOverlap(en);
}

/** 编辑后把行的说话人色/名重新算一遍(防改完行首标签后颜色/筛选没刷新) */
function refinalizeRow(row) {
  if (row.zh) { row.zh.color = speakerColorOf(row.zh); row.zh.speaker = speakerTagOf(row.zh); }
  if (row.en) { row.en.color = speakerColorOf(row.en); row.en.speaker = speakerTagOf(row.en); }
  row.color = (row.zh && row.zh.color) || (row.en && row.en.color) || null;
  row.speaker = (row.zh && row.zh.speaker) || (row.en && row.en.speaker) || '';
}

/** 应用修复: 按检测结果修复该行(不一致/重叠项用用户确认的句子) */
function fixRow(row, issues, confirmedText) {
  const en = row.en;
  if (!en) { toast('该行没有英文逐词行，无法修复'); return; }
  const done = [];
  const mismatch = issues.wordsMismatch || issues.enOverlap;
  if (issues.roleName || mismatch || issues.karaokeMissing) {
    const text = en.text || assPlainText(en.events[0]?.text);
    const target = mismatch
      ? (confirmedText ?? issues.wordsMismatch?.text ?? text).trim()
      : text.slice((issues.roleName || '').length).trim();
    if (target) {
      rebuildEnglishFromText(en, target, { clearName: !!issues.roleName, addWords: true });
      if (issues.roleName) done.push('已移除英文行的角色标签');
      if (mismatch) done.push('已按确认句子重建逐词');
      if (issues.karaokeMissing) done.push('已自动添加逐词效果');
    }
  }
  if (issues.spanMismatch) {
    if (alignEnSpanToZh(row)) done.push('已把英文逐词起止对齐到中文行');
  }
  if (!done.length) { toast('没有可修复的问题'); return; }
  refinalizeRow(row);
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  toast('修复完成：' + done.join('；'));
}

/** 右键「修复字幕」入口: 检测 → 弹窗 → 修复 */
function openFixForRow(ref) {
  if (state.format !== 'ass' || !state.kar) { toast('修复字幕仅支持 ASS 特效字幕'); return; }
  const row = ref;   // ASS 下 ref 即 karaoke row
  if (!row) { toast('没有找到这条字幕'); return; }
  const { issues, needConfirm, prefill } = detectRowProblems(row);
  if (!Object.keys(issues).length) { toast('这条字幕没有问题'); return; }
  panel.showFix(row.no, issues, needConfirm, prefill, (confirmedText) => fixRow(row, issues, confirmedText));
}

timeline.onFix = (ref) => openFixForRow(ref);         // 时间轴块右键「修复字幕」
panel.onFixCard = (item) => openFixForRow(item.ref); // 字幕卡片右键「修复字幕」

/* ═══════════ 整轨形态切换: 颜色高亮 ↔ \k 卡拉OK(右键菜单) ═══════════
 * 同一份 words[] 模型换条序列化通道而已 —— 词级时间、文本、中英配对一律不动,
 * 用户对两种模式的操作完全一致(设计稿 §7"几乎无感")。 */

/** 重叠行固定累计，不参与整轨默认样式的判断。 */
function currentKaraokeStyle(doc = state.assDoc, kar = state.kar, targets = state.assStyleTargets) {
  const meta = doc && doc.getScriptInfoComment(K_STYLE_META);
  if (meta === 'color' || meta === 'k') return meta;
  const en = (targets?.en || kar?.wordStyle)?.toLowerCase();
  const track = (kar?.sentences || []).filter(s => String(s.style).toLowerCase() === en);
  const overlap = overlappingSentences(track);
  return track.some(s => !overlap.has(s) && s.karStyle === 'k') ? 'k' : 'color';
}
function currentKaraokeMode(doc = state.assDoc, kar = state.kar, targets = state.assStyleTargets) {
  if (currentKaraokeStyle(doc, kar, targets) !== 'k') return 'color';
  const en = (targets?.en || kar?.wordStyle)?.toLowerCase();
  const track = (kar?.sentences || []).filter(s => String(s.style).toLowerCase() === en);
  const overlap = overlappingSentences(track);
  const nonOverlapK = track.filter(s => !overlap.has(s) && s.karStyle === 'k');
  if (nonOverlapK.length) return nonOverlapK.some(s => s.kTag === '\\kf') ? 'kf' : 'k';
  return kSweepDefault() ? 'kf' : 'k';
}
function applyActiveWordStyle(sent, draft = state) {
  if (!sent) return sent;
  const targets = draft === state ? state.assStyleTargets : null;
  const mode = currentKaraokeMode(draft.assDoc, draft.kar, targets);
  if (mode === 'k' || mode === 'kf') {
    sent.karStyle = 'k';
    sent.kTag = mode === 'kf' ? '\\kf' : '\\k';
    const metaBase = draft.assDoc && draft.assDoc.getScriptInfoComment(ASS_K_BASE_META);
    sent.kBaseHex = (/^#[0-9a-f]{6}$/i.test(metaBase || '') ? metaBase : kBaseDefaultHex()).toLowerCase();
    sent.kHead = sent.kHead || '';
  } else {
    sent.karStyle = 'color';
  }
  return sent;
}
// Snapshot by sentence identity so moving or removing one line also releases its neighbours.
// Never infer the old track mode from a k line that has just left the overlap.
const previousOverlaps = new WeakMap();
function refreshOverlapStyle() {
  if (state.format !== 'ass' || !state.assDoc || !state.kar?.sentences) return;
  const doc = state.assDoc;
  const en = (state.assStyleTargets?.en || state.kar.wordStyle)?.toLowerCase();
  if (!en) return;
  const track = state.kar.sentences.filter(s => s.style.toLowerCase() === en);
  const active = overlappingSentences(track);
  const previous = previousOverlaps.get(doc);
  const mode = doc.getScriptInfoComment(K_STYLE_META);
  let changed = false;
  if (previous?.color && mode !== 'k') {
    for (const s of track) {
      if (!previous.active.has(s) || active.has(s) || s.karStyle !== 'k' || !s.words?.length) continue;
      s.events = doc.replaceEvents(s.events, buildWordSpecs({ ...s, karStyle: 'color' }));
      s.karStyle = 'color';
      changed = true;
    }
  }
  const color = mode === 'color' || (mode !== 'k' && !track.some(s => !active.has(s) && s.karStyle === 'k'));
  previousOverlaps.set(doc, { active, color });
  if (changed) assPlayer.updateNow(doc.serialize());
}

/** 整轨切换英文逐词行的形态（已是目标形态的行原样保留）。写入 SubFabricKaraokeStyle 元数据,
 *  之后"新建行"、"重新识别"与"创建初稿"都跟随它。 */
function convertKaraokeStyle(target) {
  if (state.format !== 'ass' || !state.kar || !state.assDoc) { toast('整轨切换仅支持 ASS 字幕'); return; }
  const isK = target === 'k' || target === 'kf';
  const metaMode = isK ? 'k' : 'color';
  const wantTag = target === 'kf' ? '\\kf' : (target === 'k' ? '\\k' : (kSweepDefault() ? '\\kf' : '\\k'));
  const en = state.assStyleTargets && state.assStyleTargets.en;
  const track = state.kar.sentences.filter(s => String(s.style).toLowerCase() === String(en || '').toLowerCase());
  const all = track.filter(s => s.words?.length);
  const kBase = kBaseDefaultHex();
  if (!all.length) {
    state.assDoc.setScriptInfoComment(K_STYLE_META, metaMode);
    if (isK) {
      state.assDoc.setScriptInfoComment(ASS_K_BASE_META, kBase);
      if (typeof rememberKDefaults === 'function') rememberKDefaults(kBase, wantTag === '\\kf');
    }
    setAssStyleControls();
    if (state.project) Projects.scheduleSave();
    toast(target === 'kf' ? '已设为 \\kf 卡拉OK（逐字扫光）' : target === 'k' ? '已设为 \\k 卡拉OK（逐词）' : '已设为颜色高亮');
    return;
  }
  const overlap = overlappingSentences(track);
  const needsK = s => isK || overlap.has(s);
  const todo = all.filter(s => isK ? (s.karStyle !== 'k' || s.kTag !== wantTag) : (needsK(s) !== (s.karStyle === 'k')));
  for (const s of todo) {
    if (needsK(s)) {
      s.karStyle = 'k';
      s.kTag = isK ? wantTag : '\\kf';
      s.kHead = '';
      // 未唱位统一用「未唱默认色」；角色色只保留在中文行首，不能染到英文底字。
      s.kBaseHex = kBase;
    } else {
      s.karStyle = 'color';      // highlightTag 原样保留 → 颜色形态的高亮 span 沿用同一个色
    }
    s.events = state.assDoc.replaceEvents(s.events, buildWordSpecs(s));
  }
  state.assDoc.setScriptInfoComment(K_STYLE_META, metaMode);
  if (isK) {
    state.assDoc.setScriptInfoComment(ASS_K_BASE_META, kBase);
    if (typeof rememberKDefaults === 'function') rememberKDefaults(kBase, wantTag === '\\kf');
  }
  if (todo.length) {
    clearEditPreview(false);
    assPlayer.updateNow(state.assDoc.serialize());
  }
  rebuildItemsAndLanes(true, true);
  setAssStyleControls();
  if (state.project) Projects.scheduleSave();
  if (!todo.length) toast(target === 'kf' ? '英文行已是 \\kf 卡拉OK（逐字扫光）' : target === 'k' ? '英文行已是 \\k 卡拉OK（逐词）' : '英文行已是颜色高亮形态');
  else if (target === 'kf') toast(`已把 ${todo.length} 行英文逐词切换为 \\kf 卡拉OK（逐字扫光）`);
  else if (target === 'k') toast(`已把 ${todo.length} 行英文逐词切换为 \\k 卡拉OK（逐词）`);
  else toast('已切回颜色高亮，重叠句保持累计高亮');
}

/* 「设置 → 高级字幕操作」里的「逐词字幕样式」弹窗：展示三种逐词样式，当前已选置灰不可点。 */
const btnKStyle = document.getElementById('btn-k-style');
const kStyleOverlay = document.getElementById('k-style-overlay');
const kStyleClose = document.getElementById('k-style-close');
const kStyleOptions = kStyleOverlay ? [...kStyleOverlay.querySelectorAll('.k-style-opt')] : [];
function refreshKStyleOptions() {
  const mode = currentKaraokeMode();
  for (const btn of kStyleOptions) {
    const active = btn.dataset.kstyle === mode;
    btn.disabled = active;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}
function openKStyleDialog() {
  if (!kStyleOverlay) return;
  if (state.format !== 'ass' || !state.assDoc) { toast('逐词字幕样式仅支持 ASS 字幕'); return; }
  refreshKStyleOptions();
  kStyleOverlay.hidden = false;
}
function closeKStyleDialog() {
  if (kStyleOverlay && !kStyleOverlay.hidden) kStyleOverlay.hidden = true;
}
function refreshKStyleButton() {
  if (!btnKStyle) return;
  btnKStyle.disabled = state.format !== 'ass' || !state.assDoc;
  if (kStyleOverlay && !kStyleOverlay.hidden) refreshKStyleOptions();
}
if (btnKStyle) btnKStyle.addEventListener('click', openKStyleDialog);
if (kStyleClose) kStyleClose.addEventListener('click', closeKStyleDialog);
if (kStyleOverlay) {
  kStyleOverlay.addEventListener('click', (e) => {
    if (e.target === kStyleOverlay) { closeKStyleDialog(); return; }
    const opt = e.target.closest('.k-style-opt');
    if (!opt || opt.disabled) return;
    const target = opt.dataset.kstyle;
    closeKStyleDialog();
    convertKaraokeStyle(target);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !kStyleOverlay.hidden) closeKStyleDialog();
  });
}
refreshKStyleButton();

/** 删除一条字幕(列表删除按钮 / 时间轴右键菜单共用) */
/** 从文档/数据里摘掉一条字幕(**不重建界面**) —— 单条删除与批量删除共用, 批量时只重建一次 */
function removeAssItemsData(items, ranges = null) {
  const rows = new Set(items.map(item => item.ref).filter(Boolean));
  const sentences = new Set();
  for (const row of rows) for (const sent of [row.zh, row.en]) if (sent) sentences.add(sent);
  const events = new Set();
  for (const sent of sentences) for (const event of sent.events) events.add(event);
  if (ranges) for (const event of eventsForReplacement(state.assDoc.events, ranges)) events.add(event);
  if (events.size) state.assDoc.deleteEvents([...events]);
  state.kar.sentences = state.kar.sentences.filter(sent => !sentences.has(sent));
  state.kar.rows = state.kar.rows.filter(row => !rows.has(row));
  for (const row of rows) state.newRows.delete(row);
}

function removeItemData(item, refreshPreview = true) {
  if (!item) return false;
  if (item.kind === 'srt') {
    const i = state.srtCues.indexOf(item.ref);
    if (i !== -1) state.srtCues.splice(i, 1);
    state.srtCues.forEach((c, idx) => c.id = idx + 1);
    overlay.setCues(state.srtCues);
  } else {
    const row = item.ref;
    for (const sent of [row.zh, row.en]) {
      if (!sent) continue;
      state.assDoc.deleteEvents(sent.events);
      const i = state.kar.sentences.indexOf(sent);
      if (i !== -1) state.kar.sentences.splice(i, 1);
    }
    const ri = state.kar.rows.indexOf(row);
    if (ri !== -1) state.kar.rows.splice(ri, 1);
    if (refreshPreview) assPlayer.updateNow(state.assDoc.serialize());
  }
  state.newRows.delete(item.ref);
  return true;
}

function deleteItem(item, silent) {
  if (!item) return;
  if (!removeItemData(item)) return;
  if (!silent) logOp('delete', `第 ${item.no || '?'} 条 ${fmtTime(item.start)}~${fmtTime(item.end)}`,
    `删除字幕：${String(item.l2 || item.l1 || '').slice(0, 60)}`, '',
    { version: 1, global: false, ranges: [{ start: item.start, end: item.end }] },
    [item.l1, item.l2].map(s => String(s || '').trim()).filter((s, i, a) => s && a.indexOf(s) === i).join('\n'));
  state.selected = null;
  rebuildItemsAndLanes(true, true);
  toast(silent ? '未输入内容，已撤销这条新字幕' : '已删除 #' + item.no);
}

/** 新建的字幕一个字都没写就离开 → 撤销(不留空字幕) */
panel.onEmptyNew = (item) => deleteItem(item, true);

timeline.onDelete = (ref) => {
  if (state.editorMode === 'overlay') {
    if (ref?.ovKind === 'scene') window.__sfScenes?.deleteByIndex(ref.index);
    else if (ref?.ovKind === 'overlay') screenOverlayUI?.deleteById(ref.id);
    return;
  }
  const it = state.itemByRef.get(ref);
  deleteItem(it);
};

/* ─────────── 时间轴批量选区(Ctrl+左键在轨道上拖动框选 → 批量删除) ─────────── */
const rangeBar = document.getElementById('range-bar');
const rbCount = document.getElementById('rb-count');
const rbDelete = document.getElementById('rb-delete');

/** 与 [a,b] 时间范围**相交**的所有条目 —— 批量删除的作用对象(部分重叠也算) */
function itemsInRange(a, b) {
  return state.items.filter(it => it.end > a + 1e-3 && it.start < b - 1e-3);
}

/** 同步"批量选区"浮条: 贴着选区左上角, 显示会删掉几条; 拖动中 / 没有选区 → 收起。
 *  以后加「重新识别」按钮就放在这里(先按现有的 rangeSel 接口来实现即可)。 */
function overlayTargetsInRange(sel) {
  const a = sel.a, b = sel.b, li = sel.laneIdx;
  if (li === 0) {
    const scenes = window.__sfScenes?.list?.() || [];
    return scenes.map((s, idx) => ({ kind: 'scene', idx, start: Number(s.start) || 0, end: Number(s.end) || 0 }))
      .filter(s => s.end > a + 1e-3 && s.start < b - 1e-3);
  }
  if (li === 1) {
    return (screenOverlayUI?.getItems?.() || []).filter(i => i.kind === 'book' && i.end > a + 1e-3 && i.start < b - 1e-3)
      .map(i => ({ kind: 'overlay', id: i.id }));
  }
  if (li === 2) {
    return (screenOverlayUI?.getItems?.() || []).filter(i => (i.kind === 'chat' || i.kind === 'sign') && i.end > a + 1e-3 && i.start < b - 1e-3)
      .map(i => ({ kind: 'overlay', id: i.id }));
  }
  return [];
}
function refreshRangeBar() {
  if (!rangeBar) return;
  const sel = timeline.rangeSel;
  if (!sel || timeline._rangeDragging || sel.b <= sel.a) { rangeBar.hidden = true; return; }
  const isOv = state.editorMode === 'overlay';
  const n = isOv ? overlayTargetsInRange(sel).length : itemsInRange(sel.a, sel.b).length;
  rbCount.textContent = isOv
    ? (n ? `已选 ${n} 条嵌字` : '该区间没有嵌字')
    : (n ? `已选 ${n} 条字幕` : '该区间没有字幕');
  rangeBar.title = `选区 ${fmtTime(sel.a)} → ${fmtTime(sel.b)} · 点别处取消选区`;
  if (rbDelete) rbDelete.disabled = n === 0;
  const rrBtn = document.getElementById('rb-rerecog');
  if (rrBtn) {
    rrBtn.hidden = isOv;
    // 重新识别作用于音频区间本身，空白漏词区间（n === 0）也必须可用。
    rrBtn.disabled = isOv || !state.project || (state.format !== 'ass' && state.format !== 'srt');
  }
  for (const b of rangeBar.querySelectorAll('[data-range-action]')) {
    b.hidden = isOv;
    b.disabled = isOv || !n || !state.project || document.getElementById(b.dataset.rangeAction).disabled;
  }
  rangeBar.hidden = false;                     // 先显示再量尺寸(隐藏时 offsetWidth 为 0)
  const wrap = document.getElementById('tl-canvas-wrap');
  const r = wrap.getBoundingClientRect();
  const w = rangeBar.offsetWidth, h = rangeBar.offsetHeight;
  const laneTop = (isOv && sel.laneIdx >= 0 && sel.laneIdx < timeline.lanes.length)
    ? timeline._laneTop(sel.laneIdx)
    : timeline._laneTop(0);
  const x = Math.min(Math.max(r.left + timeline.t2x(sel.a), r.left + 4), Math.max(r.left + 4, r.left + r.width - w - 4));
  const y = Math.min(Math.max(r.top + laneTop + 2, r.top + 2), Math.max(r.top + 2, r.top + r.height - h - 2));
  rangeBar.style.left = Math.round(x) + 'px';
  rangeBar.style.top = Math.round(y) + 'px';
}

timeline.onRangeSelect = () => refreshRangeBar();

let convertingWords = false;
if (wordConvertStyle) wordConvertStyle.addEventListener('change', () => {
  wordConvertHint.textContent = wordConvertStyle.value
    ? `仅转换「${wordConvertStyle.value}」样式中尚无逐词标签的英文句；中文和已转换句跳过。`
    : '请明确选择英文样式后再转换；无法可靠判定时绝不猜测。';
});
if (btnConvertWords) btnConvertWords.addEventListener('click', async () => {
  if (convertingWords || state.format !== 'ass' || !state.kar || !state.assDoc) return;
  const style = wordConvertStyle.value;
  if (!style) {
    wordConvertHint.textContent = '无法可靠判定英文样式。请在「英文样式」下拉框明确选择，未选择时不转换任何字幕。';
    toast('请先明确选择英文样式，转换已跳过', 5000);
    wordConvertStyle.focus();
    return;
  }
  if (state.kar.wordStyle && state.kar.wordStyle !== style && state.kar.sentences.some(s => s.words.length)) {
    toast('当前文件已有其它逐词样式，请选择现有逐词样式以免误转换', 5200);
    return;
  }
  if (panel.editItem) panel.commitEdit();
  const doc = state.assDoc;
  const scope = wordConvertScope.value;
  const selection = timeline.rangeSel;
  const chosen = scope === 'missing' ? state.kar.sentences.slice()
    : selection && selection.b > selection.a
      ? itemsInRange(selection.a, selection.b).flatMap(it => [it.ref.zh, it.ref.en].filter(Boolean))
      : state.selected ? [state.selected.ref.zh, state.selected.ref.en].filter(Boolean) : [];
  if (!chosen.length) {
    toast('请先选中字幕行、框选时间轴区间，或把转换范围改为「所有待转换英文行」', 5600);
    return;
  }
  convertingWords = true;
  btnConvertWords.disabled = true;
  wordConvertLoading.hidden = false;
  wordConvertHint.textContent = '正在检查英文样式、逐词状态和重叠；仅回写符合条件的句子…';
  // 先让浏览器绘制轻量 Loading，再做批量事件替换；不逐行重建界面。
  await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
  try {
    if (doc !== state.assDoc) return;
    const grouped = pairRows(state.kar.sentences, style);
    const owner = new Map();
    for (const row of grouped) if (row.en) owner.set(row.en, row);
    const overlapping = new Set();
    for (let i = 0; i < grouped.length; i++) {
      for (let j = i + 1; j < grouped.length && grouped[j].start < grouped[i].end - 1e-3; j++) {
        if (grouped[j].end > grouped[i].start + 1e-3) {
          overlapping.add(grouped[i]); overlapping.add(grouped[j]);
        }
      }
    }
    const targets = [...new Set(chosen)]
      .filter(s => eligibleForWordConversion(s, style) && owner.has(s) && !overlapping.has(owner.get(s)))
      .sort((a, b) => b.events[0].lineIdx - a.events[0].lineIdx);
    if (!targets.length) {
      wordConvertHint.textContent = '未发现可转换的英文整句：已转换、中文、重叠或无法安全判断的句子均已跳过。';
      toast('未找到可安全转换的英文句；中文及已有逐词句保持不变', 5400);
      return;
    }
    const savedColor = doc.getScriptInfoComment(ASS_WORD_COLOR_META);
    for (const sent of targets) {
      if (/^#[0-9a-f]{6}$/i.test(savedColor)) sent.highlightTag = assHexToTag(savedColor);
      sent.words = recalcWords(sent, sent.text, sent.start, sent.end);
      sent.events = doc.replaceEvents(sent.events, buildWordSpecs(sent));
    }
    // 短文件达不到分析器的 6 条切片阈值；记住用户亲自确认的英文样式供重新打开时使用。
    doc.setScriptInfoComment('SubFabricWordStyle', style);
    const prior = state.selected && (state.selected.ref.en || state.selected.ref.zh);
    state.kar.wordStyle = style;
    state.kar.rows = pairRows(state.kar.sentences, style);
    clearEditPreview(false);
    assPlayer.updateNow(doc.serialize());
    rebuildItemsAndLanes(true, true);
    setAssStyleControls();
    btnExportClean.disabled = false;
    btnExportJson.disabled = false;
    if (btnExportAdvanced) btnExportAdvanced.disabled = false;
    btnExportZh.disabled = false;
    btnExportEn.disabled = false;
    if (prior) {
      const row = state.kar.rows.find(r => r.en === prior || r.zh === prior);
      const item = row && state.itemByRef.get(row);
      if (item) selectItem(item, false);
    }
    wordConvertHint.textContent = `已转换 ${targets.length} 句；其它句子及中文事件保持不变。`;
    toast(`已将 ${targets.length} 句英文转为逐词颜色标签`);
  } catch (e) {
    wordConvertHint.textContent = '转换中断；请检查字幕数据后重试。';
    toast('逐词转换失败：' + ((e && e.message) || e), 6500);
  } finally {
    convertingWords = false;
    wordConvertLoading.hidden = true;
    btnConvertWords.disabled = state.format !== 'ass';
  }
});
// 平移/缩放/改窗口后选区在屏幕上的位置会变, 浮条要跟着走
timeline.onLayout = () => { if (timeline.rangeSel) refreshRangeBar(); };

if (rbDelete) rbDelete.addEventListener('click', () => {
  const sel = timeline.rangeSel;
  if (!sel) return;
  if (state.editorMode === 'overlay') {
    const ovTargets = overlayTargetsInRange(sel);
    if (!ovTargets.length) { timeline.clearRangeSel(); return; }
    let removed = 0;
    if (sel.laneIdx === 0) removed = window.__sfScenes?.deleteMany?.(ovTargets.map(x => x.idx)) || 0;
    else removed = screenOverlayUI?.deleteMany?.(ovTargets.map(x => x.id)) || 0;
    timeline.clearRangeSel();
    expandedOvKey = '';
    rebuildOverlayLanes();
    renderOverlaySubList();
    toast(`已批量删除 ${removed} 条嵌字`);
    return;
  }
  const targets = itemsInRange(sel.a, sel.b);
  if (!targets.length) { timeline.clearRangeSel(); return; }
  for (const it of targets) removeItemData(it);   // 先全部摘掉, 最后只重建一次
  state.selected = null;
  timeline.clearRangeSel();                       // 删完取消选区(用户要求的流程)
  rebuildItemsAndLanes(true, true);
  toast(`已批量删除 ${targets.length} 条字幕`);
});

/* ─────────── 选区「重新识别」: 删选区内字幕块 → 切已保存音频重识别 → LLM 翻译 → 写回 ─────────── */
const rbReRecog = document.getElementById('rb-rerecog');
let reRecogBusy = false;

/** 按一条识别结果建字幕块: 中文整句 + 英文逐词句（用 ASR 给的真实词级时间） */
function addRecognizedRow(seg, targetStyles = null, draft = state) {
  const s = seg.start, e = seg.end;
  const zhText = normalizeZhPunctuation(seg.zh);
  const enText = String(seg.text || '').trim();
  if (!zhText && !enText) return null;
  if (draft.format === 'srt') {
    const cue = { id: 0, start: s, end: e, lines: zhText ? [zhText, enText] : [enText] };
    draft.srtCues.push(cue);
    if (draft === state) {
      draft.srtCues.sort((x, y) => x.start - y.start || x.end - y.end);
      draft.srtCues.forEach((c, i) => c.id = i + 1);
      overlay.setCues(draft.srtCues);
    }
    return cue;
  }
  if (draft.format !== 'ass' || !draft.kar) return null;
  const zhStyle = targetStyles ? targetStyles.zh : (draft.kar.sentences.find(x => x.style !== draft.kar.wordStyle) || {}).style || '';
  const enStyle = targetStyles ? targetStyles.en : draft.kar.wordStyle || '';
  /* 角色色（可选）：中文行行首的 `{\c&H......&}` 是这个项目里**角色色唯一的载体**
   * （时间轴块底色、视频区文字色、角色页色块都从它读）。分段导入的源文件里这份色标
   * 会被 plain() 洗掉，调用方解析出颜色后经 seg.color 传进来，这里补回行首。
   * 不写的话，导入的字幕在时间轴上一律是中性灰（用户报「没有分角色色彩」）。 */
  const assHex = seg.color ? hexToAss(seg.color) : null;
  const zhLead = assHex ? `{\\c&H${assHex}&}` : '';
  // ASS 里花括号是覆盖标签, 用户文本(译文/ASR)必须转义 —— 与服务端写初稿同一约定
  const zh = zhStyle && zhText ? appendSentence(zhStyle, s, e, zhLead + escAss(zhText), draft) : null;
  const en = enStyle && enText ? appendSentence(enStyle, s, e, (zhText ? '' : zhLead) + escAss(enText), draft) : null;
  if (!zh && !en) return null;
  // 英文: 有 ASR 的**真实词级时间**就按它铺（逐词高亮跟着真实发音走）
  if (en) {
    if (typeof applyActiveWordStyle === 'function') applyActiveWordStyle(en, draft);
    const words = (seg.words || [])
      .map(w => ({ w: w.word, s: w.start, e: w.end }))
      .filter(w => w.e > w.s && w.s >= s - 0.05 && w.e <= e + 0.05);
    if (words.length) {
      en.words = words;
      en.events = draft.assDoc.replaceEvents(en.events, buildWordSpecs(en));
    } else if (enText) {
      /* ★ 没有 ASR 词级时间时**也要铺逐词**。
       * 这里以前直接跳过 —— 于是"分段导入"进来的英文行成了**纯整句**，
       * 在逐词稿里那一行的逐词格式就是坏的（用户报"导入后逐词字幕格式损坏"）。
       * karaoke.js 的 recalcWords 对"原本不是逐词句（如刚插入的新行）"的处理
       * 正是**按字母数铺满**（见那里的注释），直接调它，不另写一套分摊逻辑。 */
      en.words = recalcWords(en, en.text, s, e);
      en.events = draft.assDoc.replaceEvents(en.events, buildWordSpecs(en));
    }
  }
  return registerRecognizedRow({ zh, en, start: s, end: e, no: 0,
    color: zh?.color || en?.color || null, speaker: zh?.speaker || en?.speaker || '' }, draft);
}

/** 把建好的行挂进 karaoke 数据（rebuildItemsAndLanes 从 draft.kar.rows 重建列表, 漏了就不显示） */
function registerRecognizedRow(row, draft = state) {
  draft.kar.rows.push(row);
  draft.kar.rows.sort((a, b) => a.start - b.start || a.end - b.end);
  draft.kar.sentences.sort((a, b) => a.start - b.start || a.end - b.end);
  return row;
}

/** 删掉 [a,b] 内原有字幕块, 再按识别结果逐段重建（rebuildItemsAndLanes 会触发自动保存） */
/**
 * 把重识别区间吸附到**字幕块的边界**上。
 *
 * 为什么必须吸附：删除判定是"只要与区间沾边就删整行"（itemsInRange 用 `end > a && start < b`）。
 * 于是区间边界切在某一行中间时，**整行被删掉，但重识别只覆盖了那一部分音频**，
 * 露在区间外的那一截内容就永久丢失了。
 *
 * 实测（41 行 / 7 段区间）：7 行被部分覆盖，其中一行右侧露出 6.51 秒的内容被白白删掉。
 *
 * 吸附规则：边界落在某一行内部时就扩展到该行的边缘，让每一行
 *   · 要么完全在区间内（整行替换 = 正确）
 *   · 要么完全在区间外（完全不动）
 * 两种状态之间没有"覆盖一半"。
 *
 * 代价是区间边界可能向外挪最多一行的时长（实测中位 5~6 秒，取决于念白速度），
 * 换来的是**不丢内容** —— 这个取舍是明确的。
 */
function snapRegionsToRows(regions, rows) {
  const list = (rows || []).filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start);
  return (regions || []).map(rg => {
    if (!Number.isFinite(rg.start) || !Number.isFinite(rg.end) || rg.end <= rg.start) return rg;
    let a = rg.start, b = rg.end;
    for (const r of list) {
      // 边界落在该行内部 → 扩到该行边缘
      if (r.start < a && a < r.end) a = r.start;
      if (r.start < b && b < r.end) b = r.end;
      // 该行**大部分**落在区间内（≥50%）→ 一并纳入，避免留下一条细碎残行
      const ov = Math.min(b, r.end) - Math.max(a, r.start);
      if (ov > 0 && ov >= (r.end - r.start) * 0.5 && (r.start < a || r.end > b)) {
        a = Math.min(a, r.start);
        b = Math.max(b, r.end);
      }
    }
    return { start: a, end: b };
  }).sort((x, y) => x.start - y.start);
}

/**
 * 把重识别结果写回字幕。
 *
 * `regions` 是**实际重识别过的区间列表**（单区间重识别传 null，等价于 [a,b]）。
 *
 * 为什么要按区间逐段处理，而不是删掉总跨度 [a,b] 再全部加回：
 * 批量纠错给出的是**多个互不相邻**的区间（例如 90~104s、168~181s、191~224s）。
 * 早期实现用 [首段起点, 末段终点] 这一个总跨度去"删掉范围内所有行"，
 * 于是**段与段之间那些从未被重识别的内容也被一起删掉，且永远不会被加回**——
 * 用户看到的就是"识别后出现大量空缺"（实测：跨度 134 秒里只有 67 秒真的重识别过）。
 *
 * 写回前还会把区间**吸附到字幕块边界**（见 snapRegionsToRows），
 * 否则边界上那些"只被覆盖一半"的行会整行被删、露出的一截内容永久丢失。
 */
function applyRecognized(a, b, segs, regions) {
  const segsArr = Array.isArray(segs) ? segs : [];
  let regs = (Array.isArray(regions) ? regions : [])
    .filter(r => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .map(r => ({ start: r.start, end: r.end }))
    .sort((x, y) => x.start - y.start);
  if (!regs.length) regs = [{ start: a, end: b }];
  /* 吸附到字幕块边界：避免"整行被删、只补回一半"造成内容丢失。
   * 吸附可能让相邻两段扩到同一个字幕块上而**互相重叠**（实测：11~22 与 23~34
   * 都吸附到 10~25 与 20~35），所以吸附后必须**再求一次并** ——
   * 重叠区间会破坏"每段只跑一遍"，也会让 segment 归类出现空档。 */
  regs = snapRegionsToRows(regs, state.items || []);
  const mergedRegs = [];
  for (const r of regs) {
    const last = mergedRegs[mergedRegs.length - 1];
    if (last && r.start <= last.end + 1e-6) last.end = Math.max(last.end, r.end);
    else mergedRegs.push({ start: r.start, end: r.end });
  }
  regs = mergedRegs;

  // 每段各自认领落在自己范围内的识别结果（用中点判定，避免边界上的抖动）
  const byReg = regs.map(() => []);
  for (const seg of segsArr) {
    const mid = (Number(seg.start) + Number(seg.end)) / 2;
    let k = regs.findIndex(r => mid >= r.start && mid <= r.end);
    if (k < 0) {                                   // 落在缝隙里（服务端小抖动）→ 归最近的一段
      let best = 0, bd = Infinity;
      regs.forEach((r, i) => {
        const d = mid < r.start ? r.start - mid : mid - r.end;
        if (d < bd) { bd = d; best = i; }
      });
      k = best;
    }
    byReg[k].push(seg);
  }

  if (state.selected) state.selected = null;
  timeline.clearRangeSel();
  /* **降序**写回：applyRecognizedOnce 会按区间删行再插行，会改变后面行的下标。
   * 从后往前做，前面区间的下标才不受影响。 */
  let n = 0;
  const order = regs.map((r, i) => i).sort((x, y) => regs[y].start - regs[x].start);
  for (const i of order) {
    n += applyRecognizedOnce(regs[i].start, regs[i].end, byReg[i]);
  }
  // 视频区(libass 渲染层)必须同步重喂, 否则只有列表有新行、画面上还是旧的
  if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  return n;
}

/** 单个区间的写回：删掉区间内的行，再把该区间的识别结果加回 */
function applyRecognizedOnce(a, b, segs) {
  // 向后兼容：老调用点可能传单个 seg 而不是数组
  const list = Array.isArray(segs) ? segs : (segs ? [segs] : []);
  const targets = itemsInRange(a, b);
  for (const it of targets) removeItemData(it);   // 先全部摘掉, 与批量删除同一套
  let n = 0;
  for (const seg of list) { if (addRecognizedRow(seg)) n++; }
  return n;
}

// Background results wait for the user's edit to finish; never commit or recreate an active editor.
let subtitleWriteGeneration = 0;
async function waitForSubtitleInput(pid, label, valid = () => true) {
  const project = state.project, generation = subtitleWriteGeneration;
  const source = state.format === 'ass' ? state.assDoc : state.srtCues;
  const current = () => state.project === project && project?.id === pid && generation === subtitleWriteGeneration
    && source === (state.format === 'ass' ? state.assDoc : state.srtCues) && valid();
  let reported = false;
  while (current()) {
    if (!panel.editItem && !window.__videoEditor?.isOpen && !window.__cueTextDialog?.isOpen) return true;
    if (!reported) {
      jobCardShow(label, '已完成，等待当前字幕输入结束后写回…', 100, '不会自动提交或关闭正在输入的字幕');
      reported = true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

function rerecogSignature(regions) {
  return JSON.stringify((state.items || []).filter(it => regions.some(r => it.end > r.start + 0.001 && it.start < r.end - 0.001))
    .map(it => [it.start, it.end, it.l1 || '', it.l2 || '', it.ref?.en?.words || [], it.ref?.zh?.words || []]));
}

/** 前端会话队列与服务端的单项目互斥配合：上一条结果收尾后才启动下一条。 */
const reRecogQueue = [];
timeline.reRecogQueued = reRecogQueue;
let reRecogActive = null, reRecogPoll = 0, reRecogPollGeneration = 0;
function stopRerecogPoll() { clearInterval(reRecogPoll); reRecogPoll = 0; reRecogPollGeneration++; }
function setReRecogRegion(a, b, patch) {
  const cur = timeline.reRecogRegion || { a, b };
  if (!timeline.reRecogRegion) cur.guard = rerecogSignature(patch?.regions || [{ start: a, end: b }]);
  if (a != null) cur.a = a;
  if (b != null) cur.b = b;
  timeline.reRecogRegion = Object.assign(cur, patch || {});
  timeline.touch();          // 区域/进度是直接改的 timeline 属性, 手动置脏才会立刻重绘
}
function clearReRecogRegion() {
  timeline.reRecogRegion = null; stopRerecogPoll(); timeline.touch();
  reRecogActive = null; reRecogBusy = false;
  queueMicrotask(pumpRerecogQueue);
}

/** 重开项目(含刷新页面)时接回后台还在跑的重新识别任务:
 *  否则时间轴上不显示那个紫区、任务跑完了也收不到结果(用户以为白跑了)。
 *
 *  同样走 /reidentify 而不是 /rerecognize：后者回的原始 job 没有 jobView 加工，
 *  批量任务会丢掉 regions，时间轴上就只画第一段（实测踩过）。 */
async function resumeRerecog(pid) {
  if (timeline.reRecogRegion || reRecogPoll) return;
  const project = state.project, generation = subtitleWriteGeneration;
  let j;
  try { j = (await (await fetch(`/api/projects/${pid}/reidentify`, { signal: AbortSignal.timeout(8000) })).json()).job; } catch { return; }
  if (!j || j.status !== 'running' || state.project !== project || project?.id !== pid
      || generation !== subtitleWriteGeneration || timeline.reRecogRegion || reRecogPoll) return;
  setReRecogRegion(j.start, j.end, {
    status: j.status, progress: j.progress, message: j.message,
    regions: (Array.isArray(j.regions) && j.regions.length > 1) ? j.regions : null,
  });
  startRerecogPoll(pid);
}

function startRerecogPoll(pid) {
  stopRerecogPoll();
  const generation = reRecogPollGeneration;
  let reading = false;
  reRecogPoll = setInterval(async () => {
    if (reading || generation !== reRecogPollGeneration) return;
    reading = true;
    try {
      if (!timeline.reRecogRegion) return stopRerecogPoll();
      if (!state.project || state.project.id !== pid) return clearReRecogRegion();   // 切了项目: 收掉
      let m;
      /* 轮询 /reidentify 而不是 /rerecognize：前者的 GET 走 jobView()，会带上
       * batch / regions / regionDone 这些批量字段；后者的 GET 直接回**原始 job**
       * （没有 jobView 加工），于是"第 N/M 段"这种进度信息在前端拿不到（实测踩过）。
       * 两者的任务存在同一个 Map 里，所以对单区间重识别同样有效。 */
      try { m = await (await fetch(`/api/projects/${pid}/reidentify`, { signal: AbortSignal.timeout(8000) })).json(); } catch { return; }
      if (generation !== reRecogPollGeneration || state.project?.id !== pid || !timeline.reRecogRegion) return;
      const j = m.job;
      if (!j) return clearReRecogRegion();                    // 服务重启, 任务没了
      setReRecogRegion(null, null, { status: j.status, progress: j.progress, message: j.message });
      // 右下角进度卡：批量的显示"第 N/M 段"，单区间的显示阶段与百分比
      if (j.status === 'running') {
        const isBatch = !!j.batch && (j.regionTotal | 0) > 1;
        const queueTail = reRecogQueue.length ? ` · 另有 ${reRecogQueue.length} 个任务排队` : '';
        let foot;
        if (isBatch) {
          foot = document.createDocumentFragment();
          const bNode = document.createElement('b');
          bNode.textContent = String((j.regionIndex | 0) + 1);
          foot.append('第 ', bNode, `/${j.regionTotal} 段 · 已完成 ${j.regionDone | 0} 段${queueTail}`);
        } else {
          foot = '正在重识别这一段；可以继续编辑其它字幕' + queueTail;
        }
        jobCardShow(isBatch ? '纠错重识别 · 逐段进行' : '重新识别 · 进行中',
          j.message || '识别中…', j.progress, foot);
        return;
      }
      stopRerecogPoll();
      const region = timeline.reRecogRegion;
      const a = timeline.reRecogRegion.a, b = timeline.reRecogRegion.b;
      if (j.status === 'done') {
        if (!await waitForSubtitleInput(pid, '重新识别 · 等待写回', () => timeline.reRecogRegion === region)) return;
        const segs = j.segments || [];
        /* 批量纠错返回**多个互不相邻**的区间，必须逐段写回（见 applyRecognized 的说明）——
         * 早期只传 [首段起点, 末段终点] 的总跨度，会把段与段之间未重识别的内容一起删掉，
         * 造成"识别后大量空缺"。 */
        const regs = (Array.isArray(j.regions) && j.regions.length) ? j.regions : null;
        if (region.guard !== rerecogSignature(regs || [{ start: a, end: b }])) {
          clearReRecogRegion();
          jobCardDone('重新识别 · 已保留当前修改', '该区间在识别期间被修改，识别结果未覆盖当前字幕', false);
          return;
        }
        const n = segs.length ? applyRecognized(a, b, segs, regs) : 0;
        clearReRecogRegion();
        // warning 里可能是「API Key 为空，未翻译」这类必须让用户看到的提示；结果只在右下角卡片提示一次
        const span = regs
          ? `（${regs.length} 段，共 ${Math.round(regs.reduce((s, r) => s + (r.end - r.start), 0))} 秒音频）`
          : '';
        jobCardDone('重新识别 · 完成', `${n} 行已写回字幕${span}`
          + (j.warning ? ` —— ${j.warning}` : ''), true);
      } else {
        const err = j.error || '未知错误';
        clearReRecogRegion();
        jobCardDone('重新识别 · 失败', String(err).slice(0, 160), false);
      }
    } catch (e) {
      if (state.project?.id === pid && generation + 1 === reRecogPollGeneration) {
        clearReRecogRegion();
        jobCardDone('重新识别 · 写回失败', String(e.message || e), false);
      }
    } finally { reading = false; }
  }, 1000);
}

/**
 * 发起一次区间重新识别（切音频 → ASR → 翻译 → 写回）。
 *
 * 两个入口共用：时间轴上的**选区**按钮，和字幕列表里**每行**的「↻ 重识别」。
 * 每行按钮用该句自己的 [start,end]，所以这里只认区间、不关心谁调的。
 *
 * @param a,b    时间区间（秒）
 * @param why    日志/提示里说明来源（'选区' / '第 N 句'）
 */
async function startRerecog(a, b, why, ref = null) {
  if (!(b > a)) return false;
  if (!state.project) { toast('重新识别只在项目模式可用（需要项目里已保存的音频）', 4600); return false; }
  if (state.format !== 'ass' && state.format !== 'srt') { toast('当前字幕格式不支持重新识别'); return false; }
  const project = state.project;
  const same = task => task && task.project === project && ((ref && task.ref === ref) || (Math.abs(task.a - a) < 0.001 && Math.abs(task.b - b) < 0.001));
  if (same(reRecogActive) || reRecogQueue.some(same)
    || (timeline.reRecogRegion && Math.abs(timeline.reRecogRegion.a - a) < 0.001 && Math.abs(timeline.reRecogRegion.b - b) < 0.001)) {
    toast('这段字幕已在重新识别或排队中', 3400); return false;
  }
  reRecogQueue.push({ a, b, why, ref, project });
  timeline.touch();
  if (reRecogActive || reRecogBusy || timeline.reRecogRegion || reflectApplying) {
    toast(`已加入重新识别队列：排队第 ${reRecogQueue.length} 位`, 3800);
  }
  pumpRerecogQueue();
  return true;
}

async function pumpRerecogQueue() {
  if (reRecogActive || reRecogBusy || timeline.reRecogRegion || reflectApplying || !reRecogQueue.length) return;
  const task = reRecogQueue[0];
  if (state.project !== task.project) { reRecogQueue.length = 0; timeline.touch(); return; }
  if (task.ref) {
    // Reconciliation rebuilds ASS row wrappers after every completed task.
    const matches = state.items.filter(it => it.ref === task.ref || (Math.abs(it.start - task.a) < 0.001 && Math.abs(it.end - task.b) < 0.001));
    const current = state.items.find(it => it.ref === task.ref) || (matches.length === 1 ? matches[0] : null);
    if (!current) {
      reRecogQueue.shift();
      timeline.touch();
      toast('排队期间这条字幕已被删除，已跳过重新识别', 5200);
      queueMicrotask(pumpRerecogQueue);
      return;
    }
    task.a = current.start; task.b = current.end;
    timeline.touch();
  }
  reRecogActive = task; reRecogBusy = true;
  const { a, b } = task, pidAtStart = task.project.id;
  const current = () => state.project === task.project && reRecogActive === task;
  // API Key 为空时明确告诉用户"只识别不翻译", 别让结果悄无声息地缺了中文
  let llmReadyNow = false;
  try { llmReadyNow = !!(await (await fetch('/api/translate/config', { signal: AbortSignal.timeout(8000) })).json()).ready; } catch {}
  if (!current()) return;
  if (!llmReadyNow) toast('翻译未就绪（API Key 为空或本地模型缺失）：本次只重新识别、不翻译', 8000);
  const guard = rerecogSignature([{ start: a, end: b }]);
  let started = false;
  try {
    const r = await fetch(`/api/projects/${pidAtStart}/rerecognize`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: a, end: b }), signal: AbortSignal.timeout(15000),
    });
    const m = await r.json();
    if (!current()) return;
    if (!r.ok) {
      // An existing server job may be discovered before the reload/resume request returns.
      if (/已有.*重新识别/.test(m.error || '')) {
        await resumeRerecog(pidAtStart);
        if (!current()) return;
        if (timeline.reRecogRegion) { started = true; reRecogActive = null; reRecogBusy = false; return; }
      }
      throw new Error(m.error || '重新识别启动失败');
    }
    reRecogQueue.shift();
    setReRecogRegion(a, b, { status: 'running', progress: 2, message: '正在切出音频片段…', guard });
    startRerecogPoll(pidAtStart);
    started = true;
    /* 不再另弹「已在后台开始」toast：时间轴紫区 + 1 秒内出现的右下角卡片已说明进行中（同一种提示） */
    return true;
  } catch (e) {
    if (current()) toast('重新识别启动失败: ' + e.message, 5600);
    return false;
  } finally {
    if (current()) {
      reRecogBusy = false;
      if (!started) {
        reRecogQueue.shift();
        timeline.touch();
        reRecogActive = null;
        queueMicrotask(pumpRerecogQueue);
      }
    }
  }
}

/* ═══════════ 右下角进度卡（后台长任务的统一出口）═══════════════
 * 反思与纠错重识别都要跑几十秒到几分钟（本地模型更久）。原来只有：
 *   · 反思 —— 一个挡住编辑区的弹窗（还不能关，关了不知道跑没跑）
 *   · 重识别 —— 时间轴上的紫带 + 一条几秒就消失的 toast
 * 都不好用。这里统一成一张右下角的常驻小卡：不挡操作、进度持续可见、结束自动收起。
 *
 * 两种进度形态：
 *   · 确定进度 —— 有真实百分比（重识别按段推进）
 *   · 不确定进度 —— 拿不到真实进度时用条纹动画表示"在动"（反思是同步请求）
 */
const jobCardEls = {
  box: document.getElementById('job-card'),
  title: document.getElementById('jc-title'),
  bar: document.getElementById('jc-bar-in'),
  msg: document.getElementById('jc-msg'),
  foot: document.getElementById('jc-foot'),
  close: document.getElementById('jc-close'),
};
let jobCardHideTimer = 0;
/* 可取消的长任务（说话人分离）在进度卡右上角 × 上挂一个"停止"回调；
 * 其它任务（反思/重识别等）保持"收起，后台继续"。 */
let jobCardOnClose = null;
/* 这张卡现在归谁。用来挡住"顺手把卡收掉"的代码误伤别人的卡：
 * 切项目时 resetRealignForProjectSwitch 会无脑 jobCardHide()，
 * 而那时「打开稿件」的卡正要显示解析进度（见下方 openCard*）。 */
let jobCardOwner = '';

/** 显示/更新进度卡。pct 传 null 表示"进度未知"，用条纹动画。
 *  onClose 可选：传入时右上角 × 变成"停止任务"，点击先收起再调它。
 *  owner 可选：当前任务的归属标记（只有 'open' 会被特殊保护，见 jobCardOwner）。 */
function jobCardShow(title, msg, pct, foot, onClose, owner) {
  const e = jobCardEls;
  if (!e.box) return;
  clearTimeout(jobCardHideTimer);
  jobCardOnClose = typeof onClose === 'function' ? onClose : null;
  jobCardOwner = owner || '';
  e.box.classList.toggle('jc-detailed', owner === 'diarize');
  if (e.close) e.close.title = jobCardOnClose ? '停止任务' : '收起（任务仍在后台继续）';
  e.box.hidden = false;
  e.box.classList.remove('jc-done', 'jc-err');
  if (e.title && title != null) e.title.textContent = String(title);
  if (e.msg) e.msg.textContent = String(msg == null ? '' : msg);
  const indet = !(typeof pct === 'number' && isFinite(pct));
  e.box.classList.toggle('jc-indet', indet);
  if (!indet && e.bar) e.bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
  if (e.foot) {
    if (foot) {
      e.foot.hidden = false;
      if (typeof Node !== 'undefined' && foot instanceof Node) e.foot.replaceChildren(foot);
      else e.foot.textContent = String(foot);
    } else {
      e.foot.hidden = true;
      e.foot.textContent = '';
    }
  }
}

/** 结束态：成功绿、失败红，停留几秒后自动收起（用户也能立刻手动关）。
 *  右下角卡片是任务结果**唯一**的提示出口（不再叠顶部 toast 同报一遍）；
 *  运行期的脚注（"正在重识别这一段…"）同时收掉，不能挂在失败原因下面糊在一起。 */
function jobCardDone(title, msg, ok) {
  const e = jobCardEls;
  if (!e.box || e.box.hidden) return;
  if (e.title && title != null) e.title.textContent = String(title);
  if (e.msg) e.msg.textContent = String(msg == null ? '' : msg);
  e.box.classList.remove('jc-indet');
  e.box.classList.add(ok ? 'jc-done' : 'jc-err');
  if (e.bar) e.bar.style.width = '100%';
  if (e.foot) { e.foot.hidden = true; e.foot.textContent = ''; }
  clearTimeout(jobCardHideTimer);
  // 出错多留一会儿（用户要看原因），成功 4 秒足够
  jobCardHideTimer = setTimeout(jobCardHide, ok ? 4000 : 12000);
}

function jobCardHide() {
  clearTimeout(jobCardHideTimer);
  jobCardOnClose = null;
  jobCardOwner = '';
  if (jobCardEls.box) jobCardEls.box.hidden = true;
}
if (jobCardEls.close) jobCardEls.close.addEventListener('click', () => {
  const stop = jobCardOnClose;
  jobCardHide();
  if (stop) stop();
});

/* ═══════════ 打开稿件：同一张卡 + 进度条 ═══════════════
 * 打开项目 / .ass / .srt / 拖进来的字幕都会挂一次卡。
 *
 * 为什么需要：3~4MB 的稿件要 new AssDoc、分析逐词、配对中英、校正角色色标，
 * 实测能到一两秒。这一段是**同步计算**，界面完全静止，用户不知道点没点上，
 * 常常连点两次（第二次又全部重来一遍）。
 *
 * 为什么进度条是"在动"的条纹而不是百分比：同步计算期间浏览器没有任何机会重绘，
 * 硬报百分比只会卡在同一格上，看起来更像卡死。解析结束后把真实行数/句数写进卡，
 * 卡上的信息也就真的有用（一眼看出这份稿子多大）。
 */
let openCardActive = false;

/** 等浏览器真的画过一帧。openCardBegin 里必须等它，
 *  否则紧随其后的同步解析会把"刚显示"的卡片一起压到解析结束才第一次绘制。 */
function nextPaint() {
  /* 等"下一帧真的画出来"再继续，后面的同步解析才不会把进度卡盖掉。
   * ⚠ 不能只等 rAF：窗口最小化/被完全遮挡时浏览器会挂起 rAF，这里会永远不 resolve，
   *   打开稿件就卡在「正在读取项目字幕…」（实测最小化窗口下 3 分钟不动）。
   *   所以补一条超时兜底，并且页面不可见时直接放行。 */
  return new Promise((resolve) => {
    let done = false;
    const fire = () => { if (done) return; done = true; resolve(); };
    if (document.hidden || typeof requestAnimationFrame !== 'function') { setTimeout(fire, 0); return; }
    requestAnimationFrame(() => setTimeout(fire, 0));
    setTimeout(fire, 120);
  });
}

/** 开始打开稿件。**要 await**：卡片画出来之后，后面的同步解析才不会把它盖掉。 */
async function openCardBegin(name, note) {
  openCardActive = true;
  jobCardShow('打开稿件', note || '正在读取并解析字幕…', null,
    `来源 ${escapeHtml(String(name || '未命名字幕'))}`, null, 'open');
  await nextPaint();
}

/** 解析中途补一条更准的来源（项目名要等元信息回来才知道），同步改文案，不再等帧。 */
function openCardLabel(name) {
  if (!openCardActive || !jobCardEls.foot) return;
  jobCardEls.foot.hidden = false;
  jobCardEls.foot.textContent = `来源 ${String(name || '未命名字幕')}`;
}

/** 打开成功：把真实规模写进卡里（行数/句数），4 秒后自动收起。
 *  note 可附带打开时顺带做的处理（如「已剥离特效标签」），与完成文案合成一条。 */
function openCardDone(note) {
  if (!openCardActive) return;
  openCardActive = false;
  const name = String(state.fileName || '');
  let stat = '已打开';
  if (state.format === 'ass' && state.kar) {
    stat = `${state.kar.rows.length} 行 / ${state.kar.sentences.length} 句`;
  } else if (state.format === 'srt' && state.srtCues) {
    stat = `${state.srtCues.length} 条字幕`;
  }
  jobCardDone('打开稿件 · 完成', (name ? `${name} · ${stat}` : stat) + (note ? ` · ${note}` : ''), true);
}

/** 打开失败：读不到文件/解析抛错时把原因留在同一张卡上（红色，12 秒后收起）。 */
function openCardFail(msg) {
  if (!openCardActive) return;
  openCardActive = false;
  jobCardDone('打开稿件 · 失败', String(msg || '读取失败'), false);
}

/* ═══════════ 长稿反思纠错（预览优先）═══════════════
 * 流程：点「🧠 反思纠错」→ 服务端让 LLM **通读全片**（分批 + 相邻批重叠）
 *      → 返回建议清单 + 去重后的重识别区间 → 用户在预览里逐条勾选或全选
 *      → 确认后 POST /reidentify 批量重识别 → 轮询 → 一次写回。
 *
 * 为什么"全选"不是默认直接执行：一次纠错会改动几十行、烧掉一次模型调用，
 * 用户要先看到"要改哪些、为什么、代价多大"再决定 —— 这就是预览优先。
 *
 * 轮询复用 startRerecogPoll()：它跑完会调 applyRecognized(a, b, segs)，
 * 而那个函数是"删掉区间内所有目标行 + 把新行全部加回"，
 * 所以多段一次写回也成立（区间已求并，天然有序、不重叠）。
 */
let reflectData = null;        // 最近一次反思结果 { findings, regions, summary, notes, rows }
let reflectPicked = new Set(); // 勾选的下标（指向 findings）
let reflectApplying = false;   // "应用选中项"正在进行中（防重入，见 applyReflect）

const reflectEls = {
  overlay: document.getElementById('reflect-overlay'),
  msg: document.getElementById('reflect-msg'),
  conf: document.getElementById('reflect-conf'),
  confVal: document.getElementById('reflect-conf-val'),
  confNote: document.getElementById('reflect-conf-note'),
  summary: document.getElementById('reflect-summary'),
  allWrap: document.getElementById('reflect-all-wrap'),
  all: document.getElementById('reflect-all'),
  allNote: document.getElementById('reflect-all-note'),
  list: document.getElementById('reflect-list'),
  cancel: document.getElementById('reflect-cancel'),
  reload: document.getElementById('reflect-reload'),
  apply: document.getElementById('reflect-apply'),
  btn: document.getElementById('btn-reflect'),
};

function reflectShow(show) {
  if (reflectEls.overlay) reflectEls.overlay.hidden = !show;
}

/* 逐句置信度的档位文案（与全局设置页的措辞保持一致，别另起一套说法）。
 * 档位常量在这里**必须重新声明**：project.js 里那个 CONF_MODES 是 ES 模块作用域的
 * （project.js 由 main.js `import { initProjects }` 加载），跨模块看不见 ——
 * main.js 直接引用会 ReferenceError。服务端 CONFIDENCE_MODES 是同一套取值。 */
const CONF_MODES = ['off', 'fast', 'full'];
const CONF_MODE_TEXT = {
  off: { name: '关闭', note: '重识别只出文本，不标可信度（最快）' },
  fast: { name: '快速', note: '标出可信度，但不做稳定性重跑' },
  full: { name: '完整', note: '音频加噪重跑 2 遍做稳定性判定，识别约慢一倍' },
};

/**
 * 在预览里显示本次重识别会用的置信度档位。
 *
 * 用户要求"直接跟随全局设置"：服务端的 asrConfidenceFor() 已经是
 * 「项目级 → 全局」的链路（项目没单独设过就用全局），这里只是把它**显示出来** ——
 * 否则用户事后发现"怎么这次没有置信度"，却不知道去哪儿看。
 * 所以这里只读不写，要改得去全局设置（提示里给出路径）。
 */
async function reflectShowConfMode() {
  const e = reflectEls;
  if (!e.conf) return;
  // 项目级优先，其次全局；两者都读不到就不显示，别瞎猜
  let mode = null, projectLevel = false;
  try {
    const meta = (state.project && state.project.draft) || {};
    if (CONF_MODES.includes(meta.confidence)) { mode = meta.confidence; projectLevel = true; }
    if (!mode) {
      const r = await fetch('/api/asr/confidence', { signal: AbortSignal.timeout(6000) });
      if (r.ok) mode = (await r.json()).mode || null;
    }
  } catch { /* 读不到就不显示 */ }
  if (!CONF_MODES.includes(mode)) { e.conf.hidden = true; return; }
  const info = CONF_MODE_TEXT[mode] || { name: mode, note: '' };
  e.conf.hidden = false;
  if (e.confVal) e.confVal.textContent = info.name;
  if (e.confNote) {
    e.confNote.textContent = projectLevel
      ? `（本稿件单独设为「${info.name}」）${info.note}；改档位去「全局设置 → 识别增强」`
      : `（跟随全局设置）${info.note}；改档位去「全局设置 → 识别增强」`;
  }
}
function reflectEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
const REFLECT_KIND = {
  merge:      { label: '合并重听', cls: 'chip-l1', tip: '这几行本该是一句，合并成一个区间重新识别' },
  reidentify: { label: '重识别',   cls: 'chip-conf-low', tip: '这段疑似听错/拼接，重新识别该区间' },
  // gap 现在**可执行**：补识别那段空档，把漏掉的内容找回来。
  // （早期它只是"提示"，因为那时只能靠模型报；模型看不到静音，实测漏掉了
  //   全片唯一一处 4.75 秒空档 —— 那段漏掉的话就永远补不回来。）
  gap:        { label: '补漏识别', cls: 'chip-bad', tip: '这一段音频没有识别出内容，补识别一次把它找回来' },
};

/** 找出某个 finding 对应哪一段重识别区间（用于在清单里显示"这段多长"） */
function reflectRegionOf(f, regions) {
  // gap 的区间是它自己那对精确时间（服务端 findTimeGaps 给的）
  if (f.kind === 'gap') {
    if (Number.isFinite(f.start) && Number.isFinite(f.end)) {
      return { start: f.start, end: f.end, dur: Number.isFinite(f.dur) ? f.dur : (f.end - f.start) };
    }
    // 模型报的 gap 没带时间（parseFindings 会尽量补上）；退回按行找
  }
  return (regions || []).find(r => f.from >= r.lo && f.to <= r.hi) || null;
}

function reflectRender() {
  const d = reflectData;
  if (!d || !reflectEls.list) return;
  const s = d.summary || {};
  const kindTxt = Object.entries(s.byKind || {}).map(([k, v]) => `${REFLECT_KIND[k] ? REFLECT_KIND[k].label : k} ${v}`).join(' · ');
  const secs = Number(s.audioSec) || 0;
  if (reflectEls.summary) {
    reflectEls.summary.hidden = false;
    reflectEls.summary.innerHTML =
      `通读 <b>${s.rows || 0}</b> 行（${s.batches || 1} 批）→ 建议 <b>${s.findings || 0}</b> 条：${reflectEsc(kindTxt)}<br>`
      + `实际需要重识别 <b>${s.regions || 0}</b> 段、共 <b>${secs.toFixed(1)}</b> 秒音频`
      + `（同段只跑一遍；模型 ${reflectEsc(s.model || '?')}）`
      + (s.dropped ? `<br><span style="color:var(--text-2)">已丢弃 ${s.dropped} 条与其它建议重复的条目</span>` : '')
      + ((d.notes && d.notes.length) ? `<br><span style="color:var(--text-2)">${reflectEsc(d.notes.join('；'))}</span>` : '');
  }
  // gap 也是可执行项了，所以参与"全选"与计数
  const actionable = (d.findings || []).length;
  if (reflectEls.allWrap) {
    reflectEls.allWrap.hidden = !actionable;
    if (reflectEls.allNote) {
      reflectEls.allNote.textContent = actionable
        ? `将重识别 ${d.regions.length} 段、共 ${secs.toFixed(0)} 秒音频；点了「应用」才会改字幕`
        : '没有需要动手的建议';
    }
  }
  reflectEls.list.hidden = !(d.findings || []).length;
  reflectEls.list.innerHTML = (d.findings || []).map((f, i) => {
    const k = REFLECT_KIND[f.kind] || { label: f.kind, cls: '', tip: '' };
    const reg = reflectRegionOf(f, d.regions);
    const isGap = f.kind === 'gap';
    const checked = reflectPicked.has(i) ? ' checked' : '';
    const oldLines = (state.items || []).slice(f.from - 1, f.to)
      .map(it => (it && (it.l2 || it.l1)) || '').filter(Boolean).join(' ／ ');
    return `<label class="reflect-item${isGap ? ' is-gap' : ''}" data-idx="${i}" title="${reflectEsc(k.tip)}">`
      + `<input type="checkbox" data-idx="${i}"${checked}>`
      + `<span class="ri-body">`
      + `<span class="ri-head">`
      + `<span class="cc-chip ${k.cls}">${reflectEsc(k.label)}</span>`
      + `<span class="ri-range">第 ${f.from}${f.to > f.from ? '~' + f.to : ''} 行 · 置信度 ${f.confidence}</span>`
      + (reg ? `<span class="ri-range">→ 重听 ${reg.start.toFixed(1)}~${reg.end.toFixed(1)}s（${Number(reg.dur).toFixed(1)}s）</span>` : '')
      + `</span>`
      + `<span class="ri-reason">${reflectEsc(f.reason)}</span>`
      + (oldLines ? `<span class="ri-text">${reflectEsc(oldLines.slice(0, 140))}</span>` : '')
      + `</span></label>`;
  }).join('');
  reflectUpdateApply();
}

function reflectUpdateApply() {
  if (!reflectEls.apply) return;
  const n = reflectPicked.size;
  reflectEls.apply.disabled = n === 0;
  reflectEls.apply.textContent = n ? `应用选中项（${n} 条）` : '应用选中项';
}

/**
 * 跑一遍反思。
 *
 * 进度放在**右下角进度卡**里，不弹窗挡住编辑区 —— 长稿（几十批）在本地模型上
 * 可能跑几分钟，弹窗会逼用户干等。跑完（或失败）才弹预览清单。
 *
 * 反思是同步请求，拿不到真实批次进度，所以用"不确定进度"条纹 + 已耗时秒数，
 * 至少让用户知道它**还在动**（早期只有一条静止的弹窗文案，被当成卡死）。
 */
let reflectCtrl = null;
async function startReflect() {
  if (!state.project) { toast('反思纠错需要项目模式（要用项目里保存的音频）', 4600); return; }
  if (reflectApplying) { toast('正在应用上一次的纠错结果，请等它结束', 3800); return; }
  if (reflectCtrl) reflectCtrl.abort();
  const ctl = reflectCtrl = new AbortController();
  const project = state.project, pid = project.id, gen = subtitleWriteGeneration;
  if (reflectEls.btn) reflectEls.btn.disabled = true;
  reflectData = null;
  reflectPicked = new Set();
  reflectShow(false);                 // 先不弹窗：进度看右下角那张卡
  const t0 = Date.now();
  const tick = setInterval(() => {
    if (ctl.signal.aborted || state.project !== project) return;
    const sec = Math.round((Date.now() - t0) / 1000);
    jobCardShow('反思纠错 · 通读全片', `正在让模型分批通读字幕…（已用 ${sec} 秒）`, null,
      '长稿可能要几分钟；跑完会自动弹出预览清单');
  }, 1000);
  jobCardShow('反思纠错 · 通读全片', '正在让模型分批通读字幕…', null,
    '长稿可能要几分钟；跑完会自动弹出预览清单');
  try {
    const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/reflect`, { method: 'GET', signal: ctl.signal });
    const j = await r.json().catch(() => ({}));
    if (ctl.signal.aborted || state.project !== project || subtitleWriteGeneration !== gen) return;
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    reflectData = { ...j, _pid: pid };
    /* 默认勾选"置信度 ≥0.8"的条目 —— 预览优先，但别让用户逐条点。
     * gap（补漏识别）是**确定性检出**的（扫时间轴空档，不靠模型），置信度恒为 0.9，
     * 所以自然会被勾上；不想补的取消即可。 */
    reflectPicked = new Set((j.findings || [])
      .map((f, i) => (f.confidence >= 0.8 ? i : -1))
      .filter(i => i >= 0));
    const sec = Math.round((Date.now() - t0) / 1000);
    const nf = (j.findings || []).length;
    jobCardDone('反思纠错 · 完成',
      nf ? `找到 ${nf} 条建议，用时 ${sec} 秒` : `没有发现明显问题，用时 ${sec} 秒`, true);
    // 现在才弹预览
    reflectShow(true);
    if (reflectEls.summary) reflectEls.summary.hidden = true;   // reflectRender 会重新填
    if (reflectEls.msg) {
      const nGap = (j.findings || []).filter(f => f.kind === 'gap').length;
      reflectEls.msg.textContent = nf
        ? ('下面是模型认为需要修正的地方。勾选要应用的条目，再点「应用选中项」。'
           + (nGap ? `其中 ${nGap} 条是「补漏识别」——那段音频没识别出内容，补识别能把它找回来。` : ''))
        : '模型通读全片后没有发现明显问题。';
    }
    if (reflectEls.all) reflectEls.all.checked = reflectPicked.size > 0;
    if (reflectEls.reload) reflectEls.reload.hidden = false;
    reflectShowConfMode();          // 显示本次重识别会用哪一档置信度（跟随全局）
    reflectRender();
  } catch (e) {
    if (ctl.signal.aborted || state.project !== project || subtitleWriteGeneration !== gen) return;
    jobCardDone('反思纠错 · 失败', String(e.message || e).slice(0, 160), false);
    // 仍弹窗，让用户在弹窗里看到完整原因（卡片的字体小、两行就截断了）
    reflectShow(true);
    if (reflectEls.msg) {
      reflectEls.msg.innerHTML = `<span style="color:var(--danger)">反思失败：${reflectEsc(e.message)}</span>`;
    }
    if (reflectEls.reload) reflectEls.reload.hidden = false;
  } finally {
    clearInterval(tick);
    if (reflectCtrl === ctl) {
      reflectCtrl = null;
      if (reflectEls.btn) reflectEls.btn.disabled = !state.project;
    }
  }
}

/** 把选中的建议 → 区间求并 → POST /reidentify → 复用现有轮询写回 */
async function applyReflect() {
  const d = reflectData;
  // 重入保护：本函数一进来就把弹窗关掉，用户看到的是"已回到编辑页"，
  // 很容易再点一次（或双击）—— 第二个请求必然撞上服务端的互斥锁，
  // 弹出"这个稿件已有重新识别任务在跑"，看起来像是上一次失败了。
  if (reflectApplying || !state.project) return;
  if (!d || (d._pid && d._pid !== state.project.id) || !reflectPicked.size) return;
  // 与后端同一套规则：排序后合并重叠/相接的区间（保证每段只跑一次）
  // gap 也是可执行项（补识别那段空档），不再过滤掉
  const picked = [...reflectPicked].map(i => d.findings[i]).filter(Boolean);
  const regs = picked.map(f => reflectRegionOf(f, d.regions)).filter(Boolean);
  if (!regs.length) { toast('选中的条目没有可执行的区间', 4200); return; }
  const uniq = [];
  for (const r of regs.slice().sort((a, b) => a.start - b.start)) {
    const last = uniq[uniq.length - 1];
    if (last && r.start <= last.end + 0.001) last.end = Math.max(last.end, r.end);
    else uniq.push({ start: r.start, end: r.end });
  }
  const total = uniq.reduce((s, r) => s + (r.end - r.start), 0);
  const spanSec = uniq[uniq.length - 1].end - uniq[0].start;
  reflectShow(false);
  const project = state.project, generation = subtitleWriteGeneration, guard = rerecogSignature(uniq);
  reflectApplying = true;
  if (reflectEls.btn) reflectEls.btn.disabled = true;
  // 让用户先看到"要动多大一块、其中多少是真的要重听"——两者差别大时尤其要讲清楚，
  // 否则会以为整段都会被重识别。写回是按 uniq 各段做的，不受这个总跨度影响。
  if (uniq.length > 1 && spanSec > total * 1.25) {
    toast(`将重识别 ${uniq.length} 段 / 共约 ${total.toFixed(0)} 秒音频；`
      + `段与段之间的内容（约 ${(spanSec - total).toFixed(0)} 秒）不受影响`, 9000);
  }
  try {
    const r = await fetch(`/api/projects/${project.id}/reidentify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ regions: uniq }),
    });
    const j = await r.json().catch(() => ({}));
    if (state.project !== project || generation !== subtitleWriteGeneration) return;
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    // 时间轴上把那几段画出来。传**各段区间**（uniq）而不是首尾跨度：
    // 逐段画紫带，段与段之间的空隙不涂色，用户才能一眼看出真正在重听的是哪几块。
    const a0 = uniq[0].start, b0 = uniq[uniq.length - 1].end;
    setReRecogRegion(a0, b0, { status: 'running', progress: 1, regions: uniq, guard, message: j.message || '纠错重识别中 …' });
    startRerecogPoll(state.project.id);
    logOp('reflect', `应用 ${picked.length} 条反思建议`,
      `重识别 ${uniq.length} 段、共约 ${total.toFixed(0)} 秒音频`
      + `（${uniq.map(r => `${r.start.toFixed(1)}~${r.end.toFixed(1)}s`).join('、')}）`,
      `模型通读全片给出的建议（合并/重识别${(d.findings || []).some(f => f.kind === 'gap') ? '/补漏识别' : ''}），`
      + `用户勾选后应用；写回按段进行，段与段之间的内容不动`);
  } catch (e) {
    if (state.project === project && generation === subtitleWriteGeneration) toast('纠错重识别启动失败: ' + e.message, 6000);
  } finally {
    if (generation === subtitleWriteGeneration) {
      reflectApplying = false;
      if (reflectEls.btn) reflectEls.btn.disabled = false;
      pumpRerecogQueue();
    }
  }
}

if (reflectEls.btn) reflectEls.btn.addEventListener('click', startReflect);
if (reflectEls.cancel) reflectEls.cancel.addEventListener('click', () => reflectShow(false));
if (reflectEls.reload) reflectEls.reload.addEventListener('click', startReflect);
if (reflectEls.apply) reflectEls.apply.addEventListener('click', applyReflect);
if (reflectEls.all) {
  reflectEls.all.addEventListener('change', () => {
    const d = reflectData;
    if (!d) return;
    reflectPicked = reflectEls.all.checked
      ? new Set((d.findings || []).map((f, i) => i))   // gap 也一起选上（它现在可执行）
      : new Set();
    reflectRender();
  });
}
if (reflectEls.list) {
  // 事件委托：清单是每次重建 innerHTML，逐个绑会失效
  reflectEls.list.addEventListener('change', (e) => {
    const cb = e.target;
    if (!cb || cb.type !== 'checkbox') return;
    const i = Number(cb.dataset.idx);
    if (!Number.isFinite(i)) return;
    if (cb.checked) reflectPicked.add(i); else reflectPicked.delete(i);
    const d = reflectData;
    // 全选框的状态要跟"所有可执行项"比 —— gap 现在也是可执行的
    const actionable = d ? (d.findings || []).length : 0;
    if (reflectEls.all) reflectEls.all.checked = actionable > 0 && reflectPicked.size === actionable;
    reflectUpdateApply();
  });
}
// Esc 关闭（与其它弹窗一致）
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && reflectEls.overlay && !reflectEls.overlay.hidden) reflectShow(false);
});

if (rbReRecog) rbReRecog.addEventListener('click', async () => {
  const sel = timeline.rangeSel;
  if (!sel) return;
  if (await startRerecog(sel.a, sel.b, '时间轴选区') && timeline.rangeSel === sel) timeline.clearRangeSel();
});

/* 列表里每行的「↻ 重识别」：用**该句自己的区间**。
 * 事件委托挂在 #cue-spacer 上 —— 列表是虚拟滚动 + 每次重建 innerHTML，
 * 直接给按钮绑事件会随重建失效。 */
{
  const spacer = document.getElementById('cue-spacer');
  if (spacer) spacer.addEventListener('click', (e) => {
    const skipBtn = e.target && e.target.closest && e.target.closest('.cc-skip');
    if (skipBtn && spacer.contains(skipBtn)) {
      e.preventDefault();
      e.stopPropagation();             // 别让点击顺带选中/打开这一行
      const card = skipBtn.closest('[data-idx]');
      const it = card ? panel.itemAt(Number(card.dataset.idx)) : null;
      if (!it) return;
      const on = !isRealignSkipped(it.ref);
      setRealignSkip(it.ref, on);
      it.realignSkip = on;
      skipBtn.classList.toggle('is-on', on);
      skipBtn.textContent = on ? '✓ 已校对' : '逐词校对';
      skipBtn.title = on
        ? '已编辑过：全片逐词重校对会跳过这一条（点击恢复参与）'
        : '全片逐词重校对会重算这一条的逐词时间（点击标记为已校对、跳过）';
      toast(on ? '已标记为已校对：全片逐词重校对会跳过这一条' : '已恢复参与全片逐词重校对', 3200);
      return;
    }
    const btn = e.target && e.target.closest && e.target.closest('.cc-rerecog');
    if (!btn || !spacer.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();               // 别让点击顺带选中/打开这一行
    const card = btn.closest('[data-idx]');
    if (!card) return;
    const it = panel.itemAt(Number(card.dataset.idx));
    if (!it) return;
    if (!(it.end > it.start)) { toast('这一句的时间区间无效，无法重识别', 4200); return; }
    // 行号：用列表里的显示序号更符合用户预期（卡片上没写序号，但提示里有更清楚）
    startRerecog(it.start, it.end, `第 ${Number(card.dataset.idx) + 1} 句`, it.ref);
  });
}

// 点别处 = 取消选区。画布上的点击由 timeline 自己处理, 这里只管"画布之外"(列表/视频区/设置…)
document.addEventListener('pointerdown', (e) => {
  if (!timeline.rangeSel) return;
  if (rangeBar && rangeBar.contains(e.target)) return;   // 点浮条不算"别处"
  if (e.target === timeline.canvas) return;              // 画布内: 交给 timeline 的 pointerdown
  /* 区域处理弹窗不压暗、也不抢时间轴：用户先在时间轴上 Ctrl+拖出选区，再点「用选区」。
   * 这个点击落在弹窗里，同样不是"点别处" —— 旧实现会先把选区清掉，于是「用选区」读不到
   * 区间、时间轴上的高亮也跟着消失（用户实测反馈）。弹窗内的一切点击都保留选区。 */
  if (e.target && e.target.closest && e.target.closest('#op-range-overlay')) return;
  if (e.target.closest?.('.scene-box,.sf-scene-open-btn,.scene-ai-open') || (e.target.closest?.('.sf-choice-menu') && document.querySelector('.scene-box:not([hidden]) .scene-ai[open]'))) return;
  timeline.clearRangeSel();
}, true);

/* ─────────── 异常行筛选（按类别多选） ───────────
 * 与「⚠ 只看异常行」「◔ 只看低置信度」是**并列**条件（交集），互不覆盖。
 * 每类的计数来自当前列表的实际条目，所以能一眼看出哪类最多。
 */
function initBadCatFilter() {
  const wrap = document.getElementById('badcat-wrap');
  const btn = document.getElementById('btn-badcat');
  const panelEl = document.getElementById('badcat-panel');
  const cntEl = document.getElementById('badcat-count');
  if (!wrap || !btn || !panelEl) return;

  const selected = () => new Set([...panelEl.querySelectorAll('input:checked')].map(i => i.value));

  function renderPanel() {
    const items = state.items || [];
    const counts = new Map();
    for (const it of items) for (const k of (it.badCats || [])) counts.set(k, (counts.get(k) || 0) + 1);
    const total = items.filter(it => it.bad).length;

    // 没有异常行 → 整个下拉藏起来（避免误点）
    wrap.hidden = total === 0;
    if (total === 0) { panelEl.hidden = true; return; }   // 没有异常行 → 收起浮层，别留着飘

    const cur = selected();
    const rows = BAD_CATS.map(c => {
      const n = counts.get(c.k) || 0;
      return `<label class="badcat-item" title="${escapeHtml(c.hint)}">
        <input type="checkbox" value="${c.k}"${cur.has(c.k) ? ' checked' : ''}${n ? '' : ' disabled'}>
        <span>${escapeHtml(c.t)}</span><span class="n">${n}</span></label>`;
    }).join('');
    panelEl.innerHTML = rows
      + '<div class="badcat-sep"></div>'
      + '<div class="badcat-act">'
      + '<button type="button" class="btn btn-mini" id="badcat-clear">清空</button>'
      + '<button type="button" class="btn btn-mini" id="badcat-all">全选有问题的</button>'
      + '</div>';

    panelEl.querySelectorAll('input[type=checkbox]').forEach(cb => {
      cb.addEventListener('change', apply);
    });
    const clr = document.getElementById('badcat-clear');
    if (clr) clr.addEventListener('click', () => {
      panelEl.querySelectorAll('input').forEach(i => { i.checked = false; });
      apply();
    });
    const all = document.getElementById('badcat-all');
    if (all) all.addEventListener('click', () => {
      panelEl.querySelectorAll('input').forEach(i => { i.checked = !i.disabled; });
      apply();
    });
  }

  function apply() {
    const sel = selected();
    panel.setBadCats(sel);
    btn.classList.toggle('active', sel.size > 0);
    if (cntEl) cntEl.textContent = sel.size ? ` ${sel.size}` : '';
    // 计数要跟着筛选后的条目数走，所以重绘面板；面板本来是开着的就别关（用户还在勾选），
    // 重绘会清掉内联尺寸，所以重绘后要重新摆一次位置。
    if (!panelEl.hidden) { renderPanel(); placePanel(); }
  }

  // 把浮层从工具栏里挪到 <body>：工具栏是 overflow 滚动容器（会裁切），
  // 而且它在层叠顺序上低于后面的 #cue-list，absolute + z-index 解决不了。
  if (panelEl.parentNode !== document.body) document.body.appendChild(panelEl);

  /** 按按钮位置摆浮层：右对齐按钮右缘，下方 4px；贴到视口边缘时自动翻到上方/内收。 */
  function placePanel() {
    if (panelEl.hidden) return;
    const b = btn.getBoundingClientRect();
    const w = panelEl.offsetWidth, h = panelEl.offsetHeight;
    let left = b.right - w;                       // 右对齐
    left = Math.max(6, Math.min(left, window.innerWidth - w - 6));
    let top = b.bottom + 4;
    if (top + h > window.innerHeight - 6) top = Math.max(6, b.top - h - 4);   // 下面放不下就翻上去
    panelEl.style.left = left + 'px';
    panelEl.style.top = top + 'px';
  }
  function openPanel() {
    panelEl.hidden = false;
    renderPanel();
    placePanel();
  }
  function closePanel() { panelEl.hidden = true; }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (panelEl.hidden) openPanel(); else closePanel();
  });
  // 点面板内部不关；点别处关（capture 阶段，先于列表自己的点击处理）
  panelEl.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('pointerdown', (e) => {
    if (!panelEl.hidden && !wrap.contains(e.target) && !panelEl.contains(e.target)) closePanel();
  }, true);
  // 滚动/缩放后按钮位置会变：浮层是 fixed 定位，得跟着挪（否则会飘在别处）
  window.addEventListener('resize', placePanel);
  window.addEventListener('scroll', placePanel, true);
  const cueList = document.getElementById('cue-list');
  if (cueList) cueList.addEventListener('scroll', placePanel, { passive: true });

  // 列表每次重建（识别/编辑/筛选）后刷新计数（rebuildItemsAndLanes 会调它）
  window.__refreshBadCat = renderPanel;
  renderPanel();
}

/* ─────────── 手动刷新动态字幕(渲染层兜底) ─────────── */
const btnRefresh = document.getElementById('btn-refresh-subs');

/**
 * 按「字幕列表里的干净整句 + 词级时间(JSON)」重新生成动态字幕(逐词切片), 然后重新应用到视频区。
 * 用途: 某些路径漏了 update / 渲染器没初始化好时, 给用户一个手动兜底(重复点无副作用)。
 *
 * 只修**真的不一致**的行, 两类东西刻意不碰:
 *   · 零长事件(开始==结束): 文件里常见的空档填充, 不显示任何内容, 重建天然不会产生它 —— 不算漂移;
 *   · 「逐词多余/缺词」(模型词数与文本词数对不上): 已知脏数据, 交给「🛠 修复字幕」按需处理, 刷新不越权代修。
 * 于是对正常文件, 刷新 = 纯粹的"重新应用", 不会偷偷改数据。
 */
function refreshDynamicSubtitles() {
  if (state.format === 'srt') {                 // SRT: 叠加层重新灌一遍就是"重生成"
    overlay.setCues(state.srtCues);
    toast('已按字幕列表重新生成并应用到视频');
    return;
  }
  if (state.format !== 'ass' || !state.kar) { toast('当前没有可刷新的字幕'); return; }

  const near = (a, b) => Math.abs(a - b) < 5e-4;
  const live = (arr) => arr.filter(x => x.end - x.start > 0.004);   // 丢掉零长事件再比
  let words = 0, anchors = 0;
  for (const sent of state.kar.sentences) {
    if (!sent.events || !sent.events.length) continue;
    // 整句样式(中文)绝不重切片: 只有逐词样式的句子才允许走逐词重建分支,
    // 否则历史脏数据(中文句带词级时间)会在这里被重新切片, 画面上同一句中文出现两遍。
    if (sent.words && sent.words.length && sent.style === state.kar.wordStyle) {
      // k 卡拉OK行的分词由文件自己的 \k 段序列决定（一段一音节）, 不吃应用分词口径 ——
      // 拿 splitEnglishWords 去比会把外来 k 文件整轨判成"脏行"跳过, 自愈永远轮不到它们。
      const txtWords = sent.karStyle === 'k' ? kLineTokens(sent) : splitEnglishWords(sent.text || '').length;
      if (sent.words.length !== txtWords) continue;      // "逐词多余/缺词" 脏行 → 不代修
      const specs = live(buildWordSpecs(sent));
      const evs = live(sent.events);
      const drifted = specs.length !== evs.length || specs.some((sp, i) => {
        const ev = evs[i];
        return !ev || !near(sp.start, ev.start) || !near(sp.end, ev.end)
          || assPlainText(sp.text) !== assPlainText(ev.text);   // 只比"看得见的文字", 忽略色标大小写等
      });
      if (!drifted) continue;
      sent.events = state.assDoc.replaceEvents(sent.events, buildWordSpecs(sent));
      words++;
    } else {
      // 整句行: 文本(剥标签后)或时间与列表不一致才回写, 保留行首 {\c&H…&} 等等。
      // events>1 的整句句(残留切片)永远算"漂移" → applyAnchorSentence 会折叠回单事件。
      const ev = sent.events[0];
      if (sent.events.length === 1 && assPlainText(ev.text) === (sent.text || '') && near(ev.start, sent.start) && near(ev.end, sent.end)) continue;
      applyAnchorSentence(sent, sent.start, sent.end, sent.text || '');
      anchors++;
    }
  }

  const text = state.assDoc.serialize();
  const wasLoaded = assPlayer.loaded;
  if (wasLoaded) assPlayer.updateNow(text);
  else assPlayer.load(text);                    // 渲染器还没起来 → 顺便重建一次
  const changed = words + anchors;
  if (!changed) toast('动态字幕已是最新，已重新应用到视频');
  else toast(`已重新生成动态字幕：修正 ${words} 句逐词 / ${anchors} 句整句${wasLoaded ? '，并已应用' : '，并重建了渲染器'}`);
}

if (btnRefresh) btnRefresh.addEventListener('click', () => refreshDynamicSubtitles());
/** 为某样式在文档末尾追加一条新事件, 返回与 analyzeKaraoke 同构的句子对象 */
function appendSentence(style, start, end, text, draft = state) {
  const evs = draft.assDoc.sorted.filter(e => e.style === style);
  const anchor = evs.length ? evs[evs.length - 1] : null;
  const ev = anchor ? draft.assDoc.insertAfterEvent(anchor)
    : draft.assDoc.appendEvent({ style, start, end, text });
  if (!ev) return null;
  draft.assDoc.setEventTime(ev, start, end);
  draft.assDoc.setEventText(ev, text);
  const sent = sentenceFromEvent(style, ev, draft.assDoc.format, start, end, text);
  /* ★ 补齐与 analyzeKaraoke 同构的显示元数据。
   * finalizeSentences() 只在**载入**路径跑（karaoke.js），这里新建的句子若不补，
   * speaker 恒为空、color 恒为 null —— 于是刚导入的行立刻被判成「未标注角色」画红框，
   * 时间轴块也没有角色色，要刷新一次才"好一半"（刷新会重跑 finalize 补上 speaker，
   * 但颜色始终缺失）。用户报的「导入后整排红框 / 刷新后红框没了但块还是灰的」就是这两半。 */
  sent.color = speakerColorOf(sent);
  sent.speaker = speakerTagOf(sent);
  draft.kar.sentences.push(sent);
  return sent;
}

/** 在指定区间新建一个字幕块(时间轴空白处拖动) */
function createRowAt(start, end) {
  if (state.format === 'srt') {
    const cue = { id: 0, start, end, lines: [''] };     // 空文本: 列表里显示占位, 输入后才算数
    state.newRows.add(cue);
    state.srtCues.push(cue);
    state.srtCues.sort((a, b) => a.start - b.start || a.end - b.end);
    state.srtCues.forEach((c, i) => c.id = i + 1);
    overlay.setCues(state.srtCues);
    rebuildItemsAndLanes(true, true);
    /* 新建字幕的入口在时间轴上，但用户此时可能停在「角色 / 设置 / 日志」页。
     * 新行只存在于字幕列表里，不切回去就看不到输入框（用户反馈"新增后像没反应"）。
     * 先切页再选中/进入编辑，保证新行立刻可见。 */
    panel.showTab('subs', { instant: true, skipSync: true });
    const ni = state.itemByRef.get(cue);
    if (ni) { selectItem(ni, false); panel.startEdit(ni, 2); }   // 直接进编辑并落到**英文区**(2=英文行); 按 Tab 回中文区
    toast(`已新建字幕 ${fmtTime(start)} → ${fmtTime(end)}，在列表里输入内容`);
    return;
  }
  if (state.format !== 'ass' || !state.kar) return;
  const zhStyle = (state.kar.sentences.find(s => s.style !== state.kar.wordStyle) || {}).style || '';
  const enStyle = state.kar.wordStyle || '';
  const zh = zhStyle ? appendSentence(zhStyle, start, end, '') : null;
  const en = enStyle ? applyActiveWordStyle(appendSentence(enStyle, start, end, '')) : null;
  if (!zh && !en) { toast('新建失败：文档里没有可用的字幕样式'); return; }
  const newRow = { zh, en, start, end, no: 0, color: (zh && zh.color) || null, speaker: (zh && zh.speaker) || '' };
  state.newRows.add(newRow);          // 空文本: 输入后保留, 空着离开则撤销
  state.kar.rows.push(newRow);
  state.kar.rows.sort((a, b) => a.start - b.start || a.end - b.end);
  state.kar.sentences.sort((a, b) => a.start - b.start || a.end - b.end);
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  panel.showTab('subs', { instant: true, skipSync: true });   // 与 SRT 分支同理：立即回到字幕页
  const ni = state.itemByRef.get(newRow);
  if (ni) { selectItem(ni, false); panel.startEdit(ni, 2); }   // 直接进编辑并落到**英文区**(2=英文行); 按 Tab 回中文区
  toast(`已新建字幕 ${fmtTime(start)} → ${fmtTime(end)}，在列表里输入内容`);
}
timeline.onCreate = async (s, e, laneIdx) => {
  if (state.editorMode === 'overlay') {
    if (laneIdx === 0) {
      const idx = await window.__sfScenes?.addAt?.(s, e);
      if (idx >= 0) {
        expandedOvKey = 'scene:' + idx;
        rebuildOverlayLanes();
        renderOverlaySubList();
        toast(`已新建场景翻译 ${fmtTime(s)} → ${fmtTime(e)}`);
      }
    } else if (laneIdx === 1) {
      const it = screenOverlayUI?.addItem?.('book', s, e);
      if (it) {
        expandedOvKey = 'overlay:' + it.id;
        rebuildOverlayLanes();
        renderOverlaySubList();
        toast(`已新建书与笔 ${fmtTime(s)} → ${fmtTime(e)}`);
      }
    } else if (laneIdx === 2) {
      const it = screenOverlayUI?.addItem?.('chat', s, e);
      if (it) {
        expandedOvKey = 'overlay:' + it.id;
        rebuildOverlayLanes();
        renderOverlaySubList();
        toast(`已新建聊天框 ${fmtTime(s)} → ${fmtTime(e)}`);
      }
    }
    return;
  }
  createRowAt(s, e);
};

/* ─────────── 英文行专属: Ctrl+回车 分句 / Ctrl+退格 与上一条合并 ───────────
 * 只从行内编辑器(editor.js)触发, 且只在**英文行**。两个动作都先 commitEdit():
 * 用户可能改了字还没离开编辑框, 先把最新文本落盘再动结构, 否则会丢改动。 */

/** 角色标记 [Spoke] 在**中文行**文本里(英文行不该有)。复制到新的中/英半句时,
 *  英文那半必须剥掉, 否则会触发「英文行首有角色标签」坏行告警。 */
function stripLeadSpeakerTag(text) {
  return String(text || '').replace(/^(\s*\{[^}]*\})*\s*\[[^\]]+\]\s*/, '');
}


/** 中文分句切点：先按英文词数比例得到目标位置，再就近吸附到**可切位置**。
 *
 *  旧实现直接按字数比例切，中文没有词边界，于是经常切在词/名字中间
 *  （用户实测："ABCDE FGHIJ" 被切成 "ABCD" / "E FGHIJ"）。现在按优先级就近吸附：
 *    ① 标点之后（，。！？；：、,.!?;:…— 等）—— 语义边界最可靠；
 *    ② **空格处** —— 译文用空格分隔子句（"是啊 必须做出改变 但幸好…"），
 *       没有标点的长句就靠它，否则只能按字数硬切、切进词里
 *       （用户实测："最好的建筑师 最好的采" ｜ "集者 甚至最强的战士"）；
 *    ③ 落在英文/数字串中间时，挪到该串的起点或终点（离哪边近去哪边）；
 *    ④ 都没有才切在字间，并避免拆开代理对（emoji）。
 *  ①/② 按「离目标多远」竞争，一样近时标点优先（比空格更像句子边界）。
 *  只影响**文本切点**，词级时间仍按英文词数 k / nEn 分配。 */
function splitZhText(zhText, k, nEn) {
  const zh = stripLeadSpeakerTag(zhText).trim();
  const len = zh.length;
  if (!zh || nEn < 1 || k <= 0 || k >= nEn || len < 2) return [zh, ''];
  const target = Math.max(1, Math.min(len - 1, Math.round(len * k / nEn)));
  const isPunct = ch => /[，。！？；：、,.!?;:…—）》」』”’]/.test(ch || '');
  const isAlnum = ch => /[0-9A-Za-z]/.test(ch || '');
  const isSpace = ch => ch === ' ' || ch === '\u00A0' || ch === '\u3000';
  let cut = target;
  // ①+② 就近找「标点之后」或「空格处」：标点留在前半句
  const win = Math.max(3, Math.round(len * 0.25));
  let best = -1, bestD = Infinity, bestPunct = false;
  for (let i = Math.max(1, target - win); i <= Math.min(len - 1, target + win); i++) {
    const afterPunct = isPunct(zh[i - 1]) && !isPunct(zh[i]);
    if (!afterPunct && !isSpace(zh[i])) continue;
    const d = Math.abs(i - target);
    if (d < bestD || (d === bestD && afterPunct && !bestPunct)) {
      best = i; bestD = d; bestPunct = afterPunct;
    }
  }
  if (best > 0) cut = best;
  // ③ 切在英文/数字串中间 → 挪到最近的串边界
  else if (isAlnum(zh[cut - 1]) && isAlnum(zh[cut])) {
    let a = cut, b = cut;
    while (a > 0 && isAlnum(zh[a - 1])) a--;
    while (b < len && isAlnum(zh[b])) b++;
    cut = (cut - a <= b - cut) ? a : b;
  }
  // ④ 兜底：不拆代理对
  if (cut > 0 && cut < len && /[\uDC00-\uDFFF]/.test(zh[cut]) && /[\uD800-\uDBFF]/.test(zh[cut - 1])) cut--;
  cut = Math.max(1, Math.min(len - 1, cut));
  return [zh.slice(0, cut).trim(), zh.slice(cut).trim()];
}

/** 在光标处把一条字幕切成两条:
 *  文本按光标所在的**词边界**切（`_splitPoint`，规范分词口径，与词级时间一致）；
 *  时间切点 = 前半最后一个词的结束与后半第一个词的开始之间的中点（没有词级时间时按词数比例）；
 *  英文词级时间**原样保留**在两半里（不重算），逐词卡拉OK效果不会被切分弄坏。
 *  实现上**前半就地改写原行**（复用它的两条事件），只有后半是新建的 —— 不能"先删原行再
 *  appendSentence 两次"：那个函数是在该样式最后一条事件之后插入，样式被删空（例如文件里只有这一条）
 *  会返回 null，两半一起消失（分句真机探针抓到过）。 */
function splitRowAt(item, enPlainText, caret, opts = {}) {
  if (!item) return false;
  panel.commitEdit();                      // 先把编辑框里的最新文本落盘
  const row = item.ref;
  if (!row || !state.kar || state.kar.rows.indexOf(row) === -1) { toast('这条字幕不能分句'); return false; }
  const enPlain = String(enPlainText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  // 词数必须用**规范分词**(空白 + , . ? ! —— 与 _splitPoint / 词级时间同一个口径), 不能按空格数:
  // "wood,need" 在规范分词里是**两个**词, 按空格切却只算一个 —— k 与文本切点于是错位, 分句会多切一个词
  // (用户报的: 光标在 "…my house|oh my god" 却被切成 "…my house oh / my god")。
  const toks = splitEnglishWords(enPlain);
  const totW = toks.length;
  /* 语义重分句会给一个**精确的切分文本**（enFirst / zhFirst）：直接用它切，不依赖光标位置。
     光标路径（Ctrl+回车）保持原来的 _splitPoint。 */
  let sp = null;
  if (typeof opts.enFirst === 'string' && opts.enFirst) {
    const want = String(opts.enFirst).replace(/\s+/g, ' ').trim();
    if (want && enPlain.startsWith(want)) {
      const kk = splitEnglishWords(want).length;
      if (kk >= 1 && kk < totW) sp = { k: kk, sp: want.length };
    }
  }
  if (!sp) sp = panel._splitPoint ? panel._splitPoint(enPlain, caret) : null;
  if (!enPlain || !sp || totW < 2) { toast('把光标放在句子中间再按 Ctrl+回车 才能分句'); return false; }
  const k = sp.k;
  // 文本按**原字符位置**切(保留原始空格: "wood,need" 不会被改写成 "wood, need"); k 只用来分配词级时间
  const enA = enPlain.slice(0, sp.sp).trim();
  const enRest = enPlain.slice(sp.sp).trim();

  const t0 = row.start, t1 = row.end;
  const enS = row.en;
  // 修改前保存完整词时序与本稿顺序，不能从已缩短的前半句再次读取。
  const originalWords = (enS?.words || []).map(w => ({ w: w.w, s: w.s, e: w.e }));
  const originalOrder = currentOrderInfo()?.order;
  let st = null;                           // 切点时间
  if (enS && enS.words && enS.words.length === totW && totW > k) {
    st = (enS.words[k - 1].e + enS.words[k].s) / 2;
  } else {
    st = t0 + (t1 - t0) * k / totW;
  }
  st = Math.max(t0 + 0.02, Math.min(t1 - 0.02, st));      // 两半都要有可见时长
  if (!(st > t0 && st < t1)) { toast('切分点太靠近边缘，无法分句'); return false; }

  const zhText = row.zh ? (row.zh.text || '') : '';
  // 行首标签块(颜色覆盖 + 说话人名字标签 [..]): 分句后前后段都应保留同样的名字标签
  const zhTagM = /^\s*(\{\\[^}]*\})*\s*(\[[^\]]+\]\s*)?/.exec(zhText);
  const zhTag = zhTagM ? zhTagM[0] : '';
  // 中文行的行首内联标签(角色色 {\c&H..&} 之类)在**事件文本**里 —— sent.text 是纯文本, 抠不到。
  // 前半就地改写时 applyAnchorSentence 会从原事件继承, 但后半是新建事件、没有来源, 必须显式带上,
  // 否则那一半丢掉角色颜色(用户报的分句后两半变黄)。
  const zhLead = (row.zh && row.zh.events[0]) ? (((/^\s*(\{\\[^}]*\})/.exec(row.zh.events[0].text) || [])[1]) || '') : '';
  /* 模型给的中文前半是纯文本（没有 \N）；这里也把行内换行当空格比较，
   * 否则折过行的字幕一句都对不上，整行回落成按字数比例切（语义切点白给）。 */
  const zhBody = zhText.slice(zhTag.length).replace(/\\[Nn]/g, ' ');
  /* 语义重分句：用模型给的精确中文前半（原文子串）来切；对不上再退回按英文比例分。 */
  const zhWant = typeof opts.zhFirst === 'string' ? String(opts.zhFirst).trim() : '';
  let zhA0, zhB0;
  if (zhWant && zhBody.trim().startsWith(zhWant)) {
    const at = zhBody.indexOf(zhWant);
    zhA0 = zhWant;
    zhB0 = zhBody.slice(at + zhWant.length);
  } else {
    [zhA0, zhB0] = splitZhText(zhBody, k, totW);
  }
  // 行首前缀 = 事件里的色标 + 纯文本里的角色名(splitZhText 会把角色名剥掉, 这里补回; 两半都要带)
  const zhName = (zhTag || '').replace(/^\s*(\{\\[^}]*\})*\s*/, '');   // zhTag 里只取 [..] 那段, 色标用 zhLead
  const zhPrefix = zhLead + zhName;
  const zhA = (zhPrefix + zhA0).trim();
  const zhB = (zhPrefix + zhB0).trim();
  if (!enA || !enRest) { toast('切分点太靠近边缘，无法分句'); return false; }

  const zhStyle = row.zh ? row.zh.style : ((state.kar.sentences.find(s => s.style !== state.kar.wordStyle) || {}).style || '');
  const enStyle = row.en ? row.en.style : (state.kar.wordStyle || '');
  const color = row.color, speaker = row.speaker, wasNew = state.newRows.has(row);

  // ── 前半: 就地改写原行(保留它自己的事件与颜色/角色标签) ──
  if (row.zh) {
    applyAnchorSentence(row.zh, t0, st, zhA || row.zh.text);
    row.zh.words = [];                     // 中文行只是整句, 不造逐词切片
  }
  if (row.en) applyWordSentence(row.en, t0, st, enA || row.en.text);
  row.start = t0;
  row.end = st;

  // ── 后半: 新建(此刻该样式已有前半这条锚点事件, 所以 appendSentence 一定有地方可插) ──
  const zh2 = zhStyle ? appendSentence(zhStyle, st, t1, zhB) : null;
  const en2 = enStyle ? appendSentence(enStyle, st, t1, enRest) : null;
  if (en2) {
    if (row.en) {
      en2.highlightTag = row.en.highlightTag || en2.highlightTag;
      en2.karStyle = row.en.karStyle;
      en2.kTag = row.en.kTag;
      en2.kBaseHex = row.en.kBaseHex;
      en2.kHead = row.en.kHead || '';
    } else {
      applyActiveWordStyle(en2);
    }
  }
  const row2 = { zh: zh2, en: en2, start: st, end: t1, no: 0, color, speaker };

  // 词级时间: 原样分给两半(用原来的词, 不重算) —— 逐词效果得以保留。
  // 注意: applyWordSentence 已经重建过一次切片(用的是它自己重排出来的时间), 事件数早已不是 1,
  // 所以这里**不能**再拿 events.length === 1 当守卫(那会让覆盖白做、所有词被重排 —— 合并那边踩过同一个坑)。
  const allW = originalWords;
  const hasWords = allW.length === totW && totW > k;
  if (row.en) {
    row.en.words = hasWords ? allW.slice(0, k).map(w => ({ w: w.w, s: w.s, e: w.e }))
                            : recalcWords(row.en, row.en.text, t0, st);
    row.en.events = state.assDoc.replaceEvents(row.en.events, buildWordSpecs(row.en));
  }
  if (en2) {
    en2.words = hasWords ? allW.slice(k).map(w => ({ w: w.w, s: w.s, e: w.e }))
                         : recalcWords(en2, enRest, st, t1);
    en2.events = state.assDoc.replaceEvents(en2.events, buildWordSpecs(en2));
  }
  if (wasNew) state.newRows.add(row2);

  state.kar.rows.push(row2);
  state.kar.rows.sort((a, b) => a.start - b.start || a.end - b.end);
  state.kar.sentences.sort((a, b) => a.start - b.start || a.end - b.end);
  state.selected = null;
  if (originalOrder && state.assStyleTargets) {
    state.assDoc.orderDialoguesByStyle(originalOrder === 'zh-top' ? state.assStyleTargets.en : state.assStyleTargets.zh);
  }
  /* deferUi：批量应用时不要每切一刀就重建整张列表/更新播放器（长稿会卡死），
     调用方在全部切完后统一做一次。 */
  if (opts.quiet && opts.deferUi) return row2;
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  if (!opts.quiet) {
    const ni = state.itemByRef.get(row);                // 光标留在前半的英文行, 接着往下切
    if (ni) { selectItem(ni, false); panel.startEdit(ni, 2); }
    toast(`已在 ${fmtTime(st)} 处分为两条字幕`, 2600);
    logOp('split', `第 ${row.no || '?'} 条 → ${fmtTime(t0)}~${fmtTime(st)} / ${fmtTime(st)}~${fmtTime(t1)}`,
      `按光标位置拆成两条："${enA.slice(0, 40)}" ｜ "${enRest.slice(0, 40)}"`,
      `切点取第 ${k}/${totW} 个词的词间中点（${fmtTime(st)}），逐词时间原样分配给两半、不重算`);
  }
  return row2;
}

/* ─────────── 全片语义重分句（LLM 规划 → 预览 → splitRowAt 落盘） ───────────
 * 只拆不合并、不跨行移动文字/角色；模型只给「哪一行拆成哪几段」，写入复用编辑器自己的
 * splitRowAt（保留逐词时间、样式与角色标签），所以导入的 ASS 也能用。 */
const resegEls = {
  overlay: document.getElementById('reseg-overlay'),
  msg: document.getElementById('reseg-msg'),
  summary: document.getElementById('reseg-summary'),
  allWrap: document.getElementById('reseg-all-wrap'),
  all: document.getElementById('reseg-all'),
  list: document.getElementById('reseg-list'),
  cancel: document.getElementById('reseg-cancel'),
  apply: document.getElementById('reseg-apply'),
  btn: document.getElementById('btn-reseg-llm'),
};
let resegRows = [], resegPlans = [], resegBusy = false;
const resegNorm = (s) => String(s || '').replace(/\\[Nn]/g, ' ').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
const resegStrip = (s) => String(s || '').replace(/^\s*(?:\{[^}]*\}\s*)*\[[^\]]+\]\s*/, '').trim();
/** 「超长句」的候选口径：一口气说 ≥12 秒、或中英各长到离谱的行。
 *  与 server.js 的 RESEG_ZH_LONG / RESEG_EN_LONG 同一组阈值（那边只用来写提示词）。
 *  普通档拆 2~3 段对这种行没用（实测 29 秒的行拆两段，每段仍 70 多个英文词）。 */
const resegXlong = (it) => {
  const dur = Number(it && it.end) - Number(it && it.start);
  return (dur >= 12) || resegStrip(it && it.l1).length >= 40 || resegNorm(it && it.l2).length >= 120;
};

function resegSync() {
  if (!resegEls.apply) return;
  const n = resegPlans.filter(p => p.picked).length;
  resegEls.apply.disabled = resegBusy || !n;
  resegEls.apply.textContent = n ? `应用选中项（${n} 行）` : '应用选中项';
}

/** 预览用的分段起止：按英文长度比例估（真正落盘时用逐词时间） */
function resegTimes(row, parts) {
  const total = parts.reduce((n, p) => n + Math.max(1, p.en.length), 0);
  let acc = 0, prev = row.start;
  return parts.map((p, i) => {
    acc += Math.max(1, p.en.length);
    const end = i === parts.length - 1 ? row.end : row.start + (row.end - row.start) * (acc / total);
    const range = `${fmtTime(prev)}–${fmtTime(end)}`;
    prev = end;
    return range;
  });
}

function resegRender() {
  if (!resegEls.list) return;
  resegEls.list.innerHTML = '';
  resegPlans.forEach((p) => {
    const row = resegRows[p.row];
    const times = resegTimes(row, p.parts);
    const el = document.createElement('div');
    el.className = 'reflect-item' + (p.picked ? ' is-on' : ' is-off');
    el.innerHTML = `<input type="checkbox" ${p.picked ? 'checked' : ''}>
      <div class="ri-body">
        <div class="ri-head"><span class="ri-range">${fmtTime(row.start)}–${fmtTime(row.end)}</span>
          <span class="ri-note">拆成 ${p.parts.length} 段</span></div>
        <div class="reseg-old">原句：${escapeHtml(row.zh)}</div>
        <div class="reseg-old">${escapeHtml(row.en)}</div>
        <div class="reseg-parts">${p.parts.map((part, j) =>
          `<div class="reseg-part"><span class="reseg-t">${times[j]}</span>${escapeHtml(part.zh)}
            <span class="reseg-en">${escapeHtml(part.en)}</span></div>`).join('')}</div>
      </div>`;
    const cb = el.querySelector('input');
    cb.addEventListener('change', () => {
      p.picked = cb.checked;
      el.classList.toggle('is-on', cb.checked);
      el.classList.toggle('is-off', !cb.checked);
      resegSync();
    });
    resegEls.list.appendChild(el);
  });
}

let resegCtrl = null;
let resegPid = '';
function abortReseg() {
  if (resegCtrl) { resegCtrl.abort(); resegCtrl = null; }
}
async function resegOpen(region, opts = {}) {
  const xlong = opts.xlong === true;
  /* 只在拿到真正的区间对象时才按区域处理：按钮的 click 会把 MouseEvent 传进来。 */
  const rg = region && Number.isFinite(Number(region.start)) && Number.isFinite(Number(region.end))
    ? { start: Number(region.start), end: Number(region.end) } : null;
  if (resegBusy) return;
  if (!state.project) { toast('先打开一个稿件，再做全片重分句', 3600); return; }
  panel.commitEdit();
  let items = (state.items || []).filter(it => it && it.l1 && it.l2
    && String(it.l1).trim() && String(it.l2).trim());
  if (rg) items = items.filter(it => it.end > rg.start && it.start < rg.end);
  /* 超长句档只把真正的怪物行送给模型：全片几千行都发过去也是白花 token，
   *  而且模型没法判断时长，只能用这里的阈值先筛一遍。 */
  if (xlong) items = items.filter(resegXlong);
  if (xlong && !items.length) {
    toast('没有找到超长句（≥12 秒，或中文 ≥40 字 / 英文 ≥120 字符）：可以先用普通「全片重分句」', 5200);
    return;
  }
  if (!items.length) {
    toast(rg ? '选中区间里没有中英对照的行' : '当前稿件没有中英对照的行', 3600);
    return;
  }
  resegRows = items.map(it => ({
    // l1 是 assPlainText(..., true) 取的，里面带 \N；模型给的分段是纯文本，
    // 直接拿去校验会永远拼不回原文，于是折过行的字幕整行被丢掉（实测 34 行全带 \N）。
    ref: it.ref, zh: resegNorm(resegStrip(it.l1)), en: resegNorm(it.l2), start: it.start, end: it.end,
  }));
  resegPlans = [];
  abortReseg();
  const ctl = resegCtrl = new AbortController();
  const project = state.project, doc = state.assDoc, gen = subtitleWriteGeneration;
  resegPid = project.id;
  resegBusy = true;
  resegEls.overlay.hidden = false;
  const titleEl = document.querySelector('#reseg-overlay .rn-title');
  if (titleEl) titleEl.textContent = xlong ? '超长句重分句 · 预览' : (rg ? '区域重分句 · 预览' : '全片重分句 · 预览');
  resegEls.msg.textContent = xlong
    ? '正在让模型通读这些超长句，按语义拆成更短的多段…（长片可能要一两分钟）'
    : rg
      ? `正在让模型通读 ${fmtTime(rg.start)}~${fmtTime(rg.end)} 这一段的字幕，按语义规划断句…`
      : '正在让模型通读全片，按语义规划断句…（长片可能要一两分钟）';
  resegEls.summary.hidden = true;
  resegEls.list.hidden = true;
  resegEls.list.innerHTML = '';
  resegEls.allWrap.hidden = true;
  resegSync();
  try {
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([ctl.signal, AbortSignal.timeout(600000)])
      : ctl.signal;
    const r = await fetch(`/api/projects/${encodeURIComponent(project.id)}/reseg-plan`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ xlong, rows: resegRows.map(({ zh, en, start, end }) => ({ zh, en, start, end })) }),
      signal,
    });
    const j = await r.json().catch(() => ({}));
    if (ctl.signal.aborted || state.project !== project || state.assDoc !== doc || subtitleWriteGeneration !== gen) return;
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    resegPlans = (Array.isArray(j.plan) ? j.plan : [])
      .filter(p => p && resegRows[p.row] && Array.isArray(p.parts) && p.parts.length >= 2)
      .map(p => ({ row: p.row, parts: p.parts, picked: true }));
    if (!resegPlans.length) {
      resegEls.msg.textContent = xlong
        ? '通读完成：模型认为这些超长句不必再拆（或拆分没对上原文，已跳过）。'
        : '通读完成：没有需要拆分的行（已经很短，或模型认为不必拆）。';
      return;
    }
    resegEls.msg.textContent = `通读完成：${resegPlans.length} 行可以拆得更短。勾选后应用，只拆行、不合并。`;
    resegEls.summary.hidden = false;
    resegEls.summary.textContent = `共 ${resegPlans.length} 行需要拆分`
      + (j.dropped ? `；${j.dropped} 行模型的拆分没对上原文，已跳过` : '');
    resegEls.allWrap.hidden = false;
    resegEls.all.checked = true;
    resegEls.list.hidden = false;
    resegRender();
    resegSync();
  } catch (e) {
    if (ctl.signal.aborted || state.project !== project || state.assDoc !== doc || subtitleWriteGeneration !== gen) return;
    resegEls.msg.textContent = '重分句失败：' + ((e && e.message) || e);
  } finally {
    if (resegCtrl === ctl) {
      resegCtrl = null;
      resegBusy = false;
      resegSync();
    }
  }
}

async function resegApplyNow() {
  const picked = resegPlans.filter(p => p.picked);
  if (!picked.length || resegBusy || !state.project || (resegPid && resegPid !== state.project.id)) return;
  const project = state.project, doc = state.assDoc, gen = subtitleWriteGeneration;
  const sameCtx = () => state.project === project && state.assDoc === doc && subtitleWriteGeneration === gen;
  resegBusy = true;
  resegSync();
  let done = 0, failed = 0;
  const totalCuts = picked.reduce((n, p) => n + Math.max(0, p.parts.length - 1), 0);
  let cuts = 0;
  try {
    if (Projects && Projects.flushSave) await Projects.flushSave();
    if (!sameCtx()) return;
    /* 长稿应用会连续切很多次：用右下角进度卡显示进度，并定期让出一帧，避免界面像卡死。 */
    jobCardShow('全片重分句', `正在应用：0/${picked.length} 行…`, 0, '只拆行，不合并；逐词时间按切点分配');
    for (const p of picked) {
      if (!sameCtx()) return;
      const row = resegRows[p.row];
      let target = row && { ref: row.ref };
      if (!target) { failed++; continue; }
      let enRest = resegNorm(row.en), zhRest = resegNorm(row.zh);
      let ok = true;
      for (let i = 0; i < p.parts.length - 1; i++) {
        if (!sameCtx()) return;
        const enFirst = resegNorm(p.parts[i].en);
        const zhFirst = resegNorm(p.parts[i].zh);
        if (!enFirst || !zhFirst || !enRest.startsWith(enFirst) || !zhRest.startsWith(zhFirst)) { ok = false; break; }
        const row2 = splitRowAt(target, enRest, enFirst.length, { enFirst, zhFirst, quiet: true, deferUi: true });
        if (!row2) { ok = false; break; }
        target = { ref: row2 };
        enRest = resegNorm(enRest.slice(enFirst.length));
        zhRest = resegNorm(zhRest.slice(zhFirst.length));
        cuts++;
        if (cuts % 10 === 0 || cuts === totalCuts) {
          jobCardShow('全片重分句', `正在应用：${cuts}/${totalCuts} 处切分（${done + 1}/${picked.length} 行）…`,
            totalCuts ? (cuts / totalCuts) * 100 : null, '只拆行，不合并；逐词时间按切点分配');
          await new Promise(r => setTimeout(r, 0));   // 让出一帧，进度条能刷新
          if (!sameCtx()) return;
        }
      }
      if (ok) done++; else failed++;
    }
    if (!sameCtx()) return;
    /* 批量切分期间没有重建列表/播放器：这里统一收尾一次。 */
    rebuildItemsAndLanes(true, true);
    if (state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
    if (done && Projects && Projects.saveNow) await Projects.saveNow();
    if (!sameCtx()) return;
    resegEls.overlay.hidden = true;
    jobCardDone('全片重分句 · 完成', `已重分句：${done} 行${failed ? `（${failed} 行对不上原文，已跳过）` : ''}`, true);
    if (done) logOp('reseg', `LLM 语义重分句 ${done} 行`,
      '只拆行、不合并；逐词时间按切点原样分配给两半', '按语义/标点边界拆分过长行，中英在同一意思处对应');
  } catch (e) {
    if (sameCtx()) jobCardDone('全片重分句 · 失败', String((e && e.message) || e).slice(0, 160), false);
  } finally {
    if (sameCtx()) {
      resegBusy = false;
      resegSync();
    }
  }
}

/* ── 区域处理弹窗（区域重校对 / 区域重分句 共用，交互类似分段导入） ── */
const opRangeEls = {
  overlay: document.getElementById('op-range-overlay'),
  title: document.getElementById('op-range-title'),
  msg: document.getElementById('op-range-msg'),
  start: document.getElementById('op-range-start'),
  end: document.getElementById('op-range-end'),
  fromSel: document.getElementById('op-range-from-sel'),
  note: document.getElementById('op-range-note'),
  cancel: document.getElementById('op-range-cancel'),
  ok: document.getElementById('op-range-ok'),
};
let opRangeCb = null;
function opRangeClose() {
  if (opRangeEls.overlay) opRangeEls.overlay.hidden = true;
  opRangeCb = null;
}
function opRangeFillFromSel() {
  const r = timelineRegion();
  if (!r) {
    opRangeEls.note.textContent = '时间轴上还没有选区：按住 Ctrl 在时间轴上拖一段，或用下方输入框直接填时间';
    return;
  }
  opRangeEls.start.value = fmtTime(r.start);
  opRangeEls.end.value = fmtTime(r.end);
  opRangeEls.note.textContent = `已填入 ${fmtTime(r.start)}~${fmtTime(r.end)}，可修改`;
}
function opRangeParse() {
  const a = parseRegionTime(opRangeEls.start.value);
  const b = parseRegionTime(opRangeEls.end.value);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(b > a)) return null;
  return { start: a, end: b };
}
function openOpRangeDialog({ title, msg, okText, onOk }) {
  if (!opRangeEls.overlay) return;
  opRangeEls.title.textContent = title;
  opRangeEls.msg.textContent = msg || '选择要处理的时间范围（可直接输入时间，或用时间轴上的选区）。';
  opRangeEls.ok.textContent = okText || '确定';
  opRangeEls.start.value = '';
  opRangeEls.end.value = '';
  opRangeEls.note.textContent = '';
  opRangeCb = onOk || null;
  opRangeEls.overlay.hidden = false;
  opRangeFillFromSel();
  opRangeEls.start.focus();
}
function initOpRangeDialog() {
  if (!opRangeEls.overlay) return;
  opRangeEls.cancel.addEventListener('click', opRangeClose);
  opRangeEls.fromSel.addEventListener('click', opRangeFillFromSel);
  /* 点弹窗外的空白不关闭：用户常在时间轴上取选区，误点一下不该丢掉已填的时间。 */
  opRangeEls.ok.addEventListener('click', () => {
    const r = opRangeParse();
    if (!r) { opRangeEls.note.textContent = '时间格式无效，或结束时间不晚于开始时间'; return; }
    const cb = opRangeCb;
    opRangeClose();
    if (cb) cb(r);
  });
  [opRangeEls.start, opRangeEls.end].forEach((el) => el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); opRangeEls.ok.click(); }
    else if (e.key === 'Escape') { e.preventDefault(); opRangeClose(); }
  }));
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && opRangeEls.overlay && !opRangeEls.overlay.hidden) {
    e.preventDefault();
    opRangeClose();
  }
});

/* ── 高级字幕操作按钮的右键菜单：全片 / 区域（区域 = 时间轴选区） ── */
let opMenuEl = null;
function closeOpMenu() {
  if (opMenuEl) { opMenuEl.anchorButton?.setAttribute('aria-expanded', 'false'); opMenuEl.remove(); opMenuEl = null; }
}
function showOpMenu(x, y, items, anchor) {
  const toggleOff = anchor && opMenuEl?.anchorButton === anchor;
  closeOpMenu();
  if (toggleOff) return;
  const m = document.createElement('div');
  m.className = 'menu op-menu';
  m.innerHTML = items.map((it, i) =>
    `<button type="button" class="tl-menu-item" data-i="${i}" ${it.disabled ? 'disabled' : ''}>${escapeHtml(it.label)}</button>`).join('');
  document.body.appendChild(m);
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(6, Math.min(x, innerWidth - w - 8)) + 'px';
  m.style.top = Math.max(6, Math.min(y, innerHeight - h - 8)) + 'px';
  m.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.tl-menu-item');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    const it = items[Number(b.dataset.i)];
    closeOpMenu();
    if (it && !it.disabled && it.run) it.run();
  });
  opMenuEl = m;
  if (anchor) {
    anchor.setAttribute('aria-expanded', 'true');
    m.addEventListener('keydown', e => {
      if (e.key === 'Escape') anchor.focus();
      if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
      e.preventDefault();
      const buttons = [...m.querySelectorAll('button:enabled')];
      const step = e.key === 'ArrowDown' ? 1 : -1;
      buttons[(buttons.indexOf(e.target) + step + buttons.length) % buttons.length]?.focus();
    });
    m.addEventListener('focusout', e => {
      if (e.relatedTarget && e.relatedTarget !== anchor && !m.contains(e.relatedTarget) && opMenuEl === m) closeOpMenu();
    });
    m.anchorButton = anchor;
    m.querySelector('button:enabled')?.focus();
  }
}
document.addEventListener('pointerdown', (e) => {
  if (opMenuEl && !opMenuEl.contains(e.target) && !opMenuEl.anchorButton?.contains(e.target)) closeOpMenu();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeOpMenu(); });

function bindOpMenu(btn, build) {
  if (!btn) return;
  if (!window.androidRpc) {
    const group = document.createElement('div');
    group.className = 'sf-scope-action';
    const arrow = document.createElement('button');
    arrow.type = 'button';
    arrow.className = 'btn btn-mini';
    arrow.textContent = '▾';
    arrow.setAttribute('aria-expanded', 'false');
    arrow.title = t(btn === realignEls.btn ? '选择逐词校对范围' : '选择重分句范围');
    arrow.setAttribute('aria-label', arrow.title);
    btn.before(group);
    group.append(btn, arrow);
    arrow.addEventListener('click', () => {
      if (btn.disabled) return;
      const r = group.getBoundingClientRect();
      showOpMenu(r.left, r.bottom + 4, build(), arrow);
    });
    const sync = () => { arrow.disabled = btn.disabled; };
    sync();
    new MutationObserver(sync).observe(btn, { attributes: true, attributeFilter: ['disabled'] });
  }
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const items = build();
    if (items && items.length) showOpMenu(e.clientX, e.clientY, items);
  });
}
function makeButton(label, cls, run) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = t(label);
  b.addEventListener('click', run);
  return b;
}

function openOverlayDialog(id, titleText, descText, boxClass, buildBody) {
  let dlg = document.getElementById(id);
  if (!dlg) {
    dlg = document.createElement('div');
    dlg.id = id;
    dlg.className = 'sf-folder-dialog';
    dlg.hidden = true;
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    dlg.setAttribute('aria-labelledby', id + '-title');
    const box = document.createElement('div');
    box.className = 'sf-folder-box ' + boxClass;
    const head = document.createElement('div');
    head.className = 'sf-dialog-head';
    const title = document.createElement('h3');
    title.id = id + '-title';
    title.textContent = t(titleText);
    const closeBtn = makeButton('×', 'btn btn-mini sf-dialog-x', () => closeOverlayDialog(dlg));
    closeBtn.setAttribute('aria-label', t('关闭'));
    head.append(title, closeBtn);
    const body = document.createElement('div');
    body.className = 'sf-dialog-body';
    if (descText) {
      const desc = document.createElement('p');
      desc.className = 'sf-folder-desc';
      desc.textContent = t(descText);
      box.append(head, desc, body);
    } else {
      box.append(head, body);
    }
    const actions = document.createElement('div');
    actions.className = 'sf-folder-actions';
    const doneBtn = makeButton('关闭', 'btn', () => closeOverlayDialog(dlg));
    actions.append(doneBtn);
    box.append(actions);
    dlg.append(box);
    dlg.addEventListener('click', (e) => { if (e.target === dlg) closeOverlayDialog(dlg); });
    document.body.append(dlg);
    dlg._body = body;
    dlg._onKey = (e) => { if (e.key === 'Escape' && !dlg.hidden) { e.stopPropagation(); closeOverlayDialog(dlg); } };
  }
  buildBody(dlg._body, () => closeOverlayDialog(dlg));
  dlg.classList.remove('is-closing');
  dlg.hidden = false;
  document.addEventListener('keydown', dlg._onKey, true);
  dlg.querySelector('button:not(:disabled)')?.focus?.();
}

function closeOverlayDialog(dlg) {
  if (!dlg || dlg.hidden || dlg.classList.contains('is-closing')) return;
  document.removeEventListener('keydown', dlg._onKey, true);
  dlg.classList.add('is-closing');
  const finish = () => {
    dlg.classList.remove('is-closing');
    dlg.hidden = true;
  };
  setTimeout(finish, 130);
}

/** 桌面工作区共用原设置面板，让分栏、双屏及表单绑定继续使用原节点。 */
function initDesktopActions() {
  if (window.androidRpc) return;
  const byId = id => document.getElementById(id);
  const root = byId('tab-settings');
  const list = root.querySelector('.settings-list');
  // 保持紧凑的 4-Tab 结构（字幕 / 角色 / 设置 / 日志），避免过度拆解产生大面积留白。
  const advanced = byId('editor-advanced-actions');
  advanced.querySelector('.set-group-title').textContent = t('校对与处理');
  advanced.querySelector('.set-group-note').textContent = t('点击 ▾ 选择区域或筛选条件。单句修复和重新翻译可在字幕上右键操作。');
  const grid = advanced.querySelector('.editor-advanced-actions-grid');
  grid.querySelectorAll('.sf-action-heading').forEach(n => n.remove());
  for (const [heading, ids] of [
    ['时间与分句', ['btn-realign-full','btn-reseg-llm','btn-word-continuity','btn-refresh-subs']],
    ['内容与角色', ['btn-glossary-review','btn-diarize','btn-reflect','btn-region-import']],
  ]) {
    const label = document.createElement('strong');
    label.className = 'sf-action-heading';
    label.textContent = t(heading);
    grid.append(label);
    for (const id of ids) {
      const button = byId(id);
      if (!button) continue;
      grid.append(button.closest('.sf-scope-action') || button);
    }
  }
  // 保留 #ass-fx-group / #ass-style-group / #sf-preset-group 在管理方案与原有显隐状态中，
  // 避免 initDesktopActions 把 #ass-fx-group 从「管理方案 → 特效参数」里抽走。
  const picker = byId('sf-effect-picker');
  const kStyleBtn = byId('btn-k-style');
  const style = byId('ass-style-group');
  if (style && picker) style.before(picker);
  if (style && kStyleBtn) style.before(kStyleBtn);
  const timelineGroup = byId('sf-editor-timeline');
  const roleGroup = byId('sf-editor-roles');
  const follow = byId('sf-pref-follow');
  if (follow) {
    follow.checked = cbFollowToolbar.checked;
    const followRow = document.createElement('div');
    followRow.className = 'setting-row';
    const followName = document.createElement('span');
    followName.className = 'setting-name';
    followName.textContent = t('播放时跟随');
    followName.title = t('播放时字幕列表自动滚动到当前句');
    const sw = document.createElement('label');
    sw.className = 'switch';
    const slider = document.createElement('span');
    slider.className = 'switch-slider';
    const followVal = document.createElement('span');
    followVal.className = 'setting-val';
    const syncFollowUi = () => {
      follow.checked = cbFollowToolbar.checked;
      followVal.textContent = t(follow.checked ? '开' : '关');
    };
    follow.closest('.setting-row')?.remove();
    sw.append(follow, slider);
    followRow.append(followName, sw, followVal);
    syncFollowUi();
    cbFollowToolbar.addEventListener('change', syncFollowUi);
    follow.addEventListener('change', () => {
      cbFollowToolbar.checked = follow.checked;
      cbFollowToolbar.dispatchEvent(new Event('change', { bubbles: true }));
      followVal.textContent = t(follow.checked ? '开' : '关');
    });
    const noteEl = timelineGroup.querySelector('.set-group-note');
    if (noteEl) timelineGroup.insertBefore(followRow, noteEl);
    else timelineGroup.append(followRow);
  }
  const shortcutRow = document.createElement('div');
  shortcutRow.className = 'setting-row';
  const shortcutBtn = makeButton('查看快捷键', 'btn btn-mini', () => {
    openOverlayDialog('sf-shortcuts-dialog', '快捷键', '以下为编辑器当前固定快捷键。', 'sf-shortcuts-box', (body) => {
      const helpBtn = document.getElementById('sf-shortcuts');
      helpBtn?.click();
      const source = document.querySelector('#sf-help dl');
      body.replaceChildren();
      if (source) {
        const listEl = source.cloneNode(true);
        listEl.className = 'sf-shortcuts-list';
        body.append(listEl);
      } else {
        const p = document.createElement('p');
        p.className = 'sf-folder-desc';
        p.textContent = t('暂无可显示的快捷键列表。');
        body.append(p);
      }
    });
  });
  shortcutRow.append(shortcutBtn);
  timelineGroup?.append(shortcutRow);
  // 将导出区保留隐藏（顶部已有「导出字幕 ▾」），其余按工作流紧凑分组排入「设置」页：
  // 样式 → 校对与处理 → 时间轴与播放（即时反馈） → 角色 → 导入与音频 → 文本转换
  byId('sf-editor-export').hidden = true;
  const mediaGroup = byId('sf-editor-media');
  // 复用日志页签同款 .log-subtabs 分段条，将编辑器「设置」分为均衡的三段：
  // 外观与特效 / 校对与处理 / 工作区与媒体（既不堆在一页里，也不拆成空荡荡的独立顶栏 Tab）
  const SET_PANES = [
    ['look', '外观与特效', [picker, kStyleBtn, byId('sf-screen-overlay-group'), style, byId('sf-preset-group')]],
    ['proc', '校对与处理', [advanced, byId('word-convert-group'), roleGroup]],
    ['ws', '工作区与媒体', [timelineGroup, mediaGroup]],
  ];
  for (const [paneId, , items] of SET_PANES) {
    for (const el of items) {
      if (!el) continue;
      el.dataset.setPane = paneId;
      delete el.dataset.section;
      list.append(el);
    }
  }
  const subtabs = document.createElement('div');
  subtabs.className = 'log-subtabs sf-settings-subtabs';
  subtabs.setAttribute('role', 'tablist');
  subtabs.setAttribute('aria-label', t('设置分组'));
  const subtabBtns = new Map();
  const SET_PANE_KEY = 'sf-editor-set-pane';
  const selectSetPane = (paneId) => {
    const valid = SET_PANES.some(([id]) => id === paneId) ? paneId : 'look';
    if (list.dataset.setPane !== valid) list.scrollTop = 0;
    list.dataset.setPane = valid;
    for (const [id, btn] of subtabBtns) {
      const active = id === valid;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    try { localStorage.setItem(SET_PANE_KEY, valid); } catch {}
  };
  for (const [paneId, label] of SET_PANES) {
    const btn = makeButton(label, 'log-subtab', () => selectSetPane(paneId));
    btn.setAttribute('role', 'tab');
    btn.dataset.setPaneBtn = paneId;
    subtabBtns.set(paneId, btn);
    subtabs.append(btn);
  }
  const tabHead = root.querySelector(':scope > .tab-head');
  if (tabHead) {
    tabHead.hidden = true;
    tabHead.after(subtabs);
  } else root.prepend(subtabs);
  let savedPane = 'look';
  try { savedPane = localStorage.getItem(SET_PANE_KEY) || 'look'; } catch {}
  selectSetPane(savedPane);
  const oldNote = list.querySelector(':scope > .setting-note');
  if (oldNote) oldNote.hidden = true;

  const clear = byId('set-clear-roles');
  const roleMore = () => makeButton('角色操作 ▾', 'btn btn-mini', event => {
    const r = event.currentTarget.getBoundingClientRect();
    showOpMenu(r.left, r.bottom, [
      { label: t('角色标注设置'), run: () => { panel.showTab('settings'); selectSetPane('proc'); roleGroup?.scrollIntoView({ block: 'nearest' }); } },
      { label: t('清空所有角色标注…'), disabled: clear.disabled, run: () => clear.click() },
    ], event.currentTarget);
  });
  byId('tab-roles').querySelector('.tab-head').append(roleMore());
  byId('split-pane-head').append(roleMore());
  clear.closest('.setting-row').hidden = true;
  window.addEventListener('hashchange', () => {
    closeOpMenu();
    screenOverlayUI?.closeStage();
    closeOverlayDialog(byId('sf-shortcuts-dialog'));
    closeOverlayDialog(byId('sf-export-dialog'));
    closeOverlayDialog(byId('sf-realign-dialog'));
    closeOverlayDialog(byId('sf-reseg-dialog'));
  });

  // 两套编辑器共用放弃确认。切换设置分类仅隐藏面板，保留会话内表单。
  for (const [area, form, cancel] of [
    ['translate','st-scheme-drawer','#st-scheme-close,#st-drawer-cancel'],
    ['effects','st-effect-form','#st-effect-cancel'],
  ]) {
    const editor = byId(form);
    const host = byId('st-panel-' + area);
    host.addEventListener('click', event => {
      const target = event.target.closest(cancel);
      if (!target || !editor.dataset.changed || editor.hidden || editor.inert) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      panel.showConfirm('放弃未保存的修改？', '当前方案的修改将丢失。', '放弃修改', '继续编辑', () => {
        delete editor.dataset.changed;
        target.click();
      });
    },true);
  }

  // 合并「导出字幕」与下拉框为单个「导出」按钮，点击后弹出窗口显示全部导出选项；
  // 保留隐藏的 #btn-export 供 Ctrl+S 与内部快捷调用复用，不复制导出逻辑。
  const exportOpen = document.createElement('button');
  exportOpen.type = 'button';
  exportOpen.id = 'btn-export-open';
  exportOpen.className = 'btn btn-accent';
  exportOpen.title = t('导出字幕、视频或项目包');
  const exportIcon = btnExport.querySelector('svg');
  if (exportIcon) exportOpen.append(exportIcon.cloneNode(true));
  exportOpen.append(document.createTextNode(t('导出')));
  const syncExportOpenDisabled = () => { exportOpen.disabled = btnExport.disabled; };
  syncExportOpenDisabled();
  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncExportOpenDisabled).observe(btnExport, { attributes: true, attributeFilter: ['disabled'] });
  }
  exportOpen.addEventListener('click', () => {
    openOverlayDialog('sf-export-dialog', '导出', '选择要导出的内容格式。', 'sf-export-box', (body, close) => {
      body.replaceChildren();
      const ass = state.format === 'ass';
      const groups = [
        ['字幕文件', [
          [btnExport, '当前字幕', 'Ctrl+S', '导出当前格式，含逐词特效与样式方案', true],
          [btnExportZh, '仅中文', 'ASS', '只保留中文字幕轨', ass],
          [btnExportEn, '仅英文', 'ASS', '只保留英文字幕轨', ass],
          [btnExportClean, '无逐词特效', 'ASS', '去除逐词颜色标签，保留整句字幕', ass],
          [btnExportAdvanced, '按角色筛选…', 'ASS', '打开高级导出，按角色与轨道自定义', ass],
          [btnExportJson, '逐词 JSON', 'ASS', '导出词级时间戳数据', ass],
        ]],
        ['视频与项目', [
          [btnExportVideo, '导出视频…', '', '将当前字幕烧录进视频', !!state.project],
          [btnExportPack, '导出项目包', 'ZIP', '包含字幕、识别结果、译文与日志（不含视频）', !!state.project],
        ]],
      ];
      for (const [groupLabel, rows] of groups) {
        const sec = document.createElement('div');
        sec.className = 'sf-export-group';
        const heading = document.createElement('div');
        heading.className = 'sf-export-group-title';
        heading.textContent = t(groupLabel);
        sec.append(heading);
        const grid = document.createElement('div');
        grid.className = 'sf-export-grid';
        for (const [button, label, badge, desc, available] of rows) {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = 'sf-export-option';
          opt.disabled = !button || !available || button.disabled;
          const top = document.createElement('span');
          top.className = 'sf-export-option-head';
          const name = document.createElement('strong');
          name.textContent = t(label);
          top.append(name);
          if (badge) {
            const tag = document.createElement('span');
            tag.className = 'sf-export-badge';
            tag.textContent = badge;
            top.append(tag);
          }
          const sub = document.createElement('span');
          sub.className = 'sf-export-option-desc';
          sub.textContent = t(desc);
          opt.append(top, sub);
          opt.addEventListener('click', () => {
            if (opt.disabled) return;
            close();
            button.click();
          });
          grid.append(opt);
        }
        sec.append(grid);
        body.append(sec);
      }
    });
  });
  btnExport.hidden = true;
  btnExport.after(exportOpen);
  btnExportPack.hidden = true;

  for (const [button, label, run] of [
    [realignEls.btn, '逐词校对', beginRealignFull],
    [resegEls.btn, '重分句', resegOpen],
  ]) {
    const action = makeButton(label, 'rb-btn', () => {
      const region = timelineRegion();
      if (region && state.project && !button.disabled) run(region);
    });
    action.dataset.rangeAction = button.id;
    rbDelete.before(action);
  }
}

function openScopeChoiceDialog(id, title, desc, items) {
  openOverlayDialog(id, title, desc, 'sf-export-box', (body, close) => {
    body.replaceChildren();
    const grid = document.createElement('div');
    grid.className = 'sf-export-grid';
    for (const item of items) {
      const opt = document.createElement('button');
      opt.type = 'button';
      opt.className = 'sf-export-option';
      opt.disabled = !!item.disabled;
      const top = document.createElement('span');
      top.className = 'sf-export-option-head';
      const name = document.createElement('strong');
      name.textContent = t(item.label);
      top.append(name);
      opt.append(top);
      if (item.desc) {
        const note = document.createElement('span');
        note.className = 'sf-export-option-desc';
        note.textContent = t(item.desc);
        opt.append(note);
      }
      opt.addEventListener('click', () => { close(); item.run(); });
      grid.append(opt);
    }
    body.append(grid);
  });
}

function realignChoiceItems() {
  return [
    { label: '全片逐词重校对', desc: '重算整篇字幕的逐词时间戳，只改时间不改文本', run: () => beginRealignFull() },
    {
      label: '仅逐词异常的字幕…',
      desc: '只重排缺词 / 多词 / 词重叠的异常行',
      run: () => {
        const keys = wordAnomalyKeys();
        if (!keys.length) { toast('没有检测到逐词异常的字幕（缺词 / 多词 / 词重叠）', 4600); return; }
        panel.showConfirm('仅重校逐词异常行',
          `检测到 ${keys.length} 条逐词异常（缺词 / 多词 / 词重叠）。只重排这些行的逐词时间，其它行不动；完成后先给预览。开始？`,
          '开始校对', '取消', () => startRealignFull(null, { onlyKeys: keys }));
      },
    },
    {
      label: '区域逐词重校对…',
      desc: '手动指定时间范围，只重校区间内的逐词时间',
      run: () => openOpRangeDialog({
        title: '区域逐词重校对',
        okText: '开始校对',
        msg: '选择要重校对的区间：只改区间内句子的逐词时间，不改文本与整句起止。',
        onOk: (r) => beginRealignFull(r),
      }),
    },
  ];
}

function resegChoiceItems() {
  return [
    { label: '全片重分句', desc: '按语义拆分全片过长句子，先出预览再应用', run: () => resegOpen() },
    { label: '超长句重分句', desc: '只处理超长复合句，拆成 3~8 段更易阅读的短句', run: () => resegOpen(null, { xlong: true }) },
    {
      label: '区域重分句…',
      desc: '手动指定时间范围，只拆分区间内过长的行',
      run: () => openOpRangeDialog({
        title: '区域重分句',
        okText: '开始',
        msg: '选择要重分句的区间：只会拆分区间内过长的行，不合并、不跨行移动。',
        onOk: (r) => resegOpen(r),
      }),
    },
  ];
}

function initAdvancedOpMenus() {
  const realignBtn = document.getElementById('btn-realign-full');
  const resegBtn = document.getElementById('btn-reseg-llm');
  if (realignBtn) {
    realignBtn.addEventListener('click', () => {
      if (realignBtn.disabled) return;
      openScopeChoiceDialog('sf-realign-dialog', '全片逐词重校对', '选择要重校对的字幕范围。', realignChoiceItems());
    });
  }
  if (resegBtn) {
    resegBtn.addEventListener('click', () => {
      if (resegBtn.disabled) return;
      openScopeChoiceDialog('sf-reseg-dialog', '全片重分句', '选择要重新分句的字幕范围。', resegChoiceItems());
    });
  }
}

function initResegLLM() {
  if (!resegEls.btn || !resegEls.overlay) return;
  const closeReseg = () => {
    abortReseg();
    resegBusy = false;
    resegEls.overlay.hidden = true;
    resegSync();
  };
  if (resegEls.cancel) resegEls.cancel.addEventListener('click', closeReseg);
  if (resegEls.apply) resegEls.apply.addEventListener('click', resegApplyNow);
  if (resegEls.all) resegEls.all.addEventListener('change', () => {
    resegPlans.forEach(p => { p.picked = resegEls.all.checked; });
    resegRender();
    resegSync();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && resegEls.overlay && !resegEls.overlay.hidden) {
      e.preventDefault();
      closeReseg();
    }
  });
}

/** 与**上一个**字幕块合并: 时间取并集; 文本与词级时间交给纯函数 mergeRowParts(karaoke.js)。
 *  规则(用户定): 中文后段以**纯文本**并入且中文行**不造逐词切片**(否则每个词会被包一层绿高亮 ——
 *  用户报的「合句把颜色标签一起合上去」); 英文**不重排**词级时间, 只把上句末词的结束接到本句开始。
 *  做法: **就地改写上一条**, 只摘掉本条 —— 不能"删掉两条再 appendSentence":
 *  那个函数是在该样式最后一条事件之后插入, 样式被删空(例如只剩这两条)时会返回 null, 两条一起消失。 */
function mergeRowWithPrev(item) {
  if (!item) return false;
  panel.commitEdit();
  const row = item.ref;
  if (!row || !state.kar) return false;
  if (state.format !== 'ass' || !state.assDoc) { toast('合并只支持 ASS 特效字幕'); return false; }
  const rows = state.kar.rows;
  const i = rows.indexOf(row);
  if (i <= 0) { toast('这是第一条字幕，前面没有可合并的块'); return false; }
  const prev = rows[i - 1];

  const parts = mergeRowParts(prev, row);
  const start = parts.start, end = parts.end;
  const wasNew = state.newRows.has(prev) || state.newRows.has(row);

  removeItemData(item);                       // 只摘掉本条; 上一条保留下来就地改
  if (prev.zh) {
    applyAnchorSentence(prev.zh, start, end, parts.zhText || prev.zh.text);
    prev.zh.words = [];                       // 中文行只是整句: 不造词级时间/切片
  }
  if (prev.en) {
    applyWordSentence(prev.en, start, end, parts.enText || prev.en.text);
    // 用保留下来的真实词级时间**覆盖** recalcWords 的重排结果，然后按这些词重建切片。
    // 注意：applyWordSentence 已经重建过一次切片（用的是它自己重排出来的时间），事件数早已不是 1，
    // 所以这里不能再拿 events.length === 1 当守卫 —— 那会让覆盖白做（实测所有词被重排）。
    prev.en.words = parts.enWords;
    prev.en.events = state.assDoc.replaceEvents(prev.en.events, buildWordSpecs(prev.en));
  }
  prev.start = start;
  prev.end = end;
  if (wasNew) state.newRows.add(prev);
  refinalizeRow(prev);                        // 颜色/说话人与其它编辑路径一致地重算
  state.selected = null;
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  const ni = state.itemByRef.get(prev);       // 光标回到合并处, 方便继续往前并
  if (ni) { selectItem(ni, false); panel.startEdit(ni, 2); }
  toast(`已与上一条合并为一条字幕（${fmtTime(start)} → ${fmtTime(end)}）`, 2600);
  logOp('merge', `第 ${prev.no || '?'} 条 ← 合并第 ${row.no || '?'} 条`,
    `合并为 ${fmtTime(start)}~${fmtTime(end)}；中文以纯文本并入、英文保留真实词级时间`,
    '用户手动合并（Ctrl+退格）：两行本是同一句');
  return true;
}

panel.onSplitRow = (item, enText, caret) => {
  try { splitRowAt(item, enText, caret); }
  catch (e) { toast('分句失败: ' + ((e && e.message) || e), 4200); }
};
panel.onMergePrev = (item) => {
  try { mergeRowWithPrev(item); }
  catch (e) { toast('合并失败: ' + ((e && e.message) || e), 4200); }
};

/** 右键「重新翻译」: 取该条英文行 → LLM 翻译成中文 → 保留原行首标签(颜色/[角色])回填中文行 */
async function retranslateRow(item) {
  if (!item) return;
  const row = item.ref;
  if (!row || state.format !== 'ass' || !state.assDoc || !row.zh) return;
  const enText = String(row.en ? row.en.text : '').replace(/\s+/g, ' ').trim();
  if (!enText) { toast('这一条没有英文内容，无法翻译'); return; }
  const project = state.project, doc = state.assDoc, gen = subtitleWriteGeneration;
  toast('正在重新翻译该行…', 2400);
  try {
    const r = await fetch('/api/translate/one', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: enText })
    });
    const m = await r.json().catch(() => ({}));
    if (state.project !== project || state.assDoc !== doc || subtitleWriteGeneration !== gen) return;
    if (!r.ok || !m.zh) { toast('翻译失败: ' + (m.error || '空结果'), 4600); return; }
    if (!state.kar?.rows?.includes(row) || !row.zh || !row.zh.events?.length || !doc.events.includes(row.zh.events[0])) return;
    // 行首 {\c...} 颜色标签由 applyAnchorSentence 自动从原事件继承; 这里补回 [角色] 名字前缀
    const zhRaw = row.zh.text || '';
    const tagM = /^\s*(\{\\[^}]*\})*\s*(\[[^\]]+\]\s*)?/.exec(zhRaw);
    const tag = tagM ? tagM[0] : '';
    applyAnchorSentence(row.zh, row.start, row.end, (tag + m.zh).trim());
    assPlayer.updateNow(state.assDoc.serialize());
    rebuildItemsAndLanes(true, true);
    toast('已重新翻译该行');
    logOp('retranslate', `第 ${row.no || '?'} 条 ${fmtTime(row.start)}~${fmtTime(row.end)}`,
      `英文：「${enText.slice(0, 50)}」→ 中文：「${String(m.zh).slice(0, 50)}」`,
      '用户右键重新翻译该行（调用字幕翻译用的同一个模型）');
  } catch (e) {
    if (state.project === project && state.assDoc === doc && subtitleWriteGeneration === gen) {
      toast('翻译失败: ' + ((e && e.message) || e), 4600);
    }
  }
}
/* ═══════════ 逐词时间重对齐（切原片音频重新识别，取实测逐词位置） ═══════════
 *
 * 场景：某条字幕的**逐词时间戳糊了**（拖动过、或识别时把词边界摊平了），但文本是对的。
 * 做法：让服务端把这条字幕在**原片音频**里的那一段切出来、**重新识别**，
 *       用识别出来的**实测**词位置重排逐词时间。**只改逐词时间，绝不动文本。**
 *
 * ⚠ 历史（别再照旧文案理解）：这里原来是"把文本用 TTS 念一遍、再识别那段合成语音，
 *   把相对节奏按比例铺回原句"。那条路的时间戳**从来不是从原片量出来的**，而是按 TTS 的
 *   语速推出来的（实测与真实位置平均差 0.295s）；服务端已把 SAPI 合成连同 `ttsToWav`
 *   一起删掉（见 server.js 里 realignSince 那段说明）。前端这几句提示曾长期没跟上，
 *   用户看到的仍是"正在朗读并重新识别" —— 现在改掉了。
 *
 * 为什么值得单独做：逐词时间糊掉时，视频上的逐词高亮会跟读不对，
 * 但整句时间往往是对的 —— 重新识别整段代价大、还可能把正确的文本改坏。
 */
let realignBusy = false;
/* 同一时间只跑一条；正在跑时再右键别的句子进队列按顺序执行（2026-10-23 用户要求）。
 * 队列记的是 realignTargetKey + 文本 + 句时间，执行时**按 key 重新定位句子**：
 * 前一条重排会 rebuildItemsAndLanes 换掉句子对象，直接持有旧对象会把结果写丢。 */
const realignQueue = [];
let realignRunningKey = '';

/** 校验右键目标并整理成可排队的快照；不合法时已经 toast，返回 null。 */
function realignTargetFor(item) {
  /* 句子对象在 `item.ref` 上（`item.ref.en` / `item.ref.zh`），**不是** item.l1/l2。
   * ⚠ 这里踩过：item.l1/l2 是**文本字符串**（见 rebuildItemsAndLanes 里的 `l1: zhText`），
   *   于是 `item.l1.words` 永远 undefined —— 每条都误报"还没有逐词时间"。 */
  const row = item && item.ref;
  // 中英双行：逐词挂在**英文**那句上（中文是整句锚点句）
  const en = (row && row.en) || null;
  const hasWords = !!(en && Array.isArray(en.words) && en.words.length);
  if (!hasWords) {
    const canConvert = !!(en && en.style && state.kar && en.style === state.kar.wordStyle);
    toast(canConvert
      ? '这条还没有逐词时间。到左侧「设置」页最下方「逐词转换」里点「转逐词」，再回来重排'
      : '这条没有可重排的逐词轨（没有英文行，或英文样式不是逐词样式）', 7000);
    return null;
  }
  const text = String(en.text || '').trim();
  if (!text) { toast('这条没有英文文本，没法重排逐词时间', 4200); return null; }
  /* 用**句子**的时间而不是整行的时间：逐词时间必须落在句子自己的区间里。
   * （中英双行时整行区间可能比英文句略宽，用整行会把词铺出句子外。） */
  const start = Number(en.start), end = Number(en.end);
  if (!(end > start)) { toast('这条英文句的时间区间无效', 4200); return null; }
  return { pid: state.project.id, ref: row, key: realignTargetKey(en), text, start, end, no: (row && row.no) || '?' };
}

/** 排队/执行前把快照换回**当前**这一行的最新状态。
 *  排队的句子可能等几十秒；期间用户改了文本、挪了时间、甚至分句/合并。用旧快照去对齐
 *  会拿旧文本对音频（结果错位）或按旧 key 找不到行（"排队期间已改动"）。这里按行对象/
 *  开始时间/key 依次定位当前句子，返回最新文本与时间；行真的没了才返回 null。 */
function refreshRealignTarget(old) {
  const rows = (state.kar && state.kar.rows) || [];
  let row = old && old.ref ? (rows.indexOf(old.ref) !== -1 ? old.ref : null) : null;
  if (!row && old) row = rows.find(r => r.en && Math.abs(Number(r.en.start) - old.start) < 0.002) || null;
  if (!row && old) row = rows.find(r => r.en && realignTargetKey(r.en) === old.key) || null;
  const en = row && row.en;
  if (!en || !Array.isArray(en.words) || !en.words.length) return null;
  const text = String(en.text || '').trim();
  if (!text) return null;
  const start = Number(en.start), end = Number(en.end);
  if (!(end > start)) return null;
  const key = realignTargetKey(en);
  const changed = key !== old.key || Math.abs(start - old.start) > 0.002 || text !== old.text;
  return Object.assign({}, old, { ref: row, key, text, start, end, no: row.no || old.no, changed });
}

function syncRealignFailureMarks() {
  for (const lane of timeline.lanes) {
    for (const cue of lane.cues) cue.realignFailed = realignFailureKeys.size > 0 && !!cue.ref?.en && realignFailureKeys.has(realignTargetKey(cue.ref.en));
  }
  timeline._enterSprites = null; // Invalidate a still-active entrance animation's cached block outlines.
  timeline._enterSpriteKey = '';
  timeline.touch();
}

function realignRow(item, markFailure = false) {
  if (!state.project) { toast('重排逐词时间需要项目模式（要用项目里保存的音频与模型）', 4600); return; }
  const target = realignTargetFor(item);
  if (!target) return;
  target.markFailure = markFailure;
  if (realignBusy) {
    if (realignRunningKey === target.key
        || realignQueue.some(t => t.key === target.key || (target.ref && t.ref === target.ref))) {
      toast('这条已经在重排队列里了', 3000);
      return;
    }
    realignQueue.push(target);
    /* 第一条用"正在重排"提示，后面几条只说排队位置，别抢正在跑的那条的提示语。 */
    toast(`已加入队列：前面还有 ${realignQueue.length} 条，会自动接着重排`, 3400);
    return;
  }
  runRealign(target);
}

async function runRealign(queued) {
  /* 排队等待期间切了稿件：这条和它后面的队列都不再属于当前文档，直接作废。 */
  if (!state.project || state.project.id !== queued.pid) { realignQueue.length = 0; return; }
  /* 轮到它时按**最新状态**重取文本/时间（见 refreshRealignTarget）；行没了就跳过去。 */
  const target = refreshRealignTarget(queued);
  if (!target) {
    toast('排队期间这条字幕已改动或被删除，已跳过重排', 5200);
    const next = realignQueue.shift();
    if (next) {
      setTimeout(() => {
        if (state.project && state.project.id === next.pid) runRealign(next);
        else realignQueue.length = 0;
      }, 0);
    }
    return;
  }
  if (target.changed) toast('这条字幕在排队期间被改过，已按最新文本重排', 4200);
  const { pid, start, end, text } = target;
  const project = state.project, doc = state.assDoc, generation = subtitleWriteGeneration;
  const current = () => state.project === project && state.assDoc === doc && generation === subtitleWriteGeneration;
  realignBusy = true;
  realignRunningKey = target.key;
  const secs = (end - start).toFixed(1);
  jobCardShow('重排逐词时间', `正在用 Qwen3 对齐器重算（${secs} 秒）…`, null,
    '文本已确认，只重新量逐词时间；不跑 ASR、不改文本');
  try {
    const r = await fetch(`/api/projects/${pid}/realign`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocks: [{ text, start, end }] }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    if (!current()) return;
    const b = (j.blocks || [])[0];
    if (!b) throw new Error('服务端没有返回结果');
    if (!b.ok || !(b.words || []).length) {
      throw new Error(b.note || '这次对齐不可信，未改动');
    }
    /* 排队期间前面几条已经重建过文档 → 按 targetKey 找**当前**那句，不能写回旧对象。 */
    if (!await waitForSubtitleInput(pid, '重排逐词时间 · 等待写回', current)) return;
    const sent = state.kar && state.kar.sentences.find(s => realignTargetKey(s) === target.key);
    if (!sent) throw new Error('这条字幕的文本刚被改过，已跳过重排');
    const beforeWords = sent.words.length;
    /* 写回：**先剥掉原有的逐词高亮标签再写 words**。
     * 原文里每个词都带 `{\c...}` 标签，若把它拼进词表，
     * splitEnglishWords 会把标签当成词，切出来的片数就与词表对不上。 */
    const inner = text
      .replace(/\{\\[^}]*\}/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/[\u200b\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (String(sent.text || '').trim() !== inner) {
      throw new Error('这条字幕的文本刚被改过，已跳过重排');
    }
    sent.text = inner;                     // 文本内容不变，只是去掉渲染标签
    sent.words = b.words.map(w => ({ w: w.w, s: w.s, e: w.e }));
    sent.events = state.assDoc.replaceEvents(sent.events, buildWordSpecs(sent));
    realignFailureKeys.delete(target.key);
    rebuildItemsAndLanes(true, true);
    if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
    const msec = Math.round((end - start) * 1000);
    jobCardDone('重排逐词时间 · 完成',
      `${b.words.length} 个词已重排 · ${msec}ms 区间 · Qwen3 对齐器`, true);
    logOp('realign', `第 ${target.no} 条 ${fmtTime(start)}~${fmtTime(end)}`,
      `重排 ${b.words.length} 个词的逐词时间（文本未改动）`
      + `；旧值 ${beforeWords} 词`,
      `Qwen3-ForcedAligner：用已确认文本对原片音频做纯对齐（不跑 ASR、不改文本）`);
  } catch (e) {
    if (!current()) return;
    if (target.markFailure) {
      realignFailureKeys.add(target.key);
      syncRealignFailureMarks();
    }
    const msg = String((e && e.message) || e);
    jobCardDone('重排逐词时间 · 失败', msg.slice(0, 160), false);
    logOp('realign', `第 ${target.no} 条 ${fmtTime(start)}~${fmtTime(end)}`,
      '重排逐词时间失败，未改动', msg.slice(0, 200));
  } finally {
    if (generation === subtitleWriteGeneration) {
      realignBusy = false;
      realignRunningKey = '';
      const next = realignQueue.shift();
      if (next) {
        setTimeout(() => {
          if (generation !== subtitleWriteGeneration) return;
          if (state.project && state.project.id === next.pid) runRealign(next);
          else realignQueue.length = 0;
        }, 0);
      }
    }
  }
}

panel.onRealignCard = (item) => { realignRow(item); };
timeline.onRealign = (cue) => { realignRow(state.itemByRef.get(cue && cue.ref), true); };

function convertWordContinuity(row = null) {
  if (state.format !== 'ass' || !state.assDoc || !state.kar) return;
  const editSnap = panel.stashInlineEdit ? panel.stashInlineEdit() : null;
  const targets = row ? [row.en].filter(s => s && state.kar.sentences.includes(s)) : state.kar.sentences;
  const plans = targets.map(sent => ({ sent, words: continuousWordTimes(sent) })).filter(p => p.words);
  if (!plans.length) {
    if (panel.resumeInlineEdit) panel.resumeInlineEdit(editSnap);
    toast('未发现可转换的逐词间隙', 4000);
    return;
  }
  clearEditPreview(false);
  clearWordPreview(false);
  for (const { sent, words } of plans) {
    sent.words = words;
    sent.events = state.assDoc.replaceEvents(sent.events, buildWordSpecs(sent));
  }
  pendingPlaybackRows.clear();
  assPlayer.updateNow(state.assDoc.serialize());
  rebuildItemsAndLanes(true, true);
  if (panel.resumeInlineEdit) panel.resumeInlineEdit(editSnap);
  if (state.project) Projects.scheduleSave();
  logOp('adjust', '逐词连续性转换', `已转换 ${plans.length} 句`);
  toast(`已转换 ${plans.length} 句逐词时间为连续高亮`, 4200);
}
if (btnWordContinuity) btnWordContinuity.addEventListener('click', () => convertWordContinuity());
timeline.onWordContinuity = convertWordContinuity;
panel.onWordContinuity = convertWordContinuity;
panel.onPosition = timeline.onPosition = row => {
  const doc = state.assDoc;
  if (state.format !== 'ass' || !doc || !(row?.zh || row?.en)) return toast(t('位置调整需要 ASS 字幕'));
  clearEditPreview(false);
  clearWordPreview(false);
  openPosition({
    doc, row, rows: state.kar.rows, order: state.zhEnOrder, video, player: assPlayer, seek: requestSeek, t, toast,
    current: () => state.assDoc === doc && state.kar?.rows.includes(row),
    save: all => {
      rebuildItemsAndLanes(true, true);
      logOp('adjust', t('字幕位置'), all ? t('应用于全部字幕') : '#' + row.no);
    }
  });
};

/* ═══════════ 全片逐词重校对 ═══════════
 *
 * 与上面的「重排逐词时间」是一套东西，区别只在于**批量**：
 *   · 单条重排：用户自己发现"这句的词时间不对"，右键点名改。
 *   · 全片重校对：用 Qwen3-ForcedAligner 把全片已确认文本逐句重新量时间，出预览供勾选。
 *
 * 硬约束同单条：**只改逐词时间戳**，不动文本、不动整句起止。
 *
 * 为什么走后台作业 + 轮询：全片几千句对齐，同步请求必超时。
 */
var realignEls = {
  overlay: document.getElementById('realign-overlay'),
  msg: document.getElementById('realign-msg'),
  summary: document.getElementById('realign-summary'),
  allWrap: document.getElementById('realign-all-wrap'),
  all: document.getElementById('realign-all'),
  allNote: document.getElementById('realign-all-note'),
  list: document.getElementById('realign-list'),
  cancel: document.getElementById('realign-cancel'),
  reload: document.getElementById('realign-reload'),
  apply: document.getElementById('realign-apply'),
  btn: document.getElementById('btn-realign-full'),
};
let realignData = null;          // { items, threshold, total, usable, repair }
let realignPicked = new Set();   // 勾选的 items 下标
/* 这一轮只重校「逐词异常行」：应用时允许把缺词/多词的行按对齐结果的词序列修好，
 * 不再要求新词数等于旧的（异常行本来就对不上，否则永远应用不了）。 */
let realignRepair = false;
/* 用户**手动取消勾选**过的达标项 —— 改门槛重判时不要把它们的勾自动加回来。
 * 每次开新一轮重校对会清空。 */
let realignUnpicked = new Set();
let realignRunning = false;
let realignPollTimer = 0;
let realignPid = '';             // 正在跑/刚跑完的作业所属项目（切换稿件时要停掉它）

/* ── 「已校对」标签：哪些行不参与全片逐词重校对 ─────────────────────
 * 存在 project.json 的 `realignSkip`（开始秒 toFixed(3)）。编辑过的行默认打上标签，
 * 点卡片左下角的标签可以手动切换；全片重校对在服务端按这个列表跳过。 */
function realignSkipKeyOf(row) { return Number(row && row.start).toFixed(3); }
function realignSkipSet() {
  const m = state.project && state.project.meta;
  return new Set((m && Array.isArray(m.realignSkip) ? m.realignSkip : []).map(String));
}
function isRealignSkipped(row) {
  return !!row && realignSkipSet().has(realignSkipKeyOf(row));
}
let realignSkipSaveTimer = 0;
function saveRealignSkip() {
  clearTimeout(realignSkipSaveTimer);
  realignSkipSaveTimer = setTimeout(() => {
    const p = state.project;
    if (!p) return;
    fetch(`/api/projects/${p.id}/realign-skip`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skip: [...realignSkipSet()] }),
    }).catch(() => {});
  }, 350);
}
function setRealignSkip(row, on) {
  const p = state.project;
  if (!p || !p.meta) { toast('需要项目模式才能记住这个标签', 3600); return; }
  const k = realignSkipKeyOf(row);
  const set = realignSkipSet();
  if (on) set.add(k); else set.delete(k);
  p.meta.realignSkip = [...set];
  saveRealignSkip();
}
/** 手动操作过的行默认打上「已校对」；由 rebuildItemsAndLanes 在重建条目后调用。
 *  不只比文本：逐词时间、整句起止、说话人、样式变化都算手动改过（用户要求
 *  “任何手动操作都点亮逐词校对”）。行对象身份用 WeakMap 保持，起点变了也能追踪，
 *  并把 realignSkip 从旧开始时间迁移到新开始时间。 */
let realignTextSig = new Map();
let realignRowSig = new WeakMap();
let realignRowStart = new WeakMap();
function resetRealignSignatures() {
  realignTextSig = new Map();
  realignRowSig = new WeakMap();
  realignRowStart = new WeakMap();
}
function realignRowSignature(it) {
  const row = it.ref && typeof it.ref === 'object' ? it.ref : null;
  const wordSig = part => (part && Array.isArray(part.words)
    ? part.words.map(w => `${w.w || ''}\u0001${Number(w.s).toFixed(3)}\u0001${Number(w.e).toFixed(3)}`).join('\u0002')
    : '');
  return JSON.stringify([
    it.l1 || '', it.l2 || '', Number(it.start).toFixed(3), Number(it.end).toFixed(3),
    row && row.start != null ? Number(row.start).toFixed(3) : '',
    row && row.end != null ? Number(row.end).toFixed(3) : '',
    row && row.zh ? speakerTagOf(row.zh) : '', row && row.en ? speakerTagOf(row.en) : '',
    row && row.zh ? row.zh.style : '', row && row.en ? row.en.style : '',
    row && row.zh ? row.zh.color : '', row && row.en ? row.en.color : '',
    wordSig(row && row.zh), wordSig(row && row.en),
  ]);
}
function markEditedRealignRows(items) {
  if (!state.project || !state.project.meta) { resetRealignSignatures(); return new Set(); }
  const next = new Map();
  const set = realignSkipSet();
  const marked = new Set();
  for (const it of items) {
    const k = Number(it.start).toFixed(3);
    const row = it.ref && typeof it.ref === 'object' ? it.ref : null;
    const sig = realignRowSignature(it);
    const textSig = String(it.l1 || '') + '\u0000' + String(it.l2 || '');
    if (row) {
      const oldKey = realignRowStart.get(row);
      if (oldKey && oldKey !== k && set.has(oldKey)) {
        set.delete(oldKey); set.add(k); marked.add(k);
      }
      const prev = realignRowSig.get(row);
      if (prev !== undefined && prev !== sig && !set.has(k)) { set.add(k); marked.add(k); }
      realignRowSig.set(row, sig);
      realignRowStart.set(row, k);
    } else {
      const prev = realignTextSig.get(k);
      if (prev !== undefined && prev !== textSig && !set.has(k)) { set.add(k); marked.add(k); }
    }
    next.set(k, textSig);
  }
  realignTextSig = next;
  if (marked.size) {
    state.project.meta.realignSkip = [...set];
    saveRealignSkip();
  }
  return marked;
}

function realignShow(show) {
  if (realignEls.overlay) realignEls.overlay.hidden = !show;
}

/** 请求服务端停止当前重校对作业（worker 会被 taskkill /T 收掉）。 */
function cancelRealignJob() {
  const pid = realignPid || (state.project && state.project.id);
  if (!pid) return;
  fetch(`/api/projects/${pid}/realign-full-cancel`, { method: 'POST' }).catch(() => {});
}

function renderRealignList() {
  const box = realignEls.list;
  if (!box || !realignData) return;
  const its = realignData.items || [];
  const toAss = !!realignData.srtToAss;
  box.innerHTML = its.map((it, k) => {
    const picked = realignPicked.has(k);
    const off = !it.ok;
    const offNote = toAss
      ? '对齐器没有给出有效时间，这行会按句内时长平均分配'
      : '对齐器没有给出有效时间，会保留原逐词时间';
    return `<label class="reflect-item${off ? ' is-off' : ''}${picked ? ' is-on' : ''}" data-k="${k}"`
      + ` title="${off ? offNote : '勾选后应用它的新逐词时间'}">`
      + `<input type="checkbox" data-k="${k}"${picked ? ' checked' : ''}${off ? ' disabled' : ''}>`
      + `<span class="ri-body">`
      + `<span class="ri-head">`
      + `<span class="cc-chip ${off ? 'chip-conf-low' : 'chip-l1'}">${off ? '对齐失败' : 'Qwen3 已对齐'}</span>`
      + `<span class="ri-range">${escapeHtml(it.target || '')} · ${fmtTime(it.start)} ~ ${fmtTime(it.end)}</span>`
      + `<span class="ri-range">${(it.words || []).length} 词</span>`
      + `</span>`
      + `<span class="ri-text">${escapeHtml(String(it.text || '').slice(0, 140))}</span>`
      + (it.note ? `<span class="ri-reason">${escapeHtml(it.note)}</span>` : '')
      + `</span></label>`;
  }).join('');
}

function syncRealignApply() {
  const n = realignPicked.size;
  const toAss = !!(realignData && realignData.srtToAss);
  if (realignEls.apply) {
    realignEls.apply.disabled = n === 0;
    realignEls.apply.textContent = n
      ? (toAss ? `生成逐词 ASS（已对齐 ${n} 句）` : `应用选中项（${n} 句）`)
      : (toAss ? '生成逐词 ASS' : '应用选中项');
  }
  if (realignEls.all) {
    const usable = (realignData && realignData.items || []).filter(i => i.ok).length;
    realignEls.all.checked = usable > 0 && n === usable;
  }
}

/** 切换稿件时把重校对浮层整个收掉并清空数据。
 *
 * 为什么要它：浮层里的清单与"应用选中项（N 句）"都是**按稿件**的，而轮询在发现
 * `state.project.id` 变了时只是 `return`（见 pollRealignFull 的守卫）—— 什么都不会清。
 * 于是从 A 稿切到 B 稿、浮层还开着时，界面上留着 A 的 3927 句数据（用户实测反馈）。
 * 由 project.js 的 openProject() 调（与 __notesReload 同一套路）。 */
function resetRealignForProjectSwitch() {
  realignFailureKeys.clear();
  subtitleWriteGeneration++;
  reRecogQueue.length = 0;
  reRecogActive = null;
  reRecogBusy = false;
  stopRerecogPoll();
  timeline.reRecogRegion = null;
  timeline.touch();
  realignBusy = false;
  reflectApplying = false;
  if (reflectCtrl) { reflectCtrl.abort(); reflectCtrl = null; }
  reflectData = null;
  reflectPicked = new Set();
  reflectShow(false);
  if (reflectEls.btn) reflectEls.btn.disabled = !state.project;
  abortReseg();
  resegPid = '';
  resegRows = [];
  resegPlans = [];
  resegBusy = false;
  if (resegEls.overlay) resegEls.overlay.hidden = true;
  resegSync();
  if (typeof window.__glossaryReset === 'function') window.__glossaryReset();
  /* 切稿前先把旧项目的后台对齐停掉；否则它继续占着 GPU，用户还以为已经关了。 */
  if (realignRunning && realignPid) cancelRealignJob();
  resetRealignSignatures();                 // 换稿后签名表作废（开始时间会撞车）
  realignQueue.length = 0;                  // 旧稿件的单条重排队列跟着作废
  realignRunningKey = '';
  clearTimeout(realignPollTimer);
  realignRunning = false;
  realignData = null;
  realignRepair = false;
  realignPicked = new Set();
  realignUnpicked = new Set();
  realignShow(false);
  if (realignEls.list) { realignEls.list.hidden = true; realignEls.list.innerHTML = ''; }
  if (realignEls.summary) realignEls.summary.hidden = true;
  if (realignEls.allWrap) realignEls.allWrap.hidden = true;
  if (realignEls.reload) realignEls.reload.hidden = true;
  if (realignEls.cancel) realignEls.cancel.textContent = '关闭';
  if (realignEls.msg) realignEls.msg.textContent = '正在用 Qwen3 对齐器逐句重算时间…';
  syncRealignApply();                       // 按钮回到"应用选中项"、禁用
  if (realignEls.btn) realignEls.btn.disabled = !state.project;
  realignPid = '';
  // 说话人分离的轮询也要断掉，否则切到 B 稿后还会用 A 的作业结果改 B 的字幕
  if (diarizeRunning && diarizePid) {
    fetch(`/api/projects/${diarizePid}/diarize-cancel`, { method: 'POST' }).catch(() => {});
  }
  clearTimeout(diarizePollTimer);
  diarizeRunning = false;
  diarizePid = '';
  if (btnDiarize) btnDiarize.disabled = !state.project;
  // 「打开稿件」的卡不归这里管：它要一直挂到解析结束。
  // 在这里无脑收掉的话，卡正好在**最慢的那一步**（同步解析）开始时消失，等于没加。
  if (jobCardOwner !== 'open') jobCardHide();
}
window.__realignReset = resetRealignForProjectSwitch;
/* 打开项目时 routeSub() 会先建一次条目（那时 state.project 还没换成新项目，
 * isRealignSkipped 读不到 realignSkip）→ 换好 state.project 后再重建一次，标签才准。 */
window.__realignRefresh = () => {
  if (!state.project) return;
  resetRealignSignatures();
  rebuildItemsAndLanes(true);
};

function realignFinishUi() {
  realignRunning = false;
  clearTimeout(realignPollTimer);
  if (realignEls.btn) realignEls.btn.disabled = !state.project;
  if (realignEls.reload) realignEls.reload.hidden = false;
  if (realignEls.cancel) realignEls.cancel.textContent = '关闭';
}

/** 轮询后台作业 */
function pollRealignFull(pid) {
  clearTimeout(realignPollTimer);
  realignPollTimer = setTimeout(async () => {
    if (!realignRunning || realignPid !== pid) return;
    if (!state.project || state.project.id !== pid) return;
    try {
      const r = await fetch(`/api/projects/${pid}/realign-full`, { signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      const job = j.job;
      if (!job) { realignFinishUi(); return; }
      if (realignEls.msg) {
        realignEls.msg.textContent = `${job.msg || '处理中…'}（${job.pct || 0}%）`;
      }
      jobCardShow('全片逐词重校对', job.msg || '处理中…', job.pct, 'Qwen3 对齐器逐句重算；不跑 ASR、不改文本');
      if (job.status === 'running' || job.status === 'pending') {
        pollRealignFull(pid);
        return;
      }
      realignFinishUi();
      if (job.status === 'canceled') {
        if (realignEls.msg) realignEls.msg.textContent = '已停止';
        jobCardDone('全片逐词重校对 · 已停止', '已停止；结果未应用', false);
        return;
      }
      if (job.status === 'error') {
        if (realignEls.msg) realignEls.msg.textContent = '失败：' + (job.error || '');
        jobCardDone('全片逐词重校对 · 失败', String(job.error || '未知错误').slice(0, 160), false);
        return;
      }
      jobCardHide();
      showRealignResult(job);
    } catch (e) {
      if (realignEls.msg) realignEls.msg.textContent = '轮询失败：' + ((e && e.message) || e);
      realignFinishUi();
      jobCardDone('全片逐词重校对 · 失败', '轮询失败：' + ((e && e.message) || e), false);
    }
  }, 900);
}

function showRealignResult(job) {
  const items = job.items || [];
  const toAss = job.sourceFormat === 'srt';
  realignData = { items, total: job.total || items.length, usable: job.usable || 0, srtToAss: toAss,
    repair: !!realignRepair && !toAss };
  realignPicked = new Set(items.map((it, k) => (it.ok ? k : -1)).filter(k => k >= 0));
  realignUnpicked = new Set();
  if (realignEls.allWrap) realignEls.allWrap.hidden = false;
  if (realignEls.allNote) {
    realignEls.allNote.textContent = toAss
      ? '把 SRT 转成逐词 ASS：勾选的行用 Qwen3 对齐时间，未勾选/失败的行按句内时长平均分配；文本与整句起止不变'
      : '只改逐词时间戳，文本与整句时间不动';
  }
  if (realignEls.list) realignEls.list.hidden = false;
  if (realignEls.msg) {
    realignEls.msg.textContent = toAss
      ? '对齐完成，确认后生成逐词 ASS（项目字幕切换为 ASS，原 SRT 文件保留）'
      : '对齐完成，确认后应用（失败项保留原时间）';
  }
  if (realignEls.summary) {
    realignEls.summary.hidden = false;
    realignEls.summary.textContent = `共 ${realignData.total} 句：`
      + `${realignData.usable} 句已对齐、${realignData.total - realignData.usable} 句失败`
      + (toAss ? '（失败行按句内时长分配）' : '（保留原样）');
  }
  renderRealignList();
  syncRealignApply();
}

/** 时间轴选区 → 区域对象（没有有效选区返回 null）。 */
function timelineRegion() {
  const sel = timeline.rangeSel;
  if (!sel || !(sel.b > sel.a)) return null;
  return { start: sel.a, end: sel.b };
}

/** 逐词异常的行（缺词/多词/重叠）：返回开始时间键，供「仅异常行重校对」用。 */
function wordAnomalyKeys() {
  const keys = [];
  for (const it of state.items || []) {
    if (!it || !it.ref) continue;
    const reason = String(it.badReason || '');
    const bad = (it.enWordCount > 0 && it.enWordCount !== it.enTokenCount)
      || it.enOverlap
      || reason.includes('逐词');
    if (bad) keys.push(Number(it.start).toFixed(3));
  }
  return keys;
}

/** 按钮入口：先二次确认再跑。SRT 与 ASS 的说明不同（前者会把整份稿件转成逐词 ASS）。
 *  region 传时间轴选区对象时只重校对该区间。 */
function beginRealignFull(region) {
  /* 只在拿到真正的区间对象时才按区域处理：按钮的 click 会把 MouseEvent 传进来。 */
  const rg = region && Number.isFinite(Number(region.start)) && Number.isFinite(Number(region.end))
    ? { start: Number(region.start), end: Number(region.end) } : null;
  if (realignRunning) { toast('全片重校对已经在跑了', 3200); return; }
  if (!state.project) { toast('全片重校对需要项目模式', 4200); return; }
  const toAss = state.format === 'srt';
  const where = rg ? `区间 ${fmtTime(rg.start)}~${fmtTime(rg.end)}` : '全片';
  const msg = (toAss
    ? '当前稿件是没有逐词时间的 SRT。将用 Qwen3 对齐器按每行英文原文对齐，生成逐词 ASS（原 SRT 文件保留，项目字幕改为新的 ASS）。'
      + '完成后先给预览，勾选后才会写入。'
    : '将用 Qwen3 对齐器把已确认的文本逐句重新对齐：只改逐词时间，不改文本与整句起止。'
      + '完成后先给预览，勾选后才会写入。') + `\n\n范围：${where}。开始？`;
  panel.showConfirm(rg ? '区域逐词重校对' : '全片逐词重校对', msg, '开始校对', '取消', () => {
    startRealignFull(rg);
  });
}

async function startRealignFull(region, opts) {
  if (realignRunning) { toast('全片重校对已经在跑了', 3200); return; }
  if (!state.project) { toast('全片重校对需要项目模式', 4200); return; }
  const onlyKeys = (opts && Array.isArray(opts.onlyKeys) && opts.onlyKeys.length) ? opts.onlyKeys : null;
  realignRepair = !!onlyKeys;
  const pid = state.project.id;
  const allowSrtToAss = state.format === 'srt';
  realignRunning = true;
  realignPid = pid;
  if (realignEls.btn) realignEls.btn.disabled = true;
  if (realignEls.cancel) realignEls.cancel.textContent = '停止';
  realignData = null;
  realignPicked = new Set();
  realignUnpicked = new Set();
  if (realignEls.list) { realignEls.list.hidden = true; realignEls.list.innerHTML = ''; }
  if (realignEls.summary) realignEls.summary.hidden = true;
  if (realignEls.allWrap) realignEls.allWrap.hidden = true;
  if (realignEls.reload) realignEls.reload.hidden = true;
  if (realignEls.apply) realignEls.apply.disabled = true;
  /* ⚠ 这里必须**刷新按钮文案**，不能只 disabled。
   *  syncRealignApply() 才是唯一改这句文案的地方（`应用选中项（N 句）`），而它只在
   *  勾选变化/门槛变化/出结果时被调。上面虽然把 realignPicked 清空了，却没重画按钮，
   *  于是上一轮的句数会留在按钮上 —— 用户实测："预览里是 1/45 句，右下角按钮还写着
   *  （3927 句）"，那 3927 是**上一个稿件**的数字。 */
  syncRealignApply();
  if (realignEls.msg) realignEls.msg.textContent = '正在启动…';
  realignShow(true);
  jobCardShow('全片逐词重校对', '正在启动…', null, 'Qwen3 对齐器逐句重算；不跑 ASR、不改文本');
  try {
    await Projects.flushSave();
    if (!state.project || state.project.id !== pid) return;
    const r = await fetch(`/api/projects/${pid}/realign-full`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowSrtToAss, region: region || null, onlyKeys: onlyKeys || null }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    pollRealignFull(pid);
  } catch (e) {
    realignFinishUi();
    const msg = String((e && e.message) || e);
    if (realignEls.msg) realignEls.msg.textContent = '无法开始：' + msg;
    jobCardDone('全片逐词重校对 · 失败', '无法开始：' + msg, false);
  }
}

/** 应用选中项：**只写逐词时间**（文本与整句起止都不碰） */
let realignApplying = false;
async function applyRealignFull() {
  if (realignApplying || !realignData || !state.project) return;
  const picks = [...realignPicked].filter(k => realignData.items[k] && realignData.items[k].ok);
  if (!picks.length) return;
  const pid = state.project.id;
  /* SRT → 逐词 ASS：写入必须由服务端做（要生成整份新字幕文件），
   * 前端只把勾选的行交回去，然后重新打开项目让编辑器载入新的 ASS。 */
  if (realignData.srtToAss) return applySrtRealignToAss(pid, picks);
  realignApplying = true;
  if (realignEls.apply) realignEls.apply.disabled = true;
  try {
    const dataAtStart = realignData;
    if (!await waitForSubtitleInput(pid, '逐词重校对 · 等待写回', () => realignData === dataAtStart)) return;
    /* ⚠ **不能**拿 item.index 直接索引 state.kar.sentences：
     *   服务端返回的 index 是它那边的句子序号，而它解析出的句子集合与前端
     *   analyzeKaraoke 的**不一样** —— 实测导入 ASS 的稿件：
     *     前端 11947 句（中英**交替**：英文、中文、英文、中文…）
     *     服务端 4892 句（**只有英文** —— 中文整句锚点句不参与重校对）
     *   两边下标从第 1 条起就错开了，按下标改会**改到别的句子**（实测核对过）。
     *   所以这里一律按「开始时间 + 文本」定位 —— 这两个字段服务端都返回了。 */
    const doc = state.assDoc, project = state.project, data = realignData;
    const snapshot = doc.serialize();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
    const revision = [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
    if (state.project !== project || state.assDoc !== doc || realignData !== data || doc.serialize() !== snapshot) {
      return;
    }
    if (!await waitForSubtitleInput(pid, '逐词重校对 · 等待写回', () => state.assDoc === doc && realignData === data)) return;
    if (doc.serialize() !== snapshot) return;
    const { changed: n, skipped: miss } = applyRealignItems(doc, state.kar, picks.map(k => data.items[k]),
      { projectId: pid, revision, repairWords: !!data.repair });
    const detail = picks.map(k => `${fmtTime(data.items[k].start)} · ${(data.items[k].words || []).length} 词`).join('、');
    rebuildItemsAndLanes(true, true);
    if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
    if (state.project && state.project.id === pid && Projects && Projects.scheduleSave) {
      Projects.scheduleSave();
    }
    /* 一条都没写进去时不要假装成功并收起预览：告诉用户为什么，保留清单让他重试/核对。 */
    if (!n) {
      toast(`没有可应用的行：${miss || picks.length} 句与当前字幕对不上（文本/时间/逐词可能已改动），已跳过；文本未改动`, 7200);
      logOp('realign', '全片逐词重校对：未应用',
        `对齐结果与当前字幕的文本/时间/逐词序列不一致，${miss || picks.length} 句全部跳过（文本未改动）`,
        'Qwen3-ForcedAligner 纯对齐；若字幕刚被改过，请重新跑一次重校对');
      return;
    }
    toast(`已重排 ${n} 句的逐词时间${miss ? `（${miss} 句没对上，已跳过）` : ''}（文本未改动）`, 6200);
    logOp('realign', `全片逐词重校对：应用 ${n} 句`,
      `重排了 ${n} 句的逐词时间（文本与整句时间未改动）`,
      `Qwen3-ForcedAligner 纯对齐（不跑 ASR）；成功 ${realignData.usable}/${realignData.total} 句。示例：${detail}`);
    realignShow(false);
  } catch (e) {
    toast('应用失败：' + ((e && e.message) || e), 6600);
  } finally {
    realignApplying = false;
    syncRealignApply();
    if (realignEls.btn) realignEls.btn.disabled = !state.project;
  }
}

/** 应用 SRT 重校对结果：服务端把它写成逐词 ASS，然后重新载入项目（编辑器切到 ASS 模式）。 */
async function applySrtRealignToAss(pid, picks) {
  if (realignApplying || !realignData || !state.project) return;
  realignApplying = true;
  if (realignEls.apply) realignEls.apply.disabled = true;
  try {
    /* 这条路径会整份重新载入项目：先把正在输入的文本提交并落盘，别让它随重载丢掉。 */
    if (panel.stashInlineEdit) panel.stashInlineEdit();
    if (Projects && Projects.flushSave) await Projects.flushSave();
    const keys = picks.map(k => realignData.items[k].targetKey).filter(Boolean);
    const r = await fetch(`/api/projects/${pid}/realign-full-apply`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    toast(`已生成逐词 ASS：${j.total || 0} 行（${j.applied || 0} 行由 Qwen3 对齐）`, 7200);
    logOp('realign', 'SRT → 逐词 ASS',
      `已生成 ${j.total || 0} 行逐词 ASS（${j.applied || 0} 行用 Qwen3 对齐，其余按句内时长分配）`,
      '原 SRT 文件保留；项目字幕切换为新的 subtitle.ass');
    realignShow(false);
    if (state.project && state.project.id === pid) await Projects.openProject(pid);
  } catch (e) {
    toast('生成逐词 ASS 失败：' + ((e && e.message) || e), 6600);
  } finally {
    realignApplying = false;
    syncRealignApply();
    if (realignEls.btn) realignEls.btn.disabled = !state.project;
  }
}

if (realignEls.cancel) realignEls.cancel.addEventListener('click', () => {
  /* 运行中这个按钮是「停止」：关闭浮层的同时把后台 worker 也停掉，别让它继续占 GPU。 */
  if (realignRunning) {
    cancelRealignJob();
    realignFinishUi();
    jobCardHide();
  }
  realignShow(false);
});
if (realignEls.reload) realignEls.reload.addEventListener('click', () => startRealignFull());
if (realignEls.apply) realignEls.apply.addEventListener('click', applyRealignFull);
if (realignEls.list) {
  realignEls.list.addEventListener('change', (e) => {
    const lab = e.target.closest('.reflect-item');
    if (!lab) return;
    const k = Number(lab.dataset.k);
    if (e.target.checked) { realignPicked.add(k); realignUnpicked.delete(k); }
    else { realignPicked.delete(k); realignUnpicked.add(k); }
    lab.classList.toggle('is-on', e.target.checked);
    syncRealignApply();
  });
}
if (realignEls.all) {
  realignEls.all.addEventListener('change', () => {
    if (!realignData) return;
    realignPicked = realignEls.all.checked
      ? new Set(realignData.items.map((it, k) => (it.ok ? k : -1)).filter(k => k >= 0))
      : new Set();
    renderRealignList();
    syncRealignApply();
  });
}

/* ═══════════ 说话人分离（高级字幕操作） ═══════════
 *
 * 初稿创建时没勾「区分说话人」的稿件，事后想补角色标注：只跑本机分离模型，
 * 把每句的说话人写进 Name 栏/中文行行首 [SPKn] 和角色色（沿用编辑器现有的角色逻辑）。
 * **只改角色标注**，不碰文本、整句时间、逐词时间。
 *
 * 先二次确认；长音频分离很慢，进度走右下角作业卡（服务端后台跑 + 轮询）。
 */
let diarizePollTimer = 0;
let diarizeRunning = false;
let diarizePid = '';

function diarizeFinishUi() {
  diarizeRunning = false;
  clearTimeout(diarizePollTimer);
  diarizePid = '';
  if (btnDiarize) btnDiarize.disabled = !state.project;
}

/** 停止正在跑的长音频说话人分离（服务端 taskkill worker）。 */
function cancelDiarizeJob() {
  const pid = diarizePid || (state.project && state.project.id);
  if (!pid) return;
  fetch(`/api/projects/${pid}/diarize-cancel`, { method: 'POST' }).catch(() => {});
  jobCardHide();
  diarizeFinishUi();
  toast('已停止说话人分离', 4200);
}

function beginDiarize() {
  if (!state.project) { toast('说话人分离需要项目模式（要用项目里的 audio.wav）', 4600); return; }
  if (diarizeRunning) { toast('说话人分离已经在跑了', 3200); return; }
  if (state.format !== 'ass' || !state.assDoc) {
    toast('SRT 没有角色轨：先用「全片逐词重校对」把它转成逐词 ASS，再点说话人分离', 7600);
    return;
  }
  const hasRoles = !!(state.kar && state.kar.rows.some(r => speakerNames(r.speaker || '').length));
  const dur = Number(state.project && state.project.meta && state.project.meta.duration) || 0;
  const estMin = dur > 0 ? Math.max(1, Math.round(dur * 0.335 / 60)) : 0;
  const msg = '将对整段音频运行本机说话人分离模型，再按每句的主要说话人写入 [SPKn] 标签与角色色。'
    + '只改角色标注，不改字幕文本与时间。'
    + (hasRoles ? '已有角色标注的行会被覆盖。' : '创建时没填说话人数时自动判断。')
    + (estMin ? `这段音频约 ${Math.round(dur / 60)} 分钟，整段一次处理，预计约 ${estMin} 分钟（长音频较慢，可随时停止）。` : '')
    + '开始？';
  panel.showConfirm('说话人分离', msg, estMin > 30 ? '仍要分离' : '开始分离', '取消', () => { startDiarize(); });
}

async function startDiarize() {
  if (!state.project || diarizeRunning) return;
  if (state.format !== 'ass') { toast('说话人分离只支持 ASS 稿件', 4200); return; }
  const pid = state.project.id;
  diarizeRunning = true;
  diarizePid = pid;
  if (btnDiarize) btnDiarize.disabled = true;
  jobCardShow('说话人分离', '正在启动…', null, '本地分离模型；只改角色标注，不改文本与时间；点右上角 × 停止',
    cancelDiarizeJob, 'diarize');
  try {
    await Projects.flushSave();
    if (!state.project || state.project.id !== pid) return;
    const r = await fetch(`/api/projects/${pid}/diarize`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    pollDiarize(pid);
  } catch (e) {
    diarizeFinishUi();
    jobCardDone('说话人分离 · 失败', '无法开始：' + ((e && e.message) || e), false);
  }
}

function pollDiarize(pid) {
  clearTimeout(diarizePollTimer);
  diarizePollTimer = setTimeout(async () => {
    if (!diarizeRunning || diarizePid !== pid) return;
    if (!state.project || state.project.id !== pid) { diarizeFinishUi(); return; }
    try {
      const r = await fetch(`/api/projects/${pid}/diarize`, { signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      const job = j.job;
      if (!job) { jobCardHide(); diarizeFinishUi(); return; }
      jobCardShow('说话人分离', `${job.msg || '处理中…'}${job.pct ? `（${job.pct}%）` : ''}`, job.pct,
        '本地分离模型；只改角色标注，不改文本与时间；点右上角 × 停止', cancelDiarizeJob, 'diarize');
      if (job.status === 'running' || job.status === 'pending') { pollDiarize(pid); return; }
      diarizeFinishUi();
      if (job.status === 'canceled') {
        jobCardDone('说话人分离 · 已停止', '已停止；未写入角色标注', false);
        return;
      }
      if (job.status === 'error') {
        jobCardDone('说话人分离 · 失败', String(job.error || '未知错误').slice(0, 160), false);
        return;
      }
      void applyDiarizeResult(job, pid);
    } catch (e) {
      diarizeFinishUi();
      jobCardDone('说话人分离 · 失败', '轮询失败：' + ((e && e.message) || e), false);
    }
  }, 900);
}

/** 把分离回来的时间段落到字幕：每行取重叠最大的说话人，按首次出现编号 SPK1..N。 */
async function applyDiarizeResult(job, pid) {
  const targetPid = pid || state.project?.id || '';
  if (targetPid && !await waitForSubtitleInput(targetPid, '说话人分离 · 等待写回', () => state.project?.id === targetPid)) return;
  if (state.format !== 'ass' || !state.kar || !state.assDoc) {
    jobCardDone('说话人分离 · 失败', '当前不是 ASS 稿件，无法写入角色标注', false);
    return;
  }
  const { picks, order } = speakerSpansForRows(state.kar.rows, job.regions || []);
  if (!picks.length) {
    jobCardDone('说话人分离 · 失败', '说话人分离没有给出与字幕重叠的片段，字幕未改动', false);
    return;
  }
  const names = new Map(order.map((spk, i) => [spk, 'SPK' + (i + 1)]));
  const known = new Map(computeRoles().map(r => [String(r.name).toLowerCase(), r.color]));
  const colors = new Map();
  order.forEach((spk, i) => {
    const name = names.get(spk);
    colors.set(name, known.get(name.toLowerCase()) || ROLE_PALETTE[i % ROLE_PALETTE.length]);
  });
  for (const p of picks) {
    const name = names.get(p.speaker);
    if (name) applyRoleToRowWith(p.row, name, colors.get(name));
  }
  /* 角色色只写中文行首；英文 \k 行的未唱位保持「未唱默认色」。
   * 这里按角色名补全同名中文行，不碰英文高亮色与未唱色。 */
  for (const [name, color] of colors) {
    recolorRoleInRows(state.assDoc, state.kar.rows, [name], color);
  }
  /* 角色标注开关关着的话，刚写进去的 [SPKn] 在角色页/筛选里看不到 —— 与创建初稿勾了
   * 「区分说话人」时的做法一致：自动打开（写的是本机偏好，不改字幕内容）。 */
  if (localStorage.getItem(ROLE_KEY) === '0') {
    localStorage.setItem(ROLE_KEY, '1');
    applyRoleAnnot(false);
  }
  rebuildItemsAndLanes(true, true);
  if (state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
  if (state.project && Projects && Projects.scheduleSave) Projects.scheduleSave();
  const speakerCount = new Set(picks.map(p => p.speaker)).size;
  jobCardDone('说话人分离 · 完成', `已给 ${picks.length} 行写入说话人：识别到 ${speakerCount} 位（[SPK1]…可在角色页改名）`, true);
  logOp('说话人分离', `写入 ${picks.length} 行`,
    `识别到 ${speakerCount} 位说话人；只改角色标注，未改文本与时间`,
    `本机分离模型${job.speakers ? `（${job.speakers} 人）` : ''}按每行主要说话人写入 [SPKn] 与角色色`);
}

if (btnDiarize) btnDiarize.addEventListener('click', beginDiarize);

/* 全片术语表校对：模型通读全片 → 预览编辑 → 应用到该视频（可选同时写入方案术语表） */

panel.onRetranslateCard = (item) => {
  try { retranslateRow(item); }
  catch (e) { toast('翻译失败: ' + ((e && e.message) || e), 4600); }
};
timeline.onRetranslate = (ref) => {
  const item = state.itemByRef.get(ref);
  if (!item) return;
  try { retranslateRow(item); }
  catch (e) { toast('翻译失败: ' + ((e && e.message) || e), 4600); }
};

// 「▶ 播放」按钮已移除: 点击右侧列表条目即定位播放并进入编辑
// 右下角「插入 / 删除」按钮已移除: 时间轴空白处拖动=新建, 右键块=删除, 不再重复提供。

/* ═══════════ 导出 ═══════════ */
/** @param {string} [mime] 省略时按纯文本下载（字幕、日志）；样式预设传 application/json */
function download(name, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function editedAssFileName() {
  const meta = state.project?.meta;
  const videoName = meta ? (meta.video?.name?.trim() || meta.video?.path || '') : state.videoName;
  const videoStem = videoName.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  const title = meta?.source?.title?.trim() || videoStem || meta?.name?.trim()
    || state.fileName.replace(/\.(ass|ssa)$/i, '');
  const stem = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').trim().replace(/\.+$/, '') || 'subtitle';
  return stem + '_edited.ASS';
}

btnExport.addEventListener('click', () => {
  if (state.format === 'srt') {
    download(state.fileName.replace(/\.srt$/i, '') + '_edited.srt', serializeSRT(state.srtCues));
  } else if (state.format === 'ass' && state.assDoc) {
    const raw = state.assDoc.serialize();
    const out = presentAss(raw);
    download(editedAssFileName(), out);
  }
});

/* 导出项目压缩包：字幕 / 识别结果 / 译文 / 备注 / 操作日志 / 建稿日志。
 * **不含**视频与 audio.wav / peaks.bin —— 那能从视频重新生成，打进去只会让包变成几百兆。
 * 走服务端打包（Windows 自带 bsdtar），前端只负责触发下载。 */
if (btnExportPack) btnExportPack.addEventListener('click', async () => {
  if (!state.project) { toast('先打开一个项目（项目包要带上项目里的识别结果与日志）', 4200); return; }
  const old = btnExportPack.textContent;
  btnExportPack.disabled = true; btnExportPack.textContent = '打包中…';
  try {
    const project = state.project;
    panel.commitEdit();
    await Projects.flushSave();
    if (project !== state.project) throw new Error('稿件已切换，请重新导出');
    const r = await fetch(`/api/projects/${encodeURIComponent(project.id)}/export-pack`);
    if (!r.ok) {
      const m = await r.json().catch(() => ({}));
      toast('导出失败: ' + (m.error || r.status), 5000);
      return;
    }
    const blob = await r.blob();
    // 文件名优先用响应头里的（服务端做了中文与非法字符处理）
    let fname = '';
    const cd = r.headers.get('Content-Disposition') || '';
    const mStar = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    if (mStar) { try { fname = decodeURIComponent(mStar[1]); } catch { fname = ''; } }
    if (!fname) fname = `subfabric-${project.id}.zip`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast(`已导出项目包（${(blob.size / 1024).toFixed(0)} KB）：字幕 / 识别结果 / 译文 / 备注 / 日志；不含视频与音频`, 7000);
    if (typeof logOp === 'function') logOp('导出', '项目包', `${(blob.size / 1024).toFixed(0)} KB`);
  } catch (e) {
    toast('导出失败: ' + e.message, 5000);
  } finally {
    btnExportPack.disabled = false; btnExportPack.textContent = old;
  }
});

function advOpen() {
  if (state.format !== 'ass' || !state.kar) { toast('高级导出（按角色）只支持 ASS 稿件', 4600); return; }
  const ov = document.getElementById('adv-export-overlay');
  const list = document.getElementById('adv-role-list');
  if (!ov || !list) return;
  const roles = computeRoles();
  const hasUnassigned = state.kar.sentences.some(sent => !sentenceSpeakerNames(sent).length);
  list.innerHTML = (roles.length ? roles.map(role => `<label class="adv-role-item"><input type="checkbox" data-adv-role="${escapeHtml(role.name)}" checked><span>${escapeHtml(role.name)}</span><small>${role.count || 0} 行</small></label>`).join('') : '')
    + (hasUnassigned || !roles.length ? '<label class="adv-role-item"><input type="checkbox" data-adv-unassigned checked><span>未标注角色</span><small>不写角色名</small></label>' : '');
  if (!list.innerHTML) list.innerHTML = '<div class="adv-role-empty">当前稿件没有角色标注；先到「角色」页给字幕分配说话人。</div>';
  const fmt = document.getElementById('adv-export-format');
  if (fmt) fmt.value = 'raw';
  ov.hidden = false;
}
function advClose() { const ov = document.getElementById('adv-export-overlay'); if (ov) ov.hidden = true; }
function advExport() {
  if (state.format !== 'ass' || !state.kar) return;
  const boxes = [...document.querySelectorAll('#adv-role-list input[data-adv-role]:checked')];
  const selected = boxes.map(b => b.dataset.advRole);
  const includeUnassigned = !!document.querySelector('#adv-role-list input[data-adv-unassigned]:checked');
  if (!selected.length && !includeUnassigned) { toast('至少保留一个说话人', 3600); return; }
  const filtered = filterSentencesBySpeakers(state.kar.sentences, selected, includeUnassigned);
  if (!filtered.length) { toast('勾选的说话人没有可导出的字幕行', 4200); return; }
  const fmt = (document.getElementById('adv-export-format') || {}).value || 'raw';
  const base = state.fileName.replace(/\.(ass|ssa)$/i, '');
  const suffix = selected.length === 1 ? '_' + selected[0].replace(/[\\/:*?"<>|]/g, '_') : '_speakers';
  try {
    if (fmt === 'json') {
      const r3 = v => Math.round(v * 1000) / 1000;
      const data = {
        generator: 'subtitle-editor',
        wordStyle: state.kar.wordStyle,
        speakers: selected,
        sentences: filtered.filter(sn => sn.words.length).map(sn => ({
          style: sn.style, speaker: sentenceSpeakerNames(sn).join('/'),
          start: r3(sn.start), end: r3(sn.end), text: sn.text,
          words: sn.words.map(w => ({ w: w.w, s: r3(w.s), e: r3(w.e) })),
        })),
      };
      download(`${base}${suffix}_words.json`, JSON.stringify(data, null, 2));
    } else if (fmt === 'clean') {
      const out = presentAss(buildCleanAss(state.assDoc, filtered));
      download(`${base}${suffix}_clean.ass`, out);
    } else if (fmt === 'zh' || fmt === 'en') {
      const out = presentAss(buildLangAss(state.assDoc, filtered, state.kar.wordStyle, fmt));
      download(`${base}${suffix}_${fmt}.ass`, out);
    } else {
      const out = presentAss(buildSpeakerAss(state.assDoc, filtered));
      download(`${base}${suffix}.ass`, out);
    }
    advClose();
    toast(`已导出 ${filtered.length} 行（${selected.length ? selected.join(' / ') : '未标注角色'}）`, 5600);
  } catch (e) {
    toast('高级导出失败：' + ((e && e.message) || e), 5600);
  }
}
if (btnExportAdvanced) {
  btnExportAdvanced.addEventListener('click', advOpen);
  document.getElementById('adv-export-cancel')?.addEventListener('click', advClose);
  document.getElementById('adv-export-ok')?.addEventListener('click', advExport);
  document.getElementById('adv-export-all')?.addEventListener('click', () => {
    document.querySelectorAll('#adv-role-list input[type=checkbox]').forEach(b => { b.checked = true; });
  });
  document.getElementById('adv-export-none')?.addEventListener('click', () => {
    document.querySelectorAll('#adv-role-list input[type=checkbox]').forEach(b => { b.checked = false; });
  });
  document.getElementById('adv-export-overlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'adv-export-overlay') advClose();
  });
}

/* 导出无逐词效果的干净 ASS */
btnExportClean.addEventListener('click', () => {  if (state.format !== 'ass' || !state.kar) return;
  const clean = buildCleanAss(state.assDoc, state.kar.sentences);
  const out = presentAss(clean);
  download(state.fileName.replace(/\.(ass|ssa)$/i, '') + '_clean.ass', out);
  toast('已导出干净 ASS(无逐词特效)');
});

/* 导出词级时间轴 JSON 映射 */
btnExportJson.addEventListener('click', () => {
  if (state.format !== 'ass' || !state.kar) return;
  const r3 = v => Math.round(v * 1000) / 1000;
  const data = {
    generator: 'subtitle-editor',
    wordStyle: state.kar.wordStyle,
    sentences: state.kar.sentences
      .filter(sn => sn.words.length)
      .map(sn => ({
        style: sn.style,
        start: r3(sn.start), end: r3(sn.end),
        text: sn.text,
        words: sn.words.map(w => ({ w: w.w, s: r3(w.s), e: r3(w.e) }))
      }))
  };
  download(state.fileName.replace(/\.(ass|ssa)$/i, '') + '_words.json', JSON.stringify(data, null, 2));
  toast('已导出逐词时间轴 JSON');
});

/* 导出仅中文 ASS */
btnExportZh.addEventListener('click', () => {
  if (state.format !== 'ass' || !state.kar) return;
  const ass = buildLangAss(state.assDoc, state.kar.sentences, state.kar.wordStyle, 'zh');
  const out = presentAss(ass);
  download(state.fileName.replace(/\.(ass|ssa)$/i, '') + '_zh.ass', out);
  toast('已导出仅中文 ASS');
});

/* 导出仅英文 ASS */
btnExportEn.addEventListener('click', () => {
  if (state.format !== 'ass' || !state.kar) return;
  const ass = buildLangAss(state.assDoc, state.kar.sentences, state.kar.wordStyle, 'en');
  const out = presentAss(ass);
  download(state.fileName.replace(/\.(ass|ssa)$/i, '') + '_en.ass', out);
  toast('已导出仅英文 ASS');
});

/* 导出逐词字幕(设置面板里的入口, 与顶部「导出字幕」同一逻辑) */
if (btnExportFull) btnExportFull.addEventListener('click', () => btnExport.click());

/* 导出视频：选目录 + 勾选「双语硬字幕 / 生肉 / 字幕」，压制沿用稿件里的 ASS 样式。
 * 对话框的 DOM 与逻辑都在 js/export-video.js（那边自己建元素，模板里只有一个按钮）。
 *
 * 用与预览相同的当前特效配置烘进字幕正文，再交给压制服务。 */
window.__sfExportContext = {
  getAssDoc: () => (state.format === 'ass' ? state.assDoc : null),
  getPostProcessConfig: () => state.postProcessConfig,
  getStyleTargets: () => state.assStyleTargets,
  applyPostProcess: (text, config, targets) => prepareAssPresentation(text, config, targets, state.zhEnOrder),
};
initExportVideoButton();
initScenes(timelineRegion);

/* ═══════════ 工具栏 / 文件 / 拖放 ═══════════ */
document.getElementById('btn-open-video').addEventListener('click', () => document.getElementById('file-video').click());
document.getElementById('btn-open-sub').addEventListener('click', () => document.getElementById('file-sub').click());
document.getElementById('file-video').addEventListener('change', (e) => {
  if (e.target.files[0]) loadVideoFile(e.target.files[0]);
  e.target.value = '';
});
document.getElementById('file-sub').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (f) await openSubFile(f);
  e.target.value = '';
});

stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('dragover'); });
stage.addEventListener('dragleave', () => stage.classList.remove('dragover'));
stage.addEventListener('drop', async (e) => {
  e.preventDefault();
  stage.classList.remove('dragover');
  for (const f of e.dataTransfer.files) {
    if (/\.(srt|ass|ssa)$/i.test(f.name)) await openSubFile(f);
    else if (/\.(mp4|m4v|webm|mkv|avi|mov)$/i.test(f.name) || f.type.startsWith('video/')) loadVideoFile(f);
  }
});

const rngFontVal = document.getElementById('rng-font-val');
rngFont.addEventListener('input', () => {
  overlay.setFontScale(parseFloat(rngFont.value));
  if (rngFontVal) rngFontVal.textContent = parseFloat(rngFont.value).toFixed(2) + ' ×';
});
/* ── 托盘「完全退出」→ 页面收尾 ──────────────────────────────
 * 托盘右键「完全退出」后, 服务端会在 /api/lifecycle 广播 shutdown(见 server.js):
 * ① 先手动派发一次 beforeunload —— 复用 project.js 里那条 sendBeacon 兜底保存,
 *    把最后 1.2 秒防抖窗口里的改动补存出去(服务端留了 600ms 才动手);
 * ② 再尝试关掉本窗口(Edge 应用模式窗口多数情况下允许 window.close());
 * ③ 浏览器不允许脚本关窗时, 给一条提示条 —— 否则用户对着一个死界面会以为卡住了。 */
(function initLifecycle() {
  if (typeof EventSource === 'undefined') return;
  const showExited = () => {
    try {
      if (document.getElementById('app-exited')) return;
      const bar = document.createElement('div');
      bar.id = 'app-exited';
      bar.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:10000;'
        + 'background:#b3261e;color:#fff;padding:10px 16px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.35);'
        + 'font:13px/1.5 system-ui,sans-serif;';
      bar.textContent = t('SubFabric 已完全退出，可以关闭这个窗口了');
      (document.body || document.documentElement).appendChild(bar);
    } catch {}
  };
  let es;
  try { es = new EventSource('/api/lifecycle'); } catch { return; }
  es.addEventListener('shutdown', () => {
    try { es.close(); } catch {}
    try { window.dispatchEvent(new Event('sf-app-shutdown')); } catch {}
    try { window.dispatchEvent(new Event('beforeunload')); } catch {}
    try { window.close(); } catch {}
    setTimeout(showExited, 1200);
  });
  window.addEventListener('pagehide', () => { try { es.close(); } catch {} });
})();

/* 服务日志 → UI「日志」页: EventSource 实时流(连接即回放历史, 之后追加) */
(function initLogView() {
  const view = document.getElementById('log-view');
  const follow = document.getElementById('cb-log-follow');
  const empty = document.getElementById('log-empty');
  if (!view || typeof EventSource === 'undefined') return;
  const syncEmpty = () => { if (empty) empty.hidden = view.childElementCount > 0; };
  const append = (line) => {
    try {
      const div = document.createElement('div');
      div.className = 'log-line ' + (line.level === 'error' ? 'log-err'
        : line.level === 'warn' ? 'log-warn' : 'log-info');
      div.textContent = '[' + line.t + '] ' + t(line.msg);   // 服务端消息也过词典(日志页签文案可改)
      view.appendChild(div);
      while (view.childElementCount > 800) view.removeChild(view.firstChild);
      if (!follow || follow.checked) view.scrollTop = view.scrollHeight;
      syncEmpty();
    } catch {}
  };
  const clearBtn = document.getElementById('btn-log-clear');
  if (clearBtn) clearBtn.addEventListener('click', () => { view.innerHTML = ''; syncEmpty(); });
  syncEmpty();
  try {
    const es = new EventSource('/api/logs/stream');
    es.onmessage = (ev) => { try { append(JSON.parse(ev.data)); } catch {} };
    es.onerror = () => { /* 断线自动重连(EventSource 内置 retry) */ };
    const closeStream = () => { try { es.close(); } catch {} };
    window.addEventListener('pagehide', closeStream);
    window.addEventListener('sf-app-shutdown', closeStream);
  } catch {}
})();

/* ═══════════ 用户操作日志 ═══════════
 *
 * 记录"谁改了什么、为什么" —— 与服务运行日志分开（那个是 console 镜像、重启即清）。
 * 落盘在项目里（projects/<id>/oplog.json），所以跨重启留存、跟着项目走。
 *
 * 为什么要有：批量改完之后很难回忆"这条为什么变成这样了"。带原因的记录能在
 * 事后复盘（尤其是对齐/纠错这类**有依据**的操作：锚点率、命名依据、模型判断）。
 */
let opLogPending = [];            // 攒一小批再发，避免每次编辑都打一次请求
let opLogFlushTimer = 0;
let opLogFlushPromise = null;

/** 从「第 N 条」目标反查当前行的中文/英文正文（删除行之后 state.items 里已没有，
 *  那条路径必须由调用方显式传入文本）。 */
function opTextForTarget(target) {
  const m = /第\s*(\d+)\s*条/.exec(String(target || ''));
  if (!m) return '';
  const no = Number(m[1]);
  const item = (state.items || []).find(it => Number(it && it.no) === no);
  if (!item) return '';
  const lines = [];
  for (const value of [item.l1, item.l2]) {
    const s = String(value || '').trim();
    if (s && !lines.includes(s)) lines.push(s);
  }
  return lines.join('\n');
}

/** 记一条用户操作。detail = 做了什么，why = 为什么/依据，text = 受影响行的字幕正文。
 *  失败静默（日志不该挡住编辑）。 */
function logOp(action, target, detail, why, scope, text) {
  if (!state.project) return;     // 非项目模式没有地方存
  const body = String(text != null ? text : opTextForTarget(target)).slice(0, 1000);
  const entry = { id: crypto.randomUUID(), scope: scope || captureLogScope(target, detail, why, state.items), action: String(action || '').slice(0, 60),
    target: String(target || '').slice(0, 120), detail: String(detail || '').slice(0, 400), text: body, why: String(why || '').slice(0, 400) };
  opLogPending.push({ pid: state.project.id, entry });
  if (opLogPending.length >= 20) return flushOpLogQuietly();
  clearTimeout(opLogFlushTimer);
  opLogFlushTimer = setTimeout(flushOpLogQuietly, 1500);
}

async function flushOpLog() {
  clearTimeout(opLogFlushTimer);
  if (opLogFlushPromise) {
    await opLogFlushPromise;
    return flushOpLog(); // 继续等待前一批之后启动的写入，导出不能遗漏在途批次。
  }
  if (!opLogPending.length) return;
  const pid = opLogPending[0].pid;
  let count = 1;
  while (count < 10 && count < opLogPending.length && opLogPending[count].pid === pid) count++;
  const batch = opLogPending.splice(0, count);
  const request = (async () => {
    const r = await fetch(`/api/projects/${pid}/oplog`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ entries: batch.map(item => item.entry) }),
    });
    const result = await r.json();
    if (!r.ok || !result.ok) throw new Error('操作日志保存失败，请重试');
  })();
  opLogFlushPromise = request;
  try {
    await request;
  } catch (e) {
    opLogPending.unshift(...batch);
    throw e;
  } finally {
    opLogFlushPromise = null;
  }
  if (opLogPending.length) await flushOpLog();
}
function flushOpLogQuietly() {
  return flushOpLog().then(() => { if (opLogViewVisible()) loadOpLog(); }).catch(() => {});
}
function flushOpLogOnHide() {
  clearTimeout(opLogFlushTimer);
  while (opLogPending.length) {
    const pid = opLogPending[0].pid;
    let count = 1;
    while (count < 10 && count < opLogPending.length && opLogPending[count].pid === pid) count++;
    const entries = opLogPending.slice(0, count).map(item => item.entry);
    try {
      if (!navigator.sendBeacon(`/api/projects/${pid}/oplog`, new Blob([JSON.stringify({ entries })], { type: 'application/json' }))) break;
      opLogPending.splice(0, count);
    } catch { break; }
  }
  if (opLogPending.length) flushOpLog().catch(() => {});
}
// 页面隐藏/最小化/关闭前先暂停播放，并把攒着的操作日志发掉（否则最后一次操作会丢）
function pausePlayback() {
  if (!video.paused) video.pause();
  if (!altAudio.paused) altAudio.pause();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pausePlayback();
    flushOpLogOnHide();
  }
});
window.addEventListener('pagehide', () => {
  pausePlayback();
  flushOpLogOnHide();
});

const OP_ACTION_LABEL = {
  edit: '编辑字幕', split: '分句', merge: '合并', 'delete': '删除', insert: '新建',
  adjust: '调整时间轴', glossary: '术语表应用',
  realign: '重排逐词', retranslate: '重新翻译', rerecog: '重新识别',
  reflect: '反思纠错', confidence: '置信度', role: '角色', style: '样式',
  'agent-edit': 'Agent 修改', 'agent-restore': 'Agent 恢复',
  export: '导出', import: '导入', other: '其它',
};

function opLogViewVisible() {
  const p = document.getElementById('log-pane-op');
  return !!(p && !p.hidden && document.getElementById('tab-logs')?.classList.contains('active'));
}

function opActionLabel(action) {
  return Object.hasOwn(OP_ACTION_LABEL, action) ? OP_ACTION_LABEL[action] : (action || OP_ACTION_LABEL.other);
}

function renderOpLog(entries, stats = { total: 0, byAction: {} }, append = false) {
  const box = document.getElementById('oplog-view');
  const empty = document.getElementById('oplog-empty');
  if (!box) return;
  const summary = document.getElementById('oplog-summary');
  if (summary) summary.innerHTML = `<strong>总操作次数：${Number(stats.total) || 0}</strong>`
    + Object.entries(stats.byAction || {}).map(([action, count]) => `<span>${escapeHtml(opActionLabel(action))}：${Number(count) || 0}</span>`).join('');
  const badge = document.getElementById('oplog-cnt');
  if (badge) { badge.textContent = String(stats.total || 0); badge.hidden = !stats.total; }
  const exportButton = document.getElementById('btn-oplog-export');
  if (exportButton) exportButton.disabled = !state.project || opLogExporting;
  const list = Array.isArray(entries) ? entries.slice().reverse() : [];   // 新的在上面
  if (empty) empty.hidden = stats.total > 0;
  const html = list.map((value) => {
    const e = value || {};
    // 时间带日期：只显示时分秒时，跨天重试的操作记录（一份 4 小时稿子常常隔天还在改）
    // 在列表里分不清是哪天。格式与 draft.log 的 [MM-DD HH:mm:ss] 对齐，便于对照。
    const d = new Date(e.t);
    const p2 = n => String(n).padStart(2, '0');
    const hh = isNaN(d)
      ? String(e.t || '').slice(5, 19).replace('T', ' ')
      : `${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
        + ` ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const act = opActionLabel(e.action);
    const isAgent = e.source === 'agent' || e.action === 'agent-edit' || e.action === 'agent-restore';
    return `<div class="oplog-row${isAgent ? ' oplog-row-agent' : ''}">`
      + `<span class="oplog-t">${escapeHtml(hh)}</span>`
      + `<span class="oplog-act" title="${escapeHtml(e.action || '')}">${escapeHtml(act)}</span>`
      + `<span class="oplog-body">`
      + (isAgent ? `<span class="oplog-agent-badge" title="此更改由 Agent 自动完成">Agent</span>` : '')
      + (e.target ? `<span class="oplog-target">${escapeHtml(e.target)}</span>` : '')
      + (e.detail ? (e.target ? ' · ' : '') + `<span class="oplog-detail">${escapeHtml(e.detail)}</span>` : '')
      + (e.text ? `<br><span class="oplog-text">${escapeHtml(e.text)}</span>` : '')
      + (e.why ? `<br><span class="oplog-why">原因：${escapeHtml(e.why)}</span>` : '')
      + `</span></div>`;
  }).join('');
  if (append) box.insertAdjacentHTML('beforeend', html);
  else { box.innerHTML = html; box.scrollTop = 0; }
}

let opLogLoading = false;
let opLogProjectId = '', opLogRequest = 0, opLogOffset = 0, opLogSnapshot = 0, opLogExporting = false;
async function loadOpLog(append = false) {
  const pid = state.project && state.project.id;
  const more = document.getElementById('btn-oplog-more');
  if (!pid) { renderOpLog([]); if (more) more.hidden = true; return false; }
  if (opLogLoading && opLogProjectId === pid) return false;
  if (opLogProjectId !== pid) { append = false; renderOpLog([]); if (more) more.hidden = true; }
  const request = ++opLogRequest;
  opLogProjectId = pid;
  opLogLoading = true;
  if (more) more.disabled = true;
  try {
    await flushOpLog();
    if (state.project?.id !== pid || request !== opLogRequest) return false;
    const query = append ? `limit=100&offset=${opLogOffset}&until=${opLogSnapshot}` : 'limit=100';
    const r = await fetch(`/api/projects/${pid}/oplog?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (state.project?.id !== pid || request !== opLogRequest) return false;
    opLogOffset = j.nextOffset;
    opLogSnapshot = j.snapshotTotal;
    renderOpLog(j.entries, j.stats, append);
    if (more) more.hidden = !j.hasMore;
    return true;
  } catch (e) {
    if (state.project?.id !== pid || request !== opLogRequest) return false;
    const box = document.getElementById('oplog-view');
    if (box) box.innerHTML = `<div class="oplog-empty-row">读取操作日志失败：${escapeHtml(String((e && e.message) || e))}</div>`;
    if (more) more.hidden = true;
    return false;
  } finally {
    if (request === opLogRequest) {
      opLogLoading = false;
      if (more) more.disabled = false;
      if (state.project?.id !== pid && opLogViewVisible()) loadOpLog();
    }
  }
}

function opLogExportText(entries, stats, format, project) {
  const actions = Object.entries(stats.byAction || {}).map(([action, count]) => ({ action, label: opActionLabel(action), count }));
  if (format === 'json') return JSON.stringify({ project, exportedAt: new Date().toISOString(), stats, actions, entries }, null, 2);
  const cell = value => {
    let text = String(value == null ? '' : value);
    if (/^[\s\uFEFF]*[=+\-@]/.test(text)) text = "'" + text; // 电子表格中将用户文本作为文本，而非公式。
    return '"' + text.replace(/\x22/g, '""') + '"';
  };
  const rows = [['稿件', project.name || project.id], ['总操作次数', stats.total], [],
    ['操作类型', '操作代码', '操作次数'], ...actions.map(a => [a.label, a.action, a.count]), [],
    ['时间', '来源', '操作类型', '操作代码', '目标', '操作详情', '字幕正文', '原因'],
    ...entries.map(e => [e?.t, (e?.source === 'agent' || e?.action === 'agent-edit' || e?.action === 'agent-restore') ? 'Agent' : '手动', opActionLabel(e?.action), e?.action || 'other', e?.target, e?.detail, e?.text, e?.why])];
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

async function exportOpLog() {
  const project = state.project;
  if (!project || opLogExporting) return;
  opLogExporting = true;
  const button = document.getElementById('btn-oplog-export');
  if (button) button.disabled = true;
  try {
    await flushOpLog();
    if (state.project !== project) throw new Error('稿件已切换，请在当前稿件重新导出操作日志');
    const r = await fetch(`/api/projects/${project.id}/oplog`, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('读取操作日志失败');
    const data = await r.json();
    if (state.project !== project) throw new Error('稿件已切换，请在当前稿件重新导出操作日志');
    const format = document.getElementById('oplog-export-format')?.value === 'json' ? 'json' : 'csv';
    const name = String(project.meta?.name || project.id).replace(/[<>:\x22/\\|?*\u0000-\u001f]/g, '_').slice(0, 80).replace(/[. ]+$/, '') || '稿件';
    download(`${name}-操作日志.${format}`, opLogExportText(data.entries, data.stats, format, { id: project.id, name: project.meta?.name || project.id }),
      format === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8');
    toast(`已导出 ${data.stats.total} 条操作日志`, 3000);
  } catch (e) { toast('导出操作日志失败：' + e.message, 5000); }
  finally { opLogExporting = false; if (button) button.disabled = !state.project; }
}
document.getElementById('btn-oplog-export')?.addEventListener('click', exportOpLog);
document.getElementById('btn-oplog-more')?.addEventListener('click', () => loadOpLog(true));

/* 两个板块的切换 */
(function initLogSubTabs() {
  const tabs = [...document.querySelectorAll('.log-subtab')];
  if (!tabs.length) return;
  const panes = {
    app: document.getElementById('log-pane-app'),
    op: document.getElementById('log-pane-op'),
    note: document.getElementById('log-pane-note'),
  };
  const noteTab = tabs.find(tb => tb.dataset.log === 'note');
  const show = (which) => {
    if (which === 'note' && noteTab?.hidden) return;
    for (const tb of tabs) tb.classList.toggle('active', tb.dataset.log === which);
    for (const [k, el] of Object.entries(panes)) if (el) el.hidden = (k !== which);
    if (which === 'op') loadOpLog();                     // 只在真要看时才拉
    if (which === 'note' && window.__onNotesShown) window.__onNotesShown();
  };
  panel.onDualSidebar = active => {
    if (!noteTab) return;
    noteTab.hidden = active;
    if (active && !panes.note.hidden) show('op');
  };
  for (const tb of tabs) tb.addEventListener('click', () => show(tb.dataset.log));
  const rf = document.getElementById('btn-oplog-refresh');
  if (rf) rf.addEventListener('click', async () => { if (await loadOpLog()) toast('已刷新操作日志', 2000); });
  // 切到日志页且停在某个板块时也要拉一次（首次进入不会触发子标签的 click）
  window.__onLogsTabShown = () => {
    if (panes.op && !panes.op.hidden) loadOpLog();
    if (panes.note && !panes.note.hidden && window.__onNotesShown) window.__onNotesShown();
  };
})();

/* F8: 显隐「导出词级 JSON」区(默认隐藏, 避免设置面板杂乱) */
const f8Section = document.getElementById('f8-section');
if (f8Section) {
  f8Section.hidden = true;     // 默认隐藏
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'F8') return;
    e.preventDefault();
    const show = f8Section.hidden;
    f8Section.hidden = !show;
    if (show) panel.showTab('settings');   // 切到设置, 让用户看到刚展开的区域
    toast(show ? '已显示导出逐词 JSON，再按 F8 隐藏' : '已隐藏导出逐词 JSON');
  });
}

/* 时间轴头部的 跟随 / + / − / 适配 按钮已移除:
   跟随默认开启, 缩放与适配走滚轮(Ctrl+滚轮)与键盘 (= / - / 0), 界面上不再放按钮。 */

/* ═══════════ 快捷键与鼠标操作 ═══════════ */
function seekBy(dt) {
  requestSeek(Math.max(0, Math.min(video.duration || 0, video.currentTime + dt)));
}
function jumpCue(dir) {
  const arr = (panel.filtered && panel.filtered.length) ? panel.filtered : state.items;
  if (!arr.length) return;
  let idx = state.selected ? arr.indexOf(state.selected) : -1;
  if (idx === -1 && panel.playingItem) idx = arr.indexOf(panel.playingItem);
  const ni = idx + dir;
  if (ni < 0 || ni >= arr.length) return;
  selectItem(arr[ni], true);
}

const actions = {
  playPause: () => { video.paused ? video.play() : video.pause(); },
  seekBack2: () => seekBy(-2),
  seekFwd2: () => seekBy(2),
  seekBack5: () => seekBy(-5),
  seekFwd5: () => seekBy(5),
  stepBack: () => seekBy(-0.04),
  stepFwd: () => seekBy(0.04),
  gotoStart: () => { requestSeek(0); },
  gotoEnd: () => { requestSeek(Math.max(0, (video.duration || 0) - 0.05)); },
  zoomIn: () => timeline.zoomIn(),
  zoomOut: () => timeline.zoomOut(),
  fitAll: () => timeline.fit(),
  toggleFollow: () => {
    timeline.setFollow(!timeline.follow);
    toast('跟随播放: ' + (timeline.follow ? '开' : '关'));
  },
  prevCue: () => jumpCue(-1),
  nextCue: () => jumpCue(1),
  selectPlayCue: () => { if (panel.playingItem) selectItem(panel.playingItem, false); },
  applyEdit: () => panel.applyEdit(),
  focusSearch: () => document.getElementById('search-box').focus(),
  exportSub: () => btnExport.click()
};

/* 空格(播放/暂停)的按键去重。
 *
 * ⚠ 这里以前是 250ms 冷却，会**吞掉正常的快速按键**（用户实测："开始播放后立刻按空格不会暂停，
 *   要等一下才行"）。当初写的理由是"按住重复触发或快速连击会导致状态乱跳"，但这两点其实
 *   各有一个更准确的解法：
 *     · 按住不放 → 浏览器会连续派发带 `e.repeat=true` 的 keydown，**用它挡就行**，
 *       不需要时间窗（这正是"按住=暂停、松开=播放"那个反向行为的成因，见下面捕获阶段的注释）
 *     · 快速连击 → 用户**本来就想连按**（播→停→播），不该挡
 *   所以冷却窗口从 250ms 收到 40ms：只用来吃掉某些浏览器/输入法把**同一次物理按键**
 *   重复派发出来的事件，人手动两连按（实测约 100ms 以上）不再受影响。 */
const actionCooldown = { playPause: 0 };
const PLAY_DEDUP_MS = 40;

function isTypingTarget(t) {
  const tag = (t && t.tagName || '').toLowerCase();
  if (tag === 'textarea' || (t && t.isContentEditable)) return true;
  return tag === 'input' && !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file', 'image', 'hidden'].includes(t.type);
}
function togglePlaybackFromKey(e) {
  const now = performance.now();
  if (e.repeat || now - actionCooldown.playPause < PLAY_DEDUP_MS) return;
  actionCooldown.playPause = now;
  actions.playPause();
}
function isEditorSpace(e) {
  if (document.getElementById('sf-position') || document.getElementById('sf-hdr-studio')?.open) return false;
  return document.body.dataset.workspace === 'editor' && (e.key === ' ' || e.code === 'Space')
    && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !e.isComposing && !isTypingTarget(e.target);
}
/* 空格在捕获阶段执行，先于滑杆/按钮/自定义菜单的监听与默认动作。
 * keyup 也拦截，防止浏览器在松键时再次点击控件或切换视频；焦点保留供方向键/Enter 使用。 */
document.addEventListener('keydown', (e) => {
  if (!isEditorSpace(e)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  togglePlaybackFromKey(e);
}, true);
document.addEventListener('keyup', (e) => {
  if (!isEditorSpace(e)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

/* 哪些模态浮层开着时不抢 ↑/↓：确认框、片段/整行编辑、修复、查找替换、术语表、重分句… */
const MODAL_OVERLAY_IDS = ['confirm-overlay', 'cue-text-overlay', 'fix-overlay', 'fr-overlay',
  'glossary-overlay', 'pick-overlay', 'realign-overlay', 'reflect-overlay', 'reseg-overlay', 'rim-overlay',
  'op-range-overlay'];
function anyModalOpen() {
  return MODAL_OVERLAY_IDS.some((id) => {
    const el = document.getElementById(id);
    return !!(el && !el.hidden);
  });
}

document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (e.isComposing) return;
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
  const combo = comboFromEvent(e);
  if (!combo) return;
  const id = shortcuts.actionForCombo(combo);
  if (!id) return;
  if (typing) return;                             // 输入框/行内编辑内不抢键(Ctrl+Enter 由编辑框自行处理)
  /* ↑/↓ 默认跳上一条/下一条字幕；但视频上的片段编辑框、任何模态弹窗打开时不要抢键。 */
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && (cueEditOpen || anyModalOpen())) return;
  e.preventDefault();
  if (id === 'playPause') {
    togglePlaybackFromKey(e);
    return;
  }
  const fn = actions[id];
  if (fn) fn();
});

/* ─────────── 设置 Tab: 界面显示 + 时间轴灵敏度 ─────────── */
const PAN_KEY = 'ss-pan-sens', ZOOM_KEY = 'ss-zoom-sens';
const setPan = document.getElementById('set-pan');
const setZoom = document.getElementById('set-zoom');
const setPanVal = document.getElementById('set-pan-val');
const setZoomVal = document.getElementById('set-zoom-val');
function applySensitivity() {
  const pan = parseFloat(localStorage.getItem(PAN_KEY));
  const zoom = parseFloat(localStorage.getItem(ZOOM_KEY));
  timeline.panSensitivity = isFinite(pan) ? pan : 120;
  timeline.zoomSensitivity = isFinite(zoom) ? zoom : 1.25;
  if (setPan) { setPan.value = timeline.panSensitivity; setPanVal.textContent = Math.round(timeline.panSensitivity) + ' px'; }
  if (setZoom) { setZoom.value = timeline.zoomSensitivity; setZoomVal.textContent = timeline.zoomSensitivity.toFixed(2) + ' ×'; }
}
if (setPan) setPan.addEventListener('input', () => {
  timeline.panSensitivity = parseFloat(setPan.value) || 120;
  localStorage.setItem(PAN_KEY, String(timeline.panSensitivity));
  setPanVal.textContent = Math.round(timeline.panSensitivity) + ' px';
});
if (setZoom) setZoom.addEventListener('input', () => {
  timeline.zoomSensitivity = parseFloat(setZoom.value) || 1.25;
  localStorage.setItem(ZOOM_KEY, String(timeline.zoomSensitivity));
  setZoomVal.textContent = timeline.zoomSensitivity.toFixed(2) + ' ×';
});
/** 字幕轨模式: 单行(默认, 现状) / 双行(重叠块自动分到下面第二条轨)。切换后立刻重排时间轴。 */
const TRACKS_KEY = 'ss-track-mode';
const setTracks = document.getElementById('set-tracks');
const setTracksVal = document.getElementById('set-tracks-val');
function applyTrackMode(rebuild) {
  state.trackMode = localStorage.getItem(TRACKS_KEY) === 'double' ? 'double' : 'single';
  const on = state.trackMode === 'double';
  if (setTracks) setTracks.checked = on;
  if (setTracksVal) setTracksVal.textContent = on ? '双行' : '单行';
  // 只重排轨道, 不重建条目(rebuildItems=false) → 不动用户的编辑结果与滚动位置
  if (rebuild) rebuildItemsAndLanes(false, true);
}
if (setTracks) setTracks.addEventListener('change', () => {
  localStorage.setItem(TRACKS_KEY, setTracks.checked ? 'double' : 'single');
  applyTrackMode(true);
});
/* ─────────── 主题色(界面强调色) ───────────
 * 数学与套用都在 js/accent.js（head 里的经典脚本, 首屏已按用户存的颜色套过一次），
 * 这里只做设置面板交互：点色块换色 / 拖色盘实时预览 / 一键恢复默认。
 * 自定义色用 input 事件做实时预览, change(松手) 时才重画选中态。 */
const ACC = window.SSAccent;
/* 全局外观设置的色块与自定义输入共用同一份强调色。 */
function themeSlots() {
  return [...document.querySelectorAll('[data-theme-swatches]')];
}
function syncThemeInputs() {
  if (!ACC) return;
  const cur = ACC.current();
  document.querySelectorAll('#theme-color, [data-theme-color]').forEach(ci => { ci.value = cur; });
}
function renderThemeSwatches() {
  if (!ACC) return;
  const cur = ACC.current();
  for (const box of themeSlots()) {
    box.innerHTML = ACC.PRESETS.map(p =>
      `<button type="button" class="theme-sw${p.hex === cur ? ' active' : ''}" data-hex="${p.hex}" title="${escapeHtml(p.name)}" style="background:${p.hex}"></button>`).join('');
    box.querySelectorAll('.theme-sw').forEach(b => {
      b.addEventListener('click', () => { ACC.set(b.dataset.hex); renderThemeSwatches(); syncThemeInputs(); });
    });
  }
}
if (ACC) {
  renderThemeSwatches();
  document.querySelectorAll('#theme-color, [data-theme-color]').forEach(ci => {
    ci.value = ACC.current();
    ci.addEventListener('input', () => { ACC.set(ci.value); });                  // 拖色盘即时预览
    ci.addEventListener('change', () => { ACC.set(ci.value); renderThemeSwatches(); syncThemeInputs(); });
  });
  document.querySelectorAll('#theme-reset, [data-theme-reset]').forEach(rb => rb.addEventListener('click', () => {
    ACC.reset(); renderThemeSwatches(); syncThemeInputs();
    toast('已恢复默认主题色');
  }));
}

/** 字幕块区域高度(时间轴占屏幕高度): 设置里可调, 也可拖视频/时间轴中间那根线; 记住用户的舒适值 */
const TLH_KEY = 'ss-tl-h';
/* 面板高度的合理区间:
 *   下限 132px —— 刻度(20) + 波形(>=24) + 字幕块(>=24) + 胶片/间距, 再矮波形与块都展不开;
 *   横屏保留原有上限。双屏和竖屏只给人物标题、内边距及一行卡片留位。 */
const TLH_MIN = 132;
const tlApp = document.getElementById('app');
const tlKey = () => tlApp.dataset.layout ? TLH_KEY + '-' + tlApp.dataset.layout : TLH_KEY;
const tlRoleList = document.getElementById('role-list');
let reservedRoleHeight = 96;
function TLH_MAX() {
  if (!tlApp.dataset.layout) return Math.max(TLH_MIN, Math.min(420, Math.round(window.innerHeight * 0.45)));
  const height = id => document.getElementById(id).getBoundingClientRect().height;
  const padding = el => {
    const css = getComputedStyle(el);
    return parseFloat(css.paddingTop) + parseFloat(css.paddingBottom);
  };
  const available = tlApp.clientHeight - padding(tlApp) - height('toolbar') - height('stage-wrap') - height('hsplit');
  // 多行轨的右栏通高，左上只需保留标题和可滚动的设置、日志区。
  if (panel.dualColumns && setTracks?.checked) {
    return timelineLimit(available, height('panel-tabs') + 160, 0);
  }
  const card = tlRoleList.querySelector('.role-card:not(.role-add)') || tlRoleList.firstElementChild;
  if (card?.offsetHeight && document.getElementById('editor-panel').classList.contains('is-split-roles')) {
    reservedRoleHeight = height('split-pane-head') + padding(tlRoleList) + Math.ceil(parseFloat(getComputedStyle(card).height));
  }
  return timelineLimit(available, reservedRoleHeight, height('panel-tabs'));
}
const setTlh = document.getElementById('set-tlh');
const setTlhVal = document.getElementById('set-tlh-val');
function setTlHeight(px, save) {
  const app = document.getElementById('app');
  const max = TLH_MAX();
  const h = Math.round(Math.max(TLH_MIN, Math.min(max, px)));
  app.style.setProperty('--tl-h', h + 'px');
  if (setTlh) {
    setTlh.min = String(TLH_MIN);
    setTlh.max = String(max);
    setTlh.value = h;
  }
  if (setTlhVal) setTlhVal.textContent = h + ' px';
  if (save) localStorage.setItem(tlKey(), tlApp.dataset.layout && h === max ? 'max' : String(h));
  overlay.fitToVideo();
}
if (setTlh) setTlh.addEventListener('input', () => setTlHeight(parseFloat(setTlh.value) || 232, true));
function applyTlHeight() {
  const saved = localStorage.getItem(tlKey()) ?? localStorage.getItem(TLH_KEY);
  setTlHeight(saved === 'max' ? Infinity : (parseFloat(saved) || 232), false);
}
// 切布局、主题或角色页时重新测量。仅拖动/滑块写入偏好，窗口缩小不能覆盖原高度。
let tlFrame;
function scheduleTimelineFit() {
  cancelAnimationFrame(tlFrame);
  tlFrame = requestAnimationFrame(applyTlHeight);
}
setTracks?.addEventListener('change', scheduleTimelineFit);
new MutationObserver(scheduleTimelineFit).observe(panel.panelEl, {attributes:true, attributeFilter:['class']});
const tlSizer = new ResizeObserver(scheduleTimelineFit);
for (const id of ['app','stage-wrap','split-pane-head','panel-tabs']) tlSizer.observe(document.getElementById(id));
new MutationObserver(scheduleTimelineFit).observe(tlApp, {attributes:true, attributeFilter:['data-layout']});
new MutationObserver(scheduleTimelineFit).observe(tlRoleList, {childList:true, attributes:true, attributeFilter:['hidden']});
new MutationObserver(scheduleTimelineFit).observe(document.body, {attributes:true, attributeFilter:['data-design']});
/** 右侧字幕面板宽度：恢复上次拖 #vsplit 记住的值（刷新/重开编辑器后沿用） */
function applyPanelWidth() {
  const v = parseFloat(localStorage.getItem(PANEL_W_KEY));
  if (!isFinite(v) || v <= 0) return;
  const app = document.getElementById('app');
  app.style.setProperty('--panel-w', clampPanelW(v) + 'px');
  if (overlay && typeof overlay.fitToVideo === 'function') overlay.fitToVideo();
}

/* 角色标注开关: 启用=现状(坏行标「未标注角色」+ 角色 Tab/筛选)；禁用=两者都藏、不再标。
 * 字幕里已有 [角色] 标签时禁用需要二次确认 —— 标签本身保留，只是不再参与判定与列表。 */
const ROLE_KEY = 'ss-role-annot';
const setRole = document.getElementById('set-role');
const setRoleVal = document.getElementById('set-role-val');
/** 字幕里是否已有 [角色] 标签（决定禁用时是否二次确认） */
function subtitleHasRoleTags() {
  if (state.format !== 'ass' || !state.kar) return false;
  return state.kar.sentences.some(s => s.style !== state.kar.wordStyle && speakerTextTagOf(s));
}
function applyRoleAnnot(rebuild) {
  state.roleAnnot = localStorage.getItem(ROLE_KEY) !== '0';   // 默认启用 = 保持现状
  const on = state.roleAnnot;
  if (setRole) setRole.checked = on;
  if (setRoleVal) setRoleVal.textContent = on ? '开' : '关';
  // SRT 本来就没有角色概念；ASS 且禁用时把角色 Tab 与筛选一起藏掉
  panel.setRolesEnabled(state.format === 'ass' && on);
  frSetRolesAvailable(state.format === 'ass' && on);   // 批量替换里的角色页签跟着开关
  if (rebuild) rebuildItemsAndLanes(true, true);              // 重建会重算坏行标记
}
if (setRole) setRole.addEventListener('change', () => {
  if (!setRole.checked && subtitleHasRoleTags()) {
    setRole.checked = true;                                    // 先还原, 确认后再真正切
    panel.showConfirm('禁用角色标注',
      '当前字幕里已经有 [角色] 标签。\n'
      + '禁用后：坏行不再标「未标注角色」、「角色」页与角色筛选会隐藏；\n'
      + '已有的标签不会被删除，画面显示不变。\n确认禁用？',
      '禁用', '取消', () => {
        localStorage.setItem(ROLE_KEY, '0');
        applyRoleAnnot(true);
      });
    return;
  }
  localStorage.setItem(ROLE_KEY, setRole.checked ? '1' : '0');
  applyRoleAnnot(true);
});
applyRoleAnnot(false);

/* 字幕列表跟随播放进度: timeupdate 节流触发 selectByTime, 开关在字幕列表工具栏 */
const FOLLOW_KEY = 'sf-follow-playback';
const cbFollowToolbar = document.getElementById('cb-follow-toolbar');
function applyFollowToolbar() {
  panel.followPlayback = localStorage.getItem(FOLLOW_KEY) !== '0';   // 默认开启
  if (cbFollowToolbar) cbFollowToolbar.checked = panel.followPlayback;
}
if (cbFollowToolbar) cbFollowToolbar.addEventListener('change', () => {
  panel.followPlayback = cbFollowToolbar.checked;
  localStorage.setItem(FOLLOW_KEY, panel.followPlayback ? '1' : '0');
});
applyFollowToolbar();

let _followRaf = null;
video.addEventListener('timeupdate', () => {
  if (!panel.followPlayback || _followRaf) return;
  _followRaf = requestAnimationFrame(() => {
    _followRaf = null;
    if (panel.followPlayback) panel.selectByTime(video.currentTime);
  });
});

/* ═══════════ 备注（时间点留言 → 播放时当置顶弹幕） ═══════════
 *
 * 用途：看到某处有问题，**不想中断播放**去改字幕 —— 在视频下方写一句，
 * 自动记下当时的播放位置；播放到那里时以弹幕浮在画面**顶部**。
 *
 * 为什么要"置顶弹幕"而不是普通 toast：备注和**画面内容**是对应的
 * （"这里口型对不上""这句翻译怪"），必须和画面同时可见才有意义；
 * 而且它跟着播放进度走，播到哪儿显示哪条。
 *
 * 行为约定（用户明确要求）：
 *   · 持续跟随播放时长（每条 2~5 秒可调，默认 2.5 秒）
 *   · **暂停时不消失** —— 停下来正是为了看清它，这时消失反而没法用
 */
(function initNotes() {
  const bar = document.getElementById('note-bar');
  const input = document.getElementById('note-input');
  const durSel = document.getElementById('note-dur');
  const sendBtn = document.getElementById('btn-note-send');
  const cbDanmaku = document.getElementById('cb-danmaku');
  const layer = document.getElementById('danmaku-layer');
  const listBox = document.getElementById('note-view');
  const listEmpty = document.getElementById('note-empty');
  const cntEl = document.getElementById('note-cnt');
  if (!bar || !input || !layer) return;

  let notes = [];               // 当前项目的全部备注
  let loadedFor = null;         // 已加载的项目 id（切项目要重载）
  let notesLoadGen = 0;
  let showing = null;           // 当前弹幕显示的那条（"闩住"而不是每次重算，见 danmaku.js）
  let flashId = null;           // 刚写下的那条 → 高亮

  const durOf = danmakuDuration;   // 与服务端 clampDur 同一套范围（2~5 秒）

  /* ── 弹幕层 ── */
  function hideDanmaku() {
    showing = null;
    layer.replaceChildren();
  }

  function paintDanmaku(n) {
    /* 气泡里只显示备注正文：时间点是"这条备注记在哪"，播放中显示出来等于重复了进度条的位置，
       用户要求去掉。 */
    layer.innerHTML = `<div class="dmk${n.id === flashId ? ' is-new' : ''}">${escapeHtml(n.text)}</div>`;
    flashId = null;
  }

  /** 播放位置 → 该显示哪条备注。判定逻辑在 ../danmaku.js（纯函数，可离线测）。
   *  "闩住"模型而不是每帧重算：**暂停时位置不变 → 窗口不会走完 → 弹幕保持显示**，
   *  这正是用户要的"暂停不消失"。 */
  function tickDanmaku() {
    if (!cbDanmaku || !cbDanmaku.checked) { if (showing) hideDanmaku(); return; }
    const t0 = Number(video.currentTime) || 0;
    const next = pickDanmaku(notes, t0, showing);
    if (!next) { if (showing) hideDanmaku(); return; }
    if (showing && showing.id === next.id) { showing = next; return; }   // 还在窗口内，不重绘（重绘会重放动画、看着在闪）
    showing = next;
    paintDanmaku(next);
    markCurrentRow();
  }
  video.addEventListener('timeupdate', tickDanmaku);
  video.addEventListener('seeked', () => { hideDanmaku(); tickDanmaku(); });
  if (cbDanmaku) {
    cbDanmaku.addEventListener('change', () => {
      if (layer) layer.classList.toggle('is-off', !cbDanmaku.checked);
      try { localStorage.setItem('sf.danmaku', cbDanmaku.checked ? '1' : '0'); } catch {}
      if (cbDanmaku.checked) tickDanmaku(); else hideDanmaku();
    });
    try {
      const saved = localStorage.getItem('sf.danmaku');
      if (saved === '0') { cbDanmaku.checked = false; layer.classList.add('is-off'); }
    } catch {}
  }

  /* ── 备注列表（日志页第三个板块）── */
  function markCurrentRow() {
    if (!listBox) return;
    const cur = showing ? showing.id : null;
    for (const row of listBox.querySelectorAll('.note-row')) {
      row.classList.toggle('is-here', !!cur && row.dataset.id === cur);
    }
  }

  function renderList() {
    if (!listBox) return;
    const sorted = notes.slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    if (listEmpty) listEmpty.hidden = sorted.length > 0;
    if (cntEl) { cntEl.textContent = sorted.length ? String(sorted.length) : ''; cntEl.hidden = !sorted.length; }
    if (!sorted.length) { listBox.innerHTML = ''; return; }
    listBox.innerHTML = sorted.map((n) => {
      const at = Number(n.at) || 0;
      const d = durOf(n);
      return `<div class="note-row" data-id="${escapeHtml(n.id)}">`
        + `<span class="note-t" data-seek="${at}" title="跳到 ${fmtTime(at)}">${escapeHtml(fmtTime(at).replace(/^00:/, ''))}</span>`
        + `<span class="note-text">${escapeHtml(n.text)}`
        + `<span class="note-meta">停留 ${d} 秒 · ${escapeHtml(String(n.createdAt || '').replace('T', ' ').slice(0, 16))}</span>`
        + `</span>`
        + `<button type="button" class="note-go" data-seek="${at}" title="跳到该位置">${ico('play')}</button>`
        + `<button type="button" class="note-del" data-del="${escapeHtml(n.id)}" title="删除这条备注">${ico('trash')}</button>`
        + `</div>`;
    }).join('');
    markCurrentRow();
  }

  async function loadNotes(force) {
    const gen = ++notesLoadGen;
    const project = state.project;
    const pid = state.project && state.project.id;
    if (!pid) {
      notes = []; loadedFor = null; renderList(); hideDanmaku();
      if (listBox) listBox.innerHTML = '<div class="note-empty-row">备注需要项目模式（备注存在项目目录里）</div>';
      return;
    }
    if (!force && loadedFor === pid) return;
    try {
      const r = await fetch(`/api/projects/${pid}/notes`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (state.project !== project || gen !== notesLoadGen) return;
      notes = Array.isArray(j.notes) ? j.notes : [];
      loadedFor = pid;
      renderList();
    } catch (e) {
      if (state.project === project && listBox) listBox.innerHTML = `<div class="note-empty-row">读取备注失败：${escapeHtml(String((e && e.message) || e))}</div>`;
    }
  }

  async function sendNote() {
    if (!state.project) { toast('备注需要项目模式（备注存在项目目录里）', 4600); return; }
    const text = String(input.value || '').trim();
    if (!text) { input.focus(); return; }
    const at = Number(video.currentTime) || 0;
    const danmaku = durSel ? Number(durSel.value) || DUR_DEFAULT : DUR_DEFAULT;
    const project = state.project;
    const pid = project.id;
    sendBtn.disabled = true;
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/notes`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ at, text, danmaku }),
      });
      const j = await r.json().catch(() => ({}));
      if (state.project !== project || state.project?.id !== pid) return;
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      notes = Array.isArray(j.notes) ? j.notes : notes.concat(j.note ? [j.note] : []);
      loadedFor = pid;
      input.value = '';
      flashId = j.note ? j.note.id : null;
      showing = null;                     // 立刻重算：新备注多半就在当前时间点
      renderList();
      tickDanmaku();
      logOp('note', `备注 @${fmtTime(at)}`, text.slice(0, 120), '用户在播放中随手记下（不改字幕）');
      toast(`备注已记在 ${fmtTime(at)}（停留 ${danmaku} 秒）`, 3200);
    } catch (e) {
      if (state.project === project) toast('备注保存失败：' + ((e && e.message) || e), 5200);
    } finally {
      sendBtn.disabled = false;
      if (state.project === project) input.focus();
    }
  }

  sendBtn.addEventListener('click', sendNote);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendNote(); }
    // 别让空格在这里触发播放/暂停（输入框里打字时）
    e.stopPropagation();
  });

  /* 列表里的跳转 / 删除（事件委托，列表会重绘） */
  if (listBox) {
    listBox.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-del]');
      if (del) {
        const project = state.project;
        const pid = project?.id;
        if (!pid) return;
        const id = del.dataset.del;
        const note = notes.find(n => n.id === id);
        if (!note) return;
        panel.showConfirm('删除备注', `删除这条备注？\n\n${note.text.slice(0, 120)}`, '删除', '取消', async () => {
          if (state.project !== project || state.project?.id !== pid) return;
          try {
            const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/notes?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
            const j = await r.json().catch(() => ({}));
            if (state.project !== project || state.project?.id !== pid) return;
            if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
            notes = Array.isArray(j.notes) ? j.notes : notes.filter(n => n.id !== id);
            if (showing && showing.id === id) hideDanmaku();
            renderList();
            toast('已删除该备注', 2400);
          } catch (err) {
            if (state.project === project) toast('删除失败：' + ((err && err.message) || err), 4600);
          }
        });
        return;
      }
      const go = e.target.closest('[data-seek]');
      if (go) {
        const t0 = Number(go.dataset.seek) || 0;
        // 停在备注**开始时**：这样它正好落在弹幕窗口里，不会被判成过期
        requestSeek(t0);
        hideDanmaku();
        tickDanmaku();
        toast(`已跳到 ${fmtTime(t0)}`, 1800);
      }
    });
  }

  const rf = document.getElementById('btn-note-refresh');
  if (rf) rf.addEventListener('click', async () => { await loadNotes(true); toast('已刷新备注', 1800); });

  // 进入「备注列表」时按需加载；切项目由 project.js 打开项目时调 __notesReload() 重载
  const pane = document.getElementById('log-pane-note');
  window.__onNotesShown = () => { loadNotes(false); };
  window.__notesReload = () => { loadNotes(true); };
  if (pane && !pane.hidden) loadNotes(false);
})();

/* 界面语言: 只有中文(zh-CN)。工具是给国人做双语字幕的, 英文 UI 没有意义, 已移除。
 * 文案层(js/i18n.js)保留 —— 它的另一个用途是 lang/zh-CN.json(键=原文, 值可改) 让用户自己润色措辞。 */
applySensitivity();
applyTrackMode(false);
applyTlHeight();
applyPanelWidth();
initFxControls();
initStylePresetControls();
const effectSchemes = initEffectSchemes({
  getProject: () => state.project,
  getDocument: () => state.assDoc,
  getFormat: () => state.format,
  capturePreset: captureStylePreset,
  legacyConfig: legacyFxConfig,
  applyConfig(config, refresh, scale) {
    state.postProcessConfig = config;
    if (typeof scale === 'number') {
      rngFont.value = String(scale);
      rngFont.dispatchEvent(new Event('input'));
    }
    if (refresh && state.format === 'ass' && state.assDoc) assPlayer.updateNow(state.assDoc.serialize());
  },
  applyStyle: applySubtitleSchemeStyle,
  saveSubtitle: () => Projects.scheduleSave(),
  syncControls: syncFxUi,
  confirmDelete: onYes => panel.showConfirm('删除方案', '删除这个字幕方案？已套用的稿件会保留当前样式和效果。', '删除', '取消', onYes),
  download,
  ensureFont: ensureSystemFont,
  enhanceFontInput,
  rememberFont: (font, file) => assPlayer.cacheFont(font, file, false),
  toast,
});

const screenOverlayUI = initScreenOverlayUI({
  getAssDoc: () => state.assDoc,
  getFormat: () => state.format,
  video,
  stage: document.getElementById('video-stage'),
  seekTo: (sec) => { video.currentTime = sec; assPlayer.seek(sec); },
  commitOverlays(items, reloadFonts) {
    if (!state.assDoc || state.format !== 'ass') return;
    const meta = serializeOverlaysMeta(items);
    state.assDoc.setScriptInfoComment(OVERLAY_META_KEY, meta);
    const text = state.assDoc.serialize();
    if (reloadFonts) {
      const extraFonts = items.map(i => i.font).filter(Boolean);
      assPlayer.load(text, extraFonts);
    } else {
      assPlayer.updateNow(text);
    }
    if (state.project) Projects.scheduleSave();
  },
  toast,
  tr: t,
  onChange: () => {
    if (state.editorMode === 'overlay') {
      rebuildOverlayLanes();
      renderOverlaySubList();
    }
  },
  onConfirm: (title, msg, onYes) => panel.showConfirm(title, msg, '删除', '取消', onYes),
});

/* ── 普通字幕 / ASS 嵌字 双模式时间轴 + 「字幕」Tab 内 ASS | 嵌字 子标签 ── */
const EDITOR_MODE_KEY = 'sf-editor-mode';
state.editorMode = 'subtitle';
let expandedOvKey = '';
const ovListEl = document.getElementById('overlay-cue-list');
const cueListEl = document.getElementById('cue-list');
const subsPanelHead = document.querySelector('#tab-subs > .panel-head');
const subsSubAss = document.getElementById('subs-sub-ass');
const subsSubOverlay = document.getElementById('subs-sub-overlay');

function fmtOvClock(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}

function undockOverlayEditors() {
  window.__sfScenes?.dockTo?.(null);
  screenOverlayUI?.dockEditor?.(null);
}

function expandOverlayCard(ovKind, idOrIdx, seek = true) {
  expandedOvKey = ovKind === 'scene' ? `scene:${idOrIdx}` : `overlay:${idOrIdx}`;
  if (ovKind === 'scene') {
    screenOverlayUI?.closeStage?.();
    window.__sfScenes?.selectByIndex?.(idOrIdx, seek);
  } else {
    window.__sfScenes?.hideBox?.();
    screenOverlayUI?.selectById?.(idOrIdx, seek);
  }
  renderOverlaySubList();
}

function renderOverlaySubList() {
  if (!ovListEl) return;
  const activeEl = document.activeElement;
  if (activeEl && ovListEl.contains(activeEl) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) {
    const headTxt = activeEl.closest('.sf-ov-card')?.querySelector('.sf-ov-card-text');
    if (headTxt && (activeEl.name === 'text' || activeEl.classList.contains('sf-ov-textarea'))) {
      headTxt.textContent = String(activeEl.value || '').split('\n')[0] || '（空）';
    }
    return;
  }
  undockOverlayEditors();
  ovListEl.replaceChildren();

  const bar = document.createElement('div');
  bar.className = 'sf-ov-subbar';
  const addScene = document.createElement('button');
  addScene.type = 'button'; addScene.className = 'btn btn-mini btn-accent';
  addScene.textContent = t('+ 场景翻译');
  addScene.onclick = async () => {
    const t0 = video.currentTime || 0;
    const idx = await window.__sfScenes?.addAt?.(t0, Math.min(video.duration || t0 + 4, t0 + 4));
    if (idx >= 0) { expandedOvKey = 'scene:' + idx; rebuildOverlayLanes(); renderOverlaySubList(); }
  };
  const addBook = document.createElement('button');
  addBook.type = 'button'; addBook.className = 'btn btn-mini';
  addBook.textContent = t('+ 书与笔');
  addBook.onclick = () => {
    const it = screenOverlayUI?.addItem?.('book');
    if (it) { expandedOvKey = 'overlay:' + it.id; rebuildOverlayLanes(); renderOverlaySubList(); }
  };
  const addChat = document.createElement('button');
  addChat.type = 'button'; addChat.className = 'btn btn-mini';
  addChat.textContent = t('+ 聊天框');
  addChat.onclick = () => {
    const it = screenOverlayUI?.addItem?.('chat');
    if (it) { expandedOvKey = 'overlay:' + it.id; rebuildOverlayLanes(); renderOverlaySubList(); }
  };
  bar.append(addScene, addBook, addChat);
  ovListEl.append(bar);

  const combined = [];
  (window.__sfScenes?.list?.() || []).forEach((s, idx) => {
    combined.push({
      key: 'scene:' + idx, ovKind: 'scene', idx, kindLabel: '场景翻译', badgeCls: 'sf-ov-badge-sign',
      start: Number(s.start) || 0, end: Math.max((Number(s.start) || 0) + 0.1, Number(s.end) || 0),
      text: String(s.text || s.sourceText || '').split('\n')[0] || '空白场景翻译',
    });
  });
  for (const i of screenOverlayUI?.getItems?.() || []) {
    combined.push({
      key: 'overlay:' + i.id, ovKind: 'overlay', id: i.id,
      kindLabel: i.kind === 'book' ? '书与笔' : i.kind === 'chat' ? '聊天框' : '告示牌',
      badgeCls: 'sf-ov-badge-' + i.kind,
      start: i.start, end: i.end,
      text: i.kind === 'chat'
        ? (`${(i.messages || []).length} 条 · ${i.messages?.[0]?.text || '无消息'}`)
        : (String(i.pageHeader || i.text || '').split('\n')[0] || '空白嵌字'),
    });
  }
  combined.sort((a, b) => a.start - b.start);

  if (!combined.length) {
    const empty = document.createElement('p');
    empty.className = 'sf-ov-empty';
    empty.textContent = t('暂无嵌字。可在时间轴轨道上直接拖动空白处新建，或点击上方按钮添加。');
    ovListEl.append(empty);
    return;
  }

  for (const entry of combined) {
    const isExp = entry.key === expandedOvKey;
    const card = document.createElement('div');
    card.className = 'sf-ov-card' + (isExp ? ' active' : '');
    const head = document.createElement('div');
    head.className = 'sf-ov-card-head';
    const badge = document.createElement('span');
    badge.className = 'sf-ov-badge ' + entry.badgeCls;
    badge.textContent = t(entry.kindLabel);
    const time = document.createElement('span');
    time.className = 'sf-ov-time';
    time.textContent = `${fmtOvClock(entry.start)}–${fmtOvClock(entry.end)}`;
    const txt = document.createElement('span');
    txt.className = 'sf-ov-card-text';
    txt.textContent = entry.text;
    head.append(badge, time, txt);
    head.addEventListener('click', () => {
      if (isExp) {
        expandedOvKey = '';
        undockOverlayEditors();
        window.__sfScenes?.hideBox?.();
        screenOverlayUI?.closeStage?.();
        renderOverlaySubList();
      } else {
        expandOverlayCard(entry.ovKind, entry.ovKind === 'scene' ? entry.idx : entry.id, true);
      }
    });
    card.append(head);

    if (isExp) {
      const body = document.createElement('div');
      body.className = 'sf-ov-card-body';
      if (entry.ovKind === 'scene') {
        window.__sfScenes?.selectByIndex?.(entry.idx, false);
        window.__sfScenes?.dockTo?.(body);
      } else {
        screenOverlayUI?.selectById?.(entry.id, false);
        screenOverlayUI?.dockEditor?.(body);
      }
      card.append(body);
    }
    ovListEl.append(card);
  }
}

function rebuildOverlayLanes() {
  if (state.editorMode !== 'overlay') return;
  const scenes = (window.__sfScenes?.list?.() || []).map((s, idx) => ({
    start: Number(s.start) || 0,
    end: Math.max((Number(s.start) || 0) + 0.1, Number(s.end) || 0),
    text: s.text || '场景翻译',
    color: '#d98a4a',
    ref: { ovKind: 'scene', index: idx },
    row: { ovKind: 'scene', index: idx },
  })).sort((a, b) => a.start - b.start);
  const ovItems = screenOverlayUI?.getItems?.() || [];
  const books = ovItems.filter(i => i.kind === 'book').map(i => ({
    start: i.start,
    end: i.end,
    text: i.pageHeader || i.text || '书与笔',
    color: '#c4a86e',
    ref: { ovKind: 'overlay', id: i.id },
    row: { ovKind: 'overlay', id: i.id },
  })).sort((a, b) => a.start - b.start);
  const chats = ovItems.filter(i => i.kind === 'chat' || i.kind === 'sign').map(i => ({
    start: i.start,
    end: i.end,
    text: i.kind === 'chat' ? `聊天框 (${(i.messages || []).length} 条)` : (i.text || '静态告示牌'),
    color: i.kind === 'chat' ? '#5d87b8' : '#b8945f',
    ref: { ovKind: 'overlay', id: i.id },
    row: { ovKind: 'overlay', id: i.id },
  })).sort((a, b) => a.start - b.start);
  timeline.setLanes([
    { label: '场景翻译', color: '#d98a4a', cues: scenes },
    { label: '书与笔', color: '#c4a86e', cues: books },
    { label: '聊天框 / 其它', color: '#5d87b8', cues: chats },
  ]);
  timeline.touch();
}
function setEditorMode(mode, persist = true) {
  const next = mode === 'overlay' ? 'overlay' : 'subtitle';
  state.editorMode = next;
  if (persist) { try { localStorage.setItem(EDITOR_MODE_KEY, next); } catch {} }
  const bSub = document.getElementById('btn-mode-subtitle');
  const bOv = document.getElementById('btn-mode-overlay');
  const sel = document.getElementById('set-editor-mode');
  if (bSub) { bSub.classList.toggle('active', next === 'subtitle'); bSub.setAttribute('aria-selected', String(next === 'subtitle')); }
  if (bOv) { bOv.classList.toggle('active', next === 'overlay'); bOv.setAttribute('aria-selected', String(next === 'overlay')); }
  if (subsSubAss) { subsSubAss.classList.toggle('active', next === 'subtitle'); subsSubAss.setAttribute('aria-selected', String(next === 'subtitle')); }
  if (subsSubOverlay) { subsSubOverlay.classList.toggle('active', next === 'overlay'); subsSubOverlay.setAttribute('aria-selected', String(next === 'overlay')); }
  if (sel) sel.value = next;
  if (subsPanelHead) subsPanelHead.hidden = next === 'overlay';
  if (cueListEl) cueListEl.hidden = next === 'overlay';
  if (ovListEl) ovListEl.hidden = next !== 'overlay';
  timeline.clearRangeSel();
  timeline.setMode(next);
  window.__sfScenes?.setTimelineMode?.(next === 'overlay');
  screenOverlayUI?.setOverlayMode?.(next === 'overlay');
  if (next === 'overlay') {
    panel.showTab('subs');
    rebuildOverlayLanes();
    renderOverlaySubList();
  } else {
    undockOverlayEditors();
    rebuildItemsAndLanes(true);
  }
}
if (window.__sfScenes) window.__sfScenes.onChange = () => {
  if (state.editorMode === 'overlay') {
    rebuildOverlayLanes();
    renderOverlaySubList();
  }
};
subsSubAss?.addEventListener('click', () => setEditorMode('subtitle'));
subsSubOverlay?.addEventListener('click', () => setEditorMode('overlay'));
document.getElementById('btn-mode-subtitle')?.addEventListener('click', () => setEditorMode('subtitle'));
document.getElementById('btn-mode-overlay')?.addEventListener('click', () => setEditorMode('overlay'));
document.getElementById('set-editor-mode')?.addEventListener('change', (e) => setEditorMode(e.target.value));
try {
  const savedMode = localStorage.getItem(EDITOR_MODE_KEY);
  if (savedMode === 'overlay') setEditorMode('overlay', false);
} catch {}

/* 调试钩子(测试用) */
initBadCatFilter();

window.__dbg = { state, assPlayer, overlay, timeline, panel, video, selectItem, buildCleanAss, detectRowProblems, fixRow, openFixForRow, deleteItem, itemsInRange, refreshRangeBar, refreshDynamicSubtitles, buildWordSpecs, assPlainText, fontInstalled, syncBlockFonts, refreshFontNotes };

/* ═══════════ 项目系统接线 ═══════════ */
// 返回意图出现时就停掉旧稿的补测和待启动预览，不等 View Transition 完成截图。
// 已显示的字幕保留至截图，保存仍由项目路由负责。
window.addEventListener('hashchange', () => {
  if (location.hash !== '#/home') return;
  cancelProjectParse();
  cancelPreview();
  panel.cancelPendingMeasurements();
  ++assRenderGen;
  clearTimeout(assRenderTimer);
  if (state.project && !assPlayer.ready) assPlayer.dispose();
});

const Projects = initProjects({
  prepareProjectAss,
  state, video, timeline, panel, toast, routeSub, loadVideoUrl, setPlaybackAudioMode, resumeRerecog,
  jobCardShow, jobCardDone,
  readWorkloadItems,
  onProjectChanged: (doc) => { effectSchemes?.loadSelection(doc); screenOverlayUI?.syncProject(); },
  waitForEffectSave: effectSchemes?.waitForSave,
  onEditorLeave: rimClose,
  // 打开项目的进度卡（右下角 #job-card）：读 3~4MB 字幕 + 同步解析的这段时间里
  // 界面是静止的，得让用户看见"在打开"，也得看见打开了多大的稿子。
  openCardBegin, openCardLabel, openCardFail,
  logOp,   // ⚠ 必须经 ctx 传入：logOp 是本模块的局部函数，project.js 里 typeof logOp 恒为
           //   'undefined'（模块作用域互不相通），于是"加进热词表"那条操作日志从来没记上。
});

// Narrow, renderer-only close/hide hooks: no Node or privileged IPC is exposed to the page.
window.__subfabricFlushSave = () => {
  if (panel && panel.editItem && typeof panel.commitEdit === 'function') panel.commitEdit({ switching: true });
  return Promise.all([Projects.flushSave(), Projects.flushHotwordSettings(), window.sfSaveScenes?.(window.__sfCurrentProjectId?.())]);
};
window.__subfabricPausePlayback = pausePlayback;

/* 术语表校对要用 Projects.openProject() 在应用后重新载入稿件，所以放在 Projects 之后接线。 */
initGlossaryReview({ state, toast, projects: Projects, logOp });
/* 全片语义重分句：规划走服务端 LLM，落盘复用编辑器自己的 splitRowAt。 */
initResegLLM();
/* 两个「高级字幕操作」按钮的右键菜单：全片 / 区域（区域走时间范围弹窗）。 */
initAdvancedOpMenus();
initDesktopActions();
initOpRangeDialog();

/* ═══════════ 主循环 ═══════════ */
function tick() {
  if (location.hash === '#/home') {
    requestAnimationFrame(tick);
    return;
  }
  window.__tickCount = (window.__tickCount || 0) + 1;
  /* seek 未完成时先用目标时间驱动 UI（时间轴播放头、列表跟随、字幕预览），
     视频画面本身会在 seeked 后追上；播放中 previewSeekT 为 null。 */
  const t = previewSeekT != null ? previewSeekT : video.currentTime;
  overlay.update(t);
  // 非播放句编辑仅更新数据；第一次播入被修改句时再同步真实 ASS 轨。
  if (pendingPlaybackRows.size && !previewTrack && !wordPreviewTrackRow
    && !(editPreview && editRowVisible(editPreview.row))
    && [...pendingPlaybackRows].some(editRowVisible)) {
    assPlayer.updateNow(state.assDoc.serialize());
    pendingPlaybackRows.clear();
  }
  // 播放头进出正在编辑的句子时切换临时轨；离开即恢复真实 ASS。
  if (editPreview && editRowVisible(editPreview.row) !== !!previewTrack) queueEditPreview();
  if (wordPreviewTrackRow && !editRowVisible(wordPreviewTrackRow)) clearWordPreview();
  timeline.drawIfNeeded(t, !video.paused);
  panel.setPlayingByTime(t);
  const cursorText = fmtTime(t);
  if (tlCursor.textContent !== cursorText) tlCursor.textContent = cursorText;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

/* ── 诊断上报: 页面状态快照回传服务端 → logs/diag.json(排查渲染问题用, 无副作用) ──
 * 沙箱里没法直连 localhost 跑浏览器, 于是让用户浏览器把真实数据交回来:
 * 刷新页面 6s/12s 后自动上报; 控制台也可手动 window.__diag()。 */
(function initDiag() {
  const errs = [];
  window.addEventListener('error', (e) => {
    errs.push('error: ' + (e.message || '') + ' @' + String(e.filename || '').split('/').pop() + ':' + (e.lineno || 0));
  });
  window.addEventListener('unhandledrejection', (e) => {
    errs.push('reject: ' + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason).slice(0, 300));
  });
  const rect = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), display: getComputedStyle(el).display };
  };
  const snap = () => {
    try {
      const app = document.getElementById('app');
      const cs = app ? getComputedStyle(app) : null;
      const cv = document.getElementById('timeline');
      const lc = document.getElementById('log-view');
      const act = document.querySelector('.ptab.active');
      return {
        stamp: String(window.__BUILD_STAMP || ''),
        href: location.href,
        win: window.innerWidth + 'x' + window.innerHeight,
        tlH: cs ? cs.getPropertyValue('--tl-h').trim() : '',
        gridRows: cs ? cs.gridTemplateRows : '',
        tickCount: window.__tickCount || 0,
        tlPanel: rect(document.getElementById('timeline-panel')),
        wrap: rect(document.getElementById('tl-canvas-wrap')),
        canvas: cv ? Object.assign(rect(cv), { attrW: cv.width, attrH: cv.height }) : null,
        // 虚拟滚动后 DOM 里只有可视窗口那些卡, 总数要看 panel.filtered
        cueCards: document.querySelectorAll('.cue-card').length,
        cueCardsTotal: (window.__dbg && window.__dbg.panel && window.__dbg.panel.filtered) ? window.__dbg.panel.filtered.length : null,
        logView: lc ? Object.assign(rect(lc), { lines: lc.childElementCount }) : null,
        /* 「日志」页排查用：三个板块各自的可见性/尺寸/内容量。
         * 用户报"日志栏完全空的"，而 logView.lines 明明 > 0 —— 说明内容在、
         * 但看不见。必须把**每个 pane 的几何与 display** 都回传，才能分清是
         * "没数据"还是"有数据但高度/显示出了问题"。 */
        logPanel: (() => {
          const t = document.getElementById('tab-logs');
          if (!t) return { missing: true };
          const one = (id) => {
            const el = document.getElementById(id);
            if (!el) return null;
            const cs = getComputedStyle(el);
            const b = el.getBoundingClientRect();
            return {
              hidden: !!el.hidden, display: cs.display, vis: cs.visibility,
              flex: cs.flex, minH: cs.minHeight, overflowY: cs.overflowY,
              w: Math.round(b.width), h: Math.round(b.height),
              kids: el.childElementCount,
            };
          };
          /** 从元素往上数到 #app，把每层的 id/class/display 都带出来。
           *  这是判断"内容在但被祖先隐藏了"最直接的证据。 */
          const chain = (el) => {
            const out = [];
            let n = el;
            while (n && n !== document.documentElement) {
              const cs = getComputedStyle(n);
              const b = n.getBoundingClientRect();
              out.push({
                tag: n.tagName.toLowerCase() + (n.id ? '#' + n.id : '')
                  + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\s+/).join('.') : ''),
                display: cs.display, vis: cs.visibility, overflow: cs.overflow,
                w: Math.round(b.width), h: Math.round(b.height),
              });
              if (n.id === 'app') break;
              n = n.parentElement;
            }
            return out;
          };
          const csT = getComputedStyle(t);
          return {
            tabDisplay: csT.display, tabActive: t.classList.contains('active'),
            tabH: Math.round(t.getBoundingClientRect().height),
            tabParentChain: chain(t),
            editorPanelActiveTab: (window.__panel && window.__panel._tab) || null,
            panes: { app: one('log-pane-app'), op: one('log-pane-op'), note: one('log-pane-note') },
            views: { log: one('log-view'), oplog: one('oplog-view'), note: one('note-view') },
            empties: {
              log: one('log-empty'), oplog: one('oplog-empty'), note: one('note-empty'),
            },
            subtabs: [...document.querySelectorAll('.log-subtab')].map(b => ({
              t: b.dataset.log, active: b.classList.contains('active'),
              hidden: !!b.hidden, h: Math.round(b.getBoundingClientRect().height),
            })),
            subtabCount: document.querySelectorAll('.log-subtab').length,
            // 前几条运行日志的文字（确认到底渲染了什么）
            sample: lc ? [...lc.children].slice(0, 3).map(d => (d.textContent || '').slice(0, 90)) : null,
            opCount: (document.getElementById('oplog-view') || {}).childElementCount,
            noteCount: (document.getElementById('note-view') || {}).childElementCount,
          };
        })(),
        activeTab: act ? act.dataset.tab : null,
        tabs: [...document.querySelectorAll('#panel-tabs .ptab')].map(b => ({
          t: b.dataset.tab, active: b.classList.contains('active'), hidden: !!b.hidden })),
        tabBodies: [...document.querySelectorAll('.tab-body')].map(b => ({
          id: b.id, active: b.classList.contains('active'), display: getComputedStyle(b).display })),
        panelTab: (window.__panel && window.__panel._tab) || null,
        panelTabBtns: (window.__panel && window.__panel._tabBtns) ? window.__panel._tabBtns.length : null,
        appChildren: (() => {
          const app = document.getElementById('app');
          if (!app) return null;
          return [...app.children].map(el => {
            const b = el.getBoundingClientRect();
            const c = getComputedStyle(el);
            return {
              tag: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ').join('.') : ''),
              area: c.gridArea, row: c.gridRowStart, col: c.gridColumnStart,
              pos: c.position, display: c.display,
              y: Math.round(b.y), h: Math.round(b.height),
            };
          });
        })(),
        appBox: (() => {
          const app = document.getElementById('app');
          return app ? { clientH: app.clientHeight, scrollH: app.scrollHeight, bodyScrollH: document.body.scrollHeight } : null;
        })(),
        timelineInfo: (() => {
          const tl = window.__timeline;
          if (!tl) return null;
          return {
            duration: tl.duration, scale: tl.scale, t0: tl.t0,
            lanes: tl.lanes ? tl.lanes.length : null,
            cues: tl.lanes ? tl.lanes.reduce((n, l) => n + (l.cues ? l.cues.length : 0), 0) : null,
            hasDraw: typeof tl.draw === 'function',
          };
        })(),
        logClients: null,
        errors: errs.slice(0, 20),
      };
    } catch (e) { return { diagError: String((e && e.message) || e) }; }
  };
  const post = () => {
    try {
      fetch('/api/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(snap()) }).catch(() => {});
    } catch {}
  };
  window.__diag = post;
  setTimeout(post, 6000);
  setTimeout(post, 12000);
})();

/* ── 首页版本号 + 代码更新提示 ──
 * 必须是模块级: 首页/项目/编辑器三种路由都要生效。曾经放在 boot() 的 #/editor
 * 分支之后 —— 首页与项目模式会提前 return, 于是标题版本号永远是 HTML 里的硬编码值。 */
(function initVersionCheck() {
  const pageStamp = String(window.__BUILD_STAMP || '');
  let banner = null;
  const showBanner = () => {
    if (banner) return;
    banner = document.createElement('div');
    banner.className = 'sf-version-banner';
    banner.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:9999;'
      + 'background:#2563eb;color:#fff;padding:8px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.3);'
      + 'font:13px/1.4 system-ui,sans-serif;display:flex;gap:10px;align-items:center;cursor:pointer;';
    banner.innerHTML = '已发布新版本，点击此处刷新页面 <b style="text-decoration:underline">刷新</b>';
    banner.addEventListener('click', () => location.reload(true));
    (document.body || document.documentElement).appendChild(banner);
  };
  // 缺 libass 渲染器时的警示横幅（可关闭；依赖补上后由轮询自动撤掉）
  let vendorBanner = null, vendorDismissed = false;
  const hideVendorBanner = () => { if (vendorBanner) { vendorBanner.remove(); vendorBanner = null; } };
  const showVendorBanner = (hint) => {
    if (vendorBanner || vendorDismissed) return;
    vendorBanner = document.createElement('div');
    vendorBanner.className = 'sf-vendor-banner';
    vendorBanner.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:9998;'
      + 'max-width:min(760px,92vw);background:#b45309;color:#fff;padding:10px 14px;border-radius:8px;'
      + 'box-shadow:0 4px 16px rgba(0,0,0,.35);font:13px/1.5 system-ui,sans-serif;display:flex;'
      + 'gap:12px;align-items:flex-start;';
    const text = document.createElement('div');
    text.textContent = hint || '视频区不显示字幕：缺少 libass 渲染器，请运行 node editor/scripts/fetch-vendor.js';
    const close = document.createElement('button');
    close.textContent = '知道了';
    close.style.cssText = 'flex:none;background:rgba(255,255,255,.18);color:#fff;border:0;'
      + 'border-radius:6px;padding:3px 10px;cursor:pointer;font:inherit;';
    close.addEventListener('click', () => { vendorDismissed = true; hideVendorBanner(); });
    vendorBanner.appendChild(text);
    vendorBanner.appendChild(close);
    (document.body || document.documentElement).appendChild(vendorBanner);
  };

  const tick = async () => {
    try {
      const r = await fetch('/api/version', { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.version) {
        const lv = document.getElementById('app-version');
        if (lv) lv.textContent = 'v' + j.version;   // 版本号永远跟运行中的服务端一致(不用改 HTML)
      }
      if (pageStamp && j && String(j.stamp) !== pageStamp) showBanner();
      // 渲染依赖自检：缺 libass 时视频区不会有字幕，且用户很难想到原因。
      // 挂在同一个轮询上 → 跑完 fetch-vendor.js 后横幅**自动消失**，不必重启。
      if (j && j.vendorOk === false) showVendorBanner(j.vendorHint);
      else hideVendorBanner();
    } catch {}
  };
  tick();                       // 立即填一次, 别等 4 秒
  setTimeout(tick, 4000);
  setInterval(tick, 30000);
})();

/* ═══════════ 示例自动加载(仅 #/editor 直开时; 正常入口是项目主界面 #/home) ═══════════ */
(async function boot() {
  await initI18n();
  for (const menu of document.querySelectorAll('#card-menu, #tl-menu')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tl-menu-item';
    button.dataset.act = 'position';
    button.textContent = t('字幕位置');
    menu.querySelector('[data-act="word-continuity"]').before(button);
  }                      // 载入 lang/zh-CN.json(用户可改措辞的词典) + 应用到静态 DOM
  applyIcons();                          // 把 data-ico 声明的地方插成内联 SVG 图标
  initDisplayLayout(panel, video, t, assPlayer, toast);
  panel.setBadge('还没打开');
  panel.setFileName('');
  timeline.setDuration(0);

  // 路由由 project.js 接管: 首页 / 新建 / 全局设置 / 项目编辑器；#/editor 保留旧直开模式
  if ((location.hash || '#/home') !== '#/editor') {
    Projects.applyHash();
    return;
  }

  let samples = null;
  try {
    const resp = await fetch('/api/samples');
    samples = await resp.json();
  } catch { return; }
  if (!samples) return;

  const firstVideo = samples.videos[0];
  const firstSrt = samples.subs.find(s => s.kind === 'srt');
  const firstAss = samples.subs.find(s => s.kind === 'ass' || s.kind === 'ssa');

  const btnV = document.getElementById('btn-sample-video');
  const btnS = document.getElementById('btn-sample-srt');
  const btnA = document.getElementById('btn-sample-ass');
  // 示例按钮已从设置面板移除(可能为 null): 仅为旧 DOM 兼容保留空保护
  if (!firstVideo && btnV) btnV.disabled = true;
  if (!firstSrt && btnS) btnS.disabled = true;
  if (!firstAss && btnA) btnA.disabled = true;
  if (firstVideo && btnV) btnV.addEventListener('click', () => loadVideoUrl(firstVideo.url, firstVideo.name));
  if (firstSrt && btnS) btnS.addEventListener('click', () => loadSubUrl(firstSrt.url, firstSrt.name));
  if (firstAss && btnA) btnA.addEventListener('click', () => loadSubUrl(firstAss.url, firstAss.name));

  // 自动加载示例视频 + 示例 SRT, 开箱即用
  // 延迟到 window load 之后: 避免大视频流阻塞页面 load 事件
  const autoLoad = async () => {
    if (firstVideo) loadVideoUrl(firstVideo.url, firstVideo.name);
    if (firstSrt) await loadSubUrl(firstSrt.url, firstSrt.name);
  };
  if (document.readyState === 'complete') setTimeout(autoLoad, 100);
  else window.addEventListener('load', () => setTimeout(autoLoad, 100));
})();
