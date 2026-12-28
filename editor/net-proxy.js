'use strict';
/**
 * 零依赖本机代理探测、HTTP/HTTPS/SOCKS5 流式下载与 HuggingFace 测速切镜像模块。
 *
 * 为什么单独成模块：
 *  - Node 22 内置 fetch(undici) 默认忽略 Windows 系统代理（Clash / v2rayN 等默认只开系统代理、
 *    未开 TUN 模式）和环境变量代理，导致用户开了代理仍报 UND_ERR_CONNECT_TIMEOUT。
 *  - 本模块统一被 editor/server.js（模型/运行时下载）与 editor/ffmpeg-tool.js 共用，
 *    同时提供纯函数给 tests/net-proxy-test.mjs 离线确定性单测。
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');

const HF_OFFICIAL = 'https://huggingface.co';
const HF_MIRROR = 'https://hf-mirror.com';
const HF_DEFAULT_PROBE_URL = `${HF_OFFICIAL}/Systran/faster-whisper-large-v2/resolve/main/vocabulary.txt`;
const HF_PROBE_RANGE_BYTES = 262144;   // 256 KB：走真实 resolve + CDN 跳转，去掉首包握手耗时后测真实下载吞吐
const HF_PROBE_TIMEOUT_MS = 5000;
const HF_SLOW_BPS = 256 * 1024;        // < 256 KB/s 视为过慢，自动切国内镜像站
const HF_MAX_TTFB_MS = 3500;
const HF_PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const SYS_PROXY_CACHE_TTL_MS = 8000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

let _sysProxyCache = { at: 0, value: null };
let _hfProbeCache = { key: '', at: 0, result: null };

function parseWindowsProxyReg(stdout) {
  const text = String(stdout || '');
  const mEnable = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(text);
  const enabled = mEnable ? Number(mEnable[1]) === 1 : false;
  const mServer = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(text);
  const mOverride = /ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i.exec(text);
  return {
    enabled,
    server: mServer ? mServer[1].trim() : '',
    override: mOverride ? mOverride[1].trim() : '',
  };
}

function readWindowsSystemProxy(force = false) {
  if (process.platform !== 'win32') return { enabled: false, server: '', override: '' };
  const now = Date.now();
  if (!force && _sysProxyCache.value && now - _sysProxyCache.at < SYS_PROXY_CACHE_TTL_MS) {
    return _sysProxyCache.value;
  }
  let value = { enabled: false, server: '', override: '' };
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    value = parseWindowsProxyReg(out);
  } catch {}
  _sysProxyCache = { at: now, value };
  return value;
}

function normalizeProxyUrl(raw, fallbackScheme = 'http:') {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^socks(?:5h?)?:\/\//i.test(s)) {
    s = s.replace(/^socks(?:5h?)?:\/\//i, 'socks5://');
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const scheme = fallbackScheme.endsWith(':') ? fallbackScheme : fallbackScheme + ':';
    s = `${scheme}//${s}`;
  }
  try {
    const u = new URL(s);
    if (!['http:', 'https:', 'socks5:'].includes(u.protocol)) return '';
    if (!u.hostname) return '';
    return u.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** 解析 Windows Registry / 环境变量 / 用户配置的代理字符串（支持单地址与 http=...;https=...;socks=... 分协议表）。 */
function parseProxyServer(raw, targetProtocol = 'https:') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const isHttps = String(targetProtocol || 'https:').toLowerCase() === 'https:';
  if (s.includes('=') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const map = {};
    for (const part of s.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k && v) map[k] = v;
    }
    const order = isHttps ? ['https', 'http', 'socks5', 'socks'] : ['http', 'https', 'socks5', 'socks'];
    for (const k of order) {
      if (map[k]) {
        const scheme = k.startsWith('socks') ? 'socks5:' : 'http:';
        const parsed = normalizeProxyUrl(map[k], scheme);
        if (parsed) return parsed;
      }
    }
    return '';
  }
  return normalizeProxyUrl(s, 'http:');
}

function shouldBypassProxy(hostname, bypassRaw) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (LOOPBACK_HOSTS.has(host)) return true;
  const raw = String(bypassRaw || '').trim();
  if (!raw) return false;
  for (const tokenRaw of raw.split(/[;,\s]+/)) {
    const token = tokenRaw.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    if (token === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const clean = token.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1').replace(/^([^:]+):\d+$/, '$1');
    if (!clean) continue;
    if (clean.includes('*')) {
      const re = new RegExp('^' + clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      if (re.test(host)) return true;
      continue;
    }
    if (clean.startsWith('.')) {
      if (host === clean.slice(1) || host.endsWith(clean)) return true;
      continue;
    }
    if (host === clean || host.endsWith('.' + clean)) return true;
  }
  return false;
}

function sanitizeProxyDisplay(proxyUrl) {
  if (!proxyUrl) return '';
  try {
    const u = new URL(proxyUrl);
    const port = u.port ? ':' + u.port : '';
    return `${u.protocol}//${u.hostname}${port}`;
  } catch {
    return '';
  }
}

/** 按优先级解析目标 URL 的代理：用户显式配置 > 环境变量 > Windows 系统代理。 */
function resolveProxyForUrl(targetUrl, opts = {}) {
  let u;
  try { u = new URL(String(targetUrl)); } catch { return { proxy: '', source: 'none' }; }
  if (LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return { proxy: '', source: 'none' };

  const explicit = String(opts.explicitProxy || '').trim();
  if (explicit) {
    const proxy = parseProxyServer(explicit, u.protocol);
    if (proxy) return { proxy, source: 'setting' };
  }

  const env = opts.env || process.env;
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  if (!shouldBypassProxy(u.hostname, noProxy)) {
    const rawEnv = u.protocol === 'https:'
      ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || '')
      : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
    const proxy = parseProxyServer(rawEnv, u.protocol);
    if (proxy) return { proxy, source: 'env' };
  }

  const sys = opts.systemProxy || readWindowsSystemProxy(!!opts.refreshSystemProxy);
  if (sys && sys.enabled && sys.server && !shouldBypassProxy(u.hostname, sys.override)) {
    const proxy = parseProxyServer(sys.server, u.protocol);
    if (proxy) return { proxy, source: 'system' };
  }

  return { proxy: '', source: 'none' };
}

/** 为 Python 子进程（pip / yt-dlp / huggingface_hub）补齐代理环境变量（仅在未显式设置时补入）。 */
function proxyEnvForChild(explicitProxy = '', baseEnv = process.env) {
  const out = {};
  const hasHttp = !!(baseEnv.HTTP_PROXY || baseEnv.http_proxy);
  const hasHttps = !!(baseEnv.HTTPS_PROXY || baseEnv.https_proxy);
  if (!hasHttp || !hasHttps) {
    const r = resolveProxyForUrl('https://huggingface.co/', { explicitProxy, env: baseEnv });
    if (r.proxy) {
      if (!hasHttp) out.HTTP_PROXY = r.proxy;
      if (!hasHttps) out.HTTPS_PROXY = r.proxy;
      if (!baseEnv.NO_PROXY && !baseEnv.no_proxy) out.NO_PROXY = 'localhost,127.0.0.1,::1';
    }
  }
  return out;
}

function readExact(socket, n, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let total = 0;
    let settled = false;
    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(buf);
    };
    const onAbort = () => done(signal.reason || new Error('Aborted'));
    const onErr = (e) => done(e);
    const onClose = () => done(new Error('SOCKS5 代理连接提前关闭'));
    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= n) {
        socket.off('data', onData);
        socket.pause();
        const merged = Buffer.concat(chunks, total);
        const head = Buffer.from(merged.subarray(0, n));
        const rest = Buffer.from(merged.subarray(n));
        if (rest.length) socket.unshift(rest);
        done(null, head);
      }
    };
    const timer = setTimeout(() => done(Object.assign(new Error('SOCKS5 代理握手超时'), { code: 'ETIMEDOUT' })), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('data', onData);
    socket.once('error', onErr);
    socket.once('close', onClose);
    socket.resume();
  });
}

async function openSocks5Socket(proxyUrl, targetHost, targetPort, timeoutMs, signal) {
  const p = new URL(proxyUrl);
  const pPort = Number(p.port) || 1080;
  const socket = await new Promise((resolve, reject) => {
    let settled = false;
    const s = net.connect({ host: p.hostname, port: pPort });
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) { s.destroy(); reject(err); }
      else resolve(s);
    };
    const onAbort = () => done(signal.reason || new Error('Aborted'));
    const timer = setTimeout(() => done(Object.assign(new Error('连接代理超时'), { code: 'ETIMEDOUT' })), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    s.once('connect', () => done(null));
    s.once('error', (e) => done(e));
  });

  try {
    const hasAuth = !!(p.username || p.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readExact(socket, 2, timeoutMs, signal);
    if (greet[0] !== 0x05) throw new Error('无效的 SOCKS5 响应');
    if (greet[1] === 0x02) {
      const user = Buffer.from(decodeURIComponent(p.username || ''), 'utf8');
      const pass = Buffer.from(decodeURIComponent(p.password || ''), 'utf8');
      if (user.length > 255 || pass.length > 255) throw new Error('SOCKS5 认证信息过长');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const authRep = await readExact(socket, 2, timeoutMs, signal);
      if (authRep[1] !== 0x00) throw new Error('SOCKS5 代理认证失败');
    } else if (greet[1] !== 0x00) {
      throw new Error('SOCKS5 代理拒绝认证方式');
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) throw new Error('目标域名过长');
    const req = Buffer.alloc(7 + hostBuf.length);
    req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03;
    req[4] = hostBuf.length;
    hostBuf.copy(req, 5);
    req.writeUInt16BE(targetPort, 5 + hostBuf.length);
    socket.write(req);

    const repHead = await readExact(socket, 4, timeoutMs, signal);
    if (repHead[0] !== 0x05 || repHead[1] !== 0x00) {
      throw new Error(`SOCKS5 代理连接目标失败（状态码 ${repHead[1]}）`);
    }
    const atyp = repHead[3];
    if (atyp === 0x01) await readExact(socket, 6, timeoutMs, signal);
    else if (atyp === 0x04) await readExact(socket, 18, timeoutMs, signal);
    else if (atyp === 0x03) {
      const lenBuf = await readExact(socket, 1, timeoutMs, signal);
      await readExact(socket, lenBuf[0] + 2, timeoutMs, signal);
    }
    return socket;
  } catch (e) {
    socket.destroy();
    throw e;
  }
}

function openHttpConnectSocket(proxyUrl, targetHost, targetPort, timeoutMs, signal) {
  const p = new URL(proxyUrl);
  const transport = p.protocol === 'https:' ? https : http;
  const authority = `${targetHost}:${targetPort}`;
  const headers = { Host: authority };
  if (p.username || p.password) {
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(
      decodeURIComponent(p.username || '') + ':' + decodeURIComponent(p.password || ''),
    ).toString('base64');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request({
      host: p.hostname,
      port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers,
      signal,
    });
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req.destroy(); } catch {}
        reject(err);
      } else {
        resolve(sock);
      }
    };
    const timer = setTimeout(() => done(Object.assign(new Error('连接 HTTP 代理超时'), { code: 'ETIMEDOUT' })), timeoutMs);
    req.once('error', (e) => done(e));
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`HTTP 代理拒绝连接（HTTP ${res.statusCode}）`));
        return;
      }
      if (head && head.length) socket.unshift(head);
      done(null, socket);
    });
    req.end();
  });
}

function isProxyTransportError(err) {
  const code = (err && (err.code || err.cause?.code)) || '';
  return ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EACCES'].includes(code);
}

function isLoopbackOrLinkLocalHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (LOOPBACK_HOSTS.has(h) || h === '0.0.0.0' || h === '::') return true;
  if (/^127\./.test(h) || /^169\.254\./.test(h) || /^fe80:/i.test(h)) return true;
  return false;
}

async function requestSingleHop(urlStr, opts, proxyUrl) {
  const target = new URL(urlStr);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`不支持的协议：${target.protocol}`);
  }
  const isHttps = target.protocol === 'https:';
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);
  const timeoutMs = opts.connectTimeoutMs || 15000;
  const method = opts.method || 'GET';
  const headers = Object.assign({ 'User-Agent': 'SubFabric/1.0' }, opts.headers || {});
  const signal = opts.signal;

  if (!proxyUrl) {
    const transport = isHttps ? https : http;
    return await new Promise((resolve, reject) => {
      let settled = false;
      const req = transport.request(target, { method, headers, signal }, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: res.statusCode || 0, headers: res.headers, stream: res, req });
      });
      const doneErr = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { req.destroy(); } catch {}
        reject(e);
      };
      const timer = setTimeout(() => doneErr(Object.assign(new Error('连接超时'), { code: 'ETIMEDOUT' })), timeoutMs);
      req.once('error', doneErr);
      req.end();
    });
  }

  const p = new URL(proxyUrl);
  // 明文 HTTP 目标走 HTTP 代理时直接发绝对 URI 请求
  if (!isHttps && (p.protocol === 'http:' || p.protocol === 'https:')) {
    const transport = p.protocol === 'https:' ? https : http;
    const reqHeaders = Object.assign({ Host: target.host }, headers);
    if (p.username || p.password) {
      reqHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(
        decodeURIComponent(p.username || '') + ':' + decodeURIComponent(p.password || ''),
      ).toString('base64');
    }
    return await new Promise((resolve, reject) => {
      let settled = false;
      const req = transport.request({
        host: p.hostname,
        port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80),
        method,
        path: target.href,
        headers: reqHeaders,
        signal,
      }, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: res.statusCode || 0, headers: res.headers, stream: res, req });
      });
      const doneErr = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { req.destroy(); } catch {}
        reject(e);
      };
      const timer = setTimeout(() => doneErr(Object.assign(new Error('通过代理请求超时'), { code: 'ETIMEDOUT' })), timeoutMs);
      req.once('error', doneErr);
      req.end();
    });
  }

  // HTTPS 目标或 SOCKS5 代理：建隧道后再跑 TLS/HTTP
  const rawSocket = p.protocol === 'socks5:'
    ? await openSocks5Socket(proxyUrl, target.hostname, targetPort, timeoutMs, signal)
    : await openHttpConnectSocket(proxyUrl, target.hostname, targetPort, timeoutMs, signal);

  const transport = isHttps ? https : http;
  const agent = new transport.Agent({ keepAlive: false });
  agent.createConnection = () => {
    if (isHttps) {
      const bareHost = target.hostname.replace(/^\[|\]$/g, '');
      const tlsOpts = { socket: rawSocket };
      if (net.isIP(bareHost) === 0) tlsOpts.servername = bareHost;
      const tlsSock = tls.connect(tlsOpts);
      if (rawSocket.isPaused()) rawSocket.resume();
      return tlsSock;
    }
    return rawSocket;
  };

  return await new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request({
      host: target.hostname,
      port: targetPort,
      path: target.pathname + target.search,
      method,
      headers,
      agent,
      signal,
    }, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: res.statusCode || 0, headers: res.headers, stream: res, req });
    });
    const doneErr = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      try { rawSocket.destroy(); } catch {}
      reject(e);
    };
    const timer = setTimeout(() => doneErr(Object.assign(new Error('代理隧道响应超时'), { code: 'ETIMEDOUT' })), timeoutMs);
    req.once('socket', (s) => {
      if (rawSocket.isPaused()) rawSocket.resume();
      if (s && s !== rawSocket && typeof s.isPaused === 'function' && s.isPaused()) s.resume();
    });
    req.once('error', doneErr);
    req.end();
  });
}

/**
 * 发起支持代理（HTTP/HTTPS/SOCKS5）与自动重定向的流式 HTTP 请求。
 * 当系统代理失效（如代理程序已关但注册表未清，报 ECONNREFUSED）时自动回退直连。
 */
async function openHttpStream(urlStr, opts = {}) {
  const maxRedirects = opts.maxRedirects ?? 10;
  let curUrl = String(urlStr);
  let curMethod = opts.method || 'GET';
  let curHeaders = Object.assign({}, opts.headers || {});
  let proxyUsed = '';
  let proxySource = 'none';

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const resolved = opts.bypassProxy
      ? { proxy: '', source: 'none' }
      : resolveProxyForUrl(curUrl, opts);
    proxyUsed = resolved.proxy;
    proxySource = resolved.source;

    let res;
    try {
      res = await requestSingleHop(curUrl, { ...opts, method: curMethod, headers: curHeaders }, proxyUsed);
    } catch (e) {
      const canFallbackDirect = !!proxyUsed && (proxySource !== 'setting' || opts.fallbackDirectOnProxyFail) && isProxyTransportError(e);
      if (!canFallbackDirect) throw e;
      proxyUsed = '';
      proxySource = 'none';
      res = await requestSingleHop(curUrl, { ...opts, method: curMethod, headers: curHeaders }, '');
    }

    const loc = res.headers && res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
      res.stream.resume();
      res.stream.destroy();
      if (hop === maxRedirects) throw new Error('重定向次数过多');
      const prevParsed = new URL(curUrl);
      const nextParsed = new URL(loc, curUrl);
      if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
        throw new Error(`拒绝重定向到非 HTTP(S) 协议：${nextParsed.protocol}`);
      }
      if (prevParsed.protocol === 'https:' && nextParsed.protocol === 'http:' && !opts.allowHttpsDowngrade) {
        throw new Error('拒绝 HTTPS 降级重定向到明文 HTTP');
      }
      if (!opts.allowLoopbackRedirect && !isLoopbackOrLinkLocalHost(prevParsed.hostname) && isLoopbackOrLinkLocalHost(nextParsed.hostname)) {
        throw new Error(`拒绝从外部地址重定向到本机/链路地址：${nextParsed.hostname}`);
      }
      if (nextParsed.origin !== prevParsed.origin) {
        for (const k of Object.keys(curHeaders)) {
          const lk = k.toLowerCase();
          if (lk === 'authorization' || lk === 'cookie' || lk === 'proxy-authorization') {
            delete curHeaders[k];
          }
        }
      }
      if (res.status === 303 && curMethod !== 'GET' && curMethod !== 'HEAD') curMethod = 'GET';
      curUrl = nextParsed.href;
      continue;
    }

    return {
      status: res.status,
      headers: res.headers,
      url: curUrl,
      stream: res.stream,
      proxyUsed,
      proxySource,
      destroy() {
        try { res.stream.destroy(); } catch {}
        try { res.req.destroy(); } catch {}
      },
    };
  }
  throw new Error('重定向次数过多');
}

/** 测速连接 HuggingFace 官方源的速度与延迟；慢于阈值或不可达时建议切换国内镜像站（hf-mirror.com）。 */
async function probeHfSpeed(opts = {}) {
  const probeUrl = opts.probeUrl || HF_DEFAULT_PROBE_URL;
  const timeoutMs = opts.timeoutMs || HF_PROBE_TIMEOUT_MS;
  const slowBps = opts.slowBps || HF_SLOW_BPS;
  const maxTtfbMs = opts.maxTtfbMs || HF_MAX_TTFB_MS;
  const resolved = resolveProxyForUrl(probeUrl, opts);
  const cacheKey = `${probeUrl}|${resolved.proxy || 'direct'}`;
  const now = Date.now();
  if (!opts.force && _hfProbeCache.result && _hfProbeCache.key === cacheKey && now - _hfProbeCache.at < HF_PROBE_CACHE_TTL_MS) {
    return _hfProbeCache.result;
  }

  const ctl = new AbortController();
  const hardTimer = setTimeout(() => ctl.abort(Object.assign(new Error('测速超时'), { code: 'ETIMEDOUT' })), timeoutMs);
  const started = Date.now();
  let ttfbMs = 0;
  let bytes = 0;
  let streamObj = null;
  let result;

  try {
    streamObj = await openHttpStream(probeUrl, {
      ...opts,
      headers: { Range: `bytes=0-${HF_PROBE_RANGE_BYTES - 1}`, 'User-Agent': 'SubFabric/1.0' },
      connectTimeoutMs: timeoutMs,
      signal: ctl.signal,
    });
    const bodyStarted = Date.now();
    ttfbMs = bodyStarted - started;
    if (streamObj.status !== 200 && streamObj.status !== 206) {
      throw new Error(`HTTP ${streamObj.status}`);
    }
    await new Promise((resolve, reject) => {
      streamObj.stream.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes >= HF_PROBE_RANGE_BYTES) {
          streamObj.destroy();
          resolve();
        }
      });
      streamObj.stream.once('end', resolve);
      streamObj.stream.once('close', resolve);
      streamObj.stream.once('error', (err) => {
        if (bytes >= HF_PROBE_RANGE_BYTES) resolve();
        else reject(err);
      });
    });
    const ended = Date.now();
    const elapsedMs = Math.max(1, ended - started);
    const transferMs = Math.max(1, ended - bodyStarted);
    const speedBps = Math.round((bytes * 1000) / transferMs);
    const speedKBs = Math.round(speedBps / 1024);
    const tooSlow = bytes < 1024 || speedBps < slowBps || ttfbMs > maxTtfbMs;
    result = {
      ok: true,
      useMirror: tooSlow,
      bytes,
      ttfbMs,
      elapsedMs,
      speedBps,
      speedKBs,
      proxy: sanitizeProxyDisplay(streamObj.proxyUsed),
      proxySource: streamObj.proxySource,
      reason: tooSlow ? `速度较慢（${speedKBs} KB/s，延迟 ${ttfbMs} ms）` : `畅通（${speedKBs} KB/s，延迟 ${ttfbMs} ms）`,
      testedAt: new Date().toISOString(),
    };
  } catch (e) {
    const code = (e && (e.code || e.cause?.code)) || '';
    result = {
      ok: false,
      useMirror: true,
      bytes,
      ttfbMs: ttfbMs || (Date.now() - started),
      elapsedMs: Date.now() - started,
      speedBps: 0,
      speedKBs: 0,
      proxy: sanitizeProxyDisplay(resolved.proxy),
      proxySource: resolved.source,
      reason: code ? `无法连接（${code}）` : String((e && e.message) || e || '连接失败'),
      testedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(hardTimer);
    if (streamObj) streamObj.destroy();
  }

  _hfProbeCache = { key: cacheKey, at: Date.now(), result };
  return result;
}

function clearCaches() {
  _sysProxyCache = { at: 0, value: null };
  _hfProbeCache = { key: '', at: 0, result: null };
}

module.exports = {
  HF_OFFICIAL,
  HF_MIRROR,
  HF_SLOW_BPS,
  parseWindowsProxyReg,
  readWindowsSystemProxy,
  parseProxyServer,
  shouldBypassProxy,
  sanitizeProxyDisplay,
  resolveProxyForUrl,
  proxyEnvForChild,
  openHttpStream,
  probeHfSpeed,
  clearCaches,
};
