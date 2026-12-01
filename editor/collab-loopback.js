'use strict';

const http = require('node:http');
const { randomBytes } = require('node:crypto');

const { advertiseRoom, belongsTo } = require('./collab-discovery.js');
const credential = () => randomBytes(24).toString('base64url');
const assets = new Map([
  ['/', ['editor/collab.html', 'text/html; charset=utf-8']],
  ['/collaboration', ['editor/collab.html', 'text/html; charset=utf-8']],
  ['/room.js', ['editor/js/collab-room.js', 'text/javascript; charset=utf-8']],
  ['/room.css', ['editor/css/collab.css', 'text/css; charset=utf-8']]
]);

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 128 * 1024) { req.resume(); return null; }
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end;
const contains = (a, b) => a.start <= b.start && b.end <= a.end;

// A chain of overlapping subtitles is indivisible, even if only its first
// subtitle intersects the requested interval.
function expandClaim(requested, entries) {
  let start = requested.start, end = requested.end;
  let component = null, found = false;
  const include = () => {
    if (!component || !overlaps(requested, component)) return;
    start = Math.min(start, component.start);
    end = Math.max(end, component.end);
    found = true;
  };
  for (const row of entries) {
    if (component && overlaps(component, row)) component.end = Math.max(component.end, row.end);
    else {
      include();
      component = { start: row.start, end: row.end };
    }
  }
  include();
  return found ? { start, end } : null;
}

function claimRange(data) {
  const { start, end } = data;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 359_999.99 || end <= start) return null;
  return { start, end };
}

function startCollabLoopback({ session, readAsset, onClose, adapter, roomName = 'SubFabric', media }) {
  const address = adapter?.address || '127.0.0.1';
  const requests = new Map();
  let stopAdvertising = null, attempts = 0, attemptWindow = 0;
  const host = credential();
  const invite = credential();
  const actors = new Map([[host, { id: 'host', owner: true, stream: null }]]);
  let sequence = 0, stopped = false, snapshot = session.snapshot();
  const sockets = new Set();
  const claims = new Map();
  let accessVersion = 0, claimSequence = 0;
  const roomVersion = () => ({ revision: snapshot.revision, accessVersion });
  const approvedClaims = () => Array.from(claims.values()).filter(claim => claim.status === 'approved');

  function broadcast() {
    for (const actor of actors.values()) sendEvent(actor, roomVersion());
  }

  function claimChanged(revoked) {
    if (revoked) {
      const ids = new Set(snapshot.entries.filter(row => contains(revoked.range, row)).map(row => row.id));
      session.releaseMember(revoked.memberId, ids);
    }
    accessVersion++;
    broadcast();
  }

  function dropActor(token, actor) {
    actors.delete(token);
    for (const controller of actor.mediaRequests || []) controller.abort();
    actor.stream?.end();
    session.forgetMember(actor.id);
    let changed = false;
    for (const claim of claims.values()) {
      if (claim.memberId !== actor.id) continue;
      claims.delete(claim.id);
      changed = true;
    }
    if (changed) claimChanged();
  }

  function authorize(actor, before, after = before) {
    const occupied = approvedClaims();
    const initial = occupied.find(claim => overlaps(claim.range, before));
    const final = occupied.find(claim => overlaps(claim.range, after));
    if (actor.owner) {
      // The administrator can proofread anywhere, but cannot change who owns
      // a cue through an ordinary time edit.
      return initial === final && (!final || contains(final.range, after));
    }
    return initial?.memberId === actor.id && contains(initial.range, before) &&
      initial === final && contains(initial.range, after);
  }

  function changeClaim(actor, data) {
    if (data.action === 'request') {
      if (actor.owner) return 'forbidden';
      const requested = claimRange(data);
      if (!requested) return 'invalid_claim';
      const range = expandClaim(requested, snapshot.entries);
      if (!range) return 'empty_claim';
      if (approvedClaims().some(claim => overlaps(claim.range, range))) return 'claim_overlap';
      if (Array.from(claims.values()).some(claim => claim.memberId === actor.id && claim.status === 'pending' &&
          claim.requested.start === requested.start && claim.requested.end === requested.end)) return 'claim_duplicate';
      if (claims.size >= 50) return 'claim_limit';
      const id = String(++claimSequence);
      claims.set(id, { id, memberId: actor.id, requested, status: 'pending' });
      claimChanged();
      return null;
    }
    const claim = claims.get(data.claimId);
    if (!claim) return 'claim_missing';
    if (data.action === 'release' && (actor.owner || claim.memberId === actor.id)) {
      claims.delete(claim.id);
      claimChanged(claim.status === 'approved' ? claim : null);
      return null;
    }
    if (!actor.owner) return 'forbidden';
    if (!['approve', 'reject'].includes(data.action) || claim.status !== 'pending') return 'invalid_claim';
    if (data.action === 'reject') {
      claim.status = 'rejected';
    } else {
      const range = expandClaim(claim.requested, snapshot.entries);
      if (!range) return 'empty_claim';
      if (data.range?.start !== range.start || data.range?.end !== range.end) return 'claim_changed';
      if (approvedClaims().some(other => overlaps(other.range, range))) return 'claim_overlap';
      claim.range = range;
      claim.status = 'approved';
    }
    claimChanged();
    return null;
  }


  function sendEvent(actor, data) {
    const stream = actor.stream;
    if (!stream || stream.destroyed) return;
    if (stream.writableLength > 64 * 1024) return stream.destroy();
    stream.write('data: ' + JSON.stringify(data) + '\n\n');
  }

  function close() {
    if (stopped) return;
    stopped = true;
    clearInterval(ping);
    stopAdvertising?.();
    for (const actor of actors.values()) {
      sendEvent(actor, { closed: true });
      actor.stream?.end();
      for (const controller of actor.mediaRequests || []) controller.abort();
    }
    actors.clear();
    listener.close();
    const timer = setTimeout(() => { for (const socket of sockets) socket.destroy(); }, 500);
    timer.unref();
    onClose();
  }

  async function route(req, res) {
    const authority = address + ':' + listener.address()?.port;
    if (adapter && !belongsTo(req.socket.remoteAddress, adapter)) return reply(res, 403, { reason: 'forbidden' });
    if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== 'http://' + authority) ||
        (req.method === 'POST' && req.headers.origin !== 'http://' + authority)) {
      return reply(res, 403, { reason: 'origin' });
    }
    const url = new URL(req.url, 'http://' + authority);
    if (url.origin !== 'http://' + authority) return reply(res, 403, { reason: 'origin' });
    const path = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const asset = assets.get(path);
    if (asset && req.method === 'GET') {
      const bytes = readAsset(asset[0]);
      res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store' });
      return res.end(bytes);
    }
    if (stopped) return reply(res, 410, { reason: 'ended' });
    const auth = /^Bearer ([A-Za-z0-9_-]{32})$/.exec(req.headers.authorization || '')?.[1];
    const track = /^\/api\/media\/(video|audio)$/.exec(path)?.[1];
    if (track && ['GET', 'HEAD'].includes(req.method)) {
      // HTMLMediaElement 无法添加 Bearer；只给已入房成员签发限用于媒体的凭证。
      const key = url.searchParams.get('key');
      const peer = key && [...actors.values()].find(item => item.mediaKey === key);
      if (!media || !peer) return reply(res, 401, { reason: 'unauthorized' });
      const active = peer.mediaRequests ||= new Set();
      if (active.size >= 4) return reply(res, 429, { reason: 'media_busy' });
      const controller = new AbortController();
      active.add(controller);
      controller.signal.addEventListener('abort', () => {
        if (!res.destroyed && !res.writableEnded) res.destroy();
      }, { once: true });
      res.once('close', () => { active.delete(controller); controller.abort(); });
      return media.stream(req, res, track, controller.signal);
    }
    if (path === '/api/info' && req.method === 'GET') return reply(res, 200, { name: roomName, lan: !!adapter });
    if (path === '/api/join' && req.method === 'POST') {
      if (!adapter && auth !== invite) return reply(res, 401, { reason: 'unauthorized' });
      if (actors.size >= 5) return reply(res, 409, { reason: 'full' });
      const token = credential();
      const record = { id: 'guest-' + (++sequence), owner: false, stream: null, lastSeen: Date.now() };
      if (!adapter) {
        actors.set(token, record);
        return reply(res, 200, { token });
      }
      const now = Date.now();
      if (now - attemptWindow >= 1000) { attemptWindow = now; attempts = 0; }
      if (attempts++ >= 8 || requests.size >= 12) return reply(res, 429, { reason: 'join_busy' });
      const data = await readJson(req);
      const nickname = typeof data?.nickname === 'string' ? data.nickname.trim() : '';
      if (stopped) return reply(res, 410, { reason: 'ended' });
      if (!nickname || nickname.length > 32 || /[\u0000-\u001f\u007f]/.test(nickname)) {
        return reply(res, 400, { reason: 'invalid_nickname' });
      }
      if (requests.size >= 12) return reply(res, 429, { reason: 'join_busy' });
      requests.set(token, { ...record, nickname, status: 'pending', expires: now + 120_000 });
      accessVersion++;
      broadcast();
      return reply(res, 202, { token, pending: true });
    }
    if (path === '/api/join-status' && req.method === 'GET') {
      if (actors.has(auth)) return reply(res, 200, { status: 'approved' });
      const request = requests.get(auth);
      if (!request || request.expires <= Date.now()) return reply(res, 410, { reason: 'join_expired' });
      return reply(res, 200, { status: request.status });
    }
    const actor = actors.get(auth);
    if (!actor) return reply(res, 401, { reason: 'unauthorized' });
    actor.lastSeen = Date.now();
    if (path === '/api/playback' && req.method === 'GET') {
      if (!media) return reply(res, 404, { reason: 'no_playback' });
      let playback;
      try { playback = await media.resolve(); }
      catch { return reply(res, 502, { reason: 'media_unavailable' }); }
      if (res.destroyed) return;
      if (stopped || actors.get(auth) !== actor) return reply(res, 410, { reason: 'ended' });
      const key = actor.mediaKey ||= credential();
      return reply(res, 200, { title: playback.title, height: playback.height, fps: playback.fps, source: playback.source,
        video: '/api/media/video?key=' + key, audio: playback.hasAudio ? '/api/media/audio?key=' + key : '' });
    }
    if (path === '/api/snapshot' && req.method === 'GET') {
      const visibleClaims = Array.from(claims.values())
        .filter(claim => actor.owner || claim.status === 'approved' || claim.memberId === actor.id)
        .map(claim => claim.status === 'pending'
          ? { ...claim, range: expandClaim(claim.requested, snapshot.entries) } : claim);
      return reply(res, 200, { ...snapshot, accessVersion, claims: visibleClaims,
        history: session.history(actor.id), owner: actor.owner, participant: actor.id, hasPlayback: !!media,
        roomName, lan: !!adapter, names: Object.fromEntries([...actors.values()].filter(peer => peer.nickname).map(peer => [peer.id, peer.nickname])),
        joinRequests: actor.owner ? [...requests.values()].filter(item => item.status === 'pending' && item.expires > Date.now())
          .map(({ id, nickname }) => ({ id, nickname })) : [] });
    }
    if (path === '/api/events' && req.method === 'GET') {
      actor.stream?.end();
      actor.stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      sendEvent(actor, roomVersion());
      res.on('close', () => { if (actor.stream === res) { actor.stream = null; actor.lastSeen = Date.now(); } });
      return;
    }
    if (!['/api/lock', '/api/release', '/api/approve-join', '/api/intent', '/api/receipt', '/api/history/skip', '/api/claims', '/api/end', '/api/leave'].includes(path) || req.method !== 'POST') {
      return reply(res, 404, { reason: 'unknown_route' });
    }
    const data = await readJson(req);
    if (stopped || actors.get(auth) !== actor) return reply(res, 410, { reason: 'ended' });
    if (!data) return reply(res, 400, { reason: 'invalid_request' });
    if (path === '/api/claims') {
      const reason = changeClaim(actor, data);
      return reason ? reply(res, reason === 'forbidden' ? 403 : 409, { reason }) : reply(res, 200, { ok: true });
    }
    if (path === '/api/approve-join') {
      if (!actor.owner) return reply(res, 403, { reason: 'forbidden' });
      if (!['approve', 'reject'].includes(data.action)) return reply(res, 400, { reason: 'invalid_request' });
      const match = [...requests].find(([, item]) => item.id === data.id && item.status === 'pending' && item.expires > Date.now());
      if (!match) return reply(res, 409, { reason: 'join_expired' });
      const [credential, item] = match;
      if (data.action === 'approve') {
        if (actors.size >= 5) return reply(res, 409, { reason: 'full' });
        requests.delete(credential);
        actors.set(credential, { ...item, lastSeen: Date.now() });
      } else item.status = 'rejected';
      accessVersion++;
      broadcast();
      return reply(res, 200, { ok: true });
    }
    if (path === '/api/history/skip') {
      if (!session.skipHistory(actor.id, data.direction, data.historyId)) {
        return reply(res, 409, { reason: 'history_changed' });
      }
      accessVersion++;
      broadcast();
      return reply(res, 200, { ok: true });
    }
    if (path === '/api/receipt') {
      if (typeof data.requestId !== 'string' || !/^[\w-]{1,80}$/.test(data.requestId)) {
        return reply(res, 400, { reason: 'invalid_request' });
      }
      return reply(res, 200, { result: session.receipt(actor.id, data.requestId) });
    }
    if (path === '/api/end') {
      if (!actor.owner) return reply(res, 403, { reason: 'forbidden' });
      reply(res, 200, { ok: true });
      return close();
    }
    if (path === '/api/leave') {
      if (actor.owner) return reply(res, 403, { reason: 'forbidden' });
      dropActor(auth, actor);
      return reply(res, 200, { ok: true });
    }
    if (typeof data.entryId !== 'string' || !/^[1-9]\d{0,7}$/.test(data.entryId) ||
        (data.token !== undefined && typeof data.token !== 'string')) {
      return reply(res, 400, { reason: 'invalid_request' });
    }
    if (path === '/api/lock') {
      const row = snapshot.entries.find(entry => entry.id === data.entryId);
      if (!row) return reply(res, 409, { reason: 'gone' });
      if (!authorize(actor, row)) return reply(res, 403, { reason: 'readonly' });
      const result = session.lock(actor.id, data.entryId, data.token);
      return reply(res, result.ok ? 200 : 409, result);
    }
    if (path === '/api/release') {
      session.release(actor.id, data.entryId, data.token);
      return reply(res, 200, { ok: true });
    }
    const result = session.submit(actor.id, data, (before, after) => authorize(actor, before, after));
    if (result.ok && result.revision > snapshot.revision) {
      snapshot = session.snapshot();
      broadcast();
    }
    return reply(res, result.ok ? 200 : 409, result);
  }

  const listener = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) reply(res, 500, { reason: 'internal' });
      else res.destroy();
    });
  });
  listener.maxConnections = media ? 32 : 24;
  listener.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const ping = setInterval(() => {
    let cleared = false;
    for (const [token, request] of requests) {
      if (request.expires > Date.now()) continue;
      requests.delete(token);
      cleared = true;
    }
    if (cleared) { accessVersion++; broadcast(); }
    for (const [token, actor] of actors) {
      if (!actor.owner && !actor.stream && Date.now() - actor.lastSeen > 120_000) {
        dropActor(token, actor);
      } else sendEvent(actor, roomVersion());
    }
  }, 10_000);
  ping.unref();

  return new Promise((resolve, reject) => {
    listener.on('error', error => { close(); reject(error); });
    listener.listen(0, address, async () => {
      const port = listener.address().port;
      const url = 'http://' + address + ':' + port + '/collaboration';
      if (adapter) {
        stopAdvertising = await advertiseRoom(adapter, { roomId: session.sessionId, name: roomName, port });
        if (stopped) stopAdvertising?.();
      }
      resolve({ hostUrl: url + '#host=' + host, inviteUrl: adapter ? url : url + '#invite=' + invite,
        roomName, lan: !!adapter, discoverable: !!stopAdvertising, close });
    });
  });
}

module.exports = { startCollabLoopback };
