import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { sourcePath, digest, safePath } = require('./security.cjs');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'build/electron-stage');
fs.mkdirSync(output, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
const server = fs.readFileSync(path.join(root, 'editor/server.js'), 'utf8');
const appVersion = /const APP_VERSION = '([^']+)'/.exec(server)?.[1];
const fileVersion = /const APP_FILE_VERSION = '([^']+)'/.exec(server)?.[1];
if (pkg.version !== '1.5.20-beta.12' || appVersion !== 'beta 1.5.20.12' || fileVersion !== '1.5.20.12') throw Error('Desktop/server version mismatch');
/* NSIS 包名是版本号第五处：artifactName 硬编码文件版本，漏改会让 Electron 包停在旧版本号。 */
const expectedArtifact = `SubFabric-${fileVersion}-setup.\${ext}`;
if (pkg.build?.win?.artifactName !== expectedArtifact) throw Error(`win.artifactName must be ${expectedArtifact}, got ${pkg.build?.win?.artifactName}`);
if (pkg.build.buildVersion !== fileVersion || pkg.build.buildNumber !== fileVersion.split('.').at(-1)) throw Error('Windows PE buildVersion/buildNumber must match APP_FILE_VERSION');
function scanPayloadDirs(baseRoot) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(path.join(baseRoot, dir), { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const rel = dir + '/' + ent.name;
      if (ent.isDirectory()) {
        if (rel === 'editor/vendor' || rel === 'editor/scripts' || /^(?:asr\/(?:runtime-|models|__pycache__|faster-whisper|bin))/.test(rel)) continue;
        walk(rel);
      } else {
        if (rel === 'asr/settings.json' || /\.(?:bak|orig|pyc|tmp|log)/i.test(ent.name)) continue;
        out.push(rel);
      }
    }
  };
  walk('editor'); walk('asr');
  out.push('editor/scripts/7z.exe', 'editor/scripts/7z-README.txt');
  return out;
}
let tracked;
try {
  tracked = execFileSync('git', ['-C', root, 'ls-files', '-z', 'editor', 'asr'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
} catch {
  tracked = scanPayloadDirs(root);
}
const paths = tracked.filter(p => !p.startsWith('editor/scripts/') || p === 'editor/scripts/7z.exe' || p === 'editor/scripts/7z-README.txt');
// This workspace preserves its pre-existing index; explicitly include modules added after
// the index snapshot until Git tracks them (collab family, poor-mode, subtitle-scheme modules).
if (!paths.includes('asr/whisperx_asr.py')) paths.push('asr/whisperx_asr.py');
if (!paths.includes('asr/whisper_npu.py')) paths.push('asr/whisper_npu.py');
for (const file of ['editor/js/style-preset.js', 'editor/js/log-import.js', 'editor/js/workload.js', 'editor/js/workload-panel.js',
  'editor/collab-session.js', 'editor/collab-loopback.js', 'editor/collab-discovery.js', 'editor/collab.html', 'editor/css/collab.css',
  'editor/js/collab-portal.js', 'editor/js/collab-room.js', 'editor/js/poor-mode.js', 'editor/js/effect-schemes.js',
  'editor/js/subtitle-scheme-preview.js', 'editor/js/project-open.js', 'editor/agent-cli.js', 'editor/net-proxy.js',
  // 当前工作区的 Git 索引仍是旧快照；下面这些是远端已有但本地 ls-files 看不到的运行模块。
  // 少任何一个都会让全新安装后的后端 require 失败（旧安装因残留文件碰巧能跑）。
  'asr/fetch/README.md', 'asr/qwen_align.py', 'asr/qwen_asr.py',
  'editor/asr-params.js', 'editor/faster-whisper.js', 'editor/glossary-merge.js', 'editor/glossary-repair.js',
  'editor/js/glass-contrast.js', 'editor/js/glossary-review.js', 'editor/js/monet.js', 'editor/js/storage.js',
  'editor/js/welcome-boot.js', 'editor/js/welcome-model.js', 'editor/js/zip.js',
  'editor/realign-batch.js', 'editor/srt-ass.js', 'editor/storage-scan.js']) {
  if (!paths.includes(file)) paths.push(file);
}
const vendor = ['editor/vendor/subtitles-octopus.js', 'editor/vendor/subtitles-octopus-worker.js', 'editor/vendor/subtitles-octopus-worker.wasm', 'editor/vendor/fonts/NotoSansCJKsc-Regular.otf'];
paths.push(...vendor);
const minima = [50000, 300000, 2000000, 10000000];
for (let i = 0; i < vendor.length; i++) if (!fs.existsSync(path.join(root, vendor[i])) || fs.statSync(path.join(root, vendor[i])).size < minima[i]) throw Error('Missing renderer dependency: ' + vendor[i] + '; run node editor/scripts/fetch-vendor.js');
const payload = path.join(output, 'payload');
// Do not delete previous staging files. builder.cjs packages only manifest-listed paths.
fs.mkdirSync(payload, { recursive: true });
const files = [];
for (const relative of paths.sort()) {
  sourcePath(relative);
  const src = safePath(root, relative), dst = safePath(payload, relative);
  fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst);
  files.push({ path: relative, sha256: digest(dst) });
}
const node = process.env.SUBFABRIC_NODE || process.execPath;
const nodeVersion = execFileSync(node, ['--version'], { encoding: 'utf8' }).trim();
if (!/^v22\./.test(nodeVersion) || Number(nodeVersion.split('.')[1]) < 12) throw Error('Build with Node 22.12+ or set SUBFABRIC_NODE');
const targetNode = path.join(output, process.platform === 'win32' ? 'node.exe' : 'node');
fs.copyFileSync(node, targetNode);
const manifest = { format: 1, appVersion, fileVersion, nodeVersion, nodeSha256: digest(targetNode), files };
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ stagedFiles: files.length, nodeVersion, appVersion, output }));
