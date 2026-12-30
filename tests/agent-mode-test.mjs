/* Agent 模式端到端测试：会话发现、鉴权边界、停止运行中任务、批量分句导出/校验/收尾、批量翻译回填与 CLI。
 * Run: node tests/agent-mode-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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

// 启动一个会挂起请求的本地假 LLM，用来验证 agent-stop 能真正中断在途翻译任务
const hangingResponses = [];
const mockLlm = http.createServer((_req, res) => {
  hangingResponses.push(res);
});
await new Promise(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
const mockLlmUrl = `http://127.0.0.1:${mockLlm.address().port}/v1`;

const srv = await isolatedServer({
  prepare: async (root) => {
    fs.writeFileSync(path.join(root, 'asr/settings.json'), JSON.stringify({
      translate: {
        provider: 'custom',
        baseUrl: mockLlmUrl,
        apiKey: 'test-key',
        model: 'mock-model',
        batchSize: 10,
        contextRows: 0,
      },
    }));
  },
});

try {
  // 1. 会话发现文件与鉴权隔离
  const sessionPath = path.join(srv.root, '.agent-session.json');
  assert.equal(fs.existsSync(sessionPath), true, '.agent-session.json created on listen');
  const session = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  assert.equal(session.port, srv.port);
  assert.ok(typeof session.token === 'string' && session.token.length >= 32);

  const auth = { 'X-SubFabric-Agent-Token': session.token };
  const pid = 'p-agent-demo';
  const pDir = path.join(srv.root, 'projects', pid);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, 'project.json'), JSON.stringify({
    id: pid,
    name: 'Agent Demo',
    createdAt: '2026-12-24T00:00:00.000Z',
    modifiedAt: '2026-12-24T00:00:00.000Z',
    prepare: { status: 'done', duration: 12 },
    draft: {
      status: 'error', stage: '语义分句中', failedStage: '语义分句中',
      progress: 77, wordLevel: true, resegDone: false, translated: false, needTranslate: false,
      modelId: 'parakeet-tdt-0.6b-v2-vulkan', engine: 'crispasr',
    },
  }, null, 2));
  fs.writeFileSync(path.join(pDir, 'asr.json'), JSON.stringify({
    segments: [
      {
        start: 0.0, end: 3.0, text: 'Hello everyone welcome back to the server',
        words: [
          { word: 'Hello', start: 0.0, end: 0.4 },
          { word: 'everyone', start: 0.4, end: 0.9 },
          { word: 'welcome', start: 0.9, end: 1.4 },
          { word: 'back', start: 1.4, end: 1.7 },
          { word: 'to', start: 1.7, end: 1.9 },
          { word: 'the', start: 1.9, end: 2.1 },
          { word: 'server', start: 2.1, end: 3.0 },
        ],
      },
      {
        start: 3.5, end: 6.5, text: 'Today we are hunting every single advancement',
        words: [
          { word: 'Today', start: 3.5, end: 3.9 },
          { word: 'we', start: 3.9, end: 4.1 },
          { word: 'are', start: 4.1, end: 4.4 },
          { word: 'hunting', start: 4.4, end: 4.9 },
          { word: 'every', start: 4.9, end: 5.3 },
          { word: 'single', start: 5.3, end: 5.8 },
          { word: 'advancement', start: 5.8, end: 6.5 },
        ],
      },
    ],
  }));

  // 无 token 访问 agent 路由 → 403；agent token 不能越权访问普通 native 路由
  assert.equal((await fetch(srv.origin + '/api/agent/projects')).status, 403);
  assert.equal((await fetch(srv.origin + `/api/projects/${pid}/agent-stop`, { method: 'POST' })).status, 403);
  assert.equal((await fetch(srv.origin + '/api/fetch/bilibili-login/complete', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 403);
  assert.equal((await fetch(srv.origin + '/api/agent/projects', {
    headers: { ...auth, Origin: 'http://evil.example' },
  })).status, 403);

  // 2. 列表、状态与批量分句导出
  const listRes = await (await fetch(srv.origin + '/api/agent/projects', { headers: auth })).json();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.projects.length, 1);
  assert.equal(listRes.projects[0].id, pid);

  const expReseg = await (await fetch(srv.origin + `/api/projects/${pid}/agent-export`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'auto' }),
  })).json();
  assert.equal(expReseg.ok, true);
  assert.equal(expReseg.stage, 'reseg');
  assert.equal(expReseg.batches.length, 1);
  assert.match(expReseg.batches[0].batchKey, /^reseg:0-\d+:[a-f0-9]{8}$/);

  // 错误回填应报出具体失配批
  const badImport = await (await fetch(srv.origin + `/api/projects/${pid}/agent-import`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'reseg', items: [{ batchIndex: 0, text: 'wrong words here' }] }),
  })).json();
  assert.equal(badImport.ok, false);
  assert.equal(badImport.failed.length, 1);

  // 正确回填 + finalize=true：直接落盘字幕并停在翻译前（不触发外部 LLM）
  const goodImport = await (await fetch(srv.origin + `/api/projects/${pid}/agent-import`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      stage: 'reseg',
      finalize: true,
      items: [{
        batchIndex: 0,
        text: 'Hello everyone, welcome back to the server. Today we are hunting every single advancement.',
      }],
    }),
  })).json();
  assert.equal(goodImport.ok, true);
  assert.equal(goodImport.done, true);
  assert.equal(goodImport.finalized.ok, true);
  assert.equal(goodImport.finalized.lines, 2);
  assert.equal(hangingResponses.length, 0, 'finalize-reseg must defer external LLM translation');
  const metaAfterReseg = JSON.parse(fs.readFileSync(path.join(pDir, 'project.json'), 'utf8'));
  assert.equal(metaAfterReseg.draft.resegDone, true);
  assert.equal(metaAfterReseg.draft.status, 'paused');
  assert.ok(fs.existsSync(path.join(pDir, 'subtitle.ass')));

  // 3. 模拟一个正在跑且卡住的翻译任务 → agent-stop 安全打断并接管
  const trig = await srv.call(`/api/projects/${pid}/translate`, { method: 'POST', body: '{}' });
  assert.equal(trig.status, 200);
  await new Promise(r => setTimeout(r, 150));

  const statusRunning = await (await fetch(srv.origin + `/api/projects/${pid}/agent-status`, { headers: auth })).json();
  assert.equal(statusRunning.isRunning, true);

  const conflictExport = await fetch(srv.origin + `/api/projects/${pid}/agent-export`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(conflictExport.status, 409);

  const stopped = await (await fetch(srv.origin + `/api/projects/${pid}/agent-stop`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}',
  })).json();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.wasRunning, true);
  assert.equal(stopped.status.isRunning, false);
  assert.equal(stopped.status.draft.status, 'paused');

  // 4. 导出剩余翻译并批量回填收尾
  const expTrans = await (await fetch(srv.origin + `/api/projects/${pid}/agent-export`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage: 'auto' }),
  })).json();
  assert.equal(expTrans.ok, true);
  assert.equal(expTrans.stage, 'translate');
  assert.equal(expTrans.remainingLines, 2);
  assert.match(expTrans.batches[0].batchKey, /^tr:[a-zA-Z0-9_-]{1,8}:[a-f0-9]{8}$/);

  const impTrans = await (await fetch(srv.origin + `/api/projects/${pid}/agent-import`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      stage: 'translate',
      items: [
        { id: 1, source: 'Hello everyone, welcome back to the server.', translation: '大家好，欢迎回到服务器。' },
        { id: 2, source: 'Today we are hunting every single advancement.', translation: '今天我们要挑战全进度成就。' },
      ],
    }),
  })).json();
  assert.equal(impTrans.ok, true);
  assert.equal(impTrans.done, true);
  assert.equal(impTrans.finalized, true);
  const subText = fs.readFileSync(path.join(pDir, 'subtitle.ass'), 'utf8');
  assert.ok(subText.includes('大家好 欢迎回到服务器'));
  assert.ok(subText.includes('今天我们要挑战全进度成就'));

  // 4b. finalize-reseg dryRun 与 guard="refuseIfTranslated" 安全护栏
  const dryFin = await (await fetch(srv.origin + `/api/projects/${pid}/agent-finalize-reseg`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: true }),
  })).json();
  assert.equal(dryFin.ok, true);
  assert.equal(dryFin.dryRun, true);
  assert.equal(dryFin.willOverwriteTranslated, true);
  assert.equal(dryFin.translatedCount, 2);

  const guardedFin = await fetch(srv.origin + `/api/projects/${pid}/agent-finalize-reseg`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ guard: 'refuseIfTranslated' }),
  });
  assert.equal(guardedFin.status, 409);
  const guardedData = await guardedFin.json();
  assert.equal(guardedData.translatedCount, 2);

  // 5. CLI 在线探测与列表
  const cliInfo = runCli(srv.root, ['info']);
  assert.equal(cliInfo.online, true);
  const cliList = runCli(srv.root, ['list']);
  assert.equal(cliList.projects[0].draft.status, 'done');

  // 6. 离线 CLI 验证（关闭服务后 .agent-session.json 自动清理）
  for (const r of hangingResponses) { try { r.destroy(); } catch {} }
  await srv.close();
  assert.equal(fs.existsSync(sessionPath), false, '.agent-session.json removed on shutdown');

  const offDir = fs.mkdtempSync(path.join(path.dirname(srv.root), 'subfabric-agent-off-'));
  try {
    const opDir = path.join(offDir, 'projects', 'p-off');
    fs.mkdirSync(opDir, { recursive: true });
    fs.writeFileSync(path.join(opDir, 'project.json'), JSON.stringify({ id: 'p-off', name: 'Offline', draft: { extremeReseg: false } }));
    fs.writeFileSync(path.join(opDir, 'asr.json'), JSON.stringify({
      segments: [{
        start: 0, end: 4, text: 'One two three four five six seven eight nine',
        words: ['One', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
          .map((w, i) => ({ word: w, start: i * 0.4, end: i * 0.4 + 0.3 })),
      }],
    }));
    const offExp = runCli(offDir, ['export', 'p-off']);
    assert.equal(offExp.offline, true);
    assert.equal(offExp.batches.length, 1);
    const offImp = runCli(offDir, ['import', 'p-off'], {
      items: [{ batchIndex: 0, text: 'One two three four, five six seven eight nine.' }],
    });
    assert.equal(offImp.ok, true);
    assert.equal(offImp.done, true);
  } finally {
    fs.rmSync(offDir, { recursive: true, force: true });
  }

  console.log('agent-mode-test: all assertions passed');
} finally {
  for (const r of hangingResponses) { try { r.destroy(); } catch {} }
  mockLlm.close();
  await srv.close();
}
