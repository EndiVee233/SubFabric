import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';

const app = await isolatedServer({ prepare(root, editor) {
  const tray = path.join(editor, 'scripts/tray.ico');
  if (fs.existsSync(tray)) fs.renameSync(tray, tray + '.bak');
  const dir = path.join(root, 'projects/p-media');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(root, 'clips'));
  const file = path.join(root, 'clips/test.mp4');
  fs.writeFileSync(file, 'abcdef');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id: 'p-media', video: { path: file } }));
  // 仅在隔离副本制造未捕获异常，生产服务不提供触发入口。
  fs.appendFileSync(path.join(editor, 'server.js'), "\nsetInterval(() => { if (fs.existsSync(path.join(ROOT, 'test-crash'))) throw Error('fixture-fatal'); }, 50);\n");
} });
try {
  const page = await app.call('/editor/studio.html');
  const policy = page.headers.get('content-security-policy');
  for (const rule of ["base-uri 'none'", "frame-ancestors 'none'", "object-src 'none'", "script-src-attr 'none'"]) {
    assert.ok(policy.includes(rule), rule);
  }
  const scripts = policy.split('; ').find(x => x.startsWith('script-src '));
  assert.doesNotMatch(scripts, /'unsafe-(inline|eval)'/);
  assert.match(scripts, /'wasm-unsafe-eval'/);
  const inline = [...(await page.text()).matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(inline.length > 0);
  for (const [, code] of inline) assert.ok(scripts.includes("'sha256-" +
    createHash('sha256').update(code.replace(/\r\n?/g, '\n')).digest('base64') + "'"));
  const icon = await app.call('/favicon.ico');
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()), fs.readFileSync(path.join(app.root, 'editor/assets/app-logo.png')));
  const diag = body => app.call('/api/diag', { method: 'POST', body });
  const data = Array.from({ length: 4 }, (_, id) => JSON.stringify({ id, payload: 'x'.repeat(2000) }));
  for (const r of await Promise.all(data.map(diag))) assert.equal(r.status, 200);
  const file = path.join(app.root, 'logs/diag.json');
  const last = fs.readFileSync(file, 'utf8');
  assert.ok(data.includes(last));
  assert.equal((await diag('{')).status, 400);
  assert.equal((await diag('x'.repeat(131073))).status, 413);
  assert.equal(fs.readFileSync(file, 'utf8'), last);
  assert.ok(!fs.existsSync(path.join(app.root, '.diag.json')));
  const clips = path.join(app.root, 'clips');
  const url = '/api/media?path=' + encodeURIComponent(path.join(clips, 'test.mp4'));
  assert.equal((await app.call(url, { method: 'HEAD' })).status, 200);
  const range = await app.call(url, { headers: { Range: 'bytes=1-3' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'bcd');
  fs.renameSync(clips, clips + '-moved');
  fs.symlinkSync(clips + '-moved', clips, 'junction');
  try { assert.equal((await app.call(url)).status, 403); }
  finally {
    if (process.platform === 'win32') fs.rmdirSync(clips);
    else fs.unlinkSync(clips);
  }
  const exited = once(app.child, 'exit', { signal: AbortSignal.timeout(5000) });
  fs.writeFileSync(path.join(app.root, 'test-crash'), '');
  assert.equal((await exited)[0], 1);
  const log = fs.readFileSync(path.join(app.root, 'logs/launcher-console.log'), 'utf8');
  assert.match(log, /\[fatal\] uncaughtException/);
  assert.doesNotMatch(log, /fixture-fatal/);
  console.log('Studio CSP, logo, atomic diagnostics, media links and fatal exit passed');
} finally { await app.close(); }
