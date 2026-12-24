/* 代理自动探测、HTTP/SOCKS5 代理隧道、失效代理回退与 HuggingFace 测速切镜像回归测试。
 * Run: node tests/net-proxy-test.mjs */
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isolatedServer } from './helpers/isolated-server.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const netProxy = require(path.join(ROOT, 'editor/net-proxy.js'));

// 1. Windows 注册表解析 & 代理优先级 & ProxyOverride
{
  const reg = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ       http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
    ProxyOverride  REG_SZ       localhost;127.*;*.local;hf-mirror.com;<local>
`;
  const sys = netProxy.parseWindowsProxyReg(reg);
  assert.equal(sys.enabled, true);
  assert.equal(netProxy.parseProxyServer(sys.server, 'https:'), 'http://127.0.0.1:7891');
  assert.equal(netProxy.parseProxyServer(sys.server, 'http:'), 'http://127.0.0.1:7890');
  assert.equal(netProxy.parseProxyServer('127.0.0.1:7897', 'https:'), 'http://127.0.0.1:7897');
  assert.equal(netProxy.parseProxyServer('socks=127.0.0.1:10808', 'https:'), 'socks5://127.0.0.1:10808');
  assert.equal(netProxy.shouldBypassProxy('hf-mirror.com', sys.override), true);
  assert.equal(netProxy.shouldBypassProxy('intranet', sys.override), true);
  assert.equal(netProxy.shouldBypassProxy('huggingface.co', sys.override), false);

  const rSys = netProxy.resolveProxyForUrl('https://huggingface.co/a/b', { env: {}, systemProxy: sys });
  assert.deepEqual(rSys, { proxy: 'http://127.0.0.1:7891', source: 'system' });

  const rEnv = netProxy.resolveProxyForUrl('https://huggingface.co/a/b', {
    env: { HTTPS_PROXY: 'http://user:pass@127.0.0.1:9000' }, systemProxy: sys,
  });
  assert.equal(rEnv.source, 'env');
  assert.equal(netProxy.sanitizeProxyDisplay(rEnv.proxy), 'http://127.0.0.1:9000');

  const rSet = netProxy.resolveProxyForUrl('https://huggingface.co/a/b', {
    explicitProxy: 'socks5://127.0.0.1:10808', env: { HTTPS_PROXY: 'http://127.0.0.1:9000' }, systemProxy: sys,
  });
  assert.deepEqual(rSet, { proxy: 'socks5://127.0.0.1:10808', source: 'setting' });

  const rLoop = netProxy.resolveProxyForUrl('http://127.0.0.1:8325/api/projects', {
    explicitProxy: 'http://127.0.0.1:7890', env: {}, systemProxy: sys,
  });
  assert.deepEqual(rLoop, { proxy: '', source: 'none' });
}

// 2. 真实本地 HTTP 代理转发 + 302 重定向 + 真实本地 SOCKS5 代理转发 + 失效系统代理回退直连
const payload = Buffer.alloc(64 * 1024, 0x41);
const targetSrv = http.createServer((req, res) => {
  if (req.url === '/redirect') {
    res.writeHead(302, { Location: '/fast' });
    res.end();
    return;
  }
  if (req.url === '/fast') {
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
    return;
  }
  if (req.url === '/slow') {
    res.writeHead(200, { 'Content-Length': 16384 });
    // 故意分片慢速返回（< 10 KB/s），触发测速判慢切镜像
    let sent = 0;
    const iv = setInterval(() => {
      if (sent >= 4096 || res.destroyed) { clearInterval(iv); if (!res.destroyed) res.end(); return; }
      res.write(Buffer.alloc(512, 0x42));
      sent += 512;
    }, 150);
    req.on('close', () => clearInterval(iv));
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise(r => targetSrv.listen(0, '127.0.0.1', r));
const targetPort = targetSrv.address().port;

let httpProxyHits = 0;
const httpProxySrv = http.createServer((req, res) => {
  httpProxyHits++;
  const u = new URL(req.url);
  const up = http.request({ host: '127.0.0.1', port: targetPort, path: u.pathname + u.search, method: req.method }, (upRes) => {
    res.writeHead(upRes.statusCode, upRes.headers);
    upRes.pipe(res);
  });
  up.on('error', e => { res.writeHead(502); res.end(e.message); });
  up.end();
});
await new Promise(r => httpProxySrv.listen(0, '127.0.0.1', r));
const httpProxyPort = httpProxySrv.address().port;

let socks5Hits = 0;
const socks5Srv = net.createServer((client) => {
  let step = 0;
  client.on('data', (chunk) => {
    if (step === 0) {
      step = 1;
      client.write(Buffer.from([0x05, 0x00]));
      return;
    }
    if (step === 1) {
      step = 2;
      socks5Hits++;
      // 忽略目标域名，直接桥接到本地 targetSrv
      const up = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        client.pipe(up);
        up.pipe(client);
      });
      up.on('error', () => client.destroy());
    }
  });
});
await new Promise(r => socks5Srv.listen(0, '127.0.0.1', r));
const socks5Port = socks5Srv.address().port;

// 申请一个空闲未监听端口模拟“已关闭但系统代理未关”的失效代理
const deadListener = net.createServer();
await new Promise(r => deadListener.listen(0, '127.0.0.1', r));
const deadPort = deadListener.address().port;
await new Promise(r => deadListener.close(r));

try {
  // 通过 HTTP 代理走外部虚拟域名（绕过 loopback 豁免，由本地代理桥接到 targetSrv）
  const rHttp = await netProxy.openHttpStream(`http://hf.test:${targetPort}/redirect`, {
    explicitProxy: `http://127.0.0.1:${httpProxyPort}`,
    env: {},
    systemProxy: { enabled: false, server: '', override: '' },
  });
  const chunks1 = [];
  for await (const c of rHttp.stream) chunks1.push(c);
  assert.equal(rHttp.status, 200);
  assert.equal(Buffer.concat(chunks1).length, payload.length);
  assert.ok(httpProxyHits >= 2, 'HTTP proxy handled both initial request and 302 redirect');

  // 通过 SOCKS5 代理
  const rSocks = await netProxy.openHttpStream(`http://hf.test:${targetPort}/fast`, {
    explicitProxy: `socks5://127.0.0.1:${socks5Port}`,
    env: {},
    systemProxy: { enabled: false, server: '', override: '' },
  });
  const chunks2 = [];
  for await (const c of rSocks.stream) chunks2.push(c);
  assert.equal(rSocks.status, 200);
  assert.equal(Buffer.concat(chunks2).length, payload.length);
  assert.equal(socks5Hits, 1, 'SOCKS5 proxy handled request');

  // 系统代理端口已关闭（ECONNREFUSED）时，自动回退直连（使用 127.0.0.2 避开 localhost/127.0.0.1 豁免，真正触发代理尝试→回退直连）
  const fallbackSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });
  await new Promise(r => fallbackSrv.listen(0, '127.0.0.2', r));
  const fallbackPort = fallbackSrv.address().port;
  try {
    const rFallback = await netProxy.openHttpStream(`http://127.0.0.2:${fallbackPort}/fast`, {
      env: {},
      systemProxy: { enabled: true, server: `127.0.0.1:${deadPort}`, override: '' },
    });
    const chunks3 = [];
    for await (const c of rFallback.stream) chunks3.push(c);
    assert.equal(Buffer.concat(chunks3).length, payload.length);
    assert.equal(rFallback.proxySource, 'none', 'stale system proxy fell back to direct');
  } finally {
    fallbackSrv.close();
  }

  // 3. HuggingFace 测速：快源 → useMirror=false；慢源 → useMirror=true
  netProxy.clearCaches();
  const fastProbe = await netProxy.probeHfSpeed({
    probeUrl: `http://127.0.0.1:${targetPort}/fast`,
    slowBps: 100 * 1024,
    force: true,
    env: {},
    systemProxy: { enabled: false, server: '', override: '' },
  });
  assert.equal(fastProbe.ok, true);
  assert.equal(fastProbe.useMirror, false, 'fast HF stays on official source');

  const slowProbe = await netProxy.probeHfSpeed({
    probeUrl: `http://127.0.0.1:${targetPort}/slow`,
    slowBps: 100 * 1024,
    timeoutMs: 2500,
    force: true,
    env: {},
    systemProxy: { enabled: false, server: '', override: '' },
  });
  assert.equal(slowProbe.useMirror, true, 'slow HF switches to domestic mirror');

  // 4. 服务端 /api/asr/download-network 持久化读写
  const srv = await isolatedServer();
  try {
    const g0 = await (await srv.call('/api/asr/download-network')).json();
    assert.equal(g0.mirrorMode, 'auto');
    const p1 = await (await srv.call('/api/asr/download-network', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mirrorMode: 'mirror' }),
    })).json();
    assert.equal(p1.ok, true);
    assert.equal(p1.mirrorMode, 'mirror');
    const g1 = await (await srv.call('/api/asr/download-network')).json();
    assert.equal(g1.mirrorMode, 'mirror');
  } finally {
    await srv.close();
  }

  console.log('net-proxy-test: all assertions passed');
} finally {
  targetSrv.close();
  httpProxySrv.close();
  socks5Srv.close();
}
