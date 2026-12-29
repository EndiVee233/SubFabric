'use strict';
/* SubFabric Agent 模式 CLI：自动发现本机运行中的 SubFabric 会话（.agent-session.json），
 * 支持暂停运行中任务、批量导出剩余分句/翻译任务、批量校验回填及分句收尾。
 * 服务未运行时，list / status / export / import 仍可离线直接读写项目断点文件。 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const EDITOR_DIR = __dirname;
const DEFAULT_DATA_DIR = path.resolve(EDITOR_DIR, '..');
const resegMod = require(path.join(EDITOR_DIR, 'reseg.js'));
const llmText = require(path.join(EDITOR_DIR, 'llm-text.js'));
const agentEdit = require(path.join(EDITOR_DIR, 'agent-edit.js'));
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function safeOfflineProjectDir(dataDir, id) {
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) throw new Error('无效的项目 ID');
  const projectsRoot = path.resolve(dataDir, 'projects');
  const projDir = path.resolve(projectsRoot, id);
  const rel = path.relative(projectsRoot, projDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('无效的项目路径');
  return projDir;
}

function isLoopbackOrigin(origin) {
  try {
    const u = new URL(String(origin || ''));
    if (u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch { return false; }
}

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (['finalize', 'skip-translate', 'atomic', 'no-words', 'help', 'compact', 'dry-run', 'regex', 'case-sensitive', 'words', 'done', 'undone', 'audit'].includes(k)) {
      flags[k] = true;
    } else if (i + 1 < argv.length) {
      flags[k] = argv[++i];
    } else {
      throw new Error(`Missing value for --${k}`);
    }
  }
  return { cmd: pos[0] || 'help', args: pos.slice(1), flags };
}

function readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

async function discoverSession(dataDir) {
  const session = readJsonSafe(path.join(dataDir, '.agent-session.json'));
  if (!session || !session.origin || !session.token) return null;
  if (!isLoopbackOrigin(session.origin)) return null;
  if (!pidAlive(Number(session.pid))) return null;
  try {
    const r = await fetch(session.origin + '/api/agent/info', {
      headers: { 'X-SubFabric-Agent-Token': session.token },
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const info = await r.json();
    return { ...session, info };
  } catch {
    return null;
  }
}

async function callOnline(session, method, route, body) {
  const headers = { 'X-SubFabric-Agent-Token': session.token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(session.origin + route, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) {
    const err = new Error(data?.error || `HTTP ${r.status}`);
    err.status = r.status;
    err.payload = data;
    throw err;
  }
  return data;
}

function offlineResegState(projDir, meta) {
  const extreme = !!(meta?.draft?.extremeReseg);
  const data = readJsonSafe(path.join(projDir, 'asr.json'));
  if (!data) return null;
  const words = resegMod.flattenWords(resegMod.repairFusedEnglishNumbers(data.segments || []), extreme);
  const batches = resegMod.planBatches(words);
  const sig = resegMod.wordsSig(words) + '|strict-v2' + (extreme ? '|extreme' : '');
  const ck = readJsonSafe(path.join(projDir, 'reseg.json'));
  const done = (ck && ck.words === words.length && ck.sig === sig && ck.batches) ? ck.batches : {};
  const marks = extreme ? resegMod.EXTREME_PUNCT : resegMod.SENT_PUNCT;
  const usable = batches.map(([lo, hi], i) => Array.isArray(done[i]) && done[i].length > 0
    && done[i].every(p => Array.isArray(p) && Number.isInteger(p[0]) && p[0] >= lo && p[0] < hi && marks.has(p[1])));
  return { extreme, words, batches, sig, ck, done, marks, usable };
}

function offlineList(dataDir) {
  const dir = path.join(dataDir, 'projects');
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const meta = readJsonSafe(path.join(dir, e.name, 'project.json'));
    if (!meta) continue;
    out.push({
      id: meta.id || e.name,
      name: meta.name || e.name,
      modifiedAt: meta.modifiedAt || '',
      isRunning: false,
      draft: meta.draft || null,
    });
  }
  out.sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
  return out;
}

function offlineExport(dataDir, id, flags) {
  const projDir = safeOfflineProjectDir(dataDir, id);
  const meta = readJsonSafe(path.join(projDir, 'project.json'));
  if (!meta) throw new Error('项目不存在');
  const stage = flags.stage && flags.stage !== 'auto' ? flags.stage : 'reseg';
  if (stage !== 'reseg') throw new Error('离线模式仅支持 reseg 导出；translate 请启动 SubFabric 后使用在线模式');
  const st = offlineResegState(projDir, meta);
  if (!st) throw new Error('缺少 asr.json');
  const batches = [];
  let remainingBatches = 0;
  for (let b = 0; b < st.batches.length; b++) {
    if (st.usable[b]) continue;
    remainingBatches++;
    const [lo, hi] = st.batches[b];
    const ctx = hi < st.words.length
      ? st.words.slice(hi, hi + resegMod.RESEG_CONTEXT_WORDS)
          .map(w => String((w && w.word) || '') + ((w && w.asrPunct) || '')).join(' ').trim()
      : '';
    batches.push({
      batchIndex: b, lo, hi, count: hi - lo,
      text: st.words.slice(lo, hi).map(w => w.word).join(' '),
      ...(flags['no-words'] ? {} : { words: st.words.slice(lo, hi).map((w, k) => ({ idx: lo + k, word: w.word })) }),
      context: ctx,
      user: resegMod.buildResegUserMessage(st.words, lo, hi),
    });
  }
  const sysPrompt = resegMod.DEFAULT_RESEG_PROMPT
    + (st.extreme ? ' Semicolons, colons and dashes may mark natural boundaries as well.' : '')
    + ' ' + resegMod.RESEG_CONTEXT_RULES;
  return {
    ok: true, offline: true, done: remainingBatches === 0, stage: 'reseg',
    totalWords: st.words.length, totalBatches: st.batches.length,
    doneBatches: st.batches.length - remainingBatches, remainingBatches,
    sig: st.sig, extreme: st.extreme,
    system: sysPrompt,
    batches,
  };
}

function offlineImport(dataDir, id, payload) {
  const projDir = safeOfflineProjectDir(dataDir, id);
  const meta = readJsonSafe(path.join(projDir, 'project.json'));
  if (!meta) throw new Error('项目不存在');
  const st = offlineResegState(projDir, meta);
  if (!st) throw new Error('缺少 asr.json');
  const entries = Array.isArray(payload.items)
    ? payload.items.map(it => ({ batchIndex: Number(it.batchIndex), text: it.text, pairs: it.pairs }))
    : Object.entries(payload.batches || {}).map(([k, v]) => Array.isArray(v) ? { batchIndex: Number(k), pairs: v } : { batchIndex: Number(k), text: String(v || '') });
  if (!entries.length) throw new Error('缺少分句回填数据（items / batches）');

  const atomic = !!payload.atomic;
  const ck = (st.ck && st.ck.sig === st.sig && st.ck.words === st.words.length) ? JSON.parse(JSON.stringify(st.ck)) : { batches: {} };
  ck.words = st.words.length; ck.sig = st.sig; ck.batches = ck.batches || {};
  ck.total = st.batches.length; ck.model = String(payload.model || ck.model || 'agent-mode');
  const failed = [];
  const accepted = [];

  for (const ent of entries) {
    const b = ent.batchIndex;
    if (!Number.isInteger(b) || b < 0 || b >= st.batches.length) { failed.push({ batchIndex: b, error: '批号越界' }); continue; }
    const [lo, hi] = st.batches[b];
    let pairs = Array.isArray(ent.pairs) ? ent.pairs : null;
    let fromExplicitPairs = false;
    if (pairs) {
      fromExplicitPairs = true;
    } else {
      const exact = resegMod.parsePunctCore(String(ent.text || ''), st.words, lo, hi, st.marks);
      pairs = exact.pairs || (resegMod.parsePunctReply(String(ent.text || ''), st.words.length, st.marks) || []).filter(([i]) => i >= lo && i < hi);
    }
    if (!pairs || !pairs.length) { failed.push({ batchIndex: b, error: '未解析到本批可用的标点' }); continue; }
    let clean = pairs.filter(p => Array.isArray(p) && Number.isInteger(p[0]) && p[0] >= lo && p[0] < hi && st.marks.has(p[1]));
    if (fromExplicitPairs && clean.length !== pairs.length) {
      failed.push({ batchIndex: b, error: '标点对含越界或非法标记' });
      continue;
    }
    if (!clean.length) { failed.push({ batchIndex: b, error: '标点不在本批范围内' }); continue; }
    if (!st.extreme && !llmText.punctPairsSane(clean, hi - lo)) {
      const only = clean.filter(p => p[1] !== ',');
      if (only.length && llmText.punctPairsSane(only, hi - lo)) clean = only;
      else { failed.push({ batchIndex: b, error: '标点密度异常' }); continue; }
    }
    accepted.push([String(b), clean]);
  }
  const willWrite = accepted.length > 0 && (!atomic || failed.length === 0);
  if (willWrite) {
    for (const [k, clean] of accepted) ck.batches[k] = clean;
    ck.updatedAt = new Date().toISOString();
    const ckPath = path.join(projDir, 'reseg.json');
    const tmpPath = `${ckPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(ck));
      fs.renameSync(tmpPath, ckPath);
    } finally {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    }
  }
  const stAfter = offlineResegState(projDir, meta);
  const doneBatches = stAfter.usable.filter(Boolean).length;
  return {
    ok: failed.length === 0, offline: true, stage: 'reseg', importedCount: willWrite ? accepted.length : 0,
    totalBatches: stAfter.batches.length, doneBatches,
    remainingBatches: stAfter.batches.length - doneBatches,
    done: doneBatches === stAfter.batches.length, failed,
  };
}

function readInputPayload(flags) {
  const raw = flags.json != null ? String(flags.json)
    : flags.in ? fs.readFileSync(path.resolve(flags.in), 'utf8')
      : fs.readFileSync(0, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function writeOutput(data, flags) {
  const json = flags.compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  if (flags.out) {
    const target = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, json + '\n', 'utf8');
  } else {
    process.stdout.write(json + '\n');
  }
}

function offlineSubtitleLoc(dataDir, id) {
  const projDir = safeOfflineProjectDir(dataDir, id);
  const meta = readJsonSafe(path.join(projDir, 'project.json'));
  if (!meta) throw new Error('项目不存在');
  const file = meta.subtitle && meta.subtitle.file;
  if (!file) throw new Error('项目缺少字幕文件');
  const subPath = path.resolve(projDir, file);
  const rel = path.relative(projDir, subPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('字幕文件路径不合法');
  if (!fs.existsSync(subPath)) throw new Error('字幕文件不存在');
  return { projDir, meta, file, subPath, format: agentEdit.detectFormat('', file) };
}

function offlineReadNotes(projDir) {
  const a = readJsonSafe(path.join(projDir, 'notes.json'));
  return Array.isArray(a) ? a : [];
}

function offlineWriteNotes(projDir, list) {
  const p = path.join(projDir, 'notes.json');
  fs.writeFileSync(p + '.tmp', JSON.stringify(list, null, 1), 'utf8');
  fs.renameSync(p + '.tmp', p);
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || flags.help) {
    process.stdout.write([
      'SubFabric Agent CLI (protocol 2)',
      'Usage: node editor/agent-cli.js [--data-dir <path>] [--compact] <command> [args]',
      'Commands:',
      '  info                       Check online SubFabric agent session',
      '  schema                     Show full HTTP/CLI tool & edit-op schema',
      '  list                       List all projects and task status',
      '  status <projectId>         Inspect reseg/translate remaining tasks',
      '  stop <projectId>           Stop running task safely and keep progress',
      '  export <projectId>         Export all remaining reseg/translate batches',
      '  import <projectId>         Import bulk results from --in <file> or stdin',
      '  finalize-reseg <projectId> Materialize reseg.json into subtitle.ass (pauses before translate)',
      '  continue <projectId>       Resume pipeline via normal retry',
      '  read <projectId>           Read/search/filter subtitle rows (--offset --limit --search --regex --role --lang --start --end --words --ctx-before --ctx-after --ids)',
      '  audit <projectId>          Run quality audit (timing, overlap, CPS, missing zh, karaoke damage, glued words, glossary, notes)',
      '  edit <projectId>           Apply atomic patch from --in <file> or stdin (--dry-run --reason <msg> --expected-rev <sha>)',
      '  backups <projectId>        List .agent-backups snapshots',
      '  restore <projectId>        Restore a snapshot via --name <file>',
      '  notes <projectId>          Read/add/update/delete notes (--action get|add|patch|delete --id <nid> --at <sec> --text <msg> --done)',
      '  glossary <projectId>       Read active translation scheme glossary (online)',
      '  media <projectId>          Extract frame PNG or audio WAV snippet (--mode frame|audio --at <sec> --start <sec> --end <sec> --out <file>)',
    ].join('\n') + '\n');
    return;
  }

  const dataDir = path.resolve(flags['data-dir'] || process.env.SUBFABRIC_DATA_DIR || DEFAULT_DATA_DIR);
  const session = await discoverSession(dataDir);

  if (cmd === 'info') {
    writeOutput(session ? { online: true, ...session.info, origin: session.origin } : { online: false, dataDir }, flags);
    return;
  }
  if (cmd === 'schema') {
    writeOutput(session ? await callOnline(session, 'GET', '/api/agent/schema') : { ok: true, offline: true, ...agentEdit.TOOL_SCHEMA }, flags);
    return;
  }
  if (cmd === 'list') {
    const data = session ? await callOnline(session, 'GET', '/api/agent/projects') : { ok: true, offline: true, projects: offlineList(dataDir) };
    writeOutput(data, flags);
    return;
  }

  const id = args[0];
  if (!id) throw new Error('Missing <projectId>');
  const enc = encodeURIComponent(id);

  if (cmd === 'status') {
    if (session) { writeOutput(await callOnline(session, 'GET', `/api/projects/${enc}/agent-status`), flags); return; }
    const projDir = safeOfflineProjectDir(dataDir, id);
    const meta = readJsonSafe(path.join(projDir, 'project.json'));
    if (!meta) throw new Error('项目不存在');
    const st = offlineResegState(projDir, meta);
    writeOutput({
      id, name: meta.name || id, offline: true, draft: meta.draft || null,
      reseg: st ? { totalWords: st.words.length, totalBatches: st.batches.length, doneBatches: st.usable.filter(Boolean).length, remainingBatches: st.usable.filter(u => !u).length } : null,
    }, flags);
    return;
  }
  if (cmd === 'stop') {
    if (!session) throw new Error('SubFabric 未在运行（无法在线停止任务）');
    writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-stop`, {}), flags);
    return;
  }
  if (cmd === 'export') {
    const data = session
      ? await callOnline(session, 'POST', `/api/projects/${enc}/agent-export`, {
          stage: flags.stage || 'auto',
          includeWords: !flags['no-words'],
        })
      : offlineExport(dataDir, id, flags);
    writeOutput(data, flags);
    return;
  }
  if (cmd === 'import') {
    const payload = readInputPayload(flags);
    if (flags.stage) payload.stage = flags.stage;
    if (flags.finalize) payload.finalize = true;
    if (flags['skip-translate']) payload.skipTranslate = true;
    if (flags.atomic) payload.atomic = true;
    if (flags.model) payload.model = flags.model;
    const data = session
      ? await callOnline(session, 'POST', `/api/projects/${enc}/agent-import`, payload)
      : offlineImport(dataDir, id, payload);
    writeOutput(data, flags);
    return;
  }
  if (cmd === 'finalize-reseg') {
    if (!session) throw new Error('SubFabric 未在运行（需要在线服务来生成字幕轨道）');
    writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-finalize-reseg`, {
      skipTranslate: !!flags['skip-translate'],
    }), flags);
    return;
  }
  if (cmd === 'continue') {
    if (!session) throw new Error('SubFabric 未在运行');
    writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-continue`, {}), flags);
    return;
  }
  if (cmd === 'read') {
    const opts = {};
    if (flags.offset != null) opts.offset = Number(flags.offset);
    if (flags.limit != null) opts.limit = Number(flags.limit);
    if (flags.search != null) opts.search = String(flags.search);
    if (flags.regex) opts.regex = true;
    if (flags['case-sensitive']) opts.caseSensitive = true;
    if (flags.role != null) opts.role = String(flags.role);
    if (flags.lang != null) opts.lang = String(flags.lang);
    if (flags.start != null) opts.startSec = Number(flags.start);
    if (flags.end != null) opts.endSec = Number(flags.end);
    if (flags.words) opts.includeWords = true;
    if (flags['ctx-before'] != null) opts.contextBefore = Number(flags['ctx-before']);
    if (flags['ctx-after'] != null) opts.contextAfter = Number(flags['ctx-after']);
    if (flags.ids != null) opts.ids = String(flags.ids).split(',').map(Number).filter(Number.isInteger);
    if (session) {
      writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-read`, opts), flags);
    } else {
      const loc = offlineSubtitleLoc(dataDir, id);
      writeOutput({ ...agentEdit.readRows(fs.readFileSync(loc.subPath, 'utf8'), loc.format, opts), offline: true }, flags);
    }
    return;
  }
  if (cmd === 'audit') {
    const opts = {};
    if (flags.limit != null) opts.limit = Number(flags.limit);
    if (session) {
      writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-audit`, opts), flags);
    } else {
      const loc = offlineSubtitleLoc(dataDir, id);
      writeOutput({ ...agentEdit.auditDocument(fs.readFileSync(loc.subPath, 'utf8'), loc.format, { ...opts, notes: offlineReadNotes(loc.projDir) }), offline: true }, flags);
    }
    return;
  }
  if (cmd === 'edit') {
    const payload = readInputPayload(flags);
    if (flags['dry-run']) payload.dryRun = true;
    if (flags.reason) payload.reason = flags.reason;
    if (flags['expected-rev']) payload.expectedRevision = flags['expected-rev'];
    if (flags.audit) payload.auditAfter = true;
    if (session) {
      writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-edit`, payload), flags);
    } else {
      const loc = offlineSubtitleLoc(dataDir, id);
      const prevText = fs.readFileSync(loc.subPath, 'utf8');
      const result = agentEdit.applyEdits(prevText, loc.format, payload.ops, {
        expectedRevision: payload.expectedRevision,
        dryRun: !!payload.dryRun,
        auditAfter: !!payload.auditAfter,
        notes: offlineReadNotes(loc.projDir),
      });
      const { text: nextText, ...pub } = result;
      if (payload.dryRun || result.changedCount === 0) {
        writeOutput({ ...pub, offline: true, saved: false }, flags);
        return;
      }
      const backup = agentEdit.saveBackup(loc.projDir, prevText, loc.format, payload.reason || 'agent-edit');
      const tmpPath = `${loc.subPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmpPath, nextText, 'utf8');
        fs.renameSync(tmpPath, loc.subPath);
      } finally {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      }
      try {
        agentEdit.appendOpLogFile(loc.projDir, agentEdit.buildAgentOpLogEntry({
          action: 'agent-edit',
          format: loc.format,
          opsSummary: result.opsSummary,
          changedCount: result.changedCount,
          changes: result.changes,
          reason: payload.reason || 'agent-edit',
          backupName: backup.name,
        }));
      } catch (e) {
        process.stderr.write(`[agent-cli] 操作日志写入失败: ${(e && e.message) || e}\n`);
      }
      writeOutput({ ...pub, offline: true, saved: true, backup }, flags);
    }
    return;
  }
  if (cmd === 'backups') {
    if (session) {
      writeOutput(await callOnline(session, 'GET', `/api/projects/${enc}/agent-backups`), flags);
    } else {
      const projDir = safeOfflineProjectDir(dataDir, id);
      writeOutput({ ok: true, offline: true, backups: agentEdit.listBackups(projDir) }, flags);
    }
    return;
  }
  if (cmd === 'restore') {
    const name = flags.name || args[1];
    if (!name) throw new Error('Missing --name <backupFile>');
    if (session) {
      writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-restore`, { name }), flags);
    } else {
      const loc = offlineSubtitleLoc(dataDir, id);
      const prevText = fs.readFileSync(loc.subPath, 'utf8');
      const restored = agentEdit.restoreBackup(loc.projDir, name);
      const safetyBackup = agentEdit.saveBackup(loc.projDir, prevText, loc.format, 'agent-restore');
      const tmpPath = `${loc.subPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmpPath, restored, 'utf8');
        fs.renameSync(tmpPath, loc.subPath);
      } finally {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      }
      try {
        agentEdit.appendOpLogFile(loc.projDir, agentEdit.buildAgentOpLogEntry({
          action: 'agent-restore',
          format: loc.format,
          restoredName: name,
          backupName: safetyBackup.name,
          reason: 'agent-restore',
        }));
      } catch (e) {
        process.stderr.write(`[agent-cli] 操作日志写入失败: ${(e && e.message) || e}\n`);
      }
      writeOutput({ ok: true, offline: true, restored: name, safetyBackup, revision: agentEdit.revisionOf(restored) }, flags);
    }
    return;
  }
  if (cmd === 'notes') {
    const act = String(flags.action || 'get').toLowerCase();
    if (session) {
      if (act === 'get') {
        writeOutput(await callOnline(session, 'GET', `/api/projects/${enc}/agent-notes`), flags);
      } else if (act === 'add') {
        writeOutput(await callOnline(session, 'POST', `/api/projects/${enc}/agent-notes`, { at: Number(flags.at) || 0, text: flags.text || '', done: !!flags.done }), flags);
      } else if (act === 'patch') {
        const patch = { id: flags.id };
        if (flags.text != null) patch.text = flags.text;
        if (flags.at != null) patch.at = Number(flags.at);
        if (flags.done) patch.done = true;
        else if (flags.undone) patch.done = false;
        writeOutput(await callOnline(session, 'PATCH', `/api/projects/${enc}/agent-notes`, patch), flags);
      } else if (act === 'delete') {
        writeOutput(await callOnline(session, 'DELETE', `/api/projects/${enc}/agent-notes`, { id: flags.id }), flags);
      } else {
        throw new Error('Unknown --action: ' + act);
      }
    } else {
      const projDir = safeOfflineProjectDir(dataDir, id);
      const list = offlineReadNotes(projDir);
      if (act === 'get') { writeOutput({ ok: true, offline: true, notes: list }, flags); return; }
      if (act === 'add') {
        const note = { id: 'n_' + crypto.randomBytes(4).toString('hex'), at: Number(flags.at) || 0, text: String(flags.text || '').trim(), source: 'agent', done: !!flags.done, createdAt: new Date().toISOString() };
        if (!note.text) throw new Error('备注内容不能为空');
        list.push(note); offlineWriteNotes(projDir, list);
        writeOutput({ ok: true, offline: true, note, total: list.length }, flags); return;
      }
      if (act === 'patch') {
        const n = list.find(x => x.id === flags.id); if (!n) throw new Error('找不到该备注');
        if (flags.text != null) n.text = String(flags.text).trim();
        if (flags.at != null && Number.isFinite(Number(flags.at))) n.at = Math.max(0, Number(flags.at));
        if (flags.done) n.done = true;
        else if (flags.undone) n.done = false;
        offlineWriteNotes(projDir, list);
        writeOutput({ ok: true, offline: true, note: n }, flags); return;
      }
      if (act === 'delete') {
        const next = list.filter(x => x.id !== flags.id); if (next.length === list.length) throw new Error('找不到该备注');
        offlineWriteNotes(projDir, next);
        writeOutput({ ok: true, offline: true, deleted: flags.id, total: next.length }, flags); return;
      }
      throw new Error('Unknown --action: ' + act);
    }
    return;
  }
  if (cmd === 'glossary') {
    if (!session) throw new Error('SubFabric 未在运行（读取全局翻译方案术语表需在线模式）');
    writeOutput(await callOnline(session, 'GET', `/api/projects/${enc}/agent-glossary`), flags);
    return;
  }
  if (cmd === 'media') {
    if (!session) throw new Error('SubFabric 未在运行（抽取音视频片段需在线模式）');
    const mode = flags.mode === 'audio' ? 'audio' : 'frame';
    const body = mode === 'audio'
      ? { mode, startSec: Number(flags.start) || 0, endSec: Number(flags.end) || 5 }
      : { mode, atSec: Number(flags.at) || 0 };
    const data = await callOnline(session, 'POST', `/api/projects/${enc}/agent-media`, body);
    if (flags.out && data.base64) {
      const target = path.resolve(flags.out);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(data.base64, 'base64'));
      const { base64: _base64, ...meta } = data;
      process.stdout.write(JSON.stringify({ ...meta, savedTo: target }, null, flags.compact ? 0 : 2) + '\n');
      return;
    }
    writeOutput(data, flags);
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((e) => {
  const errObj = { ok: false, error: String((e && e.message) || e) };
  if (e && e.currentRevision) errObj.currentRevision = e.currentRevision;
  if (e && e.expectedRevision) errObj.expectedRevision = e.expectedRevision;
  process.stderr.write(JSON.stringify(errObj) + '\n');
  process.exit(1);
});
