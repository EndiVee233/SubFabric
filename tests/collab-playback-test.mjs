import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { serverFunctions } from './helpers/server-functions.mjs';

const require = createRequire(import.meta.url);
const { createCollabSession } = require('../editor/collab-session.js');
const { startCollabLoopback } = require('../editor/collab-loopback.js');

// A CDN can advertise a variant before refusing its bytes. Try the next ranked candidate.
const probes = [];
const track = (path, kind = 'video') => ({ url: 'https://edge.googlevideo.com/' + path, kind, ext: kind === 'audio' ? 'm4a' : 'mp4' });
const candidates = [
  { height: 1080, fps: 60, tracks: [track('unavailable'), track('audio', 'audio')] },
  { height: 1080, fps: 30, tracks: [track('available'), track('audio', 'audio')] },
  { height: 720, fps: 60, tracks: [track('lower')] }
];
const { resolveOnlinePlayback } = serverFunctions(['resolveOnlinePlayback', 'playbackTracks', 'playbackCdnUrl'], {
  URL, AbortSignal, onlinePlaybackCache: new Map(), fetchSettings: () => ({}),
  os: { tmpdir: () => 'unused' }, prepareFetchCookies: () => ({ args: [] }),
  runFetchCli: async () => ({ done: { candidates, meta: { title: '共享测试视频' } } }),
  openPlaybackTrack: async (item, _site, _proxy, method, range) => {
    assert.equal(method, 'GET');
    assert.equal(range, 'bytes=0-0');
    probes.push(item.url.pathname);
    return { statusCode: item.url.pathname === '/unavailable' ? 403 : 206, destroy() {} };
  }
});
const source = { site: 'youtube', url: 'https://youtu.be/test' };
const playback = await resolveOnlinePlayback('p-fixture', source);
assert.equal(playback.height, 1080);
assert.equal(playback.fps, 30);
assert.equal(playback.tracks.video.url.pathname, '/available');
assert.ok(!probes.includes('/lower'));
assert.equal(await resolveOnlinePlayback('p-fixture', source), playback);

const session = createCollabSession({ format: 'srt', text: '1\n00:00:01,000 --> 00:00:02,000\n校对样例\n', persist() {} });
let roomClosed = false;
const room = await startCollabLoopback({ session, onClose: () => { roomClosed = true; },
  readAsset: () => Buffer.from('fixture'), media: {
    resolve: async () => ({ title: playback.title, height: playback.height, fps: playback.fps, hasAudio: true }),
    stream(req, res, kind) {
      assert.equal(kind, 'video');
      assert.equal(req.headers.range, 'bytes=0-1');
      res.writeHead(206, { 'Content-Range': 'bytes 0-1/10' });
      res.end(req.method === 'HEAD' ? undefined : 'mp');
    }
  } });
const host = new URL(room.hostUrl), invite = new URL(room.inviteUrl);
const bearer = (url, key) => new URLSearchParams(url.hash.slice(1)).get(key);
const hostToken = bearer(host, 'host'), inviteToken = bearer(invite, 'invite');
const request = (path, token, data) => fetch(host.origin + '/api/' + path, {
  method: data ? 'POST' : 'GET',
  headers: { Authorization: 'Bearer ' + token, Origin: host.origin, 'Content-Type': 'application/json' },
  body: data ? JSON.stringify(data) : undefined
});
try {
  assert.equal((await request('playback', inviteToken)).status, 401);
  const admin = await (await request('playback', hostToken)).json();
  const { token: guest } = await (await request('join', inviteToken, {})).json();
  const snapshot = await (await request('snapshot', guest)).json();
  assert.equal(snapshot.hasPlayback, true);
  assert.equal(snapshot.claims.length, 0);
  const media = await (await request('playback', guest)).json();
  assert.equal(admin.title, media.title);
  assert.equal(media.fps, 30);
  assert.notEqual(admin.video, media.video);
  assert.ok(!JSON.stringify(media).includes('googlevideo.com'));
  const key = new URL(media.video, host.origin).searchParams.get('key');
  assert.notEqual(key, guest);
  assert.equal((await request('snapshot', key)).status, 401);
  assert.equal((await fetch(host.origin + '/api/media/video')).status, 401);
  const range = await fetch(host.origin + media.video, { headers: { Range: 'bytes=0-1' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'mp');
  assert.equal((await fetch(host.origin + media.video, { method: 'HEAD', headers: { Range: 'bytes=0-1' } })).status, 206);
  assert.equal((await request('leave', guest, {})).status, 200);
  assert.equal((await fetch(host.origin + media.video)).status, 401);
} finally { room.close(); }
assert.equal(roomClosed, true);
console.log('collab-playback: quality fallback, shared playback, range relay and per-member credential isolation passed');
