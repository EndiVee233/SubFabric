'use strict';

const dgram = require('node:dgram');
const os = require('node:os');
const { isIPv4 } = require('node:net');
const { randomBytes } = require('node:crypto');

const testPort = process.env.SUBFABRIC_TEST_MODE === '1' ? Number(process.env.SUBFABRIC_COLLAB_DISCOVERY_PORT) : 0;
const DISCOVERY_PORT = Number.isInteger(testPort) && testPort >= 1024 && testPort <= 65535 ? testPort : 8537;
const SIGNATURE = 'subfabric-collab-v1';
const privateAddress = ip => isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
const intAddress = ip => ip.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0) >>> 0;
const textAddress = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
const belongsTo = (ip, adapter) => privateAddress(ip) &&
  (intAddress(ip) & intAddress(adapter.netmask)) === (intAddress(adapter.address) & intAddress(adapter.netmask));

function adapters(interfaces = os.networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, items]) => items.filter(item =>
    item.family === 'IPv4' && !item.internal && privateAddress(item.address) &&
    isIPv4(item.netmask) && intAddress(item.netmask) > 0 && intAddress(item.netmask) !== 0xffffffff
  ).map(({ address, netmask }) => ({ name, address, netmask })));
}

// UDP 回包只用于发现地址，不证明对端身份。禁止会改写地址显示方向的控制符。
function validRoomName(name) {
  return typeof name === 'string' && name.length <= 48 && name.trim().length > 0 &&
    !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name);
}

function parsePacket(bytes) {
  if (bytes.length > 512) return null;
  try {
    const data = JSON.parse(bytes.toString('utf8'));
    return data?.protocol === SIGNATURE ? data : null;
  } catch { return null; }
}

function encodePacket(data) {
  return Buffer.from(JSON.stringify({ protocol: SIGNATURE, ...data }));
}

const TRANSIENT_UDP_ERRORS = new Set(['ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES', 'EPERM']);

function advertiseRoom(adapter, { roomId, name, port }) {
  const socket = dgram.createSocket('udp4');
  let windowAt = 0, replies = 0;
  let stopped = false, bound = false;
  const close = () => {
    if (stopped) return;
    stopped = true;
    try { socket.close(); } catch {}
  };
  socket.on('message', (bytes, remote) => {
    if (!belongsTo(remote.address, adapter)) return;
    const request = parsePacket(bytes);
    if (request?.kind !== 'find' || typeof request.nonce !== 'string' || !/^[a-f0-9]{24}$/.test(request.nonce)) return;
    const instant = Date.now();
    if (instant - windowAt >= 1000) { replies = 0; windowAt = instant; }
    if (replies++ >= 48) return;
    socket.send(encodePacket({ kind: 'room', nonce: request.nonce, roomId, name, port }), remote.port, remote.address,
      () => {});
  });
  return new Promise(resolve => {
    socket.on('error', (err) => {
      if (bound && err && TRANSIENT_UDP_ERRORS.has(err.code)) return;
      close();
      if (!bound) resolve(null);
    });
    socket.bind(DISCOVERY_PORT, '0.0.0.0', () => { bound = true; socket.unref(); resolve(close); });
  });
}

function discoverRooms(interfaces = adapters()) {
  if (!interfaces.length) return Promise.resolve([]);
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const nonce = randomBytes(12).toString('hex');
    const found = new Map();
    let finished = false, bound = false;
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve([...found.values()]);
    }
    const timer = setTimeout(finish, 1000);
    socket.on('error', (err) => {
      if (bound && err && TRANSIENT_UDP_ERRORS.has(err.code)) return;
      finish();
    });
    socket.on('message', (bytes, remote) => {
      if (found.size >= 32 || remote.port !== DISCOVERY_PORT ||
          !interfaces.some(adapter => belongsTo(remote.address, adapter))) return;
      const result = parsePacket(bytes);
      if (result?.kind !== 'room' || result.nonce !== nonce || typeof result.roomId !== 'string' ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(result.roomId) || !validRoomName(result.name) ||
          !Number.isInteger(result.port) || result.port < 1024 || result.port > 65535) return;
      const url = 'http://' + remote.address + ':' + result.port + '/collaboration';
      found.set(result.roomId + '|' + url, { id: result.roomId, name: result.name, url });
    });
    socket.bind(0, '0.0.0.0', () => {
      bound = true;
      try { socket.setBroadcast(true); } catch { /* 同机直连的探测仍可用。 */ }
      const request = encodePacket({ kind: 'find', nonce });
      const destinations = new Set();
      for (const adapter of interfaces) {
        destinations.add(adapter.address);
        destinations.add(textAddress((intAddress(adapter.address) | ~intAddress(adapter.netmask)) >>> 0));
      }
      for (const address of destinations) socket.send(request, DISCOVERY_PORT, address, () => {});
    });
  });
}

module.exports = { adapters, advertiseRoom, discoverRooms, belongsTo, validRoomName };

