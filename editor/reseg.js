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
 *  - 【用户报"切在半句上"的根治】**批边界只落在天然边界上**（见 planBatches）：
 *    旧实现每 400 词盲切一刀，模型拿到的是**从半句开始、到半句结束**的词表 ——
 *    它看不到后文，必然给最后一个词收个句读，于是每个批次边界附近都多出一个断点。
 *    现在批攒到 1200 词后回退到窗口内**最后一个 ASR 句末标点**（. ? !）收批 ——
 *    引擎标了句号的地方就是语义边界（用户方案："Yes, but there's three of them.
 *    I'm not losing, it just takes time." 要切批就切在句号后），每批拿到的都是完整句；
 *    没有标点的引擎（whisper.cpp 常见）退到「词间停顿 > 0.6s」处，连停顿都没有
 *    才按词数硬切；提示词也明确告诉它"这是连续语音的中段，首尾可能是半句，别强行断句"。
 *    ASR 标点**只用来切批**，不进正文 —— 输出标点仍只认模型回复。
 *  - 【用户报"逗号也切句导致断句很碎"】**切句只认句末标点**（. ? ! …），
 *    逗号降级为"行内停顿"；只有当一整行超过 30 词 / 10 秒时才用逗号**软折**。
 *    想恢复旧行为（遇到逗号就切）：settings.json 里设 `resegSplitOnComma: true`。
 *  - **整段没有词级时间的不能丢**：有些引擎的某几段只有 text、`words` 是空的（典型是
 *    multitalker.py 拿不到词级时间时的兜底段）。这种段用整句当「一个词」补进词表（时间取
 *    [start, end]），否则 flattenWords 会把它整段吃掉 —— 分句这一步绝不能减少文本。
 *  - 极短碎片(<2词且<1s)并入下一句，免得「uh,」这种独行闪一下就没了。
 *  - 标点密度过高时可以只保留句末标点再校验。任何批次重试后仍失败，整个分句步骤报错。
 *  - **断点续跑**：每批成功就通过 opts.saveCheckpoint 落盘，重试/服务重启后按词表指纹跳过做过的批次 ——
 *    1.2 万词 = 52 批，重跑一遍要几分钟、几十次模型调用，不能每次重试都从头来。
 *  - 防小模型抽风: 标点密度合理性校验（每词都加逗号 → 判失败重试/拆批），见 llm-text.js 的 punctPairsSane。
 *  - **碎片 token 必然被连写**（2026-12-06 修）：词表里的 `%` `,000` `-ing` `'all` 是 whisper 从
 *    `100 %` / `1,000` / `Elytra-ing` / `y'all` 里切出来的，模型只会写成 `100%`，不会把 `%` 当单词复述。
 *    旧实现要求逐词全等，于是 200 多词里只有这一格对不上也整批判废，同一批每次都失败。
 *    现在 `joinedCut` 允许把连写 token 拆回两个词，但**必须两半都逐字对上相邻源词**才拆。
 *  - **复读/漏词只在最后一次重试给额度**（skip 2 / repeat 2）：模型偶尔把刚说过的词又复述一遍、
 *    或整词漏掉（实测把独立的 "Locked." 当非台词丢了）。漏掉的词仍留在词表里，只是没拿到标点，
 *    字幕文字不会少 —— 所以宁可带着这点偏差走下去，也不要让整份稿子停在某一批。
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
/** ASR 自带句末标点（切批参照）：trailingPunctuation 已把 … 归一成 . */
const ASR_SENT_END = new Set(['.', '?', '!']);
const EXTREME_END_RE = /[,.;:?!…—–]$/;
/** 句内停顿：只在整行过长时用来软折（逗号/分号/破折号） */
const SOFT_END_RE = /[,;:—–]$/;

const RESeg_BATCH_MAX = 1200;    // 单批词数上限（旧实现是 400 盲切）；收批点回退到窗口内最后一个天然边界
const RESeg_BATCH_MIN = 200;     // 攒够这么多词才允许收批（批太小只会白花模型调用）
const PAUSE_SPLIT = 0.6;         // 视为"天然句界"的词间停顿（秒，ASR 无标点时的切批兜底）
const RESEG_CONTEXT_WORDS = 12;  // 给模型的「下一批开头几词」只读上下文长度（判断话有没有说完）
const MAX_WORDS_PER_CUE = 30;    // 单句词数上限（超了软折/硬切）
const MAX_SEC_PER_CUE = 10;      // 单句时长上限
const MIN_SPLIT_WORDS = 40;      // 拆批下限：少于这么多词就别再拆了
/* 容错额度（只在最后一次重试生效）：允许模型整词漏掉几个、或把刚说过的词多复述几次。
 * 实测一份 4 小时稿子里，模型分别漏过 1 个词、多复读过 1~2 个词；给 2 格够用，
 * 再多就该当成"这一段模型没照着原词复述"直接判失败重采样。 */
const RESEG_SKIP_BUDGET = 2;
const RESEG_REPEAT_BUDGET = 2;

/** 首尾剥离用的标点（不含撇号 —— don't / it's 不能拆） */
const STRIP_RE = /^[.,!?;:…—–\-"(){}[\]«»“”«»]+|[.,!?;:…—–\-"(){}[\]«»“”]+$/g;

/** 剥掉一个词 token 首尾的标点；全剥光返回 ''（独立标点 token） */
function cleanWordText(t) {
  return String(t || '').trim().replace(STRIP_RE, '');
}

/** 比对用的归一词：去首尾标点（含引号括号）再转小写。
 *  模型不必逐字大小写一致，也不该因为句末多一个引号就判整批不可用。 */
function cleanTokenText(token) {
  return String(token || '')
    .replace(/^[.,!?;:…—–\-"'“”‘’(){}\[\]«»]+/, '')
    .replace(/[.,!?;:…—–\-"'“”‘’(){}\[\]«»]+$/, '')
    .toLowerCase();
}

/**
 * 连写还原：模型把两个源词写成一个 token（「100」+「%」→「100%」、
 * 「1」+「000」→「1,000」、「Elytra」+「ing」→「Elytra-ing」）。
 *
 * 为什么必须有这一步：源词表里的「%」「000」「ing」是 whisper 从 `100 %` / `1,000` /
 * `Elytra-ing` 里切出来的碎片 token，任何模型都不可能把它们当独立单词复述一遍 ——
 * 于是同一批 200 多个词全部对得上、只有这一格对不上，整批判「未返回本批可用的标点」，
 * 3 次重试都拿到同样的连写，重试等于重复同一个结果（实测 4 小时稿子卡死在第 35 批）。
 *
 * 只有**切开后前段等于本格原词、后段等于下一格原词**才返回切点；否则 -1。
 * 不能放宽成"遇到数字/符号就切"：那会把改写过的词也收进来，词与时间轴立刻错位。
 */
function joinedCut(token, head, tail) {
  if (!head || !tail) return -1;
  let glue = -1;
  for (let p = 1; p < token.length; p++) {
    if (cleanTokenText(token.slice(0, p)) !== head || cleanTokenText(token.slice(p)) !== tail) continue;
    if (glue < 0) glue = p;
    const mark = token[p - 1];
    if (!/[.,!?;:…]/.test(mark)) continue;
    /* 数字之间的 , . 是千分位/小数点（1,000 / 3.14），属于后一段，不能当句读贴回前词；
     * 其余位置的标点（Wait,Go / Yes.No）是模型补的断句，留给前一段。 */
    if (/[0-9]/.test(token[p - 2] || '') && /[0-9]/.test(token[p] || '')) continue;
    return p;
  }
  return glue;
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
      /* ASR 自带标点只当**切批参照**（见 planBatches），不进正文 —— 正文标点仍以模型回复为准。
       * 引擎之间标点质量天差地别（faster-whisper / Parakeet 逐词带标点，whisper.cpp 常常整段没有），
       * 所以只挂在词上供切批用；整段没有就自然回退停顿/词数切批。 */
      const asrPunct = trailingPunctuation(w.word, EXTREME_PUNCT);
      if (!c) {
        if (words.length) {
          const prev = words[words.length - 1];
          if (Number.isFinite(w.end)) prev.end = Math.max(prev.end, w.end);
          if (punct) prev.punct = punct;
          if (asrPunct && !prev.asrPunct) prev.asrPunct = asrPunct;
        }
        continue;
      }
      /* 术语表会把一个融合词整词改写成多词词条（whisper 的 "Jumperwho" →
       * 词条原文 "Jumper Who"），于是**一个 token 里带空格**。分句是逐词回显的，
       * 这种 token 模型只会拆成两个词写回来（实测整份稿子卡在某一批，重试无效），
       * 所以在这里就拆成两个词；时间按字母数比例分，句读标点留给最后一个词。 */
      const parts = c.split(/\s+/).filter(Boolean);
      if (parts.length > 1 && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start) {
        const total = parts.reduce((n, p) => n + p.length, 0) || parts.length;
        const span = w.end - w.start;
        let t = w.start;
        parts.forEach((p, i) => {
          const last = i === parts.length - 1;
          const e = last ? w.end : t + span * p.length / total;
          words.push({ word: p, start: t, end: e,
            ...(last && punct ? { punct } : {}), ...(last && asrPunct ? { asrPunct } : {}) });
          t = e;
        });
        continue;
      }
      words.push({ word: c, start: w.start, end: w.end,
        ...(punct ? { punct } : {}), ...(asrPunct ? { asrPunct } : {}) });
    }
    if (words.length !== before) continue;                 // 这段有词级时间, 正常走
    const text = cleanWordText((s && s.text) || '');       // 只有标点的段不算内容, 丢掉无妨
    const start = Number(s && s.start), end = Number(s && s.end);
    if (!text || !(end > start)) continue;
    if (!extreme) {
      const blockPunct = trailingPunctuation(String((s && s.text) || ''), EXTREME_PUNCT);
      words.push({ word: text, start, end, ...(blockPunct ? { asrPunct: blockPunct } : {}) });
      continue;
    }
    // Text-only ASR has block timing. Use character offsets to place cue boundaries and
    // keep these internal estimates out of exported word timings.
    const body = String(s.text).trim();
    const timeAt = offset => start + (end - start) * offset / body.length;
    for (const token of body.matchAll(/\S+/g)) {
      const word = cleanWordText(token[0]);
      const punct = trailingPunctuation(token[0], EXTREME_PUNCT);
      const endAt = timeAt(token.index + token[0].length);
      if (word) words.push({ word, punct, asrPunct: punct, start: timeAt(token.index), end: endAt, textBlock: s });
      else if (punct && words.length > before) Object.assign(words.at(-1), { punct, asrPunct: punct, end: endAt });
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
 * 解析模型直接返回的「原词 + 标点」纯文本（内部实现，返回 { pairs, repairs, mismatch }）。
 *
 * 这是分句的首选格式：模型只需把输入词按原顺序复述一遍，并在词后补
 * `, . ? !`，程序再按词序映射回逐词时间轴。JSON 标点对仍由
 * parsePunctReply 兼容解析，便于旧模型/缓存平滑过渡。
 *
 * 解析不过时不再只回 null：`mismatch` 带上第一格失配（全局词号 + 原词 + 模型 token），
 * 调用方据此把"未返回本批可用的标点"说清楚；`repairs` 记录本次做过哪些还原
 * （连写 / 复读 / 漏词），供日志核对。
 */
function parsePunctCore(content, words, lo, hi, marks = SENT_PUNCT, opts = {}) {
  const { stripReasoning } = require('./llm-text.js');
  let text = stripReasoning(content);
  text = text.replace(/```(?:text|plaintext|markdown)?/gi, '').replace(/```/g, '').trim();
  const none = (mismatch) => ({ pairs: null, repairs: [], mismatch });
  if (!text) return none(null);
  const src = (words || []).slice(lo, hi);
  if (!src.length) return none(null);

  const tokens = text.match(/\S+/g) || [];
  const pairs = [], repairs = [];
  /* 容错额度只在最后一次重试由 askBatch 给出（skip = 允许漏掉的源词数，
   * repeat = 允许丢掉的"复读"token 数）；解析连写不需要额度。 */
  let skip = Math.max(0, Number(opts.skip) || 0);
  let repeat = Math.max(0, Number(opts.repeat) || 0);
  let si = 0, mismatch = null;
  for (let oi = 0; oi < tokens.length; oi++) {
    let token = tokens[oi];
    // 容忍模型顺手保留输入编号："12. word" / "12 word"。
    // 只有剥掉前缀后正好等于本格该出现的词才剥：否则 "2:30" 会被当成编号 "2:" 剥成 "30"，
    // 明明复述正确的时间词对不上，整批被判不可用，且换模型重试也一样失败。
    const numbered = token.match(/^\d+[.):、：-](?=\S)/);
    if (numbered && si < src.length
      && cleanTokenText(token.slice(numbered[0].length)) === cleanTokenText(src[si].word)) token = token.slice(numbered[0].length);
    if ((/^\d+$/.test(token) || /^\d+[.):、：-]$/.test(token))
      && si < src.length && Number(token.replace(/[.):、：-]$/, '')) === lo + si
      && oi + 1 < tokens.length && cleanTokenText(tokens[oi + 1]) === cleanTokenText(src[si].word)) continue;
    // 独立标点 token 贴回前一个词；模型偶尔会把句号单独换行。
    if ([...token].every(mark => marks.has(mark))) {
      if (si > 0) pairs.push([lo + si - 1, trailingPunctuation(token, marks)]);
      continue;
    }
    if (si >= src.length) {
      /* 列表已逐词对上（词一个不少、顺序正确）：后面剩下的只可能是 Context 回显 / 重复复述 /
       * 分隔符之类的杂音 —— 不能因此把整批判废（标点已经拿到）。 */
      repairs.push(`忽略列表后多余的 ${tokens.length - oi} 个词`);
      break;
    }
    let expected = cleanTokenText(src[si].word);
    /* 术语表会把一个融合词改写成多个词（whisper 的 "Jumperwho" → 词条原文 "Jumper Who"），
     * 于是源词表里出现**一个含空格的 token**。模型只会把它回显成 "Jumper Who" 两个 token
     * （或重新粘成 "Jumperwho" 一个），逐词全等就永远对不上 —— 实测整份稿子卡在第 6 批，
     * 每次重试都是同一份回复。这里按空格把源词拆成几段分别对齐，标点落在最后一段上。 */
    const parts = expected.split(/\s+/).filter(Boolean);
    if (parts.length > 1 && cleanTokenText(token) !== expected) {
      if (cleanTokenText(token) === parts.join('')) {
        repairs.push(`合并词「${src[si].word}」`);
        expected = cleanTokenText(token);            // 模型把它粘回一个词了，直接算对上
      } else if (cleanTokenText(token) === parts[0]) {
        let k = 1, last = token;
        while (k < parts.length && oi + k < tokens.length && cleanTokenText(tokens[oi + k]) === parts[k]) {
          last = tokens[oi + k];
          k++;
        }
        if (k === parts.length) {
          repairs.push(`多词「${src[si].word}」`);
          oi += parts.length - 1;                    // 后面的段已消费掉
          token = last;                              // 标点落在最后一段上
          expected = cleanTokenText(token);
        }
      }
    }
    if (cleanTokenText(token) !== expected) {
      /* ② 连写：两半都对上源词才拆（见 joinedCut） */
      const cut = joinedCut(token, expected, si + 1 < src.length ? cleanTokenText(src[si + 1].word) : '');
      if (cut > 0) {
        tokens.splice(oi + 1, 0, token.slice(cut));
        repairs.push(`连写「${token}」`);
        token = token.slice(0, cut);
      } else {
        /* ③ 漏词：当前 token 已经对上了后面第 1~2 个源词，说明中间几格被模型漏掉了。
         * 漏掉的词仍留在词表里（只是没拿到标点），字幕文字不会少。
         * 先试漏词再试复读：复读 tokens 天生能和"最近 3 个词"对上，先试复读会把
         * 本该跳过的源词留成没标点的一部分，反而对不齐后半段。 */
        let jump = 0;
        for (let k = 1; k <= 2 && k <= skip && si + k < src.length; k++) {
          if (cleanTokenText(token) === cleanTokenText(src[si + k].word)) { jump = k; break; }
        }
        if (jump) {
          repairs.push(`漏词「${src.slice(si, si + jump).map(w => w.word).join(' ')}」`);
          skip -= jump;
          si += jump;
          expected = cleanTokenText(src[si].word);      // 跳过去的这几格不再参与比对
        } else {
          /* ① 复读：模型把刚复述过的词又重复一遍（"I got one, I got one, I got one"）。
           * 只认「与最近 3 个已对上源词之一相同」，丢掉这个重复 token、不消耗源词。 */
          const recent = src.slice(Math.max(0, si - 3), si).map(w => cleanTokenText(w.word));
          if (repeat > 0 && recent.length && recent.includes(cleanTokenText(token))) {
            repeat--;
            repairs.push(`复读「${token}」`);
            continue;
          }
        }
      }
      if (cleanTokenText(token) !== expected) {
        mismatch = { index: lo + si, expected: src[si].word, token: tokens[oi] };
        return { pairs: null, repairs, mismatch };
      }
    }
    const p = trailingPunctuation(token, marks);
    if (p) pairs.push([lo + si, p]);
    si++;
  }
  if (si !== src.length) {
    /* 句尾漏词：剩余不超过额度时照收（同样只是没有标点） */
    const rest = src.length - si;
    mismatch = { index: lo + si, expected: src[si].word, token: '' };
    if (!skip || rest > skip) return { pairs: null, repairs, mismatch };
    repairs.push(`句尾漏词「${src.slice(si).map(w => w.word).join(' ')}」`);
  }
  if (!pairs.length) return { pairs: null, repairs, mismatch };
  // 同一个词若同时出现尾随和独立标点，保留第一次出现的标点。
  const seen = new Map();
  for (const [i, p] of pairs) if (!seen.has(i)) seen.set(i, p);
  return { pairs: [...seen.entries()].sort((a, b) => a[0] - b[0]), repairs, mismatch: null };
}

/** 兼容入口：只返回标点对（连写还原总是开着，漏词/复读不给额度）。 */
function parsePunctTextReply(content, words, lo, hi, marks = SENT_PUNCT) {
  return parsePunctCore(content, words, lo, hi, marks).pairs;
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
 * 切批：批边界永远落在**天然边界**上（用户方案 —— 按 ASR 标点分批）。
 *
 *  优先级（攒够 RESeg_BATCH_MIN 后才允许收批）：
 *  ① ASR 自带的句末标点（. ? !）—— 引擎标了句号的地方就是语义边界
 *     （"Yes, but there's three of them. I'm not losing, it just takes time. I can't …"
 *     要切批就切在句号后），批尾永远是完整句，模型不再靠猜收句读；
 *  ② 本窗口（到 RESeg_BATCH_MAX 为止）里**一个句号都没有**时（whisper.cpp 常见整段无标点）
 *     才退回旧的「词间停顿 > 0.6s 收批」；窗口里有句号时停顿不得收批 ——
 *     否则句中一口气（呼吸停顿）会抢在后面的句号前面把批切开；
 *  ③ 连停顿都没有（连续口播）→ 攒到上限按词数硬切，硬切前仍回退找窗口内
 *     最后一个句号/停顿 —— 即"回退回按词切批"。
 *
 *  ASR 标点**只用来切批**，不进正文 —— 输出标点仍只认模型回复。
 *  返回 [[lo, hi), …] 全局词序号区间。
 */
function planBatches(words) {
  const n = (words || []).length;
  const out = [];
  if (!n) return out;
  const gapAt = (i) => (i + 1 < n) ? (words[i + 1].start - words[i].end) : Infinity;
  const asrEndAt = (i) => ASR_SENT_END.has(words[i].asrPunct);
  /* 本窗口（[lo, lo+MAX) 内、去掉首词自己那个边界）里有没有 ASR 句号 */
  const scanWindow = () => {
    const hi = Math.min(lo + RESeg_BATCH_MAX, n);
    for (let k = lo + 1; k < hi; k++) if (asrEndAt(k)) return true;
    return false;
  };
  let lo = 0;
  let windowHasAsrEnd = scanWindow();
  for (let i = 0; i < n; i++) {
    if (i === n - 1) { out.push([lo, i + 1]); break; }
    const len = i + 1 - lo;
    if (len >= RESeg_BATCH_MAX) {
      // 回退收批：窗口内最后一个 ASR 句号 → 最后一个停顿（末词自己的 Infinity 间隙不算）→ 词数硬切
      let cut = -1;
      for (let k = i; k > lo; k--) { if (asrEndAt(k)) { cut = k; break; } }
      if (cut < 0) {
        for (let k = i; k > lo && k + 1 < n; k--) { if (gapAt(k) > PAUSE_SPLIT) { cut = k; break; } }
      }
      if (cut < 0) cut = i;
      out.push([lo, cut + 1]);
      i = cut;
      lo = cut + 1;
      windowHasAsrEnd = scanWindow();
      continue;
    }
    const pause = gapAt(i) > PAUSE_SPLIT;
    if (len >= RESeg_BATCH_MIN && (asrEndAt(i) || (pause && !windowHasAsrEnd))) {
      out.push([lo, i + 1]);
      lo = i + 1;
      windowHasAsrEnd = scanWindow();
    }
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
  // 找第一个"越界点"（超过词数或时长的位置）—— cut 是**新段的起点**，至少保留 1 词在 head，避免首词超长导致整段完全不折
  let cut = g.length;
  for (let i = 1; i < g.length; i++) {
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
  const list = (Array.isArray(groups) ? groups : []).filter(g => Array.isArray(g) && g.length);
  if (list.length <= 1) return list.slice();
  const isTiny = (g) => g.length < 2 && (g[g.length - 1].end - g[0].start) < 1.0;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (!isTiny(g)) { out.push(g); continue; }
    const prev = out[out.length - 1] || null;
    const next = list[i + 1] || null;
    const gapPrev = prev ? g[0].start - prev[prev.length - 1].end : Infinity;
    const gapNext = next ? next[0].start - g[g.length - 1].end : Infinity;
    if (prev && (gapPrev <= gapNext || !next)) { out[out.length - 1] = prev.concat(g); continue; }
    if (next) { list[i + 1] = g.concat(next); continue; }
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
  for (let i = 1; i < segs.length; i++) {
    if (segs[i].start < segs[i - 1].end) {
      segs[i].start = segs[i - 1].end;
      if (segs[i].end < segs[i].start) segs[i].end = segs[i].start;
    }
  }
  return segs;
}

/** 系统提示词：明确"这是连续语音的中段"，并要求别在首尾强行断句 */
const SYS_PROMPT = [
  'You receive a numbered list of English words from a speech-to-text transcript, in order.',
  'Return the same words in the same order as plain text, inserting punctuation (commas at short pauses, and . ? ! at real sentence ends) so the text reads naturally.',
  'IMPORTANT: this list is a MIDDLE SLICE of a continuous transcript — its first and last words may be in the middle of a sentence.',
  'Do NOT force a sentence boundary at the very first or very last word unless the speech clearly ends there.',
  'If the user message carries a "Context" block after the list, it is the next words of the same recording (read-only, never copy it) — use it to decide whether your last word already ends a sentence.',
  'Reply ONLY the punctuated words as plain text. Do not output JSON, indexes, numbering, markdown, or explanations.',
  'Do NOT put a comma after every word. Do NOT rewrite, add, drop, or reorder any word.',
].join(' ');

/* 无标点兜底（ASR 没有标点、批尾可能落在半句中间）：给每批附上「下一批开头几词」作只读上下文。
 * 只在窗口内有句号时用不上 —— 有句号的场景批边界已经按句号落位，批尾本来就是句尾。 */
const RESEG_CONTEXT_RULES = 'If the user message has a "Context" block after the list, those words come right after your slice in the same recording. Use them for the tail only: if the Context shows the sentence continues past your last word, do NOT put . ? ! on your last word; if the Context starts a new sentence, ending your slice with sentence punctuation is fine. The Context is read-only — never copy it into your reply; output only your slice\'s words, exactly once.';

/** 分句批的 user 消息：编号词表 +（非末批）下一批开头几词的只读上下文。
 *  上下文让模型知道"话还没说完"，无标点兜底时批尾不再硬收句读；带 ASR 标点（若有）一起给出。 */
function buildResegUserMessage(words, lo, hi) {
  const list = words.slice(lo, hi).map((w, k) => (lo + k) + ' ' + w.word).join('\n');
  if (!words || hi >= words.length) return list;
  const ctx = words.slice(hi, hi + RESEG_CONTEXT_WORDS)
    .map(w => String((w && w.word) || '') + ((w && w.asrPunct) || '')).join(' ').trim();
  if (!ctx) return list;
  return list + '\n---\nContext — the next words that follow this slice in the same recording'
    + ' (NOT part of your task; never include or copy them in your reply;'
    + ' use them only to judge whether your last word already ends a sentence):\n' + ctx;
}

/** 不走 LLM 的兜底切句：贴回 ASR 自带标点，再按句末标点 + 停顿 + 长行规则直接分组。
 *  语义分句失败 / LLM 未配置时用 —— 识别结果不能因为分句挂掉而整个丢掉
 *  （用户报「重新识别显示识别完成 → 分句失败 → 连英文都没写回」）。 */
function resegHeuristic(segs, opts = {}) {
  const extreme = !!opts.extreme;
  const words = flattenWords(repairFusedEnglishNumbers(segs), extreme);
  if (!words.length) return (segs || []).slice();
  const pairs = [];
  words.forEach((w, i) => { if (w.asrPunct) pairs.push([i, w.asrPunct]); });
  applyPunct(words, pairs, extreme);
  const groups = groupResegWords(words, opts);
  return groupsToSegments(extreme ? groups : mergeTinyFrags(groups));
}

const STRICT_PROMPT = '【极其重要】上一次的回复没有按原词逐字返回。这一次必须只输出纯文本：'
  + '把输入词按原顺序完整复述一遍，只在需要的位置给词尾加 , . ? !；不要 JSON、编号、markdown 或解释。'
  + '不要给每个词都加逗号，只在真正需要停顿或断句的地方加。';

const { setTimeout: delay } = require('node:timers/promises');
const MAX_RESEG_RETRIES = 3;
/* 限流是"根本没拿到输出"，不占用三次内容重试；按分钟窗口等，最多等这么多轮。 */
const MAX_RATE_WAITS = 30;
/* 思考模型的思维链和正文共用 max_tokens。只按词数估正文会让思考吃光额度、
 * 正文为空（finish_reason=length）。这里额外留出思考余量，正文才挤得进来。 */
const THINKING_HEADROOM = 32768;
const MAX_RESEG_TOKENS = 131072;
/* 思考几万字的批次远超默认 120s，按后台任务放宽，避免思考没写完就被掐断。 */
const RESEG_TIMEOUT_MS = 300000;

/** 只接受本区间内可映射回原词的标点。密集逗号可以丢弃，句末标点仍须来自模型。
 *  tolerate = true 时（只给最后一次重试）给"复读/漏词"各 2 格额度：
 *  标点略偏也比整份稿子停在某一批强，而且漏掉的词仍在词表里，字幕文字不会少。 */
async function askBatch(chat, words, lo, hi, prompt, maxTokens, extreme, tolerate = false) {
  const marks = extreme ? EXTREME_PUNCT : SENT_PUNCT;
  const list = buildResegUserMessage(words, lo, hi);
  const content = await chat([{ role: 'system', content: prompt }, { role: 'user', content: list }],
    { maxTokens, kind: 'reseg', timeoutMs: RESEG_TIMEOUT_MS });
  const exact = parsePunctCore(content, words, lo, hi, marks);
  let pairs = exact.pairs
    || parsePunctReply(content, words.length, marks)?.filter(([i]) => i >= lo && i < hi);
  let repairs = exact.repairs;
  if (!pairs && tolerate) {
    const soft = parsePunctCore(content, words, lo, hi, marks, { skip: RESEG_SKIP_BUDGET, repeat: RESEG_REPEAT_BUDGET });
    if (soft.pairs) { pairs = soft.pairs; repairs = soft.repairs; }
  }
  if (!pairs?.length) {
    /* 带上第一格失配：只说"未返回本批可用的标点"，排查时根本看不出是模型没给标点，
     * 还是像这次一样词表里有个它不可能独立复述的碎片 token（实测排查花了 2 小时）。 */
    const m = exact.mismatch;
    const detail = m && m.expected
      ? `（第 ${m.index} 词应为「${m.expected}」，收到「${String(m.token || '无').slice(0, 40)}」）`
      : '';
    throw new LlmError('未返回本批可用的标点' + detail, 'format');
  }
  const result = repairs?.length ? { pairs, repairs } : { pairs };
  if (extreme || punctPairsSane(pairs, hi - lo)) return result;
  const only = pairs.filter(p => p[1] !== ',');
  if (only.length && punctPairsSane(only, hi - lo)) return { ...result, pairs: only, salvaged: true };
  throw new LlmError(`标点密度异常（${pairs.length} 个标点 / ${hi - lo} 词）`, 'format');
}

/** 词表指纹：断点续跑的凭据（词数 + 首尾几个词），asr.json 换了就作废 */
function wordsSig(words) {
  const w = words || [];
  return w.length + '|' + w.slice(0, 4).map(x => x.word).join(' ') + '|' + w.slice(-4).map(x => x.word).join(' ');
}

/** 在 [lo,hi) 里找一个"最像句界"的拆点：优先 ASR 句末标点（语义边界），
 *  没有再退回停顿；同类里取离中间最近、停顿更大的位置。 */
function findSplit(words, lo, hi) {
  const mid = (lo + hi) / 2;
  const scan = (pred) => {
    let best = -1, bestScore = -Infinity;
    for (let i = lo; i < hi - 1; i++) {
      if (!pred(i)) continue;
      const gap = words[i + 1].start - words[i].end;
      const score = gap - Math.abs(i - mid) * 0.01;      // 停顿越大越好，越靠中间越好
      if (score > bestScore) { bestScore = score; best = i; }
    }
    return best < 0 ? -1 : best + 1;                     // 拆点 = 下一批的 lo
  };
  const atAsr = scan(i => ASR_SENT_END.has(words[i].asrPunct));
  if (atAsr > 0) return atAsr;
  return scan(i => words[i + 1].start - words[i].end > PAUSE_SPLIT);
}

/** 同一批次的所有子区间共用三次重试。只有所有子区间成功后，调用方才会保存检查点。 */
async function resegRange(chat, words, lo, hi, state, budget, label, extreme) {
  const count = hi - lo;
  let strict = false;
  for (;;) {
    state.signal?.throwIfAborted();
    const maxTokens = Math.max(budget.min,
      Math.min(MAX_RESEG_TOKENS, Math.max(1024, count * 3 + 512) + THINKING_HEADROOM));
    const base = (strict ? STRICT_PROMPT : (state.prompt || SYS_PROMPT))
      + (extreme ? ' Semicolons, colons and dashes may mark natural boundaries as well.' : '');
    /* 非末批附带下一批开头几词的只读上下文：模型据此判断话有没有说完（无标点兜底时防批尾硬收句读） */
    const hasContext = hi < words.length;
    const prompt = base + (hasContext && !base.includes('Context') ? ' ' + RESEG_CONTEXT_RULES : '');
    try {
      /* 最后一次重试才放开"复读/漏词"额度：先用干净的原词复述试两次，仍不过再容错。
       * 连写还原不受这条限制 —— 它在任何一次尝试里都只在两半逐字对上源词时才生效。 */
      const r = await askBatch(chat, words, lo, hi, prompt, maxTokens, extreme,
        state.retries >= MAX_RESEG_RETRIES - 1);
      if (r.repairs?.length) state.onLog(`批次 ${label} 已按原词对齐：${r.repairs.join('；')}`);
      return r;
    } catch (error) {
      state.signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
      const kind = error?.kind || 'unknown';
      const reason = error?.message || String(error);
      if (kind === 'rate') {
        state.rateWaits = (state.rateWaits || 0) + 1;
        if (state.rateWaits > MAX_RATE_WAITS) return { failed: true, kind, err: reason };
        state.onLog(`批次 ${label} 等待配额 ${state.rateWaits}/${MAX_RATE_WAITS}（${reason}）`);
        const wait = error.retryAfter > 0 ? error.retryAfter * 1000
          : Math.min(120000, 30000 * state.rateWaits);
        await delay(wait, undefined, { signal: state.signal });
        continue;
      }
      /* 确定性失败：Key 错、模型名错、地址错、内容审核 —— 重试和换提示词都是同一个结果，
       * 白发三次请求只是浪费额度和时间。 */
      if (kind === 'content_filter' || kind === 'http') return { failed: true, kind, err: reason };
      if (state.retries >= MAX_RESEG_RETRIES) return { failed: true, kind, err: reason };
      state.retries++;
      state.onLog(`批次 ${label} 正在重试 ${state.retries}/${MAX_RESEG_RETRIES}（${reason}）`);
      if (kind === 'truncated' && count > MIN_SPLIT_WORDS) {
        const split = findSplit(words, lo, hi);
        const cut = split > lo ? split : lo + Math.ceil(count / 2);
        const head = await resegRange(chat, words, lo, cut, state, budget, label, extreme);
        if (head.failed) return head;
        const tail = await resegRange(chat, words, cut, hi, state, budget, label, extreme);
        if (tail.failed) return tail;
        return { pairs: head.pairs.concat(tail.pairs), salvaged: head.salvaged || tail.salvaged };
      }
      if (kind === 'truncated' || (kind === 'empty' && error.finishReason === 'length')) {
        budget.min = Math.min(MAX_RESEG_TOKENS, Math.max(4096, maxTokens * 2));
      }
      if (kind === 'format') strict = true;
      if (kind === 'net' || kind === 'timeout') {
        const wait = error.retryAfter > 0 ? error.retryAfter * 1000 : 900 * 3 ** (state.retries - 1);
        await delay(Math.min(120000, wait), undefined, { signal: state.signal });
      }
    }
  }
}

/** 语义分句主入口。chat(messages, opts) → Promise<string>（llmChat 的包装）。
 *  opts.splitOnComma 恢复"逗号也切句"的旧行为；opts.onLog 写进度日志。
 *  opts.stats        收集统计（salvaged / fromCheckpoint），调用方负责展示。
 *  opts.loadCheckpoint() / opts.saveCheckpoint(i, pairs, meta)  断点续跑（存储由调用方负责，
 *                    本模块保持纯净）：每批成功就落盘，重试 / 服务重启后跳过做过的批次。
 *  任一批次失败即停止。完整成功的批次保存在检查点，供重试复用。
 *  词太少(<8)跳过 LLM 标点处理；入口仍会先修复有明确边界特征的英数粘连。 */
async function resegWithLLM(chat, segs, onProgress, opts) {
  const repairedSegs = repairFusedEnglishNumbers(segs);
  const o = opts || {};
  const baseWords = flattenWords(repairedSegs, o.extreme);
  let words = baseWords;
  let prompt = o.prompt;
  const onLog = o.onLog || (() => {});
  const stats = o.stats || {};
  stats.salvaged = stats.salvaged || [];
  stats.fromCheckpoint = stats.fromCheckpoint || 0;
  if (o.censorProfanity) {
    const { maskProfanityWords, formatMaskedSummary, STAR_MASK_RESEG_NOTE } = require('./llm-text.js');
    const masked = maskProfanityWords(baseWords);
    words = masked.words;
    if (masked.count > 0) {
      stats.maskedCount = masked.count;
      const summary = formatMaskedSummary(masked.maskedWords);
      onLog(`[屏蔽] 语义分句已将 ${masked.count} 处词语替换为星号（${summary}；保留星号输出）`);
    }
    const basePrompt = prompt || SYS_PROMPT;
    if (!basePrompt.includes(STAR_MASK_RESEG_NOTE)) prompt = basePrompt + ' ' + STAR_MASK_RESEG_NOTE;
  }
  if (words.length < 8) {
    if (o.onCarry) return shortInput(repairedSegs, o.onCarry);
    return o.extreme && words.length
      ? groupsToSegments(groupResegWords(applyPunct(words, [], true), o)) : repairedSegs;
  }

  const batches = planBatches(words);
  if (typeof o.onPlan === 'function') o.onPlan({ words: words.length, batches: batches.length });
  const asrEndCount = words.filter(w => w.asrPunct && ASR_SENT_END.has(w.asrPunct)).length;
  onLog(`切批方案：${words.length} 词 → ${batches.length} 批`
    + (asrEndCount ? `（批边界优先按 ASR 句末标点落位，共 ${asrEndCount} 处）` : '（ASR 无标点，按停顿/词数切批）'));

  // 断点续跑：上一轮已经做好的批次直接用（词表指纹对得上才算数）
  // 旧检查点可能把只完成一半的批次记成成功。
  // '|strict-v2'：切批改按 ASR 句末标点落位后，旧检查点的批次边界可能对不上 —— 整体作废重跑。
  const sig = wordsSig(words) + '|strict-v2' + (o.extreme ? '|extreme' : '');
  const ck = (typeof o.loadCheckpoint === 'function') ? o.loadCheckpoint() : null;
  const done = (ck && ck.words === words.length && ck.sig === sig && ck.batches) ? ck.batches : {};
  const usable = batches.map(([lo, hi], i) => Array.isArray(done[i]) && done[i].length > 0
    && done[i].every(p => Array.isArray(p) && Number.isInteger(p[0]) && p[0] >= lo && p[0] < hi
      && (o.extreme ? EXTREME_PUNCT : SENT_PUNCT).has(p[1])));
  const doneIdx = usable.filter(Boolean);
  if (doneIdx.length) {
    stats.fromCheckpoint = doneIdx.length;
    onLog(`断点续跑：${doneIdx.length}/${batches.length} 批上一轮已经做过，跳过`);
  }

  const budget = { min: 0 };
  const allPairs = [];
  for (let b = 0; b < batches.length; b++) {
    o.signal?.throwIfAborted();
    const [lo, hi] = batches[b];
    const label = `${b + 1}/${batches.length}`;
    let pairs = null;
    let filteredOut = false;
    if (usable[b]) {
      pairs = done[b];
    } else {
      const r = await resegRange(chat, words, lo, hi, { retries: 0, onLog, signal: o.signal, prompt }, budget, label, o.extreme);
      o.signal?.throwIfAborted();
      if (r.failed) {
        if (r.kind === 'content_filter') {
          stats.contentFiltered = stats.contentFiltered || [];
          stats.contentFiltered.push({ batch: b, label, lo, hi, err: r.err || '服务商内容审核拒绝' });
          onLog(`批次 ${label} 被服务商内容审核拒绝，已跳过该批并保留原始停顿/标点，继续处理后续批次`);
          pairs = [];
          filteredOut = true;
        } else {
          const error = `语义分句失败（批次 ${label}）：${r.err || '未知原因'}`;
          onLog(error);
          throw new LlmError(error, r.kind || 'format');
        }
      } else {
        pairs = r.pairs.filter(p => p[0] >= lo && p[0] < hi);
        if (r.salvaged) stats.salvaged.push(label);
      }
    }
    allPairs.push(...pairs);
    if (!usable[b] && !filteredOut) {
      if (typeof o.saveCheckpoint === 'function') {
        try { o.saveCheckpoint(b, pairs, { words: words.length, sig, total: batches.length, model: o.model || '' }); } catch {}
      }
      // 每批完成写一行日志：52 批要跑几分钟，没有这行用户只能看到进度条"不动"（实测被当成卡死）
      onLog(`批次 ${label} 完成（累计 ${hi}/${words.length} 词）`);
    }
    if (onProgress) {
      const frac = (b + 1) / batches.length;
      onProgress(frac, `语义分句中 … 批次 ${b + 1}/${batches.length}（${Math.round(frac * 100)}%）`,
        { batch: b + 1, total: batches.length, doneWords: hi, totalWords: words.length });
    }
  }

  applyPunct(words, allPairs, o.extreme);
  if (o.onCarry) reserveLastSentence(words, o.onCarry);
  const groups = groupResegWords(words, o);
  return groupsToSegments(o.extreme ? groups : mergeTinyFrags(groups));
}

module.exports = {
  SENT_PUNCT, EXTREME_PUNCT, ASR_SENT_END, cleanWordText, cleanTokenText, joinedCut, flattenWords, fusedEnglishNumberParts,
  repairFusedEnglishNumbers, parsePunctReply, parsePunctTextReply, parsePunctCore, applyPunct, groupResegWords,
  mergeTinyFrags, groupsToSegments, resegWithLLM,
  planBatches, softFold, findSplit, wordsSig, resegTextOnly, DEFAULT_RESEG_PROMPT: SYS_PROMPT,
  RESEG_CONTEXT_RULES, RESEG_CONTEXT_WORDS, buildResegUserMessage, resegHeuristic,
};
