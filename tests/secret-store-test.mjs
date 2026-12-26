// 仅使用临时目录和合成凭据，既不读取真实设置，也不在工作区创建密钥。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { isolatedServer } from './helpers/isolated-server.mjs';

const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-secret-'));
const source = new URL('../editor/secret-store.js', import.meta.url);
const file = path.join(root, 'editor', 'secret-store.js');
const secret = 'synthetic-subfabric-key-凭据-🎬';
try {
  fs.mkdirSync(path.dirname(file));
  fs.copyFileSync(source, file);
  const S = require(file);
  assert.equal(await S.encrypt(''), '');
  assert.equal(S.decrypt(''), '');
  assert.equal(S.decrypt('legacy plaintext'), 'legacy plaintext');
  if (process.platform !== 'win32') {
    const initial = await Promise.all(Array.from({ length: 16 }, (_, i) => S.encrypt(secret + i)));
    await S.preload([]);
    await S.preload(initial);
    initial.forEach((stored, i) => assert.equal(S.decrypt(stored), secret + i));
  }
  const pending = S.encrypt(secret);
  assert.equal(typeof pending.then, 'function');
  const first = await pending;
  const second = await S.encrypt(secret);
  assert.notEqual(first, second);
  assert.ok(S.isEncrypted(first));
  assert.ok(!first.includes(secret));
  assert.ok(first.startsWith(process.platform === 'win32' ? 'dpapi:' : 'aes:v2:'));
  assert.equal(S.decrypt(first), secret);
  const prefix = first.split(':').slice(0, -1).join(':') + ':';
  const bytes = Buffer.from(first.slice(prefix.length), 'base64');
  bytes[bytes.length - 1] ^= 1;
  const damaged = prefix + bytes.toString('base64');
  await S.preload([]);
  assert.throws(() => S.decrypt(first));
  await S.preload([first, first, second, damaged, 'dpapi:!', 'aes:bad']);
  assert.equal(S.decrypt(first), secret);
  assert.equal(S.decrypt(second), secret);
  for (const value of [damaged, 'dpapi:!', 'aes:bad']) assert.throws(() => S.decrypt(value));
  if (process.platform !== 'win32') {
    const key = path.join(root, 'asr/.secret-key');
    assert.equal(fs.statSync(key).mode & 0o777, 0o600);
    assert.equal(fs.statSync(key).size, 32);
    fs.chmodSync(key, 0o644);
    await assert.rejects(S.encrypt('requires-private-key'));
    fs.chmodSync(key, 0o600);
  }

  // 兼容旧版写出的 aes:。测试只生成此临时凭据，不从安装目录读取任何值。
  const material = [os.hostname(), os.userInfo().username, 'SubFabric', 'bili-cookie-v1'].join('|');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(material, 'subfabric-secret-salt', 32), iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const legacy = 'aes:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  await S.preload([legacy]);
  assert.equal(S.decrypt(legacy), secret);

  // 受控 Windows 进程替身验证单次批量调用、异步响应、失败不降级和错误脱敏。
  const mod = { exports: {} };
  let calls = 0;
  const child = { execFile(exe, args, opts, done) {
    calls++;
    assert.ok(!args.join(' ').includes(secret));
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.timeout, 10000);
    return { stdin: { on() {}, end(input) {
      setTimeout(() => {
        if (args.at(-1).includes('::Unprotect')) done(null, input.trim().split('\n').map(() => Buffer.from(secret).toString('base64')).join('\n'));
        else done(Error('private diagnostic ' + secret));
      }, 10);
    } } };
  } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, __dirname: path.dirname(file), Buffer,
    process: { platform: 'win32', env: { SystemRoot: 'Windows' } },
    require: name => name === 'node:child_process' ? child : require(name),
  });
  const fake = mod.exports;
  const unlock = fake.preload(['dpapi:YQ==','dpapi:Yg==','dpapi:YQ==']);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.throws(() => fake.decrypt('dpapi:YQ=='));
  await unlock;
  assert.equal(calls, 1);
  assert.equal(fake.decrypt('dpapi:Yg=='), secret);
  await assert.rejects(fake.encrypt(secret), e => !e.message.includes(secret) && /未保存/.test(e.message));
  assert.equal(fake.backend(), 'dpapi');
  assert.equal(calls, 2);

  const srv = await isolatedServer({
    prepare(dir) {
      fs.writeFileSync(path.join(dir, 'asr/settings.json'), JSON.stringify({
        translate: { apiKeyEnc: legacy, model: 'fixture-model' }, correct: { apiKey: 'old-test-value' },
      }));
    },
  });
  try {
    const cfg = await (await srv.call('/api/translate/config')).json();
    assert.equal(cfg.cfg.hasKey, true);
    assert.ok(!JSON.stringify(cfg).includes(secret));
    const read = () => JSON.parse(fs.readFileSync(path.join(srv.root, 'asr/settings.json'), 'utf8'));
    const migrated = read();
    assert.ok(!S.isLegacy(migrated.translate.apiKeyEnc));
    assert.ok(S.isEncrypted(migrated.correct.apiKeyEnc));
    assert.equal(migrated.correct.apiKey, undefined);
    const post = (url, body) => srv.call(url, { method: 'POST', body: JSON.stringify(body) });
    const [asr, translate] = await Promise.all([
      post('/api/asr/openai-key', { apiKey: 'synthetic-ASR-credential' }),
      post('/api/translate/config', { apiKey: 'synthetic-translation-credential', model: 'changed' }),
    ]);
    assert.equal(asr.status, 200);
    assert.equal(translate.status, 200);
    const after = read();
    assert.ok(S.isEncrypted(after.openAiAsrKeyEnc));
    assert.ok(S.isEncrypted(after.translate.apiKeyEnc));
    assert.equal(after.translate.model, 'changed');
    assert.ok(!JSON.stringify(after).includes('synthetic-'));
    assert.ok(!srv.output().includes('synthetic-'));
  } finally { await srv.close(); }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('secret-store: async protection, batch unlock, integrity, migration, safe failure and concurrent settings passed');
