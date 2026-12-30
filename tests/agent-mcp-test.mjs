/* SubFabric stdio MCP Server 端到端测试（在线 API + 离线 UTF-8 BOM + JSON-RPC 2.0 握手）。
 * Run: node tests/agent-mcp-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedServer } from './helpers/isolated-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP = path.join(ROOT, 'editor/agent-mcp.js');

function startMcp(dataDir) {
  const proc = spawn(process.execPath, [MCP, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg); }
  });
  let seq = 1;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const close = () => new Promise((resolve) => {
    rl.close();
    proc.stdin.end();
    proc.once('exit', resolve);
    setTimeout(() => { try { proc.kill(); } catch {} resolve(); }, 1000);
  });
  return { call, close };
}

const SRT = `1
00:00:00,500 --> 00:00:03,000
Hello world!

2
00:00:02,800 --> 00:00:05,500
Second overlapping line.
`;

const srv = await isolatedServer();
try {
  const pid = 'p-mcp-demo';
  const pDir = path.join(srv.root, 'projects', pid);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, 'project.json'), JSON.stringify({
    id: pid, name: 'MCP Demo', format: 'srt', subtitle: { file: 'subtitle.srt', format: 'srt' },
  }));
  fs.writeFileSync(path.join(pDir, 'subtitle.srt'), SRT, 'utf8');

  const mcp = startMcp(srv.root);
  try {
    const init = await mcp.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'subfabric-agent-mcp');
    assert.ok(init.result.capabilities.tools);

    const list = await mcp.call('tools/list', {});
    const toolNames = list.result.tools.map(t => t.name);
    assert.ok(toolNames.includes('subfabric_read'));
    assert.ok(toolNames.includes('subfabric_audit'));
    assert.ok(toolNames.includes('subfabric_edit'));
    assert.ok(toolNames.includes('subfabric_media'));
    assert.ok(toolNames.includes('subfabric_continue'));
    assert.ok(toolNames.includes('subfabric_wait'));
    assert.ok(toolNames.includes('subfabric_batch_status'));
    assert.ok(toolNames.includes('subfabric_resume_plan'));
    assert.ok(toolNames.includes('subfabric_preflight'));
    assert.ok(toolNames.includes('subfabric_redact'));
    assert.ok(toolNames.includes('subfabric_unredact'));
    assert.ok(toolNames.includes('subfabric_terms'));
    assert.ok(toolNames.includes('subfabric_diff'));
    assert.ok(toolNames.includes('subfabric_op_log'));
    assert.ok(toolNames.includes('subfabric_export_final'));
    assert.equal(toolNames.length, 26);

    const info = await mcp.call('tools/call', { name: 'subfabric_info', arguments: {} });
    const infoData = JSON.parse(info.result.content[0].text);
    assert.equal(infoData.online, true);
    assert.equal(infoData.protocol, 2);

    const audit = await mcp.call('tools/call', { name: 'subfabric_audit', arguments: { projectId: pid } });
    const auditData = JSON.parse(audit.result.content[0].text);
    assert.equal(auditData.summary.byType.overlap, 1);

    const edited = await mcp.call('tools/call', {
      name: 'subfabric_edit',
      arguments: {
        projectId: pid,
        auditAfter: true,
        ops: [
          { op: 'update', id: 1, text: 'Hello SubFabric MCP!' },
          { op: 'fix-overlaps', mode: 'trim-prev', minGapSec: 0.05 },
        ],
      },
    });
    const editData = JSON.parse(edited.result.content[0].text);
    assert.equal(editData.ok, true);
    assert.equal(editData.saved, true);
    assert.equal(editData.auditAfter.byType.overlap || 0, 0);

    const noteAdd = await mcp.call('tools/call', { name: 'subfabric_notes', arguments: { projectId: pid, action: 'add', at: 1.2, text: 'Checked via MCP' } });
    const noteData = JSON.parse(noteAdd.result.content[0].text);
    assert.equal(noteData.ok, true);

    const bad = await mcp.call('tools/call', { name: 'subfabric_edit', arguments: { projectId: pid, expectedRevision: 'bad', ops: [{ op: 'delete', id: 1 }] } });
    assert.equal(bad.result.isError, true);
    assert.ok(JSON.parse(bad.result.content[0].text).currentRevision);

    // P0: redact / unredact roundtrip
    const red = JSON.parse((await mcp.call('tools/call', {
      name: 'subfabric_redact',
      arguments: { words: [{ idx: 10, word: 'Hello' }, { idx: 11, word: 'fuck' }, { idx: 12, word: 'world' }] },
    })).result.content[0].text);
    assert.equal(red.count, 1);
    assert.equal(red.redacted[1].word, 'ZZ11ZZ');
    const unred = JSON.parse((await mcp.call('tools/call', {
      name: 'subfabric_unredact',
      arguments: { text: 'Hello ZZ11ZZ world', map: red.map },
    })).result.content[0].text);
    assert.equal(unred.ok, true);
    assert.equal(unred.text, 'Hello fuck world');

    // P0: preflight (reseg punct density + translate checks)
    const pfBad = JSON.parse((await mcp.call('tools/call', {
      name: 'subfabric_preflight',
      arguments: {
        stage: 'reseg',
        batches: [{ lo: 0, hi: 6, words: ['a', 'b', 'c', 'd', 'e', 'f'], pairs: [[0, ','], [1, ','], [2, ','], [3, ',']] }],
      },
    })).result.content[0].text);
    assert.equal(pfBad.ok, false);
    assert.ok(pfBad.errorCount >= 1);

    const pfTrBad = JSON.parse((await mcp.call('tools/call', {
      name: 'subfabric_preflight',
      arguments: {
        stage: 'translate',
        batches: [{ sources: ['Hi', 'Bye'], translations: ['["你好","再见"]'] }],
      },
    })).result.content[0].text);
    assert.equal(pfTrBad.ok, false);

    // P1/P2: resume_plan, terms, op_log, diff, export_final, wait
    const plan = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_resume_plan', arguments: { projectId: pid } })).result.content[0].text);
    assert.equal(plan.ok, true);
    assert.ok(plan.nextAction);

    // Regression: done + translated project with stale resegDone=false must NOT recommend finalize-reseg/export-reseg
    const trapId = 'p-mcp-trappers';
    const trapDir = path.join(srv.root, 'projects', trapId);
    fs.mkdirSync(trapDir, { recursive: true });
    fs.writeFileSync(path.join(trapDir, 'project.json'), JSON.stringify({
      id: trapId,
      name: 'Trappers Regression',
      format: 'ass',
      subtitle: { file: 'subtitle.ass', format: 'ass' },
      draft: { status: 'done', translated: true, resegDone: false },
    }));
    fs.writeFileSync(path.join(trapDir, 'asr.json'), JSON.stringify({
      segments: [{ start: 0, end: 2, text: 'hello world', words: [{ word: 'hello', start: 0, end: 1 }, { word: 'world', start: 1, end: 2 }] }],
    }));
    fs.writeFileSync(path.join(trapDir, 'subtitle.ass'), [
      '[Script Info]', 'ScriptType: v4.00+', '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: zh,Microsoft YaHei,40,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1',
      'Style: en,Arial,28,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1',
      '', '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:00.00,0:00:02.00,zh,,0,0,0,,你好 世界',
      'Dialogue: 0,0:00:00.00,0:00:02.00,en,,0,0,0,,hello world',
    ].join('\n'), 'utf8');
    const trapPlan = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_resume_plan', arguments: { projectId: trapId } })).result.content[0].text);
    assert.equal(trapPlan.ok, true);
    assert.notEqual(trapPlan.nextAction, 'finalize-reseg');
    assert.notEqual(trapPlan.nextAction, 'export-reseg');
    const trapBatch = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_batch_status', arguments: { projectId: trapId } })).result.content[0].text);
    assert.notEqual(trapBatch.stage, 'finalize-reseg');
    assert.notEqual(trapBatch.stage, 'reseg');

    const waitRes = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_wait', arguments: { projectId: pid, timeoutSec: 5 } })).result.content[0].text);
    assert.equal(waitRes.ok, true);
    assert.equal(waitRes.timedOut, false);

    const oplog = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_op_log', arguments: { projectId: pid, source: 'agent' } })).result.content[0].text);
    assert.equal(oplog.ok, true);
    assert.ok(oplog.filtered >= 1);

    const backups = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_backups', arguments: { projectId: pid } })).result.content[0].text);
    assert.ok(backups.backups.length >= 1);
    const diff = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_diff', arguments: { projectId: pid, backupA: backups.backups[0].name } })).result.content[0].text);
    assert.equal(diff.ok, true);
    assert.ok(diff.changed >= 1);

    const expFinal = JSON.parse((await mcp.call('tools/call', { name: 'subfabric_export_final', arguments: { projectId: pid } })).result.content[0].text);
    assert.equal(expFinal.ok, true);
    assert.equal(expFinal.encoding, 'UTF-8');
    assert.match(expFinal.sha256, /^[a-f0-9]{64}$/);
  } finally {
    await mcp.close();
  }

  // Offline MCP test with UTF-8 BOM
  await srv.close();
  const offDir = fs.mkdtempSync(path.join(path.dirname(srv.root), 'subfabric-mcp-off-'));
  try {
    const pDir2 = path.join(offDir, 'projects', 'p-off-mcp');
    fs.mkdirSync(pDir2, { recursive: true });
    fs.writeFileSync(path.join(pDir2, 'project.json'), '\uFEFF' + JSON.stringify({
      id: 'p-off-mcp', name: 'Offline MCP', format: 'srt', subtitle: { file: 'subtitle.srt', format: 'srt' },
    }), 'utf8');
    fs.writeFileSync(path.join(pDir2, 'subtitle.srt'), '\uFEFF' + SRT, 'utf8');

    const offMcp = startMcp(offDir);
    try {
      const projects = await offMcp.call('tools/call', { name: 'subfabric_list_projects', arguments: {} });
      const data = JSON.parse(projects.result.content[0].text);
      assert.equal(data.offline, true);
      assert.equal(data.projects.length, 1);

      const rd = await offMcp.call('tools/call', { name: 'subfabric_read', arguments: { projectId: 'p-off-mcp' } });
      assert.equal(JSON.parse(rd.result.content[0].text).totalRows, 2);
    } finally {
      await offMcp.close();
    }
  } finally {
    fs.rmSync(offDir, { recursive: true, force: true });
  }

  console.log('agent-mcp-test: all assertions passed');
} finally {
  await srv.close();
}
