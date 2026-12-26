import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createRequire } from 'node:module';
import { isolatedServer } from './helpers/isolated-server.mjs';

const { adapters, belongsTo, validRoomName } = createRequire(import.meta.url)('../editor/collab-discovery.js');
const lan = { address: '192.168.50.4', netmask: '255.255.255.0' };
assert.equal(belongsTo('192.168.50.6', lan), true);
assert.equal(belongsTo('192.168.51.6', lan), false);
assert.equal(belongsTo('192.168.50.invalid', lan), false);
assert.equal(validRoomName('字幕校对 🎬'), true);
for (const name of ['', '  ', 'a'.repeat(49), 'a\nb', 'a\u202eb', '\u2066room', {}, null]) {
  assert.equal(validRoomName(name), false);
}
const interfaces = adapters();
const adapter = interfaces.find(item => item.address.startsWith('192.168.')) || interfaces[0];
if (!adapter) {
  console.log('SKIP no private IPv4 interface');
  process.exit(0);
}
const probe = createSocket('udp4');
await new Promise(resolve => probe.bind(0, resolve));
const env = { SUBFABRIC_TEST_MODE: '1', SUBFABRIC_COLLAB_DISCOVERY_PORT: String(probe.address().port) };
await new Promise(resolve => probe.close(resolve));

const id = 'p-lan-room';
const text = '1\n00:00:01,000 --> 00:00:02,000\n局域网测试\n';
const hash = createHash('sha256').update(text).digest('hex');
const host = await isolatedServer({ env, prepare(root) {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, name: '原始项目标题',
    subtitle: { file: 'subtitle.srt', format: 'srt' } }));
  fs.writeFileSync(path.join(dir, 'subtitle.srt'), text);
}});
let peer;
try {
  peer = await isolatedServer({ env });
  const open = details => host.call('/api/collab/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: id, revision: hash, roomName: '测试房间', ...details })
  });
  assert.equal((await open({ adapter: '192.168.250.251' })).status, 400);
  assert.equal((await open({ adapter: adapter.address, roomName: '伪装\u202e' })).status, 400);
  const response = await open({ adapter: adapter.address });
  assert.equal(response.status, 200, await response.clone().text());
  const { inviteUrl, hostUrl } = await response.json();
  assert.equal(new URL(inviteUrl).hostname, adapter.address);
  assert.equal(new URL(inviteUrl).hash, '');
  assert.equal(new URL(inviteUrl).pathname, '/collaboration');
  const options = await (await host.call('/api/collab/options')).json();
  assert.equal(options.active.discoverable, true);
  const search = await (await peer.call('/api/collab/discover')).json();
  assert.ok(search.rooms.some(room => room.url === inviteUrl && room.name === '测试房间'), JSON.stringify(search));
  assert.doesNotMatch(JSON.stringify(search), /原始项目标题|#host/);
  const { origin } = new URL(inviteUrl);
  const admin = new URLSearchParams(new URL(hostUrl).hash.slice(1)).get('host');
  const api = (route, token, body) => fetch(origin + '/api/' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000)
  });
  assert.equal((await api('collab/options', admin)).status, 404);
  assert.equal((await api('snapshot')).status, 401);
  const joined = await api('join', '', { nickname: '校对员' });
  assert.equal(joined.status, 202);
  const { token } = await joined.json();
  assert.deepEqual(await (await api('join-status', token)).json(), { status: 'pending' });
  assert.equal((await api('snapshot', token)).status, 401);
  assert.equal((await api('events', token)).status, 401);
  assert.equal((await api('claims', token, { action: 'request', start: 0, end: 2 })).status, 401);
  const initial = await (await api('snapshot', admin)).json();
  assert.equal(initial.joinRequests.length, 1);
  assert.equal(initial.joinRequests[0].nickname, '校对员');
  const request = initial.joinRequests[0].id;
  assert.equal((await api('approve-join', admin, { action: 'approve', id: request })).status, 200);
  assert.deepEqual(await (await api('join-status', token)).json(), { status: 'approved' });
  const snapshot = await (await api('snapshot', token)).json();
  assert.equal(snapshot.text, text);
  assert.equal(snapshot.names[snapshot.participant], '校对员');
  const [cue] = snapshot.entries;
  assert.equal((await api('lock', token, { entryId: cue.id })).status, 403);
  assert.equal((await api('claims', token, { action: 'request', start: 0, end: 2 })).status, 200);
  const [{ id: claimId, range }] = (await (await api('snapshot', admin)).json()).claims;
  assert.equal((await api('claims', admin, { action: 'approve', claimId, range })).status, 200);
  const lease = await (await api('lock', token, { entryId: cue.id })).json();
  const saved = await api('intent', token, { sessionId: snapshot.sessionId, requestId: 'lan-write',
    entryId: cue.id, token: lease.token, version: cue.version, op: 'text', text: '跨实例保存' });
  assert.equal(saved.status, 200);
  assert.match(fs.readFileSync(path.join(host.root, 'projects', id, 'subtitle.srt'), 'utf8'), /跨实例保存/);
  assert.equal((await api('end', admin, {})).status, 200);
  assert.deepEqual(await (await peer.call('/api/collab/discover')).json(), { rooms: [] });
  console.log('LAN: discovered on the private interface from another backend; approval, claim, disk save and shutdown passed.');
} finally {
  await peer?.close();
  await host.close();
}
