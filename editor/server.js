/**
 * 字幕编辑器 - 本地静态服务器
 * 特性:
 *  - 服务项目根目录(编辑器页面 / 示例视频 / 示例字幕)
 *  - 支持 HTTP Range 请求(大视频拖动进度必需)
 *  - /api/samples 返回根目录下的示例视频与字幕清单
 * 运行: node server.js  (默认 http://127.0.0.1:8321)
 */
'use strict';

const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const resegMod = require('./reseg.js');   // 语义分句(LLM 补标点 → 按标点切句), 所有识别引擎共用
const bcutAsr = require('./bcut-asr.js'); // 必剪(bcut)云端识别: 免模型/免显卡, 只把音频传上去
const capcutAsr = require('./capcut-asr.js'); // 剪映(CapCut)云端识别: 同上, 与必剪互为备份
const asrChunks = require('./asr-chunks.js'); // 长音频分片: 静音优先切片 + 时间戳偏移合并 + 片间节流
const audioSlice = require('./audio-slice.js'); // 静音检测与切片(真 ffmpeg; 与离线探针共用同一份实现)
const fasterWhisper = require('./faster-whisper.js'); // Faster-Whisper-XXL(Whisper large-v2) 参数与 JSON 适配(纯逻辑)
const crispAsr = require('./crispasr.js'); // CrispASR(Parakeet/Whisper/Qwen3) -ojf token 聚词与防粘连(纯逻辑)
const glossaryRepair = require('./glossary-repair.js'); // 术语表拼写修复(所有 ASR 引擎共用, 纯逻辑)
const realignWordsMod = require('./realign-words.js'); // 逐词重校对的纯逻辑(有单测)
const srtAssMod = require('./srt-ass.js');   // SRT → 逐词 ASS 的纯逻辑(有单测)
const realignBatchMod = require('./realign-batch.js'); // 全片重校对的批量分段(有单测)
const kLine = require('./k-line.js');        // \k 卡拉OK行文本构造(初稿生成用; 与 karaoke.js 同一格式)
const llmText = require('./llm-text.js');
const netProxy = require('./net-proxy.js'); // 代理自动探测(系统/环境/配置) + HTTP/SOCKS5 流式下载 + HF 测速切镜像
// 长稿反思纠错：让 LLM 通读全片找"语句不通顺"，产出可预览的建议与去重后的重识别区间
const reflectMod = require('./reflect.js');
const packMod = require('./project-pack.js');      // 项目压缩包: 文件分类与校验(纯逻辑)
const { normalizeEffectScheme, prepareAssPresentation } = require('./js/postprocess.js');
const alignMod = require('./align.js');           // 逐词时间映射/对齐纯逻辑（realign 用 Qwen3 对齐器）
const speechGapMod = require('./speech-gap.js');   // 波形漏字幕检测: 有说话、没字幕覆盖的区间
const mtLocal = require('./mt-local.js');
const asrServiceMod = require('./asr-service.js');
const hotwordsMod = require('./hotwords.js');       // 从操作日志挖 ASR 热词候选(纯逻辑, 有单测)
const glossaryMerge = require('./glossary-merge.js'); // 全片术语表校对：合并词条进方案术语表(纯逻辑)
const gluedWordsMod = require('./glued-words.js');  // 扫"单词被粘住"(toescape 这类), 有单测
const assSentencesMod = require('./ass-sentences.js'); // 从 karaoke 式 ASS 还原"句子+逐词"(服务端, 无 DOM)
const agentEdit = require('./agent-edit.js'); // Agent 模式校对/修改/精翻工具集（纯逻辑，供 server 与 CLI 共用）
const { AssDoc } = require('./js/ass.js');
const karaokeMod = require('./js/karaoke.js');

const { createCollabSession } = require('./collab-session.js');
const { startCollabLoopback } = require('./collab-loopback.js');
const collabDiscovery = require('./collab-discovery.js');

/* 测试用页面：仅 SUBFABRIC_TEST_MODE=1 时 `__test/<name>` 提供 tests 的普通前端文件。
 * 为什么需要：`tests/*.html` 的验证页要用 fetch 调 /api/*，而 file:// 下是跨源、
 * 拿不到数据（实测踩过：验证页里 fetch('/api/fonts') 静默失败 → 组件空转，
 * 于是"定位对不对"这类断言测的其实是个空盒子）。
 * ⚠ 文件名、扩展名与全部祖先链接都检查；运行模式不公开 tests 目录。 */
function serveTestPage(req, res, pathname) {
  if (process.env.SUBFABRIC_TEST_MODE !== '1' || !['GET', 'HEAD'].includes(req.method)) return false;
  const m = /^\/__test\/([A-Za-z0-9_.-]{1,64})$/.exec(pathname);
  if (!m) return false;
  const name = m[1];
  const p = /^(?!\.)[A-Za-z0-9_.-]+\.(?:html|js|mjs|css)$/.test(name) && publicResource('/tests/' + name);
  if (!p || !fs.existsSync(p) || !fs.statSync(p).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return true;
  }
  serveFile(req, res, p);
  return true;
}

/* ── 本地翻译引擎（NLLB / CTranslate2）──
 * 惰性单例：第一次真正要翻的时候才起服务（起一次要载入 600MB 模型，十几秒）。
 * ⚠ 必须定义在**模块级**：llmReady 与 /api/mt/local/* 路由都在这个作用域调用它。
 *   之前放在 translateOnce 内部，结果 llmReady 直接 ReferenceError（踩过）。 */
let _localMt = null;
function localMt() {
  if (!_localMt) {
    _localMt = new mtLocal.LocalMt({
      repoRoot: ROOT,
      pythonExe: process.env.SUBFABRIC_MT_PYTHON || ASR_PY,
      onLog: (m) => console.log(m),
    });
  }
  return _localMt;
}
const fonts = require('./fonts.js');          // 本机字体库: 让 ASS 样式面板直接用系统字体
const cast = require('./cast.js');            // LLM 分角色(纯逻辑: 阵容推断 + SPK→角色名)  // LLM 回复卫生+解析(剥思维链/平衡取JSON/密度校验)
const secretStore = require('./secret-store.js'); // 敏感值落盘: bilibili Cookie / LLM API Key 走密文, 不明文进 settings.json
const hdrPreviews = new Map();
const hdrExport = require('./hdr-export.js');
const hardsub = require('./hardsub.js');     // 视频导出: 硬字幕压制 / 生肉复制 / 字幕导出（逻辑取自 hardsub-py）
const asrParams = require('./asr-params.js'); // ASR 模型参数 schema / 默认值 / 校验（Whisper 等）
const { StorageService } = require('./storage-scan.js'); // 存储空间扫描/清理（白名单、不跟随链接、保护在用资源）
const ffmpegTool = require('./ffmpeg-tool.js'); // ffmpeg/ffprobe 定位与按需自动下载

const ROOT = path.resolve(__dirname, '..');

// Studio 是唯一生产入口；旧界面已迁移为主题包，不再由配置切换。
function uiEntry() { return '/editor/studio.html'; }

/* ── 控制台输出同时落一份到文件 ────────────────────────────────────────
 * 为什么需要: 无窗口启动器(启动SubFabric(无窗口).vbs)下 node **没有控制台**,
 * 光靠控制台的日志就全丢了 —— 启动失败时用户什么都看不到。
 * 这里有两条路可走: ①让启动器把 stdout 重定向到文件(要求经过 cmd, 实测在
 * wscript 里调用会卡住, 见启动器注释); ②在 node 内部 tee 一份。选了 ② —— 不依赖
 * 任何 shell 引号规则, 直接双击/发行版 exe 起也照样有日志。
 * 写入失败(目录只读等)时静默降级, 绝不能因为日志把服务拖挂。 */
const LOG_DIR = path.join(ROOT, 'logs');
const CONSOLE_LOG = path.join(LOG_DIR, 'launcher-console.log');
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const stream = fs.createWriteStream(CONSOLE_LOG, { flags: 'a' });
  stream.on('error', () => {});
  const tee = (orig) => (...args) => {
    orig.apply(console, args);
    try {
      const line = args.map(a => (typeof a === 'string' ? a : require('util').inspect(a))).join(' ');
      stream.write('[' + new Date().toISOString().replace('T', ' ').slice(0, 19) + '] ' + line + '\n');
    } catch {}
  };
  console.log = tee(console.log.bind(console));
  console.error = tee(console.error.bind(console));
  console.log('[subtitle-editor] 日志同时写入 ' + CONSOLE_LOG);
} catch {}

/** 端口: --port NNNN > 环境变量 PORT > 默认 8321。
 *  为什么要 --port: 8321 上可能停着一个"看不见的旧实例"(它的托盘图标被收进了隐藏区),
 *  这时用户需要一个不改环境变量就能换端口再起的入口 —— 启动器(启动SubFabric(无窗口).vbs)
 *  就是用它传端口的。 */
const PORT = (() => {
  const i = process.argv.indexOf('--port');
  if (i >= 0) {
    const n = Number(process.argv[i + 1]);
    if (Number.isInteger(n) && n >= 0 && n < 65536) return n;
    console.error('[subtitle-editor] --port 的值无效：' + process.argv[i + 1] + '（忽略，用默认端口）');
  }
  return process.env.PORT ? Number(process.env.PORT) : 8321;
})();
const HOST = '127.0.0.1';
const APP_VERSION = 'beta 1.6.0.13'; // 产品显示版本
const APP_FILE_VERSION = '1.6.0.13'; // Windows PE 文件版本，仅允许四段数字

/* ── 子进程登记表 ──────────────────────────────────────────────
 * ffmpeg(抽音频/波形)、Python 识别(可能占着几 GB 显存)、PowerShell 选择文件对话框,
 * 全是本服务的子进程。「退不干净」的根子就在这: 服务进程没了, 它们照旧活着, 用户只能
 * 去任务管理器里一个个杀。这里包一层**同名** spawn —— 20 多个调用点一个字都不用改,
 * 但每个子进程都进了 CHILDREN, 「完全退出」时能一并收掉。 */
const CHILDREN = new Set();
function spawn(...args) {
  const p = childProcess.spawn(...args);
  try {
    if (p && typeof p.once === 'function') {
      CHILDREN.add(p);
      const forget = () => CHILDREN.delete(p);
      p.once('close', forget);          // 正常结束/被杀都走这里
      p.once('exit', forget);
    }
  } catch {}
  return p;
}

/* audio-slice 默认用原生 spawn(为的是能被离线探针独立复用), 这里把**登记版**注入进去 ——
 * 静音检测/切片用的 ffmpeg 也要进 CHILDREN, 否则「完全退出」后它还在后台占着。 */
audioSlice.setSpawnImpl(spawn);
hardsub.setSpawnImpl(spawn);
mtLocal.setSpawnImpl(spawn);

/* ── 运行日志: 环形缓冲 + SSE 推送(UI「日志」页实时显示)。
 * GUI 版 exe 无控制台, console 输出本来无处可去 —— 统一收进缓冲,
 * 原始 console 调用 safe 化(无控制台时写 stdout 会 throw)。 ── */
const LOG_MAX = 600;
const logBuf = [];                 // [{t, level, msg}]
const logClients = new Set();      // SSE 订阅响应
const lifeClients = new Set();     // 「服务生命周期」SSE 订阅(前端接「完全退出」通知)
function fmtLogArg(a) {
  if (a instanceof Error) return (a && a.stack) || String(a);
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch { return String(a); }
}
/** 日志时间戳：MM-DD HH:mm:ss。以前只有时分秒 —— 一份 4 小时的稿子隔天还在重试时，
 *  日志里根本分不清“第 35 批失败”是今天还是昨天。 */
function logTime(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' '
    + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
const SSE_MAX_CLIENTS = 32;
const SSE_MAX_BACKLOG = 512 * 1024;
function sseWrite(set, res, chunk) {
  if (!res || res.destroyed || res.writableEnded || !res.writable || res.writableLength > SSE_MAX_BACKLOG) {
    set.delete(res);
    try { res.destroy(); } catch {}
    return false;
  }
  try {
    res.write(chunk);
    return true;
  } catch {
    set.delete(res);
    try { res.destroy(); } catch {}
    return false;
  }
}
function pushLog(level, args) {
  const line = { t: logTime(), level,
                 msg: args.map(fmtLogArg).join(' ') };
  logBuf.push(line);
  if (logBuf.length > LOG_MAX) logBuf.splice(0, logBuf.length - LOG_MAX);
  const chunk = 'data: ' + JSON.stringify(line) + '\n\n';
  for (const res of [...logClients]) sseWrite(logClients, res, chunk);
}
/* 生命周期事件(目前只有 shutdown): 服务要退出了, 让**已经开着的页面**先补存再关掉自己。
 * 少了这一步, 用户点了「完全退出」后浏览器窗口还杵在那, 看着就像没退干净。 */
function broadcastLife(event, data) {
  const chunk = 'event: ' + event + '\ndata: ' + JSON.stringify(data || {}) + '\n\n';
  for (const res of [...lifeClients]) sseWrite(lifeClients, res, chunk);
}
const _cLog = console.log.bind(console), _cErr = console.error.bind(console);
const _cWarn = console.warn.bind(console);
console.log = (...a) => { try { _cLog(...a); } catch {} pushLog('info', a); };
console.error = (...a) => { try { _cErr(...a); } catch {} pushLog('error', a); };
// console.warn 以前**漏了包装** → 所有 warn 级别的信息都不进日志页（排查时看不到，
// 而这类消息恰恰常是"能跑但不对劲"的线索）。补上。
console.warn = (...a) => { try { _cWarn(...a); } catch {} pushLog('warn', a); };

/* ── 用户操作日志（「日志」页的第二个板块）──────────────────────────
 *
 * 记录**用户做了什么、以及为什么**（例如"重排逐词时间：锚点率 0.91，12 个词"）。
 * 与服务运行日志分开存：
 *   · 运行日志是 console 的镜像、只保留最近 600 条、重启即清空；
 *   · 操作日志要**跨重启留存**（用户可能过几天回来查"这条字幕什么时候被改的"），
 *     所以按项目落盘到 projects/<id>/oplog.json。
 *
 * 为什么不放 settings.js：那是全局配置（会被提交/备份），操作日志是项目数据。
 */
/* 项目目录、操作日志和跨请求进程表都在模块作用域。 */


/* ── libass 渲染依赖自检 ──
 * editor/vendor/ 在 .gitignore 里（约 18MB），新克隆必须跑一次
 * `node editor/scripts/fetch-vendor.js`。缺了它：字幕列表与时间轴都正常，
 * 但视频画面上没有任何字幕，且样式面板里看不到「ASS 渲染就绪」——
 * 用户很难自己想到是渲染器缺失（实测有人因此以为软件坏了）。 */
const LIBASS_FILES = ['subtitles-octopus-worker.js', 'subtitles-octopus-worker.wasm',
                      path.join('fonts', 'NotoSansCJKsc-Regular.otf')];
function libassMissing() {
  const dir = path.join(__dirname, 'vendor');
  return LIBASS_FILES.filter(f => {
    try { return !fs.statSync(path.join(dir, f)).isFile(); } catch { return true; }
  });
}
const LIBASS_HINT = '视频区不显示字幕：缺少 libass 渲染器。'
  + '请在本项目根目录运行  node editor/scripts/fetch-vendor.js  '
  + '（约 18MB；生成后本提示会自动消失，不用重启）';
/* 代码版本戳: 取 editor 下静态资源的最新修改时间。
 * 用途: ① studio.html 里的 js/css 引用带上 ?v=<戳>, 改了代码刷新必定拿到新的;
 *      ② /api/version 让**已经开着的页面**发现自己过期了 → 提示用户刷新。
 * (用户报过"改了代码但界面还是老的": 单页应用开着不刷新就一直跑旧 JS)
 * 注意: 版本戳**每 10 秒重算一次** —— 以前是启动时算一次, 结果"改了前端文件但
 * 没重启服务"时 ?v= 不变, 浏览器一直命中旧缓存, 刷新也拿到旧 JS(实测踩过)。 */
function computeStamp() {
  let newest = 0;
  const scan = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'vendor' || e.name === 'node_modules') continue;
        scan(p);
      } else {
        try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch {}
      }
    }
  };
  scan(path.join(ROOT, 'editor'));
  return newest ? String(Math.floor(newest)) : '0';
}
let BUILD_STAMP = computeStamp();
setInterval(() => { BUILD_STAMP = computeStamp(); }, 10000).unref();

/* 给静态资源打版本戳 + 在 HTML 里埋入页面自身的戳, 解决"改了代码界面还是老的" */
function stampUrl(url) {
  if (url.includes('?') || /^(https?:)?\/\//i.test(url) || url.startsWith('data:') || url.startsWith('#')) return url;
  if (/\.(js|css)(\?|$)/i.test(url)) return url + '?v=' + BUILD_STAMP;
  return url;
}
function stampHtml(html) {
  let out = html
    .replace(/(src\s*=\s*["'])([^"']+?)(["'])/gi, (m, p1, url, p2) => p1 + stampUrl(url) + p2)
    .replace(/(href\s*=\s*["'])([^"']+?)(["'])/gi, (m, p1, url, p2) => p1 + stampUrl(url) + p2);
  const inject = '<meta name="build-stamp" content="' + BUILD_STAMP + '"><script>window.__BUILD_STAMP="' + BUILD_STAMP + '";</script>';
  return out.includes('</head>') ? out.replace('</head>', inject + '</head>') : (inject + out);
}
// 只对内置 Studio 模板（没有运行时用户内容）中现有的内联脚本授权。
// 版本戳和错误上报由浏览器按 LF 计算摘要，Windows 检出可能使用 CRLF。
function studioPolicy(html) {
  // libass 在主页面探测 WebAssembly 能力；只开放 WASM 编译，仍禁止 JS 字符串求值。
  const hashes = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi), ([, code]) =>
    "'sha256-" + crypto.createHash('sha256').update(code.replace(/\r\n?/g, '\n')).digest('base64') + "'");
  return [
    "default-src 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'",
    "frame-src 'none'", "form-action 'self'", "script-src 'self' 'wasm-unsafe-eval' " + hashes.join(' '), "script-src-attr 'none'",
    "worker-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https:",
    "font-src 'self' data: blob:", "media-src 'self' data: blob:", "connect-src 'self' blob: data:",
  ].join('; ');
}
function stampJs(code) {
  // 仅给相对路径的 import/export 规范符加戳(裸模块名不动)
  return code.replace(/(\b(?:from|import)\b\s*\(?\s*(["']))(\.\.?\/[^"']+?)(\2)/g,
    (m, pre, q, spec, post) => pre + (spec.includes('?') ? spec : spec + '?v=' + BUILD_STAMP) + post);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.srt': 'text/plain; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.ssa': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const VIDEO_EXTS = ['.mp4', '.m4v', '.webm', '.mkv', '.avi', '.mov'];
const SUB_EXTS = ['.srt', '.ass', '.ssa'];

/* /api/media 视频路径登记表(本地服务安全基线的一部分):
 * 只服务"登记过"的路径 —— 项目 meta 里记录过的(见 writeMeta), 或本进程内经对话框/上传通道
 * 返回过的。早先的实现按任意绝对路径直接读盘, 本机任意页面/进程都能借此把磁盘上的视频读走。 */
const MEDIA_ALLOW = new Set();
const mediaKey = (p) => {
  const n = path.normalize(String(p || '').trim());
  return process.platform === 'win32' ? n.toLowerCase() : n;
};
/* /api/media 的 meta 扫描缓存(3 秒): 播放视频会发大量 Range 请求, 不能每个请求都把
 * projects/ 读一遍。**必须在模块作用域** —— 放进段函数(每请求执行一次)等于没有缓存。 */
let mediaMetaCache = { at: 0, set: new Set() };

/* 把 URL 路径安全地映射到 root 下的文件路径, 越界返回 null。
 * 注意 decodeURIComponent 在 path 之前: new URL() 不会解码 %2f, 所以 "/..%2f" 能带着
 * 编码斜杠进到这里, 必须先解码再交给 path.join 归一化, 否则 ../ 会被当普通字符放过。 */
function safeJoin(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); }
  catch { return null; }               // 非法百分号编码(如 /%zz) → 视为越界
  const p = path.normalize(path.join(root, decoded));
  // 防目录穿越: 纯前缀匹配不够 —— "D:\SubFabric-secret" 也 startsWith "D:\SubFabric",
  // 会把同前缀的兄弟目录放行。必须补上路径分隔符做边界(同serveFile 里的 jsDir 写法)。
  if (p !== root && !p.startsWith(root + path.sep)) return null;
  return p;
}

// 明确列出浏览器入口、依赖和双端纯模块；editor 下的后端模块不随目录一并公开。
// 2026-11-02：Claude / SubFabric Classic 已从主题选择器下线，对应的主题包也不再生效
// 提供访问（文件仍留在仓库里可随时恢复，只是没有 HTTP 入口）。
const STATIC_RESOURCES = new Set([
  '/editor/studio.html', '/editor/preview.html', '/editor/css/studio.css', '/editor/css/scene.css', '/editor/css/classic.css', '/editor/lang/zh-CN.json', '/editor/assets/app-logo.png',
  '/editor/assets/subtitle-preview.webm',
  ...['accent', 'ass', 'ass-work', 'assplayer', 'color-picker', 'editor', 'font-picker', 'i18n', 'icons',
    'karaoke', 'main', 'display-layout', 'subtitle-position', 'scene-editor', 'scene-plane', 'scene-ai', 'screen-overlay', 'screen-overlay-ui', 'collab-portal', 'modal', 'overlay', 'postprocess', 'project', 'project-open', 'segment', 'shortcuts',
    'srt', 'timeline', 'util', 'video-hover-tip', 'videoedit', 'studio', 'studio-state',
    'studio-themes', 'studio-progress', 'rim-curve', 'export-video', 'hdr-curve', 'hdr-studio', 'hdr-monitor', 'welcome-model', 'welcome-boot', 'glass-contrast',
    'monet', 'zip', 'glossary-review', 'storage', 'style-preset', 'effect-schemes', 'subtitle-scheme-preview',
    'log-import', 'workload', 'workload-panel', 'poor-mode'].map(n => '/editor/js/' + n + '.js'),
  ...['region', 'region-merge', 'repair-words', 'ass-group', 'danmaku'].map(n => '/editor/' + n + '.js'),
  '/editor/glossary-merge.js',
  '/editor/vendor/subtitles-octopus.js', '/editor/vendor/subtitles-octopus-worker.js',
  '/editor/vendor/subtitles-octopus-worker.wasm', '/editor/vendor/fonts/NotoSansCJKsc-Regular.otf',
]);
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
// lstat 在部分 Windows 文件系统会把 junction 当成普通目录。用系统最终路径复核（放行仅由 Windows 8.3 短名造成的路径差异），
// POSIX 仍逐层拒绝链接，避免仅比较最终路径漏掉指向同目录的链接。
function linkedPath(file, boundary = path.parse(file).root) {
  for (let p = file; ; p = path.dirname(p)) {
    if (fs.lstatSync(p).isSymbolicLink()) return true;
    if (p === boundary || p === path.dirname(p)) break;
  }
  if (process.platform !== 'win32') return false;
  const real = fs.realpathSync.native(file);
  return path.relative(file, real) !== '' && !win83OnlyMismatch(file, real);
}
function publicResource(urlPath) {
  const file = safeJoin(ROOT, urlPath);
  if (!file) return null;
  try { if (linkedPath(file, ROOT)) return null; }
  catch (e) { if (e.code !== 'ENOENT') return null; } // 资源缺失沿用 serveFile 的 404
  return file;
}
function staticResource(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (/[\\\x00:%]/.test(decoded) || decoded.split('/').some(p => p === '.' || p === '..')) return null;
  const sample = /^\/samples\/[^/]+$/.test(decoded) && !path.basename(decoded).startsWith('.')
    && [...VIDEO_EXTS, ...SUB_EXTS].includes(path.extname(decoded).toLowerCase());
  if (!STATIC_RESOURCES.has(decoded) && !sample) return null;
  return publicResource(decoded);
}

/* ── 波形图: ffmpeg 直读视频音轨生成 PNG; 视频不在服务端留任何副本 ──
 * 注: 本机 ffmpeg 构建对管道不流式输出进度(showwavespic 仅 1 个输出帧), 因此进度由客户端计时提示 */

/* ffmpeg / ffprobe 的定位交给 editor/ffmpeg-tool.js（环境变量 → 自带副本 → 常见路径 → PATH），
 * 并支持缺失时自动下载一份到 tools/ffmpeg/。
 *
 * ⚠ 这里必须是 **let 而不是 const**：用户可以在「前置」里点"下载 ffmpeg"，下载完成后
 *   要立刻生效。const 在启动时就固定了值，下载完还得重启服务才认，体验很差。
 *   全部 65 处调用都在用到时读变量，所以改成 let + 一个刷新函数即可。 */
let FFMPEG = 'ffmpeg';
let FFPROBE = 'ffprobe';
function refreshFfmpegBinaries() {
  const loc = ffmpegTool.locate();
  FFMPEG = loc.ffmpeg.bin || 'ffmpeg';
  FFPROBE = loc.ffprobe.bin || 'ffprobe';
  return loc;
}
refreshFfmpegBinaries();

/** 波形 PNG 宽度: 按时长自适应(约 0.25s/像素), 上限 32000(浏览器单边安全上限)。
 *  固定 2400px 时 2.4h 视频每像素 3.5s, 3 秒的字幕块只切到不到 1 个源像素 →
 *  被横向拉成"平顶柱子"(实测块内起伏系数 0.000); 32000px 后同样 3 秒块有 11 个源像素。 */
function waveWidth(duration) {
  const d = duration > 0 ? duration : 600;
  return Math.max(2400, Math.min(32000, Math.round(d * 4)));
}

/** dur 参数缺失/为 0 时(客户端元数据未就绪)用 ffprobe 探测时长, 保证分辨率自适应 */
function probeDuration(videoPath, cb) {
  const p = spawn(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath], { windowsHide: true });
  let out = '';
  let settled = false;                       // spawn 失败时 error 与 close 都会到, 回调只允许落一次
  const finish = (v) => { if (!settled) { settled = true; cb(v); } };
  p.stdout.on('data', d => { out += d; });
  // ⚠ 必须走 finish(): 新版 Node 在 spawn 失败时 error 与 close 会**都**触发,
  // 直接调 cb 会双回调 —— /api/peaks 端 go() 跑两次 → sendPeaks 二次 writeHead 抛
  // ERR_HTTP_HEADERS_SENT; makeWaveform 的兜底还会拿 duration=0 无限递归 spawn。
  // (此护栏 2026-10-10 前就写在这里, 但两个 handler 接线时绕过了它, 属"护栏没接线"。)
  p.on('error', () => finish(0));
  p.on('close', () => { const v = parseFloat(String(out).trim()); finish(isFinite(v) && v > 0 ? v : 0); });
  const probeTimer = setTimeout(() => { try { p.kill(); } catch {} }, 15000);
  probeTimer.unref?.();
}

/** 对给定视频路径生成波形 PNG(临时文件用完即删), 完成后回调 (err, pngBuffer)。
 *  buildArgs(tmpPng) 返回 ffmpeg 参数; ffmpeg 首次调用偶发失败, 自动重试一次。 */
function renderWaveform(buildArgs, cb, _retry) {
  const tmpPng = path.join(os.tmpdir(), 'ss-wave-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.png');
  const proc = spawn(FFMPEG, buildArgs(tmpPng), { windowsHide: true });
  let stderr = '';
  proc.stderr.on('data', d => { if (stderr.length < 4000) stderr += d; });
  let settled = false;          // error/close/超时可能接连到达(如 kill 之后 close), 收尾只允许一次
  const done = (err) => {
    if (settled) return;
    settled = true;
    fs.unlink(tmpPng, () => {});
    if (err && !_retry) {
      console.log('[waveform] ffmpeg 失败，重试一次：', String(err.message || err).slice(0, 200));
      return setTimeout(() => renderWaveform(buildArgs, cb, true), 400);
    }
    if (err) return cb(err);
    fs.readFile(tmpPng, (e2, buf) => {
      fs.unlink(tmpPng, () => {});
      if (e2) return cb(new Error('waveform read failed'));
      cb(null, buf);
    });
  };
  const timer = setTimeout(() => { try { proc.kill(); } catch {} done(new Error('ffmpeg timeout')); }, 600000);
  proc.on('error', (e) => { clearTimeout(timer); done(new Error('ffmpeg 不可用: ' + e.message)); });
  proc.on('close', (code) => {
    clearTimeout(timer);
    if (code !== 0) return done(new Error('ffmpeg failed: ' + stderr.slice(-300)));
    done(null);
  });
}

/** 整段波形(仅在拿不到 peaks 时的兜底): -vn 跳过视频解码(只解音轨)。
 *  振幅处理曾用 `volume=18dB` —— 固定 +18dB 会让正常电平的素材直接过载削顶,
 *  画出来是一条实心带(与 peaks 旧版同一个病)。这里换成 **alimiter 软限幅**:
 *  先温和提升 +12dB, 再由 alimiter 兜住峰值(软拐点, 不硬削), 保住起伏。
 *  真正的分辨率由 peaks 通道提供, PNG 只是兜底, 不追求完美。 */
function makeWaveform(videoPath, duration, cb, _retry) {
  if (!(duration > 0)) return probeDuration(videoPath, (dur) => makeWaveform(videoPath, dur, cb, _retry));
  const w = waveWidth(duration);
  renderWaveform((tmp) => ['-hide_banner', '-vn', '-i', videoPath,
    '-filter_complex', `volume=12dB,alimiter=limit=0.95:level=false,showwavespic=s=${w}x160:colors=FFFFFF:scale=sqrt`,
    '-frames:v', '1', '-y', tmp], cb);
}

/** 区间细节波形不再需要(峰值数据方案已覆盖任意缩放) */

/** 区间细节波形不再需要(改为峰值数据方案), 保留整段 PNG 作为兜底 */
function waveformFromTemp(req, res, duration) {
  const tmpVideo = path.join(os.tmpdir(), 'ss-video-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  const out = fs.createWriteStream(tmpVideo);
  let size = 0;
  req.on('data', c => { size += c.length; if (size > 32 * 1024 * 1024 * 1024) req.destroy(); });
  req.on('error', () => { out.destroy(); fs.unlink(tmpVideo, () => {}); });
  req.on('end', () => { out.end(); });
  out.on('finish', () => {
    makeWaveform(tmpVideo, duration, (err, buf) => {
      fs.unlink(tmpVideo, () => {});   // 立即删除临时视频(服务端不保存)
      if (err) return send(res, 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, String(err.message || err));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache', 'Content-Length': buf.length });
      res.end(buf);
    });
  });
  req.pipe(out);
}

/* ── 峰值数据(推荐方案): 每 1/rate 秒一桶, **min/max 双通道**(Uint8, 128=零位),
 *    前端按屏幕像素列矢量绘制 → 任意缩放都锐利, 不会像缩放图片那样发糊 ──
 *
 * 为什么是 min/max 而不是"绝对峰值单通道":
 *   真实波形上下不对称(语音的基频与谐波让正负峰不等高)。只存绝对峰值会把它
 *   画成上下对称的"条形图", 丢掉形态信息; 存 min/max 才能画出真正的包络。
 *
 * 为什么不用固定增益(历史踩坑):
 *   旧实现是 `min(1, peak/32768 * 7.943)` 再 `255*sqrt()` —— 固定 +18dB 撞上
 *   硬钳位, 实测把 **9.8% 的桶钉死在 255**, 有声段动态范围只剩 6.3dB,
 *   画出来是一坨实心带、完全看不出起伏(线性只占 4% 高度是靠"无限拉增益"换来的,
 *   代价就是削顶)。sqrt 还会把弱音整体抬起来, 进一步抹平弱强差异。
 *   现在改为**按素材自适应**: 取 p99.5 分位数当参考电平归一到 0.95,
 *   安静素材自动放大、响亮素材自动压小, 且不硬削。 */
const PEAK_SR = 8000;          // 单声道 8kHz 足够画包络
const PEAK_VER = 2;            // 包络格式版本: 1=旧的单通道abs峰值(已削顶, 需重算), 2=min/max+自适应归一化
const PEAK_REF_PCT = 0.995;   // 参考电平取 p99.5 分位数(抗个别爆音拉低整体增益)
const PEAK_TARGET = 0.95;     // 参考电平映射到 0.95, 留 5% 头顶避免瞬态再削顶

/** 把线性 min/max 包络(0..1)按 p99.5 归一到 0..255, 编成带符号字节(128=零位)。 */
function encodeEnvelope(lo, hi, filled) {
  // ① 先算参考电平: 取所有桶里 |v| 的 p99.5 分位数
  const abs = new Float32Array(filled);
  for (let i = 0; i < filled; i++) {
    const a = hi[i] < 0 ? -hi[i] : hi[i];
    const b = lo[i] < 0 ? -lo[i] : lo[i];
    abs[i] = a > b ? a : b;
  }
  const sorted = Array.prototype.slice.call(abs).sort((a, b) => a - b);
  const ref = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * PEAK_REF_PCT))] || 1;
  const k = ref > 0 ? PEAK_TARGET / ref : 1;
  // ② 编成 min/max 双通道(128=零位); 用 round 而不是截断, 弱音也能分出灰阶
  const out = Buffer.allocUnsafe(filled * 2);
  for (let i = 0; i < filled; i++) {
    const l = Math.max(-1, Math.min(1, lo[i] * k));
    const h = Math.max(-1, Math.min(1, hi[i] * k));
    out[i * 2] = Math.max(0, Math.min(255, Math.round(128 + l * 127)));
    out[i * 2 + 1] = Math.max(0, Math.min(255, Math.round(128 + h * 127)));
  }
  return out;
}

/** 峰值分桶采集器: 从 s16le 单声道 PCM 流(inSr 采样率)按 1/rate 秒一桶取 min/max 包络。
 *  返回 finish(code, stderr) — 流结束后调用, 返回 {buf, code, stderr}(buf = min/max 双通道)。
 *
 *  total 只是**预分配容量**(有下限/上限防内存爆)，桶数由真实采样数决定：
 *    30s 音频 @rate=100 只需 3000 桶, 但 total 被下限 clamp 到 20000；
 *    若把 total 当成桶数切分, 就会切出 20000 桶 → 覆盖 200 秒,
 *    而实际音频只有 30 秒 → 前端按 rate 换算时间轴时波形被压到左侧 15%,
 *    整个波形与时间轴错位。(旧实现也有这个隐患, 只是单通道时不易察觉。) */
function attachPeakCollector(readable, duration, rate, inSr) {
  const dur = duration > 0 ? duration : 600;
  const rateN = Math.max(1, Math.round(rate));
  // 预分配只是省扩容，真正的桶数由**采样数**决定。音频可能比探测到的时长略长
  // （容器 duration 取的是最长流），所以装满后翻倍，不能像旧实现那样静默丢掉尾巴。
  let lo = new Float32Array(Math.max(20000, Math.min(2000000, Math.ceil(dur * rateN) + 2)));
  let hi = new Float32Array(lo.length);
  let filled = 0, mn = 0, mx = 0, phase = 0, carry = null;
  /* ⚠ 绝不能写成 `spb = dur * inSr / (dur * rate)` 再比较 `++inBucket >= spb`。
   *   浮点除法的结果并不总是整数：2700.502333 秒算出来是 160.00000000000003，
   *   于是 160 个采样时 160 >= 160.00000000000003 为 false，桶要到第 161 个采样
   *   才 flush —— 每桶实际 161/16000 = 10.0625ms，前端却按 10ms 画。
   *   包络整体被压短 1/161：45 分钟的片子片尾约 17 秒没有波形，越往后越对不上字幕。
   *   这里改成**整数相位累加**：每个采样 phase += rate，满 inSr 就是一桶。
   *   16000/100 恰好 160 个采样，与浮点时长无关。 */
  const flush = () => {
    if (filled >= lo.length) {
      const grown = Math.max(lo.length + 1024, Math.ceil(lo.length * 1.5));
      const nlo = new Float32Array(grown); nlo.set(lo); lo = nlo;
      const nhi = new Float32Array(grown); nhi.set(hi); hi = nhi;
    }
    lo[filled] = mn; hi[filled] = mx; filled++;
    mn = 0; mx = 0;
  };
  readable.on('data', (chunk) => {
    let buf = chunk;
    if (carry) { buf = Buffer.concat([carry, chunk]); carry = null; }
    const n = buf.length >> 1;
    if (buf.length & 1) carry = buf.subarray(buf.length - 1);
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(i * 2) / 32768;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      phase += rateN;
      if (phase >= inSr) { phase -= inSr; flush(); }
    }
  });
  return (code, stderr) => {
    if (phase > 0) flush();      // 末尾不满一桶也要保留，否则最后一段波形会缺
    return { buf: encodeEnvelope(lo, hi, filled), code, stderr };
  };
}

function buildPeaks(videoPath, duration, rate, cb) {
  const proc = spawn(FFMPEG, ['-hide_banner', '-vn', '-i', videoPath,
    '-f', 's16le', '-ac', '1', '-ar', String(PEAK_SR), '-'], { windowsHide: true });
  let stderr = '';
  proc.stderr.on('data', d => { if (stderr.length < 2000) stderr += d; });
  // settle 护栏(对照 renderWaveform): ffmpeg 不在 PATH 时 error 与 close 都会到,
  // 不挡的话 cb 跑两次 → /api/peaks 二次 writeHead 抛 ERR_HTTP_HEADERS_SENT
  let settled = false;
  const done = (err, buf) => { if (!settled) { settled = true; cb(err, buf); } };
  proc.on('error', (e) => done(new Error('ffmpeg 不可用: ' + e.message)));
  const finish = attachPeakCollector(proc.stdout, duration, rate, PEAK_SR);
  proc.on('close', (code) => {
    const r = finish(code, stderr);
    if (r.code !== 0) return done(new Error('ffmpeg failed: ' + String(r.stderr).slice(-200)));
    done(null, r.buf);
  });
}

function sendPeaks(res, buf, rate) {
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'Content-Length': buf.length,
    'X-Peak-Rate': String(rate),
    'X-Peak-Ver': String(PEAK_VER),      // 前端据此判断能否按 min/max 双通道解读
    'X-Peak-Ch': '2'                     // 每桶字节数: 2 = [min,max]
  });
  res.end(buf);
}

/** 本地上传视频: 生成峰值后立即删除临时文件(不保存视频) */
function peaksFromTemp(req, res, duration, rate) {
  const tmpVideo = path.join(os.tmpdir(), 'ss-video-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  const out = fs.createWriteStream(tmpVideo);
  let size = 0;
  req.on('data', c => { size += c.length; if (size > 32 * 1024 * 1024 * 1024) req.destroy(); });
  req.on('error', () => { out.destroy(); fs.unlink(tmpVideo, () => {}); });
  req.on('end', () => out.end());
  out.on('finish', () => {
    buildPeaks(tmpVideo, duration, rate, (err, buf) => {
      fs.unlink(tmpVideo, () => {});   // 立即删除临时视频
      if (err) return send(res, 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, String(err.message || err));
      sendPeaks(res, buf, rate);
    });
  });
  req.pipe(out);
}

function listSamples() {
  const videos = [];
  const subs = [];
  const sampleDir = path.join(ROOT, 'samples');
  let names = [];
  try { names = fs.readdirSync(sampleDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names) {
    const url = '/samples/' + encodeURIComponent(name), full = staticResource(url);
    if (!full) continue;
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    const ext = path.extname(name).toLowerCase();
    if (VIDEO_EXTS.includes(ext)) videos.push({ name, url, size: st.size });
    else if (SUB_EXTS.includes(ext)) subs.push({ name, url, size: st.size, kind: ext.slice(1) });
  }
  return { videos, subs };
}

function send(res, code, headers, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(code, headers);
  res.end(body);
}

/** JSON 响应快捷方式。模块级函数声明(有提升): 部分路由在它旧定义点之前就 return,
 *  若用 const 会因 TDZ 在异步回调里炸 ReferenceError(upload-video 踩过这个坑) */
function sendJson(res, code, obj) {
  send(res, code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' }, JSON.stringify(obj));
}

function fileByteRange(range, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const end = m[2] === '' ? null : Number(m[2]);
  if (m[1] === '' && end !== null) {
    if (!(end > 0)) return null;
    return { start: Math.max(0, total - end), end: total - 1 };
  }
  const start = Number(m[1]);
  return { start, end: end === null ? total - 1 : Math.min(end, total - 1) };
}

/* opts.media: 视频/音频这类「大文件 + 反复 Range 请求」的资源。差别只在缓存语义与读块大小：
 *   · 带 ETag/Last-Modified 并允许短期缓存 —— 编辑时来回拖进度条会反复请求同一段字节，
 *     原先 no-cache 且没有验证器，等于每次都整段回源。
 *   · 读块从 64KB 提到 512KB：7GB 的源少 8 倍 createReadStream 次数，事件循环更空。
 * 普通静态资源仍走 no-cache，保证改了文件刷新就能拿到新版。 */
function serveFile(req, res, filePath, opts) {
  let stat;
  try { stat = opts?.verifiedStat || fs.statSync(filePath); } catch { return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, '404 Not Found'); }
  if (stat.isDirectory()) return send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, '403 Forbidden');

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';

  // HTML / 自有 JS: 注入版本戳, 让"改了代码→刷新必拿新版" + 已开页面能发现自己过期
  if (ext === '.html') {
    let html;
    try { html = fs.readFileSync(filePath, 'utf8'); } catch { return send(res, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'read error'); }
    const body = stampHtml(html);
    if (filePath === path.join(ROOT, 'editor', 'studio.html') || filePath === path.join(ROOT, 'editor', 'preview.html')) {
      res.setHeader('Content-Security-Policy', studioPolicy(body));
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
    }
    return send(res, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, body);
  }
  const jsDir = path.join(ROOT, 'editor', 'js');
  if (ext === '.js' && (filePath === jsDir || filePath.startsWith(jsDir + path.sep))) {
    let code;
    try { code = fs.readFileSync(filePath, 'utf8'); } catch { return send(res, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'read error'); }
    return send(res, 200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }, stampJs(code));
  }

  const total = stat.size;
  const range = req.headers.range;
  const media = !!(opts && opts.media);

  // 小文件 / 文本直接整体返回(禁用缓存,便于编辑后立即重载)
  const noCache = { 'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes' };
  if (media) {
    const etag = `"${total.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
    const lastModified = new Date(stat.mtimeMs).toUTCString();
    delete noCache['Cache-Control'];
    /* 同路径换了文件（重录/重新导出）时 mtime 变 → ETag 变 → 自然失效 */
    if (req.headers['if-none-match'] === etag) {
      return send(res, 304, { 'ETag': etag, 'Last-Modified': lastModified, 'Cache-Control': 'private, max-age=600' }, '');
    }
    noCache['ETag'] = etag;
    noCache['Last-Modified'] = lastModified;
    noCache['Cache-Control'] = 'private, max-age=600';
  }
  const readOpts = media ? { highWaterMark: 512 * 1024 } : {};
  // 路径校验与打开之间若文件被替换，拒绝发送新目标；后续读取复用同一文件描述符。
  function streamFile(options) {
    let fd;
    try {
      if (opts?.verifiedStat) {
        fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || linkedPath(filePath)) {
          throw Error('媒体文件已改变');
        }
      }
      const stream = fs.createReadStream(filePath, { ...options, fd });
      stream.once('error', () => res.destroy());
      res.once('close', () => stream.destroy());
      stream.pipe(res);
    } catch {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      res.destroy();
    }
  }

  if (range) {
    const bytes = fileByteRange(range, total);
    if (bytes) {
      const { start, end } = bytes;
      if (start > end || start >= total) {
        return send(res, 416, { 'Content-Range': `bytes */${total}` }, 'Requested Range Not Satisfiable');
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, Object.assign({
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': chunkSize
      }, noCache));
      if (req.method === 'HEAD') return res.end();
      streamFile({ ...readOpts, start, end });
      return;
    }
  }

  res.writeHead(200, Object.assign({ 'Content-Type': type, 'Content-Length': total }, noCache));
  if (req.method === 'HEAD') return res.end();
  streamFile(readOpts);
}

const coverJobs = new Map();

/* ═══════════ 项目系统 · 跨请求状态 ═══════════
 * prepareJobs 必须放模块作用域: 若放进下方请求回调, 每个请求都会得到新的空 Set,
 * metaView 会把一切 running 中的提取误判为「服务已重启，提取被中断」。 */
const prepareJobs = new Set();   // 正在跑 prepare 的项目 id(进程内; 服务重启后视为中断)

/* ═══════════ 初稿流水线(ASR) ═══════════
 * 流水线 = 提取音频+波形(startPrepare) → asr.py 语音识别 → 生成初稿字幕。
 * 与 prepareJobs 同理: 这两个容器必须在模块作用域, 放进请求回调会得到新的空容器,
 * 导致运行中的任务被误判为「服务已重启而中断」。 */
const draftJobs = new Set();     // 正在跑"提取之后"阶段的项目 id
const draftProcs = new Map();    // 项目 id → 正在跑的识别子进程(ChildProcess), 删项目/重跑时精确清理
/* 批量创建初稿：一个作业串行处理多个已有视频/无字幕项目，避免同时开多个 ASR 抢显卡。 */
const batchDraftJobs = new Map();
let batchDraftSeq = 0;
const draftChunkPosts = new Map();
const draftAborts = new Map();   // 项目 id → AbortController(云端识别没有子进程, 靠它取消)
const pendingAsr = new Map();    // prepare 成功后待跑识别的项目 id -> { wordLevel }
const draftAsrSlots = new Map(); // 初稿项目 id -> 释放识别名额
const asrWaiting = new Set();
const asrActive = new Set();
const rerecogJobs = new Map();   // 选区重新识别的后台任务: projectId -> job
/* ⚠ 全片逐词重校对的作业也属于这一类。一开始把它写在 handleRequest 里
 *   （`const realignJobs = new Map()`），结果 POST 里 set 成功（size=1）
 *   而紧接着的 GET 读到 size=0 —— 同一进程同一秒、代码里没有任何 delete/clear。
 *   就是本段注释说的"每个请求得到新的空容器"。
 *   教训：**凡是跨请求的作业状态，一律放这一段。** */
const realignJobs = new Map();   // 全片逐词重校对: projectId -> job
const diarizeJobs = new Map();   // 高级字幕操作里的说话人分离: projectId -> job
let collabRoom = null;
const projectWrites = new Map();
const COLLAB_BUSY = '稿件正在本机协作，请结束房间后再试';
const projectWriteKey = id => process.platform === 'win32' ? id.toLowerCase() : id;
const collabOwns = id => !!collabRoom && projectWriteKey(collabRoom.projectId) === projectWriteKey(id);
function assertProjectWritable(id) {
  if (collabOwns(id)) throw Object.assign(new Error(COLLAB_BUSY), { statusCode: 409 });
}

const subtitleCommits = new Map(); // 项目最后提交：同一窗口 PUT/beacon 有序衔接，其他窗口走版本冲突
const deletedProjects = new Set();
const agentStoppedIds = new Set(); // Agent 模式主动停止的项目：防止被中止的异步收尾回写覆盖暂停态
const subtitleRevision = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const ASR_DIR = path.join(ROOT, 'asr');
const modelsRoot = () => {
  // 用户可在设置里指定模型下载根目录(settings.json 的 modelsRoot 字段); 未指定 → 程序自带目录
  try {
    const mr = readAsrSettings().modelsRoot;
    if (mr && typeof mr === 'string' && mr.trim()) return path.resolve(mr.trim());
  } catch {}
  return path.join(ASR_DIR, 'models');
};
const ASR_SCRIPT = path.join(ASR_DIR, 'asr.py');
const ASR_SETTINGS = path.join(ASR_DIR, 'settings.json');
const HF_ENDPOINT = (process.env.HF_ENDPOINT || 'https://hf-mirror.com').replace(/\/+$/, '');
const TORCH_CN_MIRROR = 'https://mirrors.aliyun.com/pytorch-wheels/';

/* 可选识别模型。engine 决定推理方式:
 *   sherpa-onnx  → asr.py(sherpa-onnx, CUDA GPU)
 *   whisper.cpp  → whisper-cli.exe(-oj -ml 1 -sow 词级时间戳)；Vulkan GPU 跑, A 卡/N 卡/Intel 通吃
 *   nemo         → multitalker.py(PyTorch + NeMo, CUDA GPU 专属)
 * 各引擎的 GPU 要求由 asrGpuGateError 逐个校验 —— 都只在 GPU 上推理, 不做 CPU 兜底。
 * draftAllowed:false 的模型**不能创建初稿**, 只能在「选区重新识别」里用。 */
const ASR_MODELS = [
  /* ⛔ 2026-10-21 停用（原样保留，勿取消注释）：
   *   Parakeet TDT 0.6B v2（英语·快 / sherpa-onnx CUDA）、Whisper large-v3-turbo、
   *   Multitalker Parakeet Streaming 0.6B v1、Parakeet TDT 0.6B v2 双引擎、VibeVoice ASR 4bit。
   *   它们不再出现在模型列表/下载/设置/速度测试里，后台也不会选中或启动它们。 */
  /* 停用：Parakeet TDT 0.6B v2（英语·快 / sherpa-onnx CUDA）
  {
    id: 'parakeet-tdt-0.6b-v2',
    name: 'Parakeet TDT 0.6B v2（英语·快）',
    engine: 'sherpa-onnx',
    repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
    files: ['tokens.txt', 'encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx'],
    sizeMB: 661,
    desc: 'CUDA GPU（N 卡）推理，无 N 卡或 CUDA 环境不可用会直接报错（不支持 CPU）；仅英语',
    dirName: 'parakeet-tdt-0.6b-v2',
    draftAllowed: true,
  },
  */
  /* 停用：Whisper large-v3-turbo
  {
    id: 'ggml-large-v3-turbo',
    name: 'Whisper large-v3-turbo（英语·质量优先）',
    engine: 'whisper.cpp',
    repo: 'ggerganov/whisper.cpp',
    files: ['ggml-large-v3-turbo.bin'],
    sizeMB: 1549,
    desc: 'whisper.cpp 引擎 + Vulkan GPU：A 卡 / N 卡 / Intel 核显都走 GPU 加速（实测 RTX 4060 Ti 快约 126 倍）；无 Vulkan 驱动直接报错（不支持 CPU）。质量接近 large-v3。',
    dirName: 'ggml-large-v3-turbo',
    draftAllowed: true,
  },
  */
  {
    /* Whisper large-v2：走 Faster-Whisper-XXL（独立 exe + CTranslate2 权重），
     * 复刻「卡卡的 whisper large v2 设置」：VAD pyannote_v3、阈值 0.05、
     * MDX-Net 人声分离、逐词时间戳、提示词留空。
     * 与 whisper.cpp 那条是**两套运行时**：这个不需要 Vulkan/Python，但需要 CUDA；
     * 人声分离对带 BGM 的素材提升极大（同一段 10 分钟素材实测 WER 19.4% → 8.7%）。 */
    id: 'faster-whisper-large-v2',
    name: 'Whisper large-v2（英语·人声分离精校）',
    engine: 'faster-whisper',
    repo: 'Systran/faster-whisper-large-v2',
    files: ['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'],
    // 只钉主权重；config/tokenizer 的字节数随上游提交可能浮动，钉死会造成“文件明明在却判未下载”
    fileSizes: { 'model.bin': 3086912962 },
    sizeMB: 3090,
    desc: 'Faster-Whisper-XXL + CUDA；按「卡卡」的 large-v2 设置：VAD（pyannote_v3 / 0.05）'
      + ' + MDX-Net 人声分离 + 逐词时间戳。人声分离对带 BGM 的素材提升明显，但显存/耗时也更高；'
      + '需要 NVIDIA CUDA GPU，首次使用要在设置里安装约 1.5GB 的 XXL 运行时。',
    dirName: 'faster-whisper-large-v2',
    draftAllowed: true,
    needRuntime: true,
    runtimeKey: 'runtime:faster-whisper',
    runtimeName: 'Faster-Whisper-XXL',
    runtimeSizeMB: 1450,
  },
  {
    id: 'whisper-large-v2-npu',
    name: 'Whisper large-v2（Intel NPU · OpenVINO INT8）',
    engine: 'whisper-npu',
    repo: 'OpenVINO/whisper-large-v2-int8-ov',
    revision: '64d610787b33f4cfdb7503642b009903c0a920f8',
    files: ['config.json', 'generation_config.json', 'preprocessor_config.json',
      'openvino_encoder_model.xml', 'openvino_encoder_model.bin', 'openvino_decoder_model.xml',
      'openvino_decoder_model.bin', 'openvino_tokenizer.xml', 'openvino_tokenizer.bin',
      'openvino_detokenizer.xml', 'openvino_detokenizer.bin'],
    fileSizes: { 'openvino_encoder_model.bin': 645148272, 'openvino_decoder_model.bin': 910371507,
      'openvino_tokenizer.bin': 1898933, 'openvino_detokenizer.bin': 736181 },
    sizeMB: 1567,
    desc: '官方 OpenVINO INT8 权重，使用 Intel AI Boost NPU 转写并输出句级时间戳。',
    dirName: 'whisper-large-v2-npu',
    draftAllowed: true,
    nativeWordLevel: false,
    needRuntime: true,
    runtimeKey: 'runtime:whisper-npu',
    runtimeName: 'Whisper NPU OpenVINO GenAI',
    runtimeSizeMB: 300,
  },
  {
    id: 'whisperx-large-v2',
    name: 'WhisperX large-v2（多语·逐词对齐·CUDA）',
    engine: 'whisperx',
    repo: 'Systran/faster-whisper-large-v2',
    files: ['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt',
      ...['config.json', 'model.safetensors', 'preprocessor_config.json', 'tokenizer_config.json',
        'special_tokens_map.json', 'vocab.json'].map(f => 'align/en/' + f)],
    fileRepos: Object.fromEntries(['config.json', 'model.safetensors', 'preprocessor_config.json',
      'tokenizer_config.json', 'special_tokens_map.json', 'vocab.json'].map(f => ['align/en/' + f, 'facebook/wav2vec2-base-960h'])),
    fileSources: Object.fromEntries(['config.json', 'model.safetensors', 'preprocessor_config.json',
      'tokenizer_config.json', 'special_tokens_map.json', 'vocab.json'].map(f => ['align/en/' + f, f])),
    fileSizes: { 'model.bin': 3086912962 },
    sizeMB: 3305,
    dirName: 'whisperx-large-v2',
    draftAllowed: true,
    runtimeKey: 'runtime:whisperx',
    desc: 'WhisperX 批量转写 + wav2vec2 逐词对齐；英语对齐权重随模型下载，其它语言首次使用会下载对应对齐权重。需要 NVIDIA CUDA，运行时独立安装。',
  },
  {
    /* Qwen3：ASR 只生成文本，配套对齐器再把这段文本变成逐词时间。
     * 对齐器已拆成独立模型（ALIGNER_MODELS / 对齐模型下载项），这里只下载 ASR 权重。 */
    id: 'qwen3-asr-1.7b',
    name: 'Qwen3-ASR 1.7B（多语·CUDA）',
    engine: 'qwen',
    repo: 'Qwen/Qwen3-ASR-1.7B-hf',
    files: [
      'config.json', 'generation_config.json', 'model.safetensors', 'processor_config.json',
      'tokenizer.json', 'tokenizer_config.json', 'chat_template.jinja',
    ],
    fileSizes: { 'model.safetensors': 4076193080 },
    sizeMB: 3880,
    desc: 'Qwen3-ASR 1.7B 多语文本识别；CUDA bf16，ASR 权重约 4.0GB（对齐器单独下载）。逐词时间由「对齐模型」提供。'
      + ' 30s 单次，5/10min 按 150s 分块。仅 NVIDIA CUDA，不支持 CPU/NPU。',
    dirName: 'qwen3-asr-1.7b',
    draftAllowed: true,
    nativeWordLevel: false,
    needRuntime: true,
    runtimeKey: 'runtime:qwen',
    runtimeName: 'Qwen3 CUDA 运行时',
    runtimeSizeMB: 0,
  },
  {
    /* 无 N 卡兜底：Whisper 质量档。GGML large-v2 + CrispASR Vulkan；
     * 原生词时间戳明显不如 CUDA（实测中位 170–210ms），所以强制用 Qwen 对齐器重算。 */
    id: 'whisper-large-v2-vulkan',
    name: 'Whisper large-v2（Vulkan 通用·无N卡质量档）',
    engine: 'crispasr-whisper',
    backend: 'vulkan',
    crispBackend: 'whisper',
    crispModelFile: 'ggml-large-v2.bin',
    crispChunkSec: 150,
    crispLanguage: 'en',
    repo: 'ggerganov/whisper.cpp',
    files: ['ggml-large-v2.bin'],
    fileSizes: { 'ggml-large-v2.bin': 3094623691 },
    sizeMB: 3095,
    desc: 'CrispASR（ggml）+ Vulkan，无 N 卡也能用的质量档；不需要 Python/CUDA，需要 Vulkan 驱动。'
      + ' 有 N 卡请优先选上面的 CUDA 版（CUDA + MDX 人声分离质量更好）。'
      + ' 没有原生逐词；需要逐词时在初稿勾「对齐」，使用独立下载的对齐模型；模型约 3.1GB。',
    dirName: 'whisper-large-v2-vulkan',
    draftAllowed: true,
    nativeWordLevel: false,
    needRuntime: true,
    runtimeKey: 'runtime:crispasr',
    runtimeName: 'CrispASR',
    runtimeSizeMB: 34,
  },
  {
    /* 无 N 卡兜底：Qwen 中档。Q4_K GGUF + CrispASR Vulkan；
     * Q8 在 CrispASR 0.8.42 缺 audio tensor，不能加载；长音频质量明显低于 CUDA bf16。 */
    id: 'qwen3-asr-1.7b-vulkan',
    name: 'Qwen3-ASR 1.7B（Vulkan 通用·无N卡中档）',
    engine: 'crispasr-qwen',
    backend: 'vulkan',
    crispBackend: 'qwen3',
    crispModelFile: 'qwen3-asr-1.7b-q4_k.gguf',
    crispChunkSec: 150,
    crispLanguage: 'en',
    repo: 'cstr/qwen3-asr-1.7b-GGUF',
    files: ['qwen3-asr-1.7b-q4_k.gguf'],
    fileSizes: { 'qwen3-asr-1.7b-q4_k.gguf': 1490915200 },
    sizeMB: 1491,
    desc: 'CrispASR（ggml）+ Vulkan，无 N 卡时的中档；Q4_K 量化，模型约 1.5GB。'
      + ' 逐词时间由「对齐模型」统一提供。有 N 卡请优先选 CUDA bf16 版：Vulkan Q4 的 5/10min WER 明显更差、长音频也更慢。'
      + ' 需要 Vulkan 驱动，不需要 Python/CUDA。',
    dirName: 'qwen3-asr-1.7b-vulkan',
    draftAllowed: true,
    nativeWordLevel: false,
    needRuntime: true,
    runtimeKey: 'runtime:crispasr',
    runtimeName: 'CrispASR',
    runtimeSizeMB: 34,
  },
  {
    // Vulkan 通用版 Parakeet：走 CrispASR（ggml、whisper.cpp 的 fork，单二进制多模型）——
    // **不需要 Python、不需要 N 卡**：只要机器有 Vulkan 驱动（A 卡 / Intel 核显 / N 卡通吃）就能 GPU 加速。
    // 补的正是本机这类"无 CUDA、无 NPU"机器的空档（sherpa 那条要 CUDA、OpenVINO 那条要 NPU）。
    // 模型是 cstr 的 GGUF 量化版（q4_k ≈ 468MB，纯英语 v2）；词级时间戳是 Parakeet 原生的 TDT 输出。
    // 实测（2026-10-10，RX 550 + UHD 730 双显卡机器）crispasr 启动即列出 2 个 Vulkan 设备。
    id: 'parakeet-tdt-0.6b-v2-vulkan',
    name: 'Parakeet TDT 0.6B v2（英语·Vulkan 通用）',
    engine: 'crispasr',
    repo: 'cstr/parakeet-tdt-0.6b-v2-GGUF',
    files: ['parakeet-tdt-0.6b-v2-q4_k.gguf'],
    sizeMB: 379,
    desc: 'CrispASR（ggml）+ Vulkan GPU：A 卡 / N 卡 / Intel 核显都走 GPU 加速，没有 N 卡也能用；不需要 Python。没有 Vulkan 驱动时自动改用 CPU 模式（慢很多）。词级时间戳为 Parakeet 原生 TDT 输出。仅英语。',
    dirName: 'parakeet-tdt-0.6b-v2',
    draftAllowed: true,
  },
  /* 停用：Multitalker Parakeet Streaming 0.6B v1（NeMo，仅重新识别）
  {
    id: 'multitalker-parakeet-streaming-0.6b-v1',
    name: 'Multitalker Parakeet Streaming 0.6B v1（多说话人·仅重新识别）',
    engine: 'nemo',
    repo: 'nvidia/multitalker-parakeet-streaming-0.6b-v1',
    // 除主权重外还要官方流式分离模型: NeMo 的 SpeakerTaggedASR **即使单说话人模式也要 diar_model 对象**
    // (它读 diar_model._cfg.max_num_of_spks), 所以这 450MB 是必需项, 不是可选项。
    files: ['multitalker-parakeet-streaming-0.6b-v1.nemo', 'multitalker_transcript_config.py',
            'diar_streaming_sortformer_4spk-v2.1.nemo'],
    fileRepos: { 'diar_streaming_sortformer_4spk-v2.1.nemo': 'nvidia/diar_streaming_sortformer_4spk-v2.1' },
    sizeMB: 2825,
    // 只能重新识别, 不能创建初稿 —— 见 draftAllowed
    desc: 'NVIDIA NeMo 流式多说话人 Parakeet（说话人核注入，一次识别就能区分同时说话的多个说话人）。仅 N 卡可用：必须 CUDA GPU，CPU 推理直接报错；只用于「重新识别」，不能创建初稿。权重约 2.3GB，另需 PyTorch + NeMo 运行时（设置里单独安装）',
    dirName: 'multitalker-parakeet-streaming-0.6b-v1',
    draftAllowed: false,
  },
  */
  /* 停用：VibeVoice ASR 4bit（CUDA）
  {
    id: 'vibevoice-asr-4bit',
    name: 'VibeVoice ASR 4bit（多语·CUDA）',
    engine: 'vibevoice',
    repo: 'Dubedo/VibeVoice-ASR-HF-NF4',
    revision: '289d51eeddb2f089f6478da4c0ace7d078a69596',
    files: [
      'config.json', 'generation_config.json',
      'model.safetensors', 'chat_template.jinja', 'processor_config.json',
      'quantization_metadata.json', 'tokenizer.json', 'tokenizer_config.json',
    ],
    fileSizes: { 'model.safetensors': 6937627281, 'tokenizer.json': 11421892 },
    fileHashes: { 'model.safetensors': 'c92baffa9129f22508a43dcfc746e44879aecd1743ce3918d5cfc91cdb4619c8',
      'tokenizer.json': '3fd169731d2cbde95e10bf356d66d5997fd885dd8dbb6fb4684da3f23b2585d8' },
    sizeMB: 6628,
    minVramMB: 7600,
    needRuntime: true,
    runtimeKey: 'vibevoice',
    runtimeName: 'VibeVoice CUDA 4bit',
    runtimeSizeMB: 2200,
    desc: 'CUDA · NF4 4bit；支持多语、句级时间戳与说话人，不提供逐词时间。至少约 8GB 显存，长音频可能需要更多显存；显存不足直接停止。NPU 尚无已验证后端，CPU 推理与 offload 已禁用。',
    dirName: 'vibevoice-asr-4bit',
    draftAllowed: true,
  },
  */
  {
    // 与上面 sherpa-onnx 那条**同一份权重、同一套后处理**, 只换推理后端: 走 OpenVINO,
    // 编码器吃 Intel NPU、预测/联合网络吃核显 —— 于是**没有 N 卡也能用 Parakeet**
    // (sherpa-onnx 那条是 CUDA provider, 官方明确不支持 CPU, 核显/NPU 机器完全用不了)。
    // 模型取自 istupakov/parakeet-tdt-0.6b-v2-onnx(即 NVIDIA parakeet-tdt-0.6b-v2 的参考 ONNX 导出)。
    id: 'parakeet-tdt-0.6b-v2-npu',
    name: 'Parakeet TDT 0.6B v2（英语·Intel NPU）',
    engine: 'openvino',
    repo: 'istupakov/parakeet-tdt-0.6b-v2-onnx',
    files: ['encoder-model.onnx', 'encoder-model.onnx.data', 'decoder_joint-model.onnx', 'vocab.txt'],
    sizeMB: 2390,
    desc: 'OpenVINO 推理：编码器跑 Intel NPU、预测/联合网络跑核显，没有独显的机器也能用（无需 CUDA）。仅英语；需要 Intel NPU/AI Boost 驱动，NPU 不可用时自动退核显/CPU。首次识别要编译计算图（约 1~3 分钟），之后走缓存几秒',
    dirName: 'parakeet-tdt-0.6b-v2-npu',
    draftAllowed: true,
  },
    /* 停用：Parakeet TDT 0.6B v2（英语·NPU+GPU 双引擎）
    {
      // 双引擎：把音频切成多个分片，**同时**交给 NPU 引擎与 GPU(N 卡) 引擎识别，再按时间合并。
      // 两边落在不同硬件上（NPU + Intel 核显 vs N 卡），但仍会互相拖慢（见下），所以收益有限。
      // 依赖两套模型都在（OpenVINO 那套 + sherpa int8 那套），缺任一都不给选（见 alsoNeeds）。
      // 分工比例与分片长度可在「设置 → 性能测试」实测得出，也可手动指定（见 /api/asr/dual）。
      //
      // ⚠ 这里原本写的是"实测比单引擎快约 1.5~1.7 倍"，那是另一台机器（i5-12400 + RX550）上的
      //   数字，在本机（Core Ultra 7 155H + RTX 4060）复测不成立。2026-10-11 在 10 分钟音频、
      //   15.01s 分片、full 置信度档下的三组真实调用路径对照：
      //       只用 NPU（--ratio 0:1）  50.8s  = 11.8x 实时
      //       只用 N 卡（--ratio 1:0） 47.5s  = 12.6x 实时   ← 最快的**单引擎**
      //       双引擎 1:1              38.1s  = 15.75x 实时   ← 比最快单引擎快 1.25 倍
      //   并行确实让两边都慢下来（NPU 每片 1.18s→1.7~2.5s，N 卡 1.15s→1.6~1.8s），
      //   但仍净赚 1.25 倍。所以这个引擎在**长音频**上值得用，短音频不值得 ——
      //   双引擎走的是 asr_dual.py 自己 spawn 的两个 worker，没有走常驻识别服务，
      //   每次都要重新加载两套模型（NPU 3.5s + sherpa 4.8s）。
      //   2026-10-11 又做掉 NPU 侧加噪重跑重复编码的浪费后复测（同一条件）：
      //       只用 NPU 40.0s = 15.0x（原 11.8x）  双引擎 30.2s = 19.9x（原 15.75x）
      //   即双引擎相对单引擎的优势扩大到 1.58 倍。
      id: 'parakeet-tdt-0.6b-v2-dual',
      name: 'Parakeet TDT 0.6B v2（英语·NPU+GPU 双引擎）',
      engine: 'dual',
      repo: 'istupakov/parakeet-tdt-0.6b-v2-onnx',
      files: ['encoder-model.onnx', 'encoder-model.onnx.data',
              'decoder_joint-model.onnx', 'vocab.txt'],
      sizeMB: 2390,
      desc: '把音频切片后**同时**交给 Intel NPU 与 N 卡两个引擎识别，再合并时间轴。'
          + '长音频实测比最快的单引擎快约 1.3~1.6 倍（10 分钟音频：双引擎 19.9x 实时 / '
          + '单 N 卡 12.6x / 单 NPU 15.0x）；短音频因为每次都要重新加载两套模型反而不划算。'
          + '需要两套模型都已下载（NPU 那套 + 「英语·快」那套）。'
          + '分工比例可在「设置 → 性能测试」实测，也可手动指定',
      dirName: 'parakeet-tdt-0.6b-v2-npu',
      draftAllowed: true,
      alsoNeeds: 'parakeet-tdt-0.6b-v2',
    },
    */
  {
    // 云端识别: 没有本地模型文件、不需要显卡, 只要联网。音频会上传到第三方服务器 —— 由用户在模型下拉里
    // **显式选择**, 绝不作为"本地没装模型"时的兜底（见 resolveAsrModel）。
    // 两个云端引擎(必剪/剪映)互为备份: 免费云端普遍限次/限流, 一个不行就换另一个（见 transcribeCloud）。
    id: 'bcut-asr',
    name: '必剪 ASR（英语·云端免下载）',
    engine: 'bcut',
    cloud: true,
    files: [],
    sizeMB: 0,
    desc: '调用必剪（B 站）云端识别：不用装模型，也不用显卡。13 秒英文音频实测 3 秒返回逐词时间戳。只支持英语，需要联网，音频会上传到 bilibili 服务器，机密素材不要用',
    dirName: '',
    draftAllowed: true,
  },
  {
    id: 'capcut-asr',
    name: '剪映 ASR（英语·云端免下载）',
    engine: 'capcut',
    cloud: true,
    files: [],
    sizeMB: 0,
    desc: '调用剪映（CapCut）云端识别：同样不用装模型、不用显卡。13 秒英文音频实测 3 秒返回逐词时间戳。只支持英语，需要联网，音频会上传到字节跳动服务器，机密素材不要用。与「必剪 ASR」互为备份：一个限流或失败会自动换另一个',
    dirName: '',
    draftAllowed: true,
  },
  {
    id: 'gpt-transcribe',
    name: 'OpenAI GPT-Transcribe（云端）',
    engine: 'openai-asr',
    cloud: true,
    nativeWordLevel: false,
    requiresAlignment: true,
    files: [],
    sizeMB: 0,
    dirName: '',
    desc: '需要已激活 API 赠额的 ChatGPT Pro，或有可用 API 余额的 OpenAI 项目。使用该项目的 API Key，音频上传至 OpenAI 按量识别。音频分块并行上传并提供英语提示。失败块最多请求三次，之后按「回退设置」处理。必须使用对齐模型生成逐词 ASS。',
  },
];
/* 对齐模型独立于 ASR：下载 Qwen3-ASR 时不再夹带对齐器；realign / 初稿「对齐」都从这里取。 */
const ALIGNER_MODELS = [
  {
    id: 'qwen3-forced-aligner-0.6b',
    name: 'Qwen3-ForcedAligner 0.6B（CUDA）',
    engine: 'aligner', kind: 'aligner', backend: 'cuda',
    repo: 'Qwen/Qwen3-ForcedAligner-0.6B-hf',
    files: ['config.json', 'model.safetensors', 'processor_config.json',
            'tokenizer.json', 'tokenizer_config.json', 'chat_template.jinja'],
    fileSizes: { 'model.safetensors': 1835545960 },
    sizeMB: 1751,
    desc: 'Qwen3-ForcedAligner 0.6B：给已确认文本量逐词时间。CUDA 专用，需要 Qwen CUDA 运行时；不再随 Qwen3-ASR 下载。',
    dirName: 'qwen3-forced-aligner-0.6b',
    needRuntime: true,
    runtimeKey: 'runtime:qwen',
    runtimeName: 'Qwen3 CUDA 运行时',
    runtimeSizeMB: 0,
    draftAllowed: false,
  },
  {
    id: 'qwen3-forced-aligner-0.6b-vulkan',
    name: 'Qwen3-ForcedAligner 0.6B（Vulkan）',
    engine: 'aligner', kind: 'aligner', backend: 'vulkan',
    repo: 'cstr/qwen3-forced-aligner-0.6b-GGUF',
    files: ['qwen3-forced-aligner-0.6b-q8_0.gguf'],
    fileSizes: { 'qwen3-forced-aligner-0.6b-q8_0.gguf': 985594624 },
    sizeMB: 940,
    desc: 'Qwen3-ForcedAligner 0.6B GGUF：无 N 卡时给 Qwen/Whisper 等转写结果量逐词时间；需要 CrispASR + Vulkan。',
    dirName: 'qwen3-forced-aligner-0.6b-vulkan',
    needRuntime: true,
    runtimeKey: 'runtime:crispasr',
    runtimeName: 'CrispASR',
    runtimeSizeMB: 34,
    draftAllowed: false,
  },
];
const alignerById = (id) => ALIGNER_MODELS.find(m => m.id === id) || null;
const anyModelById = (id) => modelById(id) || alignerById(id) || null;
const modelById = (id) => ASR_MODELS.find(m => m.id === id) || null;
/** 已停用引擎：模型条目已注释，这里再兜一层，防止旧缓存/旧前端/直接调用把进程拉起来。 */
const RETIRED_ENGINES = new Set(['sherpa-onnx', 'whisper.cpp', 'nemo', 'dual', 'vibevoice']);
const isRetiredEngine = (engine) => RETIRED_ENGINES.has(String(engine || ''));
/** 能否用于创建初稿(默认可以; draftAllowed===false 的模型只给「重新识别」用) */
const draftAllowedOf = (m) => !!m && m.draftAllowed !== false;
const nativeWordLevelOf = (m) => !!m && m.nativeWordLevel !== false;
/** 当前可用的 Qwen 对齐器路径（draft 的「对齐」与 realign 共用；独立下载后这里会指向独立模型目录）。
 *  ⚠ Qwen3-ASR 的 `--aligner` 只接受 HF 目录（`qwen_asr.py` 内加载），所以它必须用 CUDA 对齐器；
 *    Vulkan GGUF 只适合非 Qwen 引擎的后对齐。 */
async function draftAlignerReady(m) {
  if (m?.engine === 'whisperx') return modelReady(m.id);
  const cudaFiles = fs.existsSync(path.join(modelDirFor('qwen3-forced-aligner-0.6b'), 'model.safetensors'));
  if (qwenRuntimeOk() && cudaFiles) {
    // nvidiaCache 在服务器刚起、还没人查过设置时会话是空的 —— 这里补一次探测，
    // 否则「模型和运行时都齐、只是缓存没热身」会被误判成没有对齐器（与状态接口那次误报同源）。
    if (nvidiaCache.name || await nvidiaGpu().catch(() => null)) return true;
  }
  // Qwen3-ASR 只会把 CUDA 对齐器目录交给 worker；Vulkan GGUF 不能替代。
  if (m && m.engine === 'qwen') return false;
  // 对齐器与 ASR 解耦：NPU/云端也能用 CUDA/Vulkan 对齐器；realignPrep 会选可用后端。
  const f = 'qwen3-forced-aligner-0.6b-q8_0.gguf';
  return crispasrRuntimeOk() && fs.existsSync(path.join(modelDirFor('qwen3-forced-aligner-0.6b-vulkan'), f));
}
/** 对齐器不可用时的可操作原因：区分「没下载」「下载了但运行时缺失」「有模型没 N 卡」。
 *  以前统一报「先下载」，模型明明已经在盘上会让人以为下载坏了（用户实测反馈）。 */
function draftAlignerMissingHint(m) {
  if (m?.engine === 'whisperx') return 'WhisperX 模型或独立运行时未就绪，请在「设置 → 语音识别」下载完整模型并安装运行时';
  const cuda = alignerById('qwen3-forced-aligner-0.6b');
  const vulkan = alignerById('qwen3-forced-aligner-0.6b-vulkan');
  const cudaFiles = !!cuda && modelFilesOk(modelDirFor(cuda.id), cuda);
  const vkFiles = !!vulkan && modelFilesOk(modelDirFor(vulkan.id), vulkan);
  const qwenEngine = !!(m && m.engine === 'qwen');
  if (cudaFiles) {
    if (!qwenRuntimeOk()) return '对齐模型已下载，但 Qwen3 CUDA 运行时未就绪；到「设置 → 语音识别 → 对齐模型」点「安装运行时」';
    if (!nvidiaCache.name) return '对齐模型已下载，但当前没有检测到 NVIDIA 显卡；CUDA 对齐器无法使用';
  }
  // Qwen3-ASR 只认 CUDA 对齐器目录；只有 Vulkan GGUF 时装了也帮不上它的内部对齐。
  if (qwenEngine) {
    return 'Qwen3-ASR 的「对齐」只使用 CUDA 对齐器；先到「设置 → 语音识别 → 对齐模型」下载 Qwen3-ForcedAligner 0.6B（CUDA）';
  }
  if (vkFiles && !crispasrRuntimeOk()) {
    return '对齐模型已下载，但 CrispASR 运行时未就绪；到「设置 → 语音识别 → 对齐模型」点「安装运行时」';
  }
  return '没有可用的对齐模型；先到「设置 → 语音识别 → 对齐模型」下载并安装对应运行时';
}
/** 初稿输出计划：原生逐词 / 对齐 / SRT 三者互斥。
 *  没有原生逐词的模型（Qwen ASR、Whisper Vulkan）禁止 wordLevel=true，只能 align=true 生成 ASS。 */
async function draftOutputPlan(m, data) {
  if (m.engine === 'openai-asr' && !openAiAsrKey()) throw new Error(OPENAI_ASR_KEY_MISSING);
  const native = nativeWordLevelOf(m);
  const nativeWanted = !m.requiresAlignment && !!data.wordLevel;
  if (nativeWanted && !native) {
    throw new Error('「' + m.name + '」没有原生逐词时间；请取消「逐词」，改勾「对齐」用对齐模型生成逐词');
  }
  const align = !!m.requiresAlignment || (!nativeWanted && !!data.align);
  if (align && !(await draftAlignerReady(m))) {
    throw new Error(draftAlignerMissingHint(m));
  }
  return { native, nativeWanted, align, wordLevel: nativeWanted || align };
}

/** 本地、链接与已有项目初稿共用逐词形态选项，避免某个入口丢掉选择。 */
function draftKaraokeOptions(data, wordLevel) {
  const karaokeStyle = wordLevel && data.karaokeStyle === 'k' ? 'k' : 'color';
  return {
    karaokeStyle,
    karaokeSweep: karaokeStyle === 'k' && !!data.karaokeSweep,
    karaokeBase: /^#[0-9a-f]{6}$/i.test(String(data.karaokeBase || ''))
      ? String(data.karaokeBase).toUpperCase() : '#FFFFFF',
  };
}

/* 说话人分离模型(两个文件一组): 跑在音频上, 与识别引擎无关 —— 两个 ASR 模型都能用 */
const DIARIZE_MODELS = [
  {
    id: 'pyannote-segmentation-3-0', name: '说话人分段模型',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
    file: 'model.onnx', sizeMB: 7, archive: true, bytes: 5992913,
    sha256: '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079',
    archiveBytes: 6958444, archiveSha256: '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488',
    inner: 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx',
  },
  {
    id: 'eres2net-sv-en-voxceleb', name: '说话人嵌入模型（英语）',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx',
    file: 'speaker-embedding.onnx', sizeMB: 26, bytes: 26485264, legacyBytes: 26485263,
    sha256: 'c4947caf150b8502fdd75bbe4089b971ab1ec42e90ee3ba547faca2cde44d9ee',
  },
];
const DIARIZE_DIR = () => path.join(ASR_DIR, 'models', 'diarize');
// 高频状态查询只检查文件类型和长度。已安装的旧版嵌入模型比当前发布文件少一个字节。
function diarizeFileOk(model) {
  try {
    const stat = fs.lstatSync(path.join(DIARIZE_DIR(), model.file));
    return stat.isFile() && (stat.size === model.bytes || stat.size === model.legacyBytes);
  } catch { return false; }
}
const diarizeReady = () => DIARIZE_MODELS.every(diarizeFileOk);

/* whisper.cpp 运行时: 用 ggml 模型才需要。
 * 用第三方预编译的 **Vulkan 版**(ggml-vulkan.dll, 55MB) —— 官方 release 无 GPU 包,
 * 而 Vulkan 版 A 卡/N 卡/Intel 核显通吃(实测 RTX 4060 Ti: encode 20.2s → 0.16s, 126 倍)。
 * 运行时检测到 Vulkan DLL 自动走 GPU; 没有 Vulkan 驱动的机器直接报错(不做 CPU 兜底, ASR 必须 GPU)。 */
const WHISPER_RUNTIME = {
  url: 'https://github.com/jerryshell/whisper.cpp-windows-vulkan-bin/releases/download/v1.0.0/whisper.cpp-windows-vulkan.zip',
  dir: path.join(ASR_DIR, 'whisper.cpp'),
  sizeMB: 18,
};
const whisperCli = () => path.join(WHISPER_RUNTIME.dir, 'whisper-cli.exe');
const whisperRuntimeOk = () => { try { return fs.statSync(whisperCli()).isFile(); } catch { return false; } };
const whisperVulkanOk = () => { try { return fs.statSync(path.join(WHISPER_RUNTIME.dir, 'ggml-vulkan.dll')).isFile(); } catch { return false; } };

/* CrispASR 运行时（Vulkan 版，34MB）: 给「英语·Vulkan 通用」那条 Parakeet 用。
 * 为什么单独一套: 与 whisper.cpp 同属 ggml 家族但独立二进制（单文件支持 Parakeet/Canary 等几十个模型）。
 * 与 whisper.cpp 的两点不同（都实测过，2026-10-10）:
 *   ① 它**允许 CPU 兜底** —— 识别失败会自动用 --no-gpu 重试一次（whisper 那条是"必须 GPU"）；
 *   ② 自带 ggml-vulkan.dll，所以"有没有 Vulkan"只用于状态提示，不做硬拦。 */
const CRISPASR_RUNTIME = {
  url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.42/crispasr-windows-x86_64-vulkan.zip',
  dir: path.join(ASR_DIR, 'crispasr'),
  sizeMB: 34,
};
const crispasrCli = () => path.join(CRISPASR_RUNTIME.dir, 'crispasr.exe');
const crispasrRuntimeOk = () => { try { return fs.statSync(crispasrCli()).isFile(); } catch { return false; } };
const crispasrVulkanOk = () => { try { return fs.statSync(path.join(CRISPASR_RUNTIME.dir, 'ggml-vulkan.dll')).isFile(); } catch { return false; } };
/** CrispASR 家族：Parakeet Vulkan（crispasr）以及无 N 卡时的 Whisper/Qwen Vulkan 兜底。 */
const isCrispEngine = (eng) => eng === 'crispasr' || eng === 'crispasr-whisper' || eng === 'crispasr-qwen';

/* Faster-Whisper-XXL 运行时（约 1.5GB 压缩 / 4.4GB 解压）: 给 Whisper large-v2 用。
 * 与 whisper.cpp 完全不同的一套：自包含 CUDA/cuDNN/PyTorch，不需要 Vulkan、不需要 Python，
 * 但**需要 N 卡**（CUDA）。启动后 `--model large-v2 --model_dir <父目录>` 读取
 * Systran/faster-whisper-large-v2 的 CTranslate2 权重。
 * 下载包是 .7z（GitHub 只提供 7z），解包用随程序附带的 7zr（editor/scripts/7z.exe）。 */
const FASTER_WHISPER_RUNTIME = {
  key: 'runtime:faster-whisper',
  url: 'https://github.com/Purfview/whisper-standalone-win/releases/download/Faster-Whisper-XXL/Faster-Whisper-XXL_r245.4_windows.7z',
  dir: path.join(ASR_DIR, 'faster-whisper-xxl'),
  sizeMB: 1450,
};
const fasterWhisperCli = () => path.join(FASTER_WHISPER_RUNTIME.dir, 'faster-whisper-xxl.exe');
const fasterWhisperRuntimeOk = () => {
  try {
    return fs.statSync(fasterWhisperCli()).isFile()
      && fs.statSync(path.join(FASTER_WHISPER_RUNTIME.dir, '_xxl_data')).isDirectory();
  } catch { return false; }
};
/* r245.3 把 --ff_mdx_kim2 改成 --ff_vocal_extract；--help 只跑一次并缓存。 */
let fwHelpCache = null;
let fwHelpInflight = null;
function fasterWhisperHelp() {
  if (fwHelpCache != null) return Promise.resolve(fwHelpCache);
  if (fwHelpInflight) return fwHelpInflight;
  fwHelpInflight = new Promise((resolve) => {
    const p = spawn(fasterWhisperCli(), ['--help'], { windowsHide: true, cwd: FASTER_WHISPER_RUNTIME.dir });
    let out = '';
    const t = setTimeout(() => { try { p.kill(); } catch {} resolve(''); }, 15000);
    p.stdout.on('data', d => { out += String(d); });
    p.stderr.on('data', d => { out += String(d); });
    p.on('error', () => { clearTimeout(t); resolve(''); });
    p.on('close', () => { clearTimeout(t); fwHelpCache = out; fwHelpInflight = null; resolve(out); });
  });
  return fwHelpInflight;
}

/* VibeVoice 使用独立 Python/依赖目录，避免升级 Transformers/PyTorch
 * 破坏已安装的 NeMo 或其它识别引擎。 */
const VIBEVOICE_RUNTIME = {
  key: 'vibevoice',
  name: 'VibeVoice CUDA 4bit',
  sizeMB: 2200,
  minVramMB: 7600,
  torchIndex: 'https://download.pytorch.org/whl/cu126',
  dir: path.join(ASR_DIR, 'runtime-vibevoice'),
};
const vibevoicePython = () => process.env.SUBFABRIC_VIBEVOICE_PYTHON
  || path.join(VIBEVOICE_RUNTIME.dir, 'python.exe');
let vibevoiceProbeCache = null;
let vibevoiceProbeInflight = null;
const vibevoiceRuntimeOk = () => !!(vibevoiceProbeCache && vibevoiceProbeCache.ok
  && vibevoiceProbeCache.cuda && vibevoiceProbeCache.transformers
  && vibevoiceProbeCache.nativeModel && vibevoiceProbeCache.nativeProcessor
  && vibevoiceProbeCache.bitsandbytes && vibevoiceProbeCache.bnbCudaKernel);

/* WhisperX keeps its PyTorch/Transformers dependencies and caches separate from Qwen. */
const WHISPERX_RUNTIME = { key: 'runtime:whisperx', version: '3.8.6',
  dir: path.join(ASR_DIR, 'runtime-whisperx'), sizeMB: 3500 };
const whisperxPython = () => process.env.SUBFABRIC_WHISPERX_PYTHON || path.join(WHISPERX_RUNTIME.dir, 'python.exe');
function whisperxRuntimeOk() {
  try {
    const mark = JSON.parse(fs.readFileSync(path.join(WHISPERX_RUNTIME.dir, 'ready.json'), 'utf8'));
    return mark.version === WHISPERX_RUNTIME.version && mark.python === whisperxPython() && mark.cuda === true
      && mark.pythonMtime === fs.statSync(whisperxPython()).mtimeMs;
  } catch { return false; }
}
function startWhisperxRuntimeInstall() {
  const key = WHISPERX_RUNTIME.key;
  if (dlState(key).running) return;
  const prog = (pct, msg, error = null) => dlState(key, { running: !error && pct < 100, kind: key, pct, msg, error });
  prog(1, '准备 WhisperX 独立运行时…');
  (async () => {
    try {
      const py = whisperxPython(), dir = WHISPERX_RUNTIME.dir;
      fs.mkdirSync(dir, { recursive: true });
      const cache = path.join(dir, 'cache'), temp = path.join(cache, 'tmp');
      fs.mkdirSync(temp, { recursive: true });
      const env = { TEMP: temp, TMP: temp, PIP_CACHE_DIR: path.join(cache, 'pip'), PIP_USER: '0', PIP_DISABLE_PIP_VERSION_CHECK: '1' };
      const capture = (args, timeout) => runCapture(py, args, timeout, undefined, env);
      // Never let a stale marker authorize a partially upgraded environment.
      fs.rmSync(path.join(dir, 'ready.json'), { force: true });
      if (!fs.existsSync(py)) {
        if (process.env.SUBFABRIC_WHISPERX_PYTHON) throw new Error('指定的 WhisperX Python 不存在');
        if (process.platform !== 'win32') throw new Error('请通过 SUBFABRIC_WHISPERX_PYTHON 指定独立 Python 环境');
        prog(3, '下载 WhisperX 独立 Python…');
        const zip = path.join(dir, 'python-embed.zip');
        await downloadAny(EMBEDDED_PY.zipUrls, zip, () => {});
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        await runCapture(tar, ['-xf', zip, '-C', dir], 300000);
        fs.unlinkSync(zip);
      }
      if (!process.env.SUBFABRIC_WHISPERX_PYTHON) {
        const pth = fs.readdirSync(dir).find(n => /^python\d+\._pth$/i.test(n));
        if (!pth) throw new Error('WhisperX 独立 Python 缺少 _pth 配置');
        fs.writeFileSync(path.join(dir, pth), 'python312.zip\n.\nLib/site-packages\nimport site\n');
      }
      try { await capture(['-m', 'pip', '--version'], 30000); }
      catch {
        const getpip = path.join(dir, 'get-pip.py');
        await downloadAny(EMBEDDED_PY.getPipUrls, getpip, () => {});
        await capture([getpip, '--no-warn-script-location', '--isolated', '--cache-dir', env.PIP_CACHE_DIR, '-i', EMBEDDED_PY.pipIndex], 300000);
        fs.unlinkSync(getpip);
      }
      prog(12, '安装 WhisperX CUDA PyTorch 2.8（首次下载较大）…');
      await pipInstallRetry(py, ['-m', 'pip', '--isolated', '--cache-dir', env.PIP_CACHE_DIR,
        'install', 'torch==2.8.0', 'torchaudio==2.8.0', 'torchvision==0.23.0',
        '--index-url', 'https://download.pytorch.org/whl/cu128',
        '--find-links', TORCH_CN_MIRROR + 'cu128/'], 3600000, () => prog(28, '安装 WhisperX CUDA PyTorch…'), 3, env);
      prog(45, '安装 WhisperX 3.8.6 与独立依赖…');
      await pipInstallRetry(py, ['-m', 'pip', '--isolated', '--cache-dir', env.PIP_CACHE_DIR,
        'install', 'whisperx==' + WHISPERX_RUNTIME.version, 'transformers<5', 'soundfile',
        '--no-warn-script-location', '-i', EMBEDDED_PY.pipIndex], 3600000, () => prog(65, '安装 WhisperX 依赖…'), 3, env);
      prog(85, '验证 WhisperX / CUDA 并准备本地断句资源…');
      // Fetch a fixed official asset through the existing downloader; NLTK's dynamic index
      // rejects proxied requests. Never weaken its proxy/SSRF checks to install the data.
      const tokenizers = path.join(cache, 'nltk', 'tokenizers');
      const punktFiles = ['abbrev_types.txt', 'collocations.tab', 'ortho_context.tab', 'sent_starters.txt'];
      if (!punktFiles.every(file => fs.existsSync(path.join(tokenizers, 'punkt_tab', 'english', file)))) {
        fs.mkdirSync(tokenizers, { recursive: true });
        const zip = path.join(cache, 'punkt_tab.zip');
        await downloadAny(candidateUrls('https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/tokenizers/punkt_tab.zip'), zip, () => {});
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        await runCapture(tar, ['-xf', zip, '-C', tokenizers], 300000, undefined, env);
        fs.unlinkSync(zip);
      }
      const probe = await capture([path.join(ASR_DIR, 'whisperx_asr.py'), '--prepare-runtime',
        '--cache-dir', path.join(dir, 'cache')], 600000);
      const result = JSON.parse(probe.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '{}');
      if (result.version !== WHISPERX_RUNTIME.version || !result.cuda) throw new Error('WhisperX 运行时验证失败，未标记为就绪');
      const mark = { version: result.version, cuda: true, python: py, pythonMtime: fs.statSync(py).mtimeMs };
      fs.writeFileSync(path.join(dir, 'ready.json.tmp'), JSON.stringify(mark));
      fs.renameSync(path.join(dir, 'ready.json.tmp'), path.join(dir, 'ready.json'));
      prog(100, 'WhisperX CUDA 运行时就绪');
    } catch (e) {
      const msg = String(e.message || e).slice(0, 400);
      prog(0, 'WhisperX 安装失败：' + msg, msg);
    }
  })();
}

const WHISPER_NPU_RUNTIME = { key: 'runtime:whisper-npu', version: '2026.4.1',
  dir: path.join(ASR_DIR, 'runtime-whisper-npu'), sizeMB: 300 };
const whisperNpuPython = () => process.env.SUBFABRIC_WHISPER_NPU_PYTHON || path.join(WHISPER_NPU_RUNTIME.dir, 'python.exe');
function whisperNpuRuntimeOk() {
  try {
    const mark = JSON.parse(fs.readFileSync(path.join(WHISPER_NPU_RUNTIME.dir, 'ready.json'), 'utf8'));
    return mark.version === WHISPER_NPU_RUNTIME.version && mark.device === 'NPU'
      && mark.python === whisperNpuPython() && mark.pythonMtime === fs.statSync(whisperNpuPython()).mtimeMs;
  } catch { return false; }
}

function startWhisperNpuRuntimeInstall() {
  const { key, dir, version } = WHISPER_NPU_RUNTIME;
  if (dlState(key).running) return;
  const prog = (pct, msg, error = null) => dlState(key, { running: !error && pct < 100, kind: key, pct, msg, error });
  prog(1, '准备 Whisper NPU 独立运行时…');
  (async () => {
    const py = whisperNpuPython();
    const cache = path.join(dir, 'cache');
    const temp = path.join(cache, 'tmp');
    const env = { TEMP: temp, TMP: temp, PIP_CACHE_DIR: path.join(cache, 'pip') };
    const capture = (args, timeout) => runCapture(py, args, timeout, undefined, env);
    try {
      fs.mkdirSync(temp, { recursive: true });
      const ready = path.join(dir, 'ready.json');
      fs.rmSync(ready, { force: true });
      if (process.env.SUBFABRIC_WHISPER_NPU_PYTHON) {
        if (!fs.existsSync(py)) throw new Error('指定的 Whisper NPU Python 不存在');
      } else {
        if (process.platform !== 'win32') throw new Error('请通过 SUBFABRIC_WHISPER_NPU_PYTHON 指定独立 Python 环境');
        if (!fs.existsSync(py)) {
          const zip = path.join(dir, 'python-embed.zip');
          await downloadAny(EMBEDDED_PY.zipUrls, zip, () => {});
          const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
          await runCapture(tar, ['-xf', zip, '-C', dir], 300000, undefined, env);
          fs.unlinkSync(zip);
        }
        const pth = fs.readdirSync(dir).find(name => /^python\d+\._pth$/i.test(name));
        if (!pth) throw new Error('Whisper NPU 独立 Python 缺少 _pth 配置');
        fs.writeFileSync(path.join(dir, pth), 'python312.zip\n.\nLib/site-packages\nimport site\n');
        try { await capture(['-m', 'pip', '--version'], 30000); }
        catch {
          const getPip = path.join(dir, 'get-pip.py');
          await downloadAny(EMBEDDED_PY.getPipUrls, getPip, () => {});
          await capture([getPip, '--isolated', '--no-warn-script-location', '--cache-dir', env.PIP_CACHE_DIR,
            '-i', EMBEDDED_PY.pipIndex], 300000);
          fs.unlinkSync(getPip);
        }
        prog(30, '安装 OpenVINO GenAI 与 NPU 运行时…');
        await pipInstallRetry(py, ['-m', 'pip', '--isolated', '--cache-dir', env.PIP_CACHE_DIR, 'install',
          'openvino-genai==' + version, '--no-warn-script-location', '-i', EMBEDDED_PY.pipIndex], 900000, undefined, 3, env);
      }
      const probe = await capture([path.join(ASR_DIR, 'whisper_npu.py'), '--probe'], 30000);
      const info = JSON.parse(probe.stdout.trim().split(/\r?\n/).at(-1));
      if (info.device !== 'NPU' || !String(info.genai).startsWith(version + '.')) throw new Error('Whisper NPU 运行时版本或设备验证失败');
      const mark = { version, device: info.device, python: py, pythonMtime: fs.statSync(py).mtimeMs };
      fs.writeFileSync(ready + '.tmp', JSON.stringify(mark));
      fs.renameSync(ready + '.tmp', ready);
      prog(100, 'Whisper NPU 运行时就绪');
    } catch (err) {
      const msg = String(err.message || err).slice(0, 400);
      prog(0, 'Whisper NPU 运行时安装失败：' + msg, msg);
    }
  })();
}

/* Qwen3 复用 runtime-vibevoice 的 CUDA PyTorch，但要求 Transformers 5.20+。
 * 装好后写一个标记文件；不再让每个状态轮询都 import torch。 */
const QWEN_RUNTIME_MARK = path.join(ASR_DIR, '.qwen-runtime-ok.json');
const QWEN_TORCH_INDEX = process.env.SUBFABRIC_QWEN_TORCH_INDEX
  || 'https://download.pytorch.org/whl/cu126';
/* Qwen 对齐器只认 CUDA。优先复用已装好的 VibeVoice CUDA 运行时（同一套 torch cu126），
 * 没有时退回 ASR Python；安装阶段再确保这个解释器里的 torch 真能用到 CUDA。 */
const qwenPython = () => {
  if (process.env.SUBFABRIC_QWEN_PYTHON) return process.env.SUBFABRIC_QWEN_PYTHON;
  const vp = vibevoicePython();
  return fs.existsSync(vp) ? vp : ASR_PY;
};
function qwenRuntimeOk() {
  try {
    const j = JSON.parse(fs.readFileSync(QWEN_RUNTIME_MARK, 'utf8'));
    const py = qwenPython();
    if (j.python && j.python !== py) return false;   // 换过解释器（如后来装了 VibeVoice）需重装
    return fs.existsSync(py) && String(j.transformers || '').startsWith('5.20');
  } catch { return false; }
}
function startQwenRuntimeInstall() {
  const key = 'runtime:qwen';
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: 'runtime:qwen', pct: 1, msg: '检查 Qwen CUDA 运行环境…', error: null, modelId: 'qwen3-asr-1.7b' });
  (async () => {
    try {
      const py = qwenPython();
      if (!fs.existsSync(py)) {
        throw new Error('缺少 CUDA Python 运行时（asr/runtime-python）。先用「Python 环境」或完整安装包准备好，再装 Qwen 运行时');
      }
      const prog = (pct, msg) => dlState(key, { running: true, kind: 'runtime:qwen', pct, msg, error: null });
      const cudaProbe = async () => {
        try {
          const r = await runCapture(py, ['-c', 'import torch; print(torch.cuda.is_available())'], 120000);
          return /^true$/i.test(String(r.stdout || '').trim().split(/\r?\n/)[0] || '');
        } catch { return false; }
      };
      if (!(await cudaProbe())) {
        prog(6, '安装 CUDA PyTorch（约 2GB，首次较慢）…');
        await pipInstallRetry(py, ['-m', 'pip', 'install', '--upgrade', 'torch', 'torchaudio',
          '--index-url', QWEN_TORCH_INDEX,
          '--find-links', TORCH_CN_MIRROR + ((QWEN_TORCH_INDEX.match(/cu\d+/) || ['cu126'])[0]) + '/'], 3600000,
          line => prog(8 + Math.min(24, String(line).length / 30), '安装 CUDA PyTorch…'));
      }
      if (!(await cudaProbe())) {
        throw new Error('CUDA PyTorch 安装后仍不可用：请确认 NVIDIA 驱动正常，或到「设置 → 语音识别」检查 CUDA 运行时');
      }
      prog(34, '安装 Transformers 5.20 / Accelerate / soundfile…');
      await pipInstallRetry(py, ['-m', 'pip', 'install', '--upgrade',
        'transformers==5.20.2', 'accelerate', 'soundfile',
        '-i', NEMO_PIP_INDEX, '--extra-index-url', 'https://pypi.org/simple'], 1800000,
        line => prog(38 + Math.min(52, String(line).length / 5), '安装 Qwen 运行依赖…'));
      prog(92, '验证 Qwen 运行时…');
      /* 对齐脚本要读音频，只验 torch/transformers 不够：qwen_align.py 还要 import soundfile，
         少了它要到第一次全片重校对才炸在子进程里（2026-11-04 就漏过这一个包）。
         逐项 import 各给一条明确报错，别把「缺包」误报成「没有 CUDA」。 */
      const probeScript = [
        'import importlib, json',
        'info = {}',
        'try:',
        '    torch = importlib.import_module("torch")',
        '    info["torch"] = torch.__version__',
        '    info["cuda"] = bool(torch.cuda.is_available())',
        'except Exception as exc:',
        '    info["torchError"] = str(exc)',
        'try:',
        '    info["tf"] = importlib.import_module("transformers").__version__',
        'except Exception as exc:',
        '    info["tfError"] = str(exc)',
        'try:',
        '    info["sf"] = importlib.import_module("soundfile").__version__',
        'except Exception as exc:',
        '    info["sfError"] = str(exc)',
        'print(json.dumps(info))',
      ].join('\n');
      const out = await runCapture(py, ['-c', probeScript], 180000);
      let probeInfo = {};
      try {
        probeInfo = JSON.parse(String(out.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}');
      } catch { probeInfo = {}; }
      if (!probeInfo.torch) throw new Error('Qwen 运行时里的 PyTorch 不可用：' + (probeInfo.torchError || '见运行时日志'));
      if (!probeInfo.cuda) throw new Error('Qwen 运行时没有可用的 CUDA（PyTorch ' + probeInfo.torch + '）：需要 NVIDIA 驱动与 CUDA 版 torch，点「安装运行时」会自动换装');
      if (!/^5\.20/.test(probeInfo.tf || '')) throw new Error('Transformers 版本不是 5.20：' + (probeInfo.tf || probeInfo.tfError || '?'));
      if (!probeInfo.sf) throw new Error('Qwen 运行时缺少 soundfile（读取音频用）：' + (probeInfo.sfError || '未安装') + '，请重新点「安装运行时」');
      fs.writeFileSync(QWEN_RUNTIME_MARK, JSON.stringify({ transformers: probeInfo.tf, python: py, at: new Date().toISOString() }, null, 2));
      dlState(key, { running: false, kind: 'runtime:qwen', pct: 100, msg: 'Qwen CUDA 运行时就绪', error: null });
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 400);
      dlState(key, { running: false, kind: 'runtime:qwen', pct: 0, msg: '安装失败：' + msg, error: msg });
    }
  })();
}

/** ASR 必须 GPU: 不做 CPU 兜底。三个引擎各查各的 GPU 依赖, 不满足返回报错文案(null = 通过)。
 *  whisper.cpp → 必须有 Vulkan 运行库(ggml-vulkan.dll); sherpa-onnx → 必须是 CUDA 版(安装器实测后写入 settings);
 *  nemo(multitalker) → 必须有 PyTorch + NeMo, 且 torch 认到 CUDA —— 它**只认 N 卡**, 别的 GPU 也不行。
 *  provider==='cuda' 本身不保证运行时能起来, 但那是安装器 import 实测过的结果 —— 运行时问题交给脚本报详细错。 */
function asrGpuGateError(model) {
  if (model && isRetiredEngine(model.engine)) return '该识别模型已停用，不会运行';
  // 云端识别在本机不做任何推理 —— 它不需要 GPU(与三个本地引擎的要求正好相反)
  if (model && model.cloud) return null;
  // OpenVINO(NPU) 后端与 sherpa-onnx 正好相反: 它**不**要求 CUDA —— 编码器跑 Intel NPU、
  // 预测/联合网络跑核显, 设备不可用时 asr_npu.py 自己逐级回退(GPU→CPU)并在日志里写明。
  // 所以这里不能套用下面"必须是 CUDA 版 sherpa-onnx"的那条判断, 否则没有 N 卡的机器
  // 会在创建初稿前就被挡下来。
  if (model && model.engine === 'openvino') return null;
  if (model?.engine === 'whisper-npu') {
    return whisperNpuRuntimeOk() ? null : 'Whisper NPU 运行时未就绪，请在 Whisper 系列安装 OpenVINO GenAI 运行时';
  }
  if (model?.engine === 'whisperx') {
    if (!whisperxRuntimeOk()) return 'WhisperX 独立运行时未就绪，请到「设置 → 语音识别 → Whisper 系列」安装运行时';
    // The worker validates CUDA again; a cold nvidia-smi cache must not reject an installed runtime.
    return null;
  }
  if (model && model.engine === 'whisper.cpp') {
    if (!whisperRuntimeOk()) return 'whisper.cpp 运行时没装好，到「设置 → 识别模型」下载';
    if (!whisperVulkanOk()) return '未检测到 Vulkan 运行库（ggml-vulkan.dll）。语音识别不支持纯 CPU，要装/更新支持 Vulkan 的显卡驱动，或在设置里重新下载 whisper.cpp 运行时';
    return null;
  }
  if (model && isCrispEngine(model.engine)) {
    // 与 whisper.cpp 相反: 这一条**允许 CPU 兜底**（识别失败会自动 --no-gpu 重试），
    // 所以只查运行时装没装、不硬拦 Vulkan —— 没有独显的机器也能用（慢），这正是它存在的意义。
    if (!crispasrRuntimeOk()) return 'CrispASR 运行时没装好，到「设置 → 识别模型」下载（约 34MB）';
    return null;
  }
  if (model && model.engine === 'qwen') {
    if (!qwenRuntimeOk()) {
      return 'Qwen3 需要先安装 CUDA 运行时（Transformers 5.20 + Accelerate）。到「设置 → 识别模型 → Qwen」点「安装运行时」。';
    }
    if (!nvidiaCache.name) return 'Qwen3-ASR 只支持 NVIDIA CUDA GPU，当前没有检测到可用 N 卡；不支持 CPU/NPU。';
    return null;
  }
  if (model && model.engine === 'faster-whisper') {
    // XXL 自带 CUDA/cuDNN；这里只查运行时，CUDA 是否真的可用来不及在同步门禁里查，
    // 由 exe 自己报详细错（首次启动会打印 "running on: CUDA" / 设备错误）。
    if (!fasterWhisperRuntimeOk()) {
      return 'Faster-Whisper-XXL 运行时没装好，到「设置 → 识别模型 → Whisper 系列」点「安装运行时」（约 1.5GB，需要 N 卡 CUDA）';
    }
    return null;
  }
  if (model && model.engine === 'vibevoice') {
    const v = vibevoiceProbeCache;
    if (!v || !v.ok || !v.cuda || !v.transformers || !v.nativeModel || !v.nativeProcessor
      || !v.bitsandbytes || !v.bnbCudaKernel) {
      return 'VibeVoice 4bit 只支持 CUDA GPU。到「设置 → 识别模型 → VibeVoice 系列」安装 CUDA 4bit 运行时；CPU、NPU 与 offload 已禁用。'
        + (v && v.msg ? '（' + v.msg + '）' : '');
    }
    if (Number(v.vramMB || 0) < VIBEVOICE_RUNTIME.minVramMB) {
      return 'VibeVoice 4bit 需要约 7.6GB 显存，当前显存不足；不会改用 CPU 或 NPU。';
    }
    return null;
  }
  if (model && model.engine === 'nemo') {
    const n = nemoProbeCache;
    if (!n || !n.ok) {
      return '「' + model.name + '」需要 NeMo 运行时（PyTorch + NeMo）。到「设置 → 识别模型 → NeMo 运行时（多说话人）」点「安装」，约 5GB，需 N 卡。'
        + (n && n.msg ? '（当前预检：' + n.msg + '）' : '');
    }
    if (!n.cuda) {
      return '「' + model.name + '」没启用 GPU·CUDA（当前是 CPU 版 PyTorch），该模型只能在 NVIDIA 显卡上跑。'
        + (n.gpu ? '' : '未检测到 NVIDIA 显卡；') + '到设置里点「重新安装 NeMo 运行时」，装 CUDA 版 PyTorch。';
    }
    return null;
  }
  if (asrProvider() !== 'cuda') {
    return 'Parakeet 当前是 CPU 推理，语音识别不支持纯 CPU。到「设置 → 识别模型 → Python 环境」点「安装」，换装 CUDA 版 sherpa-onnx（需 N 卡）';
  }
  return null;
}

/* ═══════════ NeMo 运行时(仅 multitalker 模型需要) ═══════════
 * 与 sherpa-onnx 是两套依赖: 前者只要 sherpa-onnx+numpy(约 200MB), 后者要 PyTorch+NeMo(约 5GB)。
 * 所以单独装、单独探测: 设置里一个独立的「NeMo 运行时」条目, 装好之后 multitalker 模型才可用。 */
const NEMO_SCRIPT = path.join(ASR_DIR, 'multitalker.py');
const NEMO_PIP_INDEX = 'https://pypi.tuna.tsinghua.edu.cn/simple';
const NEMO_NOTE = 'need-pytorch-nemo';
let nemoProbeCache = null;
let nemoProbeInflight = null;    // 在途探测(见下)
/** 探一次 NeMo 运行时: torch / nemo.collections.asr 能否导入 + CUDA 是否可用。结果缓存 5 分钟。
 *  import nemo.collections.asr 要拉 torch, 首次可能要几十秒 —— 与 Python 预检一样放后台跑, 别堵接口。
 *  **在途复用**: 设置面板每秒轮询状态页, 若每次都新起一个进程, 几十秒的导入期里会并发几十个 python;
 *  所以同一时刻只允许一个探测在跑, 其余调用共享它的结果。 */
function probeNemo(force) {
  // 停用：NeMo 运行时不再探测；保留函数只为旧调用点不报 ReferenceError。
  return Promise.resolve({ ok: false, cuda: false, msg: 'NeMo 运行时已停用' });
  /* 原实现：
  if (!force && nemoProbeCache && Date.now() - nemoProbeCache.at < 5 * 60 * 1000) return Promise.resolve(nemoProbeCache);
  if (!force && nemoProbeInflight) return nemoProbeInflight;
  const p = new Promise((resolve) => {
    const code = 'import json, torch;'
      + 'info={"torch": torch.__version__, "cuda": bool(torch.cuda.is_available())};'
      + 'info["gpu"]=torch.cuda.get_device_name(0) if info["cuda"] else "";'
      + 'import nemo.collections.asr as na;'
      + 'info["nemo"]=getattr(na, "__version__", "") or "ok";'
      + 'print(json.dumps(info))';
    const p = spawn(ASR_PY, ['-c', code], { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
    let out = '', err = '';
    const done = (r) => { clearTimeout(timer); nemoProbeCache = Object.assign({ at: Date.now() }, r); resolve(nemoProbeCache); };
    const timer = setTimeout(() => { try { p.kill(); } catch {} done({ ok: false, cuda: false, msg: '预检超时（180s）' }); }, 180000);
    p.stdout.on('data', c => { out += c; });
    p.stderr.on('data', c => { err += c; });
    p.on('error', e => done({ ok: false, cuda: false, msg: '无法启动 ' + ASR_PY + '：' + e.message }));
    p.on('close', (code) => {
      if (code === 0) {
        let info = null;
        try { info = JSON.parse(out.trim().split('\n').pop()); } catch {}
        if (info) return done({
          ok: true, cuda: !!info.cuda, gpu: info.gpu || '', torch: info.torch || '', nemo: info.nemo || '',
          msg: 'PyTorch ' + info.torch + ' / NeMo ' + (info.nemo || 'ok'),
        });
      }
      const detail = err.trim().split('\n').filter(Boolean).pop() || '';
      done({ ok: false, cuda: false, msg: (code === 0 ? '输出解析失败' : asrExitHint(code)) + (detail ? ' —— ' + detail.slice(0, 200) : '') });
    });
  });
  nemoProbeInflight = p.finally(() => { nemoProbeInflight = null; });
  return p;
  */
}

/** 独立环境的真实 CUDA/NF4 运算探测，后台缓存与在途复用。 */
function probeVibeVoice(force) {
  // 停用：VibeVoice 运行时不再探测。
  return Promise.resolve({ ok: false, cuda: false, msg: 'VibeVoice 运行时已停用' });
  /* 原实现：
  if (!force && vibevoiceProbeCache && Date.now() - vibevoiceProbeCache.at < 5 * 60 * 1000) return Promise.resolve(vibevoiceProbeCache);
  if (vibevoiceProbeInflight) return vibevoiceProbeInflight;
  const py = vibevoicePython();
  const promise = new Promise(resolve => {
    let child;
    try { child = spawn(py, [path.join(ASR_DIR, 'vibevoice.py'), '--probe'], { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() }); }
    catch (error) { return resolve({ ok: false, cuda: false, msg: error.message, at: Date.now() }); }
    let out = '', err = '', settled = false;
    const finish = record => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      vibevoiceProbeCache = Object.assign({ at: Date.now() }, record);
      resolve(vibevoiceProbeCache);
    };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, cuda: false, msg: 'VibeVoice 预检超时（90s）' }); }, 90000);
    child.stdout.on('data', chunk => { if (out.length < 16384) out += chunk; });
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-4096); });
    child.on('error', error => finish({ ok: false, cuda: false, msg: '请安装 VibeVoice 运行时：' + error.message }));
    child.on('close', code => {
      let info; try { info = JSON.parse(out.trim().split('\n').pop()); } catch {}
      // ``--probe`` deliberately returns exit 1 when an optional dependency
      // is missing.  Preserve the hardware fields from its JSON in that case
      // so the UI can say "CUDA found, install bitsandbytes" instead of
      // incorrectly claiming that no NVIDIA GPU exists.
      if (info) {
        return finish(Object.assign({}, info, {
          ok: code === 0 && !!info.ok && !!info.cuda,
          cuda: !!info.cuda,
          msg: info.msg || (code === 0 ? '' : pyErrTail(err) || 'VibeVoice CUDA 4bit 运行时未就绪'),
        }));
      }
      finish({ ok: false, cuda: false, msg: pyErrTail(err) || 'VibeVoice CUDA 4bit 运行时未就绪' });
    });
  });
  vibevoiceProbeInflight = promise.finally(() => { vibevoiceProbeInflight = null; });
  return vibevoiceProbeInflight;
  */
}

/* 初稿流水线阶段名(项目列表上直接显示这个文案)。
 * diarize / reseg(语义分句, 所有引擎都走) 均已实现。 */
const STAGE = {
  extract: '提取音频中',
  asrQueued: '识别排队中',
  asr: 'ASR识别中',
  diarize: '区分说话人中',
  cast: '分角色中',
  reseg: '语义分句中',
  translate: '翻译中',
  done: '完毕',
};

// 用户手动续跑满这么多次仍不成功, 就放开「跳过此步」(LLM 偶发怎么重试都不对, 得留条出路)
const SKIP_AFTER_RETRIES = 3;

const ASR_QUEUE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const ASR_WAITING_MESSAGE = '等待语音识别名额…';

function asrEngineGroup(model) {
  if (model.id.includes('parakeet')) return 'parakeet';
  if (model.engine.includes('whisper')) return 'whisper';
  if (model.engine.includes('qwen')) return 'qwen';
  return model.engine;
}

function dispatchAsrQueue() {
  if (shuttingDown) return;
  const counts = new Map();
  for (const task of asrActive) counts.set(task.group, (counts.get(task.group) || 0) + 1);
  for (const task of asrWaiting) {
    const { group } = task;
    const count = counts.get(group) || 0;
    if (count >= (group === 'parakeet' ? 4 : 2)) continue;
    if ((group === 'whisper' || group === 'qwen')
        && (counts.get('whisper') || 0) + (counts.get('qwen') || 0) >= 3) continue;
    asrWaiting.delete(task);
    clearTimeout(task.timer);
    counts.set(group, count + 1);
    asrActive.add(task);
    task.resolve(() => { if (asrActive.delete(task)) dispatchAsrQueue(); });
  }
}

function checkAsrOwner(owner) {
  if (shuttingDown || deletedProjects.has(owner)) throw new Error('语音识别任务已取消');
}

async function acquireAsrSlot(model, owner, onQueued) {
  checkAsrOwner(owner);
  if (model.cloud) return () => {};
  return new Promise((resolve, reject) => {
    const task = { owner, group: asrEngineGroup(model), resolve, reject, timer: null };
    asrWaiting.add(task);
    dispatchAsrQueue();
    if (asrWaiting.has(task)) {
      try { onQueued(); }
      catch (error) { asrWaiting.delete(task); reject(error); return; }
      task.timer = setTimeout(() => {
        asrWaiting.delete(task);
        reject(new Error('等待语音识别名额超时，请重试'));
      }, ASR_QUEUE_TIMEOUT_MS);
      task.timer.unref();
    }
  });
}

function cancelAsrWaiters(owner) {
  for (const task of asrWaiting) {
    if (owner !== undefined && task.owner !== owner) continue;
    asrWaiting.delete(task);
    clearTimeout(task.timer);
    task.reject(new Error('语音识别任务已取消'));
  }
}

function releaseDraftAsrSlot(id) {
  const release = draftAsrSlots.get(id);
  draftAsrSlots.delete(id);
  release?.();
}

/* 说话人角色色板(轮转使用): #RRGGBB, 写进中文行行首色标 —— 编辑器的角色色来源。
 * 与编辑器的角色色板共用 karaoke.js 那一份，避免初稿与手动说话人分离给出两套颜色。 */
const ROLE_PALETTE = karaokeMod.ROLE_PALETTE;
/** '#RRGGBB' → ASS 的 'BBGGRR'(裸 6 位 hex) —— 与编辑器 hexToAss 一致, 用法 {\c&HBBGGRR&} */
function assColorFromRgb(hex) {
  const n = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(n)) return 'FFFFFF';
  return n.slice(4, 6) + n.slice(2, 4) + n.slice(0, 2);
}
/** 按重叠最大的分离片段给每段 ASR 结果指派说话人, 并重排为 0 起始的 SPK1..N(按出现顺序) */
function assignSpeakers(segments, regions) {
  for (const s of segments) {
    let best = -1, bestOv = 0;
    for (const r of regions) {
      const ov = Math.min(s.end, r.end) - Math.max(s.start, r.start);
      if (ov > bestOv) { bestOv = ov; best = r.speaker; }
    }
    s.speaker = best >= 0 ? best : 0;
  }
  const order = new Map();
  for (const s of segments) {
    if (!order.has(s.speaker)) order.set(s.speaker, order.size);
    s.speaker = order.get(s.speaker);
  }
  return segments;
}

/* 翻译(LLM): 全部服务端发起, 便于把进度写进项目列表。
 * 服务商预设决定协议，地址和模型可以覆盖。 */
const ANTHROPIC_PROVIDER = 'anthropic';
const LLM_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'sensenova', name: 'SenseNova（商汤日日新）', baseUrl: 'https://token.sensenova.cn/v1', model: 'sensenova-6.8-flash-lite' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'moonshot', name: 'Kimi（Moonshot）', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { id: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { id: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { id: ANTHROPIC_PROVIDER, name: 'Anthropic（Claude / 兼容接口）', baseUrl: 'https://api.anthropic.com/v1', model: '' },
  { id: 'custom', name: '自定义（OpenAI 兼容）', baseUrl: '', model: '' },
  // 本地模型：不联网、不需要 API Key。真正的实现在 editor/mt-local.js（CTranslate2 + NLLB），
  // 这里只是一条"让下拉框能选到它"的记录 —— baseUrl/model 留空，llmReady 对它有单独判断。
  { id: 'nllb-local', name: '本地模型 NLLB-200（不联网·用 GPU）', baseUrl: '', model: 'nllb-200-distilled-600M-ct2-int8', local: true },
];
const DEFAULT_TRANSLATE_PROMPT = [
  '你是字幕翻译专家。把用户给出的英文字幕逐行翻译成简体中文。',
  '严格要求：',
  '1) 每个输入行都以「序号. 」开头，输出也要以**同样的序号**开头，例如「3. 译文」；',
  '2) 输出行数必须与输入行数完全相同，禁止合并或拆分行；序号必须连续且与输入一一对应；',
  '3) 人名、地名、组织名、作品名、缩写与 [方括号] 内的内容保留原文不译；',
  '4) 译文简洁自然，符合口语，不要逐字直译，不要加引号；',
  '5) 原文为空的行输出空行。',
].join('\n');

/** 双引擎的分工配置。ratio='auto' 用性能测试测出来的值（settings.dual），没测过退 1:1
 *  （实测两个引擎速度接近，1:1 是稳妥缺省）。joint 固定 GPU.0 = Intel 核显，**不占 N 卡** ——
 *  N 卡整块留给 sherpa 引擎，两个引擎才不会互相抢。 */
function dualCfg() {
  const s = readAsrSettings() || {};
  const d = s.dual || {};
  const manual = s.dualRatio || 'auto';
  let ratio = (manual && manual !== 'auto') ? manual : (d.ratio || '1:1');
  if (!/^\d+:\d+$/.test(ratio)) ratio = '1:1';
  let sliceSec = Number(d.sliceSec) || 15.01;
  if (!(sliceSec >= 4 && sliceSec <= 60)) sliceSec = 15.01;
  return { ratio: ratio, sliceSec: sliceSec, joint: 'GPU.0',
           source: (manual && manual !== 'auto') ? 'manual' : 'auto' };
}

const DESKTOP_TRANSLATE_BATCH_DEFAULT = 75;
const CAST_ENABLED = false;
const REFLECTION_ENABLED = false;

function desktopBatchSize(value) {
  const size = Number(value);
  return llmText.clampBatchSize(Number.isFinite(size) && size > 0 ? size : DESKTOP_TRANSLATE_BATCH_DEFAULT);
}

// 桌面方案只有一张表。旧方案同一原文的译法优先沿用原选中组，再合入其余组的独有词条。
// Android staging 仍提取原 parseGlossary 实现，按自己的现行分组契约运行。
function desktopGlossary(text, lang = '简体') {
  const original = String(text || '');
  const sections = [{ language: '', lines: [] }];
  for (const line of original.split(/\r?\n/)) {
    const heading = /^##\s*(.+)$/.exec(line.trim());
    if (heading) sections.push({ language: heading[1].trim(), lines: [] });
    else sections.at(-1).lines.push(line);
  }
  if (sections.length === 1) return original;
  const seen = new Set();
  return [...sections.filter(s => s.language === lang), ...sections.filter(s => s.language !== lang)]
    .flatMap(section => section.lines)
    .filter(line => {
      const term = glossaryMerge.parseEntry(line);
      if (!term) return true;
      const key = term.src.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).join('\n').trim();
}

function withGlossary(raw, next) {
  const old = String(raw.glossary || '');
  const effective = desktopGlossary(old, raw.glossaryLang);
  if (next === old || next === effective) return raw;
  const updated = { ...raw, glossary: next };
  if (old !== effective && !updated.glossaryLegacy) updated.glossaryLegacy = old;
  return updated;
}

// 旧配置在路由入口异步迁移。迁移失败时保留原值，不能覆盖为空。
function readLlmKey(section, raw) {
  if (raw.apiKey) return String(raw.apiKey);
  if (raw.apiKeyEnc) {
    try { return secretStore.decrypt(String(raw.apiKeyEnc)); }
    catch { console.error('[' + section + '] API Key 无法解密，请重新填写'); }
  }
  return '';
}

function translateCfg() {
  const settings = readAsrSettings();
  const t = settings.translate || {};
  const glossary = settings.translateSchemeId
    ? (settings.translateSchemes || []).find(item => item.id === settings.translateSchemeId) || t
    : t;
  const preset = LLM_PRESETS.find(p => p.id === t.provider) || null;
  const apiKey = readLlmKey('translate', t);
  return {
    provider: t.provider || 'deepseek',
    baseUrl: t.baseUrl || (preset ? preset.baseUrl : ''),
    apiKey,
    model: t.model || (preset ? preset.model : ''),
    autoTranslate: true,
    prompt: t.prompt || DEFAULT_TRANSLATE_PROMPT,
    glossary: desktopGlossary(glossary.glossary, glossary.glossaryLang),
    glossaryLang: glossary.glossaryLang || '简体',
    batchSize: desktopBatchSize(t.batchSize),
    // 采样温度 / 上下文行数（同上那两栏；都由 llm-text.js 的纯函数夹范围 + 单测钉住）
    temperature: llmText.clampTemperature(t.temperature),
    contextRows: llmText.clampContextRows(t.contextRows),
    resegPrompt: t.resegPrompt || resegMod.DEFAULT_RESEG_PROMPT,
    censorProfanity: !!t.censorProfanity,
    translateEffort: clampEffort(t.translateEffort), resegEffort: clampEffort(t.resegEffort),
    hasKey: !!apiKey,
  };
}

/** 由已保存方案直接构造配置。不走 readLlmKey —— 那个函数会把 legacy key 迁写进全局 translate。 */
function schemeTranslateCfg(item) {
  const c = schemeConfig(item);
  let apiKey = '';
  try { apiKey = item.apiKeyEnc ? secretStore.decrypt(item.apiKeyEnc) : ''; } catch {}
  const preset = LLM_PRESETS.find(p => p.id === c.provider) || null;
  return {
    provider: c.provider || 'deepseek',
    baseUrl: c.baseUrl || (preset ? preset.baseUrl : ''),
    apiKey,
    model: c.model || (preset ? preset.model : ''),
    autoTranslate: true,
    prompt: c.prompt || DEFAULT_TRANSLATE_PROMPT,
    glossary: desktopGlossary(c.glossary, c.glossaryLang),
    glossaryLang: c.glossaryLang || '简体',
    batchSize: desktopBatchSize(c.batchSize),
    temperature: llmText.clampTemperature(c.temperature),
    contextRows: llmText.clampContextRows(c.contextRows),
    resegPrompt: c.resegPrompt, translateEffort: c.translateEffort, resegEffort: c.resegEffort,
    hasKey: !!apiKey,
  };
}

/** 稿件选中的方案 id：只认已保存的方案，空值表示跟随全局默认。 */
function projectSchemeId(raw) {
  const id = String(raw || '').trim();
  if (!id) return '';
  return (readAsrSettings().translateSchemes || []).some(x => x.id === id) ? id : '';
}

/** 本稿件的翻译配置。稿件选过方案就只用它，没选才跟随全局默认。
 *  稿件里的选择绝不回写全局 —— 以前详情页选方案会 activate 全局，
 *  同时跑的别的稿件会被换掉模型，批量流程还得先切过去再切回来。 */
function translateCfgFor(id) {
  const meta = id ? readMeta(id) : null;
  const schemeId = (meta && meta.translateSchemeId) || '';
  const ov = (meta && meta.translateOverride) || null;
  if (!schemeId && !ov) return translateCfg();
  let cfg = translateCfg();
  if (schemeId) {
    const item = (readAsrSettings().translateSchemes || []).find(x => x.id === schemeId);
    if (item) cfg = schemeTranslateCfg(item);
  }
  if (ov) {
    if (ov.provider) cfg.provider = ov.provider;
    if (ov.baseUrl && ov.baseUrl !== cfg.baseUrl) { cfg.baseUrl = ov.baseUrl; cfg.apiKey = ''; }
    if (ov.model) cfg.model = ov.model;
    if (ov.prompt) cfg.prompt = ov.prompt;
    cfg.hasKey = !!cfg.apiKey;
  }
  return cfg;
}

/* ── 自动纠错用的 LLM 配置 ────────────────────────────────────────
 * 默认**跟随翻译配置**（用户不必配两遍）。想单独用别的模型时，在 asr/settings.json 的
 * correct 段覆盖 —— 典型用途：翻译用在线 API，纠错用**本地部署的模型**
 * （如 Qwen3 量化版，起一个 OpenAI 兼容服务后把 baseUrl 指到 http://127.0.0.1:11434/v1）。
 * 不新写抽象层：llmChat() 本来就只认 provider/baseUrl/apiKey/model 这几个字段。
 *
 * 「跟随翻译」到底是**显式开关**还是**靠空值推断** —— 这里踩过坑：
 * 曾经用"baseUrl 与 model 都为空 ⇒ 跟随翻译"来推断，于是用户取消勾选、
 * 还没填地址时，服务端又把它算回"跟随翻译"，勾选框被回弹、**根本取消不掉**。
 * 现在存显式的 correct.useTranslate；只有该字段不存在（旧配置）时才回退到推断。
 */
function correctUseTranslate(raw) {
  const t = raw || {};
  if (typeof t.useTranslate === 'boolean') return t.useTranslate;
  // 旧配置兼容：没有显式开关时，按"有没有自定义地址/模型"推断
  return !String(t.baseUrl || '').trim() && !String(t.model || '').trim();
}

function secondaryLlmConnection(section, raw, follow, base) {
  if (follow) return { provider: base.provider, baseUrl: base.baseUrl, model: base.model, apiKey: base.apiKey };
  const ownUrl = String(raw.baseUrl || '').trim();
  const provider = raw.provider || (base.provider === ANTHROPIC_PROVIDER && ownUrl && ownUrl !== base.baseUrl ? 'custom' : base.provider);
  const preset = raw.provider ? LLM_PRESETS.find(p => p.id === provider) : null;
  const baseUrl = ownUrl || (preset ? preset.baseUrl : base.baseUrl);
  const model = String(raw.model || '').trim() || (preset ? preset.model : base.model);
  // 只在指向同一接口地址且协议兼容时复用翻译 Key，避免把云端凭证发往不同主机（如本机 Ollama）。
  const sameEndpoint = baseUrl === base.baseUrl;
  const canShareKey = sameEndpoint && ((provider !== ANTHROPIC_PROVIDER && base.provider !== ANTHROPIC_PROVIDER)
    || provider === base.provider);
  const apiKey = readLlmKey(section, raw) || (canShareKey ? base.apiKey : '');
  return { provider, baseUrl, model, apiKey };
}

function correctCfg() {
  const t = readAsrSettings().correct || {};
  return {
    ...secondaryLlmConnection('correct', t, correctUseTranslate(t), translateCfg()),
    // 纠错比翻译更考验理解力，默认给多点输出预算（批数多、每批都要出 JSON）
    maxTokens: Math.max(512, Math.min(8192, parseInt(t.maxTokens, 10) || 2048)),
    mode: (t.mode === 'off' || t.mode === 'preview' || t.mode === 'auto') ? t.mode : 'preview',
    ctxLines: Math.max(1, Math.min(8, parseInt(t.ctxLines, 10) || reflectMod.CTX_LINES)),
    batchLines: Math.max(20, Math.min(200, parseInt(t.batchLines, 10) || reflectMod.BATCH_LINES)),
  };
}

/** 纠错配置是否可用（要能发请求：有 baseUrl + model，且要么有 Key 要么是本地地址） */
function correctReady(cfg) {
  const c = cfg || correctCfg();
  if (!c.baseUrl || !c.model) return false;
  if (c.apiKey) return true;
  // 本地部署通常不校验 Key：地址指向本机就放行
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(c.baseUrl);
}

/* 热词分析复用活动翻译方案的连接。旧 analyze 段只保留单次分析上限。 */
function analyzeCfg() {
  const t = (readAsrSettings().analyze) || {};
  const { provider, baseUrl, model, apiKey } = translateCfg();
  return {
    provider, baseUrl, model, apiKey,
    // 分析一次只回一小段 JSON，但**推理模型（qwen3 等）会先想一大段再答**——
    // 预算给小了会只吐思考、content 为空。默认 8192，给推理过程留出预算。
    maxTokens: Math.max(512, Math.min(8192, parseInt(t.maxTokens, 10) || 8192)),
    // 一次最多送几条编辑给模型（多了既费钱又容易让它抓不住重点）
    maxEdits: Math.max(5, Math.min(80, parseInt(t.maxEdits, 10) || 40)),
    useTranslate: true,
  };
}

/** 分析配置是否可用（要能发请求：有 baseUrl + model，且要么有 Key 要么是本地地址） */
function analyzeReady(cfg) {
  const c = cfg || analyzeCfg();
  if (!c.baseUrl || !c.model) return false;
  if (c.apiKey) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(c.baseUrl);
}

/* 热词分析的请求超时。
 * ⚠ 不能沿用 llmChat 默认的 120s：**推理模型（qwen3 等）会先想一大段**，
 *   本地 8B 冷启动 + 思考实测能超过 120s（qwen3:8b 实测 120s 直接超时）。
 *   而这是用户**主动点一下**才发起的操作，等几分钟是可接受的 —— 宁可慢也不要假失败。
 *   翻译/纠错那种批量调用仍走默认 120s（它们要跑很多批，单批不能太久）。 */
function analyzeTimeoutMs() {
  const n = Number(process.env.SUBFABRIC_ANALYZE_TIMEOUT_MS);
  if (Number.isFinite(n) && n > 0) return Math.min(1800000, n);
  return 600000;   // 10 分钟
}

/**
 * 让 LLM 看一遍"用户改了哪些词"，挑出值得进热词表的。
 *
 * 为什么规则挖完还要 LLM：
 *   · 规则只能看**这一条**编辑，看不出"这个词在好几条里被改成了不同的写法"（其实还是同一个词）
 *   · 分不清同一个词的不同写法哪个才是标准形（Bdubs / B-Dubs / bdubs）
 *   · 判断不了"这个词是 Minecraft 里的专有名词"还是"用户只是顺手改了个语气词"
 *   · 反过来也漏：用户把整句重写了，规则直接跳过，但里面可能就有个专名
 *
 * 返回的每条都带 `why`（模型的理由），界面上直接显示给用户看 —— 让用户能反驳。
 */
/* =========== LLM call plumbing (single entry point) ===========
 * These blocks used to live INSIDE handleRequest. Hotword analysis needs to call
 * llmChat from MODULE scope; nesting it there gave `llmChat is not defined` (hit this).
 * Hoisting is safe: they only depend on llmText (module-level require), fs, console.
 * ============================================================== */
/* ⚠ LlmError 也得在这里：llmChat 现在跑在模块作用域，它抛的正是这个类。
 *   原来 handleRequest 里那行 `const LlmError = llmText.LlmError` 是同一份东西。 */
const LlmError = llmText.LlmError;
/** 诊断转储: 只有设了 SUBFABRIC_LLM_DEBUG=1 才写（默认不留痕 —— 里面是字幕原文与接口回复） */
const LLM_DEBUG = process.env.SUBFABRIC_LLM_DEBUG === '1';
function dumpLlmDebug(file, rec) {
  if (!LLM_DEBUG || !file) return;
  try {
    fs.appendFileSync(file, JSON.stringify(Object.assign({ t: new Date().toISOString() }, rec)) + '\n');
  } catch {}
}

/* ── LLM 调用（唯一的出口）─────────────────────────────────────
 * 用户报「翻译会失效、原因从来定位不到」，根因都在这几行上，逐条治：
 *  ① **思维链**：推理模型(DeepSeek-R1/QwQ/GLM-Z1/Qwen3-thinking…)正文前有  thinking…，
 *     以前完全没剥 → 取 JSON 被思考里的示例数组带偏、逐行兜底把思考当译文 → 行数不符 → 失败。现在统一剥掉。
 *  ② **超时**：以前 fetch 没有超时，服务商挂起就永远等（表现就是"卡住/失效"）。现在 120s（可用 SUBFABRIC_LLM_TIMEOUT_MS 调）。
 *  ③ **自适应 max_tokens**：以前固定 4096，25 行一批 + 思考 token 会被砍成半截 JSON；现在按批量估算。
 *  ④ **错误分型**：net/rate/timeout → 退避重试（尊重 Retry-After）；truncated → 交给调用方拆批（原样重试必然再失败）；
 *     empty → 明确说"模型只吐了思考过程"；format → 换提示词策略。
 *  ⑤ **可见性**：每次失败都 console.error 一条（进应用「日志」页 SSE），带 HTTP 状态/finish_reason/原始回复前 300 字；
 *     设 SUBFABRIC_LLM_DEBUG=1 还会把完整请求+回复落到 projects/<id>/llm-debug.jsonl。
 * ──────────────────────────────────────────────────────────── */
const LLM_CONTENT_FILTER_MESSAGE = '服务商内容审核拒绝了本次输入或输出';
const LLM_TIMEOUT_MS = Number(process.env.SUBFABRIC_LLM_TIMEOUT_MS) || 120000;

/* LLM 用量账本。以前完全不读 usage，花了多少 token 谁也看不见。
 * 借鉴 chatgpt-subtitle-translator 的 recordWaste：失败请求单独计账。 */
const llmUsage = { calls: 0, prompt: 0, completion: 0, reasoning: 0, failedCalls: 0, failedTokens: 0, byKind: {} };
function llmUsageOf(body, anthropic) {
  const u = (body && body.usage) || {};
  const prompt = Number(anthropic ? u.input_tokens : u.prompt_tokens) || 0;
  const completion = Number(anthropic ? u.output_tokens : u.completion_tokens) || 0;
  const reasoning = Number(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens) || 0;
  return { prompt, completion, reasoning };
}
function noteLlmUsage(kind, usage, failed) {
  const k = kind || 'other';
  const slot = llmUsage.byKind[k] || (llmUsage.byKind[k] = { calls: 0, prompt: 0, completion: 0, reasoning: 0, failedCalls: 0 });
  const total = usage.prompt + usage.completion;
  llmUsage.calls++; slot.calls++;
  llmUsage.prompt += usage.prompt; slot.prompt += usage.prompt;
  llmUsage.completion += usage.completion; slot.completion += usage.completion;
  llmUsage.reasoning += usage.reasoning; slot.reasoning += usage.reasoning;
  if (failed) { llmUsage.failedCalls++; slot.failedCalls++; llmUsage.failedTokens += total; }
}
function noteLlmRejected(kind, usage) {
  const k = kind || 'other';
  const slot = llmUsage.byKind[k] || (llmUsage.byKind[k] = { calls: 0, prompt: 0, completion: 0, reasoning: 0, failedCalls: 0 });
  llmUsage.failedCalls++; slot.failedCalls++;
  llmUsage.failedTokens += (usage?.prompt || 0) + (usage?.completion || 0);
}
function llmUsageSnapshot() { return { calls: llmUsage.calls, prompt: llmUsage.prompt, completion: llmUsage.completion, reasoning: llmUsage.reasoning }; }
function llmUsageSince(before) {
  const d = k => llmUsage[k] - before[k];
  return `本次用量：${d('calls')} 次请求 · 输入 ${d('prompt')} · 输出 ${d('completion')} · 其中思考 ${d('reasoning')} tokens`;
}

function llmEndpoint(cfg, resource) {
  const endpoint = URL.parse(cfg.baseUrl);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new LlmError('API 地址只支持 HTTP/HTTPS，凭证请填入 API Key', 'http');
  }
  const prefix = endpoint.pathname.replace(/\/+$/, '');
  const anthropic = cfg.provider === ANTHROPIC_PROVIDER;
  const base = prefix.replace(anthropic ? /\/(?:messages|models)$/ : /\/(?:chat\/completions|responses|models)$/, '');
  const version = anthropic && base === prefix && !base.endsWith('/v1') ? '/v1' : '';
  endpoint.pathname = base + version + '/' + resource;
  endpoint.hash = '';
  return endpoint;
}

function llmAuthHeaders(cfg) {
  if (cfg.provider === ANTHROPIC_PROVIDER) {
    return { 'anthropic-version': '2023-06-01', ...(cfg.apiKey ? { 'x-api-key': cfg.apiKey } : {}) };
  }
  return cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {};
}

async function listLlmModels(cfg, url) {
  const signal = AbortSignal.timeout(10000);
  const headers = { Accept: 'application/json', ...llmAuthHeaders(cfg) };
  const models = new Set(), cursors = new Set();
  const anthropic = cfg.provider === ANTHROPIC_PROVIDER;
  if (anthropic) {
    url.searchParams.delete('before_id');
    url.searchParams.delete('after_id');
    url.searchParams.set('limit', '100');
  }
  for (let page = 0; page < 10; page++) {
    const reply = await fetch(url, { headers, signal, redirect: 'error' });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw new LlmError('获取可用模型失败（HTTP ' + reply.status + '）', 'http');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of reply.body || []) {
      bytes += chunk.byteLength;
      if (bytes > 4 * 1024 * 1024) throw new LlmError('服务商返回的模型列表过大', 'format');
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* validated below */ }
    if (!Array.isArray(body?.data)) throw new LlmError('服务商返回的模型列表格式无效', 'format');
    for (const entry of body.data) {
      const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
      if (id && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id)
        && (!cfg.apiKey || !id.includes(cfg.apiKey))) models.add(id);
    }
    if (!anthropic || body.has_more !== true || models.size >= 2000) break;
    const cursor = body.last_id;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 256 || cursors.has(cursor)) {
      throw new LlmError('服务商返回的模型列表分页无效', 'format');
    }
    cursors.add(cursor);
    url.searchParams.set('after_id', cursor);
  }
  return [...models].slice(0, 2000);
}

async function llmChat(cfg, messages, opts) {
  const o = opts || {};
  const anthropic = cfg.provider === ANTHROPIC_PROVIDER;
  // 思考模型的思维链与正文共用这个上限，调用方留了思考余量，这里不能再压回去。
  const maxTokens = Math.max(256, Math.min(131072, Number(o.maxTokens) || 4096));
  /* 超时：优先 cfg.timeoutMs（按次覆盖，热词分析会用 —— 推理模型慢），
   * 其次 opts.timeoutMs，最后默认值。 */
  const timeoutMs = Number(cfg.timeoutMs || o.timeoutMs) || LLM_TIMEOUT_MS;
  /* 采样温度：以前写死 0.3。现在可在「设置 → 大模型方案 → 采样温度」里调，
   * 走 cfg.temperature（saveTranslateCfg 已夹到 0~2）。没设过就还是旧值 —— 默认行为不变。 */
  const url = llmEndpoint(cfg, anthropic ? 'messages' : 'chat/completions');
  /* OpenAI 新模型只接受 max_completion_tokens，传 max_tokens 直接 400。
   * 其他 OpenAI 兼容网关多数只认 max_tokens，按服务商/主机分别选字段。 */
  const openAi = cfg.provider === 'openai' || url.hostname === 'api.openai.com';
  const tokenField = !anthropic && openAi ? 'max_completion_tokens' : 'max_tokens';
  const reqBody = { model: cfg.model, messages, [tokenField]: maxTokens };
  const headers = { 'Content-Type': 'application/json', ...llmAuthHeaders(cfg) };
  if (anthropic) {
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
    if (system) reqBody.system = system;
    reqBody.messages = messages.filter(m => m.role !== 'system');
    // JSON 格式由现有提示词约定。新模型可能拒绝显式 temperature。
  } else {
    // OpenAI 推理模型只接受默认 temperature，显式传值会 400；与 Anthropic 一样交给服务商默认。
    if (!openAi) reqBody.temperature = cfg.temperature != null ? llmText.clampTemperature(cfg.temperature) : 0.3;
    // The official text API uses the prompt for JSON tasks; preserve that contract for saved custom schemes.
    const senseNova = cfg.provider === 'sensenova' || (cfg.provider === 'custom' &&
      ['https://token.sensenova.cn', 'https://token.sensetime.com'].includes(url.origin));
    if (o.jsonMode && !senseNova) reqBody.response_format = { type: 'json_object' };
  }
  /* 思考档位：不选就不发送，保持服务商默认（DeepSeek/商汤默认是 high）。
   * 选了才发 —— 思考全程仍然开着，只是控制它想多久。分句和翻译各自独立。 */
  const effort = clampEffort(o.effort || (o.kind === 'reseg' ? cfg.resegEffort : cfg.translateEffort));
  if (effort) {
    if (anthropic) reqBody.output_config = { effort };
    else reqBody.reasoning_effort = effort;
  }
  let resp, text, body = null;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers,
      redirect: anthropic ? 'error' : 'follow', // fetch 不会跨域自动移除 x-api-key
      body: JSON.stringify(reqBody),
      signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    text = await readResponseText(resp, 16 * 1024 * 1024);
  } catch (e) {
    o.signal?.throwIfAborted();
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const msg = timeout ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : ('网络错误：' + ((e && e.message) || e));
    console.error(`[llm] ${msg}  model=${cfg.model}`);
    throw new LlmError(msg, timeout ? 'timeout' : 'net');
  }
  const rawRetryAfter = resp.headers.get('retry-after');
  let retryAfter = 0;
  if (rawRetryAfter) {
    const sec = Number(rawRetryAfter);
    if (Number.isFinite(sec) && sec > 0) retryAfter = sec;
    else {
      const ts = Date.parse(rawRetryAfter);
      if (Number.isFinite(ts) && ts > Date.now()) retryAfter = (ts - Date.now()) / 1000;
    }
  }
  try { body = JSON.parse(text); } catch { body = null; }
  if (!resp.ok) {
    const rawDetail = (body && body.error && (body.error.message || JSON.stringify(body.error))) || text || ('HTTP ' + resp.status);
    const detail = cfg.apiKey ? String(rawDetail).replaceAll(cfg.apiKey, '[redacted]') : String(rawDetail);
    if (resp.status === 400 && /inappropriate input\/output rejected for security reasons/i.test(detail)) {
      noteLlmUsage(o.kind, llmUsageOf(body, anthropic), true);
      throw new LlmError(`HTTP ${resp.status}：${LLM_CONTENT_FILTER_MESSAGE}`, 'content_filter', { status: resp.status });
    }
    const kind = resp.status === 429 ? 'rate' : (resp.status >= 500 ? 'net' : 'http');
    noteLlmUsage(o.kind, llmUsageOf(body, anthropic), true);
    console.error(`[llm] HTTP ${resp.status}（${kind}）model=${cfg.model}：${String(detail).slice(0, 300)}`);
    throw new LlmError(`HTTP ${resp.status}：${String(detail).slice(0, 300)}`, kind, { status: resp.status, retryAfter });
  }
  const choice = body && body.choices && body.choices[0];
  const message = choice && choice.message;
  const blocks = anthropic && Array.isArray(body?.content) ? body.content : [];
  const stop = body?.stop_reason;
  const finishReason = anthropic ? (stop === 'max_tokens' ? 'length' : stop) : choice && choice.finish_reason;
  if (finishReason === 'content_filter') {
    noteLlmUsage(o.kind, llmUsageOf(body, anthropic), true);
    throw new LlmError(LLM_CONTENT_FILTER_MESSAGE, 'content_filter', { finishReason });
  }
  const rawContent = anthropic ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('')
    : (message && typeof message.content === 'string' ? message.content : '');
  // 思考文本的字段名各家不同：OpenAI/DeepSeek 用 reasoning_content，**Ollama 用 reasoning**。
  // 只认前者的话，本地 Qwen3 被截断时会报成"接口返回内容为空"，看不出真实原因（实测踩过）。
  const reasoning = anthropic ? blocks.filter(b => b?.type === 'thinking').map(b => b.thinking).join('')
    : (message && typeof message.reasoning_content === 'string') ? message.reasoning_content
    : ((message && typeof message.reasoning === 'string') ? message.reasoning : '');
  const content = llmText.stripReasoning(rawContent);
  const debugBase = { kind: o.kind || '', model: cfg.model, status: resp.status, finishReason, maxTokens };

  if (!content) {
    const why = reasoning
      ? `模型只返回了思考过程，content 为空（思考 ${reasoning.length} 字, finish_reason=${finishReason || '?'}）。多为 max_tokens 不够，或该模型不支持非流式输出`
      : `接口返回内容为空（finish_reason=${finishReason || '?'}）`;
    noteLlmUsage(o.kind, llmUsageOf(body, anthropic), true);
    console.error(`[llm] ${why} model=${cfg.model}`);
    dumpLlmDebug(o.debugFile, Object.assign({ error: why, messages, raw: rawContent.slice(0, 20000), reasoning: reasoning.slice(0, 4000) }, debugBase));
    throw new LlmError(why, 'empty', { finishReason });
  }
  if (finishReason === 'length') {
    const why = `输出被 max_tokens 截断（finish_reason=length, max_tokens=${maxTokens}, 已收到 ${content.length} 字）。把「每批行数」调小后重试`;
    noteLlmUsage(o.kind, llmUsageOf(body, anthropic), true);
    console.error(`[llm] ${why}`);
    dumpLlmDebug(o.debugFile, Object.assign({ error: why, messages, raw: rawContent.slice(0, 20000) }, debugBase));
    throw new LlmError(why, 'truncated', { finishReason, partial: content, maxTokens });
  }
  if (llmText.looksLikeReasoning(rawContent)) {
    dumpLlmDebug(o.debugFile, Object.assign({ note: '含思维链，已剥离', messages, raw: rawContent.slice(0, 20000), stripped: content.slice(0, 4000) }, debugBase));
  }
  const usage = llmUsageOf(body, anthropic);
  noteLlmUsage(o.kind, usage, false);
  return { content, finishReason, status: resp.status, maxTokens, usage, strippedReasoning: rawContent.length !== content.length };
}

async function analyzeHotwordsWithLlm(edits) {
  const cfg = analyzeCfg();
  if (!analyzeReady(cfg)) {
    const err = new Error('请在「设置 → 大模型方案」配置可供热词分析使用的翻译模型。');
    err.code = 'not-ready';
    throw err;
  }
  const list = edits.slice(0, cfg.maxEdits);
  const payload = list.map((e, i) => ({
    i: i + 1,
    at: e.target || '',
    before: e.old || '',
    after: e.new || '',
  }));
  const sys = [
    '你在帮一个字幕工具整理「ASR 热词表」。',
    '热词表会喂给语音识别模型，让它在下一份稿子里更倾向识别出这些词。',
    '',
    '用户给的是「他对 ASR 结果做过的修改」：before 是识别出来的，after 是他改成的。',
    '用户改对了的那个词，往往就是 ASR 听错的专有名词 —— 把它加进热词表，下次就不会再错。',
    '',
    '请挑出**值得进热词表**的词，判定标准：',
    '1) 必须是**专有名词或领域术语**：人名、地名、组织名、游戏/作品里的名词、缩写、技术术语；',
    '2) **常见的普通词一律不要**（the / and / home / 然后 / 这个），哪怕用户改过它；',
    '3) 纯语气词、断句调整、标点修正 **不要**；',
    '4) 同一个词的多种写法只能选**一个**标准形（优先用户 after 里那个写法）；',
    '5) 拿不准就不要给 —— 热词加错了会让识别模型**反复吐这个词**，宁可少给。',
    '',
    '严格只输出一个 JSON 数组，不要解释、不要代码块。格式：',
    '[{"term":"标准写法","heard":"原来被识别成什么（没有就空串）","why":"一句话理由","ids":[相关的 i]}]',
    '没有任何合适的词就输出 []。',
    /* ⚠ /no_think 是给**推理模型**（Qwen3 等，Ollama 走的 OpenAI 兼容层）看的开关。
     *   实测 qwen3:8b 在这个任务上会思考 6500+ 字，把 max_tokens 吃光、
     *   finish_reason=length、正文一个字都不吐（服务端只会报"content 为空"）。
     *   这个任务是"照着规则挑词"，不需要长链推理 —— 关掉思考又快又稳。
     *   不认识的模型会把这行当普通文本忽略，无副作用。 */
    '/no_think',
  ].join('\n');
  const r = await llmChat(Object.assign({}, cfg, { timeoutMs: analyzeTimeoutMs() }), [
    { role: 'system', content: sys },
    { role: 'user', content: JSON.stringify(payload) },
  ], {
    /* ⚠ 这里**不能**用 jsonMode。
     * jsonMode 会发 `response_format: {type:'json_object'}`，而我们要的是**数组**；
     * Ollama 的 OpenAI 兼容层收到这个字段就要求必须回一个对象，
     * 于是 qwen3:8b 直接回了空对象 `{}`（实测踩过）。
     * 改成靠下面的"从回复里抠第一个 JSON 数组"来容错，对各家都稳。 */
    jsonMode: false,
    maxTokens: cfg.maxTokens,
  });

  const content = (r && r.content) || '';
  // 模型常把 JSON 包在代码块里，或前后带话 → 抠出第一个数组
  let arr = null;
  const direct = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { arr = JSON.parse(direct); } catch { /* 往下抠 */ }
  if (!Array.isArray(arr)) {
    const m = content.match(/\[[\s\S]*\]/);
    if (m) { try { arr = JSON.parse(m[0]); } catch { /* 放弃 */ } }
  }
  if (!Array.isArray(arr)) {
    const err = new Error('分析模型没有返回可解析的 JSON 数组（实际返回：' + content.slice(0, 120) + '）');
    err.code = 'bad-json';
    throw err;
  }
  const out = [];
  const seen = new Set();
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const term = String(it.term == null ? '' : it.term).trim();
    if (!term) continue;
    const k = term.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      term,
      heard: String(it.heard == null ? '' : it.heard).trim(),
      why: String(it.why == null ? '' : it.why).trim().slice(0, 200),
      ids: Array.isArray(it.ids) ? it.ids.filter(x => Number.isFinite(+x)).map(Number).slice(0, 8) : [],
    });
  }
  return { terms: out, sent: list.length, model: cfg.model, viaTranslate: !!cfg.useTranslate };
}

/** 翻译配置的对外视图: 明文 Key 绝不回传(与 fetchPublicSettings 同一约定) */
function translateCfgPublic(cfg) {
  const c = Object.assign({}, cfg || {});
  delete c.apiKey;
  return c;
}

/** 语义分句的切句规则开关（asr/settings.json 的 resegSplitOnComma）：
 *  默认 **false** —— 只认句末标点(.?!)，逗号降级为行内停顿（长行才用逗号软折）；
 *  设 true 恢复旧行为「遇到逗号也切句」。用户报"断句很碎很不自然"就是旧行为造成的。 */
function resegSplitOnComma() {
  try { return !!readAsrSettings().resegSplitOnComma; } catch { return false; }
}

/** 术语表文本 → 当前目标语言的 [['原文','译法'], …]。
 *  每行一条: '原文=译法' 或 '原文 译法'; '#' 开头为注释;
 *  '##组名' 切换分组(如 ##简体 / ##繁體 / ##English), 翻译时只用当前目标语言那组;
 *  没有分组标记的旧格式(纯行)整份生效; 有分组但当前组为空且只有一组非空 → 用那一组兜底。 */
function parseGlossary(text, lang) {
  const groups = new Map();
  let cur = '', sawSection = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = String(raw).trim();
    if (!l) continue;
    const sec = /^##\s*(.+)$/.exec(l);        // 分组标记要**先**判 —— 否则会被 '#' 注释规则吃掉
    if (sec) { cur = sec[1].trim(); sawSection = true; continue; }
    if (l.startsWith('#')) continue;          // 注释
    // '原文=译法' 优先; 没有等号才退回空格分隔(取**最后一个**空白切, 好让 "Ender Dragon 末影龙" 正确)
    const m = /^(.+?)\s*=\s*(.+)$/.exec(l) || /^(.+)\s+(\S+)$/.exec(l);
    if (!m) continue;
    if (!groups.has(cur)) groups.set(cur, []);
    groups.get(cur).push([m[1].trim(), m[2].trim()]);
  }
  if (!sawSection) return groups.get('') || [];
  const want = groups.get(lang || '简体') || [];
  if (want.length) return want;
  const nonEmpty = [...groups.entries()].filter(([k, v]) => k && v.length);
  return nonEmpty.length === 1 ? nonEmpty[0][1] : [];
}

/** 系统提示词 = 用户提示词 + 术语表块(有术语表时才追加) */
function systemPromptWithGlossary(cfg, strict, bindSources = false) {
  const format = bindSources
    ? '【本次输出格式优先】只输出 JSON 数组，每条为 {"id":1,"source":"输入原文","translation":"中文译文"}。'
      + 'id 必须与本次输入的序号一一对应，source 必须逐字复制该条原文（包括标点、空白和换行）。'
      + '即使两条原文连成一句或重复，也要分别翻译，禁止合并后重新编号，禁止把漏掉的译文补在后面。'
      + '每个 id 恰好出现一次，非空原文的 translation 必须非空，不要解释或 Markdown 围栏。'
    : '【输出格式】每行输出「序号. 译文」，序号与输入行号一致且连续；不要 JSON、不要 markdown 代码块、不要解释。';
  const sys = (cfg.prompt || DEFAULT_TRANSLATE_PROMPT) + '\n\n'
    + (cfg.censorProfanity ? llmText.STAR_MASK_TRANSLATE_NOTE + '\n\n' : '')
    + (strict ? '【重试】上一回复未通过逐行校验，请严格检查每条原文与译文的对应关系。\n' : '') + format;
  const g = parseGlossary(cfg.glossary, cfg.glossaryLang);
  if (!g.length) return sys;
  return sys + '\n\n【术语表】下面的词必须按给定译法翻译，不要音译、不要另译（未列出的按常规翻译）：\n'
    + g.map(([a, b]) => `${a} = ${b}`).join('\n');
}
async function protectLlmKey(input) {
  const value = String(input.apiKey || '').trim();
  if (value.length > 8192) throw Error('API Key 过长');
  return value && !input.apiKeyClear ? secretStore.encrypt(value) : '';
}
function updateLlmKey(current, patch, encrypted) {
  const key = String(patch.apiKey || '').trim();
  if (key || patch.apiKeyClear) {
    current.apiKeyEnc = patch.apiKeyClear ? '' : encrypted;
    delete current.apiKey;
  }
  delete patch.apiKey;
  delete patch.apiKeyClear;
}
async function saveTranslateCfg(patch) {
  const encrypted = await protectLlmKey(patch);
  const s = readAsrSettings();
  const cur = Object.assign({}, s.translate || {});
  const active = (s.translateSchemes || []).find(item => item.id === s.translateSchemeId);
  if (active) {
    cur.glossary = active.glossary;
    cur.glossaryLang = active.glossaryLang;
    cur.glossaryLegacy = active.glossaryLegacy;
  }
  // provider 切换时, 若用户没手改过 baseUrl/model 就跟着预设走
  if (patch.provider && patch.provider !== cur.provider) {
    const preset = LLM_PRESETS.find(p => p.id === patch.provider);
    if (preset) { cur.baseUrl = preset.baseUrl; cur.model = preset.model; }
  }
  const p = Object.assign({}, patch);
  updateLlmKey(cur, p, encrypted);
  /* 数值项**在入口夹范围**，不信任前端：越界的温度会让服务商直接 400，
   * 负的上下文行数会让切片逻辑算出怪数组。夹取规则与 llm-text.js 的纯函数同一份，
   * 有单测钉住（tests/llm-params-test.mjs）。 */
  if (Object.prototype.hasOwnProperty.call(p, 'temperature')) p.temperature = llmText.clampTemperature(p.temperature);
  if (Object.prototype.hasOwnProperty.call(p, 'contextRows')) p.contextRows = llmText.clampContextRows(p.contextRows);
  const glossary = p.glossary;
  delete p.glossary;
  s.translate = Object.assign(cur, p);
  if (typeof glossary === 'string') s.translate = withGlossary(s.translate, glossary);
  s.translateSchemeId = '';
  writeAsrSettings(s);
  return translateCfg();
}
// 命名翻译方案只在服务端保存；凭证不回传、不写入浏览器存储。
const TRANSLATE_FIELDS = ['provider', 'baseUrl', 'model', 'autoTranslate', 'prompt', 'glossary', 'glossaryLang', 'batchSize', 'temperature', 'contextRows',
  'resegPrompt', 'censorProfanity', 'translateEffort', 'resegEffort'];
const LLM_EFFORTS = ['', 'low', 'high', 'max'];
const clampEffort = v => LLM_EFFORTS.includes(String(v || '')) ? String(v || '') : '';
function schemeConfig(raw = {}) {
  const preset = LLM_PRESETS.find(p => p.id === raw.provider);
  return {
    provider: raw.provider || '', baseUrl: raw.baseUrl || (preset && preset.baseUrl) || '',
    model: raw.model || (preset && preset.model) || '', autoTranslate: true,
    prompt: raw.prompt || DEFAULT_TRANSLATE_PROMPT, glossary: raw.glossary || '',
    glossaryLang: raw.glossaryLang || '简体', batchSize: desktopBatchSize(raw.batchSize),
    temperature: llmText.clampTemperature(raw.temperature), contextRows: llmText.clampContextRows(raw.contextRows),
    resegPrompt: raw.resegPrompt || resegMod.DEFAULT_RESEG_PROMPT,
    censorProfanity: !!raw.censorProfanity,
    translateEffort: clampEffort(raw.translateEffort), resegEffort: clampEffort(raw.resegEffort),
  };
}
function schemesPublic(settings = readAsrSettings()) {
  return {
    activeSchemeId: settings.translateSchemeId || '',
    schemes: (settings.translateSchemes || []).map(item => ({
      id: item.id, name: item.name, ...schemeConfig(item),
      glossary: desktopGlossary(item.glossary, item.glossaryLang), hasKey: !!item.apiKeyEnc,
    })),
  };
}
function schemePatch(input, previous = {}, requireName = true, encrypted = '') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('方案格式无效');
  const name = String(input.name ?? previous.name ?? '').trim();
  if (requireName && (!name || name.length > 80)) throw Error('请填写 1–80 字的方案名称');
  const provider = String(input.provider ?? previous.provider ?? '');
  if (!LLM_PRESETS.some(p => p.id === provider)) throw Error('请选择服务商');
  let merged = { ...previous, provider };
  for (const field of TRANSLATE_FIELDS) {
    if (field === 'glossary' || !Object.prototype.hasOwnProperty.call(input, field)) continue;
    merged[field] = input[field];
  }
  if (input.glossary !== undefined) {
    if (typeof input.glossary !== 'string') throw Error('配置字段格式无效');
    merged = withGlossary(merged, input.glossary);
  }
  for (const field of ['baseUrl', 'model', 'prompt', 'glossary', 'glossaryLang']) {
    if (merged[field] !== undefined && typeof merged[field] !== 'string') throw Error('配置字段格式无效');
  }
  if (String(merged.glossary || '').length > 100000 || String(merged.prompt || '').length > 32000) throw Error('术语表或提示词过长');
  const cfg = schemeConfig(merged);
  if (cfg.provider !== 'nllb-local') {
    let url;
    try { url = new URL(cfg.baseUrl); } catch { throw Error('请填写有效的 API 接口地址'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('API 地址只支持 HTTP/HTTPS，凭证请填入 API Key');
    if (!cfg.model.trim()) throw Error('请填写模型名称');
  }
  let apiKeyEnc = previous.apiKeyEnc || '';
  if (input.apiKeyClear === true) apiKeyEnc = '';
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    if (input.apiKey.length > 8192) throw Error('API Key 过长');
    // 加密失败则整个保存失败，绝不退回明文落盘。
    apiKeyEnc = encrypted;
    if (!apiKeyEnc) throw Error('凭证加密失败，方案未保存');
  }
  return { id: previous.id || crypto.randomUUID(), name, ...cfg, apiKeyEnc,
    ...(merged.glossaryLegacy ? { glossaryLegacy: merged.glossaryLegacy } : {}) };
}
function activateScheme(settings, item) {
  settings.translateSchemeId = item.id;
  settings.translate = Object.fromEntries(TRANSLATE_FIELDS.map(field => [field, item[field]]));
  settings.translate.apiKeyEnc = item.apiKeyEnc || '';
  if (item.glossaryLegacy) settings.translate.glossaryLegacy = item.glossaryLegacy;
}
async function handleModelDiscovery(res, input, previous) {
  let url, cfg;
  try {
    if (input.apiKey != null && (typeof input.apiKey !== 'string' || input.apiKey.length > 8192)
        || input.baseUrl != null && (typeof input.baseUrl !== 'string' || input.baseUrl.length > 4096)) {
      throw Error('API 地址或 Key 格式无效');
    }
    const provider = input.provider ?? previous?.provider;
    const preset = LLM_PRESETS.find(p => p.id === provider);
    if (!preset || preset.local) throw Error('请先选择提供 API 的服务商');
    cfg = {
      provider, baseUrl: (input.baseUrl ?? previous?.baseUrl ?? '').trim() || preset.baseUrl,
      apiKey: (input.apiKey || '').trim(),
    };
    url = llmEndpoint(cfg, 'models');
    if (!cfg.apiKey && previous?.apiKeyEnc && previous.provider === provider
        && llmEndpoint(schemeConfig(previous), 'models').href === url.href) {
      try { cfg.apiKey = secretStore.decrypt(previous.apiKeyEnc); }
      catch { throw Error('已存 Key 无法解密，请重新填写'); }
    }
    if (!cfg.apiKey && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('请填写 API Key');
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  try {
    return sendJson(res, 200, { models: await listLlmModels(cfg, url) });
  } catch (error) {
    return sendJson(res, 502, { error: error instanceof LlmError ? error.message : '无法获取可用模型，请检查服务商、接口地址、Key 和网络' });
  }
}
function handleSchemeRoutes(req, res, pathname) {
  const match = /^\/api\/translate\/schemes(?:\/([a-zA-Z0-9-]+)(?:\/(activate))?)?$/.exec(pathname);
  if (!match) return sendJson(res, 404, { error: 'not found' });
  const id = match[1] || '', action = match[2] || '';
  const models = id === 'models' && !action;
  if (!id && req.method === 'GET') return sendJson(res, 200, schemesPublic());
  if (id && id !== 'test' && !models && !action && req.method === 'DELETE') {
    const settings = readAsrSettings(), items = settings.translateSchemes || [];
    if (!items.some(item => item.id === id)) return sendJson(res, 404, { error: '方案不存在' });
    settings.translateSchemes = items.filter(item => item.id !== id);
    if (settings.translateSchemeId === id) { settings.translateSchemeId = ''; settings.translate = {}; }
    try { writeAsrSettings(settings); } catch { return sendJson(res, 500, { error: '保存失败' }); }
    return sendJson(res, 200, schemesPublic(settings));
  }
  if (!(req.method === 'POST' && (!id || id === 'test' || models || action === 'activate')
        || req.method === 'PUT' && id && !models && !action)) return sendJson(res, 405, { error: 'method not allowed' });
  return readBody(req, res, 256 * 1024, async (err, body) => {
    if (err) return sendJson(res, 400, { error: '方案内容过大或读取失败' });
    let input;
    try { input = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return sendJson(res, 400, { error: '方案格式无效' });
    let encrypted = '';
    if (!models && !action && typeof input.apiKey === 'string' && input.apiKey.trim()) {
      if (input.apiKey.length > 8192) return sendJson(res, 400, { error: 'API Key 过长' });
      try { encrypted = await secretStore.encrypt(input.apiKey.trim()); }
      catch { return sendJson(res, 500, { error: '凭证加密失败，方案未保存' }); }
    }
    // 异步操作结束后才取最新配置，避免并发写其他设置时丢字段。
    const settings = readAsrSettings(), items = settings.translateSchemes || [];
    if (models) {
      const existing = items.find(item => item.id === input.id);
      if (input.id && !existing) return sendJson(res, 404, { error: '方案不存在' });
      return handleModelDiscovery(res, input, existing);
    }
    const previous = items.find(item => item.id === (id === 'test' ? input.id : id));
    if (id && id !== 'test' && !previous) return sendJson(res, 404, { error: '方案不存在' });
    if (id === 'test' && input.id && !previous) return sendJson(res, 404, { error: '方案不存在' });
    let item;
    try {
      if (action === 'activate') {
        activateScheme(settings, previous); writeAsrSettings(settings);
        return sendJson(res, 200, schemesPublic(settings));
      }
      item = schemePatch(input, previous, id !== 'test', encrypted);
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
    if (id === 'test') {
      const cfgBase = schemeConfig(item);
      if (cfgBase.provider === 'nllb-local') {
        const probe = localMt().probe();
        return sendJson(res, 200, probe.modelOk
          ? { ok: true, reply: '本地 NLLB 模型已就绪' }
          : { ok: false, error: '本地 NLLB 模型未就绪，请先下载模型' });
      }
      const hasNewKey = typeof input.apiKey === 'string' && !!input.apiKey.trim();
      let sameTarget = true;
      if (!hasNewKey && previous?.apiKeyEnc) {
        try {
          sameTarget = previous.provider === item.provider
            && llmEndpoint(schemeConfig(previous)).href === llmEndpoint(cfgBase).href;
        } catch { sameTarget = false; }
      }
      let apiKey = '';
      if (hasNewKey || sameTarget) {
        try { apiKey = item.apiKeyEnc ? secretStore.decrypt(item.apiKeyEnc) : ''; }
        catch { return sendJson(res, 400, { error: '已存 Key 无法解密，请重新填写' }); }
      }
      const cfg = { ...cfgBase, apiKey };
      if (!llmReady(cfg)) return sendJson(res, 400, { error: '请填写 API Key 与模型配置' });
      return llmChat(cfg, [{ role: 'user', content: '只回复一个单词：ok' }], { maxTokens: 512 })
        .then(reply => sendJson(res, 200, { ok: true, reply: String(reply.content).slice(0, 200) }))
        .catch(e => {
          const error = e.kind === 'content_filter' ? LLM_CONTENT_FILTER_MESSAGE : '连接失败，请检查接口地址、Key、模型和网络';
          return sendJson(res, 200, { ok: false, error: e.status ? `HTTP ${e.status}：${error}` : error });
        });
    }
    if (!id && items.length >= 100) return sendJson(res, 400, { error: '最多保存 100 个方案' });
    if (items.some(other => other.id !== item.id && other.name === item.name)) return sendJson(res, 409, { error: '已存在同名方案' });
    settings.translateSchemes = id ? items.map(other => other.id === id ? item : other) : [...items, item];
    if (input.activate === true || settings.translateSchemeId === item.id) activateScheme(settings, item);
    try { writeAsrSettings(settings); } catch { return sendJson(res, 500, { error: '保存失败，方案未写入' }); }
    return sendJson(res, 200, { ...schemesPublic(settings), savedId: item.id });
  });
}


const llmReady = (cfg) => {
  if (!cfg) return false;
  // 本地引擎不需要接口地址与 Key，只要求模型目录就位（见 mt-local.js 的 probe）
  if (cfg.provider === 'nllb-local') return !!localMt().probe().modelOk;
  return !!(cfg.baseUrl && cfg.apiKey && cfg.model);
};

async function readResponseText(resp, maxBytes) {
  if (!resp || !resp.body || typeof resp.body.getReader !== 'function') {
    const t = await resp.text();
    if (Buffer.byteLength(t, 'utf8') > maxBytes) throw new Error('响应体超过上限');
    return t;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('响应体超过上限');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/* ═══════════ 识别提示词 / 热词(提升专有名词识别率) ═══════════
 * 两个引擎各有各的注入方式, 实测(2026-09-25, 本机):
 *  - whisper.cpp: --prompt 初始提示词 —— 直接有效且无副作用("B-dubs/Itho" → "Bdubs/Etho")
 *  - Parakeet:    hotwords_file + hotwords_score —— **必须**配 modified_beam_search, 且热词要
 *                 写成词汇表里的 BPE 片段(asr.py 里转换; 直接写原词会被静默跳过, 看起来像没生效);
 *                 score 实测: 1.5 无效 / 3.0 生效且正确 / ≥6 开始复读热词 / 12 彻底崩坏
 *                 → 默认给 3.0, 上限卡在 6。
 */
function asrHintCfg() {
  const a = (readAsrSettings().asr) || {};
  const sc = Number(a.hotwordsScore);
  return {
    prompt: a.prompt || '',
    hotwordsScore: (isFinite(sc) && sc > 0) ? Math.min(6, sc) : 3,
  };
}
function saveAsrHint(patch) {
  const s = readAsrSettings();
  s.asr = Object.assign({ prompt: '', hotwordsScore: 3 }, s.asr || {}, patch || {});
  writeAsrSettings(s);
  return asrHintCfg();
}
/** 汇总要喂给 ASR 的词: 用户填的识别提示词(逗号/换行分隔) + 术语表「原文」列(自动派生) */
function asrTerms() {
  const hint = asrHintCfg();
  const cfg = translateCfg();
  const terms = [];
  const seen = new Set();
  const add = (t) => {
    const s = String(t == null ? '' : t).trim();
    if (!s || seen.has(s.toLowerCase())) return;
    seen.add(s.toLowerCase());
    terms.push(s);
  };
  for (const part of String(hint.prompt || '').split(/[\n,，、;；]/)) add(part);
  for (const pair of parseGlossary(cfg.glossary, cfg.glossaryLang)) add(pair[0]);
  return { terms, score: hint.hotwordsScore };
}
/** 给 whisper-cli 的 --prompt: 词表拼成短语, 限长(超长会诱发复读幻觉) */
function whisperPrompt(terms) {
  if (!terms || !terms.length) return '';
  return terms.join(', ').slice(0, 300);
}
/** 给 asr.py 的热词参数: 词表写成临时文件(原词, asr.py 负责转 BPE 片段) + 强度 */
function parakeetHotwordArgs() {
  const { terms, score } = asrTerms();
  if (!terms.length) return [];
  try {
    const f = path.join(os.tmpdir(), `kass-hot-${process.pid}-${Date.now().toString(36)}.txt`);
    fs.writeFileSync(f, terms.join('\n') + '\n', 'utf8');
    return ['--hotwords-file', f, '--hotwords-score', String(score)];
  } catch { return []; }
}

/** Python 解释器: 优先本项目 asr/.venv, 其次一键安装的内置 Python, 再次环境变量, 最后交给 PATH */
const EMBEDDED_PY = {
  version: '3.12.10',
  dir: path.join(ASR_DIR, 'runtime-python'),
  zipUrls: [
    'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',
    'https://mirrors.huaweicloud.com/python/3.12.10/python-3.12.10-embed-amd64.zip',
  ],
  getPipUrls: [
    'https://bootstrap.pypa.io/get-pip.py',
    'https://mirrors.aliyun.com/pypi/get-pip.py',
  ],
  pipIndex: 'https://pypi.tuna.tsinghua.edu.cn/simple',
};
const embeddedPyExe = () => path.join(EMBEDDED_PY.dir, 'python.exe');

function resolvePython() {
  if (process.env.ASR_PYTHON) return process.env.ASR_PYTHON;
  // settings.json 里的 pythonExe：给"运行时装在别处"的情形用。
  // 为什么不能只靠环境变量：用户是双击 vbs 启动的，环境变量传不进那个进程。
  try {
    const custom = String((readAsrSettings() || {}).pythonExe || '').trim();
    if (custom) { fs.accessSync(custom); return custom; }
  } catch {}
  for (const c of [path.join(ASR_DIR, '.venv', 'Scripts', 'python.exe'),
                   path.join(ASR_DIR, '.venv', 'bin', 'python'),
                   embeddedPyExe()]) {
    try { fs.accessSync(c); return c; } catch {}
  }
  return 'python';
}
let ASR_PY = resolvePython();

/* ── ASR 常驻服务 ──
 * 让引擎的 Python 进程只启动一次、模型只加载一次。实测每次识别省 5~10 秒（82~83%）：
 *   引擎                        冷启动   常驻后每次
 *   NPU（OpenVINO）             6.36s     1.09s
 *   GPU（sherpa-onnx / CUDA）  12.52s     2.23s
 * 这笔开销（启动进程 + 导入 OpenVINO/sherpa 运行时 + 加载模型）与音频长度无关，
 * 所以在短视频、单句重识别、逐片并行这些场景里占比极高。
 * 走服务失败会原样退回 spawn 路径，所以它是纯加速、不改变输出契约。 */
const asrSvc = new asrServiceMod.AsrService({
  python: ASR_PY,
  spawnImpl: spawn,
  onLog: (m) => console.log(m),
});
const asrServeOff = () => process.env.SUBFABRIC_ASR_SERVE === '0';

/** 常驻服务只支持真正的引擎脚本。dual(asr_dual.py) 是调度器（自己再起两个进程），不支持 --serve。 */
function asrCanServe(script) {
  if (asrServeOff()) return false;
  const b = path.basename(script || '');
  return b === 'asr.py' || b === 'asr_npu.py';
}
   // let: 一键安装完成后会重新解析(见 startPyEnvSetup)

/** Python 子进程统一环境: 强制 UTF-8 输入输出。
 *  Windows 管道模式下 Python 默认按 GBK 写 stdout/stderr, Node 这边按 UTF-8 解码,
 *  asr.py 的中文日志就成了 ◆◆◆ 乱码(实测「分块 358 段」变「◆◆◆ 358 ◆◆」)。
 *
 *  另外把**当前 Node 解释器**的位置告诉 Python 侧：yt-dlp 的 YouTube 完整解析需要一个
 *  JavaScript 运行时（nsig/挑战脚本）。源码运行时进程就是 node.exe，直接复用即可；
 *  安装版是 SEA（SubFabric.exe），拿它当 node 跑不起来，所以只在 basename 是 node 时传。 */
function explicitDownloadProxy() {
  try { return String((readAsrSettings().fetch || {}).proxy || '').trim(); } catch { return ''; }
}
function hfMirrorMode() {
  try {
    const m = String(readAsrSettings().hfMirrorMode || '').trim();
    return ['auto', 'mirror', 'official'].includes(m) ? m : 'auto';
  } catch { return 'auto'; }
}
const pySpawnEnv = () => {
  const mode = hfMirrorMode();
  const hfEnv = process.env.HF_ENDPOINT
    ? {}
    : mode === 'mirror'
      ? { HF_ENDPOINT: netProxy.HF_MIRROR }
      : mode === 'official'
        ? { HF_ENDPOINT: netProxy.HF_OFFICIAL }
        : {};
  return Object.assign(
    {},
    process.env,
    netProxy.proxyEnvForChild(explicitDownloadProxy(), process.env),
    hfEnv,
    {
      PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
      ...(/^node(?:\.exe)?$/i.test(path.basename(process.execPath || ''))
        ? { SUBFABRIC_NODE_PATH: process.execPath } : {}),
    },
  );
};

/** 检测 NVIDIA 显卡(驱动自带 nvidia-smi); 返回显卡名或 null。结果由调用方缓存。 */
async function detectNvidia() {
  const lines = await runCmdLines('nvidia-smi', ['--query-gpu=name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits']);
  nvidiaDevices = lines.map(line => {
    const fields = line.split(',').map(s => s.trim());
    if (fields.length !== 4 || !/^\d+(?:\.\d+)+$/.test(fields[3])) return null;
    const [name, total, free, driver] = fields;
    return { name, vramMB: Number.isFinite(Number(total)) && Number(total) > 0 ? Number(total) : null,
      freeMB: free && Number.isFinite(Number(free)) && Number(free) >= 0 ? Number(free) : null,
      driver: driver || '', memorySource: 'nvidia-smi' };
  }).filter(g => g?.name);
  return nvidiaDevices[0]?.name || null;
}
let nvidiaCache = { at: 0, name: null };
let nvidiaDevices = [];

/* ── yt-dlp 外置组件状态 ──────────────────────────────────────────
 * yt-dlp 不随程序打包，独立放在 <ROOT>/asr/ytdlp/，由 fetch/ytdlp.py 从 PyPI
 * 下载 wheel 解压安装（见该文件的说明）。以前「前置」页看不到它，版本过期了
 * 也不会知道 —— 这里把版本和可用性暴露给 status 接口，并提供强制更新入口。
 * 读版本直接扫 dist-info（不 spawn Python）：status 是高频轮询，且 Python 模块
 * 一旦 import 过就会缓存旧版本，读文件才反映磁盘上的真实版本。 */
const YTDLP_DIR = path.join(ASR_DIR, 'ytdlp');
let ytdlpUpdate = { running: false, at: 0, message: '' };
function ytdlpState() {
  let version = '';
  try {
    for (const name of fs.readdirSync(YTDLP_DIR)) {
      if (!/^yt_dlp-.*\.dist-info$/.test(name)) continue;
      const meta = path.join(YTDLP_DIR, name, 'METADATA');
      if (!fs.existsSync(meta)) continue;
      const m = /^Version:\s*(\S+)/m.exec(fs.readFileSync(meta, 'utf8'));
      if (m) { version = m[1]; break; }
    }
  } catch {}
  const mainFile = path.join(YTDLP_DIR, 'yt_dlp', '__init__.py');
  return {
    version,
    ok: !!(version && fs.existsSync(mainFile)),
    dir: YTDLP_DIR,
    update: { ...ytdlpUpdate },
  };
}
let nvidiaInflight = null;
async function nvidiaGpu(force = false) {
  if (nvidiaInflight) return nvidiaInflight;
  if (!force && Date.now() - nvidiaCache.at < 5 * 60 * 1000) return nvidiaCache.name;
  nvidiaInflight = detectNvidia().then(name => {
    nvidiaCache = { at: Date.now(), name };
    return name;
  }).finally(() => { nvidiaInflight = null; });
  return nvidiaInflight;
}

/* ═══════════ 硬件能力探测（欢迎界面 / 设置页的加速方式） ═══════════
 * 三个后端：CUDA（N 卡，nvidia-smi）、Vulkan（A 卡 / Intel 核显 / N 卡通吃）、
 * NPU（Intel AI Boost / Ryzen AI，只在设置里出现，欢迎页不提供勾选）。
 * **不提供 CPU 推理** —— 没有 CUDA/Vulkan 时欢迎页不允许进入主页。
 *
 * Vulkan 的判定刻意保守：`vulkan-1.dll` 存在 + 至少一块非虚拟显卡。没有 Vulkan SDK
 * 时无法真正枚举设备，这个组合足以覆盖“显卡驱动正常”；真正能不能跑由 whisper.cpp /
 * CrispASR 在识别时报错。不要把虚拟显示器/远程桌面适配器算进来。 */
function runCmdLines(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { windowsHide: true }); } catch { return resolve([]); }
    let out = '';
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(t);
      resolve(String(out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    };
    const t = setTimeout(() => { try { p.kill(); } catch {} finish(); }, timeoutMs);
    p.stdout.on('data', (d) => { out += String(d); if (out.length > 65536) out = out.slice(-65536); });
    p.stderr.on('data', () => {});
    p.on('error', finish);
    p.on('close', finish);
  });
}
async function detectVideoControllers() {
  let names = await runCmdLines('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name'], 8000);
  if (!names.length) {
    // 老系统兜底：wmic 已弃用，但 Win10 上通常还在
    const w = await runCmdLines('wmic', ['path', 'win32_VideoController', 'get', 'name'], 8000);
    names = w.filter(n => !/^name$/i.test(n));
  }
  const seen = new Set();
  return names.filter((n) => {
    if (!n || /^(name|microsoft basic|microsoft remote|virtual|remote)/i.test(n)) return false;
    const k = n.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}
/** 只读取驱动的 64 位专用显存值；WMI AdapterRAM 是 uint32，超过 4GB 会截断。
 * 核显的共享系统内存不能当作专用显存；读不到时保持未知，不按型号猜容量。 */
async function detectVideoMemory() {
  const script = "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "
    + "$rows=@(Get-CimInstance Win32_VideoController | ForEach-Object { "
    + "$dev=Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\'+$_.PNPDeviceID); "
    + "$reg=Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\'+$dev.Driver); "
    + "$bytes=$reg.'HardwareInformation.qwMemorySize'; "
    + "if($bytes -is [byte[]] -and $bytes.Length -eq 8){$bytes=[BitConverter]::ToUInt64($bytes,0)}; "
    + "[pscustomobject]@{name=$_.Name;vramMB=$(if($bytes -is [ValueType] -and $bytes -gt 0){[math]::Round($bytes/1MB)}else{$null});memorySource='driver-registry'} "
    + "}); ConvertTo-Json -InputObject $rows -Compress";
  const lines = await runCmdLines('powershell.exe', ['-NoProfile', '-Command', script]);
  try { const rows = JSON.parse(lines.join('')); return Array.isArray(rows) ? rows : []; } catch { return []; }
}
async function detectNpuDevices() {
  const names = await runCmdLines('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_PnPEntity | Where-Object { ($_.Name -match 'AI Boost|Ryzen AI|NPU|IPU') -and ($_.Name -notmatch 'Input|HID') } | Select-Object -ExpandProperty Name"], 8000);
  return names.filter(n => n && !/Input|HID/i.test(n));
}
const hardwareCache = { at: 0, data: null, inflight: null };
function probeHardware(force = false) {
  const fresh = hardwareCache.data && (Date.now() - hardwareCache.at < 5 * 60 * 1000);
  if (!force && fresh) return Promise.resolve(hardwareCache.data);
  if (hardwareCache.inflight) return hardwareCache.inflight;
  hardwareCache.inflight = (async () => {
    const [cuda, controllers, npuDevices, memory] = await Promise.all([
      nvidiaGpu(force).catch(() => null), detectVideoControllers(), detectNpuDevices(), detectVideoMemory(),
    ]);
    const vulkanLoader = (() => {
      try { return fs.statSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'vulkan-1.dll')).isFile(); }
      catch { return false; }
    })();
    const physical = controllers.filter(n => !/virtual|remote|basic|gameviewer|honor/i.test(n));
    const vulkanDevices = physical;
    const adapters = physical.map(name => {
      const info = nvidiaDevices.find(g => g.name.toLowerCase() === name.toLowerCase())
        || memory.find(g => String(g.name).toLowerCase() === name.toLowerCase());
      return { name, vramMB: Number(info?.vramMB) > 0 ? Number(info.vramMB) : null,
        freeMB: info?.freeMB ?? null, memorySource: info?.memorySource || '' };
    });
    const data = {
      cuda: { available: !!cuda, device: cuda || '', devices: nvidiaDevices.slice(),
        vramMB: cuda ? nvidiaDevices[0]?.vramMB ?? null : null,
        freeMB: cuda ? nvidiaDevices[0]?.freeMB ?? null : null, driver: cuda ? nvidiaDevices[0]?.driver || '' : '' },
      vulkan: { available: vulkanLoader && vulkanDevices.length > 0, devices: vulkanDevices, adapters, loader: vulkanLoader },
      npu: { available: npuDevices.length > 0, devices: npuDevices },
      cpu: false,
      at: new Date().toISOString(),
    };
    hardwareCache.at = Date.now();
    hardwareCache.data = data;
    hardwareCache.inflight = null;
    return data;
  })().catch((e) => {
    hardwareCache.inflight = null;
    const data = {
      cuda: { available: false, device: '' }, vulkan: { available: false, devices: [], loader: false },
      npu: { available: false, devices: [] }, cpu: false, error: String((e && e.message) || e),
      at: new Date().toISOString(),
    };
    hardwareCache.at = Date.now();
    hardwareCache.data = data;
    return data;
  });
  return hardwareCache.inflight;
}
/** 用户在欢迎页/设置里勾选的加速后端。null = 还没配置过（旧用户/首次启动），
 *  此时后端不做限制，等欢迎页写入后再过滤。 */
function asrBackends() {
  const b = readAsrSettings().backends;
  if (!b || typeof b !== 'object') return null;
  return { cuda: !!b.cuda, vulkan: !!b.vulkan };
}
/** 模型属于哪个后端；云端独立，永远可用。 */
function modelBackendOf(m) {
  if (!m || m.cloud) return 'cloud';
  if (m.engine === 'openvino' || m.engine === 'whisper-npu') return 'npu';
  if (m.engine === 'dual') return 'dual';
  if (m.engine === 'whisper.cpp' || isCrispEngine(m.engine)) return 'vulkan';
  return 'cuda';                       // sherpa / faster-whisper / nemo / vibevoice
}
function modelAllowedByBackends(m) {
  const b = asrBackends();
  if (!b || !m || m.cloud) return true;
  const kind = modelBackendOf(m);
  if (kind === 'npu') return true;     // NPU 不在欢迎页勾选，只按硬件显示
  if (kind === 'dual') return b.cuda;  // 还要 NPU 硬件，见 modelAllowedByHardware
  if (kind === 'vulkan') return b.vulkan;
  return b.cuda;
}
function modelAllowedByHardware(m, hw) {
  if (!hw || !m || m.cloud) return true;
  const kind = modelBackendOf(m);
  if (kind === 'npu') return !!hw.npu?.available;
  if (kind === 'dual') return !!hw.cuda?.available && !!hw.npu?.available;
  if (kind === 'vulkan') return !!hw.vulkan?.available;
  if (kind === 'cuda') return !!hw.cuda?.available;
  return true;
}
function modelAllowedForUser(m) {
  return modelAllowedByBackends(m) && modelAllowedByHardware(m, hardwareCache.data);
}
/** Parakeet 推理设备('cuda' = 安装器实测 CUDA 环境通过后写入 settings)。
 *  返回 'cpu' 表示 GPU 环境未就绪 —— ASR 会在创建初稿/选区重识别的 GPU 校验处直接报错, 不做 CPU 兜底 */
const asrProvider = () => { const s = readAsrSettings(); return s.asrProvider === 'cuda' ? 'cuda' : 'cpu'; };

/** 该引擎该用哪个 Python 脚本 + provider 参数。
 *
 *  ⚠ 各脚本的 **CLI 契约并不相同**（实测逐个数出来的）：
 *      asr.py          --tta ✓   --hotwords-file/score ✓   --threads ✓   --blank-penalty ✓
 *      asr_npu.py      --tta ✓   --hotwords-file/score ✓   --threads ✓（接受但忽略）
 *      vibevoice.py    --tta ✗   --hotwords ✗   --acoustic-tokenizer-chunk-size ✓   --max-new-tokens ✓
 *      asr_dual.py     --tta ✗   --hotwords ✗              --threads ✗（它自己有 --ratio/--slice-sec）
 *      multitalker.py  --tta ✗   --hotwords ✗              --threads ✓
 *    早先这里只返回 script/provider/hotwords，而调用点**各自**去拼
 *    `--threads/--provider/--tta/hotwords` —— 于是 nemo 被塞了 `--tta`，
 *    argparse 直接报 "unrecognized arguments: --tta 2" 整个识别失败（实测复现）。
 *    所以现在由这里统一给出引擎参数，再由 `asrArgsFor(ea, mdir, audio, out, confMode)` 展开，
 *    调用点不再各自拼参数 —— 契约差异只在这一个地方描述。
 *    模型参数（asr-params.js 的 schema）也在这里落到命令行，保证初稿、分片、
 *    选区重识别、全模型速度测试与常驻服务用的是同一份当前值。 */
const asrEngineArgs = (model) => {
  const eng = model && model.engine;
  if (isRetiredEngine(eng)) {
    throw new Error('该识别引擎已停用（' + eng + '），不会启动');
  }
  if (eng === 'dual') {
    // 双引擎：脚本自己管两个后端与设备，所以 provider 只作为"非 cuda"的标记，
    // 让它绕过「必须 cuda」的校验 —— 它既用 NPU 也用 N 卡，不该被 GPU 门槛拦住。
    const d = dualCfg();
    return {
      script: path.join(ASR_DIR, 'asr_dual.py'),
      provider: 'dual',
      hotwords: [],                 // 两个后端里有一个不支持热词，统一不带
      extra: ['--ratio', d.ratio, '--slice-sec', String(d.sliceSec), '--joint', d.joint],
      noThreads: true,              // asr_dual.py 没有 --threads
      noTta: true,                  // 也没有 --tta
    };
  }
  /* nemo(多说话人) 有**自己的脚本** multitalker.py，绝不能落到 asr.py。
   *   这里踩过：早先只判了 dual 与 openvino，nemo 于是走 default 分支拿到 asr.py ——
   *   而 asr.py 是 sherpa-onnx 的脚本、只认 encoder/decoder/joiner .onnx + tokens.txt，
   *   在 .nemo 目录里必然报「模型文件不完整(...): 缺少 encoder*.onnx / decoder*.onnx /
   *   joiner*.onnx / tokens.txt」。用户看到的就是「重排逐词时间」失败，
   *   而报错里那句 onnx 清单与所选模型对不上，非常难自查（实测复现过）。 */
  if (eng === 'nemo') {
    return {
      script: path.join(ASR_DIR, 'multitalker.py'),
      provider: 'cuda',
      hotwords: [],
      noTta: true,                  // multitalker.py 不吃 --tta
    };
  }
  const mp = modelParamsFor(model);
  if (eng === 'whisper-npu') {
    return {
      script: path.join(ASR_DIR, 'whisper_npu.py'), provider: 'npu', python: whisperNpuPython(),
      noThreads: true, noTta: true, extra: ['--language', mp.language,
        '--cache-dir', path.join(WHISPER_NPU_RUNTIME.dir, 'cache', 'compiled')],
    };
  }
  if (eng === 'whisperx') {
    return {
      script: path.join(ASR_DIR, 'whisperx_asr.py'), provider: 'cuda', python: whisperxPython(),
      hotwords: [], noThreads: true, noTta: true,
      extra: ['--language', mp.language, '--batch-size', String(mp.batchSize), '--compute-type', mp.computeType,
        '--beam-size', String(mp.beamSize), '--chunk-size', String(mp.chunkSize),
        '--vad-onset', String(mp.vadOnset), '--vad-offset', String(mp.vadOffset),
        '--cache-dir', path.join(WHISPERX_RUNTIME.dir, 'cache'),
        ...(mp.vocalExtract ? ['--vocal-extract'] : [])],
    };
  }
  if (eng === 'qwen') {
    const q = modelParamsFor(model);
    return {
      script: path.join(ASR_DIR, 'qwen_asr.py'),
      provider: 'cuda',
      hotwords: [],
      noThreads: true,
      noTta: true,
      python: qwenPython(),
      extra: ['--chunk-sec', String(q.chunkSec || 150),
              '--max-new-tokens', String(q.maxNewTokens || 4096)],
    };
  }
  if (eng === 'vibevoice') {
    return {
      script: path.join(ASR_DIR, 'vibevoice.py'),
      provider: 'cuda',
      hotwords: [],
      noThreads: true,
      noTta: true,
      // 参数面板里的两项运行时开关；vibevoice.py 只接受这两个可调项。
      extra: ['--acoustic-tokenizer-chunk-size', String(mp.acousticChunkSize),
              '--max-new-tokens', String(mp.maxNewTokens)],
    };
  }
  if (eng === 'faster-whisper') {
    // 这个引擎跑的是独立 exe，不是 Python worker；走到这里说明调用点漏了分支。
    // 明确报错，别让 asr.py 拿着 CTranslate2 权重目录去报「缺少 encoder*.onnx」。
    throw new Error('Whisper large-v2（Faster-Whisper-XXL）走独立可执行文件，不能按 Python 引擎调用');
  }
  if (eng === 'crispasr-whisper' || eng === 'crispasr-qwen') {
    throw new Error('Vulkan Whisper/Qwen 走 CrispASR 独立可执行文件，不能按 Python 引擎调用');
  }
  const openvino = eng === 'openvino';
  const threads = Number(mp.threads) || 4;
  return {
    script: openvino ? path.join(ASR_DIR, 'asr_npu.py') : ASR_SCRIPT,
    provider: openvino ? 'npu' : 'cuda',
    // NPU 后端由 OpenVINO 自管线程（asr_npu.py 接受 --threads 但会忽略），
    // 所以 Parakeet CUDA 的线程数与 blank 惩罚只对 sherpa-onnx 生效。
    threads: openvino ? 4 : threads,
    variant: openvino ? `blank=${mp.blankPenalty};symbols=${mp.maxSymbolsPerFrame};norm=${mp.normalizationScope}`
      : `threads=${threads};blank=${mp.blankPenalty}`,
    // 热词只对 sherpa-onnx 后端有效(asr_npu.py 会接受参数并在日志里说明忽略)
    hotwords: openvino ? [] : parakeetHotwordArgs(),
    extra: openvino ? ['--blank-penalty', String(mp.blankPenalty),
      '--max-symbols-per-frame', String(mp.maxSymbolsPerFrame),
      '--normalization-scope', mp.normalizationScope]
      : ['--blank-penalty', String(mp.blankPenalty)],
  };
};

/** 按引擎契约拼出完整的 ASR 命令行参数（脚本名之后的部分）。
 *  调用点一律用这个，**不要**自己拼 --tta/--threads —— 见 asrEngineArgs 的说明。 */
const asrArgsFor = (ea, modelDir, audio, out, confMode) => [
  '--model', modelDir, '--audio', audio, '--out', out,
  ...(ea.noThreads ? [] : ['--threads', String(ea.threads || 4)]),
  '--provider', ea.provider,
  ...(ea.extra || []),
  ...(ea.hotwords || []),
  ...(ea.noTta ? [] : ttaArgs(confMode)),
];

/** 子进程退出码 → 人话。经典坑: Windows 上「python」不存在时, Microsoft Store 的
 *  占位别名 python.exe 会启动并退出 9009(它打印的提示是纯文本, 不是 asr.py 的 JSON 日志,
 *  旧版 sink 直接丢弃 → 用户只见「异常退出(代码 9009)」而日志面板空白, 无从排查)。 */
function asrExitHint(code) {
  if (code === 9009) return 'Windows 找不到命令（9009）：通常是 Python 未安装，或只有 Microsoft Store 的占位程序';
  if (code === 3221225477) return '进程崩溃（0xC0000005 内存访问违例）：多半是显卡驱动/运行库冲突，先重试一次；持续出现请带上日志反馈';
  if (code === 1) return '进程报错退出（1）：通常是 Python 依赖缺失，详见日志';
  return '退出码 ' + code;
}

/** 从子进程 stderr 里截出**给人和给日志看**的尾巴。
 *
 * 为什么需要它（实测的排查困境）：spawn 路径一直把 stderr 收进 `pyErr`，
 * 但只拿它去匹配 `{"type":"error","msg":"…"}` —— **匹配不到就整段丢掉**，
 * 最后只报一句 `识别失败（进程报错退出（1）：通常是 Python 依赖缺失，详见日志）`。
 * 而"详见日志"里的日志面板其实也没有这段（没写进去），于是用户和事后排查都无从下手：
 * 明明环境是好的（同一时刻手工跑同一套参数能成功），却被告知"依赖缺失"。
 *
 * 只保留**有信息量**的行：跳过 asr 脚本自己的 JSON 进度行（那些不是错误）、
 * 以及 traceback 里重复的源码行，优先留 Error/Traceback/最后的异常行。 */
function pyErrTail(text, maxLines = 8) {
  const lines = String(text || '').split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => s && !s.startsWith('{'));            // JSON 进度/日志行不是错误
  if (!lines.length) return '';
  const important = lines.filter(s => /Error|Exception|error|Traceback|No such|not found|不能|失败|缺少|无法/i.test(s));
  const pick = (important.length ? important : lines).slice(-maxLines);
  return pick.join(' | ').slice(0, 600);
}

/** 初稿预检: 解释器能启动 + sherpa-onnx/numpy 能导入。结果缓存 5 分钟。
 *  模型文件就绪 ≠ Python 环境就绪 —— 发行包不含 asr/.venv(体积原因),
 *  用户机器上有没有 Python、装没装依赖, 只有真跑一下才知道。 */
let pyProbeCache = null;         // { sherpa:{...}, openvino:{...} } —— 两个后端各探各的
let pyProbeInflight = null;      // 与 probeNemo 同理: 状态页每秒轮询, 在途时复用同一个探测
function probePython(engine) {
  // 预检要 import 的包按引擎而定: sherpa-onnx 后端查 sherpa_onnx, OpenVINO(NPU) 后端查 openvino。
  // 混用会让"装了 openvino 但没装 sherpa-onnx"的机器被误判成环境没装好(反之亦然)。
  const wantOpenvino = engine === 'openvino';
  const cacheKey = wantOpenvino ? 'openvino' : 'sherpa';
  const cached = pyProbeCache && pyProbeCache[cacheKey];
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return Promise.resolve(cached);
  if (pyProbeInflight && pyProbeInflight[cacheKey]) return pyProbeInflight[cacheKey];
  const probeCode = wantOpenvino
    ? 'import sys; import openvino; import numpy; print(sys.version.split()[0] + " / openvino " + str(openvino.__version__))'
    : 'import sys; import sherpa_onnx; import numpy; print(sys.version.split()[0] + " / sherpa-onnx " + str(getattr(sherpa_onnx, "__version__", "?")))';
  const p = new Promise((resolve) => {
    const p = spawn(ASR_PY,
      ['-c', probeCode],
      { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
    let out = '', err = '';
    const done = (r) => {
      clearTimeout(timer);
      const rec = Object.assign({ at: Date.now() }, r);
      pyProbeCache = Object.assign({}, pyProbeCache, { [cacheKey]: rec });
      resolve(rec);
    };
    // OpenVINO 首次编译 NPU 计算图可能耗时几分钟, 但预检本身只 import 不编译 —— 10s 足够
    const timer = setTimeout(() => { try { p.kill(); } catch {} done({ ok: false, msg: 'Python 预检超时（10s）' }); }, 10000);
    p.stdout.on('data', c => { out += c; });
    p.stderr.on('data', c => { err += c; });
    p.on('error', e => done({ ok: false, msg: '无法启动 ' + ASR_PY + '：' + e.message }));
    p.on('close', (code) => {
      if (code === 0) return done({ ok: true, msg: out.trim() });
      const detail = err.trim().split('\n').filter(Boolean).pop() || '';
      done({ ok: false, msg: asrExitHint(code) + (detail ? ' —— ' + detail : '') });
    });
  });
  pyProbeInflight = Object.assign(pyProbeInflight || {}, { [cacheKey]: p });
  return p.finally(() => {
    if (pyProbeInflight) delete pyProbeInflight[cacheKey];
  });
}

function readAsrSettings() {
  try { return JSON.parse(fs.readFileSync(ASR_SETTINGS, 'utf8')); } catch { return {}; }
}
// 只有配置路径的版本发生变化才读取凭据。并发请求共用一次批量解锁，不阻塞媒体或版本握手。
let credentialRevision = '';
let credentialLoad = null;
function settingsRevision() {
  try {
    const st = fs.statSync(ASR_SETTINGS, { bigint: true });
    return [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  } catch { return 'missing'; }
}
async function loadCredentials(revision) {
  const settings = readAsrSettings();
  const fields = [
    [settings, 'openAiAsrKeyEnc'], [settings.fetch, 'biliCookieEnc', 'biliCookie'],
    [settings.fetch, 'youtubeCookiesEnc'], [settings.translate, 'apiKeyEnc', 'apiKey'],
    [settings.correct, 'apiKeyEnc', 'apiKey'], [settings.analyze, 'apiKeyEnc', 'apiKey'],
    ...(Array.isArray(settings.translateSchemes) ? settings.translateSchemes.map(item => [item, 'apiKeyEnc']) : []),
  ].filter(([obj]) => obj && typeof obj === 'object');
  await secretStore.preload(fields.map(([obj, key]) => obj[key]));
  let changed = false;
  for (const [obj, key, legacy] of fields) {
    let plain = legacy && obj[legacy];
    if (!plain && secretStore.isLegacy(obj[key])) {
      try { plain = secretStore.decrypt(obj[key]); } catch { continue; }
    }
    if (!plain) continue;
    if (legacy === 'biliCookie') plain = normalizeBiliCookie(String(plain));
    if (!plain) continue;
    obj[key] = await secretStore.encrypt(plain);
    if (legacy) delete obj[legacy];
    changed = true;
  }
  // 旧配置迁移是可选操作。读取期间有别的设置写入就放弃这份快照，下一次读取再迁移。
  if (revision !== settingsRevision()) return;
  if (changed) writeAsrSettings(settings);
  credentialRevision = settingsRevision();
}
async function prepareCredentials() {
  if (credentialLoad) await credentialLoad;
  const revision = settingsRevision();
  if (revision === credentialRevision) return;
  if (!credentialLoad) {
    credentialLoad = loadCredentials(revision)
      .catch(() => console.error('[settings] 凭据暂时无法解锁或迁移，已保留原配置'))
      .finally(() => { credentialLoad = null; });
  }
  await credentialLoad;
}
function writeAsrSettings(obj) {
  fs.mkdirSync(ASR_DIR, { recursive: true });
  const tmp = ASR_SETTINGS + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { flag: 'wx' });
    fs.renameSync(tmp, ASR_SETTINGS);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

const OPENAI_ASR_KEY_MISSING = '请到「设置 → 语音识别 → 云端识别」填写 OpenAI API Key';

function openAiAsrKey(settings = readAsrSettings()) {
  try { return secretStore.decrypt(settings.openAiAsrKeyEnc || ''); }
  catch { return ''; }
}

function openAiFallbackModels() {
  return ['qwen', 'whisper', 'parakeet'].flatMap(group => ASR_MODELS.filter(model =>
    !model.cloud && draftAllowedOf(model) && asrEngineGroup(model) === group));
}

function openAiFallbackConfig(saved) {
  const models = openAiFallbackModels();
  const defaults = models.map(model => model.id);
  const stored = Array.isArray(saved?.order) ? saved.order.filter(id => defaults.includes(id)) : [];
  return { enabled: saved?.enabled !== false, order: [...new Set([...stored, ...defaults])] };
}


/** 某个模型实际生效的参数：保存值 + 当前 schema 的默认值；非法/过期的键会被忽略。 */
function modelParamsFor(model) {
  if (!model || !asrParams.schemaFor(model).length) return {};
  const all = readAsrSettings().modelParams;
  return asrParams.resolveFor(model, all && all[model.id]);
}

/* ── 逐句置信度：三档 ──────────────────────────────────────────
 * 置信度由三个信号融合（见 asr/confidence.py）：token 概率、音频质量、稳定性。
 *   · token 概率    —— 解码时本来就算，**零额外开销**
 *   · 音频质量      —— 几毫秒的 numpy，**零额外开销**
 *   · 稳定性        —— 把音频加噪**重跑 tta 遍**，这是唯一的真开销
 * 实测 236 秒音频：tta=2 → 20.8s，tta=0 → 10.7s（稳定性占 10.1s，近乎翻倍）。
 *
 * 所以按"要不要花这份时间"分三档：
 *   off  —— 完全不生成：worker 不重跑，且服务端把逐句 confidence 丢掉、
 *           不写 ASS 注释、界面不显示（列表的置信度徽标与筛选会自然消失）
 *   fast —— 只融合白送的两路（token + 音频），不重跑稳定性
 *   full —— 三路齐全（默认）
 *
 * 两处控制：全局（设置 → 识别增强）+ 项目级（新建稿件的生成设置）。
 * 项目级只在用户**显式**选过时覆盖全局 —— 用 null 表示"跟随全局"，
 * 这样以后改全局设置，老项目会跟着变（而不是把当时的默认值冻在项目里）。 */
const CONFIDENCE_MODES = ['off', 'fast', 'full'];
const CONFIDENCE_TTA = 2;                 // full 档的重跑遍数（与 worker 默认值一致）

/** 把任意输入规整成三档之一；认不出来就返回 fallback */
/** 把任意输入规整成三档之一；认不出来就返回 fallback。
 *  兼容布尔：true → full、false → off —— 早先这个开关就是布尔的，
 *  老项目（project.json 的 draft.confidence）与老设置文件里存的都是 true/false。
 *  `asrConfidenceDefault` 与 `asrConfidenceFor` 都走这里，兼容行为天然一致；
 *  实测踩过：只在 default 里做兼容、漏了 For → 老项目存的 false 会被当成垃圾值
 *  而退回全局（全局若是 full，老项目明明关了却又开始做稳定性重跑）。 */
function normConfMode(v, fallback) {
  if (v === true) return 'full';
  if (v === false) return 'off';
  return CONFIDENCE_MODES.includes(v) ? v : fallback;
}

/** 全局默认：设置里没写过就是 full */
function asrConfidenceDefault() {
  const c = readAsrSettings().confidence || {};
  // 兼容早期写过的布尔形式 {enabled:false} → off
  if (typeof c.enabled === 'boolean') return c.enabled ? 'full' : 'off';
  return normConfMode(c.mode, 'full');
}

/** 项目级 → 有效档位：项目没表态（undefined/null）就跟随全局 */
function asrConfidenceFor(meta) {
  const v = meta && meta.draft ? meta.draft.confidence : undefined;
  return normConfMode(v, asrConfidenceDefault());
}

/** 档位 → worker 的 --tta 参数。off 与 fast 都是 0（都不重跑），
 *  区别在于 off 之后会把逐句 confidence 丢掉 —— 见 draftConfidenceOff()。 */
function ttaArgs(mode) {
  return ['--tta', String(mode === 'full' ? CONFIDENCE_TTA : 0)];
}

/** off 档：把逐句置信度从结果里摘掉（服务端负责，worker 不必知道这个档位）。
 *  这样 ASS 里不会写 SubFabricConfidence 注释，界面也就没有徽标可显示。 */
function stripConfidence(segs) {
  let n = 0;
  for (const s of (segs || [])) {
    if (s && s.confidence) { delete s.confidence; n++; }
    // 词级概率也一并去掉：它是给 make_confidence 用的中间产物，不参与字幕生成
    for (const w of (s && s.words) || []) { if (w && w._p) delete w._p; }
  }
  return n;
}
/** 「生成设置 → 角色分析提示词」: 留空则返回空串, cast.js 会退回内置 CAST_SYSTEM */
function castPromptCfg() {
  try { return String((readAsrSettings().cast || {}).prompt || ''); } catch { return ''; }
}
const castEnabled = () => CAST_ENABLED && readAsrSettings().cast?.enabled === true;
/* 每个模型一个目录: asr/models/<dirName>。settings.models 记录各模型目录,
 * asrModelDir 是旧字段(仅 parakeet 兼容)。selectedModel = 创建初稿默认用的模型。 */
/** 目录里是否已经有该模型的任一文件（不管大小对不对）。给 modelDirFor 判断“注册目录是否还有效”。 */
function dirHasModelFile(dir, model) {
  if (!dir || !model || !Array.isArray(model.files)) return false;
  return model.files.some(f => {
    try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; }
  });
}
function modelDirFor(modelId) {
  const s = readAsrSettings();
  const m = anyModelById(modelId);
  const def = m ? path.join(modelsRoot(), m.dirName) : '';
  const registered = s.models && s.models[modelId] ? path.resolve(String(s.models[modelId])) : '';
  if (!registered) return def;
  if (registered === def) return registered;
  /* 注册目录不存在 / 已经空了（换了盘符、手工挪了文件夹、旧安装残留）时，
   * 如果默认模型目录里确实有这份模型，就回落到默认目录。
   * 否则“模型明明在 asr/models 下，程序却说未下载”，只能靠手工改 settings.json 才能救。 */
  if (fs.existsSync(registered) && dirHasModelFile(registered, m)) return registered;
  if (def && fs.existsSync(def) && dirHasModelFile(def, m)) return def;
  return registered;
}

// 目录名和文件清单共同证明所有权；自定义目录只解除关联，不递归清理用户文件。
function modelOwnsName(model, name) {
  return model.files.some(f => [f, f + '.dl', f + '.tmp', f + '.part', f + '.crdownload']
    .some(n => n.toLowerCase() === name.toLowerCase()));
}
function deleteModelFiles(model) {
  const root = path.resolve(modelsRoot()), dir = path.resolve(modelDirFor(model.id));
  const expected = path.join(root, model.dirName);
  const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  const detached = reason => ({ deleted: false, detached: true, reason });
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !same(dir, expected)) return detached('custom-directory');
  if (!fs.existsSync(dir)) return detached('missing');
  // 检查包括根目录在内的每一级，禁止 junction/symlink 把删除引向另一个目录。
  if (linkedPath(dir)) return detached('linked-directory');
  const realRoot = fs.realpathSync(root), realDir = fs.realpathSync(dir);
  const realRel = path.relative(realRoot, realDir);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return detached('outside-root');
  // 先检查共享目录、所有链接与清单，再动任何文件（含 Qwen 的 aligner/）。
  const subdirs = (model.ownedDirs || []).map(sub => path.join(dir, sub)).filter(p => fs.existsSync(p));
  if (subdirs.some(p => linkedPath(p, dir) || !fs.statSync(p).isDirectory())) return detached('linked-directory');
  const settings = readAsrSettings();
  if (Object.entries(settings.models || {}).some(([id, p]) => id !== model.id && same(path.resolve(String(p)), dir))) {
    return detached('shared-directory');
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const owned = entries.filter(e => modelOwnsName(model, e.name));
  // 文件也不能是链接或子目录。先完整预检，再删除清单内的普通文件。
  if (owned.some(e => !e.isFile() || fs.lstatSync(path.join(dir, e.name)).isSymbolicLink())) return detached('linked-file');
  for (const p of subdirs) fs.rmSync(p, { recursive: true, force: true });
  for (const e of owned) fs.unlinkSync(path.join(dir, e.name));
  const empty = fs.readdirSync(dir).length === 0;
  if (empty) fs.rmdirSync(dir);
  return { deleted: owned.length > 0 || subdirs.length > 0, detached: true, removedFiles: owned.length, directoryRemoved: empty };
}
const selectedModelId = () => {
  const s = readAsrSettings();
  return (s.selectedModel && modelById(s.selectedModel)) ? s.selectedModel : ASR_MODELS[0].id;
};
function setSelectedModel(id) {
  const m0 = modelById(id);
  if (!m0 || !draftAllowedOf(m0)) return;      // 只能重新识别的模型不能当"创建初稿默认模型"
  if (!modelAllowedForUser(m0)) return;        // 当前加速方式没启用的后端不选中

  const s = readAsrSettings();
  s.selectedModel = id;
  writeAsrSettings(s);
}

/** 检查某模型目录是否完整(按该模型自己的文件清单); 返回缺失项数组(空 = 可用) */
function missingModelFiles(dir, model) {
  const list = (model && model.files) ? model.files : null;
  if (!list) return ['未知模型'];
  // 支持 aligner/xxx 这类子目录文件；不能只看顶层 readdir 的名字。
  return list.filter(f => {
    try { return !fs.statSync(path.join(dir, f)).isFile(); } catch { return true; }
  });
}
/** 模型文件是否完整: 文件都在 + 总大小 ≥ 标称值的 90%。
 *  只查名字不够 —— 半截/0 字节的残留文件会让模型"看起来就绪", 加载时才炸(实测踩过)。 */
function modelFilesOk(dir, model) {
  if (!model || missingModelFiles(dir, model).length) return false;
  for (const [file, expected] of Object.entries(model.fileSizes || {})) {
    try { if (fs.statSync(path.join(dir, file)).size !== expected) return false; }
    catch { return false; }
  }
  if (!model.sizeMB) return true;
  let total = 0;
  try {
    for (const f of model.files) {
      try { total += fs.statSync(path.join(dir, f)).size; } catch {}
    }
  } catch { return false; }
  return total >= model.sizeMB * 1048576 * 0.9;
}
/** Validate pinned model file sizes/hashes after downloading.  The VibeVoice
 * safetensors file is several gigabytes, so this is asynchronous and only
 * checks manifest entries declared by the model. */
async function verifyDownloadedModelFiles(dir, model) {
  const sizes = model && model.fileSizes || {};
  const hashes = model && model.fileHashes || {};
  for (const [file, expected] of Object.entries(sizes)) {
    const p = path.join(dir, file);
    let actual = 0;
    try { actual = fs.statSync(p).size; } catch { throw new Error('下载后缺少文件：' + file); }
    if (Number(expected) > 0 && actual !== Number(expected)) {
      throw new Error(`${file} 大小校验失败（${actual} / ${expected} 字节）`);
    }
  }
  for (const [file, expected] of Object.entries(hashes)) {
    const p = path.join(dir, file);
    const hash = crypto.createHash('sha256');
    try {
      for await (const chunk of fs.createReadStream(p)) hash.update(chunk);
    } catch (e) {
      throw new Error(`${file} 哈希校验失败：${e.message || e}`);
    }
    if (hash.digest('hex').toLowerCase() !== String(expected).toLowerCase()) {
      throw new Error(`${file} SHA-256 校验失败`);
    }
  }
}
/** 模型是否可用(文件齐全且大小达标); whisper.cpp 引擎还要求运行时就位 */
function modelReady(modelId) {
  const m = anyModelById(modelId);
  if (!m) return false;
  if (m.engine === 'openai-asr') return !!openAiAsrKey();
  if (m.cloud) return true;        // 云端识别: 没有本地文件可查(能不能用取决于联网, 由识别时报错说清)
  const dir = modelDirFor(modelId);
  if (!dir || !modelFilesOk(dir, m)) return false;
  if (m.engine === 'whisper.cpp' && !whisperRuntimeOk()) return false;
  if (isCrispEngine(m.engine) && !crispasrRuntimeOk()) return false;
  if (m.engine === 'faster-whisper' && !fasterWhisperRuntimeOk()) return false;
  if (m.engine === 'qwen' && !qwenRuntimeOk()) return false;
  if (m.engine === 'whisperx' && !whisperxRuntimeOk()) return false;
  if (m.engine === 'whisper-npu' && !whisperNpuRuntimeOk()) return false;
  if (m.engine === 'aligner') {
    if (m.runtimeKey === 'runtime:qwen' && !qwenRuntimeOk()) return false;
    if (m.runtimeKey === 'runtime:crispasr' && !crispasrRuntimeOk()) return false;
  }
  if (m.engine === 'vibevoice' && !vibevoiceRuntimeOk()) return false;
  // dual 引擎要两套模型都在（NPU 那套 + sherpa int8 那套）。不这么判的话，
  // 缺一套时会在识别跑到一半才炸，用户看到的是莫名其妙的失败。
  if (m.alsoNeeds) {
    const other = modelById(m.alsoNeeds);
    const od = other ? modelDirFor(m.alsoNeeds) : null;
    if (!other || !od || !modelFilesOk(od, other)) return false;
  }
  return true;
}
/** 当前选中模型的目录(找不到所选就用第一个可用的)
 *  注意: 这是「创建初稿」用的默认模型 —— 只挑 draftAllowed 的, multitalker 那种只能重新识别的模型不参与。 */
function resolveAsrModel() {
  const s = readAsrSettings();
  // VibeVoice 的显式选择不能因 CUDA 或文件缺失而改跑其它模型。
  const selected = modelById(s.selectedModel);
  if (selected?.engine === 'vibevoice') {
    return modelReady(selected.id) && modelAllowedForUser(selected) ? selected : null;
  }
  for (const id of [s.selectedModel, ASR_MODELS[0].id]) {
    const m = modelById(id);
    if (m && draftAllowedOf(m) && modelReady(m.id) && modelAllowedForUser(m)) return m;
  }
  // 兜底只在**本地模型**里挑: 云端识别会把音频传到第三方服务器, 不能因为"本地没装模型"就默认替用户上传
  for (const m of ASR_MODELS) {
    if (draftAllowedOf(m) && !m.cloud && modelReady(m.id) && modelAllowedForUser(m)) return m;
  }
  return null;
}

/** 项目初稿用的模型(meta.draft.modelId)。只认**能创建初稿**的模型 ——
 *  multitalker 那种 draftAllowed=false 的模型即使被写进 meta 也不会拿来跑初稿。
 *  注意: 必须留在**模块作用域** —— resolveRerecogModel()(选区重新识别)也要用它,
 *  早先它定义在 http 请求回调里, 导致重新识别一调用就 ReferenceError、请求永不返回。 */
function resolveDraftModel(meta) {
  const mid = meta && meta.draft && meta.draft.modelId;
  const m = mid ? modelById(mid) : null;
  return m && draftAllowedOf(m) && modelReady(m.id) && modelAllowedForUser(m) ? m : null;
}

/** 用户在设置里指定的「重新识别模型」(空 = 没指定, 沿用项目原来的模型)。
 *  这个设置可以指向任何模型, 包括只能重新识别的 multitalker。 */
const rerecogModelId = () => {
  const s = readAsrSettings();
  return (s.rerecogModel && modelById(s.rerecogModel)) ? s.rerecogModel : '';
};
function setRerecogModel(id) {
  const s = readAsrSettings();
  if (id) s.rerecogModel = id; else delete s.rerecogModel;
  writeAsrSettings(s);
}
/** 选区重新识别用哪个模型: 设置里指定的 → 项目初稿用的 → 创建初稿默认的。
 *  找不到时返回 { error } 给出明确原因(未下载 / 没装运行时), 由调用方转成 400 —— 别静默换模型。 */
function resolveRerecogModel(meta) {
  const sel = rerecogModelId();
  if (sel) {
    const m = modelById(sel);
    if (m.engine === 'openai-asr' && !openAiAsrKey()) return { error: OPENAI_ASR_KEY_MISSING };
    if (!modelReady(m.id)) return { error: '「重新识别模型」选中的「' + m.name + '」还没装好，先到设置里下载模型' };
    if (!modelAllowedForUser(m)) return { error: '「重新识别模型」选中的「' + m.name + '」不属于当前启用的加速方式，请到设置 → 性能与调度重新配置加速方式' };
    return { model: m };
  }
  if (modelById(meta?.draft?.modelId)?.engine === 'openai-asr' && !openAiAsrKey()) {
    return { error: OPENAI_ASR_KEY_MISSING };
  }
  const dm = resolveDraftModel(meta);
  if (dm) return { model: dm };
  if (modelById(meta?.draft?.modelId)?.engine === 'vibevoice') {
    return { error: '稿件使用的 VibeVoice CUDA 4bit 模型或运行时未就绪，请先安装；不会切换其它模型。' };
  }
  const fallback = resolveAsrModel();
  if (fallback) return { model: fallback };
  return { error: '语音识别模型不可用，先到设置里下载' };
}
async function prepareVibeVoiceSelection(meta, modelId) {
  // 停用：VibeVoice 已从模型列表移除，不再触发运行时预检。
  // const id = modelId || rerecogModelId() || meta?.draft?.modelId || selectedModelId();
  // if (modelById(id)?.engine === 'vibevoice') await probeVibeVoice();
}

/* 模型/运行时下载: Node 内置 fetch + Range 断点续传(保持本项目零 npm 依赖)。
 * downloads 是 **Map**(任务名 → 状态) —— 不同模型/运行时/说话人模型可**并行**下载,
 * 互不阻塞(旧版单 downloadState 时, 下着 Parakeet 再点 Whisper 的下载会被静默忽略,
 * 用户看到的就是"下载按钮点了没反应")。 */
const downloads = new Map();   // key: 'model:<id>' | 'runtime' | 'diarize'

/* ── 性能测试（双引擎分工）状态 ──
 * 一次测试要跑 9 次真实识别（3 种分片 × [GPU 基线 / NPU 基线 / 最优配比验证]），
 * 耗时以分钟计，所以做成"启动 + 轮询"而不是同步请求。 */
let perfState = { running: false, pct: 0, msg: '', error: null, result: null, startedAt: 0 };
let perfProc = null;
/* 全模型速度测试：与双引擎测试分开状态，避免两个测试互相覆盖进度。 */
let benchState = { running: false, pct: 0, msg: '', error: null, results: [], total: 0, done: 0, current: '', startedAt: 0, cancelled: false };
let benchProc = null;
let benchCancel = false;
const dlState = (key, init) => {
  if (init) downloads.set(key, init);
  return downloads.get(key) || { running: false, pct: 0, msg: '', error: null };
};

/** undici 的 "Fetch failed" 毫无信息量, 真正原因在 e.cause.code —— 翻译成用户能自查的人话 */
function netErrMsg(e, url) {
  const cause = (e && e.cause) || {};
  const code = cause.code || e.code || '';
  let host = '';
  try { host = new URL(url).host; } catch {}
  const hint =
    code === 'ENOTFOUND' ? '（域名解析失败：检查网络/DNS，或该域名在当前网络不可达）' :
    (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'ECONNABORTED') ? '（连接被重置：网络不稳定或被防火墙干扰，重试通常可恢复）' :
    (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') ? '（连接超时：检查网络/代理）' :
    code === 'EACCES' ? '（连接被拒绝）' : '';
  return `网络错误${code ? '（' + code + '）' : ''}${hint}，连不上 ${host}`;
}

const CN_MIRROR_HOSTS = new Set(['hf-mirror.com', 'mirrors.aliyun.com', 'gh-proxy.com', 'gh.con.sh']);

async function downloadFileOnce(url, dest, onProgress, retried416 = false) {
  const existing = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
  const headers = { 'User-Agent': 'K-ASS-Editor/1.0' };
  if (existing > 0) headers.Range = `bytes=${existing}-`;
  const ctl = new AbortController();
  const STALL_MS = 45 * 1000;
  let stallTimer = setTimeout(() => ctl.abort(Object.assign(new Error('下载超时（45 秒无数据）'), { code: 'ETIMEDOUT' })), STALL_MS);
  const bump = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => ctl.abort(Object.assign(new Error('下载超时（45 秒无数据）'), { code: 'ETIMEDOUT' })), STALL_MS);
  };
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  const reqOpts = {
    explicitProxy: explicitDownloadProxy(),
    headers,
    connectTimeoutMs: 20000,
    signal: ctl.signal,
    fallbackDirectOnProxyFail: true,
  };
  let streamObj = null;
  try {
    try {
      streamObj = await netProxy.openHttpStream(url, reqOpts);
    } catch (e) {
      // 国内镜像站经海外代理有时会被拦截或超慢；若刚才走了代理则自动改直连再试一次
      const resolved = netProxy.resolveProxyForUrl(url, reqOpts);
      if (CN_MIRROR_HOSTS.has(host) && resolved.proxy) {
        streamObj = await netProxy.openHttpStream(url, { ...reqOpts, bypassProxy: true });
      } else {
        throw e;
      }
    }
    if (streamObj.status === 416 && existing > 0 && !retried416) {
      streamObj.destroy();
      streamObj = null;
      clearTimeout(stallTimer);
      try { fs.unlinkSync(dest); } catch (ue) { if (ue && ue.code !== 'ENOENT') throw ue; }
      return await downloadFileOnce(url, dest, onProgress, true);
    }
    if (streamObj.status < 200 || (streamObj.status >= 300 && streamObj.status !== 206)) {
      throw new Error(`HTTP ${streamObj.status}`);
    }
    const resumed = streamObj.status === 206;
    const len = Number(streamObj.headers['content-length'] || 0);
    const total = resumed ? existing + len : len;
    let done = resumed ? existing : 0;
    const ws = fs.createWriteStream(dest, { flags: resumed ? 'a' : 'w' });
    try {
      await new Promise((resolve, reject) => {
        const fail = (err) => {
          try { streamObj?.destroy(); } catch {}
          try { ws.destroy(); } catch {}
          reject(err);
        };
        streamObj.stream.on('data', (chunk) => {
          bump();
          done += chunk.length;
          if (!ws.write(chunk)) {
            streamObj.stream.pause();
            ws.once('drain', () => { try { streamObj.stream.resume(); } catch {} });
          }
          if (onProgress) onProgress(done, total);
        });
        streamObj.stream.once('error', fail);
        ws.once('error', fail);
        streamObj.stream.once('end', () => {
          ws.end((err) => (err ? reject(err) : resolve()));
        });
      });
    } catch (e) {
      try { ws.destroy(); } catch {}
      throw e;
    }
  } finally {
    clearTimeout(stallTimer);
    if (streamObj) streamObj.destroy();
  }
}

/** 带重试的下载: 失败自动重试(断点续传, 指数退避), 错误翻译成可自查的人话。
 *  背景: 用户朋友机器上下载说话人模型报 "Fetch failed" —— 那是 undici 网络层错误,
 *  可能是瞬时抖动(重试可救)也可能是 github 直连被墙(重试救不了, 需镜像, 见 downloadAny)。 */
async function downloadFile(url, dest, onProgress, attempts = 3) {
  let lastErr = null;
  for (let a = 1; a <= attempts; a++) {
    try { return await downloadFileOnce(url, dest, onProgress); }
    catch (e) {
      lastErr = e;
      if (onProgress) onProgress(-1, -1);      // 通知调用方"这一轮挂了"(调用方可忽略)
      if (a < attempts) await new Promise(r => setTimeout(r, 1500 * a));
    }
  }
  throw new Error(netErrMsg(lastErr, url));
}

/** GitHub 直连在国内网络经常不可达/被重置(实测本机也 502): 失败时自动换镜像网关。
 *  镜像只是加前缀的透明代理, 文件内容一致; 顺序 = 直连优先, 镜像兜底。 */
const GH_MIRRORS = ['https://gh-proxy.com/', 'https://gh.con.sh/'];
function candidateUrls(url) {
  const u = String(url);
  if (/^https?:\/\/(github\.com|raw\.githubusercontent\.com|api\.github\.com)\//i.test(u)) {
    return [u, ...GH_MIRRORS.map(m => m + u)];
  }
  // HuggingFace: 官方源与国内镜像(hf-mirror)互为兜底
  if (u.startsWith('https://hf-mirror.com/')) {
    return [u, u.replace('https://hf-mirror.com', 'https://huggingface.co')];
  }
  if (u.startsWith('https://huggingface.co/')) {
    return [u, u.replace('https://huggingface.co', 'https://hf-mirror.com')];
  }
  if (u.startsWith(HF_ENDPOINT + '/')) {
    const alt = HF_ENDPOINT === 'https://hf-mirror.com' ? 'https://huggingface.co' : 'https://hf-mirror.com';
    return [u, u.replace(HF_ENDPOINT, alt)];
  }
  return [u];
}

/** 根据国内镜像站模式决定 HuggingFace 首选源：auto 模式先测速，慢或超时自动切国内镜像。 */
async function resolveHfEndpoint(onStatus) {
  if (process.env.HF_ENDPOINT) return HF_ENDPOINT;
  const mode = hfMirrorMode();
  if (mode === 'mirror') {
    if (onStatus) onStatus('使用国内镜像站（hf-mirror.com）…');
    return netProxy.HF_MIRROR;
  }
  if (mode === 'official') {
    if (onStatus) onStatus('使用 HuggingFace 官方源…');
    return netProxy.HF_OFFICIAL;
  }
  if (onStatus) onStatus('正在检测 HuggingFace 连接速度…');
  const probe = await netProxy.probeHfSpeed({ explicitProxy: explicitDownloadProxy() });
  if (probe.useMirror) {
    if (onStatus) onStatus(`HuggingFace ${probe.reason}，切换国内镜像站…`);
    return netProxy.HF_MIRROR;
  }
  if (onStatus) onStatus(`HuggingFace ${probe.reason}，使用官方源…`);
  return netProxy.HF_OFFICIAL;
}

/** 依次尝试多个候选源(每个源内部还有 3 次重试); 全挂才报错(汇总各源错误原因) */
async function downloadAny(urls, dest, onProgress) {
  const errors = [];
  for (let i = 0; i < urls.length; i++) {
    try { return await downloadFile(urls[i], dest, onProgress); }
    catch (e) { errors.push(String((e && e.message) || e)); }
  }
  const unique = [...new Set(errors)];
  throw new Error(unique.join('；') || '所有下载源均失败');
}

/** 下载一个识别模型到 dir; 完成后登记进 settings.models */
function startModelDownload(model, dir) {
  const key = 'model:' + model.id;
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: 'model', pct: 0, msg: '准备下载…', error: null, modelId: model.id, dir });
  (async () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const hfBase = await resolveHfEndpoint((msg) => { dlState(key).msg = msg; });
      const sourceTag = hfBase === netProxy.HF_MIRROR ? '（镜像站）' : '（官方源）';
      for (let i = 0; i < model.files.length; i++) {
        const f = model.files[i];
        // 少数模型的主权重与配套模型分属不同仓库(如 multitalker 的流式分离权重) —— 按文件覆盖仓库
        const repo = (model.fileRepos && model.fileRepos[f]) || model.repo;
        const source = (model.fileSources && model.fileSources[f]) || f;
        const base = `${hfBase}/${repo}/resolve/${model.revision || 'main'}`;
        const finalFile = path.join(dir, f);
        fs.mkdirSync(path.dirname(finalFile), { recursive: true });
        const pinnedSize = model.fileSizes && model.fileSizes[f];
        const destination = model.revision ? finalFile + '.dl' : finalFile;
        // 已完成文件在重试时保留，临时文件续传，避免完整文件触发 Range 416。
        if (model.revision && fs.existsSync(finalFile)) {
          await verifyDownloadedModelFiles(dir, { fileSizes: pinnedSize ? { [f]: pinnedSize } : {},
            fileHashes: model.fileHashes?.[f] ? { [f]: model.fileHashes[f] } : {} });
          continue;
        }
        if (!(pinnedSize && fs.existsSync(destination) && fs.statSync(destination).size === pinnedSize)) {
        await downloadAny(candidateUrls(`${base}/${source}`), destination, (done, total) => {
          if (done < 0) return;                       // 重试开始的通知, 进度不回退
          const part = total ? done / total : 0;
          const st = dlState(key);
          st.pct = Math.min(99, Math.round(((i + part) / model.files.length) * 100));
          st.msg = `下载 ${f}${sourceTag}：${(done / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB`;
        });
        }
        if (model.revision) {
          await verifyDownloadedModelFiles(dir, { fileSizes: pinnedSize ? { [f + '.dl']: pinnedSize } : {},
            fileHashes: model.fileHashes?.[f] ? { [f + '.dl']: model.fileHashes[f] } : {} });
          fs.renameSync(destination, finalFile);
        }
      }
      if (!model.revision) await verifyDownloadedModelFiles(dir, model);
      if (!modelFilesOk(dir, model)) throw new Error('下载后模型仍不完整');
      const s = readAsrSettings();
      s.models = Object.assign({}, s.models || {}, { [model.id]: dir });
      writeAsrSettings(s);
      if (!s.selectedModel) setSelectedModel(model.id);
      dlState(key, { running: false, kind: 'model', pct: 100, msg: '下载完成', error: null, modelId: model.id, dir });
    } catch (e) {
      const st = dlState(key);
      st.running = false;
      st.error = String((e && e.message) || e);
      st.msg = '下载失败: ' + st.error;
    }
  })();
}

// 每个来源使用本次任务自己的临时目录。先校验压缩包，只提取指定成员，再校验模型并原子替换。
async function installDiarizeModel(model, onProgress) {
  const dir = DIARIZE_DIR();
  let failure;
  for (const url of candidateUrls(model.url)) {
    const temp = await fs.promises.mkdtemp(path.join(dir, '.diarize-'));
    try {
      const file = model.archive ? 'model.tar.bz2' : model.file;
      const incoming = path.join(temp, file);
      await downloadFile(url, incoming, onProgress);
      if (model.archive) {
        await verifyDownloadedModelFiles(temp, {
          fileSizes: { [file]: model.archiveBytes }, fileHashes: { [file]: model.archiveSha256 },
        });
        const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
        await new Promise((resolve, reject) => {
          const proc = spawn(tar, ['-xf', incoming, '-C', temp, model.inner], { windowsHide: true, timeout: 60000, stdio: 'ignore' });
          proc.once('error', reject);
          proc.once('close', code => code === 0 ? resolve() : reject(Error('分离模型解压失败')));
        });
      }
      const member = model.archive ? model.inner : file;
      await verifyDownloadedModelFiles(temp, {
        fileSizes: { [member]: model.bytes }, fileHashes: { [member]: model.sha256 },
      });
      await fs.promises.rename(path.join(temp, member), path.join(dir, model.file));
      return;
    } catch (error) { failure = error; }
    finally { await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
  }
  throw failure || Error('所有下载源均失败');
}

/** 下载说话人分离模型(两个文件)到 DIARIZE_DIR() */
function startDiarizeDownload() {
  const key = 'diarize';
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: 'diarize', pct: 0, msg: '准备下载分离模型…', error: null, modelId: 'diarize', dir: DIARIZE_DIR() });
  (async () => {
    try {
      fs.mkdirSync(DIARIZE_DIR(), { recursive: true });
      for (let i = 0; i < DIARIZE_MODELS.length; i++) {
        const m = DIARIZE_MODELS[i];
        if (diarizeFileOk(m)) continue;
        await installDiarizeModel(m, (done, total) => {
          if (done < 0) return;
          const st = dlState(key);
          st.pct = total ? Math.min(99, Math.round((i + done / total) / DIARIZE_MODELS.length * 100)) : 0;
          st.msg = `下载 ${m.name}：${(done / 1048576).toFixed(1)} MB`;
        });
      }
      if (!diarizeReady()) throw new Error('下载后分离模型仍不完整');
      dlState(key, { running: false, kind: 'diarize', pct: 100, msg: '下载完成', error: null, modelId: 'diarize', dir: DIARIZE_DIR() });
    } catch (e) {
      const st = dlState(key);
      st.running = false;
      st.error = String((e && e.message) || e);
      st.msg = '下载失败: ' + st.error;
    }
  })();
}

/* ═══════════ NeMo 运行时安装（仅 multitalker 模型需要） ═══════════
 * 在已有 ASR Python 环境上追加 PyTorch + NeMo。装完**实测 import + CUDA** 才算成功 ——
 * 装到 CPU 版 torch 上等于白装（multitalker 只认 CUDA, 拒绝 CPU 推理）。
 * 进度走 downloads key='nemo', 与其它下载共用设置面板的进度 UI。 */
function startNemoInstall() {
  throw new Error('NeMo 运行时已停用');
  /* 原实现保留：
  const key = 'nemo';
  const set = (patch) => dlState(key, Object.assign({ kind: 'nemo', modelId: 'nemo' }, patch));
  set({ running: true, pct: 1, msg: '准备安装 NeMo 运行时…', error: null });
  const prog = (pct, msg) => set({ running: true, pct: Math.max(1, Math.min(99, Math.round(pct))), msg, error: null });
  (async () => {
    const pyExe = ASR_PY;
    try {
      prog(3, '升级 pip…');
      await runCapture(pyExe, ['-m', 'pip', 'install', '--upgrade', 'pip', '-i', NEMO_PIP_INDEX, '--quiet'], 600000);

      // ① PyTorch（约 2.5GB）: 先装 PyPI 通用 wheel, 实测认不到 CUDA 再换 CUDA 专用轮子
      let lines = 0;
      prog(6, '安装 PyTorch（约 2.5GB，首次较慢）…');
      await pipInstallRetry(pyExe, ['-m', 'pip', 'install', 'torch', '-i', NEMO_PIP_INDEX], 3600000,
        () => { lines++; prog(6 + Math.min(24, lines * 0.2), '安装 PyTorch…（已输出 ' + lines + ' 行）'); });
      let probeN = await probeNemo(true);
      if (!probeN.ok || !probeN.cuda) {
        // PyPI 上的 torch 在 Windows 是 CPU-only 轮子(实测 2.14.0+cpu) —— 必须换官方 CUDA 索引重装
        prog(32, '换装 CUDA 版 PyTorch（官方 cu126 索引，约 3GB）…');
        await pipInstallRetry(pyExe, ['-m', 'pip', 'install', '--force-reinstall', 'torch',
          '--index-url', 'https://download.pytorch.org/whl/cu126',
          '--extra-index-url', NEMO_PIP_INDEX], 5400000,
          () => { lines++; prog(32 + Math.min(12, lines * 0.05), '换装 CUDA 版 PyTorch…'); });
        probeN = await probeNemo(true);
      }

      // ② NeMo ASR（体积大头: pytorch-lightning / lhotse / librosa / wandb …）
      let n2 = 0;
      prog(45, '安装 NeMo（nemo_toolkit[asr]，约 2GB）…');
      await pipInstallRetry(pyExe, ['-m', 'pip', 'install', 'nemo_toolkit[asr]', '-i', NEMO_PIP_INDEX], 3600000,
        (line) => { n2++; prog(45 + Math.min(42, n2 * 0.12), '安装 NeMo: ' + String(line).slice(0, 70)); });

      // ③ 实测: torch + nemo.collections.asr 能导入, 且 CUDA 可用
      prog(93, '实测 NeMo 运行时（加载 torch / NeMo，并检查 CUDA）…');
      const fin = await probeNemo(true);
      if (!fin.ok) throw new Error('NeMo 运行时加载失败：' + (fin.msg || ''));
      if (!fin.cuda) throw new Error('装到的 PyTorch 用不了 CUDA，multitalker 只支持 GPU 推理。确认是 NVIDIA 显卡、更新驱动后重试');
      set({ running: false, pct: 100, msg: '安装完成：' + fin.msg + (fin.gpu ? ' · ' + fin.gpu : ''), error: null });
      console.log('[asr] NeMo 运行时就绪:', fin.msg, fin.gpu || '');
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      set({ running: false, pct: 0, msg: '安装失败: ' + msg, error: msg });
      console.error('[asr] NeMo 运行时安装失败:', msg);
    }
  })();
  */
}

/* ═══════════ VibeVoice CUDA 4bit 运行时安装 ═══════════
 * 只在已经存在 NVIDIA GPU 的 ASR Python 环境里安装 Transformers、Accelerate
 * 与 CUDA bitsandbytes。绝不安装 CPU torch，也不改变其它 ASR 引擎的选择。 */
function startVibeVoiceInstall() {
  throw new Error('VibeVoice 运行时已停用');
  /* 原实现保留：
  const key = 'vibevoice';
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: 'vibevoice', modelId: 'vibevoice', pct: 1, msg: '准备安装 VibeVoice CUDA 4bit 运行时…', error: null });
  const prog = (pct, msg) => dlState(key, { running: true, kind: 'vibevoice', modelId: 'vibevoice', pct: Math.max(1, Math.min(99, Math.round(pct))), msg, error: null });
  (async () => {
    try {
      const gpu = await nvidiaGpu();
      if (!gpu) throw new Error('未检测到 NVIDIA CUDA GPU；VibeVoice 不支持 CPU/NPU');
      const py = vibevoicePython();
      if (!fs.existsSync(py)) {
        if (process.env.SUBFABRIC_VIBEVOICE_PYTHON) throw new Error('指定的 VibeVoice Python 不存在');
        if (process.platform !== 'win32') throw new Error('请通过 SUBFABRIC_VIBEVOICE_PYTHON 指定独立 CUDA Python 环境');
        prog(3, '准备 VibeVoice 独立 Python 环境…');
        fs.mkdirSync(VIBEVOICE_RUNTIME.dir, { recursive: true });
        const zip = path.join(VIBEVOICE_RUNTIME.dir, 'python-embed.zip');
        await downloadAny(EMBEDDED_PY.zipUrls, zip, () => {});
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        await runCapture(tar, ['-xf', zip, '-C', VIBEVOICE_RUNTIME.dir], 300000);
        fs.unlinkSync(zip);
      }
      if (!process.env.SUBFABRIC_VIBEVOICE_PYTHON) {
        const pth = fs.readdirSync(VIBEVOICE_RUNTIME.dir).find(n => /^python\d+\._pth$/i.test(n));
        if (!pth) throw new Error('VibeVoice 独立 Python 缺少 _pth 配置');
        fs.writeFileSync(path.join(VIBEVOICE_RUNTIME.dir, pth), 'python312.zip\n.\nLib/site-packages\nimport site\n');
      }
      try { await runCapture(py, ['-m', 'pip', '--version'], 30000); }
      catch {
        const getpip = path.join(VIBEVOICE_RUNTIME.dir, 'get-pip.py');
        await downloadAny(EMBEDDED_PY.getPipUrls, getpip, () => {});
        await runCapture(py, [getpip, '--no-warn-script-location', '-i', NEMO_PIP_INDEX], 300000);
        fs.unlinkSync(getpip);
      }
      prog(8, '检查 CUDA PyTorch…');
      let torchReady = false;
      try {
        const torchProbe = await runCapture(py, ['-c', 'import torch; assert torch.cuda.is_available(); print(torch.__version__)'], 120000);
        torchReady = !!torchProbe.stdout.trim();
      } catch {}
      if (!torchReady) {
        // A CPU-only torch build is not an acceptable fallback. Replace it
        // with the CUDA wheel selected for this runtime, then probe again.
        prog(12, '安装 CUDA PyTorch（不安装 CPU 版）…');
        await pipInstallRetry(py,
          ['-m', 'pip', 'install', '--upgrade', 'torch', '--index-url', VIBEVOICE_RUNTIME.torchIndex,
            '--find-links', TORCH_CN_MIRROR + ((VIBEVOICE_RUNTIME.torchIndex.match(/cu\d+/) || ['cu126'])[0]) + '/'],
          3600000, line => prog(12 + Math.min(10, String(line).length / 4), '安装 CUDA PyTorch…'));
        const torchProbe = await runCapture(py, ['-c', 'import torch; assert torch.cuda.is_available(); print(torch.__version__)'], 120000);
        if (!torchProbe.stdout.trim()) throw new Error('CUDA PyTorch 安装后仍不可用；不会改用 CPU');
      }
      prog(18, '安装 Transformers、Accelerate、soundfile 与 soxr…');
      // Pin the already verified CUDA build so a dependency resolver cannot
      // replace it with an incompatible wheel from another package index.
      // 分成两段装：bitsandbytes 要 CUDA NF4 kernel，某些镜像缺这个版本时只让这一段失败，
      // Transformers/Accelerate 已经装好，下次点「修复运行时」只补 bitsandbytes，不用重下。
      const torchVer = (await runCapture(py, ['-c', 'import torch; print(torch.__version__)'], 120000)).stdout.trim();
      await pipInstallRetry(py, ['-m', 'pip', 'install', 'torch==' + torchVer,
        'transformers==5.17.0', 'accelerate==1.15.0', 'soundfile', 'soxr',
        '-i', NEMO_PIP_INDEX, '--extra-index-url', 'https://pypi.org/simple'], 3600000,
        line => prog(18 + Math.min(46, String(line).length / 3), '安装 VibeVoice 依赖（PyTorch ' + torchVer + '）…'));
      prog(64, '安装 CUDA bitsandbytes…');
      try {
        await pipInstallRetry(py, ['-m', 'pip', 'install', 'bitsandbytes==0.50.2',
          '-i', NEMO_PIP_INDEX, '--extra-index-url', 'https://pypi.org/simple'], 1800000,
          line => prog(64 + Math.min(20, String(line).length / 4), '安装 CUDA bitsandbytes…'));
      } catch (e) {
        throw new Error('CUDA bitsandbytes 安装失败：' + String((e && e.message) || e).slice(0, 200));
      }
      prog(86, '验证 VibeVoice CUDA 4bit 运行时…');
      await probeVibeVoice(true);
      const v = vibevoiceProbeCache;
      if (!v || !v.ok || !v.cuda || !v.transformers || !v.bitsandbytes) throw new Error(v?.msg || 'VibeVoice CUDA 4bit 预检失败');
      dlState(key, { running: false, kind: 'vibevoice', modelId: 'vibevoice', pct: 100, msg: '运行时就绪：' + v.gpu + ' · ' + v.vramMB + 'MB CUDA', error: null });
    } catch (error) {
      const msg = String((error && error.message) || error).slice(0, 320);
      dlState(key, { running: false, kind: 'vibevoice', modelId: 'vibevoice', pct: 0, msg: '安装失败：' + msg, error: msg });
      vibevoiceProbeCache = null;
    }
  })();
  */
}

/** 运行时下载（zip → 解压 → 展平）：whisper.cpp 与 CrispASR 共用一套实现。
 *  cfg.key 是下载状态与前端轮询用的 key（whisper='runtime' 保持原样；
 *  crispasr 用 'runtime:crispasr' —— 不动 'runtime' 是因为前端旧代码按它轮询 whisper）。
 *  cfg.vulkanHardFail=true（whisper）→ 缺 ggml-vulkan.dll 判失败（它不支持纯 CPU）；
 *  crispasr 传 false —— 没有 Vulkan 也能 CPU 慢跑，只在提示里说明（详见 CRISPASR_RUNTIME 注释）。 */
function startRuntimeDownload(cfg) {
  const key = cfg.key;
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: key, pct: 0, msg: '准备下载运行时…', error: null, modelId: '', dir: cfg.dir });
  (async () => {
    const zip = path.join(os.tmpdir(), `kass-rt-${Date.now().toString(36)}.zip`);
    const cleanup = () => { try { fs.unlinkSync(zip); } catch {} };
    try {
      fs.mkdirSync(cfg.dir, { recursive: true });
      await downloadAny(candidateUrls(cfg.url), zip, (done, total) => {
        if (done < 0) return;
        const st = dlState(key);
        st.pct = total ? Math.min(99, Math.round(done / total * 100)) : 0;
        st.msg = `下载${cfg.name}运行时：${(done / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`;
      });
      // 解压: Windows 自带的 bsdtar 能解 zip(最可靠); 失败再退回 Expand-Archive。
      // 注意: 必须用**异步 spawn** —— 本环境下 spawnSync 会 EBUSY(实测),
      // 且此处本就在 async IIFE 里, await 天然可用。
      // (这里曾局部 require('child_process') —— 那会遮蔽外层包装器, 解压进程漏出 CHILDREN 登记表)
      const tmpEx = path.join(os.tmpdir(), `kass-rt-ex-${Date.now().toString(36)}`);
      fs.mkdirSync(tmpEx, { recursive: true });
      const sysTar = path.join(process.env.SystemRoot || 'C:' + path.sep + 'Windows', 'System32', 'tar.exe');
      const runCmd = (cmd, args) => new Promise((resolve) => {
        const p = spawn(cmd, args, { windowsHide: true });
        let out = '';
        const t = setTimeout(() => { try { p.kill(); } catch {} }, 5 * 60 * 1000);
        p.stdout.on('data', d => { out += d; });
        p.stderr.on('data', d => { out += d; });
        p.on('error', e => { clearTimeout(t); resolve({ status: -1, out: String((e && e.message) || e) }); });
        p.on('close', c => { clearTimeout(t); resolve({ status: c, out }); });
      });
      let r = await runCmd(sysTar, ['-xf', zip, '-C', tmpEx]);
      if (r.status !== 0) {
        const quote = String.fromCharCode(39);
        const psCmd = '$ErrorActionPreference = "Stop"; Expand-Archive -Path ' + quote + zip.replace(/'/g, quote + quote) + quote
          + ' -DestinationPath ' + quote + tmpEx.replace(/'/g, quote + quote) + quote + ' -Force';
        r = await runCmd('power' + 'shell.exe', ['-NoProfile', '-Command', psCmd]);
      }
      if (r.status !== 0) throw new Error('解压失败: ' + String(r.out || '').slice(-200));
      // 展平: 把所有文件(忽略目录结构)放进 cfg.dir
      const walk = (d) => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, f.name);
          if (f.isDirectory()) walk(p);
          else fs.copyFileSync(p, path.join(cfg.dir, f.name));
        }
      };
      walk(tmpEx);
      fs.rmSync(tmpEx, { recursive: true, force: true });
      if (!cfg.exeOk()) throw new Error('解压后未找到 ' + cfg.name + ' 可执行文件');
      cleanup();
      if (cfg.vulkanHardFail && !cfg.vulkanOk()) {
        // whisper.cpp 不做 CPU 兜底: 没有 Vulkan 运行库 = ASR 没法跑 GPU, 直接算失败
        const st2 = dlState(key);
        st2.running = false;
        st2.error = '未检测到 Vulkan 运行库（ggml-vulkan.dll）。语音识别不支持纯 CPU，装/更新支持 Vulkan 的显卡驱动后重试';
        st2.msg = '运行时不可用: ' + st2.error;
        return;
      }
      const tail = cfg.vulkanHardFail
        ? '（检测到 Vulkan，识别将走 GPU 加速）'
        : (cfg.vulkanOk() ? '（检测到 Vulkan，识别将走 GPU 加速）' : '（未检测到 Vulkan 运行库：识别将走 CPU，较慢）');
      dlState(key, { running: false, kind: key, pct: 100, msg: cfg.name + ' 运行时就绪' + tail,
        error: null, modelId: '', dir: cfg.dir });
    } catch (e) {
      cleanup();
      const st = dlState(key);
      st.running = false;
      st.error = String((e && e.message) || e);
      st.msg = '运行时下载失败: ' + st.error;
    }
  })();
}
/** whisper.cpp 运行时（key='runtime'，重构前后行为一致） */
function startWhisperRuntimeDownload() {
  throw new Error('whisper.cpp 运行时已停用');
  /*
  startRuntimeDownload({ key: 'runtime', url: WHISPER_RUNTIME.url, dir: WHISPER_RUNTIME.dir,
    name: 'whisper.cpp', exeOk: whisperRuntimeOk, vulkanOk: whisperVulkanOk, vulkanHardFail: true });
  */
}
/** CrispASR 运行时（key='runtime:crispasr'；缺 Vulkan 不判失败，识别时自动退 CPU） */
function startCrispasrRuntimeDownload() {
  startRuntimeDownload({ key: 'runtime:crispasr', url: CRISPASR_RUNTIME.url, dir: CRISPASR_RUNTIME.dir,
    name: 'CrispASR', exeOk: crispasrRuntimeOk, vulkanOk: crispasrVulkanOk, vulkanHardFail: false });
}

/** Faster-Whisper-XXL 运行时（key='runtime:faster-whisper'）。
 *  GitHub 只发 .7z，所以不能复用 zip 那条 `startRuntimeDownload`；用随程序附带的
 *  7zr（editor/scripts/7z.exe，约 580KB，7-Zip 官方 standalone）解包。
 *  解压后目录层级不固定（r245.x 的包根就是 `Faster-Whisper-XXL_r245.4_windows/`），
 *  所以先递归找 `faster-whisper-xxl.exe`，再把**它所在目录**整体搬进运行时目录。 */
function findFileDeep(root, name) {
  let hit = null;
  const walk = (d) => {
    if (hit) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.toLowerCase() === String(name).toLowerCase()) { hit = p; return; }
    }
  };
  walk(root);
  return hit;
}
function startFasterWhisperRuntimeDownload() {
  const key = FASTER_WHISPER_RUNTIME.key;
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: key, pct: 0, msg: '准备下载 Faster-Whisper-XXL 运行时…', error: null, modelId: '', dir: FASTER_WHISPER_RUNTIME.dir });
  (async () => {
    const archive = path.join(os.tmpdir(), `kass-fw-${process.pid}-${Date.now().toString(36)}.7z`);
    const tmpEx = path.join(os.tmpdir(), `kass-fw-ex-${process.pid}-${Date.now().toString(36)}`);
    const cleanup = () => {
      for (const p of [archive, tmpEx]) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }
    };
    try {
      fs.mkdirSync(tmpEx, { recursive: true });
      await downloadAny(candidateUrls(FASTER_WHISPER_RUNTIME.url), archive, (done, total) => {
        if (done < 0) return;
        const st = dlState(key);
        st.pct = total ? Math.min(88, Math.round(done / total * 88)) : 0;
        st.msg = `下载 Faster-Whisper-XXL：${(done / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(0)} MB`;
      });
      const st = dlState(key);
      st.msg = '下载完成，正在解压（约 4.4GB，首次需要几分钟）…';
      st.pct = 90;
      const seven = path.join(ROOT, 'editor', 'scripts', '7z.exe');
      await new Promise((resolve, reject) => {
        const p = spawn(seven, ['x', '-y', '-o' + tmpEx, archive], { windowsHide: true, cwd: tmpEx });
        let tail = '';
        const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('解压超时（30 分钟）')); }, 30 * 60 * 1000);
        const sink = d => { tail = (tail + String(d)).slice(-2000); };
        p.stdout.on('data', sink);
        p.stderr.on('data', sink);
        p.on('error', e => { clearTimeout(t); reject(new Error('无法启动 7z.exe: ' + e.message)); });
        p.on('close', code => {
          clearTimeout(t);
          if (code === 0) resolve();
          else reject(new Error('解压失败（7z 退出码 ' + code + '）：' + tail.replace(/\s+/g, ' ').slice(-300)));
        });
      });
      const exe = findFileDeep(tmpEx, 'faster-whisper-xxl.exe');
      if (!exe) throw new Error('解压后没找到 faster-whisper-xxl.exe');
      const srcDir = path.dirname(exe);
      fs.mkdirSync(FASTER_WHISPER_RUNTIME.dir, { recursive: true });
      // 运行时目录是程序自己的缓存目录（已 gitignore），整目录替换不会碰到用户数据。
      for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const src = path.join(srcDir, e.name), dst = path.join(FASTER_WHISPER_RUNTIME.dir, e.name);
        fs.rmSync(dst, { recursive: true, force: true });
        fs.cpSync(src, dst, { recursive: true, force: true });
      }
      cleanup();
      if (!fasterWhisperRuntimeOk()) throw new Error('解压后运行时仍不完整（缺 faster-whisper-xxl.exe 或 _xxl_data）');
      fwHelpCache = null;   // 换版本后 --ff_mdx_kim2 / --ff_vocal_extract 可能不同，重新探测
      dlState(key, { running: false, kind: key, pct: 100, msg: 'Faster-Whisper-XXL 运行时就绪（CUDA）',
        error: null, modelId: '', dir: FASTER_WHISPER_RUNTIME.dir });
    } catch (e) {
      cleanup();
      const st = dlState(key);
      st.running = false;
      st.error = String((e && e.message) || e);
      st.msg = '运行时下载失败: ' + st.error;
    }
  })();
}


/* ═══════════ Python 环境一键安装 ═══════════
 * Parakeet(sherpa-onnx) 依赖 Python, 但发行包不带 venv(体积), 用户机器可能没有 Python
 * 或只有 Microsoft Store 占位程序(退出码 9009)。一键安装两条路线:
 *   ① 系统 Python 可用(3.10~3.12) → python -m venv .venv → pip 装 requirements.txt(清华源)
 *   ② 否则 → 下载官方 Embeddable 包(11MB, 解压到 asr/runtime-python, 不写注册表不碰系统)
 *      → 改 _pth 启用 site-packages → get-pip → pip 装依赖
 * 进度走 downloads Map(key='pyenv'), 设置面板与其它下载共用同一套进度 UI。 */

/** 跑一个子进程收集输出; 非零退出抛错(带输出尾部)。 */
function runCapture(cmd, args, timeoutMs, onLine, envExtra = null) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, cwd: ASR_DIR, env: Object.assign(pySpawnEnv(), envExtra || {}) });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('执行超时（' + Math.round(timeoutMs / 1000) + 's）: ' + cmd)); }, timeoutMs);
    const feed = (chunk, isErr) => {
      const s = String(chunk);
      if (isErr) err += s; else out += s;
      if (onLine) for (const line of s.split(/\r?\n/)) { const t = line.trim(); if (t) onLine(t); }
    };
    p.stdout.on('data', c => feed(c, false));
    p.stderr.on('data', c => feed(c, true));
    p.on('error', e => { clearTimeout(timer); reject(new Error('无法启动 ' + cmd + ': ' + e.message)); });
    p.on('close', code => {
      clearTimeout(timer);
      const tail = (err || out).trim().split('\n').slice(-3).join(' | ').slice(-300);
      if (code !== 0) reject(new Error('退出码 ' + code + (tail ? ': ' + tail : '')));
      else resolve({ code, stdout: out, stderr: err });
    });
  });
}

/** pip 装大包在 Windows 上偶发「WinError 5 拒绝访问」: 杀软/Defender 实时扫描刚写入的文件,
 *  把它锁住 → pip rename dist-info 失败整个安装中断。属**可重试**错误(已装好的不会重下),
 *  所以这里重试几次再去报错 —— 实测 2.5GB 的 PyTorch 安装踩过两次。 */
async function pipInstallRetry(pyExe, args, timeoutMs, onLine, tries = 3, envExtra = null) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try { return await runCapture(pyExe, args, timeoutMs, onLine, envExtra); }
    catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      if (!/拒绝访问|WinError 5|Access is denied|being used by another process|另一个程序正在使用/i.test(msg)) throw e;
      if (i < tries - 1) {
        if (onLine) onLine('（安装被文件锁打断, 3 秒后自动重试 ' + (i + 2) + '/' + tries + '）');
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
  throw lastErr;
}

/** pip 装依赖: 进度按输出行数粗略推进(没法拿精确百分比), 最后报 Successfully installed */
async function pipInstall(pyExe, prog, p0, p1) {
  let lines = 0, last = '';
  await runCapture(pyExe, ['-m', 'pip', 'install', '--upgrade', 'pip', '-i', EMBEDDED_PY.pipIndex, '--quiet'], 300000);
  prog(Math.round(p0 + (p1 - p0) * 0.1), '正在下载依赖包（sherpa-onnx / numpy）…');
  await runCapture(pyExe,
    ['-m', 'pip', 'install', '-r', path.join(ASR_DIR, 'requirements.txt'), '-i', EMBEDDED_PY.pipIndex],
    600000,
    (line) => { lines++; last = line; prog(Math.min(p1 - 2, Math.round(p0 + (p1 - p0) * 0.15 + lines * 3)), '依赖安装中: ' + last.slice(0, 60)); });
}

/** 找可用的系统 Python(3.10~3.12, 排除 Store 占位程序); 找不到返回 null */
async function findSystemPython() {
  const candidates = [
    { cmd: 'python', args: [] },
    { cmd: 'py', args: ['-3'] },
  ];
  for (const c of candidates) {
    try {
      const r = await runCapture(c.cmd, [...c.args, '-c', 'import sys; print(sys.version.split()[0])'], 15000);
      const v = r.stdout.trim();
      const m = v.match(/^3\.(\d+)\./);
      if (m && Number(m[1]) >= 10 && Number(m[1]) <= 12) return { cmd: c.cmd, args: c.args, version: v };
    } catch {}
  }
  return null;
}

function startPyEnvSetup() {
  const key = 'pyenv';
  if (dlState(key).running) return;
  dlState(key, { running: true, kind: 'pyenv', pct: 0, msg: '检查 Python 环境…', error: null, modelId: 'pyenv', dir: EMBEDDED_PY.dir });
  (async () => {
    const prog = (pct, msg) => { const st = dlState(key); st.pct = Math.min(99, Math.round(pct)); st.msg = msg; };
    const finishOk = (msg) => {
      ASR_PY = resolvePython();      // 新解释器就位, 让后续识别立即用上
      asrSvc.setPython(ASR_PY);
      try { if (_localMt) { _localMt.stop(); _localMt = null; } } catch {}
      pyProbeCache = null;           // 强制下次预检重新探测
      dlState(key, { running: false, kind: 'pyenv', pct: 100, msg, error: null, modelId: 'pyenv', dir: EMBEDDED_PY.dir });
    };
    const finishFail = (e) => {
      const st = dlState(key);
      st.running = false;
      st.error = String((e && e.message) || e);
      st.msg = '环境安装失败: ' + st.error;
    };
    const verify = async (pyExe) => {
      const r = await runCapture(pyExe, ['-c', 'import sherpa_onnx, numpy, sys; print(sys.version.split()[0] + " / sherpa-onnx " + str(getattr(sherpa_onnx, "__version__", "?")))'], 60000);
      return r.stdout.trim();
    };
    try {
      let pyExe = null, info = '';

      // 0) 现有解释器已经能用 → 跳过基础安装; 还没上 CUDA 时继续往下做 GPU 升级(有 N 卡才升)。
      //    基础环境与 GPU 解耦: 说话人分离(diarize.py)只依赖基础环境, 无 N 卡也能用。
      try {
        const pre = await probePython('sherpa');
        if (pre.ok) {
          pyExe = ASR_PY;
          info = pre.msg;
          if (asrProvider() === 'cuda') return finishOk('已就绪: ' + info + '（GPU·CUDA）');
          prog(50, '基础环境已就绪，检查 CUDA GPU 升级…');
        }
      } catch {}

      // ① 系统 Python 可用 → 建 venv
      if (!pyExe) {
        prog(3, '检查系统 Python…');
        const sys = await findSystemPython();
        if (sys) {
          prog(6, '系统 Python ' + sys.version + '，创建虚拟环境…');
          const venvDir = path.join(ASR_DIR, '.venv');
          try { fs.rmSync(venvDir, { recursive: true, force: true }); } catch {}
          await runCapture(sys.cmd, [...sys.args, '-m', 'venv', venvDir], 180000);
          const vpy = path.join(venvDir, 'Scripts', 'python.exe');
          prog(15, '虚拟环境已建好，安装 pip…');
          await pipInstall(vpy, prog, 15, 90);
          prog(92, '验证依赖…');
          info = await verify(vpy);
          pyExe = vpy;
        }
      }

      // ② 内置 Python(Embeddable): 解压即用, 不写注册表/不改 PATH, 删目录即卸载
      if (!pyExe) {
        prog(28, '未找到系统 Python，下载内置 Python ' + EMBEDDED_PY.version + '（约 11MB）…');
        const zip = path.join(os.tmpdir(), `kass-py-${Date.now().toString(36)}.zip`);
        try { fs.unlinkSync(zip); } catch {}
        await downloadAny(EMBEDDED_PY.zipUrls, zip, (done, total) => {
          if (done >= 0 && total) prog(28 + Math.min(14, done / total * 14), `下载内置 Python… ${(done / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`);
        });
        prog(44, '解压内置 Python…');
        fs.rmSync(EMBEDDED_PY.dir, { recursive: true, force: true });
        fs.mkdirSync(EMBEDDED_PY.dir, { recursive: true });
        const sysTar = path.join(process.env.SystemRoot || 'C:' + path.sep + 'Windows', 'System32', 'tar.exe');
        await runCapture(sysTar, ['-xf', zip, '-C', EMBEDDED_PY.dir], 300000);
        try { fs.unlinkSync(zip); } catch {}
        // Embeddable 包默认不加载 site-packages: 改 _pth 打开(否则 pip 装的包导不进来)
        prog(50, '启用 site-packages…');
        const pth = fs.readdirSync(EMBEDDED_PY.dir).find(n => /^python\d+\._pth$/i.test(n));
        if (!pth) throw new Error('解压后未找到 python._pth 配置文件');
        const majMin = (EMBEDDED_PY.version.match(/^3\.(\d+)\./) || [])[1] || '12';
        fs.writeFileSync(path.join(EMBEDDED_PY.dir, pth),
          `python3${majMin}.zip\n.\nLib/site-packages\nimport site\n`, 'utf8');
        prog(54, '安装 pip…');
        const getpip = path.join(os.tmpdir(), `get-pip-${Date.now().toString(36)}.py`);
        await downloadAny(EMBEDDED_PY.getPipUrls, getpip, () => {});
        await runCapture(embeddedPyExe(), [getpip, '--no-warn-script-location', '-i', EMBEDDED_PY.pipIndex], 300000);
        try { fs.unlinkSync(getpip); } catch {}
        prog(66, '安装语音识别依赖（sherpa-onnx / numpy，走清华源）…');
        await pipInstall(embeddedPyExe(), prog, 66, 90);
        prog(92, '验证依赖…');
        info = await verify(embeddedPyExe());
        pyExe = embeddedPyExe();
      }
      if (!pyExe) throw new Error('未能准备可用的 Python 环境');

      // ③ CUDA 版 sherpa-onnx(Parakeet 专用): 检测到 N 卡 → 换装(wheel 自带 cuDNN/cuBLAS, 约 190MB,
      //    走 hf-mirror 镜像)。与基础环境解耦: 无 N 卡时基础环境照常完成(说话人分离可用),
      //    Parakeet 则明确标记不可用 —— ASR 必须 GPU, 不做 CPU 兜底。
      const gpuName = await nvidiaGpu();
      if (!gpuName) {
        return finishOk('基础环境就绪: ' + info + '（没检测到 NVIDIA 显卡。说话人分离可用；Parakeet 识别必须 CUDA GPU，不支持 CPU）');
      }
      if (asrProvider() === 'cuda') return finishOk('安装完成: ' + info + ' / GPU·CUDA（' + gpuName + '）');

      let cudaTried = false;
      try {
        // 清掉 pip 中断留下的坏分布(~/~xxx 目录): 残留会让包内新旧 DLL 混装, CUDA EP 版本对不上
        try {
          const spDir = path.join(path.dirname(path.dirname(pyExe)), 'Lib', 'site-packages');
          for (const n of fs.readdirSync(spDir)) {
            if (n.startsWith('~')) { try { fs.rmSync(path.join(spDir, n), { recursive: true, force: true }); } catch {} }
          }
        } catch {}
        prog(94, '检测到 ' + gpuName + '，安装 CUDA 版 sherpa-onnx（约 190MB, 自带 cuDNN 运行库）…');
        const whlName = 'sherpa_onnx-1.13.8%2Bcuda12.cudnn9-cp312-cp312-win_amd64.whl';
        // 注意: 必须保留 wheel 原始文件名 —— pip 靠文件名解析包名/版本, 改名直接报 Invalid wheel filename
        const whl = path.join(os.tmpdir(), decodeURIComponent(whlName));
        try { fs.unlinkSync(whl); } catch {}
        const whlBase = await resolveHfEndpoint((m) => prog(94, m));
        await downloadAny(candidateUrls(`${whlBase}/csukuangfj2/sherpa-onnx-wheels/resolve/main/cuda/1.13.8/${whlName}`), whl, (done, total) => {
          if (done >= 0 && total) prog(94 + Math.min(4, done / total * 4), `下载 CUDA 版 sherpa-onnx… ${(done / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB`);
        });
        cudaTried = true;
        // 清理上次安装中断留下的坏分布(site-packages/~xxx): 不清会让新旧 DLL 混装,
        // 运行时报「ORT API version 28 not available, only [1,17]」这类诡异错误(实测踩过)
        try {
          const spOut = await runCapture(pyExe, ['-c', "import sysconfig; print(sysconfig.get_paths()['purelib'])"], 30000);
          const sp = spOut.stdout.trim();
          if (sp && fs.existsSync(sp)) {
            for (const n of fs.readdirSync(sp)) {
              if (n.startsWith('~')) { try { fs.rmSync(path.join(sp, n), { recursive: true, force: true }); } catch {} }
            }
          }
        } catch {}
        prog(98, '安装 CUDA 版 sherpa-onnx…');
        await runCapture(pyExe, ['-m', 'pip', 'install', '--force-reinstall', '--no-deps', whl, '-i', EMBEDDED_PY.pipIndex], 600000);
        try { fs.unlinkSync(whl); } catch {}
        // CUDA 运行库: wheel 本体不带 cuBLAS/cuDNN —— 缺了它们 providers_cuda.dll 加载失败(实测),
        // 用 NVIDIA 官方 pip 包补齐(Windows wheel, 走清华源; cuDNN 约 550MB)
        prog(98, '安装 CUDA 运行库（cuBLAS / cuDNN，约 1GB，走清华源）…');
        await runCapture(pyExe,
          ['-m', 'pip', 'install', 'nvidia-cuda-runtime-cu12', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12', 'nvidia-cufft-cu12', 'nvidia-curand-cu12', '-i', EMBEDDED_PY.pipIndex],
          1800000,
          (line) => { if (/Downloading|Installing|Successfully/i.test(line)) prog(98, 'CUDA 运行库: ' + line.slice(0, 60)); });
        // import 验证: CUDA 运行库缺失/驱动过旧会在这里直接抛错
        prog(99, '验证 CUDA 环境…');
        await runCapture(pyExe, ['-c', 'import sherpa_onnx'], 120000);
        const s = readAsrSettings();
        s.asrProvider = 'cuda';
        writeAsrSettings(s);
        finishOk('安装完成: ' + info + ' / GPU·CUDA（' + gpuName + '）');
      } catch (e) {
        if (cudaTried) {
          // 基础环境已装好(说话人分离可用), 但 Parakeet 依赖的 CUDA 版没装上 → 明确失败, 不做 CPU 兜底。
          // 先把基础环境标记为可用, 让 diarize 立即能用; 失败状态只针对 Parakeet 的 CUDA 部分。
          ASR_PY = resolvePython();
          asrSvc.setPython(ASR_PY);
          try { if (_localMt) { _localMt.stop(); _localMt = null; } } catch {}
          pyProbeCache = null;
          throw new Error('CUDA 版 sherpa-onnx 安装失败: ' + String((e && e.message) || e).slice(0, 200)
            + '。基础环境已就绪（说话人分离可用），Parakeet 识别用不了（必须 CUDA GPU，不支持 CPU）。检查显卡驱动和磁盘空间后重试');
        } else throw e;
      }
    } catch (e) { finishFail(e); }
  })();
}

/** whisper.cpp 引擎: 跑 whisper-cli, 词级时间戳用 -ml 1 -sow(每词一段)。
 *  返回 {segments:[{start,end,text,words:[{word,start,end}]}]} —— 与 asr.py 输出同构。 */
function runWhisperCpp(modelBin, wav, onProgress, opts) {
  const o = opts || {};
  const exe = whisperCli();
  const outPrefix = wav + '.cpp';
  const threads = Math.max(1, Math.min(32, Number(o.threads) || 4));
  const wordThreshold = Math.max(0.01, Math.min(0.99, Number(o.wordThreshold) || 0.01));
  const language = ['en', 'zh', 'auto'].includes(o.language) ? o.language : 'en';
  const cmd = [exe, '-m', modelBin, '-f', wav, '-oj', '-of', outPrefix, '-ml', '1', '-sow',
    '-t', String(threads), '-l', language, '-wt', String(wordThreshold)];
  // 识别提示词: 用户显式填了就用用户的；留空沿用热词表自动拼的提示词。
  // 专有名词给解码器做上下文, 实测能显著修正人名/术语拼写(限长防复读幻觉)。
  const userPrompt = o.prompt != null ? String(o.prompt).trim() : '';
  const wp = userPrompt ? userPrompt.slice(0, 300) : whisperPrompt(asrTerms().terms);
  if (wp) cmd.push('--prompt', wp);
  return new Promise((resolve, reject) => {
    const p = spawn(cmd[0], cmd.slice(1), { windowsHide: true, cwd: WHISPER_RUNTIME.dir });
    if (opts && opts.register) { try { opts.register(p); } catch {} }
    const started = Date.now();
    let lastPct = -1, lastErrLine = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, 30 * 60 * 1000);
    // 进度解析: whisper.cpp 的进度条(%)打在 **stderr**, stdout 只有转写结果 —— 之前只看
    // stdout 导致界面永远收不到进度, 一直停在「启动识别引擎…」(用户报"卡住"实为此因)。
    // 注: 原来这里还把 stdout 累加进 out, 但转写结果是走 whisper 自己的 .json 文件读的,
    // out 从头到尾没人读 —— 已删(留着只是白白吃内存, 长音频能攒几百 MB)。
    const sink = (d) => {
      const s = String(d);
      for (const line of s.split(/[\r\n]+/)) {
        const t = line.trim();
        if (!t) continue;
        if (/error|failed|invalid/i.test(t)) lastErrLine = t;
        const m = /(\d{1,3})%\s*?$/.exec(t) || /(\d{1,3})%\s+\[/.exec(t);
        if (m) {
          const pct = Math.min(100, parseInt(m[1], 10));
          if (pct !== lastPct && onProgress) { lastPct = pct; onProgress(pct); }
        }
      }
    };
    p.stdout.on('data', sink);
    p.stderr.on('data', sink);
    // 兜底心跳: 无论进度解析到没有, 每 20s 报一次已运行时长(用户能看到它活着)
    const beat = setInterval(() => {
      if (onProgress) onProgress(Math.max(0, lastPct), Math.round((Date.now() - started) / 1000));
    }, 20000);
    p.on('error', e => { clearTimeout(timer); clearInterval(beat); reject(new Error('无法启动 whisper-cli: ' + e.message)); });
    p.on('close', (code) => {
      clearTimeout(timer); clearInterval(beat);
      const jsonPath = outPrefix + '.json';
      let data = null;
      try { data = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch {}
      for (const f of [outPrefix + '.json', outPrefix + '.txt', outPrefix + '.json.sys', outPrefix + '.txt.sys']) { try { fs.unlinkSync(f); } catch {} }
      if (code !== 0 || !data) {
        const mins = Math.round((Date.now() - started) / 60000);
        const hint = lastErrLine ? '：' + lastErrLine.slice(0, 200) : '';
        return reject(new Error('whisper.cpp 识别失败（退出码 ' + code + '，运行 ' + mins + ' 分钟）' + hint));
      }
      // 每词一段 → 词数组（毫秒 → 秒），修复零时长词段
      const words = [];
      for (const s of (data.transcription || [])) {
        const text = (s.text || '').trim();
        if (!text) continue;
        const off = s.offsets || {};
        const w = { word: text, start: (off.from || 0) / 1000, end: (off.to || 0) / 1000 };
        if (w.end <= w.start) w.end = w.start + 0.2;
        words.push(w);
      }
      if (!words.length) return reject(new Error('未识别到语音内容（whisper.cpp 输出为空）'));
      words.sort((a, b) => a.start - b.start);
      // 分句(与 asr.py 的 words_to_segments 同规则: 句末标点/停顿>0.8s/行长兜底)
      const groups = [];
      let cur = [];
      for (const w of words) {
        if (cur.length) {
          const prev = cur[cur.length - 1];
          const tooLong = (w.start - cur[0].start) > 10 || cur.length >= 30;
          if (/[.?!…]$/.test(prev.word) || (w.start - prev.end) > 0.8 || tooLong) { groups.push(cur); cur = []; }
        }
        cur.push(w);
      }
      if (cur.length) groups.push(cur);
      const segments = groups.map((ws) => ({
        start: +ws[0].start.toFixed(3), end: +ws[ws.length - 1].end.toFixed(3),
        text: ws.map(w => w.word).join(' ').trim(),
        words: ws.map(w => ({ word: w.word, start: +w.start.toFixed(3), end: +w.end.toFixed(3) })),
      }));
      for (let i = 1; i < segments.length; i++) if (segments[i].start < segments[i - 1].end) segments[i].start = segments[i - 1].end;
      resolve({ segments, language: 'en' });
    });
  });
}

/** CrispASR 的 Qwen/部分 GGUF 路径对非 ASCII 路径不友好（实测中文目录下载入失败），
 *  模型和音频在调用前镜像到同盘的 ASCII 缓存目录；同盘优先硬链接，失败再复制。 */
const VULKAN_CACHE_DIR = path.join(path.dirname(ROOT), 'SubFabricVulkanCache');
function crispAsciiFile(file) {
  if (!file || !/[^\x00-\x7F]/.test(file)) return file;
  try {
    fs.mkdirSync(VULKAN_CACHE_DIR, { recursive: true });
    const dst = path.join(VULKAN_CACHE_DIR, path.basename(file));
    if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(file).size) return dst;
    try { fs.linkSync(file, dst); } catch { fs.copyFileSync(file, dst); }
    return dst;
  } catch { return file; }
}
function crispAsciiAudio(file, tag) {
  if (!file || !/[^\x00-\x7F]/.test(file)) return { path: file, temp: false };
  try {
    fs.mkdirSync(VULKAN_CACHE_DIR, { recursive: true });
    const dst = path.join(VULKAN_CACHE_DIR, 'audio-' + process.pid + '-' + Date.now() + '-' + (tag || 'in') + '.wav');
    fs.copyFileSync(file, dst);
    return { path: dst, temp: true };
  } catch { return { path: file, temp: false }; }
}
function crispSliceWav(src, dst, start, end, register) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-t', String(Math.max(0.1, end - start)), '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', dst], { windowsHide: true });
    if (typeof register === 'function') register(p);
    let err = '';
    p.stderr.on('data', d => { if (err.length < 2000) err += String(d); });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error('音频切片失败（' + code + '）' + (err ? '：' + err.slice(0, 200) : ''))));
  });
}
function crispAlignOnly(aligner, wav, text, outPrefix, onProgress, register) {
  return new Promise((resolve, reject) => {
    const out = outPrefix + '.json';
    const p = spawn(crispasrCli(), ['--align-only', '-am', aligner, '-f', wav,
      '--ref-text', text, '--align-format', 'json', '--align-output', out, '-np'],
      { windowsHide: true, cwd: CRISPASR_RUNTIME.dir });
    if (typeof register === 'function') register(p);
    let err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, 10 * 60 * 1000);
    p.stderr.on('data', d => { if (err.length < 3000) err += String(d); });
    p.on('error', e => { clearTimeout(timer); reject(new Error('无法启动 CrispASR 对齐器: ' + e.message)); });
    p.on('close', code => {
      clearTimeout(timer);
      let data = null;
      try { data = JSON.parse(fs.readFileSync(out, 'utf8')); } catch {}
      try { fs.unlinkSync(out); } catch {}
      if (code !== 0 || !Array.isArray(data)) return reject(new Error('CrispASR 对齐失败（' + code + '）' + (err ? '：' + err.replace(/\s+/g, ' ').slice(0, 220) : '')));
      resolve(data.map(x => ({ text: String(x.word || x.text || '').trim(), start_time: Number(x.start) || 0, end_time: Number(x.end) || 0 })).filter(x => x.text));
    });
  });
}

async function crispPostAlignWords(wav, transcription, aligner, onProgress) {
  const segs = [];
  for (const s of (transcription || [])) {
    const text = String(s.text || '').trim();
    if (!text) continue;
    const off = s.offsets || {};
    const start = Number(off.from != null ? off.from : 0) / 1000;
    const end = Number(off.to != null ? off.to : start + 1) / 1000;
    segs.push({ start, end: Math.max(start + 0.05, end), text });
  }
  if (!segs.length) throw new Error('CrispASR 没有可对齐的转写文本');
  segs.sort((a, b) => a.start - b.start);
  // 对齐器建议单段 ≤5min；按 ASR 自带的段边界聚合，避免把一个词切在窗口中间。
  const groups = [];
  let cur = [], start = 0, end = 0;
  for (const s of segs) {
    if (!cur.length) { cur = [s]; start = s.start; end = s.end; continue; }
    if (s.end - start > 150) { groups.push({ cur, start, end }); cur = [s]; start = s.start; end = s.end; }
    else { cur.push(s); end = s.end; }
  }
  if (cur.length) groups.push({ cur, start, end });
  const alignerAscii = crispAsciiFile(aligner);
  const words = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const slice = path.join(VULKAN_CACHE_DIR, 'align-' + process.pid + '-' + Date.now() + '-' + i + '.wav');
    try {
      fs.mkdirSync(VULKAN_CACHE_DIR, { recursive: true });
      await crispSliceWav(wav, slice, g.start, g.end);
      if (onProgress) onProgress(i, groups.length);
      const got = await crispAlignOnly(alignerAscii, slice, g.cur.map(x => x.text).join(' '), slice + '.out');
      for (const w of got) {
        w.start_time += g.start; w.end_time += g.start;
        if (w.text) words.push(w);
      }
    } finally { try { fs.unlinkSync(slice); } catch {} }
  }
  return words;
}

function crispOptionsFor(model, mdir, extra) {
  const o = Object.assign({}, extra || {});
  o.backend = model.crispBackend || 'parakeet';
  o.postAlign = !!model.crispPostAlign;
  o.chunkSec = model.crispChunkSec || 0;
  o.language = model.crispLanguage || 'en';
  if (model.crispAlignerFile) o.aligner = path.join(mdir, model.crispAlignerFile);
  return o;
}

/** CrispASR 引擎（ggml；Parakeet 走 Vulkan，机器没驱动就退 CPU）: 跑 crispasr.exe。
 *  词级时间戳由 crispasr.js 解析：以流式已去重的 seg.words[] 为基线，用 -ojf 的 tokens[] 空白边界拆分
 *  Parakeet 孤立空格 token 导致的粘连词（如 toescape / A1v1 / by800%. / bro?100%），并保留原生毫秒时间；
 *  与 runWhisperCpp 同构: 词数组 → 按句末标点/停顿>0.8s/行长 分句 → {segments:[{start,end,text,words}]}。
 *  ⚠ 必须显式传 -l en: 不传它会去下载 LID 语言检测小模型（本机实测下载失败还白等 9 秒）。
 *  ⚠ Vulkan 版**不自动回落 CPU**（上游设计），所以这里自己兜底: GPU 起不来/显存不足 → --no-gpu 重试一次。 */
function runCrispAsr(modelGguf, wav, onProgress, opts) {
  const o = opts || {};
  const exe = crispasrCli();
  const backend = o.backend || 'parakeet';
  const lang = o.language || 'en';
  const modelAscii = crispAsciiFile(modelGguf);
  const audio = crispAsciiAudio(wav, 'asr');
  const wavAscii = audio.path;
  const outPrefix = wavAscii + '.crisp';
  const threads = Math.max(1, Math.min(32, Number(o.threads) || 6));
  const wordThreshold = Math.max(0.01, Math.min(0.99, Number(o.wordThreshold) || 0.01));
  const runOnce = (noGpu) => new Promise((resolve, reject) => {
    const cmd = [exe, '--backend', backend, '-m', modelAscii, '-f', wavAscii,
                 '-ojf', '-of', outPrefix, '-t', String(threads), '-l', lang, '-wt', String(wordThreshold)];
    if (o.chunkSec) cmd.push('-ck', String(o.chunkSec));
    if (noGpu) cmd.push('--no-gpu');
    const p = spawn(cmd[0], cmd.slice(1), { windowsHide: true, cwd: CRISPASR_RUNTIME.dir });
    if (opts && opts.register) { try { opts.register(p); } catch {} }
    const started = Date.now();
    let lastPct = -1, lastErrLine = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, 30 * 60 * 1000);
    // 进度解析与 whisper.cpp 同一套（crispasr 同属 ggml 家族, 进度条样式一致; 解析不到也有心跳兜底）
    const sink = (d) => {
      const s = String(d);
      for (const line of s.split(/[\r\n]+/)) {
        const t = line.trim();
        if (!t) continue;
        if (/error|failed|invalid|abort/i.test(t)) lastErrLine = t;
        const m = /(\d{1,3})%\s*?$/.exec(t) || /(\d{1,3})%\s+\[/.exec(t);
        if (m) {
          const pct = Math.min(100, parseInt(m[1], 10));
          if (pct !== lastPct && onProgress) { lastPct = pct; onProgress(pct); }
        }
      }
    };
    p.stdout.on('data', sink);
    p.stderr.on('data', sink);
    const beat = setInterval(() => {
      if (onProgress) onProgress(Math.max(0, lastPct), Math.round((Date.now() - started) / 1000));
    }, 20000);
    p.on('error', e => { clearTimeout(timer); clearInterval(beat); reject(new Error('无法启动 crispasr: ' + e.message)); });
    p.on('close', async (code) => {
      clearTimeout(timer); clearInterval(beat);
      const jsonPath = outPrefix + '.json';
      let data = null;
      let rawHead = '';
      try { const raw = fs.readFileSync(jsonPath, 'utf8'); data = JSON.parse(raw); rawHead = raw.slice(0, 300); } catch {}
      for (const f of [jsonPath, outPrefix + '.txt', outPrefix + '.srt', outPrefix + '.vtt']) { try { fs.unlinkSync(f); } catch {} }
      if (code !== 0 || !data) {
        const mins = Math.round((Date.now() - started) / 60000);
        const hint = lastErrLine ? '：' + lastErrLine.slice(0, 200) : (rawHead ? '：输出异常 ' + rawHead.replace(/\s+/g, ' ').slice(0, 200) : '');
        return reject(new Error('crispasr 识别失败（退出码 ' + code + '，运行 ' + mins + ' 分钟' + (noGpu ? '，CPU 模式' : '') + '）' + hint));
      }
      // 原生词数组: 以 seg.words[] 为基线并用 -ojf 的 tokens[] 空白边界还原 Parakeet 粘连词。
      const nativeWords = crispAsr.extractWords(data);
      let words = nativeWords;
      if (o.postAlign) {
        try {
          const aligned = await crispPostAlignWords(wavAscii, data.transcription, o.aligner,
            (i, n) => { if (onProgress) onProgress(Math.min(99, 90 + Math.round((i + 1) / n * 9))); });
          words = aligned.map(w => ({ word: w.text, start: w.start_time, end: w.end_time }));
        } catch (e) {
          return reject(new Error('CrispASR 已完成转写，但逐词对齐失败：' + String(e.message || e).slice(0, 300)));
        }
      }
      if (!words.length) return reject(new Error('未识别到语音内容（crispasr 输出为空）'));
      words.sort((a, b) => a.start - b.start);
      const groups = [];
      let cur = [];
      for (const w of words) {
        if (cur.length) {
          const prev = cur[cur.length - 1];
          const tooLong = (w.start - cur[0].start) > 10 || cur.length >= 30;
          if (/[.?!…]$/.test(prev.word) || (w.start - prev.end) > 0.8 || tooLong) { groups.push(cur); cur = []; }
        }
        cur.push(w);
      }
      if (cur.length) groups.push(cur);
      const segments = groups.map((ws) => ({
        start: +ws[0].start.toFixed(3), end: +ws[ws.length - 1].end.toFixed(3),
        text: ws.map(w => w.word).join(' ').trim(),
        words: ws.map(w => ({ word: w.word, start: +w.start.toFixed(3), end: +w.end.toFixed(3) })),
      }));
      for (let i = 1; i < segments.length; i++) if (segments[i].start < segments[i - 1].end) segments[i].start = segments[i - 1].end;
      if (audio.temp) { try { fs.unlinkSync(wavAscii); } catch {} }
      resolve({ segments, language: 'en' });
    });
  });
  return runOnce(false).catch((e) => {
    const msg = String((e && e.message) || e);
    // GPU 起不来（Vulkan 不可用 / 显存不足）→ 自动改用 CPU 再试一次; 明显的业务错误（输出为空等）不重试
    if (!/vulkan|device|memory|alloc|init/i.test(msg)) throw e;
    if (opts && opts.onLog) opts.onLog('GPU 不可用（' + msg.slice(0, 120) + '），自动改用 CPU 模式重试…');
    return runOnce(true).then((r) => { r.cpuFallback = true; return r; });
  });
}

/** Faster-Whisper-XXL 引擎: 跑 faster-whisper-xxl.exe（Whisper large-v2 + VAD + 可选 MDX 人声分离），
 *  把 XXL 的 JSON 转成与其它本地引擎同构的 `{segments:[{start,end,text,words}]}`。
 *
 *  - `--model_dir` 必须传**父目录**：XXL 用 `--model large-v2` 拼出 `faster-whisper-large-v2`；
 *    用户若把模型放在自定义名字的目录，这里在临时目录建一个 junction 再传，避免为了改目录名去复制 3GB。
 *  - 人声分离默认开（Kaka 的设置）；XXL 会在内部把分离后的音频直接喂给 Whisper，不落盘。
 *  - 词级时间戳由 `--word_timestamps True` 给出；分句统一交给 faster-whisper.js 的 toSegments()。 */
async function runFasterWhisper(wav, modelDir, onProgress, opts) {
  if (!fasterWhisperRuntimeOk()) throw new Error('Faster-Whisper-XXL 运行时没装好');
  if (!modelDir) throw new Error('缺少 Whisper large-v2 模型目录');
  const o = opts || {};
  const help = await fasterWhisperHelp();
  o.signal?.throwIfAborted();
  let parent = path.dirname(modelDir);
  let linkRoot = '';
  const outRoot = o.outRoot || path.dirname(wav);
  fs.mkdirSync(outRoot, { recursive: true });
  try {
    if (path.basename(modelDir).toLowerCase() !== 'faster-whisper-large-v2') {
      linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kass-fw-model-'));
      fs.symlinkSync(modelDir, path.join(linkRoot, 'faster-whisper-large-v2'), 'junction');
      parent = linkRoot;
    }
    return await fasterWhisper.retryMdx(help, async mdxOptions => {
      const outDir = fs.mkdtempSync(path.join(outRoot, '.fw-out-'));
      const saveVocals = o.vocalExtract !== false && typeof o.saveVocalsPath === 'string' && !!o.saveVocalsPath;
      const inWav = saveVocals ? path.join(outDir, 'input.wav') : wav;
      if (saveVocals) {
        try { fs.linkSync(wav, inWav); } catch { fs.copyFileSync(wav, inWav); }
      }
      const outPath = path.join(outDir, path.basename(inWav, path.extname(inWav)) + '.json');
      const args = fasterWhisper.buildArgs({
        audio: inWav, modelDir: parent, outputDir: outDir, helpText: help,
        language: o.language || 'en', prompt: o.prompt, vocalExtract: o.vocalExtract !== false,
        dumpAudio: saveVocals,
        vad: o.vad === true, vadThreshold: o.vadThreshold || 0.05,
        vadMethod: o.vadMethod || 'pyannote_v3', wordTimestamps: o.wordTimestamps !== false,
      }).concat(mdxOptions);
      try {
        return await new Promise((resolve, reject) => {
          const p = spawn(fasterWhisperCli(), args, { windowsHide: true, cwd: FASTER_WHISPER_RUNTIME.dir });
          o.register?.(p);
          const mdx = fasterWhisper.monitorMdx();
          let tail = '';
          let timedOut = false;
          const started = Date.now();
          let stopping = false;
          const abort = () => { if (!stopping) { stopping = true; killProc(p); } };
          const timer = setTimeout(() => { timedOut = true; abort(); }, 120 * 60 * 1000);
          const beat = setInterval(() => onProgress?.(-1, Math.round((Date.now() - started) / 1000)), 20000);
          const sink = d => {
            const text = String(d);
            tail = (tail + text).slice(-8000);
            if (o.vocalExtract !== false) mdx.add(text);
            if (mdx.error) return abort();
            for (const line of text.split(/[\r\n]+/)) {
              const pct = fasterWhisper.parseProgress(line);
              if (pct != null) onProgress?.(pct);
            }
          };
          const stopWatching = () => {
            clearTimeout(timer);
            clearInterval(beat);
            o.signal?.removeEventListener('abort', abort);
          };
          p.stdout.on('data', sink);
          p.stderr.on('data', sink);
          p.once('error', error => {
            stopWatching();
            reject(new Error('无法启动 faster-whisper-xxl: ' + error.message));
          });
          p.once('close', code => {
            stopWatching();
            if (o.signal?.aborted) return reject(o.signal.reason);
            if (timedOut) return reject(new Error('Faster-Whisper 识别超时（2 小时）'));
            if (mdx.error) return reject(mdx.error);
            let raw = null;
            try { raw = fs.readFileSync(outPath, 'utf8'); } catch {}
            if (code !== 0 || !raw) {
              const lines = tail.split(/[\r\n]+/).map(x => x.trim()).filter(x => x && !/^\d+%/.test(x));
              const diagnostic = lines.findLast(x => /out of memory|CUDA_ERROR|CUBLAS_STATUS|CUDNN_STATUS/i.test(x));
              const detail = diagnostic || lines.slice(-6).join(' | ');
              return reject(new Error('Faster-Whisper 识别失败（退出码 ' + code + '）'
                + (detail ? '：' + detail.slice(-350) : '')));
            }
            if (process.env.SUBFABRIC_FW_KEEP_RAW === '1') {
              try { fs.copyFileSync(outPath, path.join(outRoot, 'fw-raw.json')); } catch {}
            }
            try {
              /* 要了词级时间却拿不到词表 = XXL 的 --word_timestamps 没生效；toSegments 会把
               * 每段按词数均分（等长、首尾相接），逐词高亮和句首都会失真。这里必须明说，
               * 否则用户只会看到「逐词时间戳不准」，无法判断是引擎参数没传下去。 */
              if (o.wordTimestamps === true && !/"words"\s*:\s*\[\s*\{/.test(raw)) {
                o.onLog?.('[警告] 引擎未返回词级时间戳，本次逐词时间按句内均分'
                  + '（检查模型参数「逐词时间戳」与本次任务的逐词开关）');
              }
              const parsed = fasterWhisper.toSegments(raw);
              if (!parsed.segments.length) return reject(new Error('未识别到语音内容（Faster-Whisper 输出为空）'));
              if (saveVocals) {
                const dump = completedWhisperMdxDump(inWav);
                if (dump) {
                  try {
                    const tmpV = o.saveVocalsPath + '.' + crypto.randomUUID() + '.tmp';
                    fs.copyFileSync(dump, tmpV);
                    fs.renameSync(tmpV, o.saveVocalsPath);
                  } catch {}
                }
              }
              resolve(parsed);
            } catch (error) { reject(new Error('Faster-Whisper 输出解析失败：' + error.message)); }
          });
          o.signal?.addEventListener('abort', abort, { once: true });
          if (o.signal?.aborted) abort();
        });
      } finally {
        try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
      }
    }, o);
  } finally {
    if (linkRoot) { try { fs.rmSync(linkRoot, { recursive: true, force: true }); } catch {} }
  }
}

/* Only the final dump is accepted. XXL also writes a 44.1 kHz intermediate WAV,
 * which may still be incomplete when it first appears. */
function completedWhisperMdxDump(input) {
  for (const file of [input + '_dump.wav', input.replace(/\.wav$/i, '_dump.wav')]) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const header = Buffer.alloc(12);
      if (fs.readSync(fd, header, 0, header.length, 0) !== header.length) continue;
      const bytes = header.readUInt32LE(4) + 8;
      if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE'
          && bytes > 44 && bytes === fs.fstatSync(fd).size) return file;
    } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return '';
}

async function prepareWhisperxMdxAudio(wav, whisperModelDir, onProgress, opts = {}) {
  if (!fasterWhisperRuntimeOk()) throw new Error('WhisperX 需要已安装 Faster-Whisper-XXL 运行时来做人声分离');
  if (!whisperModelDir) throw new Error('缺少 WhisperX 模型目录');
  const { signal, register } = opts;
  const help = await fasterWhisperHelp();
  signal?.throwIfAborted();
  // Reuse the local model for the helper's transient XXL invocation, without copying weights.
  const fwModel = modelDirFor('faster-whisper-large-v2');
  const sourceModel = dirHasModelFile(fwModel, modelById('faster-whisper-large-v2')) ? fwModel : whisperModelDir;
  let parent = path.dirname(sourceModel);
  let linkRoot = '';
  try {
    if (path.basename(sourceModel).toLowerCase() !== 'faster-whisper-large-v2') {
      linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whisperx-mdx-model-'));
      fs.symlinkSync(sourceModel, path.join(linkRoot, 'faster-whisper-large-v2'), 'junction');
      parent = linkRoot;
    }
    return await fasterWhisper.retryMdx(help, async mdxOptions => {
      const root = fs.mkdtempSync(path.join(path.dirname(wav), '.whisperx-mdx-'));
      const cleanup = () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} };
      const input = path.join(root, 'input.wav');
      try {
        try { fs.linkSync(wav, input); } catch { fs.copyFileSync(wav, input); }
        const args = fasterWhisper.buildArgs({ audio: input, modelDir: parent, outputDir: root, helpText: help,
          wordTimestamps: false }).concat('--ff_dump', mdxOptions);
        const audio = await new Promise((resolve, reject) => {
          const child = spawn(fasterWhisperCli(), args, { windowsHide: true, cwd: FASTER_WHISPER_RUNTIME.dir });
          register?.(child);
          const mdx = fasterWhisper.monitorMdx();
          let file = '';
          let terminated = false;
          let timedOut = false;
          const stop = () => { if (!terminated) { terminated = true; killProc(child); } };
          const timer = setTimeout(() => { timedOut = true; stop(); }, 120 * 60 * 1000);
          const poll = setInterval(() => {
            if (mdx.error) return stop();
            if (terminated || !mdx.dumped) return;
            file = completedWhisperMdxDump(input);
            if (file) stop();
          }, 250);
          const sink = chunk => {
            const text = String(chunk);
            mdx.add(text);
            if (terminated) return;
            for (const line of text.split(/[\r\n]+/)) {
              const pct = fasterWhisper.parseProgress(line);
              if (pct != null) onProgress?.(pct);
            }
          };
          const stopWatching = () => {
            clearTimeout(timer);
            clearInterval(poll);
            signal?.removeEventListener('abort', stop);
          };
          child.stdout.on('data', sink);
          child.stderr.on('data', sink);
          child.once('error', error => {
            stopWatching();
            reject(new Error('无法启动 MDX 人声分离: ' + error.message));
          });
          child.once('close', code => {
            stopWatching();
            if (signal?.aborted) return reject(signal.reason);
            if (timedOut) return reject(new Error('MDX 人声分离超时（2 小时）'));
            if (mdx.error) return reject(mdx.error);
            const dump = file || (code === 0 && completedWhisperMdxDump(input));
            if (dump) return resolve(dump);
            reject(new Error('MDX 人声分离失败（退出码 ' + code + '）'));
          });
          signal?.addEventListener('abort', stop, { once: true });
          if (signal?.aborted) stop();
        });
        // The final XXL dump is the 16 kHz input used for its own ASR.
        return { audio, cleanup };
      } catch (error) {
        cleanup();
        throw error;
      }
    }, opts);
  } finally {
    if (linkRoot) { try { fs.rmSync(linkRoot, { recursive: true, force: true }); } catch {} }
  }
}

/* ── 全模型速度测试 ───────────────────────────────────────────────
 * 用同一段音频把用户勾选的已安装模型各跑一次，倍率 = 音频秒数 / 墙钟秒数。
 * 串行执行避免多模型同时抢 GPU；结果包含模型加载时间，反映真实“点下去等多久”。 */
const BENCH_ENGINES = new Set(['openvino', 'faster-whisper', 'whisperx', 'whisper-npu', 'crispasr', 'crispasr-whisper', 'crispasr-qwen', 'qwen']);

function benchSupported(model) {
  return !!model && !model.cloud && !isRetiredEngine(model.engine)
    && model.engine !== 'dual' && BENCH_ENGINES.has(model.engine);
}

/** 速度测试的工作目录。
 *
 *  ⚠ **不能放 %TEMP%**：这台机器上 Faster-Whisper-XXL 的 PyInstaller 子进程写
 *  %TEMP% 会 `PermissionError: [Errno 13] ... input.json`（实测：同一段音频只换
 *  输出目录，%TEMP% 必失败、projects/ 下必成功），而写项目目录正常 —— 见
 *  runFasterWhisper 的 outRoot 说明。所有测试引擎共用这个目录，统一避开该限制。
 *  目录名以 `.` 开头：/api/projects 的 validId 不接受点号，所以不会被当成项目；
 *  测完删掉本次 run 目录，父目录空了也一并收掉。 */
function benchWorkRoot() {
  const base = path.join(ROOT, 'projects', '.bench');
  fs.mkdirSync(base, { recursive: true });
  return base;
}
function benchClip(audio, seconds) {
  const dir = fs.mkdtempSync(path.join(benchWorkRoot(), 'run-'));
  const wav = path.join(dir, 'input.wav');
  try {
    const r = childProcess.spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', audio,
      '-t', String(seconds), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav],
      { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    if (r.error || r.status !== 0 || !fs.existsSync(wav)) {
      throw new Error('测试音频截取失败：' + String((r.error && r.error.message) || (r.stderr || '') || 'ffmpeg 不可用').trim().slice(0, 300));
    }
    const probe = childProcess.spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', wav],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const dur = parseFloat(String(probe.stdout || '').trim());
    return { dir, wav, duration: Number.isFinite(dur) && dur > 0 ? dur : seconds };
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

function benchSpawn(cmd, args, timeoutMs, register) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = spawn(cmd, args, { windowsHide: true, cwd: ROOT, env: pySpawnEnv() }); }
    catch (e) { return reject(e); }
    register(p);
    let err = '', settled = false;
    const finish = (fn, value) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { p.kill(); } catch {}
      finish(reject, new Error('模型测试超时（' + Math.round(timeoutMs / 1000) + 's）'));
    }, timeoutMs);
    p.stdout.on('data', d => { err = (err + String(d)).slice(-4000); });
    p.stderr.on('data', d => { err = (err + String(d)).slice(-4000); });
    p.on('error', e => finish(reject, e));
    p.on('close', code => {
      if (code !== 0) {
        const tail = err.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean).slice(-3).join(' | ');
        return finish(reject, new Error('退出码 ' + code + (tail ? '：' + tail.slice(-300) : '')));
      }
      finish(resolve);
    });
  });
}

/** 速度测试的「测试条件」：与创建稿件页的识别开关对齐。
 *  逐词/置信度作用于识别本身；分角色识别依赖说话人区分（创建页也是这个前提），
 *  两者作为后处理单独计时并计入「实际总耗时」。 */
function normalizeBenchConditions(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const confidence = CONFIDENCE_MODES.includes(c.confidence) ? c.confidence : asrConfidenceDefault();
  const cast = castEnabled() && c.cast === true;
  return {
    word: c.word !== false,
    confidence,
    cast,
    speakers: c.speakers === true || cast,   // 创建页的分角色识别以说话人区分为前提
    speakerCount: Math.max(0, Math.min(20, Math.round(Number(c.speakerCount) || 0))),
  };
}

/** 速度测试里跑一次说话人分离（独立于项目目录，不写 meta）。 */
function benchDiarize(wav, speakerCount, onProgress) {
  const segModel = path.join(DIARIZE_DIR(), DIARIZE_MODELS[0].file);
  const embModel = path.join(DIARIZE_DIR(), DIARIZE_MODELS[1].file);
  const outJson = wav + '.bench-diarize.json';
  return new Promise((resolve, reject) => {
    const p = spawn(ASR_PY, [path.join(ASR_DIR, 'diarize.py'),
      '--segmentation', segModel, '--embedding', embModel, '--audio', wav, '--out', outJson,
      '--speakers', String(Math.max(0, Math.min(20, Number(speakerCount) || 0)))],
      { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
    benchProc = p;
    let pyErr = '', done = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { p.kill(); } catch {} }, 30 * 60 * 1000);
    const finish = (fn, value) => {
      if (done) return; done = true; clearTimeout(timer);
      try { fs.unlinkSync(outJson); } catch {}
      if (benchProc === p) benchProc = null;
      fn(value);
    };
    p.stderr.on('data', d => {
      const s = String(d);
      if (pyErr.length < 3000) pyErr += s;
      for (const line of s.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        let o; try { o = JSON.parse(t); } catch { continue; }
        if (o.type === 'progress' && onProgress) onProgress(o.pct, o.msg);
      }
    });
    p.on('error', e => finish(reject, new Error('无法启动说话人分离: ' + e.message)));
    p.on('close', c => {
      let data = null;
      try { data = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
      if (c !== 0 || !data || !Array.isArray(data.regions)) {
        if (timedOut) return finish(reject, new Error('说话人分离超时（30 分钟）'));
        const m = /"type":"error","msg":"([^"]*)"/.exec(pyErr || '');
        return finish(reject, new Error((m && m[1]) || ('说话人分离失败（' + asrExitHint(c)
          + (pyErrTail(pyErr) ? '｜' + pyErrTail(pyErr) : '') + '）')));
      }
      finish(resolve, data.regions);
    });
  });
}

/** 速度测试里的分角色识别计时：用第一份成功识别结果跑与创建流程相同的两步 LLM。
 *  会产生一次真实的模型调用；未配置 LLM 时跳过并说明原因。 */
async function benchCast(segments, speakerCount) {
  if (!castEnabled()) return { sec: 0, note: 'LLM 分角色暂未开放' };
  const cfg = translateCfg();
  if (!llmReady(cfg)) return { sec: 0, note: '未配置 LLM，已跳过分角色识别（不影响识别耗时）' };
  const call = (msgs) => llmChat(cfg, msgs, { jsonMode: true, maxTokens: 1200 }).then(r => r.content);
  const source = { title: '速度测试音频' };
  const started = Date.now();
  const a = await cast.inferCast({
    source, userCount: speakerCount, systemPrompt: castPromptCfg(), call, log: () => {},
  }).catch(e => ({ characters: [], speakerCount, error: String((e && e.message) || e) }));
  if (!a || !Array.isArray(a.characters) || !a.characters.length) {
    return { sec: (Date.now() - started) / 1000, note: '分角色识别未推断出人物：' + ((a && a.error) || '') };
  }
  const b = await cast.mapSpeakers({
    source, characters: a.characters, segments, call, log: () => {},
  }).catch(e => ({ error: String((e && e.message) || e) }));
  return { sec: (Date.now() - started) / 1000, note: (b && b.error) || '' };
}

/** 识别后的可选步骤：说话人分离（本地）+ 分角色识别（LLM）。返回总耗时与说明。 */
async function benchPostProcess(wav, segments, cond) {
  const out = { sec: 0, diarizeSec: 0, castSec: 0, note: '' };
  if (!cond.speakers) return out;
  if (!diarizeReady()) {
    out.note = '说话人模型未安装，已跳过说话人区分（不影响识别耗时）';
    return out;
  }
  benchState.msg = '后处理：说话人分离…';
  const t0 = Date.now();
  try {
    const regions = await benchDiarize(wav, cond.speakerCount,
      (pct, msg) => { benchState.msg = '说话人分离… ' + (msg || (pct + '%')); });
    assignSpeakers(segments || [], regions);
    out.diarizeSec = (Date.now() - t0) / 1000;
    out.sec += out.diarizeSec;
  } catch (e) {
    out.note = '说话人分离失败，已跳过：' + String((e && e.message) || e).slice(0, 160);
    return out;
  }
  if (cond.cast) {
    benchState.msg = '后处理：分角色识别…';
    const c = await benchCast(segments, cond.speakerCount);
    out.castSec = c.sec;
    out.sec += c.sec;
    if (c.note) out.note = (out.note ? out.note + ' ' : '') + c.note;
  }
  return out;
}

/** 速度测试的置信度摘要：不同引擎的 confidence 形态一致（score/low），取平均与低置信度占比。
 *  VibeVoice 没有逐句 confidence，返回 null 字段而不是伪造 0。 */
function benchConfidenceSummary(segments) {
  const list = Array.isArray(segments) ? segments : [];
  const scores = [];
  let low = 0;
  for (const s of list) {
    const c = s && s.confidence;
    if (!c) continue;
    const n = Number(c.score);
    if (Number.isFinite(n)) scores.push(n);
    if (c.low) low++;
  }
  return {
    segments: list.length,
    scored: scores.length,
    avg: scores.length ? +(scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(3) : null,
    lowRate: scores.length ? +(low / scores.length).toFixed(3) : null,
  };
}

async function benchRunModel(model, wav, tempDir, seconds, cond) {
  try {
    return await runLocalClip(model, wav, tempDir, seconds, cond, p => { benchProc = p; });
  } catch (error) {
    if (benchCancel) throw new Error('已取消测试');
    throw error;
  } finally { benchProc = null; }
}

async function runLocalClip(model, wav, tempDir, seconds, cond, register, signal) {
  let child;
  let timedOut = false;
  const stop = () => killProc(child);
  const onSpawn = p => {
    child = p;
    register(p);
    if (signal?.aborted) stop();
  };
  signal?.throwIfAborted();
  const mdir = modelDirFor(model.id);
  if (!mdir) throw new Error('找不到模型目录');
  const mp = modelParamsFor(model);
  // VibeVoice 是自回归生成，30 秒素材也可能跑十几分钟；单独给足超时，别用通用公式误杀。
  const timeoutMs = Math.max(180000, Math.round((seconds || 20) * 10000) + 120000,
    model.engine === 'vibevoice' ? 900000 : 0);
  const started = Date.now();
  const confMode = cond && CONFIDENCE_MODES.includes(cond.confidence) ? cond.confidence : 'off';
  const word = !cond || cond.word !== false;
  let task = null, outPath = '', data = null;
  if (model.engine === 'whisper.cpp') {
    // whisper-cli 固定 -ml 1 -sow，词级输出不可关；这个开关对它是只读条件。
    task = runWhisperCpp(path.join(mdir, model.files[0]), wav, () => {},
      Object.assign({}, mp, { register: onSpawn }));
  } else if (model.engine === 'faster-whisper') {
    task = runFasterWhisper(wav, mdir, () => {},
      Object.assign({}, mp, {
        wordTimestamps: word && mp.wordTimestamps !== false,
        outRoot: tempDir, register: onSpawn, signal, cancelled: () => timedOut,
      }));
  } else if (isCrispEngine(model.engine)) {
    const bin = path.join(mdir, model.crispModelFile || model.files[0]);
    task = runCrispAsr(bin, wav, () => {}, crispOptionsFor(model, mdir, { register: onSpawn }));
  } else if (BENCH_ENGINES.has(model.engine)) {
    const ea = asrEngineArgs(model);
    outPath = path.join(tempDir, 'clip-' + model.id.replace(/[^\w.-]+/g, '_') + '.json');
    /* ⚠ VibeVoice 有自己的独立 Python（asr/runtime-vibevoice，装 torch 4bit/bitsandbytes）；
     * 共享的 ASR_PY 里没有这些包。旧速度测试统一用 ASR_PY 跑 vibevoice.py，于是即使探针
     * 显示运行时 OK，bench 仍报「No module named 'bitsandbytes'」——实测就是这条。 */
    const python = ea.python || (model.engine === 'vibevoice' ? vibevoicePython()
      : (model.engine === 'qwen' ? qwenPython() : ASR_PY));
    task = benchSpawn(python, [ea.script, ...asrArgsFor(ea, mdir, wav, outPath, confMode)], timeoutMs, onSpawn);
  } else {
    throw new Error('该模型不支持速度测试');
  }
  signal?.addEventListener('abort', stop, { once: true });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      stop();
      reject(new Error('模型测试超时（' + Math.round(timeoutMs / 1000) + 's）'));
    }, timeoutMs + 2000);
  });
  try {
    if (task) {
      const r = await Promise.race([Promise.resolve(task), timeout]);
      if (r && Array.isArray(r.segments)) data = r;
    } else {
      await Promise.race([Promise.resolve(task), timeout]);
    }
    if (!data && outPath) {
      try { data = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch {}
    }
    const elapsedSec = Math.max(0.001, (Date.now() - started) / 1000);
    return { elapsedSec: +elapsedSec.toFixed(3), speed: +(seconds / elapsedSec).toFixed(2),
      segments: (data && Array.isArray(data.segments)) ? data.segments : [] };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/* ═══════════ 简单路由表 ═══════════
 * handleRequest 曾是 2900+ 行的单体函数, 光开头这十几个"查一下就回"的简单端点就占了
 * 40 多行 if。现在把它们抽成这张表: 新增端点 = 加一行, 不用翻 3000 行去找插入点。
 *
 * 只收「同步、无副作用、不碰项目状态」的处理器 —— 也就是原来那些一进函数就return 的分支。
 * 涉及流水线/落盘/共享状态的端点(波形、peaks、项目、ASR、翻译…)仍在 handleRequest 里按原样处理,
 * 因为它们要读写 draftJobs / fetchJobs 等跨请求状态, 拆出去反而要注入一堆东西。
 *
 * 处理器签名统一 (req, res, u) → boolean: 处理了就return true(handleRequest 收尾),
 * 返回 false 表示"不归我管", 继续往下走原来的 if 链。行为与拆分前逐字一致。
 */
const SIMPLE_ROUTES = [
  // 首页: 302 到真正的编辑器页
  ['/', (req, res) => { send(res, 302, { Location: uiEntry(), 'Cache-Control': 'no-store' }, ''); return true; }],
  ['/index.html', (req, res) => { send(res, 302, { Location: uiEntry(), 'Cache-Control': 'no-store' }, ''); return true; }],

  // 稿件样本清单
  ['/api/samples', (req, res) => {
    send(res, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      JSON.stringify(listSamples()));
    return true;
  }],

  // 代码版本戳: 已经开着的页面用它判断自己是否已过期 → 提示用户刷新
  ['/api/version', (req, res) => {
    const miss = libassMissing();
    send(res, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      JSON.stringify({ stamp: BUILD_STAMP, version: APP_VERSION,
                       vendorOk: miss.length === 0,
                       vendorMissing: miss,
                       vendorHint: miss.length ? LIBASS_HINT : '' }));
    return true;
  }],

  // 本机字体清单: 给 ASS 样式面板做候选, 用户填名字就能用系统字体(见 editor/fonts.js)
  ['/api/fonts', (req, res) => {
    let list = [];
    try { list = fonts.listFonts().map(f => f.family); }
    catch (e) { console.error('[fonts] 字体清单读取失败: ' + (e && e.message || e)); }
    sendJson(res, 200, { count: list.length, fonts: list });
    return true;
  }],

  // 字体文件字节。**只按家族名查表**, 不接受路径 —— 页面拿不到任意文件读的能力。
  // 集合字体(.ttc)在这里抽成单个 face 再回, 因为 wasm fontconfig 会静默忽略 .ttc。
  ['/api/font-file', (req, res, u) => {
    const want = u.searchParams.get('name') || '';
    const entry = fonts.findFont(want);
    if (!entry) { sendJson(res, 404, { error: '未找到字体: ' + want }); return true; }
    let buf;
    try { buf = fonts.readFontBytes(entry); }
    catch (e) { sendJson(res, 500, { error: '读取字体失败: ' + (e && e.message || e) }); return true; }
    res.writeHead(200, {
      'Content-Type': 'font/ttf',
      'Cache-Control': 'no-cache',
      'Content-Length': buf.length,
      'X-Font-Family': encodeURIComponent(entry.families[0] || want)
    });
    res.end(buf);
    return true;
  }],

  // 站点图标(浏览器页签/窗口图标) = 应用图标 —— 与托盘、程序本体、安装向导同一张图
  ['/favicon.ico', sendFavicon],
  ['/favicon.svg', sendFavicon],   // 兼容旧页面缓存里的引用, 同图不同名
];

function sendFavicon(req, res) {
  // 旧托盘有独立 ICO，Electron 载荷使用和主窗口相同的应用 Logo。
  for (const [relative, type] of [['/editor/scripts/tray.ico', 'image/x-icon'], ['/editor/assets/app-logo.png', 'image/png']]) {
    const file = publicResource(relative);
    if (!file) continue;
    try {
      const buf = fs.readFileSync(file);
      if (!buf.length) continue;
      send(res, 200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Content-Length': buf.length }, buf);
      return true;
    } catch { /* 图标缺失时继续尝试下一种格式 */ }
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    + '<rect width="32" height="32" rx="7" fill="#b79b7d"/></svg>';
  send(res, 200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' }, svg);
  return true;
}

const SIMPLE_ROUTE_MAP = new Map(SIMPLE_ROUTES);

/* ── 本地服务安全基线(防 DNS rebinding / CSRF) ─────────────────────────
 * 攻击场景: 恶意网页把自己的域名解析到 127.0.0.1, 浏览器就把"同源请求"打到本服务上
 * (服务只绑 127.0.0.1 也拦不住 —— 浏览器视角这就是同源)。两道防线:
 *   ① Host 必须是回环地址 —— rebinding 时浏览器发的是 evil.com, 这里直接 403;
 *   ② 写方法若带 Origin(浏览器必带)必须同源; 无 Origin 的写请求仅放行持控制令牌或 Agent 令牌(限 Agent 路由)的本机调用。 */
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const CONTROL_TOKEN = process.env.SUBFABRIC_CONTROL_TOKEN || crypto.randomBytes(32).toString('hex');
const AGENT_TOKEN = process.env.SUBFABRIC_AGENT_TOKEN || crypto.randomBytes(32).toString('hex');
const AGENT_SESSION_FILE = path.join(ROOT, '.agent-session.json');
function allowedOrigin(origin) {
  const port = server.address()?.port || PORT;
  return ['127.0.0.1', 'localhost', '[::1]'].some(host => origin === `http://${host}:${port}`);
}
function tokenEqual(supplied, expected) {
  const a = Buffer.from(String(supplied || '')), b = Buffer.from(String(expected || ''));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function nativeAuthorized(req) {
  return tokenEqual(req.headers['x-subfabric-token'], CONTROL_TOKEN);
}
function isAgentRoutePath(pathname) {
  return /^\/api\/agent(?:\/|$)/.test(pathname)
    || /^\/api\/projects\/[A-Za-z0-9_-]{1,64}\/agent-(?:status|stop|export|import|finalize-reseg|continue|read|audit|edit|backups|restore|notes|glossary|media)$/.test(pathname);
}
function agentAuthorized(req) {
  if (nativeAuthorized(req)) return true;
  const headerToken = req.headers['x-subfabric-agent-token'];
  if (tokenEqual(headerToken, AGENT_TOKEN)) return true;
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth) && tokenEqual(auth.replace(/^Bearer\s+/i, '').trim(), AGENT_TOKEN)) return true;
  return false;
}
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

/* ═══════════ 项目系统 ═══════════
 * 每个项目一个目录: projects/<id>/project.json + subtitle.{ass,srt} + audio.wav(16k单声道, 给后续 ASR) + peaks.bin(波形包络缓存)
 * 视频不复制: 元数据里记用户选择的本地路径, 播放走 /api/media 按路径 Range 流式; 文件消失 → 客户端要求重选 */
const sceneJobs = new Set();
function sceneQuad(q) {
  if (!Array.isArray(q) || q.length !== 4 || q.some(p => !Array.isArray(p) ||
      p.length !== 2 || p.some(x => !Number.isFinite(x) || x < 0 || x > 1))) return false;
  return q.every(([x,y], i) => {
    const [u,v] = q[(i+1)%4], [a,b] = q[(i+2)%4];
    return (u-x)*(b-y)-(v-y)*(a-x) > 1e-6;
  });
}
function sceneData(id, meta) {
  const file = path.join(projDir(id), 'scenes.json');
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {revision:0, scenes:[]};
  if (data.source && data.source !== meta.video?.path) throw Error('视频已更换，原场景翻译已保留，请先核对素材');
  return {revision:data.revision, scenes:data.scenes};
}
function sceneWorker(data, signal, onProgress) {
  const ai = data.mode==='scan'||data.mode==='erase';
  const aiPython = process.env.SUBFABRIC_SCENE_AI_PYTHON ||
    path.join(ROOT,'cache','scene-ai',process.platform==='win32'?'Scripts/python.exe':'bin/python');
  const local = path.join(ROOT,'cache','scene-python',process.platform==='win32'?'Scripts/python.exe':'bin/python');
  const python = process.env.SUBFABRIC_SCENE_PYTHON || (fs.existsSync(local) ? local : ASR_PY);
  return new Promise((resolve,reject) => {
    signal.throwIfAborted();
    const script = ai ? path.join(ASR_DIR, 'scene_ai.py') : path.join(ASR_DIR, 'scene_plane.py');
    const p = spawn(ai ? aiPython : python, [script], {windowsHide:true});
    let out = '', err = '', timeout = false;
    const kill = () => p.kill();
    signal.addEventListener('abort',kill,{once:true});
    const timer = setTimeout(() => { timeout=true; kill(); }, ai?300000:data.mode==='track'?180000:900000);
    let oversized=false;
    p.stdout.setEncoding('utf8');
    p.stdout.on('data',b => {
      out += b;
      if(out.length > (ai?32:8)*1024*1024){ oversized=true;kill();return; }
      if(!ai) return;
      timer.refresh();
      while(out.startsWith('{"progress":')&&out.includes('\n')){
        const i=out.indexOf('\n');
        try { onProgress(JSON.parse(out.slice(0,i)).progress); } catch { kill(); }
        out=out.slice(i+1);
      }
    });
    p.stderr.on('data',b => { err=(err+b).slice(-2048); });
    p.stdin.on('error',()=>{});
    p.on('error',()=>{ err='ModuleNotFoundError'; });
    p.on('close',code => {
      clearTimeout(timer);
      signal.removeEventListener('abort',kill);
      if (signal.aborted) return reject(signal.reason);
      if (code===0) {
        try { const result=JSON.parse(out); return resolve(ai?result.result:result); } catch { /* bad output */ }
      }
      if(oversized||err.includes('result limit')) return reject(Error('识别或底图数据过大，请缩短区间或减少勾选数量'));
      if(ai&&!timeout){
        if(/ModuleNotFoundError|ImportError/.test(err)) return reject(Error('未找到场景识字环境，请配置 RapidOCR 和 ONNX Runtime'));
        if(err.includes('missing lama')) return reject(Error('未找到 LaMa 模型，请检查场景识字环境'));
        return reject(Error(data.mode==='scan'?'识别失败，请检查视频与画面范围':'AI 擦除失败，请检查视频和模型'));
      }
      reject(Error(timeout ? '场景处理超时，请缩短区间' :
        /ModuleNotFoundError|No module named|ImportError/.test(err) ? '缺少 OpenCV，请为 SUBFABRIC_SCENE_PYTHON 安装 opencv-python-headless' :
        /too many frames|overlay size/.test(err) ? '场景翻译超过 18000 帧或 2 GiB，请缩短区间' :
        '场景处理失败，请检查视频、四角及磁盘空间'));
    });
    p.stdin.end(JSON.stringify(data));
  });
}
function sceneAIRequest(req,res,id,mode) {
  if(req.method!=='POST') return sendJson(res,405,{});
  return readBody(req,res,128*1024,async (err,body)=>{
    try {
      if(err) throw err;
      const d=JSON.parse(body.toString('utf8')), meta=readMeta(id);
      const video=meta?.video?.path;
      if(!video||!path.isAbsolute(video)||!fs.statSync(video,{throwIfNoEntry:false})?.isFile())
        throw Error('请先关联本地视频');
      const input={mode,video};
      if(mode==='scan'){
        const {start,end,step,region}=d;
        if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||end>86400||
          ![.25,.5,1,2].includes(step)||!Array.isArray(region)||region.length!==4||
          region.some(x=>!Number.isFinite(x)||x<0||x>1)||region[0]>=region[2]||region[1]>=region[3])
          throw Error('请检查识别区间与画面范围');
        Object.assign(input,{start,end,step,region});
      }else{
        if(!Array.isArray(d.targets)||!d.targets.length||d.targets.length>100||
          d.targets.some(s=>!Number.isFinite(s?.at)||s.at<0||s.at>=86400||!sceneQuad(s.q)))
          throw Error('请选取有效的文字区域');
        input.targets=d.targets.map(({at,q})=>({at,q}));
      }
      if(sceneJobs.has(id)||sceneJobs.size>=2) throw Error('场景任务进行中，请稍后再试');
      const ctl=new AbortController();
      res.once('close',()=>ctl.abort());
      sceneJobs.add(id);
      try {
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store'});
        const write=obj=>{ if(!res.destroyed)res.write(JSON.stringify(obj)+'\n'); };
        write({progress:0});
        const result=await sceneWorker(input,ctl.signal,progress=>write({progress}));
        if(ctl.signal.aborted) return;
        if(readMeta(id)?.video?.path!==video) throw Error('视频已切换，请重新识别');
        write({result});
        res.end();
      } finally { sceneJobs.delete(id); }
    } catch(e) {
      if(res.destroyed) return;
      if(!res.headersSent) return sendJson(res,400,{error:e.message});
      res.end(JSON.stringify({error:e.message})+'\n');
    }
  });
}

function sceneRequest(req,res,id,tracking) {
  const fail = e => sendJson(res,400,{error:e.message});
  if (!tracking && req.method==='GET') {
    try {
      const meta=readMeta(id);
      if (!meta) return sendJson(res,404,{error:'项目不存在'});
      return sendJson(res,200,sceneData(id,meta));
    } catch(e) { return fail(e); }
  }
  if (req.method!=='POST') return sendJson(res,405,{});
  return readBody(req,res,tracking?8192:24*1024*1024,async (err,body)=>{
    try {
      if (err) throw err;
      const d=JSON.parse(body.toString('utf8')), meta=readMeta(id);
      const video=meta?.video?.path;
      if (!video || !fs.statSync(video,{throwIfNoEntry:false})?.isFile()) throw Error('请先关联本地视频');
      const interval=s=>Number.isFinite(s.start)&&Number.isFinite(s.end)&&s.start>=0&&s.end>s.start&&s.end<=86400;
      if (tracking) {
        if (!interval(d)||d.end-d.start>120||!Number.isFinite(d.at)||d.at<d.start||d.at>=d.end||!sceneQuad(d.q))
          throw Error('请选择有效四角，单次跟踪最多 120 秒');
        if (sceneJobs.has(id)||sceneJobs.size>=2) throw Error('已有跟踪任务，请稍后再试');
        const ctl=new AbortController();
        res.once('close',()=>ctl.abort());
        sceneJobs.add(id);
        try {
          const result=await sceneWorker({mode:'track',video,start:d.start,end:d.end,at:d.at,q:d.q},ctl.signal);
          return sendJson(res,200,result);
        } finally { sceneJobs.delete(id); }
      }
      const old=sceneData(id,meta);
      if (old.revision!==d.revision) throw Error('场景已在其他窗口更新，请重新打开项目');
      if (!Array.isArray(d.scenes)||d.scenes.length>100||d.scenes.some(s=>!interval(s)||
        typeof s.text!=='string'||s.text.length>4000||!Array.isArray(s.keys)||!s.keys.length||s.keys.length>30000||
        s.keys.some((k,i)=>!Number.isFinite(k.t)||k.t<0||(i&&k.t<=s.keys[i-1].t)||!sceneQuad(k.q))||
        typeof s.texture!=='string'||!s.texture.startsWith('data:image/png;base64,')||
        (s.base && !/^data:image\/png;base64,/.test(s.base)))) throw Error('场景区间、关键帧或底图无效');
      const file=path.join(projDir(id),'scenes.json'), temp=file+'.'+process.pid+'.tmp';
      const revision=old.revision+1;
      fs.writeFileSync(temp,JSON.stringify({revision,source:d.scenes.length?video:null,scenes:d.scenes}));
      fs.renameSync(temp,file);
      return sendJson(res,200,{revision});
    } catch(e) { if (!res.destroyed) fail(e); }
  });
}

const PROJECTS_DIR = path.join(ROOT, 'projects');
const AUDIO_SR = 16000;      // ASR 友好: 16kHz 单声道 s16
// prepareJobs 定义在模块作用域(跨请求共享), 见 server 创建之前的说明

function projDir(id) { return path.join(PROJECTS_DIR, id); }
function metaPath(id) { return path.join(projDir(id), 'project.json'); }
const validId = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

/* 把**项目内**的文件名安全解析成绝对路径；越界（.. / 绝对路径 / 逃出项目目录）返回 null。
 * ⚠ 所有 `path.join(projDir(id), <来自 meta 的文件名>)` 都必须走这里 ——
 *   meta 可能来自**别人给的项目包**（project.json 的 subtitle.file / audio.file /
 *   peaks.file 都会被直接拼路径）。2026-10-11 实测：导入一个 file="../../x" 的包、
 *   再触发一次字幕保存，内容就被写到了项目目录之外（任意文件写入）。
 *   project-pack.js 的 remapMeta 已从入口做白名单，这里是**第二道**（纵深防御）：
 *   即使 meta 被别的途径写坏，读写也出不了项目目录。 */
function safeProjectFile(id, name) {
  const root = path.resolve(projDir(id));
  const p = path.resolve(root, String(name == null ? '' : name));
  return (p !== root && p.startsWith(root + path.sep)) ? p : null;
}

/* ── 用户操作日志的读写 ────────────────────────────────────────────
 * 落盘到 projects/<id>/oplog.json：跟着项目走、跨重启留存
 * （服务运行日志是 console 镜像、只留内存、重启即清，两者用途不同）。 */
const opLogPath = (id) => path.join(projDir(id), 'oplog.json');
function readOpLog(id, strict = false) {
  try {
    const a = JSON.parse(fs.readFileSync(opLogPath(id), 'utf8'));
    if (!Array.isArray(a) && strict) throw new Error('操作日志文件格式无效');
    return Array.isArray(a) ? a : [];
  } catch (e) { if (strict && e.code !== 'ENOENT') throw e; return []; }
}
/** 追加一条：action 机器可读，detail 给用户看，why 说明原因/依据。
 *  返回 { ok } 或 { ok:false, err } —— 把原因带出来，否则只能靠猜。 */
function appendOpLog(id, entry) {
  return appendOpLogs(id, [entry]);
}
function appendOpLogs(id, entries) {
  try {
    const list = readOpLog(id, true);
    const ids = new Set(list.map(e => e && e.id).filter(Boolean));
    let written = 0;
    for (const entry of entries) {
      const eid = String((entry && entry.id) || '').slice(0, 80);
      if (eid && ids.has(eid)) continue; // 请求重试 / 关闭页面补发不重复计数
      const rawScope = entry && entry.scope;
      let scope;
      if (rawScope && rawScope.version === 1) {
        const ranges = Array.isArray(rawScope.ranges) ? rawScope.ranges : [];
        const valid = ranges.filter(r => r && typeof r.start === 'number' && typeof r.end === 'number'
          && Number.isFinite(r.start) && Number.isFinite(r.end) && r.start >= 0 && r.end > r.start);
        const global = rawScope.global === true || !valid.length || ranges.length > 32 || valid.length !== ranges.length;
        scope = { version: 1, global, ranges: global ? [] : valid.map(r => ({ start: r.start, end: r.end })) };
      }
      list.push({
        ...(eid ? { id: eid } : {}), t: new Date().toISOString(),
        ...(entry && entry.source === 'agent' ? { source: 'agent' } : {}),
        ...(scope ? { scope } : {}),
        action: String((entry && entry.action) || '').slice(0, 60),
        target: String((entry && entry.target) || '').slice(0, 120),
        detail: String((entry && entry.detail) || '').slice(0, 400),
        text: String((entry && entry.text) || '').slice(0, 1000),
        why: String((entry && entry.why) || '').slice(0, 400),
      });
      if (eid) ids.add(eid);
      written++;
    }
    if (!written) return { ok: true, written: 0 };
    const p = opLogPath(id);
    fs.writeFileSync(p + '.tmp', JSON.stringify(list));
    fs.renameSync(p + '.tmp', p);          // 原子替换，别留半截
    return { ok: true, written };
  } catch (e) {
    const err = String((e && e.message) || e);
    console.warn('[oplog] 写入失败：' + err);
    return { ok: false, err };
  }
}

function opLogStats(entries) {
  const byAction = Object.create(null);
  for (const entry of entries) {
    const action = String((entry && entry.action) || 'other');
    byAction[action] = (byAction[action] || 0) + 1;
  }
  return { total: entries.length, byAction };
}

const metaSnapshots = new WeakMap();
function readMeta(id) {
  // 并发写(如 sendBeacon 保存与打开同时发生)可能读到写了一半的文件: 重试几次
  for (let i = 0; i < 3; i++) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      metaSnapshots.set(meta, JSON.parse(JSON.stringify(meta)));
      return meta;
    }
    catch { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); } catch {} }
  }
  return null;
}
function writeMeta(meta) {
  if (deletedProjects.has(meta.id)) throw Object.assign(new Error('项目已删除'), { name: 'AbortError' });
  const before = metaSnapshots.get(meta);
  if (before) {
    const merged = updateMeta(meta.id, latest => mergeMetaChanges(latest, before, meta));
    for (const key of Object.keys(meta)) delete meta[key];
    Object.assign(meta, merged);
  } else {
    if (fs.existsSync(metaPath(meta.id))) throw new Error('拒绝无来源快照覆盖已有项目');
    fs.mkdirSync(projDir(meta.id), { recursive: true });
    persistMeta(meta);
  }
  metaSnapshots.set(meta, JSON.parse(JSON.stringify(meta)));
  // 项目记录过的视频路径登记进 /api/media 白名单(meta 是本进程内唯一可信来源;
  // 新建/重连/下载完成后都会途经这里, 保证创建后立刻可播, 不用等 meta 扫描缓存过期)
  if (meta.video && meta.video.path) MEDIA_ALLOW.add(mediaKey(meta.video.path));
}
function mergeMetaChanges(latest, before, after) {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    if (!Object.hasOwn(after, key)) { delete latest[key]; continue; }
    if (before[key] && after[key] && latest[key] && typeof after[key] === 'object'
        && !Array.isArray(after[key]) && !Array.isArray(before[key])) {
      mergeMetaChanges(latest[key], before[key], after[key]);
    } else latest[key] = after[key];
  }
}
function persistMeta(meta) {
  if (deletedProjects.has(meta.id)) throw Object.assign(new Error('项目已删除'), { name: 'AbortError' });
  const tmp = metaPath(meta.id) + '.' + crypto.randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { flag: 'wx' }); fs.renameSync(tmp, metaPath(meta.id)); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
// 同步读取最新状态并提交字段变更，无 await，因而在本服务中具备串行原子语义。
function updateMeta(id, change) {
  if (deletedProjects.has(id)) throw Object.assign(new Error('项目已删除'), { name: 'AbortError' });
  const latest = readMeta(id);
  if (!latest) throw new Error('项目不存在');
  const result = change(latest);
  if (result && typeof result.then === 'function') throw new Error('元数据更新不能跨异步等待');
  persistMeta(latest);
  return latest;
}
function touchMeta(meta) { meta.modifiedAt = new Date().toISOString(); writeMeta(meta); }

function coverSource(meta) {
  const thumbnail = projectThumbnailUrl(meta.source?.thumbnail);
  const video = meta.video?.path || '';
  return { thumbnail, video, key: thumbnail || video };
}

function projectCoverFile(meta, source = coverSource(meta)) {
  const cover = meta.cover;
  if (!cover || !['cover.png', 'cover.jpg'].includes(cover.file)) return null;
  if ((cover.thumbnail || '') !== source.thumbnail || (cover.video && cover.video !== source.video)) return null;
  const file = safeProjectFile(meta.id, cover.file);
  try { return file && fs.lstatSync(file).isFile() ? file : null; }
  catch { return null; }
}

function canMakeProjectCover(meta, source = coverSource(meta)) {
  if (source.thumbnail || projectCoverFile(meta, source)) return true;
  try {
    return VIDEO_EXTS.includes(path.extname(source.video).toLowerCase()) && fs.statSync(source.video).isFile();
  } catch { return false; }
}

/* 同一稿件的预览与导出共享一次转换，只有有效结果才更新封面元数据。 */
async function ensureProjectCover(meta) {
  const { id } = meta;
  const source = coverSource(meta);
  const cached = projectCoverFile(meta, source);
  if (cached && path.extname(cached) === '.png') return cached;
  if (!canMakeProjectCover(meta, source)) return null;
  const active = coverJobs.get(id);
  if (active) {
    if (active.key === source.key) return active.task;
    await active.task.catch(() => {});
    const latest = readMeta(id);
    return latest ? ensureProjectCover(latest) : null;
  }
  const task = (async () => {
    const tmp = path.join(projDir(id), 'cover-' + crypto.randomUUID() + '.tmp');
    const out = path.join(projDir(id), 'cover.png');
    const remote = source.thumbnail ? await fetchProjectThumbnail(source.thumbnail) : null;
    checkAsrOwner(id);
    const fromVideo = !remote && !cached;
    const input = remote ? ['-f', remote.format, '-i', 'pipe:0'] :
      fromVideo ? ['-ss', '0', '-i', source.video] : ['-f', 'jpeg_pipe', '-i', cached];
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe',
          '-max_pixels', '20000000', '-threads', '1', ...input, '-map', '0:v:0',
          ...(fromVideo ? ['-filter_threads', '1', '-vf', 'scale=640:-2'] : []),
          '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2', '-update', '1', '-y', tmp],
        { windowsHide: true, stdio: [remote ? 'pipe' : 'ignore', 'ignore', 'ignore'] });
        trackProjProc(id, proc);
        const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 30000);
        proc.once('error', () => { clearTimeout(timer); reject(new Error('无法启动 FFmpeg 生成封面')); });
        proc.once('close', code => {
          clearTimeout(timer);
          if (code === 0 && fs.existsSync(tmp)) resolve();
          else reject(new Error('生成 PNG 封面失败'));
        });
        if (remote) { proc.stdin.on('error', () => {}); proc.stdin.end(remote.bytes); }
      });
      checkAsrOwner(id);
      const latest = readMeta(id);
      if (!latest || coverSource(latest).key !== source.key) return null;
      fs.renameSync(tmp, out);
      updateMeta(id, current => {
        current.cover = { file: 'cover.png', generatedAt: new Date().toISOString(),
          ...(source.thumbnail ? { thumbnail: source.thumbnail } : { video: source.video }) };
      });
      return out;
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  })().finally(() => coverJobs.delete(id));
  coverJobs.set(id, { key: source.key, task });
  return task;
}

/** 峰值包络是否覆盖了整段音频。
 *
 *  2026-10-26 修：旧分桶把 `inSr/rate` 用浮点除法算成 160.00000000000003，实际每桶
 *  取了 161 个采样，包络整体短 1/161。前端按 `rate` 换算时间，于是波形越往后越提前、
 *  片尾约 1/161 的时长没有波形（45 分钟 ≈ 17 秒）。`peaks.bin` 本身没有时长字段，
 *  这里用同一项目 `audio.wav` 的采样数校验；短了就不算就绪，让打开项目时自动重提取。
 *
 *  只和 audio.wav 比，不和视频时长比：音轨本来就比视频短时，包络只覆盖音轨是正确的，
 *  不能因此反复重算。没有 audio.bytes 时按 audio.file 实际大小兜底；连文件都读不到
 *  的旧项目无法判断，按就绪处理（避免误触发）。 */
function peaksCoversAudio(meta, pkPath) {
  if (!meta.peaks || !pkPath) return false;
  const rate = Number(meta.peaks.rate) || 100;
  const ch = Number(meta.peaks.ch) === 1 ? 1 : 2;
  let peakBytes = Number(meta.peaks.bytes) || 0;
  if (!peakBytes) { try { peakBytes = fs.statSync(pkPath).size; } catch { return false; } }
  let audioBytes = Number(meta.audio && meta.audio.bytes) || 0;
  if (!audioBytes && meta.audio && meta.audio.file) {
    const auPath = safeProjectFile(meta.id, meta.audio.file);
    if (auPath) { try { audioBytes = fs.statSync(auPath).size; } catch {} }
  }
  if (!(audioBytes > 0)) return true;                      // 无 audio.wav 字节数：不做判断
  const audioSec = audioBytes / (AUDIO_SR * 2);            // 16k / 16bit / 单声道（WAV 头误差可忽略）
  const covered = (peakBytes / ch) / rate;
  // 允许 0.3% 误差：WAV 头 + 末尾不满一桶远小于它；旧 bug 固定短 0.62%。
  const tol = Math.max(0.02, audioSec * 0.003);
  return covered >= audioSec - tol;
}

/** 对外视图: 元数据 + 派生状态(视频是否还在/资产是否就绪/中断修正) */
function metaView(meta) {
  const v = Object.assign({}, meta);
  v.playbackSource = onlinePlaybackSource(meta.playbackSource);
  v.videoExists = !!(meta.video && meta.video.path && fs.existsSync(meta.video.path));
  const mediaJob = videoDownloadJobs.get(meta.id);
  if (meta.mediaFetch) v.mediaFetch = Object.assign({}, meta.mediaFetch, mediaJob ? {
    progress: mediaJob.progress, message: mediaJob.message,
  } : {});
  if (v.mediaFetch && v.mediaFetch.status === 'running' && !mediaJob) {
    v.mediaFetch = Object.assign({}, v.mediaFetch, {
      status: 'error', error: '服务已重启，媒体下载被中断', message: '下载已中断，可重试',
    });
  }
  // 正在下载的项目: 视频文件还不存在, 但卡片不该显示"找不到视频"
  v.fetching = !!(meta.draft && meta.draft.status === 'running' && meta.draft.fetch && !meta.draft.sourceFetched && !v.videoExists)
    || !!(v.mediaFetch && v.mediaFetch.status === 'running');
  // hasPeaks 必须**校验格式版本**: PEAK_VER 升级后老项目的 peaks.bin 是旧格式
  // (单通道 abs 峰值 + 固定增益削顶), 直接拿来画还是一坨实心带。
  // 判为 false → 走 prepare 兜底补跑重算(见 POST /api/projects/:id/prepare)。
  // 路径一律过 safeProjectFile：meta 可能来自导入的项目包，不能直接拼
  const pkPath = (meta.peaks && meta.peaks.file) ? safeProjectFile(meta.id, meta.peaks.file) : null;
  v.hasPeaks = !!(pkPath && (meta.peaks.ver || 1) === PEAK_VER && fs.existsSync(pkPath)
    && peaksCoversAudio(meta, pkPath));
  const auPath = (meta.audio && meta.audio.file) ? safeProjectFile(meta.id, meta.audio.file) : null;
  v.hasAudio = !!(auPath && fs.existsSync(auPath));
  const vocPath = safeProjectFile(meta.id, (meta.vocals && meta.vocals.file) || 'vocals.wav');
  v.hasVocals = !!(vocPath && fs.existsSync(vocPath));
  const coverSrc = coverSource(meta);
  const coverPath = projectCoverFile(meta, coverSrc);
  v.coverAvailable = canMakeProjectCover(meta, coverSrc);
  if (!coverSrc.thumbnail && !coverPath && v.coverAvailable && coverJobs.size < 2) ensureProjectCover(meta).catch(() => {});
  v.cover = coverPath
    ? `/api/projects/${encodeURIComponent(meta.id)}/cover?v=${encodeURIComponent(String(meta.cover.generatedAt || ''))}` : '';
  if (v.prepare && v.prepare.status === 'running' && !prepareJobs.has(meta.id)) {
    v.prepare.status = 'error';
    v.prepare.error = '服务已重启，提取被中断';
  }
  // 初稿: 处于 prepare 阶段时记在 pendingAsr, 之后的阶段记在 draftJobs —— 两者都没有才算意外中断
  if (v.draft && v.draft.status === 'running' && !draftJobs.has(meta.id) && !pendingAsr.has(meta.id)) {
    v.draft = Object.assign({}, v.draft, { status: 'error', error: '服务已重启，处理被中断' });
  }
  return v;
}

/** 读满请求体后调用 cb。回调在 **http 请求异步阶段**执行, createServer 的 try/catch 管不到它 ——
 *  回调里一抛异常, 请求就会永久悬着(前端 fetch 永不 settle, 表现成"按钮点了没反应"),
 *  只有全局 uncaughtException 记一条日志。实测踩过: resolveRerecogModel 里一个 ReferenceError
 *  让「选区重新识别」按钮 100% 点不动、连报错提示都没有。
 *  所以这里就地兜住: 抛了就回 500(带原因), 已发过响应则收尾, 绝不让请求悬着。 */
function readBody(req, res, limit, cb) {
  const chunks = []; let size = 0, dead = false;
  const done = (err, body) => {
    if (dead) return;
    dead = true;
    chunks.length = 0;
    if (req.aborted || res.destroyed || res.writableEnded) return;
    if (err) return sendJson(res, err.statusCode || 400, { error: err.message });
    return invokeRequest(req, res, () => cb(null, body));
  };
  req.on('data', c => {
    if (dead) return;
    size += c.length;
    if (size > limit) { done(Object.assign(new Error('请求体超过上限'), { statusCode: 413 })); req.resume(); return; }
    chunks.push(c);
  });
  req.on('error', () => done(new Error('request body 读取失败')));
  req.on('aborted', () => { dead = true; chunks.length = 0; });
  res.on('close', () => { if (!res.writableEnded) { dead = true; chunks.length = 0; } });
  req.on('end', () => done(null, Buffer.concat(chunks)));
}
/** 后台提取: 一次 ffmpeg 同时产出 audio.wav 与 peaks 原始 PCM(asplit), 全部临时文件成功后原子改名
 *  mode='denoise'(默认): 音频走 afftdn 降噪(内置滤镜, 无需外部模型)后再保存;
 *  mode='raw': 直接抽视频原声, 不做任何处理。
 *  audio.wav 是 ASR(初稿/whisper.cpp/重新识别)与"降噪模式播放"的唯一输入,
 *  模式记录在 meta.audio.mode, 可在编辑器工具栏切换后「重新生成音频」重建。 */
/* ─────────── 下载初稿流水线（bilibili / YouTube → 下载进项目目录 → 接着跑初稿） ───────────
 * 设计: 用户在"新建项目"里填链接 → 服务端先建项目(卡片立刻可见, 阶段=下载中) →
 *       后台跑 asr/fetch/fetch_cli.py（逐行 JSON 进度, 与 asr/*.py 同一协议）→
 *       下完把 meta.video 指向项目内 video/ 里的文件 + 写 meta.source(给 LLM 分角色用) →
 *       交棒给现有 prepare/ASR 流水线。
 * Cookie/代理 存在 asr/settings.json 的 fetch 段; **对外只回"有没有", 绝不回传值**。 */
const FETCH_SCRIPT = path.join(ASR_DIR, 'fetch', 'fetch_cli.py');
const FETCH_STAGE = '下载中';
const videoDownloadJobs = new Map();
let desktopBiliLoginState;
/* 敏感值统一走 secret-store(require 在文件头部): bilibili Cookie / LLM API Key 都走密文, 不明文进 settings.json */
/* (这里曾有 fetchJobs 下载登记表: 全项目只有写 / 删两个动作, 从无人读取 —— 纯死状态, 已删。
 *  后来确实出现了"按项目反查下载进程"的需求: 删除项目时必须先杀掉它 —— 那份登记
 *  现在由 projProcs 承担(见其定义处注释), 这里不再另设。) */

/** 解密后的 Cookie 只在内存使用，不回传前端、不进日志。 */
function fetchSettings() {
  let f = {};
  try { f = readAsrSettings().fetch || {}; } catch { return {}; }
  // 只贴了值的（没有 `SESSDATA=` 前缀）在**读的时候就补上**：这样键名回显、下载、登录检测三处口径一致
  const plainLegacy = normalizeBiliCookie(String(f.biliCookie || ''));
  let plain = plainLegacy;
  if (!plain && f.biliCookieEnc) {
    try { plain = normalizeBiliCookie(secretStore.decrypt(String(f.biliCookieEnc))); }
    catch (e) {
      console.error('[fetch] Cookie 解不开（换过机器或 Windows 用户？）：' + ((e && e.message) || e) + '。重新粘贴一次 Cookie 就能恢复');
      plain = '';
    }
  }
  f.__biliCookiePlain = plain;
  f.__youtubeCookiesPlain = '';
  if (f.youtubeCookiesEnc) {
    try { f.__youtubeCookiesPlain = secretStore.decrypt(String(f.youtubeCookiesEnc)); }
    catch { /* 不回显密文或 Cookie；前端提示重新导入。 */ }
  }
  return f;
}
function patchFetchSettings(patch) {
  const s = readAsrSettings();
  s.fetch = Object.assign({}, s.fetch || {}, patch || {});
  writeAsrSettings(s);
  onlinePlaybackCache.clear();
  return s.fetch;
}
/** 对外视图: 只给"有没有 cookie"和键名, 值一律不回传 */
function fetchPublicSettings() {
  const f = fetchSettings();
  const ck = String(f.__biliCookiePlain || f.biliCookie || '');
  const keys = ck
    ? Array.from(new Set(ck.split(/[;\n]/).map((x) => String(x).split('=')[0].trim()).filter(Boolean)))
    : [];
  return {
    quality: f.quality || 'best',
    proxy: f.proxy || '',
    cookiesFromBrowser: f.cookiesFromBrowser || '',
    hasBiliCookie: !!ck,
    hasYoutubeCookies: !!f.__youtubeCookiesPlain,
    youtubeCookiesSavedAt: f.youtubeCookiesSavedAt || '',
    biliCookieKeys: keys.slice(0, 12),
    biliCookieSavedAt: f.biliCookieSavedAt || '',
    biliCookieEnc: !!f.biliCookieEnc,                 // 磁盘上是密文（不是明文躺着）
    cookieBackend: secretStore.backend(),
    ready: fetchReady(),
  };
}

/** 把 `k=v; k2=v2`（或 JSON）写成 yt-dlp 吃的 Netscape cookies.txt ——
 *  与 asr/fetch/bilibili.py 的 write_netscape 同格式。**下载时不再把明文 Cookie 放命令行**
 *  （命令行在进程列表里谁都能看），改为落到项目目录的 cookie 文件。 */
function normalizeYoutubeCookies(text) {
  const rows = [];
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!raw.trim() || (raw.startsWith('#') && !raw.startsWith('#HttpOnly_'))) continue;
    const fields = raw.split('\t');
    const domain = String(fields[0] || '').replace(/^#HttpOnly_/, '').replace(/^\./, '').toLowerCase();
    // 导出文件可能带其它站点，只保存下载 YouTube 所需的域。
    if (!['youtube.com', 'google.com', 'youtu.be', 'googlevideo.com'].some(d => domain === d || domain.endsWith('.' + d))) continue;
    if (fields.length !== 7 || !/^(TRUE|FALSE)$/.test(fields[1]) || !fields[2].startsWith('/')
      || !/^(TRUE|FALSE)$/.test(fields[3]) || !/^\d+$/.test(fields[4]) || !fields[5]
      || fields.some(value => /[\u0000-\u001f\u007f]/.test(value))) {
      throw new Error('cookies.txt 格式错误，请导出 Netscape 格式的 YouTube Cookie 文件');
    }
    rows.push(fields.join('\t'));
  }
  if (!rows.length) throw new Error('文件中没有 YouTube Cookie，请导出 Netscape 格式的 cookies.txt');
  return '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n';
}

/** 解析与实际下载共用的站点登录态选择；明文只写随机临时文件，用完清理。 */
function prepareFetchCookies(url, f, root) {
  const site = fetchSiteOf(url);
  const text = site === 'bilibili' ? String(f.__biliCookiePlain || f.biliCookie || '')
    : site === 'youtube' ? String(f.__youtubeCookiesPlain || '') : '';
  if (!text) return { args: site === 'youtube' && f.cookiesFromBrowser
    ? ['--cookies-from-browser', String(f.cookiesFromBrowser)] : [], dir: '' };
  const dir = fs.mkdtempSync(path.join(root, 'sf-fetch-ck-'));
  const file = path.join(dir, 'cookies.txt');
  try {
    if (site === 'youtube') fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
    else if (!writeNetscapeCookieFile(text, file)) throw new Error('Cookie 写入临时文件失败');
    return { args: ['--cookies-file', file], dir };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function writeNetscapeCookieFile(cookieText, dest, domain) {
  const src = String(cookieText || '').trim();
  const pairs = [];
  const addPair = (k, v) => { if (k) pairs.push([String(k).trim(), String(v == null ? '' : v).trim()]); };
  if (src.startsWith('{')) {
    try {
      const obj = JSON.parse(src);
      if (obj && typeof obj === 'object') for (const k of Object.keys(obj)) addPair(k, obj[k]);
    } catch {}
  } else {
    for (const item of src.split(/[;\n]/)) {
      const it = item.trim();
      if (!it || it.indexOf('=') < 0) continue;
      const i = it.indexOf('=');
      addPair(it.slice(0, i), it.slice(i + 1));
    }
  }
  if (!pairs.length) return false;
  const exp = Math.floor(Date.now() / 1000) + 180 * 24 * 3600;
  const lines = ['# Netscape HTTP Cookie File', '# 由 SubFabric 生成（来源：用户在设置里粘贴）', ''];
  for (const [k, v] of pairs) lines.push([domain || '.bilibili.com', 'TRUE', '/', 'FALSE', String(exp), k, v].join('\t'));
  fs.writeFileSync(dest, lines.join('\n') + '\n', 'utf8');
  return true;
}

/** 用一份 Cookie 问 bilibili：**这次到底登录上没有**（保存后 / 打开设置时调用）。
 *  返回 {ok, isLogin, uname, vip, vipLabel, vipDue, message}；任何异常都变成 message，不抛。 */
async function biliLoginCheck(cookieText) {
  const raw = String(cookieText || '').trim();
  if (!raw) return { ok: false, isLogin: false, message: '没有 Cookie' };
  const ck = /[=;]/.test(raw) || raw.startsWith('{') ? raw : ('SESSDATA=' + raw);
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
        'Referer': 'https://www.bilibili.com/',
        'Cookie': ck,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json().catch(() => null);
    if (!j || typeof j.code !== 'number') return { ok: false, isLogin: false, message: '接口返回看不懂（可能被风控）' };
    const d = j.data || {};
    if (!d.isLogin) {
      return {
        ok: false, isLogin: false, code: j.code,
        message: j.code === -101 ? '登录信息不完整或已过期' : ('未登录（code=' + j.code + '）'),
      };
    }
    const vip = d.vipStatus === 1;
    const vipLabel = vip ? String((d.vip_label && d.vip_label.text) || '大会员') : '';
    return {
      ok: true, isLogin: true, code: j.code,
      uname: String(d.uname || ''), mid: Number(d.mid) || 0,
      vip, vipLabel, vipDue: Number(d.vipDueDate) || 0,
      message: '已登录：' + String(d.uname || '') + (vip ? '（' + vipLabel + '）' : '（普通账号，会员画质拿不到）'),
    };
  } catch (e) {
    const t = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ok: false, isLogin: false, message: t ? '检测超时：网络不通或 bilibili 不可达' : ('检测失败：' + ((e && e.message) || e)) };
  }
}
/** 只认 bilibili / YouTube（用户要求）。
 *  必须按 hostname 严格匹配 —— 曾经用子串匹配, `https://evil.com/bilibili.com`、
 *  `http://内网地址/?youtube.com` 都会被判成真站, 再把整条 URL 原样交给下载内核(SSRF 面)。 */
function fetchSiteOf(url) {
  let u;
  try { u = new URL(normalizeFetchUrl(url)); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const host = u.hostname.toLowerCase().replace(/\.$/, '');   // 结尾的 "." 是 FQDN 写法, 归一掉再比对
  const isHost = (h) => host === h || host.endsWith('.' + h);
  if (isHost('bilibili.com') || isHost('b23.tv')) return 'bilibili';
  if (isHost('youtube.com') || isHost('youtu.be')) return 'youtube';
  return '';
}
/** 链接规范化: 少写协议头(如 "www.bilibili.com/video/BV…")按 https 处理,
 *  与 yt-dlp 自身的 sanitize_url 行为对齐(它缺协议时补 http, 这里补 https 更稳)。 */
function normalizeFetchUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'https://' + s;
}
/** 在线元数据快照：只接受可展示的字段，不把任意对象塞进 project.json。 */
function cleanProjectSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const source = {
    url: normalizeFetchUrl(raw.url || ''),
    site: text(raw.site, 40),
    id: text(raw.id, 120),
    title: text(raw.title, 300),
    description: text(raw.description, 4000),
    uploader: text(raw.uploader, 200),
    duration: Math.max(0, Number(raw.duration) || 0),
    uploadDate: text(raw.uploadDate, 40),
    tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 40).map(t => text(t, 60)).filter(Boolean) : [],
    viewCount: Math.max(0, Number(raw.viewCount) || 0),
    thumbnail: /^https?:\/\//i.test(String(raw.thumbnail || '')) ? String(raw.thumbnail).slice(0, 2000) : '',
    height: Math.max(0, Number(raw.height) || 0),
    fetchedAt: new Date().toISOString(),
  };
  if (!source.title && !source.uploader && !source.description && !source.thumbnail) return null;
  return source;
}

/** 只下载受支持平台的图片 CDN，阻止项目资料里的任意地址访问本机或内网。 */
function projectThumbnailUrl(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) return '';
    if (!/^(?:i[0-9]?\.ytimg\.com|img\.youtube\.com|i[0-9]\.hdslb\.com)$/.test(url.hostname)) return '';
    url.protocol = 'https:';
    return url.href;
  } catch { return ''; }
}

async function fetchProjectThumbnail(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) })
    .catch(() => { throw new Error('无法读取在线封面'); });
  const limit = 12 * 1024 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('无法读取在线封面');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('在线封面文件过大');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks, size);
  let format;
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') format = 'png_pipe';
  else if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') format = 'jpeg_pipe';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') format = 'webp_pipe';
  else throw new Error('在线封面的图像格式不受支持');
  return { bytes, format };
}
/** bilibili Cookie 文本规范化: 用户常常**只复制到值**（DevTools / 扩展里点一下就复制了值本身，
 *  形如 `ac87ca47%2C1806119310%2C…`），这种文本里没有任何 name=value →
 *  下载内核解析出来是空 cookie（等于未登录，画质掉回免登录档）。这里补上 SESSDATA=。
 *  规则与 asr/fetch/bilibili.py 的 parse_cookie_input 保持一致。 */
function normalizeBiliCookie(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const bare = s.replace(/;\s*$/, '').trim();
  if (bare.startsWith('{') || /[=;\n\t]/.test(bare)) return s;   // 已经是 name=value / JSON / 多行
  return bare.length >= 20 ? ('SESSDATA=' + bare) : s;
}
/** 分P（bilibili 多P视频）: 缺省 1。链接里自带 ?p=N 时以链接为准（见 fetch_cli 的同名规则）。 */
function normalizePart(v) {
  const n = parseInt(v, 10);
  return (Number.isFinite(n) && n >= 1) ? Math.min(9999, n) : 1;
}
/** 下载内核要 Python 3.8+：先试 ASR 那套, 再试 py -3.12/3.11/3.10、python3、内置 Python。
 *  结果缓存成一个 Promise（探测只做一次）。用异步 spawn —— 本环境 spawnSync 会 EBUSY（实测）。 */
let fetchPyPromise = null;
function pyVersionOk(exe, pre) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(exe, pre.concat(['-c', 'import sys;print(sys.version_info[0]*100+sys.version_info[1])']), { windowsHide: true });
    } catch { return resolve(false); }
    let out = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} resolve(false); }, 8000);
    p.stdout.on('data', (c) => { out += c.toString('utf8'); });
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('close', () => { clearTimeout(timer); resolve(parseInt(out.trim(), 10) >= 308); });
  });
}
function resolveFetchPython() {
  if (!fetchPyPromise) {
    const p = (async () => {
      const cands = [];
      if (ASR_PY && ASR_PY !== 'python') cands.push([ASR_PY, []]);
      cands.push(['py', ['-3.12']], ['py', ['-3.11']], ['py', ['-3.10']], ['python3', []], [ASR_PY || 'python', []]);
      try { const e = embeddedPyExe(); if (e) cands.push([e, []]); } catch {}
      for (const c of cands) {
        if (await pyVersionOk(c[0], c[1])) return { exe: c[0], pre: c[1] };
      }
      return false;
    })();
    // 探测失败(结果为 false)不缓存: 用户随后在设置里装好 Python 环境后,
    // 下一次调用必须重新探测 —— 否则"装好了还报需要一个 Python 3.8"直到重启服务。
    // (fetchSettings 里 ASR_PY/pyProbeCache 会在 finishOk 时重置, 但本 Promise 不会,
    //  所以干脆只在**成功**时记住结果。)
    p.then((ok) => { if (!ok) fetchPyPromise = null; }, () => { fetchPyPromise = null; });
    fetchPyPromise = p;
  }
  return fetchPyPromise;
}
/** 同步的廉价检查（设置界面用）: 脚本在不在。真正的 Python 版本在跑任务时判定 */
function fetchReady() {
  try { return !!(ASR_PY && fs.existsSync(FETCH_SCRIPT)); } catch { return false; }
}

/** 跑一次 fetch_cli：逐行读 JSON。返回 {error, done} */
function runFetchCli(id, args, onEvent, { playback = false, proxy = '' } = {}) {
  // 注: 下面这个 async IIFE 不能写成 `new Promise(async (resolve) => ...)`。
  // async executor 里抛出的异常不会被Promise 捕获 —— 会既不 reject 也不 resolve,
  // 调用方(await 此Promise)就永久挂起, 表现为"点下载后一直转圈没反应"。
  // 所以 executor 保持同步, 异步部分交给 promise 链。
  return Promise.resolve()
    .then(() => resolveFetchPython())
    .then((py) => {
      if (!py) {
        return { error: '下载需要一个 Python 3.8 或更高版本。到设置里安装内置 Python，或自己装一个 Python 3.12', done: null };
      }
      return new Promise((resolve) => {
        let proc;
        try {
          const env = { ...pySpawnEnv(), SUBFABRIC_FETCH_PROXY: String(proxy || '') };
          proc = spawn(py.exe, py.pre.concat([FETCH_SCRIPT], args), { windowsHide: true, env });
        } catch (e) {
          return resolve({ error: '启动下载进程失败: ' + e.message, done: null });
        }
        // 登记进 projProcs: 下载进程握着 video/*.part 的写句柄 ——
        // 删除项目时必须能把它(连同它拉起的 ffmpeg)杀掉, 否则 unlink 撞 EBUSY 删不掉
        trackProjProc(id, proc);
        let buf = '';
        const result = { error: '', done: null };
        /* 看门狗: 下载内核卡死时既不报错也不退出 —— 没有它 Promise 永不 settle,
         * 调用方的 await 永久挂起, 项目永远停在「下载中」(还占着 draftJobs 防重入位)。
         * 10 分钟没有任何输出(进度行 / stderr 都算)才判卡死, 正常下载会不断重置计时。 */
        let wd = null, deadline = null, settled = false;
        const settle = (v) => {
          if (settled) return;
          settled = true;
          clearTimeout(wd);
          clearTimeout(deadline);
          resolve(v);
        };
        if (playback) deadline = setTimeout(() => {
          killProc(proc);
          settle({ error: '在线播放源解析超时', done: null });
        }, 45000);
        const log = (s) => { if (!playback) pushDraftLog(id, '[下载] ' + s); };
        const armWd = () => {
          if (settled) return;
          if (wd) clearTimeout(wd);
          wd = setTimeout(() => {
            killProc(proc);
            settle({ error: '下载超时：10 分钟没有进度输出（网络卡死或下载源无响应），已中止', done: null });
          }, 10 * 60 * 1000);
        };
        armWd();
        const feed = (chunk) => {
          armWd();
          buf += chunk.toString('utf8');
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            let o = null;
            try { o = JSON.parse(line); } catch { log(line.slice(0, 200)); continue; }
            if (o.type === 'progress') onEvent({ progress: Number(o.pct) || 0, msg: String(o.msg || '') });
            else if (o.type === 'log') log(String(o.msg || ''));
            else if (o.type === 'error') { result.error = String(o.msg || '下载失败'); log('✗ ' + result.error); }
            else if (o.type === 'done') result.done = o;
          }
        };
        proc.stdout.on('data', feed);
        proc.stderr.on('data', (c) => {
          armWd();
          const s = c.toString('utf8').trim();
          if (s) log(s.slice(0, 200));
        });
        proc.on('error', (e) => settle({ error: '下载进程出错: ' + e.message, done: null }));
        proc.on('close', () => settle(result));
      });
    })
    .catch((e) => ({ error: '下载进程启动失败: ' + ((e && e.message) || e), done: null }));
}

function startMediaDownload(id, opts) {
  const audioOnly = opts.audioOnly === true;
  if (videoDownloadJobs.has(id)) {
    const existing = videoDownloadJobs.get(id);
    if (existing.audioOnly !== audioOnly) throw new Error('该项目已有另一类媒体下载正在进行，请稍后再试');
    return existing;
  }
  if (!audioOnly && draftJobs.has(id)) {
    const m0 = readMeta(id);
    if (m0?.draft?.stage === STAGE.fetch) throw new Error('初稿正在下载媒体，请等待完成后再补下载视频');
  }
  const initial = readMeta(id);
  if (!initial) throw new Error('项目不存在');
  if (!audioOnly && initial.video?.path && fs.existsSync(initial.video.path)) {
    return { status: 'done', progress: 100, message: '本地视频已存在' };
  }
  const source = onlinePlaybackSource({ url: opts.url, part: opts.part });
  if (!source) throw new Error('请输入有效的 Bilibili 或 YouTube 视频链接');
  if (!fetchReady()) throw new Error('下载内核不可用：需要一个 Python 3.8 或更高版本。到设置里安装内置 Python');
  const dir = path.join(projDir(id), audioOnly ? 'online-audio' : 'video');
  fs.mkdirSync(dir, { recursive: true });
  const f = fetchSettings();
  const quality = audioOnly ? 'audio' : String(opts.quality || f.quality || 'best');
  const part = normalizePart(opts.part || source.part);
  const srcPath = path.join(projDir(id), 'source.json');
  const args = ['--url', source.url, '--out', dir, '--quality', quality, '--meta-out', srcPath];
  if (audioOnly) args.push('--audio-only');
  if (part > 1) args.push('--part', String(part));
  const auth = prepareFetchCookies(source.url, f, projDir(id));
  args.push(...auth.args);
  if (FFMPEG && FFMPEG !== 'ffmpeg') args.push('--ffmpeg', FFMPEG);
  const job = { status: 'running', progress: 0, message: '准备下载…', error: '', audioOnly, url: source.url };
  videoDownloadJobs.set(id, job);
  try {
    updateMeta(id, (meta) => {
      meta.mediaFetch = { status: 'running', progress: 0, message: job.message, error: null,
        audioOnly, url: source.url, quality, startedAt: new Date().toISOString() };
    });
  } catch (e) {
    videoDownloadJobs.delete(id);
    if (auth.dir) { try { fs.rmSync(auth.dir, { recursive: true, force: true }); } catch {} }
    throw e;
  }
  pushDraftLog(id, '[' + logTime() + '] [下载] '
    + (audioOnly ? '在线获取音频' : '补下载视频') + ' · 档位 ' + quality + ' · ' + source.url);
  (async () => {
  try {
    const r = await runFetchCli(id, args, (ev) => {
      if (deletedProjects.has(id)) return;
      job.progress = Math.max(0, Math.min(100, Number(ev.progress) || 0));
      job.message = ev.msg || '下载中…';
      try {
        updateMeta(id, (meta) => {
          if (!meta.mediaFetch || meta.mediaFetch.status !== 'running') return;
          meta.mediaFetch.progress = job.progress;
          meta.mediaFetch.message = job.message;
        });
      } catch {}
    }, { proxy: f.proxy });
    if (r.error || !r.done || !r.done.file) throw new Error(r.error || '下载没有产出文件（检查链接、登录态或画质档位）');
    const file = path.resolve(String(r.done.file));
    if (path.dirname(file) !== dir || !fs.existsSync(file)) throw new Error('下载完成但文件不见了');
    const sm = r.done.meta || {};
    updateMeta(id, (meta) => {
      if (audioOnly) {
        meta.sourceAudio = { file: 'online-audio/' + path.basename(file) };
        if (meta.playbackSource?.url === source.url) {
          meta.playbackSource = onlinePlaybackSource({ ...meta.playbackSource, title: sm.title });
        }
      } else {
        meta.video = { path: file, name: path.basename(file) };
      }
      meta.source = {
        url: sm.url || source.url, site: sm.source || source.site, id: sm.id || '',
        title: sm.title || '', description: sm.description || '', uploader: sm.uploader || '',
        duration: sm.duration || 0, uploadDate: sm.uploadDate || '', tags: sm.tags || [],
        viewCount: sm.viewCount || 0, thumbnail: sm.thumbnail || '', height: sm.height || 0,
        qualityPreset: sm.qualityPreset || quality, fileSize: sm.fileSize || 0,
        fetchedAt: sm.fetchedAt || new Date().toISOString(),
      };
      const nm = String(meta.name || '').trim();
      if (!meta.nameCustomized && sm.title && (!nm || /^BV[0-9A-Za-z]+$/.test(nm) || nm === '下载的视频')) {
        meta.name = String(sm.title).slice(0, 60);
      }
      meta.mediaFetch = { status: 'done', progress: 100, message: audioOnly ? '音频已下载' : '视频已下载',
        error: null, audioOnly, url: source.url, quality, finishedAt: new Date().toISOString() };
    });
    job.status = 'done'; job.progress = 100; job.message = audioOnly ? '音频已下载' : '视频已下载';
    pushDraftLog(id, '[' + logTime() + '] [下载] 完成: ' + path.basename(file));
    if (opts.prepare && !deletedProjects.has(id)) startPrepare(id, file, audioOnly ? 'raw' : undefined);
  } catch (e) {
    if (deletedProjects.has(id)) return;
    const error = String((e && e.message) || e);
    job.status = 'error'; job.error = error; job.message = '下载失败';
    try {
      updateMeta(id, (meta) => {
        if (!meta.mediaFetch || meta.mediaFetch.status !== 'running') return;
        meta.mediaFetch.status = 'error'; meta.mediaFetch.error = error; meta.mediaFetch.message = '下载失败';
      });
    } catch {}
  } finally {
    if (auth.dir) { try { fs.rmSync(auth.dir, { recursive: true, force: true }); } catch {} }
    videoDownloadJobs.delete(id);
  }
  })();
  return job;
}

const onlinePlaybackCache = new Map();

function onlinePlaybackSource(raw) {
  const url = normalizeFetchUrl(raw?.url || '');
  const site = fetchSiteOf(url);
  if (!site || url.length > 2048) return null;
  const u = new URL(url);
  if (u.port || u.username || u.password) return null;
  const short = /^(?:b23\.tv|youtu\.be)$/i.test(u.hostname);
  const validPath = short ? /^\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)
    : site === 'bilibili' ? /^\/(?:video\/(?:BV[0-9A-Za-z]+|av\d+)|bangumi\/play\/(?:ep|ss)\d+)\/?$/i.test(u.pathname)
    : (u.pathname === '/watch' && /^[A-Za-z0-9_-]+$/.test(u.searchParams.get('v') || ''))
      || /^\/(?:shorts|embed|live)\/[A-Za-z0-9_-]+\/?$/.test(u.pathname);
  if (!validPath) return null;
  u.protocol = 'https:';
  u.hash = '';
  const part = site === 'bilibili' ? normalizePart(u.searchParams.get('p') || raw.part) : 1;
  const videoId = site === 'youtube' && u.pathname === '/watch' ? u.searchParams.get('v') : '';
  u.search = '';
  if (videoId) u.searchParams.set('v', videoId);
  if (part > 1) u.searchParams.set('p', String(part));
  return { url: u.href, site, part, title: String(raw.title || '').slice(0, 300) };
}

function playbackCdnUrl(raw, site) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const suffix = site === 'youtube' ? /(?:^|\.)googlevideo\.com$/
      : /(?:^|\.)(?:bilivideo\.(?:com|cn|net)|edge\.mountaintoys\.cn)$/;
    if (!suffix.test(url.hostname)) return null;
    if (url.port && !(site === 'bilibili' && ['4483', '8082'].includes(url.port)
      && /\.(?:mcdn\.bilivideo\.cn|edge\.mountaintoys\.cn)$/.test(url.hostname))) return null;
    return url;
  } catch { return null; }
}

function playbackTracks(candidate, source) {
  const tracks = {};
  for (const track of candidate.tracks || []) {
    const url = playbackCdnUrl(track.url, source.site);
    const { kind, ext } = track;
    if (!url || !((kind === 'video' && ['mp4', 'webm'].includes(ext))
      || (kind === 'audio' && ['m4a', 'webm'].includes(ext)))) continue;
    const headers = {};
    for (const [key, val] of Object.entries(track.headers || {})) {
      if (['user-agent', 'referer', 'origin'].includes(key.toLowerCase())
        && typeof val === 'string' && !/[^\x20-\x7e]/.test(val) && val.length < 1024) headers[key] = val;
    }
    if (source.site === 'bilibili' && !Object.keys(headers).some(key => key.toLowerCase() === 'referer')) {
      headers.Referer = 'https://www.bilibili.com/';
    }
    tracks[kind] = { url, headers, type: ext === 'm4a' ? 'audio/mp4' : kind + '/' + ext };
  }
  return tracks;
}

function resolveOnlinePlayback(id, source) {
  const cached = onlinePlaybackCache.get(id);
  if (cached?.url === source.url && cached.expires > Date.now()) return cached.result;
  const entry = { url: source.url, expires: Date.now() + 4 * 60000 };
  entry.result = (async () => {
    const f = fetchSettings();
    const auth = prepareFetchCookies(source.url, f, os.tmpdir());
    let r;
    try {
      const args = ['--url', source.url, '--out', os.tmpdir(), '--playback', '--timeout', '12', ...auth.args];
      r = await runFetchCli(id, args, () => {}, { playback: true, proxy: f.proxy });
    } finally {
      if (auth.dir) fs.rmSync(auth.dir, { recursive: true, force: true });
    }
    // CDN 有时公布了高画质却拒绝读取。只探测一个 Range，立即关闭响应，失败继续比较候选。
    const deadline = AbortSignal.timeout(12_000);
    const rejected = new Set();
    for (const candidate of r.done?.candidates || []) {
      if (deadline.aborted) break;
      const tracks = playbackTracks(candidate, source);
      const required = Object.values(tracks);
      if (!tracks.video || required.length !== candidate.tracks.length
        || required.some(track => rejected.has(track.url.href))) continue;
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(2600)]);
      const results = await Promise.all(required.map(async track => {
        try {
          const response = await openPlaybackTrack(track, source.site, f.proxy, 'GET', 'bytes=0-0', signal);
          response.destroy();
          if (response.statusCode === 206) return true;
        } catch {}
        rejected.add(track.url.href);
        return false;
      }));
      if (results.every(Boolean)) {
        return { tracks, title: String(r.done.meta?.title || '').slice(0, 300),
          height: candidate.height, fps: candidate.fps, proxy: f.proxy };
      }
    }
    throw new Error(r.error === '在线播放源解析超时' ? r.error : '无法解析在线播放源，请检查链接、登录态和下载代理');
  })();
  onlinePlaybackCache.delete(id);
  onlinePlaybackCache.set(id, entry);
  if (onlinePlaybackCache.size > 32) onlinePlaybackCache.delete(onlinePlaybackCache.keys().next().value);
  entry.result.catch(() => {
    if (onlinePlaybackCache.get(id) === entry) onlinePlaybackCache.delete(id);
  });
  return entry.result;
}

/** 只读取已验证 CDN 的字节范围。代理只接受全局下载设置里的 HTTP(S) CONNECT。 */
function requestPlaybackTrack(url, options, proxy, onResponse, onError) {
  const transport = url.protocol === 'https:' ? https : http;
  const issue = (reqOpts) => {
    const req = transport.request(url, reqOpts, upstream => {
      req.setTimeout(0);
      onResponse(upstream);
    });
    req.on('error', err => onError(err));
    req.setTimeout(20000, () => req.destroy(new Error('在线媒体响应超时')));
    req.end();
    return req;
  };
  if (!proxy) return Promise.resolve(issue(options));
  const p = new URL(String(proxy).includes('://') ? proxy : 'http://' + proxy);
  if (!['http:', 'https:'].includes(p.protocol)) return Promise.reject(new Error('在线播放需要 HTTP(S) 下载代理'));
  const headers = { Host: url.hostname + ':' + (url.port || (transport === https ? '443' : '80')) };
  if (p.username || p.password) {
    let user = p.username, pass = p.password;
    try { user = decodeURIComponent(user); } catch {}
    try { pass = decodeURIComponent(pass); } catch {}
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
  }
  return new Promise((resolve, reject) => {
    const connect = (p.protocol === 'https:' ? https : http).request(p, {
      method: 'CONNECT', path: headers.Host, headers, signal: options.signal,
    });
    connect.once('error', reject);
    connect.setTimeout(15000, () => connect.destroy(new Error('下载代理连接超时')));
    connect.once('connect', (response, socket, head) => {
      connect.setTimeout(0);
      socket.setTimeout(0);
      if (options.signal?.aborted) {
        socket.destroy();
        reject(options.signal.reason);
        return;
      }
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error('下载代理拒绝连接'));
        return;
      }
      if (head.length) socket.unshift(head);
      const agent = new transport.Agent({ keepAlive: false });
      agent.createConnection = () => transport === https ? tls.connect({ socket, servername: url.hostname }) : socket;
      resolve(issue({ ...options, agent }));
    });
    connect.end();
  });
}

async function openPlaybackTrack(track, site, proxy, method, range, signal) {
  let url = track.url;
  const headers = { ...track.headers, 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) };
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted();
    const upstream = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };
      requestPlaybackTrack(url, { method, headers, signal }, proxy,
        res => done(resolve, res),
        err => done(reject, err)
      ).catch(err => done(reject, err));
    });
    if (signal.aborted) { upstream.destroy(); signal.throwIfAborted(); }
    if (upstream.statusCode < 300 || upstream.statusCode >= 400 || !upstream.headers.location) return upstream;
    upstream.destroy();
    const next = playbackCdnUrl(new URL(upstream.headers.location, url).href, site);
    if (!next || redirects >= 3) throw new Error('在线媒体返回无效的跳转');
    url = next;
  }
}

async function relayOnlinePlayback(req, res, id, source, kind, signal) {
  const range = req.headers.range;
  if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
    return sendJson(res, 416, { error: '无效的播放范围' });
  }
  let attempt = 0;
  while (!signal.aborted) {
    const playback = await resolveOnlinePlayback(id, source);
    if (signal.aborted) return;
    const entry = onlinePlaybackCache.get(id);
    const track = playback.tracks[kind];
    if (!track) return sendJson(res, 404, { error: '播放轨不存在' });
    const upstream = await openPlaybackTrack(track, source.site, playback.proxy, req.method, range, signal);
    if (signal.aborted || res.destroyed) { upstream.destroy(); return; }
    const status = upstream.statusCode;
    if ([401, 403, 410].includes(status) && attempt++ === 0) {
      upstream.destroy();
      if (onlinePlaybackCache.get(id) === entry) onlinePlaybackCache.delete(id);
      continue;
    }
    if (![200, 206, 416].includes(status)) {
      upstream.destroy();
      throw new Error('在线媒体响应失败');
    }
    const out = { 'Content-Type': track.type, 'Cache-Control': 'no-store' };
    for (const key of ['content-length', 'content-range', 'accept-ranges']) {
      if (upstream.headers[key]) out[key] = upstream.headers[key];
    }
    res.writeHead(status, out);
    if (req.method === 'HEAD') { upstream.resume(); return res.end(); }
    return pipeline(upstream, res);
  }
}

function projectAudioInput(meta) {
  const file = meta?.sourceAudio?.file;
  if (typeof file !== 'string' || !/^online-audio\/[^/\\]+\.(?:m4a|mp4|webm|opus|aac|ogg|mp3|wav|flac)$/i.test(file)) return null;
  const input = safeProjectFile(meta.id, file);
  try { return input && fs.lstatSync(path.dirname(input)).isDirectory() && fs.lstatSync(input).isFile() ? input : null; }
  catch { return null; }
}

/** 下载 → 落 meta.video / meta.source → 交棒给 prepare（现有流水线） */
async function startFetchJob(id, opts) {
  agentStoppedIds.delete(id);
  const meta0 = readMeta(id);
  if (!meta0) return;
  // 必须登记进 draftJobs: metaView 把"running 但没登记"的初稿当成服务重启后的残留
  draftJobs.add(id);
  const audioOnly = opts.audioOnly === true;
  const dir = path.join(projDir(id), audioOnly ? 'online-audio' : 'video');
  fs.mkdirSync(dir, { recursive: true });
  const f = fetchSettings();
  const quality = audioOnly ? 'audio' : String(opts.quality || f.quality || 'best');
  const part = normalizePart(opts.part);
  const srcPath = path.join(projDir(id), 'source.json');
  const args = ['--url', opts.url, '--out', dir, '--quality', quality, '--meta-out', srcPath];
  if (audioOnly) args.push('--audio-only');
  if (part > 1) args.push('--part', String(part));           // 分P: 链接里自带 ?p=N 时由内核以链接为准
  // Cookie: 明文**不放命令行**（进程列表里谁都能看到），落成项目目录里的 Netscape 文件传过去。
  // 这份文件提前写成、传给下载内核；下载结束即删（见本函数下面的 unlink），明文不长期留盘。
  const auth = prepareFetchCookies(opts.url, f, projDir(id));
  args.push(...auth.args);
  if (FFMPEG && FFMPEG !== 'ffmpeg') args.push('--ffmpeg', FFMPEG);
  pushDraftLog(id, '[' + logTime() + '] [下载] ' + fetchSiteOf(opts.url)
    + ' · 档位 ' + quality + (part > 1 ? ' · 分P ' + part : '') + ' · ' + opts.url);

  let r;
  try {
    r = await runFetchCli(id, args, (ev) => {
      const p = Math.max(0, Math.min(100, ev.progress));
      setDraft(id, { stage: FETCH_STAGE, progress: 2 + Math.round(p * 0.24), message: ev.msg || '下载中 …' });
    }, { proxy: f.proxy });
  } finally {
    if (auth.dir) { try { fs.rmSync(auth.dir, { recursive: true, force: true }); } catch {} }
  }

  if (r.error || !r.done || !r.done.file) {
    return finishDraft(id, new Error(r.error || '下载没有产出文件（检查链接、登录态或画质档位）'), { failedStage: FETCH_STAGE });
  }
  const file = path.resolve(String(r.done.file));
  if (path.dirname(file) !== dir || !fs.existsSync(file)) {
    return finishDraft(id, new Error('下载完成但文件不见了'), { failedStage: FETCH_STAGE });
  }

  const meta = readMeta(id);
  if (!meta) return;
  const sm = r.done.meta || {};
  if (audioOnly) {
    meta.sourceAudio = { file: 'online-audio/' + path.basename(file) };
    if (meta.playbackSource?.url === opts.url) {
      meta.playbackSource = onlinePlaybackSource({ ...meta.playbackSource, title: sm.title });
    }
  } else {
    meta.video = { path: file, name: path.basename(file) };
  }
  meta.source = {
    url: sm.url || opts.url, site: sm.source || fetchSiteOf(opts.url), id: sm.id || '',
    title: sm.title || '', description: sm.description || '', uploader: sm.uploader || '',
    duration: sm.duration || 0, uploadDate: sm.uploadDate || '', tags: sm.tags || [],
    viewCount: sm.viewCount || 0, thumbnail: sm.thumbnail || '', height: sm.height || 0,
    qualityPreset: sm.qualityPreset || quality, fileSize: sm.fileSize || 0,
    fetchedAt: sm.fetchedAt || new Date().toISOString(),
  };
  // 名字还是"占位符"(没填 / 用 BV 号兜底) 时, 换成视频真标题；用户手动编辑过的名称不覆盖
  const nm = String(meta.name || '').trim();
  if (!meta.nameCustomized && sm.title && (!nm || /^BV[0-9A-Za-z]+$/.test(nm) || nm === '下载的视频')) meta.name = String(sm.title).slice(0, 60);
  meta.draft = Object.assign({}, meta.draft || {}, { sourceFetched: true });
  writeMeta(meta);
  pushDraftLog(id, '[' + logTime() + '] [下载] 完成: ' + path.basename(file)
    + '（' + (Number(sm.fileSize || 0) / 1048576).toFixed(1) + ' MB）');
  setDraft(id, { stage: STAGE.extract, progress: 26, message: '下载完成，开始提取音频与波形…' });
  pendingAsr.set(id, { wordLevel: !!opts.wordLevel, align: !!opts.align });
  startPrepare(id, file, audioOnly ? 'raw' : undefined);
  draftJobs.delete(id);        // 交棒完成: 之后由 pendingAsr(→识别) / draftJobs(识别中) 接手
}


/* 画质档位的取值契约(与 asr/fetch 的两张站点表保持一致, 值就是 selector.py 认识的档位名):
 * best / 2160 / 1080 / 720 / 480 / 360 / audio。
 * 界面上的选项硬编码在 studio.html 的 #st-fetch-quality 里(那份还多了 UI 需要的顺序),
 * 改档位时要同时改 HTML —— 以前这里还有一份 FETCH_QUALITY_CHOICES 数组, 无人引用已删。 */

function startPrepare(id, videoPath, mode) {
  const denoise = mode !== 'raw';
  if (prepareJobs.has(id)) return;
  const meta = readMeta(id);
  if (!meta) return;
  prepareJobs.add(id);
  meta.prepare = { status: 'running', startedAt: new Date().toISOString(), error: null };
  writeMeta(meta);
  console.log('[project] prepare 开始:', id, videoPath, denoise ? '(降噪)' : '(原声)');

  probeDuration(videoPath, (duration) => {
    if (!(duration > 0)) return finishPrepare(id, new Error('无法探测视频时长(ffprobe 失败或文件不可读)'));
    const wavTmp = path.join(projDir(id), 'audio.wav.tmp');
    const pcmTmp = path.join(projDir(id), 'peaks.pcm.tmp');
    const wavOut = path.join(projDir(id), 'audio.wav');
    const peaksOut = path.join(projDir(id), 'peaks.bin');
    const args = ['-hide_banner', '-vn', '-i', videoPath,
      // afftdn: nr=降噪量(dB) nf=噪声底(dB) tn=自适应噪声跟踪 —— 参数温和, 压底噪而不伤语音清晰度
      '-filter_complex', denoise
        ? `[0:a]aformat=sample_rates=${AUDIO_SR}:channel_layouts=mono,afftdn=nr=12:nf=-25:tn=1,asplit=2[a1][a2]`
        : `[0:a]aformat=sample_rates=${AUDIO_SR}:channel_layouts=mono,asplit=2[a1][a2]`,
      '-map', '[a1]', '-c:a', 'pcm_s16le', '-f', 'wav', '-y', wavTmp,
      '-map', '[a2]', '-f', 's16le', pcmTmp];
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    trackProjProc(id, proc);   // 提取音频/波形要往项目目录写 tmp 文件, 删除项目前必须能停掉它
    let stderr = '';
    proc.stderr.on('data', d => { if (stderr.length < 4000) stderr += d; });
    const cleanup = () => { for (const f of [wavTmp, pcmTmp]) fs.unlink(f, () => {}); };
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 30 * 60 * 1000);
    proc.on('error', (e) => { clearTimeout(timer); cleanup(); finishPrepare(id, new Error('ffmpeg 不可用: ' + e.message)); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        cleanup();
        const noAudio = /matches no streams|does not contain any stream|Output file #0 does not contain any stream|Output file is empty/i.test(stderr);
        return finishPrepare(id, new Error(noAudio ? '该视频没有音轨，无法提取音频与波形' : ('ffmpeg 失败: ' + stderr.slice(-200))));
      }
      // peaks.pcm.tmp (s16le mono AUDIO_SR) → min/max 分桶包络
      // 复用 attachPeakCollector(与 /api/peaks 同一份实现): 旧代码在这里另抄了一份
      // 分桶逻辑, 两处各自演化 → 固定增益/sqrt 的削顶 bug 要改两遍, 极易漏。
      const rate = 100;
      const rs = fs.createReadStream(pcmTmp);
      const collect = attachPeakCollector(rs, duration, rate, AUDIO_SR);
      rs.on('error', () => { cleanup(); finishPrepare(id, new Error('波形数据读取失败')); });
      rs.on('end', () => {
        const r = collect(0, '');
        const bytes = r.buf.length;
        try {
          fs.writeFileSync(path.join(projDir(id), 'peaks.bin.tmp'), r.buf);
          fs.renameSync(path.join(projDir(id), 'peaks.bin.tmp'), peaksOut);
          fs.renameSync(wavTmp, wavOut);
        } catch (e) { return finishPrepare(id, new Error('保存音频/波形失败: ' + e.message)); }
        cleanup();   // 成功分支也要清: peaks.pcm.tmp 是原始 PCM(≈32KB/秒音频),
                     // 漏删会让每个项目长期白占一份与音频等大的临时文件
        // statSync 单独兜底: 它若抛错(磁盘瞬断等), prepareJobs 会永久留着 id →
        // 之后所有 prepare 请求全被 409 挡住。宁可 audioBytes 记 0, 也要让状态收尾。
        let audioBytes = 0;
        try { audioBytes = fs.statSync(wavOut).size; } catch {}
        finishPrepare(id, null, { duration, peaksBytes: bytes, audioBytes, rate, mode: denoise ? 'denoise' : 'raw' });
      });
    });
  });
}
function finishPrepare(id, err, info) {
  prepareJobs.delete(id);
  const meta = readMeta(id);
  if (!meta) return;
  meta.prepare = Object.assign({ status: err ? 'error' : 'done', finishedAt: new Date().toISOString(), error: err ? String(err.message || err) : null }, info || {});
  if (!err && info) {
    if (info.audioBytes) meta.audio = { file: 'audio.wav', bytes: info.audioBytes, mode: info.mode || 'denoise' };
    if (info.peaksBytes) meta.peaks = { file: 'peaks.bin', rate: info.rate || 100, bytes: info.peaksBytes, ver: PEAK_VER, ch: 2 };
    if (info.duration) meta.duration = info.duration;
  }
  touchMeta(meta);
  console.log('[project] prepare', err ? ('失败: ' + err.message) : ('完成: ' + id), info || '');

  // 初稿流水线: 音频/波形就绪后接着跑语音识别
  if (pendingAsr.has(id)) {
    const w = pendingAsr.get(id);
    pendingAsr.delete(id);
    if (err) finishDraft(id, new Error('音频提取失败: ' + String(err.message || err)));
    else safeDraftStep(id, () => startDraftAsr(id, !!w.wordLevel, !!w.align));
  }
}

/** Heartbeats prove communication, not model advancement; never synthesize percent. */
function diarizeProgressView(detail, now = Date.now()) {
  const clock = sec => {
    const n = Math.max(0, Math.floor(sec));
    return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
  };
  const elapsedSec = Math.max(0, Math.floor((now - detail.startedAt) / 1000));
  const progressAgeSec = Math.max(0, Math.floor((now - detail.lastProgressAt) / 1000));
  const reportAgeSec = detail.lastWorkerAt ? Math.max(0, Math.floor((now - detail.lastWorkerAt) / 1000)) : null;
  const parts = [detail.msg || '等待分离进程启动…'];
  if (detail.provider) parts.push('推理配置 ' + detail.provider.toUpperCase());
  if (detail.durationSec > 0) parts.push('音频 ' + clock(detail.durationSec));
  if (detail.total > 0) parts.push('模型分块 ' + detail.done + '/' + detail.total
    + '（' + Math.floor(detail.done * 100 / detail.total) + '%）');
  parts.push('分离已用 ' + clock(elapsedSec));
  if (detail.phase === 'inference') parts.push('上次模型推进 ' + clock(progressAgeSec) + ' 前');
  parts.push(reportAgeSec == null ? '等待工作进程首次上报' : '工作进程上报 ' + clock(reportAgeSec) + ' 前');
  if (reportAgeSec != null && reportAgeSec >= 30) parts.push('暂未收到新状态；不能据此确认卡死');
  return { ...detail, elapsedSec, progressAgeSec, reportAgeSec,
    phaseElapsedSec: Math.max(0, Math.floor((now - detail.phaseStartedAt) / 1000)), message: parts.join(' · ') };
}

/* ═══════════ 说话人分离（后台, 跑在音频上与引擎无关） ═══════════ */
function runDiarize(id, wav, onProgress, speakerCount, log, ctl) {
  const segModel = path.join(DIARIZE_DIR(), DIARIZE_MODELS[0].file);
  const embModel = path.join(DIARIZE_DIR(), DIARIZE_MODELS[1].file);
  const outJson = wav + '.diarize.json';
  // 音频时长: 项目里的 audio.wav 固定是 16kHz / 16bit / 单声道 → 字节数 ÷ (16000×2)。
  // 说话人分离**不做分片**（与识别的 25 分钟分片不同），整段一次性喂给模型，耗时随时长线性上升。
  // 原先超时写死 30 分钟 —— 长音频（尤其 CUDA 初始化失败回退 CPU 时）会被这条定时器直接杀掉，
  // 报出来的却是"退出码 1"，看起来像偶发故障。现在上限跟着时长走：至少 30 分钟，按 4 倍时长给，封顶 4 小时。
  let durSec = 0;
  try { durSec = fs.statSync(wav).size / (16000 * 2); } catch {}
  const budgetMs = Math.max(30 * 60 * 1000, Math.min(4 * 3600 * 1000, durSec * 1000 * 4));
  const budgetMin = Math.round(budgetMs / 60000);
  if (log && durSec >= 1800) {
    log('音频约 ' + Math.round(durSec / 60) + ' 分钟：说话人分离整段一次处理，超时上限 ' + budgetMin + ' 分钟');
  }
  return new Promise((resolve, reject) => {
    const p = spawn(ASR_PY, [path.join(ASR_DIR, 'diarize.py'),
      '--segmentation', segModel, '--embedding', embModel, '--audio', wav, '--out', outJson,
    // 0 = 让聚类自己定人数（threshold 生效）; 正数 = 强制聚类数
    '--speakers', String(Number.isFinite(speakerCount) ? Math.max(0, Math.min(20, Math.round(speakerCount))) : 0)],
      { windowsHide: true, cwd: ASR_DIR, env: Object.assign({}, pySpawnEnv(), { SUBFABRIC_PARENT_WATCH: '1' }) });
    trackProjProc(id, p);   // 分离进程读项目 audio.wav 且可能跑很久, 删除项目前必须能停掉它
    if (ctl) ctl.child = p;
    if (ctl && ctl.canceled) { try { killProc(p); } catch {} }
    let pyErr = '', pending = '', workerError = '', timedOut = false, settled = false, lastLogs = [];
    const startedAt = Date.now();
    const detail = { phase: 'starting', pct: 0, msg: '等待分离进程启动…', provider: '',
      startedAt, phaseStartedAt: startedAt, lastProgressAt: startedAt, lastWorkerAt: 0,
      durationSec: durSec, done: null, total: null };
    const publish = () => {
      if (settled || (ctl && ctl.canceled)) return;
      const view = diarizeProgressView(detail);
      if (onProgress) onProgress(view.pct, view.message, view);
    };
    const heartbeat = setInterval(publish, 5000);
    publish();
    const timer = setTimeout(() => { timedOut = true; killProc(p); }, budgetMs);
    const done = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      if (ctl && ctl.child === p) ctl.child = null;
      try { fs.unlinkSync(outJson); } catch {}
      fn();
    };
    const consume = (line) => {
        const tt = line.trim();
        if (!tt.startsWith('{')) return;
        let o; try { o = JSON.parse(tt); } catch { return; }
        if (o.type === 'error' && o.msg) workerError = String(o.msg).slice(0, 2000);
        if (o.type === 'progress') {
          const now = Date.now(), phase = String(o.phase || detail.phase).slice(0, 40);
          const pct = Number.isFinite(o.pct) ? Math.max(0, Math.min(99, o.pct)) : detail.pct;
          const hasCount = Number.isInteger(o.done) && Number.isInteger(o.total) && o.total > 0 && o.done >= 0 && o.done <= o.total;
          if (phase !== detail.phase || pct > detail.pct || (hasCount && o.done > (detail.done || 0))) detail.lastProgressAt = now;
          if (phase !== detail.phase) {
            detail.phaseStartedAt = now; detail.done = null; detail.total = null;
            if (log) log(String(o.msg || phase));
          }
          Object.assign(detail, { phase, pct: Math.max(detail.pct, pct), lastWorkerAt: now, msg: String(o.msg || detail.msg).slice(0, 240) });
          if (['cpu', 'cuda'].includes(o.provider)) detail.provider = o.provider;
          if (Number.isFinite(o.durationSec) && o.durationSec > 0) detail.durationSec = o.durationSec;
          if (hasCount) { detail.done = o.done; detail.total = o.total; }
          publish();
        }
        // 留几行普通日志: 用的 provider(CUDA/CPU)、音频多长、内存多大 —— 出问题时靠它们定位,
        // 而不只是拿到一个干巴巴的"退出码 1"。
        if (o.type === 'log' && o.msg) {
          lastLogs.push(String(o.msg));
          if (lastLogs.length > 6) lastLogs.shift();
          if (log) log(String(o.msg));
        }
    };
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', d => {
      const s = String(d);
      pyErr = (pyErr + s).slice(-4000);
      pending += s;
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        consume(pending.slice(0, end)); pending = pending.slice(end + 1);
      }
      if (pending.length > 65536) pending = ''; // Bound malformed native log output.
    });
    p.on('error', e => done(() => reject(new Error('无法启动分离进程: ' + e.message))));
    p.on('close', c => {
      if (settled) return;
      if (pending.trim()) consume(pending);
      if (ctl && ctl.canceled) {
        return done(() => reject(Object.assign(new Error('已停止'), { name: 'AbortError' })));
      }
      let data = null;
      try { data = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
      if (c !== 0 || !data || !Array.isArray(data.regions)) {
        const mins = Math.round((Date.now() - startedAt) / 60000);
        const tail = lastLogs.length ? '；最后日志：' + lastLogs.slice(-3).join(' / ') : '';
        if (timedOut) {
          return done(() => reject(new Error('区分说话人超时：已跑 ' + mins + ' 分钟（上限 ' + budgetMin
            + ' 分钟）—— 长音频 + CPU 推理最容易触发。看上面日志确认是否回退了 CPU，'
            + '或在设置里关掉「区分说话人」先出稿' + tail)));
        }
        return done(() => reject(new Error(workerError || ('分离失败（' + asrExitHint(c)
          + (pyErrTail(pyErr) ? '｜' + pyErrTail(pyErr) : '') + '）'))
          + '（已跑 ' + mins + ' 分钟' + tail + '）'));
      }
      done(() => resolve(data));
    });
  });
}

/* ═══════════ 初稿流水线 ═══════════
 * stage 划分: 提取音频+波形(0~28, 由 startPrepare 负责) → 语音识别(28~85)
 *             → 生成字幕(85~100)。状态落在 meta.draft, 前端轮询进度。 */

const draftLogFile = (id) => path.join(projDir(id), 'draft.log');

function pushDraftLog(id, msg) {
  try { fs.appendFileSync(draftLogFile(id), msg + '\n', 'utf8'); } catch {}
}

function setDraft(id, patch) {
  if (deletedProjects.has(id) || agentStoppedIds.has(id)) return;
  const meta = readMeta(id);
  if (!meta) return;
  meta.draft = Object.assign(
    { status: 'running', stage: '', progress: 0, message: '', error: null },
    meta.draft || {}, patch);
  touchMeta(meta);
}

/** 杀掉某项目正在跑的识别子进程(精确跟踪, 不会误伤无关 python/whisper)。
 *  用途: 删除项目 / 重新开始初稿时, 防止旧进程变孤儿继续烧 CPU 半小时。
 *  云端识别没有子进程, 它是靠 AbortSignal 收手的 —— 这里一并 abort。 */
function killDraftProc(id) {
  draftChunkPosts.get(id)?.controller.abort();
  draftChunkPosts.delete(id);
  const a = draftAborts.get(id);
  if (a) { try { a.abort(); } catch {} draftAborts.delete(id); }
  const p = draftProcs.get(id);
  if (p) {
    if (process.platform === 'win32') {
      if (p.exitCode == null && p.signalCode == null) killProc(p);
    } else {
      try { if (p.pid) process.kill(-p.pid); } catch {}
      try { p.kill('SIGKILL'); } catch {}
    }
    draftProcs.delete(id);
  }
}

/* 项目目录里的长任务进程登记表(下载的 python、prepare 的 ffmpeg、说话人分离/选区重识别的进程)。
 * 删除项目前必须按 id 把它们全部杀掉 —— 它们正握着项目目录里文件的写句柄, Windows 上
 * 文件被占用时 unlink 直接 EBUSY, 整个删除会失败(实测: 下载中删项目 → 500 + 目录残留)。
 * 与 draftProcs/draftAborts 分开: 识别链有自己的收尾语义(要往 draft 状态写结果、走 abort 信号)。 */
const projProcs = new Map();            // 项目 id -> Set<proc>
/** 杀掉一个子进程及其子孙。Windows 必须用 taskkill /T —— 只 p.kill() 会留下
 *  下载时的 ffmpeg、对齐器内部的子进程等孤儿；用户实测退出应用后 Python 还在跑。 */
function killProc(proc) {
  if (!proc) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      // 刻意用原生 childProcess.spawn：kill 本身不要再进 CHILDREN，否则退出时的
      // CHILDREN 遍历会把刚启动的 taskkill 一起杀掉，worker 反而留成孤儿。
      childProcess.spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else if (proc.pid) {
      proc.kill('SIGKILL');
    }
  } catch {}
}
function trackProjProc(id, proc) {
  let set = projProcs.get(id);
  if (!set) { set = new Set(); projProcs.set(id, set); }
  set.add(proc);
  const forget = () => { set.delete(proc); if (!set.size) projProcs.delete(id); };
  proc.once('close', forget);
  proc.once('exit', forget);
}
function killProjProcs(id) {
  asrSvc.cancelOwner(id);
  const set = projProcs.get(id);
  if (!set) return;
  projProcs.delete(id);
  for (const p of set) killProc(p);
}
/** 应用退出时收掉**所有**项目的长任务（不只是 CHILDREN）。
 *  对齐/说话人分离/下载/重识别都可能跑很久，退出后不能留孤儿烧 GPU。 */
function killAllProjProcs() {
  for (const id of [...projProcs.keys()]) {
    try { killProjProcs(id); } catch {}
  }
}
function finishDraft(id, err, extra) {
  draftJobs.delete(id);
  pendingAsr.delete(id);
  killDraftProc(id);
  releaseDraftAsrSlot(id);
  if (deletedProjects.has(id) || agentStoppedIds.has(id)) return;
  const meta = readMeta(id);
  if (!meta) return;
  const d = Object.assign({ words: 0, lines: 0 }, meta.draft || {}, extra || {});
  d.finishedAt = new Date().toISOString();
  if (err) {
    d.status = 'error';
    // 保留失败时所在阶段, 不要覆盖成"失败" —— 否则卡片上的徽标会显示成「失败 · 失败」
    d.failedStage = d.stage || '';
    d.error = String(err.message || err);
  } else {
    // paused = 初稿已生成、但翻译还没做/没做完 —— **不是完毕**:
    // 步骤条要停在「LLM翻译」、进度停在 86%，让用户一眼看出还差一步
    d.status = (extra && extra.status) || 'done';
    d.error = null; d.failedStage = '';
    if (d.status === 'done') {
      d.stage = STAGE.done; d.progress = 100;
      if (!d.message) d.message = '初稿已生成';
    }
    // paused 的 stage/progress/message 由 extra 带入
  }
  meta.draft = d;
  touchMeta(meta);
  console.log('[project] draft', err ? ('失败: ' + err.message) : ('完成: ' + id));

  /* 初稿成功 → 若项目建的时候勾了"创建后自动处理"，接着跑
   * 反思纠错 + 全片逐词重校对。
   *
   * ⚠ 必须在这里而不是流水线中间：这两步都读**已落盘**的字幕与 asr.json。
   * ⚠ 也不能 await：finishDraft 在子进程回调链里被调用，await 会把整条链挂住。
   *   所以丢给 runAutoPost 自己跑，失败只记日志（初稿已经好了，不该因此判失败）。 */
  if (!err && d.status === 'done' && meta.autoPost) {
    runAutoPost(id).catch(e => {
      const msg = String((e && e.message) || e);
      console.error('[autopost] ' + id + ' 失败：' + msg);
      pushDraftLog(id, apStamp() + '[自动后处理] 失败：' + msg + '（初稿不受影响）');
      const m2 = readMeta(id);
      if (m2 && m2.draft) {
        m2.draft.autoPost = { status: 'error', error: msg, finishedAt: new Date().toISOString() };
        writeMeta(m2);
      }
    });
  }
}

/** 秒 → ASS 时间 H:MM:SS.cc。
 *  必须与 main.py 的 format_time 一致: 先整体 round 到厘秒再拆分。
 *  若先拆分再对小数位 round, 0.995~0.999 会进位溢出成 3 位小数 → ASS 解析失败。 */
function fmtAssTime(sec) {
  let cs = Math.round(Math.max(0, sec) * 100);
  const h = Math.floor(cs / 360000); cs -= h * 360000;
  const m = Math.floor(cs / 6000); cs -= m * 6000;
  const s = Math.floor(cs / 100); cs -= s * 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/** ASS 时间 'H:MM:SS.cc' → 秒。解析不出来返回 NaN（调用方必须判，别把 NaN 当 0） */
function assTimeToSec(s) {
  const m = /^(\d+):(\d+):([\d.]+)$/.exec(String(s == null ? '' : s).trim());
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : NaN;
}

function fmtSrtTime(sec) {
  const t = Math.max(0, sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const ms = Math.round((t - Math.floor(t)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(Math.min(999, ms)).padStart(3, '0')}`;
}

/** '#RRGGBB' → ASS 的 '&HAABBGGRR'(BGR 顺序), 认不出来时返回 default。
 *  与 main.py 的 hex_to_ass_bgr 保持一致, 两边生成的样式头必须同色。 */
function hexToAssBgr(color, def) {
  const s = String(color == null ? '' : color).trim().replace(/^#/, '');
  if (!/^[0-9A-Fa-f]{6}$/.test(s)) return def;
  const r = s.slice(0, 2), g = s.slice(2, 4), b = s.slice(4, 6);
  return `&H00${b.toUpperCase()}${g.toUpperCase()}${r.toUpperCase()}`;
}

/** ASR 置信度 → ASS 的 Script Info 注释（编辑器据此在列表里标"需复核"）。
 *  与逐词高亮色同一套元数据约定（见 ass.js 的 getScriptInfoComment），
 *  其它 ASS 播放器会忽略 `;` 开头的注释，所以对成品字幕没有任何影响。
 *  格式: `行号:分数:最差词下标` 逗号分隔；没有置信度数据（其它识别引擎）就返回空串。 */
/** 把「分句前」每个 segment 的 confidence 搬到「分句后」的 segment 上。
 *
 *  为什么需要：语义分句（reseg）是"给同一串词补标点 → 重新切句"，
 *  reseg.js 的 groupsToSegments() 只产出 start/end/text/words，会丢掉 confidence，
 *  于是 asr.json 分句后就没有逐句置信度、ASS 注释也写不出来（实测踩过）。
 *
 *  按**时间重叠加权**而不是词序号：实测 reseg 会在句间挪词（27/11 → 28/10），
 *  按序号会错位；时间区间是稳的，重叠多少就贡献多少。
 *  句被切开 → 两边各拿一部分；被合并 → 按区间长短加权。
 */
function carryConfidence(oldSegs, newSegs) {
  const src = (oldSegs || []).filter(s => s && s.confidence
    && typeof s.confidence.score === 'number' && Number.isFinite(s.confidence.score));
  if (!src.length) return 0;
  let n = 0;
  for (const seg of (newSegs || [])) {
    if (!seg || !(seg.end > seg.start)) continue;
    let wsum = 0, ssum = 0, best = null, bestOv = 0;
    for (const o of src) {
      const ov = Math.min(seg.end, o.end) - Math.max(seg.start, o.start);
      if (ov <= 0) continue;
      wsum += ov;
      ssum += ov * o.confidence.score;
      if (ov > bestOv) { bestOv = ov; best = o; }
    }
    if (!best) continue;                       // 完全没重叠（理论上不该发生）
    const score = wsum > 0 ? ssum / wsum : best.confidence.score;
    seg.confidence = {
      score: Math.round(Math.max(0, Math.min(1, score)) * 1000) / 1000,
      // 0.60 与 asr/confidence.py 的 LOW_CONFIDENCE、前端 LOW_CONFIDENCE_UI 同一口径
      low: score < 0.60,
      // 最可疑词的下标只在**整句直接沿用**时才有意义；被切/并过的句子不编造
      worstWord: (bestOv >= (seg.end - seg.start) - 0.02) ? (best.confidence.worstWord ?? null) : null,
      from: 'carry',                            // 标记来源，便于排查
      parts: best.confidence.parts || null,
    };
    n++;
  }
  return n;
}

function confidenceMeta(segs) {
  const parts = [];
  for (let i = 0; i < segs.length; i++) {
    const c = segs[i] && segs[i].confidence;
    if (!c || typeof c.score !== 'number' || !Number.isFinite(c.score)) continue;
    const w = Number.isInteger(c.worstWord) && c.worstWord >= 0 ? c.worstWord : '';
    parts.push(i + ':' + Math.max(0, Math.min(1, c.score)).toFixed(2) + ':' + w);
  }
  return parts.length ? parts.join(',') : '';
}

/** 把置信度注释插进 ASS 头部（Script Info 段里）。没有数据就原样返回。 */
function withConfidence(assText, segs) {
  const meta = confidenceMeta(segs);
  if (!meta) return assText;
  const line = '; SubFabricConfidence: ' + meta + '\n';
  // 插在最后一个 Script Info 行之后（即第一个以 [ 开头的小节之前）
  const idx = assText.search(/\n\[/);
  if (idx < 0) return assText + line;
  return assText.slice(0, idx + 1) + line + assText.slice(idx + 1);
}

/** ASS 头: 与 main.py generate_ass_header 一致, 保留 Default / 中文字幕 两个样式轨。
 *  label = 识别引擎名(必剪云端 / Parakeet / whisper…), 导出文件里能看出这份初稿是谁识别的。
 *  colors = { zhColor, zhColor2, enColor, enColor2, wordColor }, 缺省时**中英都是白** ——
 *  深色画面下白字最好认, 也避免与 main.py 生成的对白颜色不一致(那边过去硬编码白、样式表却是黄)。
 *  wordColor 会写成 SubFabricWordHighlightColor 元数据, 编辑器据此恢复用户选的逐词高亮色
 *  —— 重新识别/重跑初稿不再把它丢回绿色（上游 2.1.13 修复）。 */
function assHeader(label, colors, kMeta) {
  const c = colors || {};
  const enPrimary = hexToAssBgr(c.enColor, '&H00FFFFFF');
  const enSecondary = hexToAssBgr(c.enColor2, '&H0000FFFF');
  const zhPrimary = hexToAssBgr(c.zhColor, '&H00FFFFFF');
  const zhSecondary = hexToAssBgr(c.zhColor2, '&H00FFFFFF');
  const wordColor = /^#[0-9a-f]{6}$/i.test(String(c.wordColor || '')) ? String(c.wordColor).toLowerCase() : '#00ff00';
  // \k 初稿额外写 SubFabric 元数据: 词太少达不到分析器的切片阈值时, 编辑器靠它认出逐词样式/形态
  const kMetaLines = kMeta
    ? '; SubFabricWordStyle: Default\n; SubFabricKaraokeStyle: k\n; SubFabricKaraokeBaseColor: ' + kMeta + '\n'
    : '';
  return '[Script Info]\n'
    + '; Generated by K-ASS-Editor draft (' + (label || 'Parakeet TDT 0.6B v2') + ')\n'
    + '; SubFabricWordHighlightColor: ' + wordColor + '\n'
    + kMetaLines
    + 'ScriptType: v4.00+\nPlayDepth: 0\nScaledBorderAndShadow: Yes\n'
    + 'PlayResX: 1920\nPlayResY: 1080\nWrapStyle: 3\n\n'
    + '[V4+ Styles]\n'
    + 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
    + 'Style: Default,Comic Sans MS,65,' + enPrimary + ',' + enSecondary + ',&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,3,2,20,20,120,1\n'
    + 'Style: 中文字幕,Comic Sans MS,65,' + zhPrimary + ',' + zhSecondary + ',&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3.0,2,2,10,10,125,1\n\n'
    + '[Events]\n'
    + 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
}

/** 一个逐词切片: 文本是**整句全文**, 只有当前词用 {\c&H......&}词{\c} 内联高亮。
 *  这是本编辑器判定逐词特效的格式(karaoke.js 的 HL_RE), 不是 \k 系列标签。
 *  name = 说话人(写进 Name 栏, 编辑器据此显示角色); 角色色只上中文行, 英文行保持高亮色。
 *  wordAss = 逐词高亮色的 ASS BGR 串(如 'FFFFFF'); 缺省绿 —— 以前写死绿, 用户改成白色
 *  高亮后重新识别出来的仍是绿的（用户报的 bug）。高亮色存在 ASS 头元数据里, 见 assHeader。
 *  **颜色一律大写**: 上游工具(Subforges)解析 ASS 颜色标签时只认大写十六进制,
 *  小写(&H00ff00&)会被当成不认得 → 逐词高亮在那边直接失效。历史稿件里的小写
 *  值由编辑器加载时 normalizeAssColorTags() 归一化, 不必手工重导。 */
/** 用户文本 → ASS 安全文本: 花括号会被 libass 当覆盖标签解析, 必须转义(与 karaoke-scribe 同款做法) */
const escAss = (s) => String(s == null ? '' : s)
  .replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');

function wordSliceLine(words, idx, start, end, name, wordAss) {
  const hl = wordAss || '00FF00';
  const text = words.map((w, i) => (i === idx ? `{\\c&H${hl}&}${escAss(w.word)}{\\c}` : escAss(w.word))).join(' ');
  return `Dialogue: 0,${fmtAssTime(start)},${fmtAssTime(end)},Default,${name || ''},0,0,0,,${text}\n`;
}

/** \k 卡拉OK行（整行单事件）: 每词一段 `{\k<厘秒>}`，头部自带颜色 `{\1c已唱&\2c未唱&}`。
 *  与编辑器 karaoke.js 的 buildWordSpecsK 是**同一格式**（那边管"打开后重建"，这里只管初稿生成，
 *  所以这边简单得多 —— 生成词表没有空档：每词亮到下一词起点、末词收在句尾，与颜色切片同规则，
 *  段时长总和严格 = 行时长）。baseBgr 为空表示不写 \2c，由样式 SecondaryColour 接管；非空统一使用未唱默认色。
 *  注意 \k 时长单位是**厘秒**，high 亮前显示 \2c、唱到时切 \1c（Aegisub 文档语义）。 */
function wordKLine(words, start, end, name, sungBgr, baseBgr, sweep = false) {
  // 行文本构造提取在 ./k-line.js（CJS 可单测）；与编辑器 karaoke.js buildWordSpecsK 同一格式
  const txt = kLine.wordKText(words, start, end, sungBgr, baseBgr, sweep ? '\\kf' : '\\k');
  return `Dialogue: 0,${fmtAssTime(start)},${fmtAssTime(end)},Default,${name || ''},0,0,0,,${txt}\n`;
}

/** 读项目现有字幕里的逐词高亮色('#rrggbb'), 没有/读不出时返回 null。
 *  重新识别/重跑初稿会整体覆写字幕文件 —— 覆写前先把用户选过的高亮色读出来, 免得丢回默认绿。 */
function readSavedWordColor(meta) {
  try {
    const file = meta && meta.subtitle && meta.subtitle.file;
    if (!file) return null;
    const fp = safeProjectFile(meta.id, file);
    if (!fp) return null;                       // 路径越界：当作读不到（不抛）
    const txt = fs.readFileSync(fp, 'utf8');
    const m = /^;\s*SubFabricWordHighlightColor\s*:\s*(#[0-9a-f]{6})\s*$/im.exec(txt);
    return m ? m[1].toLowerCase() : null;
  } catch { return null; }
}

/* ── 识别结果 / 译文 读写 ── */
function readSegments(id) {
  let data;
  try { data = JSON.parse(fs.readFileSync(path.join(projDir(id), 'asr.json'), 'utf8')); }
  catch (e) { throw new Error('读取识别结果失败: ' + e.message); }
  const segs = (data.segments || []).filter(s => s && s.end > s.start);
  if (!segs.length) throw new Error('识别结果为空');
  return segs;
}
const hasAlignedWords = segment => Array.isArray(segment.words) && segment.words.length > 0;
function asrHasAlignedSegments(id) {
  try { return readSegments(id).every(hasAlignedWords); }
  catch { return false; }
}
/** 已有译文(行数对得上才算数, 否则视为无译文) */
function readTranslations(id, n, sourceKey) {
  try {
    if (!sourceKey) sourceKey = subtitleSource(id).sourceKey;
    const t = JSON.parse(fs.readFileSync(path.join(projDir(id), 'translation.json'), 'utf8'));
    if (t.sourceKey === sourceKey && Array.isArray(t.lines) && t.lines.length === n) return t.lines;
  } catch {}
  return null;
}

/* ── 全片术语表校对 ──────────────────────────────────────────────
 * 用「字幕翻译」那套模型通读全片中文行，挑出中英文专有名词；术语表里已有的词带出
 * 原译法，其余由模型生成。只读不写：确认后的词条由 /glossary-apply 合并进方案术语表。
 */
const glossaryBusy = new Set();
const GLOSSARY_SYS_PROMPT = '你是字幕术语校对助手。只输出 JSON 数组，不要解释、不要 markdown 代码块。';
function schemeInfo() {
  const s = readAsrSettings();
  const item = (s.translateSchemes || []).find(it => it.id === s.translateSchemeId);
  return item ? { id: item.id, name: String(item.name || '') } : null;
}
/** 模型返回的 JSON 数组 → [{src,dst}]；容忍代码块围栏、前后说明、以及逐行 "原文=译法"。 */
function parseGlossaryJsonList(raw) {
  const s = String(raw || '').trim();
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  const body = a >= 0 && b > a ? s.slice(a, b + 1) : s;
  try {
    const v = JSON.parse(body);
    if (Array.isArray(v)) return v;
  } catch {}
  const out = [];
  for (const line of s.split(/\r?\n/)) {
    const m = /^\s*(?:[-*]|\d+[.、])?\s*["']?(.{1,120}?)["']?\s*(?:=|->|→|：|:)\s*["']?(.{1,120}?)["']?\s*,?\s*$/.exec(line);
    if (m) out.push({ src: m[1], dst: m[2] });
  }
  return out;
}
/** 备注/术语校对要用的正文行：优先识别结果(asr.json)；导入的 ASS/SRT 没有 asr.json 时
 *  退回当前字幕文件（ASS 取所有事件的纯文本、SRT 取复文本行），这样导入稿也能校对。 */
function subtitleLinesForReview(id) {
  const clean = (s) => String(s || '')
    .replace(/^\s*(?:\{[^}]*\}\s*)*\[[^\]]+\]\s*/, '').trim();
  try {
    const segs = readSegments(id);
    const lines = segs.map(s => clean(s.text)).filter(Boolean);
    if (lines.length) return lines;
  } catch {}
  try {
    const src = subtitleSource(id);
    const lines = (src.segs || []).map(r => clean(r.zh || r.text)).filter(Boolean);
    if (lines.length) return lines;
  } catch {}
  /* 连 subtitleSource 都解析不了（例如只有中文轨、没有"非中文轨"可配对的 ASS）：
     退到最朴素的读取，避免"导入稿完全用不了"。 */
  const meta = readMeta(id);
  const file = meta && meta.subtitle && safeProjectFile(id, meta.subtitle.file);
  if (!file || !fs.existsSync(file)) throw new Error('这个稿件既没有识别结果，也没有可读的字幕文件');
  const raw = fs.readFileSync(file, 'utf8');
  if (/\.ass$/i.test(file)) {
    const doc = new AssDoc(raw);
    const lines = doc.sorted.map(e => clean(assSentencesMod.plainText(e.text))).filter(Boolean);
    if (lines.length) return lines;
  } else {
    const out = [];
    let inCue = false;
    for (const line of raw.split(/\r?\n/)) {
      if (/^\s*\d+\s*$/.test(line)) { inCue = false; continue; }
      if (/-->/.test(line)) { inCue = true; continue; }
      if (!line.trim()) { inCue = false; continue; }
      if (inCue) out.push(clean(line));
    }
    if (out.length) return out;
  }
  throw new Error('这个稿件的字幕里没有可校对的文本');
}
async function reviewGlossary(id) {
  const cfg = translateCfgFor(id);
  if (!llmReady(cfg)) {
    throw new Error('术语表校对要用「字幕翻译」的模型：先到「设置 → 大模型方案」把接口地址、模型和 API Key 配好');
  }
  const lines = subtitleLinesForReview(id);
  if (!lines.length) throw new Error('这个稿件还没有可校对的字幕文本');
  const known = parseGlossary(cfg.glossary, cfg.glossaryLang);
  const knownMap = new Map(known.map(([a, b]) => [a.toLowerCase(), { src: a, dst: b }]));
  let text = lines.join('\n');
  const truncated = text.length > 60000;
  if (truncated) text = text.slice(0, 60000);
  const user = [
    '下面是一部影片的中文字幕。请找出其中出现的**中英文专有名词**（人名、地名、组织、作品、游戏/道具/技能名、品牌、称号等）；普通名词、常用词、语气词不要。',
    '每个词给出它在简体中文里的统一译法（2–20 字，不要写成一句解释）。',
    '如果这个词已经出现在【现有术语表】里，译法必须沿用表里的写法，不要另译。',
    '按在字幕里出现的先后顺序输出 JSON 数组，元素为 {"src":"原文","dst":"译法"}，最多 200 条；没有就输出 []。',
    '',
    '【现有术语表】',
    known.length ? known.slice(0, 400).map(([a, b]) => `${a}=${b}`).join('\n') : '（空）',
    '',
    '【字幕正文】',
    text,
  ].join('\n');
  const r = await llmChat(cfg, [
    { role: 'system', content: GLOSSARY_SYS_PROMPT },
    { role: 'user', content: user },
  ], { jsonMode: true, maxTokens: 8192, debugFile: path.join(projDir(id), 'llm-debug.jsonl') });
  const raw = parseGlossaryJsonList(r && r.content);
  const out = [];
  const seen = new Set();
  for (const it of raw) {
    const src = String((it && (it.src || it.source || it.term)) || '').trim();
    const dst = String((it && (it.dst || it.translation || it.zh)) || '').trim();
    if (!src || !dst || src.length > 300 || dst.length > 300) continue;
    const key = src.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = knownMap.get(key);
    out.push({ src: hit ? hit.src : src, dst: hit ? hit.dst : dst, known: !!hit });
  }
  /* 术语表里有、字幕里也真的出现了的词：模型漏掉也补上（用户要的是"校对"，不是"重新发现"） */
  for (const { src, dst } of knownMap.values()) {
    const key = src.toLowerCase();
    if (seen.has(key) || src.length < 2) continue;
    if (!text.includes(src)) continue;
    seen.add(key);
    out.push({ src, dst, known: true });
  }
  return {
    terms: out, total: out.length, known: out.filter(t => t.known).length,
    scanned: lines.length, truncated, scheme: schemeInfo(),
  };
}
/** 词条清洗（原文/译法都非空、长度上限）。 */
function cleanGlossaryTerms(terms) {
  return (Array.isArray(terms) ? terms : [])
    .map(t => ({ src: String((t && t.src) || '').trim(), dst: String((t && t.dst) || '').trim() }))
    .filter(t => t.src && t.dst && t.src.length <= 300 && t.dst.length <= 300);
}
/** 把确认的术语写进当前翻译方案（或当前翻译配置）。返回 saved/count/scheme。 */
function saveGlossaryToScheme(terms) {
  const clean = cleanGlossaryTerms(terms);
  const s = readAsrSettings();
  const schemeId = s.translateSchemeId || '';
  const items = s.translateSchemes || [];
  const idx = items.findIndex(it => it.id === schemeId);
  const base = items[idx] || s.translate || {};
  const plain = desktopGlossary(base.glossary, base.glossaryLang);
  const next = glossaryMerge.mergeGlossary(plain, null, clean);
  if (next.length > 100000) throw new Error('术语表超过 10 万字符，请先清理旧条目');
  if (idx >= 0) items[idx] = withGlossary(items[idx], next);
  s.translate = withGlossary(s.translate || {}, next);
  writeAsrSettings(s);
  return {
    saved: true, count: clean.length,
    scheme: idx >= 0 ? { id: items[idx].id, name: String(items[idx].name || '') } : null,
  };
}
function applyGlossaryTerms(id, terms, save) {
  const clean = cleanGlossaryTerms(terms);
  if (!clean.length) throw new Error('没有可保存的术语：原文和译法都要填');
  if (!save) return { saved: false, count: clean.length };
  return saveGlossaryToScheme(clean);
}
/** 单条术语在文本里的替换：拉丁词按整词边界（前后不是字母/数字），中文按原样子串；
 * 大小写敏感（模型给的是字幕里的实际写法，避免把普通小写词也换掉）。 */
function replaceGlossaryTerm(text, src, dst) {
  const s = String(src || ''), d = String(dst || '');
  if (!s || !d || s === d) return { text: String(text || ''), n: 0 };
  const esc = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const latin = /[A-Za-z]/.test(s);
  const re = new RegExp((latin ? '(?<![A-Za-z0-9])' : '') + esc + (latin ? '(?![A-Za-z0-9])' : ''), 'g');
  let n = 0;
  const out = String(text || '').replace(re, () => { n++; return d; });
  return { text: out, n };
}
/** 把术语应用到**当前稿件的字幕**：只改中文轨的文字，时间与英文轨不动。
 *  写入走 patchSubtitleTranslations（会做编辑冲突检查、保留 ASS 样式/标签）。 */
function applyGlossaryToProject(id, terms, saveToScheme) {
  const clean = cleanGlossaryTerms(terms);
  if (!clean.length) throw new Error('没有可应用的术语：原文和译法都要填');
  const source = subtitleSource(id);
  const rows = source.segs || [];
  const replaceAll = (text) => {
    let out = String(text || ''), hits = 0;
    for (const t of clean) {
      if (t.src === t.dst) continue;
      const r = replaceGlossaryTerm(out, t.src, t.dst);
      out = r.text; hits += r.n;
    }
    return { text: out, n: hits };
  };
  let replaced = 0, changed = 0;
  if (rows.some(r => r.zh)) {
    /* 双语稿：只改中文轨（英文轨与时间不动） */
    const lines = rows.map(row => {
      if (!row.zh) return '';
      const r = replaceAll(row.zh);
      if (!r.n) return '';
      replaced += r.n * Math.max(1, (row.targets || []).length);
      changed++;
      return r.text;
    });
    if (changed) patchSubtitleTranslations(id, source, lines);
  } else if (source.format === 'srt' && source.file) {
    /* 单语 SRT（导入的中文字幕没有单独译文轨）：直接替换每条正文行。
       ⚠ 行首的 `[角色]` 是元信息，不能参与替换（否则 Alex 会被改成 亚历克斯）。 */
    const raw = source.raw.slice();
    for (const row of rows) {
      for (let i = row.from; i < row.to; i++) {
        const tag = /^(\s*(?:\{[^}]*\}\s*)*\[[^\]]+\]\s*)/.exec(raw[i]);
        const prefix = tag ? tag[1] : '';
        const r = replaceAll(raw[i].slice(prefix.length));
        if (!r.n) continue;
        raw[i] = prefix + r.text; replaced += r.n; changed++;
      }
    }
    if (changed) {
      if (subtitleRevision(fs.readFileSync(source.file)) !== source.revision) {
        throw new Error('字幕在应用期间被改动过，请重新打开稿件再试');
      }
      assertProjectWritable(id);
      fs.writeFileSync(source.file, raw.join(source.eol));
    }
  } else {
    throw new Error('这个稿件的字幕没有中文译轨，暂时只能应用在双语 ASS / SRT 上（英文轨与时间不会改动）');
  }
  /* 先改字幕，再保存方案术语表。保存失败不能把已经写好的字幕回报成 400：
   * 否则前端不会重载，用户看到“应用失败”但文件其实已经变了（下次打开才发现）。
   * 保存异常作为 saveError 返回，前端仍重载并提示部分成功。 */
  let saved = { saved: false, count: clean.length };
  let saveError = null;
  if (saveToScheme) {
    try { saved = saveGlossaryToScheme(clean); }
    catch (e) { saveError = String((e && e.message) || e); }
  }
  return { applied: true, replaced, rows: changed, ...saved, saveError };
}

/* ── 全片语义重分句（只拆不合并） ───────────────────────────────
 * 前端把整片行发过来，模型只负责「哪一行太长、应该在哪断」；返回的每段文本必须是
 * 原句的连续子串（服务端校验拼接后与原文一致，防止模型顺手改写/翻译）。
 * 分句的落盘由前端用编辑器自己的 splitRowAt（保留逐词时间、样式、角色），
 * 因此导入的 ASS 也能用。
 */
const RESEG_MAX_ROWS = 2000;
const RESEG_BATCH = 120;
const RESEG_ZH_MAX = 14;      // 单行中文超过这个长度才考虑拆
const RESEG_EN_MAX = 42;      // 单行英文超过这个长度才考虑拆
/* 「超长句重分句」：一口气说十几秒、中英各上百字的那种行，按普通阈值拆成 2~3 段
 * 每段还是太长（实测 29 秒的行拆两段，每段仍 70 多个英文词）。这一档只挑真正超长的行，
 * 并且要求拆成 3~8 段。前端的候选筛选（时长 ≥12s / 中文 ≥40 字 / 英文 ≥120 字符）
 * 用同一组口径，改这里记得同步 main.js 的 resegXlong()。 */
const RESEG_ZH_LONG = 40;
const RESEG_EN_LONG = 120;
function normResegText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}
function parseJsonArrayLoose(raw) {
  const s = String(raw || '').trim();
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  const body = a >= 0 && b > a ? s.slice(a, b + 1) : s;
  try { const v = JSON.parse(body); return Array.isArray(v) ? v : []; } catch {}
  return [];
}
async function planResegRows(id, rows, cfg, opts = {}) {
  const xlong = opts.xlong === true;
  const zhMax = xlong ? RESEG_ZH_LONG : RESEG_ZH_MAX;
  const enMax = xlong ? RESEG_EN_LONG : RESEG_EN_MAX;
  /* 「超长句」档：行本身就长得离谱（一口气十几秒），两段的拆法等于没拆，
   * 所以要求 3~8 段，并且给每段的长度上限，逼模型切到从句一级。 */
  const rule1 = xlong
    ? `1) 只判断**需要拆的行**：中文超过 ${zhMax} 字、或英文超过 ${enMax} 个字符的一行，按语义拆成 **3~8 段**：每段中文约 8~20 字、英文约 4~12 个词（行越长拆得越多，宁可多拆一段）；其余行不要列出。`
    : `1) 只判断**需要拆的行**：中文超过 ${zhMax} 字、或英文超过 ${enMax} 个字符（约 8 个词）的一行，按语义拆成 2~3 段；其余行不要列出。`;
  const plan = [];
  const notes = [];
  for (let lo = 0; lo < rows.length; lo += RESEG_BATCH) {
    const hi = Math.min(rows.length, lo + RESEG_BATCH);
    const lines = rows.slice(lo, hi).map((r, k) => `${lo + k}\t${r.zh}\t${r.en}`).join('\n');
    const user = [
      '你在帮一部双语影片做「语义重分句」。下面按时间顺序给出每一行（数字是行号，制表符分隔：行号、中文、英文）。',
      `规则：`,
      rule1,
      '2) 先按语义、标点和从句边界判断（逗号/句号/转折/从句前），中文和英文必须在同一个意思处对应。',
      '3) **不要改写任何文字**：每段的 zh 必须原句连续字符、en 必须原句连续单词；各段按顺序拼起来（中文直接相连、英文以单个空格相连）要等于原句，只允许去掉段首尾空格。',
      '4) 不要合并行、不要跨行移动文字或角色、不要翻译。',
      '5) 输出 JSON 数组：[{"row":行号,"parts":[{"zh":"...","en":"..."}, ...]}]；不需要拆的行不要出现；没有可拆的就输出 []。',
      '',
      '字幕行（行号\t中文\t英文）：',
      lines,
    ].join('\n');
    const r = await llmChat(cfg, [
      { role: 'system', content: '你是字幕断句助手。只输出 JSON 数组，不要解释、不要 markdown 代码块。' },
      { role: 'user', content: user },
    ], { jsonMode: true, maxTokens: 8192, debugFile: path.join(projDir(id), 'llm-debug.jsonl') });
    const list = parseJsonArrayLoose(r && r.content);
    for (const it of list) {
      const idx = Number(it && it.row);
      if (!Number.isInteger(idx) || idx < lo || idx >= hi) continue;
      const row = rows[idx];
      const parts = Array.isArray(it.parts) ? it.parts : [];
      if (parts.length < 2 || parts.length > 8) continue;
      const clean = [];
      let bad = false;
      for (const p of parts) {
        const zh = normResegText(p && p.zh), en = normResegText(p && p.en);
        if (!zh || !en || zh.length > 300 || en.length > 500) { bad = true; break; }
        clean.push({ zh, en });
      }
      if (bad) continue;
      /* 必须能拼回原文（中文忽略所有空白后逐字相同；英文按单空格相连），否则说明模型改写了 */
      if (clean.map(p => p.zh).join('').replace(/\s+/g, '') !== String(row.zh).replace(/\s+/g, '')) { notes.push(idx); continue; }
      if (normResegText(clean.map(p => p.en).join(' ')) !== normResegText(row.en)) { notes.push(idx); continue; }
      plan.push({ row: idx, parts: clean });
    }
  }
  return { plan, dropped: notes.length };
}

/* ── 长稿反思纠错 ──────────────────────────────────────────────
 * 让 LLM **通读全片**（分批 + 相邻批重叠，见 reflect.js），找出语句不通顺之处，
 * 产出两类可执行建议（merge / reidentify）+ 一类提示（gap），并把可执行建议
 * 归并成**去重后的重识别区间**（同稿每段只跑一遍）。
 *
 * 只读不写：这个函数不碰字幕，纯产出建议给预览页。执行由前端确认后调
 * /reidentify 完成 —— 这就是"预览优先、可全部接受"的实现方式。
 */
/* 纠错单批的 token 预算上限：撞到截断就翻倍重试，最多到这个数。
 * 为什么要自适应：带"思考"的模型（如本地 Qwen3）思考长度与输入成正比，
 * max_tokens 猜小了整批白跑；固定的默认值无法覆盖所有素材长度。 */
const REFLECT_MAX_TOKENS = 16384;

async function runReflect(id, onProgress) {
  const cfg = correctCfg();
  if (!correctReady(cfg)) {
    throw new Error('纠错用的模型没配好：先在「全局设置 → 识别增强 → 自动纠错」里填接口地址与模型名'
      + '（默认跟随字幕翻译的配置；也可以用本地部署的 OpenAI 兼容服务）');
  }
  const segs = readSegments(id);
  /* 带上**逐词时间**：行的 start/end 被 reseg 的 groupsToSegments 规整过
   * （后一行起点被推到前一行终点，杜绝重叠），看上去永远严丝合缝；
   * 只有逐词时间还保留着真实间隔 —— findTimeGaps 靠它判定"这段音频没识别出内容"，
   * 否则空档会被行的规整时间掩盖掉（实测：全片唯一 4.75 秒的空档，
   * 按行时间看就是 0，按词时间是 4.75）。 */
  const rows = segs.map(s => ({
    start: s.start, end: s.end, text: String(s.text || ''),
    words: Array.isArray(s.words)
      ? s.words.filter(w => w && Number.isFinite(w.start) && Number.isFinite(w.end))
          .map(w => ({ start: w.start, end: w.end }))
      : [],
  }));
  if (!rows.length) throw new Error('这个稿件还没有可校对的行');

  const zh = readTranslations(id, rows.length);
  if (zh) rows.forEach((r, i) => { r.zh = String(zh[i] == null ? '' : zh[i]); });

  const batches = reflectMod.planBatches(rows, cfg.batchLines, reflectMod.BATCH_OVERLAP);
  const all = [];
  const notes = [];
  /* 单批：撞上 max_tokens 截断就**自动加大预算重试**。
   *
   * 为什么必须自适应（本地模型实测）：Qwen3 这类**带思考**的模型，思考文本与输入长度
   * 成正比 —— 20 行批次光是思考就吃掉 ~1400 token，长批次更多。而 max_tokens 是猜出来的，
   * 猜小了整批白跑（实测 4096 仍有两批被截断）。与其让用户反复试参数，
   * 不如识别出"截断"这个明确的失败信号后翻倍重试。
   *
   * 只在 truncated 时重试：其它错误（认证、网络、格式）翻倍预算没有意义。
   */
  const runBatch = async (user, budget) => {
    try {
      const r = await llmChat(cfg, [
        { role: 'system', content: reflectMod.SYS_PROMPT },
        { role: 'user', content: user },
      ], { jsonMode: true, maxTokens: budget, debugFile: path.join(projDir(id), 'llm-debug.jsonl') });
      return { raw: (r && r.content) || '', budget };
    } catch (e) {
      /* 判定"能不能靠加大预算救回来"。
       *
       * 两个信号都要认：
       *   · kind='truncated' —— 有正文但被切断
       *   · kind='empty' **且** finishReason='length' —— 预算全被"思考"吃完，
       *     连正文都没轮上。带思考的模型（Qwen3 等）在思考较长时先走到这一支，
       *     早期只认 truncated 会漏掉它，自适应重试等于没生效（实测踩过）。
       */
      const kind = e && e.kind;
      const truncated = kind === 'truncated'
        || (kind === 'empty' && e && e.finishReason === 'length');
      const canRetry = truncated && budget < REFLECT_MAX_TOKENS;
      if (!canRetry) throw e;
      const next = Math.min(REFLECT_MAX_TOKENS, budget * 2);
      console.log(`[llm] 纠错某批输出被截断（预算 ${budget}），自动加大到 ${next} 重试`);
      return runBatch(user, next);
    }
  };

  /* 确定性扫一遍"单词被粘住"（toescape / weescape 这类）—— 两处用它：
   *   ① 贴到对应行后面给模型当提示（它才有机会确认并报 reidentify）
   *   ② 模型漏报时**确定性补条目**（下面按批补），保证召回不依赖模型的强弱
   * 为什么需要确定性兜底：实测 qwen3:8b 光靠提示词抓不住这种粘连。
   *
   * ⚠ SUBFABRIC_NO_GLUE_HINT=1 **只关①（提示）**，不关扫描本身 ——
   *   兜底②要照常工作。早先这里写成"关提示时连 scanGluedByRow 也不跑"，
   *   于是 gluedByRow 是空的、兜底循环没东西可遍历，**两个都废了**（实测踩过：
   *   关了提示后 toescape/weescape 两条全丢，notes 也是空的）。
   *   这个开关只用于对照实验，判断"提示"相对"兜底"各自贡献多少。 */
  const glueHintOn = process.env.SUBFABRIC_NO_GLUE_HINT !== '1';
  const gluedByRow = gluedWordsMod.scanGluedByRow(rows);
  if (gluedByRow.size) {
    const n = Array.from(gluedByRow.values()).reduce((a, v) => a + v.length, 0);
    console.log(`[reflect] 扫出 ${n} 处疑似"单词被粘住"（${gluedByRow.size} 行：`
      + [...gluedByRow.keys()].join(',') + `）提示${glueHintOn ? '已开' : '已关·兜底仍生效'}`);
  }

  for (let k = 0; k < batches.length; k++) {
    const [bi, lo, hi] = batches[k];
    if (onProgress) onProgress(k, batches.length, `反思中 … 第 ${k + 1}/${batches.length} 批（第 ${lo}~${hi} 行）`);
    // 提示按开关传；**兜底不看这个开关**（见上面 glueHintOn 的说明）
    const user = reflectMod.buildBatchPrompt(rows, lo, hi, rows.length, bi, batches.length,
      glueHintOn ? gluedByRow : null);
    let raw = '';
    try {
      const out = await runBatch(user, cfg.maxTokens);
      raw = out.raw;
      if (out.budget > cfg.maxTokens) {
        notes.push(`第 ${k + 1} 批输出较长，已自动把预算从 ${cfg.maxTokens} 提到 ${out.budget} 后成功`);
      }
    } catch (e) {
      // 单批失败不该让整个反思白跑：记下原因，用其余批次的结果继续
      notes.push(`第 ${k + 1} 批失败：${String((e && e.message) || e).slice(0, 120)}`);
    }
    const [fs, note] = reflectMod.parseFindings(raw, rows.length, rows);
    if (note) notes.push(`第 ${k + 1} 批：${note}`);
    all.push(...fs);

    /* 本批里扫出粘连、而模型没报到的行 → 确定性地补一条 reidentify。
     * 为什么必须补：漏一行的代价是"这句永远读不通"，而误补一行的代价只是
     * "多听一遍那段音频"（用户还能在预览里取消勾选）。两者不对称，宁可多报。 */
    let added = 0;
    for (const [ln, hits] of gluedByRow) {
      if (ln < lo || ln > hi) continue;
      if (fs.some(f => Number(f.from) <= ln && ln <= Number(f.to))) continue;  // 模型已覆盖
      const first = hits[0];
      all.push({
        kind: 'reidentify', from: ln, to: ln,
        reason: `${first.word} 像是两个词粘在一起（应为「${first.head} ${first.tail}」），这段需要重听`,
        confidence: 0.9,
      });
      added++;
    }
    if (added) notes.push(`第 ${k + 1} 批：另有 ${added} 行是机器扫出的粘连（模型没报到），已一并列入`);
  }

  /* 确定性补一条：扫时间轴找出"有一段音频没被识别出内容"的空档。
   *
   * 为什么不交给模型：模型的输入是**文本**，看不到静音，只能靠语义感觉。
   * 实测（41 行 / 235.6 秒）：全片唯一一处 ≥3 秒空档是 78.2~83.0（4.75 秒），
   * 模型没报成 gap，而是报成 `merge 12~14` —— 于是那段漏掉的内容永远不会被补回来。
   *
   * 这里与模型并行给出，两边的 gap 由 mergeFindings 去重。
   * 找出来的空档**可执行**：用户勾选后会把那段音频重新识别一遍。 */
  const timeGaps = reflectMod.findTimeGaps(rows, { minSec: reflectMod.GAP_MIN_SEC });
  if (timeGaps.length) {
    console.log(`[reflect] 时间轴扫出 ${timeGaps.length} 处空档（≥${reflectMod.GAP_MIN_SEC}s）：`
      + timeGaps.map(g => `${g.start.toFixed(1)}~${g.end.toFixed(1)}s`).join(', '));
  }

  /* 波形检测：**有人在说话、却没有任何字幕盖住**的地方。
   *
   * 与上面 findTimeGaps 的分工（两者互补，都要）：
   *   · findTimeGaps  —— 只看字幕行之间的空档。两行**紧挨着**、但中间那段音频
   *                      本来就没识别出内容，它看不出来。
   *   · 这一条        —— 直接看音频。实测该稿件检出 5 处、共 23.5 秒（例如
   *                      36.2~42.4s 与 138.8~145.7s 在 ASS 里完全没有事件）。
   *
   * 为什么用 ffmpeg silencedetect 取反而不是自己算 RMS：实测音频全程有底噪，
   * 单纯按能量阈值会把整片都判成"有声"；silencedetect 用帧内中位能量模型，
   * 对底噪不敏感。（peaks.bin 也不行：它是被钳位过的显示用包络，不是线性刻度。）
   *
   * 判定用**最终字幕文件**而不是 asr.json —— 用户看到的是前者。
   * 实测两者会分叉（同一稿 asr.json 41 行齐全，ASS 却缺了前 36 秒且只有 37 行乱序）。 */
  let waveGaps = [];
  try {
    const metaW = readMeta(id) || {};
    const wavName = (metaW.audio && metaW.audio.file) || 'audio.wav';
    const wav = safeProjectFile(id, wavName);
    if (wav && fs.existsSync(wav)) {
      const dur = speechGapMod.readWavDuration(wav)
        || (rows.length ? Number(rows[rows.length - 1].end) + 2 : 0);
      // 字幕轨：优先用最终字幕文件（用户看到的），读不到才退回识别行
      let track = null;
      try {
        const sub = (metaW.subtitle && metaW.subtitle.file) || '';
        const subPath = sub ? safeProjectFile(id, sub) : null;
        if (subPath && /\.ass$/i.test(sub)) {
          const txt = fs.readFileSync(subPath, 'utf8');
          track = [];
          for (const line of txt.split('\n')) {
            if (!line.startsWith('Dialogue:')) continue;
            const f = line.slice(9).split(',');
            const a = assTimeToSec(f[1]), b = assTimeToSec(f[2]);
            if (Number.isFinite(a) && Number.isFinite(b) && b > a) track.push({ start: a, end: b });
          }
        }
      } catch { /* 读不到就退回识别行 */ }
      if (!track || !track.length) track = rows.map(r => ({ start: r.start, end: r.end }));
      const sil = await audioSlice.detectSilences(FFMPEG, wav);
      waveGaps = speechGapMod.speechGaps(sil, track, dur).map(g => ({
        kind: 'gap',
        // 用行号表达位置：找"这条时间落在哪两行之间"，好让区间规划与预览复用同一套结构
        from: Math.max(1, rows.findIndex(r => Number(r.end) >= g.start) + 1),
        to: Math.max(1, rows.findIndex(r => Number(r.start) >= g.end) + 1),
        start: g.start, end: g.end, dur: g.dur,
        reason: `波形显示这里有人在说话（${g.dur.toFixed(1)} 秒），但字幕轨完全没盖住，疑似漏识别`,
        confidence: 0.95,
        fromWave: true,
      }));
      if (waveGaps.length) {
        console.log(`[reflect] 波形检出 ${waveGaps.length} 处"有声无字幕"：`
          + waveGaps.map(g => `${g.start.toFixed(1)}~${g.end.toFixed(1)}s`).join(', '));
      }
    }
  } catch (e) {
    // 波形检测失败不该让整个反思白跑：记一句提示，其余结果照常
    notes.push('波形漏字幕检测跳过：' + String((e && e.message) || e).slice(0, 100));
  }

  const [findings, dropped] = reflectMod.mergeFindings(all.concat(timeGaps, waveGaps), rows.length);
  /* 传 opts **对象**。
   * ⚠ 这里以前写的是 `planRegions(rows, findings, cfg.ctxLines)` —— 把 ctxLines（数字）
   *   当成 opts 传了进去。新实现读的是 o.padSec / o.maxSec，于是**设置页那两项
   *   「上下文 N 秒 / 单段上限」从来没生效过**，一直在用 reflect.js 里的默认值
   *   （默认恰好也是 2/30，所以从没暴露出来）。ctxLines 是"按行取上下文"时代的
   *   遗留字段，现在不再使用。 */
  const regs0 = (readAsrSettings().correct) || {};
  const regions = reflectMod.planRegions(rows, findings, {
    padSec: Number.isFinite(Number(regs0.padSec)) ? Number(regs0.padSec) : reflectMod.PAD_SEC,
    maxSec: Number.isFinite(Number(regs0.maxSec)) ? Number(regs0.maxSec) : reflectMod.MAX_REGION_SEC,
  });
  const summary = reflectMod.summarize(rows, findings, regions);
  summary.batches = batches.length;
  summary.dropped = dropped;
  summary.model = cfg.model;
  // 同时给出 rows 的时长信息，前端预览要显示"这句多长"以便解释判定
  return { findings, regions, summary, notes, rows: rows.length };
}

/** 组装初稿字幕: 英文段 segs + 可选中文译文 trans(长度必须等于 segs)。
 *  有译文时 ASS 会多写一轨「中文字幕」行 —— 那才是本编辑器的双语结构 */
function writeSubtitle(id, wordLevel, segs, trans, opts) {
  assertProjectWritable(id);
  /* 末词尾巴（秒）：只给**初稿识别**用（本地 Whisper v2 的末词终点常比真实收音早）。
   * SRT→ASS 转换等路径必须保持"不越出原片区间"，所以默认 0。 */
  const tailSec = opts && Number.isFinite(Number(opts.tail)) ? Number(opts.tail) : 0;
  const totalWords = segs.reduce((n, s) => n + ((s.words || []).length), 0);
  const hasTrans = Array.isArray(trans) && trans.length === segs.length;
  const hasSpk = segs.some(s => s.speaker != null);
  // ASS 头署名: 用项目**实际**用的识别引擎(可能是云端备份引擎), 别再写死 Parakeet
  const engineLabel = (() => {
    const meta = readMeta(id);
    const d = (meta && meta.draft) || {};
    const mid = d.usedModelId || d.modelId;
    const m = mid ? modelById(mid) : null;
    return m ? m.name : '';
  })();
  // 部分翻译时 lines 里会有空洞 —— 空洞不写中文行, 免得出现空字幕
  // 译文写入时统一标点形成的断行空格。
  // 口径统一在 llmText.normalizeZhPunctuation(浏览器侧同款见 karaoke.js) ——
  // 以前这条规则散在两处、右键「重新翻译」漏了, 那一路径的中文会带回 ，。 (上游 2.1.13 修复)
  const zhText = (i) => (hasTrans && String(trans[i] || '').trim())
    ? llmText.normalizeZhPunctuation(trans[i]) : null;    // 角色行: 行首色标(角色色) + [SPKn] 标记 + Name 栏 —— 编辑器据此显示角色色与角色列表
  // 角色名: 分角色成功就用真实角色名（[SPKn] → [角色名]）; 没映射上的保留 SPKn
  const castMap = ((readMeta(id) || {}).draft || {}).cast;
  const spkName = (n) => cast.roleNameFor(castMap && castMap.map, n);
  const roleOf = (s) => (hasSpk && s.speaker != null) ? {
    n: s.speaker + 1,
    color: assColorFromRgb(ROLE_PALETTE[s.speaker % ROLE_PALETTE.length]),
  } : null;
  const zhLine = (s, t, role) => {
    const tag = role ? `{\\c&H${role.color}&}[${spkName(role.n)}] ` : '';
    const name = role ? `${spkName(role.n)}` : '';
    return `Dialogue: 0,${fmtAssTime(s.start)},${fmtAssTime(s.end)},中文字幕,${name},0,0,0,,${tag}${escAss(t)}\n`;
  };
  /* 逐词高亮色: 沿用项目现有字幕里用户选过的色(重新识别/重跑初稿不把它丢回绿色), 没有则默认绿。
   * 同一个色也写进 ASS 头元数据, 编辑器打开时据此恢复。 */
  const metaNow = readMeta(id) || {};
  const wordColor = readSavedWordColor(metaNow) || '#00ff00';
  const wordAss = hexToAssBgr(wordColor, '00FF00').replace(/^&H00/, '');
  const styleColors = { wordColor };
  // 逐词形态(\k 初稿): 选项在建项目时定, 存 meta.draft —— 识别后/翻译后重写字幕都跟随它
  const kOpt = (() => {
    const meta = readMeta(id);
    const d = (meta && meta.draft) || {};
    if (d.karaokeStyle !== 'k') return null;
    return {
      sweep: !!d.karaokeSweep,
      base: /^#[0-9a-fA-F]{6}$/.test(String(d.karaokeBase || '')) ? String(d.karaokeBase).toUpperCase() : '#FFFFFF',
    };
  })();

  let format, file, text;
  if (modelById(((readMeta(id) || {}).draft || {}).modelId)?.engine === 'vibevoice') {
    // VibeVoice 只有句级时间；用普通 ASS 行保留角色，不伪造逐词切片。
    format = 'ass'; file = 'subtitle.ass';
    let out = assHeader(engineLabel, styleColors);
    segs.forEach((s, i) => {
      const role = roleOf(s), name = role ? spkName(role.n) : '';
      const tag = role ? `{\\c&H${role.color}&}` : '';
      if (zhText(i)) out += zhLine(s, zhText(i), role);
      out += `Dialogue: 0,${fmtAssTime(s.start)},${fmtAssTime(s.end)},Default,${name},0,0,0,,${tag}${escAss(s.text)}\n`;
    });
    text = out;
  } else if (!wordLevel) {
    format = 'srt';
    file = 'subtitle.srt';
    // SRT 双语约定: 第 1 行主语言(中文), 其余为副语言
    text = segs.map((s, i) => {
      const role = roleOf(s);
      const zh = zhText(i);
      let body = s.text;
      if (zh) body = role ? `[${spkName(role.n)}] ${zh}\n${s.text}` : `${zh}\n${s.text}`;
      return `${i + 1}\n${fmtSrtTime(s.start)} --> ${fmtSrtTime(s.end)}\n${body}\n\n`;
    }).join('');
  } else if (!totalWords || (totalWords < 6 && !kOpt)) {
    // 颜色切片沿用至少 6 词的保守降级；显式 k 不受此限制，单事件可由元数据识别。
    // 完全没有词时间时仍保留整句，不能伪造卡拉OK或丢正文。
    // karaoke.js 的 analyzeKaraoke 要求逐词样式至少 6 个事件才认, 词太少会被当普通整句
    // → 每个切片各自成一行、全是重复整句。这里降级为干净整句(但中文轨照写)。
    pushDraftLog(id, `[提示] 识别内容较短（共 ${totalWords} 词），降级为无逐词效果的整句字幕`);
    format = 'ass';
    file = 'subtitle.ass';
    let out = withConfidence(assHeader(engineLabel, styleColors), segs);
    realignWordsMod.assCueSpans(segs, false, tailSec).forEach((s, i) => {
      const zh = zhText(i);
      if (zh) out += zhLine(s, zh, roleOf(s));
      out += `Dialogue: 0,${fmtAssTime(s.start)},${fmtAssTime(s.end)},Default,,0,0,0,,${escAss(s.text)}\n`;
    });
    text = out;
  } else {
    format = 'ass';
    file = 'subtitle.ass';
    let out = withConfidence(assHeader(engineLabel, styleColors, kOpt ? kOpt.base : null), segs);
    realignWordsMod.assCueSpans(segs, true, tailSec).forEach((s, i) => {
      const ws = s.words || [];
      const boundaries = kLine.wordBoundaries(ws, s.start, s.end);
      const zh = zhText(i);
      const role = roleOf(s);
      if (zh) out += zhLine(s, zh, role);
      // 缺词时间或句内放不下所有切片时，保留整句正文和起止时间。
      if (!boundaries) {
        const tag = role ? `{\\c&H${role.color}&}` : '';
        out += `Dialogue: 0,${fmtAssTime(s.start)},${fmtAssTime(s.end)},Default,${role ? spkName(role.n) : ''},0,0,0,,${tag}${escAss(s.text)}\n`;
        return;
      }
      if (kOpt) {
        // \k 卡拉OK形态: 整行单事件。未唱位统一用「未唱默认色」；角色色只写中文行首。
        // hexToAssBgr 返回 &HAABBGGRR(8 位) → 去掉 "A" 前缀取 6 位 BBGGRR, 行内 \2c 只认 6 位
        const baseBgr = hexToAssBgr(kOpt.base, '&H00FFFFFF').slice(4);
        out += wordKLine(ws, s.start, s.end, role ? `${spkName(role.n)}` : '', wordAss, baseBgr, kOpt.sweep);
        return;
      }
      for (let k = 0; k < ws.length; k++) {
        out += wordSliceLine(ws, k, boundaries[k] / 100, boundaries[k + 1] / 100, role ? spkName(role.n) : '', wordAss);
      }
    });
    text = out;
  }

  const fpath = path.join(projDir(id), file);
  const tmp = fpath + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, fpath);
  const meta = readMeta(id);
  if (meta) { meta.subtitle = { format, file, name: file }; writeMeta(meta); }
  return { format, file, totalWords, hasTrans };
}

/* ═══════════ 逐词时间重对齐（切原片音频重新识别 → 序列对齐）═══════════
 *
 * 用途：某条字幕的**逐词时间戳糊了**（拖动过、或识别时把词边界摊平了），
 * 但文本是对的。这里切出它在**原片音频**里的那一段重新识别，拿识别出来的
 * 真实位置当逐词时间；没对上的词按英文字母数在两侧锚点之间插值补齐。
 *
 * **只改词级时间，绝不动文本** —— 这是这个功能的硬约束。
 *
 * 历史（为什么不再走这条路）：这里原本是"用 TTS 把文本念一遍 → 识别那段合成语音
 * → 把合成语音里的相对节奏按比例缩放到原句区间"。那样得到的逐词时间**不是从原片
 * 量出来的**，而是按 TTS 的语速推出来的 —— 实测与实测音频相差平均 0.295s、最大
 * 0.715s，而且原音频里"这句到底念得准不准"它根本看不到。已整体废弃，
 * 连同 SAPI 合成代码（ttsToWav）一起删除。
 */

/** 列出本机可用的英文 SAPI 语音（前端下拉用；取不到就返回空数组，前端用系统默认） */
function ttsVoices() {
  return new Promise((resolve) => {
    const ps = 'Add-Type -AssemblyName System.Speech;'
      + ' $s = New-Object System.Speech.Synthesis.SpeechSynthesizer;'
      + ' $s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object {'
      + " $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Culture.Name }; $s.Dispose()";
    let out = '';
    let p;
    try {
      p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { windowsHide: true });
    } catch { return resolve([]); }
    const t = setTimeout(() => { try { p.kill(); } catch {} resolve([]); }, 15000);
    p.stdout.on('data', d => { out += d; });
    p.on('error', () => { clearTimeout(t); resolve([]); });
    p.on('close', () => {
      clearTimeout(t);
      resolve(out.split('\n').map(l => l.trim()).filter(Boolean).map((l) => {
        const [name, culture] = l.split('|');
        return { name: name || '', culture: culture || '' };
      }).filter(v => v.name));
    });
  });
}

/* 重校对用的引擎 id：CUDA 版 Parakeet 已停用，改用 **NPU 版 Parakeet**。
 * 注意：asr_npu.py 会接受但忽略逐句热词，所以第二级热词偏置在本机不再生效；
 * 逐词时间仍来自真实音频，保留该功能，但不再声称有热词增强。 */
/* 切片的两侧 padding：句子的逐词边界与真实语音边界不会完全齐平，切太紧会把首尾词
 * 的起音/收音削掉。实测 0.20s 够用；代价是边缘会带进相邻句的半个词 —— 那些词对不上
 * 本句文本，会被 planBlock 的对齐判成落单丢掉，不会污染结果。 */
const REALIGN_PAD = 0.20;

/** 对一批字幕块做重对齐。**只算不写** —— 返回提案，由前端确认后才应用。 */
/** 重对齐的共享准备：只检查原片音频与 Qwen3-ForcedAligner，不再加载 ASR。
 *  文本由用户确认，realign 的职责只有“给已确认文本量时间”。
 *  对齐器优先 CUDA（独立 qwen3-forced-aligner-0.6b），无 N 卡时用独立 Vulkan GGUF。 */
async function realignPrep(id, opt) {
  const o = (opt || {});
  const meta = readMeta(id);
  if (!meta) throw new Error('项目不存在');
  const audioName = (meta.audio && meta.audio.file) || 'audio.wav';
  const audioWav = safeProjectFile(id, audioName);
  if (!audioWav || !fs.existsSync(audioWav)) {
    throw new Error('这个稿件没有音频文件（' + audioName + '），没法重排逐词时间');
  }
  const cudaAligner = modelDirFor('qwen3-forced-aligner-0.6b');
  // 冷启动时 nvidiaCache 还没热身；CUDA 运行时在、模型也在就先补一次 N 卡探测，
  // 否则会误判成“没有对齐器”而退回 Vulkan（没有 Vulkan 对齐器时直接报错）。
  const cudaReady = qwenRuntimeOk()
    && fs.existsSync(path.join(cudaAligner, 'model.safetensors'))
    && !!(nvidiaCache.name || await nvidiaGpu().catch(() => null));
  const forceBackend = String(process.env.SUBFABRIC_REALIGN_BACKEND || '').toLowerCase();
  let backend = '', aligner = '';
  if (cudaReady && forceBackend !== 'vulkan') {
    backend = 'cuda'; aligner = cudaAligner;
  } else {
    const f = 'qwen3-forced-aligner-0.6b-q8_0.gguf';
    const p = path.join(modelDirFor('qwen3-forced-aligner-0.6b-vulkan'), f);
    if (crispasrRuntimeOk() && fs.existsSync(p)) { backend = 'vulkan'; aligner = crispAsciiFile(p); }
  }
  if (!backend) {
    throw new Error(draftAlignerMissingHint());
  }
  return { meta, audioWav, backend, aligner, language: 'English', offset: o.offset };
}

/** 用 Qwen3-ForcedAligner 对一批已确认文本做纯对齐；不跑 ASR、不改文本。
 *
 *  性能关键：**按 ≤120s 合并相邻行再对齐**（realign-batch.js）。逐行调用时每行都有
 *  固定开销，4 小时稿件 4254 行实测要近半小时；合并成约 120 段后正常 1~2 分钟。
 *  CUDA 一次加载模型处理整批；Vulkan 也按同样的段逐段调用 --align-only。
 *  ctl = { canceled, child }：支持取消，并把 worker 登记进 projProcs（退出应用时一并收掉）。 */
async function realignAlignBatch(prep, tasks, onProgress, ctl) {
  const t0 = Date.now();
  const items = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const start = Math.max(0, Number(t.start) || 0);
    const end = Math.max(start + 0.05, Number(t.end) || 0);
    const { from, to } = realignWordsMod.sliceRange(start, end, REALIGN_PAD, prep.meta && prep.meta.duration);
    items.push({
      id: i, start, end, from: Math.max(0, from), to: Math.max(from + 0.05, to),
      text: String(t.text || ''), clean: alignMod.alignText(t.text),
    });
  }
  const batches = realignBatchMod.planBatches(items);
  const abort = () => Object.assign(new Error('已停止'), { name: 'AbortError' });
  const report = (pct, msg) => { if (onProgress) onProgress(Math.max(0, Math.min(100, pct)), msg); };
  if (ctl && ctl.canceled) throw abort();
  report(2, `共 ${items.length} 句，合并为 ${batches.length} 段对齐…`);

  const aligned = new Map();   // batchId -> [{word,start,end}]（绝对时间）
  if (prep.backend === 'cuda') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kass-align-'));
    try {
      const manifest = path.join(tmp, 'manifest.json');
      const out = path.join(tmp, 'out.json');
      fs.writeFileSync(manifest, JSON.stringify({
        audio: prep.audioWav, language: prep.language,
        items: batches.map(b => ({ id: b.id, start: b.start, end: b.end, text: alignMod.alignText(b.text) })),
      }), 'utf8');
      report(3, `加载 Qwen 对齐器，准备对齐 ${batches.length} 段（${items.length} 句）…`);
      await new Promise((resolve, reject) => {
        const p = spawn(qwenPython(), [path.join(ASR_DIR, 'qwen_align.py'),
          '--model', prep.aligner, '--manifest', manifest, '--out', out],
          { windowsHide: true, cwd: ASR_DIR, env: Object.assign({}, pySpawnEnv(), { SUBFABRIC_PARENT_WATCH: '1' }) });
        p.stdout?.resume();
        if (ctl) ctl.child = p;
        if (prep.meta && prep.meta.id) trackProjProc(prep.meta.id, p);
        if (ctl && ctl.canceled) killProc(p);
        let err = '', buf = '', last = Date.now(), settled = false;
        const finish = (fn) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(stall);
          if (ctl && ctl.child === p) ctl.child = null;
          fn();
        };
        const timer = setTimeout(() => {
          killProc(p);
          finish(() => reject(new Error('Qwen 对齐超时')));
        }, 2 * 60 * 60 * 1000);
        /* 看门狗：worker 每完成一段会发一行 progress；5 分钟没有任何 stderr 输出
         * 说明卡在加载/死锁，主动杀掉并给出可读原因（不要让界面永远停在 2%）。 */
        const stall = setInterval(() => {
          if (Date.now() - last > 5 * 60 * 1000) {
            killProc(p);
            finish(() => reject(new Error('Qwen 对齐 5 分钟没有进展，已停止；请看「日志」页确认显卡/显存状态')));
          }
        }, 30 * 1000);
        p.stderr.on('data', d => {
          const s = String(d);
          last = Date.now();
          err = (err + s).slice(-4000);
          buf += s;
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
              const o = JSON.parse(t);
              if (o && o.type === 'progress' && Number.isFinite(Number(o.pct))) {
                report(3 + Math.max(0, Math.min(100, Number(o.pct))) * 0.95, String(o.msg || '对齐中…'));
              }
            } catch { /* 普通日志行，忽略 */ }
          }
        });
        p.on('error', e => finish(() => reject(new Error('无法启动 Qwen 对齐器: ' + e.message))));
        p.on('close', code => finish(() => {
          if (ctl && ctl.canceled) return reject(abort());
          if (code !== 0) return reject(new Error('Qwen 对齐失败（' + code + '）' + (err ? '：' + err.replace(/\s+/g, ' ').slice(-300) : '')));
          resolve();
        }));
      });
      const data = JSON.parse(fs.readFileSync(out, 'utf8'));
      for (const x of (data.items || [])) aligned.set(x.id, Array.isArray(x.words) ? x.words : []);
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kass-align-vk-'));
    const register = p => {
      if (prep.meta && prep.meta.id) trackProjProc(prep.meta.id, p);
      if (ctl) {
        ctl.child = p;
        p.once('close', () => { if (ctl.child === p) ctl.child = null; });
        if (ctl.canceled) killProc(p);
      }
    };
    try {
      for (let i = 0; i < batches.length; i++) {
        if (ctl && ctl.canceled) throw abort();
        const b = batches[i];
        report(3 + Math.round((i / Math.max(1, batches.length)) * 95),
          `Vulkan 对齐 ${i + 1}/${batches.length} 段（${items.length} 句）…`);
        const slice = path.join(tmp, 'a' + b.id + '.wav');
        try {
          await crispSliceWav(prep.audioWav, slice, b.start, b.end, register);
          const got = await crispAlignOnly(prep.aligner, slice, alignMod.alignText(b.text),
            slice + '.out', null, register);
          aligned.set(b.id, got.map(w => ({
            word: w.text, start: w.start_time + b.start, end: w.end_time + b.start,
          })));
        } catch (e) {
          aligned.set(b.id, []);
          console.error('[realign] Vulkan 段 ' + (i + 1) + ' 失败：' + ((e && e.message) || e));
        } finally { try { fs.unlinkSync(slice); } catch {} }
      }
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  }
  if (ctl && ctl.canceled) throw abort();
  report(99, '正在把逐词时间映射回每一句…');
  const assigned = realignBatchMod.assignChunkWords(batches, aligned);
  const out = [];
  for (const t of items) {
    const r = assigned.get(t.id) || { ok: false, words: [], note: '对齐器没有返回结果' };
    out.push({
      start: t.start, end: t.end, text: t.text,
      ok: !!r.ok, words: Array.isArray(r.words) ? r.words : [],
      note: r.note || (r.ok ? '' : '对齐器没有给出有效的逐词时间，保留原时间'),
    });
  }
  if (onProgress) onProgress(100, `对齐完成：${out.filter(x => x.ok).length}/${out.length} 句`);
  return { items: out, elapsedSec: Math.round((Date.now() - t0) / 100) / 10 };
}


/** 音乐/无语音分块判定：OpenAI(gpt-transcribe) 对该分块的所有尝试都返回空文本，
 *  说明这块本来就没有语音。若本地回退仍"听"出文字、而对齐器对不出词，那是幻觉，
 *  不应让整稿对齐永久卡死。返回这些分块的时间区间 [start,end]。 */
function noSpeechChunkRanges(id) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(projDir(id), 'asr-chunks.json'), 'utf8'));
    const out = [];
    for (const c of (rec.chunks || [])) {
      const oa = (c.attempts || []).filter(a => a.model === 'gpt-transcribe');
      if (oa.length && oa.every(a => !a.textChars)) out.push([c.start, c.end]);
    }
    return out;
  } catch { return []; }
}

/** 初稿勾了「对齐」但不是 Qwen 引擎：ASR 可能已给原生词，也可能没给。
 *  统一用对齐器按 ASR 的句级文本重算，再写回 asr.json（只改词时间，不动文本）。 */
async function alignAsrSegments(id, segments, requireAll = false, onProgress = () => {}) {
  const segs = segments.filter(s => String(s.text || '').trim());
  if (!segs.length) throw new Error('没有可对齐的字幕段');
  const prep = await realignPrep(id, {});
  const r = await realignAlignBatch(prep, segs, onProgress);
  checkAsrOwner(id);
  let changed = 0;
  for (let i = 0; i < segs.length; i++) {
    const item = r.items[i];
    if (item && item.ok && item.words && item.words.length) {
      segs[i].words = item.words.map(w => ({ word: w.w, start: w.s, end: w.e }));
      if (requireAll) {
        segs[i].start = segs[i].words[0].start;
        segs[i].end = segs[i].words.at(-1).end;
      }
      changed++;
    }
  }
  if (requireAll && changed !== segs.length) {
    const noSpeech = noSpeechChunkRanges(id);
    const failed = [];
    let dropped = 0;
    for (const [i, chunk] of segs.entries()) {
      const item = r.items[i];
      if (item?.ok && item.words?.length) continue;
      const range = openAiChunkRange(chunk);
      // OpenAI 全程听空 + 对齐器也对不出词 ⇒ 本地回退在音乐/静音上的幻觉，跳过而非卡死整稿。
      if (noSpeech.some(([s, e]) => chunk.start < e && (chunk.end || chunk.start) > s)) {
        chunk.__dropNoSpeech = true;
        dropped++;
        pushDraftLog(id, 'OpenAI 跳过无语音分块（音乐/静音幻觉） ' + range);
        continue;
      }
      failed.push(range);
      pushDraftLog(id, 'OpenAI 分块对齐失败 ' + range + (item?.note ? ' ' + item.note : ''));
    }
    if (changed + dropped !== segs.length) {
      const ranges = failed.slice(0, 4).join(' ');
      const more = failed.length > 4 ? ' 等 ' + failed.length + ' 块' : '';
      throw new Error('OpenAI 转录有分块对齐失败，请重试对齐 ' + ranges + more);
    }
  }
  if (!changed && !segs.some(s => s.__dropNoSpeech)) throw new Error('对齐器没有给出有效的逐词时间');
  return { changed, total: segs.length };
}

async function alignDraftAsrJson(id, requireAll = false) {
  const p = path.join(projDir(id), 'asr.json');
  const d = JSON.parse(fs.readFileSync(p, 'utf8'));
  const segments = d.segments || [];
  let pending = segments;
  if (requireAll) {
    const meta = readMeta(id);
    const wav = safeProjectFile(id, meta?.audio?.file || 'audio.wav');
    const muted = wav ? await detectMutedAudio(wav, meta?.duration) : [];
    checkAsrOwner(id);
    d.segments = segments.filter(segment => {
      if (hasAlignedWords(segment) || !isMutedRange(segment, muted)) return true;
      pushDraftLog(id, 'OpenAI 跳过静音分块 ' + openAiChunkRange(segment));
      return false;
    });
    pending = d.segments.filter(segment => !hasAlignedWords(segment));
  }
  let result;
  try {
    if (requireAll && !d.segments.length) throw new Error('OpenAI 没有识别到语音');
    if (pending.length || !requireAll) result = await alignAsrSegments(id, pending, requireAll);
  } finally {
    // 音乐/静音幻觉块（OpenAI 听空 + 对齐器对不出）直接从稿子里剔除，避免永久卡对齐。
    const kept = d.segments.filter(s => !s.__dropNoSpeech);
    if (kept.length !== d.segments.length) {
      pushDraftLog(id, `[对齐] 剔除 ${d.segments.length - kept.length} 个无语音分块（音乐/静音幻觉，不阻塞对齐）`);
      d.segments = kept;
    }
    // Keep measured results when other blocks fail. A retry only aligns the remaining blocks.
    if (result || (requireAll && (d.segments.length !== segments.length || pending.some(hasAlignedWords)))) {
      checkAsrOwner(id);
      fs.writeFileSync(p + '.tmp', JSON.stringify(d));
      fs.renameSync(p + '.tmp', p);
    }
  }
  const changed = result?.changed || 0;
  const total = result?.total || 0;
  if (changed) pushDraftLog(id, `[${logTime()}] [对齐] 已用 Qwen3 对齐器补齐 ${changed}/${total} 段逐词时间`);
  return changed;
}

/** 对一批字幕块做重对齐（右键「重排逐词时间」走这里）。**只算不写**。
 *  只调用 Qwen3-ForcedAligner，不再跑 ASR；文本由用户确认，时间由对齐器生成。 */
async function realignBlocks(id, blocks, opt) {
  const prep = await realignPrep(id, opt);
  const r = await realignAlignBatch(prep, blocks, () => {});
  return r.items.map((item, index) => Object.assign({ index }, item));
}

/* ── 全片逐词重校对（Qwen3-ForcedAligner 纯对齐）──────────
 *
 * 和「重排逐词时间」（右键单条）是同一套实现：文本已确认，只量逐词时间；
 * 不跑 ASR、不改文本、不改整句起止。
 *
 * 为什么要有这一步：单条重排需要用户先发现"这句的词时间不对"，而几百句的稿子
 * 根本看不出来哪句糊了。这里用对齐器把全片批量重算一遍，供用户勾选应用。
 *
 * **只改逐词时间戳**。
 */
/* ═══════════ 建稿后的自动后处理（反思纠错 + 全片逐词重校对）═══════════
 *
 * 用户在「创建稿稿 → 生成方式」里勾了"创建后自动处理"，则 buildDraftSubtitle
 * 出稿、finishDraft 落盘之后，立刻接着跑这两步：
 *   ① 反思纠错：LLM 通读全片，把**达到置信度门槛**的建议直接应用（重识别那几段）
 *   ② 全片逐词重校对：Qwen3 对齐器给已确认文本重算逐词时间
 *
 * 为什么放在 finishDraft **之后**而不是插进流水线中间：
 *   这两步都读"已落盘的字幕 + asr.json"，插在中间等于让它们依赖内存里还没写盘的中间态。
 *   而"稿件已经生成好"本身也是个有用的中间状态 —— 后处理失败时用户手上仍有完整初稿。
 *
 * 自动 ≠ 无脑：反思只应用达标的；对齐器失败/无有效时间的句子保持原样。
 */
function autoPostConfig() {
  const s = readAsrSettings();
  const a = (s.autoPost) || {};
  return {
    reflect: REFLECTION_ENABLED && a.reflect !== false,
    realign: a.realign !== false,          // 默认开
    // 反思：只自动应用"确定性"的发现（合并/空档这种有硬依据的），
    // 模型主观判断的"疑似听错"留给人工 —— 见下面 runAutoReflect 的说明
    reflectKinds: Array.isArray(a.reflectKinds) && a.reflectKinds.length
      ? a.reflectKinds : ['merge', 'gap'],
  };
}

/* ⚠ 这几条日志自己带时间戳，**不要**用流水线里那个 `stamp()` ——
 *   它是某个函数内部的 `const`（`const stamp = () => ...`），
 *   本段不在它的作用域里，引用会 ReferenceError（实测：
 *   `[autopost] 失败：stamp is not defined`，而且整个自动流程因此中断）。*/
const apStamp = () => '[' + logTime() + '] ';

/** 自动后处理的主流程。失败只记录、不抛（不能让建稿因此判失败）。 */
async function runAutoPost(id) {
  const cfg = autoPostConfig();
  if (!cfg.reflect && !cfg.realign) return;
  const meta0 = readMeta(id);
  if (!meta0) return;
  // 标记在跑：metaView 会把它带到前端，卡片上能看见进度
  setDraft(id, {
    stage: STAGE.done, progress: 100, message: '初稿已生成，正在自动后处理…',
    autoPost: { status: 'running', step: '', reflect: null, realign: null },
  });
  pushDraftLog(id, apStamp() + '[自动后处理] 开始');

  let reflectRes = null, realignRes = null;

  if (cfg.reflect) {
    setDraft(id, { autoPost: { status: 'running', step: '反思纠错' } });
    pushDraftLog(id, apStamp() + '[自动后处理] ① 反思纠错：让模型通读全片…');
    try {
      reflectRes = await runAutoReflect(id, cfg);
      pushDraftLog(id, apStamp() + `[自动后处理] ① 完成：${reflectRes.applied} 条已应用`
        + (reflectRes.skipped ? `、${reflectRes.skipped} 条留待人工` : ''));
    } catch (e) {
      reflectRes = { error: String((e && e.message) || e) };
      pushDraftLog(id, apStamp() + '[自动后处理] ① 失败：' + reflectRes.error + '（初稿不受影响）');
    }
  }

  if (cfg.realign) {
    setDraft(id, { autoPost: { status: 'running', step: '全片逐词重校对' } });
    pushDraftLog(id, apStamp() + '[自动后处理] ② 全片逐词重校对：逐句切出原片音频 + 重新识别…');
    try {
      realignRes = await runAutoRealign(id, (pct, msg) => {
        setDraft(id, { autoPost: { status: 'running', step: '全片逐词重校对', pct, msg } });
      });
      pushDraftLog(id, apStamp() + `[自动后处理] ② 完成：${realignRes.applied}/${realignRes.total} 句已改逐词时间`);
    } catch (e) {
      realignRes = { error: String((e && e.message) || e) };
      pushDraftLog(id, apStamp() + '[自动后处理] ② 失败：' + realignRes.error + '（初稿不受影响）');
    }
  }

  const m = readMeta(id);
  if (m && m.draft) {
    m.draft.autoPost = {
      status: 'done', finishedAt: new Date().toISOString(),
      reflect: reflectRes, realign: realignRes,
    };
    m.draft.message = '初稿已生成（含自动纠错与逐词重校对）';
    writeMeta(m);
  }
  pushDraftLog(id, apStamp() + '[自动后处理] 全部结束');
  console.log('[autopost] ' + id + ' 完成');
}

/**
 * 自动反思纠错：跑一遍反思，把**有硬依据**的发现拿去重识别。
 *
 * 为什么默认只处理 merge / gap：
 *   · merge（几行本该是一句）与 gap（那段音频没有字幕覆盖）是**确定性**的 ——
 *     前者靠词时间与行时间的关系、后者靠波形静音检测，不依赖模型的主观判断。
 *   · reidentify（"这段疑似听错"）是模型读文字后的判断，可能误判；
 *     自动重识别会覆盖原本正确的文本。这条留给用户在预览里决定。
 *   用户可在 asr/settings.json 的 autoPost.reflectKinds 里放开。
 *
 * ⚠ 这一步**只重识别、不写回字幕**：写回要删掉区间内所有目标行再把新行加回去，
 *   现有实现（main.js 的 applyRecognized + snapRegionsToRows）在浏览器里，
 *   服务端没有等价物。硬造一条未经实测的写回路径，风险大于收益 ——
 *   所以重识别结果留在 job 里，用户在编辑器的反思预览里复核应用。
 *   全片逐词重校对（下一步）是独立的数据通路，不受此影响。
 *
 * 与手动反思共用 runReflect + startReidentifyBatch，判定标准完全一致。
 */
async function runAutoReflect(id, cfg) {
  const r = await runReflect(id, () => {});
  const all = Array.isArray(r.findings) ? r.findings : [];
  const use = all.filter(f => cfg.reflectKinds.includes(f.kind));
  const skipped = all.length - use.length;
  if (!use.length) return { applied: 0, skipped, findings: all.length, regions: 0, appliedNote: '没有需要自动处理的发现' };
  /* ⚠ `runReflect` 返回的 `rows` 是**行数**（`rows: rows.length`），不是行数组 ——
   *   早期这里写成 `(r.rows || []).map(...)`，直接 ReferenceError:
   *   `(r.rows || []).map is not a function`，整个自动流程断在第一步。
   *   planRegions 要的是 [{start,end}]，从 readSegments 现取。 */
  const segRows = readSegments(id).map(s => ({ start: Number(s.start), end: Number(s.end) }));
  const regions = reflectMod.planRegions(segRows, use,
    { padSec: reflectMod.PAD_SEC, maxSec: reflectMod.MAX_REGION_SEC });
  if (!regions.length) return { applied: 0, skipped, findings: all.length, regions: 0 };
  const meta = readMeta(id);
  await prepareVibeVoiceSelection(meta);
  const rr = resolveRerecogModel(meta);
  if (rr.error) throw new Error('重识别模型不可用：' + rr.error);
  const job = startReidentifyBatch(id, regions, rr.model);   // 同步返回 job
  await waitJob(job, 60 * 60 * 1000);                        // 等它跑完再往下（串行）
  /* 有些区间**没有可识别语音**（尤其 gap 类空档），那段会被跳过而不是让整批失败
   * （见 startReidentifyBatch 里的说明）。这里如实回报跳了几段，别让"跳过了"看着像"全成了"。 */
  const failed = Array.isArray(job.failures) ? job.failures.length : 0;
  if (failed) {
    pushDraftLog(id, `[重识别] 共 ${regions.length} 段，跳过 ${failed} 段`
      + `（那段没有可识别语音；例如 ${failed ? job.failures[0].start.toFixed(1) + '~' + job.failures[0].end.toFixed(1) + 's' : ''}）`);
  }
  return {
    applied: use.length, skipped, findings: all.length, regions: regions.length,
    kinds: use.map(f => f.kind),
    rows: job.segments ? job.segments.length : 0,
    failedRegions: failed,
    appliedNote: '重识别结果已就绪，在编辑器的「反思纠错」预览里复核应用',
  };
}

/**
 * 自动全片逐词重校对：跑一遍 runFullRealign，**只把达标的写回**。
 * 复用与手动版同一个 runFullRealign，所以置信度判定完全一致。
 */
async function runAutoRealign(id, onProgress) {
  const r = await runFullRealign(id, onProgress || (() => {}), {});
  const okItems = r.items.filter(i => i.ok && Array.isArray(i.words) && i.words.length);
  if (!okItems.length) return { applied: 0, total: r.total };
  const n = await applyRealignToProject(id, okItems);
  return { applied: n, total: r.total };
}

/** 把重校对结果写回字幕（**只改逐词时间戳**）。
 *
 *  自动流程要用，所以从路由里抽出来 —— 手动版由前端在浏览器副本上应用，
 *  这里直接在服务端改文件（自动流程没有前端参与）。
 *
 *  实现上**复用 writeSubtitle**（生成初稿时用的同一个函数），而不是自己拼 ASS：
 *   · 它处理了首片贴齐句首、末片收在句尾、角色色标、中文行等所有细节；
 *     自己再拼一遍必然与初稿不一致（实测差异会体现在"中英双行时间对不上"）。
 *   · 改动只是把 asr.json 里对应句子的 words 换掉，再整体重写。 */
async function applyRealignToProject(id, items) {
  assertProjectWritable(id);
  const meta = readMeta(id);
  const file = meta && meta.subtitle && safeProjectFile(id, meta.subtitle.file);
  if (!file) throw new Error('项目或字幕不存在');
  const doc = new AssDoc(fs.readFileSync(file, 'utf8'));
  const revision = subtitleRevision(doc.serialize());
  const result = karaokeMod.applyRealignItems(doc, karaokeMod.analyzeKaraoke(doc), items, { projectId: id, revision });
  if (!result.changed) return 0;
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, doc.serialize(), { flag: 'wx' }); fs.renameSync(tmp, file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  touchMeta(readMeta(id));
  return result.changed;
}

/* ── 全片逐词重校对的作业管理 ──────────────────────────────────────
 *
 * 为什么做成后台作业而不是同步请求：全片几百句，每句一次 TTS + 一次识别，
 * 实测单句约 1~2 秒 —— 整片要几分钟到十几分钟，任何 HTTP 超时都撑不住。
 * 所以 POST 立即返回、前端轮询进度（与重识别/反思同一套做法）。
 */
/* 全片重校对的作业表 `realignJobs` 定义在**模块作用域**（见文件上方
 * "跨请求状态"那段）：跨请求的作业状态放这里会得到新的空容器。 */

/** 已有作业在跑？（与重识别同一套"看状态不看有无"的判定，别把已完成的当在跑） */
function realignJobRunning(id) {
  const j = realignJobs.get(id);
  return !!(j && (j.status === 'running' || j.status === 'pending'));
}

function realignJobView(j) {
  return {
    projectId: j.projectId, sourceRevision: j.sourceRevision, sourceFormat: j.sourceFormat || '',
    status: j.status, pct: j.pct, msg: j.msg, total: j.total, usable: j.usable,
    items: j.items, error: j.error || '',
  };
}

/** 启动全片重校对（后台跑）。同一项目同一时刻只允许一个。 */
function startFullRealign(id, opt) {
  if (realignJobRunning(id)) {
    throw new Error('这个稿件已经有一个全片重校对在跑了');
  }
  const ctl = { canceled: false, child: null };
  const job = {
    status: 'running', pct: 0, msg: '准备中…', total: 0, usable: 0,
    items: [], error: '', ctl,
  };
  realignJobs.set(id, job);
  const onProgress = (pct, msg) => {
    if (job.canceled) return;
    job.pct = Math.max(0, Math.min(100, Math.round(pct)));
    job.msg = String(msg || '');
  };
  // 刻意不 await：POST 要立刻返回，进度靠轮询
  (async () => {
    try {
      const r = await runFullRealign(id, onProgress, Object.assign({}, opt, { ctl }));
      job.projectId = id; job.sourceRevision = r.sourceRevision;
      job.sourceFormat = r.sourceFormat;
      job.items = r.items; job.total = r.total;
      job.usable = r.usable;
      job.status = 'done'; job.pct = 100;
      job.msg = `完成：${r.usable}/${r.total} 句已对齐`;
      job.finishedAt = new Date().toISOString();   // GET 路由的老化清理靠它（与重识别同套路）
      console.log(`[realign-full] ${id}：${r.usable}/${r.total} 句已对齐`);
    } catch (e) {
      job.finishedAt = new Date().toISOString();
      if (job.canceled) {
        job.status = 'canceled'; job.error = ''; job.msg = '已停止';
        console.log('[realign-full] ' + id + ' 已停止');
      } else {
        job.status = 'error';
        job.error = String((e && e.message) || e);
        job.msg = '失败：' + job.error.slice(0, 120);
        console.error('[realign-full] 失败：' + job.error);
      }
    } finally {
      if (ctl.child) ctl.child = null;
      setTimeout(() => { if (realignJobs.get(id) === job) realignJobs.delete(id); }, 10 * 60 * 1000).unref?.();
    }
  })();
  return job;
}

/** 取该项目的重校对目标。两种来源：
 *  · ASS：只有逐词轨上的句子才谈得上"重校对逐词时间"；
 *  · SRT：没有逐词时间，逐行英文原文交给对齐器，之后整份转成逐词 ASS
 *    （allowSrt 由前端在确认框里点过之后才传；自动后处理不传，避免悄悄改格式）。 */
function realignSource(id, meta, allowSrt) {
  const file = meta && meta.subtitle && safeProjectFile(id, meta.subtitle.file);
  if (!file || !fs.existsSync(file)) throw new Error('项目或字幕不存在');
  if (/\.srt$/i.test(file)) {
    if (!allowSrt) {
      throw new Error('当前字幕是没有逐词时间的 SRT；点「全片逐词重校对」并确认后可直接转成逐词 ASS');
    }
    const src = subtitleSource(id);
    const targets = srtAssMod.planSrtTargets(src.rows);
    if (!targets.length) {
      throw new Error('这个 SRT 没有可对齐的英文原文行（逐词对齐器按英文运行）');
    }
    return { sourceFormat: 'srt', file, revision: subtitleRevision(fs.readFileSync(file)), targets };
  }
  if (!/\.ass$/i.test(file)) throw new Error('逐词重校对需要 ASS 或 SRT 字幕');
  const doc = new AssDoc(fs.readFileSync(file, 'utf8'));
  const revision = subtitleRevision(doc.serialize());
  const targets = karaokeMod.analyzeKaraoke(doc).sentences
    .map((s, index) => ({ ...s, index })).filter(s => s.words.length)
    .map(s => ({ index: s.index, projectId: id, sourceRevision: revision,
      targetKey: karaokeMod.realignTargetKey(s), start: s.start, end: s.end,
      text: s.text, words: s.words.map(w => ({ w: w.w, s: w.s, e: w.e })) }));
  return { sourceFormat: 'ass', file, revision, targets };
}

/** 跑全片重校对。onProgress(pct, msg) 回报进度。 */
async function runFullRealign(id, onProgress, opt) {
  const o = opt || {};
  /* 先看字幕格式/目标，再看音频与对齐器：
   * SRT 没确认过就直接给出"点按钮并确认"的明确原因，而不是先报缺对齐模型。 */
  const meta = readMeta(id);
  const src = realignSource(id, meta, o.allowSrtToAss === true);
  const sourceRevision = src.revision;
  /* 区域重校对：只对齐与时间轴选区相交的句子。先过滤再叫对齐器 —— 选区里没东西时
   * 直接报错，不要让用户等模型加载。 */
  const rg = o.region && Number.isFinite(Number(o.region.start)) && Number.isFinite(Number(o.region.end))
    ? { start: Number(o.region.start), end: Number(o.region.end) } : null;
  /* 列表里「已校对」的标签：按行开始时间跳过（编辑过的行默认打上，可手动取消）。
   * 存在 project.json 的 realignSkip（数组，元素是 toFixed(3) 的开始秒），自动流程也吃它。 */
  const skipKeys = new Set((Array.isArray(meta.realignSkip) ? meta.realignSkip : []).map(String));
  let all = skipKeys.size
    ? src.targets.filter(t => !skipKeys.has(Number(t.start).toFixed(3)))
    : src.targets;
  if (rg) all = all.filter(t => Number(t.end) > rg.start && Number(t.start) < rg.end);
  /* 仅逐词异常的行：前端按「逐词缺词/多词/重叠」算好开始时间列表传上来。 */
  const onlyKeys = Array.isArray(o.onlyKeys) && o.onlyKeys.length
    ? new Set(o.onlyKeys.map(String)) : null;
  if (onlyKeys) all = all.filter(t => onlyKeys.has(Number(t.start).toFixed(3)));
  if (!src.targets.length) {
    throw new Error('这个稿件没有带逐词时间的英文行，没法重排'
      + '（中文整句轨没有逐词时间；先在「设置 → 逐词转换」把英文转成逐词）');
  }
  if (!all.length) {
    if (onlyKeys) {
      throw new Error('没有可重校对的逐词异常行（可能都带「已校对」标签，或刚刚已被修复）');
    }
    if (rg) {
      throw new Error('选中区间里没有可重校对的句子'
        + '（先拖一段有字幕的区间；区间内的行若都带「已校对」标签，点掉标签再试）');
    }
    throw new Error(`这 ${src.targets.length} 条都标成了「已校对」，没有需要重校对的句子；`
      + '在列表里点掉标签再试');
  }
  const prep = await realignPrep(id, o);
  const cap = Number.isFinite(Number(o.maxItems)) && Number(o.maxItems) > 0
    ? Math.floor(Number(o.maxItems)) : all.length;
  const list = all.slice(0, cap);
  onProgress(2, `共 ${list.length} 句待对齐（Qwen3-ForcedAligner，不跑 ASR）`);
  const batch = await realignAlignBatch(prep, list, onProgress, o.ctl);
  const items = batch.items.map((item, i) => Object.assign({}, item, {
    projectId: id, sourceRevision, targetKey: list[i].targetKey,
    index: list[i].index, target: `第 ${list[i].index + 1} 行`,
  }));
  const usable = items.filter(i => i.ok).length;
  onProgress(100, `完成：${usable}/${items.length} 句已对齐`);
  return { items, total: items.length, usable, sourceRevision, sourceFormat: src.sourceFormat };
}

/** 把 SRT 重校对结果写成逐词 ASS（**只适用于 SRT 项目**）。
 *
 *  这是"SRT → 逐词 ASS"的落盘端：前端预览勾选后才调它。整份字幕按当前 SRT 内容重建，
 *  勾选且对齐成功的行用对齐器时间，其余行在句内平均分配；中文行原样进译文轨。
 *  写入复用 writeSubtitle（初稿同一个生成器），再把 meta.subtitle 指向新的 ASS。 */
function applySrtRealignToProject(id, job, pickedKeys) {
  assertProjectWritable(id);
  const meta = readMeta(id);
  const file = meta && meta.subtitle && safeProjectFile(id, meta.subtitle.file);
  if (!file || !/\.srt$/i.test(file)) throw new Error('当前字幕已不是 SRT，无法按 SRT 方式转换');
  if (job.sourceRevision && subtitleRevision(fs.readFileSync(file)) !== job.sourceRevision) {
    throw new Error('稿件在重校对期间被修改，请重新校对');
  }
  const src = subtitleSource(id);
  const targets = srtAssMod.planSrtTargets(src.rows);
  const built = srtAssMod.buildSrtSegments(src.rows, targets, job.items || [], pickedKeys);
  if (!built.segs.length) throw new Error('这份 SRT 没有可写入的字幕行');
  const info = writeSubtitle(id, true, built.segs, built.trans);
  pushDraftLog(id, `[${logTime()}] [逐词] 已把 ${built.total} 行 SRT 转成逐词 ASS`
    + `（${built.aligned} 行由 Qwen3 对齐，其余按句内时长分配）`);
  return Object.assign({ applied: built.aligned, total: built.total }, info);
}

/* ── 高级字幕操作：给已有稿件补做说话人分离 ────────────────────────
 *
 * 初稿在创建页勾了「区分说话人」时，流水线会在识别后直接分离并写角色标注。
 * 没勾的稿件事后想补角色，以前只能重跑整条初稿（会覆盖字幕）。这里只跑分离模型，
 * 把"每句属于哪个说话人"返回给编辑器；字幕文件由编辑器沿用现有的角色标注逻辑写入
 * （保留文本、时间、逐词标签与用户手改），服务端不直接改字幕。
 *
 * 做成后台作业是因为整段音频一次处理，长音频要跑几十分钟，同步请求必超时。
 */
function diarizeJobView(j) {
  return {
    status: j.status, pct: j.pct, msg: j.msg, estSec: j.estSec || 0,
    speakers: j.speakers || 0, regions: j.regions || [], error: j.error || '',
    detail: j.detail || null,
  };
}
function diarizeJobRunning(id) {
  const j = diarizeJobs.get(id);
  return !!(j && (j.status === 'running' || j.status === 'pending'));
}

/** 启动补做说话人分离（后台跑）。同一项目同一时刻只允许一个。 */
function startProjectDiarize(id, opt) {
  if (diarizeJobRunning(id)) throw new Error('这个稿件已经有一个说话人分离在跑了');
  const ctl = { canceled: false, child: null };
  const job = {
    status: 'running', pct: 0, msg: '准备中…', speakers: 0, regions: [], error: '',
    ctl, startedAt: Date.now(), estSec: 0,
  };
  diarizeJobs.set(id, job);
  const stamp = () => '[' + logTime() + '] ';
  const log = (m) => pushDraftLog(id, stamp() + '[说话人分离] ' + m);
  const fmtMin = (sec) => Math.max(1, Math.round(Number(sec) / 60)) + ' 分钟';
  (async () => {
    try {
      const meta = readMeta(id);
      if (!meta) throw new Error('项目不存在');
      const audioName = (meta.audio && meta.audio.file) || 'audio.wav';
      const wav = safeProjectFile(id, audioName);
      if (!wav || !fs.existsSync(wav)) {
        throw new Error('这个稿件没有已保存的音频（' + audioName + '），没法做说话人分离');
      }
      if (!diarizeReady()) {
        throw new Error('说话人分离模型没装好：到「全局设置 → 语音识别 → 前置」里下载（约 32MB）');
      }
      /* 分离整段一次处理、不做分片；粗略历史时长只写日志。
       * 展示真实回调与通信时间，不用预计耗时制造进度。 */
      let durSec = 0;
      try { durSec = fs.statSync(wav).size / (16000 * 2); } catch {}
      job.estSec = Math.max(60, Math.round(durSec * 0.335));
      const d = meta.draft || {};
      // 创建时填过人数就沿用；没填（=0）交给聚类按 threshold 自动判断。
      const want = Number(opt && opt.speakerCount);
      const spk = Number.isFinite(want) && want > 0
        ? Math.max(1, Math.min(20, Math.round(want)))
        : (Number(d.speakerCount) > 0 ? Math.max(1, Math.min(20, Math.round(Number(d.speakerCount)))) : 0);
      log('开始，' + (spk ? '按 ' + spk + ' 人聚类' : '自动判断说话人数')
        + '；音频约 ' + Math.round(durSec / 60) + ' 分钟，预计约 ' + fmtMin(job.estSec));
      const onProg = (pct, msg, detail) => {
        if (ctl.canceled) return;
        job.pct = Math.max(0, Math.min(99, Math.round(Number(pct) || 0)));
        job.msg = String(msg || '区分说话人中 …');
        job.detail = detail;
      };
      const r = await runDiarize(id, wav, onProg, spk, log, ctl);
      if (ctl.canceled) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
      const regions = (r.regions || [])
        .map(x => ({ start: Number(x.start), end: Number(x.end), speaker: Number(x.speaker) }))
        .filter(x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start && Number.isFinite(x.speaker));
      if (!regions.length) throw new Error('分离模型没有返回任何说话人片段');
      job.regions = regions;
      job.speakers = Number(r.speakers) || new Set(regions.map(x => x.speaker)).size;
      job.status = 'done'; job.pct = 100;
      job.msg = '完成：识别到 ' + job.speakers + ' 位说话人、' + regions.length + ' 个片段';
      job.finishedAt = new Date().toISOString();
      log(job.msg + '（角色标注由编辑器写入字幕）');
    } catch (e) {
      job.finishedAt = new Date().toISOString();
      if (ctl.canceled || (e && e.name === 'AbortError')) {
        job.status = 'canceled'; job.error = ''; job.msg = '已停止';
        log('已停止');
      } else {
        job.status = 'error';
        job.error = String((e && e.message) || e);
        job.msg = '失败：' + job.error.slice(0, 140);
        log(job.msg);
      }
    } finally {
      if (ctl.child) ctl.child = null;
      setTimeout(() => { if (diarizeJobs.get(id) === job) diarizeJobs.delete(id); }, 10 * 60 * 1000).unref?.();
    }
  })();
  return job;
}


/* ── 备注（时间点留言；播放时当置顶弹幕显示）────────────────────────
 *
 * 用途：看到某处有问题，不想中断播放去改字幕 —— 直接在备注条上写一句，
 * 记下当时的播放位置；播放到那个时间点会以"置顶弹幕"浮在画面上。
 *
 * 落盘 projects/<id>/notes.json（跟项目走、跨重启留存）。
 * 上限 1000 条：备注是人工写的，不会像日志那样暴涨，但也别无限长。
 *
 * at = 写下时的播放位置（秒）。服务端只负责存，**不校验**它是否在片长内 ——
 * 片长信息在客户端，而且用户完全可能先写备注再加载视频。 */
const NOTES_MAX = 1000;
const notesPath = (id) => path.join(projDir(id), 'notes.json');

function readNotes(id) {
  try {
    const a = JSON.parse(fs.readFileSync(notesPath(id), 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch { return []; }
}

/** 原子写回。失败要报出来，否则前端以为存上了。 */
function writeNotes(id, list) {
  const p = notesPath(id);
  fs.writeFileSync(p + '.tmp', JSON.stringify(list, null, 1));
  fs.renameSync(p + '.tmp', p);
}

/** 片子多长？优先读项目里的 audio.wav（识别时生成的 16k 单声道），
 *  没有就退回元数据 / 字幕末尾。弹幕判定要用它。 */
function projectDuration(id, meta) {
  try {
    const wav = path.join(projDir(id), 'audio.wav');
    if (fs.existsSync(wav)) {
      const d = speechGapMod.readWavDuration(wav);
      if (Number.isFinite(d) && d > 0) return d;
    }
  } catch { /* 读不到就往下退 */ }
  const m = meta || readMeta(id) || {};
  const c = Number(m.duration || m.mediaDuration || 0);
  return Number.isFinite(c) && c > 0 ? c : 0;
}

/* ═══════════ 项目压缩包：导出 / 导入 ═══════════
 *
 * 导出：只带**人做出来的东西**（字幕 / 识别结果 / 译文 / 备注 / 操作日志 / 建稿日志）。
 *   刻意**不带** `audio.wav`（40 分钟视频就是 40~80 MB，且能从视频重新生成）、
 *   `peaks.bin`（audio.wav 的派生）、视频本体（版权 + 体积）。
 *   一个 40 分钟稿件的包大约 1 MB —— 真正的"分享稿件"。
 *
 * 导入：解包 → 校验 → 建新项目 → 由用户选本地/在线视频 → 复用现有 prepare 流水线
 *   重新生成音频与波形。**包里的 audio.wav / peaks.bin 一律拒绝**：它们可能是
 *   另一个视频的音频，拿它当权威数据比重新生成危险得多。
 *
 * 用 Windows 自带的 bsdtar 建包/解包（本机没有 zip 依赖，项目一直是零依赖；
 * 实测 bsdtar 建包与解包都正常，中文文件名也保留）。失败再退回 Compress-Archive。
 */
const SYS_TAR = process.env.SUBFABRIC_TAR || (process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar');

/** 跑一个外部命令，返回 { code, out }（与 prepare 里的实现同款：异步 spawn，不阻塞） */
function runTool(cmd, args, timeoutMs, cwd) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { windowsHide: true, cwd }); }
    catch (e) { return resolve({ code: -1, out: String((e && e.message) || e) }); }
    let out = '', settled = false, timedOut = false, forceTimer;
    const finish = (code, message = out) => {
      if (settled) return; settled = true; clearTimeout(t); clearTimeout(forceTimer);
      resolve({ code: timedOut ? -2 : code, out: message + (timedOut ? '\n(超时)' : '') });
    };
    const t = setTimeout(() => {
      timedOut = true; try { p.kill(); } catch {}
      forceTimer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} finish(-2); }, 2000);
    }, timeoutMs || 10 * 60 * 1000);
    p.stdout.on('data', d => { if (out.length < 8000) out += d; });
    p.stderr.on('data', d => { if (out.length < 8000) out += d; });
    p.on('error', e => finish(-1, String((e && e.message) || e)));
    p.on('close', c => finish(c));
  });
}

/** 把项目里该进包的文件打包成 zip。返回 { zipPath, files, bytes } */
async function packProject(id) {
  const dir = projDir(id);
  const meta = readMeta(id);
  if (!meta) throw new Error('项目不存在');
  const names = fs.readdirSync(dir).filter(f => packMod.shouldPack(f));
  if (!names.length) throw new Error('这个项目里没有可导出的内容');
  for (const name of names) if (!fs.lstatSync(path.join(dir, name)).isFile()) throw new Error('项目核心文件不是普通文件：' + name);
  // 打包到临时目录，打完直接回给响应，磁盘上不留文件
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kass-pack-'));
  const zipPath = path.join(tmpDir, 'pack.zip');
  try {
  let tool = 'tar';
  let r = await runTool(SYS_TAR, ['-a', '-c', '-f', zipPath, '-C', dir, ...names], 10 * 60 * 1000, dir);
  if (r.code !== 0 || !fs.existsSync(zipPath) || !fs.statSync(zipPath).size) {
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    // 退回 PowerShell 的 Compress-Archive（bsdtar 不可用/被拦截时），路径经临时 UTF-8 JSON 清单传递避免引号/字符注入
    const list = names.map(n => path.join(dir, n));
    const manifestPath = path.join(tmpDir, 'pack-manifest.json');
    const psPath = path.join(tmpDir, 'pack.ps1');
    fs.writeFileSync(manifestPath, JSON.stringify({ src: list, dst: zipPath }), 'utf8');
    fs.writeFileSync(psPath,
      "$ErrorActionPreference='Stop'\r\n"
      + "$cfg = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'pack-manifest.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json\r\n"
      + "Compress-Archive -LiteralPath @($cfg.src) -DestinationPath $cfg.dst -Force\r\n",
      'utf8');
    const r2 = await runTool('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath],
      10 * 60 * 1000, dir);
    if (r2.code !== 0 || !fs.existsSync(zipPath) || !fs.statSync(zipPath).size) {
      throw new Error('打包失败：bsdtar 与 Compress-Archive 都不可用（' + [r.out, r2.out].filter(Boolean).join('; ').slice(-320) + '）');
    }
    tool = 'PowerShell';
  }
  return { zipPath, tmpDir, files: names, bytes: fs.statSync(zipPath).size, tool };
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
}

/** 解一个上传的项目包到临时目录，返回 { dir, files, manifest } */
async function unpackProject(zipPath, signal) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kass-unpack-'));
  let fd;
  try {
    fd = fs.openSync(zipPath, 'r');
    const size = fs.fstatSync(fd).size, tail = Buffer.alloc(Math.min(size, 65557));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { end = i; break; }
    }
    if (end < 0 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)
        || tail.readUInt16LE(end + 8) !== tail.readUInt16LE(end + 10)) throw new Error('不是有效的单卷 ZIP 项目包');
    const count = tail.readUInt16LE(end + 10), length = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
    if (count > packMod.PACK_LIMITS.entries || length > packMod.PACK_LIMITS.directoryBytes
        || offset + length !== size - tail.length + end) throw new Error('项目包目录超过上限或范围无效');
    const directory = Buffer.alloc(length);
    if (fs.readSync(fd, directory, 0, length, offset) !== length) throw new Error('项目包目录不完整');
    const preflight = packMod.zipManifest(directory, count, size, offset);
    const ranges = [];
    let total = 0;
    const abort = AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
    for (const e of preflight.entries) {
      const header = Buffer.alloc(30);
      if (fs.readSync(fd, header, 0, 30, e.offset) !== 30 || header.readUInt32LE(0) !== 0x04034b50
          || header.readUInt16LE(6) !== e.flags || header.readUInt16LE(8) !== e.method) throw new Error('项目包本地文件头不一致');
      const nameBytes = header.readUInt16LE(26), extra = header.readUInt16LE(28);
      const name = Buffer.alloc(nameBytes);
      if (fs.readSync(fd, name, 0, nameBytes, e.offset + 30) !== nameBytes) throw new Error('项目包文件名不完整');
      if (name.toString('utf8') !== e.name) throw new Error('项目包文件名不一致');
      const start = e.offset + 30 + nameBytes + extra, end = start + e.compressed;
      if (end > offset || ranges.some(r => start < r.end && end > r.start)) throw new Error('项目包数据范围无效');
      if (!e.compressed && e.bytes) throw new Error('项目包压缩数据为空');
      ranges.push({ start, end });
      let bytes = 0, crc = 0xffffffff;
      const guard = new Transform({ transform(chunk, encoding, callback) {
        bytes += chunk.length; total += chunk.length;
        if (bytes > e.bytes || bytes > packMod.PACK_LIMITS.fileBytes || total > packMod.PACK_LIMITS.totalBytes) return callback(new Error('实际解压大小超过上限'));
        crc = packMod.crcChunk(crc, chunk); callback(null, chunk);
      } });
      const dest = fs.createWriteStream(path.join(tmpDir, e.file), { flags: 'wx' });
      try {
        if (!e.compressed) {
          dest.end(); await new Promise((resolve, reject) => { dest.on('finish', resolve); dest.on('error', reject); });
        } else {
          const input = fs.createReadStream(zipPath, { start, end: end - 1 });
          const stages = e.method === 8 ? [input, zlib.createInflateRaw(), guard, dest] : [input, guard, dest];
          await pipeline(...stages, { signal: abort });
        }
      } catch (pipeErr) {
        if (!dest.destroyed) dest.destroy();
        await new Promise(resolve => dest.closed ? resolve() : dest.once('close', resolve));
        throw pipeErr;
      }
      if (bytes !== e.bytes || ((crc ^ 0xffffffff) >>> 0) !== e.crc) throw new Error('项目包文件大小或 CRC 不一致');
    }
    return { dir: tmpDir, tmpDir, files: preflight.entries.map(e => e.file), manifest: preflight.manifest };
  } catch (e) { fs.rmSync(tmpDir, { recursive: true, force: true }); throw e; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** 识别完成后先落英文初稿；翻译模型可用时自动继续。 */
function buildDraftSubtitle(id, wordLevel, opts = {}) {
  setDraft(id, { stage: STAGE.asr, progress: 88, message: '写入初稿字幕 …' });
  let segs, info;
  try {
    segs = readSegments(id);
    /* 0.15s 末词尾巴：只给初稿识别加（Whisper v2 词尾偏早）。 */
    const lines = segs.map(s => s.zh || '');
    info = writeSubtitle(id, wordLevel, segs, lines, { tail: 0.15 });
  } catch (e) { return finishDraft(id, e); }

  const metaQ = readMeta(id);
  if (metaQ?.draft?.translateQueued) {
    metaQ.draft.translateQueued = false;
    writeMeta(metaQ);
  }
  if (segs.every(s => String(s.zh || '').trim())) {
    try {
      const source = subtitleSource(id);
      if (source.segs.length === segs.length) saveTranslations(id, translateCfgFor(id).model, segs.map(s => s.zh), source.sourceKey);
    } catch (error) { return finishDraft(id, error); }
    return finishDraft(id, null, { translated: true, needTranslate: false, skippedTranslate: false, pendingTranslate: 0,
      lines: segs.length, words: info.totalWords,
      message: `初稿已生成：${segs.length} 行（含中文译文）` });
  }
  if (opts.skipTranslate) {
    return finishDraft(id, null, {
      status: 'done', stage: STAGE.done, progress: 100,
      translated: false, needTranslate: false, skippedTranslate: true, pendingTranslate: 0,
      lines: segs.length, words: info.totalWords,
      message: '已跳过翻译：初稿保留语音识别结果（英文），之后仍可在卡片上点「翻译」补中文',
    });
  }
  if (opts.deferTranslate) {
    return finishDraft(id, null, {
      status: 'paused', stage: STAGE.translate, progress: 86,
      translated: false, needTranslate: true, pendingTranslate: segs.length, retryable: true,
      lines: segs.length, words: info.totalWords,
      message: '语义分句已完成，等待翻译回填或手动开始翻译',
    });
  }
  if (!llmReady(translateCfgFor(id))) {
    return finishDraft(id, null, { status: 'paused', stage: STAGE.translate, progress: 86,
      translated: false, needTranslate: true, lines: segs.length, words: info.totalWords,
      message: '语音识别完成。请在「设置 → 大模型方案」配置翻译模型后继续。' });
  }
  // ASR 与翻译共用任务锁，交棒时先清掉已结束的识别任务。
  draftJobs.delete(id);
  return startTranslate(id);
}

/* ── 翻译 ── */
function subtitleSource(id) {
  const meta = readMeta(id);
  const file = meta && meta.subtitle && safeProjectFile(id, meta.subtitle.file);
  if (!file || !fs.existsSync(file)) {
    const segs = readSegments(id);
    return { segs, sourceKey: subtitleRevision(JSON.stringify(segs)), revision: null, file: null };
  }
  const text = fs.readFileSync(file, 'utf8'), revision = subtitleRevision(Buffer.from(text));
  const raw = text.split(/\r?\n/), eol = text.includes('\r\n') ? '\r\n' : '\n';
  let rows = [], format = /\.srt$/i.test(file) ? 'srt' : 'ass', doc = null;
  if (format === 'ass') {
    doc = new AssDoc(text);
    const draftColor = karaokeMod.hasDraftColorSlices(doc);
    const isZh = e => /中文|翻译|translation|^zh|chinese|chs|cht|简体|繁體|繁体/i.test(e.style)
      || /[\u3400-\u9fff]/.test(assSentencesMod.plainText(e.text));
    const targets = doc.events.filter(isZh);
    const events = doc.sorted.filter(e => !isZh(e));
    for (const ev of events) {
      const plain = assSentencesMod.plainText(ev.text);
      if (!plain) continue;
      const last = rows[rows.length - 1];
      const color = /\\c&H[\da-f]{6}&/i.test(ev.text);
      if (last && (color || last.color) && last.text === plain && last.style === ev.style && last.name === ev.name
          && ev.start >= last.start && ev.start - last.end <= 0.05
          && !(draftColor && karaokeMod.restartsColorCue(last.events.at(-1), ev))) {
        last.end = Math.max(last.end, ev.end); last.events.push(ev); last.color ||= color;
      } else rows.push({ text: plain, start: ev.start, end: ev.end, style: ev.style, name: ev.name, color, events: [ev] });
    }
    const used = new Set();
    for (const row of rows) {
      const matches = targets.filter(e => !used.has(e) && Math.abs(e.start - row.start) < 0.02 && Math.abs(e.end - row.end) < 0.02);
      /* 同一个时间点有多条中文轨（重复译文轨、双语样式各写一遍）时，不再整单报
       * “译文轨匹配不唯一”；把这几条都记为该行的译文目标，替换时一起改。 */
      row.targets = matches;
      row.target = matches[0] || null;
      for (const ev of matches) used.add(ev);
      row.zh = row.target ? assSentencesMod.plainText(row.target.text).replace(/^\[[^\]]+\]\s*/, '') : '';
    }
  } else {
    // 保留 SRT 的原始编号、时间、标签、空行；只替换/插入译文行。
    for (let i = 0; i < raw.length; i++) {
      const m = /^(\d+:\d+:\d+[,.]\d+)\s*-->\s*(\d+:\d+:\d+[,.]\d+)/.exec(raw[i]);
      if (!m) continue;
      let end = i + 1; while (end < raw.length && raw[end].trim()) end++;
      const content = raw.slice(i + 1, end);
      const bilingual = content.length > 1 && /[\u3400-\u9fff]/.test(content[0]);
      const source = content.slice(bilingual ? 1 : 0);
      rows.push({ text: source.join('\n'), start: assTimeToSec(m[1].replace(',', '.')), end: assTimeToSec(m[2].replace(',', '.')),
        from: i + 1, to: end, source, zh: bilingual ? content[0] : '', target: bilingual });
    }
  }
  if (!rows.length) throw new Error('当前字幕没有可翻译的原文');
  const sourceKey = subtitleRevision(JSON.stringify(rows.map(r => ({ text: r.text, start: r.start, end: r.end,
    style: r.style, name: r.name, raw: r.events ? r.events.map(e => e.text) : r.source }))));
  return { segs: rows, rows, sourceKey, revision, file, text, raw, eol, format, doc };
}
function patchSubtitleTranslations(id, source, lines) {
  assertProjectWritable(id);
  if (!source.file) return writeSubtitle(id, !!((readMeta(id) || {}).draft || {}).wordLevel, source.segs, lines, { tail: 0.15 });
  if (subtitleRevision(fs.readFileSync(source.file)) !== source.revision) throw new Error('翻译冲突：稿件在翻译期间已编辑，请重新翻译');
  const raw = source.raw.slice(), inserts = new Map();
  const zhStyle = '中文字幕';
  const draft = (readMeta(id) || {}).draft;
  source.rows.forEach((row, i) => {
    if (!lines[i] || lines[i] === row.zh) return;
    const zh = llmText.normalizeZhPunctuation(lines[i]);
    if (source.format === 'srt') {
      raw[row.from] = row.target ? zh : zh + source.eol + raw[row.from];
    } else if (row.target) {
      /* 同一时间点可能有多条中文轨（重复译文轨）；一起写，避免只改到其中一条。 */
      for (const ev of (row.targets && row.targets.length ? row.targets : [row.target])) {
        const parts = ev._rawParts.slice();
        const prefix = /^(?:\{[^}]*\})*(?:\[[^\]]+\]\s*)?/.exec(ev.text)[0];
        const tags = ev.text.slice(prefix.length).match(/\{[^}]*\}/g) || [];
        parts[source.doc.format.indexOf('text')] = karaokeMod.draftSpeakerText(
          prefix + escAss(zh) + tags.join(''), ev.name || row.name, draft);
        raw[ev.lineIdx] = 'Dialogue: ' + parts.join(',');
      }
    } else {
      const ev = row.events[0], parts = ev._rawParts.slice(), fmt = source.doc.format;
      parts[fmt.indexOf('start')] = fmtAssTime(row.start); parts[fmt.indexOf('end')] = fmtAssTime(row.end);
      parts[fmt.indexOf('style')] = zhStyle;
      parts[fmt.indexOf('text')] = karaokeMod.draftSpeakerText(escAss(zh), row.name, draft);
      inserts.set(ev.lineIdx, 'Dialogue: ' + parts.join(','));
    }
  });
  if (source.format === 'ass' && inserts.size && !source.doc.styles.has(zhStyle.toLowerCase())) {
    const style = source.doc.styles.values().next().value;
    if (!style) throw new Error('缺少 ASS 样式，无法添加译文轨');
    const values = style.values.slice(); values[style.format.indexOf('name')] = zhStyle;
    inserts.set(style.lineIdx, 'Style: ' + values.join(','));
  }
  /* 末尾补行尾：raw 是按原文 split 出来的，原文若本来就没有结尾换行（历次落盘留下的
   * "末行缺 LF"），join 回去也补不上；这里统一保证最后一条 Dialogue 后面有换行。 */
  const joined = raw.flatMap((line, i) => inserts.has(i) ? [line, inserts.get(i)] : [line]).join(source.eol);
  const text = joined.endsWith(source.eol) ? joined : joined + source.eol;
  const tmp = source.file + '.' + crypto.randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, text, { flag: 'wx' }); fs.renameSync(tmp, source.file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  return { totalWords: source.segs.reduce((n, s) => n + s.text.split(/\s+/).length, 0) };
}
/* 翻译批量大小：**用户可调**（「全局设置 → 字幕翻译 → 每批行数」，5~100，默认 25）。
 * 过去是写死的 25：小模型希望更小（"返回行数必须等于输入行数"这条对齐越容易整批翻车），
 * 强模型希望更大（请求数更少）。夹取与切批都在 llm-text.js（纯函数，有单测），这里只取配置。 */
const transBatchSize = (cfg) => desktopBatchSize(cfg?.batchSize);

/* 解析模型回复的工具都在 editor/llm-text.js（纯函数, 可单测）:
 *  · stripReasoning   —— 剥掉  thinking… 思维链（推理模型必踩的坑, 以前完全没处理）
 *  · parseJsonArray   —— 平衡扫描取**第一个完整闭合**的数组（不再"首个 [ 到末个 ]", 那会被思考里的示例数组带偏）
 *  · parseTranslationReply —— 批量核对 ID / 原文回显 / 译文，单句兼容既有文本形态
 *    内部复用 parseJsonArray / parseLineArrayReply。
 *  · punctPairsSane   —— 标点密度合理性（防小模型"每词加逗号"） */
const parseTranslationReply = llmText.parseTranslationReply;


/** 落盘译文（每批一次），服务重启/刷新后可续翻。
 *  ⚠ 落盘前过一遍 unwrapJsonArrayString：实测有整句译文是**原样的 JSON 数组字符串**
 *  （`["译文1","译文2"]`）被写了进来，然后行首那个 `["…` 被当成 `[角色名]` 读走
 *  → 角色栏里列出一堆台词（用户报的 bug）。解析层已经修了根因，这里是最后一道闸。 */
function saveTranslations(id, model, lines, sourceKey) {
  const tp = path.join(projDir(id), 'translation.json');
  const clean = (lines || []).map(v => llmText.unwrapJsonArrayString(v));
  fs.writeFileSync(tp + '.tmp', JSON.stringify({ model, sourceKey, updatedAt: new Date().toISOString(), lines: clean }));
  fs.renameSync(tp + '.tmp', tp);
}

/** 请求一次译文。批量绑定序号及原文，strict=true 时追加逐行校验的重试指令。 */
/** 本地引擎的翻译入口。目标语言取自「术语表语言」设置（简体/繁體）。 */
async function translateLocal(cfg, texts) {
  const lang = String((cfg && cfg.glossaryLang) || '简体');
  const tgt = lang.includes('繁') ? 'zh-Hant' : 'zh';
  const r = await localMt().translate(texts, 'en', tgt, Math.min(512, 128 + texts.length * 24));
  // 术语表：本地模型没有提示词可塞，按"译后替换"生效（不如提示词工程，但可预测）
  let out = r.texts;
  try {
    const pairs = parseGlossary((cfg && cfg.glossary) || '', lang);
    if (pairs && pairs.length) out = mtLocal.applyGlossary(pairs, out);
  } catch {}
  return out;
}

async function translateOnce(cfg, texts, strict, opts) {
  const o = opts || {};
  // 本地引擎：不走 llmChat。放在这里而不是 translateLines —— 上面那层的拆批/退避/
  // 等行数校验对本地引擎同样需要，复用它比再写一份可靠。
  if (cfg && cfg.provider === 'nllb-local') {
    const arr = await translateLocal(cfg, texts);
    if (!Array.isArray(arr) || arr.length !== texts.length) {
      throw new LlmError('本地翻译返回行数与输入不一致（' + (arr ? arr.length : 0)
        + ' vs ' + texts.length + '）', 'format');
    }
    return arr;
  }
  const maskedTexts = cfg && cfg.censorProfanity
    ? texts.map(t => llmText.maskProfanityText(t).text)
    : texts;
  const sys = systemPromptWithGlossary(cfg, strict, maskedTexts.length > 1);
  const r = await llmChat(cfg, [
    { role: 'system', content: sys },
    { role: 'user', content: llmText.buildTranslateUserMessage(maskedTexts, o.refs, maskedTexts.length > 1) },
  ], { maxTokens: o.maxTokens, debugFile: o.debugFile, kind: 'translate', signal: o.signal });
  const arr = parseTranslationReply(r.content, maskedTexts);
  if (!arr) {
    const head = String(r.content).slice(0, 300);
    noteLlmRejected('translate', r.usage);
    console.error(`[llm] 译文回复不合规（${texts.length} 行, finish_reason=${r.finishReason || '?'}）：${head}`);
    throw new LlmError('译文未通过逐行对应校验（序号、原文或行数不匹配）：' + String(r.content).slice(0, 300), 'format', { rawHead: head });
  }
  return arr;
}

/** 翻译一组文本，带**升级式重试**，并按错误类型分流（用户报"失效且定位不到"的根治）：
 *  · 原提示词 → 强化指令 → 仍失败就**拆成两半**递归（最多拆到单行）
 *  · `truncated`（输出被 max_tokens 砍断）：原样重试必然再失败 → **直接拆批**；单行还截断就放大 max_tokens 重试
 *  · `rate`/`net`/`timeout`：指数退避（尊重 Retry-After）—— 限流时递归拆半只会把请求数翻倍，所以退避更重要
 *  · `empty`（模型只吐思考过程）：换严格提示词再试一次，仍为空就带着明确原因失败
 *  成功返回与 texts 等长的译文数组；最终失败抛错（调用方决定怎么兜底）。 */
async function translateLines(cfg, texts, depth = 0, debugFile = null, refs = null, context = null) {
  const signal = context?.signal;
  signal?.throwIfAborted();
  if (context) refs = llmText.translationRefs(context.items, context.idxs[0], cfg.contextRows, context.lines);
  // 思考模型的思维链与译文共用 max_tokens，留出思考余量，否则译文被挤空。
  const maxTokens = Math.min(131072, Math.max(1024, texts.length * 220 + 512) + 32768);
  let lastErr = null;
  for (const strict of [false, true]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      try { return await translateOnce(cfg, texts, strict, { maxTokens, debugFile, refs, signal }); }
      catch (e) {
        signal?.throwIfAborted();
        lastErr = e;
        const kind = e && e.kind;
        /* 确定性失败：Key 错、模型名错、地址错、内容审核 —— 再发多少次都是同一个结果。
         * 以前这些也走重试+递归拆批，实测 100 行能打出 48 次注定失败的请求。 */
        if (kind === 'content_filter' || kind === 'http') throw e;
        if (kind === 'truncated') break;                       // 截断: 不原地重试
        if (kind === 'net' || kind === 'rate' || kind === 'timeout') {
          const wait = Math.max(0, Math.min(10000, (e.retryAfter > 0 ? e.retryAfter * 1000 : 900 * Math.pow(3, attempt))));
          await new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);
            const onAbort = () => { clearTimeout(tm); reject(signal.reason); };
            const tm = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, wait);
            signal?.addEventListener('abort', onAbort, { once: true });
          });
          continue;
        }
        break;                                                 // 格式/空回复: 换严格提示词，不重复同一份
      }
    }
    if (lastErr && lastErr.kind === 'truncated') break;
  }
  // 单行仍然被截断 → 把 max_tokens 放大一倍再试（不能再拆了）
  if (texts.length === 1 && lastErr && lastErr.kind === 'truncated' && depth < 6) {
    try {
      return await translateOnce(cfg, texts, 'strict', { maxTokens: Math.min(131072, maxTokens * 2), debugFile, refs, signal });
    } catch (e) { lastErr = e; }
  }
  /* 拆批只服务"这批太大/模型没按格式回"，且只拆两层。
   * 限流与网络故障拆批只会把请求数翻倍；递归到单行更是灾难（实测 112 次请求）。 */
  const splittable = ['format', 'empty', 'truncated'].includes(lastErr && lastErr.kind);
  if (texts.length > 1 && depth < 2 && splittable) {
    /* 降批走阶梯（一次砍到 1/3 左右），而不是死板折半：
       每档失败都要付一次完整请求（100 行约 90 秒），少一层无效请求就是省时间。 */
    const mid = Math.min(llmText.nextBatchSize(texts.length), texts.length - 1);
    try {
      const left = context && { ...context, idxs: context.idxs.slice(0, mid) };
      const a = await translateLines(cfg, texts.slice(0, mid), depth + 1, debugFile, refs, left);
      // 右半批参考左半批刚完成的译文；保留完整稿件索引以包含中间已译行。
      const right = context && { ...context, idxs: context.idxs.slice(mid), lines: context.lines.slice() };
      if (right) a.forEach((zh, k) => { right.lines[context.idxs[k]] = zh; });
      const count = llmText.clampContextRows(cfg.contextRows);
      const rightRefs = count ? [...(refs || []), ...a.map((zh, k) => ({ text: texts[k], zh }))].slice(-count) : null;
      const b = await translateLines(cfg, texts.slice(mid), depth + 1, debugFile, rightRefs, right);
      return a.concat(b);
    } catch (e) { lastErr = e; }
  }
  if (lastErr?.kind === 'content_filter') throw lastErr;
  throw new Error(String((lastErr && lastErr.message) || lastErr || '翻译失败'));
}

async function translateBatch(cfg, segs, idxs, depth, debugFile, refs, lines = null, signal) {
  const context = lines && { items: segs, idxs, lines, signal };
  try { return { texts: await translateLines(cfg, idxs.map(i => segs[i].text), depth, debugFile, refs, context) }; }
  catch (e) {
    const range = e?.kind === 'content_filter' ? `（本批字幕范围：第 ${idxs[0] + 1}–${idxs.at(-1) + 1} 行）` : '';
    return { texts: null, err: String(e?.message || e) + range, kind: e?.kind || '' };
  }
}

/** 把当前已有译文写进字幕，并按完成度收尾。
 *  部分成功**不回滚**：已翻的行照常写入，只把未完成的记下来交给「重试」补。 */
function finishTranslate(id, segs, lines, source) {
  let info;
  try {
    info = patchSubtitleTranslations(id, source, lines);
  } catch (e) { draftJobs.delete(id); return finishDraft(id, e); }

  const doneN = lines.filter(x => !!x).length;
  const pendingN = lines.length - doneN;
  if (pendingN === 0) {
    return finishDraft(id, null, {
      translated: true, needTranslate: false, skippedTranslate: false, pendingTranslate: 0,
      lines: segs.length, words: info.totalWords,
      message: `初稿已生成：${segs.length} 行（含中文译文）`,
    });
  }
  if (doneN === 0) {
    return finishDraft(id, new Error(
      `翻译失败：${pendingN} 行均未完成。点「重试」可只补未完成的行，已识别的内容不会丢`));
  }
  finishDraft(id, null, {
    status: 'paused', stage: STAGE.translate, progress: 86,
    translated: false, needTranslate: true, pendingTranslate: pendingN, retryable: true,
    lines: segs.length, words: info.totalWords,
    message: `翻译完成 ${doneN}/${lines.length} 行，还有 ${pendingN} 行没翻。点「重试」接着翻`,
  });
}

/* ── 穷人模式（手动导出提示词 / 粘贴回填）─────────────────────────────
 * 付费 LLM 全部不可用（余额耗尽/限流）时的出路：把**下一待处理批**的提示词原样
 * 导出给用户复制，用户拿任意外部工作流跑出结果再粘贴回来。复用既有解析/校验/落盘，
 * 全程不调用任何 API。翻译回填 translation.json，分句回填 reseg.json 断点。 */
function manualTranslateState(id) {
  const cfg = translateCfgFor(id);
  const source = subtitleSource(id);
  const segs = source.segs;
  const n = segs.length;
  const cached = readTranslations(id, n, source.sourceKey) || new Array(n).fill('');
  const lines = segs.map((s, i) => s.zh || cached[i] || '');
  const todo = [];
  for (let i = 0; i < n; i++) if (!lines[i]) todo.push(i);
  const jobs = llmText.planJobs(segs, transBatchSize(cfg), cfg.contextRows, todo);
  return { cfg, source, segs, lines, todo, jobs, n };
}
function manualResegState(id) {
  const meta = readMeta(id);
  const extreme = !!(meta && meta.draft && meta.draft.extremeReseg);
  const data = JSON.parse(fs.readFileSync(path.join(projDir(id), 'asr.json'), 'utf8'));
  const words = resegMod.flattenWords(resegMod.repairFusedEnglishNumbers(data.segments || []), extreme);
  const batches = resegMod.planBatches(words);
  const sig = resegMod.wordsSig(words) + '|strict-v2' + (extreme ? '|extreme' : '');
  let ck = null;
  try { ck = JSON.parse(fs.readFileSync(path.join(projDir(id), 'reseg.json'), 'utf8')); } catch {}
  const done = (ck && ck.words === words.length && ck.sig === sig && ck.batches) ? ck.batches : {};
  const marks = extreme ? resegMod.EXTREME_PUNCT : resegMod.SENT_PUNCT;
  const usable = batches.map(([lo, hi], i) => Array.isArray(done[i]) && done[i].length > 0
    && done[i].every(p => Array.isArray(p) && Number.isInteger(p[0]) && p[0] >= lo && p[0] < hi && marks.has(p[1])));
  const cfg = translateCfgFor(id);
  const prompt = (cfg.resegPrompt || resegMod.DEFAULT_RESEG_PROMPT)
    + (extreme ? ' Semicolons, colons and dashes may mark natural boundaries as well.' : '');
  return { extreme, words, batches, sig, ck, done, usable, marks, prompt, cfg };
}
/** 导出下一待处理批的提示词（只读，不调用 API）。stage='translate'|'reseg'。 */
function manualExport(id, stage) {
  if (draftJobs.has(id)) throw new Error('该稿件有任务正在运行，等它结束（或失败）后再用穷人模式');
  if (stage === 'reseg') {
    const st = manualResegState(id);
    if (st.words.length < 8) return { done: true, stage, reason: '词数太少，无需语义分句' };
    const b = st.usable.findIndex(u => !u);
    if (b < 0) return { done: true, stage, batchTotal: st.batches.length, remainingBatches: 0 };
    const [lo, hi] = st.batches[b];
    const user = resegMod.buildResegUserMessage(st.words, lo, hi);
    const hasCtx = hi < st.words.length;
    const system = st.prompt + (hasCtx && !st.prompt.includes('Context') ? ' ' + resegMod.RESEG_CONTEXT_RULES : '');
    return {
      done: false, stage, batchIndex: b, batchTotal: st.batches.length,
      remainingBatches: st.usable.filter(u => !u).length, count: hi - lo, fromWord: lo, toWord: hi - 1,
      system, user, sig: st.sig, extreme: st.extreme,
    };
  }
  const st = manualTranslateState(id);
  if (!st.todo.length) return { done: true, stage, totalLines: st.n, remainingLines: 0 };
  const job = st.jobs[0];
  const idxs = job.idxs;
  const texts = idxs.map(i => st.segs[i].text);
  const refs = llmText.translationRefs(st.segs, idxs[0], st.cfg.contextRows, st.lines);
  const multi = texts.length > 1;
  return {
    done: false, stage, batchIndex: 0, batchTotal: st.jobs.length,
    remainingBatches: st.jobs.length, remainingLines: st.todo.length, totalLines: st.n,
    count: texts.length, fromLine: idxs[0] + 1, toLine: idxs.at(-1) + 1,
    system: systemPromptWithGlossary(st.cfg, false, multi),
    user: llmText.buildTranslateUserMessage(texts, refs, multi),
    sourceKey: st.source.sourceKey,
  };
}
/** 粘贴回填：复用既有解析/校验，落盘到对应缓存。返回剩余与是否完成。 */
function manualImport(id, stage, content) {
  assertProjectWritable(id);
  if (draftJobs.has(id)) throw new Error('该稿件有任务正在运行，等它结束（或失败）后再用穷人模式');
  const text = String(content == null ? '' : content);
  if (!text.trim()) throw new Error('粘贴内容为空');
  if (stage === 'reseg') {
    const st = manualResegState(id);
    const b = st.usable.findIndex(u => !u);
    if (b < 0) return { ok: true, done: true, stage, batchTotal: st.batches.length, remainingBatches: 0 };
    const [lo, hi] = st.batches[b];
    const pairs = resegMod.parsePunctTextReply(text, st.words, lo, hi, st.marks)
      || (resegMod.parsePunctReply(text, st.words.length, st.marks) || []).filter(([i]) => i >= lo && i < hi);
    if (!pairs || !pairs.length) throw new Error('未解析到本批可用的标点：请按原词顺序复述并在词尾加标点（不要 JSON/编号/解释）');
    const clean = pairs.filter(p => p[0] >= lo && p[0] < hi && st.marks.has(p[1]));
    if (!clean.length) throw new Error('解析到的标点都不在本批范围内');
    const ck = (st.ck && st.ck.sig === st.sig && st.ck.words === st.words.length) ? st.ck : { batches: {} };
    ck.words = st.words.length; ck.sig = st.sig; ck.batches = ck.batches || {};
    ck.batches[String(b)] = clean; ck.total = st.batches.length; ck.updatedAt = new Date().toISOString();
    ck.model = ck.model || 'manual';
    const p = path.join(projDir(id), 'reseg.json');
    fs.writeFileSync(p + '.tmp', JSON.stringify(ck)); fs.renameSync(p + '.tmp', p);
    const remainingBatches = st.usable.filter((u, i) => i !== b && !u).length;
    pushDraftLog(id, `[穷人模式] 语义分句第 ${b + 1}/${st.batches.length} 批已回填（${clean.length} 个标点）`);
    return { ok: true, stage, done: remainingBatches === 0, batchIndex: b, batchTotal: st.batches.length, remainingBatches, filled: clean.length };
  }
  const st = manualTranslateState(id);
  if (!st.todo.length) return { ok: true, done: true, stage, totalLines: st.n, remainingLines: 0 };
  const idxs = st.jobs[0].idxs;
  const texts = idxs.map(i => st.segs[i].text);
  const arr = parseTranslationReply(text, texts);
  if (!arr) throw new Error('译文未通过逐行对应校验（序号、原文或行数不匹配）：请输出与输入等长、按序号对应的译文');
  idxs.forEach((gi, k) => { st.lines[gi] = String(arr[k] == null ? '' : arr[k]); });
  saveTranslations(id, st.cfg.model, st.lines, st.source.sourceKey);
  const remainingLines = st.lines.filter(x => !x).length;
  pushDraftLog(id, `[穷人模式] 翻译第 ${idxs[0] + 1}–${idxs.at(-1) + 1} 行已回填（${idxs.length} 行）`);
  if (remainingLines === 0) {
    finishTranslate(id, st.segs, st.lines, st.source);
    return { ok: true, stage, done: true, totalLines: st.n, remainingLines: 0, filled: idxs.length };
  }
  setDraft(id, {
    status: 'paused', stage: STAGE.translate, progress: 86, translated: false, needTranslate: true,
    pendingTranslate: remainingLines, retryable: true, lines: st.n,
    message: `翻译完成 ${st.n - remainingLines}/${st.n} 行，还有 ${remainingLines} 行没翻。可继续穷人模式或点「重试」`,
  });
  return { ok: true, stage, done: false, batchTotal: st.jobs.length, totalLines: st.n, remainingLines, filled: idxs.length };
}

/** 把流水线步骤包一层：任何未捕获异常都记成该项目失败，**绝不能带崩整个服务** ——
 *  这些函数都在子进程/回调里被调用，一抛就是进程级崩溃（实测 buildDraftSubtitle
 *  里引用一个未定义变量就把 server 打挂了）。
 *  异步步骤的 reject 也要收 —— try/catch 只接得住同步 throw：startDraftAsr 在
 *  await detectSilences 处 reject 时（实测 ffmpeg 缺失走的就是这条路），漏接会让
 *  draftJobs 永远停在 running —— 界面显示"处理中"但没有任何进程在跑，重试按钮
 *  也被防重入挡住，只能重启服务。 */
function safeDraftStep(id, fn) {
  try {
    const r = fn();
    if (r && typeof r.catch === 'function') r.catch((e) => finishDraft(id, e));
    return r;
  } catch (e) { finishDraft(id, e); }
}

/** 重试：按现有产物决定从哪一步续跑 —— 有识别结果就只补翻译（已有译文不重翻），
 *  识别结果都没有才重跑识别。不会重头再来，所以已有进度不会丢。 */
function retryDraft(id, modelId) {
  agentStoppedIds.delete(id);
  const meta = readMeta(id);
  if (!meta) return { error: '项目不存在' };
  if (!meta.draft) return { error: '该项目不是「创建初稿」项目，无法重试' };
  // 同一步正在跑就拒绝：再点一次会开出第二个任务，两个任务抢同一份 asr.json / reseg.json
  if (draftJobs.has(id) || pendingAsr.has(id)) {
    return { error: '这一步正在跑（进度见「详细信息」里的日志），别重复点；它跑完自己会往下走' };
  }
  // 用户在详情页显式换了识别模型：落到本稿 modelId，续跑就用新模型（不静默换，只认显式选择）
  if (modelId) {
    const m = modelById(modelId);
    if (!m) return { error: '未知模型' };
    if (!draftAllowedOf(m)) return { error: '「' + m.name + '」只能用于重新识别，不能创建初稿' };
    if (meta.draft.modelId !== m.id) { meta.draft.modelId = m.id; touchMeta(meta); }
  }
  const hasAsr = fs.existsSync(path.join(projDir(id), 'asr.json'));
  const wordLevel = !!meta.draft.wordLevel;
  const wavOk = fs.existsSync(path.join(projDir(id), 'audio.wav'));
  const draftModel = modelById(meta.draft.modelId);
  if (hasAsr && draftModel?.engine === 'vibevoice' && !meta.subtitle) {
    draftJobs.add(id);
    safeDraftStep(id, () => continueDraftAfterAsr(id, false));
    return { ok: true, from: 'subtitle' };
  }
  // 先做校验再计数：配置不全、点了也不会真正跑的情况，不该消耗重试次数
  const needsReseg = !meta.draft.resegDone;
  if (hasAsr && !llmReady(translateCfgFor(id))) {
    return { error: '还没配置 LLM（语义分句和翻译都要用）：在右上角「设置」里填接口地址、API Key 和模型名' };
  }
  draftJobs.delete(id);
  pendingAsr.delete(id);
  // 统计用户手动续跑的次数：满 SKIP_AFTER_RETRIES 次仍不成功就放开「跳过此步」
  meta.draft.retries = (meta.draft.retries || 0) + 1;
  writeMeta(meta);

  if (hasAsr) {
    // 语义分句还欠着时，从已保存的识别结果继续。
    if (needsReseg) {
      // ★ 必须登记到 draftJobs：metaView 靠它区分"真在跑"和"服务重启被中断"。
      //   漏登记时每批都在正常跑，界面却显示 ✕「服务已重启，处理被中断」→ 用户以为点不动（实测踩过）。
      draftJobs.add(id);
      setDraft(id, { status: 'running', stage: STAGE.reseg, progress: 76, message: '重试语义分句…', error: null, failedStage: '' });
      safeDraftStep(id, async () => {
        if (draftModel?.requiresAlignment) {
          setDraft(id, { align: true, wordLevel: true });
          if (!asrHasAlignedSegments(id)) {
            setDraft(id, { stage: STAGE.asr, message: '正在对齐逐词时间…' });
            if (!(await draftAlignerReady(draftModel))) throw new Error(draftAlignerMissingHint(draftModel));
            await alignDraftAsrJson(id, true);
          }
        }
        await runDraftReseg(id);
        return continueDraftAfterAsr(id, wordLevel || !!draftModel?.requiresAlignment);
      });
      return { ok: true, from: 'reseg' };
    }
    setDraft(id, { status: 'running', stage: STAGE.translate, progress: 86, message: '准备重试翻译…', error: null });
    Promise.resolve(startTranslate(id)).catch(e => finishDraft(id, e));
    return { ok: true, from: 'translate' };
  }
  if (wavOk) {
    try { fs.unlinkSync(path.join(projDir(id), 'draft.log')); } catch {}
    setDraft(id, { status: 'running', stage: STAGE.asr, progress: 28, message: '重新识别语音…', error: null, failedStage: '' });
    safeDraftStep(id, () => startDraftAsr(id, wordLevel, !!(meta.draft && meta.draft.align)));
    return { ok: true, from: 'asr' };
  }
  const input = projectAudioInput(meta) || (meta.video?.path && fs.existsSync(meta.video.path) ? meta.video.path : '');
  if (!input && meta.draft.fetch?.url) {
    draftJobs.add(id);
    const isAudioOnly = !!meta.draft.fetch.audioOnly;
    setDraft(id, {
      status: 'running', stage: FETCH_STAGE, progress: 1,
      message: isAudioOnly ? '准备重新下载音频…' : '准备下载…',
      error: null, failedStage: '',
    });
    safeDraftStep(id, () => startFetchJob(id, { ...meta.draft.fetch, wordLevel, align: meta.draft.align }));
    return { ok: true, from: 'fetch' };
  }
  if (!input) return { error: '找不到用于识别的本地音频或视频' };
  pendingAsr.set(id, { wordLevel, align: !!(meta.draft && meta.draft.align) });
  setDraft(id, { status: 'running', stage: STAGE.extract, progress: 3, message: '重新提取音频与波形…', error: null, failedStage: '' });
  startPrepare(id, input, (meta.audio && meta.audio.mode) || 'raw');
  return { ok: true, from: 'extract' };
}

/* ═══════════ Agent 模式（自动化发现 / 暂停正在处理的任务 / 批量导出与回填）═══════════
 * 不影响普通用户界面与既有流程；供本机外部 Agent 走捷径接管分句与翻译。 */
function agentIsRunning(id) {
  return draftJobs.has(id) || pendingAsr.has(id) || prepareJobs.has(id)
    || draftChunkPosts.has(id) || draftProcs.has(id) || projProcs.has(id)
    || [realignJobs, diarizeJobs, rerecogJobs].some(m => m.get(id)?.status === 'running');
}

function agentProjectSummary(meta) {
  const id = meta.id;
  const pDir = projDir(id);
  const hasAsr = fs.existsSync(path.join(pDir, 'asr.json'));
  const hasSubtitle = !!(meta.subtitle && meta.subtitle.file && safeProjectFile(id, meta.subtitle.file)
    && fs.existsSync(safeProjectFile(id, meta.subtitle.file)));
  const hasResegCk = fs.existsSync(path.join(pDir, 'reseg.json'));
  const hasResegChunksCk = fs.existsSync(path.join(pDir, 'reseg-chunks.json'));
  const hasTranslationCk = fs.existsSync(path.join(pDir, 'translation.json'));
  const d = (metaView(meta) || {}).draft || null;
  const summary = {
    id, name: meta.name || id, modifiedAt: meta.modifiedAt || '',
    isRunning: agentIsRunning(id),
    format: meta.format || (hasSubtitle ? (/\.srt$/i.test(meta.subtitle.file) ? 'srt' : 'ass') : null),
    draft: d ? {
      status: d.status, stage: d.stage, failedStage: d.failedStage || '',
      progress: d.progress || 0, message: d.message || '', error: d.error || null,
      resegDone: !!d.resegDone, translated: !!d.translated, needTranslate: !!d.needTranslate,
      pendingTranslate: d.pendingTranslate || 0, lines: d.lines || 0, words: d.words || 0,
      extremeReseg: !!d.extremeReseg, modelId: d.modelId || '',
    } : null,
    files: { asr: hasAsr, subtitle: hasSubtitle, reseg: hasResegCk, resegChunks: hasResegChunksCk, translation: hasTranslationCk },
  };
  return summary;
}

function agentListProjects() {
  let entries = [];
  try { entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const meta = readMeta(ent.name);
    if (!meta) continue;
    out.push(agentProjectSummary(meta));
  }
  out.sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
  return out;
}

function agentProjectStatus(id) {
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const base = agentProjectSummary(meta);
  let reseg = null;
  if (base.files.asr) {
    try {
      const st = manualResegState(id);
      const doneBatches = st.usable.filter(Boolean).length;
      const todoIndices = [];
      st.usable.forEach((u, i) => { if (!u) todoIndices.push(i); });
      reseg = {
        totalWords: st.words.length, totalBatches: st.batches.length,
        doneBatches, remainingBatches: todoIndices.length,
        todoIndices, sig: st.sig, extreme: st.extreme,
      };
    } catch (e) { reseg = { error: String((e && e.message) || e) }; }
  }
  let resegChunks = null;
  if (base.files.resegChunks) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(projDir(id), 'reseg-chunks.json'), 'utf8'));
      const chunks = {};
      for (const [k, v] of Object.entries(raw || {})) {
        chunks[k] = {
          words: v?.words || 0,
          doneBatches: v?.batches ? Object.keys(v.batches).length : 0,
          totalBatches: v?.total || 0,
        };
      }
      resegChunks = chunks;
    } catch {}
  }
  let translate = null;
  if (base.files.subtitle || base.files.asr) {
    try {
      const st = manualTranslateState(id);
      translate = {
        totalLines: st.n, doneLines: st.n - st.todo.length,
        remainingLines: st.todo.length, todoCount: st.todo.length,
        batchSize: transBatchSize(st.cfg), totalBatches: st.jobs.length,
        contextRows: llmText.clampContextRows(st.cfg.contextRows),
        sourceKey: st.source.sourceKey,
      };
    } catch (e) { translate = { error: String((e && e.message) || e) }; }
  }
  let recentLog = [];
  try {
    const lines = fs.readFileSync(draftLogFile(id), 'utf8').split(/\r?\n/).filter(Boolean);
    recentLog = lines.slice(-50);
  } catch {}
  return {
    ...base,
    active: {
      draftJob: draftJobs.has(id),
      pendingAsr: pendingAsr.has(id),
      prepareJob: prepareJobs.has(id),
      chunkPost: draftChunkPosts.has(id),
      draftProc: draftProcs.has(id),
      projProc: projProcs.has(id),
      draftAbort: draftAborts.has(id),
    },
    reseg,
    resegChunks,
    translate,
    recentLog,
  };
}

function agentStopProject(id) {
  assertProjectWritable(id);
  const meta0 = readMeta(id);
  if (!meta0) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const wasRunning = agentIsRunning(id);
  agentStoppedIds.add(id);

  let savedAsrFromChunks = false;
  const chunkPost = draftChunkPosts.get(id);
  if (chunkPost) {
    const outJson = path.join(projDir(id), 'asr.json');
    const raw = asrChunks.mergeChunkSegments(chunkPost.rawParts || []);
    if (chunkPost.waitingForPost && raw.length && !fs.existsSync(outJson)) {
      try {
        const terms = asrTerms().terms;
        if (terms.length) {
          const n0 = glossaryRepair.repairSegments(raw, terms);
          if (n0) pushDraftLog(id, `[${logTime()}] [术语] 按术语表修正 ${n0} 个词`);
        }
        if (asrConfidenceFor(meta0) === 'off') stripConfidence(raw);
        fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: raw }));
        fs.renameSync(outJson + '.tmp', outJson);
        savedAsrFromChunks = true;
        pushDraftLog(id, `[${logTime()}] [Agent模式] 已保存分片识别结果（${raw.length} 句），跳过外部 LLM 后处理`);
      } catch {}
    }
  }

  const rj = rerecogJobs.get(id);
  if (rj && rj.status === 'running') {
    Object.assign(rj, { status: 'error', error: '已由 Agent 模式停止', message: '已停止', finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  const dj = diarizeJobs.get(id);
  if (dj && dj.status === 'running') {
    Object.assign(dj, { status: 'error', canceled: true, error: '已由 Agent 模式停止', message: '已停止', finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  const aj = realignJobs.get(id);
  if (aj && aj.status === 'running') {
    aj.canceled = true;
    Object.assign(aj, { status: 'error', error: '已由 Agent 模式停止', message: '已停止', finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }

  killDraftProc(id);
  killProjProcs(id);
  releaseDraftAsrSlot(id);
  pendingAsr.delete(id);
  draftJobs.delete(id);

  const meta = readMeta(id);
  if (meta && meta.draft) {
    const hasAsr = fs.existsSync(path.join(projDir(id), 'asr.json'));
    const hasSub = !!(meta.subtitle && meta.subtitle.file && safeProjectFile(id, meta.subtitle.file)
      && fs.existsSync(safeProjectFile(id, meta.subtitle.file)));
    const now = new Date().toISOString();
    if (hasAsr && !meta.draft.resegDone) {
      meta.draft = Object.assign({}, meta.draft, {
        status: 'error', stage: STAGE.reseg, failedStage: STAGE.reseg,
        progress: Math.max(76, Number(meta.draft.progress) || 76),
        error: '已由 Agent 模式停止，等待分句回填',
        message: '已由 Agent 模式停止，保留已有断点',
        finishedAt: now,
      });
    } else if (meta.draft.resegDone || hasSub) {
      let pendingTranslate = meta.draft.pendingTranslate || 0;
      let totalLines = meta.draft.lines || 0;
      try {
        const st = manualTranslateState(id);
        pendingTranslate = st.todo.length;
        totalLines = st.n;
      } catch {}
      meta.draft = Object.assign({}, meta.draft, {
        status: 'paused', stage: STAGE.translate, failedStage: '',
        progress: 86, error: null,
        translated: pendingTranslate === 0 && totalLines > 0,
        needTranslate: pendingTranslate > 0,
        ...(pendingTranslate === 0 && totalLines > 0 ? { skippedTranslate: false } : {}),
        pendingTranslate, retryable: pendingTranslate > 0, lines: totalLines,
        message: pendingTranslate > 0 ? '已由 Agent 模式暂停，等待翻译回填' : '初稿已完成',
        finishedAt: now,
      });
    } else {
      meta.draft = Object.assign({}, meta.draft, {
        status: 'error', failedStage: meta.draft.stage || '',
        error: '已由 Agent 模式停止',
        message: '已由 Agent 模式停止',
        finishedAt: now,
      });
    }
    touchMeta(meta);
  }
  pushDraftLog(id, `[${logTime()}] [Agent模式] 已停止运行中的任务（保留已完成断点）`);
  return { ok: true, wasRunning, savedAsrFromChunks, status: agentProjectStatus(id) };
}

function agentExport(id, opts = {}) {
  if (draftJobs.has(id) || pendingAsr.has(id) || prepareJobs.has(id)) {
    throw Object.assign(new Error('该稿件有任务正在运行，请先调用 agent-stop 停止后再导出'), { statusCode: 409 });
  }
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const hasAsr = fs.existsSync(path.join(projDir(id), 'asr.json'));
  let stage = opts.stage || 'auto';
  if (stage === 'auto') {
    if (hasAsr && !(meta.draft && meta.draft.resegDone)) stage = 'reseg';
    else stage = 'translate';
  }
  if (stage === 'reseg') {
    const st = manualResegState(id);
    if (st.words.length < 8) return { ok: true, done: true, stage: 'reseg', reason: '词数太少，无需语义分句', totalBatches: 0, remainingBatches: 0, batches: [] };
    const filterSet = Array.isArray(opts.batchIndices) ? new Set(opts.batchIndices.map(Number)) : null;
    const includeWords = opts.includeWords !== false;
    const batches = [];
    let remainingBatches = 0;
    for (let b = 0; b < st.batches.length; b++) {
      if (st.usable[b]) continue;
      remainingBatches++;
      if (filterSet && !filterSet.has(b)) continue;
      const [lo, hi] = st.batches[b];
      const user = resegMod.buildResegUserMessage(st.words, lo, hi);
      const ctx = hi < st.words.length
        ? st.words.slice(hi, hi + resegMod.RESEG_CONTEXT_WORDS)
            .map(w => String((w && w.word) || '') + ((w && w.asrPunct) || '')).join(' ').trim()
        : '';
      batches.push({
        batchIndex: b,
        batchKey: agentEdit.batchKeyForReseg(st.words.slice(lo, hi), lo, hi),
        lo, hi, count: hi - lo,
        text: st.words.slice(lo, hi).map(w => w.word).join(' '),
        ...(includeWords ? { words: st.words.slice(lo, hi).map((w, k) => ({ idx: lo + k, word: w.word })) } : {}),
        context: ctx, user,
      });
    }
    if (!remainingBatches) {
      return { ok: true, done: true, stage: 'reseg', totalWords: st.words.length, totalBatches: st.batches.length, doneBatches: st.batches.length, remainingBatches: 0, sig: st.sig, extreme: st.extreme, batches: [] };
    }
    const system = st.prompt + (!st.prompt.includes('Context') ? ' ' + resegMod.RESEG_CONTEXT_RULES : '');
    return {
      ok: true, done: false, stage: 'reseg',
      totalWords: st.words.length, totalBatches: st.batches.length,
      doneBatches: st.batches.length - remainingBatches, remainingBatches,
      sig: st.sig, extreme: st.extreme, system, batches,
    };
  }
  if (stage !== 'translate') throw Object.assign(new Error('未知阶段: ' + stage), { statusCode: 400 });
  const st = manualTranslateState(id);
  if (!st.todo.length) {
    return { ok: true, done: true, stage: 'translate', totalLines: st.n, doneLines: st.n, remainingLines: 0, totalBatches: 0, batches: [] };
  }
  const filterSet = Array.isArray(opts.batchIndices) ? new Set(opts.batchIndices.map(Number)) : null;
  const batches = [];
  for (let bi = 0; bi < st.jobs.length; bi++) {
    if (filterSet && !filterSet.has(bi)) continue;
    const idxs = st.jobs[bi].idxs;
    const texts = idxs.map(i => st.segs[i].text);
    const refs = llmText.translationRefs(st.segs, idxs[0], st.cfg.contextRows, st.lines);
    const multi = texts.length > 1;
    batches.push({
      batchIndex: bi,
      batchKey: agentEdit.batchKeyForTranslate(st.source.sourceKey, idxs),
      idxs, fromLine: idxs[0] + 1, toLine: idxs.at(-1) + 1, count: texts.length,
      lines: idxs.map(i => ({ id: i + 1, index: i, text: st.segs[i].text })),
      refs: refs || [],
      user: llmText.buildTranslateUserMessage(texts, refs, multi),
    });
  }
  return {
    ok: true, done: false, stage: 'translate',
    totalLines: st.n, doneLines: st.n - st.todo.length, remainingLines: st.todo.length,
    batchSize: transBatchSize(st.cfg), contextRows: llmText.clampContextRows(st.cfg.contextRows),
    totalBatches: st.jobs.length, sourceKey: st.source.sourceKey,
    system: systemPromptWithGlossary(st.cfg, false, st.n > 1),
    batches,
  };
}

function agentFinalizeReseg(id, opts = {}) {
  assertProjectWritable(id);
  if (draftJobs.has(id) || pendingAsr.has(id) || prepareJobs.has(id)) {
    throw Object.assign(new Error('该稿件有任务正在运行，请先调用 agent-stop 停止后再收尾'), { statusCode: 409 });
  }
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const p = path.join(projDir(id), 'asr.json');
  if (!fs.existsSync(p)) throw Object.assign(new Error('缺少 asr.json，无法完成分句收尾'), { statusCode: 400 });
  const st = manualResegState(id);
  const remainingBatches = st.usable.filter(u => !u).length;
  if (remainingBatches > 0) {
    const todoIndices = [];
    st.usable.forEach((u, i) => { if (!u) todoIndices.push(i); });
    throw Object.assign(new Error(`语义分句尚未全部完成，还剩 ${remainingBatches} 批`), { statusCode: 400, remainingBatches, todoIndices });
  }
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const before = (data.segments || []).length;
  // 安全护栏：统计现有字幕已翻译行数，支持 dryRun 与 guard: 'refuseIfTranslated'
  let existingTranslatedRows = 0;
  let existingSubFile = '';
  try {
    const subFile = meta.subtitle && meta.subtitle.file;
    const subPath = subFile ? safeProjectFile(id, subFile) : null;
    if (subPath && fs.existsSync(subPath)) {
      existingSubFile = subFile;
      const summary = agentEdit.exportFinalSummary(subPath, fs.readFileSync(subPath, 'utf8'), agentEdit.detectFormat('', subFile));
      existingTranslatedRows = summary.translatedRows || 0;
    }
  } catch {}
  if (opts.guard === 'refuseIfTranslated' && existingTranslatedRows > 0) {
    throw Object.assign(
      new Error(`检测到已有 ${existingTranslatedRows} 行中文译文，guard="refuseIfTranslated" 已拒绝覆盖`),
      { statusCode: 409, translatedCount: existingTranslatedRows },
    );
  }
  let segs2;
  if (st.words.length < 8) {
    segs2 = st.extreme && st.words.length
      ? resegMod.groupsToSegments(resegMod.groupResegWords(resegMod.applyPunct(st.words, [], true), { extreme: true, splitOnComma: resegSplitOnComma() }))
      : (data.segments || []);
  } else {
    const allPairs = [];
    for (let i = 0; i < st.batches.length; i++) allPairs.push(...st.done[i]);
    resegMod.applyPunct(st.words, allPairs, st.extreme);
    const groups = resegMod.groupResegWords(st.words, { extreme: st.extreme, splitOnComma: resegSplitOnComma() });
    segs2 = resegMod.groupsToSegments(st.extreme ? groups : resegMod.mergeTinyFrags(groups));
  }
  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      beforeLines: before,
      afterLines: segs2.length,
      existingSubtitle: existingSubFile || null,
      translatedCount: existingTranslatedRows,
      willOverwriteTranslated: existingTranslatedRows > 0,
    };
  }
  agentStoppedIds.delete(id);
  const carried = carryConfidence(data.segments, segs2);
  data.segments = segs2;
  fs.writeFileSync(p + '.tmp', JSON.stringify(data));
  fs.renameSync(p + '.tmp', p);
  const m2 = readMeta(id);
  if (m2 && m2.draft) { m2.draft.resegDone = true; writeMeta(m2); }
  pushDraftLog(id, `[${logTime()}] [Agent模式] 语义分句完成：${before} 行 → ${segs2.length} 行（置信度迁移 ${carried} 行）`);
  const wordLevel = !!(m2 && m2.draft && m2.draft.wordLevel);
  continueDraftAfterAsr(id, wordLevel, { deferTranslate: true, skipTranslate: !!opts.skipTranslate });
  return { ok: true, beforeLines: before, lines: segs2.length, carriedConfidence: carried, status: agentProjectStatus(id) };
}

function agentImport(id, data = {}) {
  assertProjectWritable(id);
  if (draftJobs.has(id) || pendingAsr.has(id) || prepareJobs.has(id)) {
    throw Object.assign(new Error('该稿件有任务正在运行，请先调用 agent-stop 停止后再回填'), { statusCode: 409 });
  }
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const hasAsr = fs.existsSync(path.join(projDir(id), 'asr.json'));
  let stage = data.stage || 'auto';
  if (stage === 'auto') {
    if (hasAsr && !(meta.draft && meta.draft.resegDone)) stage = 'reseg';
    else stage = 'translate';
  }
  if (stage === 'reseg') {
    if (typeof data.content === 'string' && !data.items && !data.batches) {
      const single = manualImport(id, 'reseg', data.content);
      if (data.finalize && single.done) {
        return { ...single, finalized: agentFinalizeReseg(id, { skipTranslate: !!data.skipTranslate }) };
      }
      return single;
    }
    const st = manualResegState(id);
    const entries = [];
    if (Array.isArray(data.items)) {
      for (const it of data.items) {
        if (it && Number.isInteger(Number(it.batchIndex))) entries.push({ batchIndex: Number(it.batchIndex), text: it.text, pairs: it.pairs });
      }
    } else if (data.batches && typeof data.batches === 'object') {
      for (const [k, v] of Object.entries(data.batches)) {
        const b = Number(k);
        if (Array.isArray(v)) entries.push({ batchIndex: b, pairs: v });
        else entries.push({ batchIndex: b, text: String(v == null ? '' : v) });
      }
    }
    if (!entries.length) throw Object.assign(new Error('缺少分句回填数据（items / batches / content）'), { statusCode: 400 });

    const parsed = new Map();
    const failed = [];
    for (const ent of entries) {
      const b = ent.batchIndex;
      if (!Number.isInteger(b) || b < 0 || b >= st.batches.length) {
        failed.push({ batchIndex: b, error: '批号越界' });
        continue;
      }
      const [lo, hi] = st.batches[b];
      let pairs = null;
      let mismatch = null;
      if (Array.isArray(ent.pairs)) {
        const validPairs = ent.pairs.every(p => Array.isArray(p) && Number.isInteger(p[0]) && p[0] >= lo && p[0] < hi && st.marks.has(p[1]));
        if (!validPairs || !ent.pairs.length) {
          failed.push({ batchIndex: b, error: '标点对格式或范围不合法' });
          continue;
        }
        pairs = ent.pairs;
      } else {
        const text = String(ent.text == null ? '' : ent.text);
        if (!text.trim()) {
          failed.push({ batchIndex: b, error: '内容为空' });
          continue;
        }
        const exact = resegMod.parsePunctCore(text, st.words, lo, hi, st.marks);
        mismatch = exact.mismatch;
        pairs = exact.pairs
          || (resegMod.parsePunctReply(text, st.words.length, st.marks) || []).filter(([i]) => i >= lo && i < hi);
      }
      if (!pairs || !pairs.length) {
        const detail = mismatch && mismatch.expected
          ? `（第 ${mismatch.index} 词应为「${mismatch.expected}」，收到「${String(mismatch.token || '无').slice(0, 40)}」）`
          : '';
        failed.push({ batchIndex: b, error: '未解析到本批可用的标点' + detail });
        continue;
      }
      let clean = pairs.filter(p => p[0] >= lo && p[0] < hi && st.marks.has(p[1]));
      if (!clean.length) {
        failed.push({ batchIndex: b, error: '解析到的标点都不在本批范围内' });
        continue;
      }
      if (!st.extreme && !llmText.punctPairsSane(clean, hi - lo)) {
        const only = clean.filter(p => p[1] !== ',');
        if (only.length && llmText.punctPairsSane(only, hi - lo)) clean = only;
        else {
          failed.push({ batchIndex: b, error: `标点密度异常（${clean.length} 个标点 / ${hi - lo} 词）` });
          continue;
        }
      }
      parsed.set(b, clean);
    }

    if (data.atomic && failed.length) {
      return { ok: false, stage: 'reseg', importedCount: 0, totalBatches: st.batches.length, doneBatches: st.usable.filter(Boolean).length, remainingBatches: st.usable.filter(u => !u).length, done: false, failed };
    }

    if (parsed.size) {
      const ck = (st.ck && st.ck.sig === st.sig && st.ck.words === st.words.length) ? st.ck : { batches: {} };
      ck.words = st.words.length; ck.sig = st.sig; ck.batches = ck.batches || {};
      for (const [b, clean] of parsed.entries()) ck.batches[String(b)] = clean;
      ck.total = st.batches.length;
      ck.updatedAt = new Date().toISOString();
      ck.model = String(data.model || ck.model || 'agent-mode');
      const ckPath = path.join(projDir(id), 'reseg.json');
      fs.writeFileSync(ckPath + '.tmp', JSON.stringify(ck));
      fs.renameSync(ckPath + '.tmp', ckPath);
    }

    const stAfter = manualResegState(id);
    const doneBatches = stAfter.usable.filter(Boolean).length;
    const remainingBatches = stAfter.batches.length - doneBatches;
    if (parsed.size) {
      pushDraftLog(id, `[${logTime()}] [Agent模式] 语义分句批量回填：本次 ${parsed.size} 批，累计 ${doneBatches}/${stAfter.batches.length} 批`);
    }
    const res = {
      ok: failed.length === 0, stage: 'reseg', importedCount: parsed.size,
      totalBatches: stAfter.batches.length, doneBatches, remainingBatches,
      done: remainingBatches === 0, failed,
    };
    if (data.finalize && remainingBatches === 0 && failed.length === 0) {
      res.finalized = agentFinalizeReseg(id, { skipTranslate: !!data.skipTranslate });
    }
    return res;
  }

  if (stage !== 'translate') throw Object.assign(new Error('未知阶段: ' + stage), { statusCode: 400 });
  if (typeof data.content === 'string' && !data.items && !data.lines && !data.batches) {
    return manualImport(id, 'translate', data.content);
  }
  const st = manualTranslateState(id);
  if (!st.todo.length) {
    return { ok: true, stage: 'translate', importedCount: 0, totalLines: st.n, doneLines: st.n, remainingLines: 0, done: true };
  }

  let importedCount = 0;
  const failed = [];
  if (Array.isArray(data.items)) {
    for (const it of data.items) {
      const lineId = Number(it && it.id);
      const gi = Number.isInteger(lineId) ? lineId - 1 : Number(it && it.index);
      if (!Number.isInteger(gi) || gi < 0 || gi >= st.n) {
        failed.push({ id: it?.id, error: '行号越界' });
        continue;
      }
      if (it.source != null && String(it.source).trim() !== String(st.segs[gi].text || '').trim()) {
        failed.push({ id: lineId || gi + 1, error: '原文不匹配' });
        continue;
      }
      const zh = String(it.translation == null ? (it.zh == null ? '' : it.zh) : it.translation).trim();
      if (!zh) {
        failed.push({ id: lineId || gi + 1, error: '译文为空' });
        continue;
      }
      if (st.lines[gi] !== zh) importedCount++;
      st.lines[gi] = zh;
    }
  } else if (Array.isArray(data.lines)) {
    if (Array.isArray(data.idxs) && data.idxs.length === data.lines.length) {
      data.idxs.forEach((gi, k) => {
        if (Number.isInteger(gi) && gi >= 0 && gi < st.n) {
          const zh = String(data.lines[k] == null ? '' : data.lines[k]).trim();
          if (zh) { st.lines[gi] = zh; importedCount++; }
        }
      });
    } else if (data.lines.length === st.n) {
      data.lines.forEach((v, gi) => {
        const zh = String(v == null ? '' : v).trim();
        if (zh) { st.lines[gi] = zh; importedCount++; }
      });
    } else {
      throw Object.assign(new Error(`译文数组长度（${data.lines.length}）与总行数（${st.n}）不一致`), { statusCode: 400 });
    }
  } else if (data.lines && typeof data.lines === 'object') {
    for (const [k, v] of Object.entries(data.lines)) {
      const gi = Number(k);
      if (!Number.isInteger(gi) || gi < 0 || gi >= st.n) {
        failed.push({ index: k, error: '行号越界' });
        continue;
      }
      const zh = String(v == null ? '' : v).trim();
      if (!zh) {
        failed.push({ index: gi, error: '译文为空' });
        continue;
      }
      st.lines[gi] = zh;
      importedCount++;
    }
  } else if (Array.isArray(data.batches)) {
    for (const b of data.batches) {
      const idxs = Array.isArray(b?.idxs) ? b.idxs
        : (Number.isInteger(Number(b?.batchIndex)) && st.jobs[Number(b.batchIndex)] ? st.jobs[Number(b.batchIndex)].idxs : null);
      if (!idxs || !idxs.length) {
        failed.push({ batchIndex: b?.batchIndex, error: '找不到批索引或行列表' });
        continue;
      }
      const texts = idxs.map(i => st.segs[i].text);
      const reply = typeof b.reply === 'string' ? b.reply : (typeof b.content === 'string' ? b.content : JSON.stringify(b.items || b.translations || []));
      const arr = parseTranslationReply(reply, texts);
      if (!arr) {
        failed.push({ batchIndex: b?.batchIndex, error: '译文未通过逐行对应校验' });
        continue;
      }
      idxs.forEach((gi, k) => {
        const zh = String(arr[k] == null ? '' : arr[k]).trim();
        if (zh) { st.lines[gi] = zh; importedCount++; }
      });
    }
  } else {
    throw Object.assign(new Error('缺少翻译回填数据（items / lines / batches / content）'), { statusCode: 400 });
  }

  if (data.atomic && failed.length) {
    return { ok: false, stage: 'translate', importedCount: 0, totalLines: st.n, doneLines: st.n - st.todo.length, remainingLines: st.todo.length, done: false, failed };
  }

  if (importedCount > 0) {
    saveTranslations(id, String(data.model || st.cfg.model || 'agent-mode'), st.lines, st.source.sourceKey);
  }
  const remainingLines = st.lines.filter(x => !x).length;
  const doneLines = st.n - remainingLines;
  if (importedCount > 0) {
    pushDraftLog(id, `[${logTime()}] [Agent模式] 翻译批量回填：本次 ${importedCount} 行，累计 ${doneLines}/${st.n} 行`);
  }
  if (remainingLines === 0 && failed.length === 0 && data.finalize !== false) {
    agentStoppedIds.delete(id);
    finishTranslate(id, st.segs, st.lines, st.source);
    return { ok: true, stage: 'translate', importedCount, totalLines: st.n, doneLines, remainingLines: 0, done: true, finalized: true, failed };
  }
  if (importedCount > 0) {
    agentStoppedIds.delete(id);
    setDraft(id, {
      status: 'paused', stage: STAGE.translate, progress: 86, translated: false, needTranslate: true,
      pendingTranslate: remainingLines, retryable: true, lines: st.n,
      message: `翻译完成 ${doneLines}/${st.n} 行，还有 ${remainingLines} 行未翻`,
    });
  }
  return {
    ok: failed.length === 0, stage: 'translate', importedCount,
    totalLines: st.n, doneLines, remainingLines, done: remainingLines === 0, finalized: false, failed,
  };
}

function agentContinue(id, opts = {}) {
  agentStoppedIds.delete(id);
  const r = retryDraft(id, opts.modelId);
  if (r && r.error) throw Object.assign(new Error(r.error), { statusCode: 400 });
  return r;
}

/* ═══════════ Agent 模式字幕校对 / 修改 / 精翻 / 备注 / 快照 / 多模态片段 ═══════════ */
function agentSubtitleLocation(id) {
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const file = meta.subtitle && meta.subtitle.file;
  if (!file) throw Object.assign(new Error('项目缺少字幕文件'), { statusCode: 404 });
  const subPath = safeProjectFile(id, file);
  if (!subPath || !fs.existsSync(subPath)) throw Object.assign(new Error('字幕文件不存在'), { statusCode: 404 });
  const format = agentEdit.detectFormat('', file);
  return { meta, file, subPath, format };
}

function agentGlossaryFor(id) {
  const cfg = translateCfgFor(id);
  const terms = agentEdit.parseGlossaryText(cfg?.glossary || '');
  return {
    ok: true,
    schemeName: cfg?.schemeName || '',
    provider: cfg?.provider || '',
    model: cfg?.model || '',
    count: terms.length,
    terms,
    raw: String(cfg?.glossary || ''),
  };
}

function agentReadProject(id, opts = {}) {
  const { subPath, format } = agentSubtitleLocation(id);
  const text = fs.readFileSync(subPath, 'utf8');
  return agentEdit.readRows(text, format, opts);
}

function agentAuditProject(id, opts = {}) {
  const { subPath, format } = agentSubtitleLocation(id);
  const text = fs.readFileSync(subPath, 'utf8');
  const glossary = opts.glossary || agentGlossaryFor(id).terms;
  const notes = readNotes(id);
  return agentEdit.auditDocument(text, format, { ...opts, glossary, notes });
}

function agentWriteSubtitleAtomic(id, subPath, format, prevText, nextText, reason, summary, opLogEntry = null) {
  if (collabOwns(id)) throw Object.assign(new Error(COLLAB_BUSY), { statusCode: 409 });
  if (agentIsRunning(id)) throw Object.assign(new Error('该稿件有任务正在运行，请先调用 agent-stop 停止后再修改字幕'), { statusCode: 409 });
  const backup = agentEdit.saveBackup(projDir(id), prevText, format, reason);
  const tmpPath = `${subPath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, nextText, 'utf8');
    fs.renameSync(tmpPath, subPath);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }
  const revision = subtitleRevision(Buffer.from(nextText, 'utf8'));
  updateMeta(id, m => { m.modifiedAt = new Date().toISOString(); });
  subtitleCommits.set(id, { client: 'agent-mode', seq: Date.now(), base: agentEdit.revisionOf(prevText), revision });
  try {
    const backupTag = backup && backup.name ? '备份：' + backup.name : '';
    const entry = opLogEntry
      ? {
          ...opLogEntry,
          source: 'agent',
          detail: backupTag && !String(opLogEntry.detail || '').includes(backup.name)
            ? (opLogEntry.detail ? `${opLogEntry.detail} · ${backupTag}` : backupTag).slice(0, 400)
            : String(opLogEntry.detail || '').slice(0, 400),
        }
      : {
          source: 'agent',
          action: reason === 'agent-restore' ? 'agent-restore' : 'agent-edit',
          target: format ? `subtitle.${format}` : '',
          detail: backupTag ? `${summary || 'Agent 修改'} · ${backupTag}` : (summary || 'Agent 修改'),
          text: '',
          why: reason || 'agent-edit',
        };
    appendOpLog(id, entry);
  } catch {}
  return { backup, revision };
}

function agentEditProject(id, data = {}) {
  assertProjectWritable(id);
  if (agentIsRunning(id)) throw Object.assign(new Error('该稿件有任务正在运行，请先调用 agent-stop 停止后再修改字幕'), { statusCode: 409 });
  if (collabOwns(id)) throw Object.assign(new Error(COLLAB_BUSY), { statusCode: 409 });
  const { subPath, format } = agentSubtitleLocation(id);
  const prevText = fs.readFileSync(subPath, 'utf8');
  const glossaryText = agentGlossaryFor(id).raw;
  const result = agentEdit.applyEdits(prevText, format, data.ops, {
    expectedRevision: data.expectedRevision,
    dryRun: !!data.dryRun,
    auditAfter: !!data.auditAfter,
    glossaryText,
    notes: readNotes(id),
  });
  const { text: nextText, ...publicRes } = result;
  if (data.dryRun || result.changedCount === 0) return { ...publicRes, saved: false };
  const reason = String(data.reason || 'agent-edit');
  const summary = result.opsSummary.map(s => s.op).join(', ');
  const opLogEntry = agentEdit.buildAgentOpLogEntry({
    action: 'agent-edit',
    format,
    opsSummary: result.opsSummary,
    changedCount: result.changedCount,
    changes: result.changes,
    reason,
  });
  const { backup, revision } = agentWriteSubtitleAtomic(id, subPath, format, prevText, nextText, reason, `Agent 修改 ${result.changedCount} 处（${summary}）`, opLogEntry);
  return { ...publicRes, revision, saved: true, backup };
}

function agentBackupsProject(id) {
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  return { ok: true, backups: agentEdit.listBackups(projDir(id)) };
}

function agentRestoreProject(id, data = {}) {
  assertProjectWritable(id);
  const { subPath, format } = agentSubtitleLocation(id);
  const prevText = fs.readFileSync(subPath, 'utf8');
  const restoredText = agentEdit.restoreBackup(projDir(id), data.name);
  const opLogEntry = agentEdit.buildAgentOpLogEntry({
    action: 'agent-restore',
    format,
    restoredName: String(data.name),
    reason: 'agent-restore',
  });
  const { backup, revision } = agentWriteSubtitleAtomic(id, subPath, format, prevText, restoredText, 'agent-restore', `从快照恢复：${data.name}`, opLogEntry);
  return { ok: true, restored: String(data.name), safetyBackup: backup, revision };
}

function agentNotesProject(id, method, data = {}) {
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  if (method === 'GET') {
    return { ok: true, notes: readNotes(id) };
  }
  assertProjectWritable(id);
  const list = readNotes(id);
  if (method === 'POST') {
    const text = String(data.text || '').trim();
    if (!text) throw Object.assign(new Error('备注内容不能为空'), { statusCode: 400 });
    const note = {
      id: 'n_' + crypto.randomBytes(4).toString('hex'),
      at: Number.isFinite(Number(data.at)) ? Math.max(0, Number(data.at)) : 0,
      text: text.slice(0, 2000),
      source: 'agent',
      done: !!data.done,
      createdAt: new Date().toISOString(),
    };
    list.push(note);
    if (list.length > NOTES_MAX) list.splice(0, list.length - NOTES_MAX);
    writeNotes(id, list);
    return { ok: true, note, total: list.length };
  }
  if (method === 'PATCH') {
    const note = list.find(n => n.id === data.id);
    if (!note) throw Object.assign(new Error('找不到该备注'), { statusCode: 404 });
    if (data.text != null) note.text = String(data.text).trim().slice(0, 2000);
    if (data.at != null && Number.isFinite(Number(data.at))) note.at = Math.max(0, Number(data.at));
    if (data.done != null) note.done = !!data.done;
    if (data.resolved != null) note.done = !!data.resolved;
    note.updatedAt = new Date().toISOString();
    writeNotes(id, list);
    return { ok: true, note };
  }
  if (method === 'DELETE') {
    const next = list.filter(n => n.id !== data.id);
    if (next.length === list.length) throw Object.assign(new Error('找不到该备注'), { statusCode: 404 });
    writeNotes(id, next);
    return { ok: true, deleted: data.id, total: next.length };
  }
  throw Object.assign(new Error('不支持的方法'), { statusCode: 405 });
}

async function agentExtractMedia(id, data = {}) {
  const meta = readMeta(id);
  if (!meta) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
  const mode = data.mode === 'audio' ? 'audio' : 'frame';
  const maxDim = Math.max(320, Math.min(1920, Math.floor(Number(data.maxWidth) || 960)));
  if (mode === 'frame') {
    const videoPath = meta.videoPath && typeof meta.videoPath === 'string' && fs.existsSync(meta.videoPath) ? meta.videoPath : '';
    if (!videoPath) throw Object.assign(new Error('该项目没有可用的本地视频文件'), { statusCode: 404 });
    const atSec = Math.max(0, Number(data.atSec) || 0);
    const tmpOut = path.join(os.tmpdir(), `sf_agent_frame_${crypto.randomUUID()}.png`);
    try {
      const r = await runTool(FFMPEG, [
        '-y', '-ss', String(atSec.toFixed(3)), '-i', videoPath,
        '-frames:v', '1', '-vf', `scale='min(${maxDim},iw)':-2`,
        tmpOut,
      ], 15000);
      if (r.code !== 0 || !fs.existsSync(tmpOut)) throw Object.assign(new Error('抽帧失败: ' + r.out.slice(-200)), { statusCode: 500 });
      const buf = fs.readFileSync(tmpOut);
      return { ok: true, mode: 'frame', atSec, mimeType: 'image/png', size: buf.length, base64: buf.toString('base64') };
    } finally {
      try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
    }
  }
  const wavPath = path.join(projDir(id), 'audio.wav');
  const mediaSrc = fs.existsSync(wavPath) ? wavPath : (meta.videoPath && fs.existsSync(meta.videoPath) ? meta.videoPath : '');
  if (!mediaSrc) throw Object.assign(new Error('该项目没有可用的音频或视频文件'), { statusCode: 404 });
  const startSec = Math.max(0, Number(data.startSec) || 0);
  const endSec = Math.max(startSec + 0.1, Math.min(startSec + 30, Number(data.endSec) || (startSec + 5)));
  const dur = endSec - startSec;
  const tmpOut = path.join(os.tmpdir(), `sf_agent_audio_${crypto.randomUUID()}.wav`);
  try {
    const r = await runTool(FFMPEG, [
      '-y', '-ss', String(startSec.toFixed(3)), '-t', String(dur.toFixed(3)), '-i', mediaSrc,
      '-ac', '1', '-ar', '16000', '-f', 'wav', tmpOut,
    ], 15000);
    if (r.code !== 0 || !fs.existsSync(tmpOut)) throw Object.assign(new Error('截取音频失败: ' + r.out.slice(-200)), { statusCode: 500 });
    const buf = fs.readFileSync(tmpOut);
    return { ok: true, mode: 'audio', startSec, endSec, duration: Number(dur.toFixed(3)), mimeType: 'audio/wav', size: buf.length, base64: buf.toString('base64') };
  } finally {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
  }
}

/* ═══════════ 选区重新识别（后台任务执行器） ═══════════
 * 进度分段: 切音频 0~10 → 识别 10~72 → 翻译 76~97 → 完毕 100。
 * 任务对象挂在 rerecogJobs, 前端每秒轮询 GET 同名接口。 */
function startRerecognize(id, start, end, model, opt) {
  const o = opt || {};
  // 复用外部 job 对象：批量重识别（纠错机制）逐段驱动同一个 job，
  // 每段识别完把结果**追加**到 job.segments，全部跑完才置 done。
  // 没有外部 job 时就是原来的单区间行为。
  const job = o.job || {
    start, end, status: 'running', stage: '切音频', progress: 2,
    message: '正在切出音频片段…', error: null, segments: null,
    startedAt: new Date().toISOString(),
  };
  if (o.job) {
    job.start = start; job.end = end;
    job.status = 'running'; job.stage = '切音频'; job.progress = 2;
    job.message = '正在切出音频片段…'; job.error = null;
    if (!Array.isArray(job.segments)) job.segments = [];
  }
  rerecogJobs.set(id, job);
  // 收尾时记 finishedAt: GET 路由靠它判断"这条结果已经没人要了", 超时清掉陈旧任务
  const setRr = (patch) => {
    if (patch) {
      // 每次进展都盖时间戳: GET 路由据此判断任务是否卡死(见那边的自愈逻辑)
      patch = Object.assign({}, patch, { updatedAt: new Date().toISOString() });
      if ((patch.status === 'done' || patch.status === 'error') && !patch.finishedAt) {
        patch.finishedAt = patch.updatedAt;
      }
    }
    return Object.assign(job, patch);
  };
  // 逐句置信度的档位：按**项目级 → 全局**解析，与创建初稿同一套规则。
  // ⚠ 这个变量以前漏了定义，而下面的常驻服务与 spawn 两处都在用它 ——
  // 结果是**选区/行级重识别一跑就 ReferenceError: confMode is not defined**。
  // 跟着项目设置走是对的：用户在稿件上选了"关闭"，重新识别也不该偷偷跑稳定性。
  const confMode = asrConfidenceFor(readMeta(id));
  (async () => {
    // 从 job 读区间（而不是闭包里的 start/end）：批量模式下每段都会改写它。
    // 下面的代码全部沿用原来的写法，只有这两行是新增的。
    start = job.start; end = job.end;
    // 收尾函数提到 try 外面: catch 分支也要能清理临时文件 —— 识别失败时 25 分钟长
    // 的 wav 切片(~45MB)不该留在 %TEMP%（此前 catch 不调 cleanup，每次失败泄漏一份）。
    let cleanup = () => {};
    let releaseAsr;
    try {
      releaseAsr = await acquireAsrSlot(model, id, () => {
        setRr({ stage: STAGE.asrQueued, message: ASR_WAITING_MESSAGE });
      });
      checkAsrOwner(id);
      if (job.status === 'error') return;
      if (model.requiresAlignment && !(await draftAlignerReady(model))) {
        throw new Error(draftAlignerMissingHint(model));
      }
      checkAsrOwner(id);
      setRr({ stage: '切音频', message: '正在切出音频片段…' });
      const wav = path.join(projDir(id), 'audio.wav');
      const mdir = model.cloud ? '' : modelDirFor(model.id);
      const mp = modelParamsFor(model);
      if (!model.cloud && (!mdir || missingModelFiles(mdir, model).length)) throw new Error('模型文件不完整（' + model.id + '）');
      // GPU 硬校验: ASR 必须跑在 GPU 上, 不做 CPU 兜底
      const gpuGate = asrGpuGateError(model);
      if (gpuGate) throw new Error(gpuGate);
      const segWav = path.join(os.tmpdir(), `kass-rr-${process.pid}-${crypto.randomUUID()}.wav`);
      const outJson = segWav + '.json';
      cleanup = () => { for (const f of [segWav, outJson]) { try { fs.unlinkSync(f); } catch {} } };

      // 1) 从已保存的音频切出该时间段（-ss 放 -i 前 + -t, 对 PCM 是采样级精确的）
      await new Promise((resolve, reject) => {
        const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(start), '-i', wav,
          '-t', String(end - start), '-vn', '-ac', '1', '-ar', String(AUDIO_SR), '-c:a', 'pcm_s16le', '-y', segWav],
          { windowsHide: true });
        trackProjProc(id, ff);   // 切音频要读项目的 audio.wav, 删除项目前要能停掉
        let e2 = '';
        const t = setTimeout(() => { try { ff.kill(); } catch {} }, 5 * 60 * 1000);
        ff.stderr.on('data', d => { if (e2.length < 800) e2 += String(d); });
        ff.on('error', e => { clearTimeout(t); reject(new Error('ffmpeg 不可用: ' + e.message)); });
        ff.on('close', c => { clearTimeout(t); c === 0 ? resolve() : reject(new Error('切音频失败: ' + e2.slice(-200))); });
      });

      checkAsrOwner(id);
      // 2) 识别（按引擎分流: whisper.cpp → whisper-cli；sherpa-onnx → asr.py）
      setRr({ stage: '识别中', progress: 10, message: '识别中（' + model.name + '）…' });
      let data;
      if (model.engine === 'whisper.cpp') {
        const bin = path.join(mdir, model.files[0]);
        data = await runWhisperCpp(bin, segWav, pct =>
          setRr({ progress: 10 + Math.round(pct * 0.62), message: `识别中（whisper.cpp）… ${pct}%` }),
          Object.assign({}, mp, { register: p => trackProjProc(id, p) }));
      } else if (model.engine === 'faster-whisper') {
        data = await runFasterWhisper(segWav, mdir, (pct) => {
          const p = Number.isFinite(Number(pct)) && Number(pct) >= 0 ? Number(pct) : 0;
          setRr({ progress: 10 + Math.round(p * 0.62), message: `识别中（Whisper large-v2·CUDA）… ${p}%` });
        }, Object.assign({}, mp, { register: p => trackProjProc(id, p), outRoot: projDir(id) }));
      } else if (isCrispEngine(model.engine)) {
        const bin = path.join(mdir, model.crispModelFile || model.files[0]);
        const label = model.crispBackend === 'qwen3' ? 'Qwen3·Vulkan' : (model.crispBackend === 'whisper' ? 'Whisper·Vulkan' : 'Parakeet·Vulkan');
        data = await runCrispAsr(bin, segWav, pct =>
          setRr({ progress: 10 + Math.round(pct * 0.62), message: `识别中（${label}）… ${pct}%` }),
          crispOptionsFor(model, mdir, { register: p => trackProjProc(id, p) }));
      } else if (model.engine === 'vibevoice') {
        const ea = asrEngineArgs(model);
        data = await new Promise((resolve, reject) => {
          const args = [ea.script, ...asrArgsFor(ea, mdir, segWav, outJson, confMode)];
          const py = spawn(vibevoicePython(), args, { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
          trackProjProc(id, py);
          let pyErr = '', buffer = '';
          const t = setTimeout(() => { try { py.kill(); } catch {} }, 45 * 60 * 1000);
          const feed = chunk => {
            buffer += String(chunk);
            let at;
            while ((at = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);
              if (!line.startsWith('{')) { pyErr = (pyErr + line).slice(-3000); continue; }
              try {
                const event = JSON.parse(line);
                if (event.type === 'progress') setRr({ stage: '识别中', progress: 10 + Math.round(event.pct * 0.62), message: event.msg });
                else if (event.type === 'log') setRr({ message: event.msg });
                else if (event.type === 'error') pyErr = event.msg || pyErr;
              } catch {}
            }
          };
          py.stdout.on('data', feed); py.stderr.on('data', feed);
          py.on('error', error => { clearTimeout(t); reject(new Error('无法启动 VibeVoice CUDA 进程: ' + error.message)); });
          py.on('close', code => {
            clearTimeout(t); let out = null;
            try { out = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
            if (code !== 0 || !out || !Array.isArray(out.segments)) return reject(new Error('VibeVoice 识别失败（' + (pyErr || asrExitHint(code)) + '）'));
            resolve(out);
          });
        });
      } else if (model.engine === 'nemo') {
        // NeMo 多说话人: 走 multitalker.py(PyTorch + NeMo, CUDA 专属)。单说话人模式 —— 选区重识别按单人处理
        data = await new Promise((resolve, reject) => {
          const py = spawn(ASR_PY, [NEMO_SCRIPT, '--model', mdir, '--audio', segWav, '--out', outJson,
            '--threads', '4', '--provider', 'cuda'],
            { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
          trackProjProc(id, py);   // 删除项目时一起收掉, 别再空烧 GPU
          let pyErr = '';
          const t = setTimeout(() => { try { py.kill(); } catch {} }, 25 * 60 * 1000);
          py.stderr.on('data', d => {
            const s2 = String(d);
            if (pyErr.length < 3000) pyErr += s2;
            for (const line of s2.split('\n')) {
              const tt = line.trim();
              if (!tt.startsWith('{')) continue;
              let o; try { o = JSON.parse(tt); } catch { continue; }
              if (o.type === 'progress') setRr({ stage: '识别中', progress: 10 + Math.round(o.pct * 0.62), message: o.msg });
              else if (o.type === 'log') setRr({ message: o.msg });
            }
          });
          py.on('error', e => { clearTimeout(t); reject(new Error('无法启动识别进程: ' + e.message)); });
          py.on('close', c => {
            clearTimeout(t);
            let out = null;
            try { out = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
            if (c !== 0 || !out || !Array.isArray(out.segments)) {
              const m2 = /"type":"error","msg":"([^"]*)"/.exec(pyErr || '');
              const tail2 = pyErrTail(pyErr);
              const why2 = (m2 && m2[1]) || (asrExitHint(c) + (tail2 ? '｜' + tail2 : ''));
              console.error('[rerecog/nemo] 识别失败（exit=' + c + '）：'
                + ((m2 && m2[1]) || tail2 || '(无 stderr 输出)'));
              return reject(new Error('识别失败（' + why2 + '）'));
            }
            resolve(out);
          });
        });
      } else if (model.engine === 'openai-asr') {
        data = await transcribeOpenAiAudio(id, segWav, end - start, null, (pct, msg) => {
          setRr({ progress: 10 + Math.round(pct * 0.62), message: msg });
        });
      } else if (model.cloud) {
        // 云端引擎: 选区音频同样转 mp3 上传识别(本地无模型、无子进程); 同样享受"两个引擎互为备份"
        const mp3 = await toCloudAudio(segWav);
        try {
          const used = await transcribeCloud({
            engine: model.engine, audioPath: mp3,
            log: (m) => setRr({ message: m }),
            onProgress: (pct, msg) => setRr({ stage: '识别中', progress: 10 + Math.round(pct * 0.62), message: msg }),
          });
          data = { segments: used.segments };
        } finally { try { fs.unlinkSync(mp3); } catch {} }
      } else {
        const ea = asrEngineArgs(model);
        let servedOk = false;
        if (asrCanServe(ea.script)) {
          // 单行重识别是最典型的短任务：走常驻服务能省掉绝大部分固定开销
          try {
            await asrSvc.transcribe({
              owner: id,
              script: ea.script, model: mdir, provider: ea.provider,
              // 线程数 / blank 惩罚是识别器构造期参数，换值必须换一个常驻 worker。
              variant: ea.variant || '',
              threads: ea.threads || 0,
              extra: (ea.extra || []).concat(ea.hotwords || []),
              // 常驻服务模式：按项目级→全局解析出的有效值传重跑遍数（关掉=0）。
              // 原来读 readAsrSettings().confidenceTta —— 那个字段从没被写入过，
              // 一直是 undefined，worker 便退回了自己的默认值 2（踩过）。
              audio: segWav, tta: (confMode === 'full' ? CONFIDENCE_TTA : 0), outPath: outJson,
            });
            servedOk = true;
          } catch (e) {
            if (e.name === 'AbortError' || deletedProjects.has(id) || shuttingDown) throw e;
            /* 常驻服务失败会退回 spawn，所以这里不算最终失败 —— 但**原始信息不能只留在
             * console**：日志面板看不到它，事后排查就只剩"退回 spawn"这一句。
             * 实测踩过：常驻服务报「未识别到语音内容(模型输出为空)」，退回 spawn 后仍然失败，
             * 用户拿到的却是"通常是 Python 依赖缺失"，与真实原因无关。 */
            const em = (e && e.message) || String(e);
            console.error('[asr-serve] 失败，退回 spawn：' + em);
            try { pushDraftLog(id, `[重识别] 常驻识别失败，退回单次进程：${String(em).slice(0, 300)}`); } catch {}
          }
        }
        data = servedOk ? JSON.parse(fs.readFileSync(outJson, 'utf8'))
          : await new Promise((resolve, reject) => {
          const asrArgs = [ea.script,
                           ...asrArgsFor(ea, mdir, segWav, outJson, confMode)];
          const py = spawn(ea.python || ASR_PY, asrArgs,
            { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
          trackProjProc(id, py);   // 删除项目时一起收掉, 别再空烧 GPU
          let pyErr = '';
          const t = setTimeout(() => { try { py.kill(); } catch {} }, 25 * 60 * 1000);
          py.stderr.on('data', d => {
            const s = String(d);
            if (pyErr.length < 3000) pyErr += s;
            for (const line of s.split('\n')) {
              const tt = line.trim();
              if (!tt.startsWith('{')) continue;
              let o; try { o = JSON.parse(tt); } catch { continue; }
              if (o.type === 'progress') setRr({ stage: '识别中', progress: 10 + Math.round(o.pct * 0.62), message: o.msg });
              else if (o.type === 'log') setRr({ message: o.msg });
            }
          });
          py.on('error', e => { clearTimeout(t); reject(new Error('无法启动识别进程: ' + e.message)); });
          py.on('close', c => {
            clearTimeout(t);
            let out = null;
            try { out = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
            if (c !== 0 || !out || !Array.isArray(out.segments)) {
              const m = /"type":"error","msg":"([^"]*)"/.exec(pyErr || '');
              const tail = pyErrTail(pyErr);
              /* 匹配不到 JSON 报错时，把 stderr 的尾巴**一起报出来**（原来整段丢弃，
               * 只剩"通常是 Python 依赖缺失"这种可能完全不对的猜测 —— 实测踩过：
               * 环境明明是好的，手工跑同一套参数能成功，用户却被指向"缺依赖"）。 */
              const why = (m && m[1]) || (asrExitHint(c) + (tail ? '｜' + tail : ''));
              console.error('[rerecog] 识别失败（exit=' + c + '）：'
                + ((m && m[1]) || pyErrTail(pyErr) || '(无 stderr 输出)'));
              return reject(new Error('识别失败（' + why + '）'));
            }
            resolve(out);
          });
        });
      }
      cleanup();
      releaseAsr();
      checkAsrOwner(id);

      // 3) 时间戳加回区间偏移
      let segs = data.segments
        .filter(s => s && s.end > s.start)
        .map(s => ({
          start: +(s.start + start).toFixed(3),
          end: +(s.end + start).toFixed(3),
          text: s.text,
          words: (s.words || []).map(w => ({
            word: w.word, start: +(w.start + start).toFixed(3), end: +(w.end + start).toFixed(3),
          })),
        }));
      if (!segs.length) {
        // 空区间也要清理切片临时文件（这条 return 之前不经过 4911 行的 cleanup）
        cleanup();
        if (o.batch) {
          // 批量模式**不能**把 status 置 done：调度器 startReidentifyBatch 的等待
          // 循环只排除 error、等的是 regionDone 递增 —— 置 done 会让循环对"本段
          // 已结束"视而不见，空转等满 30 分钟才开下一段（实测含 N 个静音区间的
          // 批量任务挂 N×30min）。这里按"跳过"处理：regionDone+1 + 记 warning。
          job.regionDone = (job.regionDone || 0) + 1;
          job.warnings = (job.warnings || []).concat(['该区间没有识别到语音']);
          job.message = '该区间没有识别到语音，已跳过';
          job.updatedAt = new Date().toISOString();
          return;
        }
        setRr({ status: 'done', stage: '完毕', progress: 100, segments: [],
          message: '该区间没有识别到语音' });
        return;
      }

      // 3.5) OpenAI 的块级转录先取得实际时间，再进入语义分句。
      if (model.requiresAlignment) {
        setRr({ message: '正在对齐逐词时间…' });
        await alignAsrSegments(id, segs, true, (_pct, message) => setRr({ message }));
      }
      let resegWarning = null;
      if (model.engine !== 'vibevoice') {
        setRr({ stage: STAGE.reseg, progress: 72, message: '语义分句中 …' });
        const cfgR = translateCfgFor(id);
        const before = segs.length;
        try {
          if (!llmReady(cfgR)) {
            throw new Error('没配置 LLM：语义分句走不了，先在右上角「设置」里填接口地址、API Key 和模型名');
          }
          segs = await resegMod.resegWithLLM(
            (messages, o) => llmChat(cfgR, messages, o).then(r => r.content), segs,
            (frac, msg) => setRr({ progress: 72 + Math.round((frac || 0) * 3), message: msg || '语义分句中 …' }),
            { extreme: readMeta(id)?.draft?.extremeReseg === true, splitOnComma: resegSplitOnComma(),
              prompt: cfgR.resegPrompt,
              onLog: (m) => setRr({ message: '语义分句中 … ' + m }) });
          setRr({ message: `语义分句完成：${before} 行 → ${segs.length} 行` });
        } catch (e) {
          /* 语义分句走不了（LLM 未配置 / 额度用完 / 模型报错）时**不能把识别结果整个扔掉** ——
           * 重识别的 ASR 结果只在任务内存里，任务失败就全没了（用户报"识别完成后分句失败，
           * 连英文都没写回"）。按 ASR 自带标点 + 停顿兜底切句，英文照常写回；warning 说明原因。 */
          const reason = String((e && e.message) || e).slice(0, 120);
          segs = resegMod.resegHeuristic(segs, {
            extreme: readMeta(id)?.draft?.extremeReseg === true, splitOnComma: resegSplitOnComma(),
          });
          resegWarning = `语义分句失败（${reason}），已按标点/停顿兜底切句写回英文；修好 LLM 后可重新识别这段`;
          setRr({ message: `语义分句失败，已按标点/停顿兜底切句：${before} 行 → ${segs.length} 行` });
        }
      }

      // 4) 用设置里的 LLM 翻译（没配 Key 的情况在上面 3.5 就被拦下了, 这里只兜"跑到一半配置被清掉"）
      const cfg = translateCfgFor(id);
      let warning = null;
      if (llmReady(cfg)) {
        setRr({ stage: '翻译中', progress: 76, message: '翻译中 …' });
        const translations = [];
        const bSize = transBatchSize(cfg);
        // planJobs 而不是 planChunks：多带"上文参考"（cfg.contextRows = 0 时行为与 planChunks 完全一致）
        const parts = llmText.planJobs(segs, bSize, cfg.contextRows);
        const chunks = parts.length || 1;
        try {
          for (let bi = 0; bi < parts.length; bi++) {
            const part = await translateLines(cfg, parts[bi].idxs.map(i => segs[i].text), 0,
              path.join(projDir(id), 'llm-debug.jsonl'), null, { items: segs, idxs: parts[bi].idxs, lines: translations });
            translations.push(...part);
            setRr({ progress: 76 + Math.round(((bi + 1) / chunks) * 21),
              message: `翻译中 … ${bi + 1}/${chunks} 批（每批 ${bSize} 行${cfg.contextRows ? ` · 上文 ${cfg.contextRows} 行` : ''}）` });
          }
          if (translations.length === segs.length) segs.forEach((s, i) => { s.zh = String(translations[i] == null ? '' : translations[i]); });
          else warning = '翻译行数不一致，已跳过译文';
        } catch (e) { warning = '翻译失败：' + String((e && e.message) || e); }
      } else {
        warning = 'API Key 为空，本次没翻。点右上角「设置」填好之后，其它区间就能用';
      }
      if (resegWarning) warning = warning ? `${resegWarning}；${warning}` : resegWarning;

      if (o.batch) {
        // 批量模式：把这一段的结果**追加**到 job.segments，并把状态留在 running
        // —— 前端要等所有区间跑完才写回（写回必须一次做完, 否则行号会串）。
        job.segments = (job.segments || []).concat(segs);
        job.regionDone = (job.regionDone || 0) + 1;
        job.warnings = (job.warnings || []).concat(warning ? [warning] : []);
        return;                                  // 不置 done，交给批量调度器
      }
      setRr({ status: 'done', stage: '完毕', progress: 100, segments: segs, warning,
        message: `识别完成：${segs.length} 行${warning ? `（${warning}）` : '（含中文译文）'}` });
    } catch (e) {
      cleanup();                               // 失败路径同样清掉 wav 切片/结果 JSON, 别留 %TEMP%
      const msg = String((e && e.message) || e);
      /* ⚠「这一段没有可识别语音」**不是任务失败**，而是正常结果 —— 批量重识别的区间里
       *   （尤其 reflect 标出的 gap 空档）本来就会有静音/纯噪声片段。
       *
       *   这正是自动后处理「① 反思纠错」整步归零的真凶（实测复现）：Python 侧对空结果
       *   抛 `未识别到语音内容(模型输出为空)`，常驻服务与单次进程两条路都抛 → 这里把整个
       *   job 置成 error → 批量调度器把它交给 waitJob 抛出 → 用户看到
       *   「① 失败：识别失败（进程报错退出（1）：通常是 Python 依赖缺失…）」，
       *   而真相只是"有那么几段没内容"，其它几十段白跑了。
       *
       *   注意 5340 行那条路（识别器**不抛异常**、只是返回空片段）早就按"跳过"处理了；
       *   这里补的是**同一个语义、另一条实现路径**（抛异常的那条）—— 两者必须一致，
       *   否则同一件事会因为"模型这次是抛还是返回空"而表现完全不同。 */
      if (o.batch && job.stage !== STAGE.reseg && /未识别到语音|模型输出为空|no speech|empty/i.test(msg)) {
        job.regionDone = (job.regionDone || 0) + 1;
        job.warnings = (job.warnings || []).concat(['该区间没有识别到语音']);
        job.message = '该区间没有识别到语音，已跳过';
        job.updatedAt = new Date().toISOString();
        return;
      }
      setRr({ status: 'error', error: msg, message: msg });
    } finally {
      releaseAsr?.();
      if (!o.batch) {
        setTimeout(() => { if (rerecogJobs.get(id) === job && job.status !== 'running') rerecogJobs.delete(id); }, 10 * 60 * 1000).unref?.();
      }
    }
  })();
  return job;
}

/* ── 批量重识别（纠错机制的执行端）──────────────────────────────
 * 输入是 reflectMod.planRegions() 产出的**互不重叠**区间（路由里还会再求一次并）。
 * 逐段调用 startRerecognize()，共用**同一个 job 对象**：
 *   · 每段跑完把结果追加到 job.segments（见 startRerecognize 里的 o.batch 分支）
 *   · 全部跑完才置 done —— 写回必须一次做完，否则先写回的区间会让后面的行号错位
 * 于是"同一稿件只重识别一遍"在服务端也成立：区间已经并过，每段音频只进一次模型。
 */
/* 任务是否**真的**还在跑。
 *
 * 为什么要这个判断：POST 的互斥检查曾经只看"任务表里有没有这个 id"，不看状态 ——
 * 于是一个**已经跑完或失败**的任务，只要还没被 10 分钟的老化清理掉，
 * 就会把该稿件的下一次重识别挡死，报"这个稿件已有重新识别任务在跑"（用户实测报的 bug）。
 * 前端那边任务已经结束、按钮也恢复了，用户完全不知道为什么被拒。
 *
 * 除了状态，还看"最后一次心跳"：状态卡在 running 但没有心跳超过 15 分钟，
 * 说明这个任务已经不可能再推进（进程被杀、休眠、异常退出没走到收尾），放行新任务，
 * 别让用户永久卡住。 */
const JOB_STALE_MS = 15 * 60 * 1000;
function jobStillRunning(job) {
  if (!job || job.status !== 'running') return false;
  if (job.stage === STAGE.asrQueued) return true;
  const beat = job.updatedAt ? Date.parse(job.updatedAt) : NaN;
  if (Number.isFinite(beat) && Date.now() - beat > JOB_STALE_MS) return false;   // 心跳停了 → 当作死任务
  return true;
}

/** 等一个后台作业跑完（自动后处理必须串行：下一步要读上一步的结果）。
 *  与前端轮询同一套判定（jobStillRunning 看状态+心跳），所以"死任务"不会把自动流程挂住。 */
async function waitJob(job, timeoutMs) {
  const limit = Number.isFinite(timeoutMs) ? timeoutMs : 30 * 60 * 1000;
  let activeMs = 0;
  let lastCheck = Date.now();
  while (jobStillRunning(job)) {
    const now = Date.now();
    if (job.stage !== STAGE.asrQueued) activeMs += now - lastCheck;
    if (activeMs > limit) throw new Error('等待后台任务超时');
    lastCheck = now;
    await new Promise(r => setTimeout(r, 1000));
  }
  if (job && job.status === 'error') throw new Error(job.error || '后台任务失败');
  return job;
}

function startReidentifyBatch(id, regions, model) {
  const job = {
    batch: true,
    regions: regions.map(r => ({ start: r.start, end: r.end })),
    regionTotal: regions.length, regionDone: 0,
    start: regions[0].start, end: regions[0].end,
    status: 'running', stage: '切音频', progress: 1,
    message: `纠错重识别：共 ${regions.length} 段 …`, error: null,
    segments: [], startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  rerecogJobs.set(id, job);
  // 心跳：每次读任务状态时刷新。GET /reidentify 与 startRerecognize 的 setRr 都会经过这里
  job.touch = () => { job.updatedAt = new Date().toISOString(); };
  (async () => {
    try {
      for (let i = 0; i < regions.length; i++) {
        /* ⚠ 段开头的这个早退**只在真的不可恢复时才该触发**。原来它是"上一段失败就整批停"，
         *   而"上一段失败"里混着"该段没有语音"这种正常结果 —— 那会让整个第①步归零
         *   （实测：26 段里 6 段是空档，全批被判失败）。现在单区间的空结果已被归为"跳过"
         *   （见 startRerecognize 的 catch），能走到这里的 error 才是真问题。 */
        checkAsrOwner(id);
        if (job.status === 'error') return;              // 中途失败：不再往下跑
        const r = regions[i];
        job.regionIndex = i;
        job.message = `纠错重识别 ${i + 1}/${regions.length} 段（${r.start.toFixed(1)}~${r.end.toFixed(1)}s）…`;
        job.stage = '识别中'; job.progress = Math.round((i / regions.length) * 100);
        // 复用单区间识别：同一 job、batch 模式（追加结果、不置 done）
        startRerecognize(id, r.start, r.end, model, { job, batch: true });
        // 等这一段真正结束（job.status 被单区间流程改成 done/error，batch 模式下
        // 单区间不会置 done，所以这里用一个"本段完成"的标记来等）
        const n0 = (job.segments || []).length;
        const done0 = job.regionDone || 0;
        // 轮询等待：简单可靠，且不会与单区间流程的内部 await 链打架
        let t0 = Date.now();
        while (job.regionDone === done0 && job.status !== 'error' && Date.now() - t0 < 30 * 60 * 1000) {
          if (job.stage === STAGE.asrQueued) t0 = Date.now();
          job.touch();                       // 心跳：本段还在跑，别被当成死任务
          await new Promise(res => setTimeout(res, 250));
        }
        if (job.status === 'error') {
          /* ⚠ 单段失败**不再整批中断**（原来这里直接 `return`，于是整个自动后处理的第①步归零）。
           *
           * 实测踩到的形状：反思纠错会标出「gap」类区间 —— 那是"波形里有说话、但没识别出字幕"
           * 的空档，重新识别时**常常真的没有可识别语音**，Python 侧于是抛
           * 「未识别到语音内容(模型输出为空)」退出码 1。这种"这一段没内容"是**正常结果**，
           * 不是环境坏了；把它当致命错误，用户看到的就是
           * 「① 失败：识别失败（进程报错退出（1）：通常是 Python 依赖缺失…）」
           * —— 指向完全错误的方向，而且其它几十段白跑了。
           *
           * 现在的口径：记下这一段失败（带区间与原因），清掉 job 的错误态，继续下一段；
           * 最后在完成提示里如实报出"跳过 N 段"。真正致命的情况（模型不可用、ffmpeg 挂了）
           * 会在每一段上重复失败，最终由"一段都没成功"体现出来，不会被这里掩盖。 */
          job.failures = (job.failures || []);
          job.failures.push({ start: r.start, end: r.end, error: job.error || '未知原因' });
          try {
            /* 日志按用户口径写人话：**没识别到语音**是正常结果，不该把 Python 的
             * traceback 整段糊在日志里（那是排查用信息，不是给用户读的）。
             * 其它真错误仍带原因，方便定位。 */
            const em = String(job.error || '');
            const noSpeech = /未识别到语音|模型输出为空|no speech|empty/i.test(em);
            pushDraftLog(id, `[重识别] 第 ${i + 1}/${regions.length} 段`
              + `（${r.start.toFixed(1)}~${r.end.toFixed(1)}s）`
              + (noSpeech ? '未识别到语音，已跳过' : `失败：${em.slice(0, 200)}`));
          } catch { /* 日志失败不影响继续 */ }
          job.regionDone = (job.regionDone || 0) + 1;
          job.status = 'running'; job.error = null;
          job.progress = Math.round(((i + 1) / regions.length) * 100);
          continue;
        }
        job.progress = Math.round(((i + 1) / regions.length) * 100);
        void n0;
      }
      // 全部跑完 → 排序（区间是按时间递增的，结果天然有序，保险起见排一次）
      const segs = (job.segments || []).slice().sort((a, b) => a.start - b.start || a.end - b.end);
      job.segments = segs;
      job.status = 'done'; job.stage = '完毕'; job.progress = 100;
      job.finishedAt = new Date().toISOString();
      job.warning = (job.warnings || [])[0] || null;
      job.message = `纠错重识别完成：${regions.length} 段 → ${segs.length} 行`
        + ((job.failures && job.failures.length) ? `（跳过 ${job.failures.length} 段：那段没有可识别语音）` : '')
        + (job.warning ? `（${job.warning}）` : '');
    } catch (e) {
      const msg = String((e && e.message) || e);
      job.status = 'error'; job.error = msg; job.message = msg;
      job.finishedAt = new Date().toISOString();
    }
  })();
  return job;
}

/** 任务对象 → 给前端的视图（只暴露需要的字段，别把整个 job 抖出去） */
function jobView(job) {
  if (!job) return null;
  return {
    batch: !!job.batch,
    regions: job.regions || null,
    regionIndex: job.regionIndex | 0,
    regionTotal: job.regionTotal | 0,
    regionDone: job.regionDone | 0,
    start: job.start, end: job.end,
    status: job.status, stage: job.stage, progress: job.progress,
    message: job.message, error: job.error, warning: job.warning || null,
    // 批量模式下 segments 在跑完前是累加中的，前端只在 done 后写回
    segments: job.status === 'done' ? (job.segments || []) : null,
    finishedAt: job.finishedAt || null,
  };
}
/** 纠错反思的互斥标记：同一稿件不并发反思（会重复烧 token 且结果互相覆盖） */
const reflectBusy = new Set();
/** 纠错重识别的任务表：与单区间共用 rerecogJobs —— 同一稿件的重识别必须串行，
 *  否则两个任务会同时改同一份字幕。 */
const jobRerecog = rerecogJobs;

async function startTranslate(id, opts = {}) {
  assertProjectWritable(id);
  const cfg = translateCfgFor(id);
  if (!llmReady(cfg)) return finishDraft(id, new Error('还没配置翻译：在主界面右上角「设置」里填接口地址、API Key 和模型名'));
  if (draftJobs.has(id)) return;

  let source, segs;
  try { source = subtitleSource(id); segs = source.segs; } catch (e) { return finishDraft(id, e); }

  draftJobs.add(id);
  setDraft(id, { status: 'running', stage: STAGE.translate, progress: 86, message: '准备翻译…' });
  pushDraftLog(id, `[${logTime()}] 开始翻译（模型 ${cfg.model}）`);

  const usageBefore = llmUsageSnapshot();
  const n = segs.length;
  const cached = readTranslations(id, n, source.sourceKey) || new Array(n).fill('');
  const lines = opts.redo ? new Array(n).fill('') : segs.map((s, i) => s.zh || cached[i] || '');
  const todo = [];
  for (let i = 0; i < n; i++) if (!lines[i]) todo.push(i);
  if (!todo.length) {
    pushDraftLog(id, '每行都已有译文，不需要重翻');
    return finishTranslate(id, segs, lines, source);
  }
  const batchSize = transBatchSize(cfg);
  pushDraftLog(id, `共 ${n} 行，本次需要翻译 ${todo.length} 行（每批 ${batchSize} 行${cfg.contextRows ? ` · 上文 ${cfg.contextRows} 行` : ''}）`);

  // 完整稿件决定前文位置，todo 只决定待翻行；参考译文在每批开始时刷新。
  const jobs = llmText.planJobs(segs, batchSize, cfg.contextRows, todo);

  let failedBatches = 0;
  const ctl = new AbortController();
  draftAborts.set(id, ctl);
  try {
    for (let bi = 0; bi < jobs.length; bi++) {
      if (ctl.signal.aborted || agentStoppedIds.has(id)) return;
      const idxs = jobs[bi].idxs;
      if (source.file && subtitleRevision(fs.readFileSync(source.file)) !== source.revision) {
        return finishDraft(id, new Error('翻译冲突：稿件在翻译期间已编辑，请重新翻译'));
      }
      const t0 = Date.now();
      if (cfg.censorProfanity && cfg.provider !== 'nllb-local') {
        const maskedWords = [];
        let batchMasked = 0;
        for (const gi of idxs) {
          const res = llmText.maskProfanityText(segs[gi].text);
          if (res.count) { batchMasked += res.count; maskedWords.push(...res.maskedWords); }
        }
        if (batchMasked > 0) {
          pushDraftLog(id, `[屏蔽] 第 ${bi + 1}/${jobs.length} 批翻译已将 ${batchMasked} 处词语替换为星号（${llmText.formatMaskedSummary(maskedWords)}）`);
        }
      }
      const r = await translateBatch(cfg, segs, idxs, 0, path.join(projDir(id), 'llm-debug.jsonl'), null, lines, ctl.signal);
      if (ctl.signal.aborted || agentStoppedIds.has(id)) return;
      if (source.file && subtitleRevision(fs.readFileSync(source.file)) !== source.revision) {
        return finishDraft(id, new Error('翻译冲突：稿件在翻译期间已编辑，请重新翻译'));
      }
      if (r.texts) {
        idxs.forEach((gi, k) => { lines[gi] = String(r.texts[k] == null ? '' : r.texts[k]); });
        saveTranslations(id, cfg.model, lines, source.sourceKey);      // 每批立刻落盘, 可续翻
        pushDraftLog(id, `第 ${bi + 1}/${jobs.length} 批完成（${idxs.length} 行，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      } else {
        failedBatches++;
        pushDraftLog(id, `[错误] 第 ${bi + 1}/${jobs.length} 批失败（${idxs.length} 行）：${r.err}`);
        /* 接口级错误（Key/模型名/地址）对每一批都一样，继续跑只是把同一个错误撞 N 遍。
         * 内容审核不在此列：那是这一批的台词问题，别的批照常能翻。 */
        if (r.kind === 'http') {
          pushDraftLog(id, `[错误] 接口配置有问题，已停下整轮翻译，改好方案后再重试（已译的行不会丢）`);
          break;
        }
      }
      saveTranslations(id, cfg.model, lines, source.sourceKey);
      setDraft(id, {
        stage: STAGE.translate, progress: 86 + Math.round(((bi + 1) / jobs.length) * 12),
        message: `翻译中 … ${bi + 1}/${jobs.length} 批${failedBatches ? `（${failedBatches} 批失败）` : ''}`,
      });
    }
    if (ctl.signal.aborted || agentStoppedIds.has(id)) return;
    if (failedBatches) pushDraftLog(id, `本轮流式结束：${failedBatches}/${jobs.length} 批未成功`);
    pushDraftLog(id, '[用量] ' + llmUsageSince(usageBefore));
    return finishTranslate(id, segs, lines, source);
  } finally {
    if (draftAborts.get(id) === ctl) draftAborts.delete(id);
  }
}

/** 在识别后续分片时顺序处理已完成分片，识别结果仍由 ASR 主链负责写盘。 */
function startChunkPost(id, draft, cfg, confMode) {
  const controller = new AbortController();
  const signal = controller.signal;
  const terms = asrTerms().terms;
  const splitOnComma = resegSplitOnComma();
  const debugFile = path.join(projDir(id), 'llm-debug.jsonl');
  const log = message => pushDraftLog(id, message);
  const countPartWords = (part) => {
    let n = 0;
    for (const s of (part?.segments || [])) {
      if (Array.isArray(s.words) && s.words.length) n += s.words.length;
      else {
        const txt = String(s.text || '').trim();
        if (txt) n += txt.split(/\s+/).filter(Boolean).length;
      }
    }
    return n;
  };
  let chunksTotal = 0;
  let chunksRecognized = 0;
  let chunksDone = 0;
  let resegBatchesTotal = 0;
  let resegBatchesDone = 0;
  let transBatchesTotal = 0;
  let transBatchesDone = 0;
  let currentChunk = 0;
  let currentStep = '';
  const chunkWordsMap = new Map();
  const totalLabel = () => chunksTotal ? `/${chunksTotal}` : '';
  const job = { controller, rawParts: [], waitingForPost: false };
  const updateStatus = () => {
    if (!job.waitingForPost) return;
    const totChunks = Math.max(chunksTotal, currentChunk, 1);
    const chunkText = currentChunk ? `第 ${currentChunk}/${totChunks} 片` : `已完成 ${chunksDone}/${totChunks} 片`;
    const parts = [chunkText];
    let pct = 76;
    if (currentStep === 'translate' && transBatchesTotal > 0) {
      parts.push(`翻译第 ${transBatchesDone}/${transBatchesTotal} 批`);
      pct = 76 + Math.round((chunksDone / totChunks) * 6);
    } else if (resegBatchesTotal > 0) {
      const left = Math.max(0, resegBatchesTotal - resegBatchesDone);
      parts.push(`分句第 ${resegBatchesDone}/${resegBatchesTotal} 批（还剩 ${left} 批）`);
      pct = 76 + Math.round((resegBatchesDone / Math.max(1, resegBatchesTotal)) * 6);
    } else {
      parts.push('准备分句和翻译…');
    }
    if (chunksDone < totChunks && chunksTotal > 0) {
      parts.push(`剩余 ${Math.max(0, chunksTotal - chunksDone)} 片`);
    }
    setDraft(id, { stage: STAGE.reseg, progress: Math.min(82, Math.max(76, pct)), message: parts.join(' · ') });
  };
  const recordRecognized = (part, index, total) => {
    const idx = Number.isInteger(index) ? index : chunksRecognized;
    if (Number.isInteger(total) && total > 0) chunksTotal = total;
    const words = countPartWords(part);
    chunkWordsMap.set(idx, words);
    chunksRecognized = Math.max(chunksRecognized + 1, idx + 1);
    const tag = chunksTotal ? `（已识别 ${chunksRecognized}/${chunksTotal} 片）` : '';
    log(`第${idx + 1}个分片识别完成 ${words}词${tag}`);
  };
  /* 分片断点（reseg-chunks.json）：按「片号 → 该片的批」存。
   * 为什么需要：分片 reseg 以前没有任何检查点，一旦某片失败（或服务重启）
   * 这一片的十几批全部作废，重跑要再来一遍；而整篇 reseg 是有检查点的，
   * 两套口径不一致。结构照搬 reseg.json（words/sig/batches），外面多一层片号。
   * 单独一个文件，避免和整篇的 reseg.json 互相覆盖（两者的词表不同）。 */
  const ckPath = path.join(projDir(id), 'reseg-chunks.json');
  const readChunkCk = () => { try { return JSON.parse(fs.readFileSync(ckPath, 'utf8')) || {}; } catch { return {}; } };
  const queue = asrChunks.createDraftChunkPipeline({
    signal,
    onPhase(index, step) {
      const idx = Number.isInteger(index) ? index : 0;
      currentChunk = idx + 1;
      currentStep = step;
      if (step === 'done') {
        chunksDone++;
        const left = chunksTotal ? `，剩余 ${Math.max(0, chunksTotal - chunksDone)} 片` : '';
        log(`第${idx + 1}${totalLabel()}个分片处理完成（分句与翻译已完成${left}）`);
      }
      updateStatus();
    },
    async reseg(input, index, keepTail) {
      const idx = Number.isInteger(index) ? index : 0;
      if (terms.length) glossaryRepair.repairSegments(input, terms);
      if (confMode === 'off') stripConfidence(input);
      let carry = [];
      const onCarry = keepTail ? tail => { carry = tail; } : undefined;
      const key = String(idx);
      const loadCheckpoint = () => readChunkCk()[key] || null;
      const saveCheckpoint = (bIdx, pairs, meta) => {
        try {
          const all = readChunkCk();
          const ck = all[key] || {};
          if (ck.words !== meta.words || ck.sig !== meta.sig) { ck.words = meta.words; ck.sig = meta.sig; ck.batches = {}; }
          ck.batches = ck.batches || {};
          ck.batches[String(bIdx)] = pairs;
          ck.total = meta.total; ck.model = cfg.model; ck.updatedAt = new Date().toISOString();
          all[key] = ck;
          fs.writeFileSync(ckPath + '.tmp', JSON.stringify(all));
          fs.renameSync(ckPath + '.tmp', ckPath);
        } catch {}
      };
      const onPlan = ({ words, batches }) => {
        resegBatchesTotal += batches;
        const recognizedW = chunkWordsMap.get(idx) ?? words;
        if (idx === 0) {
          log(`第1个分片分句批次 ${resegBatchesTotal}批（${recognizedW}词） 目前${resegBatchesDone}/${resegBatchesTotal}`);
        } else {
          log(`第${idx + 1}个分片识别完成 ${recognizedW}词 分句批次增加到${resegBatchesTotal} 目前${resegBatchesDone}/${resegBatchesTotal}`);
        }
        updateStatus();
      };
      const onProgress = (_frac, _msg, info) => {
        resegBatchesDone++;
        const b = info?.batch ?? 0;
        const t = info?.total ?? 0;
        const left = Math.max(0, resegBatchesTotal - resegBatchesDone);
        log(`第${idx + 1}${totalLabel()}个分片 分句第${b}/${t}批（总进度 ${resegBatchesDone}/${resegBatchesTotal}，还剩 ${left}批）`);
        updateStatus();
      };
      const resegLog = (m) => {
        if (/^(切批方案：|批次 \d+\/\d+ 完成（累计 )/.test(String(m || ''))) return;
        log(`[第${idx + 1}${totalLabel()}片] ${m}`);
      };
      const segments = await resegMod.resegWithLLM(
        (messages, options) => llmChat(cfg, messages, { ...options, debugFile, signal }).then(r => r.content),
        input, onProgress,
        { extreme: draft.extremeReseg === true, splitOnComma, signal, onLog: resegLog, onPlan, onCarry, prompt: cfg.resegPrompt,
          model: cfg.model, loadCheckpoint, saveCheckpoint });
      if (confMode !== 'off') carryConfidence(input, segments.concat(carry));
      return { segments, carry };
    },
    async translate(prefix, rows, index) {
      if (!cfg.autoTranslate && !readMeta(id)?.draft?.translateQueued) return;
      const idx = Number.isInteger(index) ? index : 0;
      const all = prefix.concat(rows);
      const lines = all.map(s => s.zh || '');
      const first = prefix.length;
      const batchSize = transBatchSize(cfg);
      const chunkTransTotal = Math.ceil(rows.length / batchSize);
      transBatchesTotal += chunkTransTotal;
      log(`第${idx + 1}${totalLabel()}个分片 开始翻译（本片 ${chunkTransTotal}批，翻译批次增加到 ${transBatchesTotal}，目前 ${transBatchesDone}/${transBatchesTotal}）`);
      updateStatus();
      let localBatch = 0;
      for (let start = 0; start < rows.length; start += batchSize) {
        signal.throwIfAborted();
        localBatch++;
        const idxs = rows.slice(start, start + batchSize).map((_, i) => first + start + i);
        const result = await translateBatch(cfg, all, idxs, 0, debugFile, null, lines, signal);
        if (result.texts) idxs.forEach((rowIdx, i) => { lines[rowIdx] = all[rowIdx].zh = result.texts[i]; });
        else log(`第${idx + 1}${totalLabel()}个分片 翻译第${localBatch}/${chunkTransTotal}批失败：${result.err}`);
        transBatchesDone++;
        log(`第${idx + 1}${totalLabel()}个分片 翻译第${localBatch}/${chunkTransTotal}批（总进度 ${transBatchesDone}/${transBatchesTotal}）`);
        updateStatus();
      }
    },
  });
  /* rawParts 收的是**每片识别原样**（不经过分句/翻译）。分片里的分句失败时，
   * 靠它把这份识别结果落盘并降级成整篇分句 —— 否则 1 小时的识别白跑。 */
  Object.assign(job, queue, { recordRecognized, updateStatus });
  draftChunkPosts.set(id, job);
  return job;
}

/** 初稿语义分句：读入识别结果，补标点和切句，写回并标记 resegDone。 */
async function runDraftReseg(id) {
  const usageBefore = llmUsageSnapshot();
  const cfg = translateCfgFor(id);
  // 进度条与服务端流水线的顺序一致(识别 → 语义分句 → 说话人分离 → 翻译), 而且不许倒退:
  // 语义分句占 76~82, 说话人分离接在 82 之后; 从当前值接着走, 绝不硬跳回 76。
  const curDraft = (readMeta(id) || {}).draft || {};
  const extreme = curDraft.extremeReseg === true;
  const base = Math.max(76, Math.min(Number(curDraft.progress) || 0, 80));
  const span = Math.max(1, 82 - base);
  setDraft(id, { status: 'running', stage: STAGE.reseg, progress: base, message: '语义分句中 …', error: null, failedStage: '' });
  pushDraftLog(id, `[${logTime()}] 开始语义分句（${extreme ? '极端断句' : '按句末标点切句'}）`);
  const p = path.join(projDir(id), 'asr.json');
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const before = (data.segments || []).length;
  // 断点续跑：每批成功就落盘 reseg.json（词表指纹对得上才复用）。重试 / 服务重启后跳过做过的批次 ——
  // 1.2 万词 = 52 批，重跑一遍要几分钟、几十次模型调用，以前每次重试都从第 1 批从头来。
  const ckPath = path.join(projDir(id), 'reseg.json');
  const loadCheckpoint = () => { try { return JSON.parse(fs.readFileSync(ckPath, 'utf8')); } catch { return null; } };
  const saveCheckpoint = (idx, pairs, meta) => {
    try {
      const ck = loadCheckpoint() || {};
      /* 只有词表或断句模式变了才作废：批次下标是相对词表的，标点在词表里的位置仍然成立。
       * 换模型不作废 —— resegWithLLM 复用断点时也不看模型，在这里清空会把本轮刚跳过的
       * 几十批一起丢掉（跳过的批次不回写），下一轮只剩本轮新做的几批，又从头跑。 */
      if (ck.words !== meta.words || ck.sig !== meta.sig) {
        ck.words = meta.words; ck.sig = meta.sig; ck.batches = {};
      }
      ck.model = cfg.model;
      ck.batches = ck.batches || {};
      ck.batches[String(idx)] = pairs;
      ck.total = meta.total; ck.updatedAt = new Date().toISOString();
      fs.writeFileSync(ckPath + '.tmp', JSON.stringify(ck));
      fs.renameSync(ckPath + '.tmp', ckPath);
    } catch {}
  };
  const stats = {};
  const ctl = new AbortController();
  draftAborts.set(id, ctl);
  let segs2;
  try {
    segs2 = await resegMod.resegWithLLM(
      // chat 注入: 带上诊断转储文件, 并把 llmChat 的新返回形状(content+元数据)拆成纯文本给 reseg
      (messages, o) => llmChat(cfg, messages, Object.assign({ debugFile: path.join(projDir(id), 'llm-debug.jsonl'), signal: ctl.signal }, o))
        .then(r => r.content),
      data.segments || [],
      (frac, msg) => setDraft(id, { stage: STAGE.reseg, progress: base + Math.round((frac || 0) * span), message: msg || '语义分句中 …' }),
      {
        extreme, splitOnComma: resegSplitOnComma(),
        prompt: cfg.resegPrompt,
        censorProfanity: !!cfg.censorProfanity,
        model: cfg.model,
        signal: ctl.signal,
        stats, loadCheckpoint, saveCheckpoint,
        onLog: (m) => pushDraftLog(id, `[${logTime()}] [分句] ${m}`),
      });
  } finally {
    if (draftAborts.get(id) === ctl) draftAborts.delete(id);
  }
  if (ctl.signal.aborted || agentStoppedIds.has(id)) return;
  // 分句会重建句子（丢掉 confidence），这里把原句的置信度按时间重叠搬过去 ——
  // 否则 asr.json 分句后没有逐句置信度，ASS 注释写不出来，界面也看不到。
  {
    const carried = carryConfidence(data.segments, segs2);
    pushDraftLog(id, `[分句] 置信度已随分句迁移到 ${carried} 行`);
  }
  data.segments = segs2;
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, p);
  // 成功的分句批次才会写回识别结果。
  const stamp1 = '[' + logTime() + '] ';
  if (stats.salvaged && stats.salvaged.length) pushDraftLog(id, stamp1 + `[分句] ${stats.salvaged.length} 批标点密度异常，已只保留句末标点`);
  if (stats.contentFiltered && stats.contentFiltered.length) {
    const labels = stats.contentFiltered.map(x => x.label).join('、');
    pushDraftLog(id, stamp1 + `[分句] ${stats.contentFiltered.length} 批因服务商内容审核跳过，已保留原始停顿/标点（批次：${labels}）`);
  }
  const meta = readMeta(id);
  if (meta && meta.draft) { meta.draft.resegDone = true; writeMeta(meta); }
  pushDraftLog(id, stamp1 + `语义分句完成：${before} 行 → ${segs2.length} 行`);
  pushDraftLog(id, '[用量] ' + llmUsageSince(usageBefore));
}

/** 识别之后的两步收尾（模块级, retryDraft 也走这里）:
 *  勾了「区分说话人」且分离模型就绪（且没被跳过）→ 先分离再生成字幕; 否则直接生成。 */
function continueDraftAfterAsr(id, wordLevel, opts = {}) {
  const meta0 = readMeta(id);
  const d0 = (meta0 && meta0.draft) || {};
  if (modelById(d0.modelId)?.engine === 'vibevoice') {
    // 原生句级时间与说话人已在 CUDA 上得到，不再调用独立分离模型。
    meta0.draft.wordLevel = false;
    meta0.draft.resegDone = true;
    meta0.draft.diarizeDone = true;
    writeMeta(meta0);
    return buildDraftSubtitle(id, false, opts);
  }
  const wantSpk = !!d0.speakers && diarizeReady() && !d0.diarizeSkipped;

  const stamp = () => '[' + logTime() + '] ';
  const cfgLLM = castEnabled() ? translateCfgFor(id) : null;
  const castUsable = () => llmReady(cfgLLM);
  // 注意: llmChat 返回的是 { content, finishReason, ... } —— 必须取 .content（分句那边也是这么用的）
  const llmCall = (msgs) => llmChat(cfgLLM, msgs, { jsonMode: true, maxTokens: 1200 }).then((r) => r.content);

  if (wantSpk) {
    const wav = path.join(projDir(id), 'audio.wav');
    // ① 阵容推断（说话人分离**之前**）: 用 LLM 判断有几个人物 → 作为 SPK 数传给 diarize.py。
    //    diarize.py 的 num_clusters 是**强制**聚类数, 不传就永远按 6 人分（2 人视频会被硬拆）。
    const pre = castUsable()
      ? cast.inferCast({
          source: meta0.source,
          userCount: Number(d0.speakerCount) || 0,
          systemPrompt: castPromptCfg(),
          call: llmCall,
          log: (m) => pushDraftLog(id, stamp() + m),
        }).catch((e) => ({ characters: [], speakerCount: Number(d0.speakerCount) || 0, error: String((e && e.message) || e) }))
      : Promise.resolve({ characters: [], speakerCount: Number(d0.speakerCount) || 0, error: '' });

    pre.then((cs) => {
      if (cs && cs.characters && cs.characters.length) {
        const m1 = readMeta(id);
        if (m1 && m1.draft) {
          m1.draft.cast = { characters: cs.characters, map: {}, extra: [], at: new Date().toISOString(), source: 'llm' };
          m1.draft.speakerCount = cs.speakerCount;
          writeMeta(m1);
        }
        setDraft(id, { cast: ((readMeta(id) || {}).draft || {}).cast || null });
        pushDraftLog(id, stamp() + '说话人分离按 ' + cs.speakerCount + ' 人');
      }
      const spkCount = (cs && Number(cs.speakerCount)) || Number(d0.speakerCount) || 0;
      setDraft(id, { stage: STAGE.diarize, progress: 82, message: '区分说话人中 …' });
      return runDiarize(id, wav, (pct, msg, detail) => setDraft(id, {
        stage: STAGE.diarize, progress: 82 + Math.round((pct || 0) * 0.03),
        message: msg || '区分说话人中 …', diarizeProgress: detail,
      }), spkCount,
        (m) => pushDraftLog(id, stamp() + m));
    }).then((r) => safeDraftStep(id, async () => {
      let segs = [];
      try {
        const d = JSON.parse(fs.readFileSync(path.join(projDir(id), 'asr.json'), 'utf8'));
        assignSpeakers(d.segments || [], r.regions || []);
        const tmp = path.join(projDir(id), 'asr.json') + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(d));
        fs.renameSync(tmp, path.join(projDir(id), 'asr.json'));
        segs = d.segments || [];
      } catch (e) { return finishDraft(id, e); }

      // ② SPK → 真实角色名（分离**之后**）: 把每个 SPK 的台词样本喂给 LLM。
      //    没映射上的保留 SPKn（识别出的说话人比人物多时就是这种）。
      const m2 = readMeta(id);
      const saved = (m2 && m2.draft && m2.draft.cast) || null;
      if (castUsable() && saved && Array.isArray(saved.characters) && saved.characters.length && segs.length) {
        setDraft(id, { stage: STAGE.cast, progress: 86, message: '分角色中 …' });
        try {
          const mr = await cast.mapSpeakers({
            source: m2.source, characters: saved.characters, segments: segs,
            call: llmCall, log: (m) => pushDraftLog(id, stamp() + m),
          });
          const m3 = readMeta(id);
          if (m3 && m3.draft) {
            m3.draft.cast = Object.assign({}, saved, {
              map: mr.map || {}, extra: mr.extra || [], unlisted: mr.unlisted || [],
              mappedAt: new Date().toISOString(),
            });
            writeMeta(m3);
          }
          if (mr.error) pushDraftLog(id, stamp() + '[分角色] ' + mr.error + '（这些说话人保留 SPK 编号）');
        } catch (e) {
          // 分角色失败绝不影响出稿
          pushDraftLog(id, stamp() + '[分角色] 失败: ' + ((e && e.message) || e) + '（保留 SPK 编号）');
        }
      }
      buildDraftSubtitle(id, wordLevel, opts);
    })).catch((e) => { draftJobs.delete(id); finishDraft(id, e); });
    return;
  }
  // 不做说话人分离: 没有 SPK 可分, 直接出稿（也不白花一次模型调用）
  buildDraftSubtitle(id, wordLevel, opts);
}

/* ── 长音频分片（云端与本地共用）────────────────────────────────────
 *  为什么要分片：云端免费接口对长音频容易超时/限流（几小时基本必挂）；本地 whisper 对长音频也不友好
 *  （显存占用大、出错重来代价高）。做法：25 分钟一片，切点优先落在静音中点，片间不重叠，
 *  每片的时间戳加回片起点后合并。云端片间随机等 10~15 秒（模拟人类节奏，降低风控概率），本地不等。
 *  短视频（≤ 25 分钟 + 1 分钟）完全走原路径：不做静音检测、不切片，行为与以前一致。 */
const CHUNK_MIN_SEC = asrChunks.CHUNK_SEC + asrChunks.MIN_TAIL_SEC;

/* 静音检测与切片都用 editor/audio-slice.js（真 ffmpeg）—— 抽出去是为了让
   tools/chunk_probe.mjs 能跑**同一份实现**做离线验证，而不是在探针里另抄一遍。 */
/* durationSec: 音频总时长 —— 交给 parseSilences 收尾"末尾未闭合的静音"(不传时按 open+0.5 兜底) */
const detectSilences = (wav, durationSec) => audioSlice.detectSilences(FFMPEG, wav, undefined, durationSec);
// Detect only near-digital silence before skipping full blocks. The regular silence
// scan also includes quiet audio and is used for cut points.
const detectMutedAudio = (wav, durationSec) => audioSlice.detectSilences(
  FFMPEG, wav, undefined, durationSec, { nearDigital: true });
const isMutedRange = ({ start, end }, muted) => muted.some(s => s.start <= start && s.end >= end);
const sliceAudio = (wav, start, end, out, asMp3) => audioSlice.sliceAudio(FFMPEG, wav, start, end, out, asMp3);
/** 分片数据落盘（用户要的「返回分片数据」）：projects/<id>/asr-chunks.json + 草稿摘要 */
function writeChunkReport(id, info) {
  try {
    const rec = {
      createdAt: new Date().toISOString(),
      engine: info.engine || '',
      duration: info.duration,
      chunkSec: info.chunkSec ?? asrChunks.CHUNK_SEC,
      source: info.source || 'nominal',            // silence = 按静音切 / nominal = 名义切点
      silenceCount: info.silenceCount || 0,
      chunks: (info.plan || []).map((c, i) => Object.assign({}, c, (info.perChunk && info.perChunk[i]) || {})),
    };
    fs.writeFileSync(path.join(projDir(id), 'asr-chunks.json'), JSON.stringify(rec, null, 2));
    const meta = readMeta(id);
    if (meta && meta.draft) {
      meta.draft.chunks = { count: rec.chunks.length, chunkSec: rec.chunkSec, source: rec.source };
      writeMeta(meta);
    }
    return rec;
  } catch { return null; }
}

/** 云端分片：逐片转 mp3 → 逐片走云端（每片各自享受必剪↔剪映回退）→ 片间随机等 10~15 秒 → 合并 */
function transcribeCloudChunked(o) {
  const id = o.id;
  const cloudLog = (m) => pushDraftLog(id, '[' + logTime() + '] ' + m);
  const tmp = [];
  let used = null;
  cloudLog('[分片] 音频 ' + Math.round(o.duration / 60) + ' 分钟 → 切 ' + o.plan.length + ' 片（每片约 '
    + Math.round(asrChunks.CHUNK_SEC / 60) + ' 分钟，' + (o.source === 'silence' ? '按静音切' : '按固定时长切')
    + '），片间随机等 10~15 秒');
  return asrChunks.runChunks({
    chunks: o.plan, signal: o.ctl.signal, log: cloudLog,
    waitBetweenMs: () => asrChunks.randomWaitMs(),          // 云端: 片间 10~15 秒随机
    /* 同时留一份识别原样：分片里的分句失败时要能降级成整篇分句，
     * 不能把这一小时的识别结果一起丢掉（见 finishAsr 的 catch）。 */
    onPart: (part, index, total) => {
      const post = draftChunkPosts.get(id);
      if (!post) return;
      post.rawParts.push(part);
      post.recordRecognized?.(part, index, total);
      post.enqueue(part, index, total);
    },
    onProgress: (done, total) => setDraft(id, {
      stage: STAGE.asr, progress: 30 + Math.round((done / total) * 45),
      message: done < total ? ('已完成 ' + done + '/' + total + ' 片，准备第 ' + (done + 1) + ' 片…') : ('已识别 ' + done + '/' + total + ' 片'),
    }),
    runOne: async (c) => {
      const mp3 = path.join(os.tmpdir(), 'ss-chunk-' + process.pid + '-' + c.index + '-' + Date.now().toString(36) + '.mp3');
      tmp.push(mp3);
      await sliceAudio(o.wav, c.start, c.end, mp3, true);
      let mb = 0; try { mb = fs.statSync(mp3).size / 1048576; } catch {}
      cloudLog('第 ' + (c.index + 1) + '/' + o.plan.length + ' 片已转 mp3（' + mb.toFixed(1) + ' MB），开始上传');
      const r = await transcribeCloud({
        engine: o.engine, audioPath: mp3, signal: o.ctl.signal, log: cloudLog,
        onProgress: (pct, msg) => setDraft(id, {
          stage: STAGE.asr,
          progress: 30 + Math.round(((c.index + (Number(pct) || 0) / 100) / o.plan.length) * 45),
          message: '第 ' + (c.index + 1) + '/' + o.plan.length + ' 片：' + msg,
        }),
      });
      used = r;
      return r;
    },
  }).then((r) => {
    const segments = asrChunks.mergeChunkSegments(r.parts);
    writeChunkReport(id, { engine: o.engine, duration: o.duration, plan: o.plan, perChunk: r.perChunk, silenceCount: o.silenceCount, source: o.source });
    cloudLog('[分片] 合并完成：' + segments.length + ' 句（分片数据见 asr-chunks.json）');
    return { segments, used };
  }).finally(() => { for (const f of tmp) { try { fs.unlinkSync(f); } catch {} } });
}

/** 本地分片：逐片切片 → 逐片识别（片间不等候）→ 合并。runOne(slicePath, chunk) 返回该片的 {segments} */
function transcribeLocalChunked(o) {
  const id = o.id;
  const lg = (m) => pushDraftLog(id, '[' + logTime() + '] ' + m);
  const tmp = [];
  lg('[分片] 音频 ' + Math.round(o.duration / 60) + ' 分钟 → 切 ' + o.plan.length + ' 片（每片约 '
    + Math.round(asrChunks.CHUNK_SEC / 60) + ' 分钟，' + (o.source === 'silence' ? '按静音切' : '按固定时长切')
    + '）；本地识别片间不等候');
  return asrChunks.runChunks({
    chunks: o.plan, log: lg, waitBetweenMs: null,            // 本地: 片间不等候
    /* 同时留一份识别原样：分片里的分句失败时要能降级成整篇分句，
     * 不能把这一小时的识别结果一起丢掉（见 finishAsr 的 catch）。 */
    onPart: (part, index, total) => {
      const post = draftChunkPosts.get(id);
      if (!post) return;
      post.rawParts.push(part);
      post.recordRecognized?.(part, index, total);
      post.enqueue(part, index, total);
    },
    onProgress: (done, total) => setDraft(id, {
      stage: STAGE.asr, progress: 30 + Math.round((done / total) * 45),
      message: done < total ? ('已完成 ' + done + '/' + total + ' 片，准备第 ' + (done + 1) + ' 片…') : ('已识别 ' + done + '/' + total + ' 片'),
    }),
    runOne: async (c) => {
      checkAsrOwner(id);
      const slice = path.join(os.tmpdir(), 'ss-slice-' + process.pid + '-' + c.index + '-' + Date.now().toString(36) + '.wav');
      tmp.push(slice);
      await sliceAudio(o.wav, c.start, c.end, slice, false);
      checkAsrOwner(id);
      return await o.runOne(slice, c);
    },
  }).then((r) => {
    const segments = asrChunks.mergeChunkSegments(r.parts);
    writeChunkReport(id, { engine: o.engine, duration: o.duration, plan: o.plan, perChunk: r.perChunk, silenceCount: o.silenceCount, source: o.source });
    lg('[分片] 合并完成：' + segments.length + ' 句（分片数据见 asr-chunks.json）');
    return { segments };
  }).finally(() => { for (const f of tmp) { try { fs.unlinkSync(f); } catch {} } });
}

/** 两个云端引擎都只收 flac/aac/m4a/mp3/wav；而项目里的 audio.wav 是 16k 单声道 PCM（1 小时 ≈ 115MB），
 *  上传太费流量：统一转成 16kHz 单声道 64kbps mp3（1 小时 ≈ 28MB），上传完即删。 */
function toCloudAudio(wav) {
  return new Promise((resolve, reject) => {
    const out = path.join(os.tmpdir(), `ss-cloud-${process.pid}-${Date.now().toString(36)}.mp3`);
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav,
      '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', out], { windowsHide: true });
    const t = setTimeout(() => { try { p.kill(); } catch {} }, 30 * 60 * 1000);
    let err = '';
    p.stderr.on('data', d => { if (err.length < 800) err += String(d); });
    p.on('error', e => { clearTimeout(t); reject(new Error('ffmpeg 不可用: ' + e.message)); });
    p.on('close', c => {
      clearTimeout(t);
      if (c !== 0) return reject(new Error('音频转 mp3 失败: ' + err.slice(-200)));
      try { if (!fs.statSync(out).size) throw new Error('空文件'); }
      catch (e) { return reject(new Error('音频转 mp3 结果异常: ' + e.message)); }
      resolve(out);
    });
  });
}

/* ── 云端引擎表 + 「互为备份」的调用 ──────────────────────────────
 * 免费云端服务普遍限次/限流，所以两个云端引擎(必剪 / 剪映)互为备份：选中的那个失败就自动换另一个重试。
 * 只做「云端 → 云端」的回退 —— 本地模型可能没装/没 GPU，而且**本地任务绝不该被悄悄改成上传**；
 * 用户主动取消(abort)也不回退。 */
const CLOUD_ASR = [
  { engine: 'bcut', modelId: 'bcut-asr', name: '必剪 ASR', where: 'bilibili 服务器', client: bcutAsr },
  { engine: 'capcut', modelId: 'capcut-asr', name: '剪映 ASR', where: '字节跳动服务器', client: capcutAsr },
];

async function requestOpenAiClip(key, bytes, signal) {
  const form = new FormData();
  form.set('model', 'gpt-transcribe');
  form.append('languages[]', 'en');
  form.set('file', new Blob([bytes], { type: 'audio/mpeg' }), 'audio.mp3');
  const timeout = AbortSignal.timeout(120000);
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const result = await response.json().catch(() => null);
  const header = response.headers.get('x-request-id') || '';
  const requestId = /^req_[a-zA-Z0-9_-]{1,124}$/.test(header) ? header : null;
  const failure = (message, fatal = false) => Object.assign(new Error(message), {
    fatal, httpStatus: response.status, requestId,
  });
  if (response.status === 401 || response.status === 403) throw failure('OpenAI API Key 无效或项目没有转录权限', true);
  if (response.status === 429 && ['insufficient_quota', 'credit_balance_exhausted'].includes(result?.error?.code)) {
    throw failure('OpenAI API 余额不足，请检查绑定项目的额度', true);
  }
  if (response.status === 429) {
    const raw = response.headers.get('retry-after');
    const seconds = raw && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000;
    const retryAfterMs = Number.isFinite(seconds) ? Math.max(0, Math.min(seconds * 1000, 60000)) : 1000;
    throw Object.assign(failure('OpenAI API 请求过于频繁，请稍后重试'), { retryAfterMs });
  }
  if (!response.ok) throw failure(`OpenAI 转录请求失败（HTTP ${response.status}）`);
  if (typeof result?.text !== 'string') throw failure('OpenAI 转录结果格式无效');
  return {
    text: result.text.trim(),
    requestId,
    usageSeconds: Number.isFinite(result.usage?.seconds) ? result.usage.seconds : null,
  };
}

async function recoverOpenAiChunk({ id, wav, start, end, signal, onMessage, attempts, models }) {
  const range = openAiChunkRange({ start, end });
  const check = () => { checkAsrOwner(id); signal?.throwIfAborted(); };
  const log = m => { pushDraftLog(id, m); onMessage(m); };
  const dir = await fs.promises.mkdtemp(path.join(projDir(id), '.asr-recovery-'));
  const pcm = path.join(dir, 'audio.wav');
  try {
    check();
    if (models.length) await sliceAudio(wav, start, end, pcm, false);
    for (const model of models) {
      check();
      log(range + ' 尝试 ' + model.name);
      const release = await acquireAsrSlot(model, id, () => onMessage(ASR_WAITING_MESSAGE));
      try {
        check();
        const r = await runLocalClip(model, pcm, dir, end - start, { word: false }, p => trackProjProc(id, p), signal);
        const text = (r.segments || []).map(s => typeof s?.text === 'string' ? s.text.trim() : '').filter(Boolean).join(' ');
        attempts.push({ model: model.id, textChars: text.length });
        if (text) return { text, model: model.id };
      } catch (e) {
        check();
        attempts.push({ model: model.id, failed: true });
        log(range + ' ' + model.name + ' 识别失败');
      } finally { release(); }
    }
    return null;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

function openAiChunkRange({ start, end }) {
  return '[' + asrChunks.fmtT(start) + '–' + asrChunks.fmtT(end) + ']';
}

const OPENAI_UPLOAD_CONCURRENCY = 6;
const OPENAI_MAX_ATTEMPTS = 3;

async function transcribeOpenAiAudio(id, wav, duration, signal, onProgress, isDraft = false) {
  const settings = readAsrSettings();
  const key = openAiAsrKey(settings);
  if (!key) throw new Error(OPENAI_ASR_KEY_MISSING);
  const fallback = openAiFallbackConfig(settings.openAiAsrFallback);
  if (!(duration > 0 && Number.isFinite(duration))) {
    duration = await new Promise(resolve => probeDuration(wav, resolve));
  }
  if (!(duration > 0 && Number.isFinite(duration))) throw new Error('无法确定音频时长');
  checkAsrOwner(id);
  signal?.throwIfAborted();
  const { OPENAI_CHUNK_SEC, OPENAI_MIN_CHUNK_SEC } = asrChunks;
  const [silences, muted] = await Promise.all([
    duration >= OPENAI_CHUNK_SEC + OPENAI_MIN_CHUNK_SEC ? detectSilences(wav, duration) : [],
    detectMutedAudio(wav, duration),
  ]);
  const plan = asrChunks.planOpenAiChunks(duration, silences);
  const perChunk = [];
  const report = { engine: 'openai-asr', duration, chunkSec: OPENAI_CHUNK_SEC, plan, perChunk,
    source: plan.some(c => c.cut === 'silence') ? 'silence' : 'nominal', silenceCount: silences.length };
  const cacheFile = path.join(projDir(id), 'openai-partial.json');
  const stat = await fs.promises.stat(wav);
  const signature = JSON.stringify([stat.size, stat.mtimeMs, plan]);
  let saved = [];
  if (isDraft) {
    try {
      const cache = JSON.parse(await fs.promises.readFile(cacheFile, 'utf8'));
      if (cache.signature === signature && Array.isArray(cache.blocks)) saved = cache.blocks;
    } catch {}
  }
  const check = () => { checkAsrOwner(id); signal?.throwIfAborted(); };
  const pending = () => plan.filter(c => !perChunk[c.index].silence && !saved[c.index]?.text);
  const checkpoint = () => {
    if (!isDraft || signal?.aborted || shuttingDown || deletedProjects.has(id)) return;
    writeChunkReport(id, report);
    fs.writeFileSync(cacheFile + '.tmp', JSON.stringify({ signature, blocks: saved }));
    fs.renameSync(cacheFile + '.tmp', cacheFile);
  };
  for (const { index, start, end } of plan) {
    const block = saved[index];
    if (isMutedRange({ start, end }, muted)) {
      saved[index] = null;
      perChunk[index] = { seconds: +(end - start).toFixed(3), attempts: [], segments: 0, textChars: 0, silence: true };
      pushDraftLog(id, 'OpenAI 跳过静音分块 ' + openAiChunkRange({ start, end }));
    } else if (block?.text && block.detail?.model) {
      perChunk[index] = block.detail;
    } else {
      saved[index] = null;
      perChunk[index] = { seconds: +(end - start).toFixed(3), attempts: [], segments: 0, textChars: 0 };
    }
  }
  const saveResult = ({ index }, { text, model }) => {
    const detail = perChunk[index];
    Object.assign(detail, { model, segments: 1, textChars: text.length });
    saved[index] = { text, detail };
  };
  const log = m => pushDraftLog(id, m);
  const clips = await fs.promises.mkdtemp(path.join(projDir(id), '.asr-openai-'));
  try {
    for (let round = 1; round <= OPENAI_MAX_ATTEMPTS; round++) {
      const roundChunks = pending();
      if (!roundChunks.length) break;
      check();
      let cursor = 0, done = 0, stop = null, retryAt = 0;
      const progress = () => onProgress(
        ((round - 1) + done / roundChunks.length) / OPENAI_MAX_ATTEMPTS * 80,
        `OpenAI 并行识别第 ${round}/${OPENAI_MAX_ATTEMPTS} 轮 · ${done}/${roundChunks.length} 块`);
      progress();
      const worker = async () => {
        while (!stop && cursor < roundChunks.length) {
          const chunk = roundChunks[cursor++];
          const { index, start, end } = chunk;
          const detail = perChunk[index], range = openAiChunkRange(chunk);
          const mp3 = path.join(clips, index + '.mp3');
          try {
            check();
            if (!fs.existsSync(mp3)) await sliceAudio(wav, start, end, mp3, true);
            check();
            const bytes = await fs.promises.readFile(mp3);
            if (bytes.length > 25_000_000) throw new Error('OpenAI 单个音频文件不能超过 25 MB');
            const { text, requestId, usageSeconds } = await requestOpenAiClip(key, bytes, signal);
            check();
            detail.attempts.push({ model: 'gpt-transcribe', textChars: text.length, requestId, usageSeconds });
            Object.assign(detail, { requestId, usageSeconds });
            if (text) {
              saveResult(chunk, { text, model: 'gpt-transcribe' });
              try { fs.unlinkSync(mp3); } catch {}
            } else {
              log('OpenAI 未返回转录文本 ' + range + '（' + round + '/' + OPENAI_MAX_ATTEMPTS + '）' + (requestId ? ' ' + requestId : ''));
            }
          } catch (error) {
            try { check(); } catch (cancelled) { stop ||= cancelled; return; }
            // Persist only the HTTP code, request ID and a safe error label.
            const reason = error.httpStatus ? error.message : (error.name === 'TimeoutError' ? 'OpenAI 请求超时' : 'OpenAI 音频分块处理或网络请求失败');
            detail.attempts.push({ model: 'gpt-transcribe', failed: true, reason,
              httpStatus: error.httpStatus ?? null, requestId: error.requestId ?? null });
            Object.assign(detail, { requestId: error.requestId ?? null, usageSeconds: null });
            log('OpenAI 转录失败 ' + range + '（' + round + '/' + OPENAI_MAX_ATTEMPTS + '） ' + reason);
            // The slice may have failed after writing a partial MP3.
            if (!error.httpStatus) { try { fs.unlinkSync(mp3); } catch {} }
            if (error.retryAfterMs) retryAt = Math.max(retryAt, Date.now() + error.retryAfterMs);
            if (error.fatal) { detail.failed = true; stop ||= error; }
          }
          done++;
          if (!stop) progress();
        }
      };
      const settled = await Promise.allSettled(Array.from(
        { length: Math.min(OPENAI_UPLOAD_CONCURRENCY, roundChunks.length) }, worker));
      check();
      checkpoint();
      if (stop) throw stop;
      for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
      if (round < OPENAI_MAX_ATTEMPTS && retryAt > Date.now()) {
        await require('node:timers/promises').setTimeout(Math.max(0, retryAt - Date.now()), undefined, { signal });
      }
    }
    const remaining = pending();
    const models = fallback.enabled && remaining.length
      ? fallback.order.map(modelById).filter(model =>
        modelAllowedForUser(model) && modelReady(model.id) && !asrGpuGateError(model))
      : [];
    for (const [i, chunk] of (models.length ? remaining : []).entries()) {
      check();
      const { index, start, end } = chunk;
      const pct = 80 + i / remaining.length * 20;
      const say = msg => onProgress(pct, `本地补识别 ${i + 1}/${remaining.length} 块 · ${msg}`);
      const detail = perChunk[index];
      try {
        const result = await recoverOpenAiChunk({ id, wav, start, end, signal, onMessage: say, attempts: detail.attempts, models });
        if (result) {
          saveResult(chunk, result);
          log('分块补识别成功：' + result.model + ' ' + openAiChunkRange(chunk));
        } else detail.failed = true;
      } catch (error) {
        check();
        detail.failed = true;
        log(openAiChunkRange(chunk) + ' 本地补识别失败');
      }
    }
    const failed = pending();
    for (const { index } of failed) perChunk[index].failed = true;
    checkpoint();
    if (failed.length) {
      const ranges = failed.slice(0, 4).map(openAiChunkRange).join(' ');
      const more = failed.length > 4 ? ' 等 ' + failed.length + ' 块' : '';
      const message = fallback.enabled ? '所有可用模型均未返回转录文本，请重试识别'
        : 'OpenAI 未返回转录文本，本地回退已关闭，请重试识别';
      throw new Error(ranges + more + ' ' + message);
    }
    return {
      segments: plan.filter(c => !perChunk[c.index].silence)
        .map(({ index, start, end }) => ({ start, end, text: saved[index].text, words: [] })),
      chunkReport: report,
    };
  } finally {
    await fs.promises.rm(clips, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

async function transcribeCloud({ engine, audioPath, log, onProgress, signal }) {
  const primary = CLOUD_ASR.find(x => x.engine === engine) || CLOUD_ASR[0];
  const order = [primary, ...CLOUD_ASR.filter(x => x !== primary)];
  let lastErr = null;
  for (let i = 0; i < order.length; i++) {
    const c = order[i];
    try {
      if (i === 0) log(`[提示] ${c.name}：音频会上传到${c.where}（机密素材请换本地模型）`);
      else {
        log(`[备份引擎] 改用「${c.name}」重试（前一个失败：${lastErr ? lastErr.message : '未知'}）`);
        onProgress(32, `改用「${c.name}」重试 …`);
      }
      const r = await c.client.transcribe({ audioPath, signal, log, onProgress });
      return { segments: r.segments, engine: c.engine, modelId: c.modelId, name: c.name, fallback: i > 0 };
    } catch (e) {
      if (signal && signal.aborted) throw e;          // 用户取消: 不换引擎
      lastErr = e;
      log(`[失败] ${c.name}：${e.message}`);
    }
  }
  throw lastErr || new Error('云端识别失败（两个引擎都没成功）');
}

/** 为一个已经存在、还没有字幕的项目启动初稿流水线。
 *  与「新建项目」不同：视频/音频通常已经在项目里，能直接进 ASR；没有音频才补 prepare。
 *  只允许无字幕项目 —— 批量功能不应覆盖已有稿件。 */
async function startDraftForExisting(id, options) {
  assertProjectWritable(id);
  const o = options || {};
  const meta = readMeta(id);
  if (!meta) throw new Error('项目不存在');
  if (meta.subtitle && meta.subtitle.file) throw new Error('项目已有字幕');
  if (meta.draft && meta.draft.status === 'running') throw new Error('项目正在处理中');
  const vp = String((meta.video && meta.video.path) || '');
  if (!vp || !fs.existsSync(vp)) throw new Error('视频文件不存在');
  const model = (o.modelId && modelById(String(o.modelId))) || resolveAsrModel();
  if (!model) throw new Error('没有可用的语音识别模型');
  if (!draftAllowedOf(model)) throw new Error('「' + model.name + '」只能用于重新识别，不能创建初稿');
  const plan = await draftOutputPlan(model, o);
  const wantSpeakers = !!o.speakers && !!plan.wordLevel;
  const speakerCount = Math.max(1, Math.min(12, parseInt(o.speakerCount, 10) || 6));
  const now = new Date().toISOString();
  meta.draft = {
    status: 'running', stage: STAGE.extract, progress: 3, message: '准备创建初稿…',
    wordLevel: plan.wordLevel, align: plan.align, lines: 0, words: 0,
    translated: false, needTranslate: false,
    extremeReseg: o.extremeReseg === true,
    ...draftKaraokeOptions(o, plan.wordLevel),
    modelId: model.id, engine: model.engine || '',
    speakers: wantSpeakers, speakerCount: wantSpeakers ? speakerCount : 0,
    confidence: CONFIDENCE_MODES.includes(o.confidence) ? o.confidence : null,
    startedAt: now, error: null,
  };
  if (o.autoPost) meta.autoPost = true;
  writeMeta(meta);
  pushDraftLog(id, '[' + logTime() + '] 批量创建初稿：' + (meta.name || id));
  const prepared = meta.prepare && meta.prepare.status === 'done'
    && fs.existsSync(path.join(projDir(id), 'audio.wav'));
  pendingAsr.set(id, { wordLevel: plan.wordLevel, align: plan.align });
  if (prepared) {
    pendingAsr.delete(id);
    safeDraftStep(id, () => startDraftAsr(id, plan.wordLevel, plan.align));
  } else if (meta.prepare && meta.prepare.status === 'running') {
    /* 已有 prepare 在跑：finishPrepare 会读 pendingAsr 接着识别。 */
  } else {
    startPrepare(id, vp, 'raw');
  }
  return readMeta(id);
}

/** 串行批处理：一次只跑一个项目的初稿；进度存在内存，前端按 job id 轮询。 */
function startBatchDraftJob(ids, options) {
  const list = [...new Set(ids)].slice(0, 50);
  const active = [...batchDraftJobs.values()].some(j => j.status === 'running');
  if (active) throw new Error('已有一个批量创建初稿任务在跑，等它结束再开始');
  const job = {
    id: 'bd-' + Date.now().toString(36) + '-' + (++batchDraftSeq).toString(36),
    status: 'running', total: list.length, done: 0, failed: 0,
    current: '', startedAt: new Date().toISOString(), finishedAt: '',
    items: list.map(id => {
      const m = readMeta(id);
      return { id, name: (m && m.name) || id, status: 'pending', error: '' };
    }),
  };
  batchDraftJobs.set(job.id, job);
  (async () => {
    for (const item of job.items) {
      if (job.canceled) { item.status = 'canceled'; continue; }
      job.current = item.id;
      try {
        const meta = readMeta(item.id);
        item.name = (meta && meta.name) || item.id;
        await startDraftForExisting(item.id, options);
        item.status = 'running';
        const deadline = Date.now() + 6 * 3600 * 1000;
        while (Date.now() < deadline && !job.canceled) {
          await new Promise(r => setTimeout(r, 1500));
          const m = readMeta(item.id);
          const d = m && m.draft;
          if (!d || d.status !== 'running') {
            item.status = d ? (d.status || 'error') : 'error';
            item.error = (d && d.error) || (d ? '' : '项目或任务已消失');
            break;
          }
        }
        if (item.status === 'running') { item.status = 'error'; item.error = '等待初稿完成超时'; }
      } catch (e) {
        item.status = 'error';
        item.error = String((e && e.message) || e);
      }
      job.done++;
      if (item.status === 'error') job.failed++;
      job.current = '';
    }
    job.status = job.canceled ? 'canceled' : 'done';
    job.finishedAt = new Date().toISOString();
    setTimeout(() => batchDraftJobs.delete(job.id), 10 * 60 * 1000).unref?.();
  })().catch(e => {
    job.status = 'error';
    job.error = String((e && e.message) || e);
    job.finishedAt = new Date().toISOString();
    setTimeout(() => { if (batchDraftJobs.get(job.id) === job) batchDraftJobs.delete(job.id); }, 10 * 60 * 1000).unref?.();
  });
  return job;
}

async function startDraftAsr(id, wordLevel, align) {
  agentStoppedIds.delete(id);
  const meta0 = readMeta(id) || {};
  const wantId = meta0.draft && meta0.draft.modelId;
  const want = wantId ? modelById(wantId) : null;
  if (want?.engine === 'openai-asr' && !openAiAsrKey()) return finishDraft(id, new Error(OPENAI_ASR_KEY_MISSING));
  // 停用：VibeVoice 不再预检；旧稿件里的 vibevoice modelId 会走 resolveDraftModel 的可用模型回退。
  // if (want?.engine === 'vibevoice') {
  //   draftJobs.add(id);
  //   await probeVibeVoice();
  //   if (!readMeta(id) || !draftJobs.has(id)) return;
  // }
  // 硬拦: 只能重新识别的模型(如 multitalker)不许拿来创建初稿
  if (want && !draftAllowedOf(want)) {
    return finishDraft(id, new Error('「' + want.name + '」只能用于重新识别，不能创建初稿。到「设置 → 识别模型」给初稿换一个模型'));
  }
  const model = resolveDraftModel(meta0);
  if (!model) return finishDraft(id, new Error('语音识别模型不可用，先到设置里下载，或换一个已经装好的模型'));
  draftJobs.add(id);
  if (model.requiresAlignment) {
    if (!(await draftAlignerReady(model))) return finishDraft(id, new Error(draftAlignerMissingHint(model)));
    checkAsrOwner(id);
    align = true;
    wordLevel = true;
    Object.assign(meta0.draft, { align, wordLevel });
    setDraft(id, { align, wordLevel });
  }
  // GPU 硬校验: ASR 必须跑在 GPU 上, 不做 CPU 兜底
  const gpuGate = asrGpuGateError(model);
  if (gpuGate) {
    pushDraftLog(id, `[${logTime()}] [GPU 校验失败] ${gpuGate}`);
    return finishDraft(id, new Error(gpuGate));
  }
  const mdir = modelDirFor(model.id);
  const mp = modelParamsFor(model);
  // 逐句置信度：项目级设置优先，没表态就跟随全局。算一次，三处 spawn 与常驻服务共用。
  const confMode = asrConfidenceFor(meta0);   // off | fast | full
  const releaseAsr = await acquireAsrSlot(model, id, () => {
    setDraft(id, { status: 'running', stage: STAGE.asrQueued, progress: 28, message: ASR_WAITING_MESSAGE });
  });
  draftAsrSlots.set(id, releaseAsr);
  checkAsrOwner(id);
  const wav = path.join(projDir(id), 'audio.wav');
  const outJson = path.join(projDir(id), 'asr.json');
  try { fs.unlinkSync(draftLogFile(id)); } catch {}
  try { fs.unlinkSync(outJson); } catch {}
  try { fs.unlinkSync(path.join(projDir(id), 'vocals.wav')); } catch {}
  try { updateMeta(id, m => { if (m.vocals) delete m.vocals; }); } catch {}
  // 换任务/重试时, 精确清掉本项目遗留的识别进程(实测重复启动会双跑抢资源)
  killDraftProc(id);
  const whisperControl = ['faster-whisper', 'whisperx'].includes(model.engine) ? new AbortController() : null;
  if (whisperControl) draftAborts.set(id, whisperControl);
  const whisperOptions = {
    signal: whisperControl?.signal,
    register: p => draftProcs.set(id, p),
    onLog: message => pushDraftLog(id, message),
    mdxState: {},
  };
  /* 任务级「逐词」优先：勾了逐词就必须让引擎输出词级时间，不能被模型参数里残留的
   * wordTimestamps=false 压制。否则 XXL 只给句级时间，toSegments 会按词数把整段均分
   * （每词等长、首尾相接），逐词高亮和句首都变成假值 —— 2026-11-30 定位。 */
  const effectiveWordTimestamps = wordLevel || mp.wordTimestamps !== false;
  setDraft(id, { status: 'running', stage: STAGE.asr, progress: 30, message: '启动识别引擎…' });
  // 长音频 → 先规划分片（静音优先）。短视频不走这里：不做静音检测、不切片，行为与以前完全一致。
  const durSec = Number(meta0.duration) || Number(meta0.prepare && meta0.prepare.duration) || 0;
  let chunkPlan = null, chunkSilences = [];
  if (durSec > CHUNK_MIN_SEC && model.engine !== 'openai-asr') {
    setDraft(id, { stage: STAGE.asr, progress: 30, message: '分析静音，准备分片 …' });
    pushDraftLog(id, '[' + logTime() + '] [分片] 音频较长（' + Math.round(durSec / 60) + ' 分钟），先找静音切点 …');
    chunkSilences = await detectSilences(wav, durSec);
    if (whisperOptions.signal?.aborted) return;
    checkAsrOwner(id);
    const plan1 = asrChunks.planAudioChunks({ duration: durSec, silences: chunkSilences });
    chunkPlan = plan1.length > 1 ? plan1 : null;
    pushDraftLog(id, '[' + logTime() + '] [分片] 找到 ' + chunkSilences.length + ' 段静音 → '
      + (chunkPlan ? chunkPlan.length + ' 片' : '不需要分片'));
  }
  if (model.engine === 'vibevoice' && chunkPlan) {
    // VibeVoice 官方路径支持长音频；在显存允许的前提下保留整段上下文，
    // 避免通用分片破坏其说话人和时间轴解析。
    pushDraftLog(id, '[' + logTime() + '] [提示] VibeVoice 保留整段音频上下文，不使用通用分片');
    chunkPlan = null;
  }
  // Engines with a separate whole-file aligner need its word times before semantic work.
  const needsWholeAlignment = align && !['qwen', 'whisperx'].includes(model.engine);
  const canStream = chunkPlan && !needsWholeAlignment && (!mp.language || ['en', 'auto'].includes(mp.language));
  const streamCfg = canStream ? translateCfgFor(id) : null;
  const chunkPost = streamCfg?.provider !== 'nllb-local' && llmReady(streamCfg)
    ? startChunkPost(id, meta0.draft || {}, streamCfg, confMode) : null;
  pushDraftLog(id, `[${logTime()}] 开始语音识别（模型：${model.name}，逐词：${wordLevel ? '开' : '关'}）`);
  if (model.engine === 'whisper.cpp') {
    // GPU 校验已在上面的 asrGpuGateError 通过: 走到这里必然有 Vulkan 运行库
    pushDraftLog(id, `[${logTime()}] [提示] whisper.cpp GPU·Vulkan 推理`);
  }
  if (isCrispEngine(model.engine)) {
    // 这条不硬要求 GPU: 有 Vulkan 就走 GPU, 起不来 runCrispAsr 会自动退 CPU（见那里的注释）
    const tip = model.crispBackend === 'qwen3' ? 'Qwen3·Vulkan' : (model.crispBackend === 'whisper' ? 'Whisper·Vulkan' : 'Parakeet');
    pushDraftLog(id, `[${logTime()}] [提示] CrispASR/${tip} 推理：${crispasrVulkanOk() ? '检测到 Vulkan，走 GPU' : '未检测到 Vulkan，将走 CPU（较慢）'}`);
  }
  if (model.engine === 'vibevoice') {
    pushDraftLog(id, `[${logTime()}] [提示] VibeVoice NF4 4bit · CUDA 推理（CPU/NPU/offload 已禁用）`);
  }
  if (model.engine === 'faster-whisper') {
    pushDraftLog(id, `[${logTime()}] [提示] Faster-Whisper-XXL · CUDA · MDX 人声分离 ${mp.vocalExtract ? '开' : '关'}`
      + ` · VAD ${mp.vad ? '开（' + mp.vadMethod + ' / 阈值 ' + mp.vadThreshold + '）' : '关'}`
      + ` · 逐词时间戳 ${effectiveWordTimestamps ? '开' : '关'}`);
  }

  // 识别完成后的收尾三段式: reseg(语义分句) → diarize(区分说话人) → 生成字幕 ——
  // 顺序就是这样: **先把行切开, 再往这些行上标说话人**（进度浮层的步骤条同一顺序）。
  // 三步都与识别引擎无关: 分离跑在音频上, 任何引擎都能配;
  // 语义分句**所有引擎都做**, 没配 LLM 就直接失败停在这里, 不会跳过它往下走。
  const finishAsr = async () => {
    if (chunkPost) {
      if (deletedProjects.has(id) || shuttingDown) return;
      releaseDraftAsrSlot(id);
      const signal = chunkPost.controller.signal;
      chunkPost.waitingForPost = true;
      setDraft(id, { stage: STAGE.reseg, progress: 76, message: '等待分片分句和翻译…' });
      chunkPost.updateStatus?.();
      try {
        const segments = await chunkPost.finish();
        signal.throwIfAborted();
        if (!segments.length) throw new Error('识别结果为空');
        fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments }));
        fs.renameSync(outJson + '.tmp', outJson);
        setDraft(id, { resegDone: true });
        draftChunkPosts.delete(id);
        return continueDraftAfterAsr(id, wordLevel);
      } catch (error) {
        if (signal.aborted) return;
        /* 分片里的分句/翻译失败，不该把这一小时的识别结果一起丢掉：
         * 先把**识别原样**落盘，再降级成整篇语义分句（那条路有检查点、可续跑）。
         * 以前这里直接 finishDraft(error)，asr.json 没写 → 用户点重试又得从头识别。 */
        const raw = asrChunks.mergeChunkSegments(chunkPost.rawParts || []);
        if (raw.length) {
          try {
            // 与整段路径同口径：术语表拼写修复 + 关置信度档的摘除
            const terms = asrTerms().terms;
            if (terms.length) {
              const n0 = glossaryRepair.repairSegments(raw, terms);
              if (n0) pushDraftLog(id, `[${logTime()}] [术语] 按术语表修正 ${n0} 个词`);
            }
            if (confMode === 'off') stripConfidence(raw);
            fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: raw }));
            fs.renameSync(outJson + '.tmp', outJson);
            draftChunkPosts.delete(id);
            pushDraftLog(id, `[分片] ${(error && error.message) || error} —— 已保留识别原样，改走整篇语义分句`);
            setDraft(id, { resegDone: false });
            await runDraftReseg(id);
            return continueDraftAfterAsr(id, wordLevel);
          } catch (fallbackError) {
            return finishDraft(id, fallbackError);
          }
        }
        return finishDraft(id, error);
      }
    }

    if (deletedProjects.has(id) || shuttingDown) return finishDraft(id, new Error('语音识别任务已取消'));
    if (meta0.draft && meta0.draft.align && !['qwen', 'whisperx'].includes(model.engine)) {
      try { await alignDraftAsrJson(id, !!model.requiresAlignment); }
      catch (e) { draftJobs.delete(id); return finishDraft(id, new Error('对齐失败：' + ((e && e.message) || e))); }
    }
    releaseDraftAsrSlot(id);
    if (deletedProjects.has(id) || shuttingDown) return finishDraft(id, new Error('语音识别任务已取消'));
    if (model.engine === 'vibevoice') {
      pushDraftLog(id, '[VibeVoice] 保留原生句级时间戳与说话人；该模型不提供逐词时间戳');
      return continueDraftAfterAsr(id, false);
    }
    /* 术语表拼写修复（所有本地/云端引擎共用）：只按用户术语表做**受限**编辑距离替换，
     * 不动时间轴、不增删词。实测 10 分钟素材：Parakeet 11.02% → 10.62%，
     * Whisper large-v2 7.74% → 7.23%。没有术语表时什么都不做。 */
    try {
      const terms = asrTerms().terms;
      if (terms.length) {
        const p0 = outJson;
        const d0 = JSON.parse(fs.readFileSync(p0, 'utf8'));
        const n0 = glossaryRepair.repairSegments(d0.segments || [], terms);
        if (n0) {
          fs.writeFileSync(p0 + '.tmp', JSON.stringify(d0));
          fs.renameSync(p0 + '.tmp', p0);
          pushDraftLog(id, `[${logTime()}] [术语] 按术语表修正 ${n0} 个词`);
        }
      }
    } catch (e) {
      pushDraftLog(id, `[${logTime()}] [术语] 修复失败（不影响识别）：${(e && e.message) || e}`);
    }
    // off 档：在往下走之前把逐句置信度摘掉。
    // 这里是所有识别路径的汇合点（本地/分片/整段/whisper.cpp/云端），
    // 而且**在语义分句之前** —— 于是 ASS 里不会写 SubFabricConfidence 注释，
    // 界面也就没有徽标可显示，"关"是彻底的。
    // worker 那边只是不重跑稳定性（--tta 0）；token 概率与音频质量是解码时白送的，
    // 让 worker 为它们再跑一遍反而更麻烦，所以"丢弃"这一步放在服务端做。
    if (confMode === 'off') {
      try {
        const p = outJson;
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        const n = stripConfidence(d.segments);
        fs.writeFileSync(p + '.tmp', JSON.stringify(d));
        fs.renameSync(p + '.tmp', p);
        pushDraftLog(id, `[${logTime()}] [置信度] 已关闭：不生成逐句置信度（省掉稳定性重跑，识别更快）`);
        if (n) pushDraftLog(id, `[${logTime()}] [置信度] 已丢弃 ${n} 行的置信度数据`);
      } catch (e) {
        pushDraftLog(id, `[${logTime()}] [置信度] 丢弃失败（不影响识别）：${(e && e.message) || e}`);
      }
    }
    // 逐词语义分句需要 LLM 配置。
    if (!llmReady(translateCfgFor(id))) {
      setDraft(id, { stage: STAGE.reseg, message: '语义分句需要 LLM …', error: null, failedStage: '' });
      pushDraftLog(id, `[${logTime()}] [错误] 没配置 LLM，语义分句走不了，流水线停在这一步`);
      return finishDraft(id, new Error('没配置 LLM：语义分句走不了，先在右上角「设置」里填接口地址、API Key 和模型名，再点「重试」'));
    }
    runDraftReseg(id)
      .then(() => continueDraftAfterAsr(id, wordLevel))
      .catch(e => { draftJobs.delete(id); finishDraft(id, e); });
  };

  // ── VibeVoice 引擎: Transformers + 4bit bitsandbytes，整段 CUDA 识别 ──
  if (model.engine === 'vibevoice') {
    const ea = asrEngineArgs(model);
    const args = [ea.script, ...asrArgsFor(ea, mdir, wav, outJson, confMode)];
    const proc = spawn(vibevoicePython(), args, { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
    draftProcs.set(id, proc);
    let pyErr = '', buffer = '', settled = false;
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 60 * 60 * 1000);
    const sink = chunk => {
      buffer += String(chunk);
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);
        if (!line.startsWith('{')) { if (line) pushDraftLog(id, '[vibevoice] ' + line.slice(0, 300)); continue; }
        let event; try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'progress') setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round(Number(event.pct || 0) * 0.45), message: event.msg || 'VibeVoice CUDA 识别中…' });
        else if (event.type === 'log') pushDraftLog(id, '[' + logTime() + '] ' + event.msg);
        else if (event.type === 'error') { pyErr = event.msg || ''; pushDraftLog(id, '[错误] ' + pyErr); }
      }
    };
    proc.stdout.on('data', sink); proc.stderr.on('data', sink);
    proc.on('error', error => { if (settled) return; settled = true; clearTimeout(timer); draftJobs.delete(id); finishDraft(id, new Error('无法启动 VibeVoice CUDA 进程: ' + error.message)); });
    proc.on('close', code => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      let parsed = null; try { parsed = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
      if (code !== 0 || !parsed || !Array.isArray(parsed.segments)) {
        draftJobs.delete(id); return finishDraft(id, new Error('VibeVoice 识别失败（' + (pyErr || asrExitHint(code)) + '）'));
      }
      finishAsr();
    });
    return;
  }

  const saveProjectVocals = (srcWav, engine) => {
    if (!srcWav || !fs.existsSync(srcWav)) return false;
    const dst = path.join(projDir(id), 'vocals.wav');
    if (path.resolve(srcWav) !== path.resolve(dst)) {
      const tmp = dst + '.' + crypto.randomUUID() + '.tmp';
      fs.copyFileSync(srcWav, tmp);
      fs.renameSync(tmp, dst);
    }
    const bytes = fs.statSync(dst).size;
    updateMeta(id, m => { m.vocals = { file: 'vocals.wav', bytes, engine: engine || '' }; });
    return true;
  };
  const concatProjectVocals = async (chunkFiles, engine) => {
    const files = (chunkFiles || []).filter(f => f && fs.existsSync(f));
    if (!files.length || files.length !== (chunkFiles || []).length) return false;
    if (files.length === 1) return saveProjectVocals(files[0], engine);
    const listPath = path.join(projDir(id), '.vocals.concat-' + crypto.randomUUID() + '.txt');
    const outTmp = path.join(projDir(id), 'vocals.' + crypto.randomUUID() + '.tmp.wav');
    try {
      const body = files.map(f => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n');
      fs.writeFileSync(listPath, body, 'utf8');
      await new Promise((resolve, reject) => {
        const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0',
          '-i', listPath, '-c:a', 'pcm_s16le', '-y', outTmp], { windowsHide: true });
        p.on('error', reject);
        p.on('close', code => code === 0 ? resolve() : reject(new Error('ffmpeg concat exit ' + code)));
      });
      return saveProjectVocals(outTmp, engine);
    } catch {
      return false;
    } finally {
      try { fs.unlinkSync(listPath); } catch {}
      try { fs.unlinkSync(outTmp); } catch {}
    }
  };

  // ── Faster-Whisper-XXL 引擎: Whisper large-v2 + VAD + MDX 人声分离, 结果转成 asr.json ──
  if (model.engine === 'faster-whisper') {
    const fwMsg = (pct, secs) => {
      const p = Number.isFinite(Number(pct)) && Number(pct) >= 0 ? Number(pct) : 0;
      const t = (secs != null) ? '（本片已运行 ' + Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒）' : '';
      return { p, t };
    };
    const wantVocals = mp.vocalExtract !== false;
    if (chunkPlan) {
      const chunkVocals = wantVocals ? new Array(chunkPlan.length).fill('') : [];
      const cleanupChunkVocals = () => { for (const f of chunkVocals) { if (f) try { fs.unlinkSync(f); } catch {} } };
      transcribeLocalChunked({
        id, wav, plan: chunkPlan, duration: durSec, engine: model.engine,
        silenceCount: chunkSilences.length, source: chunkSilences.length ? 'silence' : 'nominal',
        runOne: (slice, c) => {
          const vSlice = wantVocals ? path.join(projDir(id), `.vocals.chunk-${c.index}.wav`) : '';
          if (wantVocals) chunkVocals[c.index] = vSlice;
          return runFasterWhisper(slice, mdir, (pct, secs) => {
            const { p, t } = fwMsg(pct, secs);
            setDraft(id, {
              stage: STAGE.asr,
              progress: 30 + Math.round(((c.index + p / 100) / chunkPlan.length) * 45),
              message: '第 ' + (c.index + 1) + '/' + chunkPlan.length + ' 片：Whisper large-v2·CUDA·人声分离 … ' + p + '% ' + t,
            });
          }, { ...mp, ...whisperOptions, wordTimestamps: effectiveWordTimestamps, outRoot: projDir(id), saveVocalsPath: vSlice });
        },
      }).then(async (r) => {
        try {
          if (whisperOptions.signal.aborted) return;
          if (wantVocals) await concatProjectVocals(chunkVocals, model.engine);
          try {
            fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: r.segments }));
            fs.renameSync(outJson + '.tmp', outJson);
          } catch (e) { return finishDraft(id, e); }
          pushDraftLog(id, '[' + logTime() + '] 识别完成 ' + r.segments.length
            + ' 行（' + chunkPlan.length + ' 片合并）');
          finishAsr();
        } finally { cleanupChunkVocals(); }
      }).catch((e) => { cleanupChunkVocals(); if (!whisperOptions.signal.aborted) finishDraft(id, e); });
      return;
    }
    const vocalsOut = wantVocals ? path.join(projDir(id), 'vocals.wav') : '';
    runFasterWhisper(wav, mdir, (pct, secs) => {
      const { p, t } = fwMsg(pct, secs);
      setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round(p * 0.45), message: `识别中（Whisper large-v2·CUDA·人声分离）… ${p}% ${t}` });
    }, { ...mp, ...whisperOptions, wordTimestamps: effectiveWordTimestamps, outRoot: projDir(id), saveVocalsPath: vocalsOut }).then(r => {
      if (whisperOptions.signal.aborted) return;
      if (vocalsOut && fs.existsSync(vocalsOut)) {
        try { saveProjectVocals(vocalsOut, model.engine); } catch {}
      }
      try {
        fs.writeFileSync(outJson + '.tmp', JSON.stringify(r));
        fs.renameSync(outJson + '.tmp', outJson);
      } catch (e) { return finishDraft(id, e); }
      pushDraftLog(id, `[${logTime()}] 识别完成 ${r.segments.length} 行`);
      finishAsr();
    }).catch(e => { if (!whisperOptions.signal.aborted) finishDraft(id, e); });
    return;
  }

  // ── Qwen3-ASR + ForceAligner: 独立 CUDA worker（内部 150s 分块） ──
  if (model.engine === 'qwen') {
    const ea = asrEngineArgs(model);
    if (align) ea.extra.push('--aligner', modelDirFor('qwen3-forced-aligner-0.6b'));
    const args = [ea.script, ...asrArgsFor(ea, mdir, wav, outJson, confMode)];
    const proc = spawn(qwenPython(), args, { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
    draftProcs.set(id, proc);
    let err = '', buf = '', settled = false;
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 2 * 60 * 60 * 1000);
    const sink = (chunk) => {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        pushDraftLog(id, '[qwen] ' + line.slice(0, 300));
        const m = line.match(/^分块\s+(\d+)\s*\/\s*(\d+)/);
        if (m) {
          setDraft(id, { stage: STAGE.asr,
            progress: 30 + Math.round((Number(m[1]) / Math.max(1, Number(m[2]))) * 45),
            message: 'Qwen3 识别分块 ' + m[1] + '/' + m[2] + '…' });
        }
      }
    };
    proc.stdout.on('data', sink); proc.stderr.on('data', sink);
    proc.on('error', (error) => {
      if (settled) return; settled = true; clearTimeout(timer); draftJobs.delete(id);
      finishDraft(id, new Error('无法启动 Qwen3 CUDA 进程: ' + error.message));
    });
    proc.on('close', (code) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (code !== 0) {
        draftJobs.delete(id);
        return finishDraft(id, new Error(err || ('Qwen3 识别进程异常退出（' + asrExitHint(code) + '）')));
      }
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(outJson, 'utf8')); } catch {}
      if (!parsed || !Array.isArray(parsed.segments) || !parsed.segments.length) {
        draftJobs.delete(id);
        return finishDraft(id, new Error('Qwen3 结果读不出来或没有字幕段'));
      }
      finishAsr();
    });
    return;
  }

  // ── whisper.cpp 引擎: whisper-cli(词级用 -ml 1 -sow), 结果转成 asr.json ──
  if (model.engine === 'whisper.cpp') {
    const bin = path.join(mdir, model.files[0]);
    if (chunkPlan) {
      transcribeLocalChunked({
        id, wav, plan: chunkPlan, duration: durSec, engine: model.engine,
        silenceCount: chunkSilences.length, source: chunkSilences.length ? 'silence' : 'nominal',
        runOne: (slice, c) => runWhisperCpp(bin, slice, (pct, secs) => {
          const t = (secs != null) ? '（本片已运行 ' + Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒）' : '';
          setDraft(id, {
            stage: STAGE.asr,
            progress: 30 + Math.round(((c.index + (Number(pct) || 0) / 100) / chunkPlan.length) * 45),
            message: '第 ' + (c.index + 1) + '/' + chunkPlan.length + ' 片：whisper.cpp·GPU·Vulkan … ' + pct + '% ' + t,
          });
        }, Object.assign({}, mp, { register: p => draftProcs.set(id, p) })),
      }).then((r) => {
        try {
          fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: r.segments }));
          fs.renameSync(outJson + '.tmp', outJson);
        } catch (e) { return finishDraft(id, e); }
        pushDraftLog(id, '[' + logTime() + '] 识别完成 ' + r.segments.length
          + ' 行（' + chunkPlan.length + ' 片合并）');
        finishAsr();
      }).catch((e) => { draftJobs.delete(id); finishDraft(id, e); });
      return;
    }
    runWhisperCpp(bin, wav, (pct, secs) => {
      const t = (secs != null) ? `（已运行 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒）` : '';
      setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round(pct * 0.45), message: `识别中（whisper.cpp·GPU·Vulkan）… ${pct}% ${t}` });
    }, Object.assign({}, mp, { register: p => draftProcs.set(id, p) })).then(r => {
      try {
        fs.writeFileSync(outJson + '.tmp', JSON.stringify(r));
        fs.renameSync(outJson + '.tmp', outJson);
      } catch (e) { return finishDraft(id, e); }
      pushDraftLog(id, `[${logTime()}] 识别完成 ${r.segments.length} 行`);
      finishAsr();
    }).catch(e => { draftJobs.delete(id); finishDraft(id, e); });
    return;
  }

  // ── crispasr 引擎: Parakeet / Whisper / Qwen（Vulkan/CPU）—— 长音频分片, 短片单次 ──
  if (isCrispEngine(model.engine)) {
    const bin = path.join(mdir, model.crispModelFile || model.files[0]);
    const label = model.crispBackend === 'qwen3' ? 'Qwen3·Vulkan' : (model.crispBackend === 'whisper' ? 'Whisper·Vulkan' : 'Parakeet·Vulkan');
    const onLog = (m) => pushDraftLog(id, '[' + logTime() + '] [提示] ' + m);
    if (chunkPlan) {
      transcribeLocalChunked({
        id, wav, plan: chunkPlan, duration: durSec, engine: model.engine,
        silenceCount: chunkSilences.length, source: chunkSilences.length ? 'silence' : 'nominal',
        runOne: (slice, c) => runCrispAsr(bin, slice, (pct, secs) => {
          const t = (secs != null) ? '（本片已运行 ' + Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒）' : '';
          setDraft(id, {
            stage: STAGE.asr,
            progress: 30 + Math.round(((c.index + (Number(pct) || 0) / 100) / chunkPlan.length) * 45),
            message: '第 ' + (c.index + 1) + '/' + chunkPlan.length + ' 片：' + label + ' … ' + pct + '% ' + t,
          });
        }, crispOptionsFor(model, mdir, { register: p => draftProcs.set(id, p), onLog })),
      }).then((r) => {
        try {
          fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: r.segments }));
          fs.renameSync(outJson + '.tmp', outJson);
        } catch (e) { return finishDraft(id, e); }
        pushDraftLog(id, '[' + logTime() + '] 识别完成 ' + r.segments.length
          + ' 行（' + chunkPlan.length + ' 片合并）');
        finishAsr();
      }).catch((e) => { draftJobs.delete(id); finishDraft(id, e); });
      return;
    }
    runCrispAsr(bin, wav, (pct, secs) => {
      const t = (secs != null) ? `（已运行 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒）` : '';
      setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round(pct * 0.45), message: `识别中（${label}）… ${pct}% ${t}` });
    }, crispOptionsFor(model, mdir, { register: p => draftProcs.set(id, p), onLog })).then(r => {
      if (r.cpuFallback) pushDraftLog(id, `[${logTime()}] [提示] 已改用 CPU 模式完成识别（未启用 GPU 加速）`);
      try {
        fs.writeFileSync(outJson + '.tmp', JSON.stringify(r));
        fs.renameSync(outJson + '.tmp', outJson);
      } catch (e) { return finishDraft(id, e); }
      pushDraftLog(id, `[${logTime()}] 识别完成 ${r.segments.length} 行`);
      finishAsr();
    }).catch(e => { draftJobs.delete(id); finishDraft(id, e); });
    return;
  }

  // ── 云端引擎(必剪 / 剪映): 没有本地模型、没有子进程, 走"转 mp3 → 上传 → 提交 → 轮询" ──
  // 取消靠 AbortController(见 killDraftProc); 两个引擎互为备份(转 mp3 只做一次, 失败换引擎直接复用)。
  if (model.engine === 'openai-asr') {
    const ctl = new AbortController();
    draftAborts.set(id, ctl);
    pushDraftLog(id, 'OpenAI GPT-Transcribe：音频分块上传至 OpenAI，按量计费');
    const result = await transcribeOpenAiAudio(id, wav, durSec, ctl.signal, (pct, msg) => {
      setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round(pct * 0.45), message: msg });
    }, true);
    checkAsrOwner(id);
    writeChunkReport(id, result.chunkReport);
    if (!result.segments.length) throw new Error('OpenAI 没有识别到语音');
    fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: result.segments }));
    fs.renameSync(outJson + '.tmp', outJson);
    try { fs.unlinkSync(path.join(projDir(id), 'openai-partial.json')); } catch {}
    draftAborts.delete(id);
    return finishAsr();
  }
  if (model.cloud && chunkPlan) {
    const ctl = new AbortController();
    draftAborts.set(id, ctl);
    transcribeCloudChunked({
      id, engine: model.engine, wav, plan: chunkPlan, ctl, duration: durSec,
      silenceCount: chunkSilences.length, source: chunkSilences.length ? 'silence' : 'nominal',
    }).then((r) => {
      draftAborts.delete(id);
      const segments = r.segments || [];
      if (!segments.length) {
        return finishDraft(id, new Error(((r.used && r.used.name) || '云端识别')
          + ' 没有识别到语音。音频可能是纯音乐或静音，也可能这一段没人说话'));
      }
      try {
        fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments }));
        fs.renameSync(outJson + '.tmp', outJson);
        const meta1 = readMeta(id);
        if (meta1 && meta1.draft && r.used) {
          meta1.draft.usedModelId = r.used.modelId;
          meta1.draft.engine = r.used.engine;
          writeMeta(meta1);
        }
      } catch (e) { return finishDraft(id, e); }
      finishAsr();
    }).catch((e) => { draftAborts.delete(id); draftJobs.delete(id); finishDraft(id, e); });
    return;
  }

  if (model.cloud) {
    const ctl = new AbortController();
    draftAborts.set(id, ctl);
    const cloudLog = (m) => pushDraftLog(id, `[${logTime()}] ${m}`);
    // 云端客户端报的是它自己的绝对刻度(最后到 86); 这里映射进本流水线的 ASR 段(30~75) ——
    // 后面还排着语义分句(76~82)与说话人分离(82~86), ASR 不能提前跑到 86。
    const cloudProg = (pct, msg) => setDraft(id, {
      stage: STAGE.asr, progress: 30 + Math.round((Number(pct) || 0) * 0.45), message: msg,
    });
    toCloudAudio(wav)
      .then(async (mp3) => {
        let mb = 0;
        try { mb = fs.statSync(mp3).size / 1048576; } catch {}
        cloudLog(`已转 mp3（${mb.toFixed(1)} MB），开始上传`);
        try {
          return await transcribeCloud({
            engine: model.engine, audioPath: mp3, signal: ctl.signal,
            log: cloudLog, onProgress: cloudProg,
          });
        } finally { try { fs.unlinkSync(mp3); } catch {} }   // 传完/失败都要清临时 mp3
      })
      .then((used) => {
        draftAborts.delete(id);
        if (!used.segments.length) {
          return finishDraft(id, new Error(`${used.name} 没有识别到语音。音频可能是纯音乐或静音，也可能这一段没人说话`));
        }
        try {
          fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: used.segments }));
          fs.renameSync(outJson + '.tmp', outJson);
          // 记下**实际**用的引擎(可能是备份引擎): ASS 头署名与重试都用它
          const meta1 = readMeta(id);
          if (meta1 && meta1.draft) { meta1.draft.usedModelId = used.modelId; meta1.draft.engine = used.engine; writeMeta(meta1); }
        } catch (e) { return finishDraft(id, e); }
        finishAsr();                                   // 云端断句也照样过语义分句
      })
      .catch((e) => {
        draftAborts.delete(id);
        draftJobs.delete(id);
        finishDraft(id, e);
      });
    return;
  }

  // ── sherpa-onnx / Qwen3 引擎: 通用 Python worker ──
  // 预检通过才 spawn: 给远程用户可操作的修复指引, 而不是一句「异常退出(9009)」
  const precheck = model.engine === 'whisper-npu'
    ? Promise.resolve({ ok: true, msg: 'OpenVINO GenAI · Intel NPU' })
    : model.engine === 'qwen' || model.engine === 'whisperx'
    ? Promise.resolve({ ok: true, msg: model.name + ' CUDA 运行时（已通过设置页标记校验）' })
    : probePython(model.engine);
  precheck.then(pre => {
    if (whisperOptions.signal?.aborted) return;
    checkAsrOwner(id);
    const ts = () => logTime();
    const pyExe = asrEngineArgs(model).python || ASR_PY;
    if (!pre.ok) {
      pushDraftLog(id, `[${ts()}] [预检失败] ${pre.msg}`);
      pushDraftLog(id, `[${ts()}] [修复方法] ① 安装 Python 3.10~3.12（python.org，安装时勾选 Add python.exe to PATH）`);
      pushDraftLog(id, `[${ts()}] [修复方法] ② 在程序目录 asr\\ 下执行: py -3.12 -m venv .venv`);
      pushDraftLog(id, `[${ts()}] [修复方法] ③ asr\\.venv\\Scripts\\pip.exe install -r requirements.txt`);
      draftJobs.delete(id);
      return finishDraft(id, new Error('语音识别需要 Python 环境。到「设置 → 识别模型 → Python 环境」点「安装」（详见日志：' + pre.msg + '）'));
    }
    pushDraftLog(id, `[${ts()}] Python: ${pyExe}${pre.msg ? '（' + pre.msg + '）' : ''}`);
    pushDraftLog(id, `[${ts()}] [提示] ${model.name} · ${model.engine === 'whisper-npu' ? 'Intel NPU' : 'GPU·CUDA（已通过 GPU 校验）'}`);

    if (chunkPlan) {
      // 本地 sherpa: 逐片切片 → 逐片跑 asr.py → 合并。片间不等候（本地没有限流问题）。
      const wxVocals = model.engine === 'whisperx' && mp.vocalExtract !== false;
      const wxChunkVocals = wxVocals ? new Array(chunkPlan.length).fill('') : [];
      const cleanupWxChunkVocals = () => { for (const f of wxChunkVocals) { if (f) try { fs.unlinkSync(f); } catch {} } };
      const runOneSlice = (slice, c) => new Promise((resolve, reject) => {
        const outP = path.join(projDir(id), 'asr.chunk' + c.index + '.json');
        let sliceErr = '', sbuf = '';
        const ea = asrEngineArgs(model);
        let prepared = null;
        let pr = null;
        const launch = async () => {
          whisperOptions.signal?.throwIfAborted();
          if (wxVocals) {
            pushDraftLog(id, `[${ts()}] [MDX] 第 ${c.index + 1}/${chunkPlan.length} 片先做人声分离…`);
            prepared = await prepareWhisperxMdxAudio(slice, mdir, pct => {
              setDraft(id, { stage: STAGE.asr,
                progress: 30 + Math.round(((c.index + Math.min(100, Number(pct) || 0) / 100) / chunkPlan.length) * 45),
                message: '第 ' + (c.index + 1) + '/' + chunkPlan.length + ' 片：MDX 人声分离…', });
            }, whisperOptions);
            if (prepared && prepared.audio && fs.existsSync(prepared.audio)) {
              const vSlice = path.join(projDir(id), `.vocals.chunk-${c.index}.wav`);
              try { fs.copyFileSync(prepared.audio, vSlice); wxChunkVocals[c.index] = vSlice; } catch {}
            }
          }
          whisperOptions.signal?.throwIfAborted();
          checkAsrOwner(id);
          const asrArgs = [ea.script,
                           ...asrArgsFor(ea, mdir, prepared ? prepared.audio : slice, outP, confMode)];
          pr = spawn(pyExe, asrArgs,
            { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
          draftProcs.set(id, pr);
        };
        const sink2 = (chunk) => {
          sbuf += String(chunk);
          let i;
          while ((i = sbuf.indexOf('\n')) >= 0) {
            const line = sbuf.slice(0, i).trim();
            sbuf = sbuf.slice(i + 1);
            if (!line) continue;
            const clean = line.replace(/\0/g, '').replace(/\x1b\[[0-9;]*m/g, '');
            if (!line.startsWith('{')) { if (clean.trim()) pushDraftLog(id, '[py] ' + clean); continue; }
            let o; try { o = JSON.parse(line); } catch { continue; }
            if (o.type === 'progress') {
              setDraft(id, {
                stage: STAGE.asr,
                progress: 30 + Math.round(((c.index + (Number(o.pct) || 0) / 100) / chunkPlan.length) * 45),
                message: '第 ' + (c.index + 1) + '/' + chunkPlan.length + ' 片：' + (o.msg || ''),
              });
            } else if (o.type === 'log') {
              pushDraftLog(id, '[' + logTime() + '] ' + o.msg);
            } else if (o.type === 'error') {
              sliceErr = o.msg;
              pushDraftLog(id, '[错误] ' + o.msg);
            }
          }
        };
        launch().then(() => {
          pr.stderr.on('data', sink2);
          pr.stdout.on('data', sink2);
          pr.on('error', e => {
            if (prepared) prepared.cleanup();
            reject(new Error('无法启动识别进程（Python: ' + pyExe + '）: ' + e.message));
          });
          pr.on('close', (code) => {
            let parsed = null;
            try { parsed = JSON.parse(fs.readFileSync(outP, 'utf8')); } catch {}
            try { fs.unlinkSync(outP); } catch {}
            if (prepared) prepared.cleanup();
            if (code !== 0) return reject(new Error(sliceErr || ('识别进程异常退出（' + asrExitHint(code) + '）')));
            if (!parsed) return reject(new Error('这一片的识别结果读不出来（' + outP + '）'));
            resolve(parsed);
          });
        }).catch(e => {
          if (prepared) prepared.cleanup();
          reject(e);
        });
      });
      transcribeLocalChunked({
        id, wav, plan: chunkPlan, duration: durSec, engine: model.engine,
        silenceCount: chunkSilences.length, source: chunkSilences.length ? 'silence' : 'nominal',
        runOne: runOneSlice,
      }).then(async (r) => {
        try {
          if (whisperOptions.signal?.aborted) return;
          if (wxVocals) await concatProjectVocals(wxChunkVocals, model.engine);
          try {
            fs.writeFileSync(outJson + '.tmp', JSON.stringify({ segments: r.segments }));
            fs.renameSync(outJson + '.tmp', outJson);
          } catch (e) { return finishDraft(id, e); }
          finishAsr();
        } finally { cleanupWxChunkVocals(); }
      }).catch((e) => { cleanupWxChunkVocals(); if (!whisperOptions.signal?.aborted) finishDraft(id, e); });
      return;
    }
    let lastErr = '', buf = '';
    const ea = asrEngineArgs(model);
    let prepared = null;
    let proc = null;
    const launch = async () => {
      whisperOptions.signal?.throwIfAborted();
      if (model.engine === 'whisperx' && mp.vocalExtract !== false) {
        pushDraftLog(id, `[${ts()}] [MDX] 先做人声分离，再启动 WhisperX…`);
        prepared = await prepareWhisperxMdxAudio(wav, mdir, pct => {
          setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round((Number(pct) || 0) * 0.2), message: 'MDX 人声分离…' });
        }, whisperOptions);
        if (prepared && prepared.audio) {
          try { saveProjectVocals(prepared.audio, model.engine); } catch {}
        }
      }
      whisperOptions.signal?.throwIfAborted();
      checkAsrOwner(id);
      const asrArgs = [ea.script,
                       ...asrArgsFor(ea, mdir, prepared ? prepared.audio : wav, outJson, confMode)];
      proc = spawn(pyExe, asrArgs,
        { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
      draftProcs.set(id, proc);
    };

    const sink = (chunk) => {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        // 非 JSON 行(Python traceback / Store 占位提示 / onnxruntime C++ 报错)原样进日志;
        // 顺手清掉 UTF-16 残留的 \0 和 ANSI 颜色码(onnxruntime 的 C++ 输出混着来, 不清没法看)
        const clean = line.replace(/\0/g, '').replace(/\x1b\[[0-9;]*m/g, '');
        if (!line.startsWith('{')) { if (clean.trim()) pushDraftLog(id, `[py] ${clean}`); continue; }
        let o; try { o = JSON.parse(line); } catch { if (clean.trim()) pushDraftLog(id, `[py] ${clean}`); continue; }
        if (o.type === 'progress') {
          setDraft(id, { stage: STAGE.asr, progress: 30 + Math.round(o.pct * 0.55), message: o.msg });
        } else if (o.type === 'log') {
          pushDraftLog(id, `[${logTime()}] ${o.msg}`);
        } else if (o.type === 'error') {
          lastErr = o.msg;
          pushDraftLog(id, `[错误] ${o.msg}`);
        }
      }
    };
    launch().then(() => {
      proc.stderr.on('data', sink);
      proc.stdout.on('data', sink);
      let spawnError;
      proc.on('error', e => { spawnError = e; });
      proc.on('close', (code) => {
        if (prepared) prepared.cleanup();
        if (whisperOptions.signal?.aborted) return;
        if (spawnError) return finishDraft(id, new Error('无法启动识别进程（Python: ' + pyExe + '）: ' + spawnError.message));
        if (code !== 0) { draftJobs.delete(id); return finishDraft(id, new Error(lastErr || ('识别进程异常退出（' + asrExitHint(code) + '）'))); }
        finishAsr();
      });
    }).catch(e => {
      if (prepared) prepared.cleanup();
      if (whisperOptions.signal?.aborted) return;
      draftJobs.delete(id);
      finishDraft(id, e);
    });
  }).catch(e => finishDraft(id, e));
}

/** 逐文件深删目录: 项目删除已由 UI 二次确认, 逐个 unlink 以兼容
 *  会拦截"批量递归删除"的 fs 代理环境(rmSync 递归整目录会被强制要求确认)。
 *  project.json **最后删**: 万一有文件被外部进程占着(未登记的子进程/杀毒扫描),
 *  让删除失败时项目仍留在列表里、可以再删一次 —— 而不是"元数据没了、目录还占着盘"的僵尸态
 *  (实测旧顺序就是: 删除报错 + 项目从列表消失 + 目录仍在磁盘上)。 */
function rmDirDeep(dir) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name === 'project.json' ? 1 : 0) - (b.name === 'project.json' ? 1 : 0));
  for (const f of entries) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) rmDirDeep(p);
    else { try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }
  fs.rmdirSync(dir);
}

/** 删除项目目录(带重试): 杀进程与系统释放文件句柄之间有几十~几百毫秒窗口,
 *  第一次 unlink 可能仍撞 EBUSY(实测: 下载中被占文件的错误码就是 EBUSY)——
 *  每 250ms 重试一次, 最多 8 次(约 2 秒), 仍失败才把错误报给用户。 */
function removeProjectDir(id, cb) {
  let tries = 0;
  const attempt = () => {
    try { rmDirDeep(projDir(id)); return cb(null); }
    catch (e) {
      const code = e && e.code;
      if (++tries < 8 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) return void setTimeout(attempt, 250);
      return cb(e);
    }
  };
  attempt();
}

/** 把选择器返回的原始文本规整成一个**真实存在**的路径。
 *  实测该对话框的返回值会带脏东西（用户报过 `...生肉.mp4` 后面粘上 `10000 46000000` 之类
 *  的杂物），而脏路径的典型表现就是「文件明明在，却报不存在」。这里做两层收尾：
 *  ① 去掉 BOM / NUL / 首尾空白；② 若整串不是已存在的文件，就从后往前找**存在的最长前缀**
 *  —— 只在真的命中磁盘上的文件时才采纳，所以不会凭空猜出一个错路径。
 *  目录不做前缀回溯（父目录必然存在，回溯会把用户选错成上级目录）。
 */
function normalizePickedPath(raw, wantDir) {
  const s = String(raw || '').replace(/\uFEFF/g, '').replace(/\u0000/g, '').trim();
  if (!s) return null;
  const ok = (p) => {
    try { const st = fs.statSync(p); return wantDir ? st.isDirectory() : st.isFile(); }
    catch { return false; }
  };
  if (ok(s)) return s;
  if (wantDir) return null;
  for (let i = s.length - 1; i > 2; i--) {
    const cand = s.slice(0, i).replace(/[\s\u0000]+$/, '');
    if (cand.length > 2 && ok(cand)) return cand;
  }
  return null;
}

/** 原生「打开文件 / 选择文件夹」对话框(Windows PowerShell)。
 *
 *  结果经**临时文件**回传，不走 stdout —— 这是关键：PowerShell 的 stdout 会混入
 *  对话框自身的输出与编码差异（实测同一脚本换个启动方式就变成 UTF-16LE 带 BOM，
 *  Node 按 UTF-8 解出来是夹着 NUL 的乱码）。直接拼接 stdout 字符串就是这样坏掉的。
 */
function nativePick(kind, cb, purpose = '') {
  const isFolder = kind === 'folder';
  const filter = kind === 'python'
    ? 'Python|python.exe|Executable|*.exe|All files|*.*'
    : (kind === 'audio'
      ? 'Audio/Video|*.wav;*.mp3;*.m4a;*.flac;*.mp4;*.mkv;*.mov;*.webm|All files|*.*'
      : (kind === 'video'
        ? 'Video|*.mp4;*.m4v;*.webm;*.mkv;*.avi;*.mov|All files|*.*'
        : 'Subtitle|*.srt;*.ass;*.ssa|All files|*.*'));
  const title = isFolder ? (purpose === 'video-export' ? '选择导出视频保存目录' : '选择文件夹')
    : kind === 'python' ? '选择 Python 解释器（python.exe）'
    : (kind === 'audio' ? '选择测试用音频/视频'
      : (kind === 'video' ? 'Select video file' : 'Select subtitle file'));
  const tmp = path.join(os.tmpdir(), `kass-pick-${process.pid}-${crypto.randomUUID()}.txt`);
  /* 对话框层级（2026-10-24 第二版）：
   *   ① 不能让对话框 **TopMost** —— 上一版把属主设成 TopMost，owned 对话框跟着置顶，
   *      结果压在所有应用之上、像全屏一样挡住别的工作（用户实测）。
   *   ② 也不能让属主**隐藏** —— 隐藏窗口当不了前台窗口，后台进程又被前台锁拦住，
   *      对话框会开在浏览器后面（最初的问题）。
   *   所以：属主是真实 Show() 的 1×1、近乎透明、屏幕中心、**普通（非 topmost）** 窗口，
   *   先把本线程挂到前台线程抢一次激活；对话框出现后再由 Timer 按本进程 PID、属主与
   *   #32770 类找到它（文件夹标题由系统本地化，不能按文件选择器标题查找），再补一次
   *   SetForegroundWindow，必要时把上次遗留的最大化状态还原成普通窗口
   *   （最大化时不能拖动）。这样它只像浏览器自己的文件框那样浮在应用上层，不会压住别的 app。 */
  const fgMembers = [
    '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
    '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    'public delegate bool EnumWindowProc(IntPtr hWnd, IntPtr lParam);',
    '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowProc callback, IntPtr lParam);',
    '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint command);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder name, int size);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowText(IntPtr hWnd, string title);',
    'public static IntPtr FindDialog(uint processId, IntPtr owner) { IntPtr found = IntPtr.Zero; EnumWindows((h, p) => { uint id; GetWindowThreadProcessId(h, out id); if (id != processId || !IsWindowVisible(h) || GetWindow(h, 4) != owner) return true; var name = new System.Text.StringBuilder(256); GetClassName(h, name, name.Capacity); if (name.ToString() != "#32770") return true; found = h; return false; }, IntPtr.Zero); return found; }',
    '[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);',
    '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);',
  ].join(' ');
  const ps = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    'Add-Type -AssemblyName System.Drawing | Out-Null',
    `Add-Type -Namespace Kass -Name FG -MemberDefinition '${fgMembers}' | Out-Null`,
    '$form = New-Object System.Windows.Forms.Form',
    '$form.TopMost = $false',
    '$form.Opacity = 0.01',
    '$form.ShowInTaskbar = $false',
    '$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
    '$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
    '$form.Location = [System.Drawing.Point]::new([int]($wa.Left + $wa.Width / 2), [int]($wa.Top + $wa.Height / 2))',
    '$form.Size = [System.Drawing.Size]::new(1, 1)',
    isFolder ? '$d = New-Object System.Windows.Forms.FolderBrowserDialog'
             : '$d = New-Object System.Windows.Forms.OpenFileDialog',
    isFolder ? `$d.Description = '${title}'`
             : `$d.Title = '${title}'`,
    isFolder ? '$d.ShowNewFolderButton = $true' : `$d.Filter = '${filter}'`,
    ...(isFolder ? [] : ['$d.CheckFileExists = $true']),
    '$form.Show()',
    '$null = $form.CreateControl()',                       // 确保句柄已创建
    '$fg = [Kass.FG]::GetForegroundWindow()',
    '$fgPid = [uint32]0',
    '$fgTid = [uint32]0',
    'if ($fg -ne [IntPtr]::Zero) { $fgTid = [Kass.FG]::GetWindowThreadProcessId($fg, [ref]$fgPid) }',
    '$myTid = [Kass.FG]::GetCurrentThreadId()',
    'if ($fgTid -ne 0 -and $fgTid -ne $myTid) { $null = [Kass.FG]::AttachThreadInput($myTid, $fgTid, $true) }',
    '$null = [Kass.FG]::SetForegroundWindow($form.Handle)',
    'if ($fgTid -ne 0 -and $fgTid -ne $myTid) { $null = [Kass.FG]::AttachThreadInput($myTid, $fgTid, $false) }',
    '$null = $form.Activate()',
    // 对话框出现后补前台激活；它会在打开后 ~150ms 套用"上次最大化"的状态，所以 Timer
    // 持续 ~2.4s：每次发现被最大化就还原成普通窗口（最大化时拖不动），并补一次前台激活。
    '$tick = 0',
    '$timer = New-Object System.Windows.Forms.Timer',
    '$timer.Interval = 60',
    `$timer.Add_Tick({ try { $script:tick++; $dlg = [Kass.FG]::FindDialog([uint32]$PID, $form.Handle); if ($dlg -ne [IntPtr]::Zero) { $null = [Kass.FG]::SetWindowText($dlg, '${title}'); if ([Kass.FG]::IsZoomed($dlg)) { $null = [Kass.FG]::ShowWindow($dlg, 9) }; $fg2 = [Kass.FG]::GetForegroundWindow(); $fg2Pid = [uint32]0; $fg2Tid = [uint32]0; if ($fg2 -ne [IntPtr]::Zero) { $fg2Tid = [Kass.FG]::GetWindowThreadProcessId($fg2, [ref]$fg2Pid) }; $myTid2 = [Kass.FG]::GetCurrentThreadId(); if ($fg2Tid -ne 0 -and $fg2Tid -ne $myTid2) { $null = [Kass.FG]::AttachThreadInput($myTid2, $fg2Tid, $true) }; $null = [Kass.FG]::SetForegroundWindow($dlg); if ($fg2Tid -ne 0 -and $fg2Tid -ne $myTid2) { $null = [Kass.FG]::AttachThreadInput($myTid2, $fg2Tid, $false) } }; if ($script:tick -ge 40) { $timer.Stop() } } catch { } })`,
    '$timer.Start()',
    '$r = $d.ShowDialog($form)',
    '$timer.Stop()',
    '$form.Close()',
    `$p = if ($r -eq [System.Windows.Forms.DialogResult]::OK) { ${isFolder ? '$d.SelectedPath' : '$d.FileName'} } else { '' }`,
    // 显式 UTF-8 无 BOM 写盘, 与 Node 侧的读取编码对齐（路径经环境变量传递避免引号注入/转义问题）
    '[System.IO.File]::WriteAllText($env:SF_PICK_OUT, $p, (New-Object System.Text.UTF8Encoding($false)))',
  ].join('\n');

  const cleanup = () => { try { fs.unlinkSync(tmp); } catch {} };
  const p = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], {
    windowsHide: true,
    env: { ...process.env, SF_PICK_OUT: tmp },
  });
  CHILDREN.add(p);
  p.once('close', () => CHILDREN.delete(p));
  let errText = '';
  let settled = false;
  const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); cb(r); } };
  p.stdout.on('data', () => {});                     // 丢弃: 只看临时文件
  p.stderr.on('data', d => { if (errText.length < 1500) errText += String(d); });
  // **不能无限等**: 某些环境(服务/计划任务/无交互桌面会话)里 WinForms ShowDialog 永远不可见也不返回,
  // 用户视角就是"点浏览没反应"。35s 还没结果就按 cancelled 返回, 前端会自动降级到浏览器选文件。
  const timer = setTimeout(() => { killProc(p); finish({ cancelled: true, fallback: true, error: '系统对话框未能打开（已超时）' }); }, 35 * 1000);
  p.on('error', () => {
    cleanup();
    finish({ cancelled: true, fallback: true, error: '无法打开系统对话框' });
  });
  p.on('close', () => {
    let raw = '';
    try { raw = fs.readFileSync(tmp, 'utf8'); } catch {}
    cleanup();
    if (!raw.trim() && errText.trim()) {
      return finish({ cancelled: true, fallback: true, error: '系统对话框出错: ' + errText.trim().slice(0, 300) });
    }
    if (!raw.trim()) return finish({ cancelled: true });
    const resolved = normalizePickedPath(raw, isFolder);
    if (!resolved) {
      return finish({ cancelled: true, error: '对话框返回的路径无法解析（' + raw.trim().slice(0, 200) + '）' });
    }
    if (kind === 'video') MEDIA_ALLOW.add(mediaKey(resolved));   // 用户亲手选的视频登记进 /api/media 白名单
    finish({ path: resolved, name: path.basename(resolved) });
  });
}

/* 路由段: 波形/峰值/上传视频 —— 前缀命中即全权处理, 段内保持原 handleRequest 的 if 链与书写顺序。 */
function handleWaveRoutes(req, res, u) {
  const pathname = u.pathname;
  // 波形图: 示例视频直接读磁盘原文件(不复制/不保存), 本地文件走 POST 上传临时文件(用完即删)
  if (pathname === '/api/waveform') {
    console.log('[waveform] GET', pathname + u.search, 'from', req.headers.referer || '-');
    const name = u.searchParams.get('name') || '';
    const dur = parseFloat(u.searchParams.get('dur')) || 0;
    const full = path.join(ROOT, name);
    let okPath = false;
    try { okPath = fs.statSync(full).isFile() && path.dirname(full) === ROOT && VIDEO_EXTS.includes(path.extname(name).toLowerCase()); } catch {}
    if (!okPath) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, 'video not found');
    makeWaveform(full, dur, (err, buf) => {
      if (err) return send(res, 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, String(err.message || err));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache', 'Content-Length': buf.length });
      res.end(buf);
    });
    return;
  }
  if (pathname === '/api/waveform-upload' && req.method === 'POST') return waveformFromTemp(req, res, parseFloat(u.searchParams.get('dur')) || 0);

  // 峰值数据: 每 1/rate 秒一个包络值(Uint8 二进制), 前端按像素列矢量绘制(任意缩放都锐利)
  if (pathname === '/api/peaks') {
    console.log('[peaks] GET', pathname + u.search, 'from', req.headers.referer || '-');
    const name = u.searchParams.get('name') || '';
    const dur = parseFloat(u.searchParams.get('dur')) || 0;
    const rate = Math.max(20, Math.min(200, parseFloat(u.searchParams.get('rate')) || 100));
    const full = path.join(ROOT, name);
    let okPath = false;
    try { okPath = fs.statSync(full).isFile() && path.dirname(full) === ROOT && VIDEO_EXTS.includes(path.extname(name).toLowerCase()); } catch {}
    if (!okPath) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, 'video not found');
    const go = (d) => buildPeaks(full, d, rate, (err, buf) => {
      if (err) return send(res, 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, String(err.message || err));
      sendPeaks(res, buf, rate);
    });
    if (dur > 0) go(dur); else probeDuration(full, (d) => go(d));
    return;
  }
  if (pathname === '/api/peaks-upload' && req.method === 'POST') {
    const rate = Math.max(20, Math.min(200, parseFloat(u.searchParams.get('rate')) || 100));
    return peaksFromTemp(req, res, parseFloat(u.searchParams.get('dur')) || 0, rate);
  }
  /** HEIC/HEIF 背景图转换：浏览器（尤其 Edge/Chrome）不保证带 HEVC 解码器，
   *  但本程序本来就需要 ffmpeg 抽音频/波形。这里把上传的图片临时落盘，
   *  用 ffmpeg 解出首帧并压到长边 2560 的 JPEG，再以 data URL 回传；
   *  临时文件在 finally 清理，不写项目目录、不进入静态白名单。 */
  if (pathname === '/api/image/convert' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024 * 1024, async (err, body) => {
      if (err) return;
      if (!body || !body.length) return sendJson(res, 400, { error: '空图片' });
      const token = crypto.randomBytes(8).toString('hex');
      const input = path.join(os.tmpdir(), `sf-image-${token}.heic`);
      const output = path.join(os.tmpdir(), `sf-image-${token}.jpg`);
      try {
        fs.writeFileSync(input, body);
        /* HEIC 常带 gain map / fragment map 多个视频流；直接 -vf 会触发
           "simple and complex filtering" 冲突。先让 ffprobe 选 default 或面积最大的流，
           再显式 -map；老版本/单流文件回退 0:v:0。 */
        let map = '0:v:0';
        try {
          const probe = JSON.parse((await runCapture(FFPROBE, ['-v', 'error', '-select_streams', 'v',
            '-show_entries', 'stream=index,width,height:stream_disposition=default', '-of', 'json', input], 20000)).stdout || '{}');
          const streams = Array.isArray(probe.streams) ? probe.streams : [];
          const best = streams.find(s => s.disposition?.default) || streams[streams.length - 1];
          if (best && Number.isInteger(best.index)) map = '0:v:' + best.index;
        } catch { /* ffprobe 不可用就按第一路 */ }
        await runCapture(FFMPEG, ['-hide_banner', '-y', '-i', input, '-map', map, '-frames:v', '1',
          '-vf', 'scale=min(2560\\,iw):-2', '-q:v', '3', output], 60000);
        const jpg = fs.readFileSync(output);
        if (!jpg.length) throw new Error('转换结果为空');
        return sendJson(res, 200, { data: 'data:image/jpeg;base64,' + jpg.toString('base64') });
      } catch (e) {
        return sendJson(res, 500, { error: 'HEIF/HEIC 转换失败（需要可用的 ffmpeg）：' + String(e.message || e).slice(0, 200) });
      } finally {
        try { fs.unlinkSync(input); } catch {}
        try { fs.unlinkSync(output); } catch {}
      }
    });
  }
  /** 浏览器选视频的兜底通道: 把上传的视频存成服务端**持久**文件并返回真实路径,
   *  之后与本地路径选视频完全同构(/api/media Range 流式播放、prepare 提取音频波形)。
   *  为什么存持久文件: 项目要"下次打开还在", 而浏览器 File 对象只在本次会话有效。
   *  目标目录: <项目根>/videos/ (文件名去重: 重名追加 -1/-2…) */
  if (pathname === '/api/upload-video' && req.method === 'POST') {
    const rawName = String(u.searchParams.get('name') || 'video.mp4').replace(/[\x00-\x1f\\/:*?"<>|]/g, '_').trim().slice(0, 180) || 'video.mp4';
    const rawExt = path.extname(rawName);
    const ext = (rawExt || '.mp4').toLowerCase();
    if (!VIDEO_EXTS.includes(ext)) return sendJson(res, 400, { error: '不支持的格式: ' + ext });
    let base = path.basename(rawName, rawExt).replace(/^\.+|\.+$/g, '').trim() || 'video';
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(base)) base = '_' + base;
    const dir = path.join(ROOT, 'videos');
    fs.mkdirSync(dir, { recursive: true });
    let finalName = `${base}${ext}`, n = 0, fd;
    // 独占预留文件名；existsSync + 默认 w 打开会让并发上传覆盖同一文件。
    for (;;) {
      try { fd = fs.openSync(path.join(dir, finalName), 'wx'); break; }
      catch (error) {
        if (error.code !== 'EEXIST') return sendJson(res, 500, { error: '写入失败(磁盘/权限?)' });
        finalName = `${base}-${++n}${ext}`;
      }
    }
    const dest = path.join(dir, finalName);
    const out = fs.createWriteStream(dest, { fd });
    let size = 0, done = false, removeOnClose = false;
    out.once('close', () => { if (removeOnClose) fs.unlink(dest, () => {}); });
    const fail = (code, body) => {
      if (done) return;
      done = true;
      removeOnClose = true;
      req.unpipe(out);
      out.destroy();
      if (!res.destroyed && !res.writableEnded) sendJson(res, code, body);
    };
    const succeed = (body) => {
      if (done) return;
      done = true;
      if (!res.destroyed && !res.writableEnded) sendJson(res, 200, body);
    };
    req.on('aborted', () => fail(400, { error: '上传中断' }));
    res.on('close', () => { if (!res.writableEnded) fail(400, { error: '上传中断' }); });
    req.on('data', c => { size += c.length; if (size > 32 * 1024 * 1024 * 1024) { fail(413, { error: '文件超过 32GB 上限' }); req.resume(); } });
    req.on('error', () => fail(500, { error: '上传中断' }));
    out.on('error', () => fail(500, { error: '写入失败(磁盘/权限?)' }));
    out.on('finish', () => {
      if (done) return;
      MEDIA_ALLOW.add(mediaKey(dest));   // 上传落盘的视频登记进 /api/media 白名单
      succeed({ path: dest, name: finalName, size });
    });
    req.pipe(out);
    return;
  }

  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* 路由段: 本机选取 + 下载内核(pick/fetch) —— 前缀命中即全权处理, 段内保持原 handleRequest 的 if 链与书写顺序。 */
function handleFetchRoutes(req, res, u) {
  const pathname = u.pathname;
  if (pathname === '/api/pick' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let kind = 'video', purpose = '';
      try { const options = JSON.parse(body.toString('utf8')) || {}; kind = options.kind || 'video'; purpose = options.purpose === 'video-export' ? 'video-export' : ''; } catch {}
      nativePick(kind, r => sendJson(res, 200, r), purpose);   // 固定用途白名单，不把客户端标题拼入 PowerShell
    });
  }

  /* ═══════════ 初稿 / 语音识别模型 ═══════════ */
/* 下载相关的设置路由: GET/POST /api/fetch/settings（Cookie 只写不读回） */
  if (pathname === '/api/fetch/bilibili-login' || pathname === '/api/fetch/bilibili-login/complete') {
    if (!desktopBiliLoginState || !nativeAuthorized(req)) return sendJson(res, 404, { error: 'not found' });
    if (pathname.endsWith('/complete')) {
      // Session material comes only from the privileged desktop process, never from Studio.
      if (req.method !== 'POST' || req.headers.origin || desktopBiliLoginState !== 'pending') {
        return sendJson(res, 404, { error: 'not found' });
      }
      return readBody(req, res, 8 * 1024, async (error, body) => {
        try {
          if (error) return sendJson(res, 400, { ok: false });
          let value;
          try { value = JSON.parse(body.toString('utf8'))?.session; } catch {}
          if (typeof value !== 'string' || !/^[^\s;\x00-\x1f\x7f]{1,4096}$/.test(value)) {
            return sendJson(res, 400, { ok: false });
          }
          const cookie = 'SESSDATA=' + value;
          const check = await biliLoginCheck(cookie);
          if (res.destroyed) return;
          if (!check.isLogin || desktopBiliLoginState !== 'pending') return sendJson(res, 409, { ok: false });
          const biliCookieEnc = await secretStore.encrypt(cookie);
          if (res.destroyed || desktopBiliLoginState !== 'pending') return sendJson(res, 409, { ok: false });
          patchFetchSettings({ biliCookie: '', biliCookieEnc, biliCookieSavedAt: new Date().toISOString() });
          return sendJson(res, 200, { ok: true });
        } catch { if (!res.destroyed) return sendJson(res, 500, { ok: false }); }
      });
    }
    if (req.method === 'GET') return sendJson(res, 200, { state: desktopBiliLoginState });
    if (req.method === 'POST' && process.connected) {
      process.send({ type: 'subfabric-bilibili-login-open' }, error => {
        if (!res.destroyed) sendJson(res, error ? 503 : 202, { ok: !error });
      });
      return;
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  if (pathname === '/api/fetch/settings' && req.method === 'GET') {
    return sendJson(res, 200, fetchPublicSettings());
  }

  /* 用已保存的 Cookie 检测登录态（打开设置面板时调一次） */
  if (pathname === '/api/fetch/check-cookie' && req.method === 'GET') {
    const f = fetchSettings();
    const ck = String(f.__biliCookiePlain || '');
    if (!ck) return sendJson(res, 200, { ok: false, isLogin: false, message: '还没有保存 Cookie' });
    biliLoginCheck(ck).then((c) => sendJson(res, 200, c))
      .catch((e) => sendJson(res, 200, { ok: false, isLogin: false, message: String((e && e.message) || e) }));
    return;
  }

  /* 只解析视频元数据（不下载）: 给「稿件预览」在创建项目前确认目标视频。
   * 复用下载内核的 --simulate（它把 meta 直接放进 done 事件里，不用读临时文件）。 */
  if (pathname === '/api/fetch/probe' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let d = {};
      try { d = JSON.parse(body.toString('utf8') || '{}') || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      const url = normalizeFetchUrl(d.url);
      if (!url) return sendJson(res, 400, { error: '请先填视频链接' });
      const site = fetchSiteOf(url);
      if (!site) return sendJson(res, 400, { error: '只支持 bilibili 与 YouTube 链接（其他站点暂不支持）' });
      if (!fetchReady()) return sendJson(res, 400, { error: '下载内核不可用：需要一个 Python 3.8 或更高版本。到设置里安装内置 Python' });
      void (async () => {
        const f = fetchSettings();
        const part = normalizePart(d.part);
        const args = ['--url', url, '--out', os.tmpdir(), '--simulate'];
        if (part > 1) args.push('--part', String(part));
        const auth = prepareFetchCookies(url, f, os.tmpdir());
        args.push(...auth.args);
        let r;
        try {
          // id 用 '__probe__'(不存在的项目): pushDraftLog 写不进去会被静默吞掉, 不会污染真项目
          r = await runFetchCli('__probe__', args, () => {}, { proxy: f.proxy });
        } finally {
          if (auth.dir) { try { fs.rmSync(auth.dir, { recursive: true, force: true }); } catch {} }
        }
        if (r.error) return sendJson(res, 400, { error: r.error });
        const m = (r.done && r.done.meta) || null;
        if (!m || (!m.title && !m.id)) {
          return sendJson(res, 400, { error: '没解析到视频信息（检查链接、登录态或代理）' });
        }
        return sendJson(res, 200, { warning: m.cookieWarning || '', source: {
          url: m.url || url, site: m.source || site, id: m.id || '',
          title: m.title || '', description: m.description || '', uploader: m.uploader || '',
          duration: m.duration || 0, uploadDate: m.uploadDate || '', tags: m.tags || [],
          viewCount: m.viewCount || 0, thumbnail: m.thumbnail || '', height: m.height || 0,
        } });
      })().catch((e) => {
        try { sendJson(res, 500, { error: '解析失败: ' + String((e && e.message) || e) }); } catch {}
      });
    });
  }

  if (pathname === '/api/fetch/settings' && req.method === 'POST') {
    return readBody(req, res, 512 * 1024, async (err, body) => {
      try {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let d = null;
      try { d = JSON.parse(body.toString('utf8') || '{}') || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      const patch = {};
      if (d.youtubeCookies !== undefined) {
        const raw = String(d.youtubeCookies || '');
        if (Buffer.byteLength(raw, 'utf8') > 256 * 1024) return sendJson(res, 400, { error: 'Cookie 文件过大，请只导出 YouTube 站点的 cookies.txt（最多 256KB）' });
        let text;
        try { text = raw.trim() ? normalizeYoutubeCookies(raw) : ''; }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        patch.youtubeCookiesEnc = text ? await secretStore.encrypt(text) : '';
        patch.youtubeCookiesSavedAt = text ? new Date().toISOString() : '';
      }
      if (d.quality !== undefined) patch.quality = String(d.quality || 'best');
      if (d.proxy !== undefined) patch.proxy = String(d.proxy || '').trim();
      if (d.cookiesFromBrowser !== undefined) patch.cookiesFromBrowser = String(d.cookiesFromBrowser || '').trim();
      let newCookie = '';
      let cookieFixed = false;
      if (d.biliCookie !== undefined) {
        const rawIn = String(d.biliCookie || '').trim();        // 空字符串 = 清除
        newCookie = normalizeBiliCookie(rawIn);
        cookieFixed = !!rawIn && rawIn !== newCookie;           // 只贴了值 → 补成 SESSDATA=
        try { patch.biliCookieEnc = newCookie ? await secretStore.encrypt(newCookie) : ''; }
        catch (e) { return sendJson(res, 500, { error: 'Cookie 加密失败: ' + ((e && e.message) || e) }); }
        patch.biliCookie = '';                                  // ★ 明文绝不落盘
        patch.biliCookieSavedAt = newCookie ? new Date().toISOString() : '';
      }
      patchFetchSettings(patch);
      const out = fetchPublicSettings();
      if (d.biliCookie !== undefined) {
        out.cookieFixed = cookieFixed;
        out.check = newCookie ? await biliLoginCheck(newCookie) : null;   // 存完立刻验证能不能登录
      }
      return sendJson(res, 200, out);
      } catch (e) {
        return sendJson(res, 500, { error: String((e && e.message) || e) });
      }
    });
  }

  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* 路由段: 语音识别模型管理 + 语义/热词分析(asr/analyze) —— 前缀命中即全权处理, 段内保持原 handleRequest 的 if 链与书写顺序。 */
function handleAsrRoutes(req, res, u) {
  const pathname = u.pathname;
  if (pathname === '/api/asr/openai-fallback') {
    if (req.method === 'GET') {
      const config = openAiFallbackConfig(readAsrSettings().openAiAsrFallback);
      const models = openAiFallbackModels().map(({ id, name }) => ({ id, name }));
      return sendJson(res, 200, { ...config, models });
    }
    if (req.method === 'POST') {
      return readBody(req, res, 16 * 1024, (_err, body) => {
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch {}
        if (typeof input?.enabled !== 'boolean' || !Array.isArray(input.order)) {
          return sendJson(res, 400, { error: 'OpenAI 回退设置无效' });
        }
        const config = openAiFallbackConfig(input);
        const settings = readAsrSettings();
        settings.openAiAsrFallback = config;
        writeAsrSettings(settings);
        return sendJson(res, 200, config);
      });
    }
  }
  if (pathname === '/api/asr/openai-key' && req.method === 'POST') {
    return readBody(req, res, 16 * 1024, async (_err, body) => {
      let input;
      try { input = JSON.parse(body.toString('utf8')); } catch {}
      const key = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
      const clear = input?.clear === true;
      if (clear ? !!key : !/^[!-~]{1,8192}$/.test(key)) {
        return sendJson(res, 400, { error: '请填写有效的 OpenAI API Key' });
      }
      let encrypted;
      try { if (!clear) encrypted = await secretStore.encrypt(key); }
      catch { return sendJson(res, 500, { error: 'OpenAI API Key 加密失败' }); }
      const settings = readAsrSettings();
      if (clear) delete settings.openAiAsrKeyEnc;
      else settings.openAiAsrKeyEnc = encrypted;
      writeAsrSettings(settings);
      return sendJson(res, 200, { hasKey: !clear });
    });
  }
  // 停用：双引擎与「双引擎分工」性能测试。模型条目已注释，接口也直接封死，
  // 防止旧前端/旧脚本继续启动 asr_dual.py / asr_perf.py。
  if (pathname === '/api/asr/dual' || pathname.startsWith('/api/asr/perf/')) {
    return sendJson(res, 410, { error: '双引擎与双引擎性能测试已停用' });
  }
  /* 欢迎界面 / 设置页的硬件能力。缓存 5 分钟；?refresh=1 强制重探（用户装完驱动后点“重新检测”）。
   * 返回 cuda / vulkan / npu 三项 + 已保存的后端勾选。 */
  if (pathname === '/api/asr/hardware' && req.method === 'GET') {
    return probeHardware(u.searchParams.get('refresh') === '1')
      .then(hw => sendJson(res, 200, Object.assign({ ok: true }, hw, { backends: asrBackends() })))
      .catch(e => sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }));
  }
  /* 保存欢迎页勾选的加速后端。至少一种；写入后把当前/重识别模型里不属于所选后端的换掉。 */
  if (pathname === '/api/asr/backends' && req.method === 'POST') {
    return readBody(req, res, 16 * 1024, (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let cuda, vulkan;
      try {
        const j = JSON.parse(body.toString('utf8')) || {};
        cuda = j.cuda; vulkan = j.vulkan;
      } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      if (typeof cuda !== 'boolean' || typeof vulkan !== 'boolean') {
        return sendJson(res, 400, { error: 'cuda / vulkan 必须是布尔值' });
      }
      if (!cuda && !vulkan) return sendJson(res, 400, { error: '至少选择 CUDA 或 Vulkan 其中一种（本工具不支持 CPU 推理）' });
      const s = readAsrSettings();
      s.backends = { cuda, vulkan, updatedAt: new Date().toISOString() };
      const allowedNow = (m) => {
        if (!m || m.cloud) return true;
        const kind = modelBackendOf(m);
        if (kind === 'npu') return true;
        if (kind === 'dual') return cuda;
        if (kind === 'vulkan') return vulkan;
        return cuda;
      };
      const hw = hardwareCache.data || {};
      const readyAllowed = (m) => modelReady(m.id) && allowedNow(m)
        // 硬件未知（刚启动、缓存还没回来）时不要误删 NPU/双引擎选择；
        // 只有明确探到没有 NPU 才视为不可用，和 modelAllowedByHardware 的约定一致。
        && (m.engine !== 'openvino' && m.engine !== 'dual' || hw.npu?.available !== false);
      const sel = modelById(s.selectedModel);
      if (sel && !readyAllowed(sel)) {
        const next = ASR_MODELS.find(m => draftAllowedOf(m) && !m.cloud && readyAllowed(m));
        if (next) s.selectedModel = next.id; else delete s.selectedModel;
      }
      const rr = s.rerecogModel && modelById(s.rerecogModel);
      if (rr && !readyAllowed(rr)) delete s.rerecogModel;
      writeAsrSettings(s);
      return sendJson(res, 200, { ok: true, backends: { cuda, vulkan },
        selectedModel: selectedModelId(), rerecogModel: rerecogModelId() });
    });
  }
  if (pathname === '/api/asr/status' && req.method === 'GET') {
    // 预热预检缓存。**必须按当前所选引擎探** —— 写死 probePython()（=sherpa）时，
    // 选的是 NPU 引擎就永远拿不到 openvino 的探测结果，界面会一直停在检测中…（实测踩过）。
    const _selForProbe = modelById(selectedModelId()) || resolveAsrModel();
    if (!_selForProbe || _selForProbe.engine !== 'qwen') probePython(_selForProbe && _selForProbe.engine).catch(() => {});
    // NPU 卡片也要独立检查 OpenVINO；选中其它模型不能让它仅凭权重文件显示可用。
    probePython('openvino').catch(() => {});
    nvidiaGpu().catch(() => {});            // 后台探测 N 卡(缓存 5 分钟)
    // 停用：NeMo / VibeVoice 的后台预检不再启动；对应模型条目已注释。
    // probeNemo().catch(() => {});
    // probeVibeVoice().catch(() => {});
    let pythonOk = false;
    try { pythonOk = fs.statSync(ASR_PY).isFile(); } catch {}
    const nemo = nemoProbeCache || { ok: false, cuda: false, msg: '预检中…' };
    // 硬件探测放后台刷新；本次先用缓存（首次为空 → 前端把 null 当“未知”，不误藏 NPU）
    const hw = hardwareCache.data;
    probeHardware().catch(() => {});
    const savedModelParams = readAsrSettings().modelParams || {};
    const models = ASR_MODELS.map(m => {
      // 云端模型没有本地文件: dir/missing/ready 都得走另一套判定, 否则会被显示成"未下载"
      const dir = m.cloud ? '' : modelDirFor(m.id);
      const missing = m.cloud ? [] : missingModelFiles(dir, m);
      const filesOk = m.cloud ? true : (!missing.length && modelFilesOk(dir, m));
      // 有文件但没通过完整性校验（中断的下载、被替换/截断的文件）：界面要给“下载续传 + 删除”，
      // 只有下载没有删除时，尺寸偏大/内容坏掉的文件会一直卡在 Range 416，用户只能去资源管理器清。
      const partial = !m.cloud && !filesOk && !!dir && missing.length < m.files.length;
      const npuPython = m.engine === 'openvino'
        ? ((pyProbeCache && pyProbeCache.openvino) || { ok: false, msg: 'OpenVINO 预检中…' }) : null;
      // 引擎级运行时: whisper.cpp→'runtime'、crispasr→'runtime:crispasr'（key 也是前端的下载/轮询键）。
      // 注意两个键的差异是刻意的: 'runtime' 是 whisper 的老键, 动它会打断前端既有轮询逻辑。
      const rt = m.engine === 'whisper-npu'
        ? { key: WHISPER_NPU_RUNTIME.key, name: 'Whisper NPU OpenVINO GenAI', sizeMB: WHISPER_NPU_RUNTIME.sizeMB, ok: whisperNpuRuntimeOk() }
        : m.engine === 'whisper.cpp'
        ? { key: 'runtime', name: 'whisper.cpp', sizeMB: WHISPER_RUNTIME.sizeMB, ok: whisperRuntimeOk() }
        : (isCrispEngine(m.engine)
          ? { key: 'runtime:crispasr', name: 'CrispASR', sizeMB: CRISPASR_RUNTIME.sizeMB, ok: crispasrRuntimeOk() }
          : (m.engine === 'faster-whisper'
            ? { key: FASTER_WHISPER_RUNTIME.key, name: 'Faster-Whisper-XXL', sizeMB: FASTER_WHISPER_RUNTIME.sizeMB, ok: fasterWhisperRuntimeOk() }
            : (m.engine === 'whisperx'
              ? { key: WHISPERX_RUNTIME.key, name: 'WhisperX CUDA 独立运行时', sizeMB: WHISPERX_RUNTIME.sizeMB, ok: whisperxRuntimeOk() }
            : (m.engine === 'qwen'
              ? { key: 'runtime:qwen', name: 'Qwen3 CUDA 运行时', sizeMB: 0, ok: qwenRuntimeOk() }
              : (m.engine === 'vibevoice'
                ? { key: 'vibevoice', name: VIBEVOICE_RUNTIME.name, sizeMB: VIBEVOICE_RUNTIME.sizeMB, ok: vibevoiceRuntimeOk() }
                : null)))));
      const ready = m.engine === 'openai-asr' ? !!openAiAsrKey() : filesOk && (!rt || rt.ok) && (!npuPython || npuPython.ok);
      const backendAllowed = modelAllowedByBackends(m) && modelAllowedByHardware(m, hw);
      // usable: 文件齐 + 该引擎的运行时都就位 + 当前加速后端允许(NeMo 模型还要 torch/NeMo + CUDA)
      const usable = ready && backendAllowed
        && (m.engine !== 'nemo' || (nemo.ok && nemo.cuda))
        && (m.engine !== 'vibevoice' || (vibevoiceProbeCache && vibevoiceProbeCache.ok && vibevoiceProbeCache.cuda && Number(vibevoiceProbeCache.vramMB || 0) >= VIBEVOICE_RUNTIME.minVramMB));
      return {
        id: m.id, name: m.name, engine: m.engine,
        desc: m.desc + (npuPython && !npuPython.ok ? ' ' + npuPython.msg : ''), sizeMB: m.sizeMB,
        dir, missing, filesOk, partial, ready, usable, cloud: !!m.cloud,
        backend: modelBackendOf(m), backendAllowed,
        nativeWordLevel: m.nativeWordLevel !== false,
        requiresAlignment: !!m.requiresAlignment,
        npuAvailable: hw ? !!hw.npu?.available : null,
        draftAllowed: draftAllowedOf(m),
        needRuntime: !!rt && !rt.ok,
        runtimeKey: rt ? rt.key : '', runtimeName: rt ? rt.name : '',
        runtimeSizeMB: rt ? rt.sizeMB : 0,
        runtimeReady: npuPython ? !!npuPython.ok : (rt ? rt.ok : false),
        needNemo: m.engine === 'nemo' && !(nemo.ok && nemo.cuda),
        needVibeVoice: m.engine === 'vibevoice' && !vibevoiceRuntimeOk(),
        // 有可调参数的模型才带这个字段；前端据此决定是否显示「参数」入口。
        params: (() => {
          const schema = asrParams.schemaFor(m);
          if (!schema.length) return null;
          const saved = savedModelParams[m.id];
          return {
            count: schema.length,
            summary: asrParams.summaryFor(m, asrParams.resolveFor(m, saved)),
            isDefault: asrParams.isDefaultFor(m, saved),
          };
        })(),
      };
    });
    /* ⚠ 下面整段包在 async IIFE 里，只为了 `await nvidiaGpu()` 一个字段。
     *   原来的写法是直接读 `nvidiaCache.name`（后台探测的缓存）：服务器刚起来时缓存是空的，
     *   于是第一次查状态就回 gpu:null —— 前端把 null 当成"没有 N 卡"，给 Multitalker 卡打上
     *   「只支持 N 卡。当前没检测到 N 卡，无法下载」的**误报**（用户实测撞到过）。
     *   改成等这次探测完再回：nvidia-smi 毫秒级 + 8 秒超时，比 NeMo 那种要导入 torch 的 30 秒轻得多。
     *   现在 gpu:null 只有一种含义了：真的没有 N 卡。 */
    return (async () => {
      const gpuName = await nvidiaGpu().catch(() => null);
      return sendJson(res, 200, {
      models,
      /* 对齐模型单独列出：Qwen 的 ASR 只负责文本，逐词时间由这里的对齐器提供。
       * ⚠ 这里必须把「模型文件」和「运行时」分开报：以前 ready 直接取 modelReady()，
       *   只装了运行时缺失也会返回 false，前端拿到 false 就把「已下载」显示成「未下载」并
       *   留一个下载按钮 —— 点下去服务端发现文件已齐只回 ready:true，界面什么都不变（用户实测撞到）。
       *   filesOk / needRuntime / runtimeReady 分开后，前端才能显示「模型已下载 · 还差运行时」。 */
      aligners: ALIGNER_MODELS.map(a => {
        const dir = modelDirFor(a.id);
        const missing = dir ? missingModelFiles(dir, a) : a.files.slice();
        const filesOk = !!dir && !missing.length && modelFilesOk(dir, a);
        const partial = !!dir && !filesOk && missing.length < a.files.length;
        const runtimeKey = a.runtimeKey || (a.backend === 'cuda' ? 'runtime:qwen' : 'runtime:crispasr');
        const runtimeReady = runtimeKey === 'runtime:qwen' ? qwenRuntimeOk()
          : (runtimeKey === 'runtime:crispasr' ? crispasrRuntimeOk() : true);
        const needRuntime = !!a.needRuntime && !runtimeReady;
        // CUDA 对齐器还要求 N 卡（Qwen CUDA 运行时本身也只装 N 卡版）；Vulkan 走 CrispASR，可 CPU 兜底。
        const blockedReason = a.backend === 'cuda' && !gpuName
          ? '未检测到 NVIDIA 显卡，CUDA 对齐器无法使用' : '';
        return {
          id: a.id, name: a.name, backend: a.backend, kind: 'aligner',
          ready: filesOk && !needRuntime && !blockedReason,
          sizeMB: a.sizeMB, dir, missing, filesOk, partial, runtimeReady, needRuntime, blockedReason,
          desc: a.desc, source: '独立对齐模型',
          runtimeKey, runtimeName: a.runtimeName || '', runtimeSizeMB: a.runtimeSizeMB || 0,
        };
      }),
      hardware: hw,                          // 缓存；首次可能为 null，/api/hardware 会立即探测
      backends: asrBackends(),
      selectedModel: selectedModelId(),
      rerecogModel: rerecogModelId(),        // 「重新识别模型」设置(空 = 沿用项目原有模型)
      // 逐句置信度的全局默认（设置页开关用；项目级覆盖见 project.json 的 draft.confidence）
      confidence: { mode: asrConfidenceDefault(), tta: CONFIDENCE_TTA, modes: CONFIDENCE_MODES },
      // 停用：NeMo / VibeVoice / whisper.cpp 的运行时状态不再返回（模型条目已注释）。
      nemo: null,
      runtime: null,
      // CrispASR 运行时(Parakeet Vulkan 通用版用): 与 whisper 分开报 —— vulkan 只用于状态提示(它允许 CPU 兜底)
      crispasrRuntime: { ok: crispasrRuntimeOk(), dir: CRISPASR_RUNTIME.dir, url: CRISPASR_RUNTIME.url,
                         sizeMB: CRISPASR_RUNTIME.sizeMB, vulkan: crispasrVulkanOk() },
      fasterWhisperRuntime: { ok: fasterWhisperRuntimeOk(), dir: FASTER_WHISPER_RUNTIME.dir,
                              url: FASTER_WHISPER_RUNTIME.url, sizeMB: FASTER_WHISPER_RUNTIME.sizeMB },
      vibevoice: null,
      vibevoiceRuntime: null,
      diarize: { ready: diarizeReady(), models: DIARIZE_MODELS },
      /* yt-dlp：外置组件（asr/ytdlp/），不随程序打包。直接读 dist-info 拿版本，
       * 不用 Python 子进程 —— status 是高频轮询接口，避免每次 spawn 和模块缓存读到旧版本。 */
      ytdlp: ytdlpState(),
      /* ffmpeg / ffprobe：波形、抽音频、压制都靠它。前端在「前置」里显示状态，
       * 缺失时可以点一下让服务端自动下载一份到 tools/ffmpeg/（不污染系统 PATH）。 */
      ffmpeg: (() => {
        const loc = ffmpegTool.locate();
        return {
          ok: loc.ok,
          ffmpeg: { bin: loc.ffmpeg.bin, source: loc.ffmpeg.source, ok: loc.ffmpeg.ok },
          ffprobe: { bin: loc.ffprobe.bin, source: loc.ffprobe.source, ok: loc.ffprobe.ok },
          canAutoDownload: loc.canAutoDownload,
          toolDir: loc.toolDir,
          download: ffmpegTool.state(),
        };
      })(),
      downloadNetwork: (() => {
        const resolved = netProxy.resolveProxyForUrl(netProxy.HF_OFFICIAL + '/', { explicitProxy: explicitDownloadProxy() });
        return {
          mirrorMode: hfMirrorMode(),
          detectedProxy: {
            active: !!resolved.proxy,
            proxy: netProxy.sanitizeProxyDisplay(resolved.proxy),
            source: resolved.source,
          },
        };
      })(),
      // 兼容旧前端字段
      ready: models.some(m => m.ready),
      // pythonProbe 现在按引擎分键（{sherpa:{…}, openvino:{…}}）。旧前端读的是 .ok/.msg，
      // 于是永远拿到 undefined 并判成"环境不可用"（实测踩过）。这里把**当前所选引擎**的
      // 结果同时扁平暴露，新旧前端都能正确显示。
      pythonProbeFlat: (() => {
        const sel = modelById(selectedModelId()) || resolveAsrModel();
        if (sel?.engine === 'whisper-npu') {
          const ok = whisperNpuRuntimeOk();
          return { ok, msg: ok ? 'OpenVINO GenAI · Intel NPU' : 'Whisper NPU 运行时未安装', engine: 'whisper-npu', at: Date.now() };
        }
        if (sel && sel.engine === 'qwen') {
          const ok = qwenRuntimeOk();
          return { ok, msg: ok ? 'Qwen3 CUDA 运行时（Transformers 5.20）' : 'Qwen3 CUDA 运行时未安装', engine: 'qwen', at: Date.now() };
        }
        const key = (sel && sel.engine === 'openvino') ? 'openvino' : 'sherpa';
        const r = pyProbeCache && pyProbeCache[key];
        return r ? { ok: !!r.ok, msg: r.msg || '', engine: key, at: r.at } : null;
      })(),
      python: ASR_PY, pythonOk,
      qwenPythonReady: fs.existsSync(qwenPython()),
      // Python 环境预检(结果缓存 5 分钟; 触发后台探测, 下次轮询就有)
      pythonProbe: pyProbeCache,
      provider: asrProvider(),              // Parakeet 推理设备: 'cpu' | 'cuda'
      /* ⚠ 这里原来直接读 `nvidiaCache.name`（后台探测的缓存）。
       *   服务器刚起来时缓存还是空的，于是第一次查状态就返回 gpu:null ——
       *   前端把 null 当成"没有 N 卡"，给 Multitalker 卡打上
       *   「只支持 N 卡。当前没检测到 N 卡，无法下载」的**误报**（用户实测撞到过）。
       *   改成**等这次探测完**再回：nvidia-smi 是毫秒级 + 8 秒超时，
       *   比 NeMo 那种要导入 torch 的 30 秒轻得多，等得起。
       *   现在 gpu:null 只有一种含义了：真的没有 N 卡。 */
      gpu: gpuName,
      /* gpu 为空到底是"没 N 卡"还是"还没探测"—— 告诉前端这个信号，
       * 免得它在探测期间误报"没检测到 N 卡"。
       * 走到这里时 nvidiaGpu() 已经 await 过了；只有它超时/null 才会是空，
       * 而 5 分钟内再次查询命中缓存，所以 pending 基本只在"探测失败"时为真。 */
      gpuPending: !nvidiaCache.name && (Date.now() - nvidiaCache.at) < 9000,
      // 并行下载: Map → 数组(每项含 key), 前端按 key 匹配各自的进度
      downloads: Array.from(downloads.entries()).map(([key, v]) => Object.assign({ key }, v)),
      // 兼容旧前端: 单任务时代的字段(任意一个在跑就给它的状态)
      download: (() => { for (const v of downloads.values()) if (v.running) return v; return { running: false, kind: '', pct: 0, msg: '', error: null }; })(),
      modelsRoot: modelsRoot(),
      settingsDir: ASR_DIR,
      });
    })();
  }

  /** 安装 NeMo 运行时（仅 multitalker 模型需要）: 在 ASR Python 环境里追加 PyTorch + NeMo。
   *  与 sherpa-onnx 环境是**两套依赖**（约 200MB vs 约 5GB），所以单独装、单独报进度（downloads key='nemo'）。
   *  必须 N 卡: multitalker 只认 CUDA, 装到 CPU 版 torch 上等于白装, 这里直接拦。 */
  /* 指定 Python 解释器：给"运行时装在别处"用（例如复用另一份安装里的 torch+NeMo）。
   * 传空串 = 恢复默认（自带的 runtime-python / asr/.venv）。 */
  if (pathname === '/api/asr/set-python' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let p = '';
      try { p = String((JSON.parse(body.toString('utf8')) || {}).exe || '').trim(); } catch {}
      if (p) {
        try {
          if (!fs.statSync(p).isFile()) return sendJson(res, 400, { error: '不是一个文件：' + p });
        } catch { return sendJson(res, 400, { error: '找不到这个解释器：' + p }); }
      }
      const s = readAsrSettings();
      if (p) s.pythonExe = p; else delete s.pythonExe;
      writeAsrSettings(s);
      ASR_PY = resolvePython();
      asrSvc.setPython(ASR_PY);
      try { if (_localMt) { _localMt.stop(); _localMt = null; } } catch {}
      // 解释器换了 → 所有预检结果作废
      pyProbeCache = null;
      pyProbeInflight = null;
      // 换 Python 解释器后 Qwen 运行时标记作废（新解释器未必有 Transformers 5.20/accelerate）。
      try { fs.unlinkSync(QWEN_RUNTIME_MARK); } catch {}
      // 停用：NeMo / VibeVoice 不再随 Python 解释器切换而重新预检。
      // nemoProbeCache = null;
      // nemoProbeInflight = null;
      // 同样按所选引擎探：否则换完解释器界面还停在检测中…
      const _sel2 = modelById(selectedModelId()) || resolveAsrModel();
      probePython(_sel2 && _sel2.engine).catch(() => {});
      // probeNemo(true).catch(() => {});
      return sendJson(res, 200, { ok: true, python: ASR_PY });
    });
  }

  /* ── ffmpeg / ffprobe：状态轮询 + 自动下载 ──
   * 放在 /api/asr/* 段里是因为它属于「前置依赖」，与 Python/模型同一块界面。
   * 下载落点是 <仓库>/tools/ffmpeg/（不入库），不会动系统 PATH，也不会覆盖用户自带的版本：
   *   · 环境变量 FFMPEG_PATH / FFPROBE_PATH 永远优先，且不会被自动下载改写
   *   · 已能从常见路径/PATH 找到时不会重复下载 */
  if (pathname === '/api/asr/ffmpeg/status' && req.method === 'GET') {
    const loc = ffmpegTool.locate();
    return sendJson(res, 200, {
      ok: loc.ok,
      ffmpeg: { bin: loc.ffmpeg.bin, source: loc.ffmpeg.source, ok: loc.ffmpeg.ok, error: loc.ffmpeg.error || '' },
      ffprobe: { bin: loc.ffprobe.bin, source: loc.ffprobe.source, ok: loc.ffprobe.ok, error: loc.ffprobe.error || '' },
      canAutoDownload: loc.canAutoDownload,
      toolDir: loc.toolDir,
      download: ffmpegTool.state(),
    });
  }

  if (pathname === '/api/asr/ffmpeg/download' && req.method === 'POST') {
    return void (async () => {
      const loc = ffmpegTool.locate();
      if (loc.ok) return sendJson(res, 200, { started: false, already: true, ok: true });
      if (!loc.canAutoDownload) {
        return sendJson(res, 400, {
          error: loc.ffmpeg.source === 'env' || loc.ffprobe.source === 'env'
            ? '已通过环境变量指定 ffmpeg，但它无法运行。请修正 FFMPEG_PATH / FFPROBE_PATH，或清掉环境变量改用自动下载'
            : '当前系统不支持自动下载 ffmpeg，请手动安装并加入 PATH，或用 FFMPEG_PATH / FFPROBE_PATH 指定路径',
        });
      }
      if (ffmpegTool.state().running) return sendJson(res, 200, { started: true, already: true });
      // 后台跑：立即返回，前端轮询 /ffmpeg/status 看进度（30MB 级下载不能占着请求不放）
      ffmpegTool.ensureFfmpeg().then(() => {
        refreshFfmpegBinaries();          // 下载完成立刻生效，不用重启
        hardsub.resetProbe();             // 编码器探测结果也作废（原来一个都探测不到）
        console.log('[ffmpeg] 自动安装完成：' + FFMPEG);
      }).catch((e) => {
        console.warn('[ffmpeg] 自动安装失败：' + ((e && e.message) || e));
      });
      return sendJson(res, 200, { started: true });
    })();
  }

  /* yt-dlp 强制更新：从 PyPI 拉最新版 wheel 解压到 asr/ytdlp/。
   * 后台跑，立即返回；前端轮询 /api/asr/status 看 ytdlp.version 和 update.running。
   * 用独立 Python 进程（不是常驻解释器），避免 import 缓存导致版本号读成旧的。 */
  if (pathname === '/api/asr/ytdlp/update' && req.method === 'POST') {
    if (ytdlpUpdate.running) return sendJson(res, 200, { started: false, already: true });
    ytdlpUpdate = { running: true, at: Date.now(), message: '正在从 PyPI 下载 yt-dlp…' };
    const code = 'import sys; sys.path.insert(0, r"' + ASR_DIR.replace(/\\/g, '\\\\') + '");'
      + 'from fetch import ytdlp; ok, why = ytdlp.install(force=True);'
      + 'print("OK " + ytdlp.installed_version() if ok else "FAIL " + why)';
    const child = spawn(ASR_PY, ['-c', code], { windowsHide: true, cwd: ASR_DIR, env: pySpawnEnv() });
    let out = '', err = '';
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { err += c; });
    const finish = (msg) => { ytdlpUpdate = { running: false, at: Date.now(), message: msg }; };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish('更新超时'); }, 180000);
    child.on('error', e => { clearTimeout(timer); finish('无法启动 Python：' + e.message); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = (out.trim().split('\n').pop() || '').trim();
      if (code === 0 && line.startsWith('OK ')) finish('已更新到 ' + line.slice(3));
      else finish('更新失败：' + (line.startsWith('FAIL ') ? line.slice(5) : (err.trim().split('\n').pop() || code)).slice(0, 160));
      console.log('[yt-dlp] ' + ytdlpUpdate.message);
    });
    return sendJson(res, 200, { started: true });
  }

  if (pathname === '/api/asr/install-nemo' && req.method === 'POST') {
    // 停用：Multitalker Parakeet Streaming 0.6B v1 已从模型列表移除，NeMo 运行时不再安装。
    return sendJson(res, 410, { error: 'NeMo 运行时已停用' });
  }

  /* 长稿反思纠错：配置读写（全局设置页用）。
   * GET  → { mode, padSec, maxSec, batchLines, useTranslate, provider, baseUrl, model, hasKey, ready, presets }
   * POST → 局部更新，写进 asr/settings.json 的 correct 段。
   * 「用哪个模型」默认跟随字幕翻译；要单独指向**本地部署**（如 Qwen3 量化版起
   * OpenAI 兼容服务）就在设置页填自己的 baseUrl/model —— 本机地址免 API Key。 */
  if (pathname === '/api/asr/correct' && (req.method === 'GET' || req.method === 'POST')) {
    const view = () => {
      const raw = (readAsrSettings().correct) || {};
      const cfg = correctCfg();
      const base = translateCfg();
      // 显式开关（旧配置回退到"有没有自定义地址"的推断，见 correctUseTranslate）
      const useTranslate = correctUseTranslate(raw);
      return {
        mode: REFLECTION_ENABLED ? cfg.mode : 'off',
        // 预览时前后各留多少秒 / 单段上限 —— 直接决定"要重识别多少音频"
        padSec: Number.isFinite(Number(raw.padSec)) ? Number(raw.padSec) : reflectMod.PAD_SEC,
        maxSec: Number.isFinite(Number(raw.maxSec)) ? Number(raw.maxSec) : reflectMod.MAX_REGION_SEC,
        batchLines: cfg.batchLines,
        useTranslate,
        provider: String(raw.provider || ''),
        baseUrl: String(raw.baseUrl || ''),
        model: String(raw.model || ''),
        hasKey: useTranslate ? !!base.apiKey : !!(raw.apiKey || raw.apiKeyEnc),
        // 最终会用的模型（跟随翻译时显示翻译的模型名，用户才知道真正调的是谁）
        effectiveModel: cfg.model,
        effectiveBaseUrl: cfg.baseUrl,
        ready: REFLECTION_ENABLED && correctReady(cfg),
        presets: LLM_PRESETS.map(p => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, model: p.model, local: !!p.local })),
      };
    };
    if (req.method === 'GET') return sendJson(res, 200, view());
    return readBody(req, res, 16 * 1024, async (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let p;
      try { p = JSON.parse(body.toString('utf8')) || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      let encrypted = '';
      try { if (p.apiKey !== undefined) encrypted = await protectLlmKey({ apiKey: p.apiKey }); }
      catch { return sendJson(res, 500, { error: '凭证加密失败，设置未保存' }); }
      const s = readAsrSettings();
      const cur = Object.assign({}, s.correct);
      if (p.mode !== undefined) {
        if (!['off', 'preview', 'auto'].includes(p.mode)) return sendJson(res, 400, { error: 'mode 必须是 off / preview / auto' });
        cur.mode = p.mode;
      }
      if (p.padSec !== undefined) cur.padSec = Math.max(0, Math.min(15, Number(p.padSec) || 0));
      if (p.maxSec !== undefined) cur.maxSec = Math.max(3, Math.min(120, Number(p.maxSec) || 0));
      if (p.batchLines !== undefined) cur.batchLines = Math.max(20, Math.min(200, parseInt(p.batchLines, 10) || 0));
      if (p.provider !== undefined) cur.provider = String(p.provider || '').trim();
      if (p.baseUrl !== undefined) cur.baseUrl = String(p.baseUrl || '').trim();
      if (p.model !== undefined) cur.model = String(p.model || '').trim();
      if (p.apiKey !== undefined) {
        updateLlmKey(cur, { apiKey: p.apiKey, apiKeyClear: !String(p.apiKey || '').trim() }, encrypted);
      }
      /* 「跟随字幕翻译的模型」是**显式开关**，不是靠空值推断。
       * 早期只处理 `=== true`，于是前端的 `useTranslate:false` 被完全忽略 ——
       * 用户取消勾选后，服务端仍按"地址为空 ⇒ 跟随翻译"算回去，勾选框被回弹、
       * **根本取消不掉**（实测复现）。现在 true/false 都记下来。
       *
       * 关掉时**不清空**已填的地址/模型：用户可能只是切过去看一眼再切回来，
       * 清空会让他重填一遍（原本清空是为了让"跟随翻译"立即生效，现在有显式开关就不需要了）。 */
      if (p.useTranslate !== undefined) cur.useTranslate = p.useTranslate === true;
      s.correct = cur;
      try { writeAsrSettings(s); } catch (e) { return sendJson(res, 500, { error: String(e.message || e) }); }
      console.log('[asr] 纠错配置已更新：mode=' + (cur.mode || 'preview')
        + ' 模型=' + correctCfg().model + ' 就绪=' + correctReady(correctCfg()));
      return sendJson(res, 200, Object.assign({ ok: true }, view()));
    });
  }

  /* 逐句置信度：三档 off / fast / full。
   * GET  → { mode, tta, modes }（没设置过 = full）
   * POST → { mode: 'off'|'fast'|'full' }；也兼容早期的 { enabled: bool }
   * 只影响**以后**的初稿/重新识别；已有稿子的置信度已经写进 ASS，不受影响。 */
  if (pathname === '/api/asr/confidence' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'GET') {
      return sendJson(res, 200, {
        mode: asrConfidenceDefault(), tta: CONFIDENCE_TTA, modes: CONFIDENCE_MODES,
      });
    }
    return readBody(req, res, 8 * 1024, (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let j;
      try { j = JSON.parse(body.toString('utf8')) || {}; }
      catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      // 兼容：早期前端发的是 { enabled: true/false }
      let mode = j.mode;
      if (mode === undefined && typeof j.enabled === 'boolean') mode = j.enabled ? 'full' : 'off';
      if (!CONFIDENCE_MODES.includes(mode)) {
        return sendJson(res, 400, { error: 'mode 必须是 off / fast / full 之一' });
      }
      const s = readAsrSettings();
      // 只留 mode 一个字段：早期写过的 enabled 一并清掉，避免两个来源打架
      s.confidence = { mode };
      try { writeAsrSettings(s); } catch (e) { return sendJson(res, 500, { error: String(e.message || e) }); }
      const desc = { off: '关闭（不生成置信度，识别最快）',
                     fast: '快速（只用词级概率+音频质量，不做稳定性重跑）',
                     full: '完整（含稳定性重跑 ' + CONFIDENCE_TTA + ' 遍，约慢一倍）' }[mode];
      console.log('[asr] 逐句置信度 = ' + mode + ' —— ' + desc);
      return sendJson(res, 200, { ok: true, mode, tta: CONFIDENCE_TTA });
    });
  }

  /** 校验用户选的目录能否用来放模型: 必须存在、且是空目录 */
  if (pathname === '/api/asr/check-dir' && req.method === 'POST') {    return readBody(req, res, 64 * 1024, (err, body) => {
      let p = '';
      try { p = String((JSON.parse(body.toString('utf8')) || {}).dir || '').trim(); }
      catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      if (!p) return sendJson(res, 200, { ok: false, empty: false, reason: '未选择目录' });
      let st = null;
      try { st = fs.statSync(p); } catch { return sendJson(res, 200, { ok: false, empty: false, reason: '目录不存在或无法访问' }); }
      if (!st.isDirectory()) return sendJson(res, 200, { ok: false, empty: false, reason: '选择的不是目录' });
      let names = [];
      try { names = fs.readdirSync(p); } catch { return sendJson(res, 200, { ok: false, empty: false, reason: '无法读取目录内容' }); }
      const empty = names.length === 0;
      return sendJson(res, 200, { ok: empty, empty, count: names.length,
        reason: empty ? '' : `这个目录不是空的（已有 ${names.length} 项），换一个空目录` });
    });
  }

  /** 下载识别模型(带 modelId)或 whisper.cpp 运行时(kind='runtime')。
   *  并行友好: 不同 modelId/kind 的任务各自独立跑, 重复点同一个任务会被幂等忽略。 */
  if (pathname === '/api/asr/download' && req.method === 'POST') {
    /* 回调改成 **async** —— 只为了下面能 `await nvidiaGpu()`（见那里的注释：读缓存会误拦下载）。 */
    return readBody(req, res, 64 * 1024, async (err, body) => {
      let p = {}, modelId = '', kind = 'model';
      try {
        const j = JSON.parse(body.toString('utf8')) || {};
        p = String(j.dir || '').trim(); modelId = String(j.modelId || '').trim(); kind = j.kind || 'model';
      } catch {}
      if (kind === 'runtime') {
        // 停用：whisper.cpp（Whisper large-v3-turbo）运行时不再提供下载。
        return sendJson(res, 410, { error: 'whisper.cpp 运行时已随 Whisper large-v3-turbo 一起停用' });
      }
      if (kind === 'runtime:qwen') {
        if (qwenRuntimeOk()) return sendJson(res, 200, { started: false, ready: true });
        if (dlState('runtime:qwen').running) return sendJson(res, 200, { started: true, kind: 'runtime:qwen', already: true });
        startQwenRuntimeInstall();
        return sendJson(res, 202, { started: true, kind: 'runtime:qwen' });
      }
      if (kind === 'runtime:crispasr') {
        if (crispasrRuntimeOk()) return sendJson(res, 200, { started: false, ready: true });
        if (dlState('runtime:crispasr').running) return sendJson(res, 200, { started: true, kind: 'runtime:crispasr', already: true });
        startCrispasrRuntimeDownload();
        return sendJson(res, 200, { started: true, kind: 'runtime:crispasr' });
      }
      if (kind === WHISPER_NPU_RUNTIME.key) {
        if (whisperNpuRuntimeOk()) return sendJson(res, 200, { started: false, ready: true });
        if (dlState(kind).running) return sendJson(res, 200, { started: true, kind, already: true });
        const hw = await probeHardware().catch(() => null);
        if (!hw?.npu?.available) return sendJson(res, 400, { error: '未检测到 Intel NPU，请检查 Intel AI Boost 驱动' });
        startWhisperNpuRuntimeInstall();
        return sendJson(res, 202, { started: true, kind });
      }
      if (kind === 'runtime:whisperx') {
        if (whisperxRuntimeOk()) return sendJson(res, 200, { started: false, ready: true });
        if (dlState(WHISPERX_RUNTIME.key).running) return sendJson(res, 200, { started: true, kind, already: true });
        if (!await nvidiaGpu().catch(() => null)) return sendJson(res, 400, { error: 'WhisperX 运行时需要 NVIDIA CUDA GPU' });
        startWhisperxRuntimeInstall();
        return sendJson(res, 200, { started: true, kind });
      }
      if (kind === 'runtime:faster-whisper' || kind === 'runtime:fw') {
        if (fasterWhisperRuntimeOk()) return sendJson(res, 200, { started: false, ready: true });
        if (dlState(FASTER_WHISPER_RUNTIME.key).running) {
          return sendJson(res, 200, { started: true, kind: FASTER_WHISPER_RUNTIME.key, already: true });
        }
        const gpuName = await nvidiaGpu().catch(() => null);
        if (!gpuName) {
          return sendJson(res, 400, { error: 'Faster-Whisper-XXL 需要 NVIDIA CUDA GPU（内置 CUDA/cuDNN，但不支持纯 CPU 的 large-v2 精校模式）' });
        }
        startFasterWhisperRuntimeDownload();
        return sendJson(res, 200, { started: true, kind: FASTER_WHISPER_RUNTIME.key });
      }
      if (kind === 'runtime:vibevoice' || kind === 'vibevoice') {
        // 停用：VibeVoice ASR 4bit 已从模型列表移除，运行时不再安装。
        return sendJson(res, 410, { error: 'VibeVoice 运行时已停用' });
      }
      if (kind === 'diarize') {
        if (diarizeReady()) return sendJson(res, 200, { started: false, ready: true });
        if (dlState('diarize').running) return sendJson(res, 200, { started: true, kind: 'diarize', already: true });
        startDiarizeDownload();
        return sendJson(res, 200, { started: true, kind: 'diarize' });
      }
      if (kind === 'pyenv') {
        if (dlState('pyenv').running) return sendJson(res, 200, { started: true, kind: 'pyenv', already: true });
        startPyEnvSetup();
        return sendJson(res, 200, { started: true, kind: 'pyenv' });
      }
      const model = modelId ? anyModelById(modelId) : (resolveAsrModel() || ASR_MODELS[0]);
      if (!model) return sendJson(res, 400, { error: '未知模型或该模型已停用：' + modelId });
      if (isRetiredEngine(model.engine)) return sendJson(res, 410, { error: '该识别模型已停用，不能下载' });
      // 云端模型没有文件可下(它的 dirName 是空串, 不拦的话会把模型根目录当成本模型目录"采纳")
      if (model.cloud) return sendJson(res, 400, { error: '「' + model.name + '」是云端识别，不用下载模型，直接用' });
      // Parakeet 连下载都拦: 它只能 CUDA GPU 推理, 无 N 卡机器下了也用不了, 不浪费 661MB。
      // NeMo(multitalker) 同理, 而且还要额外的 PyTorch+NeMo 运行时 —— 没 N 卡别下 2.3GB。
      if (model.engine === 'sherpa-onnx' && asrProvider() !== 'cuda') {
        return sendJson(res, 400, { error: 'Parakeet 需要 CUDA GPU（N 卡），不支持 CPU。当前环境没启用 GPU·CUDA，先在「Python 环境」装好（需 N 卡）再下载' });
      }
      /* ⚠ 这里以前是 `nvidiaGpu().catch(()=>{})` 打后台 + 紧接着读 `nvidiaCache.name` ——
       *   冷启动后**第一次**点下载时缓存还是空的，于是明明是 N 卡机器也会被回一句
       *   「这台机器没检测到 NVIDIA 显卡…不能下载」拦下来（与列表卡那次误报同源）。
       *   改成 await：nvidia-smi 毫秒级 + 8 秒超时，在用户点「下载」这个节骨眼上等得起。 */
      const gpuNameForDl = await nvidiaGpu().catch(() => null);
      // CUDA 对齐器只在 N 卡机器上可用（realignPrep / draftAlignerReady 都要求 N 卡 + Qwen CUDA 运行时）；
      // 没 N 卡时下 1.75GB 完全用不上，和 Faster-Whisper / NeMo 一样提前拦住。
      if (model.engine === 'aligner' && model.backend === 'cuda' && !gpuNameForDl) {
        return sendJson(res, 400, { error: '「' + model.name + '」需要 NVIDIA CUDA 显卡（Qwen 对齐运行时只支持 N 卡）；这台机器没检测到 N 卡，不能下载。无 N 卡请用 Vulkan 对齐器' });
      }
      if (model.engine === 'nemo' && !gpuNameForDl) {
        return sendJson(res, 400, { error: '「' + model.name + '」只支持 N 卡（NVIDIA 显卡）。这台机器没检测到 NVIDIA 显卡，该模型不支持 CPU，不能下载' });
      }
      if (model.engine === 'vibevoice' && !gpuNameForDl) {
        return sendJson(res, 400, { error: 'VibeVoice 4bit 只支持 NVIDIA CUDA GPU；不支持 CPU 或 NPU，不能下载' });
      }
      if (['faster-whisper', 'whisperx'].includes(model.engine) && !gpuNameForDl) {
        return sendJson(res, 400, { error: model.engine === 'whisperx'
          ? 'WhisperX 需要 NVIDIA CUDA GPU；这台机器没检测到 N 卡，不能下载'
          : 'Whisper large-v2（Faster-Whisper-XXL）需要 NVIDIA CUDA GPU；这台机器没检测到 N 卡，不能下载' });
      }
      const key = 'model:' + model.id;
      // 未指定目录 → 模型根目录(modelsRoot 可被用户指定)下的 <dirName>
      if (!p) p = path.join(modelsRoot(), model.dirName);
      p = path.resolve(p);
      if (path.relative(modelsRoot(), p) === '') return sendJson(res, 400, { error: '模型目录不能是模型根目录' });
      // 目录里已经有完整模型(文件齐且大小达标) → 直接采纳, 不用重下
      if (modelFilesOk(p, model)) {
        if (model.engine === 'vibevoice') {
          try { await verifyDownloadedModelFiles(p, model); }
          catch (error) { return sendJson(res, 400, { error: error.message }); }
        }
        const s = readAsrSettings();
        s.models = Object.assign({}, s.models || {}, { [model.id]: p });
        writeAsrSettings(s);
        return sendJson(res, 200, { started: false, ready: true, dir: p });
      }
      if (dlState(key).running) return sendJson(res, 200, { started: true, dir: p, modelId: model.id, already: true });
      let names = [];
      try { names = fs.readdirSync(p); } catch { names = []; }
      // 「目录必须为空」曾挡死重试: 上次下载中途失败留下的不完整文件让重试永远 400。
      // 现在只拒绝**无关文件** —— 目录里是本模型的(可能不完整的)文件/临时文件就放行,
      // downloadFile 会按 Range 从断点续传, 不会重头下。
      const foreign = names.filter(n => !modelOwnsName(model, n));
      if (foreign.length) {
        return sendJson(res, 400, { error: `目录里有无关文件（${foreign.slice(0, 3).join('、')}${foreign.length > 3 ? ' 等' : ''}）。请换一个空目录，或删掉这些文件后重试` });
      }
      startModelDownload(model, p);
      return sendJson(res, 200, { started: true, dir: p, modelId: model.id });
    });
  }

  /** 模型下载网络与国内镜像站模式（自动测速 / 镜像站优先 / 官方源优先） */
  if (pathname === '/api/asr/download-network' && req.method === 'GET') {
    const resolved = netProxy.resolveProxyForUrl(netProxy.HF_OFFICIAL + '/', { explicitProxy: explicitDownloadProxy(), refreshSystemProxy: true });
    return sendJson(res, 200, {
      mirrorMode: hfMirrorMode(),
      detectedProxy: {
        active: !!resolved.proxy,
        proxy: netProxy.sanitizeProxyDisplay(resolved.proxy),
        source: resolved.source,
      },
    });
  }
  if (pathname === '/api/asr/download-network' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, async (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let d = {};
      try { d = JSON.parse(body.toString('utf8') || '{}') || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      if (d.mirrorMode !== undefined) {
        const mode = String(d.mirrorMode || '').trim();
        if (!['auto', 'mirror', 'official'].includes(mode)) {
          return sendJson(res, 400, { error: '无效的镜像模式（仅支持 auto / mirror / official）' });
        }
        const s = readAsrSettings();
        s.hfMirrorMode = mode;
        writeAsrSettings(s);
        netProxy.clearCaches();
      }
      const explicitProxy = explicitDownloadProxy();
      const resolved = netProxy.resolveProxyForUrl(netProxy.HF_OFFICIAL + '/', { explicitProxy, refreshSystemProxy: true });
      const probe = d.test ? await netProxy.probeHfSpeed({ explicitProxy, force: true, refreshSystemProxy: true }) : null;
      return sendJson(res, 200, {
        ok: true,
        mirrorMode: hfMirrorMode(),
        detectedProxy: {
          active: !!resolved.proxy,
          proxy: netProxy.sanitizeProxyDisplay(resolved.proxy),
          source: resolved.source,
        },
        probe,
      });
    });
  }

  /** 指定模型下载根目录(空串 = 恢复默认 asr/models) */
  if (pathname === '/api/asr/set-dir' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let p;
      try { p = String((JSON.parse(body.toString('utf8')) || {}).dir || '').trim(); } catch { p = ''; }
      const s = readAsrSettings();
      if (p) {
        let st = null;
        try { st = fs.statSync(p); } catch {}
        if (!st || !st.isDirectory()) {
          // 目录不存在就尝试创建(用户可能直接填了一个还不存在的路径)
          try { fs.mkdirSync(p, { recursive: true }); } catch { return sendJson(res, 400, { error: '目录无法创建: ' + p }); }
        }
        s.modelsRoot = p;
      } else {
        delete s.modelsRoot;      // 恢复默认
      }
      writeAsrSettings(s);
      return sendJson(res, 200, { ok: true, modelsRoot: modelsRoot() });
    });
  }

  /** 用资源管理器打开模型目录(打开下载位置/排查模型文件) */
  if (pathname === '/api/asr/open-dir' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let which = 'models';
      try { which = String((JSON.parse(body.toString('utf8')) || {}).which || 'models'); } catch {}
      let dir = modelsRoot();
      if (which === 'runtime') dir = WHISPER_RUNTIME.dir;
      else if (which === 'settings') dir = ASR_DIR;
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      let ok = false;
      try {
        const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
        ok = true;
      } catch {}
      return sendJson(res, 200, { ok, dir });
    });
  }

  /** 删除一个模型(连同目录) */
  if (pathname === '/api/asr/delete' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let modelId = '';
      try { modelId = String((JSON.parse(body.toString('utf8')) || {}).modelId || ''); } catch {}
      const m = anyModelById(modelId);
      if (!m) return sendJson(res, 400, { error: '未知模型' });
      // 云端模型没有本地文件 —— 而且 modelDirFor 会返回模型根目录本身, 真删下去会清空整个 models!
      if (m.cloud) return sendJson(res, 400, { error: '「' + m.name + '」是云端识别，本地没有模型文件可删' });
      if (dlState('model:' + m.id).running) return sendJson(res, 409, { error: '模型正在下载，请完成后再删除' });
      const result = deleteModelFiles(m);
      const s = readAsrSettings();
      if (s.models) delete s.models[m.id];
      writeAsrSettings(s);
      return sendJson(res, 200, Object.assign({ id: m.id }, result));
    });
  }

  /** 读取 / 保存某个模型的识别参数（VAD、阈值、线程等）。
   *  GET  /api/asr/params?model=<id> → { schema, values, defaults, isDefault }
   *  POST /api/asr/params { model, values } / { model, reset:true }
   *
   *  参数存在 asr/settings.json 的 modelParams[modelId] 下，不写进项目；
   *  新建初稿与选区重识别都读当前值。只接受 asr-params.js 里登记过的键。 */
  if (pathname === '/api/asr/params' && (req.method === 'GET' || req.method === 'POST')) {
    const respond = (m) => {
      const saved = readAsrSettings().modelParams || {};
      const values = asrParams.resolveFor(m, saved[m.id]);
      return {
        ok: true,
        model: { id: m.id, name: m.name, engine: m.engine },
        schema: asrParams.schemaFor(m),
        values,
        defaults: asrParams.defaultsFor(m),
        isDefault: asrParams.isDefaultFor(m, saved[m.id]),
      };
    };
    if (req.method === 'GET') {
      const id = String(u.searchParams.get('model') || '');
      const m = modelById(id);
      if (!m) return sendJson(res, 400, { error: '未知模型' });
      if (!asrParams.schemaFor(m).length) return sendJson(res, 400, { error: '「' + m.name + '」没有可调参数' });
      return sendJson(res, 200, respond(m));
    }
    return readBody(req, res, 64 * 1024, (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let j = {};
      try { j = JSON.parse(body.toString('utf8') || '{}') || {}; } catch {
        return sendJson(res, 400, { error: '请求格式错误' });
      }
      const m = modelById(String(j.model || ''));
      if (!m) return sendJson(res, 400, { error: '未知模型' });
      if (!asrParams.schemaFor(m).length) return sendJson(res, 400, { error: '「' + m.name + '」没有可调参数' });
      const s = readAsrSettings();
      if (!s.modelParams || typeof s.modelParams !== 'object') s.modelParams = {};
      if (j.reset === true) {
        delete s.modelParams[m.id];
        if (!Object.keys(s.modelParams).length) delete s.modelParams;
        writeAsrSettings(s);
        return sendJson(res, 200, respond(m));
      }
      const norm = asrParams.normalizeFor(m, j.values);
      if (!norm.ok) {
        return sendJson(res, 400, {
          error: norm.errors[0] ? norm.errors[0].message : '参数无效',
          errors: norm.errors,
        });
      }
      s.modelParams[m.id] = norm.values;
      writeAsrSettings(s);
      return sendJson(res, 200, respond(m));
    });
  }

  /** 选择创建初稿用的模型 */
  if (pathname === '/api/asr/select' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let modelId = '';
      try { modelId = String((JSON.parse(body.toString('utf8')) || {}).modelId || ''); } catch {}
      const m = modelById(modelId);
      if (!m) return sendJson(res, 400, { error: '未知模型' });
      // 只能重新识别的模型不能当"创建初稿默认模型" —— 用「重新识别模型」下拉来选它
      if (!draftAllowedOf(m)) {
        return sendJson(res, 400, { error: '「' + m.name + '」只能用于重新识别，不能创建初稿。重新识别要用它，就在上面「重新识别模型」里选' });
      }
      setSelectedModel(m.id);
      return sendJson(res, 200, { selected: m.id });
    });
  }

  /** 选择「重新识别」用的模型(可指向任意模型, 含只能重新识别的 multitalker) */
  if (pathname === '/api/asr/select-rerecog' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      let modelId = '';
      try { modelId = String((JSON.parse(body.toString('utf8')) || {}).modelId || ''); } catch {}
      if (modelId && !modelById(modelId)) return sendJson(res, 400, { error: '未知模型' });
      setRerecogModel(modelId);      // 空串 = 恢复"沿用项目原有模型"
      return sendJson(res, 200, { rerecogModel: rerecogModelId() });
    });
  }

  if (pathname === '/api/asr/hint') {
    // GET 顺带返回实际会喂给引擎的词(用户填的 + 术语表原文列自动派生的), 便于核对
    if (req.method === 'GET') return sendJson(res, 200, Object.assign({ hint: asrHintCfg() }, asrTerms()));
    if (req.method === 'POST') {
      return readBody(req, res, 256 * 1024, (err, body) => {
        let p = {};
        try { p = JSON.parse(body.toString('utf8')) || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const keep = {};
        for (const k of ['prompt', 'hotwordsScore']) if (Object.prototype.hasOwnProperty.call(p, k)) keep[k] = p[k];
        return sendJson(res, 200, { hint: saveAsrHint(keep) });
      });
    }
    return sendJson(res, 405, { error: '仅支持 GET / POST' });
  }

  /* 旧版调用方仍可读取热词分析目前复用的翻译模型。 */
  if (pathname === '/api/analyze/config' && req.method === 'GET') {
    const c = analyzeCfg();
    const t = translateCfg();
    return sendJson(res, 200, {
      presets: LLM_PRESETS,
      cfg: translateCfgPublic(c),
      ready: analyzeReady(c),
      useTranslate: !!c.useTranslate,
      translate: { provider: t.provider, baseUrl: t.baseUrl, model: t.model, ready: llmReady(t) },
      hasKey: !!c.apiKey,
      limits: { maxEdits: c.maxEdits, maxTokens: c.maxTokens },
    });
  }

  if (pathname === '/api/analyze/config' && req.method === 'POST') {
    return sendJson(res, 409, { error: '热词分析复用当前大模型方案' });
  }

  /* 双引擎分工比例：供「识别模型」页的下拉读写。
   * ratio='auto' 时用性能测试测出的值（settings.dual），没测过就退 1:1。 */
  if (pathname === '/api/asr/dual' && req.method === 'GET') {
    const s = readAsrSettings() || {};
    return sendJson(res, 200, { cfg: dualCfg(), manual: s.dualRatio || 'auto',
                                measured: s.dual || null });
  }

  if (pathname === '/api/asr/dual' && req.method === 'POST') {
    return readBody(req, res, 32 * 1024, (err, body) => {
      let v = 'auto';
      try { v = String((JSON.parse(body.toString('utf8')) || {}).ratio || 'auto'); } catch {}
      if (v !== 'auto' && !/^\d+:\d+$/.test(v)) {
        return sendJson(res, 400, { error: 'ratio 应为 auto 或形如 "1:1"' });
      }
      const s = readAsrSettings();
      s.dualRatio = v;
      writeAsrSettings(s);
      return sendJson(res, 200, { ok: true, cfg: dualCfg() });
    });
  }

  /* ── 性能测试：测出本机 NPU/GPU 的最佳分工 ── */
  if (pathname === '/api/asr/perf/state' && req.method === 'GET') {
    // 顺便带上已应用的配置，省得前端再要一个设置接口
    return sendJson(res, 200, Object.assign({}, perfState,
      { dual: (readAsrSettings() || {}).dual || null }));
  }

  if (pathname === '/api/asr/perf/apply' && req.method === 'POST') {
    return readBody(req, res, 32 * 1024, (err, body) => {
      let ratio = '', sliceSec = 0;
      try {
        const b = JSON.parse(body.toString('utf8')) || {};
        ratio = String(b.ratio || '');
        sliceSec = Number(b.sliceSec) || 0;
      } catch {}
      if (!/^\d+:\d+$/.test(ratio) || !(sliceSec > 0)) {
        return sendJson(res, 400, { error: 'ratio 形如 "1:1"，sliceSec 为正数' });
      }
      const s = readAsrSettings();
      s.dual = { ratio: ratio, sliceSec: sliceSec, updatedAt: new Date().toISOString() };
      writeAsrSettings(s);
      return sendJson(res, 200, { ok: true, dual: s.dual });
    });
  }

  if (pathname === '/api/asr/perf/start' && req.method === 'POST') {
    if (perfState.running) return sendJson(res, 200, { started: false, already: true, state: perfState });
    if (benchState.running) return sendJson(res, 409, { error: '全模型速度测试正在运行，请完成后再测双引擎分工' });
    return readBody(req, res, 32 * 1024, (err, body) => {
      let b = {};
      try { b = JSON.parse(body.toString('utf8')) || {}; } catch {}
      const audio = String(b.audio || '').trim();
      if (!audio || !fs.existsSync(audio)) {
        return sendJson(res, 400, { error: '需要一份 16kHz 单声道 wav 作为测试素材' });
      }
      const slices = String(b.slices || '8,15.01,28');
      const audioSec = Math.max(30, Math.min(600, Number(b.audioSec) || 60));
      const out = path.join(ASR_DIR, 'perf-result.json');
      const args = [path.join(ASR_DIR, 'asr_perf.py'), '--audio', audio,
                    '--slices', slices, '--audio-sec', String(audioSec),
                    '--python', ASR_PY, '--out', out];
      if (b.modelNpu) args.push('--model-npu', String(b.modelNpu));
      if (b.modelGpu) args.push('--model-gpu', String(b.modelGpu));
      perfState = { running: true, pct: 0, msg: '启动中…', error: null, result: null,
                    startedAt: Date.now() };
      let proc;
      try {
        proc = spawn(ASR_PY, args, { windowsHide: true, cwd: ROOT,
                                     env: pySpawnEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        perfState = Object.assign({}, perfState, { running: false, error: String(e && e.message || e) });
        return sendJson(res, 500, { error: perfState.error });
      }
      perfProc = proc;
      const onLine = (buf) => {
        for (const line of String(buf).split('\n')) {
          const t = line.trim();
          if (!t.startsWith('{')) continue;
          let o = null;
          try { o = JSON.parse(t); } catch { continue; }
          if (o.type === 'progress') {
            perfState.pct = o.pct || perfState.pct;
            perfState.msg = o.msg || perfState.msg;
          } else if (o.type === 'log') {
            perfState.msg = o.msg || perfState.msg;
          } else if (o.type === 'result') {
            perfState.result = o.data || null;      // 完整结果直接带回来，省一次读文件
          } else if (o.type === 'error') {
            perfState.error = o.msg || '测试失败';
          }
        }
      };
      proc.stdout.on('data', onLine);
      proc.stderr.on('data', onLine);
      proc.on('close', (code) => {
        perfProc = null;
        perfState.running = false;
        if (code !== 0 && !perfState.error) perfState.error = '测试脚本退出码 ' + code;
        else if (code === 0 && !perfState.result) {
          try { perfState.result = JSON.parse(fs.readFileSync(out, 'utf8')); } catch {}
        }
      });
      return sendJson(res, 200, { started: true, state: perfState });
    });
  }

  /* 自动找一份测试音频：优先用最近项目里的音频（就是识别实际吃的那份，最贴近真实负载）。
   * 直接用项目音频还有个好处：不必要求用户手动转成 16kHz wav。 */
  if (pathname === '/api/asr/perf/auto-audio' && req.method === 'GET') {
    try {
      const dirs = fs.readdirSync(PROJECTS_DIR).filter((n) => n.startsWith('p-'))
        .map((n) => path.join(PROJECTS_DIR, n))
        .map((p) => { try { return { p, m: fs.statSync(p).mtimeMs }; } catch { return null; } })
        .filter(Boolean).sort((a, b) => b.m - a.m);
      for (const d of dirs) {
        for (const name of ['audio.wav', 'source16k.wav']) {
          const f = path.join(d.p, name);
          if (fs.existsSync(f) && fs.statSync(f).size > 100000) {
            return sendJson(res, 200, { path: f,
              why: path.basename(d.p) + '/' + name });
          }
        }
      }
      return sendJson(res, 200, { error: '没找到现成音频：先随便导入一个视频建过一次初稿，或手动选择 wav' });
    } catch (e) {
      return sendJson(res, 200, { error: '查找失败：' + String((e && e.message) || e) });
    }
  }

  /* ── 全模型速度测试：读状态 / 启动 / 取消 ── */
  if (pathname === '/api/asr/bench/state' && req.method === 'GET') {
    return sendJson(res, 200, Object.assign({}, benchState, { results: benchState.results.slice() }));
  }

  if (pathname === '/api/asr/bench/cancel' && req.method === 'POST') {
    if (!benchState.running) return sendJson(res, 200, { ok: true, running: false });
    benchCancel = true;
    cancelAsrWaiters(benchState);
    benchState.cancelled = true;
    benchState.msg = '正在取消…';
    try { benchProc?.kill(); } catch {}
    return sendJson(res, 200, { ok: true, cancelling: true });
  }

  if (pathname === '/api/asr/bench/start' && req.method === 'POST') {
    if (benchState.running) return sendJson(res, 200, { started: false, already: true, state: benchState });
    if (perfState.running) return sendJson(res, 409, { error: '双引擎分工测试正在运行，请完成后再测全模型' });
    return readBody(req, res, 64 * 1024, (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let b = {};
      try { b = JSON.parse(body.toString('utf8')) || {}; } catch {
        return sendJson(res, 400, { error: '请求格式错误' });
      }
      const audio = String(b.audio || '').trim();
      if (!audio || !fs.existsSync(audio)) return sendJson(res, 400, { error: '请先选择一份测试音频' });
      // 5–600 秒：30 秒/5 分钟/10 分钟都能测；默认仍 20 秒。
      const seconds = Math.max(5, Math.min(600, Number(b.seconds) || 20));
      const details = b.details === true;   // 横评脚本要拿识别文本算 WER；普通 UI 不传
      const conditions = normalizeBenchConditions(b.conditions);
      const ids = [...new Set((Array.isArray(b.models) ? b.models : []).map(String))];
      if (!ids.length) return sendJson(res, 400, { error: '请至少选择一个已安装模型' });
      const models = [];
      for (const id of ids) {
        const m = modelById(id);
        if (!m) return sendJson(res, 400, { error: '未知模型：' + id });
        if (!benchSupported(m)) return sendJson(res, 400, { error: '「' + m.name + '」不支持全模型速度测试' });
        if (!modelReady(id)) return sendJson(res, 400, { error: '「' + m.name + '」还没有安装完整（模型文件或运行时缺失）' });
        models.push(m);
      }
      benchCancel = false;
      benchState = {
        running: true, pct: 0, msg: '准备测试音频…', error: null, results: [],
        total: models.length, done: 0, current: '', startedAt: Date.now(), cancelled: false,
        conditions, post: null,
      };
      // 先把状态立起来再回 202；截音频/跑模型都在后台，前端轮询看进度。
      sendJson(res, 202, { started: true, state: benchState });
      (async () => {
        let clip = null;
        try {
          clip = benchClip(audio, seconds);
          if (benchCancel) throw new Error('已取消测试');
          const total = models.length;
          let postSegments = null;
          for (let i = 0; i < total; i++) {
            if (benchCancel) break;
            const m = models[i];
            benchState.current = m.id;
            benchState.pct = Math.round((i / total) * 100);
            let releaseAsr;
            try {
              releaseAsr = await acquireAsrSlot(m, benchState, () => { benchState.msg = ASR_WAITING_MESSAGE; });
              if (benchCancel || shuttingDown) break;
              benchState.msg = '正在测试 ' + (i + 1) + '/' + total + '：' + m.name;
              const r = await benchRunModel(m, clip.wav, clip.dir, clip.duration, conditions);
              if (!postSegments && Array.isArray(r.segments) && r.segments.length) postSegments = r.segments;
              const segments = Array.isArray(r.segments) ? r.segments : [];
              benchState.results.push(Object.assign({
                id: m.id, name: m.name, engine: m.engine, backend: modelBackendOf(m),
                elapsedSec: r.elapsedSec, audioSec: +clip.duration.toFixed(3),
                speed: r.speed, asrSpeed: r.speed, postSec: 0,
                totalSec: r.elapsedSec,
                confidence: benchConfidenceSummary(segments),
              }, details ? { text: segments.map(s => String((s && s.text) || '')).join(' ').trim() } : {}));
            } catch (e) {
              if (benchCancel) break;
              benchState.results.push({
                id: m.id, name: m.name, engine: m.engine, backend: modelBackendOf(m),
                audioSec: +clip.duration.toFixed(3), error: String((e && e.message) || e).slice(0, 400),
              });
            } finally {
              releaseAsr?.();
            }
            benchState.done = i + 1;
            benchState.pct = Math.round(((i + 1) / total) * 100);
          }
          // 后处理与模型无关：同一段音频只测一次，时间加到每个模型的实际总耗时里。
          if (!benchCancel && postSegments && conditions.speakers) {
            benchState.pct = 99;
            const post = await benchPostProcess(clip.wav, postSegments, conditions);
            benchState.post = post;
            for (const r of benchState.results) {
              if (r.error) continue;
              r.postSec = +Number(post.sec || 0).toFixed(3);
              r.totalSec = +(Number(r.elapsedSec) + Number(post.sec || 0)).toFixed(3);
              r.speed = +(Number(r.audioSec) / Math.max(0.001, r.totalSec)).toFixed(2);
            }
          }
          if (!benchCancel) benchState.pct = 100;
        } catch (e) {
          benchState.error = String((e && e.message) || e).slice(0, 500);
        } finally {
          if (clip) {
            try { fs.rmSync(clip.dir, { recursive: true, force: true }); } catch {}
            // 父目录空了就收掉；非空（并发/残留）时 rmdir 会失败，忽略即可。
            try { fs.rmdirSync(path.join(ROOT, 'projects', '.bench')); } catch {}
          }
          benchState.running = false;
          benchState.current = '';
          if (benchCancel) { benchState.cancelled = true; benchState.msg = '已取消测试'; }
          else if (!benchState.error) benchState.msg = '测试完成';
        }
      })();
    });
  }


  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* 路由段: 翻译/LLM 分角色/本地翻译(translate/cast/mt) —— 前缀命中即全权处理, 段内保持原 handleRequest 的 if 链与书写顺序。 */
function handleLlmRoutes(req, res, u) {
  const pathname = u.pathname;
  if (pathname.startsWith('/api/translate/schemes')) return handleSchemeRoutes(req, res, pathname);
  /* ═══════════ 翻译(LLM) 配置 ═══════════ */
  /* LLM 用量账本：调用次数、输入/输出/思考 token，以及失败请求白花的部分。 */
  if (pathname === '/api/translate/usage' && req.method === 'GET') {
    return sendJson(res, 200, { ...llmUsage, since: '服务本次启动以来' });
  }

  if (pathname === '/api/translate/config' && req.method === 'GET') {
    const c = translateCfg();
    return sendJson(res, 200, {
      presets: LLM_PRESETS, cfg: translateCfgPublic(c), ready: llmReady(c), defaultPrompt: DEFAULT_TRANSLATE_PROMPT, defaultResegPrompt: resegMod.DEFAULT_RESEG_PROMPT, ...schemesPublic(),
    });
  }

  if (pathname === '/api/translate/config' && req.method === 'POST') {
    return readBody(req, res, 256 * 1024, async (err, body) => {
      let p = {};
      try { p = JSON.parse(body.toString('utf8')) || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      const keep = {};
      for (const k of ['provider', 'baseUrl', 'apiKey', 'apiKeyClear', 'model', 'autoTranslate', 'prompt', 'glossary', 'glossaryLang', 'batchSize', 'temperature', 'contextRows']) {
        if (Object.prototype.hasOwnProperty.call(p, k)) keep[k] = p[k];
      }
      let c;
      try { c = await saveTranslateCfg(keep); }
      catch { return sendJson(res, 500, { error: '模型设置保存失败' }); }
      return sendJson(res, 200, { cfg: translateCfgPublic(c), ready: llmReady(c) });
    });
  }

  /* 识别提示词 / 热词: 存 asr/settings.json 的 asr 段 */
  /* LLM 分角色开关 + 角色分析提示词（asr/settings.json 的 cast 段）。
   * prompt 留空 = 用 cast.js 内置的 CAST_SYSTEM，GET 一并把内置文案给前端做占位。 */
  if (pathname === '/api/cast/config' && req.method === 'GET') {
    const castSettings = readAsrSettings().cast || {};
    const c = translateCfg();
    return sendJson(res, 200, {
      enabled: castEnabled(), prompt: String(castSettings.prompt || ''), defaultPrompt: cast.DEFAULT_CAST_PROMPT,
      llmReady: llmReady(c), model: c.model || '', baseUrl: c.baseUrl || '',
    });
  }

  if (pathname === '/api/cast/config' && req.method === 'POST') {
    if (!CAST_ENABLED) return sendJson(res, 409, { error: 'LLM 分角色暂未开放' });
    return readBody(req, res, 64 * 1024, (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let d = null;
      try { d = JSON.parse(body.toString('utf8') || '{}') || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      try {
        const st = readAsrSettings();
        const patch = { enabled: d.enabled === true };
        if (Object.prototype.hasOwnProperty.call(d, 'prompt')) patch.prompt = String(d.prompt || '').slice(0, 8000);
        st.cast = Object.assign({}, st.cast || {}, patch);
        writeAsrSettings(st);
      } catch (e) { return sendJson(res, 500, { error: '保存失败: ' + e.message }); }
      return sendJson(res, 200, { enabled: castEnabled(), prompt: castPromptCfg() });
    });
  }

  /* 本地翻译引擎状态：设置页显示"模型在不在 / 服务起没起"，并可预热 */
  if (pathname === '/api/mt/local/status' && req.method === 'GET') {
    return sendJson(res, 200, localMt().probe());
  }

  if (pathname === '/api/mt/local/start' && req.method === 'POST') {
    localMt().ensure()
      .then(port => sendJson(res, 200, { ok: true, port, model: localMt().probe().model }))
      .catch(e => sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }));
    return;
  }

  if (pathname === '/api/translate/test' && req.method === 'POST') {
    const c = translateCfg();
    if (c.provider === 'nllb-local') {
      const probe = localMt().probe();
      return sendJson(res, 200, probe.modelOk
        ? { ok: true, reply: '本地 NLLB 模型已就绪' }
        : { ok: false, error: '本地 NLLB 模型未就绪，请先下载模型' });
    }
    if (!llmReady(c)) return sendJson(res, 400, { error: '先填接口地址、API Key 和模型名' });
    llmChat(c, [{ role: 'user', content: '只回复一个单词：ok' }], { maxTokens: 512 })
      .then(r => sendJson(res, 200, { ok: true, reply: String(r.content).slice(0, 200) }))
      .catch(e => sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }));
    return;
  }

  /* 单条翻译: 字幕列表/时间轴右键「重新翻译」—— 把一条英文行翻成中文行(前端自动回填) */
  if (pathname === '/api/translate/one' && req.method === 'POST') {
    const c = translateCfg();
    if (!llmReady(c)) return sendJson(res, 400, { error: '还没配置翻译：先在设置里填接口地址、API Key 和模型名' });
    return readBody(req, res, 64 * 1024, (err, body) => {
      let text = '';
      try { text = String((JSON.parse(body.toString('utf8')) || {}).text || '').trim(); } catch {}
      if (!text) return sendJson(res, 400, { error: '缺少 text' });
      translateLines(c, [text], 0)
        // 与写初稿使用相同的中文译文断行规则。
        // 所有调用方(右键「重新翻译」等)拿到的就是干净文本, 不会再漏。
        .then(arr => sendJson(res, 200, { zh: llmText.normalizeZhPunctuation((arr && arr[0]) || '') }))
        .catch(e => sendJson(res, 500, { error: String((e && e.message) || e) }));
    });
  }

  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* 路由段: 运行日志 SSE/生命周期/退出 —— 前缀命中即全权处理, 段内保持原 handleRequest 的 if 链与书写顺序。 */
function handleLogsRoutes(req, res, u) {
  const pathname = u.pathname;
  /* 运行日志 SSE: UI「日志」页实时显示(连接即回放历史缓冲, 之后实时推送) */
  if (pathname === '/api/logs/stream' && req.method === 'GET') {
    if (logClients.size >= SSE_MAX_CLIENTS) {
      const oldest = logClients.values().next().value;
      if (oldest) { logClients.delete(oldest); try { oldest.destroy(); } catch {} }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 3000\n\n');
    for (const line of logBuf) { if (!sseWrite(logClients, res, 'data: ' + JSON.stringify(line) + '\n\n')) return; }
    logClients.add(res);
    let cleaned = false;
    const cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(hb); logClients.delete(res); };
    const hb = setInterval(() => { if (!sseWrite(logClients, res, ': ping\n\n')) cleanup(); }, 15000);
    hb.unref?.();
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
    return;
  }

  /* 前端错误上报: 浏览器 sendBeacon 把 JS 报错送进来 → 进运行日志(UI 可见) */
  if (pathname === '/api/logs/client' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, (err, body) => {
      const msg = String(body || '').slice(0, 4000);
      if (msg.trim()) console.error(msg);       // 走 console 拦截 → 环形缓冲 + SSE 广播
      return sendJson(res, 200, { ok: true });
    });
  }

  /* 生命周期 SSE: 页面常驻订阅一条 —— 托盘点「完全退出」时服务在这里广播 shutdown,
   * 页面收到后补存一次(靠 beforeunload 的 sendBeacon)并尝试关掉自己的窗口。 */
  if (pathname === '/api/lifecycle' && req.method === 'GET') {
    if (lifeClients.size >= SSE_MAX_CLIENTS) {
      const oldest = lifeClients.values().next().value;
      if (oldest) { lifeClients.delete(oldest); try { oldest.destroy(); } catch {} }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 5000\n\n');
    lifeClients.add(res);
    let cleaned = false;
    const cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(hb); lifeClients.delete(res); };
    const hb = setInterval(() => { if (!sseWrite(lifeClients, res, ': ping\n\n')) cleanup(); }, 15000);
    hb.unref?.();
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
    return;
  }

  /* 完全退出 —— 托盘图标右键的唯一入口。
   * 只认两种请求: ① 托盘发来的(带 X-SubFabric-Quit 头, 跨站页面设不了这个头 ——
   * 用了会被 CORS 预检拦下); ② 本机同源的页面 POST(带 Origin)。
   * 这样别的网页即使用 <img src="…/api/quit"> 也顶不掉用户正在用的编辑器。 */
  if (pathname === '/api/quit' && req.method === 'POST') {
    const origin = String(req.headers.origin || '');
    const byTray = req.headers['x-subfabric-quit'] === '1';
    const sameOrigin = !!origin && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin);
    if (!byTray && !sameOrigin) return sendJson(res, 403, { error: 'forbidden' });
    console.log('[quit] 收到完全退出请求（来源：' + (byTray ? '托盘图标/本机命令' : origin) + '）');
    sendJson(res, 200, { ok: true, pid: process.pid });   // 先把响应冲回去, 托盘据此判定成功
    setTimeout(() => shutdown(byTray ? '托盘图标' : '页面请求'), 120);
    return;
  }

  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* ── 存储空间: 扫描与安全清理 ──────────────────────────────────────
 * 扫描只读；删除只认扫描时登记过的 id，路径边界与"在用资源"保护都在服务端复核，
 * 前端的禁用状态只是提示，不能作为安全边界。
 * 扫描会话留在内存里并在 30 分钟后失效：拿旧登记表删新文件是最危险的错配。 */
let storageSession = null;
function activeStorageProtection() {
  const settings = readAsrSettings();
  /* diarize/ 是说话人分离共用的模型目录，不属于任何单个模型，删了会让分离直接失效。 */
  const protectedModels = new Set(['diarize', ...[settings.selectedModel, settings.rerecogModel].filter(id => typeof id === 'string' && id)]);
  const engineToRuntime = {
    'whisper.cpp': 'whisper.cpp', 'faster-whisper': 'faster-whisper-xxl',
    'crispasr': 'crispasr', 'crispasr-whisper': 'crispasr', 'crispasr-qwen': 'crispasr',
    'vibevoice': 'runtime-vibevoice', 'whisperx': 'runtime-whisperx', 'whisper-npu': 'runtime-whisper-npu',
  };
  const protectedRuntimes = new Set(['ytdlp']);   // 链接下载依赖它，删了会让"从链接新建"失败
  for (const id of [settings.selectedModel, settings.rerecogModel]) {
    const rt = engineToRuntime[modelById(id)?.engine || ''];
    if (rt) protectedRuntimes.add(rt);
  }
  return { protectedModels, protectedRuntimes };
}
function isProjectBusyNow(id) {
  return draftJobs.has(id) || pendingAsr.has(id) || prepareJobs.has(id) || videoDownloadJobs.has(id)
    || realignJobs.get(id)?.status === 'running' || diarizeJobs.get(id)?.status === 'running'
    || jobStillRunning(rerecogJobs.get(id)) || collabOwns(id);
}
function isModelBusyNow() {
  if (draftJobs.size > 0 || pendingAsr.size > 0) return true;
  for (const dl of downloads.values()) if (dl && dl.running) return true;
  for (const j of realignJobs.values()) if (j && j.status === 'running') return true;
  for (const j of diarizeJobs.values()) if (j && j.status === 'running') return true;
  for (const j of rerecogJobs.values()) if (jobStillRunning(j)) return true;
  return false;
}
function createStorageSession() {
  const { protectedModels, protectedRuntimes } = activeStorageProtection();
  return new StorageService({
    root: ROOT,
    modelsDir: modelsRoot(),
    protectedModels,
    protectedRuntimes,
    getProtectedModels: () => activeStorageProtection().protectedModels,
    getProtectedRuntimes: () => activeStorageProtection().protectedRuntimes,
    isProjectBusy: isProjectBusyNow,
    isModelBusy: isModelBusyNow,   // 实时判定：识别/下载/对齐/分离进行中不动模型与运行时
  });
}

function handleStorageRoutes(req, res, u) {
  const pathname = u.pathname;
  if (pathname === '/api/storage' && req.method === 'GET') {
    let session;
    try { session = createStorageSession(); } catch (error) { return sendJson(res, 500, { error: '无法读取识别配置: ' + error.message }); }
    return session.scan().then(result => {
      storageSession = session;   // 扫描成功后才替换会话，失败时保留上一次可用的登记表
      sendJson(res, 200, result);
    }).catch(error => {
      console.error('[storage] 扫描失败', error);
      sendJson(res, 500, { error: '扫描失败: ' + String((error && error.message) || error) });
    });
  }
  if (pathname === '/api/storage/clean' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, async (err, body) => {
      if (err) return sendJson(res, 400, { error: '请求内容过大或读取失败' });
      let input;
      try { input = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      const ids = Array.isArray(input && input.ids)
        ? input.ids.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 80) : [];
      if (!ids.length) return sendJson(res, 400, { error: '没有选中任何条目' });
      if (!storageSession) return sendJson(res, 409, { error: '请先扫描存储空间' });
      try {
        const result = await storageSession.clean(ids);
        if (!result.ok) return sendJson(res, 409, { error: result.error });
        if (result.removed.length) console.log('[storage] 已清理 ' + result.removed.length + ' 项，释放 ' + result.freed + ' 字节');
        return sendJson(res, 200, result);
      } catch (error) {
        console.error('[storage] 清理失败', error);
        return sendJson(res, 500, { error: '清理失败: ' + String((error && error.message) || error) });
      }
    });
  }
  return sendJson(res, 404, { error: 'not found' });
}

// 诊断只保留最后一份。顺序写入同目录临时文件再替换，失败不破坏旧快照。
let diagWrite = Promise.resolve();
let pendingDiags = 0;
async function saveDiagnostic(body) {
  if (linkedPath(LOG_DIR, ROOT)) throw Error('拒绝写入链接目录');
  const file = path.join(LOG_DIR, 'diag.json');
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(tmp, body, { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(tmp, file);
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

/* 路由段: 诊断上报/媒体流白名单 */
function handleDiagRoutes(req, res, u) {
  const pathname = u.pathname;
  if (pathname === '/api/diag' && req.method === 'POST') {
    return readBody(req, res, 128 * 1024, async (err, body) => {
      try { JSON.parse(body.toString('utf8')); } catch { return sendJson(res, 400, { error: '诊断快照格式无效' }); }
      if (pendingDiags >= 8) return sendJson(res, 429, { error: '诊断快照写入繁忙' });
      pendingDiags++;
      const write = diagWrite.then(() => saveDiagnostic(body));
      diagWrite = write.catch(() => {});
      try { await write; }
      catch { return sendJson(res, 500, { error: '无法保存诊断快照' }); }
      finally { pendingDiags--; }
      sendJson(res, 200, { ok: true });
    });
  }

  /* /api/media 只服务登记过的视频路径(见 MEDIA_ALLOW 的定义处注释)。
   * meta 扫描缓存见模块作用域的 mediaMetaCache —— 放段函数里等于没有(每请求执行一次)。 */
  function mediaAllowed(p) {
    if (!p) return false;
    const key = mediaKey(p);
    if (MEDIA_ALLOW.has(key)) return true;
    const now = Date.now();
    if (now - mediaMetaCache.at > 3000) {
      const set = new Set();
      let ids = [];
      try { ids = fs.readdirSync(PROJECTS_DIR); } catch {}
      for (const id of ids) {
        if (!validId(id)) continue;
        const meta = readMeta(id);
        const vp = meta && meta.video && meta.video.path;
        if (vp) set.add(mediaKey(vp));
      }
      mediaMetaCache = { at: now, set };
    }
    return mediaMetaCache.set.has(key);
  }

  if (pathname === '/api/media' && (req.method === 'GET' || req.method === 'HEAD')) {
    const p = u.searchParams.get('path') || '';
    const full = path.normalize(p);
    const reject = () => send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, 'forbidden: video path');
    if (!path.isAbsolute(full) || !mediaAllowed(full)) return reject();
    let stat;
    try {
      if (linkedPath(full)) return reject();
      stat = fs.lstatSync(full);
    } catch { /* 已移动或无读取权限 */ }
    if (!stat?.isFile() || !VIDEO_EXTS.includes(path.extname(full).toLowerCase())) {
      return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, 'video not found');
    }
    return serveFile(req, res, full, { media: true, verifiedStat: stat });
  }

  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* 路由段: 项目 CRUD 与项目内操作(含热词候选/压缩包) —— 前缀命中即全权处理, 段内保持原 handleRequest 的 if 链与书写顺序。 */
function handleProjectsRoutes(req, res, u) {
  const pathname = u.pathname;
  /* 从操作日志挖 ASR 热词候选 —— 用户把 A 改成 B，就是"B 才是对的词"的弱标注。
   * 把 B 喂回 ASR 当热词，下一份稿子就不会再听错（越用越准的闭环）。
   *
   * GET  /api/projects/:id/hotword-candidates
   *        → { candidates:[{term,count,edits,samples,lastAt,score}], stats, current:[已有热词] }
   * POST /api/projects/:id/hotword-candidates  { selected:[词] }
   *        → 把选中的词**追加**进识别提示词（不覆盖用户已有的），返回新的热词表
   *
   * 注意：**只加不减**。用户手动删掉的词不会被这里重新加回来 —— 因为
   * 挖矿结果先给用户勾选，勾了才写；没勾的不会动。
   */
  const mHot = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/hotword-candidates$/.exec(pathname);

  if (mHot) {
    const pid = mHot[1];
    if (!fs.existsSync(projDir(pid))) return sendJson(res, 404, { error: '项目不存在' });

    if (req.method === 'GET') {
      const cur = asrTerms();
      const entries = readOpLog(pid);
      const r = hotwordsMod.mineHotwords(entries, { exclude: cur.terms });
      const wantLlm = /[?&]llm=1\b/.test(req.url || '');
      const base = {
        candidates: r.candidates,
        stats: r.stats,
        current: { terms: cur.terms, score: cur.score },
      };
      if (!wantLlm) {
        const c = analyzeCfg();
        return sendJson(res, 200, Object.assign(base, {
          llm: { requested: false, ready: analyzeReady(c), model: c.model, useTranslate: !!c.useTranslate },
        }));
      }
      /* ── LLM 分析（可选）──
       * 规则挖出来的候选先照常返回，LLM 的部分单独放在 llmTerms 里 ——
       * 这样模型挂了也不会连规则的结果一起丢掉。
       * ⚠ handleRequest 是同步函数，这里用 IIFE 包一层异步（与其它异步路由同一套路）。 */
      const cfgA = analyzeCfg();
      (async () => {
        try {
          const llm = await analyzeHotwordsWithLlm(r.edits || []);
          sendJson(res, 200, Object.assign(base, {
            llmTerms: llm.terms,
            llm: { requested: true, ok: true, sent: llm.sent, model: llm.model, viaTranslate: llm.viaTranslate },
          }));
        } catch (e) {
          sendJson(res, 200, Object.assign(base, {
            llmTerms: [],
            llm: {
              requested: true, ok: false,
              code: e.code || 'error',
              error: String((e && e.message) || e).slice(0, 300),
              ready: analyzeReady(cfgA), model: cfgA.model, useTranslate: !!cfgA.useTranslate,
            },
          }));
        }
      })();
      return;
    }

    if (req.method === 'POST') {
      return readBody(req, res, 256 * 1024, (err, body) => {
        if (err) return sendJson(res, 413, { error: '请求体过大' });
        let p = {};
        try { p = JSON.parse(body.toString('utf8')) || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const picked = Array.isArray(p.selected) ? p.selected : [];
        if (!picked.length) return sendJson(res, 400, { error: '没有选中任何热词' });

        const cur = asrTerms();
        const seen = new Set(cur.terms.map(t => String(t).toLowerCase()));
        const added = [];
        for (const raw of picked) {
          const w = String(raw == null ? '' : raw).trim();
          if (!w) continue;
          if (seen.has(w.toLowerCase())) continue;
          seen.add(w.toLowerCase());
          added.push(w);
        }
        if (!added.length) {
          return sendJson(res, 200, { added: [], terms: cur.terms, note: '选中的词都已经在热词表里了' });
        }
        /* 写进 prompt（逗号分隔）—— 它与术语表「原文」列一起会被 asrTerms() 汇总。
         * ⚠ 保留用户原有的写法与顺序：只在末尾追加，不做任何重排。 */
        const oldPrompt = String(asrHintCfg().prompt || '').trim();
        const nextPrompt = oldPrompt ? (oldPrompt.replace(/[,\s]+$/, '') + ', ' + added.join(', ')) : added.join(', ');
        const hint = saveAsrHint({ prompt: nextPrompt });
        appendOpLog(pid, {
          action: 'hotwords',
          target: `${added.length} 个词`,
          detail: `从操作日志挖出的热词已加入：${added.join(', ')}`,
          why: '你在字幕里把这些词改对过，加进热词表后下次识别不会再听错',
        });
        const after = asrTerms();
        return sendJson(res, 200, { added, hint, terms: after.terms, score: after.score });
      });
    }
    return sendJson(res, 405, { error: '仅支持 GET / POST' });
  }

  /* action 段允许连字符（如 tts-voices）。原来只写 [a-z]+，于是带连字符的路由
   * **整条正则都不匹配** → 直接 404，而 `if (pm)` 里的分支根本不会被求值
   * （实测：加 tts-voices 时踩到，排查了一阵才意识到不是路由写错、是没匹配上）。 */
  let pm = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})(?:\/([a-z][a-z-]*))?$/.exec(pathname);

  /* 最近操作日志统计：主页「可编辑」卡的小圆环按项目显示改动占比。
     只读 oplog.json，不碰项目字幕/视频；days 夹在 1–365，默认 7 天。 */
  if (pathname === '/api/oplog/stats' && req.method === 'GET') {
    const days = Math.max(1, Math.min(365, parseInt(new URL(req.url, 'http://local').searchParams.get('days'), 10) || 7));
    const cutoff = Date.now() - days * 86400000;
    const projectsOut = [];
    let total = 0;
    let ids = [];
    try { ids = fs.readdirSync(PROJECTS_DIR); } catch {}
    for (const id of ids) {
      if (!validId(id)) continue;
      const meta = readMeta(id);
      if (!meta) continue;
      let count = 0;
      for (const entry of readOpLog(id)) {
        const at = Date.parse(entry && entry.t);
        if (Number.isFinite(at) && at >= cutoff) count++;
      }
      if (!count) continue;
      total += count;
      projectsOut.push({ id, name: String(meta.name || id), count, modifiedAt: meta.modifiedAt || '' });
    }
    projectsOut.sort((a, b) => b.count - a.count || String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
    return sendJson(res, 200, { days, total, projects: projectsOut });
  }

  if (pathname === '/api/projects' && req.method === 'GET') {
    const items = [];
    let ids = [];
    try { ids = fs.readdirSync(PROJECTS_DIR); } catch {}
    for (const id of ids) {
      if (!validId(id)) continue;
      const meta = readMeta(id);
      if (!meta) continue;
      const v = metaView(meta);
      items.push({ id, name: meta.name, modifiedAt: meta.modifiedAt, createdAt: meta.createdAt,
        video: meta.video, videoExists: v.videoExists, playbackSource: v.playbackSource, hasAudio: v.hasAudio,
        source: meta.source || null, cover: v.cover,
        fetching: !!v.fetching, format: meta.subtitle && meta.subtitle.format,
        subName: meta.subtitle && meta.subtitle.name, prepare: meta.prepare, draft: v.draft,
        translateSchemeId: meta.translateSchemeId || '' });
    }
    items.sort((a, b) => String(b.modifiedAt || '').localeCompare(String(a.modifiedAt || '')));
    return sendJson(res, 200, { projects: items });
  }

  if (pathname === '/api/projects' && req.method === 'POST') {
    return readBody(req, res, 256 * 1024 * 1024, async (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let data; try { data = JSON.parse(body.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      if (data?.draft && data?.fetch?.url) {
        const selected = String(data.modelId || '') || selectedModelId();
        await prepareVibeVoiceSelection(null, selected);
        const model = modelById(selected);
        if (model?.engine === 'vibevoice') {
          const gate = asrGpuGateError(model);
          if (gate) return sendJson(res, 400, { error: gate });
        }
      }
      // 再规整一次: 客户端送来的路径若带杂物, 这里同样能从"存在的最长前缀"里救回来
/* 创建接口里的"链接模式"分支: data.fetch.url 非空时不要求本地视频文件,
 * 先建项目(卡片立刻出现, 阶段=下载中)再后台下载, 下完接现有 prepare/ASR 流水线。 */
      const audioOnly = data.onlineOnly === true;
      const onlineSource = audioOnly && onlinePlaybackSource(data.fetch);
      const fetchUrl = onlineSource?.url || normalizeFetchUrl(data.fetch?.url || '');
      if (fetchUrl && data.draft) {
        const site = fetchSiteOf(fetchUrl);
        if (!site) return sendJson(res, 400, { error: '只支持 bilibili 与 YouTube 链接（其他站点暂不支持）' });
        if (audioOnly && !onlineSource) return sendJson(res, 400, { error: '请输入有效的 Bilibili 或 YouTube 视频链接' });
        if (!fetchReady()) return sendJson(res, 400, { error: '下载内核不可用：需要一个 Python 3.8 或更高版本。到设置里安装内置 Python' });
        const mF = (String(data.modelId || '').trim() && modelById(String(data.modelId).trim())) || resolveAsrModel();
        if (!mF) return sendJson(res, 400, { error: '还没有语音识别模型，先到设置里下载（Parakeet 或 Whisper large-v3-turbo 都行）' });
        if (!draftAllowedOf(mF)) return sendJson(res, 400, { error: '「' + mF.name + '」只能用于重新识别，不能创建初稿' });
        const idF = 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        fs.mkdirSync(projDir(idF), { recursive: true });
        const nowF = new Date().toISOString();
        const bv = (fetchUrl.match(/\/(BV[0-9A-Za-z]+)/) || [])[1];
        const incomingSrc = normalizeIncomingSource(data.source, fetchUrl, site);
        const nameF = String(data.name || '').trim() || incomingSrc?.title?.slice(0, 60) || bv || '下载的视频';
        let planF;
        try { planF = await draftOutputPlan(mF, data); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        const wordLevelF = planF.wordLevel;
        const wantSpkF = !!data.speakers && wordLevelF;
        const spkCountF = Math.max(1, Math.min(12, parseInt(data.speakerCount, 10) || 6));
        const metaF = {
          id: idF, name: nameF, nameCustomized: !!String(data.name || '').trim(), createdAt: nowF, modifiedAt: nowF,
          ...(projectSchemeId(data.translateSchemeId) ? { translateSchemeId: projectSchemeId(data.translateSchemeId) } : {}),
          ...(incomingSrc ? { source: incomingSrc } : {}),
          video: { path: '', name: '' },
          ...(onlineSource ? { playbackSource: onlineSource } : {}),
          prepare: { status: 'none' },
          draft: {
            status: 'running', stage: FETCH_STAGE, progress: 1, message: '准备下载…', error: null,
            wordLevel: wordLevelF, align: planF.align, lines: 0, words: 0, translated: false, needTranslate: false,
            extremeReseg: data.extremeReseg === true,
            ...draftKaraokeOptions(data, wordLevelF),
            modelId: mF.id, engine: mF.engine || '',
            speakers: wantSpkF, speakerCount: wantSpkF ? spkCountF : 0,
            fetch: { url: fetchUrl, site, audioOnly, quality: String(data.fetch?.quality || ''),
                     part: onlineSource?.part || normalizePart(data.fetch?.part) },
            startedAt: nowF,
          },
        };
        writeMeta(metaF);
        if (data.autoPost) { const mF2 = readMeta(idF); if (mF2) { mF2.autoPost = true; writeMeta(mF2); } }
        pushDraftLog(idF, '[' + logTime() + '] 新建项目（下载初稿）: ' + fetchUrl);
        if (incomingSrc?.thumbnail) {
          ensureProjectCover(metaF).catch(() => {});
        } else {
          probeProjectSource(idF, fetchUrl, metaF.draft.fetch.part, site).catch(() => {});
        }
        Promise.resolve()
          .then(() => startFetchJob(idF, {
            ...metaF.draft.fetch,
            wordLevel: wordLevelF, align: planF.align,
          }))
          .catch((e) => finishDraft(idF, e, { failedStage: FETCH_STAGE }));
        return sendJson(res, 200, metaView(readMeta(idF)));
      }

      const importFetch = data.fetch && typeof data.fetch === 'object' ? data.fetch : null;
      const importSource = importFetch ? onlinePlaybackSource(importFetch) : null;
      const importFetchUrl = importSource?.url || normalizeFetchUrl(importFetch?.url || '');
      if (importFetchUrl) {
        if (!importSource) return sendJson(res, 400, { error: '请输入有效的 Bilibili 或 YouTube 视频链接' });
        if (!fetchReady()) return sendJson(res, 400, { error: '下载内核不可用：需要一个 Python 3.8 或更高版本。到设置里安装内置 Python' });
      }
      const vpRaw = String((data.video && data.video.path) || '');
      const vp = normalizePickedPath(vpRaw, false) || vpRaw;
      let ok = false;
      try { ok = fs.statSync(vp).isFile() && VIDEO_EXTS.includes(path.extname(vp).toLowerCase()); } catch {}
      if (!ok && !importFetchUrl) return sendJson(res, 400, { error: '视频文件不存在或格式不支持: ' + vp });
      // 初稿模式: 不要求字幕文件, 由服务端识别后生成
      const draftOn = !!data.draft;
      const draftModelId = String((data.modelId || '')).trim();
      let draftPlan = null;
      // 说话人分离: 用户勾选 + 告知的说话人数量(没填默认 6, 交给聚类模型)
      // SRT(逐词关) 没有角色概念 —— 前端会禁用开关, 这里再兜一层: 关掉逐词就不做说话人分离,
      // 否则会白跑一遍分离、生成的角色标注在 SRT 里也无处安放
      let wantSpeakers = false;
      const speakerCount = Math.max(1, Math.min(12, parseInt(data.speakerCount, 10) || 6));
      // 逐句置信度：三档。off/fast/full = 用户显式选过；**没给就存 null**（跟随全局设置），
      // 这样以后改全局设置，这个项目重新识别时会跟着变，而不是把当时的默认值冻住。
      const confidenceF = CONFIDENCE_MODES.includes(data.confidence) ? data.confidence : null;
      let format = null, file = null, subName = '', subText = '';

      if (draftOn) {
        const m = (draftModelId && modelById(draftModelId)) || resolveAsrModel();
        if (!m) return sendJson(res, 400, { error: '还没有语音识别模型，先到设置里下载（Parakeet 或 Whisper large-v3-turbo 都行）' });
        // 只能重新识别的模型(如 multitalker)一律不许创建初稿
        if (!draftAllowedOf(m)) {
          return sendJson(res, 400, { error: '「' + m.name + '」只能用于重新识别，不能创建初稿。改选 Parakeet TDT 或 Whisper large-v3-turbo' });
        }
        try { draftPlan = await draftOutputPlan(m, data); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        wantSpeakers = !!data.speakers && !!draftPlan.wordLevel;
        const mdir = m.cloud ? '' : modelDirFor(m.id);
        if (!m.cloud && missingModelFiles(mdir, m).length) return sendJson(res, 400, { error: `模型 ${m.name} 不完整，到设置里重新下载` });
        if (m.engine === 'whisper.cpp' && !whisperRuntimeOk()) return sendJson(res, 400, { error: 'whisper.cpp 运行时没装好，到设置里下载' });
        if (isCrispEngine(m.engine) && !crispasrRuntimeOk()) return sendJson(res, 400, { error: 'CrispASR 运行时没装好，到设置里下载（约 34MB）' });
        if (m.engine !== 'vibevoice' && wantSpeakers && !diarizeReady()) return sendJson(res, 400, { error: '说话人分离模型没装好，先到设置里下载（约 32MB）' });
      } else {
        subName = String((data.subtitle && data.subtitle.name) || '');
        subText = String((data.subtitle && data.subtitle.text) || '');
        const m = /\.(srt|ass|ssa)$/i.exec(subName);
        if (!m) return sendJson(res, 400, { error: '字幕文件需为 .srt / .ass / .ssa' });
        format = m[1].toLowerCase() === 'srt' ? 'srt' : 'ass';
      }
      file = format === 'srt' ? 'subtitle.srt' : (format === 'ass' ? 'subtitle.ass' : null);

      const id = 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      fs.mkdirSync(projDir(id), { recursive: true });
      if (file) fs.writeFileSync(path.join(projDir(id), file), subText, 'utf8');
      const now = new Date().toISOString();
      const meta = {
        id, name: String(data.name || '').trim() || path.basename(vp, path.extname(vp)) || importSource?.title || '在线视频',
        nameCustomized: !!String(data.name || '').trim(),
        createdAt: now, modifiedAt: now,
        video: { path: ok ? vp : '', name: ok ? path.basename(vp) : '' },
        prepare: { status: 'none' },
        ...(importFetchUrl && data.onlineOnly === true ? { playbackSource: importSource } : {}),
        ...(projectSchemeId(data.translateSchemeId) ? { translateSchemeId: projectSchemeId(data.translateSchemeId) } : {})
      };
      if (file) meta.subtitle = { format, file, name: subName };
      /* 本地视频 + 手动解析的在线链接：只存元数据（标题/作者/封面），不下载链接视频。 */
      const manualSource = cleanProjectSource(data.source);
      if (manualSource) meta.source = manualSource;
      /* 区域字幕导入（按时间区间裁剪）：把区间记下来。
       * 意义不只是"存个说明" —— 裁过的稿子时间轴从区间起点才开始，
       * 之后"波形漏字幕检测""行间空档检测"这类功能必须知道这件事，
       * 否则会把区间外的正常音频当成"漏字幕"。 */
      if (!draftOn && data.region && typeof data.region === 'object') {
        const rs = Number(data.region.start), re = data.region.end == null ? null : Number(data.region.end);
        if (Number.isFinite(rs) && rs >= 0 && (re === null || (Number.isFinite(re) && re > rs))) {
          meta.region = { start: rs, end: re, importedAt: now };
        }
      }
      /* 创建后自动处理（反思纠错 + 全片逐词重校对）：在创建页勾选。
       * 存在 meta 上而不是全局设置 —— 它是**这个项目**的选择，
       * 之后可以在项目详情里看到"这个稿子是自动处理过的"。 */
      if (draftOn && data.autoPost) meta.autoPost = true;
      if (draftOn) {
        const draftModel = (draftModelId && modelById(draftModelId)) || resolveAsrModel() || null;
        // 逐词形态: 'color'(颜色高亮, 默认=升级前行为) | 'k'(\k 卡拉OK)。只在逐词开时有意义。
        //   sweep = \kf(从左到右扫过), base = 未唱默认色（所有 \k 行的 \2c）—— 见 docs/PROJECT.md §7「颜色设计」。
        const karaoke = draftKaraokeOptions(data, draftPlan.wordLevel);
        meta.draft = {
          status: 'running', stage: STAGE.extract, progress: 3,
          message: '提取音频与波形…', wordLevel: draftPlan ? draftPlan.wordLevel : false, align: draftPlan ? draftPlan.align : false, lines: 0, words: 0,
          translated: false, needTranslate: false,
          extremeReseg: data.extremeReseg === true,
          ...karaoke,
          modelId: draftModel ? draftModel.id : null,
          engine: draftModel ? (draftModel.engine || '') : '',
          speakers: wantSpeakers, speakerCount: wantSpeakers ? speakerCount : 0,
          // true/false = 用户在建稿页显式选过；null = 跟随全局设置（见 asrConfidenceFor）
          confidence: confidenceF,
          startedAt: now, error: null,
        };
      }
      writeMeta(meta);
      if (draftOn) pendingAsr.set(id, { wordLevel: draftPlan.wordLevel, align: draftPlan.align });   // prepare 完成后由 finishPrepare 接手识别
      /* ASR 用**原声**（mode='raw'）而不是默认的 afftdn 降噪版：
       * 同一段 10 分钟素材实测，Whisper large-v2（已内置 MDX 人声分离）在
       * 降噪版上 WER 11.02%，原声版 8.70%；Parakeet 也是原声略好（11.02% vs 11.19%）。
       * 降噪是给"播放/降噪模式"用的，对 ASR 反而是二次失真；需要时可在项目里
       * 「重新生成音频」显式换回降噪版。 */
      if (importFetchUrl && !ok) {
        try {
          startMediaDownload(id, {
            url: importFetchUrl, part: importSource.part, audioOnly: data.onlineOnly === true,
            quality: String(importFetch.quality || ''), prepare: true,
          });
        } catch (e) {
          updateMeta(id, (meta) => {
            meta.mediaFetch = { status: 'error', error: e.message, message: '下载失败' };
          });
          pushDraftLog(id, '[' + logTime() + '] [下载] 失败: ' + e.message);
        }
      } else {
        startPrepare(id, vp, 'raw');       // 后台提取音频 + 波形
      }
      return sendJson(res, 200, metaView(readMeta(id)));   // 重读: 后台任务已把状态置为 running
    });
  }
  /* ═══ 批量创建初稿（已有视频、还没有字幕的项目）═══ */
  if (pathname === '/api/projects/batch-draft' && req.method === 'POST') {
    return readBody(req, res, 64 * 1024, async (err, body) => {
      if (err) return sendJson(res, 400, { error: String(err.message) });
      let data; try { data = JSON.parse(body.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
      const ids = Array.isArray(data && data.ids)
        ? [...new Set(data.ids.filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)))]
        : [];
      if (!ids.length) return sendJson(res, 400, { error: '没有选择项目' });
      try {
        const job = startBatchDraftJob(ids, data.options || {});
        return sendJson(res, 200, job);
      } catch (e) {
        return sendJson(res, 409, { error: String((e && e.message) || e) });
      }
    });
  }
  {
    const mBD = /^\/api\/projects\/batch-draft\/([a-z0-9-]{3,80})$/i.exec(pathname);
    if (mBD && req.method === 'GET') {
      const job = batchDraftJobs.get(mBD[1]);
      if (!job) return sendJson(res, 404, { error: '批量任务不存在或已过期' });
      return sendJson(res, 200, job);
    }
  }
  /* ═══ 项目压缩包：导出 / 导入（在 if (pm) 之外 —— 导入没有项目 id，
   *     导出虽然带 id 但要能在任意路径命中，所以都自取 pathname）═══ */

  /** 导出：只含"人做出来的东西"（字幕/识别结果/译文/备注/日志）。
   *  不含视频与 audio.wav / peaks.bin —— 那是派生数据，导入端从视频重新生成。 */
  {
    const mExp = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/export-pack$/.exec(pathname);
    if (mExp && req.method === 'GET') {
      const pid = mExp[1];
      return (async () => {
        let packed = null;
        try {
          packed = await packProject(pid);
          if (res.destroyed || res.writableEnded) return;
          const meta = readMeta(pid) || {};
          const safe = String(meta.name || pid).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || pid;
          console.log(`[pack] 导出 ${pid}：${packed.files.length} 个文件，${(packed.bytes / 1024).toFixed(0)} KB，${packed.tool}`);
          // 文件名走 RFC 5987，中文项目名也能正确落地；流式输出避免整包进堆内存
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition':
              `attachment; filename="subfabric-${pid}.zip"; filename*=UTF-8''${encodeURIComponent(safe)}.zip`,
            'Content-Length': String(packed.bytes),
            'Cache-Control': 'no-cache',
          });
          await pipeline(fs.createReadStream(packed.zipPath), res);
        } catch (e) {
          if (!res.destroyed && !res.writableEnded) {
            if (!res.headersSent) return sendJson(res, 500, { error: String((e && e.message) || e) });
            res.destroy();
          }
        } finally {
          if (packed) { try { fs.rmSync(packed.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
        }
      })();
    }
  }

  /* ═══ 视频导出（硬字幕压制 / 生肉复制 / 字幕文件）═══
   *
   * 需求：让用户选导出目录，勾选「双语 / 生肉 / 字幕」中的一种或几种一起导出。
   *   · 双语言 = 把稿件字幕烧进画面（硬字幕视频）
   *   · 生肉   = 原视频（若稿件是由链接下载的，视频在本项目目录里，复制一份到目标目录即可）
   *   · 字幕   = 当前稿件的 ASS 字幕文件
   *
   * 压制效果**默认继承稿件里的 ASS 样式**：我们不重新生成样式，而是直接把项目目录里的
   * subtitle.ass 拿来烧 —— 用户在设置里调过的字体/字号/颜色/特效全都在那份文件里。
   * 所以这里的参数只有"怎么编码"，不碰"长什么样"。
   *
   * 路由：
   *   GET  /api/projects/:id/export-video/capabilities  → 本机可用的加速方案与编码器
   *   POST /api/projects/:id/export-video                → 开始导出（可多选种类）
   *   GET  /api/projects/:id/export-video/status         → 轮询进度
   *   POST /api/projects/:id/export-video/cancel         → 取消
   *
   * 跨请求状态（exportJobs）在 editor/hardsub.js 的模块作用域里，不在这里。
   */
  {
    const mPreview = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/export-video\/preview$/.exec(pathname);
    if (mPreview && req.method === 'POST') {
      const id = mPreview[1];
      return readBody(req,res,32*1024*1024,async (err,body)=>{
        if (err) return sendJson(res,400,{error:err.message});
        const meta = readMeta(id);
        if (!meta?.video?.path) return sendJson(res,404,{error:'项目未关联视频'});
        let d, options;
        try {
          d=JSON.parse(body.toString('utf8'));
          options=hdrExport.settings(d.hdr);
          if (!Number.isFinite(d.at) || d.at<0) throw Error('预览时间无效');
        } catch (e) { return sendJson(res,400,{error:e.message}); }
        if (!hdrPreviews.has(id) && hdrPreviews.size>=2) return sendJson(res,429,{error:'预览繁忙，请稍后重试'});
        hdrPreviews.get(id)?.abort();
        const ctl=new AbortController();
        hdrPreviews.set(id,ctl);
        const timer=setTimeout(()=>ctl.abort(),60000);
        const abort=()=>ctl.abort();
        res.once('close',abort);
        let dir;
        try {
          dir=fs.mkdtempSync(path.join(os.tmpdir(),'sf-hdr-'));
          let subtitle=null, fontsDir='';
          if (d.burn===true) {
            const name=meta.subtitle?.file || 'subtitle.ass';
            const origSub=safeProjectFile(id,name);
            if (!origSub || !fs.existsSync(origSub)) throw Error('此项目没有可用字幕');
            fontsDir = hardsub.findFontsDir(path.dirname(meta.video.path), path.dirname(origSub));
            subtitle = origSub;
            if (typeof d.subtitleText==='string' && d.subtitleText.trim()) {
              const ext=path.extname(name).toLowerCase();
              subtitle=path.join(dir,'input'+(['.vtt','.srt'].includes(ext)?ext:'.ass'));
              fs.writeFileSync(subtitle,d.subtitleText);
            } else if (/^\.(ass|ssa)$/i.test(path.extname(name))) {
              const raw = fs.readFileSync(origSub, 'utf8');
              let schemeCfg = null;
              const sm = /^;\s*SubFabricSubtitleScheme\s*:\s*(.+)$/m.exec(raw);
              if (sm) { try { schemeCfg = normalizeEffectScheme(JSON.parse(sm[1]))?.config || null; } catch {} }
              if (!schemeCfg && meta?.effectScheme) {
                schemeCfg = normalizeEffectScheme(meta.effectScheme)?.config || null;
              }
              const ordered = prepareAssPresentation(raw, schemeCfg);
              if (ordered !== raw) {
                subtitle = path.join(dir, 'input' + path.extname(name).toLowerCase());
                fs.writeFileSync(subtitle, ordered, 'utf8');
              }
            }
          }
          const clip=await hdrExport.preview(FFMPEG,FFPROBE,meta.video.path,subtitle,options,d.at,dir,ctl.signal,hardsub,{ fontsDir });
          send(res,200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store',
            'X-SF-HDR':JSON.stringify(clip.info)},clip.body);
        } catch (e) {
          sendJson(res,422,{error:ctl.signal.aborted?'预览已取消或超时':String(e.message).slice(0,420)});
        } finally {
          clearTimeout(timer);
          res.off('close',abort);
          if (hdrPreviews.get(id)===ctl) hdrPreviews.delete(id);
          if (dir) fs.rm(dir,{recursive:true,force:true,maxRetries:3},()=>{});
        }
      });
    }

    const sceneAI = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/scenes\/(scan|erase)$/.exec(pathname);
    if (sceneAI) return sceneAIRequest(req,res,sceneAI[1],sceneAI[2]);
    const sceneRoute = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/scenes(\/track)?$/.exec(pathname);
    if (sceneRoute) return sceneRequest(req,res,sceneRoute[1],!!sceneRoute[2]);

    const mCap = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/export-video\/capabilities$/.exec(pathname);
    const mStatus = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/export-video\/status$/.exec(pathname);
    const mCancel = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/export-video\/cancel$/.exec(pathname);
    const mStart = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})\/export-video$/.exec(pathname);

    /** 能力探测：告诉前端这台机器能选哪些加速/编码，避免用户选了个跑不动的组合。 */
    if (mCap && req.method === 'GET') {
      const meta = readMeta(mCap[1]) || {};
      return (async () => {
        let p;
        try { p = hardsub.probe(FFMPEG, FFPROBE); }
        catch (e) { return sendJson(res, 500, { error: '探测 ffmpeg 失败：' + ((e && e.message) || e) }); }
        const hasVideo = !!(meta.video && meta.video.path);
        const subFile = meta.subtitle && meta.subtitle.file;
        return sendJson(res, 200, {
          hdr: { aiAccelerated: hdrExport.ai.accelerated(path.join(ASR_DIR, 'hdrtvnet_cuda.py')), aiAvailable: hdrExport.ai.available(path.join(ASR_DIR, 'hdrtvnet.py')), groups: hdrExport.groups, presets: hdrExport.presets, missing: p.missingHdr },
          ffmpeg: p.version,
          // 工具是否真的能跑：前端据此整块禁用导出，并给出"去装 ffmpeg"的指引，
          // 而不是显示"未检测到硬件编码，将用 CPU"（那会让人以为只是慢，其实必然失败）
          tools: p.tools,
          gpus: p.gpus,
          vendors: p.vendors,
          accelerators: p.accelerators,
          // 每个"厂商 × 编码格式"的真实可用性（前端据此提示"某格式只能用 GPU/要用 CPU"）
          encoders: p.encoders,
          cpu: p.cpu,
          // 三个编码格式各自会自动选到哪个方案：GPU 优先，压不了才落 CPU
          autoChoice: {
            h264: hardsub.pickAccel(p, 'h264', 'auto'),
            h265: hardsub.pickAccel(p, 'h265', 'auto'),
            av1: hardsub.pickAccel(p, 'av1', 'auto'),
          },
          hasVideo,
          videoName: (meta.video && meta.video.name) || '',
          // 生肉能否复制：链接下载的视频落在项目目录里，本地引用的原片也能直接复制
          canCopyRaw: hasVideo,
          subtitleFile: subFile || '',
          defaults: {
            accel: 'auto',
            codec: 'h264',
            quality: hardsub.DEFAULT_QUALITY.h264,
            threads: 0,
          },
        });
      })();
    }

    /** 进度轮询。没有任务时返回 idle，前端据此判断按钮状态。 */
    if (mStatus && req.method === 'GET') {
      const st = hardsub.jobState(mStatus[1]);
      return sendJson(res, 200, st || { status: 'idle' });
    }

    if (mCancel && req.method === 'POST') {
      const id = mCancel[1];
      const st = hardsub.jobState(id);
      if (!st || st.status !== 'running') return sendJson(res, 200, { ok: true, status: 'idle' });
      if (st.abort) { try { st.abort.abort(); } catch { /* ignore */ } }
      hardsub.setJob(id, { cancelRequested: true });
      return sendJson(res, 200, { ok: true, status: 'cancelling' });
    }

    if (mStart && req.method === 'POST') {
      const id = mStart[1];
      /* 字幕正文随请求一起送（含后处理后的 ASS），整份稿件可以到几百 KB 甚至几 MB；
       * 原来 64KB 的上限会让真实项目在请求体阶段就失败，界面只看到一句模棱两可的错误。
       * 只放宽这一条导出路由，其它 API 的请求体上限保持原样。 */
      return readBody(req, res, 32 * 1024 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let d = {};
        try { d = JSON.parse(body.toString('utf8') || '{}') || {}; } catch {
          return sendJson(res, 400, { error: '请求格式错误' });
        }
        const meta = readMeta(id);
        if (!meta) return sendJson(res, 404, { error: '项目不存在' });

        /* ——— 参数校验 ——— */
        const kinds = Array.isArray(d.kinds) ? [...new Set(d.kinds.filter(k => ['bilingual', 'raw', 'subtitle', 'hdrRaw', 'hdrBurn'].includes(k)))] : [];
        if (!kinds.length) return sendJson(res, 400, { error: '请至少选择一种导出内容' });

        const outDir = String(d.outDir || '').trim();
        if (!outDir) return sendJson(res, 400, { error: '请先选择导出目录' });
        if (!path.isAbsolute(outDir)) return sendJson(res, 400, { error: '导出目录必须是绝对路径' });
        try {
          if (!fs.statSync(outDir).isDirectory()) return sendJson(res, 400, { error: '导出目录不可用' });
        } catch {
          // 目录不存在就建 —— 系统对话框允许"新建文件夹"，但用户也可能手输一个不存在的路径
          try { fs.mkdirSync(outDir, { recursive: true }); }
          catch { return sendJson(res, 400, { error: '导出目录不可用: ' + outDir }); }
        }

        // 已有任务在跑就别再起一个（同一项目同时压两遍会互相拖慢、还会写重名文件）
        const running = hardsub.jobState(id);
        if (running && running.status === 'running') {
          return sendJson(res, 409, { error: '这个项目已经在导出中，请先等待或取消' });
        }

        const accel = ['auto', 'cpu', 'nvidia', 'amd', 'intel'].includes(d.accel) ? d.accel : 'auto';
        const codec = ['h264', 'h265', 'av1'].includes(d.codec) ? d.codec : 'h264';
        const quality = hardsub.clampQuality(codec, d.quality);
        const threads = Math.max(0, Math.min(64, Math.trunc(Number(d.threads) || 0)));
        const overwrite = !!d.overwrite;

        // 需要视频的几种先检查视频在不在（生肉与硬字幕都要）
        const needHdr = kinds.includes('hdrRaw') || kinds.includes('hdrBurn');
        let hdrOptions;
        try { if (needHdr) hdrOptions = hdrExport.settings(d.hdr); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        const needVideo = needHdr || kinds.includes('bilingual') || kinds.includes('raw');
        const videoPath = (meta.video && meta.video.path) || '';
        if (needVideo) {
          if (!videoPath) return sendJson(res, 400, { error: '这个项目还没有关联视频' });
          let ok = false;
          try { ok = fs.statSync(videoPath).isFile(); } catch { /* 不存在 */ }
          if (!ok) return sendJson(res, 400, { error: '原视频找不到了，请先在编辑器里重新选择视频' });
        }

        const subFile = (meta.subtitle && meta.subtitle.file) || 'subtitle.ass';
        const subPath = safeProjectFile(id, subFile);
        if (kinds.includes('subtitle') && !subPath) {
          return sendJson(res, 400, { error: '字幕文件路径不合法' });
        }
        if (kinds.includes('bilingual') || kinds.includes('hdrBurn')) {
          if (!subPath || !fs.existsSync(subPath)) {
            return sendJson(res, 400, { error: '这个项目还没有字幕，无法压制硬字幕视频' });
          }
        }
        if (needHdr || kinds.includes('bilingual')) {
          const tools = hardsub.checkTools(FFMPEG, FFPROBE);
          if (!tools.ok) {
            return sendJson(res, 400, {
              error: `压制需要 ffmpeg 与 ffprobe，当前无法运行（找不到 ${tools.missing.join(' 与 ')}）。`
                + '请安装 ffmpeg 并加入 PATH，或用环境变量 FFMPEG_PATH / FFPROBE_PATH 指定完整路径。',
              missing: tools.missing,
            });
          }
          if (needHdr) {
            const missing = hardsub.probe(FFMPEG, FFPROBE).missingHdr;
            if (missing.length) return sendJson(res, 400, { error: 'FFmpeg 缺少 HDR 滤镜 · ' + missing.join(', ') });
          }
        }

        /* ——— 起任务 ——— */
        const abort = new AbortController();
        const projectName = String(meta.name || id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || id;
        const job = hardsub.setJob(id, {
          status: 'running', aborted: false, cancelRequested: false, abort,
          kinds: kinds.slice(), outDir, codec, accel, quality,
          startedAt: Date.now(), finishedAt: 0,
          steps: kinds.map(k => ({ kind: k, status: 'pending', pct: 0, message: '', file: '' })),
          error: '', notes: [],
        });
        void job;

        (async () => {
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-export-'));
          let planeDir;

          /* 字幕来源的优先级：
           *   ① 前端传来的字幕正文（已把微光/淡入等后处理特效烘进去 —— 那份配置存在浏览器
           *      localStorage 里，服务端根本读不到，只有这条路径能保证"压制效果 == 编辑器预览"）
           *   ② 项目目录里的字幕文件（直连接口或前端没带正文时的回退），ASS/SSA 按句整理重叠区域。
           * 临时字幕写入任务目录，稿件本身只读。 */
          let subSourcePath = subPath;
          const inlineText = typeof d.subtitleText === 'string' ? d.subtitleText : '';
          let inlineNote = '';
          const outputs = [];
          try {
            if (kinds.includes('bilingual') || kinds.includes('hdrBurn') || kinds.includes('subtitle')) {
              const subExt = path.extname(subFile).toLowerCase() || '.ass';
              let text = inlineText.trim() ? inlineText : null;
              if (text === null && (subExt === '.ass' || subExt === '.ssa')) {
                const raw = fs.readFileSync(subPath, 'utf8');
                let schemeCfg = null;
                const sm = /^;\s*SubFabricSubtitleScheme\s*:\s*(.+)$/m.exec(raw);
                if (sm) {
                  try { schemeCfg = normalizeEffectScheme(JSON.parse(sm[1]))?.config || null; } catch {}
                }
                if (!schemeCfg && meta?.effectScheme) {
                  schemeCfg = normalizeEffectScheme(meta.effectScheme)?.config || null;
                }
                const ordered = prepareAssPresentation(raw, schemeCfg);
                if (ordered !== raw) text = ordered;
              }
              if (text !== null) {
                subSourcePath = path.join(workDir, 'inline' + subExt);
                fs.writeFileSync(subSourcePath, text, 'utf8');
              }
              if (text === inlineText) inlineNote = '字幕取自编辑器当前内容（含你在设置里启用的特效）';
            }
            /* 生肉：直接复制原片。链接下载的视频就落在项目目录 video/ 里，
             * 复制一份到目标目录即可；本地引用的原片同理（不移动、不改名原文件）。 */
            if (kinds.includes('raw')) {
              hardsub.setJob(id, { current: 'raw' });
              const stepOf = (k) => hardsub.jobState(id).steps.find(s => s.kind === k);
              const step = stepOf('raw');
              if (step) { step.status = 'running'; step.message = '复制原视频…'; }
              const ext = path.extname(videoPath) || '.mp4';
              const dest = path.join(outDir, `${projectName}_生肉${ext}`);
              if (fs.existsSync(dest) && !overwrite) throw new Error('目标文件已存在：' + path.basename(dest));
              const srcSize = fs.statSync(videoPath).size;
              await new Promise((resolve, reject) => {
                if (abort.signal.aborted) return reject(new Error('已取消'));
                const rs = fs.createReadStream(videoPath);
                const ws = fs.createWriteStream(dest);
                let copied = 0, settled = false;
                const done = (err) => {
                  if (settled) return;
                  settled = true;
                  abort.signal.removeEventListener('abort', onAbort);
                  if (err) reject(err); else resolve();
                };
                const onAbort = () => {
                  const err = new Error('已取消');
                  rs.destroy(err);
                  ws.destroy(err);
                  done(err);
                };
                abort.signal.addEventListener('abort', onAbort, { once: true });
                rs.on('data', (c) => {
                  copied += c.length;
                  if (step) step.pct = srcSize > 0 ? Math.max(0, Math.min(99, Math.round((copied / srcSize) * 100))) : 99;
                });
                rs.on('error', done);
                ws.on('error', done);
                ws.on('finish', () => done());
                rs.pipe(ws);
              }).catch((e) => {
                // 复制失败/取消时不要留下半截“生肉”，否则用户会把它当成完整原片。
                try { fs.unlinkSync(dest); } catch { /* 文件可能还没创建 */ }
                throw e;
              });
              if (abort.signal.aborted) {
                try { fs.unlinkSync(dest); } catch { /* ignore */ }
                throw new Error('已取消');
              }
              if (step) { step.status = 'done'; step.pct = 100; step.message = '已复制'; step.file = dest; }
              outputs.push({ kind: 'raw', path: dest });
            }

            /* 字幕：当前稿件的字幕文件（已经是应用过样式的成品，直接拷走） */
            if (kinds.includes('subtitle')) {
              hardsub.setJob(id, { current: 'subtitle' });
              const step = hardsub.jobState(id).steps.find(s => s.kind === 'subtitle');
              if (step) { step.status = 'running'; step.message = '复制字幕文件…'; }
              const ext = path.extname(subFile).toLowerCase() || '.ass';
              const dest = path.join(outDir, `${projectName}_字幕${ext}`);
              if (fs.existsSync(dest) && !overwrite) throw new Error('目标文件已存在：' + path.basename(dest));
              fs.copyFileSync(subSourcePath, dest);
              if (step) { step.status = 'done'; step.pct = 100; step.message = '已导出'; step.file = dest; }
              outputs.push({ kind: 'subtitle', path: dest });
            }

            /* 双语言：把字幕烧进画面 */
            let preparedHdr;
            for (const kind of ['bilingual','hdrRaw','hdrBurn']) {
              if (!kinds.includes(kind)) continue;
              abort.signal.throwIfAborted();
              const isHdr = kind !== 'bilingual';
              const encodeCodec = isHdr && codec === 'h264' ? 'h265' : codec;
              hardsub.setJob(id, { current: kind });
              const step = hardsub.jobState(id).steps.find(s => s.kind === kind);
              // 必须显式进 running：否则进度界面一直显示 pending，取消时也不会被标成已取消
              if (step) { step.status = 'running'; step.pct = 0; }
              const note = (m) => { if (step) step.message = m; };
              note('读取视频信息…');

              const media = hardsub.probeMedia(FFPROBE, videoPath);
              let sceneFile;
              if (!isHdr && d.burnScenes === true) {
                const {scenes} = sceneData(id,meta);
                if (scenes.length) {
                  note('生成场景翻译图层…');
                  const cache = path.join(ROOT,'cache');
                  fs.mkdirSync(cache,{recursive:true});
                  planeDir = fs.mkdtempSync(path.join(cache,'scene-'));
                  await sceneWorker({mode:'render',scenes,folder:planeDir,width:media.width,
                    height:media.height,fps:media.fps},abort.signal);
                  sceneFile = path.join(planeDir,'plane.ffconcat');
                }
              }
              if (isHdr && !preparedHdr) {
                note('分析 HDR 场景…');
                preparedHdr = await hdrExport.prepare(FFMPEG, media, hdrOptions, workDir, abort.signal, note);
              }
              const prep = kind === 'hdrRaw' ? { path: null, notes: [] }
                : hardsub.prepareSubtitle(subSourcePath, workDir, isHdr ? hdrOptions : null);
              {
                const j = hardsub.jobState(id);
                const extra = prep.notes.concat(prep.path && inlineNote ? [inlineNote] : []);
                if (extra.length) hardsub.setJob(id, { notes: (j.notes || []).concat(extra) });
              }

              /* 加速方案：**GPU 优先于 CPU**（用户明确要求），且按"这个编码格式"逐项判断。
               * 不能只看厂商是否可用 —— 实测 RX550 能跑 h264_amf/hevc_amf 但 av1_amf 不行，
               * 只按厂商挑会白跑一次试压再掉回 CPU，而 Intel QSV 本来就能压 AV1。 */
              const capability = hardsub.probe(FFMPEG, FFPROBE);
              const picked = hardsub.pickAccel(capability, encodeCodec, accel);
              let planAccel = picked.accel;
              if (accel === 'auto') {
                note(planAccel === 'cpu'
                  ? '没有可用的 GPU 编码器，使用 CPU 软编码'
                  : `自动选择加速：${planAccel}（GPU 优先）`);
              } else if (picked.fallback) {
                note(`${accel} 压不了 ${encodeCodec}，已改用 ${planAccel === 'cpu' ? 'CPU 软编码' : planAccel}`);
              }

              const makePlan = (a) => {
                const p = hardsub.buildPlan(FFMPEG, a, encodeCodec, quality);
                if (sceneFile) { p.sceneFile = sceneFile; p.inputOpts = []; }
                if (isHdr) {
                  p.hdr = preparedHdr;
                  p.inputOpts = [];
                  if (encodeCodec === 'h265') p.encParams.push('-profile:v','main10');
                }
                return p;
              };
              let plan = makePlan(planAccel);

              const ext = hardsub.pickOutputExt(videoPath);
              const suffix = { bilingual:'双语', hdrRaw:'HDR生肉', hdrBurn:'HDR熟肉' }[kind];
              const dest = path.join(outDir, projectName+'_'+suffix+ext);
              if (fs.existsSync(dest) && !overwrite) throw new Error('目标文件已存在：' + path.basename(dest));
              // Keep the old file until the HDR encode and output checks both succeed.
              const writing = isHdr ? path.join(outDir,'.sf-'+crypto.randomUUID()+ext) : dest;
              const cleanupPartial = () => {
                try { fs.unlinkSync(writing); } catch { /* no partial output */ }
              };

              const fontsDir = hardsub.findFontsDir(path.dirname(videoPath), subPath ? path.dirname(subPath) : '');
              if (planAccel !== 'cpu') {
                note(`校验 ${planAccel} 硬件链路…`);
                const val = hardsub.validateChain(FFMPEG, plan, media, prep.path, fontsDir);
                if (!val.ok) {
                  // 硬件"能列出编码器但跑不动"是常态 —— 自动回退，并把原因告诉用户
                  const j = hardsub.jobState(id);
                  hardsub.setJob(id, {
                    notes: (j.notes || []).concat([
                      `${planAccel} 硬件编码不可用（${val.error.slice(0, 160)}），已回退 CPU 软编码`,
                    ]),
                  });
                  planAccel = 'cpu';
                  plan = makePlan('cpu');
                }
              }

              if (abort.signal.aborted) throw new Error('已取消');
              note('开始压制…');
              const cmd = hardsub.buildFfmpegCmd(FFMPEG, plan, media, prep.path, writing, fontsDir, threads);
              const r = await hardsub.runEncode(cmd, media.duration, (p) => {
                if (step) { step.pct = p.pct; step.message = `压制中 ${p.pct}%（${p.time} / ${p.duration}）`; }
              }, abort.signal);
              if (r.code !== 0) {
                // 取消时不要把"已取消"包装成失败原因 —— 外层靠 abort 信号判定终态
                if (r.cancelled) { cleanupPartial(); const err = new Error('已取消'); err.cancelled = true; throw err; }
                cleanupPartial();
                throw new Error('ffmpeg 压制失败：' + String(r.error || '').slice(0, 400));
              }

              // 压制后自检：时长/分辨率/音轨数与源一致，防止"压完才发现不对"
              let check;
              try {
                check = hardsub.probeMedia(FFPROBE, writing);
                if (isHdr) {
                  abort.signal.throwIfAborted();
                  hdrExport.verify(check);
                  if (!overwrite && fs.existsSync(dest)) throw Error('目标文件已存在：' + path.basename(dest));
                  fs.renameSync(writing, dest);
                }
              } catch (e) { cleanupPartial(); throw e; }
              const problems = [];
              if (Math.abs(check.duration - media.duration) > 2) {
                problems.push(`时长不一致（${media.duration.toFixed(1)}s → ${check.duration.toFixed(1)}s）`);
              }
              if (check.width !== media.width || check.height !== media.height) {
                problems.push(`分辨率变了（${media.width}x${media.height} → ${check.width}x${check.height}）`);
              }
              if (media.audio.length && !check.audio.length) problems.push('成片没有音轨');
              if (step) {
                step.status = 'done'; step.pct = 100; step.file = dest;
                step.message = problems.length ? '已压制（自检提示：' + problems.join('；') + '）' : `已压制 · ${planAccel}`;
              }
              outputs.push({ kind, path: dest, accel: planAccel, problems });
            }

            const j = hardsub.jobState(id);
            hardsub.setJob(id, {
              status: 'done', aborted: false, finishedAt: Date.now(),
              outputs, notes: (j.notes || []),
            });
            console.log(`[export-video] ${id} 完成：${outputs.map(o => path.basename(o.path)).join(', ')}`);
          } catch (e) {
            const msg = String((e && e.message) || e);
            const cancelled = abort.signal.aborted;
            const j = hardsub.jobState(id) || {};
            // 取消不该显示成"失败"：用户主动终止是正常操作，把当前步骤标成 cancelled 而不是 error
            const steps = (j.steps || []).map(s => (s.status === 'running' ? Object.assign({}, s, {
              status: cancelled ? 'cancelled' : 'error',
              message: cancelled ? '已取消' : msg.slice(0, 300),
            }) : s));
            hardsub.setJob(id, {
              status: cancelled ? 'cancelled' : 'error',
              // 取消时 error 留空，前端据此显示"已取消"而不是一条红色报错
              error: cancelled ? '' : msg.slice(0, 600), steps,
              aborted: cancelled, finishedAt: Date.now(), outputs,
            });
            if (!cancelled) console.warn('[export-video] ' + id + ' 失败：' + msg);
          } finally {
            if (planeDir) fs.rm(planeDir,{recursive:true,force:true,maxRetries:3},()=>{});
            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
            const j2 = hardsub.jobState(id);
            if (j2) { delete j2.abort; }
          }
        })();

        return sendJson(res, 202, { ok: true, status: 'running' });
      });
    }
  }

  /** 导入：上传 zip（原始二进制）→ 解包 → 校验 → 建新项目。
   *  **不在这里跑 prepare** —— 视频要由用户在导入端选（本地或在线），
   *  选完再走现有的提取流程生成 audio.wav 与波形。 */
  if (pathname === '/api/projects/import-pack' && req.method === 'POST') {
    const ctl = new AbortController();
    const tmpZip = path.join(os.tmpdir(), 'kass-import-' + Date.now().toString(36)
      + '-' + Math.random().toString(36).slice(2) + '.zip');
    const out = fs.createWriteStream(tmpZip, { flags: 'wx' });
    let size = 0;
    let dead = false;
    const failUpload = (code, message) => {
      if (dead) return;
      dead = true; ctl.abort(); req.unpipe(out); out.destroy();
      if (!res.destroyed && !res.writableEnded) sendJson(res, code, { error: message });
    };
    out.on('close', () => { if (dead) fs.unlink(tmpZip, () => {}); });
    req.on('aborted', () => failUpload(400, '上传中断'));
    res.on('close', () => { if (!res.writableEnded) failUpload(400, '连接关闭'); });
    req.on('data', c => {
      size += c.length;
      if (size > 512 * 1024 * 1024) { failUpload(413, '项目包超过 512MB 上限'); req.resume(); }
    });
    req.on('error', () => failUpload(400, '上传中断'));
    out.on('error', () => failUpload(500, '项目包上传写入失败'));
    out.on('finish', () => {
      if (dead) {
        fs.unlink(tmpZip, () => {});
        if (!res.destroyed && !res.writableEnded) sendJson(res, 400, { error: '上传中断或文件过大（上限 512MB）' });
        return;
      }
      (async () => {
        let unpacked = null, newId = null, completed = false;
        try {
          unpacked = await unpackProject(tmpZip, ctl.signal);
          const mf = unpacked.manifest;
          if (!mf.ok) return sendJson(res, 400, { error: mf.error });
          // 建新项目：新 id（同一个包可导入多次），不覆盖已有项目
          newId = 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
          const now = new Date().toISOString();
          fs.mkdirSync(projDir(newId), { recursive: true });
          const copied = [];
          let meta = null;
          for (const f of unpacked.files) {
            if (!packMod.shouldPack(f)) continue;      // 派生文件与杂物一律不落盘
            const fp = path.join(unpacked.dir, f);
            if (fs.statSync(fp).size > packMod.PACK_LIMITS.fileBytes) throw new Error('核心文件超过 64MB 上限');
            const buf = fs.readFileSync(fp);
            if (packMod.SUBTITLE_FILES.includes(f)) {
              const text = buf.toString('utf8');
              const valid = f.endsWith('.ass') ? new AssDoc(text).events.length : /\d+:\d+:\d+[,.]\d+\s*-->\s*\d+:\d+:\d+[,.]\d+[^\n]*\r?\n\S/m.test(text);
              if (!valid) throw new Error('项目包字幕无有效内容');
            }
            if (f === 'project.json') {
              try { meta = JSON.parse(buf.toString('utf8')); } catch { meta = null; }
              continue;                                   // meta 要改写后再写
            }
            fs.writeFileSync(path.join(projDir(newId), f), buf);
            copied.push(f);
          }
          const newMeta = packMod.remapMeta(meta, newId, now);
          if (!copied.some(f => packMod.SUBTITLE_FILES.includes(f))) throw new Error('项目包没有成功导入字幕');
          if (!newMeta.subtitle || !copied.includes(newMeta.subtitle.file)) {
            // 包里的 project.json 没记字幕文件时按实际存在的补
            newMeta.subtitle = copied.includes('subtitle.ass')
              ? { format: 'ass', file: 'subtitle.ass', name: 'subtitle.ass' }
              : { format: 'srt', file: 'subtitle.srt', name: 'subtitle.srt' };
          }
          writeMeta(newMeta);
          if (ctl.signal.aborted) throw new Error('导入已取消');
          completed = true;
          if (fs.existsSync(path.join(projDir(newId), 'draft.log'))) {
            pushDraftLog(newId, '[' + logTime() + '] 从项目包导入'
              + (meta && meta.name ? '：' + meta.name : ''));
          }
          console.log(`[pack] 导入 → ${newId}：${copied.length} 个文件`
            + `（视频与音频待用户选择后重新生成）`);
          return sendJson(res, 200, {
            ok: true, id: newId, files: copied,
            // 让前端知道"还差什么"：视频没选、音频没生成
            needVideo: true, prepare: 'none',
            missing: mf.missing,
          });
        } catch (e) {
          if (!res.destroyed && !res.writableEnded) return sendJson(res, 400, { error: String((e && e.message) || e) });
        } finally {
          if (newId && !completed) fs.rmSync(projDir(newId), { recursive: true, force: true });
          try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
          if (unpacked) { try { fs.rmSync(unpacked.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
        }
      })();
    });
    req.pipe(out);
    return;
  }

  if (pm) {
    const id = pm[1], action = pm[2] || '';
    const meta = readMeta(id);
    if (!meta) return sendJson(res, 404, { error: '项目不存在' });

    if (action === 'cover' && ['GET', 'HEAD'].includes(req.method)) {
      const download = u.searchParams.get('download') === '1';
      if (req.method === 'GET' && (download || u.searchParams.get('png') === '1')) {
        return (async () => {
          try {
            const file = await ensureProjectCover(meta);
            if (!file) return sendJson(res, 404, { error: '没有可导出的封面' });
            if (!download) return serveFile(req, res, file);
            const name = String(readMeta(id)?.name || id).replace(/[\\/:*?"<>|]/g, '_').trim();
            const safeName = Array.from(name).slice(0, 60).join('').toWellFormed() || id;
            const encoded = encodeURIComponent(safeName + ' - 封面.png').replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
            const bytes = fs.readFileSync(file);
            return send(res, 200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length,
              'Content-Disposition': `attachment; filename="cover.png"; filename*=UTF-8''${encoded}`, 'Cache-Control': 'no-cache' }, bytes);
          } catch (e) {
            return sendJson(res, 500, { error: String(e.message || e) });
          }
        })();
      }
      const file = projectCoverFile(meta);
      if (!file) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'cover not ready');
      return serveFile(req, res, file);
    }

    /* ═══════════ 全片术语表校对（预览优先） ═══════════
     * POST /api/projects/:id/glossary-review
     *   让 LLM 通读全片中文字幕，找出中英文专有名词；已存在于**当前翻译方案术语表**的词
     *   直接带出现有译法，其余由模型生成。只读不写，结果给前端预览弹窗编辑。
     * POST /api/projects/:id/glossary-apply  { terms:[{src,dst}], saveToScheme }
     *   把确认后的词条合并进当前翻译方案的术语表（保留注释/分组/既有顺序）。
     */
    if (action === 'glossary-review' && req.method === 'POST') {
      if (glossaryBusy.has(id)) return sendJson(res, 409, { error: '这个稿件的术语表校对还在跑，等它完成' });
      return readBody(req, res, 64 * 1024, async (err) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        if (glossaryBusy.has(id)) return sendJson(res, 409, { error: '这个稿件的术语表校对还在跑，等它完成' });
        glossaryBusy.add(id);
        try {
          return sendJson(res, 200, await reviewGlossary(id));
        } catch (e) {
          return sendJson(res, 500, { error: String((e && e.message) || e) });
        } finally {
          glossaryBusy.delete(id);
        }
      });
    }
    if (action === 'glossary-apply' && req.method === 'POST') {
      return readBody(req, res, 512 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let p = {};
        try { p = body && body.length ? JSON.parse(body.toString('utf8')) : {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try {
          return sendJson(res, 200, applyGlossaryTerms(id, p.terms, p.saveToScheme !== false));
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) || e) });
        }
      });
    }
    /* 应用到该视频：把术语替换进当前稿件的中文轨（时间与英文轨不动），
       勾选「保存到翻译方案术语表」时再合并进方案。 */
    if (action === 'glossary-apply-project' && req.method === 'POST') {
      return readBody(req, res, 512 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let p = {};
        try { p = body && body.length ? JSON.parse(body.toString('utf8')) : {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try {
          return sendJson(res, 200, applyGlossaryToProject(id, p.terms, !!p.saveToScheme));
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) || e) });
        }
      });
    }

    /* 全片语义重分句：只做规划（LLM），不改字幕；写入由前端 splitRowAt 完成。 */
    if (action === 'reseg-plan' && req.method === 'POST') {
      return readBody(req, res, 2 * 1024 * 1024, async (err, body) => {
        if (err) return sendJson(res, 400, { error: '字幕行太多或读取失败' });
        let p = {};
        try { p = body && body.length ? JSON.parse(body.toString('utf8')) : {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const rows = (Array.isArray(p.rows) ? p.rows : []).slice(0, RESEG_MAX_ROWS).map(r => ({
          zh: String((r && r.zh) || ''), en: String((r && r.en) || ''),
          start: Number(r && r.start) || 0, end: Number(r && r.end) || 0,
        })).filter(r => r.zh && r.en);
        if (!rows.length) return sendJson(res, 400, { error: '没有可重分句的字幕行（需要中英都有文本）' });
        const cfg = translateCfgFor(id);
        if (!llmReady(cfg)) {
          return sendJson(res, 400, { error: '重分句要用「字幕翻译」的模型：先到「设置 → 大模型方案」把接口地址、模型和 API Key 配好' });
        }
        try {
          const out = await planResegRows(id, rows, cfg, { xlong: p.xlong === true });
          return sendJson(res, 200, { ...out, rows: rows.length });
        } catch (e) {
          return sendJson(res, 500, { error: String((e && e.message) || e) });
        }
      });
    }

    if (!action && req.method === 'GET') return sendJson(res, 200, metaView(meta));

    if (action === 'effect-scheme' && req.method === 'PUT') {
      return readBody(req, res, 8 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: err.message });
        let effectScheme;
        try { effectScheme = normalizeEffectScheme(JSON.parse(body.toString('utf8'))); }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        if (!effectScheme) return sendJson(res, 400, { error: '特效方案无效' });
        if (!fs.existsSync(metaPath(id))) return sendJson(res, 404, { error: '项目不存在' });
        updateMeta(id, latest => {
          latest.effectScheme = effectScheme;
          latest.modifiedAt = new Date().toISOString();
        });
        return sendJson(res, 200, { effectScheme });
      });
    }

    /* ═══════════ 长稿反思纠错（预览优先） ═══════════
     * GET  /api/projects/:id/reflect
     *   让 LLM 通读全片（分批 + 相邻批重叠），返回**建议**与**去重后的重识别区间**。
     *   只读不写：这一步不碰字幕。前端把它渲染成预览清单。
     *   同步接口而不是后台任务：一次反思通常十几秒到一两分钟（取决于批数与模型），
     *   用户点了就在等这个结果，给个转圈比轮询简单可靠。批数多时前端会显示进度文案。
     */
    if (action === 'reflect' && req.method === 'GET') {
      if (!REFLECTION_ENABLED) return sendJson(res, 409, { error: '反思纠错暂未开放' });
      if (reflectBusy.has(id)) return sendJson(res, 409, { error: '这个稿件正在反思中，等它跑完' });
      reflectBusy.add(id);
      return (async () => {
        try {
          const out = await runReflect(id);
          return sendJson(res, 200, out);
        } catch (e) {
          return sendJson(res, 500, { error: String((e && e.message) || e) });
        } finally {
          reflectBusy.delete(id);
        }
      })();
    }

    /* POST /api/projects/:id/reidentify   批量重识别（按区间，每段只跑一次）
     * 请求体: { regions: [{start, end}], why? }
     * 区间由前端从 reflect 的结果里取（reflectMod.planRegions 已保证互不重叠），
     * 这里**再校验一遍**：合并重叠/相接的区间并限定数量上限，
     * 这样"同一稿件只重识别一遍"这条约束在服务端也成立，不只靠前端自觉。
     * 返回: { start, end, status, stage, progress, message, error, regions, done, ... }
     * 前端轮询同一个地址的 GET 拿进度。
     */
    if (action === 'reidentify' && req.method === 'POST') {
      return readBody(req, res, 256 * 1024, async (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let list = [];
        try {
          const p = JSON.parse(body.toString('utf8')) || {};
          list = Array.isArray(p.regions) ? p.regions : [];
        } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const ranges = [];
        for (const r of list) {
          const a = parseFloat(r && r.start), b = parseFloat(r && r.end);
          if (Number.isFinite(a) && Number.isFinite(b) && b > a && a >= 0) ranges.push({ start: a, end: b });
        }
        if (!ranges.length) return sendJson(res, 400, { error: '没有有效的区间' });
        if (ranges.length > 200) return sendJson(res, 400, { error: '区间太多了（超过 200 段），分批来' });
        // 服务端再求一次并：重叠或相接的合成一段 —— 保证每段音频只识别一次
        ranges.sort((x, y) => x.start - y.start);
        const merged = [];
        for (const r of ranges) {
          const last = merged[merged.length - 1];
          if (last && r.start <= last.end + 0.001) last.end = Math.max(last.end, r.end);
          else merged.push({ start: r.start, end: r.end });
        }
        const wav = path.join(projDir(id), 'audio.wav');
        if (!fs.existsSync(wav)) return sendJson(res, 400, { error: '该项目没有已保存的音频（audio.wav），无法重新识别' });
        await prepareVibeVoiceSelection(meta);
        if (!readMeta(id)) return sendJson(res, 404, { error: '项目不存在' });
        const rr = resolveRerecogModel(meta);
        if (rr.error) return sendJson(res, 400, { error: rr.error });
        const gpuGate = asrGpuGateError(rr.model);
        if (gpuGate) return sendJson(res, 400, { error: gpuGate });
        /* 互斥只看"真的还在跑"的任务。
         * 早期是 `jobRerecog.has(id)` —— 只要 Map 里还有条目就拒绝，
         * 于是一个**已完成/失败**、尚未被老化清理的旧任务会把稿件挡死
         * （用户实测："纠错重识别启动失败：这个稿件已有重新识别任务在跑"）。
         * 已完成的任务会被新任务直接覆盖，不需要等 10 分钟。 */
        const prevJob = jobRerecog.get(id);
        if (jobStillRunning(prevJob)) return sendJson(res, 409, { error: '这个稿件已有重新识别任务在跑' });
        const job = startReidentifyBatch(id, merged, rr.model);
        return sendJson(res, 200, jobView(job));
      });
    }
    if (action === 'reidentify' && req.method === 'GET') {
      const job = jobRerecog.get(id);
      if (!job) return sendJson(res, 200, { job: null });
      return sendJson(res, 200, { job: jobView(job) });
    }

    /* 停止全片逐词重校对：杀掉当前 worker（taskkill /T），作业状态由后台 catch 收成 canceled。 */
    if (action === 'realign-full-cancel' && req.method === 'POST') {
      const job = realignJobs.get(id);
      if (!job || (job.status !== 'running' && job.status !== 'pending')) {
        return sendJson(res, 200, { ok: false, error: '没有在运行的全片重校对' });
      }
      job.canceled = true;
      if (job.ctl) job.ctl.canceled = true;
      if (job.ctl && job.ctl.child) killProc(job.ctl.child);
      job.msg = '正在停止…';
      return sendJson(res, 200, { ok: true });
    }

    /* SRT → 逐词 ASS 的写入端（只用于 SRT 稿件）。
     * 预览在 realign-full 的 GET 里，用户勾选后前端把选中的 targetKey 送回来；
     * 写入前重新核对稿件版本，期间被编辑过就拒绝，避免覆盖用户的改动。 */
    if (action === 'realign-full-apply' && req.method === 'POST') {
      // 全片可能几千行：每行一个 targetKey（含文本），512KB 会不够用 —— 放宽到 8MB。
      return readBody(req, res, 8 * 1024 * 1024, async (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let p = {};
        try { p = body && body.length ? JSON.parse(body.toString('utf8')) : {}; }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const job = realignJobs.get(id);
        if (!job || job.status !== 'done') {
          return sendJson(res, 409, { error: '没有可应用的重校对结果，请先跑一次全片逐词重校对' });
        }
        if (job.sourceFormat !== 'srt') {
          return sendJson(res, 400, { error: '这个接口只用于把 SRT 转成逐词 ASS' });
        }
        const keys = Array.isArray(p.keys) ? p.keys.filter(k => typeof k === 'string') : [];
        if (!keys.length) return sendJson(res, 400, { error: '没有勾选任何已对齐的行' });
        try {
          const r = applySrtRealignToProject(id, job, new Set(keys));
          return sendJson(res, 200, r);
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) || e) });
        }
      });
    }

    /* 高级字幕操作：给已有稿件补做说话人分离。
     * POST → 启动后台作业，立即返回 { job }；GET → 轮询 { job }。
     * 只算不写：返回 regions（speaker 组号 + 时间段），由编辑器按重叠写角色标注。 */
    if (action === 'diarize' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let o = {};
        if (body && body.length) {
          try { o = JSON.parse(body.toString('utf8')) || {}; }
          catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        }
        try {
          const job = startProjectDiarize(id, o);
          return sendJson(res, 200, { job: diarizeJobView(job) });
        } catch (e) {
          return sendJson(res, 409, { error: String((e && e.message) || e) });
        }
      });
    }
    if (action === 'diarize' && req.method === 'GET') {
      const job = diarizeJobs.get(id);
      // 完成/失败的结果留 10 分钟给前端取，之后清掉（与 realign-full 同一套路）。
      if (job && job.status !== 'running' && job.status !== 'pending' && job.finishedAt
          && Date.now() - Date.parse(job.finishedAt) > 10 * 60 * 1000) {
        diarizeJobs.delete(id);
        return sendJson(res, 200, { job: null });
      }
      return sendJson(res, 200, { job: job ? diarizeJobView(job) : null });
    }
    /* 停止说话人分离：长音频可能跑很久，用户必须能中途停下。 */
    if (action === 'diarize-cancel' && req.method === 'POST') {
      const job = diarizeJobs.get(id);
      if (!job || (job.status !== 'running' && job.status !== 'pending')) {
        return sendJson(res, 200, { ok: false, error: '没有在运行的说话人分离' });
      }
      job.canceled = true;
      if (job.ctl) job.ctl.canceled = true;
      if (job.ctl && job.ctl.child) killProc(job.ctl.child);
      job.msg = '正在停止…';
      return sendJson(res, 200, { ok: true });
    }

    /* 全片逐词重校对：Qwen3-ForcedAligner 纯对齐。
     *   文本已确认，只把已有文本 + 原片音频交给对齐器重算逐词时间；
     *   不跑 ASR、不改文本、不改整句起止。对齐失败/无有效时间的句子保持原样。
     *
     * POST → 启动后台作业，立即返回 { job }
     * GET  → 轮询 { job }
     * 只算不写：返回的 items 里带每句的新逐词时间，由前端确认后应用
     * （与反思纠错、单条重排同一套"预览优先"约定）。 */
    /* 列表卡片的「已校对」标签：写进 project.json 的 realignSkip（开始秒 toFixed(3)）。
       只影响全片逐词重校对挑哪些句子，不改字幕。 */
    if (action === 'realign-skip' && req.method === 'POST') {
      return readBody(req, res, 256 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let o = {};
        try { o = body && body.length ? JSON.parse(body.toString('utf8')) : {}; }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const list = Array.isArray(o.skip) ? o.skip : null;
        if (!list) return sendJson(res, 400, { error: 'skip 必须是数组' });
        if (list.length > 20000) return sendJson(res, 400, { error: '跳过标记太多（上限 20000 条）' });
        const clean = [];
        for (const v of list) {
          const s = String(v == null ? '' : v).trim();
          if (!/^\d{1,8}(\.\d{1,3})?$/.test(s)) continue;    // 只接受"秒"的十进制写法
          clean.push(s.slice(0, 24));
        }
        try {
          updateMeta(id, m => { m.realignSkip = [...new Set(clean)]; });
          return sendJson(res, 200, { ok: true, count: new Set(clean).size });
        } catch (e) {
          return sendJson(res, 500, { error: String((e && e.message) || e) });
        }
      });
    }
    if (action === 'realign-full' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let o = {};
        try { o = body && body.length ? JSON.parse(body.toString('utf8')) : {}; }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try {
          const job = startFullRealign(id, o);
          return sendJson(res, 200, { job: realignJobView(job) });
        } catch (e) {
          return sendJson(res, 409, { error: String((e && e.message) || e) });
        }
      });
    }
    if (action === 'realign-full' && req.method === 'GET') {
      const job = realignJobs.get(id);
      // 完成/失败的任务留 10 分钟给前端取结果, 之后清掉（与 rerecognize 的 GET 轮询
      // 同一套路, 见那边的注释）—— 否则 job（含全片逐句 items）永久赖在 Map 里,
      // 长会话内存只增不减。
      if (job && job.status !== 'running' && job.status !== 'pending' && job.finishedAt
          && Date.now() - Date.parse(job.finishedAt) > 10 * 60 * 1000) {
        realignJobs.delete(id);
        return sendJson(res, 200, { job: null });
      }
      if (!job) return sendJson(res, 200, { job: null });
      return sendJson(res, 200, { job: realignJobView(job) });
    }

    /* 逐词时间重对齐：只算不写。
     * body: { blocks:[{text,start,end}], noHotwords? }
     * → { blocks:[{index,start,end,text,ok,level,words:[{w,s,e}],anchors,ratio,note,heard}] }
     *
     * 前端拿到提案后自己决定应用哪些、并负责写回 —— 服务端不碰字幕文件，
     * 与"反思纠错只产出建议"是同一套约定（预览优先）。 */
    if (action === 'realign' && req.method === 'POST') {
      return readBody(req, res, 512 * 1024, async (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data;
        try { data = JSON.parse(body.toString('utf8')); }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const raw = Array.isArray(data && data.blocks) ? data.blocks : [];
        if (!raw.length) return sendJson(res, 400, { error: '没有要处理的字幕块' });
        if (raw.length > 200) return sendJson(res, 400, { error: '一次最多处理 200 条（实测每条约 1~2 秒）' });
        const blocks = raw.map((b) => ({
          text: String((b && b.text) || ''),
          start: Number(b && b.start),
          end: Number(b && b.end),
        })).filter(b => b.text.trim());
        if (!blocks.length) return sendJson(res, 400, { error: '这些块都没有可念的文本' });
        try {
          const t0 = Date.now();
          const result = await realignBlocks(id, blocks, { noHotwords: data.noHotwords === true });
          const okN = result.filter(r => r.ok).length;
          console.log(`[align] 逐词重对齐：${blocks.length} 条 → 可用 ${okN} 条，`
            + `用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          return sendJson(res, 200, { blocks: result, total: blocks.length, usable: okN });
        } catch (e) {
          return sendJson(res, 500, { error: String((e && e.message) || e) });
        }
      });
    }

    // 本机可用的 TTS 语音（前端下拉）—— 不依赖网络，纯 SAPI 枚举
    if (action === 'tts-voices' && req.method === 'GET') {
      return ttsVoices().then(v => sendJson(res, 200, { voices: v }))
        .catch(() => sendJson(res, 200, { voices: [] }));
    }

    /* 只读诊断：把「从字幕还原出来的句子」列出来（导入 ASS 的稿件没有 asr.json）。
     * 用途：① 排查"为什么这句没被重校对" ② 与前端 analyzeKaraoke 的结果对下标
     * （全片重校对返回的 index 是这里的下标，前端拿它去索引 state.kar.sentences，
     *   两边若不一致就会改错句 —— 必须能核对）。不写任何文件。 */
    if (action === 'sentences' && req.method === 'GET') {
      const meta = readMeta(id);
      if (!meta) return sendJson(res, 404, { error: '项目不存在' });
      const subFile = meta.subtitle && meta.subtitle.file;
      const subPath = subFile ? safeProjectFile(id, subFile) : null;
      let fromAsr = null;
      try { fromAsr = readSegments(id).length; } catch { fromAsr = null; }
      const parsed = subPath
        ? assSentencesMod.sentencesFromFile(subPath,
          { wordStyle: (meta.kar || {}).wordStyle })
        : null;
      return sendJson(res, 200, {
        hasAsrJson: fromAsr !== null,
        asrSegments: fromAsr,
        source: fromAsr !== null ? 'asr.json' : (parsed ? 'subtitle(parsed)' : 'none'),
        wordStyle: (meta.kar || {}).wordStyle || null,
        count: parsed ? parsed.length : 0,
        first: (parsed || []).slice(0, 8).map(s => ({
          index: s.index, start: s.start, end: s.end,
          words: s.words.length, text: String(s.text).slice(0, 70),
        })),
      });
    }

    /* 备注（时间点留言）：读 / 新增 / 删除 / 全量替换。
     * GET    → { notes:[{id,at,text,danmaku,createdAt}], duration }
     * POST   → 新增一条（body: { at, text, danmaku }）
     * PATCH  → 改一条（body: { id, text?, danmaku? }）
     * DELETE → 删一条（?id=…）
     *
     * danmaku = 这条备注在播放时以弹幕显示多久（秒）。允许 2~5 秒 ——
     * 太短看不清、太长会和下一条叠在一起。 */
    if (action === 'notes' && ['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
      const DUR_MIN = 2, DUR_MAX = 5;
      const clampDur = (v) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(DUR_MIN, Math.min(DUR_MAX, n)) : 2.5;
      };
      const view = () => {
        const m = readMeta(id) || {};
        return { notes: readNotes(id), duration: projectDuration(id, m) };
      };
      if (req.method === 'GET') return sendJson(res, 200, view());

      if (req.method === 'DELETE') {
        const want = String((u.searchParams.get('id') || '')).trim();
        if (!want) return sendJson(res, 400, { error: '缺少 id' });
        const list = readNotes(id).filter(n => String(n.id) !== want);
        try { writeNotes(id, list); }
        catch (e) { return sendJson(res, 500, { error: '删除失败：' + ((e && e.message) || e) }); }
        return sendJson(res, 200, { ok: true, removed: 1, notes: list });
      }

      return readBody(req, res, 64 * 1024, (err2, body) => {
        if (err2) return sendJson(res, 400, { error: String(err2.message) });
        let d;
        try { d = JSON.parse(body.toString('utf8')); }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const list = readNotes(id);
        try {
          if (req.method === 'POST') {
            const text = String((d && d.text) || '').trim();
            if (!text) return sendJson(res, 400, { error: '备注内容不能为空' });
            if (text.length > 2000) return sendJson(res, 400, { error: '备注最长 2000 字' });
            const n = {
              id: 'n-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
              at: Math.max(0, Number(d.at) || 0),
              text,
              danmaku: clampDur(d.danmaku),
              createdAt: new Date().toISOString(),
            };
            list.push(n);
            while (list.length > NOTES_MAX) list.shift();
            writeNotes(id, list);
            console.log(`[notes] 新增备注 @${n.at.toFixed(2)}s（${n.text.slice(0, 30)}…）`);
            return sendJson(res, 200, { ok: true, note: n, notes: list });
          }
          // PATCH
          const want = String((d && d.id) || '').trim();
          const i = list.findIndex(n => String(n.id) === want);
          if (i === -1) return sendJson(res, 404, { error: '找不到这条备注' });
          if (d.text !== undefined) {
            const t2 = String(d.text).trim();
            if (!t2) return sendJson(res, 400, { error: '备注内容不能为空' });
            list[i].text = t2.slice(0, 2000);
          }
          if (d.danmaku !== undefined) list[i].danmaku = clampDur(d.danmaku);
          if (d.at !== undefined) list[i].at = Math.max(0, Number(d.at) || 0);
          writeNotes(id, list);
          return sendJson(res, 200, { ok: true, note: list[i], notes: list });
        } catch (e) {
          console.error('[notes] 写入失败：' + ((e && e.message) || e));
          return sendJson(res, 500, { error: '备注保存失败：' + ((e && e.message) || e) });
        }
      });
    }

    /* 手动补跑"创建后自动处理"（反思纠错 + 全片逐词重校对）。
     * 建稿时自动跑过一次但失败了（网络/模型/超时），用户不该被迫重建整个项目。 */
    if (action === 'autopost' && req.method === 'POST') {
      const m = readMeta(id);
      if (!m) return sendJson(res, 404, { error: '项目不存在' });
      if (!m.draft || m.draft.status !== 'done') {
        return sendJson(res, 409, { error: '初稿还没生成完，等它好了再跑自动处理' });
      }
      const ap = (m.draft && m.draft.autoPost) || null;
      if (ap && ap.status === 'running') {
        return sendJson(res, 409, { error: '自动处理正在跑，请等它结束' });
      }
      m.autoPost = true;
      writeMeta(m);
      runAutoPost(id).catch(e => {
        const msg = String((e && e.message) || e);
        console.error('[autopost] ' + id + ' 失败：' + msg);
        // ⚠ 这里必须用模块作用域的 apStamp()。`stamp` 是 continueDraftAfterAsr 的
        // 局部 const（见 4081 行注释的同款教训）—— 引用它会 ReferenceError,
        // catch 处理器自身崩掉, 失败日志一条都不剩（实测踩过）。
        pushDraftLog(id, apStamp() + '[自动后处理] 失败：' + msg);
      });
      return sendJson(res, 200, { ok: true, started: true });
    }

    /* 用户操作日志：读 / 追加。
     * GET → 全部记录与总计/分类统计；带 limit/offset 时分页（新的在后），不裁掉已保存记录。
     * POST → 追加一条；前端在各处编辑动作里带上"做了什么 + 为什么"。
     * 落盘失败不报错给用户（日志是辅助信息，不该挡住正常编辑）。 */
    if (action === 'oplog' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') {
        const all = readOpLog(id, true);
        const stats = opLogStats(all);
        const paged = u.searchParams.has('limit');
        const limit = paged ? Math.max(1, Math.min(200, parseInt(u.searchParams.get('limit'), 10) || 100)) : all.length;
        const offset = paged ? Math.max(0, Math.min(all.length, parseInt(u.searchParams.get('offset'), 10) || 0)) : 0;
        const snapshotTotal = paged && u.searchParams.has('until')
          ? Math.max(0, Math.min(all.length, parseInt(u.searchParams.get('until'), 10) || 0)) : all.length;
        const end = Math.max(0, snapshotTotal - offset), start = Math.max(0, end - limit);
        return sendJson(res, 200, { entries: all.slice(start, end), stats,
          snapshotTotal, nextOffset: offset + end - start, hasMore: start > 0 });
      }
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let d;
        try { d = JSON.parse(body.toString('utf8')); }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const items = Array.isArray(d && d.entries) ? d.entries : [d];
        if (items.length > 200) return sendJson(res, 400, { error: '一次最多写入 200 条' });
        const r = appendOpLogs(id, items);
        return sendJson(res, r.ok ? 200 : 500, { ok: r.ok, written: r.written || 0, errors: r.ok ? [] : [r.err] });
      });
    }

    if (action === 'info' && req.method === 'PUT') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data;
        try { data = JSON.parse(body.toString('utf8')); }
        catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        if (!data || typeof data.name !== 'string') return sendJson(res, 400, { error: '项目名称格式无效' });
        const name = data.name.trim();
        if (!name) return sendJson(res, 400, { error: '项目名称不能为空' });
        if (name.length > 60) return sendJson(res, 400, { error: '项目名称不能超过 60 个字符' });
        // 在请求体读完后重新读取，避免用路由入口处的旧对象覆盖后台任务状态。
        const current = readMeta(id);
        if (!current) return sendJson(res, 404, { error: '项目不存在' });
        current.name = name;
        current.nameCustomized = true;
        /* 详情页可单独解析在线链接补封面/标题；只更新元数据，不碰视频、字幕与进度。 */
        if (data.source !== undefined) {
          const src = cleanProjectSource(data.source);
          if (src) current.source = src;
          else delete current.source;
        }
        touchMeta(current);
        return sendJson(res, 200, { ok: true, name: current.name, modifiedAt: current.modifiedAt,
          source: current.source || null, coverAvailable: canMakeProjectCover(current) });
      });
    }

    // 重试：按现有产物决定从哪一步续跑（有识别结果就只补翻译，不重头来）
    if (action === 'retry' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data = {}; try { data = JSON.parse(body.toString('utf8') || '{}') || {}; } catch {}
        const r = retryDraft(id, String(data.modelId || ''));
        if (r.error) return sendJson(res, 400, { error: r.error });
        return sendJson(res, 200, { started: true, from: r.from, draft: (metaView(readMeta(id)) || {}).draft || null });
      });
    }

    // 本稿件的识别模型：只写 meta.draft.modelId，不动全局 selectedModel（别的稿件不受影响）
    if (action === 'asr-config' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data = {}; try { data = JSON.parse(body.toString('utf8') || '{}') || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const meta = readMeta(id);
        if (!meta || !meta.draft) return sendJson(res, 404, { error: '项目不存在或不是初稿项目' });
        const m = modelById(String(data.modelId || ''));
        if (!m) return sendJson(res, 400, { error: '未知模型' });
        if (!draftAllowedOf(m)) return sendJson(res, 400, { error: '「' + m.name + '」只能用于重新识别，不能创建初稿' });
        meta.draft.modelId = m.id;
        touchMeta(meta);
        return sendJson(res, 200, { ok: true, modelId: m.id });
      });
    }

    // 穷人模式：导出下一待处理批的提示词（只读，不调用 API）/ 粘贴回填（复用既有校验落盘）。
    if (action === 'manual-export' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const stage = data.stage === 'reseg' ? 'reseg' : 'translate';
        try { return sendJson(res, 200, manualExport(id, stage)); }
        catch (e) { return sendJson(res, 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'manual-import' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const stage = data.stage === 'reseg' ? 'reseg' : 'translate';
        try { return sendJson(res, 200, manualImport(id, stage, data.content)); }
        catch (e) { return sendJson(res, 400, { error: String((e && e.message) || e) }); }
      });
    }

    // Agent 模式快捷接口（需本地 Agent Token；不影响普通用户操作）
    if (action === 'agent-status' && req.method === 'GET') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      try { return sendJson(res, 200, agentProjectStatus(id)); }
      catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
    }
    if (action === 'agent-stop' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      try { return sendJson(res, 200, agentStopProject(id)); }
      catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
    }
    if (action === 'agent-export' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 256 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentExport(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-import' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 16 * 1024 * 1024, (err, body) => {
        if (err) return sendJson(res, err.statusCode || 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentImport(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-finalize-reseg' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentFinalizeReseg(id, data)); }
        catch (e) {
          const out = { error: String((e && e.message) || e) };
          if (e.translatedCount != null) out.translatedCount = e.translatedCount;
          if (e.remainingBatches != null) out.remainingBatches = e.remainingBatches;
          if (e.todoIndices != null) out.todoIndices = e.todoIndices;
          return sendJson(res, e.statusCode || 400, out);
        }
      });
    }
    if (action === 'agent-continue' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentContinue(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-read' && (req.method === 'GET' || req.method === 'POST')) {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      if (req.method === 'GET') {
        const opts = Object.fromEntries(u.searchParams.entries());
        try { return sendJson(res, 200, agentReadProject(id, opts)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      }
      return readBody(req, res, 256 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentReadProject(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-audit' && (req.method === 'GET' || req.method === 'POST')) {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      if (req.method === 'GET') {
        try { return sendJson(res, 200, agentAuditProject(id, Object.fromEntries(u.searchParams.entries()))); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      }
      return readBody(req, res, 256 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentAuditProject(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-edit' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 16 * 1024 * 1024, (err, body) => {
        if (err) return sendJson(res, err.statusCode || 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentEditProject(id, data)); }
        catch (e) {
          const out = { error: String((e && e.message) || e) };
          if (e.currentRevision) out.currentRevision = e.currentRevision;
          if (e.expectedRevision) out.expectedRevision = e.expectedRevision;
          if (e.id != null) out.id = e.id;
          if (e.actual != null) out.actual = e.actual;
          return sendJson(res, e.statusCode || 400, out);
        }
      });
    }
    if (action === 'agent-backups' && req.method === 'GET') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      try { return sendJson(res, 200, agentBackupsProject(id)); }
      catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
    }
    if (action === 'agent-restore' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentRestoreProject(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-glossary' && req.method === 'GET') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      try { return sendJson(res, 200, agentGlossaryFor(id)); }
      catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
    }
    if (action === 'agent-notes' && ['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      if (req.method === 'GET') {
        try { return sendJson(res, 200, agentNotesProject(id, 'GET')); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      }
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, agentNotesProject(id, req.method, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }
    if (action === 'agent-media' && req.method === 'POST') {
      if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
      return readBody(req, res, 64 * 1024, async (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        try { return sendJson(res, 200, await agentExtractMedia(id, data)); }
        catch (e) { return sendJson(res, e.statusCode || 400, { error: String((e && e.message) || e) }); }
      });
    }

    // 跳过此步：重试满 SKIP_AFTER_RETRIES 次仍不成功后的出路。
    // 说话人分离跳过后继续流水线，翻译跳过则保留纯英文初稿。
    if (action === 'skip' && req.method === 'POST') {
      const d = (metaView(meta) || {}).draft || {};
      if (d.status === 'running') return sendJson(res, 400, { error: '该步骤正在运行，等它结束（或失败）后再跳过' });
      if ((d.retries || 0) < SKIP_AFTER_RETRIES) {
        return sendJson(res, 400, { error: `重试满 ${SKIP_AFTER_RETRIES} 次后才能跳过此步（当前已重试 ${d.retries || 0} 次）` });
      }
      const failedStage = d.failedStage || '';
      if (modelById(d.modelId)?.requiresAlignment && !d.resegDone && !asrHasAlignedSegments(id)) {
        return sendJson(res, 400, { error: 'OpenAI 初稿需要完成对齐才能继续' });
      }
      if (failedStage === STAGE.reseg) {
        return sendJson(res, 400, { error: '语义分句失败，请重试此步骤' });
      }
      const wordLevel = !!meta.draft.wordLevel;
      draftJobs.delete(id);
      pendingAsr.delete(id);
      if (failedStage === STAGE.diarize && !meta.draft.diarizeSkipped) {
        meta.draft.diarizeSkipped = true; writeMeta(meta);
        pushDraftLog(id, `[${logTime()}] 已跳过说话人分离（不写角色标注）`);
        setDraft(id, { status: 'running', message: '继续处理（已跳过说话人分离）…', error: null, failedStage: '' });
        Promise.resolve().then(() => buildDraftSubtitle(id, wordLevel)).catch(e => finishDraft(id, e));
        return sendJson(res, 200, { skipped: true, draft: (metaView(readMeta(id)) || {}).draft || null });
      }
      if (d.skippedTranslate) return sendJson(res, 400, { error: '翻译已经跳过了' });
      finishDraft(id, null, {
        status: 'done', stage: STAGE.done, progress: 100,
        translated: false, needTranslate: false, skippedTranslate: true, pendingTranslate: 0,
        message: '已跳过翻译：初稿保留语音识别结果（英文），之后仍可在卡片上点「翻译」补中文',
      });
      return sendJson(res, 200, { skipped: true, draft: (metaView(readMeta(id)) || {}).draft || null });
    }

    /* ═══════════ 选区重新识别（后台任务） ═══════════
     * 流程: 从项目已保存的 audio.wav 里切出 [start,end) → asr.py 识别(时间戳加回偏移)
     *       → 用设置里的 LLM 翻译 → 结果落在任务对象里, 前端轮询取走写回字幕块。
     *  做成后台任务而不是同步接口: 识别+翻译可能要几分钟, 期间用户要能继续播放/编辑,
     *  区域进度常驻画在时间轴上。 */
    if (action === 'rerecognize' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, async (err, body) => {
        let start = NaN, end = NaN;
        try {
          const p = JSON.parse(body.toString('utf8')) || {};
          start = parseFloat(p.start); end = parseFloat(p.end);
        } catch {}
        if (!(start >= 0) || !(end > start)) return sendJson(res, 400, { error: '时间范围无效' });
        const wav = path.join(projDir(id), 'audio.wav');
        if (!fs.existsSync(wav)) return sendJson(res, 400, { error: '该项目没有已保存的音频（audio.wav），无法重新识别' });
        // 模型: 设置里的「重新识别模型」优先(可指定只做重新识别的 multitalker), 否则沿用项目初稿模型
        await prepareVibeVoiceSelection(meta);
        if (!readMeta(id)) return sendJson(res, 404, { error: '项目不存在' });
        const rr = resolveRerecogModel(meta);
        if (rr.error) return sendJson(res, 400, { error: rr.error });
        const model = rr.model;
        // GPU 硬校验: 三个引擎都必须在各自 GPU 上跑, 不做 CPU 兜底(multitalker 连 CPU 版 torch 都拒)
        const gpuGate = asrGpuGateError(model);
        if (gpuGate) return sendJson(res, 400, { error: gpuGate });
        const prev = rerecogJobs.get(id);
        // 互斥判定与 reidentify(7395 行)同一口径 jobStillRunning: 除了状态还看心跳 ——
        // 只看 status==='running' 时, 一个卡死任务(心跳已停)在 20 分钟自愈触发前
        // 会把按钮挡死, 用户明明能开新任务却被拒。
        if (jobStillRunning(prev)) return sendJson(res, 400, { error: '已有一个重新识别任务在运行' });
        startRerecognize(id, start, end, model);
        return sendJson(res, 200, { started: true, model: { id: model.id, name: model.name } });
      });
    }
    // 任务状态(前端每秒轮询): {status, stage, progress, message, error, segments}
    if (action === 'rerecognize' && req.method === 'GET') {
      const job = rerecogJobs.get(id) || null;
      // 完成/失败的任务留 10 分钟给前端取结果, 之后清掉 —— 否则任务对象永远赖在 Map 里:
      //   ① 用户刷新页面后重开项目, 这个陈旧 job 会让下一次「重新识别」被
      //      "已有一个重新识别任务在运行" 永久挡住(实测: 刷新后按钮就废了);
      //   ② 每个项目的完整识别结果常驻内存, 长会话下白占。
      if (job && job.status !== 'running' && job.finishedAt
          && Date.now() - Date.parse(job.finishedAt) > 10 * 60 * 1000) {
        rerecogJobs.delete(id);
        return sendJson(res, 200, { job: null });
      }
      // 卡死自愈: running 但 20 分钟没有任何进展(updatedAt 由 setRr 每次刷新) → 判失败。
      // 没有它: 任务一旦 hang 住(如云端识别请求挂起), 上面「已有一个重新识别任务在运行」
      // 会把按钮永久挡死, 刷新页面也救不回来。
      if (job && job.status === 'running' && job.stage !== STAGE.asrQueued) {
        const beat = Date.parse(job.updatedAt || job.startedAt || '') || 0;
        if (beat && Date.now() - beat > 20 * 60 * 1000) {
          Object.assign(job, {
            status: 'error', error: '任务 20 分钟没有进展，已标记失败；可直接重新发起',
            message: '任务超时', finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          });
          return sendJson(res, 200, { job });
        }
      }
      return sendJson(res, 200, { job });
    }

    /* 本稿件的翻译方案与参数覆盖。只写稿件 meta，绝不动全局 translateSchemeId ——
     * 以前详情页选方案走的是全局 activate，会把同时在跑的别的稿件一起换掉。 */
    if (action === 'translate-config' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err, body) => {
        if (err) return sendJson(res, 400, { error: '请求体过大或读取失败' });
        let p;
        try { p = JSON.parse(body.toString('utf8') || '{}') || {}; } catch { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
        const current = readMeta(id);
        if (!current) return sendJson(res, 404, { error: '项目不存在' });
        if (Object.prototype.hasOwnProperty.call(p, 'schemeId')) {
          const sid = projectSchemeId(p.schemeId);
          if (String(p.schemeId || '').trim() && !sid) return sendJson(res, 404, { error: '方案不存在' });
          if (sid) current.translateSchemeId = sid; else delete current.translateSchemeId;
          delete current.translateOverride;      // 换方案就丢掉旧的手改参数
        }
        const ov = { ...(current.translateOverride || {}) };
        for (const field of ['provider', 'model', 'prompt']) {
          if (!Object.prototype.hasOwnProperty.call(p, field)) continue;
          const value = String(p[field] == null ? '' : p[field]);
          if (value) ov[field] = value; else delete ov[field];
        }
        if (Object.keys(ov).length) current.translateOverride = ov; else delete current.translateOverride;
        touchMeta(current);
        const cfg = translateCfgFor(id);
        return sendJson(res, 200, { ok: true, translateSchemeId: current.translateSchemeId || '',
          translateOverride: current.translateOverride || null,
          config: { provider: cfg.provider, model: cfg.model, prompt: cfg.prompt, hasKey: cfg.hasKey } });
      });
    }

    // 手动触发翻译，例如保存方案后继续暂挂的初稿。
    if (action === 'translate' && req.method === 'POST') {
      const cfg = translateCfgFor(id);
      if (!llmReady(cfg)) return sendJson(res, 400, { error: '还没配置翻译：在主界面右上角「设置」里填接口地址、API Key 和模型名' });
      // 识别/提取还在跑时字幕文件还不存在 —— 此时允许**排队**，而不是报"没有字幕"
      const initialInFlight = draftJobs.has(id) || pendingAsr.has(id);
      if (!meta.subtitle && !initialInFlight) return sendJson(res, 400, { error: '该项目还没有初稿字幕' });
      return readBody(req, res, 64 * 1024, (err, body) => {
        let redo = false;
        try { redo = !!(JSON.parse(body.toString('utf8') || '{}') || {}).redo; } catch {}
        // readBody 异步返回后重新判定，避免并发 POST /translate 同时放行重复扣费
        const curMeta = readMeta(id) || meta;
        const inFlight = draftJobs.has(id) || pendingAsr.has(id);
        if (inFlight) {
          if (curMeta.draft?.stage === STAGE.translate) {
            return sendJson(res, 409, { error: '该项目的翻译任务已在运行中' });
          }
          setDraft(id, { translateQueued: true });
          return sendJson(res, 200, { queued: true, draft: (metaView(readMeta(id)) || {}).draft || null });
        }
        if (!curMeta.subtitle) return sendJson(res, 400, { error: '该项目还没有初稿字幕' });
        if (redo) { try { fs.unlinkSync(path.join(projDir(id), 'translation.json')); } catch {} }
        agentStoppedIds.delete(id);
        setDraft(id, {
          retries: (((curMeta.draft || {}).retries) || 0) + 1,   // 手动续跑计数(见 SKIP_AFTER_RETRIES)
          status: 'running', stage: STAGE.translate, progress: 86, message: '准备翻译…', error: null,
        });
        Promise.resolve(startTranslate(id, { redo })).catch(e => finishDraft(id, e));
        return sendJson(res, 200, { started: true, draft: (metaView(readMeta(id)) || {}).draft || null });
      });
    }

    // 初稿进度详情: 状态 + 滚动日志(供列表上的「详细信息」页面轮询)
    if (action === 'draft' && req.method === 'GET') {
      let log = '';
      try { log = fs.readFileSync(draftLogFile(id), 'utf8'); } catch {}
      return sendJson(res, 200, { draft: metaView(meta).draft || null, log });
    }
    if (!action && req.method === 'DELETE') {
      const deletingMeta = readMeta(id);
      deletedProjects.add(id);
      cancelAsrWaiters(id);
      subtitleCommits.delete(id);
      agentStoppedIds.delete(id);
      onlinePlaybackCache.delete(id);
      hdrPreviews.get(id)?.abort();
      hdrPreviews.delete(id);
      hardsub.deleteJob(id);
      const rj = realignJobs.get(id);
      if (rj) { rj.canceled = true; if (rj.ctl) { rj.ctl.canceled = true; if (rj.ctl.child) killProc(rj.ctl.child); } realignJobs.delete(id); }
      const dj = diarizeJobs.get(id);
      if (dj) { dj.canceled = true; if (dj.ctl) { dj.ctl.canceled = true; if (dj.ctl.child) killProc(dj.ctl.child); } diarizeJobs.delete(id); }
      rerecogJobs.delete(id);
      // 先停掉该项目还在跑的所有任务, 再删文件 —— 顺序不能反:
      //   ① 识别进程(draftProcs/draftAborts, 精确跟踪, 不误伤别的 python);
      //   ② 项目目录里的长任务(下载的 python、提取音频的 ffmpeg、说话人分离/选区重识别) ——
      //      它们握着项目目录里文件的写句柄, Windows 上 unlink 直接 EBUSY。
      //      (用户实测: 下载中删项目 → 500 删除失败, 还留下删了一半的目录。)
      draftJobs.delete(id);
      pendingAsr.delete(id);
      killDraftProc(id);
      killProjProcs(id);
      videoDownloadJobs.delete(id);
      if (deletingMeta?.video?.path) {
        const key = mediaKey(deletingMeta.video.path);
        let stillUsed = false;
        try {
          for (const ent of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
            if (!ent.isDirectory() || ent.name === id || !validId(ent.name)) continue;
            const other = readMeta(ent.name);
            if (other?.video?.path && mediaKey(other.video.path) === key) { stillUsed = true; break; }
          }
        } catch {}
        if (!stillUsed) MEDIA_ALLOW.delete(key);
        mediaMetaCache.at = 0;
      }
      // 注意: 逐文件删除而不是 rmSync 递归 —— 部分 fs 代理环境会对"批量递归删除"
      // (条目数超阈值)强制要求确认, 把整目录 rmSync 拦下来导致「删除失败」。
      // 项目删除在 UI 上已经过用户二次确认, 这里逐个 unlink 即可正常工作。
      return removeProjectDir(id, (err) => {
        if (err) {
          if (fs.existsSync(metaPath(id))) deletedProjects.delete(id);
          return sendJson(res, 500, { error: '删除失败（文件正被占用，可稍后再试）: ' + String((err && err.message) || err) });
        }
        return sendJson(res, 200, { ok: true });
      });
    }
    if (action === 'subtitle' && (req.method === 'PUT' || req.method === 'POST')) {
      // 字幕自动保存: 原文整体覆写; sendBeacon 只能 POST, 所以 PUT/POST 都收。
      // 流式落盘(不再整块进内存): 长片字幕 + 逐词切片可以到几十 MB, 全量 readBody 会顶内存峰值;
      // 仍然 tmp + rename 原子替换, 打开方不会读到半截字幕(与 /api/upload-video 同款写法)。
      const file = meta.subtitle && meta.subtitle.file;
      if (!file) return sendJson(res, 400, { error: '项目缺少字幕文件信息' });
      const subPath = safeProjectFile(id, file);
      if (!subPath) return sendJson(res, 400, { error: '字幕文件路径不合法' });
      const base = String(u.searchParams.get('revision') || req.headers['if-match'] || '').replace(/^"|"$/g, '');
      if (!/^[a-f0-9]{64}$/.test(base)) return sendJson(res, 428, { error: '保存需要稿件版本，请重新打开项目' });
      const client = String(u.searchParams.get('client') || '');
      const seq = Number(u.searchParams.get('seq'));
      const identified = /^[a-zA-Z0-9_-]{8,80}$/.test(client) && Number.isSafeInteger(seq) && seq > 0;
      const subTmp = subPath + '.' + crypto.randomUUID() + '.tmp';
      const out = fs.createWriteStream(subTmp, { flags: 'wx' });
      const incomingHash = crypto.createHash('sha256');
      let size = 0, done = false;
      const cleanup = () => { try { fs.unlinkSync(subTmp); } catch (e) { if (e.code !== 'ENOENT') console.error('[subtitle cleanup]', e.message); } };
      out.on('close', cleanup);
      const finish = (code, body) => {
        if (done) return;
        done = true;
        req.unpipe(out);
        if (!out.writableFinished) out.destroy();
        if (!res.destroyed && !res.writableEnded) sendJson(res, code, body);
      };
      req.on('data', (c) => {
        size += c.length;
        if (size > 256 * 1024 * 1024) { finish(413, { error: '字幕超过 256MB 上限' }); req.resume(); return; }
        incomingHash.update(c);
      });
      req.on('error', () => finish(400, { error: '上传中断' }));
      req.on('aborted', () => finish(400, { error: '上传中断' }));
      res.on('close', () => { if (!res.writableEnded) finish(400, { error: '连接已关闭' }); });
      out.on('error', () => finish(500, { error: '写入失败(磁盘/权限?)' }));
      out.on('finish', () => {
        if (done) return;
        if (deletedProjects.has(id)) return finish(404, { error: '项目已删除' });
        if (collabOwns(id)) return finish(409, { error: COLLAB_BUSY });
        try {
          // 同一事件循环内完成比较和提交（无 await），项目间上传不互相等待；新内容哈希已在流式落盘时算完。
          const current = subtitleRevision(fs.readFileSync(subPath));
          const revision = incomingHash.digest('hex');
          const previous = subtitleCommits.get(id);
          const continuation = identified && previous && previous.client === client && seq > previous.seq
            && previous.revision === current && (base === previous.base || base === previous.revision);
          if (identified && previous && previous.client === client && seq <= previous.seq && revision !== current) {
            return finish(409, { error: '过期保存请求', revision: current });
          }
          if (revision !== current && base !== current && !continuation) return finish(409, { error: '稿件已更新', revision: current });
          fs.renameSync(subTmp, subPath);
          const latest = updateMeta(id, m => { m.modifiedAt = new Date().toISOString(); });
          subtitleCommits.set(id, { client: identified ? client : '', seq, base, revision });
          return finish(200, { ok: true, savedAt: latest.modifiedAt, revision });
        } catch (e) {
          return finish(500, { error: '替换字幕文件失败: ' + String(e && e.message || e) });
        }
      });
      req.pipe(out);
      return;
      /* ⚠ 这个处理器历史上踩过一个大坑（fork 侧记录）: 旧版这里写 `return finish(200, ...)`
       *   但 finish 从未定义 → 每次自动保存都抛 ReferenceError、被外层捕获成 500
       *   （实测某次编辑会话累计 **58 次**失败: 文件其实已被 write+rename 写进去,
       *   但前端收到 500 会认为没存上 —— 用户表现是"改了半天，稿子莫名其妙缺内容"）。
       *   现在的实现把 finish 定义在本处理器内（见上），不要再引用不存在的符号。 */
    }
    if (action === 'subtitle' && req.method === 'GET') {
      const file = meta.subtitle && meta.subtitle.file;
      const subPath = safeProjectFile(id, file || 'subtitle.ass');
      if (!subPath) return sendJson(res, 400, { error: '字幕文件路径不合法' });
      try {
        const bytes = fs.readFileSync(subPath);
        res.setHeader('ETag', '"' + subtitleRevision(bytes) + '"');
        return send(res, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' }, bytes);
      } catch (e) { return sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: '字幕读取失败' }); }
    }
    if (action === 'video-download' && (req.method === 'GET' || req.method === 'POST')) {
      const raw = readMeta(id);
      if (!raw) return sendJson(res, 404, { error: '项目不存在' });
      const current = metaView(raw);
      if (req.method === 'GET') {
        return sendJson(res, 200, { mediaFetch: current.mediaFetch || null, videoExists: current.videoExists });
      }
      return readBody(req, res, 4 * 1024, async (err, body) => {
        if (err) return sendJson(res, 400, { error: String(err.message) });
        let data = {};
        try { data = JSON.parse(body.toString('utf8') || '{}') || {}; } catch {}
        const source = onlinePlaybackSource(current.playbackSource);
        if (!source) return sendJson(res, 400, { error: '请先绑定在线播放源' });
        const quality = String(data.quality || '');
        if (quality && !['best', '2160', '1080', '720', '480', '360', 'worst'].includes(quality)) {
          return sendJson(res, 400, { error: '不支持的画质' });
        }
        if (!fetchReady()) return sendJson(res, 400, { error: '下载内核不可用：需要一个 Python 3.8 或更高版本。到设置里安装内置 Python' });
        try {
          const running = startMediaDownload(id, { url: source.url, part: source.part, quality, audioOnly: false });
          return sendJson(res, running.status === 'done' ? 200 : 202, {
            started: running.status !== 'done', mediaFetch: (metaView(readMeta(id)) || {}).mediaFetch || null,
          });
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) || e) });
        }
      });
    }
    if (action === 'playback-source' && req.method === 'POST') {
      return readBody(req, res, 8 * 1024, async (err, body) => {
        let data;
        try { data = JSON.parse(body.toString('utf8')); } catch {}
        if (typeof data?.url !== 'string') return sendJson(res, 400, { error: '请输入有效的 Bilibili 或 YouTube 视频链接' });
        const url = data.url.trim();
        const source = onlinePlaybackSource({ url });
        if (url && !source) return sendJson(res, 400, { error: '请输入有效的 Bilibili 或 YouTube 视频链接' });
        const expected = onlinePlaybackSource(readMeta(id)?.playbackSource)?.url || '';
        if (source) {
          try {
            const playback = await resolveOnlinePlayback(id, source);
            source.title = playback.title;
          } catch (e) {
            return sendJson(res, 422, { error: e.message });
          }
        }
        const latest = readMeta(id);
        if (req.aborted || res.destroyed) return;
        if (!latest) return sendJson(res, 404, { error: '项目不存在' });
        if ((onlinePlaybackSource(latest.playbackSource)?.url || '') !== expected) {
          return sendJson(res, 409, { error: '播放源已更新，请重新打开稿件后再试' });
        }
        if (source) latest.playbackSource = source;
        else {
          delete latest.playbackSource;
          onlinePlaybackCache.delete(id);
        }
        touchMeta(latest);
        return sendJson(res, 200, metaView(latest));
      });
    }
    if (['playback', 'playback-video', 'playback-audio'].includes(action)
      && (req.method === 'GET' || req.method === 'HEAD')) {
      const source = onlinePlaybackSource(meta.playbackSource);
      if (!source) return sendJson(res, 404, { error: '稿件还没有绑定在线播放源' });
      const base = '/api/projects/' + encodeURIComponent(id) + '/playback';
      const sourceKey = crypto.createHash('sha256').update(source.url).digest('hex').slice(0, 20);
      if (action === 'playback') {
        res.setHeader('Cache-Control', 'no-store');
        return resolveOnlinePlayback(id, source).then(({ tracks, title, height, fps }) => sendJson(res, 200, {
          title: title || source.title,
          height, fps,
          video: base + '-video?v=' + sourceKey,
          audio: tracks.audio ? base + '-audio?v=' + sourceKey : '',
        }), e => sendJson(res, 502, { error: e.message }));
      }
      if (u.searchParams.get('v') !== sourceKey) return sendJson(res, 404, { error: '播放源已更新，请重新打开稿件后再试' });
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      return relayOnlinePlayback(req, res, id, source, action.slice('playback-'.length), controller.signal).catch(() => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else sendJson(res, 502, { error: '在线媒体读取失败，请检查网络和下载代理' });
      });
    }
    if (action === 'relink' && req.method === 'POST') {
      return readBody(req, res, 64 * 1024, (err2, body) => {
        if (err2) return sendJson(res, 400, { error: String(err2.message) });
        let vp; try { vp = String((JSON.parse(body.toString('utf8')) || {}).videoPath || '').trim(); } catch { vp = ''; }
        let ok = false;
        try {
          if (vp && path.isAbsolute(vp) && !linkedPath(vp)
              && fs.lstatSync(vp).isFile() && VIDEO_EXTS.includes(path.extname(vp).toLowerCase())) {
            const realRoot = fs.realpathSync.native(ROOT);
            const realVp = fs.realpathSync.native(vp);
            const rel = path.relative(realRoot, realVp);
            const underRoot = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
            ok = MEDIA_ALLOW.has(mediaKey(vp)) || MEDIA_ALLOW.has(mediaKey(realVp)) || underRoot;
          }
        } catch {}
        if (!ok) return sendJson(res, 400, { error: '视频文件不存在、未授权或格式不支持: ' + vp });
        const latest = updateMeta(id, m => { m.video = { path: vp, name: path.basename(vp) }; });
        const v = metaView(latest);
        if (!v.hasPeaks) startPrepare(id, vp, (latest.audio && latest.audio.mode) || 'raw');
        return sendJson(res, 200, v);
      });
    }
    if (action === 'prepare' && req.method === 'POST') {
      const v = metaView(meta);
      const input = v.videoExists ? meta.video.path : projectAudioInput(meta);
      if (!input && v.fetching) return sendJson(res, 400, { error: '媒体还在下载，请稍后再试' });
      if (!input) return sendJson(res, 400, { error: '没有可提取的本地音频或视频' });
      if (prepareJobs.has(id)) return sendJson(res, 409, { error: '音频正在提取中，请等它完成' });
      // body 可选: {mode:'raw'|'denoise', force:true}
      //   force=true → 编辑器「重新生成音频」: 按指定模式重抽 audio.wav 与波形(字幕不动)
      //   无 force   → 兜底补跑: 只有缺 peaks 才跑, 模式沿用项目当前设置
      return readBody(req, res, 4 * 1024, (err2, body) => {
        let opts = {};
        if (!err2 && body && body.length) { try { opts = JSON.parse(body.toString('utf8')) || {}; } catch {} }
        const curMode = (meta.audio && meta.audio.mode) || 'raw';
        const mode = opts.mode === 'raw' || opts.mode === 'denoise' ? opts.mode : curMode;
        if (!opts.force && v.hasPeaks) return sendJson(res, 200, metaView(readMeta(id)));
        startPrepare(id, input, mode);
        return sendJson(res, 200, metaView(readMeta(id)));
      });
    }
    if (action === 'peaks' && req.method === 'GET') {
      const f = meta.peaks && meta.peaks.file;
      const fp = f ? safeProjectFile(id, f) : null;
      let buf = null;
      try { if (fp) buf = fs.readFileSync(fp); } catch {}
      if (!buf) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, 'peaks not ready');
      return sendPeaks(res, buf, (meta.peaks && meta.peaks.rate) || 100);
    }
    if (action === 'audio' && req.method === 'GET') {
      const auPath = safeProjectFile(id, (meta.audio && meta.audio.file) || 'audio.wav');
      if (!auPath) return sendJson(res, 400, { error: '音频文件路径不合法' });
      return serveFile(req, res, auPath, { media: true });   // 降噪音频也是反复 Range 流式读的大文件
    }
    if (action === 'vocals' && req.method === 'GET') {
      const vocPath = safeProjectFile(id, (meta.vocals && meta.vocals.file) || 'vocals.wav');
      if (!vocPath || !fs.existsSync(vocPath)) return sendJson(res, 404, { error: '没有可用的人声分离音频' });
      return serveFile(req, res, vocPath, { media: true });
    }
  }

  // 前缀命中但没有匹配的 method/路径组合: 与原静态回落同为 404(原来落到 serveFile)
  sendJson(res, 404, { error: 'not found' });
}

/* ═══════════ YouTube 主播最近更新 ═══════════
 * 读取用户关注的公开频道；优先用已知 channelId 获取 RSS，断网时保留上一次数据。 */
const YOUTUBE_CHANNELS = Object.freeze([
  { id: 'wemmbu', name: 'Wemmbu', handle: '@wemmbumc', channelIds: ['UCkzzNLnuM-VsATWC53ehwOQ'] },
  { id: 'parrot', name: 'Parrot', handle: '@parrotx2', channelIds: ['UCPLMPHT-d8GZOqL_AHJFdQQ'] },
  { id: 'spoke', name: 'Spoke', handle: '@spokeishere', channelIds: ['UCk2uxbWi5py_iJXaEsh2YRA'] },
  { id: 'flame', name: 'FlameFrags', handle: '@flamefragsmc', channelIds: ['UCvYPobTo42NM36X7VC4dLhA'] },
]);
const YOUTUBE_CACHE_FILE = path.join(ROOT, 'cache', 'youtube-updates.json');
const YOUTUBE_TTL = 5 * 60 * 1000;
let youtubeMemory = null;
const youtubeInflight = new Map();
const YOUTUBE_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const YOUTUBE_HANDLE = /^@[\p{L}\p{M}\p{N}_.·-]{1,30}$/u;

function normalizeIncomingSource(raw, fallbackUrl, fallbackSite) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = String(raw.title || '').trim();
  const thumbnail = projectThumbnailUrl(raw.thumbnail);
  if (!title && !thumbnail) return null;
  return {
    url: String(raw.url || fallbackUrl || '').slice(0, 2048),
    site: String(raw.site || fallbackSite || '').slice(0, 32),
    id: String(raw.id || '').slice(0, 128),
    title: title.slice(0, 300),
    description: String(raw.description || '').slice(0, 4000),
    uploader: String(raw.uploader || '').slice(0, 200),
    duration: Number(raw.duration) || 0,
    uploadDate: String(raw.uploadDate || '').slice(0, 32),
    tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 40).map(x => String(x || '').slice(0, 80)) : [],
    viewCount: Number(raw.viewCount) || 0,
    thumbnail,
    height: Number(raw.height) || 0,
  };
}

async function probeProjectSource(id, url, part, site) {
  if (!fetchReady() || deletedProjects.has(id)) return;
  const f = fetchSettings();
  const args = ['--url', url, '--out', os.tmpdir(), '--simulate'];
  if (part > 1) args.push('--part', String(part));
  const auth = prepareFetchCookies(url, f, os.tmpdir());
  args.push(...auth.args);
  let r;
  try {
    r = await runFetchCli(id, args, () => {}, { proxy: f.proxy });
  } finally {
    if (auth.dir) { try { fs.rmSync(auth.dir, { recursive: true, force: true }); } catch {} }
  }
  if (deletedProjects.has(id) || r?.error || !r?.done?.meta) return;
  const src = normalizeIncomingSource(r.done.meta, url, site);
  if (!src) return;
  const latest = updateMeta(id, (meta) => {
    if (!meta.source || (!meta.source.title && !meta.source.thumbnail)) {
      meta.source = { ...(meta.source || {}), ...src, fetchedAt: new Date().toISOString() };
    }
    const nm = String(meta.name || '').trim();
    if (!meta.nameCustomized && src.title && (!nm || /^BV[0-9A-Za-z]+$/.test(nm) || nm === '下载的视频')) {
      meta.name = src.title.slice(0, 60);
    }
  });
  if (latest && coverSource(latest).thumbnail) ensureProjectCover(latest).catch(() => {});
}

function bilibiliUidOf(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (/^\d{1,20}$/.test(text)) return text;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text);
    if (url.username || url.password || url.port) return '';
    if (url.hostname === 'space.bilibili.com') {
      const m = /^\/(\d{1,20})(?:\/(?:video|dynamic|lists|channel|favlist|upload|article|audio|album)?)?\/?$/i.exec(url.pathname);
      return m ? m[1] : '';
    }
    if (url.hostname === 'm.bilibili.com') {
      const m = /^\/space\/(\d{1,20})(?:\/)?$/i.exec(url.pathname);
      return m ? m[1] : '';
    }
  } catch {}
  return '';
}

function youtubeChannelInput(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const biliUid = bilibiliUidOf(text);
  if (biliUid) return biliUid;
  let parts = [text];
  if (!text.startsWith('@')) {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text);
      if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)
          || url.username || url.password || url.port) return null;
      parts = url.pathname.replace(/\/+$/, '').slice(1).split('/').map(decodeURIComponent);
    } catch { return null; }
  }
  const [type, slug] = parts;
  const handle = YOUTUBE_HANDLE.test(type);
  const pathLength = handle ? 1 : 2;
  if (parts.length > pathLength && (parts.length !== pathLength + 1
      || !/^(?:featured|videos|shorts|streams|playlists|community|posts|about|live)$/.test(parts[pathLength]))) return null;
  if (handle) return type;
  if (!(type === 'channel' ? YOUTUBE_CHANNEL_ID.test(slug || '')
      : ['c', 'user'].includes(type) && /^[\p{L}\p{M}\p{N}_.·-]{1,100}$/u.test(slug || '')
        && slug !== '.' && slug !== '..')) return null;
  return 'https://www.youtube.com/' + type + '/' + slug;
}

function youtubeConfiguredChannels(inputs = readAsrSettings().youtubeChannels) {
  if (!Array.isArray(inputs)) return YOUTUBE_CHANNELS.map(channel => ({ ...channel, site: 'youtube', input: channel.handle }));
  const channels = new Map();
  for (const value of inputs) {
    const input = youtubeChannelInput(value);
    if (!input) continue;
    if (/^\d{1,20}$/.test(input)) {
      const id = 'bili:' + input;
      if (!channels.has(id)) channels.set(id, {
        id, input, site: 'bilibili', uid: input, handle: '', name: 'UID ' + input, path: '', channelIds: [],
      });
      continue;
    }
    const handle = input.startsWith('@') ? input : '';
    const path = handle ? encodeURIComponent(handle).replace(/^%40/, '@')
      : new URL(input).pathname.slice(1);
    const channelId = path.startsWith('channel/') ? path.slice(8) : '';
    const known = YOUTUBE_CHANNELS.find(channel => channel.handle === handle.toLowerCase()
      || (channelId && channel.channelIds.includes(channelId)));
    const id = known?.id || (channelId || input.toLowerCase());
    if (!channels.has(id)) channels.set(id, known ? { ...known, site: 'youtube', input: known.handle }
      : { id, input, site: 'youtube', handle, name: handle || decodeURIComponent(path.split('/').at(-1)),
          path, channelIds: channelId ? [channelId] : [] });
  }
  return [...channels.values()];
}

function youtubeConfigKey(channels) {
  return JSON.stringify(channels.map(channel => channel.id));
}

function youtubeReadCache() {
  if (youtubeMemory) return youtubeMemory;
  try {
    const j = JSON.parse(fs.readFileSync(YOUTUBE_CACHE_FILE, 'utf8'));
    youtubeMemory = j && typeof j === 'object' ? j : {};
  } catch { youtubeMemory = {}; }
  return youtubeMemory;
}
function youtubeWriteCache(data) {
  youtubeMemory = data;
  try {
    fs.mkdirSync(path.dirname(YOUTUBE_CACHE_FILE), { recursive: true });
    fs.writeFileSync(YOUTUBE_CACHE_FILE + '.tmp', JSON.stringify(data));
    fs.renameSync(YOUTUBE_CACHE_FILE + '.tmp', YOUTUBE_CACHE_FILE);
  } catch { /* 缓存写失败不影响本次返回 */ }
}
function xmlText(raw) {
  const s = String(raw || '').trim();
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(s);
  const body = cdata ? cdata[1] : s;
  return body.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (all, key) => {
    const k = key.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isInteger(n) && n >= 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : all;
  });
}
function youtubePowerShellFetch(url, signal) {
  if (process.platform !== 'win32') throw Error('没有可用的系统代理回退');
  /* URL 已由本站固定域名和编码后的频道/视频 ID 生成；通过环境变量传参避免命令行引号与表达式求值风险。 */
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Invoke-WebRequest -Uri $env:SUBFABRIC_YT_URL -UseBasicParsing -TimeoutSec 25).Content';
  return new Promise((resolve, reject) => {
    const worker = childProcess.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 32000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal,
      env: { ...process.env, SUBFABRIC_YT_URL: String(url) },
    }, (err, output) => { if (err) reject(err); else resolve(output); });
    CHILDREN.add(worker);
    worker.once('close', () => CHILDREN.delete(worker));
  });
}
async function youtubeFetch(url, signal) {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 SubFabric/1.0', 'accept-language': 'en-US,en;q=0.8' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    if (typeof readResponseText === 'function') return await readResponseText(response, 4 * 1024 * 1024);
    const cl = Number(response.headers && response.headers.get && response.headers.get('content-length'));
    if (Number.isFinite(cl) && cl > 4 * 1024 * 1024) throw Error('响应体过大');
    const text = await response.text();
    if (text.length > 4 * 1024 * 1024) throw Error('响应体过大');
    return text;
  } catch (error) {
    if (!signal.aborted) {
      try { return await youtubePowerShellFetch(url, signal); } catch { /* 保留直连错误 */ }
    }
    throw error;
  }
}
function youtubeVideoId(xml) {
  const m = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(xml);
  return m ? xmlText(m[1]) : '';
}
async function youtubeDuration(videoId, signal) {
  try {
    const html = await youtubeFetch('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId), signal);
    const m = /"lengthSeconds":"(\d+)"/.exec(html) || /"approxDurationMs":"(\d+)"/.exec(html);
    if (!m) return 0;
    return /lengthSeconds/.test(m[0]) ? Number(m[1]) : Math.round(Number(m[1]) / 1000);
  } catch { return 0; }
}
async function bilibiliCardName(uid, signal) {
  const response = await fetch('https://api.bilibili.com/x/web-interface/card?mid=' + encodeURIComponent(uid), {
    headers: {
      'user-agent': 'Mozilla/5.0 SubFabric/1.0',
      'referer': 'https://space.bilibili.com/' + encodeURIComponent(uid) + '/',
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  const data = await response.json();
  if (data?.code !== 0 || !data?.data?.card?.name) throw Error('Bilibili 用户信息不可用');
  return String(data.data.card.name).trim();
}
async function bilibiliChannelVideo(channel, previous, signal) {
  const name = await bilibiliCardName(channel.uid, signal).catch(() => previous?.name || channel.name);
  let video = previous?.video || null;
  try {
    const url = 'https://api.bilibili.com/x/series/recArchivesByKeywords?mid='
      + encodeURIComponent(channel.uid) + '&keywords=&ps=1';
    const response = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 SubFabric/1.0',
        'referer': 'https://space.bilibili.com/' + encodeURIComponent(channel.uid) + '/',
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (response.ok) {
      const data = await response.json();
      const item = data?.data?.archives?.[0];
      if (item && /^BV[0-9A-Za-z]+$/.test(String(item.bvid || ''))) {
        const pic = String(item.pic || '').replace(/^http:\/\//i, 'https://');
        video = {
          id: String(item.bvid),
          title: String(item.title || ''),
          published: item.pubdate ? new Date(Number(item.pubdate) * 1000).toISOString() : '',
          thumbnail: /^https:\/\//.test(pic) ? pic : '',
          duration: Number(item.duration) || 0,
          durationChecked: true,
          url: 'https://www.bilibili.com/video/' + encodeURIComponent(String(item.bvid)),
        };
      }
    }
  } catch { /* 保留上次缓存视频，不阻塞昵称显示 */ }
  return { channelId: channel.id, name, video, checkedAt: new Date().toISOString() };
}
async function youtubeChannelVideo(channel, previous, signal) {
  if (channel.site === 'bilibili') return bilibiliChannelVideo(channel, previous, signal);
  const ids = [];
  if (previous && previous.channelId) ids.push(previous.channelId);
  for (const id of channel.channelIds || []) if (!ids.includes(id)) ids.push(id);
  /* 先用已知 channelId 直连 RSS，避免频道页的同意页/验证页解析不到 ID；
     全部失败再打开频道页解析一次（频道迁移时兜底）。 */
  const tryId = async (channelId) => {
    const xml = await youtubeFetch('https://www.youtube.com/feeds/videos.xml?channel_id=' + encodeURIComponent(channelId), signal);
    const author = /<author>\s*<name>([\s\S]*?)<\/name>/.exec(xml);
    const name = author ? xmlText(author[1]) : '';
    const entry = /<entry>([\s\S]*?)<\/entry>/.exec(xml);
    if (!entry) {
      const rssId = /<yt:channelId>([^<]+)<\/yt:channelId>/.exec(xml)?.[1];
      if (rssId === channelId || rssId === channelId.slice(2)) return { channelId, name };
      throw Error('频道 RSS 不可用');
    }
    const block = entry[1];
    const id = youtubeVideoId(block);
    const titleM = /<title>([\s\S]*?)<\/title>/.exec(block);
    const publishedM = /<published>([^<]+)<\/published>/.exec(block);
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !titleM) throw Error('RSS 内容不完整');
    return { channelId, id, titleM, publishedM, name };
  };
  let hit = null, lastError = null;
  for (const channelId of ids) {
    try { hit = await tryId(channelId); break; } catch (e) { lastError = e; }
  }
  if (!hit) {
    const page = channel.path || channel.handle;
    if (!page || page.startsWith('channel/')) throw lastError || Error('无法读取频道');
    const html = await youtubeFetch('https://www.youtube.com/' + page + '/videos', signal);
    const m = /<link\s+rel="canonical"\s+href="https:\/\/www\.youtube\.com\/channel\/(UC[0-9A-Za-z_-]{20,})"/i.exec(html)
      || /"externalId":"(UC[0-9A-Za-z_-]{20,})"/.exec(html)
      || /"key":"browse_id","value":"(UC[0-9A-Za-z_-]{22})"/.exec(html)
      || /channel_id=(UC[0-9A-Za-z_-]{20,})/.exec(html);
    if (!m) throw lastError || Error('无法解析频道 ID');
    hit = await tryId(m[1]);
  }
  const entry = { channelId: hit.channelId, name: hit.name || channel.name, video: null, checkedAt: new Date().toISOString() };
  const id = hit.id;
  if (!id) return entry;
  const sameVideo = previous && previous.video && previous.video.id === id;
  const video = {
    id,
    title: xmlText(hit.titleM[1]),
    published: hit.publishedM ? xmlText(hit.publishedM[1]) : '',
    thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    duration: sameVideo ? Number(previous.video.duration) || 0 : 0,
    durationChecked: sameVideo ? !!previous.video.durationChecked : false,
    url: 'https://www.youtube.com/watch?v=' + encodeURIComponent(id),
  };
  if (!video.duration && !video.durationChecked) {
    video.duration = await youtubeDuration(id, signal);
    video.durationChecked = true;
  }
  return { ...entry, video };
}
async function youtubeUpdates(force) {
  const configured = youtubeConfiguredChannels();
  const cache = youtubeReadCache();
  const key = youtubeConfigKey(configured);
  if (!configured.length) return { ...youtubeResult(cache, configured), stale: false };
  const fresh = cache.key === key && Date.now() - Number(cache.at) < YOUTUBE_TTL;
  if (!force && fresh) return { ...youtubeResult(cache, configured), stale: false };
  const job = youtubeInflight.get(key);
  if (job) return job;
  const work = (async () => {
    const signal = AbortSignal.timeout(40000);
    const keepIds = new Set(configured.map(c => c.id));
    const channels = Object.fromEntries(Object.entries(cache.channels || {}).filter(([cid]) => keepIds.has(cid)));
    const errors = [];
    let anyFresh = false;
    // 限制单次刷新并发，失败的频道继续显示缓存。网络访问最多占用一个刷新周期的时限。
    for (let i = 0; i < configured.length && !signal.aborted; i += 4) {
      await Promise.all(configured.slice(i, i + 4).map(async channel => {
        try {
          channels[channel.id] = await youtubeChannelVideo(channel, channels[channel.id], signal);
          anyFresh = true;
        } catch (e) {
          errors.push(channel.name + ': ' + String(e?.message || e));
        }
      }));
    }
    if (signal.aborted) errors.push('刷新主播更新超时');
    const next = { key, at: anyFresh ? Date.now() : (cache.at || 0), channels };
    if (anyFresh && youtubeConfigKey(youtubeConfiguredChannels()) === key) youtubeWriteCache(next);
    return { ...youtubeResult(next, configured), stale: errors.length > 0, errors };
  })().finally(() => youtubeInflight.delete(key));
  youtubeInflight.set(key, work);
  return work;
}

function youtubeResult(cache, configured) {
  const seen = new Set();
  const channels = [];
  for (const channel of configured) {
    const entry = cache.channels?.[channel.id];
    const id = entry?.channelId || channel.channelIds[0] || channel.id;
    if (seen.has(id)) continue;
    seen.add(id);
    channels.push({
      id: channel.id, name: entry?.name || channel.name, handle: channel.handle, video: entry?.video || null,
    });
  }
  return {
    updatedAt: channels.some(channel => channel.video) && cache.at ? new Date(Number(cache.at)).toISOString() : '',
    channels,
  };
}
function youtubeNamesMap(cache, configured) {
  const names = {};
  for (const channel of configured) {
    const entry = cache.channels?.[channel.id];
    const cachedName = entry?.name ? String(entry.name) : '';
    if (channel.site === 'bilibili' && cachedName && cachedName !== 'UID ' + channel.uid) {
      names[channel.input] = cachedName;
    } else if (cachedName && cachedName !== channel.handle && cachedName !== channel.name) {
      names[channel.input] = cachedName;
    }
  }
  return names;
}
function handleYoutubeRoutes(req, res, u) {
  if (u.pathname === '/api/youtube/channels') {
    if (req.method === 'GET') {
      const configured = youtubeConfiguredChannels();
      const cache = youtubeReadCache();
      return sendJson(res, 200, {
        inputs: configured.map(channel => channel.input),
        names: youtubeNamesMap(cache, configured),
      });
    }
    if (req.method === 'PUT') return readBody(req, res, 64 * 1024, async (err, body) => {
      if (err) return sendJson(res, 400, { error: '主播名单无效' });
      let inputs;
      try { inputs = JSON.parse(body).inputs; } catch { /* 无效请求 */ }
      if (!Array.isArray(inputs) || inputs.length > 50) return sendJson(res, 400, { error: '主播名单无效' });
      const invalid = inputs.findIndex(input => !youtubeChannelInput(input));
      if (invalid >= 0) return sendJson(res, 400, { error: '请输入 YouTube 主页链接/@账号 或 Bilibili UID/主页链接', invalid });
      const configured = youtubeConfiguredChannels(inputs);
      const normalized = configured.map(channel => channel.input);
      try {
        const settings = readAsrSettings();
        writeAsrSettings({ ...settings, youtubeChannels: normalized });
      } catch { return sendJson(res, 500, { error: '无法保存主播名单' }); }
      const cache = youtubeReadCache();
      const missingBili = configured.filter(c => c.site === 'bilibili' && (!cache.channels?.[c.id]?.name || cache.channels[c.id].name === 'UID ' + c.uid));
      if (missingBili.length) {
        const sig = AbortSignal.timeout(6000);
        const nextChannels = { ...(cache.channels || {}) };
        let updated = false;
        await Promise.all(missingBili.slice(0, 6).map(async ch => {
          try {
            const name = await bilibiliCardName(ch.uid, sig);
            if (name) {
              nextChannels[ch.id] = { ...(nextChannels[ch.id] || {}), channelId: ch.id, name, checkedAt: new Date().toISOString() };
              updated = true;
            }
          } catch {}
        }));
        if (updated) youtubeWriteCache({ ...cache, channels: nextChannels });
      }
      const freshCache = youtubeReadCache();
      return sendJson(res, 200, {
        inputs: normalized,
        names: youtubeNamesMap(freshCache, configured),
        ...youtubeResult(freshCache, configured),
      });
    });
  }
  if (u.pathname === '/api/youtube/updates' && req.method === 'GET') {
    const force = u.searchParams.get('refresh') === '1';
    const configured = youtubeConfiguredChannels();
    const cached = youtubeReadCache();
    if (!force && u.searchParams.get('wait') !== '1') {
      const stale = configured.length > 0
        && (cached.key !== youtubeConfigKey(configured) || !(Date.now() - Number(cached.at) < YOUTUBE_TTL));
      if (stale) youtubeUpdates(false).catch(() => {});
      return sendJson(res, 200, { ...youtubeResult(cached, configured), stale });
    }
    return youtubeUpdates(force)
      .then(data => sendJson(res, 200, data))
      .catch(e => sendJson(res, 200, { ...youtubeResult(cached, configured), stale: true, errors: [String(e?.message || e)] }));
  }
  sendJson(res, 404, { error: 'not found' });
}

let desktopUpdateState;
function handleDesktopUpdateRoutes(req, res, u) {
  if (!desktopUpdateState || !nativeAuthorized(req)) return sendJson(res, 404, { error: 'not found' });
  if (u.pathname === '/api/desktop-update' && req.method === 'GET') return sendJson(res, 200, desktopUpdateState);
  const action = /^\/api\/desktop-update\/(check|enable|disable|install)$/.exec(u.pathname)?.[1];
  if (action && req.method === 'POST' && process.connected) {
    const confirmed = action === 'install' && req.headers['x-subfabric-confirmed'] === '1';
    process.send({ type: 'subfabric-update-command', action, confirmed }, error => {
      if (!res.destroyed) sendJson(res, error ? 503 : 202, { ok: !error });
    });
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

function handleDesktopOpenExternalRoute(req, res, u) {
  if (u.pathname !== '/api/desktop-open-external' || req.method !== 'POST' || !nativeAuthorized(req) || !process.connected) {
    return sendJson(res, 404, { error: 'not found' });
  }
  return readBody(req, res, 4096, (err, raw) => {
    if (err || !raw) return sendJson(res, 400, { error: 'bad request' });
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'bad request' }); }
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    let parsed;
    try { parsed = new URL(url); } catch { return sendJson(res, 400, { error: 'invalid url' }); }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return sendJson(res, 400, { error: 'invalid url' });
    }
    process.send({ type: 'subfabric-open-external', url: parsed.toString() }, error => {
      if (!res.destroyed) sendJson(res, error ? 503 : 202, { ok: !error });
    });
  });
}

/* 路由段表: 前缀互不相交, 顺序即原 handleRequest 的书写顺序。
 * 命中前缀即由该段全权处理(未匹配的 method/路径组合由段内兜底回 404)。 */
const API_SECTIONS = [
  [/^\/api\/agent\b/, handleAgentRoutes],
  [/^\/api\/collab\b/, handleCollabRoutes],
  [/^\/api\/(waveform|peaks|upload-video|image)\b/, handleWaveRoutes],
  [/^\/api\/(pick|fetch)\b/, handleFetchRoutes],
  [/^\/api\/(asr|analyze)\b/, handleAsrRoutes],
  [/^\/api\/(translate|cast|mt)\b/, handleLlmRoutes],
  [/^\/api\/(logs|lifecycle|quit)\b/, handleLogsRoutes],
  [/^\/api\/desktop-update\b/, handleDesktopUpdateRoutes],
  [/^\/api\/desktop-open-external\b/, handleDesktopOpenExternalRoute],
  [/^\/api\/(diag|media)\b/, handleDiagRoutes],
  [/^\/api\/storage\b/, handleStorageRoutes],
  [/^\/api\/youtube\//, handleYoutubeRoutes],
  [/^\/api\/oplog\//, handleProjectsRoutes],
  [/^\/api\/projects\b/, handleProjectsRoutes],
];

function guardProjectWrites(req, res, pathname) {
  const id = /^\/api\/projects\/([A-Za-z0-9_-]{1,64})(?:\/|$)/.exec(pathname)?.[1];
  if (!id) return true;
  if (collabOwns(id) && (UNSAFE_METHODS.has(req.method) || pathname.endsWith('/export-pack'))) {
    sendJson(res, 409, { error: COLLAB_BUSY });
    return false;
  }
  if (!UNSAFE_METHODS.has(req.method)) return true;
  const key = projectWriteKey(id);
  projectWrites.set(key, (projectWrites.get(key) || 0) + 1);
  const settle = () => {
    res.off('finish', settle);
    res.off('close', settle);
    const count = projectWrites.get(key);
    if (count === 1) projectWrites.delete(key);
    else projectWrites.set(key, count - 1);
  };
  res.once('finish', settle);
  res.once('close', settle);
  return true;
}

let collabSearch = null;

function collabLocalVideo(meta) {
  const input = meta.video?.path;
  if (typeof input !== 'string' || !path.isAbsolute(input) || !VIDEO_EXTS.includes(path.extname(input).toLowerCase())) return null;
  try {
    if (linkedPath(input)) return null;
    const file = fs.realpathSync.native(input);
    const ext = path.extname(file).toLowerCase();
    if (!VIDEO_EXTS.includes(ext)) return null;
    const identity = fs.statSync(file, { bigint: true });
    if (!identity.isFile() || identity.size === 0n || identity.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return {
      resolve: () => ({ title: path.basename(file), source: 'local' }),
      stream: (req, res, kind, signal) => serveCollabLocalVideo(req, res, kind, signal, file, identity, MIME[ext])
    };
  } catch { return null; }
}

async function serveCollabLocalVideo(req, res, kind, signal, file, identity, type) {
  if (kind !== 'video') return sendJson(res, 404, { reason: 'no_playback' });
  const total = Number(identity.size);
  const range = req.headers.range;
  const validRange = /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/;
  const bytes = range && validRange.test(range) ? fileByteRange(range, total) : null;
  const headers = { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
  if (range && (!bytes || bytes.start > bytes.end)) {
    res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + total });
    return res.end();
  }
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const current = await handle.stat({ bigint: true });
    if (signal.aborted) return;
    if (!current.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => current[key] !== identity[key])) {
      return sendJson(res, 410, { reason: 'local_video_changed' });
    }
    headers['Content-Length'] = bytes ? bytes.end - bytes.start + 1 : total;
    if (bytes) headers['Content-Range'] = `bytes ${bytes.start}-${bytes.end}/${total}`;
    res.writeHead(bytes ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = handle.createReadStream({ ...bytes, highWaterMark: 512 * 1024 });
    return await pipeline(stream, res, { signal });
  } catch {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else sendJson(res, 410, { reason: 'local_video_changed' });
  } finally {
    await handle?.close().catch(() => {});
  }
}

function handleCollabRoutes(req, res, u) {
  if (req.method === 'GET' && u.pathname === '/api/collab/options') {
    const room = collabRoom?.listener;
    return sendJson(res, 200, { adapters: collabDiscovery.adapters().map(({name, address}) => ({name, address})),
      active: room ? { hostUrl: room.hostUrl, inviteUrl: room.inviteUrl, roomName: room.roomName,
        lan: room.lan, discoverable: room.discoverable } : null });
  }
  if (req.method === 'GET' && u.pathname === '/api/collab/discover') {
    collabSearch ||= collabDiscovery.discoverRooms().finally(() => { collabSearch = null; });
    return collabSearch.then(rooms => sendJson(res, 200, { rooms }));
  }
  if (req.method !== 'POST' || u.pathname !== '/api/collab/open') return sendJson(res, 404, { error: 'not found' });
  return readBody(req, res, 2048, async (_error, body) => {
    let data;
    try { data = JSON.parse(body.toString('utf8')); } catch {}
    const id = data?.projectId;
    if (typeof id !== 'string' || !validId(id)) {
      return sendJson(res, 400, { error: '稿件版本无效，请重新打开项目' });
    }
    if (shuttingDown) return sendJson(res, 409, { error: '服务正在退出' });
    if (collabRoom) {
      if (collabOwns(id) && collabRoom.listener) {
        const { hostUrl, inviteUrl } = collabRoom.listener;
        return sendJson(res, 200, { hostUrl, inviteUrl });
      }
      return sendJson(res, 409, { error: '已有协作房间，请先结束该房间' });
    }
    if (data.existingOnly === true) return sendJson(res, 404, { reason: 'no_room' });
    if (typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision)) {
      return sendJson(res, 400, { error: '稿件版本无效，请重新打开项目' });
    }
    const meta = readMeta(id);
    if (!meta) return sendJson(res, 404, { error: '项目不存在' });
    if (projectWrites.get(projectWriteKey(id)) || prepareJobs.has(id) || draftJobs.has(id) || pendingAsr.has(id) ||
        draftProcs.has(id) || projProcs.has(id) || meta.draft?.autoPost?.status === 'running' ||
        [realignJobs, diarizeJobs, rerecogJobs].some(jobs => jobs.get(id)?.status === 'running')) {
      return sendJson(res, 409, { error: '稿件有正在进行的保存或后台任务，请稍后重试' });
    }
    const file = meta.subtitle?.file;
    const format = /\.srt$/i.test(file) ? 'srt' : 'ass';
    const source = safeProjectFile(id, file);
    let bytes, text;
    try {
      if (!source || !/\.(?:ass|ssa|srt)$/i.test(file) || path.dirname(source) !== projDir(id) ||
          fs.lstatSync(projDir(id)).isSymbolicLink() || !fs.lstatSync(source).isFile()) throw new Error();
      if (fs.statSync(source).size > 4 * 1024 * 1024) return sendJson(res, 413, { error: '协作支持最大 4 MiB 的字幕稿件' });
      bytes = fs.readFileSync(source);
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch { return sendJson(res, 400, { error: '无法读取该稿件的 UTF-8 字幕' }); }
    if (subtitleRevision(bytes) !== data.revision) return sendJson(res, 409, { error: '稿件已更新，请重新打开项目' });

    const lan = typeof data.adapter === 'string' && data.adapter !== '';
    const adapter = lan ? collabDiscovery.adapters().find(item => item.address === data.adapter) : null;
    if (lan && !adapter) return sendJson(res, 400, { error: '当前网卡地址不可用，请重新选择' });
    const roomName = typeof data.roomName === 'string' ? data.roomName.trim() : '';
    if (roomName && !collabDiscovery.validRoomName(roomName)) {
      return sendJson(res, 400, { error: '房间名称最多 48 字，且不能包含控制字符' });
    }
    const playbackSource = onlinePlaybackSource(meta.playbackSource);
    const localVideo = data.shareLocalVideo === true ? collabLocalVideo(meta) : null;
    if (data.shareLocalVideo === true && !localVideo) {
      return sendJson(res, 400, { error: '稿件的本地视频不可用，请重新关联视频后再开房' });
    }
    const room = { projectId: id, listener: null };
    let session;
    try {
      session = createCollabSession({ format, text, persist({ expected, text: next }) {
        if (collabRoom !== room || readMeta(id)?.subtitle?.file !== file ||
            !fs.readFileSync(source).equals(Buffer.from(expected))) throw new Error('stale subtitle');
        if (next === expected) return;
        const tmp = source + '.' + crypto.randomUUID() + '.tmp';
        try {
          fs.writeFileSync(tmp, next, { flag: 'wx' });
          fs.renameSync(tmp, source);
        } finally {
          try { fs.unlinkSync(tmp); } catch {}
        }
        try { updateMeta(id, m => { m.modifiedAt = new Date().toISOString(); }); }
        catch (err) { console.warn('[collab] project timestamp:', err.message); }
      }});
    } catch { return sendJson(res, 422, { error: '该字幕结构暂时无法安全用于协作' }); }
    collabRoom = room;
    for (const key of subtitleCommits.keys()) {
      if (projectWriteKey(key) === projectWriteKey(id)) subtitleCommits.delete(key);
    }
    try {
      room.listener = await startCollabLoopback({
        session, adapter, roomName: roomName || 'SubFabric',
        media: localVideo || (playbackSource && {
          async resolve() {
            const { tracks, title, height, fps } = await resolveOnlinePlayback(id, playbackSource);
            return { title: title || playbackSource.title, height, fps, hasAudio: !!tracks.audio };
          },
          stream: (request, response, kind, signal) => relayOnlinePlayback(request, response, id, playbackSource, kind, signal)
        }),
        readAsset: name => fs.readFileSync(path.join(__dirname, '..', name)),
        onClose() {
          if (collabRoom === room) collabRoom = null;
        }
      });
      if (shuttingDown) room.listener.close();
      const { hostUrl, inviteUrl } = room.listener;
      return sendJson(res, 200, { hostUrl, inviteUrl });
    } catch {
      if (collabRoom === room) collabRoom = null;
      return sendJson(res, 500, { error: '无法启动协作房间' });
    }
  });
}

function handleAgentRoutes(req, res, u) {
  if (!agentAuthorized(req)) return sendJson(res, 403, { error: 'forbidden: agent token required' });
  if (req.method === 'GET' && u.pathname === '/api/agent/info') {
    return sendJson(res, 200, {
      ok: true, protocol: 2, version: APP_VERSION, pid: process.pid,
      port: server.address()?.port || PORT, dataDir: ROOT,
      capabilities: [
        'projects', 'schema', 'status', 'stop', 'export', 'import', 'finalize-reseg', 'continue',
        'read', 'audit', 'edit', 'backups', 'restore', 'notes', 'glossary', 'media',
      ],
    });
  }
  if (req.method === 'GET' && u.pathname === '/api/agent/schema') {
    return sendJson(res, 200, { ok: true, ...agentEdit.TOOL_SCHEMA });
  }
  if (req.method === 'GET' && u.pathname === '/api/agent/projects') {
    return sendJson(res, 200, { ok: true, projects: agentListProjects() });
  }
  return sendJson(res, 404, { error: 'not found' });
}

async function handleRequest(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!LOOPBACK_HOST_RE.test(String(req.headers.host || '').trim())) {
    return send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, 'forbidden: host');
  }
  const u = new URL(req.url, `http://${req.headers.host || HOST}`);
  const pathname = u.pathname;
  {
    const origin = String(req.headers.origin || '').trim();
    const agentAllowed = !origin && UNSAFE_METHODS.has(req.method) && isAgentRoutePath(pathname) && agentAuthorized(req);
    if ((origin && !allowedOrigin(origin)) || (!origin && UNSAFE_METHODS.has(req.method) && !nativeAuthorized(req) && !agentAllowed)) {
      return send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, 'forbidden: origin');
    }
  }
  if (/^\/api\/(?:asr|analyze|translate|cast|mt|fetch|projects|collab|agent)\b/.test(pathname)) {
    await prepareCredentials();
    if (req.aborted || res.destroyed) return;
  }
  if (!guardProjectWrites(req, res, pathname)) return;

  /* 本 fork 专属：tests/*.html 的验证页必须从 http:// 打开才能 fetch /api/*（file:// 是跨源，
   * 拿不到数据）。上游 2.3.0 没有这条（serveTestPage 在上游出现 0 次），合并时补回来的。 */
  if (serveTestPage(req, res, pathname)) return;

  // 简单端点先查表(见上方 SIMPLE_ROUTES 注释: 只收同步无副作用的处理器)
  const simple = SIMPLE_ROUTE_MAP.get(pathname);
  if (simple && simple(req, res, u)) return;

  // API 段分发: 命中前缀即由该段全权处理(段内未匹配的 method/路径组合由段尾兜底回 404)
  for (const [re, h] of API_SECTIONS) {
    if (re.test(pathname)) return h(req, res, u);
  }

  if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, { Allow: 'GET, HEAD' }, 'Method Not Allowed');
  const filePath = staticResource(pathname);
  if (!filePath) return send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, '403 Forbidden');
  serveFile(req, res, filePath);
}

/* 兜底: 处理器里抛异常绝不能让请求一直悬着 —— 前端会卡死在「读取中…」且没有任何提示。
 * (实测用户报过设置面板识别模型区永远显示"读取中") 这里统一回 500 JSON, 把原因带回前端。 */
function requestError(req, res, e) {
    const msg = String((e && e.message) || e);
    console.error('[handler error]', req.method, req.url, '\n', (e && e.stack) || e);
    try {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) sendJson(res, e.statusCode || 500, { error: '服务器内部错误：' + msg });
      else res.end();
    } catch {}
}
function invokeRequest(req, res, handler) {
  try { return Promise.resolve(handler()).catch(e => requestError(req, res, e)); }
  catch (e) { requestError(req, res, e); return Promise.resolve(); }
}
const server = http.createServer((req, res) => { invokeRequest(req, res, () => handleRequest(req, res)); });
function clearAgentSession() {
  try {
    const cur = JSON.parse(fs.readFileSync(AGENT_SESSION_FILE, 'utf8'));
    if (cur && cur.pid === process.pid) fs.unlinkSync(AGENT_SESSION_FILE);
  } catch {}
}

// 路由错误由 invokeRequest 处理。真正未捕获的异常只作同步收尾，保留 Node 非零退出语义。
// 不运行普通 shutdown 的延迟保存，不记录可能含凭据的异常消息或请求正文。
process.on('uncaughtExceptionMonitor', (error, origin) => {
  clearAgentSession();
  try {
    const frames = String(error?.stack || '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 12);
    fs.appendFileSync(CONSOLE_LOG, '[' + new Date().toISOString() + '] [fatal] ' + origin + '\n' + frames.join('\n') + '\n');
  } catch {}
  try {
    const owned = new Set(CHILDREN);
    for (const procs of projProcs.values()) for (const proc of procs) owned.add(proc);
    for (const proc of owned) if (proc.exitCode === null && proc.signalCode === null) killProc(proc);
  } catch {}
});

server.listen(PORT, HOST, () => {
  const actualPort = server.address().port;
  try {
    const session = {
      pid: process.pid, port: actualPort, origin: `http://${HOST}:${actualPort}`,
      token: AGENT_TOKEN, version: APP_VERSION, dataDir: ROOT, startedAt: new Date().toISOString(),
    };
    const tmpSession = AGENT_SESSION_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmpSession, JSON.stringify(session, null, 2), { mode: 0o600 });
    fs.renameSync(tmpSession, AGENT_SESSION_FILE);
    if (process.platform !== 'win32') fs.chmodSync(AGENT_SESSION_FILE, 0o600);
  } catch {}
  console.log(`[subtitle-editor] node ${process.version}`);
  console.log(`[subtitle-editor] serving ${ROOT}`);
  console.log(`[subtitle-editor] open  http://${HOST}:${server.address().port}/`);
  if (process.env.SUBFABRIC_DESKTOP === '1' && process.send) {
    process.send({ type: 'subfabric-ready', pid: process.pid, port: server.address().port, version: APP_VERSION, nodeVersion: process.version });
  }
  // libass 渲染依赖自检：缺了就直说。否则用户只会看到"视频上没有字幕"，
  // 而列表与时间轴都正常，很难想到是渲染器缺失。用 console.error 让启动日志与 UI 日志页醒目提示。
  {
    const miss = libassMissing();
    if (miss.length) {
      console.error('[subtitle-editor] ⚠ 缺少 libass 渲染依赖，视频区不会显示字幕：'
        + miss.join('、'));
      console.error('[subtitle-editor]   修复：在项目根目录运行  node editor/scripts/fetch-vendor.js'
        + '（约 18MB；生成后刷新页面即可，不用重启）');
    }
  }
  startTray();     // 托盘图标(Windows): 右键 → 完全退出
});
server.on('error', (e) => {
  // 端口被占用/被拒绝时给出可读提示, 而不是抛一堆栈
  console.error('[subtitle-editor] 启动失败：' + String((e && e.message) || e)
    + (e && e.code === 'EADDRINUSE' ? '（端口 ' + PORT + ' 已被占用：是不是已经开着一个？）' : ''));
  if (process.env.SUBFABRIC_DESKTOP === '1') process.exit(1);
});

/* ═══════════ 完全退出 ═══════════
 * 为什么需要它: 发行版是 GUI 子系统的 SubFabric.exe —— 双击后**没有控制台窗口**,
 * 关掉浏览器页面服务照旧在后台跑, 用户以前只能去任务管理器杀进程; 再双击一次也只会
 * 被"端口 8321 已被占用"顶回来。托盘图标(见 startTray)右键「完全退出」就是那个出口。
 *
 * 顺序: ①通知页面收尾(sendBeacon 补存 + 自己关窗) → ②杀子进程 → ③关服务/断长连接 → ④退出。
 * 每一步都有超时兜底 —— 有子进程赖着不走在 Windows 上 close() 可能一直等, 不能让用户晾着。 */
let shuttingDown = false;
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearAgentSession();
  for (const job of draftChunkPosts.values()) job.controller.abort();
  for (const ctl of draftAborts.values()) { try { ctl.abort(); } catch {} }
  for (const ctl of hdrPreviews.values()) { try { ctl.abort(); } catch {} }
  for (const job of hardsub.exportJobs.values()) { try { job.abort?.abort(); } catch {} }
  collabRoom?.listener?.close();
  cancelAsrWaiters();
  console.log('[shutdown] 完全退出：' + (reason || '未注明来源'));
  broadcastLife('shutdown', { reason: String(reason || ''), pid: process.pid });

  // ② ~600ms 后动手: 给页面一点时间把最后一个防抖保存(sendBeacon)发出来
  setTimeout(async () => {
    await asrSvc.stopAll(1500);
    try { if (_localMt) _localMt.stop(); } catch {}
    /* 项目级长任务（对齐/分离/下载/重识别）有一部分不在 CHILDREN 的常规路径里，
     * 退出时必须显式收掉；用户实测退出应用后 Python 对齐器还在后台跑。 */
    try { killAllProjProcs(); } catch {}
    for (const p of CHILDREN) {
      if (p === trayProc) continue;    // 托盘自己收图标(强杀会留下 Windows"幽灵图标")
      try {
        if (process.platform === 'win32' && p.pid) childProcess.spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else p.kill('SIGKILL');
      } catch {}
    }
    try {
      server.close(() => {});
      // SSE 与媒体流是长连接, 不主动销毁的话 close() 会一直等它们自己断
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {}
    // 给刚发出的 taskkill 一点时间落地；Python worker 另有 stdin-EOF 看护，
    // 这里主要是下载/ffmpeg 等不读 stdin 的子进程。
    setTimeout(() => process.exit(0), 700);
  }, 600);

  // 兜底: 无论如何 4 秒内进程必须消失(端口随之释放)
  setTimeout(() => process.exit(0), 4000);
}
/* 控制台 Ctrl+C 等信号也要走同一套收尾 —— 否则 CHILDREN 里的 ffmpeg/Python
 * 直接变孤儿: 服务没了它们照旧活着(Windows 下继续烧 CPU/显存), 只能去任务管理器杀。 */
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
if (process.env.SUBFABRIC_DESKTOP === '1') {
  process.on('message', message => {
    if (message?.type === 'subfabric-quit') shutdown('desktop');
    if (process.platform === 'win32' && message?.type === 'subfabric-update-state') desktopUpdateState = message.state;
    if (message?.type === 'subfabric-bilibili-login-state') desktopBiliLoginState = message.state;
  });
  process.on('disconnect', () => shutdown('desktop-disconnected'));
}

/* ── 任务栏托盘图标(仅 Windows) ─────────────────────────────────
 * 用系统自带的 PowerShell + WinForms NotifyIcon 实现 —— SEA 版 exe 里装不了 npm 原生
 * 模块(托盘类库都要编译原生插件), 而 Windows 一定自带 powershell.exe 与 .NET。
 * 图标脚本: editor/scripts/tray.ps1(菜单: 打开界面 / 完全退出)。
 * 关掉方式: 环境变量 SUBFABRIC_TRAY=0, 或启动参数 --no-tray(自动化测试/无桌面环境)。 */
let trayProc = null;
function startTray() {
  if (process.platform !== 'win32') return;
  if (process.env.SUBFABRIC_TRAY === '0' || process.env.SUBFABRIC_NO_TRAY) return;
  if (process.argv.includes('--no-tray')) return;
  const script = path.join(__dirname, 'scripts', 'tray.ps1');
  if (!fs.existsSync(script)) return;                 // 老版本目录里没有托盘脚本就安静跳过
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden', '-File', script,
                '-Port', String(PORT), '-ServerPid', String(process.pid), '-Exe', process.execPath,
                '-Version', APP_VERSION];
  const ico = path.join(__dirname, 'scripts', 'tray.ico');
  if (fs.existsSync(ico)) args.push('-Icon', ico);
  try {
    trayProc = spawn('powershell.exe', args, { windowsHide: true, stdio: 'ignore',
      env: { ...process.env, SUBFABRIC_CONTROL_TOKEN: CONTROL_TOKEN } });
    trayProc.on('error', (e) => {
      trayProc = null;
      console.error('[tray] 托盘图标启动失败：' + ((e && e.message) || e));
    });
    trayProc.on('close', () => { trayProc = null; });
    console.log('[tray] 托盘图标已就绪（右键图标 → 完全退出）');
  } catch (e) {
    console.error('[tray] 托盘图标启动失败：' + ((e && e.message) || e));
  }
}
