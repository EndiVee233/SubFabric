/* Agent 模式字幕校对 / 修改 / 精翻端到端测试（在线 API + 离线 CLI + 回归夹具）。
 * Run: node tests/agent-edit-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedServer } from './helpers/isolated-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'editor/agent-cli.js');

function runCli(dataDir, args, inputObj) {
  const stdout = execFileSync(process.execPath, [CLI, '--data-dir', dataDir, ...args], {
    encoding: 'utf8',
    input: inputObj !== undefined ? JSON.stringify(inputObj) : undefined,
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

function runCliExpectFail(dataDir, args, inputObj) {
  try {
    runCli(dataDir, args, inputObj);
  } catch (e) {
    return { status: e.status, stderr: JSON.parse(String(e.stderr || '{}')) };
  }
  assert.fail(`Expected CLI to fail for args: ${args.join(' ')}`);
}

const ASS_FIXTURE = `[Script Info]
Title: Agent Edit Fixture
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: 中文字幕,Noto Sans CJK SC,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,2,20,20,40,1
Style: Default,Arial,48,&H00C0C0C0,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,2,20,20,90,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:03.20,中文字幕,[Alice],0,0,0,,[Alice] 大家好，欢迎来到沙帕拉他的频道
Dialogue: 0,0:00:00.50,0:00:01.30,Default,[Alice],0,0,0,,[Alice] {\\c&H00FF00&}Hello{\\c} everyone welcome to Saparata
Dialogue: 0,0:00:01.30,0:00:02.20,Default,[Alice],0,0,0,,[Alice] Hello {\\c&H00FF00&}everyone{\\c} welcome to Saparata
Dialogue: 0,0:00:02.20,0:00:03.20,Default,[Alice],0,0,0,,[Alice] Hello everyone welcome to {\\c&H00FF00&}Saparata{\\c}
Dialogue: 0,0:00:03.00,0:00:05.80,中文字幕,[SPK1],0,0,0,,[SPK1] 今天我们要去找 Flowtives 帮忙
Dialogue: 0,0:00:03.00,0:00:05.80,Default,[SPK1],0,0,0,,[SPK1] Today we need to ask Flowtives for help
Dialogue: 0,0:00:06.10,0:00:08.50,Default,[Alice],0,0,0,,[Alice] Then how do weescape from this cave?
Dialogue: 0,0:00:09.00,0:00:12.00,中文字幕,[SPK1],0,0,0,,[SPK1] Actually it is just a trap waiting for us
Dialogue: 0,0:00:09.00,0:00:12.00,Default,[SPK1],0,0,0,,[SPK1] Actually it is just a trap waiting for us
`;

const SRT_FIXTURE = `1
00:00:00,500 --> 00:00:03,000
Hello world this is the first subtitle line.

2
00:00:02,800 --> 00:00:07,500
And here is a second very long sentence that overlaps slightly with the first line and should be split.

3
00:00:08,000 --> 00:00:08,200
Ok.

4
00:00:08,400 --> 00:00:09,600
Wait what?
`;

const srv = await isolatedServer({
  prepare: async (root) => {
    fs.writeFileSync(path.join(root, 'asr/settings.json'), JSON.stringify({
      translate: {
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'test-key',
        model: 'mock',
        glossary: 'Saparata=萨帕拉塔\nFlowtives=弗洛蒂夫',
      },
    }));
  },
});

try {
  const session = JSON.parse(fs.readFileSync(path.join(srv.root, '.agent-session.json'), 'utf8'));
  const auth = { 'X-SubFabric-Agent-Token': session.token };

  const assId = 'p-edit-ass';
  const assDir = path.join(srv.root, 'projects', assId);
  fs.mkdirSync(assDir, { recursive: true });
  fs.writeFileSync(path.join(assDir, 'project.json'), JSON.stringify({
    id: assId, name: 'ASS Edit', format: 'ass', subtitle: { file: 'subtitle.ass', format: 'ass' },
    modifiedAt: '2026-12-29T00:00:00Z',
  }));
  fs.writeFileSync(path.join(assDir, 'subtitle.ass'), ASS_FIXTURE, 'utf8');
  fs.writeFileSync(path.join(assDir, 'notes.json'), JSON.stringify([{ id: 'n1', at: 6.5, text: '需要补中文', done: false }]), 'utf8');

  // 1. info protocol 2 & schema
  const info = await (await fetch(srv.origin + '/api/agent/info', { headers: auth })).json();
  assert.equal(info.protocol, 2);
  assert.ok(info.capabilities.includes('edit') && info.capabilities.includes('audit') && info.capabilities.includes('media'));

  const schema = await (await fetch(srv.origin + '/api/agent/schema', { headers: auth })).json();
  assert.equal(schema.ok, true);
  assert.ok(schema.editOps.some(x => x.op === 'fix-overlaps'));

  // Auth boundary: agent-edit requires token
  assert.equal((await fetch(srv.origin + `/api/projects/${assId}/agent-edit`, { method: 'POST', body: '{}' })).status, 403);

  // 2. glossary + read + audit
  const gloss = await (await fetch(srv.origin + `/api/projects/${assId}/agent-glossary`, { headers: auth })).json();
  assert.equal(gloss.count, 2);

  const read1 = await (await fetch(srv.origin + `/api/projects/${assId}/agent-read`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ search: 'weescape', contextBefore: 1, contextAfter: 1 }),
  })).json();
  assert.equal(read1.ok, true);
  assert.equal(read1.matchedRows, 1);
  assert.equal(read1.rows.length, 3);
  assert.equal(read1.rows[1].isContext, false);
  assert.equal(read1.rows[0].isContext, true);

  const audit1 = await (await fetch(srv.origin + `/api/projects/${assId}/agent-audit`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}',
  })).json();
  const glued = audit1.issues.find(i => i.type === 'glued_word');
  assert.ok(glued, 'detects glued word');
  assert.equal(glued.id, 3, 'glued_word resolves exact row id');
  assert.equal(glued.suggestion, 'we escape', 'glued_word includes split suggestion');
  const noteIssue = audit1.issues.find(i => i.type === 'note_ref');
  assert.equal(noteIssue.id, 3, 'note_ref maps timestamp to enclosing row');
  assert.ok(audit1.issues.some(i => i.type === 'glossary_mismatch' && i.id === 1));
  assert.ok(audit1.issues.some(i => i.type === 'glossary_mismatch' && i.id === 2));
  assert.ok(audit1.issues.some(i => i.type === 'missing_zh' && i.id === 3));
  assert.ok(audit1.issues.some(i => i.type === 'untranslated_zh' && i.id === 4));
  assert.ok(!audit1.issues.some(i => i.type === 'long_line' && i.id === 4), 'untranslated English row does not emit bogus Chinese long_line');

  // 3. dryRun & expectedRevision guard
  const dry = await (await fetch(srv.origin + `/api/projects/${assId}/agent-edit`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dryRun: true,
      auditAfter: true,
      ops: [{ op: 'glossary-apply' }],
    }),
  })).json();
  assert.equal(dry.dryRun, true);
  assert.equal(dry.saved, false);
  assert.equal(dry.changedCount, 1);
  assert.ok(dry.changes[0].after.zh.includes('去找弗洛蒂夫帮忙'), 'glossary-apply collapses redundant spaces around CJK');
  assert.ok(dry.auditAfter);

  const stale = await fetch(srv.origin + `/api/projects/${assId}/agent-edit`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: '0'.repeat(64), ops: [{ op: 'glossary-apply' }] }),
  });
  assert.equal(stale.status, 409);

  // 4. Real ASS edits: role rename keeps Name synced & does not highlight [Role] as word #1; fix-overlaps resolves overlap
  const applied = await (await fetch(srv.origin + `/api/projects/${assId}/agent-edit`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedRevision: read1.revision,
      reason: 'dogfood-polish',
      auditAfter: true,
      ops: [
        { op: 'role', from: 'SPK1', to: 'Carol' },
        { op: 'glossary-apply' },
        { op: 'update', id: 1, zh: '大家好，欢迎来到萨帕拉塔的频道' },
        { op: 'update', id: 3, zh: '那我们怎么逃出这个山洞？', en: 'Then how do we escape from this cave?' },
        { op: 'update', id: 4, zh: '其实这就是个等着我们的陷阱。' },
        { op: 'fix-overlaps', mode: 'trim-prev', minGapSec: 0.05 },
      ],
    }),
  })).json();
  assert.equal(applied.ok, true);
  assert.equal(applied.saved, true);
  assert.ok(applied.backup && applied.backup.name);
  const newAss = fs.readFileSync(path.join(assDir, 'subtitle.ass'), 'utf8');
  assert.ok(!newAss.includes('{\\c&H00FF00&}[Carol]{\\c}'), 'speaker tag is not highlighted as karaoke word #1');
  assert.ok(!newAss.includes('{\\c&H00FF00&}[Alice]{\\c}'), 'Alice tag is not highlighted as karaoke word #1');
  assert.ok(!newAss.includes(',[SPK1],'), 'ALL events synced Name column from SPK1 to Carol');
  assert.equal(applied.auditAfter.byType.overlap || 0, 0, 'fix-overlaps cleared overlap');
  assert.equal(applied.auditAfter.byType.missing_zh || 0, 0);
  assert.equal(applied.auditAfter.byType.untranslated_zh || 0, 0);

  // 5. Backups & restore
  const bk = await (await fetch(srv.origin + `/api/projects/${assId}/agent-backups`, { headers: auth })).json();
  assert.ok(bk.backups.length >= 1);
  const rest = await (await fetch(srv.origin + `/api/projects/${assId}/agent-restore`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: bk.backups[0].name }),
  })).json();
  assert.equal(rest.ok, true);
  assert.equal(rest.revision, read1.revision, 'restore brings back exact original revision');

  // 6. Notes CRUD (including reopen done=false and update at)
  const noteAdded = await (await fetch(srv.origin + `/api/projects/${assId}/agent-notes`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ at: 2.0, text: 'Agent flag' }),
  })).json();
  assert.equal(noteAdded.ok, true);
  const notePatched = await (await fetch(srv.origin + `/api/projects/${assId}/agent-notes`, {
    method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: noteAdded.note.id, done: true, at: 2.5 }),
  })).json();
  assert.equal(notePatched.note.done, true);
  assert.equal(notePatched.note.at, 2.5);
  const noteReopened = runCli(srv.root, ['notes', assId, '--action', 'patch', '--id', noteAdded.note.id, '--undone']);
  assert.equal(noteReopened.note.done, false);

  await srv.close();

  // 7. Offline CLI with UTF-8 BOM project.json & notes.json + SRT split/merge/shift/validation checks
  const offDir = fs.mkdtempSync(path.join(path.dirname(srv.root), 'subfabric-agent-edit-off-'));
  try {
    const pDir = path.join(offDir, 'projects', 'p-bom-srt');
    fs.mkdirSync(pDir, { recursive: true });
    // Intentional UTF-8 BOM (PowerShell 5.1 style)
    fs.writeFileSync(path.join(pDir, 'project.json'), '\uFEFF' + JSON.stringify({
      id: 'p-bom-srt', name: 'BOM SRT', format: 'srt', subtitle: { file: 'subtitle.srt', format: 'srt' },
    }), 'utf8');
    fs.writeFileSync(path.join(pDir, 'notes.json'), '\uFEFF' + JSON.stringify([{ id: 'n_bom', at: 1.0, text: 'BOM note', done: false }]), 'utf8');
    fs.writeFileSync(path.join(pDir, 'subtitle.srt'), '\uFEFF' + SRT_FIXTURE, 'utf8');

    const list = runCli(offDir, ['list']);
    assert.equal(list.projects.length, 1, 'UTF-8 BOM project.json is discovered offline');
    const notes = runCli(offDir, ['notes', 'p-bom-srt', '--action', 'get']);
    assert.equal(notes.notes.length, 1, 'UTF-8 BOM notes.json is read offline');

    // SRT smart split does NOT duplicate full line
    const splitDry = runCli(offDir, ['edit', 'p-bom-srt', '--dry-run', '--json', JSON.stringify({ ops: [{ op: 'split', id: 2 }] })]);
    const [a, b] = splitDry.changes[0].after;
    assert.notEqual(a.text, b.text, 'SRT split divides single-line cue instead of duplicating it');
    assert.ok(a.text.length > 5 && b.text.length > 5);

    // Out-of-range atSec rejected
    const badSplit = runCliExpectFail(offDir, ['edit', 'p-bom-srt', '--json', JSON.stringify({ ops: [{ op: 'split', id: 2, atSec: 1.0 }] })]);
    assert.ok(badSplit.stderr.error.includes('atSec'));

    // Negative start rejected
    const badIns = runCliExpectFail(offDir, ['edit', 'p-bom-srt', '--json', JSON.stringify({ ops: [{ op: 'insert', start: -1, end: 1, text: 'x' }] })]);
    assert.ok(badIns.stderr.error.includes('无效时间区间'));

    // Shift clamping emits warning + row diff
    const shifted = runCli(offDir, ['edit', 'p-bom-srt', '--dry-run', '--json', JSON.stringify({ ops: [{ op: 'shift', deltaSec: -2.0 }] })]);
    assert.ok(shifted.warnings && shifted.warnings.length > 0, 'shift clamping warns loudly');
    assert.ok(shifted.changes[0].rows.length === 4, 'shift emits per-row before/after timestamps');

    // Merge preserves empty textSep=""
    const merged = runCli(offDir, ['edit', 'p-bom-srt', '--dry-run', '--json', JSON.stringify({ ops: [{ op: 'merge', ids: [3, 4], textSep: ' ' }] })]);
    assert.equal(merged.changes[0].after.text, 'Ok. Wait what?');
    assert.equal(merged.changes[0].after.id, 3);
  } finally {
    fs.rmSync(offDir, { recursive: true, force: true });
  }

  console.log('agent-edit-test: all assertions passed');
} finally {
  await srv.close();
}
