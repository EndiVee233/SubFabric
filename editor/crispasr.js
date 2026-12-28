'use strict';
/**
 * CrispASR（ggml：Parakeet / Whisper / Qwen3）JSON 输出解析与粘连词还原（纯逻辑，可离线单测）。
 *
 * 解决什么问题：
 *   Parakeet TDT 0.6B v2 的 SentencePiece 词表仅有 1024 个子词；数字（0–9）与部分词头
 *   （如 es / vers / Z）没有带前导空格 ▁ 的版本，因此模型会先输出一个独立的纯空格 token `" "`，
 *   再输出后续子词：
 *     " to" + " " + "es" + "ca" + "pe"             → to escape
 *     " A"  + " " + "1"  + "v"  + "1"              → A 1v1
 *     " b"  + "ro" + "?" + " " + "1"+"0"+"0"+"%"   → bro? 100%
 *
 *   CrispASR 0.8.42 在构造 `-ojf` 的 `seg.words[]` 时忽略了独立纯空格 token `" "`，
 *   只认「token 自身以空格开头」，把前后两个词粘成一个（toescape / A1v1 / by800%. /
 *   bro?100% / switchingversions / Mapek,Zam, 等）；在长音频流式分段模式下，`seg.text`
 *   也由 `seg.words[]` 拼出而一并粘连，同时 `seg.tokens[]` 在分段交界处存在重复与跨段截断的
 *   token（若完全抛弃 `seg.words[]` 直接用 `seg.tokens[]` 聚词，会把重复 token 拼成 Umm / Myy
 *   并在段首多出残片）。
 *
 * 因此本模块以已完成流式去重的 `seg.words[]` 为词序基线：
 *   1. 对每个 `seg.words[i]`，在其时间跨度内于 `seg.tokens[]` 中定位去重后的连续子序列；
 *   2. 只有当该子序列去空白拼接后**逐字等于** `w.text` 且内部存在真实空白边界（独立空格 token
 *      或非首 token 的前导空格 / 尾随空格）时，才按 token 精确边界与毫秒时间戳拆回多词；
 *   3. 若缺少 `seg.tokens[]`（或时间窗未命中）且 `seg.text` 与词序列可逐词严格对齐，再用
 *      `seg.text` 按字符比例拆开粘连词；若 `seg.words[]` 为空则回退从 `seg.tokens[]` 聚词。
 */

const CONTROL_TOKEN_RE = /^(?:\[_[A-Za-z0-9_.-]+_\]|<\|[^|>]*\|>)$/;
const TRAILING_PUNCT_RE = /^[.,!?;:…]+$/;
const MATCH_TOL_SEC = 0.02;

function spanOf(item) {
  const off = (item && item.offsets) || {};
  const rawStart = off.from != null ? Number(off.from) : Number((item && item.t0) || 0) * 10;
  const rawEnd = off.to != null ? Number(off.to) : Number((item && item.t1) || 0) * 10;
  const start = Number.isFinite(rawStart) ? rawStart / 1000 : 0;
  const end = Number.isFinite(rawEnd) ? Math.max(start, rawEnd / 1000) : start;
  return { start, end };
}

function finalizeWord(word, start, end) {
  return { word, start, end: end > start ? end : start + 0.2 };
}

/** 规整 token 流：去控制 token、去连续完全同时间戳同文本的流式重复片、展开含内部空白的 token。 */
function normalizeTokens(tokens) {
  const out = [];
  let prevRaw = null;
  let prevStart = NaN;
  let prevEnd = NaN;
  for (const tk of (tokens || [])) {
    if (!tk) continue;
    const raw = String(tk.text == null ? '' : tk.text).replace(/\u2581/g, ' ');
    const { start, end } = spanOf(tk);
    // CrispASR 流式分块交界常把同一 token 原样重复吐两次（text/from/to 全等），先去重
    if (raw === prevRaw && start === prevStart && end === prevEnd) continue;
    prevRaw = raw;
    prevStart = start;
    prevEnd = end;

    const trimmed = raw.trim();
    if (!trimmed) {
      if (raw.length > 0) out.push({ spaceOnly: true, start, end });
      continue;
    }
    if (CONTROL_TOKEN_RE.test(trimmed)) continue;
    const runs = [...raw.matchAll(/\S+/g)].map(m => m[0]);
    if (runs.length === 1) {
      out.push({
        piece: runs[0],
        leadSpace: /^\s/.test(raw),
        trailSpace: /\s$/.test(raw),
        start,
        end,
      });
      continue;
    }
    const totalChars = runs.reduce((n, r) => n + r.length, 0) || 1;
    let cursor = start;
    const span = Math.max(0, end - start);
    for (let i = 0; i < runs.length; i++) {
      const piece = runs[i];
      const next = i === runs.length - 1 ? end : cursor + span * (piece.length / totalChars);
      out.push({
        piece,
        leadSpace: i > 0 || /^\s/.test(raw),
        trailSpace: i === runs.length - 1 && /\s$/.test(raw),
        start: cursor,
        end: next,
      });
      cursor = next;
    }
  }
  return out;
}

/** 把一段已验证的规整 token 子序列按空白边界聚成词（保留原生 token 时间戳）。 */
function groupNormalizedTokens(normTokens, alignedStarts = null) {
  const words = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    words.push(finalizeWord(cur.word, cur.start, cur.end));
    cur = null;
  };
  for (let i = 0; i < normTokens.length; i++) {
    const it = normTokens[i];
    if (it.spaceOnly) {
      flush();
      continue;
    }
    const startsNew = it.leadSpace || Boolean(alignedStarts && alignedStarts[i]);
    if (cur && startsNew) flush();
    if (!cur) {
      cur = { word: it.piece, start: it.start, end: it.end };
    } else {
      cur.word += it.piece;
      if (it.start < cur.start) cur.start = it.start;
      if (it.end > cur.end) cur.end = it.end;
    }
    if (it.trailSpace) flush();
  }
  flush();
  return words;
}

/**
 * 在 `normTokens` 中按单调游标查找与 `w`（文本与时间窗）逐字对应的连续子序列。
 * 只有当拼接文本与 `w.word` 严格一致且内部含词界（拆出 ≥2 词）时才返回拆分后的词列表。
 */
function splitWordByTokens(w, normTokens, cursorObj) {
  const target = w.word;
  if (!target || !normTokens.length) return null;

  // 把游标推进到 w 时间窗附近（允许微小浮点/帧容差）
  while (cursorObj.idx < normTokens.length && normTokens[cursorObj.idx].end < w.start - MATCH_TOL_SEC) {
    cursorObj.idx++;
  }

  for (let i = cursorObj.idx; i < normTokens.length; i++) {
    const first = normTokens[i];
    if (first.start > w.end + MATCH_TOL_SEC) break;
    if (first.spaceOnly) continue;
    if (!target.startsWith(first.piece)) continue;

    let pos = first.piece.length;
    let endIdx = i;
    let hasInnerBoundary = Boolean(first.trailSpace && pos < target.length);
    for (let j = i + 1; j < normTokens.length && pos < target.length; j++) {
      const tk = normTokens[j];
      if (tk.start > w.end + MATCH_TOL_SEC) break;
      if (tk.spaceOnly) {
        hasInnerBoundary = true;
        endIdx = j;
        continue;
      }
      if (!target.startsWith(tk.piece, pos)) break;
      if (tk.leadSpace) hasInnerBoundary = true;
      pos += tk.piece.length;
      endIdx = j;
      if (tk.trailSpace && pos < target.length) hasInnerBoundary = true;
    }

    if (pos !== target.length) continue;

    cursorObj.idx = endIdx + 1;
    if (!hasInnerBoundary) return null;

    const parts = groupNormalizedTokens(normTokens.slice(i, endIdx + 1));
    if (parts.length >= 2 && parts.map(p => p.word).join('') === target) {
      return parts;
    }
    return null;
  }
  return null;
}

/**
 * 以 `seg.text` 校验并补齐 token 流里遗漏的词首边界（仅在缺失 `seg.words` 走纯 token 回退时使用）。
 */
function alignTokenWordStarts(normTokens, segText) {
  const text = String(segText == null ? '' : segText);
  if (!text.trim() || !normTokens.length) return null;
  const starts = new Array(normTokens.length).fill(false);
  let pos = 0;
  let seenNonEmpty = false;
  for (let i = 0; i < normTokens.length; i++) {
    const it = normTokens[i];
    if (it.spaceOnly) continue;
    let skipped = 0;
    while (pos < text.length && /\s/.test(text[pos])) { pos++; skipped++; }
    if (!text.startsWith(it.piece, pos)) return null;
    if (seenNonEmpty && skipped > 0 && !it.leadSpace && !TRAILING_PUNCT_RE.test(it.piece)) {
      starts[i] = true;
    }
    pos += it.piece.length;
    seenNonEmpty = true;
  }
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  if (pos !== text.length) return null;
  return starts;
}

/** 兜底路径：若 `seg.text` 保留了正确空格而词列表里仍有粘连词，按严格对齐拆分并按字长分摊时间。 */
function repairWordsWithText(words, segText) {
  const textWords = String(segText == null ? '' : segText).trim().split(/\s+/).filter(Boolean);
  if (!words.length || !textWords.length) return words;
  const out = [];
  let ti = 0;
  for (const w of words) {
    if (ti >= textWords.length) return words;
    if (w.word === textWords[ti]) {
      out.push(w);
      ti++;
      continue;
    }
    let joined = '';
    let endTi = ti;
    const maxJoin = Math.min(textWords.length, ti + 8);
    while (endTi < maxJoin && joined.length < w.word.length) {
      joined += textWords[endTi];
      endTi++;
    }
    if (joined !== w.word || endTi - ti < 2) return words;
    const parts = textWords.slice(ti, endTi);
    const totalChars = parts.reduce((n, p) => n + p.length, 0) || 1;
    const span = Math.max(0, w.end - w.start);
    let cursor = w.start;
    for (let k = 0; k < parts.length; k++) {
      const next = k === parts.length - 1 ? w.end : cursor + span * (parts[k].length / totalChars);
      out.push(finalizeWord(parts[k], cursor, next));
      cursor = next;
    }
    ti = endTi;
  }
  return ti === textWords.length ? out : words;
}

/** 从单个 CrispASR transcription 段提取逐词数组。 */
function segmentToWords(seg) {
  if (!seg || typeof seg !== 'object') return [];
  const rawTokens = Array.isArray(seg.tokens) ? seg.tokens : null;
  const hasBrokenUtf8 = rawTokens && rawTokens.some(tk => tk && String(tk.text || '').includes('\uFFFD'));
  const normTokens = (rawTokens && rawTokens.length && !hasBrokenUtf8) ? normalizeTokens(rawTokens) : [];

  const nativeWords = [];
  for (const w of (seg.words || [])) {
    const text = String((w && w.text) || '').trim();
    if (!text) continue;
    const { start, end } = spanOf(w);
    nativeWords.push({ word: text, start, end });
  }

  // 主路径：以流式已去重的 seg.words[] 为基线，用 seg.tokens[] 里的真实空白边界拆分被粘连的词。
  if (nativeWords.length) {
    const cursorObj = { idx: 0 };
    const refined = [];
    for (const w of nativeWords) {
      const split = normTokens.length ? splitWordByTokens(w, normTokens, cursorObj) : null;
      if (split) {
        for (const p of split) refined.push(p);
      } else {
        refined.push(finalizeWord(w.word, w.start, w.end));
      }
    }
    return repairWordsWithText(refined, seg.text);
  }

  // 回退路径：某些后端或旧测试只给 seg.tokens[] 没有 seg.words[]。
  if (!normTokens.length) return [];
  const alignedStarts = alignTokenWordStarts(normTokens, seg.text);
  return groupNormalizedTokens(normTokens, alignedStarts);
}

/** 从完整 CrispASR `-ojf` JSON 提取全部逐词（未排序）。 */
function extractWords(data) {
  const words = [];
  for (const seg of ((data && data.transcription) || [])) {
    for (const w of segmentToWords(seg)) words.push(w);
  }
  return words;
}

module.exports = {
  extractWords,
  segmentToWords,
  repairWordsWithText,
  normalizeTokens,
  alignTokenWordStarts,
};
