import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';
import { mockLlm, until } from './helpers/mock-llm.mjs';

/* 断点续跑：换模型不能把上一轮做完的批次清空。
 * 实测事故：21563 词 / 104 批，跑到 37 批失败时断点里有 30 批；换成另一个模型重试，
 * 复用断点时不看模型（跳过 30 批），但落盘时按模型不一致清空 —— 跳过的批次不回写，
 * 于是只剩本轮新做的 6 批，下一轮又从第 1 批重来。 */
const VOCAB = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
const BATCH = 200;

function writeAsr(dir, n) {
  const words = [];
  for (let i = 0; i < n; i++) {
    const start = i * 0.25 + Math.floor(i / BATCH) * 1.0;   // 每 200 词一个 >0.6s 停顿 → 收批
    words.push({ word: VOCAB[i % VOCAB.length], start, end: start + 0.2 });
  }
  fs.writeFileSync(path.join(dir, 'asr.json'), JSON.stringify({
    segments: [{ start: words[0].start, end: words.at(-1).end, text: words.map(w => w.word).join(' '), words }],
  }));
}

let failAt = 2;
const llm = await mockLlm((body) => {
  /* 非末批的 user 消息在词表后附带「下一批开头几词」Context（--- 分隔）—— 只解析词表段 */
  const list = body.messages.find(m => m.role === 'user').content.split('\n---\n')[0];
  const lines = list.split('\n').filter(Boolean);
  const lo = Number(lines[0].match(/^(\d+)\s/)[1]);
  if (Math.floor(lo / BATCH) === failAt) return { __rawContent: true, content: 'I cannot do that' };
  // 原词复述 + 每 10 词一个句号：密度 0.1，远低于 0.34 上限
  const text = lines.map((line) => {
    const m = line.match(/^(\d+)\s+(\S+)$/);
    return m[2] + (Number(m[1]) % 10 === 9 ? '.' : '');
  }).join(' ');
  return { __rawContent: true, content: text };
});

const s = await isolatedServer();
try {
  const dir = path.join(s.root, 'projects/p-ck');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    id: 'p-ck', name: 'ck',
    draft: { status: 'error', error: '上一轮失败', failedStage: 'reseg', retries: 0, resegDone: false, wordLevel: true },
  }));
  writeAsr(dir, 800);

  const ckPath = path.join(dir, 'reseg.json');
  const keys = () => Object.keys(JSON.parse(fs.readFileSync(ckPath, 'utf8')).batches).sort((a, b) => a - b);
  const draft = async () => (await (await s.call('/api/projects/p-ck/draft')).json());
  const run = async (model) => {
    s.settings({ translate: { provider: 'custom', baseUrl: llm.url, apiKey: 'test-key', model } });
    const before = llm.requests.length;
    const r = await s.call('/api/projects/p-ck/retry', { method: 'POST' });
    assert.equal(r.status, 200, await r.text());
    const d = await until(async () => {
      const j = await draft();
      return j.draft && j.draft.status === 'error' ? j : null;
    });
    assert.match(d.draft.error || '', /语义分句失败/, '本轮应当停在分句失败上');
    return { calls: llm.requests.slice(before), log: d.log };
  };

  // 第一轮：模型 m1，前两批成功，第三批失败
  failAt = 2;
  const r1 = await run('m1');
  assert.deepEqual(keys(), ['0', '1'], '成功的两批落盘');
  assert.equal(r1.calls.length, 6, '2 批成功 + 失败批 1 次首发 3 次重试');

  // 第二轮：换成 m2。必须复用 m1 的两批，只补剩下的
  failAt = 3;
  const r2 = await run('m2');
  assert.deepEqual(keys(), ['0', '1', '2'], '换模型不能清空上一轮做完的批次');
  assert.equal(r2.calls.length, 5, '只跑没做过的批次：1 批成功 + 失败批 4 次');
  const firstIdx = r2.calls.map(b => Number(b.messages.find(m => m.role === 'user').content.match(/^(\d+)\s/)[1]));
  assert.ok(firstIdx.every(i => i >= 2 * BATCH), `已完成的批次不许重跑，实际起始词 ${firstIdx.join(',')}`);
  assert.match(r2.log, /断点续跑：2\/4/, '日志要报出复用了 2 批');
  assert.equal(JSON.parse(fs.readFileSync(ckPath, 'utf8')).model, 'm2', '模型只作记录，不作废批次');

  // 词表变了才作废：799 词的指纹不同，旧批次下标不再可信
  writeAsr(dir, 799);
  failAt = 1;
  await run('m2');
  assert.deepEqual(keys(), ['0'], '词表变了必须作废旧断点');

  console.log('reseg-checkpoint: 换模型保留断点、只补未完成批次、词表变更才作废 —— 通过');
} finally {
  await s.close();
  await llm.close();
}