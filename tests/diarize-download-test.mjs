// 隔离验证实际的下载/校验函数。模拟网络，不依赖模型、代理或 PowerShell。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { serverFunctions } from './helpers/server-functions.mjs';
import { isolatedServer } from './helpers/isolated-server.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-diarize-'));
try {
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const payload = Buffer.from('validated model');
  const model = { file: 'speaker-embedding.onnx', url: 'primary', bytes: payload.length, sha256: hash(payload) };
  const dest = path.join(temp, model.file);
  let calls = [], contents = {};
  const f = serverFunctions(['diarizeFileOk','installDiarizeModel','verifyDownloadedModelFiles'], {
    fs, path, crypto, process, DIARIZE_DIR: () => temp,
    candidateUrls: url => [url, 'mirror'],
    downloadFile: async (url, file) => { calls.push(url); await fs.promises.writeFile(file, contents[url]); },
    spawn() { throw Error('不应解压未通过校验的文件'); },
  });
  assert.equal(f.diarizeFileOk(model), false);
  fs.writeFileSync(dest, 'previous');
  assert.equal(f.diarizeFileOk(model), false);
  contents = { primary: Buffer.alloc(1), mirror: Buffer.alloc(model.bytes) };
  await assert.rejects(f.installDiarizeModel(model), /SHA-256/);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(temp), [model.file]);
  await assert.rejects(f.installDiarizeModel({ ...model, archive: true, archiveBytes: 100, archiveSha256: hash('xyz') }), /大小校验/);
  calls = [];
  contents.mirror = payload;
  await f.installDiarizeModel(model);
  assert.deepEqual(calls, ['primary', 'mirror']);
  assert.ok(f.diarizeFileOk(model));
  assert.deepEqual(fs.readFileSync(dest), payload);
  assert.deepEqual(fs.readdirSync(temp), [model.file]);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }

const server = await isolatedServer();
try {
  const dir = path.join(server.root, 'asr/models/diarize');
  fs.mkdirSync(dir, { recursive: true });
  const ready = async () => (await (await server.call('/api/asr/status')).json()).diarize.ready;
  const segment = path.join(dir, 'model.onnx'), embed = path.join(dir, 'speaker-embedding.onnx');
  fs.writeFileSync(segment, ''); fs.writeFileSync(embed, '');
  assert.equal(await ready(), false, '空文件不表示已安装');
  fs.truncateSync(segment, 5992913);
  for (const bytes of [26485262,26485263,26485264,26485265]) {
    fs.truncateSync(embed, bytes);
    assert.equal(await ready(), [26485263,26485264].includes(bytes), String(bytes));
  }
} finally { await server.close(); }
console.log('Diarization download: checked sizes, integrity, mirror retry, old model retention and API readiness');
