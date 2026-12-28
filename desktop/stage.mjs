import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { sourcePath, digest, safePath } = require('./security.cjs');
const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), '..');
const vendor = new Map([
  ['editor/vendor/subtitles-octopus.js', 50000],
  ['editor/vendor/subtitles-octopus-worker.js', 300000],
  ['editor/vendor/subtitles-octopus-worker.wasm', 2000000],
  ['editor/vendor/fonts/NotoSansCJKsc-Regular.otf', 10000000],
]);

export function desktopVersion(pkg, server, lock) {
  const appVersion = /^const APP_VERSION\s*=\s*['"]([^'"]+)['"];/m.exec(server)?.[1];
  const fileVersion = /^const APP_FILE_VERSION\s*=\s*['"]([^'"]+)['"];/m.exec(server)?.[1];
  const parts = fileVersion?.split('.');
  if (parts?.length !== 4 || !parts.every(p => /^(0|[1-9]\d*)$/.test(p) && Number(p) <= 65535)) {
    throw Error('APP_FILE_VERSION 必须是四段 Windows 文件版本号');
  }
  const build = parts.pop();
  const version = parts.join('.');
  const beta = appVersion === 'beta ' + fileVersion;
  if (!beta && appVersion !== version && appVersion !== fileVersion) throw Error('APP_VERSION 与 APP_FILE_VERSION 不一致');
  const npm = beta ? version + '-beta.' + build : version;
  if (pkg.version !== npm) throw Error('desktop/package.json version 应为 ' + npm);
  if (lock.version !== npm || lock.packages?.['']?.version !== npm) throw Error('desktop/package-lock.json version 应为 ' + npm);
  if (pkg.build?.buildVersion !== fileVersion || pkg.build.buildNumber !== build) throw Error('buildVersion/buildNumber 与 APP_FILE_VERSION 不一致');
  const artifact = 'SubFabric-' + fileVersion + '-setup.${ext}';
  if (pkg.build.win?.artifactName !== artifact) throw Error('win.artifactName 应为 ' + artifact);
  return { appVersion, fileVersion };
}

// 只看源码所在的固定目录。ZIP 源码没有 .git，也不能递归遍历整个 asr 或 editor。
function archiveSources(base) {
  const paths = [];
  for (const dir of ['editor', 'editor/js', 'editor/css', 'editor/lang', 'editor/themes', 'editor/assets', 'editor/scripts', 'asr', 'asr/fetch']) {
    const folder = safePath(base, dir);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const relative = dir + '/' + entry.name;
      try { sourcePath(relative); } catch { continue; }
      paths.push(relative);
    }
  }
  return paths;
}

function trackedSources(base) {
  if (!fs.existsSync(path.join(base, '.git'))) return archiveSources(base);
  // 在检出目录中 Git 读取失败应终止，不能扩大到任意未跟踪文件。
  return execFileSync('git', ['-C', base, 'ls-files', '-z', '--', 'editor', 'asr'],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }).split('\0').filter(Boolean)
    .filter(p => !p.startsWith('editor/scripts/') || p === 'editor/scripts/7z.exe' || p === 'editor/scripts/7z-README.txt');
}

// 旧索引只补由已知入口引用的白名单源码。Set 迭代会继续检查新加入的依赖。
export function payloadSources(base, initial = trackedSources(base)) {
  const paths = new Set([...initial, 'editor/server.js', 'editor/studio.html', 'editor/preview.html', 'editor/collab.html',
    'editor/assets/app-logo.png', 'editor/scripts/7z.exe', 'editor/scripts/7z-README.txt']);
  const folded = new Set();
  for (const relative of paths) {
    sourcePath(relative);
    if (folded.has(relative.toLowerCase())) throw Error('重复的 Windows 文件名 ' + relative);
    folded.add(relative.toLowerCase());
    const file = safePath(base, relative);
    if (!fs.statSync(file).isFile()) throw Error('载荷文件不存在 ' + relative);
    if (!/\.(js|html)$/.test(relative) || vendor.has(relative)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const refs = relative.endsWith('.html')
      ? /<(?:script|link)\b[^>]*?\b(?:src|href)=["']((?:\.\/)?(?:js|css)\/[\w-]+\.(?:js|css))["']/gi
      : /(?:\b(?:require|import)\s*\(\s*|\b(?:from|import)\s*)["'](\.{1,2}\/[\w./-]+\.js)["']/g;
    for (const [, ref] of text.matchAll(refs)) paths.add(path.posix.join(path.posix.dirname(relative), ref));
    if (relative === 'editor/collab-loopback.js') {
      // 房间资源用 /room.js 等虚拟路径，磁盘路径由独立 HTTP 服务的映射表给出。
      for (const [, resource] of text.matchAll(/['"](editor\/(?:js|css)\/[\w-]+\.(?:js|css))['"]/g)) paths.add(resource);
    }
    if (relative === 'editor/server.js') {
      for (const [, fetchDir, name] of text.matchAll(/\bpath\.join\(ASR_DIR,\s*(?:['"](fetch)['"],\s*)?['"](\w+\.py)['"]\)/g)) {
        paths.add((fetchDir ? 'asr/fetch/' : 'asr/') + name);
      }
    }
  }
  return [...paths].sort();
}

export function nodeRuntime(output, override = process.env.SUBFABRIC_NODE) {
  const supported = v => /^v22\.(\d+)\.\d+$/.test(v) && Number(v.split('.')[1]) >= 12;
  const target = safePath(output, process.platform === 'win32' ? 'node.exe' : 'node');
  let node = override || process.execPath;
  // 默认 Node 不合适时只复用本次工程已暂存、摘要与清单一致的 22.x，显式指定的路径优先。
  if (!override && !supported(process.version) && fs.existsSync(target)) {
    const manifest = safePath(output, 'manifest.json');
    if (fs.existsSync(manifest)) {
      const old = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (old.format === 1 && supported(old.nodeVersion) && old.nodeSha256 === digest(target)) node = target;
    }
  }
  const nodeVersion = execFileSync(node, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
  if (!supported(nodeVersion)) throw Error('检测到 ' + nodeVersion + '，随包需 Node 22.12+（22.x）。请将 SUBFABRIC_NODE 指向符合版本的 node 可执行文件。');
  return { node, nodeVersion, target };
}

function stage() {
  const output = safePath(root, 'build/electron-stage');
  const read = relative => fs.readFileSync(safePath(root, relative), 'utf8');
  const { appVersion, fileVersion } = desktopVersion(JSON.parse(read('desktop/package.json')),
    read('editor/server.js'), JSON.parse(read('desktop/package-lock.json')));
  const { node, nodeVersion, target } = nodeRuntime(output);
  const paths = new Set(payloadSources(root));
  for (const [relative, minimum] of vendor) {
    const src = safePath(root, relative);
    if (!fs.existsSync(src) || !fs.statSync(src).isFile() || fs.statSync(src).size < minimum) {
      throw Error('缺少渲染资源 ' + relative + '，请运行 node editor/scripts/fetch-vendor.js');
    }
    paths.add(relative);
  }
  // 先验证所有输入输出路径。保留旧 stage，builder.cjs 只打包本次清单里的文件。
  const payload = safePath(output, 'payload');
  const manifestPath = safePath(output, 'manifest.json');
  const entries = [...paths].sort().map(relative => ({
    relative: sourcePath(relative), src: safePath(root, relative), dst: safePath(payload, relative),
  }));
  const files = entries.map(({ relative, src, dst }) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return { path: relative, sha256: digest(dst) };
  });
  if (path.relative(node, target)) fs.copyFileSync(node, target);
  const manifest = { format: 1, appVersion, fileVersion, nodeVersion, nodeSha256: digest(target), files };
  const manifestTmp = manifestPath + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2) + '\n');
    fs.renameSync(manifestTmp, manifestPath);
  } finally {
    try { if (fs.existsSync(manifestTmp)) fs.unlinkSync(manifestTmp); } catch {}
  }
  console.log(JSON.stringify({ stagedFiles: files.length, nodeVersion, appVersion, output }));
}

if (process.argv[1] && !path.relative(process.argv[1], script)) stage();
