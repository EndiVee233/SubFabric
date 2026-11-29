/**
 * 语义分句（LLM 补标点 → 按标点切句）—— **所有识别引擎共用**（whisper.cpp / Parakeet /
 * 必剪 / 剪映 / NeMo 多说话人）：断句不再取决于引擎自带的那一套。
 *
 * 背景: 各引擎的断句差异很大 —— whisper(英语)经常整段不给标点，启发式分组(句末标点/
 * 停顿>0.8s/行长兜底)会切出糊成一片的超长行；云端则按自己的 words_per_line 切；
 * Parakeet 给的是基础标点。统一在这里过一遍：LLM 只补标点，切句规则固定。
 *
 * 设计要点（防止 LLM 破坏时间轴对齐）:
 *  - **不让 LLM 改写/重排单词** —— 它会丢词、换词，词一时间戳立刻错位。
 *    只把「编号 词」的清单发给它，让它按原顺序复述并在词尾补标点；
 *    程序校验词序后再映射为标点对，词一个不丢，时间戳天然对齐。
 *  - 【用户报"切在半句上"的根治】**按静音边界切批**（见 planBatches）：
 *    旧实现每 400 词盲切一刀，模型拿到的是**从半句开始、到半句结束**的词表 ——
 *    它看不到后文，必然给最后一个词收个句读，于是每个批次边界附近都多出一个断点。
 *    现在批边界优先落在「词间停顿 > 0.6s」处（那本来就是天然句界），
 *    找不到才放宽到 1200 词上限硬切；提示词也明确告诉它"这是连续语音的中段，首尾可能是半句，别强行断句"。
 *  - 【用户报"逗号也切句导致断句很碎"】**切句只认句末标点**（. ? ! …），
 *    逗号降级为"行内停顿"；只有当一整行超过 30 词 / 10 秒时才用逗号**软折**。
 *    想恢复旧行为（遇到逗号就切）：settings.json 里设 `resegSplitOnComma: true`。
 *  - **整段没有词级时间的不能丢**：有些引擎的某几段只有 text、`words` 是空的（典型是
 *    multitalker.py 拿不到词级时间时的兜底段）。这种段用整句当「一个词」补进词表（时间取
 *    [start, end]），否则 flattenWords 会把它整段吃掉 —— 分句这一步绝不能减少文本。
 *  - 极短碎片(<2词且<1s)并入下一句，免得「uh,」这种独行闪一下就没了。
 *  - **单批失败不拖垮整步**：某批（大喊大叫、标点给得过密的段落）几轮都做不出来时，不抛错结束整条流水线 ——
 *    只放弃这批（这些词不加标点、按停顿兜底），其余批次照常做完；只有**所有**批次都没成（模型配错/不可用）
 *    才抛错。另有一道抢救：密度异常时先"只保留句末标点"重判一次（逗号全丢往往就正常了）。
 *  - **断点续跑**：每批成功就通过 opts.saveCheckpoint 落盘，重试/服务重启后按词表指纹跳过做过的批次 ——
 *    1.2 万词 = 52 批，重跑一遍要几分钟、几十次模型调用，不能每次重试都从头来。
 *  - 防小模型抽风: 标点密度合理性校验（每词都加逗号 → 判失败重试/拆批），见 llm-text.js 的 punctPairsSane。
 *  - 输出被 max_tokens 截断（finish_reason=length）→ **直接拆批**（换同样提示词重试必然再失败）。
 *
 * 本模块保持纯净（不碰 fs / 子进程 / 网络），chat 函数由调用方注入 —— 可单测。
 */
'use strict';

const { punctPairsSane, LlmError } = require('./llm-text.js');

/** LLM 允许返回的标点 */
const SENT_PUNCT = new Set([',', '.', '?', '!', '…']);
const EXTREME_PUNCT = new Set([...SENT_PUNCT, ';', ':', '—', '–']);

/** 句末标点：一定切句 */
const SENT_END_RE = /[.?!…]$/;
const EXTREME_END_RE = /[,.;:?!…—–]$/;
/** 句内停顿：只在整行过长时用来软折（逗号/分号/破折号） */
const SOFT_END_RE = /[,;:—–]$/;

const RESeg_BATCH_MAX = 1200;    // 单批词数上限（旧实现是 400 盲切）
const RESeg_BATCH_MIN = 200;     // 攒够这么多词后，遇到停顿就可以收批
const PAUSE_SPLIT = 0.6;         // 视为"天然句界"的词间停顿（秒）
const MAX_WORDS_PER_CUE = 30;    // 单句词数上限（超了软折/硬切）
const MAX_SEC_PER_CUE = 10;      // 单句时长上限
const MIN_SPLIT_WORDS = 40;      // 拆批下限：少于这么多词就别再拆了

/** 首尾剥离用的标点（不含撇号 —— don't / it's 不能拆） */
const STRIP_RE = /^[.,!?;:…—–\-"(){}[\]«»“”«»]+|[.,!?;:…—–\-"(){}[\]«»“”]+$/g;

/** 剥掉一个词 token 首尾的标点；全剥光返回 ''（独立标点 token） */
function cleanWordText(t) {
  return String(t || '').trim().replace(STRIP_RE, '');
}

// 只修复较明确的「小写英文词 + 至少两位数字」粘连（如 got24）；
// 单数字缩写（mp3 / gpt4 / wifi6）、常见专名和大小写混合型号不拆。
const FUSED_WORD_EXCEPTIONS = new Set(['covid19', 'h264', 'h265', 'x264', 'x265']);
function isFusedWordException(token) {
  const core = String(token || '').toLowerCase().replace(/[.,!?;:…]+$/, '');
  return FUSED_WORD_EXCEPTIONS.has(core) || /^(?:iphone|gpt|rtx|gtx)\d+$/.test(core)
    || core === 'win32' || core === 'win64';
}
function fusedEnglishNumberParts(raw) {
  const text = String(raw || '').trim();
  const separated = /^([A-Za-z]+[.!?,])(\d+(?:,\d{3})*(?:\.\d+)?[.,!?;:…]*)$/.exec(text);
  if (separated) return { word: separated[1], number: separated[2] };
  const joined = /^([a-z]{2,})(\d{2,}(?:,\d{3})*(?:\.\d+)?)([.,!?;:…]*)$/.exec(text);
  if (!joined || isFusedWordException(joined[1] + joined[2])) return null;
  return { word: joined[1], number: joined[2] + joined[3] };
}
function repairFusedEnglishNumberText(text) {
  return String(text || '').replace(/\S+/g, token => {
    const match = /^([^A-Za-z0-9]*)(.*)$/.exec(token);
    const parts = fusedEnglishNumberParts(match[2]);
    return parts ? match[1] + parts.word + ' ' + parts.number : token;
  });
}

/** 修复 ASR 融合 token。带词级时间时按字符占比估算拆分边界；
 *  无词级时间时只补正文空格，不伪造词级时间。融合词没有内部时间戳，边界只能近似。 */
function repairFusedEnglishNumbers(segs) {
  let changed = false;
  const out = (segs || []).map((s) => {
    const sourceWords = (s && Array.isArray(s.words)) ? s.words : null;
    if (!sourceWords || !sourceWords.length) {
      const text = repairFusedEnglishNumberText(s && s.text);
      if (text === (s && s.text)) return s;
      changed = true;
      return { ...s, text };
    }
    let segmentChanged = false;
    const words = [];
    for (const w of sourceWords) {
      if (!w) continue;
      const parts = fusedEnglishNumberParts(w.word);
      if (!parts) { words.push(w); continue; }
      const start = Number(w.start), end = Number(w.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) { words.push(w); continue; }
      const ratio = parts.word.length / (parts.word.length + parts.number.replace(/[.,!?;:…]+$/, '').length);
      const splitAt = start + (end - start) * ratio;
      words.push({ ...w, word: parts.word, end: splitAt });
      words.push({ ...w, word: parts.number, start: splitAt });
      segmentChanged = changed = true;
    }
    if (!segmentChanged) return s;
    return { ...s, text: words.map(w => w.word).join(' '), words };
  });
  return changed ? out : (segs || []);
}

/** 把 asr.json 的 segments 摊平成词序列。
 *  独立标点 token（whisper 有时把 "." 单独切一段）直接丢掉，
 *  其时间并入前一个词（前词 end 延到标点 end）。
 *  **整段没有 words 但有 text**（multitalker 的兜底段 / 云端某句没给词级时间）时，
 *  用整句当「一个词」补进来 —— 宁可切不细，也不能把这段文本丢掉。 */
function trailingPunctuation(token, marks) {
  const match = String(token || '').match(/([,.;:?!…—–]+)(?:["'”’»\])}]*)$/);
  if (!match) return '';
  const mark = [...match[1]].reverse().find(p => marks.has(p));
  return mark === '…' ? '.' : (mark || '');
}

function flattenWords(segs, extreme = false) {
  const words = [];
  for (const s of (segs || [])) {
    const before = words.length;
    for (const w of (s && s.words) || []) {
      if (!w) continue;
      const c = cleanWordText(w.word);
      const punct = extreme ? trailingPunctuation(w.word, EXTREME_PUNCT) : '';
      if (!c) {
        if (words.length) {
          const prev = words[words.length - 1];
          prev.end = Math.max(prev.end, w.end);
          if (punct) prev.punct = punct;
        }
        continue;
      }
      words.push({ word: c, start: w.start, end: w.end, ...(punct ? { punct } : {}) });
    }
    if (words.length !== before) continue;                 // 这段有词级时间, 正常走
    const text = cleanWordText((s && s.text) || '');       // 只有标点的段不算内容, 丢掉无妨
    const start = Number(s && s.start), end = Number(s && s.end);
    if (!text || !(end > start)) continue;
    if (!extreme) { words.push({ word: text, start, end }); continue; }
    // Text-only ASR has block timing. Use character offsets to place cue boundaries and
    // keep these internal estimates out of exported word timings.
    const body = String(s.text).trim();
    const timeAt = offset => start + (end - start) * offset / body.length;
    for (const token of body.matchAll(/\S+/g)) {
      const word = cleanWordText(token[0]);
      const punct = trailingPunctuation(token[0], EXTREME_PUNCT);
      const endAt = timeAt(token.index + token[0].length);
      if (word) words.push({ word, punct, start: timeAt(token.index), end: endAt, textBlock: s });
      else if (punct && words.length > before) Object.assign(words.at(-1), { punct, end: endAt });
    }
  }
  return words;
}

/** 兼容解析旧版 JSON 标点对 → 合法的 [[idx, punct], …]（升序、去重、范围校验）。
 *  默认纯文本格式由 parsePunctTextReply 解析；这里保留 JSON 仅用于旧模型/缓存兼容。 */
function parsePunctReply(content, n, marks = SENT_PUNCT) {
  const { parseJsonArray } = require('./llm-text.js');
  const arr = parseJsonArray(content);
  if (!Array.isArray(arr)) return null;
  const seen = new Map();
  for (const it of arr) {
    if (!Array.isArray(it) || it.length < 2) continue;
    const i = Number(it[0]);
    const p = String(it[1] || '').trim();
    if (!Number.isInteger(i) || i < 0 || i >= n) continue;
    if (!marks.has(p)) continue;
    if (!seen.has(i)) seen.set(i, p === '…' ? '.' : p);   // 省略号按句号切
  }
  if (!seen.size) return null;
  return [...seen.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * 解析模型直接返回的「原词 + 标点」纯文本。
 *
 * 这是分句的首选格式：模型只需把输入词按原顺序复述一遍，并在词后补
 * `, . ? !`，程序再按词序映射回逐词时间轴。JSON 标点对仍由
 * parsePunctReply 兼容解析，便于旧模型/缓存平滑过渡。
 */
function parsePunctTextReply(content, words, lo, hi, marks = SENT_PUNCT) {
  const { stripReasoning } = require('./llm-text.js');
  let text = stripReasoning(content);
  text = text.replace(/```(?:text|plaintext|markdown)?/gi, '').replace(/```/g, '').trim();
  if (!text) return null;
  const src = (words || []).slice(lo, hi);
  if (!src.length) return null;

  const clean = (token) => String(token || '')
    .replace(/^[.,!?;:…—–\-"'“”‘’(){}\[\]«»]+/, '')
    .replace(/[.,!?;:…—–\-"'“”‘’(){}\[\]«»]+$/, '')
    .toLowerCase();
  const tokens = text.match(/\S+/g) || [];
  const pairs = [];
  let si = 0;
  for (let oi = 0; oi < tokens.length; oi++) {
    let token = tokens[oi];
    // 容忍模型顺手保留输入编号："12. word" / "12 word"。
    token = token.replace(/^\d+[.):、：-](?=\S)/, '');
    if ((/^\d+$/.test(token) || /^\d+[.):、：-]$/.test(token))
      && si < src.length && Number(token.replace(/[.):、：-]$/, '')) === lo + si) continue;
    // 独立标点 token 贴回前一个词；模型偶尔会把句号单独换行。
    if ([...token].every(mark => marks.has(mark))) {
      if (si > 0) pairs.push([lo + si - 1, trailingPunctuation(token, marks)]);
      continue;
    }
    if (si >= src.length) return null;
    const expected = clean(src[si].word);
    if (marks === EXTREME_PUNCT && clean(token) !== expected) {
      // Recover joined output such as "Wait,go!" only if the prefix is the exact source word.
      const cut = [...token.matchAll(/[,.;:?!…—–]+(?=\p{L}|\d)/gu)]
        .find(mark => clean(token.slice(0, mark.index)) === expected);
      if (cut) {
        const next = cut.index + cut[0].length;
        tokens.splice(oi + 1, 0, token.slice(next));
        token = token.slice(0, next);
      }
    }
    if (clean(token) !== expected) return null;
    const p = trailingPunctuation(token, marks);
    if (p) pairs.push([lo + si, p]);
    si++;
  }
  if (si !== src.length || !pairs.length) return null;
  // 同一个词若同时出现尾随和独立标点，保留第一次出现的标点。
  const seen = new Map();
  for (const [i, p] of pairs) if (!seen.has(i)) seen.set(i, p);
  return [...seen.entries()].sort((a, b) => a[0] - b[0]);
}

/** 把标点贴回词上（词尾直接拼，"pearl" → "pearl,"） */
function applyPunct(words, pairs, extreme = false) {
  for (const [i, p] of (pairs || [])) {
    if (words[i]) {
      if (extreme) words[i].punct = p;
      else words[i].word += p;
    }
  }
  if (extreme) for (const w of words) if (w.punct) w.word += w.punct;
  return words;
}

/**
 * 按「静音边界」切批 —— 这是"切在半句上"的根治点。
 *  ① 攒够 RESeg_BATCH_MIN 个词后，遇到 > PAUSE_SPLIT 的停顿就收批（天然句界）；
 *  ② 一直没停顿（连续口播）就到 RESeg_BATCH_MAX 硬切；
 *  ③ 尽量把硬切点回退到本批内**最后一个停顿**处（回退不超过 1/4 批），
 *     实在没有停顿才切在词中间。
 * 返回 [[lo, hi), …] 全局词序号区间。
 */
function planBatches(words) {
  const n = (words || []).length;
  const out = [];
  if (!n) return out;
  const gapAt = (i) => (i + 1 < n) ? (words[i + 1].start - words[i].end) : Infinity;
  let lo = 0;
  for (let i = 0; i < n; i++) {
    const len = i + 1 - lo;
    const atEnd = i === n - 1;
    const pause = gapAt(i) > PAUSE_SPLIT;
    if (atEnd) { out.push([lo, i + 1]); break; }
    if (len >= RESeg_BATCH_MAX) {
      // 硬切前回退到本批内最后一个停顿（最多回退 1/4 批），避免切在句子中间
      let cut = i;
      const floor = Math.max(lo + Math.floor(len * 0.75), lo + 1);
      for (let k = i; k >= floor; k--) { if (gapAt(k) > PAUSE_SPLIT) { cut = k; break; } }
      out.push([lo, cut + 1]);
      i = cut;
      lo = cut + 1;
      continue;
    }
    if (pause && len >= RESeg_BATCH_MIN) { out.push([lo, i + 1]); lo = i + 1; }
  }
  return out;
}

/**
 * 切句规则（新）: 句末标点(./?/!)一律切；停顿>0.8s 切。
 * 逗号**不再**产生新句 —— 只在一整行过长时用于软折（见 softFold）。
 * opts.splitOnComma === true 恢复旧行为（遇到逗号也切），供 settings 回退。
 */
function groupResegWords(words, opts) {
  const splitOnComma = !!opts?.splitOnComma;
  const endMark = opts?.extreme ? EXTREME_END_RE : SENT_END_RE;
  const raw = [];
  let cur = [];
  for (const w of (words || [])) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      const gap = w.start - prev.end;
      // Text-only blocks have estimated positions, so use the shorter pause threshold
      // only for measured word timings. Allow for floating-point roundoff at 0.5 s.
      const splitForPause = opts?.extreme && !w.textBlock ? gap > 0.5 + 1e-9 : gap > 0.8;
      const split = endMark.test(prev.word)
        || prev.textBlock !== w.textBlock
        || splitForPause
        || (splitOnComma && /,$/.test(prev.word));
      if (split) { raw.push(cur); cur = []; }
    }
    cur.push(w);
  }
  if (cur.length) raw.push(cur);
  // 长行软折：优先在逗号处折，折不动才按词数/时长硬折
  const out = [];
  for (const g of raw) for (const part of softFold(g)) out.push(part);
  return out;
}

/** Reserve the entire last sentence before display wrapping or merging tiny fragments. */
function reserveLastSentence(words, onCarry) {
  let start = words.length - 1;
  while (start > 0) {
    const prev = words[start - 1];
    if (SENT_END_RE.test(prev.word) || words[start].start - prev.end > 0.8) break;
    start--;
  }
  onCarry(words.length ? groupsToSegments([words.splice(start)]) : []);
}

/** Very short inputs bypass the LLM. Their original cue boundaries remain available. */
function shortInput(segments, onCarry) {
  if (!onCarry) return segments;
  let start = Math.max(0, segments.length - 1);
  while (start > 0) {
    const prev = segments[start - 1];
    if (SENT_END_RE.test(String(prev.text || '').trim()) || segments[start].start - prev.end > 0.8) break;
    start--;
  }
  onCarry(segments.slice(start));
  return segments.slice(0, start);
}

/** 把过长的组折成多段：30 词 / 10 秒以内为一段；折点优先取段内最后一个逗号 */
function softFold(group) {
  const g = group || [];
  if (!g.length) return [];
  const dur = g[g.length - 1].end - g[0].start;
  if (g.length <= MAX_WORDS_PER_CUE && dur <= MAX_SEC_PER_CUE) return [g];
  // 找第一个"越界点"（超过词数或时长的位置）—— cut 是**新段的起点**，所以 head 最多 MAX_WORDS_PER_CUE 个词
  let cut = g.length;
  for (let i = 0; i < g.length; i++) {
    if (i + 1 > MAX_WORDS_PER_CUE || (g[i].end - g[0].start) > MAX_SEC_PER_CUE) { cut = i; break; }
  }
  if (cut >= g.length) return [g];
  // 从越界点往前找最后一个逗号（至少保留 50% 的段长），把折点放在那里
  let at = -1;
  for (let k = cut - 1; k >= Math.floor(cut / 2); k--) {
    if (SOFT_END_RE.test(g[k].word)) { at = k; break; }
  }
  let split = at >= 0 ? at + 1 : cut;
  // 硬折时把紧挨着的数字和计数单位留在同一行，例如「24 subscribers」。
  if (split > 1 && /^\d+(?:,\d{3})*(?:\.\d+)?$/.test(g[split - 1].word)
      && /^(?:views?|subscribers?|likes?|followers?|comments?|seconds?|minutes?|hours?|days?|years?|percent)\b/i.test(g[split].word)
      && g[split].start - g[split - 1].end <= 0.25) {
    split--;
  }
  const head = g.slice(0, split);
  const tail = g.slice(split);
  if (!head.length || !tail.length) return [g];
  return [head].concat(softFold(tail));
}

const textSentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const textWords = new Intl.Segmenter(undefined, { granularity: 'word' });

/** 只有块级时间的转录：用原文句读与长行规则分句，在本块内按文字位置估算句级时间。 */
function resegTextOnly(segs, { splitOnComma = false } = {}) {
  const out = [];
  for (const seg of segs || []) {
    const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
    const start = Number(seg.start), end = Number(seg.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const timeAt = index => index === text.length ? end : start + (end - start) * (index / text.length);
    for (const { segment, index } of textSentences.segment(text)) {
      const starts = [...textWords.segment(segment)].filter(part => part.isWordLike).map(part => part.index);
      const cuts = [0, ...starts.slice(1), segment.length];
      let units = [];
      for (let i = 0; i < cuts.length - 1; i++) {
        const from = index + cuts[i], to = index + cuts[i + 1];
        const word = text.slice(from, to).trim().replace(/，$/, ',');
        units.push({ word, start: timeAt(from), end: timeAt(to), from, to });
        if (splitOnComma && word.endsWith(',')) {
          appendTextCues(out, text, units);
          units = [];
        }
      }
      appendTextCues(out, text, units);
    }
  }
  return out;
}

function appendTextCues(out, text, units) {
  for (const group of softFold(units)) {
    const first = group[0], last = group[group.length - 1];
    const body = text.slice(first.from, last.to).trim();
    if (body) out.push({ start: first.start, end: last.end, text: body, words: [] });
  }
}

/** 极短碎片（<2 词且 <1s）并入**更近**的一侧。
 *
 *  旧实现一律并进下一句：用户实测问句后面的「,Spoke」被并到下一句，下一句的文本和时间
 *  都被改掉。句内词间停短、句间停长，所以看前后空档：离上一句更近就并回上一句，
 *  离下一句更近才并进下一句；首组没有上一句只能并进下一句，末组并回上一句。 */
function mergeTinyFrags(groups) {
  if (groups.length <= 1) return groups.slice();
  const isTiny = (g) => g.length < 2 && (g[g.length - 1].end - g[0].start) < 1.0;
  const out = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!isTiny(g)) { out.push(g); continue; }
    const prev = out[out.length - 1] || null;
    const next = groups[i + 1] || null;
    const gapPrev = prev ? g[0].start - prev[prev.length - 1].end : Infinity;
    const gapNext = next ? next[0].start - g[g.length - 1].end : Infinity;
    if (prev && (gapPrev <= gapNext || !next)) { out[out.length - 1] = prev.concat(g); continue; }
    if (next) { groups[i + 1] = g.concat(next); continue; }
    out.push(g);
  }
  return out.filter(g => g.length);
}

/** 词组 → asr.json 的 segment 结构（与 runWhisperCpp 产出的形状一致） */
function groupsToSegments(groups) {
  const segs = (groups || []).filter(g => g && g.length).map(ws => ({
    start: +ws[0].start.toFixed(3),
    end: +ws[ws.length - 1].end.toFixed(3),
    text: ws.map(w => w.word).join(' ').trim(),
    words: ws[0].textBlock ? [] : ws.map(w => ({ word: w.word, start: +w.start.toFixed(3), end: +w.end.toFixed(3) })),
  }));
  for (let i = 1; i < segs.length; i++) if (segs[i].start < segs[i - 1].end) segs[i].start = segs[i - 1].end;
  return segs;
}

/** 系统提示词：明确"这是连续语音的中段"，并要求别在首尾强行断句 */
const SYS_PROMPT = [
  'You receive a numbered list of English words from a speech-to-text transcript, in order.',
  'Return the same words in the same order as plain text, inserting punctuation (commas at short pauses, and . ? ! at real sentence ends) so the text reads naturally.',
  'IMPORTANT: this list is a MIDDLE SLICE of a continuous transcript — its first and last words may be in the middle of a sentence.',
  'Do NOT force a sentence boundary at the very first or very last word unless the speech clearly ends there.',
  'Reply ONLY the punctuated words as plain text. Do not output JSON, indexes, numbering, markdown, or explanations.',
  'Do NOT put a comma after every word. Do NOT rewrite, add, drop, or reorder any word.',
].join(' ');

const STRICT_PROMPT = '【极其重要】上一次的回复没有按原词逐字返回。这一次必须只输出纯文本：'
  + '把输入词按原顺序完整复述一遍，只在需要的位置给词尾加 , . ? !；不要 JSON、编号、markdown 或解释。'
  + '不要给每个词都加逗号，只在真正需要停顿或断句的地方加。';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * 请一批词的标点。返回：
 *   { pairs }              —— 正常拿到标点对（索引是**全局**词序号）
 *   { pairs, salvaged }    —— 密度异常但抢救成功（只保留句末标点，逗号全丢）
 *   { failed: true, err }  —— 这批没做出标点（由调用方决定：拆半 / 放弃这批）
 *   null                   —— 输出被截断（直接交给调用方拆半，不浪费重试）
 *  重试策略按错误类型分流:
 *   · truncated（输出被截断）→ 直接返回 null 交给调用方拆批，不浪费重试
 *   · net/rate/timeout      → 指数退避（尊重 Retry-After）
 *   · format（解析不出来/密度异常）→ 换 strict 提示词再来
 */
async function askBatch(chat, words, lo, hi, onProgress, label, extreme) {
  const marks = extreme ? EXTREME_PUNCT : SENT_PUNCT;
  const n = words.length;
  const list = words.slice(lo, hi).map((w, k) => (lo + k) + ' ' + w.word).join('\n');
  // 输出长度按"每个词都可能被标点"估：模型在大喊大叫的段落会给出很密的标点对，
  // 低估就会被 max_tokens 截断，整批白白重来一次（实测 261 词的批 825 tokens 不够用）。
  const maxTokens = Math.min(8192, Math.max(1024, Math.round((hi - lo) * 3) + 512));
  let lastErr = '';
  let dense = null;                                  // 解析出来但密度异常的最后一版, 留着抢救
  for (const s of ['', STRICT_PROMPT]) {
    for (let a = 0; a < 2; a++) {
      try {
        const prompt = (s || SYS_PROMPT) + (extreme ? ' Semicolons, colons and dashes may mark natural boundaries as well.' : '');
        const content = await chat([{ role: 'system', content: prompt }, { role: 'user', content: list }],
          { maxTokens, kind: 'reseg' });
        // 首选纯文本解析；JSON 标点对作为兼容输入保留。
        const pairs = parsePunctTextReply(content, words, lo, hi, marks) || parsePunctReply(content, n, marks);
        if (!pairs) { lastErr = '未返回合法标点对: ' + String(content || '').slice(0, 160); }
        else if (!extreme && !punctPairsSane(pairs, hi - lo)) {
          lastErr = `标点密度异常（${pairs.length} 个标点 / ${hi - lo} 词）—— 疑似"每词都加逗号"，已丢弃`;
          dense = pairs;
          console.error('[reseg] ' + lastErr);
        } else return { pairs };
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        lastErr = String((e && e.message) || e);
        const kind = e && e.kind;
        if (kind === 'truncated') { lastErr = '输出被截断'; return null; }     // 交给调用方拆批
        if (kind === 'net' || kind === 'rate' || kind === 'timeout') {
          const wait = Math.min(8000, (e.retryAfter ? e.retryAfter * 1000 : 900 * Math.pow(3, a)));
          await sleep(wait);
        } else await sleep(600);
      }
    }
  }
  // 抢救: 密度异常通常是"逗号给太密"（喊叫、感叹的段落）—— 把逗号全丢掉、只留句末标点再判一次。
  // 有标点总比整批退回"按停顿兜底"好，而且句末标点的密度天然低。
  if (dense) {
    const only = dense.filter(p => p[1] !== ',');
    if (only.length && punctPairsSane(only, hi - lo)) {
      console.error(`[reseg] 批次 ${label} 密度异常, 已抢救: 只保留句末标点（${only.length} 个 / ${hi - lo} 词）`);
      return { pairs: only, salvaged: true };
    }
  }
  console.error(`[reseg] 批次 ${label} 失败：${lastErr}`);
  return { failed: true, err: lastErr };
}

/** 词表指纹：断点续跑的凭据（词数 + 首尾几个词），asr.json 换了就作废 */
function wordsSig(words) {
  const w = words || [];
  return w.length + '|' + w.slice(0, 4).map(x => x.word).join(' ') + '|' + w.slice(-4).map(x => x.word).join(' ');
}

/** 在 [lo,hi) 里找一个"最像句界"的拆点（优先本区间内最大的停顿，靠中间更好） */
function findSplit(words, lo, hi) {
  const mid = (lo + hi) / 2;
  let best = -1, bestScore = -Infinity;
  for (let i = lo; i < hi - 1; i++) {
    const gap = words[i + 1].start - words[i].end;
    if (gap <= PAUSE_SPLIT) continue;
    const score = gap - Math.abs(i - mid) * 0.01;      // 停顿越大越好，越靠中间越好
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return best < 0 ? -1 : best + 1;                     // 拆点 = 下一批的 lo
}

/** 递归处理一个批次：失败就拆半（优先在停顿处拆），拆到 MIN_SPLIT_WORDS 为止。
 *  返回 { pairs[, salvaged][, partial] }（partial = 有一半没做出来，那半的词按停顿兜底）；
 *  两半都做不出来 → 返回 { failed: true }，由**调用方**决定这批怎么办（不再一路抛到顶）。 */
async function resegRange(chat, words, lo, hi, depth, onProgress, label, extreme) {
  const r = await askBatch(chat, words, lo, hi, onProgress, label, extreme);
  if (r && !r.failed) return r;                        // { pairs } / { pairs, salvaged }
  const len = hi - lo;
  if (len > MIN_SPLIT_WORDS && depth < 4) {
    let cut = findSplit(words, lo, hi);
    if (cut < 0) cut = lo + Math.ceil(len / 2);
    console.error(`[reseg] 批次 ${label} 拆半重试：${lo}-${cut - 1} / ${cut}-${hi - 1}`);
    const head = await resegRange(chat, words, lo, cut, depth + 1, onProgress, `${label}a`, extreme);
    const tail = await resegRange(chat, words, cut, hi, depth + 1, onProgress, `${label}b`, extreme);
    const bad = (x) => !x || x.failed;
    if (bad(head) && bad(tail)) return head || tail;   // 两半都不行 → 报失败（由调用方放弃这批）
    return {
      pairs: (bad(head) ? [] : head.pairs).concat(bad(tail) ? [] : tail.pairs),
      salvaged: !!((head && head.salvaged) || (tail && tail.salvaged)),
      partial: bad(head) || bad(tail),
    };
  }
  return { failed: true, err: (r && r.err) || '未知原因' };
}

/** 语义分句主入口。chat(messages, opts) → Promise<string>（llmChat 的包装）。
 *  opts.splitOnComma 恢复"逗号也切句"的旧行为；opts.onLog 写进度日志。
 *  opts.stats        收集统计（skipped / salvaged / partial / fromCheckpoint），调用方负责展示。
 *  opts.loadCheckpoint() / opts.saveCheckpoint(i, pairs, meta)  断点续跑（存储由调用方负责，
 *                    本模块保持纯净）：每批成功就落盘，重试 / 服务重启后跳过做过的批次。
 *  单个批次做不出来**不再拖垮整步**：这些词不加标点、按停顿兜底，其余批次照常；
 *  只有**所有批次**都没做出标点（模型根本不能用）才抛错。
 *  词太少(<8)跳过 LLM 标点处理；入口仍会先修复有明确边界特征的英数粘连。 */
async function resegWithLLM(chat, segs, onProgress, opts) {
  const repairedSegs = repairFusedEnglishNumbers(segs);
  const o = opts || {};
  const words = flattenWords(repairedSegs, o.extreme);
  if (words.length < 8) {
    if (o.onCarry) return shortInput(repairedSegs, o.onCarry);
    return o.extreme && words.length
      ? groupsToSegments(groupResegWords(applyPunct(words, [], true), o)) : repairedSegs;
  }
  const onLog = o.onLog || (() => {});
  const stats = o.stats || {};
  stats.skipped = stats.skipped || [];
  stats.salvaged = stats.salvaged || [];
  stats.fromCheckpoint = stats.fromCheckpoint || 0;

  const batches = planBatches(words);
  onLog(`切批方案：${words.length} 词 → ${batches.length} 批（批边界优先落在停顿处）`);

  // 断点续跑：上一轮已经做好的批次直接用（词表指纹对得上才算数）
  const sig = wordsSig(words) + (o.extreme ? '|extreme' : '');
  const ck = (typeof o.loadCheckpoint === 'function') ? o.loadCheckpoint() : null;
  const done = (ck && ck.words === words.length && ck.sig === sig && ck.batches) ? ck.batches : {};
  const doneIdx = Object.keys(done).filter(k => Array.isArray(done[k]));
  if (doneIdx.length) {
    stats.fromCheckpoint = doneIdx.length;
    onLog(`断点续跑：${doneIdx.length}/${batches.length} 批上一轮已经做过，跳过`);
  }

  const allPairs = [];
  for (let b = 0; b < batches.length; b++) {
    o.signal?.throwIfAborted();
    const [lo, hi] = batches[b];
    const label = `${b + 1}/${batches.length}`;
    let pairs = null;
    if (Array.isArray(done[b])) {
      pairs = done[b];
    } else {
      try {
        const r = await resegRange(chat, words, lo, hi, 0, onProgress, label, o.extreme);
        if (r && r.failed) {
          stats.skipped.push({ label, err: r.err || '未知原因' });
          onLog(`批次 ${label} 没做出标点（${String(r.err || '').slice(0, 80)}），这些词按停顿兜底`);
        } else {
          pairs = ((r && r.pairs) || []).filter(p => p[0] >= lo && p[0] < hi);   // 保险: 只接受本批范围内的标点
          if (r.salvaged) stats.salvaged.push(label);
          if (r.partial) stats.partial = (stats.partial || 0) + 1;
        }
      } catch (e) {
        o.signal?.throwIfAborted();
        stats.skipped.push({ label, err: String((e && e.message) || e) });
        onLog(`批次 ${label} 没做出标点（${String((e && e.message) || e).slice(0, 80)}），这些词按停顿兜底`);
        pairs = null;
      }
    }
    if (pairs) {
      allPairs.push(...pairs);
      if (typeof o.saveCheckpoint === 'function') {
        try { o.saveCheckpoint(b, pairs, { words: words.length, sig, total: batches.length, model: o.model || '' }); } catch {}
      }
      // 每批完成写一行日志：52 批要跑几分钟，没有这行用户只能看到进度条"不动"（实测被当成卡死）
      if (!Array.isArray(done[b])) onLog(`批次 ${label} 完成（累计 ${hi}/${words.length} 词）`);
    }
    if (onProgress) {
      const frac = (b + 1) / batches.length;
      onProgress(frac, `语义分句中 … 批次 ${b + 1}/${batches.length}（${Math.round(frac * 100)}%）`);
    }
  }

  // 整批全军覆没 = 模型根本不能用（配错模型/额度/接口），这时抛错让用户去修，别静默退回引擎断句
  if (batches.length && stats.skipped.length === batches.length) {
    throw new LlmError(`语义分句失败（${batches.length} 批全部没做出标点）：${stats.skipped[0].err}`, 'format');
  }
  applyPunct(words, allPairs, o.extreme);
  if (o.onCarry) reserveLastSentence(words, o.onCarry);
  const groups = groupResegWords(words, o);
  return groupsToSegments(o.extreme ? groups : mergeTinyFrags(groups));
}

module.exports = {
  SENT_PUNCT, cleanWordText, flattenWords, fusedEnglishNumberParts, repairFusedEnglishNumbers,
  parsePunctReply, parsePunctTextReply, applyPunct, groupResegWords, mergeTinyFrags, groupsToSegments, resegWithLLM,
  planBatches, softFold, wordsSig, resegTextOnly,
};
