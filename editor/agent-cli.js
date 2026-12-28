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
    if (['finalize', 'skip-translate', 'atomic', 'no-words', 'help'].includes(k)) {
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
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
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
  const raw = flags.in ? fs.readFileSync(path.resolve(flags.in), 'utf8') : fs.readFileSync(0, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function writeOutput(data, flags) {
  const json = JSON.stringify(data, null, 2);
  if (flags.out) {
    const target = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, json + '\n', 'utf8');
  } else {
    process.stdout.write(json + '\n');
  }
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || flags.help) {
    process.stdout.write([
      'SubFabric Agent CLI',
      'Usage: node editor/agent-cli.js [--data-dir <path>] <command> [args]',
      'Commands:',
      '  info                       Check online SubFabric agent session',
      '  list                       List all projects and task status',
      '  status <projectId>         Inspect reseg/translate remaining tasks',
      '  stop <projectId>           Stop running task safely and keep progress',
      '  export <projectId>         Export all remaining reseg/translate batches',
      '  import <projectId>         Import bulk results from --in <file> or stdin',
      '  finalize-reseg <projectId> Materialize reseg.json into subtitle.ass (pauses before translate)',
      '  continue <projectId>       Resume pipeline via normal retry',
    ].join('\n') + '\n');
    return;
  }

  const dataDir = path.resolve(flags['data-dir'] || process.env.SUBFABRIC_DATA_DIR || DEFAULT_DATA_DIR);
  const session = await discoverSession(dataDir);

  if (cmd === 'info') {
    writeOutput(session ? { online: true, ...session.info, origin: session.origin } : { online: false, dataDir }, flags);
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
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((e) => {
  process.stderr.write(JSON.stringify({ ok: false, error: String((e && e.message) || e) }) + '\n');
  process.exit(1);
});
