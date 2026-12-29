'use strict';

const { randomUUID } = require('node:crypto');
const { AssDoc } = require('./js/ass.js');
const {
  analyzeKaraoke, pairRows, editAnchorSentence, editWordSentence, retimeAssRow,
  moveAssWordBoundary, rebuildAssWordEvents
} = require('./js/karaoke.js');
const { parseSRT, serializeSRT, editSrtCue } = require('./js/srt.js');

const LEASE_MS = 15_000;
const MAX_RECEIPTS = 10_000;
const MAX_RECEIPT_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY_STEPS = 50;
const MAX_HISTORY_BYTES = 12 * 1024 * 1024;
const MAX_SECONDS = 359_999.99;
const ASS_EVENT_COLUMNS = new Set(['layer', 'start', 'end', 'style', 'name',
  'marginl', 'marginr', 'marginv', 'effect', 'text']);
const validText = value => typeof value === 'string' && value.length <= 16_384 && !value.includes('\0');
const validTime = value => Number.isFinite(value) && value >= 0 && value <= MAX_SECONDS;

function normalizeSubtitle(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function readDocument(format, text) {
  if (format === 'srt') return { rows: parseSRT(text), doc: null, wordStyle: null };
  const doc = new AssDoc(text);
  const { sentences, wordStyle } = analyzeKaraoke(doc);
  return { rows: pairRows(sentences, wordStyle), doc, wordStyle };
}

function eventLineMap(doc) {
  const map = new Map();
  let line = 0;
  for (let i = 0; i < doc.lines.length; i++) {
    if (doc.lines[i] !== null) map.set(i, line++);
  }
  return map;
}

function rowEventLines(row, lineMap) {
  const side = sentence => sentence ? sentence.events.map(ev => lineMap.get(ev.lineIdx)).sort((a, b) => a - b) : [];
  return { zh: side(row.zh), en: side(row.en) };
}

function rowKey(row, lineMap) {
  const { zh, en } = rowEventLines(row, lineMap);
  return JSON.stringify([zh, en]);
}

function describeRow(format, row, entry) {
  const { id, version } = entry;
  const { start, end } = row;
  if (format === 'srt') return { id, version, start, end, text: row.lines.join('\n') };
  const words = (row.en?.words || []).map(({ w, s, e }) => ({ text: w, start: s, end: e }));
  return { id, version, start, end, zh: row.zh?.text ?? null, en: row.en?.text ?? null, words };
}

function assRowState(doc, row, slots) {
  const parts = [];
  for (const side of ['zh', 'en']) {
    for (const ev of row[side]?.events || []) {
      parts.push({ index: ev.lineIdx, slot: slots[ev.lineIdx], side, line: doc.lines[ev.lineIdx] });
    }
  }
  return parts.sort((a, b) => a.index - b.index);
}

function captureRow(format, document, row, slots) {
  if (format === 'ass') return assRowState(document.doc, row, slots);
  return { start: row.start, end: row.end, text: row.lines.join('\n') };
}

// A line slot stays attached to the original ASS position. A row rebuild may
// put several new events in one slot. Other rows can then change length
// without disturbing where a saved revision's events originally belonged.
function assignAssSlots(oldLines, oldSlots, before, document, row, newLines) {
  const oldByLine = new Map(before.map(part => [part.index, part.slot]));
  const newRowLines = rowEventLines(row, newLines);
  const replaced = new Set([...newRowLines.zh, ...newRowLines.en]);
  const gaps = new Map(), retained = [];
  for (let i = 0; i < oldLines.length; i++) {
    if (!oldByLine.has(i)) {
      retained.push(i);
      continue;
    }
    const gap = retained.length;
    if (!gaps.has(gap)) gaps.set(gap, []);
    gaps.get(gap).push(oldSlots[i]);
  }

  let gap = 0, run = 0;
  const slots = [];
  for (const line of document.doc.lines) {
    if (line === null) continue;
    if (replaced.has(slots.length)) {
      const available = gaps.get(gap);
      if (!available) return null;
      slots.push(available[Math.min(run++, available.length - 1)]);
    } else {
      const oldIndex = retained[gap++];
      if (oldLines[oldIndex] !== line) return null;
      slots.push(oldSlots[oldIndex]);
      run = 0;
    }
  }
  return gap === retained.length ? slots : null;
}

function restoreAssRow(document, rows, index, slots, saved) {
  const current = new Set(assRowState(document.doc, document.rows[index], slots).map(part => part.index));
  const lines = document.doc.lines.flatMap((line, i) => current.has(i) ? [] : [{ line, slot: slots[i], index: i }]);
  for (const { line, slot, side } of saved) lines.push({ line, slot, side });
  lines.sort((a, b) => a.slot - b.slot);
  const position = new Map(), restored = { zh: [], en: [] };
  for (let i = 0; i < lines.length; i++) {
    const part = lines[i];
    if (part.side) restored[part.side].push(i);
    else position.set(part.index, i);
  }
  const byKey = new Map(rows.map(({ source, entry }, i) => [
    i === index ? JSON.stringify([restored.zh, restored.en]) : rowKey(source, position), entry
  ]));
  return { raw: lines.map(part => part.line).join('\n'), slots: lines.map(part => part.slot), byKey };
}

function applyEdit(format, document, row, command) {
  const { doc, wordStyle } = document;
  if (command.op === 'time') {
    const { start, end } = command;
    const precision = format === 'ass' ? 100 : 1000;
    if (!validTime(start) || !validTime(end) || Math.round(end * precision) <= Math.round(start * precision)) return false;
    if (format === 'srt') editSrtCue(row, start, end);
    else retimeAssRow(doc, row, start, end);
    return true;
  }
  if (command.op === 'text') {
    const { text, side } = command;
    if (!validText(text)) return false;
    if (format === 'srt') {
      if (side !== undefined || !text.trim() || /\r?\n[^\S\r\n]*\r?\n/.test(text)) return false;
      editSrtCue(row, row.start, row.end, text);
    } else {
      if (!['zh', 'en'].includes(side) || !row[side] || /[\r\n]/.test(text)) return false;
      if (row[side].text === text) return true;
      if (side === 'zh') editAnchorSentence(doc, row.zh, row.zh.start, row.zh.end, text);
      else editWordSentence(doc, wordStyle, row.en, row.en.start, row.en.end, text);
    }
    return true;
  }
  if (command.op === 'word' && format === 'ass') {
    const { index, edge, time } = command;
    if (!Number.isInteger(index) || index < 0 || !['word-start', 'word-end'].includes(edge) || !validTime(time)) return false;
    if (!moveAssWordBoundary(doc, row, index, time, edge)) return false;
    rebuildAssWordEvents(doc, row.en);
    return true;
  }
  return false;
}

/**
 * 字幕会话的权威状态。调用方负责鉴权、排队、广播和文件替换。
 * persist 必须同步比较原文，内容有变时原子替换。在比较或写入失败时抛错。
 */
function createCollabSession({ format, text, persist, now = Date.now }) {
  if (!['ass', 'srt'].includes(format)) throw new TypeError('Unsupported subtitle format');
  if (typeof persist !== 'function') throw new TypeError('Missing subtitle persistence');
  const initial = readDocument(format, text);
  const { doc } = initial;
  if (!initial.rows.length || initial.rows.some(row => !validTime(row.start) || !validTime(row.end) || row.end <= row.start)) {
    throw new Error('No unambiguous editable cues');
  }
  if (format === 'ass') {
    const eventSections = normalizeSubtitle(text).split(/^\s*\[Events\]\s*$/gim);
    const eventSource = eventSections[1]?.split(/^[ \t]*\[/m, 1)[0] || '';
    if (eventSections.length !== 2 || (eventSource.match(/^\s*Format\s*:/gim) || []).length !== 1 ||
        doc.format.at(-1) !== 'text' || !['start', 'end', 'style'].every(name => doc.format.includes(name)) ||
        doc.format.some(name => !ASS_EVENT_COLUMNS.has(name)) || new Set(doc.format).size !== doc.format.length) {
      throw new Error('Unsupported ASS event format');
    }
    const events = initial.rows.flatMap(row => [...(row.zh?.events || []), ...(row.en?.events || [])]);
    if (new Set(events).size !== doc.events.length || events.length !== doc.events.length ||
        doc.lines.filter(line => /^\s*Dialogue\s*:/i.test(line)).length !== doc.events.length) {
      throw new Error('Unmapped subtitle events');
    }
  } else {
    const normalized = content => normalizeSubtitle(content).trimEnd();
    if (normalized(serializeSRT(initial.rows)) !== normalized(text)) throw new Error('SRT cannot round trip without changes');
  }

  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const separator = text.includes('\r\n') ? '\r\n' : '\n';
  const sessionId = randomUUID();
  let revision = 0;
  let entries = initial.rows.map((_, i) => ({ id: String(i + 1), version: 0, stateVersion: 0 }));
  let slots = doc ? doc.lines.map((_, i) => i) : null;
  const histories = new Map();
  const leases = new Map();
  const receipts = new Map();
  let receiptBytes = 0;

  function snapshot() {
    const view = readDocument(format, text);
    const lines = view.doc ? eventLineMap(view.doc) : null;
    return {
      sessionId, revision, format, text,
      entries: view.rows.map((row, i) => {
        const result = describeRow(format, row, entries[i]);
        if (lines) result.eventLines = rowEventLines(row, lines);
        return result;
      })
    };
  }

  function lock(memberId, entryId, token) {
    if (!entries.some(entry => entry.id === entryId)) return { ok: false, reason: 'gone' };
    const lease = leases.get(entryId);
    const instant = now();
    const active = lease && lease.until > instant;
    if (token != null && (!active || lease.memberId !== memberId || lease.token !== token)) {
      return { ok: false, reason: 'expired' };
    }
    if (active && lease.memberId !== memberId) return { ok: false, reason: 'locked' };
    const next = { memberId, token: active ? lease.token : randomUUID(), until: instant + LEASE_MS };
    leases.set(entryId, next);
    return { ok: true, token: next.token, until: next.until, ttlMs: LEASE_MS };
  }

  function release(memberId, entryId, token) {
    const lease = leases.get(entryId);
    if (lease && lease.token === token && lease.memberId === memberId) leases.delete(entryId);
  }

  function releaseMember(memberId, entryIds) {
    for (const [entryId, lease] of leases) {
      if (lease.memberId === memberId && (!entryIds || entryIds.has(entryId))) leases.delete(entryId);
    }
  }

  function receipt(memberId, requestId) {
    const record = receipts.get(JSON.stringify([memberId, requestId]));
    return record ? structuredClone(record.result) : null;
  }

  function forgetMember(memberId) {
    releaseMember(memberId);
    histories.delete(memberId);
    for (const [key, record] of receipts) {
      if (record.memberId !== memberId) continue;
      receipts.delete(key);
      receiptBytes = Math.max(0, receiptBytes - (record.size || 0));
    }
  }

  function history(memberId) {
    const stacks = histories.get(memberId);
    const head = direction => {
      const frame = stacks?.[direction].at(-1);
      if (!frame) return null;
      const { id, entryId, expectedVersion } = frame;
      const conflict = entries.find(entry => entry.id === entryId)?.version !== expectedVersion;
      return { id, entryId, version: expectedVersion, conflict };
    };
    return { undo: head('undo'), redo: head('redo') };
  }

  function skipHistory(memberId, direction, id) {
    if (!['undo', 'redo'].includes(direction)) return false;
    const stacks = histories.get(memberId);
    const candidate = history(memberId)[direction];
    if (!candidate?.conflict || candidate.id !== id) return false;
    stacks.bytes -= stacks[direction].pop().size;
    return true;
  }

  function advanceHistory(memberId, direction, frame, updated) {
    const stacks = histories.get(memberId) || { undo: [], redo: [], bytes: 0 };
    histories.set(memberId, stacks);
    if (direction) {
      const from = stacks[direction], to = stacks[direction === 'undo' ? 'redo' : 'undo'];
      to.push(from.pop());
      frame.expectedVersion = updated.version;
      // Only a transition made by this same member may renew an adjacent
      // entry version, and only when it restored that entry's expected state.
      const neighbor = from.findLast(item => item.entryId === frame.entryId);
      if (neighbor && (direction === 'undo' ? neighbor.afterVersion : neighbor.beforeVersion) === updated.stateVersion) {
        neighbor.expectedVersion = updated.version;
      }
      return;
    }
    for (const dropped of stacks.redo) stacks.bytes -= dropped.size;
    stacks.redo.length = 0;
    stacks.undo.push(frame);
    stacks.bytes += frame.size;
    while (stacks.undo.length > MAX_HISTORY_STEPS || stacks.bytes > MAX_HISTORY_BYTES) {
      stacks.bytes -= stacks.undo.shift().size;
    }
  }

  function submit(memberId, command, authorize = () => true) {
    if (command?.sessionId !== sessionId || typeof command.requestId !== 'string' || !/^[\w-]{1,80}$/.test(command.requestId)) {
      return { ok: false, reason: 'invalid_request' };
    }
    const key = JSON.stringify([memberId, command.requestId]);
    const args = JSON.stringify([command.entryId, command.version, command.token, command.op, command.side,
      command.text, command.start, command.end, command.index, command.edge, command.time, command.historyId]);
    const receipt = receipts.get(key);
    if (receipt) return receipt.args === args ? structuredClone(receipt.result) : { ok: false, reason: 'request_reused' };

    const direction = ['undo', 'redo'].includes(command.op) ? command.op : null;
    const frame = direction ? histories.get(memberId)?.[direction].at(-1) : null;
    if (direction && (!frame || frame.id !== command.historyId || frame.entryId !== command.entryId)) {
      return { ok: false, reason: 'history_changed' };
    }
    const index = entries.findIndex(entry => entry.id === command.entryId);
    if (index < 0) return { ok: false, reason: 'gone' };
    const lease = leases.get(command.entryId);
    if (!lease || lease.memberId !== memberId || lease.token !== command.token || lease.until <= now()) {
      return { ok: false, reason: 'expired' };
    }
    const document = readDocument(format, text);
    const row = document.rows[index];
    const entry = entries[index];
    if (entry.version !== command.version || (frame && frame.expectedVersion !== entry.version)) {
      return { ok: false, reason: frame ? 'history_conflict' : 'conflict', current: describeRow(format, row, entry) };
    }
    const beforeEdit = { start: row.start, end: row.end };
    if (!authorize(beforeEdit, beforeEdit)) return { ok: false, reason: 'readonly' };
    const saved = frame && (direction === 'undo' ? frame.before : frame.after);
    const before = frame ? null : captureRow(format, document, row, slots);
    const oldLines = document.doc?.lines.slice();
    const ordered = document.rows.map((source, i) => ({ source, entry: entries[i] }));
    let raw, nextSlots = slots, byKey;
    if (frame && format === 'ass') {
      ({ raw, slots: nextSlots, byKey } = restoreAssRow(document, ordered, index, slots, saved));
    } else {
      if (frame) editSrtCue(row, saved.start, saved.end, saved.text);
      else if (!applyEdit(format, document, row, command)) return { ok: false, reason: 'invalid_edit' };
      if (format === 'ass') {
        const lineMap = eventLineMap(document.doc);
        byKey = new Map(ordered.map(x => [rowKey(x.source, lineMap), x.entry]));
        nextSlots = assignAssSlots(oldLines, slots, before, document, row, lineMap);
        if (!nextSlots) return { ok: false, reason: 'unstable_mapping' };
        raw = document.doc.serialize();
      } else {
        ordered.sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end || Number(a.entry.id) - Number(b.entry.id));
        raw = serializeSRT(ordered.map(x => x.source));
      }
    }

    const nextText = bom + normalizeSubtitle(raw).replace(/\n/g, separator);
    const reparsed = readDocument(format, nextText);
    let mapped;
    if (format === 'ass') {
      const reparsedLines = eventLineMap(reparsed.doc);
      mapped = reparsed.rows.map(source => byKey.get(rowKey(source, reparsedLines)));
    } else {
      mapped = ordered.map(x => x.entry);
      if (serializeSRT(reparsed.rows) !== raw) return { ok: false, reason: 'unstable_mapping' };
    }
    if (mapped.length !== entries.length || mapped.some(value => !value) || new Set(mapped).size !== entries.length) {
      return { ok: false, reason: 'unstable_mapping' };
    }

    const unchanged = nextText === text;
    const nextRevision = revision + (unchanged ? 0 : 1);
    const stateVersion = frame ? (direction === 'undo' ? frame.beforeVersion : frame.afterVersion) : nextRevision;
    const updated = unchanged ? entry : { id: entry.id, version: nextRevision, stateVersion };
    const afterRow = reparsed.rows[mapped.indexOf(entry)];
    const result = {
      ok: true, revision: nextRevision, requestId: command.requestId,
      entry: describeRow(format, afterRow, updated)
    };
    if (!authorize(beforeEdit, result.entry)) return { ok: false, reason: 'outside_claim' };
    if (frame && unchanged) return { ok: false, reason: 'history_conflict' };
    if (unchanged) result.unchanged = true;
    const size = Buffer.byteLength(key) + Buffer.byteLength(args) + Buffer.byteLength(JSON.stringify(result));
    if (size > MAX_RECEIPT_BYTES) return { ok: false, reason: 'session_limit' };

    let step = frame;
    if (!step && !unchanged) {
      const after = captureRow(format, reparsed, afterRow, nextSlots);
      const previous = JSON.stringify(before), next = JSON.stringify(after);
      if (previous !== next) {
        step = { id: command.requestId, entryId: entry.id, before, after,
          beforeVersion: entry.stateVersion, afterVersion: stateVersion, expectedVersion: nextRevision,
          size: Buffer.byteLength(previous) + Buffer.byteLength(next) };
      }
    }

    try {
      persist({ expected: text, text: nextText });
    } catch {
      return { ok: false, reason: 'save_failed' };
    }
    if (!unchanged) {
      text = nextText;
      revision = nextRevision;
      entries = mapped.map(value => value === entry ? updated : value);
      slots = nextSlots;
      if (step) advanceHistory(memberId, direction, step, updated);
    }
    while (receipts.size >= MAX_RECEIPTS || (receiptBytes + size > MAX_RECEIPT_BYTES && receipts.size > 0)) {
      const oldestKey = receipts.keys().next().value;
      const oldest = receipts.get(oldestKey);
      receipts.delete(oldestKey);
      receiptBytes = Math.max(0, receiptBytes - (oldest?.size || 0));
    }
    receipts.set(key, { memberId, args, result, size });
    receiptBytes += size;
    return structuredClone(result);
  }

  return { sessionId, snapshot, lock, release, releaseMember, forgetMember, receipt, history, skipHistory, submit };
}

module.exports = { createCollabSession };
