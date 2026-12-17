import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { syncPayload, digest, sourcePath, sameOrigin, externalURL, collaborationURL } = require('../desktop/security.cjs');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'subfabric-electron-test-'));
try {
  const source = path.join(temp, 'source'), data = path.join(temp, 'data');
  fs.mkdirSync(path.join(source, 'editor'), { recursive: true });
  fs.mkdirSync(path.join(data, 'asr/models'), { recursive: true });
  fs.mkdirSync(path.join(data, 'projects/keep'), { recursive: true });
  fs.writeFileSync(path.join(source, 'editor/server.js'), 'packaged source');
  fs.writeFileSync(path.join(data, 'asr/settings.json'), 'private settings');
  fs.writeFileSync(path.join(data, 'asr/models/keep.bin'), 'model');
  fs.writeFileSync(path.join(data, 'projects/keep/keep.txt'), 'user project');
  const manifest = { format: 1, files: [{ path: 'editor/server.js', sha256: digest(path.join(source, 'editor/server.js')) }] };
  assert.equal(syncPayload(source, data, manifest), 1);
  assert.equal(syncPayload(source, data, manifest), 1);
  assert.equal(fs.readFileSync(path.join(data, 'asr/settings.json'), 'utf8'), 'private settings');
  assert.equal(fs.readFileSync(path.join(data, 'asr/models/keep.bin'), 'utf8'), 'model');
  assert.equal(fs.readFileSync(path.join(data, 'projects/keep/keep.txt'), 'utf8'), 'user project');
  for (const value of ['../editor/a.js', 'editor/../asr/settings.json', 'asr/settings.json', 'asr/models/x', 'editor\\x', 'editor/x:ads', 'editor/.hidden', 'projects/x']) assert.throws(() => sourcePath(value));
  const bad = { ...manifest, files: [{ ...manifest.files[0], sha256: '0'.repeat(64) }] };
  assert.throws(() => syncPayload(source, data, bad), /integrity/);
  assert.throws(() => syncPayload(source, data, { ...manifest, files: [...manifest.files, ...manifest.files] }));
  assert.equal(sameOrigin('http://127.0.0.1:8325/editor/studio.html', 'http://127.0.0.1:8325'), true);
  for (const url of ['http://127.0.0.1:8326/', 'https://evil.example/', 'file:///C:/private', 'javascript:alert(1)']) assert.equal(sameOrigin(url, 'http://127.0.0.1:8325'), false);
  assert.equal(externalURL('https://github.com/EndiVee233/SubFabric'), true);
  for (const url of ['file:///C:/private', 'javascript:alert(1)', 'https://user:pass@host/']) assert.equal(externalURL(url), false);
  for (const value of ['editor/package.json', 'editor/server.js.', 'editor/server.js ', 'editor/con.js', 'asr/custom-data.json']) assert.throws(() => sourcePath(value));
  assert.throws(() => syncPayload(source, data, { format: 1, files: [] }), /manifest/);
  const studioOrigin = 'http://127.0.0.1:8325';
  for (const value of ['http://192.168.1.2:59221/collaboration', 'http://127.0.0.1:59221/collaboration#host=' + 'A'.repeat(32)]) {
    assert.equal(collaborationURL(value, studioOrigin)?.href, value);
  }
  for (const value of [studioOrigin + '/collaboration', 'http://192.168.1.2:59221/', 'http://8.8.8.8:59221/collaboration',
    'http://192.168.1.2:59221/collaboration?q=1', 'https://192.168.1.2:59221/collaboration',
    'http://192.168.1.2:59221/collaboration#host=short', 'http://name@192.168.1.2:59221/collaboration']) {
    assert.equal(collaborationURL(value, studioOrigin), null, value);
  }
  const main = fs.readFileSync(path.join(root, 'desktop/main.cjs'), 'utf8');
  for (const rule of ['nodeIntegration: false', 'contextIsolation: true', 'sandbox: true', 'webSecurity: true', 'requestSingleInstanceLock', 'setWindowOpenHandler', 'will-attach-webview', 'await flush()']) assert.ok(main.includes(rule), rule);
  assert.match(main, /session\.fromPartition\('collaboration-'/);
  assert.match(main, /profile\.webRequest\.onBeforeRequest\(\(details, callback\).*cancel: !sameOrigin/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
  assert.ok(main.includes(`'${pkg.build.appId}'`), 'Desktop main process registers matching AppUserModelId');
  assert.match(main, /app\.setAppUserModelId\(/);
  assert.match(main, /function showTrayNotification\(title, body\)/);
  assert.match(main, /showTrayNotification\('SubFabric 仍在运行'/);
  assert.match(main, /new Notification\(\{\s*title,\s*body,/);
  assert.match(main, /tray\.displayBalloon\(\{\s*icon,\s*iconType:/);
  assert.match(main, /function pauseWindowPlayback\(/);
  assert.match(main, /function hideToTray\(\)\s*\{\s*if \(!window \|\| window\.isDestroyed\(\)\) return;\s*pauseWindowPlayback\(window\);\s*window\.hide\(\);/);
  assert.match(main, /window\.on\('minimize',\s*\(\)\s*=>\s*pauseWindowPlayback\(window\)\)/);
  assert.match(main, /window\.on\('hide',\s*\(\)\s*=>\s*pauseWindowPlayback\(window\)\)/);
  const editorMain = fs.readFileSync(path.join(root, 'editor/js/main.js'), 'utf8');
  assert.match(editorMain, /function pausePlayback\(\)/);
  assert.match(editorMain, /window\.__subfabricPausePlayback = pausePlayback/);
  assert.match(editorMain, /visibilitychange[\s\S]{0,120}if \(document\.hidden\)[\s\S]{0,80}pausePlayback\(\)/);
  const collabRoom = fs.readFileSync(path.join(root, 'editor/js/collab-room.js'), 'utf8');
  assert.match(collabRoom, /function pauseRoomPlayback\(\)/);
  assert.match(collabRoom, /window\.__subfabricPausePlayback = pauseRoomPlayback/);
  assert.match(collabRoom, /visibilitychange[\s\S]{0,80}if \(document\.hidden\) pauseRoomPlayback\(\)/);
  const fileVersion = /const APP_FILE_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(root,'editor/server.js'),'utf8'))[1];
  assert.equal(pkg.build.buildVersion, fileVersion, 'Windows FileVersion matches backend release version');
  assert.equal(pkg.build.buildNumber, fileVersion.split('.').at(-1), 'Windows ProductVersion uses the fourth release component');
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false);
  assert.equal(pkg.build.nsis.runAfterFinish, false);
  assert.ok(!fs.existsSync(path.join(root, 'package.json')), 'Do not alter backend mixed module inference');
  console.log('Electron desktop: payload integrity, data preservation, path guards, navigation policy, isolated package boundary PASS');
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
