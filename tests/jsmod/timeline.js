/** Canvas 时间轴: 胶片缩略图 + 分轨字幕块 + 缩放/平移/定位/拖动改时间/空白拖动新建 */
import { fmtTime, popOrigin } from './util.js';

const FILM_H = 46;       // 胶片缩略图条
const RULER_H = 20;      // 刻度
const WAVE_MIN = 24;     // 波形带低于此值就不画了(太空扁的包络看不出内容, 不如让位给字幕轨)
const WAVE_BOTTOM_PAD = 4; // 波形底缘离面板底的余量(留出底边线, 不贴死)
const WAVE_FILL = 220;     // 胶片条收起判据用的"典型满幅波形高"(保守值, 非硬上限)
const LANE_H = 34;       // 每轨高度
const LANE_GAP = 6;
const TEXT_PAD = 6;
/* 块内两行文字的字体基线（字号/字重/回退族）。
 * 字号改这里一处即可 —— zhFontOf/enFontOf 都从它拼，不会再出现两处写死不同的情况。 */
/* 中文行：**不加粗**（用户明确要求"字幕块里的中文字幕不要加粗，无论设置中文字幕是否加粗"）。
 *  字号是 17px，靠字号而不是字重来保证可读性 —— 加粗在 17px 下会让笔画糊在一起。
 *  EN 行同样**不加粗**（用户要求：时间轴上所有字幕块的字体统一取消加粗，且字重不跟随
 *  字体设置里的加粗选项）。字重是这里的常量，不读设置。 */
const ZH_TEXT = { weight: 400, px: 17, fallback: '"Microsoft YaHei", sans-serif' };
const EN_TEXT = { weight: 400, px: 15, fallback: '"Microsoft YaHei", sans-serif' };
const ZH_FONT = `${ZH_TEXT.weight} ${ZH_TEXT.px}px ${ZH_TEXT.fallback}`;
const EN_FONT = `${EN_TEXT.weight} ${EN_TEXT.px}px ${EN_TEXT.fallback}`;
/* 两行文字各自需要的竖直空间(px)，用于 _wordGeom 排布。取字号 + 一点行距，
 * 改动字号时必须同步 —— 否则分隔线/标记会压到字上。 */
const ZH_LINE = 19;
const EN_LINE = 18;
/* 坏行/空槽的红色虚线边框。原来是 [4,3]（4px 实 + 3px 空）—— 在 1.5px 线宽下
 * 密到像一层毛边，"这片全是毛病"的压迫感远大于它要表达的"这行时间或文本有异常"
 * （用户反馈："表明字幕异常的红框线条不要这么密集，稀疏一点，红线长一点"）。
 * 改成 11px 实 + 7px 空：一眼能看出是虚线，又不抢画面的注意力。 */
const DASH_BAD = [11, 7];
const DASH_EMPTY = [9, 6];
/* 中英分隔线 / 逐词轴的浅灰。
 * 原来 rgba(228,228,238,.42) —— 太透，压在波形上几乎看不见
 * （用户反馈："中间的横线颜色稍微深一点"）。
 *
 * 试算过几组（压在波形 rgb(123,123,140) / 块底 rgb(17,17,22) 上算对比度）：
 *     (228,228,238,.42)  压在波形 → rgb(166,166,181)   对比度 1.75 / vs块底 3.49
 *     (196,196,212,.62)  压在波形 → rgb(168,168,184)   对比度 1.78 / vs块底 4.82
 *     (180,180,198,.85)  压在波形 → rgb(171,171,189)   对比度 1.85 / vs块底 6.92  ← 取这个
 * 结论：**加深基色再提透明度会互相抵消**（第 2 行几乎和原来一样）；
 *      真正让线立住的是"少透一点"。第 3 行在没波形的地方对比度是原来的两倍，
 *      压在波形上也更清楚，同时仍是中性灰、不会抢两行文字。 */
const AXIS_COLOR = 'rgba(180,180,198,.85)';
const WORD_MARK = 'rgba(214,214,228,.85)';    // 逐词标记块
const WORD_MARK_HOT = 'rgba(255,255,255,.95)';// 拖动中的标记
const WORD_TEXT = '#e9e9f0';                  // 英文词文本(浅色, 与参考图一致)

/* ── 字幕块入场（2026-10-26）────────────────────────────────────────────
 * 时间轴板块的淡入结束后，可见字幕块按从左到右的顺序逐个淡入（只淡入，不上浮）。
 * 画布上的块不是 DOM，没法用 CSS 动画；这里用「起始时间 + 每块延迟」在绘制时算
 * 每一块的 opacity/位移，由 main.js 的既有 rAF 主循环驱动（drawIfNeeded 在入场窗口内
 * 保持重绘）。时间轴面板的 CSS 动画一结束（或刷新时已在播）调用 _armBlockEntrance()，
 * 它会把 startAt 放到面板动画结束之后，因此块不会在面板还在淡入时就先冒出来。 */
const BLOCK_ENTER_STAGGER = 28;       // 相邻块延迟（放慢后）
const BLOCK_ENTER_DUR = 480;          // 单块淡入时长
const BLOCK_ENTER_MAX_DELAY = 392;    // 延迟封顶（块再多也不会等太久）
const BLOCK_ENTER_BLUR = 300;         // 块全部浮现后，遮罩模糊度渐入的时长
const BLOCK_ENTER_WINDOW = BLOCK_ENTER_MAX_DELAY + BLOCK_ENTER_DUR + BLOCK_ENTER_BLUR + 80;

/**
 * 首词已经是整块字幕的起点，不再额外画一根逐词灰色标记。
 *
 * 为什么不是只在"首词恰好贴块起点"时隐藏：用户读的是块内的视觉语义——第一段
 * 英文文本本身已经告诉他"这是首词"，首词旁再放一根和后续词相同的抓手会像
 * 多出来的装饰条（见用户反馈截图）。首词仍可通过字幕块左边缘的下半区拖动，
 * 不会丢失调整首词开始时间的能力；后续词的标记继续保留，供逐词定位/拖动。
 */
export function hasVisibleWordMark(index) { return Number(index) > 0; }

/**
 * 词文字该从哪个 x 起画 —— 必须落在**块内文字的裁剪区**里。
 *
 * 为什么需要它（用户第二次报的遮挡：块里 `Home` 显示成 `ome`）：
 *   `_drawBlockText()` 把块内所有文字裁在 `ctx.rect(x1 + TEXT_PAD, …)`（左界比块左边缘
 *   往里一个 TEXT_PAD=6px），而逐词文字是按**词的真实时间位置**画的。首词的起点就等于块起点时
 *   （实测 fork 那份稿件：块 5.80 起、首词 `Home` 也是 5.80），文字起点 `x1` 落在裁剪左界
 *   `x1 + 6` 的左侧 —— 词的左脚被裁掉，看着就是"首词被遮挡/少了半个字母"。
 *
 * 判据：取 `max(词起点, 裁剪左界)`。夹过去之后仍放不下（下一个词太近）就不画文字，
 * 由调用方按 `avail` 判断；不会把相邻两个词的字画到一起。
 *
 * @param {number} wx      词的真实起点(px)
 * @param {number} x1      块左边缘(px)
 * @param {number} pad     块内文字的左内边距（= TEXT_PAD）
 * @returns {number} 建议的文字起点(px，未取整)
 */
export function wordTextX(wx, x1, pad) {
  const clipLeft = Number(x1) + Number(pad);
  return Math.max(Number(wx), clipLeft);
}

/* ── 块内字体：跟稿件样式同步 ──────────────────────────────────────────
 * 时间轴块上的字应当是"视频里真播出来的那套字" —— 否则改字时字宽对不上。
 * 从样式名拼出 CSS font 简写；名字里可能有引号/反斜杠，先清一遍防注入与串行
 * （与 font-picker.js 的 safeFamily 同一约定）。 */
function cssFamily(name) {
  return String(name || '').replace(/["'\\\r\n]/g, ' ').trim();
}
/** 中文行：字号字重跟内置一致，只换字体族（末尾保留中文回退族，缺字时才不至于画成方框） */
function zhFontOf(name) {
  const f = cssFamily(name);
  return f ? `${ZH_TEXT.weight} ${ZH_TEXT.px}px "${f}", ${ZH_TEXT.fallback}` : ZH_FONT;
}
/** 英文逐词行：同上 */
function enFontOf(name) {
  const f = cssFamily(name);
  return f ? `${EN_TEXT.weight} ${EN_TEXT.px}px "${f}", ${EN_TEXT.fallback}` : EN_FONT;
}

/* ── 字体度量：按**实际字形**算，而不是按字号估 ────────────────────────
 * 居中必须用真实 ascent/descent —— 用"字号"当高度，微软雅黑这类中文字体的
 * 观感中心会明显偏（汉字占满 em，拉丁字母只占 x-height 一段）。
 * 度量按 font 字符串缓存：每帧重画时间轴都会问几次，measureText 不便宜。 */
const _fontMetrics = new Map();
function fontMetrics(ctx, font) {
  const hit = _fontMetrics.get(font);
  if (hit) return hit;
  let m = null, mi = null;
  try {
    const prev = ctx.font;
    ctx.font = font;
    m = ctx.measureText('Hxg汉字');
    /* 第二把尺子量"拉丁字母的墨迹高度"（大写 + x-height + 降部）。
     *  为什么要单独量：'Hxg汉字' 里汉字的墨迹占满 em，比英文词高一大截；
     *  拿它当"逐词标记条"的高度，白条就会明显高出英文单词
     *  （用户连续两次反馈："让英文单词和那些分隔条一样高" / "高度参考那些竖向的白条"）。 */
    mi = ctx.measureText('Hxg');
    ctx.font = prev;
  } catch { m = null; mi = null; }
  const asc = (m && Number.isFinite(m.actualBoundingBoxAscent) && m.actualBoundingBoxAscent > 0)
    ? m.actualBoundingBoxAscent : null;
  const desc = (m && Number.isFinite(m.actualBoundingBoxDescent)) ? m.actualBoundingBoxDescent : null;
  const latAsc = (mi && Number.isFinite(mi.actualBoundingBoxAscent) && mi.actualBoundingBoxAscent > 0)
    ? mi.actualBoundingBoxAscent : null;
  const latDesc = (mi && Number.isFinite(mi.actualBoundingBoxDescent)) ? mi.actualBoundingBoxDescent : null;
  const px = parseFontPx(font);
  const out = (asc != null && desc != null)
    ? {
      asc, desc, h: asc + desc,
      latAsc: latAsc != null ? latAsc : asc,
      latDesc: latDesc != null ? latDesc : desc,
    }
    /* 量不到（老浏览器没有 actualBoundingBox*）→ 按字号估算：
     * 中文字形大致满 em，拉丁字母的升部约 0.75em、降部约 0.22em。 */
    : {
      asc: px * 0.78, desc: px * 0.22, h: px,
      latAsc: px * 0.75, latDesc: px * 0.22,
    };
  out.latH = out.latAsc + out.latDesc;          // 拉丁字母的实际墨迹高度
  _fontMetrics.set(font, out);
  return out;
}
function parseFontPx(font) {
  const m = /(\d+(?:\.\d+)?)px/.exec(String(font || ''));
  return m ? Number(m[1]) : 12;
}
const EDGE_TOL = 5;      // 块边缘命中半径(px): 块重叠时优先选中"边界"
const DRAG_THRESH = 4;   // 区分"单击"与"拖动"的位移阈值(px)
const DEFAULT_SPAN = 30; // 默认视图跨度(秒): 一上来只看 30 秒, 而不是整个视频

/* 参考图配色 */
const C = {
  bg: '#0b0b0e',
  filmBg: '#15151b',
  filmBorder: '#242430',
  laneBg: '#111116',
  laneBorder: '#20202a',
  waveBg: '#0e0e14',      // 波形带底色: 比轨道底略亮, 让波形区域一眼可辨
  accent: '#ff7a45',       // 橙色主色
  chipBg: 'rgba(18,18,24,.88)',
  chipText: '#ffb08a',
  ruler: '#6d6d7a',
  rulerTick: '#2c2c38',
  playhead: '#ff7a45'
};

/** 读一个 CSS 变量（时间轴要跟着界面主题色走，但 canvas 里拿不到 var()） */
function cssVar(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch { return fallback; }
}
/* 各样式轨道配色(逐词样式 → 紫, 整句样式 → 橙) */
const LANE_COLORS = ['#ff7a45', '#8b7cf6', '#4fd1a5', '#61b8ff', '#ff5c8a', '#d9c14f'];

/* ── 颜色工具: 说话人颜色半透明底 + 依亮度选文字色 ── */
function parseHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const h = m[1];
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}
function withAlpha(hex, a, fallback) {
  const c = parseHex(hex);
  if (!c) return fallback;
  return `rgba(${c.r},${c.g},${c.b},${a})`;
}
/**
 * 把角色色往中性灰混，降低**块背景**的饱和度（用户反馈：时间轴块太艳，
 * 抢字幕内容）。只用于背景填充；边框/文字仍用原角色色，保留"谁在说话"。
 * @param {string} hex  #rrggbb
 * @param {number} amount 0~1，往灰色混的比例；默认 0.62
 */
function mutedHex(hex, amount = 0.62) {
  const c = parseHex(hex);
  if (!c) return hex;
  const t = Math.max(0, Math.min(1, amount));
  const gray = 0x8a;
  const mix = (v) => Math.round(v * (1 - t) + gray * t);
  return '#' + [mix(c.r), mix(c.g), mix(c.b)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
/**
 * 半透明色叠在深色轨道底(#111116)上的"实际观感底色", 据此选文字颜色:
 * 直接按原色亮度判断会误判(45% 透明后整体已明显变暗)。
 */
function textOnTranslucent(hex, alpha, fallback) {
  const c = parseHex(hex);
  if (!c) return fallback;
  const bg = { r: 0x11, g: 0x11, b: 0x16 };
  const r = c.r * alpha + bg.r * (1 - alpha);
  const g = c.g * alpha + bg.g * (1 - alpha);
  const b = c.b * alpha + bg.b * (1 - alpha);
  const L = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return L > 0.45 ? '#141418' : '#ffffff';
}

/**
 * 直写在深色画布上的文字该用什么颜色（用于时间轴字幕块的**中文行**）。
 *
 * 与 textOnTranslucent 的区别：那个是算"半透明色叠在深底上"的观感色，
 * 在 alpha=0.12 时恒等于深色 → 恒返回白色，不能用来判断"角色色本身够不够亮"。
 * 这里直接按**字符原色**判断，且同时看两个指标：
 *   · 感知亮度 L（0.299R + 0.587G + 0.114B）—— 判断整体是否发闷；
 *   · 最亮通道 maxC —— 判断是否"鲜艳"。
 * 为什么要两个：只看 L 会误杀纯红（L 仅 0.299，但 #ff0000 在深底上非常清楚），
 * 而红色是很常见的角色色；反之 #5b6472 这类灰蓝 L 与 maxC 都低，才是真该换掉的。
 * 够亮或够鲜艳 → 保留角色色（保住"谁在说话"的可辨识度）；否则换近白。
 */
function readableTextOn(hex) {
  const c = parseHex(hex);
  if (!c) return '#ffffff';
  const L = (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255;
  const maxC = Math.max(c.r, c.g, c.b) / 255;
  return (L >= 0.40 || maxC >= 0.75) ? hex : '#f2f2f7';
}

/**
 * 块在轨道内的纵向分段:
 *  - 中英配对块 → 占满整轨
 *  - 只有中文的孤行 → 只占**上半区**
 *  - 只有英文的孤行 → 只占**下半区**
 * 于是孤行不必另开轨道, 同时保留「中文在上、英文在下」的位置感。
 * 注意: 半区必须按轨道**实际高度**对半分 —— 合并轨会撑满整个面板(实测 177px),
 * 若沿用常量 LANE_H(34) 会把"下半区"画到 y+44(轨道 1/4 处), 看起来仍贴在顶上。
 */
function bandOf(cue, laneTop, laneH) {
  if (cue.half === 'top' || cue.half === 'bottom') {
    const pad = 4, gap = 6;
    const h = Math.max(LANE_H - 8, Math.round((laneH - pad * 2 - gap) / 2));
    if (cue.half === 'top') return { y: laneTop + pad, h };
    return { y: laneTop + pad + h + gap, h };
  }
  return { y: laneTop + 4, h: laneH - 8 };
}

/** 半区块"缺的那一半"的位置(单语行画虚线空槽用) */
function otherBandOf(cue, laneTop, laneH) {
  return bandOf({ half: cue.half === 'top' ? 'bottom' : 'top' }, laneTop, laneH);
}

class Filmstrip {
  constructor(onUpdate) {
    this.onUpdate = onUpdate;
    this.fv = null;
    this.cache = new Map();
    this.failed = new Set();
    this.pending = null;
    this.mainSrc = '';
    this._gen = 0;
    this._reqTimer = 0;
  }
  reset(mainVideo) {
    const src = mainVideo && mainVideo.currentSrc;
    if (src === this.mainSrc && this.fv) return;
    this._gen++;
    clearTimeout(this._reqTimer); this._reqTimer = 0;
    this.mainSrc = src || '';
    this.cache.clear();
    this.failed.clear();
    this.pending = null;
    if (this.fv) {
      this.fv.removeAttribute('src');
      this.fv.load();
      this.fv.remove();
      this.fv = null;
    }
  }
  _ensure() {
    if (this.fv) return this.fv;
    if (!this.mainSrc) return null;
    const fv = document.createElement('video');
    fv.muted = true;
    fv.preload = 'metadata';
    fv.src = this.mainSrc;
    fv.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(fv);
    this.fv = fv;
    return fv;
  }
  _key(step, idx) { return step + '@' + idx; }
  get(step, idx) {
    const k = this._key(step, idx);
    const hit = this.cache.get(k);
    if (!hit) return null;
    this.cache.delete(k);
    this.cache.set(k, hit);
    return hit;
  }
  request(step, idx, t) {
    const k = this._key(step, idx);
    if (this.cache.has(k) || this.failed.has(k) || this.pending) return;
    const fv = this._ensure();
    if (!fv) return;
    const gen = this._gen;
    this.pending = k;
    let settled = false;
    let timer = 0;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (this._reqTimer === timer) this._reqTimer = 0;
      fv.removeEventListener('seeked', onSeeked);
      if (gen !== this._gen) return;
      if (ok) {
        try {
          const c = document.createElement('canvas');
          c.width = 160; c.height = 90;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#0a0a0d';
          ctx.fillRect(0, 0, 160, 90);
          const vw = fv.videoWidth, vh = fv.videoHeight;
          if (vw && vh) {
            const r = Math.min(160 / vw, 90 / vh);
            const dw = vw * r, dh = vh * r;
            ctx.drawImage(fv, (160 - dw) / 2, (90 - dh) / 2, dw, dh);
          }
          if (this.cache.size >= 256) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(k, c);
        } catch { this.failed.add(k); }
      } else {
        this.failed.add(k);
      }
      this.pending = null;
      if (this.onUpdate) this.onUpdate();
    };
    const onSeeked = () => finish(true);
    fv.addEventListener('seeked', onSeeked);
    try { fv.currentTime = Math.max(0, t); }
    catch { finish(false); return; }
    timer = this._reqTimer = setTimeout(() => { if (!settled) finish(false); }, 4000);
  }
}

export class Timeline {
  constructor(canvas, video) {
    this.canvas = canvas;
    /* 主题色：游标 / 选中环 / 波形都跟着界面主题走。
       换色时 accent.js 派发 ss-accent 事件（canvas 里读不到 CSS 变量，只能缓存一份）。 */
    this.accent = cssVar('--accent', C.accent);
    this.colors = { ...C, rulerBg0: '#16161c', rulerBg1: '#101015' };
    /* Windows UWP 的 canvas 走更硬的 Fluent 几何：2px 播放头、1px 选中框、
       无光晕、2px 块圆角。canvas 读不到 CSS 的圆角/线宽，只能缓存设计。 */
    this.uwp = document.body?.dataset.design === 'uwp';
    this._hoverCue = null;
    const syncStudioColors = () => {
      if (!document.body?.classList?.contains('sf-studio')) return;
      this.uwp = document.body?.dataset.design === 'uwp';
      Object.assign(this.colors, {
        bg: cssVar('--bg-1', C.bg), waveBg: cssVar('--bg-2', C.waveBg),
        filmBg: cssVar('--bg-2', C.filmBg), filmBorder: cssVar('--border', C.filmBorder),
        laneBg: cssVar('--bg-1', C.laneBg), laneBorder: cssVar('--border', C.laneBorder),
        ruler: cssVar('--text-1', C.ruler), rulerTick: cssVar('--border', C.rulerTick),
        rulerBg0: cssVar('--bg-2', '#16161c'), rulerBg1: cssVar('--bg-1', '#101015')
      });
      this._dirty = true;
    };
    syncStudioColors();
    window.addEventListener('sf-studio-theme', syncStudioColors);
    /* 主题色上该用的前景色（accent.js 按主题色亮度算的 --accent-ink）。canvas 读不到 CSS
     * 变量，和 accent 一起缓存、一起在 ss-accent 里刷新。 */
    this.accentInk = cssVar('--accent-ink', '#22150e');
    try {
      window.addEventListener('ss-accent', () => {
        this.accent = cssVar('--accent', C.accent);
        this.accentInk = cssVar('--accent-ink', '#22150e');
        this._dirty = true;
      });
    } catch {}
    this.ctx = canvas.getContext('2d');
    this.video = video || null;
    this.film = new Filmstrip(() => { /* 下一帧重绘 */ });
    this.lanes = [];
    this.duration = 0;
    this.viewStart = 0;
    this.pxPerSec = 50;
    this.follow = true;       // 默认开启跟随播放头
    this._followHoldUntil = 0; // 手动平移只暂缓跟随，不更改 F 的显式开关
    this.selected = null;     // 行对象
    this.panSensitivity = 120;  // 滚轮平移灵敏度(px/格, 设置 Tab 可调)
    this.zoomSensitivity = 1.25; // Ctrl+滚轮缩放灵敏度(每格倍率, 设置 Tab 可调)
    this._zoomTargetPx = 0;     // 缩放动画的目标 pxPerSec（连续滚轮累积）
    this._zoomAnchor = null;    // 缩放锚点：{px, t} 光标下的时间
    this.waveform = null;     // 波形图 Image(ffmpeg 提取, 画在字幕块内; PNG 兜底)
    this.waveformReady = false;
    this.peaks = null;        // 峰值包络 {data: Uint8Array, rate, ch} —— 优先用它绘制(任意缩放都锐利)
    this._waveCache = null;   // 逐列 min/max 包络缓存(按 viewStart/pxPerSec/W 失效)
    this.showFilm = false;    // 胶片预览图(视频缩略图条): 设置里可开关, 默认关
    this.mode = 'subtitle';   // 'subtitle' | 'overlay'（剪映式嵌字块轨道，无视频条/波形）
    this._snapLineT = null;   // 磁吸参考线时间（拖拽时绘制）
    this.onWordRetime = null; // 拖动英文逐词开始标记 → (ref, idx, time, done)
    this.onWordContinuity = null; // 当前字幕块逐词连续性转换 → (row)
    this.onBeforeWordDrag = null; // 命中拖柄后、建立拖动状态前同步提交文本草稿
    this._wordDrag = null;    // 正在拖的逐词标记 {cue, idx}
    this._selCueRef = null;
    this.subStart = 0;        // 字幕内容范围(第一块开始 ~ 最后一块结束): 仅当视频时长未知/更短时兜底
    this.subEnd = 0;
    this.onSeek = null;
    this.onRetime = null;
    this.onSelect = null;
    this.onCreate = null;     // 空白处拖动新建: (start, end)
    this.onDelete = null;     // 右键菜单删除: (ref)
    this.onToggleKaraokeStyle = null; // 右键菜单 → 整轨切换 颜色高亮 ↔ \k 卡拉OK: (ref)
    this.kStyleLabel = null;  // 菜单文案提供者: () => '切换为 \k 卡拉OK' | '切回颜色高亮'
    this.isEditable = null;
    this._drag = null;
    this._pointerId = null;
    this._pointerType = null;
    this._touchEditRef = null;    // 触屏先轻点选中，再次触摸同一块才允许编辑
    this._filmRotate = 0;
    this._viewReady = false;      // 是否已按"默认跨度"摆好视图
    this._viewFromLanes = false;  // 默认视图是否已按真实字幕范围算过
    this._menuCue = null;
    this.rangeSel = null;         // 批量选区: null | {a, b}(秒, a<=b) —— Ctrl+左键在轨道上拖动框出
    this._rangeDragging = false;  // 选区是否还在拖(拖动中不弹操作浮条)
    // 重新识别后台任务的**常驻**区域: {a, b, status, progress, message}
    // 与 rangeSel 互相独立 —— 点别处/播放/编辑其它字幕都不会清掉它, 任务结束才由 main.js 摘除
    this.reRecogRegion = null;
    this.reRecogQueued = [];
    this.onRangeSelect = null;    // 选区变化回调(拖完 / 清除时触发) → 刷新浮条
    this.onLayout = null;         // 平移/缩放/resize 回调 → 浮条跟着选区重新定位
    // 空闲降耗(见 drawIfNeeded): 脏标记 + 上次实际绘制时刻。
    // 交互/数据/布局任何会改变画面的地方都要置脏; 2s 心跳兜底, 防漏标导致画面永久过期。
    this._dirty = true;
    this._lastDrawAt = 0;
    // 字幕块入场：_blockEnterAt = 第一块开始淡入的时刻；_blockEnterNow 每次 draw 取一次。
    this._blockEnterArmed = false;
    this._blockEnterAt = 0;
    this._blockEnterNow = 0;
    this._blockEnterAdjusted = false;
    this._blockEnterDrawn = false;  // 是否已经画过第一帧入场（防主线程卡顿后整段动画被跳过）
    this._lanesRev = 0;             // 轨道/块数据版本（离屏遮罩缓存失效用）
    this._enterSharp = null;        // 入场用：不模糊的块内压暗层（浮现期间）
    this._enterBlur = null;         // 入场用：模糊版遮罩（浮现结束后渐入）
    this._enterBackdropKey = '';
    this._enterBase = null;         // 入场用：静态底图（底/标尺/波形/轨道底），逐帧不再重画
    this._enterBaseKey = '';
    this._enterSprites = null;      // 入场用：所有可见块的最终样子（整层离屏位图）
    this._enterRects = null;        //  每块的裁剪矩形 + 入场顺序
    this._enterSpriteKey = '';
    this._blockEnterWaveWait = false;   // 等波形就绪再开始浮现
    this._blockEnterWaveExpected = null; // null=未知 / true=等项目 peaks / false=无波形
    this._blockEnterWaveTimer = 0;

    /* ── 块内文字用的字体 ──────────────────────────────────────────────
     * 默认用内置的 generic 字体（见 ZH_FONT / EN_FONT）。
     * 但**字幕块上的字应当和视频里真播出来的字是同一套** —— 用户用的是
     * "猫啃什锦黑"，块上却是微软雅黑，改字时对不上字宽（实测反馈：
     * "把字幕块上的字体和字幕字体同步一下"）。
     * 所以 main.js 会把稿件样式的 Fontname 推给这里：
     *     setBlockFonts({ zh: '猫啃什锦黑', en: 'Comic Sans MS' })
     * 传空串/不传 = 该语言用回内置字体。 */
    this.blockFonts = { zh: '', en: '' };
    this.blockFontsMissing = { zh: false, en: false };   // 该字体本机没装 → 已回退到微软雅黑
    /* ⚠ 这里曾经有过 blockOrder（让字幕块里中英两行也随"中英上下顺序"换位）—— **已删除**。
     *  用户要的是**ASS 文件在视频里显示的上下**，不是时间轴块里的上下；
     *  块里保持固定的"中文在上、英文在下"作为版面约定。 */
    this.onBlockFonts = null;     // 字体变化回调 → main.js 用来重画 + 失效度量缓存

    this._bindEvents();
    this._bindBlockEntrance();
    new ResizeObserver(() => this._resize()).observe(canvas.parentElement);
    this._resize();
  }

  /* ── 字幕块入场 ────────────────────────────────────────────────────── */
  /** 监听编辑器板块入场；刷新时 studio.js 的事件早于本类构造，改看 #app 的类补一次。 */
  _bindBlockEntrance() {
    try {
      window.addEventListener('sf-editor-panels-enter', () => this._armBlockEntrance());
    } catch { /* 测试/旧浏览器没有 window 事件也不影响绘制 */ }
    try {
      const app = document.getElementById('app');
      if (app && app.classList && app.classList.contains('is-editor-panels-entering')) this._armBlockEntrance();
    } catch { /* ignore */ }
  }

  /** 时间轴面板 CSS 动画还剩多久（毫秒）。用 WAAPI 读真实进度；取不到再退回 CSS 计算值。 */
  _panelEntranceWait() {
    let fallback = 600;
    try {
      const panel = this.canvas && this.canvas.closest ? this.canvas.closest('#timeline-panel') : null;
      if (panel && typeof panel.getAnimations === 'function') {
        const anims = panel.getAnimations() || [];
        const a = anims.find(x => String((x && x.animationName) || '') === 'sf-editor-panel-in');
        if (a && a.effect) {
          const timing = a.effect.getComputedTiming ? a.effect.getComputedTiming() : {};
          const total = Number(timing.delay || 0) + Number(timing.duration || 0);
          const elapsed = Number(a.currentTime) || 0;
          if (a.playState === 'finished' || (Number.isFinite(total) && elapsed >= total)) return 0;
          if (Number.isFinite(total) && total > 0) return Math.max(0, total - elapsed);
        }
      }
      if (panel && window.getComputedStyle) {
        const cs = getComputedStyle(panel);
        const ms = (v) => {
          const s = String(v || '').split(',')[0].trim();
          const n = parseFloat(s);
          return Number.isFinite(n) ? (s.endsWith('ms') ? n : n * 1000) : 0;
        };
        const total = ms(cs.animationDelay) + ms(cs.animationDuration);
        if (total > 0) return total;
      }
    } catch { /* 取不到就按默认 600ms */ }
    return fallback;
  }

  /** 安排字幕块入场：等时间轴面板的淡入结束后再开始（+20ms 余量）。
   *  另外等**波形就绪/渲染**后才真正开始（用户要求"波形图渲染完毕后再播放"）。 */
  _armBlockEntrance() {
    try {
      const reduce = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduce || document.body?.dataset?.motion === 'off') return;
    } catch { /* 无 matchMedia 时照常播 */ }
    const now = performance.now();
    this._blockEnterArmed = true;
    this._blockEnterAdjusted = false;
    this._blockEnterDrawn = false;
    this._blockEnterAt = now + 20 + this._panelEntranceWait();
    this._blockEnterNow = now;
    this._enterSharp = null;
    this._enterBlur = null;
    this._enterBackdropKey = '';
    this._enterBase = null;
    this._enterBaseKey = '';
    this._enterSprites = null;
    this._enterRects = null;
    this._enterSpriteKey = '';
    this._blockEnterWaveWait = !this._hasWave() && this._blockEnterWaveExpected !== false;
    clearTimeout(this._blockEnterWaveTimer);
    this._blockEnterWaveTimer = 0;
    if (this._blockEnterWaveWait) {
      /* 没有波形可等（无音轨/示例项目）时不要永久藏块：2.5s 后按普通节奏开始。 */
      this._blockEnterWaveTimer = setTimeout(() => this._releaseBlockEntranceWave(false), 2500);
    }
    this._dirty = true;
  }

  _hasWave() {
    return !!((this.peaks && this.peaks.data && this.peaks.data.length)
      || (this.waveformReady && this.waveform));
  }

  /** 稿件解析/首次构建完成后重新起算入场。
   *
   *  为什么需要它：面板入场是路由一进来就排的，但大稿件同步解析可能超过整段动画窗口；
   *  等 rAF 恢复时 `_blockEnterAt + BLOCK_ENTER_WINDOW` 已经过去，块会直接以全不透明出现
   *  （用户实测「所有字幕块一下闪出来」）。解析结束时重新 arm 一次，确保动画从**内容真正
   *  可显示**之后才开始，而不是按打开瞬间计时。 */
  restartBlockEntrance() {
    if (!this.ctx) return;
    this._armBlockEntrance();
  }

  /** 项目侧告知"这个稿件是否应该等波形"（handlePrepare 之后调用）。 */
  setBlockEntranceWaveExpected(expect) {
    this._blockEnterWaveExpected = !!expect;
    if (!this._blockEnterArmed) return;
    if (!expect || this._hasWave()) { this._releaseBlockEntranceWave(this._hasWave()); return; }
    /* 上一个稿件可能留下了 false（无波形），而这一次需要等：只要还没到开始时间就补上等待。 */
    if (!this._blockEnterWaveWait && performance.now() < this._blockEnterAt) {
      this._blockEnterWaveWait = true;
      clearTimeout(this._blockEnterWaveTimer);
      this._blockEnterWaveTimer = setTimeout(() => this._releaseBlockEntranceWave(false), 2500);
      this._dirty = true;
    }
  }

  /** 波形刚画上去时由 setPeaks / setWaveform 调用。 */
  _noteWaveRendered() {
    if (this._blockEnterArmed && this._blockEnterWaveWait && this._hasWave()) {
      this._releaseBlockEntranceWave(true);
    }
  }

  _releaseBlockEntranceWave(rendered) {
    if (!this._blockEnterWaveWait) return;
    this._blockEnterWaveWait = false;
    clearTimeout(this._blockEnterWaveTimer);
    this._blockEnterWaveTimer = 0;
    const now = performance.now();
    // 波形刚渲染：再等 ~80ms（两帧左右）确保波形这一帧已经画完，然后开始浮块。
    this._blockEnterAt = Math.max(this._blockEnterAt, now + (rendered ? 80 : 20));
    this._dirty = true;
  }

  /** 第 rank 块（可见顺序，从 0 起）的入场进度 0..1。 */
  _blockEnterProgress(rank) {
    if (!this._blockEnterArmed) return 1;
    const n = Math.max(0, Number(rank) | 0);
    const delay = Math.min(n * BLOCK_ENTER_STAGGER, BLOCK_ENTER_MAX_DELAY);
    const t = (this._blockEnterNow - (this._blockEnterAt + delay)) / BLOCK_ENTER_DUR;
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    return 1 - Math.pow(1 - t, 3);       // ease-out：先快后慢，最后轻轻落位
  }

  setVideo(video) { this.video = video; this.film.reset(video); this._dirty = true; }

  /** 设置块内字体（来自稿件样式的 Fontname）。传空串 = 该语言用回内置字体。
   *  zhMissing / enMissing = 该字体**本机没装**（由 main.js 用系统字体清单判定），
   *  此时显式退回 微软雅黑 而不是靠 generics 撞一个默认字体 —— 设置页也是这么告诉用户的。
   *  字体变了必须清 fontMetrics 缓存 —— 它是按 font 字符串缓存的，不清会拿到旧度量的
   *  （同样的 font 字符串，换了实际字体文件大小不一样）。 */
  setBlockFonts(zh, en, opt) {
    const o = opt || {};
    const z = o.zhMissing ? '' : cssFamily(zh);
    const e = o.enMissing ? '' : cssFamily(en);
    if (z === this.blockFonts.zh && e === this.blockFonts.en) return;
    this.blockFonts = { zh: z, en: e };
    this.blockFontsMissing = { zh: !!o.zhMissing, en: !!o.enMissing };
    _fontMetrics.clear();
    this._dirty = true;
    if (this.onBlockFonts) { try { this.onBlockFonts(this.blockFonts); } catch { /* 回调出错不影响绘制 */ } }
  }
  /** 当前中文行用的 CSS font 简写 */
  zhFont() { return zhFontOf(this.blockFonts.zh); }
  /** 当前英文逐词行用的 CSS font 简写 */
  enFont() { return enFontOf(this.blockFonts.en); }

  /** 波形图(整段视频一张 PNG); 传空清除 */
  setWaveform(url) {
    this._dirty = true;
    this.waveform = null;
    this.waveformReady = false;
    // blob URL 泄漏修复: 换新波形(或传空清除)前, 释放上一个已确定被替换的 objectURL
    if (this._waveUrl && this._waveUrl !== url && String(this._waveUrl).startsWith('blob:')) {
      URL.revokeObjectURL(this._waveUrl);
    }
    this._waveUrl = url || null;
    if (!url) return;
    const img = new Image();
    img.onload = () => { this.waveform = img; this.waveformReady = true; this._dirty = true; this._noteWaveRendered(); };
    img.src = url;
  }

  /** 峰值包络数据。rate = 每秒包络个数; data = Uint8Array。
   *
   *  两种格式(按顺序自动判定, 调用方不必关心):
   *   · 双通道(新, PEAK_VER=2): 每桶 2 字节 [min, max], 带符号, 128=零位
   *     → 画真正的 min/max 包络, 保留波形上下不对称
   *   · 单通道(旧, PEAK_VER=1): 每桶 1 字节 abs 峰值
   *     → 只能画上下对称的"条形图"。旧数据已被固定增益削顶, 建议重算。
   *
   *  通道数无法只靠长度判定(单通道字节数恰好是双通道桶数的 2 倍),
   *  所以由调用方通过 ch 明确告知; 缺省按 ch=2 之外再按偶数兜底。
   */
  setPeaks(peaks) {
    this._dirty = true;
    if (!peaks || !peaks.data || !peaks.data.length) { this.peaks = null; return; }
    const ch = peaks.ch || 2;
    this.peaks = { data: peaks.data, rate: peaks.rate || 100, ch };
    this._waveCache = null;      // 数据换了 → 之前按列算好的包络作废
    this._noteWaveRendered();    // 入场若在等波形：现在开始浮块
  }

  setLanes(lanes) {
    this._dirty = true;
    this._lanesRev = (this._lanesRev || 0) + 1;
    this._enterSprites = null;
    this._enterRects = null;
    this._enterSpriteKey = '';
    this.lanes = lanes.map((l, i) => {
      const lane = Object.assign({ color: LANE_COLORS[i % LANE_COLORS.length] }, l);
      // 合并轨(中英同起止): 高度盖住原来两条轨 + 中间间隙 → 一个块无空隙
      if (lane.merged && !lane.h) lane.h = LANE_H * 2 + LANE_GAP;
      // 前缀最大结束时间: 块的 end 不随 start 单调, 命中测试靠它精确剪枝
      let m = -Infinity;
      for (const c of lane.cues) { m = Math.max(m, c.end); c._maxEnd = m; }
      return lane;
    });
    if (this._touchEditRef && !this.lanes.some(l => l.cues.some(c => c.ref === this._touchEditRef))) this._touchEditRef = null;
    // 载入新文件后按"默认跨度"摆一次视图; 之后的增删改重建不动用户视角
    const hasRange = this._refreshRange();
    if (hasRange && !this._viewFromLanes) {
      this._viewFromLanes = true;
      this._applyDefaultView();
    }
    /* 时间轴面板淡入时可能还没有字幕数据（刷新后项目异步载入）。数据晚到超过原定起点时
     * 把入场整体后移一次，否则块会"直接以半透明/已完成"的状态出现。 */
    if (this._blockEnterArmed && !this._blockEnterAdjusted) {
      const hasCues = this.lanes.some(l => l.cues && l.cues.length);
      if (hasCues) {
        this._blockEnterAdjusted = true;
        const now = performance.now();
        if (now > this._blockEnterAt) this._blockEnterAt = now + 30;
      }
    }
    /* 入场期间预建两层遮罩：这一步放在数据刚到时（面板还在淡入），
     * 避免第一块开始浮现的那一帧才做 blur 造成卡顿。 */
    if (this._blockEnterArmed) {
      try { this._ensureEnterBackdrops(this._cssW()); } catch { /* 建不出来就退回直绘 */ }
    }
  }

  setDuration(d) {
    this._dirty = true;
    const prev = this.duration;
    const wasReady = prev > 0;
    this.duration = d || 0;
    if (!this._viewReady || Math.abs(this.duration - prev) > 0.05) this._applyDefaultView();
    if (this._blockEnterArmed && !this._blockEnterAdjusted && this.duration > 0) {
      this._blockEnterAdjusted = true;
      const now = performance.now();
      if (now > this._blockEnterAt) this._blockEnterAt = now + 30;
    } else if (this._blockEnterArmed && this.duration > 0 && !wasReady) {
      /* 刷新时视频元数据可能比面板动画晚到：之前的入场起点已经过去，块还没画过。
       * 等时长就绪后重新起算一次，保证刷新仍能看到逐个浮现。 */
      const now = performance.now();
      if (now > this._blockEnterAt) this._blockEnterAt = now + 30;
    }
  }

  setSelected(ref) {
    if (this._touchEditRef !== ref) this._touchEditRef = null;
    this.selected = ref; this._dirty = true;
  }

  _notifyRange() { if (this.onRangeSelect) this.onRangeSelect(this.rangeSel); }

  /** 取消批量选区(点别处 / 删除完 / 换文件时调用) */
  clearRangeSel() {
    this._dirty = true;
    this._rangeDragging = false;
    if (!this.rangeSel) return;
    this.rangeSel = null;
    this._notifyRange();
  }

  /** 载入新字幕/视频时调用: 下一次 setLanes/setDuration 会重新定位视图 */
  resetView() {
    this.setFollow(true);
    this._playingNow = false;
    this._dirty = true;
    this._viewReady = false;
    this._viewFromLanes = false;
    // 载入稿件时默认只显示 30 秒；视频不足 30 秒时显示完整视频。
    // 用户可以用“适应全片”或缩放控件主动查看完整时间轴。
    this._cancelZoomAnim();
    this.subStart = 0;
    this.subEnd = 0;
    this._hideMenu();
  }

  _cancelZoomAnim() {
    if (this._zoomAnim) { cancelAnimationFrame(this._zoomAnim); this._zoomAnim = 0; }
  }

  /** 字幕内容范围(第一块开始 ~ 最后一块结束): 只在视频时长未知/比字幕短时兜底 */
  _refreshRange() {
    let a = Infinity, b = -Infinity;
    for (const lane of this.lanes) {
      for (const c of lane.cues) { if (c.start < a) a = c.start; if (c.end > b) b = c.end; }
    }
    if (!isFinite(a) || !(b > a)) { this.subStart = 0; this.subEnd = 0; return false; }
    this.subStart = a; this.subEnd = b;
    return true;
  }

  /**
   * 视图可用范围 = **视频的跨度**（0 ~ 视频时长），而不是字幕的首末。
   * 为什么：视频第 0 秒常常没人说话（开场、环境音），若按字幕首末来定跨度，时间轴就会
   * 直接从第一句开始（"4 秒才说话 → 时间轴从 4 秒开始"），用户既看不到前面那段空白、
   * 也没法在那儿新建字幕。用户明确要求：**时间轴跨度是视频开始与结束**。
   * 视频时长未知（或比字幕短）时用字幕结束时间兜底，保证不裁掉任何字幕。
   */
  _contentRange() {
    const end = Math.max(this.duration || 0, this.subEnd || 0);
    if (!(end > 0)) return null;
    return { a: 0, b: end, span: end };
  }

  /** 缩放上下限: 拉到最远时视图恰好覆盖整段视频(不再超出视频), 推近约到 0.4 秒铺满 */
  _zoomLimits() {
    const w = Math.max(1, this._cssW());
    const r = this._contentRange();
    const maxSpan = r ? Math.max(0.5, r.span) : Math.max(DEFAULT_SPAN, this.duration || DEFAULT_SPAN);
    const min = w / maxSpan;
    return { min, max: Math.max(w / 0.4, min) };
  }

  /** 默认视图: 跨度 = min(30s, 视频时长), 起点固定在 0(视频开头)。 */
  _applyDefaultView() {
    this._cancelZoomAnim();
    const r = this._contentRange();
    const w = this._cssW();
    if (!r || w <= 0) return;
    this.pxPerSec = w / Math.max(0.2, Math.min(DEFAULT_SPAN, r.span));
    this.viewStart = r.a;
    this._clampView();
    this._viewReady = true;
  }

  /** 适配: 视图正好铺满整段视频(即缩放到最远) */
  fit() {
    this._cancelZoomAnim();
    const r = this._contentRange();
    const w = this._cssW();
    if (!r || w <= 0) return;
    this.pxPerSec = w / Math.max(0.2, r.span);
    this.viewStart = r.a;
    this._clampView();
    this._viewReady = true;
  }
  zoomIn() { this._zoomAtSmooth(this._cssW() / 2, 1.6); }
  zoomOut() { this._zoomAtSmooth(this._cssW() / 2, 1 / 1.6); }

  /** 胶片预览图高度: 关闭时为 0(不占位, 字幕块直接顶到刻度线下方) */
  /** 字幕轨的**最低**高度: 低于此值字幕块就画不出来了(块内要放中英两行 + 逐词轴)。
   *  波形带再怎么挤也不能侵占它 —— 字幕块消失是比波形难看严重得多的回归。 */
  _laneMinH() { return 24; }

  /** 波形带高度: **拉伸填满**「刻度线以下、面板底部以上」的全部空间。
   *
   *  为什么拉伸而不是固定值: 面板高度可由用户拖动(见 main.js TLH_MIN/TLH_MAX), 若波形用固定高度,
   *  面板一高波形只占中间一条、**下方留出大片空白**(实测封顶 200px 时面板 420px 会空 194px),
   *  视觉上恰恰是"波形没填满"。拉伸后波形与字幕块**共用**同一块纵向空间, 任何面板高度下关系都不变。
   *
   *  不设上限: 面板高度本身已被 TLH_MAX(≤420px) 限制, 波形跟着铺满即可;
   *  真要再高, 胶片条的自动收起会先让出空间。
   *  WAVE_MIN: 低于此值就不画波形 —— 太空扁的包络看不出内容, 不如把空间全给字幕块。 */
  _waveH() {
    if (!this.peaks || !this.peaks.data.length) return 0;
    const avail = this._cssH() - this._lanesTop() - WAVE_BOTTOM_PAD;
    return avail >= WAVE_MIN ? avail : 0;
  }

  /** 胶片条高度: 空间不足时**自动收起**(省 46px 给波形带/字幕轨)—— 浅窗口/矮时间轴也不会挤爆。
   *  收起只是"这一帧不画", 设置里的开关不动, 空间够了自动回来。
   *  判据里用 WAVE_FILL 而非实际波形高: 保守一点, 宁可早收胶片也别让内容挤到面板外。 */
  setMode(mode) {
    const next = mode === 'overlay' ? 'overlay' : 'subtitle';
    if (this.mode === next) return;
    this.mode = next;
    this._drag = null;
    this._snapLineT = null;
    this._blockEnterArmed = false;
    this._dirty = true;
  }

  _snapTime(val, ignoreCue, altKey) {
    if (altKey || !this.pxPerSec) return val;
    const tolSec = 6 / this.pxPerSec;
    let best = val, bestDist = tolSec;
    const trySnap = (target) => {
      if (!Number.isFinite(target)) return;
      const d = Math.abs(target - val);
      if (d < bestDist) { bestDist = d; best = target; }
    };
    if (this.video && Number.isFinite(this.video.currentTime)) trySnap(this.video.currentTime);
    for (const lane of this.lanes) {
      for (const c of lane.cues || []) {
        if (c === ignoreCue) continue;
        trySnap(c.start);
        trySnap(c.end);
      }
    }
    if (best !== val) { this._snapLineT = best; return best; }
    return val;
  }

  _filmH() {
    if (!this.showFilm || this.mode === 'overlay') return 0;
    const need = FILM_H + RULER_H + 6 + WAVE_FILL + LANE_H * 2;
    return this._cssH() >= need ? FILM_H : 0;
  }

  /* 尺寸缓存：draw() 一帧要读好几次 clientWidth/clientHeight。拖进度条时右侧字幕列表
   * 刚动过 DOM，每次读 clientWidth 都会触发一次**强制布局**（整份文档重排，实测一帧
   * 几十毫秒）。ResizeObserver 本来就在监听面板尺寸，顺手把测量结果存下来复用。 */
  _cssW() { return this._size ? this._size.w : this.canvas.parentElement.clientWidth; }
  _cssH() { return this._size ? this._size.h : this.canvas.parentElement.clientHeight; }
  /** 合并轨(主轨)动态填满画布剩余高度 → 字幕块一直顶到面板底端, 不留黑缺。
   *  双行字幕轨模式会有**多条**合并轨(需要几条给几条, 见 main.js packTracks):
   *  剩余高度在它们之间平分 —— 不设大下限, 保证再挤也全部装得下、不会漏到面板外面。
   *  单条时行为与以前完全一致。 */
  _laneH(i) {
    const lanes = this.lanes || [];
    const n = Math.max(1, lanes.length);
    const avail = Math.max(10, this._cssH() - this._lanesTop() - (n - 1) * LANE_GAP);
    const ideal = (l) => (l && l.merged) ? (LANE_H * 2 + LANE_GAP) : ((l && l.h) || LANE_H);
    const sumIdeal = lanes.reduce((sum, l) => sum + ideal(l), 0) || 1;
    const lane = lanes[i];
    const want = ideal(lane);
    // ① 装不下 → 按理想高度**等比压缩**（下限 10px）。这样再矮的时间轴也是"整条轨都在面板里"，
    //    而不是把下面那半截画到面板外面去（用户报的"时间轴太矮直接显示不全"就是这个）。
    if (sumIdeal > avail) return Math.max(10, Math.floor(avail * want / sumIdeal));
    // ② 装得下 → 合并轨继续"吃掉剩余高度"（保持原有观感：块一直顶到面板底端，不留黑缺）
    if (lane && lane.merged) {
      const merged = lanes.filter(l => l && l.merged);
      const others = lanes.reduce((sum, l) => sum + (l && l.merged ? 0 : ideal(l)), 0);
      const rest = Math.max(10, avail - others);
      const minOne = merged.length === 1 ? LANE_H * 2 + LANE_GAP : 10;
      return Math.max(minOne, Math.floor(rest / Math.max(1, merged.length)));
    }
    return want;
  }

  /** 只读诊断(给 tools/layout_probe.mjs 用): 轨的几何, 用来断言"整条轨都在面板内" */
  debugLayout() {
    const n = (this.lanes || []).length;
    return {
      cssH: this._cssH(), filmH: this._filmH(), rulerH: RULER_H,
      waveH: this._waveH(), lanesTop: this._lanesTop(),   // 波形带高度与轨道区起点
      laneTop: n ? this._laneTop(0) : 0, laneH: n ? this._laneH(0) : 0,
      laneBottom: this._lanesBottom(), fits: this._lanesBottom() <= this._cssH() + 0.5,
    };
  }

  _resize() {
    this._dirty = true;      // 画布被重新分配(width/height 赋值即清空) → 必须重绘
    const dpr = window.devicePixelRatio || 1;
    const host = this.canvas.parentElement;
    const w = host ? host.clientWidth : this.canvas.clientWidth;
    const h = host ? host.clientHeight : this.canvas.clientHeight;
    this._size = { w, h };   // 供 _cssW/_cssH 复用，避免每帧强制布局
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 画布变宽/变窄时保持"可见秒数"不变(否则缩放窗口会顺带改变时间跨度)
    if (this._lastW > 0 && w > 0 && w !== this._lastW) this.pxPerSec *= w / this._lastW;
    this._lastW = w;
    if (!this._viewReady) this._applyDefaultView();
    else this._clampView();
    if (this.onLayout) this.onLayout();
  }

  _zoomAt(px, factor) {
    const lim = this._zoomLimits();
    const next = Math.max(lim.min, Math.min(lim.max, this.pxPerSec * factor));
    if (!isFinite(next) || Math.abs(next - this.pxPerSec) < 1e-9) return false;
    this._dirty = true;
    const t = this.viewStart + px / this.pxPerSec;
    this.pxPerSec = next;
    this.viewStart = t - px / this.pxPerSec;
    this._clampView();
    this._viewReady = true;
    if (this.onLayout) this.onLayout();
    return true;
  }

  /** 缩放（平滑追目标）：滚轮连续触发时**累积目标倍率**，动画只朝目标指数逼近，
   *  不再每个事件都取消上一段动画、从半路重新起步（那种"起步—取消—再起步"就是抽搐感）。
   *  Ctrl+滚轮 / 工具栏 ± / 快捷键都走这里；prefers-reduced-motion 时退化为瞬时。 */
  _zoomAtSmooth(px, factor) {
    const lim = this._zoomLimits();
    /* 有动画在跑 → 在**上一次目标**上继续乘；动画已停 → 从当前值起算。 */
    const base = this._zoomAnim && this._zoomTargetPx > 0 ? this._zoomTargetPx : this.pxPerSec;
    const target = Math.max(lim.min, Math.min(lim.max, base * factor));
    if (!isFinite(target)) return false;
    if (!this._zoomAnim && Math.abs(target - this.pxPerSec) < 1e-6) return false;
    this._zoomTargetPx = target;
    /* 锚点：光标下的时间（最新一次滚轮为准）。 */
    this._zoomAnchor = { px, t: this.viewStart + px / this.pxPerSec };
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      if (this._zoomAnim) { cancelAnimationFrame(this._zoomAnim); this._zoomAnim = 0; }
      this.pxPerSec = target;
      this.viewStart = this._zoomAnchor.t - px / this.pxPerSec;
      this._clampView(); this._dirty = true; this._viewReady = true;
      if (this.onLayout) this.onLayout();
      return true;
    }
    if (this._zoomAnim) return true;            // 已有动画在追目标，只更新目标与锚点
    const self = this;
    const step = () => {
      const tgt = self._zoomTargetPx;
      const d = tgt - self.pxPerSec;
      const a = self._zoomAnchor || { px, t: self.viewStart };
      if (Math.abs(d) <= Math.max(0.005, tgt * 5e-5)) {
        self.pxPerSec = tgt;
        self.viewStart = a.t - a.px / self.pxPerSec;
        self._clampView();
        self._dirty = true; self._viewReady = true;
        if (self.onLayout) self.onLayout();
        self._zoomAnim = 0;
        return;
      }
      self.pxPerSec += d * 0.32;                // 指数逼近，越快越顺
      self.viewStart = a.t - a.px / self.pxPerSec;
      self._clampView();
      self._dirty = true; self._viewReady = true;
      if (self.onLayout) self.onLayout();
      self._zoomAnim = requestAnimationFrame(step);
    };
    this._zoomAnim = requestAnimationFrame(step);
    return true;
  }
  /** 平移: 正数 = 往时间更晚的方向看 */
  _panBy(px) {
    this._cancelZoomAnim();
    this._dirty = true;
    this._followHoldUntil = performance.now() + 1500;
    this.viewStart += px / this.pxPerSec;
    this._clampView();
    this._viewReady = true;
    if (this.onLayout) this.onLayout();
  }
  _clampView() {
    const w = this._cssW();
    if (w <= 0) return;
    const r = this._contentRange();
    if (!r) { this.viewStart = 0; return; }
    const span = w / this.pxPerSec;
    if (span >= r.span) this.viewStart = r.a + (r.span - span) / 2;
    else this.viewStart = Math.min(r.b - span, Math.max(r.a, this.viewStart));
  }

  t2x(t) { return (t - this.viewStart) * this.pxPerSec; }
  x2t(x) { return this.viewStart + x / this.pxPerSec; }

  setFollow(enabled) {
    this.follow = !!enabled;
    this._followHoldUntil = 0;
    this._dirty = true;
  }

  _followPlayback(t, playing, now) {
    const resumed = playing !== false && !this._playingNow;
    this._playingNow = playing !== false;
    if (resumed) this._followHoldUntil = 0;
    if (!this.follow || !this._playingNow || this._drag || this._zoomAnim || now < this._followHoldUntil) return false;
    const width = this._cssW();
    if (!this.duration || width <= 0 || !Number.isFinite(t)) return false;
    const x = this.t2x(t);
    if (x >= width * 0.1 && x <= width * 0.9) return false;
    const previous = this.viewStart;
    this.viewStart = t - width * 0.5 / this.pxPerSec;
    this._clampView();
    if (this.viewStart === previous) return false;
    if (this.onLayout) this.onLayout();
    return true;
  }

  /** 所有轨道内容的起始 y(胶片 + 刻度之下)。
   *  字幕轨与波形带**故意重叠**: 波形铺满整条带, 字幕块半透明叠在它上面,
   *  块间缝隙露出波形 —— 这样纵向空间共用, 既不会把波形挤扁, 也不会多占一整条轨。
   *  (曾改成"波形独立成带、轨道在下", 结果两者上下分离, 既多占高度又看不到叠加关系。) */
  _lanesTop() { return this._filmH() + RULER_H + 6; }

  _laneTop(i) {
    let y = this._lanesTop();
    for (let k = 0; k < i; k++) y += this._laneH(k) + LANE_GAP;
    return y;
  }
  _lanesBottom() {
    const n = this.lanes.length;
    return n ? this._laneTop(n - 1) + this._laneH(n - 1) : this._lanesTop();
  }

  /* ─────────── 事件 ─────────── */
  _bindEvents() {
    const cv = this.canvas;
    this.menuEl = document.getElementById('tl-menu');
    if (this.menuEl) {
      // 菜单必须脱离时间轴的 overflow:hidden 裁剪容器。
      // 在 UWP 主题下尺寸较规整时问题不明显，Classic/Material/Studio
      // 的阴影与边界会把菜单裁掉，表现为“右键没有反应”。
      if (this.menuEl.parentElement !== document.body) document.body.appendChild(this.menuEl);
      this.menuEl.addEventListener('click', (e) => {
        const item = e.target.closest('[data-act]');
        if (!item) return;
        const act = item.dataset.act;
        const cue = this._menuCue;
        this._hideMenu();
        if (act === 'delete' && cue && this.onDelete) this.onDelete(cue.ref);
      else if (act === 'fix' && cue && this.onFix) this.onFix(cue.ref);
      else if (act === 'retranslate' && cue && this.onRetranslate) this.onRetranslate(cue.ref);
      // 逐词时间重对齐：只改时间不动文本，所以传整个 cue（要拿它的 row/ref 定位那条字幕）
      else if (act === 'realign' && cue && this.onRealign) this.onRealign(cue);
      else if (act === 'position' && cue) this.onPosition?.(cue.ref);
      else if (act === 'word-continuity' && cue && this.onWordContinuity) this.onWordContinuity(cue.ref);
      });
    }

    // 右键字幕块 → 二级菜单(目前只有"删除")
    cv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // offsetX/offsetY 在 canvas 被 CSS 缩放、或事件由内部绘制层转发时不稳定。
      // 用 client 坐标按实际 CSS 尺寸换算，所有主题和 DPI 下命中同一字幕块。
      const rect = cv.getBoundingClientRect();
      const sx = rect.width > 0 ? this._cssW() / rect.width : 1;
      const sy = rect.height > 0 ? this._cssH() / rect.height : 1;
      const x = (e.clientX - rect.left) * sx;
      const y = (e.clientY - rect.top) * sy;
      const hit = this._laneIndexAtY(y) === -1 ? null : this._hitTest(x, y, true);
      if (!hit) { this._hideMenu(); return; }
      if (this.onSelect) this.onSelect(hit.cue.ref, { seek: false });
      this._showMenu(e.clientX, e.clientY, hit.cue);
    });

    // 滚轮: 平移(下滑=往前看/更早, 上滑=往后看/更晚, 灵敏度=每格像素), Ctrl+滚轮: 缩放(灵敏度=每格倍率)
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      this._hideMenu();
      const delta = e.deltaY || e.deltaX;
      if (!delta) return;
      const dir = delta < 0 ? 1 : -1;          // 纵向鼠标滚轮沿用上滚为正
      if (e.ctrlKey || e.metaKey) {
        /* 按滚动量缩放：鼠标一格 ≈ 100 会得到完整的 zoomSensitivity；触控板的小 delta
         * 按比例打折，不会"一格没滚完就跳到底"，也不会因为事件密集而抽搐。 */
        const mag = Math.min(1.5, Math.max(0.3, Math.abs(delta) / 120));
        const f = Math.pow(this.zoomSensitivity, dir > 0 ? mag : -mag);
        this._zoomAtSmooth(e.offsetX, f);
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        // 触控板横滑按带符号的实际距离平移，不能用 deltaY=0 推断方向。
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this._cssW() : 1;
        this._panBy(e.deltaX * unit * this.panSensitivity / 120);
      } else this._panBy(dir * this.panSensitivity);   // 下滚 dir=-1 → 负 → 看更早
    }, { passive: false });

    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;               // 右键交给 contextmenu
      if (e.pointerType === 'touch' && (e.isPrimary === false || this._drag)) return;
      this._pointerId = e.pointerId;
      this._pointerType = e.pointerType;
      if (e.pointerType === 'touch') e.preventDefault();
      this._dirty = true;                       // 按下即重绘: 选中/菜单状态可能变化
      this._hideMenu();
      this._hideEdgeHint();
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无捕获 */ }
      const x = e.offsetX, y = e.offsetY;
      const onLane = this._laneIndexAtY(y) !== -1;

      if (e.pointerType === 'touch') {
        const hit = onLane ? (this._hitWordHandle(x, y) || this._hitTest(x, y, true)) : null;
        if (!hit || this._touchEditRef !== hit.cue.ref || (this.isEditable && !this.isEditable(hit.cue.ref))) {
          this._touchEditRef = null;
          this.clearRangeSel();
          this._drag = { type: 'pan', x0: x, y0: y, lastX: x, cue: hit && hit.cue, moved: false };
          return;
        }
      }

      // Ctrl(或 Cmd)+左键在轨道上拖动 = **批量选区**(框出一段时间; 松手后出"批量删除"浮条)
      if ((e.ctrlKey || e.metaKey) && onLane) {
        const t = this._clampT(this.x2t(x));
        const laneIdx = this.mode === 'overlay' ? this._laneIndexAtY(y) : -1;
        this.rangeSel = { a: t, b: t, laneIdx };
        this._rangeDragging = true;
        this._notifyRange();
        this._drag = { type: 'range', x0: x, y0: y, t0: t, laneIdx, moved: false };
        return;
      }
      // 普通点击 = 取消已有选区(用户要求: 选完不操作、点别处就取消)
      this.clearRangeSel();

      const hit = onLane ? this._hitTest(x, y, true) : null;

      // 优先: 拖英文逐词的开始标记(调整该词开始时间; 严格夹取, Shift 也不放宽)
      const wh = onLane ? this._hitWordHandle(x, y) : null;
      if (wh && (!this.isEditable || this.isEditable(wh.cue.ref))) {
        if (this.onBeforeWordDrag) this.onBeforeWordDrag(wh.cue.ref, wh.cue);
        if (!wh.cue.words || !wh.cue.words.length) return;
        const idx = Math.min(wh.idx, wh.cue.words.length - 1);
        this._selCueRef = wh.cue.row || wh.cue.ref;
        this._wordDrag = { cue: wh.cue.row || wh.cue.ref, ref: wh.cue.ref, block: wh.cue, idx, edge: wh.edge };
        const timeOffset = (wh.edge === 'word-end' ? wh.cue.words[idx].e : wh.cue.words[idx].s) - this.x2t(x);
        this._drag = { type: 'word', cue: wh.cue, idx, edge: wh.edge, timeOffset, x0: x, y0: y, moved: false };
        if (this.onSelect) this.onSelect(wh.cue.ref, { seek: false });
        return;
      }

      if (hit && (!this.isEditable || this.isEditable(hit.cue.ref))) {
        const c = hit.cue;
        const csx = this.t2x(c.start), cex = this.t2x(c.end);
        let part = 'body';
        if (cex - csx >= 8) {
          if (Math.abs(x - csx) <= EDGE_TOL) part = 'left';
          else if (Math.abs(x - cex) <= EDGE_TOL) part = 'right';
        }
        // 边缘拖动按鼠标在块的上下半区分: 上半=整块边界(onRetime), 下半=首/末词细调(onWordRetime)
        if ((part === 'left' || part === 'right') && this.onWordRetime && c.words && c.words.length) {
          const li2 = this._laneIndexAtY(y);
          const yy2 = this._laneTop(li2), lh2 = this._laneH(li2);
          const band = c.half ? bandOf(c, yy2, lh2) : { y: yy2, h: lh2 };
          if (y >= band.y + band.h / 2) {
            if (this.onBeforeWordDrag) this.onBeforeWordDrag(c.ref, c);
            if (!c.words || !c.words.length) return;
            const idx = part === 'left' ? 0 : c.words.length - 1;
            this._selCueRef = c.row || c.ref;
            this._wordDrag = { cue: c.row || c.ref, ref: c.ref, block: c, idx };
            // 左边缘=调首词开始(块起始同步); 右边缘=调末词**结束**(块 end 同步延伸)
            const nb = this._neighbors(c);
            this._drag = { type: 'word', cue: c, idx, x0: x, y0: y, moved: false,
              edge: part === 'left' ? 'start' : 'end',
              loLimit: part === 'left' ? nb.prevEnd : null,
              hiLimit: part === 'left' ? null : nb.nextStart };
            if (this.onSelect) this.onSelect(c.ref, { seek: false });
            return;
          }
        }
        const n = this._neighbors(c);
        this._drag = {
          type: 'cue', part, cue: c, x0: x, y0: y, moved: false,
          offStart: c.start - this.x2t(x), len0: c.end - c.start, shift: e.shiftKey,
          prevEnd: n.prevEnd, nextStart: n.nextStart
        };
        if (this.onSelect) this.onSelect(c.ref, { seek: false });
        return;
      }
      // 空白处: 拖动 = 按拖动起止时间新建字幕块; 单击 = 跳转
      /* 记下**按下时所在的那条轨**（laneIdx）：双行字幕轨模式下轨道区有多条轨，
       * 新建预览框只能画在这一条里。早先预览框用 _lanesTop() → _lanesBottom()，
       * 于是框会**横跨所有重叠轨**，看着像"这一步会把所有轨都新建一遍"（用户反馈的 bug）。 */
      this._drag = {
        type: onLane ? 'create' : 'seek', x0: x, y0: y, t0: this.x2t(x), moved: false,
        laneIdx: onLane ? this._laneIndexAtY(y) : -1,
      };
    });

    cv.addEventListener('pointermove', (e) => {
      if (this._drag && this._pointerId != null && e.pointerId !== this._pointerId) return;
      const x = e.offsetX, y = e.offsetY;
      if (this._drag) this._dirty = true;       // 拖动中块/选区/预览每帧要跟着走; 普通悬停只改光标, 不必重绘
      if (!this._drag) {
        let cursor = 'default';
        if (this._laneIndexAtY(y) !== -1) {
          const wh0 = this._hitWordHandle(x, y);
          if (wh0 && (!this.isEditable || this.isEditable(wh0.cue.ref))) {
            cv.style.cursor = 'ew-resize';
            this._showEdgeHint(e.clientX, e.clientY, wh0.edge === 'word-end' ? '拖动：调整逐词高亮结束' : '拖动：调整逐词高亮开始');
            return;
          }
          const hit = this._hitTest(x, y, true);
          if (hit && (!this.isEditable || this.isEditable(hit.cue.ref))) {
            if (this.uwp && this._hoverCue !== hit.cue) { this._hoverCue = hit.cue; this._dirty = true; }
            const c = hit.cue;
            const csx = this.t2x(c.start), cex = this.t2x(c.end);
            const onL = cex - csx >= 8 && Math.abs(x - csx) <= EDGE_TOL;
            const onR = cex - csx >= 8 && Math.abs(x - cex) <= EDGE_TOL;
            if (onL || onR) {
              cv.style.cursor = 'ew-resize';
              // 悬停提示: 上半=整体边界 / 下半=首末词边界
              const li2 = this._laneIndexAtY(y);
              const yy2 = this._laneTop(li2), lh2 = this._laneH(li2);
              const band = c.half ? bandOf(c, yy2, lh2) : { y: yy2, h: lh2 };
              const lower = y >= band.y + band.h / 2;
              const text = onL
                ? (lower ? '拖动：只改第一个词的开头' : '拖动：改整块开始时间')
                : (lower ? '拖动：只改最后一个词的结尾' : '拖动：改整块结束时间');
              this._showEdgeHint(e.clientX, e.clientY, text);
              return;
            }
            this._hideEdgeHint();
            cursor = 'move';
          } else {
            this._hideEdgeHint(); cursor = 'crosshair';
            if (this.uwp && this._hoverCue) { this._hoverCue = null; this._dirty = true; }
          }
        } else {
          this._hideEdgeHint();
          if (this.uwp && this._hoverCue) { this._hoverCue = null; this._dirty = true; }
        }
        cv.style.cursor = cursor;
        return;
      }
      const d = this._drag;
      const threshold = this._pointerType === 'touch' ? 8 : DRAG_THRESH;
      if (!d.moved && Math.abs(x - d.x0) < threshold && Math.abs(y - d.y0) < threshold) return;
      d.moved = true;

      if (d.type === 'pan') {
        this._panBy(d.lastX - x);
        d.lastX = x;
        return;
      }

      if (d.type === 'word') {
        d.lastT = this.x2t(x) + (d.timeOffset || 0);
        if (this.onWordRetime) this.onWordRetime(d.cue.ref, d.idx, d.lastT, false, d.edge, d.hiLimit, d.loLimit);
        // 与 moveAssWordBoundary 夹紧后的实际句起止保持同步，避免块渲染越界或倒挂
        if (d.edge === 'end') {
          d.cue.end = d.cue.row && Number.isFinite(d.cue.row.end) ? d.cue.row.end : Math.max(d.cue.start + 0.02, this._clampT(this.x2t(x)));
        } else if (d.edge === 'start' && d.idx === 0) {
          d.cue.start = d.cue.row && Number.isFinite(d.cue.row.start) ? d.cue.row.start : Math.min(d.cue.end - 0.02, this._clampT(this.x2t(x)));
        }
        return;
      }
      if (d.type === 'range') {
        const t = this._clampT(this.x2t(x));
        this.rangeSel = { a: Math.min(d.t0, t), b: Math.max(d.t0, t), laneIdx: d.laneIdx };
        return;
      }
      if (d.type === 'cue') {
        d.shift = e.shiftKey;
        const c = d.cue;
        const hi = this._tMax();
        const freeOverlap = d.shift || this.mode === 'overlay';
        this._snapLineT = null;
        if (d.part === 'body') {
          const len = d.len0;
          let ns = this.x2t(x) + d.offStart;
          const snappedStart = this._snapTime(ns, c, e.altKey);
          if (snappedStart !== ns) ns = snappedStart;
          else {
            const snappedEnd = this._snapTime(ns + len, c, e.altKey);
            if (snappedEnd !== ns + len) ns = snappedEnd - len;
          }
          ns = Math.min(ns, hi - len);
          if (!freeOverlap) ns = Math.min(ns, d.nextStart - len);   // 不越过后一个块
          if (!freeOverlap) ns = Math.max(ns, d.prevEnd);           // 不越过前一个块
          ns = Math.max(0, ns);
          c.start = ns; c.end = ns + len;
        } else if (d.part === 'left') {
          let ns = this._snapTime(this.x2t(x), c, e.altKey);
          ns = Math.min(ns, c.end - 0.05);
          if (!freeOverlap) ns = Math.max(ns, d.prevEnd);
          c.start = Math.max(0, ns);
        } else {
          let ne = this._snapTime(this.x2t(x), c, e.altKey);
          ne = Math.max(ne, c.start + 0.05);
          if (!freeOverlap) ne = Math.min(ne, d.nextStart);
          c.end = Math.min(hi, ne);
        }
        if (this.onRetime) this.onRetime(c.ref, c.start, c.end, false, d.shift);
        return;
      }
      if (d.type === 'create') { d.t1 = this.x2t(x); d.curX = x; }
    });

    const finishDrag = (e) => {
      if (this._pointerId != null && e.pointerId !== this._pointerId) return;
      const d = this._drag;
      const touch = this._pointerType === 'touch';
      this._drag = null;
      this._snapLineT = null;
      this._pointerId = null;
      this._pointerType = null;
      this._dirty = true;                       // 松手后重建前先重绘一帧(拖到一半的状态立即收尾)
      if (!d) return;
      const t = this._clampT(this.x2t(e.offsetX));
      if (d.type === 'pan') {
        if (!d.moved) {
          if (d.cue) {
            if (this.onSelect) this.onSelect(d.cue.ref, { seek: false });
            this._touchEditRef = d.cue.ref;
          }
          if (this.onSeek) this.onSeek(t);
        }
        return;
      }
      if (d.type === 'word') {
        const independent = d.edge === 'word-start' || d.edge === 'word-end';
        if ((d.moved || (!touch && !independent)) && this.onWordRetime) {
          this.onWordRetime(d.cue.ref, d.idx, this.x2t(e.offsetX) + (d.timeOffset || 0), true, d.edge, d.hiLimit, d.loLimit);
        }
        if ((touch || independent) && !d.moved && this.onSeek) this.onSeek(t);
        this._wordDrag = null;
        return;
      }
      if (d.type === 'range') {
        const t = this._clampT(this.x2t(e.offsetX));
        const a = Math.min(d.t0, t), b = Math.max(d.t0, t);
        this._rangeDragging = false;
        // 太窄(基本等于单击) → 不当选区, 也不弹浮条
        this.rangeSel = (this.t2x(b) - this.t2x(a) < 8) ? null : { a, b, laneIdx: d.laneIdx };
        this._notifyRange();
        return;
      }
      if (d.type === 'cue') {
        if (d.moved) {
          if (this.onRetime) this.onRetime(d.cue.ref, d.cue.start, d.cue.end, true, !!d.shift);
        } else {
          if (this.onSelect) this.onSelect(d.cue.ref, { seek: false });
          if (this.onSeek) this.onSeek(t);
        }
        return;
      }
      if (d.type === 'create' && d.moved) {
        const a = this._clampT(Math.min(d.t0, d.t1)), b = this._clampT(Math.max(d.t0, d.t1));
        if (b - a >= 0.05 && this.onCreate) { this.onCreate(a, b, d.laneIdx); return; }
      }
      if (this.onSeek) this.onSeek(t);
    };
    cv.addEventListener('pointerup', finishDrag);
    cv.addEventListener('pointerleave', () => {
      this._hideEdgeHint();
      if (this.uwp && this._hoverCue) { this._hoverCue = null; this._dirty = true; }
    });
    const cancelDrag = (e) => {
      if (this._pointerId != null && e.pointerId !== this._pointerId) return;
      const d = this._drag;
      const touch = this._pointerType === 'touch';
      this._drag = null;
      this._snapLineT = null;
      this._pointerId = null;
      this._pointerType = null;
      this._touchEditRef = null;
      this._rangeDragging = false;
      this._dirty = true;
      if (d && d.type === 'word' && d.moved && this.onWordRetime) {
        this.onWordRetime(d.cue.ref, d.idx, d.lastT, true, d.edge, d.hiLimit, d.loLimit);
      }
      if (touch && d && d.type === 'cue' && d.moved && this.onRetime) {
        this.onRetime(d.cue.ref, d.cue.start, d.cue.end, true, !!d.shift);
      }
      this._wordDrag = null;
    };
    cv.addEventListener('pointercancel', cancelDrag);
    cv.addEventListener('lostpointercapture', e => { if (this._pointerType === 'touch') cancelDrag(e); });

    // 点画布/菜单以外的地方 → 收起菜单
    document.addEventListener('pointerdown', (e) => {
      if (!this.menuEl || this.menuEl.hidden) return;
      if (this.menuEl.contains(e.target) || e.target === cv) return;
      this._hideMenu();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._hideMenu(); });
  }

  /** 边缘悬停提示: 跟随鼠标的小浮层(告诉用户当前拖的是整体边界还是首末词边界) */
  _showEdgeHint(cx, cy, text) {
    if (!this._hintEl) {
      this._hintEl = document.createElement('div');
      this._hintEl.className = 'tl-edge-hint';
      document.body.appendChild(this._hintEl);
    }
    this._hintEl.textContent = text;
    this._hintEl.hidden = false;
    this._hintEl.style.left = (cx + 14) + 'px';
    this._hintEl.style.top = (cy + 16) + 'px';
  }
  _hideEdgeHint() {
    if (this._hintEl && !this._hintEl.hidden) this._hintEl.hidden = true;
  }

  _showMenu(cx, cy, cue) {
    const el = this.menuEl;
    if (!el) return;
    this._menuCue = cue;
    const continuity = el.querySelector('[data-act="word-continuity"]');
    if (continuity) continuity.disabled = !(cue.ref && cue.ref.en && cue.ref.en.words.length > 1);
    el.hidden = false;
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = Math.max(4, Math.min(cx, window.innerWidth - w - 6));
    const top = Math.max(4, Math.min(cy, window.innerHeight - h - 6));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    popOrigin(el, cx, cy, left, top);      // 菜单从右键落点"长出来"（CSS pop-in 的 transform-origin）
  }
  _hideMenu() {
    if (!this.menuEl || this.menuEl.hidden) return;
    this.menuEl.hidden = true;
    this._menuCue = null;
  }

  /** 前后邻居块的边界(防重叠夹取用): 同一条字幕块的另一半不算邻居 */
  /** 拖动夹取用的前后邻居。只在**本轨内**找: 双行字幕轨模式下不同轨的块本来就允许
   *  时间重叠(那正是分轨的目的), 拿别的轨去夹会把块卡住。单轨时与以前完全等价。 */
  _neighbors(cue) {
    let prevEnd = 0, nextStart = Infinity;
    for (const lane of this.lanes) {
      if (!lane.cues.includes(cue)) continue;
      for (const c of lane.cues) {
        if (c === cue || (c.ref && c.ref === cue.ref)) continue;
        if (c.end <= cue.start + 1e-6) prevEnd = Math.max(prevEnd, c.end);
        if (c.start >= cue.end - 1e-6) nextStart = Math.min(nextStart, c.start);
      }
    }
    return { prevEnd, nextStart };
  }

  _tMax() { return this.duration > 0 ? this.duration : Math.max(this.subEnd, 1e6); }

  _clampT(t) {
    const hi = this.duration > 0 ? this.duration : (this.subEnd > 0 ? this.subEnd : t);
    return Math.max(0, Math.min(hi, t));
  }

  _laneIndexAtY(y) {
    for (let i = 0; i < this.lanes.length; i++) {
      const top = this._laneTop(i);
      if (y >= top && y <= top + this._laneH(i)) return i;
    }
    return -1;
  }

  /**
   * 命中测试.
   * 1) 同一轨道上可能同时存在"整块"和"只占上半区/下半区"的孤行, 因此除了时间
   *    还要用 y 判断落在哪一段——否则点上半区的中文行可能选中下半区的英文行。
   * 2) 块重叠时, 落在**边界**(起止边缘 EDGE_TOL 像素内)的点击优先判给该块,
   *    而不是一律判给压在上面的那一块, 否则重叠处的起止边界根本拖不动。
   * 3) 剪枝用前缀最大 end(_maxEnd): 块的 end 不随 start 单调, 直接看 cues[i].end
   *    会漏掉"开始更早但结束更晚"的长块。
   */
  _hitTest(x, y, preferEdge = false) {
    const li = this._laneIndexAtY(y);
    if (li === -1) return null;
    const lane = this.lanes[li];
    const yy = this._laneTop(li), lh = this._laneH(li);
    const t = this.x2t(x);
    const cues = lane.cues;
    let lo = 0, hi = cues.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    const edgeDist = (c) => Math.min(Math.abs(x - this.t2x(c.start)), Math.abs(x - this.t2x(c.end)));
    const bestEdge = (list) => {
      let best = null, bestD = Infinity;
      for (const c of list) {
        const d = edgeDist(c);
        if (d <= EDGE_TOL && d < bestD) { bestD = d; best = c; }
      }
      return best;
    };

    const hits = [];
    for (let i = idx; i >= 0; i--) {
      const c = cues[i];
      if ((c._maxEnd != null ? c._maxEnd : c.end) < t) break;
      if (t >= c.start && t < c.end && this._inBand(c, y, yy, lh)) hits.push(c);
    }
    if (hits.length) {
      // hits[0] = start 最大的那个(绘制顺序在后 → 视觉上压在最上面)
      if (preferEdge) {
        const e = bestEdge(hits);
        if (e) return { lane, cue: e };
      }
      return { lane, cue: hits[0] };
    }
    if (preferEdge) {
      // 时间上没命中(点正好落在块的边界线上/块外一点), 但 x 贴着某块边缘
      const near = [];
      for (let i = Math.max(0, idx); i < cues.length; i++) {
        const c = cues[i];
        if (this.t2x(c.start) - x > EDGE_TOL) break;
        if (this._inBand(c, y, yy, lh)) near.push(c);
      }
      const e = bestEdge(near);
      if (e) return { lane, cue: e };
    }
    return null;
  }

  /** 点 (y) 是否落在该块的纵向分段内 */
  _inBand(cue, y, laneTop, laneH) {
    if (!cue.half) return true;                     // 整块: 占满整轨
    const b = bandOf(cue, laneTop, laneH);
    return y >= b.y && y <= b.y + b.h;
  }

  /* ─────────── 绘制 ─────────── */
  /** 外部直接改了会被绘制的状态(如 main.js 的 reRecogRegion/showFilm)时调用 —— 手动置脏 */
  touch() { this._dirty = true; }

  /** 空闲降耗版 draw: 播放中 / 有脏标记 / 播放头动过 / 2s 心跳兜底 才真正重绘。
   *  draw() 是全量重绘(清屏 + 标尺/波形/胶片/可见块文字度量), 暂停静止时每帧重绘纯属浪费;
   *  心跳是安全网: 万一有哪处状态变更漏标脏, 画面最多过期 2 秒, 不会永久错。 */
  drawIfNeeded(t, playing) {
    const now = performance.now();
    /* 入场等待期（面板还在淡入）不用每帧重画：arm 时置脏画一帧把块藏起来即可，
       真正开始后才连续重绘。 */
    const blockAnimating = this._blockEnterArmed && now >= this._blockEnterAt
      && now < this._blockEnterAt + BLOCK_ENTER_WINDOW;
    // 视频由浏览器原速呈现；自绘时间轴最多 30fps。seek 等待期间时间不动就不重画。
    // 交互置脏、暂停定位和入场动画仍立即绘制，不让拖边/缩放等候节流窗口。
    const timeChanged = t !== this._lastT;
    const jumped = Math.abs(t - this._lastT) > 0.25;
    const playbackFrame = playing && timeChanged && now - this._lastDrawAt >= 1000 / 30;
    if (this._dirty || blockAnimating || jumped || (!playing && timeChanged) || playbackFrame || now - this._lastDrawAt > 2000) {
      return this.draw(t, playing);
    }
  }

  draw(t, playing) {
    this._dirty = false;
    this._lastDrawAt = performance.now();
    this._lastT = t;
    this._mainSeeking = !!(this.video && this.video.seeking);
    this._blockEnterNow = this._lastDrawAt;
    /* 主线程被大稿件解析/自绘卡住时，第一帧可能已经越过整段动画窗口。
     * 这时重排一次起点，保证用户看到的是逐块浮现，而不是全部一下子出现。 */
    if (this._blockEnterArmed && !this._blockEnterWaveWait
        && this._blockEnterNow > this._blockEnterAt && !this._blockEnterDrawn) {
      this._blockEnterDrawn = true;
      if (this._blockEnterNow >= this._blockEnterAt + BLOCK_ENTER_WINDOW) {
        this._blockEnterAt = this._blockEnterNow + 20;
      }
    }
    const ctx = this.ctx;
    const W = this._cssW(), H = this._cssH();
    this._followPlayback(t, playing, this._lastDrawAt);
    if (!this.duration) {
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = this.colors.bg;
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = this.colors.ruler;
      ctx.font = '13px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('打开视频后，这里显示时间轴', W / 2, H / 2);
      if (this._blockEnterArmed && this._blockEnterNow >= this._blockEnterAt + BLOCK_ENTER_WINDOW) {
        this._blockEnterArmed = false;
        this._enterSharp = null;
        this._enterBlur = null;
        this._enterBackdropKey = '';
        this._enterBase = null;
        this._enterBaseKey = '';
        this._enterSprites = null;
        this._enterRects = null;
        this._enterSpriteKey = '';
      }
      return;
    }

    /* 入场期间把底/标尺/波形/轨道底缓存成一张底图、把所有可见块预渲染成一张块层：
     * 每帧只 drawImage 底图 + 按块裁剪块层 + 播放头，不再重扫波形/重排版文字。 */
    let base = null, sprites = false;
    if (this._blockEnterArmed && !this._blockEnterWaveWait && !this.showFilm && this.mode !== 'overlay') {
      base = this._ensureEnterBase(W, H);
      if (base) {
        // 切屏时轨道底图和字幕块必须使用同一帧的尺寸，命中缓存时只校验键。
        sprites = !!this._ensureEnterSprites(W, H);
        if (!sprites) base = null;      // 块层失败就退回普通逐帧绘制（避免重画轨道底）
      }
    }
    if (base) {
      ctx.drawImage(base, 0, 0, W, H);
    } else {
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = this.colors.bg;
      ctx.fillRect(0, 0, W, H);
      if (this._filmH() > 0) this._drawFilmstrip(ctx, W);   // 空间不够时 _filmH()=0, 这一帧不画
      this._drawRuler(ctx, W);
      if (this.mode !== 'overlay') this._drawWaveBand(ctx, W);
    }
    // 块内背景模糊 + 压暗：必须在波形之后、块之前 —— 它处理的就是"块底下那块波形"
    if (this.mode !== 'overlay') this._drawBlockBackdrop(ctx, W);
    if (base && sprites) this._drawEnterSprites(ctx);
    else this._drawLanes(ctx, W, t);
    if (this._drag && this._drag.type === 'create' && this._drag.moved) this._drawCreatePreview(ctx);
    if (this.rangeSel && this.rangeSel.b > this.rangeSel.a) this._drawRangeSel(ctx);
    if (this.reRecogQueued.length) this._drawReRecogQueued(ctx, W);
    if (this.reRecogRegion) this._drawReRecog(ctx, W);
    this._drawPlayhead(ctx, H, t);
    /* 入场窗口结束：再画一帧全不透明（上面的 _drawLanes 已按 t>=1 画满），然后停掉强制重绘。 */
    if (this._blockEnterArmed && this._blockEnterNow >= this._blockEnterAt + BLOCK_ENTER_WINDOW) {
      this._blockEnterArmed = false;
      this._enterSharp = null;
      this._enterBlur = null;
      this._enterBackdropKey = '';
      this._enterBase = null;
      this._enterBaseKey = '';
      this._enterSprites = null;
      this._enterRects = null;
      this._enterSpriteKey = '';
    }
  }

  /** 批量选区(Ctrl+左键拖动): 盖住整条轨道高度的半透明色块 + 虚线边 + 时间范围标签。
   *  色块叠在字幕块之上, 框内的块自然被"洗"上一层暖色, 一眼看出哪些会被批量删除。 */
  _drawRangeSel(ctx) {
    const x1 = this.t2x(this.rangeSel.a), x2 = this.t2x(this.rangeSel.b);
    const W = this._cssW();
    const li = this.rangeSel.laneIdx;
    const singleLane = this.mode === 'overlay' && li >= 0 && li < this.lanes.length;
    const top = singleLane ? this._laneTop(li) + 1 : this._laneTop(0) - 3;
    const bottom = singleLane
      ? Math.min(this._cssH() - 1, this._laneTop(li) + this._laneH(li) - 1)
      : Math.min(this._cssH() - 1, this._lanesBottom() + 3);
    const cx1 = Math.max(-1, x1), cx2 = Math.min(W + 1, x2);
    const w = Math.max(0.5, cx2 - cx1);
    ctx.save();
    /* 选区色跟主题色（以前写死 rgba(255,122,69,…) / C.accent —— 用户换主题后
     * 选中环会变色、这两个选框却仍是橙的，同一屏里两种强调色）。 */
    ctx.fillStyle = withAlpha(this.accent || C.accent, 0.13, 'rgba(255,122,69,.13)');
    ctx.fillRect(cx1, top, w, bottom - top);
    ctx.strokeStyle = this.accent || C.accent;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(cx1) + 0.5, top);
    ctx.lineTo(Math.round(cx1) + 0.5, bottom);
    ctx.moveTo(Math.round(cx2) + 0.5, top);
    ctx.lineTo(Math.round(cx2) + 0.5, bottom);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx1, Math.round(top) + 0.5); ctx.lineTo(cx2, Math.round(top) + 0.5);
    ctx.moveTo(cx1, Math.round(bottom) - 0.5); ctx.lineTo(cx2, Math.round(bottom) - 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
    // 拖动中在选区左上角提示当前范围(此时浮条还没出来, 不会互相遮);
    // 松手后右上角浮条已显示条数, 这里就不画了, 精确时间范围放进浮条的 tooltip
    if (!this._rangeDragging) { ctx.restore(); return; }
    const label = `框选中 ${fmtTime(this.rangeSel.a)} → ${fmtTime(this.rangeSel.b)}`;
    ctx.font = '10px Consolas, monospace';
    ctx.textAlign = 'left';
    const tw = ctx.measureText(label).width;
    if (w > tw + 16) {
      // 提示条的底色/文字色都跟主题色（底色=主题色近实心，文字=--accent-ink 保证对比度）
      ctx.fillStyle = withAlpha(this.accent || C.accent, 0.92, 'rgba(255,122,69,.92)');
      const lx = cx1 + 4, ly = top + 4;
      this._roundRect(ctx, lx, ly, tw + 8, 14, 3);
      ctx.fill();
      ctx.fillStyle = this.accentInk || '#22150e';
      ctx.fillText(label, lx + 4, ly + 10);
    }
    ctx.restore();
  }

  /** 空白处拖动新建时的虚线预览框。
   *  只画在**按下时所在的那条轨**里 —— 双行字幕轨模式下轨道区有多条轨，
   *  早先用整块轨道区的上下边界，框会横跨所有重叠轨，看起来像要一次新建好几条。 */
  _drawCreatePreview(ctx) {
    const d = this._drag;
    const a = Math.min(d.t0, d.t1), b = Math.max(d.t0, d.t1);
    const x1 = this.t2x(a), x2 = this.t2x(b);
    const nLanes = this.lanes.length;
    let li = Number.isInteger(d.laneIdx) ? d.laneIdx : -1;
    if (li < 0 || li >= nLanes) li = 0;                 // 兜底：拿不到就画在第一条轨
    const liY = this._laneTop(li);
    const liH = this._laneH(li);
    const top = liY + 2;
    const bottom = Math.max(top + 18, liY + liH - 2);
    ctx.save();
    ctx.fillStyle = withAlpha(this.accent || C.accent, 0.16, 'rgba(255,122,69,.16)');   // 同上：跟主题色
    ctx.strokeStyle = this.accent || C.accent;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    this._roundRect(ctx, x1, top, Math.max(1.5, x2 - x1), bottom - top, 4);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffd9c7';
    ctx.font = '10px Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`新建 ${fmtTime(a)} → ${fmtTime(b)}`, Math.min(x1, x2) + 4, Math.max(10, liY - 3));
    ctx.restore();
  }

  _thumbStep() {
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800];
    for (const s of steps) if (s * this.pxPerSec >= 120) return s;
    return 3600;
  }

  _drawReRecogQueued(ctx, W) {
    const li = this.rangeSel.laneIdx;
    const singleLane = this.mode === 'overlay' && li >= 0 && li < this.lanes.length;
    const top = singleLane ? this._laneTop(li) + 1 : this._laneTop(0) - 3;
    const bottom = singleLane
      ? Math.min(this._cssH() - 1, this._laneTop(li) + this._laneH(li) - 1)
      : Math.min(this._cssH() - 1, this._lanesBottom() + 3);
    const badges = [];
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#d99c16';
    ctx.fillStyle = 'rgba(251,191,36,.22)';
    for (const { a, b } of this.reRecogQueued) {
      const left = Math.max(0, this.t2x(a));
      const right = Math.min(W, this.t2x(b));
      if (right <= left) continue;
      ctx.fillRect(left, top, right - left, bottom - top);
      ctx.strokeRect(left + 0.5, top + 0.5, Math.max(1, right - left - 1), bottom - top - 1);
      badges.push(left);
    }
    const label = '正在排队';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    const width = ctx.measureText(label).width + 12;
    const rows = [];
    const maxRows = Math.max(1, Math.floor((bottom - top - 4) / 18));
    for (const left of badges.sort((a, b) => a - b)) {
      const x = Math.max(2, Math.min(left + 4, W - width - 2));
      const row = rows.findIndex(end => end + 3 <= x);
      const slot = row === -1 ? rows.length : row;
      if (slot >= maxRows) continue;
      rows[slot] = x + width;
      this._roundRect(ctx, x, bottom - 19 - slot * 18, width, 16, 3);
      ctx.fillStyle = '#3b2c09';
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffe29a';
      ctx.fillText(label, x + 6, bottom - 7 - slot * 18);
    }
    ctx.restore();
  }

  /** 重新识别后台任务的常驻区域: 紫色带 + 顶部标签(标题/进度 + 当前阶段)。
   *  独立于批量选区 —— 点别处/播放/编辑其它字幕都不影响, 任务结束由 main.js 摘除。
   *
   *  批量纠错时 r.regions 是**多个互不相邻**的区间，此时逐段各画一条窄带：
   *  早期只画 [首段起点, 末段终点] 一个整块，把中间根本没被重识别的部分也涂成紫色，
   *  用户会以为"整段都要重识别"，也会以为"选区过大"（实测反馈）。
   *  逐段画能一眼看出真正在重听的是哪几块。标签只画一次，跟着第一段可见的走。 */
  _drawReRecog(ctx, W) {
    const r = this.reRecogRegion;
    if (!r || !(r.b > r.a)) return;
    const col = r.status === 'error' ? '#ff5f6b' : '#a78bfa';          // 紫: 与选区橙区分
    const fill = r.status === 'error' ? 'rgba(255,95,107,.13)' : 'rgba(139,92,246,.15)';
    const li = this.rangeSel.laneIdx;
    const singleLane = this.mode === 'overlay' && li >= 0 && li < this.lanes.length;
    const top = singleLane ? this._laneTop(li) + 1 : this._laneTop(0) - 3;
    const bottom = singleLane
      ? Math.min(this._cssH() - 1, this._laneTop(li) + this._laneH(li) - 1)
      : Math.min(this._cssH() - 1, this._lanesBottom() + 3);
    // 要画的带：有 regions 就逐段，否则整块
    const bands = (Array.isArray(r.regions) && r.regions.length)
      ? r.regions.map(x => [x.start, x.end]).filter(x => x[1] > x[0])
      : [[r.a, r.b]];
    if (!bands.length) return;
    const cx1 = Math.max(-1, this.t2x(bands[0][0]));
    const cx2 = Math.min(W + 1, this.t2x(bands[bands.length - 1][1]));
    if (cx2 <= 0 || cx1 >= W) return;                                   // 整段在视野外
    let labelX = null;                                                  // 标签锚点：第一段可见的
    ctx.save();
    for (const [ba, bb] of bands) {
      const x1 = Math.max(-1, this.t2x(ba));
      const x2 = Math.min(W + 1, this.t2x(bb));
      if (x2 <= 0 || x1 >= W) continue;                                 // 这一段在视野外
      if (labelX == null) labelX = x1;
      ctx.fillStyle = fill;
      ctx.fillRect(x1, top, x2 - x1, bottom - top);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(Math.round(x1) + 0.5, Math.round(top) + 0.5,
        Math.max(1, Math.round(x2 - x1) - 1), Math.max(1, Math.round(bottom - top) - 1));
    }
    if (labelX == null) { ctx.restore(); return; }
    // 标签: 顶部两行(标题+当前阶段), 横向夹在视野内(区域可能一半在屏幕外)
    const pct = (r.progress == null ? '' : ' ' + r.progress + '%');
    const nSeg = bands.length > 1 ? ` ${bands.length} 段` : '';
    const title = (r.status === 'error' ? '重新识别失败' : '重新识别处理中') + nSeg + pct;
    const msg = String(r.message || '').slice(0, 46);
    ctx.font = 'bold 10px Consolas, monospace';
    const tw = Math.max(ctx.measureText(title).width, ctx.measureText(msg).width) + 12;
    const lx = Math.max(2, Math.min(labelX + 4, W - tw - 2));
    const ly = top + 5;
    ctx.fillStyle = 'rgba(24,17,40,.93)';
    this._roundRect(ctx, lx, ly, tw, 27, 4);
    ctx.fill();
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = r.status === 'error' ? '#ffb3b8' : '#ddd6fe';
    ctx.fillText(title, lx + 6, ly + 11);
    if (msg) {
      ctx.fillStyle = 'rgba(196,181,253,.85)';
      ctx.font = '9px Consolas, monospace';
      ctx.fillText(msg, lx + 6, ly + 22);
    }
    // 这一处 restore 覆盖两种出口：正常画完，以及上面「所有段都在视野外」的早返回
    // （早返回那条路径原本漏了 restore —— ctx.save() 之后直接 return 会把画布状态
    //   泄漏给后续绘制。改动时顺手补上，所以下面不能再多一个 restore。）
    ctx.restore();
  }

  _drawFilmstrip(ctx, W) {
    const step = this._thumbStep();
    const spanStart = this.viewStart, spanEnd = this.viewStart + W / this.pxPerSec;
    ctx.fillStyle = this.colors.filmBg;
    ctx.fillRect(0, 0, W, FILM_H);

    const i0 = Math.max(0, Math.floor(spanStart / step));
    const i1 = Math.ceil(spanEnd / step);
    const cells = [];
    for (let i = i0; i <= i1 && cells.length < 64; i++) {
      const start = i * step, end = Math.min(start + step, this.duration);
      const x1 = this.t2x(start), x2 = this.t2x(end);
      if (x2 < -20 || x1 > W + 20) continue;
      cells.push({ i, start, x1, x2 });
    }
    // 每帧至多请求一张缺失缩略图(轮转, 避免抖动)
    /* 缩略图由一个隐藏的 <video> 对**同一个视频**逐帧 seek 解码。播放中每帧都去补图，
       会和主视频抢解码器/磁盘：表现为「点播放要等一会」「跳转后预览慢半拍」。
       播放中把补图节流到 ~0.7s 一张，主视频 seek 中完全暂停；暂停时恢复即时补图。 */
    const now = performance.now();
    const canRequest = !this._mainSeeking
      && !(typeof document !== 'undefined' && document.hidden)
      && (!this._playingNow || now - (this._lastFilmReqAt || 0) > 700);
    if (cells.length && canRequest) {
      for (let k = 0; k < cells.length; k++) {
        const c = cells[(this._filmRotate + k) % cells.length];
        if (!this.film.get(step, c.i) && !this.film.failed.has(step + '@' + c.i)) {
          this.film.request(step, c.i, c.start + Math.min(1, step * 0.25));
          this._filmRotate++;
          this._lastFilmReqAt = now;
          break;
        }
      }
    }

    for (const c of cells) {
      const w = Math.max(1, c.x2 - c.x1);
      const thumb = this.film.get(step, c.i);
      if (thumb) {
        ctx.drawImage(thumb, 0, 0, thumb.width, thumb.height, c.x1 + 0.5, 0.5, w - 1, FILM_H - 1);
      } else {
        ctx.fillStyle = '#191922';
        ctx.fillRect(c.x1 + 0.5, 0.5, w - 1, FILM_H - 1);
      }
      ctx.strokeStyle = this.colors.filmBorder;
      ctx.lineWidth = 1;
      ctx.strokeRect(c.x1 + 0.5, 0.5, w - 1, FILM_H - 1);
      // 时间标签(橙色小字, 参考图样式)
      if (w >= 34) {
        const label = fmtTime(c.start, 1).replace(/\.0$/, '');
        ctx.font = '9px Consolas, monospace';
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(0,0,0,.62)';
        ctx.fillRect(c.x1 + 3, FILM_H - 13, tw + 6, 11);
        ctx.fillStyle = this.accent || C.accent;   // 胶片时间标签也跟主题色（原写死 C.accent）
        ctx.textAlign = 'left';
        ctx.fillText(label, c.x1 + 6, FILM_H - 4);
      }
    }
    ctx.strokeStyle = this.colors.filmBorder;
    ctx.beginPath(); ctx.moveTo(0, FILM_H + 0.5); ctx.lineTo(W, FILM_H + 0.5); ctx.stroke();
  }

  _niceStep(minPx) {
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    for (const s of steps) if (s * this.pxPerSec >= minPx) return s;
    return 7200;
  }

  _drawRuler(ctx, W) {
    const top = this._filmH();
    const g = ctx.createLinearGradient(0, top, 0, top + RULER_H);
    g.addColorStop(0, this.colors.rulerBg0);
    g.addColorStop(1, this.colors.rulerBg1);
    ctx.fillStyle = g;
    ctx.fillRect(0, top, W, RULER_H);
    ctx.strokeStyle = this.colors.laneBorder;
    ctx.beginPath(); ctx.moveTo(0, top + RULER_H + 0.5); ctx.lineTo(W, top + RULER_H + 0.5); ctx.stroke();

    const step = this._niceStep(80);
    const t0 = Math.max(0, Math.floor(this.viewStart / step) * step);
    const sub = step / 4;                       // 次刻度: 主刻度之间再分 4 格（用户要求：五块改成四块）
    const end = this.viewStart + W / this.pxPerSec + step;
    ctx.strokeStyle = this.colors.rulerTick;
    ctx.beginPath();
    for (let st = t0; st <= end; st += sub) {
      const x = Math.round(this.t2x(st)) + 0.5;
      if (x < 0 || x > W) continue;
      const major = Math.abs(st / step - Math.round(st / step)) < 1e-6;
      ctx.moveTo(x, top + RULER_H - (major ? 7 : 3));
      ctx.lineTo(x, top + RULER_H);
    }
    ctx.stroke();
    ctx.font = '10px Consolas, monospace';
    ctx.textAlign = 'left';
    for (let tt = t0; tt <= end; tt += step) {
      const x = Math.round(this.t2x(tt)) + 0.5;
      if (x < -60 || x > W + 10) continue;
      ctx.fillStyle = this.colors.ruler;
      ctx.fillText(fmtTime(tt, 1).replace(/\.0$/, ''), x + 4, top + RULER_H - 8);
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, h / 2, Math.max(0, w / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /**
   * 块内纵向几何。
   *
   * 三行，各自在分到的区间里**上下居中**：
   *   ① 中文行（句首那条 `{\c}` 色标行）—— 上半区
   *   ② 中英分隔线 —— 两区之间（就是"中文 < 分隔线 < 英文"这条顺序的可视化）
   *   ③ 英文逐词行 + 逐词起始标记 —— 下半区
   *
   * 居中都按**实际字形**（fontMetrics）算，不按字号 —— 汉字占满 em、拉丁字母
   * 只占 x-height 一段，用字号估会明显偏。
   *
   * 三行的顺序必须严格保持：中文行不越过分隔线、分隔线不越过英文行。
   * 块矮时按"先保每行完整、再谈间距"的顺序让步。
   */
  _wordGeom(band) {
    /* 逐词标记块(拖动抓手)。高度**与英文词文本一致**（见下面 markBandH），
     *  宽度 8px、拖动中 10px。宽度不超过高度，极矮时不该是横条。 */
    const MARK_W = 8, MARK_W_HOT = 10, MARK_MIN_H = 6;
    const TOP_PAD = 1;
    // 底部余量: 2.5px(贴底但仍留一线缝隙, 不与块边框粘连), 且**不能吃掉整块**
    // (实测块高 4px 时固定 5px 会让 markBot 跑到块顶之上、标记被画到块外)。
    // 所以按块高缩放, 最少留 1px。
    const BOT_PAD = Math.max(1, Math.min(2.5, band.h / 4));
    const markBot = band.y + band.h - BOT_PAD;                   // 贴底, 不碰块边框

    /* ── 块内竖直排布 ────────────────────────────────────────────────
     * 块内**上下两块各占一半**，分隔线落在正中间：
     *     上半块 = 中文行（含句首的 `{\c}` 色标行），在其中居中
     *     分隔线 = 块的正中间
     *     下半块 = 标记行 + 英文逐词行（作为整体），在其中居中
     *
     * ⚠ 这里返工过三次，都是把"居中"当成了需要解的方程（详见 git 记录）：
     *   ① 按"中文行占块高 30%"给上半区定高 → 分隔线落在 45%，上下不等高；
     *   ② 用"镜像"公式解下半块高 → 把下半块推到了分隔线之上；
     *   ③ 按"两端到线等距"解 → 那两个"端"是两个**中心**，解出的线会贴着中文行。
     *   用户要的就是最简单的：线在中间、各自在半块里居中
     *   （反馈原话："中间的虚线放在中间，让上下中英文字幕显示高度一致"）。
     *
     * 居中一律用 fontMetrics() 的**实际字形**高度，不用字号：汉字占满 em、
     * 拉丁字母只占 x-height 一段，用字号估会让观感中心明显偏。 */
    const ctx = this.ctx;
    /* 字体来自稿件样式（见 setBlockFonts）；没设置时用内置的 generic 字体。 */
    const zhFont = this.zhFont(), enFont = this.enFont();
    const mZh = fontMetrics(ctx, zhFont);
    const mEn = fontMetrics(ctx, enFont);
    const bTop = band.y, bBot = band.y + band.h;

    /* 上下两块**各占块高一半**，分隔线落在正中间 —— 用户明确要求
     * "中间的虚线放在中间，让上下中英文字幕显示高度一致"。
     *
     * 于是规则只剩两条，没有需要解的方程：
     *     上半块 = [块顶, 块底 − 块高/2]，中文行在其中居中
     *     下半块 = [块顶 + 块高/2, 块底]，标记行 + 英文词行作为整体在其中居中
     *
     * ⚠ 这条路径返工过三次，都是把"居中"想成了需要解的方程：
     *   ① 按"中文行占块高 30%"给上半区定高 → 分隔线落在 45%，上下明显不等高；
     *   ② 用"镜像"公式解下半块高 → 把下半块推到了分隔线之上（负偏差）；
     *   ③ 按"两端到线等距"去解 → 两端指的是两个中心，解出来的线会贴着中文行，
     *      与"线在中间"直接矛盾。
     *   其实用户要的就是最简单的那个：线在中间、各自在半块里居中。 */
    const halfH = Math.round(band.h / 2);
    /* 中英两行各占一半：**中文固定在上、英文+标记固定在下**（版面约定，与"中英上下顺序"
     * 设置无关 —— 那个设置管的是 **ASS 文件在视频里**的上下，不是这里）。 */
    const zhBandTop = bTop;
    const zhBandBot = Math.min(bBot, bTop + Math.max(mZh.h, halfH));
    const zhBase = Math.round(zhBandTop + (zhBandBot - zhBandTop) / 2 + (mZh.asc - mZh.desc) / 2);
    const zhBottom = zhBase + mZh.desc;              // 中文行的下缘（用来夹分隔线）
    const zhBand = { y: zhBandTop, h: Math.max(1, zhBandBot - zhBandTop) };

    /* 逐词标记条的高度 —— **按英文单词的实际墨迹高度**（mEn.latH，用 'Hxg' 量的）。
     *
     * ⚠ 这里踩过两次：
     *   ① 原来固定 20px（比词文本高一大截）；
     *   ② 改成 mEn.h（'Hxg汉字' 的行盒高）—— 汉字墨迹占满 em，仍比英文词高，
     *      而且行盒的升部含半个行距，量出来更高。
     *   用户反馈："让英文单词和那些分隔条一样高" → "高度参考那些竖向的白条"。
     *   只有拿**拉丁字母自己的墨迹高度**做标准，白条才真的和英文单词一样高。 */
    const markBandH = Math.max(MARK_MIN_H, Math.round(mEn.latH));
    const markW = Math.max(2, Math.min(MARK_W, markBandH));      // 极矮时别比高度还宽
    /* 英文那一块的内容高度 = 标记条（与英文等高，两者**同一水平轴**）。
     *  不是"条 + 间隙 + 文字"三段叠加 —— 那样条会悬在单词上方，看着不像同一个词的标记。
     *  并排时内容高就是 max(条高, 词墨迹高)，两者既然等高就正好相等。 */
    const stackH = Math.max(markBandH, mEn.latH);
    /** 给定英文那一块的上下界，算出标记条位置 + 英文基线。 */
    function enLayout(top, bot) {
      const stackTop = top + ((bot - top) - stackH) / 2;
      let mt = Math.round(stackTop);
      mt = Math.max(top + TOP_PAD, Math.min(mt, markBot - MARK_MIN_H));
      mt = Math.max(band.y + TOP_PAD, mt);
      const mh = Math.max(2, Math.min(markBandH, markBot - mt));
      /* 英文基线：把词的**墨迹**与标记条对齐在同一水平轴上。
       *  条代表"这个词从这一刻开始"，与词的文字同轴才读得出对应关系。 */
      const barMid = mt + mh / 2;
      let base = Math.round(barMid + (mEn.latAsc - mEn.latDesc) / 2);
      base = Math.max(Math.round(top + mEn.latAsc), Math.min(Math.round(bot - mEn.latDesc - 1), base));
      return { markTop: mt, markH: mh, baseline: base, stackTop: mt, stackBot: base + mEn.latDesc, top: top, bot: bot };
    }

    /* 分隔线 = 块的正中间（中英各占一半）。矮块下若中文行撑过半块，
     *  分隔线**不许压到中文行上** —— 此时改由中文行下缘定位。 */
    let axisY = Math.round(bTop + halfH);
    axisY = Math.max(axisY, Math.round(zhBottom));
    axisY = Math.max(TOP_PAD + bTop, Math.min(bBot, axisY));

    /* 英文那一块 = 下半块（中文固定在上） */
    const enTop = axisY, enBot = bBot;
    const lower = enLayout(enTop, enBot);
    const markTop = lower.markTop, markH = lower.markH;
    let enBase = lower.baseline;

    return {
      axisY, sepY: axisY, markTop, markBot, markH, markW, markWHot: MARK_W_HOT,
      top: markTop, bottom: markBot,
      baseline: enBase,          // 英文逐词行的基线
      zhBase,                    // 中文行基线 —— 唯一定义处，_drawBlockText 用 g.zhBase 取
      enLine: EN_LINE, zhLine: ZH_LINE, enTop, enBot,
      zhTop: zhBandTop, zhBot: zhBandBot, zhBand, mZh, mEn,
    };
  }

  /** 块内文字: 中文整句一行在上、英文逐词一行在下，中间是分隔线（版面固定）。
   *  样式对齐参考图: 分隔线用中性浅灰, 词文本浅色; 词太长/太挤则不画词，避免压字 */
  _drawBlockText(ctx, c, band, x1, x2, wpx, base) {
    const g = this._wordGeom(band);
    const words = (c.words && c.words.length) ? c.words : null;
    const showWords = !!(words && wpx / words.length > 8);
    /* 竖直空间够不够摆下"中文行 + 英文逐词行"。
     *  双行字幕轨拉到最紧时块高只有 22px（实测），而 15px 中文 + 14px 英文
     *  两行加起来 39px —— 物理上摆不下。这时**宁可不画逐词行**（只留分隔线与标记），
     *  也不要把文字硬挤出块外、糊成一团。 */
    /* 装不下就只画分隔线。需要的竖直空间 = 中文那行 + 英文那一块（条与词同轴，取 max）。
     *  两行各占半块，所以判据就是"半块放得下"。 */
    const enBlockH = Math.max(g.mEn.latH, g.markH);
    const fitWords = (band.h / 2) >= Math.max(g.mZh.h, enBlockH) - 1;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x1 + TEXT_PAD, band.y, Math.max(1, wpx - TEXT_PAD * 2), band.h);
    ctx.clip();
    ctx.textAlign = 'left';
    if (c.text2) {
      /* 中文行不再铺深色底条（用户反馈中文字幕后面的黑条压在波形上太抢）。
         可读性只靠两点：文字色按角色色的感知亮度决定（亮角色色保留，暗的换近白），
         以及此前已压暗的波形。文本色**不改**块自己的边框/底色，角色色在别处仍可见。 */
      ctx.font = this.zhFont();      // 与稿件样式的中文字体同步
      const zh = c.text2.slice(0, 60);
      /* ⚠ 中文基线**必须用 g.zhBase**（_wordGeom 算好的那个），不能在这里另算一份。
       *   早先两处各自写 `band.y + band.h*0.30`，后来分区逻辑改了 _wordGeom 的英文区，
       *   这里的副本没跟着改，于是中文行的实际位置与分隔线的位置对不上
       *   （实测分隔线 89 压在中文 88~105 上）。统一到一处就不会再漂。 */
      const zhBase = g.zhBase;
      ctx.fillStyle = readableTextOn(base);                // 亮角色色保留，暗的换近白
      ctx.fillText(zh, x1 + TEXT_PAD, zhBase);
      if (showWords && fitWords) {
        this._drawWordAxis(ctx, words, g, x1, x2, c.end, c, band);
      } else if (showWords) {
        /* 有逐词但竖直空间不够 → **只画分隔线**，词不画（免得糊在中文字上）。
         *  这是"块太矮"的兜底，正常字号下不会走到这里；也别退化去画整句英文 ——
         *  那同样会溢出块外。 */
        ctx.strokeStyle = AXIS_COLOR;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1 + 4, g.axisY + 0.5);
        ctx.lineTo(x2 - 4, g.axisY + 0.5);
        ctx.stroke();
      } else {
        if (c.text) {
          ctx.strokeStyle = AXIS_COLOR;           // 中英分隔线(中性浅灰)
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x1 + 4, g.axisY + 0.5);
          ctx.lineTo(x2 - 4, g.axisY + 0.5);
          ctx.stroke();
          ctx.fillStyle = WORD_TEXT;
          ctx.font = this.enFont();      // 与稿件样式的英文字体同步
          ctx.fillText(c.text.slice(0, 60), x1 + TEXT_PAD, g.baseline);
        }
      }
    } else if (showWords && fitWords) {
      this._drawWordAxis(ctx, words, g, x1, x2, c.end, c, band);   // 纯英文孤行
    } else if (showWords) {
      /* 纯英文孤行但空间不够：不画词，留白（用户拉高轨道就会显示出来） */
    } else {
      ctx.fillStyle = base;
      ctx.font = this.zhFont();      // 单语孤行的整句文字也跟稿件样式同步
      ctx.fillText((c.text || '').slice(0, 40), x1 + TEXT_PAD, band.y + band.h / 2 + 4);
    }
    ctx.restore();
  }

  /** 英文逐词轴: 一条中性轴的线 + 首词后的每个词一个标记块
   * (可拖动, 词太长则只留标记；首词用字幕块左边缘下半区调整) */
  _drawWordAxis(ctx, words, g, x1, x2, blockEnd, block, band) {
    const ax0 = Math.max(x1 + 4, 0), ax1 = Math.min(x2 - 4, this._cssW());
    ctx.strokeStyle = AXIS_COLOR;                   // 轴
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ax0, g.axisY + 0.5);
    ctx.lineTo(ax1, g.axisY + 0.5);
    ctx.stroke();

    ctx.font = this.enFont();      // 词文本也跟稿件字体同步（字重固定不加粗）
    ctx.textAlign = 'left';
    let lastRight = -Infinity;                      // 已画出去的文字右边界(避免相邻词压字)
    /* 每个词起点一条**竖向虚线**（参考图样式）：只画在英文逐词区，不压中文字。
       被点中/拖动的那一根变白，其它块不受影响（按 block 对象 + 词下标匹配）。 */
    ctx.save();
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (let i = 0; i < words.length; i++) {
      const wx = Math.round(this.t2x(words[i].s)) + 0.5;
      if (wx < x1 + 2 || wx > x2 - 2) continue;
      const hotLine = this._wordDrag && this._wordDrag.block === block && this._wordDrag.idx === i
        && this._wordDrag.edge !== 'word-end';
      ctx.strokeStyle = hotLine ? 'rgba(255,255,255,.9)' : 'rgba(180,180,198,.45)';
      ctx.beginPath();
      ctx.moveTo(wx, g.axisY + 1);
      /* 一直画到块下边框（用户要求"小短线延伸到字幕块的下边框"）；上端仍在词轴处，
         不压上面的中文行。 */
      ctx.lineTo(wx, (band ? band.y + band.h - 1.5 : g.markTop + g.markH));
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
    for (const h of this._wordHandles(block, g, x1, x2)) {
      const hot = this._wordDrag && this._wordDrag.block === block && this._wordDrag.idx === h.idx
        && (this._wordDrag.edge || 'word-start') === h.edge;
      ctx.save();
      if (h.edge === 'word-end' && !hot) ctx.globalAlpha *= 0.58;
      ctx.fillStyle = hot ? WORD_MARK_HOT : WORD_MARK;
      ctx.fillRect(h.x, h.y, h.w, h.h);
      ctx.restore();
    }
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const wx = this.t2x(w.s);
      if (wx < x1 - 30 || wx > x2 + 30) continue;
      /* 只让**当前这一块**里被拖动/点中的那根线亮起：按块对象 + 词下标双重匹配。
         以前只比 row 引用，遇到 cue 没有 row（或 ref 共享）时 undefined === undefined，
         于是每个块的第 i 根线一起变白（用户实测）。 */
      // 首词不再为灰条让位，文字从词的实际起点开始；后续词留出标记宽度与间隙。
      // ⚠ 但不能越过块内文字的裁剪左界（x1 + TEXT_PAD）—— 否则首词（起点常 == 块起点）
      //   的左脚会被裁掉，用户看到的就是"Home 显示成 ome"。见 wordTextX()。
      const textX = Math.round(hasVisibleWordMark(i)
        ? wordTextX(wx + g.markW / 2 + 4, x1, TEXT_PAD)
        : wordTextX(wx, x1, TEXT_PAD));
      // 词文本: 放不下(下一个词太近 / 与上一个词文字相撞)就隐藏, 只留标记。
      const nextX = (i + 1 < words.length) ? this.t2x(words[i + 1].s) : Math.min(this.t2x(blockEnd), x2);
      const avail = nextX - textX - 3;
      const tw = ctx.measureText(w.w).width;
      if (textX >= lastRight + 2 && tw <= avail) {
        ctx.fillStyle = WORD_TEXT;
        ctx.fillText(w.w, textX, g.baseline);
        lastRight = textX + tw;
      }
    }
  }

  /** 起点在上、终点在下：连续词的共用时刻也能分别命中。绘制与命中使用同一份矩形。 */
  _wordHandles(c, g, x1, x2) {
    const out = [], height = (g.markH - 1) / 2;
    if (height < 2 || x2 - x1 < TEXT_PAD * 2 + g.markW) return out;
    for (let i = 0; i < c.words.length; i++) {
      for (const edge of ['word-start', 'word-end']) {
        if (edge === 'word-start' && !hasVisibleWordMark(i)) continue;
        if (edge === 'word-end' && i === c.words.length - 1) continue; // 末词结束沿用整块右边缘，不再绘制/命中重复方块
        const px = this.t2x(edge === 'word-end' ? c.words[i].e : c.words[i].s);
        if (px < x1 - 1 || px > x2 + 1) continue;
        const center = Math.max(x1 + TEXT_PAD + g.markW / 2, Math.min(x2 - TEXT_PAD - g.markW / 2, px));
        out.push({ idx: i, edge, x: Math.round(center - g.markW / 2),
          y: g.markTop + (edge === 'word-end' ? height + 1 : 0), w: g.markW, h: height });
      }
    }
    return out;
  }

  /** 命中某个英文词的起点/终点标记。 */
  _hitWordHandle(x, y) {
    const spanStart = this.viewStart - 1, spanEnd = this.viewStart + this._cssW() / this.pxPerSec + 1;
    for (let li = this.lanes.length - 1; li >= 0; li--) {
      const lane = this.lanes[li];
      const yy = this._laneTop(li), lh = this._laneH(li);
      const t = this.x2t(x);
      for (let i = lane.cues.length - 1; i >= 0; i--) {
        const c = lane.cues[i];
        if (!c.words || !c.words.length) continue;
        if (t < c.start - 1 || t > c.end + 1) continue;
        const band = bandOf(c, yy, lh);
        const g = this._wordGeom(band);
        // 标记贴块底 → 命中区也随之贴底; 再按 ±4 容差夹回块内,
        // 否则容差会溢出到块外, 抢走**下一条轨**同一时刻的点击。
        if (y < g.top - 4 || y > g.bottom + 4) continue;
        if (y < band.y || y > band.y + band.h) continue;
        const x1 = this.t2x(Math.max(c.start, spanStart));
        const x2 = this.t2x(Math.min(c.end, spanEnd));
        const wpx = x2 - x1;
        if (wpx / c.words.length <= 8) continue;
        for (const h of this._wordHandles(c, g, x1, x2)) {
          if (x >= h.x - 2 && x <= h.x + h.w + 2 && y >= h.y && y <= h.y + h.h) {
            return { lane, cue: c, idx: h.idx, edge: h.edge };
          }
        }
      }
    }
    return null;
  }

  /** 波形带: 刻度线下方的一条独立横带, 横贯整个宽度, 下方留出到字幕轨的间距。
   *  与字幕块完全分离 —— 波形不再被字幕块压住, 纵向也有足够分辨率画出音节。 */
  /** 波形带: 铺满「刻度线以下」的区域, **字幕块半透明叠在它上面**(块间缝隙露出波形)。
   *  绘制顺序在 draw() 里: 先本方法(波形在下), 再 _drawLanes(字幕块在上)。 */
  _drawWaveBand(ctx, W) {
    const h = this._waveH();
    if (!h) return;
    const top = this._lanesTop();
    // 带底色(比轨道底略亮, 让波形所在区域一眼可辨)
    ctx.fillStyle = this.colors.waveBg;
    ctx.fillRect(0, top, W, h);
    this._drawWaveLayer(ctx, W, top + 2, h - 4);
  }

  /** 逐像素列的 min/max 包络(双通道)。
   *  一次算完整条可见区, 结果按 (viewStart, pxPerSec, W) 缓存 —— 平移/缩放时才重算,
   *  拖动字幕块时每帧重画但不必重扫包络。 */
  _waveEnvelope(W) {
    const pk = this.peaks;
    if (!pk || !pk.data.length) return null;
    const key = this.viewStart.toFixed(3) + '|' + this.pxPerSec.toFixed(4) + '|' + W;
    if (this._waveCache && this._waveCache.key === key) return this._waveCache;

    const { data, rate, ch } = pk;
    const n = ch === 1 ? data.length : (data.length >> 1);
    const env = new Float32Array(W * 2);          // [min, max] 交错, 值域 −1..1
    for (let px = 0; px < W; px++) {
      let b0 = Math.floor(this.x2t(px) * rate);
      let b1 = Math.ceil(this.x2t(px + 1) * rate);
      if (b1 <= b0) b1 = b0 + 1;
      if (b0 < 0) b0 = 0;
      if (b1 > n) b1 = n;
      let lo = 0, hi = 0, got = false;
      if (b1 > b0) {
        // 一列覆盖的桶数可能上千(缩得很远), 超过 64 就等距抽样 —— 取最值不受抽样影响,
        // 但要覆盖**峰值**而不是平均, 否则缩远后波形会萎缩。
        const span = b1 - b0;
        const step = span > 64 ? Math.ceil(span / 64) : 1;
        for (let b = b0; b < b1; b += step) {
          let l, h;
          if (ch === 1) { const v = (data[b] || 0) / 255; l = -v; h = v; }
          else { l = (data[b * 2] - 128) / 127; h = (data[b * 2 + 1] - 128) / 127; }
          if (l < lo) lo = l;
          if (h > hi) hi = h;
          got = true;
        }
      }
      env[px * 2] = got ? lo : 0;
      env[px * 2 + 1] = got ? hi : 0;
    }
    this._waveCache = { key, env };
    return this._waveCache;
  }

  /** 波形层: 铺满给定区域。
   *  走 min/max 包络 + 一次 path 填充整条带 —— 上下不对称, 保留真实形态。
   *  (旧实现每列画一个上下对称的 fillRect 且 30% 透明, 画出来是"条形图"且几乎看不见) */
  _drawWaveLayer(ctx, W, top, h) {
    if (!(this.duration > 0) || h <= 2) return;
    const cache = this._waveEnvelope(W);
    if (cache) {
      const cy = top + h / 2, half = h / 2;
      const env = cache.env;
      ctx.save();
      // 上下对称各留 1px 内缩, 中轴线才不会被波形糊住
      const s = half - 1;
      ctx.beginPath();
      ctx.moveTo(0, cy);
      let started = false, lastX = 0;
      for (let px = 0; px < W; px++) {
        const y = cy - env[px * 2 + 1] * s;
        if (!started) { ctx.lineTo(px, y); started = true; } else ctx.lineTo(px, y);
        lastX = px;
      }
      ctx.lineTo(lastX, cy);
      for (let px = lastX; px >= 0; px--) ctx.lineTo(px, cy - env[px * 2] * s);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, top, 0, top + h);
      /* 波形配色：原来是接近白的浅灰（190,190,205 → 228,228,240），整条带子比字幕块还抢眼，
         中文字幕压在上面就不好认。整体压暗一档，让波形退成"背景信息"、字幕读到前面来。
         仍然保留上下渐变（边缘略暗、中间略亮），维持原来的立体感。 */
      g.addColorStop(0, 'rgba(116,116,134,.72)');
      g.addColorStop(0.5, 'rgba(146,146,166,.82)');
      g.addColorStop(1, 'rgba(116,116,134,.72)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.restore();
    } else if (this.waveformReady && this.waveform) {
      const img = this.waveform;
      const span = W / this.pxPerSec;
      const sx = (this.viewStart / this.duration) * img.width;
      const sw = (span / this.duration) * img.width;
      ctx.save();
      ctx.globalAlpha = 0.55;                 // 兜底 PNG 路径：与上面的包络配色观感对齐
      if (sw > 0) ctx.drawImage(img, sx, 0, sw, img.height, 0, top, W, h);
      ctx.restore();
    }
  }

  /** 字幕块范围内的「背景模糊 + 压暗」。
   *
   *  目的：块底下的波形太抢眼，字幕压在波形上不好认。做法是在**每个块覆盖的区域**里
   *  把已画好的波形模糊掉、再压一层暗色，块上的文字仍然顶在最上面（这里只动背景）。
   *
   *  实现要点：
   *   · 波形已经在同一张 canvas 上画过了，所以「原地重画一遍波形 + ctx.filter=blur()」
   *     就是"模糊背景"（模糊会把已有像素一起采样进来，观感正确）。
   *   · 用一条**合并路径**做 clip，只对块覆盖的区域生效，块与块之间留缝隙正常显示波形。
   *   · `ctx.filter` 不支持时（老的 Safari / 部分边缘浏览器）**自动退回纯压暗**——
   *     压暗本身就能让块浮起来，不能因为不支持模糊就什么都不做。
   *     实测 Edge/Chromium 的 'none' 与 blur() 行为差异，这里用一次自检写进注释口径。 */
  _drawBlockBackdrop(ctx, W) {
    const wh = this._waveH();
    if (!(wh > 2)) return;                       // 没有波形就没什么可模糊的
    /* 入场期间（用户反馈"浮现时不要模糊，结束后再渐变"）：
     *  · 块的逐个浮现阶段完全不画块内遮罩（只有底图 + 块本身，最省）；
     *  · 所有块浮现完之后，才把预渲染好的「模糊+压暗」层用 300ms 渐入。
     * 模糊只渲染一次到离屏画布，动画帧里只 drawImage，不做任何 filter。 */
    if (this._blockEnterArmed) {
      /* 模糊层在**浮现开始前**就预建好（此时波形刚就绪、块还没出现），
       * 等块全部浮现完再渐变时不会临时做一次 blur 卡一下。 */
      if (!this._blockEnterWaveWait) this._ensureEnterBackdrops(W);
      const blocksEnd = this._blockEnterAt + BLOCK_ENTER_MAX_DELAY + BLOCK_ENTER_DUR;
      if (this._blockEnterNow < blocksEnd) return;
      const blur = this._enterBlur;
      if (!blur) return;
      const raw = Math.max(0, Math.min(1, (this._blockEnterNow - blocksEnd) / BLOCK_ENTER_BLUR));
      const mix = 1 - Math.pow(1 - raw, 3);
      if (mix <= 0.001) return;
      ctx.save();
      ctx.globalAlpha *= mix;
      ctx.drawImage(blur, 0, 0, W, this._cssH());
      ctx.restore();
      return;
    }
    this._paintBlockBackdrop(ctx, W);
  }

  /** 离屏缓存键：视野/尺寸/轨道数据变了就重做（入场期间通常只有一次）。 */
  _backdropKey(W) {
    return [W, this._cssH(), window.devicePixelRatio || 1,
      this.viewStart.toFixed(3), this.pxPerSec.toFixed(4), this._lanesRev || 0,
      this.duration || 0, this.showFilm ? 1 : 0,
      this.peaks ? (this.peaks.data.length + ':' + this.peaks.rate) : 0].join('|');
  }

  /** 预建模糊遮罩（浮现结束后用；浮现阶段不画遮罩，避免逐帧合成与迷感）。 */
  _ensureEnterBackdrops(W) {
    const key = this._backdropKey(W);
    if (this._enterBackdropKey === key && this._enterBlur) return;
    this._enterBackdropKey = key;
    this._enterSharp = null;
    this._enterBlur = this._buildBlockBackdrop(W, true);
  }

  /** 入场底图缓存键：视野/尺寸/波形/主题色变了就重做（一次入场通常只做一次）。 */
  _baseKey(W, H) {
    const c = this.colors;
    return [W, H, window.devicePixelRatio || 1,
      this.viewStart.toFixed(3), this.pxPerSec.toFixed(4), this.duration || 0,
      this._lanesRev || 0,
      this.peaks ? (this.peaks.data.length + ':' + this.peaks.rate) : 0,
      this.accent || '', c.bg, c.waveBg, c.ruler, c.rulerTick, c.rulerBg0, c.rulerBg1].join('|');
  }

  /** 入场块层：只含所有可见块（透明背景）的离屏位图，逐帧按块裁剪合成。 */
  _ensureEnterSprites(W, H) {
    const bf = this.blockFonts || {};
    const key = [W, H, window.devicePixelRatio || 1,
      this.viewStart.toFixed(3), this.pxPerSec.toFixed(4), this.duration || 0,
      this._lanesRev || 0, this.accent || '', this.uwp ? 1 : 0,
      this.selected ? (this.selected.id || this.selected.start || 1) : 0,
      bf.zh || '', bf.en || ''].join('|');
    if (this._enterSprites && this._enterSpriteKey === key) return this._enterSprites;
    try {
      const dpr = window.devicePixelRatio || 1;
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(W * dpr));
      cv.height = Math.max(1, Math.round(H * dpr));
      const c = cv.getContext('2d');
      if (!c) return null;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      const rects = [];
      this._drawLanes(c, W, this._lastT || 0, { blocksOnly: true, forceFull: true, collect: rects });
      this._enterSprites = cv;
      this._enterRects = rects;
      this._enterSpriteKey = key;
      return cv;
    } catch { return null; }
  }

  /** 逐块合成预渲染好的块位图：只做 drawImage + 透明度/位移，不再画文字/描边。 */
  _drawEnterSprites(ctx) {
    const layer = this._enterSprites;
    const rects = this._enterRects;
    if (!layer || !rects) return false;
    const dpr = window.devicePixelRatio || 1;
    const pad = 2;
    ctx.save();
    for (const r of rects) {
      const p = this._blockEnterProgress(r.rank);
      if (p <= 0) continue;
      const sx = Math.max(0, Math.floor((r.x - pad) * dpr));
      const sy = Math.max(0, Math.floor((r.y - pad) * dpr));
      const ex = Math.min(layer.width, Math.ceil((r.x + r.w + pad) * dpr));
      const ey = Math.min(layer.height, Math.ceil((r.y + r.h + pad) * dpr));
      const sw = ex - sx, sh = ey - sy;
      if (sw <= 0 || sh <= 0) continue;
      ctx.globalAlpha = p;
      ctx.drawImage(layer, sx, sy, sw, sh, sx / dpr, sy / dpr, sw / dpr, sh / dpr);
    }
    ctx.restore();
    return true;
  }

  _ensureEnterBase(W, H) {
    const key = this._baseKey(W, H);
    if (this._enterBase && this._enterBaseKey === key) return this._enterBase;
    try {
      const dpr = window.devicePixelRatio || 1;
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(W * dpr));
      cv.height = Math.max(1, Math.round(H * dpr));
      const c = cv.getContext('2d');
      if (!c) return null;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.fillStyle = this.colors.bg;
      c.fillRect(0, 0, W, H);
      this._drawRuler(c, W);
      this._drawWaveBand(c, W);
      /* 轨道底/分隔线/轨道标签也属于静态层：一起进底图，入场帧里不再逐条重画。 */
      this._drawLanes(c, W, this._lastT || 0, { skipBlocks: true });
      this._enterBase = cv;
      this._enterBaseKey = key;
      return cv;
    } catch { return null; }
  }

  /** 把块内背景画到离屏 canvas（只做一次）。withBlur=false 时不加 filter。 */
  _buildBlockBackdrop(W, withBlur = true) {
    try {
      const dpr = window.devicePixelRatio || 1;
      const H = this._cssH();
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(W * dpr));
      cv.height = Math.max(1, Math.round(H * dpr));
      const c = cv.getContext('2d');
      if (!c) return null;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      this._paintBlockBackdrop(c, W, withBlur);
      return cv;
    } catch { return null; }
  }

  _paintBlockBackdrop(ctx, W, withBlur = true) {
    const wh = this._waveH();
    if (!(wh > 2)) return;                       // 没有波形就没什么可模糊的
    /* 与 _drawWaveBand 用同一套坐标：带顶 = _lanesTop()，波形本身内缩 2px、高 h-4。
     * （早先这里我写成不存在的 _waveTop()，靠这条注释记住正确来源。） */
    const bandTop = this._lanesTop();
    const top = bandTop + 2, h = wh - 4;
    const path = new Path2D();
    let n = 0;
    const spanStart = this.viewStart - 1, spanEnd = this.viewStart + W / this.pxPerSec + 1;
    for (let li = 0; li < this.lanes.length; li++) {
      const lane = this.lanes[li];
      const yy = this._laneTop(li), lh = this._laneH(li);
      const cues = lane.cues;
      let lo = 0, hi = cues.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const me = cues[mid]._maxEnd != null ? cues[mid]._maxEnd : cues[mid].end;
        if (me >= spanStart) hi = mid; else lo = mid + 1;
      }
      for (let i = lo; i < cues.length && cues[i].start <= spanEnd; i++) {
        const c = cues[i];
        if (c.end < spanStart) continue;
        const x1 = this.t2x(Math.max(c.start, spanStart));
        const x2 = this.t2x(Math.min(c.end, spanEnd));
        if (!(x2 - x1 >= 1)) continue;
        const b = bandOf(c, yy, lh);
        /* 裁剪区**必须和块的圆角边框完全重合**：以前这里用 rect 并把上下各外扩 2px，
         * 结果方块角 + 多出来的 2px 在圆角边框外面露出一圈压暗/模糊遮罩（用户实测：
         * 「边角超出彩色框范围，上方也超出了」）。用与块填充同一套 x1+0.5 / wpx-1 / 圆角。 */
        const bw = x2 - x1;
        const rx = x1 + 0.5, rw = Math.max(1.5, bw - 1), ry = b.y, rh = b.h;
        const radius = this.uwp ? 2 : 3;
        if (typeof path.roundRect === 'function') path.roundRect(rx, ry, rw, rh, radius);
        else path.rect(rx, ry, rw, rh);
        n++;
      }
    }
    if (!n) return;
    ctx.save();
    ctx.clip(path);
    /* ⚠ 必须先**擦掉**块内已经画好的波形，再画模糊版。
     *   canvas 的 `filter` 只作用于"本次绘制"，不会替换已有像素 —— 直接在原波形上再画一遍
     *   等于**叠加**：块内的波形比块外更亮更实（实测接近翻倍），在窄块/高波形处就是用户看到的
     *   「字幕块边缘露出灰色遮罩」。用波形带底色填回裁剪区，再画一次模糊波形，才是真的"模糊背景"。 */
    ctx.fillStyle = this.colors.waveBg;
    ctx.fillRect(0, 0, W, this._cssH());
    /* 支持 filter 才重画波形做模糊；不支持就只压暗（老浏览器上仍能分出层次）。
     * 注意顺序：先设 filter 再画，画完必须复位，否则会影响后面的绘制。 */
    const studio = document.body?.classList?.contains('sf-studio');
    const canBlur = withBlur && typeof ctx.filter === 'string' && !(studio && this._drag);
    if (canBlur) ctx.filter = studio ? 'blur(1.25px)' : 'blur(3px)';
    this._drawWaveLayer(ctx, W, top, h);         // 在裁剪区内重画一遍 → 这块被模糊
    if (canBlur) ctx.filter = 'none';
    ctx.fillStyle = 'rgba(8,8,12,.46)';          // 压暗：让块与波形分出层次
    ctx.fillRect(0, 0, W, this._cssH());
    ctx.restore();
  }

  _drawLanes(ctx, W, t, opts) {
    const o = opts || {};
    this.lanes.forEach((lane, li) => {
      const yy = this._laneTop(li);
      const lh = this._laneH(li);
      if (!o.blocksOnly) {
        // 轨道底**只在没有波形时**才铺不透明底色: 波形与轨道重叠, 用不透明底会把波形盖死,
        // 字幕块就"贴"不到波形上了(块间缝隙也看不到波形)。
        if (!this._waveH()) {
          ctx.fillStyle = this.colors.laneBg;
          ctx.fillRect(0, yy, W, lh);
        }
        ctx.strokeStyle = this.colors.laneBorder;
        ctx.beginPath(); ctx.moveTo(0, yy + lh + 0.5); ctx.lineTo(W, yy + lh + 0.5); ctx.stroke();
      }

      // 波形由 _drawWaveBand 统一画在下面(只画一次), 不再每轨重画。

      const spanStart = this.viewStart - 1, spanEnd = this.viewStart + W / this.pxPerSec + 1;
      const cues = lane.cues;
      let lo = 0, hi = cues.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const me = cues[mid]._maxEnd != null ? cues[mid]._maxEnd : cues[mid].end;
        if (me >= spanStart) hi = mid; else lo = mid + 1;
      }

      const minPx = 2;
      let runStart = null, runEnd = null, runBand = null, runColor = null;
      const flushRun = () => {
        if (o.blocksOnly || o.skipBlocks) { runStart = runEnd = runBand = runColor = null; return; }
        if (runStart === null) return;
        const b = runBand || { y: yy + 4, h: lh - 8 };
        /* 缩到 1~2px 的块并成一段"run"来画。旧实现用轨道中性色 + 0.24 透明度，
           缩到全片时整条轨道只剩一层灰雾；这里按**该段块的说话人颜色**分段填充，
           并把颜色留得更足 —— 块只剩一条线时也能看出是谁/有字幕。 */
        const base = runColor || lane.color;
        ctx.fillStyle = withAlpha(mutedHex(base, 0.42), 0.52, withAlpha(base, 0.52, base));
        this._roundRect(ctx, runStart, b.y, Math.max(1.5, runEnd - runStart), b.h, this.uwp ? 2 : 3);
        ctx.fill();
        runStart = runEnd = runBand = runColor = null;
      };

      if (o.skipBlocks) {
        if (lane.label) {
          ctx.save();
          ctx.globalAlpha = 0.5;
          ctx.font = '10px "Microsoft YaHei", sans-serif';
          ctx.textAlign = 'left';
          ctx.fillStyle = C.chipText;
          ctx.fillText(lane.label, 12, yy + lh - 7);
          ctx.restore();
        }
        return;
      }

      ctx.font = '10px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'left';
      for (let i = lo; i < cues.length && cues[i].start <= spanEnd; i++) {
        const c = cues[i];
        if (c.end < spanStart) continue;
        const x1 = this.t2x(Math.max(c.start, spanStart));
        const x2 = this.t2x(Math.min(c.end, spanEnd));
        const wpx = x2 - x1;
        const band = bandOf(c, yy, lh);
        if (wpx < minPx) {
          const color = c.color || lane.color;
          if (runStart === null) { runStart = x1; runEnd = x2; runBand = band; runColor = color; }
          else if (color !== runColor || band.y !== runBand.y || band.h !== runBand.h || x1 - runEnd > 0.75) {
            flushRun();
            runStart = x1; runEnd = x2; runBand = band; runColor = color;
          } else runEnd = Math.max(runEnd, x2);
          continue;
        }
        flushRun();

        /* 入场：按可见顺序从左到右逐个淡入（只改透明度，不做位移）。只包住块自身。 */
        const rank = i - lo;
        if (o.collect) o.collect.push({ x: x1, y: band.y, w: Math.max(1.5, wpx), h: band.h, rank });
        const enterP = o.forceFull ? 1 : this._blockEnterProgress(rank);
        if (enterP <= 0) continue;              // 还没轮到的块完全不画（省掉填充/描边/排版）
        const entering = enterP < 1;
        if (entering) {
          ctx.save();
          ctx.globalAlpha *= enterP;
        }
        // 单语孤行: **有内容的那半画成实心块**(干净的整块边界), **缺的那半画虚线空槽**。
        //   · 只有该行真的没有另一种语言才画空槽(中英都在、只是起止不同则不画, 免得两半互相叠出噪声);
        //   · 空槽用坏行红(单语行必然记坏行) → "红虚线 = 缺另一半" 一眼可读, 且不再糊住实心块。
        const lacks = c.half ? (c.half === 'top' ? !(c.row && c.row.en) : !(c.row && c.row.zh)) : false;
        if (lacks) this._drawEmptyHalf(ctx, x1, otherBandOf(c, yy, lh), wpx, !!c.bad);

        // 说话人颜色优先(半透明底), 否则用轨道色
        const base = c.color || lane.color;
        const isSel = this.selected && c.row === this.selected;
        // 下面是「播放头所在块高亮」功能预留的变量, 目前绘制逻辑还没用上。
        // (它会触发 no-unused-vars 警告, 属预期。)
        // textOnTranslucent() 现在没有生产调用点，仅由 timeline-text-test 覆盖；
        // 保留它作为历史行为参照，不要顺手删。
        const isPlay = c.start <= t && t < c.end;
        /* 背景用降饱和的混灰角色色；边框/文字仍保留原角色色。
         * 用户反馈原 12% 角色色底色太艳，时间轴上整排色块抢字幕内容；
         * 混灰后提高一点透明度，保证在深色波形上仍看得出块的范围。 */
        const alpha = this.mode === 'overlay' ? 0.86 : 0.24;
        const bgBase = this.mode === 'overlay' ? base : mutedHex(base, 0.62);
        const blockRadius = this.uwp ? 2 : (this.mode === 'overlay' ? 4 : 3);
        ctx.fillStyle = withAlpha(bgBase, alpha, withAlpha(base, 0.12, base));
        this._roundRect(ctx, x1 + 0.5, band.y, Math.max(1.5, wpx - 1), band.h, blockRadius);
        ctx.fill();
        ctx.strokeStyle = withAlpha(base, 1, base); // 边框 100% 不透明
        /* 边框加粗到 2px（原 1px）——用户要求"字幕块边框加粗"。
         * 1px 在高分屏 + 波形底上偏虚，2px 才能把块的边界立住。
         * 描边要往内收 1px（0.5 → 1），否则 2px 线会有一半画在块外、把相邻块连起来。 */
        ctx.lineWidth = 2;
        this._roundRect(ctx, x1 + 1, band.y + 1, Math.max(1.5, wpx - 2), Math.max(1, band.h - 2), blockRadius);
        ctx.stroke();
        if (this.uwp && this._hoverCue === c && !isSel) {
          ctx.save();
          ctx.strokeStyle = this.accent || C.accent;
          ctx.lineWidth = 1;
          ctx.shadowBlur = 0;
          this._roundRect(ctx, x1 + 0.5, band.y + 0.5, Math.max(1.5, wpx - 1), Math.max(1, band.h - 1), blockRadius);
          ctx.stroke();
          ctx.restore();
        }
        if (isSel) {
          ctx.save();
          /* UWP：1px accent 选中框、无光晕；其它主题保留 2.5px + 7px 光晕。 */
          if (!this.uwp) {
            ctx.shadowColor = withAlpha(this.accent || C.accent, 0.5, 'rgba(255,122,69,.5)');
            ctx.shadowBlur = 7;
          } else ctx.shadowBlur = 0;
          ctx.strokeStyle = this.accent || C.accent;   // 选中环跟主题色(原为白色)
          ctx.lineWidth = this.uwp ? 1 : 2.5;          // UWP 1px；其它主题比块边框再粗一档
          this._roundRect(ctx, x1 + 1, band.y + 1, Math.max(1.5, wpx - 2), Math.max(1, band.h - 2), this.uwp ? 2 : 4);
          ctx.stroke();
          ctx.restore();
          /* 选中块左右边缘的菱形拖拽点：点住拖动 = 改块起止（命中区见 EDGE_TOL）。 */
          this._drawBlockHandles(ctx, x1, x2, band, wpx);
        }
        // 块内: 中文行(角色色/加粗/100% 不透明) + 分隔线 + 英文逐词轴(可拖动标记)
        if (this.mode === 'overlay') {
          if (wpx > 26 && (c.text || c.text2)) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(x1 + 6, band.y, Math.max(1, wpx - 12), band.h);
            ctx.clip();
            ctx.font = '12px "Microsoft YaHei", sans-serif';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = readableTextOn(base);
            ctx.fillText(String(c.text || c.text2).replace(/\s+/g, ' ').slice(0, 80), x1 + 8, band.y + band.h / 2);
            ctx.restore();
          }
          if (this._snapLineT != null) {
            const sx = Math.round(this.t2x(this._snapLineT)) + 0.5;
            ctx.save();
            ctx.strokeStyle = this.accent || C.accent;
            ctx.setLineDash([3, 3]);
            ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, this._cssH()); ctx.stroke();
            ctx.restore();
          }
        } else if (wpx > 46 && (c.text || c.text2)) this._drawBlockText(ctx, c, band, x1, x2, wpx, base);
        // 坏行(重叠/缺词/方括号…)警告: 红色虚线描边 + 右上角 ⚠ —— 英文行(下半区)重叠也能看到。
        // 单语行的"坏"已经画在**缺的那半**上了, 这里不再把红虚线糊到实心块上(否则看不出块是实心的)。
        if (c.bad && !lacks) this._drawBadMark(ctx, x1, band, wpx);
        // Task failure stays visible even when the context-menu target is still selected.
        if (c.realignFailed) this._drawRealignFailure(ctx, x1, band, wpx);
        if (entering) ctx.restore();
      }
      flushRun();

      // 轨道标签: 无背景无边框、半透明, 固定在轨道左下角(文字下方), 不挡字幕块内容
      const label = lane.label || '';
      if (label && !o.blocksOnly) {
        ctx.save();
        ctx.globalAlpha = 0.5;
        ctx.font = '10px "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = C.chipText;
        ctx.fillText(label, 12, yy + lh - 7);
        ctx.restore();
      }
    });
  }

  _drawPlayhead(ctx, H, t) {
    const x = Math.round(this.t2x(t)) + 0.5;
    if (x < -2 || x > this._cssW() + 2) return;
    const acc = this.accent || C.playhead;
    ctx.save();
    /* 入场动画期间不画播放头光晕：shadowBlur 在整条画布高度的线上很贵，
     * 逐块浮现时每帧一次会明显掉帧；结构线本身仍画，不影响定位。 */
    if (!this.uwp && !this._blockEnterArmed) {
      ctx.shadowColor = withAlpha(acc, 0.55, 'rgba(255,122,69,.55)');   // 游标光晕: 一眼找到当前时间
      ctx.shadowBlur = 8;
    }
    ctx.strokeStyle = acc;
    ctx.lineWidth = this.uwp ? 2 : 1.5;   // UWP：2px 细线、无光晕
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = acc;
    this._roundRect(ctx, x - (this.uwp ? 2 : 5), 0, this.uwp ? 4 : 10, 9, this.uwp ? 1 : 2.5);
    ctx.fill();
    ctx.beginPath();
    const tip = this.uwp ? 3 : 4;
    ctx.moveTo(x - tip, 8); ctx.lineTo(x + tip, 8); ctx.lineTo(x, this.uwp ? 11 : 13);
    ctx.closePath(); ctx.fill();
  }

  /** 选中块左右边缘的菱形手柄（白色小菱形 + 深色描边），提示"可拖边改时长"。
   *  每侧画**上下两个**（分别落在中文半区、英文半区的垂直中心）；块太矮时退回中间一个。 */
  _drawBlockHandles(ctx, x1, x2, band, wpx) {
    if (wpx < 18) return;
    const s = this.uwp ? 3.5 : 4;
    const ys = band.h >= 26
      ? [band.y + band.h * 0.25, band.y + band.h * 0.75]
      : [band.y + band.h / 2];
    ctx.save();
    for (const x of [x1 + 1.5, x2 - 1.5]) {
      for (const cy of ys) {
        ctx.beginPath();
        ctx.moveTo(x, cy - s);
        ctx.lineTo(x + s, cy);
        ctx.lineTo(x, cy + s);
        ctx.lineTo(x - s, cy);
        ctx.closePath();
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = 'rgba(0,0,0,.55)';
        ctx.lineWidth = 1;
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /** 单语孤行"缺的另一半": 虚线空槽。bad=true 时用坏行红 + ⚠(缺另一半就是这条行被判坏的原因),
   *  bad=false 时用中性灰(只是示意该半区没内容)。 */
  _drawEmptyHalf(ctx, x1, band, wpx, bad) {
    if (wpx < 12) return;
    const bx = x1 + 0.5, by = band.y, bw = Math.max(1.5, wpx - 1), bh = band.h;
    ctx.save();
    ctx.strokeStyle = bad ? '#ff5c5c' : 'rgba(255,255,255,0.16)';
    ctx.lineWidth = bad ? 1.5 : 1;
    ctx.setLineDash(bad ? DASH_BAD : DASH_EMPTY);
    this._roundRect(ctx, bx, by, bw, bh, 3);
    ctx.stroke();
    ctx.setLineDash([]);
    if (bad) this._drawWarnChip(ctx, bx, by, bw, wpx);
    ctx.restore();
  }

  /** 坏行右上角的 ⚠ 角标 */
  _drawWarnChip(ctx, bx, by, bw, wpx) {
    if (wpx < 16) return;
    const sx = bx + bw - 13, sy = by + 3;
    ctx.fillStyle = '#ff5c5c';
    ctx.beginPath();
    ctx.moveTo(sx + 6, sy);
    ctx.lineTo(sx + 12, sy + 11);
    ctx.lineTo(sx, sy + 11);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#1a1a21';
    ctx.font = '700 9px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('!', sx + 6, sy + 9);
  }

  /** Solid acknowledgement ring for a failed timeline realignment task. */
  _drawRealignFailure(ctx, x1, band, wpx) {
    ctx.save();
    ctx.strokeStyle = cssVar('--danger', '#ff5c5c');
    ctx.lineWidth = 2;
    ctx.shadowBlur = 0;
    ctx.setLineDash([]);
    this._roundRect(ctx, x1 + 1, band.y + 1, Math.max(1.5, wpx - 2), Math.max(1, band.h - 2), this.uwp ? 2 : 3);
    ctx.stroke();
    ctx.restore();
  }

  /** 坏行(重叠/缺词/方括号…)警告: 红色虚线描边 + 右上角 ⚠ 角标。
   *  叠在深色轨底上足够醒目, 让英文行(下半区)的重叠也能在时间轴下半部分看到。 */
  _drawBadMark(ctx, x1, band, wpx) {
    const bx = x1 + 0.5, by = band.y, bw = Math.max(1.5, wpx - 1), bh = band.h;
    ctx.save();
    ctx.strokeStyle = '#ff5c5c';
    ctx.lineWidth = 1.5;
    ctx.setLineDash(DASH_BAD);        // 稀疏长虚线（原 [4,3] 太密，见常量处注释）
    this._roundRect(ctx, bx, by, bw, bh, 3);
    ctx.stroke();
    ctx.setLineDash([]);
    this._drawWarnChip(ctx, bx, by, bw, wpx);
    ctx.restore();
  }
}
