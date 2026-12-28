'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const FORBIDDEN = new Set(['settings.json', 'perf-result.json', 'models', 'runtime-python', 'runtime-vibevoice', 'runtime-whisperx', 'runtime-whisper-npu', 'whisper.cpp', 'crispasr', 'faster-whisper-xxl', 'ytdlp', 'logs', 'projects', 'videos', 'node_modules', '__pycache__']);
function sourcePath(relative) {
  if (typeof relative !== 'string' || relative.includes('\\') || relative.includes(':') || relative.includes('\0')) throw Error('Invalid payload path');
  const parts = relative.split('/');
  if (!['editor', 'asr'].includes(parts[0]) || parts.some(p => !p || p.startsWith('.') || FORBIDDEN.has(p.toLowerCase()))) throw Error('Unsafe payload path: ' + relative);
  if (parts.some(p => /[ .]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw Error('Invalid Windows payload path');
  const allowed = /^editor\/[a-z0-9-]+\.js$/i.test(relative)
    || ['editor/studio.html', 'editor/preview.html', 'editor/collab.html'].includes(relative) || relative === 'editor/wordlist-en.json' || relative === 'editor/assets/subtitle-preview.webm'
    || /^editor\/(?:js\/[a-z0-9-]+\.js|css\/[a-z0-9-]+\.css|lang\/zh-CN\.json|themes\/[a-z0-9-]+\.theme\.json|assets\/app-logo\.png)$/i.test(relative)
    || ['editor/scripts/7z.exe', 'editor/scripts/7z-README.txt', 'editor/vendor/subtitles-octopus.js', 'editor/vendor/subtitles-octopus-worker.js', 'editor/vendor/subtitles-octopus-worker.wasm', 'editor/vendor/fonts/NotoSansCJKsc-Regular.otf'].includes(relative)
    || /^asr\/(?:[a-z0-9_]+\.py|requirements\.txt|fetch\/[a-z0-9_]+\.py|fetch\/README\.md)$/i.test(relative);
  if (!allowed) throw Error('Non-source payload path: ' + relative);
  return relative;
}
function win83OnlyMismatch(orig, real) {
  if (process.platform !== 'win32') return false;
  const a = path.resolve(orig), b = path.resolve(real);
  const pa = path.parse(a), pb = path.parse(b);
  if (pa.root.toLowerCase() !== pb.root.toLowerCase()) return false;
  const sa = a.slice(pa.root.length).split(path.sep).filter(Boolean);
  const sb = b.slice(pb.root.length).split(path.sep).filter(Boolean);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) {
    if (sa[i].toLowerCase() === sb[i].toLowerCase()) continue;
    if (sa[i].length > 12 || !/^[^~\\/:*?"<>|]{1,6}~\d{1,6}(?:\.[^.\\/:*?"<>|]{1,3})?$/i.test(sa[i])) return false;
    const parent = path.join(pb.root, ...sb.slice(0, i));
    const aliasPath = path.join(parent, sa[i]);
    const realEntry = path.join(parent, sb[i]);
    try {
      if (fs.lstatSync(aliasPath).isSymbolicLink()) return false;
      if (fs.readdirSync(parent).some(name => name.toLowerCase() === sa[i].toLowerCase())) return false;
      if (fs.realpathSync.native(aliasPath).toLowerCase() !== realEntry.toLowerCase()) return false;
    } catch { return false; }
  }
  return true;
}
function safePath(root, relative) {
  const full = path.resolve(root, relative);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('Path outside payload root');
  // 某些 Windows 文件系统将 junction 报为目录。对最近存在的路径另核对系统解析结果（放行仅由 Windows 8.3 短名造成的路径差异）。
  let resolved = false;
  for (let p = full; ; p = path.dirname(p)) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink()) throw Error('Links are not allowed: ' + p);
      if (!resolved && process.platform === 'win32') {
        const real = fs.realpathSync.native(p);
        if (path.relative(p, real) && !win83OnlyMismatch(p, real)) throw Error('Links are not allowed: ' + p);
      }
      resolved = true;
    }
    if (p === path.dirname(p)) break;
  }
  return full;
}
function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function syncPayload(source, destination, manifest) {
  if (manifest.format !== 1 || !Array.isArray(manifest.files) || !manifest.files.length) throw Error('Invalid backend manifest');
  if (!manifest.files.some(entry => entry.path === 'editor/server.js')) throw Error('Backend entry missing from manifest');
  const seen = new Set();
  // Validate ALL inputs before changing any files; only code and renderer resources can be replaced.
  const entries = manifest.files.map(entry => {
    const relative = sourcePath(entry.path);
    if (seen.has(relative.toLowerCase()) || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw Error('Invalid manifest entry');
    seen.add(relative.toLowerCase());
    const src = safePath(source, relative), dst = safePath(destination, relative);
    if (!fs.statSync(src).isFile() || digest(src) !== entry.sha256) throw Error('Backend integrity check failed: ' + relative);
    return { ...entry, src, dst };
  });
  for (const entry of entries) {
    if (fs.existsSync(entry.dst) && digest(entry.dst) === entry.sha256) continue;
    fs.mkdirSync(path.dirname(entry.dst), { recursive: true });
    const temp = entry.dst + '.electron-new-' + crypto.randomBytes(8).toString('hex');
    try { fs.copyFileSync(entry.src, temp); fs.renameSync(temp, entry.dst); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  return entries.length;
}
function sameOrigin(url, origin) {
  try { return new URL(url).origin === origin; } catch { return false; }
}
function externalURL(url) {
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password; } catch { return false; }
}
function collaborationURL(value, studioOrigin) {
  try {
    const url = new URL(value);
    const octets = url.hostname.split('.').map(Number);
    const [a, b] = octets;
    const ipv4 = octets.length === 4 && octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255)
      && octets.join('.') === url.hostname;
    const allowed = ipv4 && (url.hostname === '127.0.0.1' || a === 10 || a === 192 && b === 168 ||
      a === 172 && b >= 16 && b <= 31);
    if (!allowed || url.protocol !== 'http:' || !url.port || url.origin === studioOrigin || url.pathname !== '/collaboration' ||
        url.username || url.password || url.search || (url.hash && !/^#(?:host|invite)=[A-Za-z0-9_-]{32}$/.test(url.hash))) return null;
    return url;
  } catch { return null; }
}
module.exports = { sourcePath, safePath, win83OnlyMismatch, digest, syncPayload, sameOrigin, externalURL, collaborationURL };
