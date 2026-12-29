'use strict';
/**
 * SubFabric Agent 模式字幕校对 / 修改 / 精翻纯逻辑模块（无 DOM、无网络，供 server.js 与 agent-cli.js 共用）。
 * 复用现有 AssDoc / karaoke.js / srt.js / repair-words.js / glued-words.js / util.js。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AssDoc, findStyleForLang, assPlainText } = require('./js/ass.js');
const karaokeMod = require('./js/karaoke.js');
const srtMod = require('./js/srt.js');
const repairWordsMod = require('./repair-words.js');
const gluedWordsMod = require('./glued-words.js');

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const BACKUP_DIR_NAME = '.agent-backups';
const MAX_BACKUPS = 20;

function revisionOf(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text || ''), 'utf8')).digest('hex');
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function detectFormat(text, fileName = '') {
  if (/\.srt$/i.test(String(fileName || ''))) return 'srt';
  if (/\.(?:ass|ssa)$/i.test(String(fileName || ''))) return 'ass';
  return /^\s*\[(?:Script Info|V4\+? Styles|Events)\]/im.test(String(text || '')) ? 'ass' : 'srt';
}

function parseGlossaryText(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(.+?)\s*=\s*(.+)$/.exec(line) || /^(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const src = m[1].trim();
    const dst = m[2].trim();
    if (!src || !dst) continue;
    const key = src.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ src, dst });
  }
  return out;
}

function roleOfSentence(sent) {
  if (!sent) return '';
  const tag = karaokeMod.speakerTextTagOf(sent);
  if (tag) return tag;
  const evName = sent.events?.[0]?.name || sent.proto?.name || '';
  const clean = String(evName || '').replace(/^\[|\]$/g, '').trim();
  return clean || '';
}

function stripLeadingRole(text) {
  return String(text || '').replace(/^\s*\[[^\]\r\n]{1,40}\]\s*/, '');
}

function resolveStylePair(doc, wordStyle) {
  const names = doc.styleNames || [];
  let zhStyle = findStyleForLang(doc, 'zh') || names.find(n => /中文|zh|chs|cht|cn/i.test(n)) || names.find(n => n !== wordStyle) || names[0] || 'Default';
  let enStyle = wordStyle || findStyleForLang(doc, 'en') || names.find(n => /英文|en|eng|default/i.test(n)) || names[0] || 'Default';
  return { zhStyle, enStyle };
}

function loadDocument(text, format) {
  const fmt = detectFormat(text, format === 'srt' ? 'a.srt' : format === 'ass' ? 'a.ass' : '');
  if (fmt === 'srt') {
    const cues = srtMod.parseSRT(String(text || ''));
    return { format: 'srt', cues, doc: null, kar: null, rows: [], styles: [], wordStyle: null, zhStyle: null, enStyle: null };
  }
  const doc = new AssDoc(String(text || ''));
  const kar = karaokeMod.analyzeKaraoke(doc);
  const { zhStyle, enStyle } = resolveStylePair(doc, kar.wordStyle);
  const rows = karaokeMod.pairRows(kar.sentences, kar.wordStyle);
  return { format: 'ass', doc, kar, rows, cues: null, styles: doc.styleNames.slice(), wordStyle: kar.wordStyle || enStyle, zhStyle, enStyle };
}

function serializeDocument(model) {
  return model.format === 'srt' ? srtMod.serializeSRT(model.cues) : model.doc.serialize();
}

function visibleLen(text) {
  return stripLeadingRole(assPlainText(String(text || ''), false)).replace(/\s+/g, '').length;
}

function buildAssRowView(row, idx, includeWords) {
  const start = round3(row.start);
  const end = round3(row.end);
  const duration = round3(Math.max(0, end - start));
  const zhRaw = row.zh ? row.zh.text : '';
  const enRaw = row.en ? row.en.text : '';
  const zhPlain = stripLeadingRole(assPlainText(zhRaw, true)).trim();
  const enPlain = stripLeadingRole(assPlainText(enRaw, true)).trim();
  const role = roleOfSentence(row.zh) || roleOfSentence(row.en) || '';
  const words = row.en?.words || [];
  const item = {
    id: idx + 1,
    start, end, duration,
    startFmt: fmtSec(start), endFmt: fmtSec(end),
    role,
    zh: zhRaw,
    en: enRaw,
    zhPlain,
    enPlain,
    zhStyle: row.zh?.style || '',
    enStyle: row.en?.style || '',
    zhCps: duration > 0 && zhPlain ? round3(visibleLen(zhPlain) / duration) : 0,
    enCps: duration > 0 && enPlain ? round3(enPlain.length / duration) : 0,
    wordCount: words.length,
    hasKaraoke: words.length > 0 || !!(row.en?.events?.[0]?.text && karaokeMod.isKaraokeLine(row.en.events[0].text)),
    hasTags: /\{\\[^}]+\}/.test(row.zh?.events?.[0]?.text || '') || /\{\\[^}]+\}/.test(row.en?.events?.[0]?.text || ''),
  };
  if (includeWords && words.length) {
    item.words = words.map(w => ({ word: w.w, start: round3(w.s), end: round3(w.e) }));
  }
  return item;
}

function buildSrtRowView(cue, idx) {
  const start = round3(cue.start);
  const end = round3(cue.end);
  const duration = round3(Math.max(0, end - start));
  const text = (cue.lines || []).join('\n');
  const plain = srtMod.srtPlainText(cue.lines || []).trim();
  return {
    id: idx + 1,
    start, end, duration,
    startFmt: fmtSec(start), endFmt: fmtSec(end),
    role: '',
    text,
    plain,
    lines: (cue.lines || []).slice(),
    cps: duration > 0 && plain ? round3(plain.replace(/\s+/g, '').length / duration) : 0,
    bad: cue.bad || null,
  };
}

function collectRoles(model) {
  const counts = new Map();
  if (model.format === 'ass') {
    for (const r of model.rows) {
      const role = roleOfSentence(r.zh) || roleOfSentence(r.en);
      if (role) counts.set(role, (counts.get(role) || 0) + 1);
    }
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function rowDurationOf(model) {
  let maxEnd = 0;
  const list = model.format === 'ass' ? model.rows : model.cues;
  for (const x of list) if (Number.isFinite(x.end) && x.end > maxEnd) maxEnd = x.end;
  return round3(maxEnd);
}

function makeMatcher(opts = {}) {
  const query = opts.search != null ? String(opts.search) : '';
  if (!query) return null;
  const cs = !!opts.caseSensitive;
  if (opts.regex) {
    let re;
    try { re = new RegExp(query, cs ? '' : 'i'); }
    catch (e) { throw Object.assign(new Error('无效的正则表达式: ' + e.message), { statusCode: 400 }); }
    return (s) => re.test(String(s || ''));
  }
  const needle = cs ? query : query.toLowerCase();
  return (s) => (cs ? String(s || '') : String(s || '').toLowerCase()).includes(needle);
}

function readRows(text, format, opts = {}) {
  const model = loadDocument(text, format);
  const revision = revisionOf(text);
  const includeWords = !!opts.includeWords;
  const views = model.format === 'ass'
    ? model.rows.map((r, i) => buildAssRowView(r, i, includeWords))
    : model.cues.map((c, i) => buildSrtRowView(c, i));

  const idSet = Array.isArray(opts.ids) && opts.ids.length ? new Set(opts.ids.map(Number).filter(Number.isInteger)) : null;
  const startSec = opts.startSec != null && opts.startSec !== '' ? Number(opts.startSec) : null;
  const endSec = opts.endSec != null && opts.endSec !== '' ? Number(opts.endSec) : null;
  const roleFilter = opts.role != null && String(opts.role).trim() !== '' ? String(opts.role).trim() : '';
  const lang = opts.lang || 'all';
  const matcher = makeMatcher(opts);

  const matchedIndices = [];
  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    if (idSet && !idSet.has(v.id)) continue;
    if (Number.isFinite(startSec) && v.end < startSec) continue;
    if (Number.isFinite(endSec) && v.start > endSec) continue;
    if (roleFilter && (roleFilter === '__unassigned__' ? !!v.role : v.role.toLowerCase() !== roleFilter.toLowerCase())) continue;
    if (matcher) {
      const hay = model.format === 'ass'
        ? (lang === 'zh' ? v.zhPlain : lang === 'en' ? v.enPlain : `${v.zhPlain}\n${v.enPlain}`)
        : v.plain;
      if (!matcher(hay)) continue;
    }
    matchedIndices.push(i);
  }

  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 100)));
  const ctxBefore = Math.max(0, Math.min(10, Math.floor(Number(opts.contextBefore) || 0)));
  const ctxAfter = Math.max(0, Math.min(10, Math.floor(Number(opts.contextAfter) || 0)));

  let page;
  if (matcher && (ctxBefore > 0 || ctxAfter > 0)) {
    const slice = matchedIndices.slice(offset, offset + limit);
    const hitSet = new Set(slice);
    const emit = new Set();
    for (const idx of slice) {
      for (let j = Math.max(0, idx - ctxBefore); j <= Math.min(views.length - 1, idx + ctxAfter); j++) emit.add(j);
    }
    page = [...emit].sort((a, b) => a - b).map(idx => ({ ...views[idx], isContext: !hitSet.has(idx) }));
  } else {
    page = matchedIndices.slice(offset, offset + limit).map(idx => views[idx]);
  }

  return {
    ok: true,
    format: model.format,
    revision,
    totalRows: views.length,
    matchedRows: matchedIndices.length,
    offset,
    limit,
    hasMore: offset + limit < matchedIndices.length,
    duration: rowDurationOf(model),
    styles: model.styles,
    zhStyle: model.zhStyle,
    enStyle: model.enStyle,
    roles: collectRoles(model),
    rows: page,
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function auditDocument(text, format, opts = {}) {
  const model = loadDocument(text, format);
  const revision = revisionOf(text);
  const maxZhCps = Number(opts.maxZhCps) > 0 ? Number(opts.maxZhCps) : 12;
  const maxEnCps = Number(opts.maxEnCps) > 0 ? Number(opts.maxEnCps) : 22;
  const maxZhLen = Number(opts.maxZhLen) > 0 ? Number(opts.maxZhLen) : 28;
  const maxEnLen = Number(opts.maxEnLen) > 0 ? Number(opts.maxEnLen) : 60;
  const minDur = Number(opts.minDur) > 0 ? Number(opts.minDur) : 0.4;
  const maxDur = Number(opts.maxDur) > 0 ? Number(opts.maxDur) : 8.0;
  const glossary = Array.isArray(opts.glossary) ? opts.glossary : parseGlossaryText(opts.glossaryText || '');
  const notes = Array.isArray(opts.notes) ? opts.notes : [];
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(opts.limit) || 200)));

  const issues = [];
  const push = (type, severity, id, start, message, extra = {}) => {
    issues.push({ type, severity, id: id || null, start: start != null ? round3(start) : null, startFmt: start != null ? fmtSec(start) : '', message, ...extra });
  };

  if (model.format === 'ass') {
    const views = model.rows.map((r, i) => buildAssRowView(r, i, false));
    for (let i = 0; i < views.length; i++) {
      const v = views[i];
      if (!v.zhPlain && !v.enPlain) push('empty_cue', 'error', v.id, v.start, '字幕文本为空');
      if (v.end <= v.start || v.start < 0) push('bad_timing', 'error', v.id, v.start, `时间异常：${v.startFmt} → ${v.endFmt}`);
      else if (v.duration < minDur) push('too_short', 'info', v.id, v.start, `时长过短（${v.duration}s）`);
      else if (v.duration > maxDur) push('too_long', 'info', v.id, v.start, `时长过长（${v.duration}s）`);
      if (i > 0 && v.start < views[i - 1].end - 0.05) {
        push('overlap', 'warning', v.id, v.start, `与第 ${views[i - 1].id} 行重叠 ${round3(views[i - 1].end - v.start)}s`, { prevId: views[i - 1].id });
      }
      if (v.enPlain && !v.zhPlain) push('missing_zh', 'warning', v.id, v.start, '有英文但缺少中文译文', { en: v.enPlain });
      if (v.zhPlain && !v.enPlain && views.some(x => x.enPlain)) push('missing_en', 'info', v.id, v.start, '有中文但缺少配对英文', { zh: v.zhPlain });
      const looksUntranslated = !!(v.zhPlain && !CJK_RE.test(v.zhPlain) && /[a-zA-Z]{3,}/.test(v.zhPlain));
      if (looksUntranslated) {
        push('untranslated_zh', 'warning', v.id, v.start, '中文轨不含汉字，疑似未翻译', { zh: v.zhPlain });
      }
      if (v.zhCps > maxZhCps) push('high_cps', 'warning', v.id, v.start, `中文阅读速度偏快（${v.zhCps} 字/秒）`, { cps: v.zhCps });
      if (v.enCps > maxEnCps) push('high_cps', 'warning', v.id, v.start, `英文阅读速度偏快（${v.enCps} 字符/秒）`, { cps: v.enCps });
      if (!looksUntranslated) {
        for (const line of v.zhPlain.split(/\\N|\n/)) {
          if (visibleLen(line) > maxZhLen) push('long_line', 'info', v.id, v.start, `中文单行偏长（${visibleLen(line)} 字）`, { line });
        }
      }
      for (const line of v.enPlain.split(/\\N|\n/)) {
        if (line.trim().length > maxEnLen) push('long_line', 'info', v.id, v.start, `英文单行偏长（${line.trim().length} 字符）`, { line: line.trim() });
      }
      if (v.enPlain && v.zhPlain && glossary.length) {
        for (const g of glossary) {
          const re = new RegExp(`\\b${escapeRegExp(g.src)}\\b`, 'i');
          if (re.test(v.enPlain) && !v.zhPlain.includes(g.dst)) {
            push('glossary_mismatch', 'warning', v.id, v.start, `术语不一致：英文含「${g.src}」，中文未出现「${g.dst}」`, { src: g.src, dst: g.dst });
          }
        }
      }
    }
    try {
      const dmg = repairWordsMod.analyzeDamage(model.doc.events.map(ev => ({ start: ev.start, end: ev.end, text: ev.text || '' })));
      if (dmg.damaged) push('karaoke_damage', 'error', null, null, `检测到 ${dmg.pairs?.length || 0} 处逐词字幕错位/空壳损坏，可用 word-repair op 修复`, { stats: dmg.stats });
    } catch {}
    try {
      const ghosts = karaokeMod.ghostZhRows(model.rows);
      for (const g of ghosts || []) {
        const idx = model.rows.indexOf(g);
        push('ghost_zh', 'warning', idx >= 0 ? idx + 1 : null, g.start, '疑似重复残留的中文行');
      }
    } catch {}
    try {
      const enRows = views.filter(v => v.enPlain);
      const glued = gluedWordsMod.scanGluedWords(enRows.map(v => ({ text: v.enPlain })));
      for (const hit of (glued || []).slice(0, 40)) {
        const owner = enRows[hit.row] || null;
        const suggestion = [hit.head, hit.tail].filter(Boolean).join(' ');
        push('glued_word', 'info', owner?.id || null, owner?.start ?? null,
          `疑似粘连词：「${hit.word}」→「${suggestion}」`,
          { word: hit.word, suggestion });
      }
    } catch {}
  } else {
    const views = model.cues.map((c, i) => buildSrtRowView(c, i));
    for (let i = 0; i < views.length; i++) {
      const v = views[i];
      if (!v.plain) push('empty_cue', 'error', v.id, v.start, '字幕文本为空');
      if (v.bad || v.end <= v.start || v.start < 0) push('bad_timing', 'error', v.id, v.start, `时间异常：${v.startFmt} → ${v.endFmt}`);
      else if (v.duration < minDur) push('too_short', 'info', v.id, v.start, `时长过短（${v.duration}s）`);
      else if (v.duration > maxDur) push('too_long', 'info', v.id, v.start, `时长过长（${v.duration}s）`);
      if (i > 0 && v.start < views[i - 1].end - 0.05) {
        push('overlap', 'warning', v.id, v.start, `与第 ${views[i - 1].id} 行重叠 ${round3(views[i - 1].end - v.start)}s`, { prevId: views[i - 1].id });
      }
      if (v.cps > maxEnCps) push('high_cps', 'warning', v.id, v.start, `阅读速度偏快（${v.cps} 字符/秒）`, { cps: v.cps });
    }
  }

  const findNoteRowId = (atSec) => {
    if (!Number.isFinite(atSec)) return null;
    if (model.format === 'ass') {
      const exact = model.rows.findIndex(r => atSec >= r.start - 0.05 && atSec <= r.end + 0.05);
      if (exact >= 0) return exact + 1;
      let best = -1, bestDist = 2.0;
      model.rows.forEach((r, idx) => {
        const d = Math.min(Math.abs(atSec - r.start), Math.abs(atSec - r.end));
        if (d < bestDist) { bestDist = d; best = idx; }
      });
      return best >= 0 ? best + 1 : null;
    }
    const exact = model.cues.findIndex(c => atSec >= c.start - 0.05 && atSec <= c.end + 0.05);
    if (exact >= 0) return exact + 1;
    let best = -1, bestDist = 2.0;
    model.cues.forEach((c, idx) => {
      const d = Math.min(Math.abs(atSec - c.start), Math.abs(atSec - c.end));
      if (d < bestDist) { bestDist = d; best = idx; }
    });
    return best >= 0 ? best + 1 : null;
  };
  for (const n of notes) {
    if (n && !n.done && !n.resolved) {
      const at = n.at != null ? Number(n.at) : null;
      push('note_ref', 'info', findNoteRowId(at), at, `备注：${n.text || ''}`, { noteId: n.id || null });
    }
  }

  const byType = {};
  const bySeverity = { error: 0, warning: 0, info: 0 };
  for (const it of issues) {
    byType[it.type] = (byType[it.type] || 0) + 1;
    bySeverity[it.severity] = (bySeverity[it.severity] || 0) + 1;
  }

  return {
    ok: true,
    format: model.format,
    revision,
    summary: {
      totalRows: model.format === 'ass' ? model.rows.length : model.cues.length,
      totalIssues: issues.length,
      truncated: issues.length > limit,
      bySeverity,
      byType,
      glossaryCount: glossary.length,
      openNotesCount: notes.filter(n => n && !n.done && !n.resolved).length,
    },
    issues: issues.slice(0, limit),
  };
}

function defaultEventSpec(model, style, start, end, text, role = '') {
  const sample = model.doc.events.find(e => e.style === style) || model.doc.events[0];
  return {
    layer: sample?.layer || '0',
    style,
    name: role ? `[${role.replace(/^\[|\]$/g, '')}]` : '',
    margins: sample?.margins || ['0', '0', '0'],
    effect: sample?.effect || '',
    start,
    end,
    text,
  };
}

function applyRoleToText(text, role) {
  const clean = String(role || '').replace(/^\[|\]$/g, '').trim();
  return karaokeMod.setSpeakerTagInText(String(text || ''), clean ? `[${clean}]` : '');
}

function editEnSentenceSafe(model, enSent, s, e, newText) {
  const hasWordSlices = (enSent.events && enSent.events.length > 1) || (enSent.words && enSent.words.length > 0 && karaokeMod.isKaraokeLine(enSent.events?.[0]?.text || ''));
  const prevRole = roleOfSentence(enSent);
  if (!hasWordSlices) {
    const ev = enSent.events[0];
    if (!ev) return;
    model.doc.setEventTime(ev, s, e);
    model.doc.setEventText(ev, newText);
    if (prevRole) model.doc.setEventName(ev, `[${prevRole}]`);
    enSent.start = s; enSent.end = e; enSent.text = assPlainText(newText, true);
    return;
  }
  const leadRole = /^\s*(\[[^\]\r\n]{1,40}\]\s*)/.exec(newText)?.[1] || '';
  const bodyText = leadRole ? newText.slice(leadRole.length) : newText;
  const oldLeadRole = /^\s*(\[[^\]\r\n]{1,40}\]\s*)/.exec(enSent.text || '')?.[1] || '';
  const prevWords = enSent.words;
  const prevText = enSent.text;
  if (oldLeadRole) {
    enSent.text = (enSent.text || '').slice(oldLeadRole.length);
    if (enSent.words?.length && /^\[[^\]]+\]$/.test(String(enSent.words[0].w || '').trim())) {
      enSent.words = enSent.words.slice(1);
    }
  }
  karaokeMod.editWordSentence(model.doc, model.wordStyle, enSent, s, e, bodyText);
  if (leadRole) {
    for (const ev of enSent.events || []) {
      const t = String(ev.text || '');
      const head = /^(?:\s*\{[^}]*\})*/.exec(t)[0];
      const rest = t.slice(head.length);
      if (!/^\s*\[[^\]]+\]/.test(rest)) {
        model.doc.setEventText(ev, head + leadRole + rest);
      }
      model.doc.setEventName(ev, `[${leadRole.trim().replace(/^\[|\]$/g, '')}]`);
    }
    enSent.text = leadRole + bodyText;
  } else if (prevWords && prevText && !enSent.text) {
    enSent.text = bodyText;
  }
}

function retimeRowSafe(model, row, s, e) {
  if (row.zh) {
    row.zh.start = s; row.zh.end = e;
    model.doc.setEventTime(row.zh.events[0], s, e);
  }
  if (row.en) {
    editEnSentenceSafe(model, row.en, s, e, row.en.text);
  }
  row.start = s; row.end = e;
}

function splitTextAtBoundary(raw, explicit) {
  if (Array.isArray(explicit) && explicit.length === 2) return [String(explicit[0]).trim(), String(explicit[1]).trim()];
  const clean = stripLeadingRole(raw).trim();
  if (!clean) return ['', ''];
  const lines = clean.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const mid = Math.ceil(lines.length / 2);
    return [lines.slice(0, mid).join('\n'), lines.slice(mid).join('\n')];
  }
  if (clean.length < 2) return [clean, ''];
  const mid = Math.floor(clean.length / 2);
  let best = -1, bestDist = Infinity;
  for (let i = 1; i < clean.length - 1; i++) {
    const ch = clean[i];
    if (/[ ,，。！？；：、;:.!?]/.test(ch)) {
      const d = Math.abs(i - mid);
      const bonus = /[。！？；.!?;]/.test(ch) ? -3 : /[,，、:]/.test(ch) ? -1.5 : 0;
      if (d + bonus < bestDist) { bestDist = d + bonus; best = i + (/[ ,，。！？；：、;:.!?]/.test(ch) && ch !== ' ' ? 1 : 0); }
    }
  }
  const pos = best > 0 && best < clean.length ? best : mid;
  return [clean.slice(0, pos).trim(), clean.slice(pos).trim()];
}

function setAssRowRole(model, row, role) {
  const clean = String(role || '').replace(/^\[|\]$/g, '').trim();
  const evName = clean ? `[${clean}]` : '';
  if (row.zh) {
    const newText = applyRoleToText(row.zh.events[0].text, clean);
    model.doc.setEventText(row.zh.events[0], newText);
    for (const ev of row.zh.events) model.doc.setEventName(ev, evName);
    row.zh.text = assPlainText(newText, true);
  }
  if (row.en) {
    const newText = applyRoleToText(stripLeadingRole(row.en.text), clean);
    editEnSentenceSafe(model, row.en, row.en.start, row.en.end, newText);
    for (const ev of row.en.events) model.doc.setEventName(ev, evName);
  }
}

function snapshotRow(model, idx) {
  if (model.format === 'srt') {
    const c = model.cues[idx];
    return c ? { id: idx + 1, start: round3(c.start), end: round3(c.end), text: (c.lines || []).join('\n') } : null;
  }
  const r = model.rows[idx];
  return r ? {
    id: idx + 1,
    start: round3(r.start),
    end: round3(r.end),
    role: roleOfSentence(r.zh) || roleOfSentence(r.en) || '',
    zh: r.zh ? r.zh.text : '',
    en: r.en ? r.en.text : '',
  } : null;
}

function applyEdits(text, format, ops, opts = {}) {
  if (!Array.isArray(ops) || !ops.length) {
    throw Object.assign(new Error('缺少编辑操作数组 ops'), { statusCode: 400 });
  }
  const prevRev = revisionOf(text);
  if (opts.expectedRevision && String(opts.expectedRevision) !== prevRev) {
    throw Object.assign(new Error('稿件版本已变化，请重新 read 获取最新 revision'), {
      statusCode: 409,
      expectedRevision: String(opts.expectedRevision),
      currentRevision: prevRev,
    });
  }

  let model = loadDocument(text, format);
  const refresh = () => { model = loadDocument(serializeDocument(model), model.format); };
  const changes = [];
  const warnings = [];
  const opsSummary = [];

  for (let oi = 0; oi < ops.length; oi++) {
    const op = ops[oi];
    if (!op || typeof op !== 'object') throw Object.assign(new Error(`ops[${oi}] 格式非法`), { statusCode: 400 });
    const kind = String(op.op || op.type || '').trim();

    if (kind === 'update') {
      const id = Number(op.id);
      if (!Number.isInteger(id) || id < 1) throw Object.assign(new Error(`ops[${oi}]: 无效的 id`), { statusCode: 400 });
      const idx = id - 1;
      if (model.format === 'srt') {
        const cue = model.cues[idx];
        if (!cue) throw Object.assign(new Error(`ops[${oi}]: 找不到第 ${id} 行`), { statusCode: 404 });
        const before = snapshotRow(model, idx);
        if (op.expectedText != null && before.text !== String(op.expectedText)) {
          throw Object.assign(new Error(`ops[${oi}]: 第 ${id} 行文本与 expectedText 不一致`), { statusCode: 409, id, actual: before.text });
        }
        if (op.start != null && Number(op.start) < 0) throw Object.assign(new Error(`ops[${oi}]: start 不能为负数`), { statusCode: 400 });
        const s = op.start != null ? Number(op.start) : cue.start;
        const e = op.end != null ? Number(op.end) : cue.end;
        if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) throw Object.assign(new Error(`ops[${oi}]: 无效时间区间`), { statusCode: 400 });
        srtMod.editSrtCue(cue, s, e, op.text != null ? String(op.text) : undefined);
        const after = snapshotRow(model, idx);
        changes.push({ op: kind, id, before, after });
        opsSummary.push({ op: kind, id, ok: true });
      } else {
        const row = model.rows[idx];
        if (!row) throw Object.assign(new Error(`ops[${oi}]: 找不到第 ${id} 行`), { statusCode: 404 });
        const before = snapshotRow(model, idx);
        if (op.expectedZh != null && before.zh !== String(op.expectedZh)) {
          throw Object.assign(new Error(`ops[${oi}]: 第 ${id} 行中文与 expectedZh 不一致`), { statusCode: 409, id, actual: before.zh });
        }
        if (op.expectedEn != null && before.en !== String(op.expectedEn)) {
          throw Object.assign(new Error(`ops[${oi}]: 第 ${id} 行英文与 expectedEn 不一致`), { statusCode: 409, id, actual: before.en });
        }
        if (op.start != null && Number(op.start) < 0) throw Object.assign(new Error(`ops[${oi}]: start 不能为负数`), { statusCode: 400 });
        const s = op.start != null ? Number(op.start) : row.start;
        const e = op.end != null ? Number(op.end) : row.end;
        if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) throw Object.assign(new Error(`ops[${oi}]: 无效时间区间`), { statusCode: 400 });
        const timeChanged = Math.abs(s - row.start) > 1e-4 || Math.abs(e - row.end) > 1e-4;
        let needRefresh = false;
        if (op.zh != null) {
          let nextZh = String(op.zh);
          if (before.role && !/^\s*\[[^\]]+\]/.test(nextZh) && nextZh.trim()) {
            nextZh = applyRoleToText(nextZh, before.role);
          }
          if (row.zh) karaokeMod.editAnchorSentence(model.doc, row.zh, s, e, nextZh);
          else {
            model.doc.appendEvent(defaultEventSpec(model, model.zhStyle, s, e, nextZh, before.role));
            needRefresh = true;
          }
        }
        if (op.en != null) {
          let nextEn = String(op.en);
          if (before.role && !/^\s*\[[^\]]+\]/.test(nextEn) && nextEn.trim()) {
            nextEn = applyRoleToText(nextEn, before.role);
          }
          if (row.en) editEnSentenceSafe(model, row.en, s, e, nextEn);
          else {
            model.doc.appendEvent(defaultEventSpec(model, model.enStyle, s, e, nextEn, before.role));
            needRefresh = true;
          }
        }
        if (timeChanged) {
          if (op.zh == null && row.zh) {
            row.zh.start = s; row.zh.end = e;
            model.doc.setEventTime(row.zh.events[0], s, e);
          }
          if (op.en == null && row.en) {
            editEnSentenceSafe(model, row.en, s, e, row.en.text);
          }
          row.start = s; row.end = e;
        }
        if (needRefresh) refresh();
        if (op.role !== undefined && model.rows[idx]) {
          setAssRowRole(model, model.rows[idx], op.role);
        }
        changes.push({ op: kind, id, before, after: needRefresh ? { id, start: round3(s), end: round3(e), zh: op.zh != null ? (before.role && !/^\s*\[[^\]]+\]/.test(String(op.zh)) ? applyRoleToText(op.zh, before.role) : String(op.zh)) : before.zh, en: op.en != null ? (before.role && !/^\s*\[[^\]]+\]/.test(String(op.en)) ? applyRoleToText(op.en, before.role) : String(op.en)) : before.en, role: op.role ?? before.role } : snapshotRow(model, idx) });
        opsSummary.push({ op: kind, id, ok: true });
      }
    } else if (kind === 'replace') {
      const find = String(op.find ?? '');
      const repl = String(op.replace ?? '');
      if (!find) throw Object.assign(new Error(`ops[${oi}]: find 不能为空`), { statusCode: 400 });
      const flags = 'g' + (op.caseSensitive ? '' : 'i');
      let re;
      try { re = op.regex ? new RegExp(find, flags) : new RegExp(escapeRegExp(find), flags); }
      catch (e) { throw Object.assign(new Error(`ops[${oi}]: 无效正则: ${e.message}`), { statusCode: 400 }); }
      const target = op.target || 'all';
      const idSet = Array.isArray(op.ids) && op.ids.length ? new Set(op.ids.map(Number)) : null;
      const startSec = op.startSec != null ? Number(op.startSec) : null;
      const endSec = op.endSec != null ? Number(op.endSec) : null;
      const roleFilter = op.role != null && String(op.role).trim() !== '' ? String(op.role).trim().toLowerCase() : '';
      let replaced = 0;

      if (model.format === 'srt') {
        for (let i = 0; i < model.cues.length; i++) {
          const id = i + 1;
          const c = model.cues[i];
          if (idSet && !idSet.has(id)) continue;
          if (Number.isFinite(startSec) && c.end < startSec) continue;
          if (Number.isFinite(endSec) && c.start > endSec) continue;
          const before = snapshotRow(model, i);
          const next = before.text.replace(re, repl);
          if (next !== before.text) {
            srtMod.editSrtCue(c, c.start, c.end, next);
            changes.push({ op: kind, id, before, after: snapshotRow(model, i) });
            replaced++;
          }
        }
      } else {
        for (let i = 0; i < model.rows.length; i++) {
          const id = i + 1;
          const r = model.rows[i];
          if (idSet && !idSet.has(id)) continue;
          if (Number.isFinite(startSec) && r.end < startSec) continue;
          if (Number.isFinite(endSec) && r.start > endSec) continue;
          const role = (roleOfSentence(r.zh) || roleOfSentence(r.en) || '').toLowerCase();
          if (roleFilter && role !== roleFilter) continue;
          const before = snapshotRow(model, i);
          let hit = false;
          if ((target === 'zh' || target === 'all') && r.zh) {
            const nextZh = r.zh.text.replace(re, repl);
            if (nextZh !== r.zh.text) { karaokeMod.editAnchorSentence(model.doc, r.zh, r.zh.start, r.zh.end, nextZh); hit = true; }
          }
          if ((target === 'en' || target === 'all') && r.en) {
            const nextEn = r.en.text.replace(re, repl);
            if (nextEn !== r.en.text) { editEnSentenceSafe(model, r.en, r.en.start, r.en.end, nextEn); hit = true; }
          }
          if (hit) {
            changes.push({ op: kind, id, before, after: snapshotRow(model, i) });
            replaced++;
          }
        }
      }
      opsSummary.push({ op: kind, replaced });
    } else if (kind === 'insert') {
      const s = Number(op.start);
      const e = Number(op.end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) {
        throw Object.assign(new Error(`ops[${oi}]: 无效时间区间（要求 0 <= start < end）`), { statusCode: 400 });
      }
      if (model.format === 'srt') {
        const lines = String(op.text || '').replace(/\r\n?/g, '\n').split('\n');
        const marker = { id: 0, start: s, end: e, lines, bad: null };
        model.cues.push(marker);
        model.cues.sort((a, b) => a.start - b.start || a.end - b.end);
        model.cues.forEach((c, k) => { c.id = k + 1; });
        changes.push({ op: kind, after: { id: marker.id, start: round3(s), end: round3(e), text: lines.join('\n') } });
      } else {
        const role = String(op.role || '').trim();
        const zhText = op.zh != null ? String(op.zh) : '';
        const enText = op.en != null ? String(op.en) : '';
        if (!zhText && !enText) throw Object.assign(new Error(`ops[${oi}]: insert 至少需要 zh 或 en`), { statusCode: 400 });
        if (zhText) model.doc.appendEvent(defaultEventSpec(model, op.zhStyle || model.zhStyle, s, e, applyRoleToText(zhText, role), role));
        if (enText) model.doc.appendEvent(defaultEventSpec(model, op.enStyle || model.enStyle, s, e, applyRoleToText(enText, role), role));
        refresh();
        const assignedIdx = model.rows.findIndex(r => Math.abs(r.start - s) < 0.01 && Math.abs(r.end - e) < 0.01 && (zhText ? r.zh?.text.includes(zhText) : r.en?.text.includes(enText)));
        changes.push({ op: kind, after: { id: assignedIdx >= 0 ? assignedIdx + 1 : null, start: round3(s), end: round3(e), zh: zhText, en: enText, role } });
      }
      opsSummary.push({ op: kind, ok: true });
    } else if (kind === 'delete') {
      const ids = [...new Set([...(op.id != null ? [Number(op.id)] : []), ...(Array.isArray(op.ids) ? op.ids.map(Number) : [])])]
        .filter(n => Number.isInteger(n) && n >= 1)
        .sort((a, b) => b - a);
      if (!ids.length) throw Object.assign(new Error(`ops[${oi}]: 缺少待删除 id`), { statusCode: 400 });
      for (const id of ids) {
        const idx = id - 1;
        if (model.format === 'srt') {
          if (!model.cues[idx]) throw Object.assign(new Error(`ops[${oi}]: 找不到第 ${id} 行`), { statusCode: 404 });
          changes.push({ op: kind, id, before: snapshotRow(model, idx), after: null });
          model.cues.splice(idx, 1);
        } else {
          const row = model.rows[idx];
          if (!row) throw Object.assign(new Error(`ops[${oi}]: 找不到第 ${id} 行`), { statusCode: 404 });
          changes.push({ op: kind, id, before: snapshotRow(model, idx), after: null });
          const toDel = [...(row.zh?.events || []), ...(row.en?.events || [])];
          if (toDel.length) model.doc.deleteEvents(toDel);
        }
      }
      if (model.format === 'srt') model.cues.forEach((c, k) => { c.id = k + 1; });
      refresh();
      opsSummary.push({ op: kind, deleted: ids.length });
    } else if (kind === 'split') {
      const id = Number(op.id);
      const idx = id - 1;
      if (model.format === 'srt') {
        const cue = model.cues[idx];
        if (!cue) throw Object.assign(new Error(`ops[${oi}]: 找不到第 ${id} 行`), { statusCode: 404 });
        const before = snapshotRow(model, idx);
        let mid;
        if (op.atSec != null) {
          const reqMid = Number(op.atSec);
          if (!Number.isFinite(reqMid) || reqMid <= cue.start + 0.05 || reqMid >= cue.end - 0.05) {
            throw Object.assign(new Error(`ops[${oi}]: atSec (${op.atSec}) 必须严格位于 (${round3(cue.start + 0.05)}, ${round3(cue.end - 0.05)}) 之间`), { statusCode: 400 });
          }
          mid = reqMid;
        } else {
          mid = (cue.start + cue.end) / 2;
        }
        const [partA, partB] = (op.firstText != null || op.secondText != null)
          ? [String(op.firstText ?? ''), String(op.secondText ?? '')]
          : splitTextAtBoundary(before.text);
        if (!partA.trim() || !partB.trim()) throw Object.assign(new Error(`ops[${oi}]: 拆分结果存在空文本，请显式传入 firstText/secondText`), { statusCode: 400 });
        srtMod.editSrtCue(cue, cue.start, mid, partA);
        model.cues.splice(idx + 1, 0, { id: idx + 2, start: mid, end: before.end, lines: partB.split('\n'), bad: null });
        model.cues.forEach((c, k) => { c.id = k + 1; });
        changes.push({ op: kind, id, before, after: [snapshotRow(model, idx), snapshotRow(model, idx + 1)] });
      } else {
        const row = model.rows[idx];
        if (!row) throw Object.assign(new Error(`ops[${oi}]: 找不到第 ${id} 行`), { statusCode: 404 });
        const before = snapshotRow(model, idx);
        let mid;
        if (op.atSec != null) {
          const reqMid = Number(op.atSec);
          if (!Number.isFinite(reqMid) || reqMid <= row.start + 0.05 || reqMid >= row.end - 0.05) {
            throw Object.assign(new Error(`ops[${oi}]: atSec (${op.atSec}) 必须严格位于 (${round3(row.start + 0.05)}, ${round3(row.end - 0.05)}) 之间`), { statusCode: 400 });
          }
          mid = reqMid;
        } else {
          mid = (row.start + row.end) / 2;
        }
        const [zh1, zh2] = row.zh ? splitTextAtBoundary(row.zh.text, op.zhSplit) : ['', ''];
        const [en1, en2] = row.en ? splitTextAtBoundary(row.en.text, op.enSplit) : ['', ''];
        const role = before.role;
        if (row.zh) {
          karaokeMod.editAnchorSentence(model.doc, row.zh, row.start, mid, applyRoleToText(zh1, role));
          model.doc.appendEvent(defaultEventSpec(model, row.zh.style, mid, before.end, applyRoleToText(zh2, role), role));
        }
        if (row.en) {
          editEnSentenceSafe(model, row.en, row.start, mid, applyRoleToText(en1, role));
          model.doc.appendEvent(defaultEventSpec(model, row.en.style, mid, before.end, applyRoleToText(en2, role), role));
        }
        refresh();
        changes.push({ op: kind, id, before, splitAt: round3(mid) });
      }
      opsSummary.push({ op: kind, id, ok: true });
    } else if (kind === 'merge') {
      const ids = [...new Set((Array.isArray(op.ids) ? op.ids : []).map(Number).filter(n => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
      if (ids.length < 2) throw Object.assign(new Error(`ops[${oi}]: merge 至少需要 2 个 id`), { statusCode: 400 });
      const zhSep = op.zhSep != null ? String(op.zhSep) : ' ';
      const enSep = op.enSep != null ? String(op.enSep) : ' ';
      const textSep = op.textSep != null ? String(op.textSep) : (op.zhSep != null ? String(op.zhSep) : '\n');
      if (model.format === 'srt') {
        const picked = ids.map(id => model.cues[id - 1]).filter(Boolean);
        if (picked.length < 2) throw Object.assign(new Error(`ops[${oi}]: 找不到足够的待合并行`), { statusCode: 404 });
        const start = Math.min(...picked.map(c => c.start));
        const end = Math.max(...picked.map(c => c.end));
        const text = picked.map(c => c.lines.join('\n')).join(textSep);
        srtMod.editSrtCue(picked[0], start, end, text);
        for (let k = ids.length - 1; k >= 1; k--) model.cues.splice(ids[k] - 1, 1);
        model.cues.forEach((c, k) => { c.id = k + 1; });
        changes.push({ op: kind, ids, after: { id: ids[0], start: round3(start), end: round3(end), text } });
      } else {
        const picked = ids.map(id => model.rows[id - 1]).filter(Boolean);
        if (picked.length < 2) throw Object.assign(new Error(`ops[${oi}]: 找不到足够的待合并行`), { statusCode: 404 });
        const start = Math.min(...picked.map(r => r.start));
        const end = Math.max(...picked.map(r => r.end));
        const role = roleOfSentence(picked[0].zh) || roleOfSentence(picked[0].en) || '';
        const zhJoined = picked.map(r => stripLeadingRole(r.zh?.text || '').trim()).filter(Boolean).join(zhSep);
        const enJoined = picked.map(r => stripLeadingRole(r.en?.text || '').trim()).filter(Boolean).join(enSep);
        const toDel = [];
        for (const r of picked) {
          if (r.zh?.events) toDel.push(...r.zh.events);
          if (r.en?.events) toDel.push(...r.en.events);
        }
        if (toDel.length) model.doc.deleteEvents(toDel);
        if (zhJoined) model.doc.appendEvent(defaultEventSpec(model, model.zhStyle, start, end, applyRoleToText(zhJoined, role), role));
        if (enJoined) model.doc.appendEvent(defaultEventSpec(model, model.enStyle, start, end, applyRoleToText(enJoined, role), role));
        refresh();
        const assignedIdx = model.rows.findIndex(r => Math.abs(r.start - start) < 0.01 && Math.abs(r.end - end) < 0.01);
        changes.push({ op: kind, ids, after: { id: assignedIdx >= 0 ? assignedIdx + 1 : null, start: round3(start), end: round3(end), zh: zhJoined, en: enJoined, role } });
      }
      opsSummary.push({ op: kind, merged: ids.length });
    } else if (kind === 'shift') {
      const delta = Number(op.deltaSec);
      if (!Number.isFinite(delta) || Math.abs(delta) < 1e-6) throw Object.assign(new Error(`ops[${oi}]: deltaSec 无效`), { statusCode: 400 });
      const idSet = Array.isArray(op.ids) && op.ids.length ? new Set(op.ids.map(Number)) : null;
      const startSec = op.startSec != null ? Number(op.startSec) : null;
      const endSec = op.endSec != null ? Number(op.endSec) : null;
      let shifted = 0, clamped = 0;
      const sample = [];
      if (model.format === 'srt') {
        for (let i = 0; i < model.cues.length; i++) {
          const c = model.cues[i];
          if (idSet && !idSet.has(i + 1)) continue;
          if (Number.isFinite(startSec) && c.end < startSec) continue;
          if (Number.isFinite(endSec) && c.start > endSec) continue;
          const prevS = round3(c.start), prevE = round3(c.end);
          const dur = Math.max(0.01, c.end - c.start);
          const rawS = c.start + delta;
          if (rawS < 0) clamped++;
          const ns = Math.max(0, rawS);
          srtMod.editSrtCue(c, ns, ns + dur);
          if (sample.length < 50) sample.push({ id: i + 1, before: [prevS, prevE], after: [round3(ns), round3(ns + dur)] });
          shifted++;
        }
      } else {
        for (let i = 0; i < model.rows.length; i++) {
          const r = model.rows[i];
          if (idSet && !idSet.has(i + 1)) continue;
          if (Number.isFinite(startSec) && r.end < startSec) continue;
          if (Number.isFinite(endSec) && r.start > endSec) continue;
          const prevS = round3(r.start), prevE = round3(r.end);
          const dur = Math.max(0.01, r.end - r.start);
          const rawS = r.start + delta;
          if (rawS < 0) clamped++;
          const ns = Math.max(0, rawS);
          retimeRowSafe(model, r, ns, ns + dur);
          if (sample.length < 50) sample.push({ id: i + 1, before: [prevS, prevE], after: [round3(ns), round3(ns + dur)] });
          shifted++;
        }
      }
      if (clamped > 0) warnings.push(`shift 有 ${clamped} 条字幕起点被截断至 0s，可能打乱相对同步或制造重叠，请检查 auditAfter`);
      changes.push({ op: kind, deltaSec: delta, shifted, clamped, rows: sample });
      opsSummary.push({ op: kind, shifted, clamped });
    } else if (kind === 'fix-overlaps') {
      const mode = op.mode === 'push-next' ? 'push-next' : 'trim-prev';
      const minGap = Number.isFinite(Number(op.minGapSec)) ? Math.max(0, Number(op.minGapSec)) : 0.05;
      let fixed = 0;
      const list = model.format === 'srt' ? model.cues : model.rows;
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1], cur = list[i];
        if (cur.start < prev.end + minGap - 1e-4) {
          if (mode === 'trim-prev') {
            const newEnd = Math.max(prev.start + 0.1, cur.start - minGap);
            if (newEnd < prev.end - 1e-4) {
              if (model.format === 'srt') srtMod.editSrtCue(prev, prev.start, newEnd);
              else retimeRowSafe(model, prev, prev.start, newEnd);
              changes.push({ op: kind, id: i, beforeEnd: round3(prev.end), afterEnd: round3(newEnd) });
              fixed++;
            }
          } else {
            const dur = Math.max(0.1, cur.end - cur.start);
            const newStart = prev.end + minGap;
            if (newStart > cur.start + 1e-4) {
              if (model.format === 'srt') srtMod.editSrtCue(cur, newStart, newStart + dur);
              else retimeRowSafe(model, cur, newStart, newStart + dur);
              changes.push({ op: kind, id: i + 1, beforeStart: round3(cur.start), afterStart: round3(newStart) });
              fixed++;
            }
          }
        }
      }
      opsSummary.push({ op: kind, mode, minGapSec: minGap, fixed });
    } else if (kind === 'role') {
      if (model.format !== 'ass') throw Object.assign(new Error(`ops[${oi}]: SRT 不支持角色标注`), { statusCode: 400 });
      const from = op.from != null ? String(op.from).replace(/^\[|\]$/g, '').trim() : null;
      const to = String(op.to ?? '').replace(/^\[|\]$/g, '').trim();
      const idSet = Array.isArray(op.ids) && op.ids.length ? new Set(op.ids.map(Number)) : null;
      let updated = 0;
      for (let i = 0; i < model.rows.length; i++) {
        const r = model.rows[i];
        const cur = roleOfSentence(r.zh) || roleOfSentence(r.en) || '';
        if (idSet && !idSet.has(i + 1)) continue;
        if (from !== null && cur.toLowerCase() !== from.toLowerCase()) continue;
        if (cur === to) continue;
        const before = snapshotRow(model, i);
        setAssRowRole(model, r, to);
        changes.push({ op: kind, id: i + 1, before, after: snapshotRow(model, i) });
        updated++;
      }
      opsSummary.push({ op: kind, updated });
    } else if (kind === 'normalize-punct') {
      if (model.format !== 'ass') throw Object.assign(new Error(`ops[${oi}]: 标点规整仅适用于 ASS 中文轨`), { statusCode: 400 });
      const idSet = Array.isArray(op.ids) && op.ids.length ? new Set(op.ids.map(Number)) : null;
      let changed = 0;
      for (let i = 0; i < model.rows.length; i++) {
        const r = model.rows[i];
        if (!r.zh || (idSet && !idSet.has(i + 1))) continue;
        const nextZh = karaokeMod.normalizeZhPunctuation(r.zh.text);
        if (nextZh !== r.zh.text) {
          const before = snapshotRow(model, i);
          karaokeMod.editAnchorSentence(model.doc, r.zh, r.zh.start, r.zh.end, nextZh);
          changes.push({ op: kind, id: i + 1, before, after: snapshotRow(model, i) });
          changed++;
        }
      }
      opsSummary.push({ op: kind, changed });
    } else if (kind === 'word-repair') {
      if (model.format !== 'ass') throw Object.assign(new Error(`ops[${oi}]: 逐词修复仅适用于 ASS`), { statusCode: 400 });
      const rows = model.doc.events.map(ev => ({ ev, start: ev.start, end: ev.end, text: ev.text || '' }));
      const analysis = repairWordsMod.analyzeDamage(rows);
      let repaired = 0;
      if (analysis.damaged) {
        const plan = repairWordsMod.planRepair(analysis);
        for (const e of plan.edits) { model.doc.setEventText(e.row.ev, e.text); repaired++; }
        if (plan.deletes.length) model.doc.deleteEvents(plan.deletes.map(d => d.row.ev));
        refresh();
      }
      opsSummary.push({ op: kind, repaired, summary: analysis.damaged ? repairWordsMod.repairSummary(analysis, repairWordsMod.planRepair(analysis)) : '无损坏' });
      if (repaired) changes.push({ op: kind, repaired });
    } else if (kind === 'glossary-apply') {
      const terms = Array.isArray(op.terms) ? op.terms.filter(x => x && x.src && x.dst) : parseGlossaryText(opts.glossaryText || '');
      if (!terms.length) throw Object.assign(new Error(`ops[${oi}]: 缺少可应用的术语词条`), { statusCode: 400 });
      let updated = 0;
      if (model.format === 'ass') {
        const idSet = Array.isArray(op.ids) && op.ids.length ? new Set(op.ids.map(Number)) : null;
        for (let i = 0; i < model.rows.length; i++) {
          const r = model.rows[i];
          if (!r.zh || (idSet && !idSet.has(i + 1))) continue;
          let nextZh = r.zh.text;
          for (const g of terms) {
            if (!r.en?.text || !new RegExp(`\\b${escapeRegExp(g.src)}\\b`, 'i').test(r.en.text)) continue;
            if (nextZh.includes(g.dst)) continue;
            // 安全替换英文原词残留，并在中文环境中收敛多余的 ASCII 空格
            const hasCjkDst = CJK_RE.test(g.dst);
            nextZh = nextZh.replace(new RegExp(escapeRegExp(g.src), 'gi'), g.dst);
            if (hasCjkDst) {
              nextZh = nextZh
                .replace(/([\u3400-\u9fff\uf900-\ufaff])[ ]+([\u3400-\u9fff\uf900-\ufaff])/g, '$1$2')
                .replace(/([\u3400-\u9fff\uf900-\ufaff])[ ]+([\u3400-\u9fff\uf900-\ufaff])/g, '$1$2');
            }
          }
          if (nextZh !== r.zh.text) {
            const before = snapshotRow(model, i);
            karaokeMod.editAnchorSentence(model.doc, r.zh, r.zh.start, r.zh.end, nextZh);
            changes.push({ op: kind, id: i + 1, before, after: snapshotRow(model, i) });
            updated++;
          }
        }
      }
      opsSummary.push({ op: kind, updated });
    } else {
      throw Object.assign(new Error(`ops[${oi}]: 未知操作类型 "${kind}"`), { statusCode: 400 });
    }
  }

  const outText = serializeDocument(model);
  const nextRev = revisionOf(outText);
  const out = {
    ok: true,
    dryRun: !!opts.dryRun,
    format: model.format,
    previousRevision: prevRev,
    revision: nextRev,
    changedCount: changes.length,
    opsSummary,
    ...(warnings.length ? { warnings } : {}),
    changes: changes.slice(0, 200),
    truncatedChanges: changes.length > 200,
    text: outText,
  };
  if (opts.auditAfter) {
    out.auditAfter = auditDocument(outText, model.format, {
      glossary: parseGlossaryText(opts.glossaryText || ''),
      notes: Array.isArray(opts.notes) ? opts.notes : [],
    }).summary;
  }
  return out;
}

/* ─────────── 快照备份与恢复 ─────────── */
function backupDir(projDir) {
  return path.join(projDir, BACKUP_DIR_NAME);
}

function saveBackup(projDir, content, ext, reason = 'agent-edit') {
  const dir = backupDir(projDir);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rev = revisionOf(content).slice(0, 8);
  const safeReason = String(reason || 'edit').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 32) || 'edit';
  const name = `${stamp}_${rev}_${safeReason}.${ext === 'srt' ? 'srt' : 'ass'}`;
  const full = path.join(dir, name);
  fs.writeFileSync(full, content, 'utf8');
  // 清理多余历史备份，仅保留最近 MAX_BACKUPS 份
  try {
    const entries = fs.readdirSync(dir)
      .filter(f => /\.(?:ass|srt)$/i.test(f))
      .sort()
      .reverse();
    for (const old of entries.slice(MAX_BACKUPS)) {
      try { fs.unlinkSync(path.join(dir, old)); } catch {}
    }
  } catch {}
  return { name, revision: revisionOf(content), size: Buffer.byteLength(content, 'utf8'), createdAt: new Date().toISOString() };
}

function listBackups(projDir) {
  const dir = backupDir(projDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => /\.(?:ass|srt)$/i.test(f))
    .map(name => {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      const parts = name.replace(/\.(?:ass|srt)$/i, '').split('_');
      return { name, size: st.size, mtime: st.mtime.toISOString(), shortRev: parts[1] || '', reason: parts.slice(2).join('_') || '' };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

function restoreBackup(projDir, name) {
  const clean = String(name || '');
  if (!/^[A-Za-z0-9._-]+\.(?:ass|srt)$/i.test(clean) || clean.includes('..')) {
    throw Object.assign(new Error('无效的备份文件名'), { statusCode: 400 });
  }
  const full = path.join(backupDir(projDir), clean);
  if (!fs.existsSync(full)) throw Object.assign(new Error('备份不存在'), { statusCode: 404 });
  return fs.readFileSync(full, 'utf8');
}

function summarizeOpCounts(opsSummary) {
  const counts = new Map();
  for (const s of Array.isArray(opsSummary) ? opsSummary : []) {
    const k = String((s && s.op) || 'update');
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return [...counts.entries()].map(([k, n]) => (n > 1 ? `${k} × ${n}` : k)).join('、');
}

function summarizeAgentChanges(changes, limit = 6) {
  const lines = [];
  for (const c of Array.isArray(changes) ? changes : []) {
    if (lines.length >= limit) break;
    if (!c) continue;
    const idLabel = c.id != null ? `#${c.id}` : c.op || '';
    if (c.op === 'delete') {
      const oldTxt = (c.before && (c.before.zh || c.before.en || c.before.text)) || '';
      lines.push(`${idLabel} [删除] ${String(oldTxt).slice(0, 60)}`);
    } else if (c.op === 'insert') {
      const newTxt = (c.after && (c.after.zh || c.after.en || c.after.text)) || '';
      lines.push(`${idLabel} [新增] ${String(newTxt).slice(0, 60)}`);
    } else if (c.before && c.after) {
      const diffs = [];
      if (c.before.en !== c.after.en && c.after.en != null) diffs.push(`EN: "${String(c.before.en).slice(0, 42)}" → "${String(c.after.en).slice(0, 42)}"`);
      if (c.before.zh !== c.after.zh && c.after.zh != null) diffs.push(`ZH: "${String(c.before.zh).slice(0, 32)}" → "${String(c.after.zh).slice(0, 32)}"`);
      if (!diffs.length && c.before.text !== c.after.text && c.after.text != null) diffs.push(`"${String(c.before.text).slice(0, 42)}" → "${String(c.after.text).slice(0, 42)}"`);
      if (!diffs.length && (c.before.start !== c.after.start || c.before.end !== c.after.end)) diffs.push(`${c.before.start}-${c.before.end} → ${c.after.start}-${c.after.end}`);
      if (diffs.length) lines.push(`${idLabel} ${diffs.join(' | ')}`);
    }
  }
  const total = Array.isArray(changes) ? changes.length : 0;
  if (total > lines.length) lines.push(`…另有 ${total - lines.length} 处修改`);
  return lines.join('\n').slice(0, 980);
}

function buildAgentOpLogEntry({ action = 'agent-edit', format = '', opsSummary = [], changedCount = 0, changes = [], reason = '', backupName = '', restoredName = '' } = {}) {
  const id = 'ag_' + crypto.randomBytes(6).toString('hex');
  const t = new Date().toISOString();
  if (action === 'agent-restore') {
    const detail = restoredName
      ? `从快照恢复：${restoredName}${backupName ? `（安全备份：${backupName}）` : ''}`
      : `恢复快照${backupName ? `（安全备份：${backupName}）` : ''}`;
    return {
      id,
      t,
      source: 'agent',
      action: 'agent-restore',
      target: format ? `subtitle.${format}` : '恢复快照',
      detail: detail.slice(0, 400),
      text: '',
      why: String(reason || 'agent-restore').slice(0, 400),
    };
  }
  const opsDesc = summarizeOpCounts(opsSummary);
  const count = Number(changedCount) || (Array.isArray(changes) ? changes.length : 0);
  const detailParts = [`共 ${count} 处`];
  if (opsDesc) detailParts.push(opsDesc);
  if (backupName) detailParts.push(`备份：${backupName}`);
  const ranges = [];
  for (const c of Array.isArray(changes) ? changes : []) {
    const ref = (c && (c.after || c.before)) || null;
    if (ref && Number.isFinite(ref.start) && Number.isFinite(ref.end) && ref.start >= 0 && ref.end > ref.start) {
      ranges.push({ start: Number(ref.start), end: Number(ref.end) });
    }
  }
  const global = !ranges.length || ranges.length > 32;
  return {
    id,
    t,
    source: 'agent',
    action: 'agent-edit',
    target: format ? `subtitle.${format}（${count} 处）` : `共 ${count} 处`,
    detail: detailParts.join(' · ').slice(0, 400),
    text: summarizeAgentChanges(changes),
    why: String(reason || 'agent-edit').slice(0, 400),
    scope: { version: 1, global, ranges: global ? [] : ranges },
  };
}

function appendOpLogFile(projDir, entry) {
  const p = path.join(projDir, 'oplog.json');
  let list = [];
  if (fs.existsSync(p)) {
    const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('操作日志文件格式无效');
    list = parsed;
  }
  const eid = String((entry && entry.id) || '').slice(0, 80);
  if (eid && list.some(e => e && e.id === eid)) return { ok: true, written: 0 };
  const record = {
    ...(eid ? { id: eid } : {}),
    t: (entry && entry.t) || new Date().toISOString(),
    ...(entry && entry.source === 'agent' ? { source: 'agent' } : {}),
    ...(entry && entry.scope && entry.scope.version === 1 ? { scope: entry.scope } : {}),
    action: String((entry && entry.action) || '').slice(0, 60),
    target: String((entry && entry.target) || '').slice(0, 120),
    detail: String((entry && entry.detail) || '').slice(0, 400),
    text: String((entry && entry.text) || '').slice(0, 1000),
    why: String((entry && entry.why) || '').slice(0, 400),
  };
  list.push(record);
  const tmpPath = `${p}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(list), 'utf8');
    fs.renameSync(tmpPath, p);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }
  return { ok: true, written: 1, entry: record };
}

const TOOL_SCHEMA = {
  protocol: 2,
  description: 'SubFabric Agent 模式工具集：除初稿分句/翻译回填外，完整支持字幕读取、搜索、质量体检、原子编辑（含 dryRun/revision 乐观锁/自动备份）、备注协作、术语表读取与多模态音视频片段抽取。',
  auth: 'HTTP 请求带 X-SubFabric-Agent-Token（从 <dataDir>/.agent-session.json 读取）；CLI 会自动发现会话并在离线时直接操作项目文件。',
  endpoints: [
    { method: 'GET', path: '/api/agent/info', cli: 'info', summary: '探测会话、版本与能力列表' },
    { method: 'GET', path: '/api/agent/schema', cli: 'schema', summary: '获取完整工具参数说明' },
    { method: 'GET', path: '/api/agent/projects', cli: 'list', summary: '列出所有项目与初稿状态' },
    { method: 'GET', path: '/api/projects/:id/agent-status', cli: 'status <id>', summary: '查看项目分句/翻译剩余批与运行态' },
    { method: 'POST', path: '/api/projects/:id/agent-stop', cli: 'stop <id>', summary: '安全停止运行中任务并保留断点' },
    { method: 'POST', path: '/api/projects/:id/agent-export', cli: 'export <id>', summary: '批量导出剩余分句/翻译任务' },
    { method: 'POST', path: '/api/projects/:id/agent-import', cli: 'import <id>', summary: '批量校验回填分句/翻译结果' },
    { method: 'POST', path: '/api/projects/:id/agent-finalize-reseg', cli: 'finalize-reseg <id>', summary: '分句落盘并停在翻译前' },
    { method: 'POST', path: '/api/projects/:id/agent-continue', cli: 'continue <id>', summary: '恢复原流水线' },
    { method: 'POST', path: '/api/projects/:id/agent-read', cli: 'read <id>', summary: '分页读取/搜索/筛选字幕行（支持双语配对、角色、时间范围、正则、上下文与逐词时间）' },
    { method: 'POST', path: '/api/projects/:id/agent-audit', cli: 'audit <id>', summary: '一键体检：时间异常、重叠、过快/过长、漏翻、未译、逐词损坏、粘连词、残留中文行、术语不一致与未解决备注' },
    { method: 'POST', path: '/api/projects/:id/agent-edit', cli: 'edit <id> --in patch.json', summary: '原子编辑字幕（dryRun 预览 diff / expectedRevision 乐观锁 / 自动备份 / 记操作日志）' },
    { method: 'GET', path: '/api/projects/:id/agent-backups', cli: 'backups <id>', summary: '列出 .agent-backups 快照列表' },
    { method: 'POST', path: '/api/projects/:id/agent-restore', cli: 'restore <id> --name <file>', summary: '恢复指定快照（恢复前自动备份当前状态）' },
    { method: 'GET/POST/PATCH/DELETE', path: '/api/projects/:id/agent-notes', cli: 'notes <id>', summary: '读写/标记解决/删除人工审校备注' },
    { method: 'GET', path: '/api/projects/:id/agent-glossary', cli: 'glossary <id>', summary: '读取该项目当前翻译方案的术语表' },
    { method: 'POST', path: '/api/projects/:id/agent-media', cli: 'media <id>', summary: '抽取指定时间点的视频帧 PNG 或音频 WAV 片段供多模态模型核实口型、画面文字与语气' },
  ],
  editOps: [
    { op: 'update', fields: 'id, start?, end?, zh?, en?, text?, role?, expectedZh?, expectedEn?, expectedText?' },
    { op: 'replace', fields: 'find, replace, target?(zh|en|all), regex?, caseSensitive?, role?, startSec?, endSec?, ids?' },
    { op: 'insert', fields: 'start, end, zh?, en?, text?, role?, zhStyle?, enStyle?' },
    { op: 'delete', fields: 'id? | ids?' },
    { op: 'split', fields: 'id, atSec?, zhSplit?:[a,b], enSplit?:[a,b], firstText?, secondText?' },
    { op: 'merge', fields: 'ids:[...], zhSep?, enSep?' },
    { op: 'shift', fields: 'deltaSec, ids?, startSec?, endSec?' },
    { op: 'fix-overlaps', fields: 'mode?(trim-prev|push-next), minGapSec?' },
    { op: 'role', fields: 'from?, to, ids?' },
    { op: 'normalize-punct', fields: 'ids?' },
    { op: 'word-repair', fields: '(none)' },
    { op: 'glossary-apply', fields: 'terms?:[{src,dst}], ids?' },
  ],
};

module.exports = {
  revisionOf,
  detectFormat,
  parseGlossaryText,
  loadDocument,
  readRows,
  auditDocument,
  applyEdits,
  saveBackup,
  listBackups,
  restoreBackup,
  buildAgentOpLogEntry,
  appendOpLogFile,
  TOOL_SCHEMA,
};
