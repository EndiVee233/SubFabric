'use strict';
/**
 * SubFabric Agent 模式 zero-dependency stdio MCP Server（JSON-RPC 2.0）。
 * 用法：node editor/agent-mcp.js [--data-dir <path>]
 * 自动发现本机 SubFabric（.agent-session.json），断线/重启自动重连；
 * 服务未运行时，read / audit / edit / backups / restore / notes / preflight / redact / unredact /
 * terms / export_final / op_log / diff 仍可离线直接操作项目文件。
 * subfabric_media 直接返回 MCP 原生 image/png（支持 atSecs 多帧批量抽帧）或 audio/wav 内容块。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const agentEdit = require('./agent-edit.js');

const DEFAULT_DATA_DIR = path.resolve(__dirname, '..');
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && i + 1 < argv.length) return path.resolve(argv[i + 1]);
  }
  return path.resolve(process.env.SUBFABRIC_DATA_DIR || DEFAULT_DATA_DIR);
}

const DATA_DIR = parseDataDir(process.argv.slice(2));

function readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function isLoopbackOrigin(origin) {
  try {
    const u = new URL(String(origin || ''));
    if (u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch { return false; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

async function discoverSession() {
  const session = readJsonSafe(path.join(DATA_DIR, '.agent-session.json'));
  if (!session || !session.origin || !session.token) return null;
  if (!isLoopbackOrigin(session.origin)) return null;
  if (!pidAlive(Number(session.pid))) return null;
  try {
    const r = await fetch(session.origin + '/api/agent/info', {
      headers: { 'X-SubFabric-Agent-Token': session.token },
      signal: AbortSignal.timeout(2500),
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
    const retryAfter = r.headers.get('retry-after');
    if (retryAfter) err.retryAfter = retryAfter;
    throw err;
  }
  return data;
}

function safeOfflineProjectDir(id) {
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) throw new Error('无效的项目 ID');
  const projectsRoot = path.resolve(DATA_DIR, 'projects');
  const projDir = path.resolve(projectsRoot, id);
  const rel = path.relative(projectsRoot, projDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('无效的项目路径');
  return projDir;
}

function offlineSubtitleLoc(id) {
  const projDir = safeOfflineProjectDir(id);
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

function offlineListProjects() {
  const dir = path.join(DATA_DIR, 'projects');
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const meta = readJsonSafe(path.join(dir, e.name, 'project.json'));
    if (!meta) continue;
    out.push({ id: meta.id || e.name, name: meta.name || e.name, modifiedAt: meta.modifiedAt || '', format: meta.format || null, draft: meta.draft || null });
  }
  out.sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
  return out;
}

function offlineReadNotes(projDir) {
  const a = readJsonSafe(path.join(projDir, 'notes.json'));
  return Array.isArray(a) ? a : [];
}

function offlineWriteNotes(projDir, list) {
  const p = path.join(projDir, 'notes.json');
  const tmp = `${p}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8');
    fs.renameSync(tmp, p);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function isResegEffectivelyDone(statusData) {
  const draft = statusData?.draft || {};
  const translate = statusData?.translate;
  const hasSubtitle = !!(statusData?.files?.subtitle);
  const alreadyTranslated = !!draft.translated || (translate && !translate.error && translate.doneLines > 0);
  const draftFinished = draft.status === 'done' || !!draft.skippedTranslate;
  return !!draft.resegDone || alreadyTranslated || (draftFinished && hasSubtitle);
}

function summarizeBatchStatus(statusData, exportedData) {
  const active = statusData?.active || {};
  const isRunning = Object.values(active).some(Boolean);
  const reseg = statusData?.reseg || null;
  const translate = statusData?.translate || null;
  const resegDone = isResegEffectivelyDone(statusData);
  let stage = 'done';
  if (reseg && !reseg.error && reseg.remainingBatches > 0 && !resegDone) stage = 'reseg';
  else if (reseg && !reseg.error && reseg.remainingBatches === 0 && !resegDone) stage = 'finalize-reseg';
  else if (translate && !translate.error && translate.remainingLines > 0) stage = 'translate';
  const batches = Array.isArray(exportedData?.batches)
    ? exportedData.batches.map(b => ({
        batchIndex: b.batchIndex,
        batchKey: b.batchKey || null,
        count: b.count,
        lo: b.lo ?? undefined,
        hi: b.hi ?? undefined,
        fromLine: b.fromLine ?? undefined,
        toLine: b.toLine ?? undefined,
        status: 'pending',
      }))
    : [];
  return {
    ok: true,
    isRunning,
    stage,
    reseg: reseg && !reseg.error ? {
      totalBatches: reseg.totalBatches,
      doneBatches: reseg.doneBatches,
      remainingBatches: reseg.remainingBatches,
      todoIndices: reseg.todoIndices || [],
    } : reseg,
    translate: translate && !translate.error ? {
      totalLines: translate.totalLines,
      doneLines: translate.doneLines,
      remainingLines: translate.remainingLines,
      totalBatches: translate.totalBatches,
      batchSize: translate.batchSize,
      sourceKey: translate.sourceKey,
    } : translate,
    pendingBatches: batches,
  };
}

function recommendNextAction(statusData, auditSummary) {
  const active = statusData?.active || {};
  if (Object.values(active).some(Boolean)) {
    return { nextAction: 'wait-or-stop', reason: '项目仍有运行中的任务，可调用 subfabric_wait 等待或 subfabric_stop 暂停' };
  }
  const reseg = statusData?.reseg;
  const resegDone = isResegEffectivelyDone(statusData);
  if (reseg && !reseg.error && !resegDone) {
    if (reseg.remainingBatches > 0) {
      return { nextAction: 'export-reseg', reason: `语义分句还剩 ${reseg.remainingBatches} 批，请调用 subfabric_export(stage="reseg")` };
    }
    return { nextAction: 'finalize-reseg', reason: '语义分句已全部完成，请先用 dryRun=true 检查后调用 subfabric_finalize_reseg' };
  }
  const translate = statusData?.translate;
  if (translate && !translate.error && translate.remainingLines > 0) {
    return { nextAction: 'export-translate', reason: `翻译还剩 ${translate.remainingLines} 行，请调用 subfabric_export(stage="translate")` };
  }
  if (auditSummary && auditSummary.total > 0) {
    return { nextAction: 'audit-and-polish', reason: `字幕已生成，体检发现 ${auditSummary.total} 项问题，可精修校对` };
  }
  return { nextAction: 'done', reason: '分句、翻译与基础体检均已完成，可调用 subfabric_export_final 确认交付' };
}

const OFFLINE_CAPABILITIES = [
  'list', 'read', 'audit', 'edit', 'backups', 'restore', 'notes',
  'preflight', 'redact', 'unredact', 'terms', 'export_final', 'op_log', 'diff',
];

const TOOLS = [
  {
    name: 'subfabric_info',
    description: 'Check SubFabric Agent session status, version, dataDir, and available capabilities.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'subfabric_list_projects',
    description: 'List all SubFabric subtitle projects with draft/format status (works online and offline).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'subfabric_project_status',
    description: 'Inspect a project running state, remaining reseg/translate batches, and recent draft logs (online required).',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'subfabric_continue',
    description: 'Resume the project pipeline from its saved checkpoint (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        modelId: { type: 'string' },
      },
    },
  },
  {
    name: 'subfabric_wait',
    description: 'Poll project running state until no background job is active or timeout is reached (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 600, default: 60 },
        pollMs: { type: 'integer', minimum: 200, maximum: 10000, default: 1000 },
      },
    },
  },
  {
    name: 'subfabric_batch_status',
    description: 'Return stable batchKey-tagged status of remaining reseg/translate batches (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        stage: { type: 'string', enum: ['auto', 'reseg', 'translate'], default: 'auto' },
      },
    },
  },
  {
    name: 'subfabric_resume_plan',
    description: 'One-shot handoff summary for a new session: running state, remaining batches, audit counts, and recommended nextAction (online required).',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'subfabric_preflight',
    description: 'Validate reseg/translate batches before import using server punctPairsSane rules, index bounds, duplicate checks, JSON-array shell detection, and moderation risk warnings (works online and offline).',
    inputSchema: {
      type: 'object',
      required: ['stage'],
      properties: {
        projectId: { type: 'string' },
        stage: { type: 'string', enum: ['reseg', 'translate'] },
        batches: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'subfabric_redact',
    description: 'Deterministically mask profanity/moderation-risk words with ZZ<idx>ZZ placeholders and return the reversible mapping table.',
    inputSchema: {
      type: 'object',
      required: ['words'],
      properties: {
        words: { type: 'array', description: 'Array of strings or { idx, word } objects.' },
        extraTerms: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'subfabric_unredact',
    description: 'Restore ZZ<idx>ZZ placeholders using the map from subfabric_redact and report any missing or leftover markers.',
    inputSchema: {
      type: 'object',
      required: ['text', 'map'],
      properties: {
        text: { type: 'string' },
        map: { type: 'object' },
      },
    },
  },
  {
    name: 'subfabric_read',
    description: 'Read, paginate, filter, or search subtitle cues (bilingual ASS pairs or SRT cues) with optional word timings and surrounding context.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        search: { type: 'string' },
        regex: { type: 'boolean' },
        caseSensitive: { type: 'boolean' },
        lang: { type: 'string', enum: ['all', 'zh', 'en'] },
        role: { type: 'string' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        ids: { type: 'array', items: { type: 'integer' } },
        includeWords: { type: 'boolean' },
        contextBefore: { type: 'integer', minimum: 0, maximum: 10 },
        contextAfter: { type: 'integer', minimum: 0, maximum: 10 },
      },
    },
  },
  {
    name: 'subfabric_audit',
    description: 'Run a comprehensive subtitle quality audit: timing errors, overlaps, CPS, long lines, missing/untranslated lines, karaoke damage, glued words, ghost zh rows, glossary mismatches, and open reviewer notes.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
        maxZhCps: { type: 'number' },
        maxEnCps: { type: 'number' },
        maxZhLen: { type: 'integer' },
        maxEnLen: { type: 'integer' },
      },
    },
  },
  {
    name: 'subfabric_terms',
    description: 'Extract recurring Latin proper nouns / names / acronyms across the subtitle with frequency, glossary coverage, and sample Chinese translations (works online and offline).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        minCount: { type: 'integer', minimum: 1, default: 2 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 60 },
      },
    },
  },
  {
    name: 'subfabric_edit',
    description: 'Apply atomic subtitle edits (update, replace, insert, delete, split, merge, shift, fix-overlaps, role, normalize-punct, word-repair, glossary-apply) with dryRun diff, expectedRevision optimistic lock, automatic backup snapshots, and optional auditAfter summary.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'ops'],
      properties: {
        projectId: { type: 'string' },
        ops: { type: 'array', items: { type: 'object' }, description: 'Array of edit ops; call subfabric_info or schema for fields.' },
        expectedRevision: { type: 'string' },
        dryRun: { type: 'boolean' },
        auditAfter: { type: 'boolean' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'subfabric_backups',
    description: 'List automatic .agent-backups snapshots created before edits.',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'subfabric_diff',
    description: 'Compare two backup snapshots or a backup snapshot against the current subtitle file (works online and offline).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'backupA'],
      properties: {
        projectId: { type: 'string' },
        backupA: { type: 'string', description: 'Backup filename in .agent-backups.' },
        backupB: { type: 'string', description: 'Optional second backup filename; omit to compare against current subtitle.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 40 },
      },
    },
  },
  {
    name: 'subfabric_op_log',
    description: 'Read project oplog.json entries, optionally filtered by source (agent | user | all) (works online and offline).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        source: { type: 'string', enum: ['all', 'agent', 'user'], default: 'all' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
    },
  },
  {
    name: 'subfabric_restore',
    description: 'Restore a subtitle snapshot atomically (creates a safety backup of current state first).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'name'],
      properties: { projectId: { type: 'string' }, name: { type: 'string' } },
    },
  },
  {
    name: 'subfabric_notes',
    description: 'Get, add, patch (mark done/undone, edit text or timestamp), or delete reviewer notes in notes.json.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        action: { type: 'string', enum: ['get', 'add', 'patch', 'delete'], default: 'get' },
        id: { type: 'string' },
        at: { type: 'number' },
        text: { type: 'string' },
        done: { type: 'boolean' },
      },
    },
  },
  {
    name: 'subfabric_glossary',
    description: 'Read the active translation scheme glossary for a project (online required).',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'subfabric_media',
    description: 'Extract one or more video frames (PNG images; pass atSecs array up to 8) or an audio clip (WAV) around timestamps for multimodal verification (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        mode: { type: 'string', enum: ['frame', 'audio'], default: 'frame' },
        atSec: { type: 'number' },
        atSecs: { type: 'array', items: { type: 'number' }, maxItems: 8, description: 'Batch extract up to 8 video frames in one call.' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        maxWidth: { type: 'integer' },
      },
    },
  },
  {
    name: 'subfabric_stop',
    description: 'Safely stop a running draft/reseg/translate job while preserving completed checkpoints (online required).',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'subfabric_export',
    description: 'Export remaining reseg or translate batches with stable batchKey identifiers (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        stage: { type: 'string', enum: ['auto', 'reseg', 'translate'], default: 'auto' },
        includeWords: { type: 'boolean' },
        batchIndices: { type: 'array', items: { type: 'integer' } },
      },
    },
  },
  {
    name: 'subfabric_import',
    description: 'Bulk import reseg or translate results back into SubFabric (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        stage: { type: 'string', enum: ['auto', 'reseg', 'translate'] },
        items: { type: 'array', items: { type: 'object' } },
        batches: { type: 'array', items: { type: 'object' } },
        finalize: { type: 'boolean' },
        skipTranslate: { type: 'boolean' },
        atomic: { type: 'boolean' },
      },
    },
  },
  {
    name: 'subfabric_finalize_reseg',
    description: 'Materialize completed reseg.json into subtitle.ass and pause before translation. Supports dryRun and guard="refuseIfTranslated" to avoid overwriting existing translations (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        skipTranslate: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        guard: { type: 'string', enum: ['none', 'refuseIfTranslated'] },
      },
    },
  },
  {
    name: 'subfabric_export_final',
    description: 'Return delivery confirmation metadata for the current subtitle file: path, format, encoding, byte size, row/translation counts, and SHA-256 checksum (works online and offline).',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } },
  },
];

async function runTool(name, args = {}) {
  const session = await discoverSession();
  const pid = args.projectId;
  const enc = pid ? encodeURIComponent(pid) : '';

  if (name === 'subfabric_info') {
    const data = session
      ? { online: true, ...session.info, origin: session.origin, offlineCapabilities: OFFLINE_CAPABILITIES, editOps: agentEdit.TOOL_SCHEMA.editOps }
      : { online: false, dataDir: DATA_DIR, protocol: 2, offlineCapabilities: OFFLINE_CAPABILITIES, editOps: agentEdit.TOOL_SCHEMA.editOps };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_list_projects') {
    const data = session
      ? await callOnline(session, 'GET', '/api/agent/projects')
      : { ok: true, offline: true, projects: offlineListProjects() };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_redact') {
    return { content: [{ type: 'text', text: JSON.stringify(agentEdit.redactWords(args.words, args.extraTerms), null, 2) }] };
  }
  if (name === 'subfabric_unredact') {
    return { content: [{ type: 'text', text: JSON.stringify(agentEdit.unredactText(args.text, args.map), null, 2) }] };
  }
  if (name === 'subfabric_preflight') {
    const stage = String(args.stage || '').toLowerCase();
    const batches = Array.isArray(args.batches) ? args.batches : [];
    const fn = stage === 'reseg' ? agentEdit.preflightResegBatch
      : stage === 'translate' ? agentEdit.preflightTranslateBatch
      : null;
    if (!fn) throw new Error('stage 必须为 reseg 或 translate');
    const results = batches.map(b => fn(b));
    const ok = results.every(r => r.ok);
    const errorCount = results.reduce((s, r) => s + r.issues.filter(x => x.severity === 'error').length, 0);
    const warnCount = results.reduce((s, r) => s + r.issues.filter(x => x.severity === 'warn').length, 0);
    return { content: [{ type: 'text', text: JSON.stringify({ ok, stage, checkedBatches: results.length, errorCount, warnCount, results }, null, 2) }] };
  }
  if (!pid) throw new Error('Missing required argument: projectId');

  if (name === 'subfabric_project_status') {
    if (!session) throw new Error('SubFabric 未在运行（project_status 需在线模式）');
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'GET', `/api/projects/${enc}/agent-status`), null, 2) }] };
  }
  if (name === 'subfabric_continue') {
    if (!session) throw new Error('SubFabric 未在运行（continue 需在线模式）');
    const body = {};
    if (args.modelId) body.modelId = String(args.modelId);
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'POST', `/api/projects/${enc}/agent-continue`, body), null, 2) }] };
  }
  if (name === 'subfabric_wait') {
    if (!session) throw new Error('SubFabric 未在运行（wait 需在线模式）');
    const timeoutMs = Math.max(1000, Math.min(600000, (Number(args.timeoutSec) || 60) * 1000));
    const pollMs = Math.max(200, Math.min(10000, Number(args.pollMs) || 1000));
    const started = Date.now();
    let status = null;
    while (true) {
      status = await callOnline(session, 'GET', `/api/projects/${enc}/agent-status`);
      const isRunning = Object.values(status?.active || {}).some(Boolean);
      if (!isRunning) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, timedOut: false, elapsedMs: Date.now() - started, status }, null, 2) }] };
      }
      if (Date.now() - started >= timeoutMs) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, timedOut: true, elapsedMs: Date.now() - started, status }, null, 2) }] };
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
  }
  if (name === 'subfabric_batch_status') {
    if (!session) throw new Error('SubFabric 未在运行（batch_status 需在线模式）');
    const status = await callOnline(session, 'GET', `/api/projects/${enc}/agent-status`);
    let exported = null;
    if (!Object.values(status?.active || {}).some(Boolean)) {
      try { exported = await callOnline(session, 'POST', `/api/projects/${enc}/agent-export`, { stage: args.stage || 'auto', includeWords: false }); } catch {}
    }
    return { content: [{ type: 'text', text: JSON.stringify(summarizeBatchStatus(status, exported), null, 2) }] };
  }
  if (name === 'subfabric_resume_plan') {
    if (!session) throw new Error('SubFabric 未在运行（resume_plan 需在线模式）');
    const status = await callOnline(session, 'GET', `/api/projects/${enc}/agent-status`);
    let auditSummary = null;
    if (status?.files?.subtitle) {
      try {
        const audit = await callOnline(session, 'POST', `/api/projects/${enc}/agent-audit`, { limit: 20 });
        auditSummary = audit?.summary || null;
      } catch {}
    }
    const rec = recommendNextAction(status, auditSummary);
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, projectId: pid, ...rec, status, auditSummary }, null, 2) }] };
  }
  if (name === 'subfabric_read') {
    const { projectId: _pid, ...opts } = args;
    const data = session
      ? await callOnline(session, 'POST', `/api/projects/${enc}/agent-read`, opts)
      : (() => {
          const loc = offlineSubtitleLoc(pid);
          return { ...agentEdit.readRows(fs.readFileSync(loc.subPath, 'utf8'), loc.format, opts), offline: true };
        })();
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_audit') {
    const { projectId: _pid, ...opts } = args;
    const data = session
      ? await callOnline(session, 'POST', `/api/projects/${enc}/agent-audit`, opts)
      : (() => {
          const loc = offlineSubtitleLoc(pid);
          return { ...agentEdit.auditDocument(fs.readFileSync(loc.subPath, 'utf8'), loc.format, { ...opts, notes: offlineReadNotes(loc.projDir) }), offline: true };
        })();
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_terms') {
    const loc = offlineSubtitleLoc(pid);
    const text = fs.readFileSync(loc.subPath, 'utf8');
    let glossary = [];
    if (session) {
      try {
        const g = await callOnline(session, 'GET', `/api/projects/${enc}/agent-glossary`);
        if (Array.isArray(g?.terms)) glossary = g.terms;
      } catch {}
    }
    const res = agentEdit.analyzeTerms(text, loc.format, { glossary, minCount: args.minCount, limit: args.limit });
    return { content: [{ type: 'text', text: JSON.stringify({ ...res, offline: !session }, null, 2) }] };
  }
  if (name === 'subfabric_edit') {
    const { projectId: _pid, ...payload } = args;
    const data = session
      ? await callOnline(session, 'POST', `/api/projects/${enc}/agent-edit`, payload)
      : (() => {
          const loc = offlineSubtitleLoc(pid);
          const prevText = fs.readFileSync(loc.subPath, 'utf8');
          const res = agentEdit.applyEdits(prevText, loc.format, payload.ops, {
            expectedRevision: payload.expectedRevision,
            dryRun: !!payload.dryRun,
            auditAfter: !!payload.auditAfter,
            notes: offlineReadNotes(loc.projDir),
          });
          const { text: nextText, ...pub } = res;
          if (payload.dryRun || res.changedCount === 0) return { ...pub, offline: true, saved: false };
          const backup = agentEdit.saveBackup(loc.projDir, prevText, loc.format, payload.reason || 'agent-edit');
          writeAtomic(loc.subPath, nextText);
          try {
            agentEdit.appendOpLogFile(loc.projDir, agentEdit.buildAgentOpLogEntry({
              action: 'agent-edit',
              format: loc.format,
              opsSummary: res.opsSummary,
              changedCount: res.changedCount,
              changes: res.changes,
              reason: payload.reason || 'agent-edit',
              backupName: backup.name,
            }));
          } catch {}
          return { ...pub, offline: true, saved: true, backup };
        })();
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_backups') {
    const data = session
      ? await callOnline(session, 'GET', `/api/projects/${enc}/agent-backups`)
      : { ok: true, offline: true, backups: agentEdit.listBackups(safeOfflineProjectDir(pid)) };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_diff') {
    const loc = offlineSubtitleLoc(pid);
    const textA = agentEdit.restoreBackup(loc.projDir, args.backupA);
    const textB = args.backupB
      ? agentEdit.restoreBackup(loc.projDir, args.backupB)
      : fs.readFileSync(loc.subPath, 'utf8');
    const res = agentEdit.diffDocuments(textA, textB, loc.format, { limit: args.limit });
    return { content: [{ type: 'text', text: JSON.stringify({ ...res, backupA: args.backupA, backupB: args.backupB || 'current', offline: !session }, null, 2) }] };
  }
  if (name === 'subfabric_op_log') {
    const projDir = safeOfflineProjectDir(pid);
    const res = agentEdit.readOpLogFile(projDir, { source: args.source, limit: args.limit });
    return { content: [{ type: 'text', text: JSON.stringify({ ...res, offline: !session }, null, 2) }] };
  }
  if (name === 'subfabric_restore') {
    const data = session
      ? await callOnline(session, 'POST', `/api/projects/${enc}/agent-restore`, { name: args.name })
      : (() => {
          const loc = offlineSubtitleLoc(pid);
          const prevText = fs.readFileSync(loc.subPath, 'utf8');
          const restored = agentEdit.restoreBackup(loc.projDir, args.name);
          const safetyBackup = agentEdit.saveBackup(loc.projDir, prevText, loc.format, 'agent-restore');
          writeAtomic(loc.subPath, restored);
          try {
            agentEdit.appendOpLogFile(loc.projDir, agentEdit.buildAgentOpLogEntry({
              action: 'agent-restore',
              format: loc.format,
              restoredName: args.name,
              backupName: safetyBackup.name,
              reason: 'agent-restore',
            }));
          } catch {}
          return { ok: true, offline: true, restored: args.name, safetyBackup, revision: agentEdit.revisionOf(restored) };
        })();
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_notes') {
    const action = String(args.action || 'get').toLowerCase();
    let data;
    if (session) {
      if (action === 'get') data = await callOnline(session, 'GET', `/api/projects/${enc}/agent-notes`);
      else if (action === 'add') data = await callOnline(session, 'POST', `/api/projects/${enc}/agent-notes`, { at: args.at, text: args.text, done: args.done });
      else if (action === 'patch') data = await callOnline(session, 'PATCH', `/api/projects/${enc}/agent-notes`, { id: args.id, at: args.at, text: args.text, done: args.done });
      else if (action === 'delete') data = await callOnline(session, 'DELETE', `/api/projects/${enc}/agent-notes`, { id: args.id });
      else throw new Error('Unknown notes action: ' + action);
    } else {
      const projDir = safeOfflineProjectDir(pid);
      const list = offlineReadNotes(projDir);
      if (action === 'get') data = { ok: true, offline: true, notes: list };
      else if (action === 'add') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('备注内容不能为空');
        const note = { id: 'n_' + crypto.randomBytes(4).toString('hex'), at: Number.isFinite(Number(args.at)) ? Math.max(0, Number(args.at)) : 0, text, source: 'agent', done: !!args.done, createdAt: new Date().toISOString() };
        list.push(note);
        offlineWriteNotes(projDir, list);
        data = { ok: true, offline: true, note, total: list.length };
      } else if (action === 'patch') {
        const n = list.find(x => x.id === args.id);
        if (!n) throw new Error('找不到该备注');
        if (args.text != null) n.text = String(args.text).trim();
        if (args.at != null && Number.isFinite(Number(args.at))) n.at = Math.max(0, Number(args.at));
        if (args.done != null) n.done = !!args.done;
        offlineWriteNotes(projDir, list);
        data = { ok: true, offline: true, note: n };
      } else if (action === 'delete') {
        const next = list.filter(x => x.id !== args.id);
        if (next.length === list.length) throw new Error('找不到该备注');
        offlineWriteNotes(projDir, next);
        data = { ok: true, offline: true, deleted: args.id, total: next.length };
      } else {
        throw new Error('Unknown notes action: ' + action);
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_glossary') {
    if (!session) throw new Error('SubFabric 未在运行（读取全局翻译方案术语表需在线模式）');
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'GET', `/api/projects/${enc}/agent-glossary`), null, 2) }] };
  }
  if (name === 'subfabric_media') {
    if (!session) throw new Error('SubFabric 未在运行（抽取音视频片段需在线模式）');
    const { projectId: _pid, atSecs, ...body } = args;
    if (Array.isArray(atSecs) && atSecs.length > 0 && (body.mode || 'frame') === 'frame') {
      const capped = atSecs.slice(0, 8).map(Number).filter(Number.isFinite);
      if (!capped.length) throw new Error('atSecs 至少需要一个有效时间戳');
      const metas = [];
      const mediaBlocks = [];
      for (const sec of capped) {
        const data = await callOnline(session, 'POST', `/api/projects/${enc}/agent-media`, { ...body, mode: 'frame', atSec: sec });
        const { base64, ...meta } = data;
        metas.push(meta);
        if (base64) {
          mediaBlocks.push({ type: 'image', mimeType: data.mimeType || 'image/png', data: base64 });
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, count: metas.length, frames: metas }, null, 2) }, ...mediaBlocks] };
    }
    const data = await callOnline(session, 'POST', `/api/projects/${enc}/agent-media`, body);
    const { base64, ...meta } = data;
    const content = [{ type: 'text', text: JSON.stringify(meta, null, 2) }];
    if (base64) {
      content.push({
        type: data.mode === 'audio' ? 'audio' : 'image',
        mimeType: data.mimeType || (data.mode === 'audio' ? 'audio/wav' : 'image/png'),
        data: base64,
      });
    }
    return { content };
  }
  if (name === 'subfabric_stop') {
    if (!session) throw new Error('SubFabric 未在运行');
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'POST', `/api/projects/${enc}/agent-stop`, {}), null, 2) }] };
  }
  if (name === 'subfabric_export') {
    if (!session) throw new Error('SubFabric 未在运行');
    const { projectId: _pid, ...body } = args;
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'POST', `/api/projects/${enc}/agent-export`, body), null, 2) }] };
  }
  if (name === 'subfabric_import') {
    if (!session) throw new Error('SubFabric 未在运行');
    const { projectId: _pid, ...body } = args;
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'POST', `/api/projects/${enc}/agent-import`, body), null, 2) }] };
  }
  if (name === 'subfabric_finalize_reseg') {
    if (!session) throw new Error('SubFabric 未在运行');
    const body = { skipTranslate: !!args.skipTranslate };
    if (args.dryRun != null) body.dryRun = !!args.dryRun;
    if (args.guard != null) body.guard = String(args.guard);
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'POST', `/api/projects/${enc}/agent-finalize-reseg`, body), null, 2) }] };
  }
  if (name === 'subfabric_export_final') {
    const loc = offlineSubtitleLoc(pid);
    const text = fs.readFileSync(loc.subPath, 'utf8');
    const summary = agentEdit.exportFinalSummary(loc.subPath, text, loc.format);
    return { content: [{ type: 'text', text: JSON.stringify({ ...summary, offline: !session }, null, 2) }] };
  }
  throw new Error('Unknown tool: ' + name);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;
  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'subfabric-agent-mcp', version: '2.1.1' },
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    if (method === 'ping') {
      if (hasId) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      try {
        const result = await runTool(params?.name, params?.arguments || {});
        send({ jsonrpc: '2.0', id, result });
      } catch (e) {
        const errObj = { ok: false, error: String((e && e.message) || e) };
        if (e?.status) errObj.status = e.status;
        if (e?.retryAfter) errObj.retryAfter = e.retryAfter;
        if (e?.payload?.currentRevision) errObj.currentRevision = e.payload.currentRevision;
        if (e?.payload?.translatedCount != null) errObj.translatedCount = e.payload.translatedCount;
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(errObj) }], isError: true } });
      }
      return;
    }
    if (hasId) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (e) {
    if (hasId) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: String((e && e.message) || e) } });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); }
  catch (e) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  Promise.resolve(handleMessage(msg));
});
