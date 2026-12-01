import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';

const id = 'p-local-video';
const text = '1\n00:00:01,000 --> 00:00:02,000\n校对样例\n';
const revision = createHash('sha256').update(text).digest('hex');
const original = 'subfabric-video-fixture';
let video;
const server = await isolatedServer({ prepare(root) {
  const folder = path.join(root, 'projects', id);
  const media = path.join(root, 'media-test');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(media);
  video = path.join(media, 'test.mp4');
  fs.writeFileSync(video, original);
  fs.writeFileSync(path.join(media, 'other.mp4'), 'separate test file');
  fs.writeFileSync(path.join(folder, 'subtitle.srt'), text);
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    id, name: '校对稿件', video: { path: video, name: 'test.mp4' },
    subtitle: { file: 'subtitle.srt', name: 'subtitle.srt', format: 'srt' }
  }));
} });

async function openRoom(options = {}) {
  const opened = await server.call('/api/collab/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: id, revision, ...options }),
  });
  assert.equal(opened.status, 200, await opened.clone().text());
  const response = await opened.json();
  const host = new URL(response.hostUrl);
  const invite = new URL(response.inviteUrl);
  const secrets = address => new URLSearchParams(address.hash.slice(1));
  const owner = secrets(host).get('host');
  const api = (name, token, data) => fetch(host.origin + '/api/' + name, {
    headers: { Authorization: 'Bearer ' + token, Origin: host.origin, 'Content-Type': 'application/json' },
    method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined,
  });
  const join = await api('join', secrets(invite).get('invite'), {});
  assert.equal(join.status, 200);
  return { api, origin: host.origin, owner, guest: (await join.json()).token };
}

try {
  const closed = await openRoom();
  assert.equal((await (await closed.api('snapshot', closed.guest)).json()).hasPlayback, false);
  assert.equal((await closed.api('playback', closed.guest)).status, 404);
  assert.equal((await closed.api('end', closed.owner, {})).status, 200);

  // The room takes its fixed media from the project, even if the caller supplies a different path.
  const shared = await openRoom({ shareLocalVideo: true, videoPath: path.join(path.dirname(video), 'other.mp4') });
  const { api, origin, owner, guest } = shared;
  assert.equal((await api('playback', 'unauthenticated')).status, 401);
  const snapshot = await (await api('snapshot', guest)).json();
  assert.equal(snapshot.hasPlayback, true);
  assert.deepEqual(snapshot.claims, []);
  const manifest = await (await api('playback', guest)).json();
  assert.equal(manifest.source, 'local');
  assert.equal(manifest.title, 'test.mp4');
  assert.equal(manifest.audio, '');
  assert.ok(!JSON.stringify(manifest).includes('media-test'));
  const stream = (url, range, method = 'GET') => fetch(origin + url, { method, headers: range ? { Range: range } : {} });
  assert.equal((await stream(manifest.video.replace(/key=.*/, 'key=invalid'), 'bytes=0-2')).status, 401);
  const range = await stream(manifest.video, 'bytes=3-7');
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-type'), 'video/mp4');
  assert.equal(range.headers.get('content-range'), `bytes 3-7/${original.length}`);
  assert.equal(range.headers.get('cache-control'), 'no-store');
  assert.equal(await range.text(), original.slice(3, 8));
  assert.equal(await (await stream(manifest.video, 'bytes=-4')).text(), original.slice(-4));
  const head = await stream(manifest.video, 'bytes=1-', 'HEAD');
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), String(original.length - 1));
  assert.equal(await head.text(), '');
  for (const invalid of ['bytes=0-1,3-4', 'bytes=4096-', 'bytes=-', 'bytes=-0']) {
    const reply = await stream(manifest.video, invalid);
    assert.equal(reply.status, 416);
    assert.equal(reply.headers.get('content-range'), `bytes */${original.length}`);
  }
  assert.equal(await (await stream(manifest.video + '&path=other.mp4')).text(), original);
  assert.equal((await stream(manifest.video.replace('/video?', '/audio?'))).status, 404);
  assert.equal((await api('leave', guest, {})).status, 200);
  assert.equal((await stream(manifest.video)).status, 401);
  const ownerMedia = await (await api('playback', owner)).json();
  fs.writeFileSync(video, 'replacement fixture is longer');
  const changed = await stream(ownerMedia.video, 'bytes=0-4');
  assert.equal(changed.status, 410);
  assert.equal((await changed.json()).reason, 'local_video_changed');
  assert.equal((await api('end', owner, {})).status, 200);
} finally { await server.close(); }
console.log('collab-local-video: opt-in, file binding, HEAD and byte ranges, changed file rejection and revocation passed');
