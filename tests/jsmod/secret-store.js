'use strict';
// 请求边界异步解锁，配置读取只查内存。PowerShell 只收标准输入，不把凭据拼进命令或错误信息。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const DPAPI_PREFIX = 'dpapi:';
const AES_PREFIX = 'aes:';
const LOCAL_PREFIX = 'aes:v2:';
const isEncrypted = s => typeof s === 'string' && (s.startsWith(DPAPI_PREFIX) || s.startsWith(AES_PREFIX));
const isLegacy = s => typeof s === 'string' && s.startsWith(AES_PREFIX) && !s.startsWith(LOCAL_PREFIX);
const cache = new Map();
const recentEncrypted = new Map(); // ciphertext → timestamp，防止并发 preload() 驱逐刚加密但尚未落盘的凭据
const RECENT_TTL_MS = 60 * 1000;
const keyPath = path.resolve(__dirname, '../asr/.secret-key');
const backend = () => process.platform === 'win32' ? 'dpapi' : 'aes';
const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const failed = () => Error('系统凭据保护不可用，未保存本次更改');

// Windows CurrentUser。批量读取时每条结果占一行，坏密文不影响同批其他凭据。
async function dpapi(protect, inputs) {
  if (!inputs.length) return [];
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw failed();
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const method = protect ? 'Protect' : 'Unprotect';
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "
    + "while ($null -ne ($line=[Console]::In.ReadLine())) { try { $b=[Convert]::FromBase64String($line); "
    + '$p=[System.Security.Cryptography.ProtectedData]::' + method + "($b,$null,'CurrentUser'); "
    + "[Console]::Out.WriteLine([Convert]::ToBase64String($p)) } catch { [Console]::Out.WriteLine('-') } }";
  if (inputs.some(v => !/^[A-Za-z0-9+/]+=*$/.test(v))) throw failed();
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(failed());
        const out = stdout.trimEnd().split(/\r?\n/);
        if (out.length !== inputs.length) return reject(failed());
        resolve(out);
      });
    child.stdin.on('error', () => reject(failed()));
    child.stdin.end(inputs.join('\n') + '\n');
  });
}

// 非 Windows 新凭据使用独立随机密钥，文件只允许当前用户读写。旧 aes: 只读兼容。
let keyCreation;
async function ensureLocalKey() {
  await fs.promises.mkdir(path.dirname(keyPath), { recursive: true });
  const tmp = `${keyPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmp, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
    try { await fs.promises.link(tmp, keyPath); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  } finally {
    try { await fs.promises.unlink(tmp); } catch {}
  }
}

async function localKey(create) {
  // 第一次并发保存时，其他调用不能在独占创建后、写满 32 字节前读取文件。
  if (create && !keyCreation) keyCreation = ensureLocalKey().finally(() => { keyCreation = null; });
  if (keyCreation) await keyCreation;
  const file = await fs.promises.open(keyPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== 32 || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw failed();
    return await file.readFile();
  } finally { await file.close(); }
}

async function legacyKey() {
  let username;
  try { username = os.userInfo().username || ''; }
  catch (err) {
    if (err?.code !== 'ERR_SYSTEM_ERROR') throw err;
    username = process.env.USERNAME || process.env.USER || '';
  }
  const material = [os.hostname(), username, 'SubFabric', 'bili-cookie-v1'].join('|');
  return promisify(crypto.scrypt)(material, 'subfabric-secret-salt', 32);
}

function seal(plain, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return LOCAL_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function open(stored, key, prefix) {
  const buf = Buffer.from(stored.slice(prefix.length), 'base64');
  if (buf.length < 29) throw failed();
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

async function encrypt(plain) {
  const value = String(plain ?? '');
  if (!value) return '';
  let stored;
  try {
    if (process.platform === 'win32') {
      const [out] = await dpapi(true, [b64(value)]);
      if (!out || out === '-') throw failed();
      stored = DPAPI_PREFIX + out;
    } else {
      stored = seal(value, await localKey(true));
    }
  } catch { throw failed(); }
  cache.set(stored, value);
  recentEncrypted.set(stored, Date.now());
  return stored;
}

async function preload(values) {
  const current = new Set(values.filter(isEncrypted));
  const now = Date.now();
  for (const [item, ts] of recentEncrypted) {
    if (now - ts > RECENT_TTL_MS) recentEncrypted.delete(item);
  }
  for (const item of cache.keys()) {
    if (!current.has(item) && !recentEncrypted.has(item)) cache.delete(item);
  }
  const missing = [...current].filter(s => !cache.has(s));
  const windows = missing.filter(s => s.startsWith(DPAPI_PREFIX) && /^[A-Za-z0-9+/]+=*$/.test(s.slice(DPAPI_PREFIX.length)));
  if (windows.length && process.platform === 'win32') {
    try {
      const results = await dpapi(false, windows.map(s => s.slice(DPAPI_PREFIX.length)));
      results.forEach((result, i) => {
        if (result && result !== '-') cache.set(windows[i], Buffer.from(result, 'base64').toString('utf8'));
      });
    } catch { /* DPAPI 失败不影响同批其它 legacy 条目解锁 */ }
  }
  let legacy, local;
  for (const item of missing) {
    try {
      if (isLegacy(item)) cache.set(item, open(item, legacy ??= await legacyKey(), AES_PREFIX));
      else if (item.startsWith(LOCAL_PREFIX) && process.platform !== 'win32') {
        cache.set(item, open(item, local ??= await localKey(false), LOCAL_PREFIX));
      }
    } catch { /* 当前项保持锁定，既不清除也不回写空值。 */ }
  }
}

function decrypt(stored) {
  const value = String(stored ?? '');
  if (!isEncrypted(value)) return value;
  if (!cache.has(value)) throw Error('已存凭据无法解密，请重新填写');
  return cache.get(value);
}

module.exports = { encrypt, decrypt, preload, isEncrypted, isLegacy, backend };
