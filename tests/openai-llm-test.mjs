/* OpenAI 新模型只接受 max_completion_tokens；粘贴完整端点地址也要归一化。
 * 复现用户报的 HTTP 400：Unsupported parameter: 'max_tokens' is not supported with this model. */
import assert from 'node:assert/strict';
import http from 'node:http';
import { isolatedServer } from './helpers/isolated-server.mjs';

const key = 'openai-fixture';
const requests = [];
const upstream = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push({ url: req.url, body: JSON.parse(raw), auth: req.headers.authorization });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + upstream.address().port;
const server = await isolatedServer();
async function call(route, data) {
  const res = await server.call(route, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const text = await res.text();
  assert.ok(res.ok, text);
  assert.ok(!text.includes(key), 'API must not disclose the key');
  return JSON.parse(text);
}
async function probe(name, provider, baseUrl, model = 'gpt-fixture') {
  const created = await call('/api/translate/schemes', {
    name, provider, model, baseUrl, apiKey: key, activate: true,
  });
  assert.equal((await call('/api/translate/schemes/test', { id: created.savedId })).reply, 'ok');
  return requests.at(-1);
}
try {
  const preset = (await call('/api/translate/config')).presets.find(p => p.id === 'openai');
  assert.equal(preset.baseUrl, 'https://api.openai.com/v1');

  // OpenAI 服务商：只发 max_completion_tokens。
  const openai = await probe('OpenAI', 'openai', origin + '/v1');
  assert.equal(openai.body.max_tokens, undefined);
  assert.ok(openai.body.max_completion_tokens > 0);
  assert.equal(openai.auth, 'Bearer ' + key);
  // 推理模型只接受默认 temperature，显式传值会被拒。
  assert.equal(openai.body.temperature, undefined);

  // 粘贴完整端点（含 /chat/completions 或 /responses）都归一化到 chat/completions，不重复拼接。
  for (const suffix of ['/v1/chat/completions', '/v1/responses', '/v1/']) {
    const hit = await probe('地址 ' + suffix, 'openai', origin + suffix);
    assert.equal(hit.url, '/v1/chat/completions', suffix);
  }

  // 其他兼容网关仍用 max_tokens，避免未知参数被拒。
  const gateway = await probe('商汤网关', 'sensenova', origin + '/v1', 'deepseek-flash');
  assert.ok(gateway.body.max_tokens > 0);
  assert.equal(gateway.body.max_completion_tokens, undefined);

  // 翻译方案与语音识别的 Key 各自独立：这里只带方案自己的 Key。
  assert.ok(requests.every(r => r.auth === 'Bearer ' + key));
  console.log('OpenAI: max_completion_tokens used, endpoint pastes normalized, other gateways keep max_tokens');
} finally {
  await server.close();
  await new Promise(resolve => upstream.close(resolve));
}