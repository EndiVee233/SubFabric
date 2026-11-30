'use strict';

const http = require('node:http');
const { randomBytes } = require('node:crypto');

const HOST = '127.0.0.1';
const credential = () => randomBytes(24).toString('base64url');
const assets = new Map([
  ['/', ['editor/collab.html', 'text/html; charset=utf-8']],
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

function startCollabLoopback({ session, readAsset, onClose }) {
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
    for (const actor of actors.values()) {
      sendEvent(actor, { closed: true });
      actor.stream?.end();
    }
    actors.clear();
    listener.close();
    const timer = setTimeout(() => { for (const socket of sockets) socket.destroy(); }, 500);
    timer.unref();
    onClose();
  }

  async function route(req, res) {
    const authority = HOST + ':' + listener.address()?.port;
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
    if (path === '/api/join' && req.method === 'POST') {
      if (auth !== invite) return reply(res, 401, { reason: 'unauthorized' });
      if (actors.size >= 5) return reply(res, 409, { reason: 'full' });
      const token = credential();
      actors.set(token, { id: 'guest-' + (++sequence), owner: false, stream: null, lastSeen: Date.now() });
      return reply(res, 200, { token });
    }
    const actor = actors.get(auth);
    if (!actor) return reply(res, 401, { reason: 'unauthorized' });
    actor.lastSeen = Date.now();
    if (path === '/api/snapshot' && req.method === 'GET') {
      const visibleClaims = Array.from(claims.values())
        .filter(claim => actor.owner || claim.status === 'approved' || claim.memberId === actor.id)
        .map(claim => claim.status === 'pending'
          ? { ...claim, range: expandClaim(claim.requested, snapshot.entries) } : claim);
      return reply(res, 200, { ...snapshot, accessVersion, claims: visibleClaims,
        history: session.history(actor.id), owner: actor.owner, participant: actor.id });
    }
    if (path === '/api/events' && req.method === 'GET') {
      actor.stream?.end();
      actor.stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      sendEvent(actor, roomVersion());
      res.on('close', () => { if (actor.stream === res) { actor.stream = null; actor.lastSeen = Date.now(); } });
      return;
    }
    if (!['/api/lock', '/api/release', '/api/intent', '/api/receipt', '/api/history/skip', '/api/claims', '/api/end', '/api/leave'].includes(path) || req.method !== 'POST') {
      return reply(res, 404, { reason: 'unknown_route' });
    }
    const data = await readJson(req);
    if (stopped || actors.get(auth) !== actor) return reply(res, 410, { reason: 'ended' });
    if (!data) return reply(res, 400, { reason: 'invalid_request' });
    if (path === '/api/claims') {
      const reason = changeClaim(actor, data);
      return reason ? reply(res, reason === 'forbidden' ? 403 : 409, { reason }) : reply(res, 200, { ok: true });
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
  listener.maxConnections = 24;
  listener.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const ping = setInterval(() => {
    for (const [token, actor] of actors) {
      if (!actor.owner && !actor.stream && Date.now() - actor.lastSeen > 120_000) {
        dropActor(token, actor);
      } else sendEvent(actor, roomVersion());
    }
  }, 10_000);
  ping.unref();

  return new Promise((resolve, reject) => {
    listener.on('error', error => { close(); reject(error); });
    listener.listen(0, HOST, () => {
      const url = 'http://' + HOST + ':' + listener.address().port + '/';
      resolve({ hostUrl: url + '#host=' + host, inviteUrl: url + '#invite=' + invite, close });
    });
  });
}

module.exports = { startCollabLoopback };
