/* 思考照常进行，但只把正文当结果：
 *   ① 不向服务商发送关闭思考的参数；
 *   ② 分句/翻译给思维链留出输出额度与时间，正文才不会被挤空；
 *   ③ 回复里的 reasoning 永远不参与结果，正文为空即失败。 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { isolatedServer } from './helpers/isolated-server.mjs';

const require = createRequire(import.meta.url);
const reseg = require('../editor/reseg.js');
const key = 'reasoning-fixture';
const requests = [];
let reply = { reasoning: '很长的思维链', content: 'ok' };
const upstream = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: reply }] }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1';
const server = await isolatedServer();
async function call(route, data) {
  const res = await server.call(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const text = await res.text();
  assert.ok(res.ok, text);
  assert.ok(!text.includes(key), 'API must not disclose the key');
  return JSON.parse(text);
}
async function scheme(name, model) {
  const created = await call('/api/translate/schemes', {
    name, provider: 'sensenova', model, baseUrl, apiKey: key, activate: true,
  });
  return created.savedId;
}
try {
  // ① 两个服务商的模型都保持思考：请求里不出现 thinking / reasoning_effort 开关。
  for (const model of ['deepseek-flash', 'sensenova-6.8-flash-lite']) {
    const id = await scheme('思考 ' + model, model);
    assert.equal((await call('/api/translate/schemes/test', { id })).reply, 'ok');
    const body = requests.at(-1);
    assert.equal(body.thinking, undefined, model + ' 不应被关闭思考');
    assert.equal(body.reasoning_effort, undefined, model + ' 不应被限制思考强度');
  }

  // ③ 思维链不是结果：只有思考没有正文 → 失败；思考+正文 → 只取正文。
  const id = await scheme('只收正文', 'deepseek-flash');
  reply = { reasoning: 'x'.repeat(30000), content: '' };
  assert.equal((await call('/api/translate/schemes/test', { id })).ok, false);
  reply = { reasoning: '这段思考不是译文', content: 'ok' };
  assert.equal((await call('/api/translate/schemes/test', { id })).reply, 'ok');

  // ② 分句给思考留额度与时间，避免 finish_reason=length 把正文挤空。
  const words = Array.from({ length: 40 }, (_, i) => ({ word: 'w' + i, start: i * 0.3, end: i * 0.3 + 0.2 }));
  const segs = [{ start: 0, end: 12, text: words.map(w => w.word).join(' '), words }];
  let seen = null;
  await reseg.resegWithLLM(async (messages, opts) => {
    seen = opts;
    return words.map((w, i) => i === 19 ? w.word + '.' : w.word).join(' ');
  }, segs, () => {});
  assert.ok(seen.maxTokens >= 32768, '分句必须给思维链留输出额度，实测 ' + seen.maxTokens);
  assert.ok(seen.timeoutMs >= 300000, '思考批次需要更长的超时，实测 ' + seen.timeoutMs);
  console.log('Reasoning kept, results only: no thinking switch sent, budget reserved, reasoning never used');
} finally {
  await server.close();
  await new Promise(resolve => upstream.close(resolve));
}