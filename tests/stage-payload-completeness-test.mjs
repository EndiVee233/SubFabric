// 实际运行载荷收集与版本校验。无需下载 vendor、运行 Electron 或改动 Git 索引。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { desktopVersion, payloadSources, nodeRuntime } from '../desktop/stage.mjs';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { safePath, sourcePath } = require('../desktop/security.cjs');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const pkg = JSON.parse(read('desktop/package.json'));
const lock = JSON.parse(read('desktop/package-lock.json'));
const server = read('editor/server.js');
const { appVersion, fileVersion } = desktopVersion(pkg, server, lock);
assert.equal(fileVersion, pkg.build.buildVersion);
const quickStart = read('docs/PROJECT.md').split('## 2. 目录地图')[0];
for (const value of [appVersion, pkg.version, 'SubFabric-' + fileVersion + '-setup.exe']) {
  assert.ok(quickStart.includes(value), '请同步 docs/PROJECT.md §1 的版本 ' + value);
}
assert.equal(appVersion.replace(/^beta /, '').split('.').slice(0, 3).join('.'), pkg.version.split('-')[0]);

const next = { version: '12.34.56-beta.78', build: { buildNumber: '78', buildVersion: '12.34.56.78',
  win: { artifactName: 'SubFabric-12.34.56.78-setup.${ext}' } } };
const nextSource = "const APP_VERSION = 'beta 12.34.56.78';\nconst APP_FILE_VERSION = '12.34.56.78';";
const nextLock = { version: next.version, packages: { '': { version: next.version } } };
assert.equal(desktopVersion(next, nextSource, nextLock).fileVersion, '12.34.56.78');
for (const mutate of [p => p.version = '12.34.56', p => p.build.buildVersion = '12.34.56.77',
  p => p.build.buildNumber = '77', p => p.build.win.artifactName = 'SubFabric-setup.exe']) {
  const bad = structuredClone(next);
  mutate(bad);
  assert.throws(() => desktopVersion(bad, nextSource, nextLock));
}
assert.throws(() => desktopVersion(next, nextSource.replace('beta 12', 'beta 13'), nextLock));
assert.throws(() => desktopVersion(next, nextSource.replaceAll('.78', '.70000'), nextLock));
assert.throws(() => desktopVersion(next, nextSource, { ...nextLock, packages: {} }));
assert.throws(() => desktopVersion(next, nextSource, { ...nextLock, version: '1.0.0' }));

const all = payloadSources(root);
const omitted = /whisper(?:x_asr|_npu)\.py|\/(?:collab[^/]*|preview|display-layout|poor-mode|effect-schemes|subtitle-scheme-preview|workload(?:-panel)?|log-import|style-preset)\.(?:js|css|html)$/;
const stale = payloadSources(root, all.filter(f => !omitted.test(f)));
assert.deepEqual(stale, all, '旧索引按运行时引用补齐依赖');
assert.ok(all.includes('editor/assets/app-logo.png') && all.includes('editor/scripts/7z.exe'));
assert.ok(!all.some(f => /tray\.|sea-launcher|settings\.json|runtime-|\/models\//.test(f)));

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-stage-'));
try {
  const put = (name, text) => {
    const dest = path.join(temp, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  };
  for (const name of ['editor/server.js', 'editor/studio.html', 'editor/collab.html', 'editor/assets/app-logo.png',
    'editor/scripts/7z.exe', 'editor/scripts/7z-README.txt', 'editor/js/unused.js', 'editor/lang/zh-CN.json',
    'editor/themes/sf.theme.json', 'editor/css/studio.css', 'asr/fetch/README.md', 'asr/settings.json',
    'asr/runtime-python/secret.py', 'asr/models/secret.py', 'editor/.session', 'editor/scripts/tray.ps1']) put(name, '');
  put('editor/server.js', "require('./new-module.js'); path.join(ASR_DIR, 'new_worker.py');");
  put('editor/preview.html', '<script type="module" src="js/display-layout.js"></script>');
  put('editor/js/display-layout.js', 'export const preview = true;');
  put('editor/new-module.js', "require('./js/new-view.js');");
  put('editor/js/new-view.js', "import './next.js';");
  put('editor/js/next.js', 'export const value = 42;');
  put('asr/new_worker.py', 'print(42)');
  const fresh = payloadSources(temp, []);
  for (const name of ['editor/preview.html','editor/js/display-layout.js','editor/new-module.js','editor/js/next.js','asr/new_worker.py']) assert.ok(fresh.includes(name), name);
  assert.ok(!fresh.includes('editor/js/unused.js'), '旧索引不盲收未引用的脚本');
  const archive = payloadSources(temp);
  assert.ok(archive.every(p => sourcePath(p) === p));
  assert.ok(!archive.some(p => p.includes('secret') || p.includes('settings') || p.includes('tray')));
  assert.throws(() => payloadSources(temp, ['asr/settings.json']));
  assert.throws(() => payloadSources(temp, ['editor/server.js', 'editor/SERVER.js']));
  put('editor/new-module.js', "require('./missing-file.js');");
  assert.throws(() => payloadSources(temp, []), /missing-file/);
  assert.throws(() => nodeRuntime(temp, path.join(temp, 'nonexistent-node')), /ENOENT/);
  const junction = path.join(temp, 'link');
  fs.symlinkSync(path.join(temp, 'editor'), junction, process.platform === 'win32' ? 'junction' : 'dir');
  try { assert.throws(() => safePath(temp, 'link/new-output.js'), /Links/); }
  finally {
    if (process.platform === 'win32') fs.rmdirSync(junction);
    else fs.unlinkSync(junction);
  }
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
console.log('stage-payload-completeness: versions, stale index, transitive imports, ZIP allowlist and link guards passed');
