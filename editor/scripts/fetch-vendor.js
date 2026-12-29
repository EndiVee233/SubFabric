/**
 * 下载本地渲染依赖 (首次克隆后运行一次):
 *   node editor/scripts/fetch-vendor.js
 *
 * 拉取内容:
 *   - libass-wasm (subtitles-octopus): js / worker.js / worker.wasm
 *   - Noto Sans CJK SC 字体: 供 libass 渲染中文
 * 这些文件体积较大(约 19MB)未入库, 因此需要在本地生成。
 *
 * 下载完还会给 worker 打一个**必须的补丁**(setTrack 后强制重绘),
 * 否则删除/修改字幕后视频区会停留在旧画面 —— 详见下面 patchWorkerSetTrack()。
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const netProxy = require('../net-proxy.js');

const VENDOR = path.resolve(__dirname, '..', 'vendor');
const FONTS = path.join(VENDOR, 'fonts');
const FONT_PATH = 'gh/notofonts/noto-cjk@main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf';
const JSDELIVR_HOSTS = ['https://cdn.jsdelivr.net', 'https://fastly.jsdelivr.net', 'https://gcore.jsdelivr.net'];
const npmUrls = file => JSDELIVR_HOSTS.map(h => `${h}/npm/libass-wasm@4.1.0/dist/js/${file}`);
const fontUrls = [
  ...JSDELIVR_HOSTS.map(h => `${h}/${FONT_PATH}`),
  'https://gh-proxy.com/https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf',
  'https://gh.con.sh/https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf',
];

const FILES = [
  {
    urls: npmUrls('subtitles-octopus.js'),
    dest: path.join(VENDOR, 'subtitles-octopus.js'),
    min: 50000,
    sha256: '34529687bafd19622763e0cc57749c51d64d47dd898ad898f48ce502cb89f25b',
  },
  {
    urls: npmUrls('subtitles-octopus-worker.js'),
    dest: path.join(VENDOR, 'subtitles-octopus-worker.js'),
    min: 300000,
    sha256: 'f95f2186c6ea37701cd2badb65568d3e501404deaab7e8460722435cd37f8d56',
    patchedSha256: '031d0341813030703cc4c5afd35ad7e0e6090e7a82bbec68f159fcf565cdc51c',
  },
  {
    urls: npmUrls('subtitles-octopus-worker.wasm'),
    dest: path.join(VENDOR, 'subtitles-octopus-worker.wasm'),
    min: 2000000,
    sha256: '62892886b4a75dbc6a92e12fcd794c7ddaf95f395e09d4a75612c572612f42a9',
  },
  {
    urls: fontUrls,
    dest: path.join(FONTS, 'NotoSansCJKsc-Regular.otf'),
    min: 10000000,
    sha256: '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b',
  },
];

function readConfiguredProxy() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'asr', 'settings.json'), 'utf8'));
    return String((raw && raw.fetch && raw.fetch.proxy) || '').trim();
  } catch { return ''; }
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(p) {
  try { return sha256Buf(fs.readFileSync(p)); } catch { return ''; }
}

function atomicWrite(dest, content, encoding) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    if (encoding) fs.writeFileSync(tmp, content, encoding);
    else fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function sizeOf(p) {
  try { return fs.statSync(p).size; } catch { return -1; }
}

/* ── worker 补丁: setTrack 之后强制重绘 ────────────────────────────────────
 * 上游 worker 里 setTrack() 重建完 libass 轨后调用 self.getRenderMethod()()，
 * **不带 force 参数**；而渲染函数只在
 *     renderResult.changed != 0 || force
 * 时才把这一帧 postMessage 回主线程。
 *
 * 问题出在 createTrack：它重建 libass track，渲染器里"上一帧"的比较状态随之
 * 失效，libass 的 detect_change 于是返回 0（它只在存在上一帧时才置位）——
 * 新帧被静默丢弃，主线程 canvas 继续显示**重建之前**的画面。
 * 实测：5000 条事件的稿件里删掉一条正在显示的字幕，数据、轨道都已更新
 * （worker 里 createTrack 后事件数确实少了 1），但画面 20 多秒不动，
 * 再点一次刷新也没用；只有把整轨删空时才偶然正常（空轨走 libass 的提前
 * 返回分支，那个分支会置位）。
 *
 * 修法：让 setTrack 走强制渲染。force 是**数值标志位**、不是指针
 * （binding 里 renderBlend(tm, force) 把 force 直接按值传给 wasm），
 * 所以传 true 是安全的，不会写成野地址。
 * 幂等：已打过补丁就跳过。
 * ─────────────────────────────────────────────────────────────────────── */
const SET_TRACK_HEAD = 'self.setTrack=function(content){';
const SET_TRACK_TAIL = 'self.getRenderMethod()()};';
const SET_TRACK_PATCHED = 'self.getRenderMethod()(true)};';

function patchWorkerSetTrack() {
  const dest = path.join(VENDOR, 'subtitles-octopus-worker.js');
  let src;
  try {
    // latin1 = 字节级往返，保证不破坏文件里的非 ASCII 字节
    src = fs.readFileSync(dest, 'latin1');
  } catch (e) {
    console.error(`✗ 读不到 worker，无法打补丁: ${dest}`);
    return false;
  }
  if (src.includes(SET_TRACK_PATCHED)) {
    console.log('✓ worker 补丁已存在(setTrack 强制重绘)');
    return true;
  }
  const head = src.indexOf(SET_TRACK_HEAD);
  if (head === -1) {
    console.error('✗ worker 里找不到 setTrack —— 上游结构变了，请人工核对后再改本补丁');
    return false;
  }
  const tail = src.indexOf(SET_TRACK_TAIL, head);
  if (tail === -1 || tail - head > 4096) {
    console.error('✗ worker 的 setTrack 末尾结构与预期不符，补丁未打');
    return false;
  }
  const out = src.slice(0, tail) + SET_TRACK_PATCHED + src.slice(tail + SET_TRACK_TAIL.length);
  atomicWrite(dest, out, 'latin1');
  console.log('✓ 已给 worker 打补丁: setTrack 后强制重绘');
  console.log('  (否则删除/修改字幕后视频区可能一直停留在旧画面)');
  return true;
}

async function fetchBuffer(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('下载超时')), 120000);
  let streamObj = null;
  try {
    streamObj = await netProxy.openHttpStream(url, {
      explicitProxy: readConfiguredProxy(),
      headers: { 'User-Agent': 'SubFabric/1.0' },
      connectTimeoutMs: 25000,
      signal: ctl.signal,
      fallbackDirectOnProxyFail: true,
    });
    if (streamObj.status < 200 || streamObj.status >= 300) throw new Error(`HTTP ${streamObj.status}`);
    const chunks = [];
    for await (const c of streamObj.stream) chunks.push(c);
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
    if (streamObj) streamObj.destroy();
  }
}

async function download(f) {
  const existing = sizeOf(f.dest);
  if (existing >= f.min) {
    const existingSha = sha256File(f.dest);
    if (!f.sha256 || existingSha === f.sha256 || (f.patchedSha256 && existingSha === f.patchedSha256)) {
      console.log(`✓ 已存在且 SHA-256 校验通过, 跳过: ${path.relative(process.cwd(), f.dest)} (${(existing / 1048576).toFixed(1)}MB)`);
      return true;
    }
    console.log(`! 已存在但 SHA-256 不匹配, 重新下载: ${path.relative(process.cwd(), f.dest)}`);
  }
  process.stdout.write(`↓ 下载 ${path.basename(f.dest)} … `);
  let lastErr = '';
  for (const url of f.urls) {
    try {
      const buf = await fetchBuffer(url);
      if (buf.length < f.min) { lastErr = `体积异常: ${buf.length} 字节`; continue; }
      const digest = sha256Buf(buf);
      if (f.sha256 && digest !== f.sha256) {
        lastErr = `SHA-256 校验失败（实际 ${digest.slice(0, 12)}…）`;
        continue;
      }
      atomicWrite(f.dest, buf);
      console.log(`完成 (${(buf.length / 1048576).toFixed(1)}MB, SHA-256 ok)`);
      return true;
    } catch (e) { lastErr = String((e && e.message) || e); }
  }
  console.log(`失败 (${lastErr})`);
  return false;
}

(async () => {
  fs.mkdirSync(FONTS, { recursive: true });
  let ok = true;
  for (const f of FILES) ok = (await download(f)) && ok;
  if (!ok) {
    console.error('\n部分依赖下载失败, 可手动下载后放入对应目录:');
    for (const f of FILES) console.error(`  ${f.urls[0]}  →  ${f.dest}`);
    process.exit(1);
  }
  // 补丁必须在下载之后无条件执行(已存在的大文件会被跳过, 但补丁不能跟着跳)
  if (!patchWorkerSetTrack()) process.exit(1);
  console.log('\n全部就绪, 现在可以运行: node editor/server.js');
})().catch(e => {
  console.error('下载出错:', e && e.message || e);
  process.exit(1);
});
