'use strict';
/**
 * SubFabric Agent 模式 zero-dependency stdio MCP Server（JSON-RPC 2.0）。
 * 用法：node editor/agent-mcp.js [--data-dir <path>]
 * 自动发现本机 SubFabric（.agent-session.json），断线/重启自动重连；
 * 服务未运行时，read / audit / edit / backups / restore / notes 仍可离线直接操作项目文件。
 * subfabric_media 直接返回 MCP 原生 image/png 或 audio/wav 内容块，便于全模态模型核实画面与语气。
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
    err.payload = data;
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
    description: 'Extract a video frame (PNG image) or audio clip (WAV) around a timestamp for multimodal verification (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        mode: { type: 'string', enum: ['frame', 'audio'], default: 'frame' },
        atSec: { type: 'number' },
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
    description: 'Export remaining reseg or translate batches for Agent processing (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        stage: { type: 'string', enum: ['auto', 'reseg', 'translate'], default: 'auto' },
        includeWords: { type: 'boolean' },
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
    description: 'Materialize completed reseg.json into subtitle.ass and pause before translation (online required).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: { projectId: { type: 'string' }, skipTranslate: { type: 'boolean' } },
    },
  },
];

async function runTool(name, args = {}) {
  const session = await discoverSession();
  const pid = args.projectId;
  const enc = pid ? encodeURIComponent(pid) : '';

  if (name === 'subfabric_info') {
    const data = session
      ? { online: true, ...session.info, origin: session.origin, editOps: agentEdit.TOOL_SCHEMA.editOps }
      : { online: false, dataDir: DATA_DIR, protocol: 2, offlineCapabilities: ['list', 'read', 'audit', 'edit', 'backups', 'restore', 'notes'], editOps: agentEdit.TOOL_SCHEMA.editOps };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'subfabric_list_projects') {
    const data = session
      ? await callOnline(session, 'GET', '/api/agent/projects')
      : { ok: true, offline: true, projects: offlineListProjects() };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (!pid) throw new Error('Missing required argument: projectId');

  if (name === 'subfabric_project_status') {
    if (!session) throw new Error('SubFabric 未在运行（project_status 需在线模式）');
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'GET', `/api/projects/${enc}/agent-status`), null, 2) }] };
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
    const { projectId: _pid, ...body } = args;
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
    return { content: [{ type: 'text', text: JSON.stringify(await callOnline(session, 'POST', `/api/projects/${enc}/agent-finalize-reseg`, { skipTranslate: !!args.skipTranslate }), null, 2) }] };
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
          serverInfo: { name: 'subfabric-agent-mcp', version: '2.0.0' },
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
        if (e?.payload?.currentRevision) errObj.currentRevision = e.payload.currentRevision;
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
