/**
 * 画面嵌字（Screen Overlays）纯逻辑模块（无 DOM 依赖，可独立单测 & 在 Worker 中运行）
 *
 * 支持：
 *   - chat（聊天框 / 死亡信息）：固定左下角原位遮罩，无 300 条上限，支持自动折行堆叠、保留 rawEn 原文对照、
 *     扩充 Minecraft 常见死讯/进出/进度/聊天模板，以及默认紧贴实际行数 100% 不透明底色避免鬼影
 *   - book（书与笔）：羊皮纸矩形遮罩 + 右对齐页眉 + 自动折行/自动缩字号正文
 *   - sign（静态告示牌）：保留加载与编译兼容（新建入口已隐藏，告示牌优先使用场景翻译）
 */

export const OVERLAY_META_KEY = 'SubFabricOverlays';
export const OVERLAY_EVENT_PREFIX = 'sf-overlay:';

export const SIGN_PRESETS = [
  { id: 'oak', label: '橡木', bgColor: '#b8945f', textColor: '#18120a' },
  { id: 'spruce', label: '云杉', bgColor: '#725430', textColor: '#140e07' },
  { id: 'birch', label: '白桦', bgColor: '#d7cb8d', textColor: '#18140a' },
  { id: 'dark_oak', label: '深色橡木', bgColor: '#442d17', textColor: '#f5f0e6' },
  { id: 'crimson', label: '绯红', bgColor: '#6b3048', textColor: '#f7eef2' },
  { id: 'warped', label: '诡异', bgColor: '#2c716b', textColor: '#edf7f6' },
  { id: 'cherry', label: '樱花', bgColor: '#e6b6bc', textColor: '#2b161b' },
  { id: 'pale_oak', label: '苍白橡木', bgColor: '#ddd6cc', textColor: '#1c1a17' },
];

export const BOOK_PRESET = {
  bgColor: '#f8efd6',
  bgOpacity: 0.98,
  textColor: '#1c1914',
};

export const CHAT_PRESET = {
  bgColor: '#111111',
  bgOpacity: 1.0,
  textColor: '#ffffff',
  x: 0.004,
  y: 0.625,
  w: 0.32,
  h: 0.265,
  coverFullBox: false,
};

export const CHAT_COLORS = [
  { id: 'white', label: '白色', hex: '#ffffff' },
  { id: 'yellow', label: '黄色', hex: '#ffff55' },
  { id: 'red', label: '红色', hex: '#ff5555' },
  { id: 'green', label: '绿色', hex: '#55ff55' },
  { id: 'aqua', label: '青色', hex: '#55ffff' },
  { id: 'gray', label: '灰色', hex: '#aaaaaa' },
];

const DEFAULT_PLAY_RES_X = 1920;
const DEFAULT_PLAY_RES_Y = 1080;
const MAX_CHAT_MESSAGES = 5000;

function clamp(n, lo, hi, fallback = lo) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(lo, Math.min(hi, v));
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function normHex(v, fallback = '#ffffff') {
  const s = String(v || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  }
  return fallback;
}

function makeId(prefix = 'ov') {
  return prefix + '-' + Math.random().toString(36).slice(2, 8);
}

/** #rrggbb → ASS &HBBGGRR& */
export function hexToAssColor(hex) {
  const h = normHex(hex, '#ffffff').slice(1);
  return `&H${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}&`.toUpperCase();
}

/** opacity (0=全透明, 1=不透明) → ASS alpha &HXX& (00=不透明, FF=全透明) */
export function opacityToAssAlpha(opacity) {
  const o = clamp(opacity, 0, 1, 1);
  const a = Math.round((1 - o) * 255);
  return `&H${a.toString(16).toUpperCase().padStart(2, '0')}&`;
}

export function fmtAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const csTotal = Math.round(s * 100);
  const h = Math.floor(csTotal / 360000);
  const m = Math.floor((csTotal % 360000) / 6000);
  const ss = Math.floor((csTotal % 6000) / 100);
  const cs = csTotal % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/** 清理用户输入的 ASS 控制字符，避免破坏 Dialogue 行结构或意外注入覆盖标签。 */
function escapeAssText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .replace(/\\/g, '＼')
    .replace(/\n/g, '\\N');
}

function sanitizeFontName(font) {
  return String(font || '').replace(/[\r\n,{}()\\]/g, '').trim().slice(0, 80);
}

/** 估算单个字符相对字号的显示宽度单位（CJK≈1.0, ASCII≈0.56）。 */
function charWidthUnit(ch) {
  const code = ch.charCodeAt(0);
  if (code > 127) return 1.0;
  if (ch === ' ') return 0.32;
  if ('ijlI1.,:;\'!|'.includes(ch)) return 0.34;
  if ('mwMW@%#'.includes(ch)) return 0.82;
  return 0.56;
}

function textWidthUnits(str) {
  let sum = 0;
  for (const ch of String(str || '')) sum += charWidthUnit(ch);
  return sum;
}

/**
 * 词感知自动折行：英文尽量不劈断单词，CJK 按字符折行。
 * @returns {string[]}
 */
export function wrapTextByUnits(text, maxUnits) {
  const limit = Math.max(2, Number(maxUnits) || 12);
  const out = [];
  for (const para of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    if (!para) { out.push(''); continue; }
    // 将连续 ASCII 词/数字保留为 token，CJK 按单字切
    const tokens = para.match(/[A-Za-z0-9_'\[\]-]+|\s+|./g) || [];
    let row = '';
    let rowU = 0;
    for (const tok of tokens) {
      const tu = textWidthUnits(tok);
      if (row && rowU + tu > limit) {
        if (/^\s+$/.test(tok)) {
          out.push(row.trimEnd());
          row = ''; rowU = 0;
          continue;
        }
        out.push(row.trimEnd());
        row = ''; rowU = 0;
      }
      if (!row && tu > limit && !/^\s+$/.test(tok)) {
        // 单个超长词必须强制按字切
        let part = '';
        let partU = 0;
        for (const ch of tok) {
          const cu = charWidthUnit(ch);
          if (part && partU + cu > limit) { out.push(part); part = ''; partU = 0; }
          part += ch; partU += cu;
        }
        row = part; rowU = partU;
      } else {
        row += tok; rowU += tu;
      }
    }
    if (row || !para) out.push(row.trimEnd());
  }
  return out.length ? out : [''];
}

/** 矩形转为顺时针四角坐标 [nw, ne, se, sw] */
export function rectToQuad(x, y, w, h) {
  return [
    [round(x, 4), round(y, 4)],
    [round(x + w, 4), round(y, 4)],
    [round(x + w, 4), round(y + h, 4)],
    [round(x, 4), round(y + h, 4)],
  ];
}

/** 计算四角包围盒 */
export function quadBounds(quad) {
  const xs = quad.map(p => p[0]);
  const ys = quad.map(p => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, w: Math.max(0.01, maxX - minX), h: Math.max(0.01, maxY - minY) };
}

/** 常见 Minecraft SMP 聊天 / 死亡 / 进出 / 进度消息模板翻译 */
export function translateMcChatLine(raw) {
  const s = String(raw || '').trim();
  if (!s) return { text: '', color: '#ffffff', matched: false };

  const patterns = [
    // 进出游戏
    [/^(.+?)\s+left the game$/i, m => ({ text: `${m[1]} 退出了游戏`, color: '#ffff55' })],
    [/^(.+?)\s+joined the game$/i, m => ({ text: `${m[1]} 加入了游戏`, color: '#ffff55' })],
    // 进度 / 成就
    [/^(.+?)\s+has made the advancement\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 达成了进度 [${m[2]}]`, color: '#55ff55' })],
    [/^(.+?)\s+has completed the challenge\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 完成了挑战 [${m[2]}]`, color: '#55ffff' })],
    [/^(.+?)\s+has reached the goal\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 达成了目标 [${m[2]}]`, color: '#55ff55' })],
    // 玩家击杀 & 武器
    [/^(.+?)\s+was slain by\s+(.+?)\s+using\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 被 ${m[2]} 用 [${m[3]}] 杀死了`, color: '#ffffff' })],
    [/^(.+?)\s+was slain by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 杀死了`, color: '#ffffff' })],
    [/^(.+?)\s+was smashed by\s+(.+?)\s+with\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 被 ${m[2]} 用 [${m[3]}] 砸死了`, color: '#ffffff' })],
    [/^(.+?)\s+was smashed by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 砸死了`, color: '#ffffff' })],
    [/^(.+?)\s+was shot by\s+(.+?)\s+using\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 被 ${m[2]} 用 [${m[3]}] 射杀`, color: '#ffffff' })],
    [/^(.+?)\s+was shot by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 射杀`, color: '#ffffff' })],
    [/^(.+?)\s+was impaled by\s+(.+?)\s+with\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 被 ${m[2]} 用 [${m[3]}] 刺穿了`, color: '#ffffff' })],
    [/^(.+?)\s+was impaled by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 刺穿了`, color: '#ffffff' })],
    [/^(.+?)\s+was blown up by\s+(.+?)\s+using\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 被 ${m[2]} 用 [${m[3]}] 炸飞了`, color: '#ffffff' })],
    [/^(.+?)\s+was blown up by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 炸飞了`, color: '#ffffff' })],
    [/^(.+?)\s+was killed by\s+(.+?)\s+using\s+magic$/i, m => ({ text: `${m[1]} 在与 ${m[2]} 战斗时被魔法杀死了`, color: '#ffffff' })],
    [/^(.+?)\s+was killed by magic whilst trying to escape\s+(.+)$/i, m => ({ text: `${m[1]} 在逃离 ${m[2]} 时被魔法杀死了`, color: '#ffffff' })],
    [/^(.+?)\s+was killed by magic$/i, m => ({ text: `${m[1]} 被魔法杀死了`, color: '#ffffff' })],
    [/^(.+?)\s+was killed trying to hurt\s+(.+)$/i, m => ({ text: `${m[1]} 在试图伤害 ${m[2]} 时被反杀`, color: '#ffffff' })],
    [/^(.+?)\s+was killed by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 杀死了`, color: '#ffffff' })],
    [/^(.+?)\s+was doomed to fall by\s+(.+?)\s+using\s+\[(.+)\]$/i, m => ({ text: `${m[1]} 被 ${m[2]} 用 [${m[3]}] 打落坠亡`, color: '#ffffff' })],
    [/^(.+?)\s+was doomed to fall by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 打落坠亡`, color: '#ffffff' })],
    [/^(.+?)\s+was doomed to fall$/i, m => ({ text: `${m[1]} 注定要摔死`, color: '#ffffff' })],
    [/^(.+?)\s+fell off a ladder$/i, m => ({ text: `${m[1]} 从梯子上摔了下来`, color: '#ffffff' })],
    [/^(.+?)\s+fell off some vines$/i, m => ({ text: `${m[1]} 从藤蔓上摔了下来`, color: '#ffffff' })],
    [/^(.+?)\s+fell from a high place$/i, m => ({ text: `${m[1]} 从高处摔了下来`, color: '#ffffff' })],
    [/^(.+?)\s+hit the ground too hard whilst trying to escape\s+(.+)$/i, m => ({ text: `${m[1]} 在逃离 ${m[2]} 时落地过猛`, color: '#ffffff' })],
    [/^(.+?)\s+hit the ground too hard$/i, m => ({ text: `${m[1]} 落地过猛`, color: '#ffffff' })],
    [/^(.+?)\s+experienced kinetic energy whilst trying to escape\s+(.+)$/i, m => ({ text: `${m[1]} 在逃离 ${m[2]} 时感受到了动能`, color: '#ffffff' })],
    [/^(.+?)\s+experienced kinetic energy$/i, m => ({ text: `${m[1]} 感受到了动能`, color: '#ffffff' })],
    // 火焰 / 熔岩 / 爆炸 / 环境
    [/^(.+?)\s+tried to swim in lava to escape\s+(.+)$/i, m => ({ text: `${m[1]} 在逃离 ${m[2]} 时试图在熔岩里游泳`, color: '#ffffff' })],
    [/^(.+?)\s+tried to swim in lava$/i, m => ({ text: `${m[1]} 试图在熔岩里游泳`, color: '#ffffff' })],
    [/^(.+?)\s+went up in flames$/i, m => ({ text: `${m[1]} 浴火焚身`, color: '#ffffff' })],
    [/^(.+?)\s+burned to death$/i, m => ({ text: `${m[1]} 烧死了`, color: '#ffffff' })],
    [/^(.+?)\s+was burnt to a crisp whilst fighting\s+(.+)$/i, m => ({ text: `${m[1]} 在与 ${m[2]} 战斗时被烤成了酥脆`, color: '#ffffff' })],
    [/^(.+?)\s+discovered the floor was lava$/i, m => ({ text: `${m[1]} 发现地板是熔岩`, color: '#ffffff' })],
    [/^(.+?)\s+walked into danger zone due to\s+(.+)$/i, m => ({ text: `${m[1]} 因 ${m[2]} 走进了危险区域`, color: '#ffffff' })],
    [/^(.+?)\s+blew up$/i, m => ({ text: `${m[1]} 爆炸了`, color: '#ffffff' })],
    [/^(.+?)\s+was squashed by a falling anvil$/i, m => ({ text: `${m[1]} 被落下的铁砧压扁了`, color: '#ffffff' })],
    [/^(.+?)\s+suffocated in a wall$/i, m => ({ text: `${m[1]} 在墙里窒息了`, color: '#ffffff' })],
    [/^(.+?)\s+drowned whilst trying to escape\s+(.+)$/i, m => ({ text: `${m[1]} 在逃离 ${m[2]} 时淹死了`, color: '#ffffff' })],
    [/^(.+?)\s+drowned$/i, m => ({ text: `${m[1]} 淹死了`, color: '#ffffff' })],
    [/^(.+?)\s+starved to death$/i, m => ({ text: `${m[1]} 饿死了`, color: '#ffffff' })],
    [/^(.+?)\s+froze to death$/i, m => ({ text: `${m[1]} 冻死了`, color: '#ffffff' })],
    [/^(.+?)\s+withered away whilst fighting\s+(.+)$/i, m => ({ text: `${m[1]} 在与 ${m[2]} 战斗时凋零了`, color: '#ffffff' })],
    [/^(.+?)\s+withered away$/i, m => ({ text: `${m[1]} 凋零了`, color: '#ffffff' })],
    [/^(.+?)\s+was pricked to death$/i, m => ({ text: `${m[1]} 被刺死了`, color: '#ffffff' })],
    [/^(.+?)\s+fell out of the world$/i, m => ({ text: `${m[1]} 掉出了这个世界`, color: '#ffffff' })],
    [/^(.+?)\s+didn't want to live in the same world as\s+(.+)$/i, m => ({ text: `${m[1]} 不想和 ${m[2]} 住在同一个世界`, color: '#ffffff' })],
    [/^(.+?)\s+was obliterated by a sonically-charged shriek$/i, m => ({ text: `${m[1]} 被音波尖啸抹杀了`, color: '#ffffff' })],
    [/^(.+?)\s+was poked to death by a sweet berry bush$/i, m => ({ text: `${m[1]} 被甜浆果丛刺死了`, color: '#ffffff' })],
    [/^(.+?)\s+was stung to death$/i, m => ({ text: `${m[1]} 被蛰死了`, color: '#ffffff' })],
    [/^(.+?)\s+was struck by lightning$/i, m => ({ text: `${m[1]} 被闪电击中了`, color: '#ffffff' })],
    [/^(.+?)\s+was fireballed by\s+(.+)$/i, m => ({ text: `${m[1]} 被 ${m[2]} 的火球炸死了`, color: '#ffffff' })],
    [/^(.+?)\s+went off with a bang$/i, m => ({ text: `${m[1]} 在轰鸣中炸飞了`, color: '#ffffff' })],
    [/^(.+?)\s+died$/i, m => ({ text: `${m[1]} 死了`, color: '#ffffff' })],
    // 系统 / 睡眠
    [/^Sleeping through this night$/i, () => ({ text: '睡过这一晚', color: '#ffff55' })],
    [/^Set the time to\s+(.+)$/i, m => ({ text: `已将时间设为 ${m[1]}`, color: '#aaaaaa' })],
    [/^Respawn point set$/i, () => ({ text: '已设置重生点', color: '#ffffff' })],
  ];

  for (const [re, fmt] of patterns) {
    const m = re.exec(s);
    if (m) {
      const res = fmt(m);
      return { text: res.text, color: res.color, matched: true };
    }
  }
  return { text: s, color: '#ffffff', matched: false };
}

export function createOverlayItem(kind, currentSec = 0) {
  const t = round(Math.max(0, Number(currentSec) || 0), 2);
  if (kind === 'book') {
    return normalizeOverlayItem({
      id: makeId('book'),
      kind: 'book',
      enabled: true,
      start: t,
      end: round(t + 5, 2),
      x: 0.29,
      y: 0.14,
      w: 0.42,
      h: 0.58,
      bgColor: BOOK_PRESET.bgColor,
      bgOpacity: BOOK_PRESET.bgOpacity,
      textColor: BOOK_PRESET.textColor,
      font: '',
      fontSize: 0,
      fadeMs: 0,
      pageHeader: '第 1 页，共 1 页',
      text: '致读到这封信的人：',
    });
  }
  if (kind === 'chat') {
    return normalizeOverlayItem({
      id: makeId('chat'),
      kind: 'chat',
      enabled: true,
      start: t,
      end: round(t + 15, 2),
      x: CHAT_PRESET.x,
      y: CHAT_PRESET.y,
      w: CHAT_PRESET.w,
      h: CHAT_PRESET.h,
      bgColor: CHAT_PRESET.bgColor,
      bgOpacity: CHAT_PRESET.bgOpacity,
      textColor: CHAT_PRESET.textColor,
      font: '',
      fontSize: 0,
      fadeMs: 0,
      coverFullBox: CHAT_PRESET.coverFullBox,
      messages: [
        { id: makeId('msg'), time: t, duration: 10, text: 'Steve 加入了游戏', rawEn: 'Steve joined the game', color: '#ffff55' },
      ],
    });
  }
  const oak = SIGN_PRESETS[0];
  return normalizeOverlayItem({
    id: makeId('sign'),
    kind: 'sign',
    enabled: true,
    start: t,
    end: round(t + 3, 2),
    x: 0.39,
    y: 0.40,
    w: 0.22,
    h: 0.12,
    bgColor: oak.bgColor,
    bgOpacity: 0.98,
    textColor: oak.textColor,
    font: '',
    fontSize: 0,
    fadeMs: 80,
    text: '告示牌文字',
  });
}

function normalizeMessage(raw, fallbackTime = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const text = String(raw.text == null ? '' : raw.text).replace(/[\r\n]+/g, ' ').slice(0, 300);
  const rawEn = String(raw.rawEn == null ? '' : raw.rawEn).replace(/[\r\n]+/g, ' ').slice(0, 300);
  const time = round(clamp(raw.time, 0, 86400 * 10, fallbackTime), 2);
  const duration = round(clamp(raw.duration, 0.5, 600, 10), 2);
  const msg = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 32) : makeId('msg'),
    time,
    duration,
    text,
    color: normHex(raw.color, '#ffffff'),
  };
  if (rawEn) msg.rawEn = rawEn;
  return msg;
}

export function normalizeOverlayItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = ['sign', 'book', 'chat'].includes(raw.kind) ? raw.kind : 'sign';
  const start = round(clamp(raw.start, 0, 86400 * 10, 0), 2);
  const end = round(Math.max(start + 0.1, clamp(raw.end, 0.1, 86400 * 10, start + 3)), 2);

  let x = clamp(raw.x, 0, 0.98, kind === 'chat' ? CHAT_PRESET.x : 0.3);
  let y = clamp(raw.y, 0, 0.98, kind === 'chat' ? CHAT_PRESET.y : 0.3);
  let w = clamp(raw.w, 0.02, 1, kind === 'chat' ? CHAT_PRESET.w : 0.22);
  let h = clamp(raw.h, 0.02, 1, kind === 'chat' ? CHAT_PRESET.h : 0.12);
  if (x + w > 1) w = Math.max(0.02, 1 - x);
  if (y + h > 1) h = Math.max(0.02, 1 - y);

  let quad = null;
  if (kind === 'sign' && Array.isArray(raw.quad) && raw.quad.length === 4
      && raw.quad.every(p => Array.isArray(p) && p.length === 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))) {
    quad = raw.quad.map(p => [round(clamp(p[0], -0.5, 1.5, 0), 4), round(clamp(p[1], -0.5, 1.5, 0), 4)]);
    const b = quadBounds(quad);
    x = clamp(b.x, 0, 0.98, 0); y = clamp(b.y, 0, 0.98, 0);
    w = clamp(b.w, 0.02, 1, 0.22); h = clamp(b.h, 0.02, 1, 0.12);
  }

  const base = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 32) : makeId(kind),
    kind,
    enabled: raw.enabled !== false,
    start,
    end,
    x: round(x, 4),
    y: round(y, 4),
    w: round(w, 4),
    h: round(h, 4),
    bgColor: normHex(raw.bgColor, kind === 'book' ? BOOK_PRESET.bgColor : kind === 'chat' ? CHAT_PRESET.bgColor : SIGN_PRESETS[0].bgColor),
    bgOpacity: round(clamp(raw.bgOpacity, 0, 1, kind === 'chat' ? CHAT_PRESET.bgOpacity : 0.98), 2),
    textColor: normHex(raw.textColor, kind === 'book' ? BOOK_PRESET.textColor : kind === 'chat' ? CHAT_PRESET.textColor : SIGN_PRESETS[0].textColor),
    font: sanitizeFontName(raw.font),
    fontSize: round(clamp(raw.fontSize, 0, 300, 0), 1),
    fadeMs: Math.round(clamp(raw.fadeMs, 0, 1000, kind === 'sign' ? 80 : 0)),
  };

  if (kind === 'sign') {
    base.text = String(raw.text == null ? '' : raw.text).replace(/\r\n?/g, '\n').slice(0, 400);
    if (quad) base.quad = quad;
  } else if (kind === 'book') {
    base.pageHeader = String(raw.pageHeader == null ? '' : raw.pageHeader).replace(/[\r\n]+/g, ' ').slice(0, 80);
    base.text = String(raw.text == null ? '' : raw.text).replace(/\r\n?/g, '\n').slice(0, 2000);
  } else {
    base.coverFullBox = raw.coverFullBox === true;
    base.messages = Array.isArray(raw.messages)
      ? raw.messages.map(m => normalizeMessage(m, start)).filter(Boolean).slice(0, MAX_CHAT_MESSAGES)
      : [];
  }
  return base;
}

export function serializeOverlaysMeta(items) {
  const list = Array.isArray(items) ? items.map(normalizeOverlayItem).filter(Boolean) : [];
  if (!list.length) return '';
  return JSON.stringify(list);
}

/** 从 ASS 文本的 [Script Info] 读回 SubFabricOverlays JSON 数组 */
export function parseOverlaysFromAss(assText) {
  if (typeof assText !== 'string' || !assText.includes(OVERLAY_META_KEY)) return [];
  const lines = assText.split(/\r?\n/);
  let section = '';
  const re = new RegExp('^\\s*;\\s*' + OVERLAY_META_KEY + '\\s*:\\s*(.*?)\\s*$', 'i');
  for (const line of lines) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) { section = sec[1].toLowerCase(); continue; }
    if (section !== 'script info') continue;
    const m = re.exec(line);
    if (!m) continue;
    if (!m[1]) return [];
    try {
      const parsed = JSON.parse(m[1]);
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizeOverlayItem).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function parseScriptMetrics(assText) {
  let playResX = DEFAULT_PLAY_RES_X;
  let playResY = DEFAULT_PLAY_RES_Y;
  let defaultStyle = 'Default';
  let fallbackFont = 'Microsoft YaHei';
  let styleFormat = [];
  let section = '';

  for (const raw of String(assText || '').split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { section = sec[1].toLowerCase(); continue; }
    if (section === 'script info') {
      const rx = /^PlayResX\s*:\s*(\d+)/i.exec(line);
      const ry = /^PlayResY\s*:\s*(\d+)/i.exec(line);
      if (rx && Number(rx[1]) > 0) playResX = Number(rx[1]);
      if (ry && Number(ry[1]) > 0) playResY = Number(ry[1]);
    } else if (section === 'v4+ styles' || section === 'v4 styles') {
      if (/^Format\s*:/i.test(line)) {
        styleFormat = line.slice(line.indexOf(':') + 1).split(',').map(s => s.trim().toLowerCase());
      } else if (/^Style\s*:/i.test(line) && defaultStyle === 'Default' && fallbackFont === 'Microsoft YaHei') {
        const parts = line.slice(line.indexOf(':') + 1).split(',');
        const nameIdx = styleFormat.indexOf('name');
        const fontIdx = styleFormat.indexOf('fontname');
        const n = (nameIdx >= 0 ? parts[nameIdx] : parts[0])?.trim();
        const f = (fontIdx >= 0 ? parts[fontIdx] : parts[1])?.trim();
        if (n) defaultStyle = n;
        if (f) fallbackFont = f;
      }
    }
  }
  return { playResX, playResY, defaultStyle, fallbackFont };
}

function makeDialogueLine(layer, start, end, style, name, text) {
  return `Dialogue: ${layer},${fmtAssTime(start)},${fmtAssTime(end)},${style},${name},0,0,0,,${text}`;
}

function polygonDraw(pts) {
  const clean = pts.map(([x, y]) => `${Math.round(x)} ${Math.round(y)}`);
  return `m ${clean[0]} l ${clean.slice(1).join(' ')}`;
}

function rectDraw(x1, y1, x2, y2) {
  return polygonDraw([[x1, y1], [x2, y1], [x2, y2], [x1, y2]]);
}

function fadeTag(ms) {
  const v = Math.round(clamp(ms, 0, 1000, 0));
  return v > 0 ? `\\fad(${v},${v})` : '';
}

function fontTag(font, fallbackFont) {
  const name = sanitizeFontName(font) || sanitizeFontName(fallbackFont);
  return name ? `\\fn${name}` : '';
}

function estimateSignFontSize(text, boxW, boxH) {
  const lines = String(text || '').split(/\r?\n/);
  const rowCount = Math.max(1, lines.length);
  const maxUnits = Math.max(1, ...lines.map(l => textWidthUnits(l)));
  const byH = (boxH * 0.82) / (rowCount * 1.25);
  const byW = (boxW * 0.88) / maxUnits;
  return Math.max(12, Math.min(200, Math.floor(Math.min(byH, byW))));
}

/** 书与笔自动折行 + 自动缩字号，确保长文不撞 \clip 被裁切。 */
function fitBookText(text, innerW, availH, fixedSize = 0) {
  if (fixedSize > 0) {
    const wrapped = wrapTextByUnits(text, innerW / fixedSize);
    return { fs: fixedSize, lines: wrapped };
  }
  const hi = Math.max(14, Math.min(96, Math.floor(availH / 6)));
  for (let fs = hi; fs >= 12; fs -= 2) {
    const wrapped = wrapTextByUnits(text, innerW / fs);
    if (wrapped.length * fs * 1.38 <= availH) {
      return { fs, lines: wrapped };
    }
  }
  return { fs: 12, lines: wrapTextByUnits(text, innerW / 12) };
}

function computeTopEdgeAngleDeg(quadPx) {
  const [nw, ne] = quadPx;
  const dx = ne[0] - nw[0];
  const dy = ne[1] - nw[1];
  if (Math.hypot(dx, dy) < 2) return 0;
  const deg = -(Math.atan2(dy, dx) * 180) / Math.PI;
  return Math.abs(deg) < 0.4 ? 0 : round(deg, 2);
}

/**
 * 将已归一化的 overlay 数组编译成 ASS Dialogue 行数组。
 * 每条事件均带 `Name: sf-overlay:<id>`，Layer 2 为遮罩底片，Layer 3 为文字层。
 */
export function compileOverlaysToAssLines(items, playResX = DEFAULT_PLAY_RES_X, playResY = DEFAULT_PLAY_RES_Y, defaultStyle = 'Default', fallbackFont = 'Microsoft YaHei') {
  const out = [];
  const W = Number(playResX) > 0 ? Number(playResX) : DEFAULT_PLAY_RES_X;
  const H = Number(playResY) > 0 ? Number(playResY) : DEFAULT_PLAY_RES_Y;
  const style = String(defaultStyle || 'Default').replace(/,/g, '') || 'Default';

  for (const raw of Array.isArray(items) ? items : []) {
    const item = normalizeOverlayItem(raw);
    if (!item || !item.enabled || item.end <= item.start) continue;
    const name = OVERLAY_EVENT_PREFIX + item.id;
    const bgC = hexToAssColor(item.bgColor);
    const bgA = opacityToAssAlpha(item.bgOpacity);
    const txC = hexToAssColor(item.textColor);
    const fad = fadeTag(item.fadeMs);
    const fn = fontTag(item.font, fallbackFont);

    if (item.kind === 'sign') {
      const ptsPx = (item.quad || rectToQuad(item.x, item.y, item.w, item.h))
        .map(([nx, ny]) => [nx * W, ny * H]);
      const cx = round(ptsPx.reduce((s, p) => s + p[0], 0) / 4, 1);
      const cy = round(ptsPx.reduce((s, p) => s + p[1], 0) / 4, 1);
      const topW = Math.hypot(ptsPx[1][0] - ptsPx[0][0], ptsPx[1][1] - ptsPx[0][1]);
      const leftH = Math.hypot(ptsPx[3][0] - ptsPx[0][0], ptsPx[3][1] - ptsPx[0][1]);
      const fs = item.fontSize > 0 ? item.fontSize : estimateSignFontSize(item.text, topW, leftH);
      const frz = item.quad ? computeTopEdgeAngleDeg(ptsPx) : 0;
      const rotTag = frz ? `\\frz${frz}` : '';

      out.push(makeDialogueLine(
        2, item.start, item.end, style, name,
        `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${bgC}\\1a${bgA}${fad}\\p1}${polygonDraw(ptsPx)}{\\p0}`
      ));
      if (item.text.trim()) {
        out.push(makeDialogueLine(
          3, item.start, item.end, style, name,
          `{\\an5\\pos(${cx},${cy})${rotTag}\\bord0\\shad0${fn}\\fs${fs}\\q2\\1c${txC}\\1a&H00&${fad}}${escapeAssText(item.text)}`
        ));
      }
    } else if (item.kind === 'book') {
      const x1 = Math.round(item.x * W);
      const y1 = Math.round(item.y * H);
      const x2 = Math.round((item.x + item.w) * W);
      const y2 = Math.round((item.y + item.h) * H);
      const bw = Math.max(20, x2 - x1);
      const bh = Math.max(20, y2 - y1);
      const padX = Math.max(6, Math.round(bw * 0.05));
      const padY = Math.max(6, Math.round(bh * 0.04));
      const hasHeader = !!item.pageHeader.trim();
      const innerW = Math.max(20, bw - padX * 2);
      const baseHeaderFs = item.fontSize > 0 ? Math.max(12, Math.round(item.fontSize * 0.85)) : Math.max(12, Math.min(48, Math.round(bh * 0.055)));
      const headerSpace = hasHeader ? Math.round(baseHeaderFs * 1.45) : 0;
      const availH = Math.max(20, bh - padY * 2 - headerSpace);
      const fitted = fitBookText(item.text, innerW, availH, item.fontSize);
      const headerFs = item.fontSize > 0 ? baseHeaderFs : Math.max(12, Math.round(fitted.fs * 0.88));
      const clip = `\\clip(${x1},${y1},${x2},${y2})`;

      out.push(makeDialogueLine(
        2, item.start, item.end, style, name,
        `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${bgC}\\1a${bgA}${fad}\\p1}${rectDraw(x1, y1, x2, y2)}{\\p0}`
      ));
      if (hasHeader) {
        out.push(makeDialogueLine(
          3, item.start, item.end, style, name,
          `{\\an9\\pos(${x2 - padX},${y1 + padY})${clip}\\bord0\\shad0${fn}\\fs${headerFs}\\1c${txC}\\1a&H00&${fad}}${escapeAssText(item.pageHeader)}`
        ));
      }
      if (item.text.trim()) {
        const bodyY = y1 + padY + (hasHeader ? Math.round(headerFs * 1.45) : 0);
        out.push(makeDialogueLine(
          3, item.start, item.end, style, name,
          `{\\an7\\pos(${x1 + padX},${bodyY})${clip}\\bord0\\shad0${fn}\\fs${fitted.fs}\\fsp0\\1c${txC}\\1a&H00&${fad}}${escapeAssText(fitted.lines.join('\n'))}`
        ));
      }
    } else if (item.kind === 'chat') {
      const x1 = Math.round(item.x * W);
      const y1 = Math.round(item.y * H);
      const x2 = Math.round((item.x + item.w) * W);
      const y2 = Math.round((item.y + item.h) * H);
      const bw = Math.max(20, x2 - x1);
      const bh = Math.max(20, y2 - y1);
      const padX = Math.max(6, Math.round(bw * 0.025));
      const padY = Math.max(4, Math.round(bh * 0.025));
      const fs = item.fontSize > 0 ? item.fontSize : Math.max(12, Math.round(bh / 11.5));
      const lineH = Math.max(14, Math.round(fs * 1.26));
      const maxRows = Math.max(1, Math.floor((bh - padY * 2) / lineH));
      const innerUnits = Math.max(4, (bw - padX * 2) / fs);
      const clip = `\\clip(${x1},${y1},${x2},${y2})`;

      const msgs = (item.messages || [])
        .filter(m => m && m.text.trim() && m.time < item.end && (m.time + m.duration) > item.start)
        .sort((a, b) => a.time - b.time);

      if (!msgs.length) {
        if (item.coverFullBox) {
          out.push(makeDialogueLine(
            2, item.start, item.end, style, name,
            `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${bgC}\\1a${bgA}${fad}\\p1}${rectDraw(x1, y1, x2, y2)}{\\p0}`
          ));
        }
        continue;
      }

      const cutSet = new Set([round(item.start, 2), round(item.end, 2)]);
      for (const m of msgs) {
        cutSet.add(round(Math.max(item.start, m.time), 2));
        cutSet.add(round(Math.min(item.end, m.time + m.duration), 2));
      }
      const cuts = [...cutSet].sort((a, b) => a - b);

      for (let i = 0; i < cuts.length - 1; i++) {
        const s0 = cuts[i];
        const s1 = cuts[i + 1];
        if (s1 - s0 < 0.01) continue;
        const mid = (s0 + s1) / 2;
        const active = msgs.filter(m => m.time <= mid && mid < m.time + m.duration);

        // 从最新消息往回折行堆叠，确保长死亡消息完整显示且按实际行高顶开历史消息
        const rows = [];
        for (let mi = active.length - 1; mi >= 0; mi--) {
          const msg = active[mi];
          const wrapped = wrapTextByUnits(msg.text, innerUnits);
          for (let wi = wrapped.length - 1; wi >= 0; wi--) {
            if (rows.length >= maxRows) break;
            rows.push({ text: wrapped[wi], color: msg.color || item.textColor });
          }
          if (rows.length >= maxRows) break;
        }

        if (item.coverFullBox || rows.length) {
          const bleed = 2;
          const coverTop = item.coverFullBox
            ? y1
            : Math.max(y1, y2 - padY * 2 - rows.length * lineH - bleed);
          out.push(makeDialogueLine(
            2, s0, s1, style, name,
            `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${bgC}\\1a${bgA}\\p1}${rectDraw(x1, coverTop, x2, y2)}{\\p0}`
          ));
        }

        for (let r = 0; r < rows.length; r++) {
          const rowY = y2 - padY - r * lineH;
          const color = hexToAssColor(rows[r].color);
          out.push(makeDialogueLine(
            3, s0, s1, style, name,
            `{\\an1\\pos(${x1 + padX},${rowY})${clip}\\bord0\\shad1\\4c&H000000&\\4a&H40&${fn}\\fs${fs}\\q2\\1c${color}\\1a&H00&}${escapeAssText(rows[r].text)}`
          ));
        }
      }
    }
  }
  return out;
}

/** 剥离所有由画面嵌字生成的 `Dialogue:` 事件（Name 以 `sf-overlay:` 开头），保留 `; SubFabricOverlays:` 注释。 */
export function stripOverlayEvents(assText) {
  if (typeof assText !== 'string' || !assText.includes(OVERLAY_EVENT_PREFIX)) return assText;
  const eol = assText.includes('\r\n') ? '\r\n' : '\n';
  const lines = assText.split(/\r?\n/);
  let section = '';
  let nameIdx = 4;
  let changed = false;
  const kept = [];

  for (const line of lines) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) {
      section = sec[1].toLowerCase();
      kept.push(line);
      continue;
    }
    if (section === 'events') {
      if (/^\s*Format\s*:/i.test(line)) {
        const cols = line.slice(line.indexOf(':') + 1).split(',').map(s => s.trim().toLowerCase());
        const idx = cols.indexOf('name');
        if (idx >= 0) nameIdx = idx;
      } else if (/^\s*Dialogue\s*:/i.test(line)) {
        const body = line.slice(line.indexOf(':') + 1);
        const parts = body.split(',');
        const nameVal = (parts[nameIdx] || '').trim();
        if (nameVal.startsWith(OVERLAY_EVENT_PREFIX)) {
          changed = true;
          continue;
        }
      }
    }
    kept.push(line);
  }
  return changed ? kept.join(eol) : assText;
}

/** 将 `; SubFabricOverlays:` 元数据编译并注入到 ASS `[Events]` 末尾（幂等：先剥离旧的 `sf-overlay:` 行）。 */
export function injectOverlaysIntoAss(assText) {
  if (typeof assText !== 'string' || (!assText.includes(OVERLAY_META_KEY) && !assText.includes(OVERLAY_EVENT_PREFIX))) {
    return assText;
  }
  const clean = stripOverlayEvents(assText);
  const items = parseOverlaysFromAss(clean);
  if (!items.length) return clean;

  const { playResX, playResY, defaultStyle, fallbackFont } = parseScriptMetrics(clean);
  const extraLines = compileOverlaysToAssLines(items, playResX, playResY, defaultStyle, fallbackFont);
  if (!extraLines.length) return clean;

  const eol = clean.includes('\r\n') ? '\r\n' : '\n';
  if (/^\s*\[Events\]\s*$/im.test(clean)) {
    const tail = clean.endsWith('\n') || clean.endsWith('\r') ? '' : eol;
    return clean + tail + extraLines.join(eol) + eol;
  }
  const header = [
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...extraLines,
  ].join(eol);
  const tail = clean.endsWith('\n') || clean.endsWith('\r') ? eol : eol + eol;
  return clean + tail + header + eol;
}
