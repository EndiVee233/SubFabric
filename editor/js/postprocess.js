import { orderOverlappingBilingualCues } from './karaoke.js';
import { injectOverlaysIntoAss, stripOverlayEvents } from './screen-overlay.js';

/**
 * ASS 字幕后处理特效管线（纯文本变换，零侵入编辑层）
 *
 * ── 设计要点（全部是实测出来的，改之前先看这几条）────────────────────
 *  1. **只内联标签，不叠加同时显示的事件。** 重叠组保持单事件，独立 k 行可按时间切片。
 *     叠加事件（底层发光事件 + 原文抬 Layer+1）会被 libass 的碰撞避让重排 ——
 *     collision 是「按 Layer 分组」的，原文抬层后脱离原碰撞组、不再被避让，
 *     于是回落到自然位置与另一条字幕叠压。实测：两行字幕互相穿插。
 *
 *  2. **绝不动 `\bord`。**
 *     libass 算行布局时把描边算进包围盒，改 `\bord` 会让**整行**（含没发光的字）
 *     一起位移。实测 `\bord3 → \bord6`：活动词之外的 "Randomly," 区域也有 3378 px
 *     差异、整行填充上移 3px。所以光晕大小只能靠 `\blur` 调，不能靠加粗描边。
 *
 *  3. 发光只走 `\3c/\3a`（描边通道）与 `\4c/\4a`（阴影通道）+ `\blur`。
 *     `\blur` 只糊描边/阴影，字形填充保持清晰。
 *     实测这三条路都「差异只覆盖活动词」，零偏位。
 *
 *  4. 收尾一律用**无参复位** `\3c\3a\4c\4a\blur` —— libass 会恢复样式里的值，
 *     所以不必解析 [V4+ Styles]。实测无参复位与显式写回样式值的结果逐像素一致。
 *
 *  5. `\xshad0\yshad0` 时 libass 不画阴影（拿不到零偏移阴影），要居中光晕得写
 *     极小偏移 `\xshad0.1\yshad0.1`。样式自带 Shadow 时不改偏移也够用。
 *
 * 自动避让时禁用变换。仅显式定位的重叠组可用变换切换微光。
 *  6. **任何 `\t()` 都会让事件彻底退出 libass 的碰撞避让。**
 *     libass 源码 `ass_parse.c` 的 `complex_tag("t")` 分支里无条件写着：
 *         state->detect_collisions = 0;      // ass_parse.c:694
 *     而 `ass_render.c` 的 fix_collisions() 两处都有
 *         if (!imgs[i].detect_collisions || ...) continue;   // :3216 / :3255
 *     —— 该事件既不算「阻挡物」也不算「待避让物」，等于从避让里消失。
 *
 *     这是 libass 对齐 VSFilter 的**刻意设计**：变换动画的尺寸随时间变化，
 *     给不出稳定包围盒，索性不参与避让。
 *
 *     实测（ffmpeg + libass 渲染、逐行扫像素带，1280×720，中英双行同 MarginV）：
 *       - 无特效                  → 3 条文字带  ✓
 *       - 纯微光 `\blur`           → 3 条文字带  ✓
 *       - **静态** `\fscx\fscy`    → 3 条文字带  ✓
 *       - 带动画 `\t()`           → 2 条文字带  ✗ 中文行与英文行叠压
 *       - `\t(0,240,\fscx100\fscy100)`（空转、零视觉变化）→ 2 条  ✗
 *       - `\t(0,240,\1a&H00&)`（纯 alpha、不碰几何）        → 2 条  ✗
 *     结论：**触发条件是 `\t` 这个标签本身，与它内部动画什么属性无关。**
 *     所以「先小后大」这类真·动画生长，在多行字幕上是做不到的。
 *
 *  7. 好消息：`\fad` / `\fade` / `\k` **不**设 detect_collisions=0
 *     （不在 ass_parse.c 那 6 处赋值里），是碰撞安全的。实测 `\fad(300,0)`
 *     与 `\k100` 都保持 3 条文字带。
 *     所以「柔和淡入」用 `\fade` 实现 —— 效果与原 `\t` 版一致，且不破坏避让。
 *
 *  8. **时长必须钳到事件自身长度内**（ratio 参数）。否则一个 80ms 的短行配 300ms
 *     的淡入，动画会在字幕早就消失后才结束 —— 视觉上就是「没淡进来就没了」。
 *     所以按 `min(配置时长, 事件时长 × ratio%)` 取值。
 *
 *  9. 于是「词生长」改成**静态放大**：给活动词加静态 `\fscx\fscy`，
 *     逐词事件切换时高亮词自然「跳」过去，观感接近逐词强调，且完全碰撞安全。
 *     放大倍数不宜过大（默认 130%）：`\fscx/\fscy` 会改变该词占宽，
 *     放大太多可能让整行重新折行。
 *
 * 10. `\fade` 是**事件级**标签（libass 里落在 `state->fade`，与 span 无关），
 *     所以「柔和淡入」只能整行生效，无法只淡入某个词 —— 生效范围因此只有
 *     中文 / 英文 / 全部三档。要只淡入活动词就得用 `\t`，而那是要点 6 的禁区。
 *
 * ── 作用范围与分语言参数 ────────────────────────────────────────────
 *  target: 'zh' 只给中文字幕行 / 'en' 只给英文字幕行 /
 *          'all' 中英各用自己的参数 / 'active_word' 只给逐词高亮词（仅微光/生长）。
 *  微光（glow）中英文各自的颜色、通道、半径、强度完全独立（glow.zh / glow.en）。
 *  词生长（grow）与柔和淡入（fadein）只用几何/时间参数、没有颜色分歧，
 *  因此共用**单个参数块** + 一个 target 选择器，避免 UI 爆炸。
 *  「哪一行是中文/英文」靠 [V4+ Styles] 的样式名推断；调用方若能拿到更准的
 *  结果（编辑器里的 resolveAssStyleTargets 会结合逐词分析），可通过第三个参数传入。
 */

export const DEFAULT_POSTPROCESS_CONFIG = {
  enabled: false,             // 总开关
  compactOverlap: false,      // true: 同时出现 ≥3 句重叠时统一按 80% 缩小字号（字体方案开关，默认关）
  wordColorFollowRole: false, // true: 英文逐词高亮色/卡拉OK已唱色跟随中文字幕角色色（字体方案开关，默认关）
  glow: {
    enabled: true,            // 微光分开关
    target: 'active_word',    // 生效范围: 'zh' | 'en' | 'all' | 'active_word'
    followRole: false,        // true: 微光颜色跟随该句中文字幕的角色色
    zh: {                // 中文字幕行的微光参数
      enabled: true,
      channel: 'shadow',      // 'shadow'(保留黑描边) | 'outline'(顶替描边) | 'both'(最强)
      color: '#00ff88',       // 微光颜色 (Hex RGB)
      radius: 4.0,            // 光晕半径 → \blur (0.5 ~ 20)
      intensity: 100// 发光强度 → 发光色不透明度 0~100 (%)
    },
    en: {                     // 英文字幕行的微光参数
      enabled: true,
      channel: 'shadow',
      color: '#00ff88',
      radius: 4.0,
      intensity: 100
    }
  },
  grow: {                     // 词生长：把逐词高亮的活动词放大一圈（静态，碰撞安全）
    enabled: false,
    scale: 130                // 放大到原字号的百分之多少 (100~250)
  },
  fadein: {                   // 柔和淡入：整行从较淡渐显到完全清晰（用 \fade，碰撞安全）
    enabled: false,
    target: 'zh',             // 整行效果，仅三档: 'zh' | 'en' | 'all'
    from: 55,                 // 起始不透明度 (%)，100 = 等于不淡入
    duration: 300,            // 淡入时长 (ms)
    ratio: 70                 // 时长上限 = 事件自身时长 × 此比例 (%)
  }
};

const STORAGE_KEY = 'subfabric_postprocess_config';

const GLOW_CHANNELS = ['shadow', 'outline', 'both'];
const GLOW_TARGETS = ['zh', 'en', 'all', 'active_word'];
const FADE_TARGETS = ['zh', 'en', 'all'];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);

/** 归一化单个语言参数块 */
function normBlock(src, fallback) {
  const s = src || {};
  const fb = fallback || {};
  const pick = (k) => (s[k] !== undefined ? s[k] : fb[k]);
  const radiusRaw = num(pick('radius'), NaN);
  const legacyBlur = num(s.blur !== undefined ? s.blur : fb.blur, NaN);   // 旧字段 blur（可能在块内，也可能在扁平的 glow 上）
  return {
    enabled: s.enabled !== undefined ? s.enabled !== false : (fb.enabled !== false),
    channel: GLOW_CHANNELS.includes(pick('channel')) ? pick('channel') : 'shadow',
    color: (typeof pick('color') === 'string' && /^#?[0-9a-fA-F]{6}$/.test(String(pick('color')).trim()))
      ? (String(pick('color')).trim().startsWith('#') ? String(pick('color')).trim() : '#' + String(pick('color')).trim())
      : '#00ff88',
    radius: clamp(isFinite(radiusRaw) ? radiusRaw : (isFinite(legacyBlur) ? legacyBlur : 4.0), 0.1, 40),
    intensity: clamp(num(pick('intensity'), 100), 0, 100)
  };
}

const normTarget = (v, fallback) => (GLOW_TARGETS.includes(v) ? v : fallback);

/**
 * 归一化词生长参数块。
 * 旧存档语义是「起始缩放」（恒 <100，配 `\t` 长到 100%）；新语义是「放大倍数」
 * （恒 ≥100）。见到 <100 的旧值一律换成新默认，免得老用户升级后得到「反而变小」。
 */
function normGrow(src, fallback) {
  const s = src || {};
  const fb = fallback || {};
  const raw = num(s.scale !== undefined ? s.scale : fb.scale, fb.scale);
  const scale = raw < 100 ? fb.scale : clamp(Math.round(raw), 100, 250);
  return {
    enabled: s.enabled === true,
    scale
  };
}

/** 归一化柔和淡入参数块 */
function normFadeIn(src, fallback) {
  const s = src || {};
  const fb = fallback || {};
  const pick = (k) => (s[k] !== undefined ? s[k] : fb[k]);
  const t = pick('target');
  return {
    enabled: s.enabled === true,
    // \fade 是事件级标签，无法只作用于某个词 → active_word 落回整行（默认中文轨）
    target: FADE_TARGETS.includes(t) ? t : 'zh',
    from: clamp(Math.round(num(pick('from'), fb.from)), 0, 100),
    duration: clamp(Math.round(num(pick('duration'), fb.duration)), 20, 3000),
    ratio: clamp(Math.round(num(pick('ratio'), fb.ratio)), 5, 100)
  };
}

/**
 * 深拷贝 / 归一化配置对象。
 * 兼容两代旧存档：① 只有 `blur` 没有 `radius`/`intensity`；② 扁平结构
 * （channel/color/radius/intensity 直接挂在 glow 上，没有 zh/en 分组）。
 * grow / fadein 是后加的，老存档里根本没有这两个键 → 走默认值且默认关闭，
 * 所以老用户升级后画面不会突然多出特效。
 */
export function cloneConfig(cfg) {
  if (!cfg) return JSON.parse(JSON.stringify(DEFAULT_POSTPROCESS_CONFIG));
  const g = cfg.glow || {};
  const flat = {
    enabled: g.enabled,
    channel: g.channel,
    color: g.color,
    radius: g.radius,
    intensity: g.intensity,
    blur: g.blur
  };
  const hasFlat = !g.zh && !g.en
    && (g.color !== undefined || g.radius !== undefined || g.blur !== undefined || g.channel !== undefined);
  const zh = normBlock(g.zh, hasFlat ? flat : DEFAULT_POSTPROCESS_CONFIG.glow.zh);
  const en = normBlock(g.en, hasFlat ? flat : DEFAULT_POSTPROCESS_CONFIG.glow.en);
  return {
    enabled: !!cfg.enabled,
    compactOverlap: cfg.compactOverlap === true,
    wordColorFollowRole: cfg.wordColorFollowRole === true,
    glow: {
      enabled: g.enabled !== false,
      target: GLOW_TARGETS.includes(g.target) ? g.target : (g.target === 'all' ? 'all' : 'active_word'),
      followRole: g.followRole === true,
      zh,
      en
    },
    grow: normGrow(cfg.grow, DEFAULT_POSTPROCESS_CONFIG.grow),
    fadein: normFadeIn(cfg.fadein, DEFAULT_POSTPROCESS_CONFIG.fadein)
  };
}

/** 项目与本机方案库共用同一种无路径、无外部引用的特效快照。 */
export function normalizeEffectScheme(raw) {
  if (!raw?.config || typeof raw.config !== 'object' || Array.isArray(raw.config)) return null;
  const id = typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(raw.id) ? raw.id : '';
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
  const snapshot = { id, name, config: cloneConfig(raw.config) };
  if (typeof raw.revision === 'string' && raw.revision.length <= 64) snapshot.revision = raw.revision;
  if (Number.isFinite(raw.overlayFontScale)) snapshot.overlayFontScale = clamp(raw.overlayFontScale, 0.6, 1.8);
  return snapshot;
}

/** 从本地存储读取后处理配置 */
export function loadPostProcessConfig() {
  if (typeof localStorage === 'undefined') return cloneConfig(DEFAULT_POSTPROCESS_CONFIG);
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return cloneConfig(DEFAULT_POSTPROCESS_CONFIG);
    return cloneConfig(JSON.parse(raw));
  } catch {
    return cloneConfig(DEFAULT_POSTPROCESS_CONFIG);
  }
}

/** 保存后处理配置到本地存储 */
export function savePostProcessConfig(cfg) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* 忽略存储满或被禁用的异常 */
  }
}

/** Hex RGB ('#RRGGBB' / 'RRGGBB') 转 ASS BGR ('BBGGRR') */
export function hexToAssBgr(hex) {
  const clean = String(hex || '').replace(/^#/, '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '88FF00'; // 缺省微光浅绿
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return (b + g + r).toUpperCase();
}

/** ASS BGR ('BBGGRR' / '&HBBGGRR&') 转 Hex RGB ('#RRGGBB') */
export function assBgrToHex(bgr) {
  const clean = String(bgr || '').replace(/^&*[Hh]*/, '').replace(/&+$/, '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '#00ff88';
  const b = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const r = clean.slice(4, 6);
  return ('#' + r + g + b).toLowerCase();
}

/** 发光强度(%) / 起始不透明度(%) → ASS alpha（00 不透明… FF 全透明） */
export function intensityToAssAlpha(intensity) {
  const a = Math.round((100 - clamp(num(intensity, 100), 0, 100)) / 100 * 255);
  return a.toString(16).toUpperCase().padStart(2, '0');
}

/** 同一映射的十进制形式 —— `\fade` 的 alpha 参数要写十进制整数 */
export function opacityToAlphaValue(pct) {
  return Math.round((100 - clamp(num(pct, 100), 0, 100)) / 100 * 255);
}

/**
 * ASS 时间码 ('H:MM:SS.cc' / 'H:MM:SS:cc'，也兼容无小时位) → 毫秒。
 * 解析失败返回 null（调用方据此放弃钳制，而不是当成 0 把动画压没）。
 */
export function assTimeToMs(t) {
  const m = /^\s*(\d+):(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\s*$/.exec(String(t == null ? '' : t));
  if (!m) return null;
  const fracRaw = m[4] == null ? '' : m[4];
  const frac = fracRaw === '' ? 0
    : fracRaw.length <= 2 ? Number(fracRaw.padEnd(2, '0')) / 100
      : Number(fracRaw) / Math.pow(10, fracRaw.length);
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + frac * 1000;
}

/**
 * 动画时长钳制：取 min(配置时长, 事件时长 × ratio%)，下限 1ms。
 * @param {number} cfgMs - 配置里写的时长
 * @param {number|null} evMs - 事件自身时长（毫秒），null/非法时只用配置值
 * @param {number} ratioPct - 允许吃掉事件时长的百分比
 */
export function resolveAnimDuration(cfgMs, evMs, ratioPct) {
  let d = clamp(Math.round(num(cfgMs, 250)), 1, 5000);
  const ev = num(evMs, NaN);
  if (isFinite(ev) && ev > 0) {
    d = Math.min(d, Math.max(1, Math.round(ev * clamp(num(ratioPct, 80), 5, 100) / 100)));
  }
  return Math.max(1, d);
}

/**
 * 从 ASS 文本的 [V4+ Styles] 推断「哪条样式是中文、哪条是英文」。
 * 规则与编辑器的 resolveAssStyleTargets 保持一致（只是拿不到逐词分析里的
 * wordStyle，所以少一条线索）。识别不出就返回 null，调用方据此走兜底。
 * @returns {{zh:string, en:string}|null}
 */
export function resolveStyleTargets(assText) {
  if (typeof assText !== 'string') return null;
  const names = [];
  let inStyles = false;
  for (const line of assText.split(/\r\n|\n/)) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) { inStyles = sec[1].trim().toLowerCase() === 'v4+ styles' || sec[1].trim().toLowerCase() === 'v4 styles' || sec[1].trim().toLowerCase() === 'styles'; continue; }
    if (!inStyles) continue;
    const m = /^\s*Style\s*:\s*([^,]+),/.exec(line);
    if (m) names.push(m[1].trim());
  }
  const uniq = names.filter((n, i, all) => all.findIndex(x => x.toLowerCase() === n.toLowerCase()) === i);
  if (uniq.length < 2) return null;
  let en = uniq.find(n => /^(default|english|en|eng|英文)$/i.test(n))
    || uniq.find(n => /english|英文|(^|[-_])en([-_]|$)/i.test(n)) || '';
  let zh = uniq.find(n => n.toLowerCase() !== String(en).toLowerCase()
    && /chinese|中文|mandarin|(^|[-_])zh([-_]|$)|^(cn|chi)$/i.test(n)) || '';
  if (!en && zh) en = uniq.find(n => n.toLowerCase() !== zh.toLowerCase()) || '';
  if (!zh && en) zh = uniq.find(n => n.toLowerCase() !== en.toLowerCase()) || '';
  if (!en || !zh || en.toLowerCase() === zh.toLowerCase()) return null;
  return { zh, en };
}

/**
 * 逐词高亮 span：`{\c&H......&}word{\c}`（karaoke.js 的固定产物，也兼容 \1c）。
 * 开/闭标签的**内部命令原样捕获**，这样注入特效时能保住活动词原本的高亮色 ——
 * 直接整段替换会把 `\c&H00FF00&` 一起吃掉，活动词就变回样式白字了。
 */
const HL_SPAN_SRC = '\\{((?:\\\\[1]?c&H[0-9A-Fa-f]{6}&)+)\\}([^{}]+?)\\{(?:\\\\[1]?c)+\\}';
const HL_SPAN_TEST = new RegExp(HL_SPAN_SRC);
const HL_SPAN_ALL = new RegExp(HL_SPAN_SRC, 'g');

/** 行首覆盖标签块（{\...}{\...}…），用于「整行特效」时把标签插在它后面 */
const LEADING_TAGS_RE = /^(?:\s*\{[^}]*\})+/;

/** 中文字幕行行首最末一层有效 \c / \1c 就是角色色（Spoke 红、Wemmbu 紫…），跳过 \t(...) 动画参数。 */
function leadingRoleColor(text) {
  const lead = LEADING_TAGS_RE.exec(text);
  if (!lead) return null;
  let last = null;
  for (const block of lead[0].matchAll(/\{[^}]*\}/g)) {
    for (const token of block[0].matchAll(/\([^)]*\)|\\1?c&H([0-9A-Fa-f]{1,8})&?(?=\\|\s|\})/gi)) {
      if (token[0].startsWith('\\') && token[1]) last = token[1];
    }
  }
  return last ? assBgrToHex(last.padStart(6, '0').slice(-6)) : null;
}

/** 中文字幕行行首覆盖标签之后的 [角色名]；这是身份，不是 Name 栏（Name 是说话人/演员）。 */
function roleLabelOf(text) {
  const lead = LEADING_TAGS_RE.exec(text);
  const rest = String(text || '').slice(lead ? lead[0].length : 0);
  const m = /^\s*\[([^\]\n]{1,64})\]/.exec(rest);
  return m ? m[1].trim() : '';
}

/**
 * 预扫 [Events]：从中文行提取「角色名 → 角色色」和时间跨度。
 * 英文逐词行自身只有活动词高亮色，不能拿来当角色色；因此按 Name 或时间回查中文行。
 */
function collectRoleInfo(assText, targets) {
  if (!targets) return null;
  const byRole = new Map();
  const entries = [];
  let inEvents = false, formatCols = null;
  const zhName = String(targets.zh).toLowerCase();
  for (const line of assText.split(/\r\n|\n/)) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) { inEvents = sec[1].trim().toLowerCase() === 'events'; formatCols = null; continue; }
    if (!inEvents) continue;
    const fmt = /^\s*Format\s*:\s*(.+)$/i.exec(line);
    if (fmt) { formatCols = fmt[1].split(',').map(s => s.trim().toLowerCase()); continue; }
    const dm = /^\s*Dialogue\s*:\s*(.*)$/i.exec(line);
    if (!dm || !formatCols) continue;
    const parts = [];
    let rest = dm[1];
    for (let k = 0; k < formatCols.length - 1; k++) {
      const idx = rest.indexOf(',');
      if (idx === -1) break;
      parts.push(rest.slice(0, idx).trim());
      rest = rest.slice(idx + 1);
    }
    parts.push(rest);
    const styleIdx = formatCols.indexOf('style');
    const textIdx = formatCols.indexOf('text');
    const style = styleIdx === -1 ? '' : parts[styleIdx];
    if (String(style).toLowerCase() !== zhName) continue;
    const text = parts[textIdx === -1 ? parts.length - 1 : textIdx] || '';
    const color = leadingRoleColor(text);
    const role = roleLabelOf(text);
    if (color && role) byRole.set(role.toLowerCase(), color);
    const startIdx = formatCols.indexOf('start'), endIdx = formatCols.indexOf('end');
    const start = startIdx === -1 ? null : assTimeToMs(parts[startIdx]);
    const end = endIdx === -1 ? null : assTimeToMs(parts[endIdx]);
    if (start != null && end != null) entries.push({ start, end, color, role });
  }
  const spans = entries.filter(e => e.color).map(e => ({ start: e.start, end: e.end, color: e.color, role: e.role }))
    .concat(entries.filter(e => !e.color && e.role && byRole.has(e.role.toLowerCase()))
      .map(e => ({ start: e.start, end: e.end, color: byRole.get(e.role.toLowerCase()), role: e.role })));
  if (!byRole.size && !spans.length) return null;
  const byCue = new Map();
  for (const span of spans) {
    const key = span.start + '/' + span.end;
    if (!byCue.has(key)) byCue.set(key, []);
    byCue.get(key).push(span);
  }
  return {
    // k 行有完整的句范围。优先同跨度的中文行，只有撞时才用 Name 区分。
    kColor(start, end, name, pairedColor) {
      const matches = byCue.get(start + '/' + end);
      if (matches) {
        const key = String(name || '').trim().replace(/^\[|\]$/g, '').trim().toLowerCase();
        return (key && matches.find(s => s.role.toLowerCase() === key)?.color) || pairedColor || matches[0].color;
      }
      return pairedColor || this.colorFor(start, '');
    },
    colorFor(start, role) {
      const key = String(role || '').trim().toLowerCase();
      if (key && byRole.has(key)) return byRole.get(key);
      if (start != null) {
        const hit = spans.find(s => start >= s.start && start < s.end);
        if (hit) return hit.color;
      }
      return null;
    }
  };
}

/** 拼装发光起始标签的命令串 */
function glowOpenCommands(channel, bgr, alpha, radius) {
  const outline = `\\3c&H${bgr}&\\3a&H${alpha}&`;
  const shadow = `\\4c&H${bgr}&\\4a&H${alpha}&`;
  let cmd = '';
  if (channel === 'outline' || channel === 'both') cmd += outline;
  if (channel === 'shadow' || channel === 'both') cmd += shadow;
  return cmd + `\\blur${radius}`;
}

/** 拼装发光收尾（无参复位，libass 会恢复样式值） */
function glowResetCommands(channel) {
  let cmd = '';
  if (channel === 'outline' || channel === 'both') cmd += '\\3c\\3a';
  if (channel === 'shadow' || channel === 'both') cmd += '\\4c\\4a';
  return cmd + '\\blur';
}

/** 由参数块构造 { openCmd, closeCmd } */
function buildGlowTags(block) {
  const bgr = hexToAssBgr(block.color);
  const alpha = intensityToAssAlpha(block.intensity);
  const radius = clamp(num(block.radius, 4.0), 0.1, 40).toFixed(1);
  return {
    openCmd: glowOpenCommands(block.channel, bgr, alpha, radius),
    closeCmd: glowResetCommands(block.channel)
  };
}

/**
 * 构造词生长标签 —— **静态** `\fscx\fscy`，绝不用 `\t()`（见文件头要点 6）。
 * @returns {{openCmd:string, closeCmd:string}|null} 100%（不放大）时返回 null
 */
function buildGrowTags(block) {
  const scale = clamp(Math.round(num(block.scale, 130)), 100, 250);
  if (scale === 100) return null;
  return { openCmd: `\\fscx${scale}\\fscy${scale}`, closeCmd: '\\fscx\\fscy' };
}

/**
 * 柔和淡入：用 `\fade` 把透明度从 from% 渐显到完全不透明。
 * `\fade(a1,a2,a3,t1,t2,t3,t4)` 语义（libass ass_parse.c:622）：
 *   t1→t2 由 a1 插值到 a2；之后保持 a3。
 * 取 a1=起始不透明度、a2=a3=0（完全不透明）、t2=t3=t4=dur，即「只淡入、淡完不动」。
 * alpha 参数是**十进制整数**（不是 &H..& 形式），所以这里用 opacityToAlphaValue。
 * @returns {string|null} 起始已完全不透明时返回 null
 */
function buildFadeInCommands(block, evMs, elapsed = 0) {
  const from = clamp(Math.round(num(block.from, 55)), 0, 100);
  if (from >= 100) return '';
  const dur = resolveAnimDuration(block.duration, evMs, block.ratio);
  if (elapsed >= dur) return '';
  const a1 = Math.round(opacityToAlphaValue(from) * (1 - elapsed / dur));
  const left = dur - elapsed;
  return `\\fade(${a1},0,0,0,${left},${left},${left})`;
}

/**
 * 逐词高亮色 / 卡拉OK已唱色跟随角色色：
 *   - 卡拉OK行（\k/\kf/\ko/\K）：改写头部 \1c（或无 \1c 时补入），并插入 {sfRole1:...} 注释以便再导入时无损还原；
 *   - 单词高亮切片行（{\c&H...&}word{\c}）：替换开标签颜色，并插入 {sfRole1:...} 注释。
 * 已与目标色一致时原样返回，避免多余标签。
 */
function applyWordRoleColor(text, roleColor, isK) {
  const bgr = hexToAssBgr(roleColor);
  if (isK) {
    const lead = LEADING_TAGS_RE.exec(text);
    const leadStr = lead ? lead[0] : '';
    const blockRe = /\{[^{}]*\}/g;
    let m;
    while ((m = blockRe.exec(leadStr)) !== null) {
      const cm = /(\\1?c&H)([0-9A-Fa-f]{6,8})(&)/.exec(m[0]);
      if (cm) {
        const oldHex = cm[2];
        if (oldHex.slice(-6).toUpperCase() === bgr) return text;
        const patched = m[0].slice(0, cm.index) + cm[1] + bgr + cm[3] + m[0].slice(cm.index + cm[0].length);
        return text.slice(0, m.index) + '{sfRole1:' + oldHex + '}' + patched + text.slice(m.index + m[0].length);
      }
    }
    return '{sfRole1:add}{\\1c&H' + bgr + '&}' + text;
  }
  if (!HL_SPAN_TEST.test(text)) return text;
  HL_SPAN_ALL.lastIndex = 0;
  return text.replace(HL_SPAN_ALL, (full, openInner, word) => {
    const cm = /(\\1?c&H)([0-9A-Fa-f]{6,8})(&)/.exec(openInner);
    if (!cm) return full;
    const oldHex = cm[2];
    if (oldHex.slice(-6).toUpperCase() === bgr) return full;
    const patchedInner = openInner.replace(/(\\1?c&H)[0-9A-Fa-f]{6,8}(&)/g, `$1${bgr}$2`);
    const closeTag = full.slice(full.lastIndexOf('{'));
    return `{sfRole1:${oldHex}}{${patchedInner}}${word}${closeTag}`;
  });
}

/**
 * 只给逐词高亮词加特效：把命令并进原有的开/闭标签里。
 * 闭标签保留前导 `\c`（无参复位回样式色），与微光收尾拼接后依然逐像素一致。
 */
function applyActiveWordTags(text, openCmd, closeCmd) {
  if (!openCmd) return null;
  if (!HL_SPAN_TEST.test(text)) return null;
  HL_SPAN_ALL.lastIndex = 0;
  return text.replace(HL_SPAN_ALL,
    (m, openInner, word) => `{${openInner}${openCmd}}${word}{\\c${closeCmd}}`);
}

/** 整行特效：把标签插在行首覆盖标签之后，不闭合（作用到行尾） */
function applyLineTags(text, openCmd) {
  if (!openCmd) return null;
  const plain = text.replace(/\{[^}]*\}/g, '').replace(/\\[Nnh]/gi, '').trim();
  if (!plain) return null;                          // 空行不处理
  const lead = LEADING_TAGS_RE.exec(text);
  const at = lead ? lead[0].length : 0;
  return text.slice(0, at) + `{${openCmd}}` + text.slice(at);
}

/** 这个生效范围下，该样式行是否命中整行类特效 */
function lineScopeHit(effTarget, isZh, isEn, hasTargets) {
  if (effTarget === 'all') return hasTargets ? (isZh || isEn) : true;  // 认不出语言时整篇都算命中
  if (effTarget === 'zh') return isZh;
  if (effTarget === 'en') return isEn;
  return false;
}

// \k 自身只改变填充色。展示时按词界切成不重叠的时间片，始终只画一行。
// 第一片保留原 k 时间；后续片把已唱时长归零，未唱和正在扫过的段由 libass 渲染。
function kTime(cs) {
  const pad = n => String(n).padStart(2, '0');
  return Math.floor(cs / 360000) + ':' + pad(Math.floor(cs / 6000) % 60)
    + ':' + pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100);
}

// 校验整组后才允许回收后续片，避免导入时丢失用户在外部编辑过的内容。
function sliceChecksum(lines) {
  let h = 2166136261;
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) h = Math.imul(h ^ line.charCodeAt(i), 16777619);
    h = Math.imul(h ^ 10, 16777619);
  }
  return (h >>> 0).toString(16);
}

function restoreKGroups(src) {
  if (!src.includes('{sfK1:')) return src;
  const lines = src.split(/\r?\n/), out = [];
  let endIdx = -1, inEvents = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\[/.test(line)) {
      inEvents = /^\s*\[Events\]\s*$/i.test(line);
      endIdx = -1;
    }
    if (inEvents && /^\s*Format\s*:/i.test(line)) {
      endIdx = line.slice(line.indexOf(':') + 1).toLowerCase().split(',').findIndex(c => c.trim() === 'end');
    }
    const mark = endIdx < 0 ? null : /\{sfK1:(\d{1,3}):([a-f0-9]{1,8})\}$/.exec(line);
    if (!mark) { out.push(line); continue; }
    const count = Number(mark[1]);
    const group = lines.slice(i, i + count);
    if (count < 2 || group.length !== count || !group.every(l => /^\s*Dialogue\s*:/i.test(l))) return null;
    group[0] = line.slice(0, mark.index);
    if (sliceChecksum(group) !== mark[2]) return null;
    const first = group[0].split(','), end = group[count - 1].split(',')[endIdx];
    if (assTimeToMs(end) == null || endIdx >= first.length - 1) return null;
    first[endIdx] = end;
    out.push(first.join(','));
    i += count - 1;
  }
  return out.join(src.includes('\r\n') ? '\r\n' : '\n');
}

function renderKGroup(parts, startIdx, endIdx, textIdx, open, close, lineCmd, fade) {
  const raw = parts[textIdx];
  const ms = assTimeToMs(parts[startIdx]), endMs = assTimeToMs(parts[endIdx]);
  if (ms == null || endMs == null || endMs <= ms || textIdx !== parts.length - 1) return null;
  // 不重置已有动画、移动或绘图的局部时钟。限制异常长行的展开成本。
  if (raw.length > 8192 || /\\(?:t\s*\(|move\s*\(|fad[e]?\s*\(|p[1-9])/.test(raw)) return null;
  const start = Math.round(ms / 10), duration = Math.round(endMs / 10) - start;
  const tokens = raw.match(/\{[^{}]*\}|[^{}]+/g) || [];
  if (tokens.join('') !== raw) return null;
  const segments = [];
  let cursor = 0, current;
  const tag = /\\([kK][fot]?)\s*(\d+)/g;
  for (const token of tokens) {
    if (token.startsWith('{')) {
      for (const m of token.matchAll(tag)) {
        const value = Number(m[2]);
        if (!Number.isSafeInteger(value) || segments.length >= 128) return null;
        if (m[1].endsWith('t')) {
          if (value < cursor) return null;
          cursor = value;
          current = null;
        } else {
          current = { at: cursor, end: cursor + value, visible: false };
          segments.push(current);
          cursor += value;
        }
      }
    } else if (current && token.replace(/\\[Nnh]/g, '').trim()) current.visible = true;
  }
  const words = segments.filter(s => s.visible && s.end > s.at && s.at < duration);
  if (!words.length) return null;
  const cuts = [...new Set([0, ...words.flatMap(s => [s.at, Math.min(duration, s.end)]), duration])];
  const group = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const at = cuts[i], until = cuts[i + 1];
    let index = -1, lit = false;
    let text = tokens.map(token => {
      if (token.startsWith('{')) {
        return token.replace(tag, (all, kind, value) => {
          if (kind.endsWith('t')) {
            lit = false;
            return at ? '\\' + kind + Math.max(0, Number(value) - at) : all;
          }
          const s = segments[++index];
          // 累计着色的词一旦亮起就保持特效，直到本句消失。空段只推进时间。
          lit = s.visible && s.at <= at;
          if (s.at >= at) return all;
          return '\\' + (s.end <= at ? 'k0' : kind + (s.end - at));
        });
      }
      if (!lit || !token.trim()) return token;
      const word = token.trim(), pos = token.indexOf(word);
      return token.slice(0, pos) + '{' + open + '}' + word + '{' + close + '}' + token.slice(pos + word.length);
    }).join('');
    const cmds = lineCmd + (fade ? buildFadeInCommands(fade, duration * 10, at * 10) : '');
    // 整行命令放在词作用域之前，避免首词复位覆盖整行设置。
    if (cmds) text = '{' + cmds + '}' + text;
    const row = parts.slice();
    if (at) row[startIdx] = kTime(start + at);
    if (until < duration) row[endIdx] = kTime(start + until);
    row[textIdx] = text;
    group.push('Dialogue: ' + row.join(','));
  }
  if (group.length > 1) group[0] += '{sfK1:' + group.length + ':' + sliceChecksum(group) + '}';
  return group.join('\r\n');
}

/**
 * 应用后处理特效核心纯函数。
 * 逐事件跑一遍「多 pass 管线」：
 *   ① 逐词 pass —— 微光（target=active_word 时）与词生长，只动高亮 span；
 *   ② 整行 pass —— 微光（整行范围）与柔和淡入，插在行首标签之后。
 * 两个 pass **互不排斥**：同一行可以既给活动词加标签、又在行首加淡入。
 * @param {string} assText - 原始 ASS 完整文本
 * @param {object} config  - 后处理配置对象
 * @param {{zh:string,en:string}|null} [styleTargets] - 可选：调用方已解析好的中英样式名
 * @returns {string} 处理后的 ASS 文本；关闭时**原样返回**（逐字节一致）
 */
export function applyPostProcess(assText, config, styleTargets, overlapWords) {
  if (typeof assText !== 'string' || !assText) return '';
  const hasLayout = overlapWords?.size > 0;
  const wordFollowRole = config?.wordColorFollowRole === true;
  if (!config?.enabled && !hasLayout && !wordFollowRole) return assText;
  const { glow, grow, fadein } = config?.enabled ? config : {};
  const glowOn = !!glow && glow.enabled !== false;
  const growOn = !!grow && grow.enabled === true;
  const fadeOn = !!fadein && fadein.enabled === true;
  if (!glowOn && !growOn && !fadeOn && !hasLayout && !wordFollowRole) return assText;
  if (assText.includes('{sfK1:')) {
    const restored = restoreKGroups(assText);
    if (restored == null) return assText;
    if (restored !== assText) assText = stripEffectTags(restored);
  }

  const glowTarget = glowOn ? normTarget(glow.target, 'active_word') : null;
  const glowFollowRole = glowOn && glow.followRole === true;
  const zhBlock = (glow && glow.zh) || DEFAULT_POSTPROCESS_CONFIG.glow.zh;
  const enBlock = (glow && glow.en) || DEFAULT_POSTPROCESS_CONFIG.glow.en;
  const glowTags = {
    zh: !glowOn || zhBlock.enabled === false ? null : buildGlowTags(zhBlock),
    en: !glowOn || enBlock.enabled === false ? null : buildGlowTags(enBlock)
  };
  const growTags = growOn ? buildGrowTags(grow) : null;
  const targets = styleTargets || resolveStyleTargets(assText);
  const roleInfo = (glowFollowRole || wordFollowRole) ? collectRoleInfo(assText, targets) : null;

  // 只有微光生效时，若它自己无事可做才能整体直通（保住要点1 的零改动语义）
  if (glowOn && !growOn && !fadeOn && !hasLayout && !wordFollowRole) {
    if (glowTarget !== 'active_word' && zhBlock.enabled === false && enBlock.enabled === false) return assText;
    if (glowTarget === 'active_word' && !glowTags.en) return assText;
  }

  const isZh = (style) => !!targets && String(style).toLowerCase() === targets.zh.toLowerCase();
  const isEn = (style) => !!targets && String(style).toLowerCase() === targets.en.toLowerCase();

  const lines = assText.split(/\r\n|\n/);
  const outputLines = new Array(lines.length);

  let inEvents = false;
  let formatCols = null;
  let startIdx = -1;
  let endIdx = -1;
  const needDur = fadeOn;              // 只有淡入需要事件时长（生长是静态的，不关心时长）
  let changedAny = false;              // 全篇一个字节都没改动时，原样返回入参（连换行符都不规范化）

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const secMatch = /^\s*\[(.+)\]\s*$/.exec(line);
    if (secMatch) {
      inEvents = secMatch[1].trim().toLowerCase() === 'events';
      formatCols = null;
      outputLines[i] = line;
      continue;
    }

    if (!inEvents) { outputLines[i] = line; continue; }

    const fmtMatch = /^\s*Format\s*:\s*(.+)$/i.exec(line);
    if (fmtMatch) {
      formatCols = fmtMatch[1].split(',').map(s => s.trim().toLowerCase());
      startIdx = formatCols.indexOf('start');
      endIdx = formatCols.indexOf('end');
      outputLines[i] = line;
      continue;
    }

    const dm = /^\s*Dialogue\s*:\s*(.*)$/i.exec(line);
    if (!dm || !formatCols) { outputLines[i] = line; continue; }

    // 按 Format 列切分（Text 是最后一列，里面的逗号属于正文）
    const parts = [];
    let s = dm[1];
    for (let k = 0; k < formatCols.length - 1; k++) {
      const idx = s.indexOf(',');
      if (idx === -1) break;
      parts.push(s.slice(0, idx).trim());
      s = s.slice(idx + 1);
    }
    parts.push(s);

    const textColIdx = formatCols.indexOf('text');
    const styleColIdx = formatCols.indexOf('style');
    const textIdx = textColIdx === -1 ? parts.length - 1 : textColIdx;
    const style = styleColIdx === -1 ? '' : parts[styleColIdx];
    const rawText = parts[textIdx] || '';
    const startMs = startIdx === -1 ? null : assTimeToMs(parts[startIdx]);
    const isK = /\{[^{}]*\\[kK][fo]?\s*\d/.test(rawText);
    const paired = overlapWords?.get(i);
    let roleColor = null;
    if (roleInfo) {
      roleColor = isK && !isZh(style)
        ? roleInfo.kColor(startMs, assTimeToMs(parts[endIdx]), parts[formatCols.indexOf('name')], paired?.color)
        : paired?.color || roleInfo.colorFor(startMs, isZh(style) ? roleLabelOf(rawText) : '');
    }
    const zhTags = glowFollowRole && roleColor && glowTags.zh ? buildGlowTags({ ...zhBlock, color: roleColor }) : glowTags.zh;
    const enTags = glowFollowRole && roleColor && glowTags.en ? buildGlowTags({ ...enBlock, color: roleColor }) : glowTags.en;

    // 淡入时长要按事件自身长度钳制。只在需要时才解析时间，省掉纯微光时的开销。
    let evMs = null;
    if (needDur && startIdx !== -1 && endIdx !== -1) {
      const a = assTimeToMs(parts[startIdx]);
      const b = assTimeToMs(parts[endIdx]);
      if (a != null && b != null && b > a) evMs = b - a;
    }

    let text = rawText;

    // ── ⓪ 逐词高亮色 / 卡拉OK已唱色跟随角色色（不依赖特效总开关）──
    if (wordFollowRole && roleColor && !isZh(style)) {
      text = applyWordRoleColor(text, roleColor, isK);
    }

    // ── ① 逐词 pass：微光(仅活动词) + 词生长，命令合并进同一个覆盖块 ──
    const wordOpens = [];
    const wordCloses = [];
    if (glowTarget === 'active_word' && enTags) {
      wordOpens.push(enTags.openCmd);
      wordCloses.push(enTags.closeCmd);
    }
    if (growTags) {
      wordOpens.push(growTags.openCmd);
      wordCloses.push(growTags.closeCmd);
    }
    if (wordOpens.length) {
      const w = applyActiveWordTags(text, wordOpens.join(''), wordCloses.join(''));
      if (w != null) text = w;
    }

    // ── ② 整行 pass：微光(整行范围) + 柔和淡入 ──
    const lineCmds = [];
    if (glowOn && glowTarget !== 'active_word') {
      let block = null;
      if (glowTarget === 'zh') block = isZh(style) ? zhTags : null;
      else if (glowTarget === 'en') block = isEn(style) ? enTags : null;
      else { // all
        if (isZh(style)) block = zhTags;
        else if (isEn(style)) block = enTags;
        else if (!targets) block = enTags;   // 样式识别不出来时兜底：整篇按英文参数发光
      }
      if (block) lineCmds.push(block.openCmd);
    }
    const fade = fadeOn && lineScopeHit(fadein.target, isZh(style), isEn(style), !!targets);
    if (isK && wordOpens.length && startIdx >= 0 && endIdx >= 0 && !parts[formatCols.indexOf('effect')]) {
      if (paired) text = glowOverlap(text, wordOpens.join(''), wordCloses.join(''));
      const kParts = text === rawText ? parts : Object.assign(parts.slice(), { [textIdx]: text });
      const group = !paired && renderKGroup(kParts, startIdx, endIdx, textIdx, wordOpens.join(''),
        wordCloses.join(''), lineCmds.join(''), fade && fadein);
      if (group) {
        outputLines[i] = group;
        changedAny = true;
        continue;
      }
    }
    if (fade) {
      const fc = buildFadeInCommands(fadein, evMs);
      if (fc) lineCmds.push(fc);
    }
    if (lineCmds.length) {
      const l = applyLineTags(text, lineCmds.join(''));
      if (l != null) text = l;
    }

    if (paired?.breaks?.size) text = insertOverlapBreaks(text, paired.breaks);
    if (paired?.pos) text = paired.pos + text;
    if (paired?.fontSize) text = '{sfSize1}{\\fs' + paired.fontSize + '}' + text;
    if (text === rawText) { outputLines[i] = line; continue; }   // 原样保留，不做任何重写

    const outParts = parts.slice();
    outParts[textIdx] = text;
    outputLines[i] = 'Dialogue: ' + outParts.join(',');
    changedAny = true;
  }

  // 开了特效但一条都没命中（比如放大倍数=100、起始不透明度=100）→ 原样返回，
  // 连 CRLF/LF 都不规范化，确保调用方拿到的仍是**逐字节一致**的原文。
  return changedAny ? outputLines.join('\r\n') : assText;
}

// Animated glow disables libass collisions. Give each simultaneous bilingual
// pair one stable lane for its lifetime, reusing lanes only after both lines end.
const COMPACT_OVERLAP_SCALE = 0.8;

// Plan breaks in visible text so karaoke, color and glow tags never count as glyphs.
// Explicit ASS breaks remain authored content. Only generated breaks are reversible.
function overlapLayout(ev, style, size, playResX) {
  const limit = playResX * .92;
  const scale = (+style.scalex || 100) / 100;
  const plain = ev.text.replace(/\{[^{}]*\}/g, '');
  const breaks = new Set();
  const wordEnds = [];
  let total = 0, width = 0, lines = 1, space = -1, afterSpace = 0;
  for (const { 0: c, index } of plain.matchAll(/\\[Nnh]|./gu)) {
    if (c === '\\N' || c === '\\n') {
      lines++; width = 0; space = -1;
      continue;
    }
    const blank = /\s/.test(c);
    const em = blank || c === '\\h' ? .3 : /[^\x00-\x7f]/.test(c) ? 1
      : /[ilI.,'!]/.test(c) ? .31 : /[mwMW]/.test(c) ? .88 : .55;
    const advance = (size * em + (+style.spacing || 0)) * scale;
    if (!blank && width > 0 && width + advance > limit) {
      // Prefer the last word boundary. Fall back to a character for unbroken runs.
      if (space >= 0 && width - afterSpace + advance <= limit) {
        breaks.add(space);
        width -= afterSpace;
      } else {
        breaks.add(index);
        width = 0;
      }
      space = -1;
      lines++;
    }
    width += advance;
    total += advance;
    if (blank) {
      space = index + c.length;
      afterSpace = width;
      wordEnds.push({ index: space, width: total });
    }
  }
  // Balance a two-line sentence so a short tail doesn't occupy a whole line.
  if (lines === 2 && breaks.size === 1) {
    let best = Infinity;
    for (const end of wordEnds) {
      const longest = Math.max(end.width, total - end.width);
      if (longest <= limit && longest < best) {
        best = longest;
        breaks.clear();
        breaks.add(end.index);
      }
    }
  }
  const height = lines * Math.ceil(size * (+style.scaley || 100) / 100 + 2 * (+style.outline || 0));
  return { height, breaks };
}

function insertOverlapBreaks(text, breaks) {
  let index = 0;
  return text.replace(/\{[^{}]*\}|./gu, c => {
    if (c.startsWith('{') && c.length > 1) return c;
    const wrap = breaks.has(index);
    index += c.length;
    return wrap ? '{sfWrap1}\\N' + c : c;
  });
}

function placeOverlap(map, doc, group, positions, compact, active, wordFollowRole, zhBelow) {
  if (!active && !compact) {
    if (wordFollowRole) {
      for (const { zh, en } of group) {
        if (!zh) continue;
        const color = leadingRoleColor(zh.events[0].text);
        if (!color) continue;
        for (const ev of en.events) {
          const slot = positions.get(ev);
          if (slot != null) map.set(slot, { color });
        }
      }
    }
    return;
  }
  const fontSizes = new Map();
  if (compact) {
    for (const { zh, en } of group) {
      const zhColor = zh ? leadingRoleColor(zh.events[0].text) : null;
      for (const ev of [...(zh?.events ?? []), ...en.events]) {
        const slot = positions.get(ev);
        const size = Number(doc.getStyle(ev.style)?.fontsize);
        if (slot != null && size > 0) {
          const fontSize = Math.max(1, Math.round(size * COMPACT_OVERLAP_SCALE));
          fontSizes.set(ev, fontSize);
          map.set(slot, { fontSize, ...(en.events.includes(ev) && zhColor ? { color: zhColor } : {}) });
        }
      }
    }
  }
  // Even if custom styles preclude fixed lanes, never split overlapping k lines.
  for (const { zh, en } of group) {
    const slot = positions.get(en.events[0]);
    const zhColor = zh ? leadingRoleColor(zh.events[0].text) : null;
    if (!map.has(slot)) map.set(slot, zhColor ? { color: zhColor } : {});
    else if (zhColor && !map.get(slot).color) map.get(slot).color = zhColor;
  }
  if (!group.some(({ en }) => /\\[kK][fo]?\d/.test(en.events[0].text))) return;
  const lanes = [];
  for (const { zh, en } of group) {
    if (!zh) return; // Unpaired English relies on the renderer for collision avoidance.
    const z = zh.events[0], e = en.events[0];
    const zs = doc.getStyle(z.style), es = doc.getStyle(e.style);
    if (zh.events.length !== 1 || !zs || !es || ![2, 8].includes(+es.alignment)
      || /\\(?:t\(|move|pos|fad|p[1-9])/.test(e.text)
      || en.events.slice(1).some(ev => doc.lines[ev.lineIdx])) return;
    const start = Math.min(z.start, e.start);
    let lane = lanes.find(l => l.end <= start);
    if (!lane) {
      lane = { height: 0, longest: 0, pairs: [] };
      lanes.push(lane);
    }
    const enLayout = overlapLayout(e, es, fontSizes.get(e) ?? +es.fontsize, doc.playResX);
    const zhLayout = overlapLayout(z, zs, fontSizes.get(z) ?? +zs.fontsize, doc.playResX);
    const eh = enLayout.height, zhHeight = zhLayout.height;
    if (!(eh > 0 && zhHeight > 0)) return;
    lane.height = Math.max(lane.height, eh + zhHeight);
    lane.end = Math.max(z.end, e.end);
    lane.longest = Math.max(lane.longest, lane.end - start);
    lane.pairs.push({ z, e, zs, es, enLayout, zhLayout });
  }
  let offset = 0;
  // Keep a long-running sentence at the anchor while shorter interjections change.
  for (const lane of lanes.sort((a, b) => b.longest - a.longest)) {
    for (const { z, e, zs, es, enLayout, zhLayout } of lane.pairs) {
      const eh = enLayout.height, zhHeight = zhLayout.height;
      const top = +es.alignment === 8;
      const baseMarginV = zhBelow ? (+zs.marginv || +es.marginv || 0) : (+es.marginv || 0);
      const edge = baseMarginV + offset;
      const place = (ev, layout, y, color) => {
        const fontSize = fontSizes.get(ev);
        const pos = '{sfPos1}{\\pos(' + Math.round(doc.playResX / 2) + ',' + y + ')\\q2}';
        map.set(positions.get(ev), { color, pos, fontSize, breaks: layout.breaks });
      };
      if (zhBelow) {
        // 中文在下、英文在上（en-top）
        place(z, zhLayout, top ? edge + eh : doc.playResY - edge);
        place(e, enLayout, top ? edge : doc.playResY - edge - zhHeight, leadingRoleColor(z.text));
      } else {
        // 中文在上、英文在下（zh-top）
        place(z, zhLayout, top ? edge : doc.playResY - edge - eh);
        place(e, enLayout, top ? edge + zhHeight : doc.playResY - edge, leadingRoleColor(z.text));
      }
    }
    offset += lane.height;
  }
}

// Each word switches glow at its original onset. No event ends at a word boundary.
function glowOverlap(text, open, close) {
  let ms = 0, at = null;
  return text.replace(/\{[^{}]*\}|[^{}]+/g, token => {
    if (token.startsWith('{')) {
      for (const [, kind, value] of token.matchAll(/\\([kK][fot]?)\s*(\d+)/g)) {
        if (kind.endsWith('t')) { ms = Number(value) * 10; at = null; }
        else { at = ms; ms += Number(value) * 10; }
      }
      return token;
    }
    if (at == null || !token.trim()) return token;
    const cmd = at ? '\\t(' + (at - 1) + ',' + at + ',' + open + ')' : open;
    return '{sfGlow1}{' + cmd + '}' + token + '{' + close + '}';
  });
}

/** Apply the same ASS layout and effects for preview and export. */
export function prepareAssPresentation(text, config, styleTargets, order) {
  // 带特效的旧导出需要先还原成整句，才能按中英配对重排。
  if (typeof text === 'string' && /\{sf(?:K1:|Lit1\}|Pos1\}|Glow1\}|Size1\}|Role1:)/.test(text)) {
    const restored = restoreKGroups(text);
    if (restored == null) return text;
    text = stripEffectTags(restored);
  }
  const active = config?.enabled && (config.grow?.enabled || (config.glow && config.glow.enabled !== false
    && config.glow.en?.enabled !== false && normTarget(config.glow.target, 'active_word') === 'active_word'));
  const compactEnabled = config?.compactOverlap === true;
  const wordFollowRole = config?.wordColorFollowRole === true;
  const overlapWords = new Map();
  const ordered = orderOverlappingBilingualCues(text,
    (doc, group, positions, compact, zhBelow) => placeOverlap(overlapWords, doc, group, positions, compact && compactEnabled, active, wordFollowRole, !!zhBelow), order, styleTargets);
  return injectOverlaysIntoAss(applyPostProcess(ordered, config, styleTargets, overlapWords));
}

/**
 * 反向清理：把 applyPostProcess 注入的特效标签剥掉，得到可安全**再导入**的普通字幕。
 *
 * 为什么需要（用户报的 bug）：带特效导出（微光/词生长/柔和淡入）的文件重新导入时，
 * 时间轴的"字幕块"会碎成一地 —— karaoke.js 的逐词切片识别（HL_RE）要求 span 恰好是
 * `{\c&H......&}词{\c}` 的形状；特效命令（\4c…\blur、\fscx…、\fade…）混进这些覆盖块后
 * 识别失败，一句话的每个词切片都被当成独立句子。
 *
 * 剥的就是本模块注入过的命令（含无参复位），用户原文里的字面大括号不受影响：
 *   微光: \3c \3a \4c \4a \blur（带参/无参）
 *   生长: \fscx \fscy（带参/无参）
 *   淡入: \fade(...)
 * 处理结果：`{\c&H00FF00&\4c…&\blur4.0}词{\c\4c\4a\blur}` → `{\c&H00FF00&}词{\c}`；
 * 剥完变空的覆盖块（整行特效插进来的那些）直接删掉。
 * 没有任何可剥内容时**原样返回**（逐字节一致）—— 普通字幕文件零改动。
 */
export function stripEffectTags(assText) {
  if (typeof assText !== 'string' || !assText) return assText;
  assText = stripOverlayEvents(assText);
  const restored = restoreKGroups(assText);
  if (restored == null) return assText;
  assText = restored.replace(/\{sfPos1\}\{\\pos\(\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\)\\q2(?:\\fscx\d+)?\}/g, '')
    .replace(/\{sfWrap1\}\\N/g, '')
    .replace(/\{sfSize1\}\{\\fs\d+\}/g, '')
    .replace(/\{sfGlow1\}\{[^{}]*\}/g, '');
  const clean = assText.replace(/\{([^{}]*)\}/g, (m, inner) => {
    if (inner.indexOf('\\') === -1) return m;                 // 不含覆盖命令的字面大括号 → 原样
    const s = inner
      .replace(/\\[34][ca](?:&H[0-9A-Fa-f]{1,8}&?)?/g, '')    // 微光色/透明度（含无参复位）
      .replace(/\\blur[0-9.]*/g, '')                          // \blur4.0 / \blur
      .replace(/\\fsc[xy][0-9.]*/g, '')                       // \fscx130 / \fscx
      .replace(/\\fade\([^)]*\)/g, '');                       // \fade(a1,a2,a3,t1,t2,t3,t4)
    if (s === inner) return m;                                // 没剥到东西 → 原样（零改动）
    const t = s.trim();
    return t ? '{' + t + '}' : '';                            // 剥空的覆盖块直接删除
  })
    .replace(/\{sfRole1:add\}\{\\1c&H[0-9A-Fa-f]{6,8}&\}/g, '')
    .replace(/\{sfRole1:([0-9A-Fa-f]{6,8})\}(\{[^{}]*\\1?c&H)[0-9A-Fa-f]{6,8}(&)/g, '$2$1$3');
  return clean.includes('{sfLit1}') ? clean.replace(new RegExp('\\{sfLit1\\}' + HL_SPAN_SRC, 'g'), '$2') : clean;
}

/**
 * stripEffectTags 的带兜底版本（导入/加载路径用）：转换异常、结果变空、
 * 或校验合并展示片后 Dialogue 行数对不上时，一律**原样返回**（"硬塞"语义）——
 * 宁可回到旧行为, 也不要把用户的内容弄丢。
 * @param {string} assText
 * @returns {{text:string, cleaned:boolean}} 结果文本与"是否真的清理过"
 */
export function stripEffectTagsSafe(assText) {
  const src = typeof assText === 'string' ? assText : '';
  try {
    const restored = restoreKGroups(stripOverlayEvents(src));
    if (restored == null) return { text: src, cleaned: false };
    const out = stripEffectTags(restored);
    if (!out || !out.trim()) return { text: src, cleaned: false };
    const n0 = (restored.match(/^\s*Dialogue\s*:/gmi) || []).length;
    const n1 = (out.match(/^\s*Dialogue\s*:/gmi) || []).length;
    if (n0 !== n1) return { text: src, cleaned: false };   // 清理只动 {...} 块, 行数理应不变
    return { text: out, cleaned: out !== stripOverlayEvents(src) || src !== stripOverlayEvents(src) };
  } catch {
    return { text: src, cleaned: false };
  }
}
