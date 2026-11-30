import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { isolatedServer } from './helpers/isolated-server.mjs';

const id = 'p-collab-loopback';
const source = '1\n00:00:01,000 --> 00:00:02,000\n第一句\n\n2\n00:00:04,000 --> 00:00:05,000\n第二句\n\n3\n00:09:55,000 --> 00:10:05,000\n跨界\n\n4\n00:10:04,000 --> 00:10:07,000\n连续交叠\n\n5\n00:10:07,000 --> 00:10:09,000\n仅接触边界\n';
const hash = text => createHash('sha256').update(text).digest('hex');

const srv = await isolatedServer({ prepare(root) {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, name: '协作测试', subtitle: { file: 'subtitle.srt', format: 'srt' } }));
  fs.writeFileSync(path.join(dir, 'subtitle.srt'), source);
}});
const open = (revision, existingOnly = false) => srv.call('/api/collab/open', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: id, revision, existingOnly })
});
const saveLegacy = (text, revision) => srv.call('/api/projects/' + id + '/subtitle?revision=' + revision, {
  method: 'PUT', body: text
});
let events;
try {
  assert.equal((await open('', true)).status, 404);
  assert.equal((await open('0'.repeat(64))).status, 409);
  // Keep an old editor's streaming PUT in flight. Opening while it still owns
  // a write must fail even though its current on-disk revision still matches.
  const upload = http.request(srv.origin + '/api/projects/' + id + '/subtitle?revision=' + hash(source), {
    method: 'PUT', headers: { Origin: srv.origin, 'Content-Type': 'text/plain' }
  });
  try {
    upload.write(source);
    const projectDir = path.join(srv.root, 'projects', id);
    const deadline = Date.now() + 3000;
    while (!fs.readdirSync(projectDir).some(name => /^subtitle\.srt\..+\.tmp$/.test(name))) {
      if (Date.now() > deadline) throw new Error('Legacy upload did not start');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal((await open(hash(source))).status, 409);
    const response = new Promise((resolve, reject) => {
      upload.once('error', reject);
      upload.once('response', res => { res.resume(); resolve(res.statusCode); });
    });
    upload.end();
    assert.equal(await response, 200);
  } finally { upload.destroy(); }

  const opened = await open(hash(source));
  assert.equal(opened.status, 200, await opened.clone().text());
  const { hostUrl, inviteUrl } = await opened.json();
  assert.deepEqual(await (await open('', true)).json(), { hostUrl, inviteUrl });
  const host = new URL(hostUrl), invitation = new URL(inviteUrl);
  assert.equal(host.hostname, '127.0.0.1');
  assert.notEqual(host.origin, srv.origin);
  assert.equal(invitation.origin, host.origin);
  const hostToken = new URLSearchParams(host.hash.slice(1)).get('host');
  const invite = new URLSearchParams(invitation.hash.slice(1)).get('invite');
  const room = (api, token, body) => fetch(host.origin + '/api/' + api, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: host.origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(6000)
  });
  assert.equal((await room('snapshot', invite)).status, 401);
  assert.equal((await room('join', 'wrong', {})).status, 401);
  assert.equal((await room('projects', hostToken)).status, 404);
  assert.equal((await fetch(host.origin + '/editor/server.js')).status, 401);
  assert.equal((await fetch(host.origin + '/', { headers: { Origin: 'http://example.test' } })).status, 403);
  assert.match(await (await fetch(host.origin)).text(), /本机协作/);
  assert.match(await (await fetch(host.origin + '/room.js')).text(), /connect\(\)/);
  const guest = (await (await room('join', invite, {})).json()).token;
  assert.equal((await room('end', guest, {})).status, 403);
  const first = await (await room('snapshot', hostToken)).json();
  const second = await (await room('snapshot', guest)).json();
  assert.equal(first.owner, true);
  assert.equal(second.owner, false);
  assert.equal(first.sessionId, second.sessionId);
  const [a, b, crossing, chain, adjacent] = first.entries;
  const observer = (await (await room('join', invite, {})).json()).token;
  const claim = (token, data) => room('claims', token, data);
  const getSnapshot = async token => (await room('snapshot', token)).json();
  assert.equal((await room('lock', guest, { entryId: b.id })).status, 403);
  assert.equal((await claim(guest, { action: 'request', start: 20, end: 30 })).status, 409);
  assert.equal((await claim(guest, { action: 'request', start: 4, end: 8 })).status, 200);
  assert.equal((await claim(observer, { action: 'request', start: 0, end: 600 })).status, 200);
  const [guestClaim, observerClaim] = (await getSnapshot(hostToken)).claims;
  assert.deepEqual(observerClaim.range, { start: 0, end: 607 }, 'expand through overlapping cues, stopping at a touching boundary');
  assert.equal((await getSnapshot(guest)).claims.length, 1, 'requests are visible to the requester and administrator');
  assert.equal((await claim(guest, { action: 'approve', claimId: guestClaim.id, range: guestClaim.range })).status, 403);
  assert.equal((await room('lock', guest, { entryId: b.id })).status, 403, 'a pending claim grants no permissions');
  const staleApproval = await claim(hostToken, { action: 'approve', claimId: guestClaim.id, range: { start: 4, end: 7 } });
  assert.equal((await staleApproval.json()).reason, 'claim_changed');
  assert.equal((await claim(hostToken, { action: 'approve', claimId: guestClaim.id, range: guestClaim.range })).status, 200);
  assert.equal((await claim(hostToken, { action: 'approve', claimId: observerClaim.id, range: observerClaim.range })).status, 409);
  assert.equal((await claim(hostToken, { action: 'reject', claimId: observerClaim.id })).status, 200);
  assert.equal((await getSnapshot(observer)).claims.find(row => row.id === observerClaim.id).status, 'rejected');
  assert.equal((await claim(observer, { action: 'request', start: 596, end: 600 })).status, 200);
  const later = (await getSnapshot(hostToken)).claims.find(row => row.status === 'pending');
  assert.deepEqual(later.range, { start: 595, end: 607 });
  assert.equal((await claim(hostToken, { action: 'approve', claimId: later.id, range: later.range })).status, 200);
  assert.equal((await room('lock', guest, { entryId: crossing.id })).status, 403);
  assert.equal((await room('lock', observer, { entryId: chain.id })).status, 200);
  assert.equal((await room('lock', observer, { entryId: adjacent.id })).status, 403);
  const response = await room('events', guest);
  events = response.body.getReader();
  assert.match(Buffer.from((await events.read()).value).toString(), /"revision":0/);

  const aLock = await (await room('lock', hostToken, { entryId: a.id })).json();
  assert.equal((await room('lock', guest, { entryId: a.id })).status, 403);
  const bLock = await (await room('lock', guest, { entryId: b.id })).json();
  const intent = (entry, lock, requestId, command) => ({
    ...command, requestId, sessionId: first.sessionId, entryId: entry.id, version: entry.version, token: lock.token
  });
  const aEdit = intent(a, aLock, 'host-text', { op: 'text', text: '主机提交' });
  const bEdit = intent(b, bLock, 'guest-time', { op: 'time', start: 6, end: 7 });
  const retime = { op: 'time', start: 7, end: 9 };
  assert.equal((await (await room('intent', guest, intent(b, bLock, 'cross-region', retime))).json()).reason, 'outside_claim');
  assert.equal((await (await room('intent', hostToken, intent(a, aLock, 'cross-admin', retime))).json()).reason, 'outside_claim');
  assert.equal((await getSnapshot(guest)).revision, 0);
  const saved = await (await room('intent', hostToken, aEdit)).json();
  assert.equal(saved.revision, 1);
  assert.deepEqual(await (await room('receipt', hostToken, { requestId: aEdit.requestId })).json(), { result: saved });
  assert.deepEqual(await (await room('receipt', guest, { requestId: aEdit.requestId })).json(), { result: null });
  assert.match(Buffer.from((await events.read()).value).toString(), /"revision":1/);
  assert.deepEqual(await (await room('intent', hostToken, aEdit)).json(), saved);
  assert.equal((await (await room('intent', guest, bEdit)).json()).revision, 2);
  const guestHistory = (await getSnapshot(guest)).history.undo;
  assert.equal(guestHistory.id, 'guest-time');
  assert.equal((await getSnapshot(hostToken)).history.undo.id, 'host-text');
  const undo = intent({ id: b.id, version: guestHistory.version }, bLock, 'guest-undo', {
    op: 'undo', historyId: guestHistory.id
  });
  const undoResult = await (await room('intent', guest, undo)).json();
  assert.equal(undoResult.entry.start, 4);
  assert.equal((await getSnapshot(hostToken)).entries.find(row => row.id === a.id).text, '主机提交');
  assert.deepEqual(await (await room('intent', guest, undo)).json(), undoResult);
  const redo = intent(undoResult.entry, bLock, 'guest-redo', { op: 'redo', historyId: guestHistory.id });
  assert.equal((await (await room('intent', guest, redo)).json()).entry.start, 6);
  const current = await (await room('snapshot', guest)).json();
  assert.deepEqual(current.entries.slice(0, 2).map(row => [row.start, row.end, row.text]), [[1, 2, '主机提交'], [6, 7, '第二句']]);
  const disk = fs.readFileSync(path.join(srv.root, 'projects', id, 'subtitle.srt'), 'utf8');
  assert.equal(current.text, disk);
  assert.equal((await saveLegacy('old overwrite', hash(disk))).status, 409);
  if (process.platform === 'win32') {
    assert.equal((await srv.call('/api/projects/' + id.toUpperCase() + '/subtitle?revision=' + hash(disk), {
      method: 'PUT', body: 'case alias overwrite'
    })).status, 409);
  }
  assert.equal((await srv.call('/api/projects/' + id + '/translate', { method: 'POST', body: '{}' })).status, 409);
  assert.equal((await srv.call('/api/projects/' + id, { method: 'DELETE' })).status, 409);
  assert.equal((await srv.call('/api/projects/' + id + '/export-pack')).status, 409);
  await room('release', hostToken, { entryId: a.id, token: aLock.token });
  assert.equal((await claim(guest, { action: 'request', start: 1, end: 2 })).status, 200);
  const additional = (await getSnapshot(hostToken)).claims.find(row => row.status === 'pending');
  assert.equal((await claim(hostToken, { action: 'approve', claimId: additional.id, range: additional.range })).status, 200);
  const extraLease = await (await room('lock', guest, { entryId: a.id })).json();
  assert.equal(extraLease.ok, true);
  assert.equal((await claim(hostToken, { action: 'release', claimId: guestClaim.id })).status, 200);
  assert.equal((await room('lock', guest, { entryId: a.id, token: extraLease.token })).status, 200);

  assert.deepEqual(await (await room('intent', guest, bEdit)).json(), await (await room('receipt', guest, { requestId: bEdit.requestId })).json().then(r => r.result));
  assert.equal((await room('lock', guest, { entryId: b.id, token: bLock.token })).status, 403);
  const revokedUndo = intent(current.entries[1], bLock, 'revoked-undo', { op: 'undo', historyId: 'guest-time' });
  assert.equal((await room('intent', guest, revokedUndo)).status, 409);

  assert.equal((await room('intent', guest, intent(current.entries[1], bLock, 'revoked', { op: 'text', text: '越权写入' }))).status, 409);
  assert.equal((await getSnapshot(hostToken)).text, disk);
  assert.equal((await room('leave', observer, {})).status, 200);
  assert.deepEqual((await getSnapshot(hostToken)).claims.map(row => row.id), [additional.id]);
  assert.equal((await room('leave', guest, {})).status, 200);
  assert.deepEqual((await getSnapshot(hostToken)).claims, []);
  assert.equal((await room('snapshot', guest)).status, 401);
  assert.equal((await room('lock', hostToken, { entryId: b.id })).status, 200);
  assert.equal((await room('end', hostToken, {})).status, 200);
  assert.equal((await saveLegacy('stale', hash(source))).status, 409);
  assert.equal((await saveLegacy(disk, hash(disk))).status, 200);
  console.log('collab loopback: claims, subtitle boundaries, server-side authorization, SSE and legacy write isolation passed');
} finally {
  await events?.cancel().catch(() => {});
  await srv.close();
}
