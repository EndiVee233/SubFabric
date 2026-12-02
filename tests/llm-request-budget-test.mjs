/* 请求预算：失败时不许把请求数放大。
 * 实测事故：确定性 400（模型名/Key 错）100 行打出 48 次请求；格式校验失败打出 112 次。
 * 根因是确定性错误也走重试，且拆批递归到单行。借鉴 llm-subtrans / chatgpt-subtitle-translator：
 * 确定性错误判死、拆批只拆有限层、同一份提示词不重复发。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { isolatedServer } from './helpers/isolated-server.mjs';

const ROWS = 100, BATCH = 25;

async function mock(mode) {
  const state = { count: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    JSON.parse(Buffer.concat(chunks));
    state.count++;
    if (mode === 'http400') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'The model `nope` does not exist' } }));
      return;
    }
    if (mode === 'filter') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'inappropriate input/output rejected for security reasons' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '抱歉我无法完成' } }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise(r => server.close(r)) };
}

async function measure(mode) {
  const llm = await mock(mode);
  const s = await isolatedServer();
  try {
    s.settings({ translate: { provider: 'custom', baseUrl: llm.url, apiKeyEnc: 'isolated-test', model: 'fake', batchSize: BATCH, contextRows: 0 } });
    const dir = path.join(s.root, 'projects/p-budget'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id: 'p-budget', name: 'b', subtitle: { file: 'subtitle.ass' } }));
    let ass = '[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize\nStyle: Default,Arial,42\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n';
    const t = n => `0:00:${String(n).padStart(2, '0')}.00`;
    for (let i = 0; i < ROWS; i++) ass += `Dialogue: 0,${t(i)},${t(i + 1)},Default,,0,0,0,,line number ${i} of the transcript\n`;
    fs.writeFileSync(path.join(dir, 'subtitle.ass'), ass);
    const r = await s.call('/api/projects/p-budget/translate', { method: 'POST', body: '{"redo":true}' });
    assert.equal(r.status, 200, await r.text());
    const deadline = Date.now() + 120000;
    for (;;) {
      const d = await (await s.call('/api/projects/p-budget/draft')).json();
      if (d.draft && d.draft.status !== 'running') break;
      assert.ok(Date.now() < deadline, '翻译任务未在限时内收尾');
      await new Promise(r2 => setTimeout(r2, 50));
    }
    return { count: llm.state.count, batches: ROWS / BATCH };
  } finally { await s.close(); await llm.close(); }
}

const bad = await measure('http400');
assert.equal(bad.count, 1, `接口配置错误必须一次判死并停下整轮，实际发了 ${bad.count} 次`);

const filtered = await measure('filter');
assert.equal(filtered.count, filtered.batches, `内容审核每批只试一次，且不中止其他批，实际 ${filtered.count} 次`);

const fmt = await measure('format');
assert.ok(fmt.count <= 8 * filtered.batches,
  `格式失败不许递归放大请求：${fmt.batches} 批实际 ${fmt.count} 次（上限 ${8 * fmt.batches}）`);
assert.ok(fmt.count > fmt.batches, '格式失败仍应换严格提示词并有限拆批，不能一次就放弃');

console.log(`llm-request-budget: 确定性错误 ${bad.count} 次、内容审核 ${filtered.count} 次、格式失败 ${fmt.count} 次 —— 通过`);