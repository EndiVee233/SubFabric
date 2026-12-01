import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';
import { until } from './helpers/mock-llm.mjs';

const model = 'sensenova-6.8-flash-lite';
const key = 'sensenova-fixture';
const requests = [];
const ok = content => ({ choices: [{ finish_reason: 'stop', message: { reasoning: 'internal', content } }] });
const denied = { error: { message: 'Inappropriate input/output rejected for security reasons' } };
let respond = () => [200, ok('ok')];
const upstream = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  requests.push({ method: req.method, url: req.url, headers: req.headers, body });
  const [status, data] = respond(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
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
try {
  const config = await call('/api/translate/config');
  const preset = config.presets.find(p => p.id === 'sensenova');
  assert.equal(preset.baseUrl, 'https://token.sensenova.cn/v1');
  assert.equal(preset.model, model);
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  const scheme = await call('/api/translate/schemes', {
    name: 'SenseNova', provider: preset.id, baseUrl, apiKey: key, activate: true, batchSize: 5, temperature: 0.7,
  });
  assert.equal(scheme.schemes[0].model, model);
  assert.equal((await call('/api/translate/schemes/test', { id: scheme.savedId })).reply, 'ok');
  assert.deepEqual(requests.at(-1).body.messages.map(m => m.role), ['user']);

  const id = 'p-sensenova', route = '/api/projects/' + id;
  const dir = path.join(server.root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, subtitle: { file: 'subtitle.srt' } }));
  fs.writeFileSync(path.join(dir, 'asr.json'), JSON.stringify({ segments: [{ start: 0, end: 1, text: 'Alex' }] }));
  const srt = Array.from({ length: 6 }, (_, i) =>
    `${i + 1}\n00:00:0${i},000 --> 00:00:0${i+1},000\nsource${i}\n\n`).join('');
  fs.writeFileSync(path.join(dir, 'subtitle.srt'), srt);

  respond = () => [200, ok('[{"src":"Alex","dst":"亚历克斯"}]')];
  assert.equal((await call(route + '/glossary-review', {})).terms[0].src, 'Alex');
  assert.match(requests.at(-1).body.messages[0].content, /JSON/);
  respond = () => [400, { error: { message: 'invalid parameter' } }];
  assert.match((await call('/api/translate/schemes/test', { id: scheme.savedId })).error, /400.*连接失败/);
  respond = () => [200, { choices: [{ finish_reason: 'content_filter', message: { content: 'partial' } }] }];
  assert.match((await call('/api/translate/schemes/test', { id: scheme.savedId })).error, /内容审核/);

  respond = body => body.messages.at(-1).content.includes('source0') ? [400, denied] : [200, ok('1. 成功')];
  const before = requests.length;
  await call(route + '/translate', {});
  const draft = await until(async () => {
    const { draft } = await call(route + '/draft');
    return draft?.status && draft.status !== 'running' && draft;
  });
  assert.equal(draft.status, 'paused');
  assert.equal(draft.pendingTranslate, 5);
  assert.equal(requests.length - before, 2, 'one rejected batch and one successful batch');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'translation.json'))).lines, ['', '', '', '', '', '成功']);
  assert.match(fs.readFileSync(path.join(dir, 'draft.log'), 'utf8'), /HTTP 400.*内容审核.*第 1–5 行/);
  for (const req of requests) {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    assert.equal(req.headers['content-type'], 'application/json');
    assert.deepEqual(Object.keys(req.body).sort(), ['max_tokens', 'messages', 'model', 'temperature']);
    assert.equal(req.body.model, model);
    assert.equal(req.body.temperature, 0.7);
    assert.ok(Number.isInteger(req.body.max_tokens) && req.body.max_tokens > 0);
  }
  console.log('SenseNova preset, request format, final content and batch rejection handling passed');
} finally {
  await server.close();
  await new Promise(resolve => upstream.close(resolve));
}
