/**
 * LLM 回复的「文本卫生 + 解析」纯工具 —— 不碰 fs / 网络 / 配置, 可单测。
 *
 * 为什么单独成模块（用户报"翻译会失效但从来定位不到"）：
 *  ① **思维链**：推理模型（DeepSeek-R1 / QwQ / GLM-Z1 / Qwen3-thinking…）会在正文前塞
 *     ` thinking…<｜end▁of▁thinking｜>`。不剥掉的话，下面"取第一个 JSON 数组"会被思考过程里的**示例数组**带偏，
 *     而逐行兜底又会把思考行当成译文行 → 行数不符 → 批次失败，报错还只有 120 字，看不出原因。
 *  ② **取 JSON 不能"首个 [ 到末个 ]"**：回复里常出现句尾补充说明（含 `[` 或 `]`）、
 *     数组里嵌字符串等；这里改成**平衡扫描**（带字符串/转义感知），只取第一个**完整闭合**的数组。
 *  ③ **逐行兜底**要顺带吃掉思考行、编号行、代码块围栏、"好的/以下是"之类的寒暄。
 */

'use strict';

/** 剥掉思维链：<think>/<thinking>/<reasoning>/<analysis> 块（含未闭合的截断态）与 ```think 围栏 */
function stripReasoning(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/<(think|thinking|reasoning|analysis|thought)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  // 部分推理网关把开头 <think> 注入提示模板，正文只剩孤立闭合标签（reasoning...</think>\n[...]）
  s = s.replace(/^[\s\S]*?(?:<\/(?:think|thinking|reasoning|analysis|thought)\s*>|<｜end▁of▁thinking｜>)/i, '');
  s = s.replace(/```(?:think|thinking|reasoning|analysis)\b[\s\S]*?(?:```|$)/gi, '');
  // 去掉零宽/BOM 之类看不见的字符，免得干扰首字符判断
  return s.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

/** 判断回复里是否"看起来有思维链"（给诊断用：没剥到但模型明显在思考） */
function looksLikeReasoning(text) {
  return /<(think|thinking|reasoning|analysis|thought)\b/i.test(String(text || ''))
      || /```(?:think|thinking|reasoning|analysis)\b/i.test(String(text || ''));
}

/**
 * 从任意文本里抠出**第一个完整闭合的 JSON 数组**（字符串/转义感知）。
 * 找不到闭合的（被 max_tokens 截断）→ 返回 null。
 */
function extractJsonArray(text, fromIndex = 0) {
  const s = String(text == null ? '' : text);
  const start = s.indexOf('[', fromIndex);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function parseJsonArrayFrom(src) {
  let pos = 0;
  while (pos < src.length) {
    const idx = src.indexOf('[', pos);
    if (idx < 0) return null;
    const cand = extractJsonArray(src, idx);
    if (!cand) return null;
    try {
      const v = JSON.parse(cand);
      if (Array.isArray(v)) return v;
    } catch {}
    pos = idx + 1;
  }
  return null;
}

/** 文本 → 数组。先剥思维链、再剥 ```json 围栏、再平衡扫描；失败返回 null。 */
function parseJsonArray(text) {
  const cleaned = stripReasoning(text);
  if (!cleaned) return null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fence) {
    const v = parseJsonArrayFrom(fence[1].trim());
    if (v) return v;
  }
  return parseJsonArrayFrom(cleaned);
}

const CHATTY_RE = /^\s*(好的|当然|以下是|下面是|翻译如下|这是|注意|说明|所以|首先|Sure|Here|The |Output|Translations|OK\b)/i;

/**
 * 剥掉**误当正文存下来的 JSON 数组外壳**。只对"整串就是一个 JSON 字符串数组"生效，
 * 普通译文一律原样返回。
 *
 * 为什么需要：用户报「新稿件的角色里出现台词」—— 查出 4 条译文的正文是
 * `["译文1","译文2",…]` 这种**原样的 JSON 数组字符串**，被 walkSubtitle 写进了 ASS，
 * 于是行首那个 `["…` 被 `speakerTextTagOf` 当成 `[角色名]` 读走了，角色栏里就列出台词。
 * 顺带说明：**不要**只看"有没有方括号"就剥——译文本身可能合法地含 `[` `]`，
 * 所以这里要求整串能被 JSON.parse 成"字符串数组"才动手。
 */
function unwrapJsonArrayString(v) {
  const s = String(v == null ? '' : v).trim();
  if (s.length < 4 || s[0] !== '[' || s[s.length - 1] !== ']') return String(v == null ? '' : v);
  let parsed;
  try { parsed = JSON.parse(s); } catch { return String(v == null ? '' : v); }
  if (!Array.isArray(parsed)) return String(v == null ? '' : v);
  const parts = parsed.map(x => String(x == null ? '' : x).trim()).filter(Boolean);
  // 空数组、或元素不是字符串（数字/对象/嵌套数组）→ 不是我们认识的那种外壳，不动
  if (!parts.length || parsed.some(x => typeof x !== 'string')) return String(v == null ? '' : v);
  return parts.join(' ');
}

/**
 * 解析模型回复 → 与输入等行数的字符串数组（解析不出来返回 null）。
 * 容忍三种常见形态：① 标准 JSON 数组 ② ```json 围栏 ③ **逐行纯文本**（模型无视 JSON 要求直接吐译文行）。
 *
 * ⚠ 两个必须"带上 n"来判断的点（踩过的坑）：
 *  · 引号剥离不能无条件做 —— 模型按 ①②返回普通数组时，`JSON.parse` 已经把引号去掉了；
 *    而 ③ 才是"字符串里带着 `"…"`"，那种情况下面用 `parseJsonArray(line)` 按**数组元素**处理。
 *  · JSON 数组**是结构化回复**，绝不能落进"逐行兜底"按整行取。模型的数组元素数比输入行数多
 *    是完全正常的（一条输入含 2~4 句 → 它给 2~4 条译文），此时应把元素**并入**结果并按 n 校验；
 *    按整行取就会把 `["a","b","c","d"]` 原样当成一句译文存下去（本次的真实 bug）。
 */
/* ── 编号输入 ────────────────────────────────────────────────
 * 给每行加「序号. 」再送给模型。只靠换行分隔时，模型很容易把两行合成一句
 * （尤其是连续的叙述性台词），行数一少整批就判失败 —— 提示词再怎么写都压不住。
 * 有显式序号后，「第 3 行」成了可锚定的位置，缺号/重复号必须拒绝，不能按位置补齐。
 * 同一思路见 Cerlancism/chatgpt-subtitle-translator 的 prefixNumber。 */
function numberLines(texts) {
  const list = Array.isArray(texts) ? texts : [];
  return list.map((t, i) => `${i + 1}. ${String(t == null ? '' : t)}`);
}

/* ── 降批阶梯 ────────────────────────────────────────────────
 * 一批失败后要缩小批次重来。旧实现是死板折半（100→50→25→13→7→4→2→1），
 * 每档都要付一次完整请求时间（实测 100 行约 90 秒），失败时特别亏。
 * 这里一次跳到 1/3 左右的一档：100→25→6→1，用更少的失败请求换更小的批次，
 * 而小批次本来就更容易守住逐行对齐。档位取自上面那个项目的 batchSizes 思路。 */
const BATCH_LADDER = [100, 50, 25, 12, 6, 3, 1];
function nextBatchSize(n) {
  const v = Math.floor(Number(n) || 0);
  if (v <= 1) return 1;
  const target = Math.floor(v / 3);            // 至少砍到 1/3，比折半更狠
  for (const s of BATCH_LADDER) if (s <= target) return s;
  return Math.max(1, target);
}

/** 批量译文必须同时返回序号和原文，防止漏行后重新编号仍凑够行数。 */
function parseTranslationReply(text, texts) {
  const sources = texts.map(value => String(value == null ? '' : value));
  const records = parseJsonArray(text);
  if (records && records.every(record => record && !Array.isArray(record) && typeof record === 'object')) {
    if (records.length !== sources.length) return null;
    const output = new Array(sources.length);
    for (const record of records) {
      const index = record.id - 1;
      if (!Number.isInteger(record.id) || index < 0 || index >= sources.length || output[index] !== undefined
        || record.source !== sources[index] || typeof record.translation !== 'string'
        || (sources[index].trim() && !record.translation.trim())) return null;
      output[index] = unwrapJsonArrayString(record.translation);
    }
    return output;
  }
  // 单句没有跨行错位风险，保留既有服务商的纯文本和字符串数组兼容。
  if (sources.length !== 1) return null;
  const output = parseLineArrayReply(text, 1);
  return output && (!sources[0].trim() || output[0].trim()) ? output : null;
}

function parseLineArrayReply(text, n) {
  const arr = parseJsonArray(text);
  if (arr) {
    // 元素数正好 → 直接用（最常见）
    if (arr.length === n) return arr.map(v => unwrapJsonArrayString(v));
    // 元素数与输入行不相等（例如模型把两行合并进单个带换行的元素，或夹了空元素）→ 按换行摊平再核对 n
    if (arr.length !== n) {
      const flat = [];
      for (const v of arr) {
        for (const p of String(v == null ? '' : v).split('\n')) {
          const t = p.trim();
          if (t) flat.push(t);
        }
      }
      if (flat.length === n) return flat.map(unwrapJsonArrayString);
    }
    // 元素比输入行少、或拆完仍对不齐 → 交给下面的逐行兜底再试
  }

  let s = stripReasoning(text);
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1];

  /* 按序号取回：输入是「1. …」编号的，模型多半也照着编号输出。
     只要有 1..n 的完整编号，就**按序号归位** —— 即使模型顺序有偏移也能对齐，
     这是编号输入带来的额外好处。编号有歧义则拒绝整批。 */
  const numbered = parseNumberedReply(s, n);
  if (numbered) return numbered;
  // 编号已出现但校验失败时，不能丢掉编号再按位置收下同样多的行。
  if (/^\s*\d{1,4}\s*[.、):：]/m.test(s)) return null;

  /* keepBlank = 空行是否算作一行译文。
   * 提示词第 5 条要求「原文为空的行输出空行」，合规回包里就会出现空行；
   * 旧实现在这里无条件 `if (!line) continue` 把空行丢掉，于是行数少 1 → 整批判 format
   * → 严格提示词重试（还是丢）→ 拆半（空行仍在某一半）→ 一路失败。
   * 现象就是「含空行的批次必挂、不含的必过」，用户两篇稿件都复现过。 */
  const walk = (keepBlank) => {
    const out = [];
    for (let line of s.split(/\r?\n/)) {
      line = line.trim();
      if (!line) { if (keepBlank) out.push(''); continue; }        // ← 空行占位，别丢
      if (line === '[' || line === ']') continue;
      if (/^[\[\]{},]+$/.test(line)) continue;                    // 只有括号/逗号的碎片行
      /* ⚠ 顺序很重要：**先**试 JSON 数组，**再**剥引号。
       *  反过来会把 `["译文1","译文2"]` 的外层引号剥掉、露出非法 JSON，
       *  于是数组元素取不出来、这行被当整句译文 —— 就是本次的 bug。 */
      const lineArr = parseJsonArray(line);
      if (lineArr && lineArr.length) {
        for (const v of lineArr) {
          const t = String(v == null ? '' : v).replace(/^\s*\d+\s*[.、):：]\s*/, '').trim();
          if (t && !chattyLine(t)) out.push(unwrapJsonArrayString(t));
        }
        continue;
      }
      line = line.replace(/^\s*\d+\s*[.、):：]\s*/, '');           // "1. " / "2)" 编号
      line = line.replace(/^["'“”‘’]|["'“”‘’]$/g, '').trim();      // 行首尾引号
      if (!line || chattyLine(line)) continue;
      out.push(unwrapJsonArrayString(line));
    }
    return out;
  };

  /* 先按「空行也算一行」解析；只裁到**刚好够 n 行**为止 ——
     从尾部裁、再从头部裁，中间的空行一律保留（那正是空原文行对应的占位）。
     这样 `\na\nb\n\n`(n=2) 能裁成 [a,b]，而全空回包 `\n\n\n`(n=3) 也能得到 3 个空串。 */
  const keep = walk(true);
  while (keep.length > n && !keep[keep.length - 1]) keep.pop();
  while (keep.length > n && !keep[0]) keep.shift();
  if (keep.length === n) return keep;

  // 回退到「不保留空行」的旧口径：多数回包本来就没有空行，两条路结果相同
  const dropped = walk(false);
  return dropped.length === n ? dropped : null;
}

/** 从「1. 译文」这种带序号的回包里按序号归位。要求 1..n 全部出现且非空判断交给上层。
 *  序号只认行首，且必须在 1..n 范围内并恰好出现一次。 */
function parseNumberedReply(text, n) {
  const map = new Map();
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const m = /^\s*(\d{1,4})\s*[.、):：]\s*(.*)$/.exec(raw);
    if (!m) continue;
    const idx = Number(m[1]);
    if (!(idx >= 1 && idx <= n) || map.has(idx)) return null;
    map.set(idx, unwrapJsonArrayString(String(m[2]).trim()));
  }
  if (map.size !== n) return null;
  const out = [];
  for (let i = 1; i <= n; i++) out.push(map.get(i));
  return out;
}

function chattyLine(line) {
  const t = String(line || '').trim();
  if (!t) return true;
  if (CHATTY_RE.test(t)) return true;
  // 纯英文说明行(如 "Here are the translations:")：整行不含中日韩文字且以冒号结尾
  if (!/[\u3400-\u9fff]/.test(t) && /[:：]$/.test(t)) return true;
  return false;
}

/**
 * 标点对密度合理性（分句用）—— 防小模型"每个词后面都加逗号"这种灾难：
 * 正常英语大约每 8~15 词一个句读；>1/3 词带标点、或出现连续 ≥4 个逗号，判为异常。
 */
function punctPairsSane(pairs, wordCount) {
  const list = Array.isArray(pairs) ? pairs : [];
  if (!list.length || !(wordCount > 0)) return false;
  if (list.length / wordCount > 0.34) return false;
  let run = 0;
  let prevIdx = -2;
  for (const [i, p] of list) {
    if (p === ',' && i === prevIdx + 1) run++;
    else run = p === ',' ? 1 : 0;
    if (run >= 4) return false;
    prevIdx = i;
  }
  return true;
}

/** 错误分类（重试策略按它分流）：网络/限流 → 退避重试；截断 → 直接拆批；内容不合规 → 换策略 */
class LlmError extends Error {
  constructor(message, kind, meta) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind || 'unknown';        // net | rate | timeout | http | truncated | empty | format | unknown
    Object.assign(this, meta || {});
  }
}

/* ── 翻译批量大小（用户可调：「全局设置 → 字幕翻译 → 每批行数」）──────────────
 * 语义 = "一次请求最多带几行给 LLM"。批越大请求越少，但"返回行数必须等于输入行数"
 * 这条对齐要求越容易整批翻车（小模型少给/多给一行），也更容易被 max_tokens 截断后整批拆半重来。
 * 失败时仍有自动拆半兜底，所以这个值只是"期望规模"。 */
const BATCH_MIN = 5;
const BATCH_MAX = 100;
const BATCH_DEFAULT = 25;
function clampBatchSize(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return BATCH_DEFAULT;
  return Math.max(BATCH_MIN, Math.min(BATCH_MAX, n));
}

/** 把一个数组按 size 切成若干块（翻译分批用；纯函数, 便于单测边界） */
function planChunks(items, size) {
  const list = Array.isArray(items) ? items : [];
  const n = clampBatchSize(size);
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/* ── 采样温度 / 上下文行数（全局设置 → 模型设置 → LLM 子视图里的两项）──────────
 * 设计稿把这两项摆在"模型"与"调用参数"两栏里。接线口径：
 *   · temperature —— 直接进请求体（原来写死 0.3）。范围 0~2，越界夹回。
 *   · contextRows —— 每批**额外**送前面 N 行"原文 + 已定译文"作参考，让模型接着上文译。
 *     参考行**不参与译文行数校验**（回复仍然只对应待翻的行），所以它只影响提示词长度，
 *     不会让 parseTranslationReply 的等行数校验失配 —— 这是这条功能最容易出错的地方。
 *     0 = 不带上文（= 旧行为）。默认 0，只有用户显式设置才带上文。 */
const TEMP_MIN = 0, TEMP_MAX = 2, TEMP_DEFAULT = 0.3;
const CTX_MIN = 0, CTX_MAX = 200, CTX_DEFAULT = 0;

function clampTemperature(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return TEMP_DEFAULT;
  return Math.max(TEMP_MIN, Math.min(TEMP_MAX, n));
}

function clampContextRows(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return CTX_MIN;
  return Math.max(CTX_MIN, Math.min(CTX_MAX, n));
}

/** 拼给模型的待翻译正文。带上下文时把参考行放在**同一个 user 消息**里、用显式标记隔开。
 *  ⚠ 字符串里"待翻译的行数"必须仍然等于 texts.length —— 调用方按它校验译文行数。 */
function buildTranslateUserMessage(texts, refs, bindSources = false) {
  const list = (Array.isArray(texts) ? texts : []).map(t => String(t == null ? '' : t));
  const body = bindSources
    ? JSON.stringify(list.map((text, i) => ({ id: i + 1, source: String(text == null ? '' : text) })))
    : numberLines(list).join('\n');   // 编号输入：每行带「序号. 」，便于逐行对齐
  const r = (Array.isArray(refs) ? refs : []).filter(x => x && (x.text || x.zh));
  if (!r.length) return body;
  const ctx = r.map(x => `${String(x.text == null ? '' : x.text)}\t=> ${String(x.zh == null ? '' : x.zh)}`).join('\n');
  return `[[前文参考（已有译文，不要翻译、不要输出）]]\n${ctx}\n[[以下 ${list.length} 行才是本次要翻译的内容]]\n${body}`;
}

/** 带上下文的批次切分：每批 = { idxs, refs }。
 *  refs 是该批**前面**最多 ctx 行里"已有译文"的那些（原文 + 译文），供模型接上文。 */
function translationRefs(items, start, ctx, lines = null) {
  const c = clampContextRows(ctx), refs = [];
  for (let k = Math.max(0, start - c); k < start; k++) {
    const it = items[k];
    const zh = lines ? lines[k] : it && (it.zh != null ? it.zh : it.translation);
    if (zh) refs.push({ text: it && it.text, zh });
  }
  return refs;
}

function planJobs(items, size, ctx, pendingIdxs = null) {
  const list = Array.isArray(items) ? items : [];
  const n = clampBatchSize(size);
  const indices = pendingIdxs || list.map((_, i) => i);
  const out = [];
  for (let i = 0; i < indices.length; i += n) {
    const idxs = indices.slice(i, i + n);
    const refs = translationRefs(list, idxs[0], ctx);
    out.push({ idxs, refs });
  }
  return out;
}

/* ── 中文译文的标点归一化 ────────────────────────────────────────
 * 中文译文以空格断行。全角 ，、。 和半角 , . ; : ! ? 作为断行点，保留数字内的分隔符。
 * 这是"外部文本(LLM 译文 / ASR)入库前"的统一口径 —— 用户手动编辑不走这里。
 *
 * 为什么单独抽成一个函数: 这条规则以前散在 server.js 写初稿、main.js 选区重新识别两处,
 * 而**右键「重新翻译」漏了**, 于是那一路径的中文会带回 ，。 (用户报的 bug)。
 * 浏览器侧同款实现在 editor/js/karaoke.js 的 normalizeZhPunctuation ——
 * tests/zh-punct-test.mjs 会断言两者对同一语料输出一致, 防止再次分叉。
 * ──────────────────────────────────────────────────────────── */
// The browser and service use the same token priority. URL punctuation is protected
// inside the address, with trailing sentence punctuation eligible as a break point.
const zhPunctuation = new RegExp([
  /\{\\[^{}]*\}/,
  /(?<![a-z\d])(?:(?:[a-z]\.)+[a-z]\.?|(?:ph\.d|ed\.d|[bm]\.sc|m\.eng|d\.phil|ll\.[bm]|mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|inc|ltd|fig)\.)(?!\.?[a-z\d])/,
  /(?<address>(?<![a-z\d._-])(?:https?:\/\/(?:[a-z\d._~-]+|\[[a-f\d:]+\])|(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,63}(?![a-z\d_-]))(?::\d{1,5})?(?:[/?#][a-z\d._~:\/?#\[\]@!$&'()*+,;=%-]*)?)/,
  /(?<separator>(?<!\d)[,.:]|[,.:](?!\d)|[，、。;!?]|\r?\n)/,
].map(pattern => pattern.source).join('|'), 'gi');

function normalizeZhPunctuation(text) {
  return String(text == null ? '' : text)
    .replace(zhPunctuation, (part, address, separator) =>
      address ? address.replace(/[,.!?;:]+$/, ' ') : separator ? ' ' : part)
    .replace(/\{\\[^{}]*\}|[ \t]*\\N[ \t]*|[ \t]{2,}/g,
      part => part.startsWith('{') ? part : part.includes('\\N') ? '\\N' : ' ')
    .trim();
}

/* ── 粗口星号打码（可选，输入输出均保留星号表达） ────────────────────── */
const STAR_MASK_RE = /\b(fuck(?:ing|ed|er|ers|s)?|shit(?:ty|ting|s)?|bitch(?:es|ing)?|asshole(?:s)?|bastard(?:s)?|damn(?:ed|it)?|motherfuck(?:er|ing)?|cock(?:s)?|dick(?:s)?|pussy|cunt(?:s)?|slut(?:s)?|whore(?:s)?|nigger(?:s)?|faggot(?:s)?|retard(?:ed|s)?|kill\s+yourself|suicide|rape(?:d|s)?)\b/gi;
const STAR_MASK_TRANSLATE_NOTE = '【星号打码】输入中的星号词（如 ****）已做文明屏蔽，请在对应译文位置保留星号表达（如 ***），不要还原或补全原词。';
const STAR_MASK_RESEG_NOTE = '输入中若出现星号打码词（如 ****），请原样保留星号词并按正常句法补标点。';

function maskStars(word) {
  return String(word || '').replace(/[^\s]/g, '*');
}

function maskProfanityText(text) {
  const maskedWords = [];
  const masked = String(text == null ? '' : text).replace(STAR_MASK_RE, (m) => {
    const out = maskStars(m);
    maskedWords.push({ original: m, masked: out });
    return out;
  });
  return { text: masked, count: maskedWords.length, maskedWords };
}

function maskProfanityWords(words) {
  const list = Array.isArray(words) ? words : [];
  let count = 0;
  const maskedWords = [];
  const masked = list.map((item) => {
    const w = item && typeof item === 'object' ? String(item.word || '') : String(item || '');
    const res = maskProfanityText(w);
    if (!res.count) return item;
    count += res.count;
    maskedWords.push(...res.maskedWords);
    return item && typeof item === 'object' ? { ...item, word: res.text } : res.text;
  });
  return { words: masked, count, maskedWords };
}

function formatMaskedSummary(maskedWords, limit = 8) {
  const counts = new Map();
  for (const item of Array.isArray(maskedWords) ? maskedWords : []) {
    const orig = String(item?.original || '').trim();
    const mask = String(item?.masked || '').trim();
    if (!orig) continue;
    const key = orig.toLowerCase();
    const prev = counts.get(key);
    if (prev) prev.count++;
    else counts.set(key, { orig, mask, count: 1 });
  }
  const entries = [...counts.values()].sort((a, b) => b.count - a.count || a.orig.localeCompare(b.orig));
  const shown = entries.slice(0, limit).map(e => `${e.orig}→${e.mask}${e.count > 1 ? `×${e.count}` : ''}`);
  const rest = entries.length - shown.length;
  return rest > 0 ? `${shown.join('、')} 等 ${entries.length} 词` : shown.join('、');
}

module.exports = {
  stripReasoning, looksLikeReasoning, extractJsonArray, parseJsonArray,
  parseTranslationReply, parseLineArrayReply, unwrapJsonArrayString, punctPairsSane, chattyLine, LlmError,
  clampBatchSize, planChunks, normalizeZhPunctuation, BATCH_MIN, BATCH_MAX, BATCH_DEFAULT,
  clampTemperature, clampContextRows, buildTranslateUserMessage, planJobs, translationRefs,
  TEMP_MIN, TEMP_MAX, TEMP_DEFAULT, CTX_MIN, CTX_MAX, CTX_DEFAULT,
  numberLines, nextBatchSize, parseNumberedReply, BATCH_LADDER,
  maskProfanityText, maskProfanityWords, formatMaskedSummary, STAR_MASK_TRANSLATE_NOTE, STAR_MASK_RESEG_NOTE,
};
