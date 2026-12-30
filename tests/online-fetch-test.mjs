import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';

const source = process.env.SUBFABRIC_TEST_SOURCE;
const server = await isolatedServer({
  ...(source ? { source } : {}),
  prepare(root) {
    const dir = path.join(root, 'asr', 'fetch');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fetch_cli.py'), `import json, pathlib, sys
args = sys.argv[1:]
def arg(name, default=''):
    return args[args.index(name) + 1] if name in args else default
out = pathlib.Path(arg('--out'))
out.mkdir(parents=True, exist_ok=True)
audio = '--audio-only' in args
file = out / ('audio.m4a' if audio else 'video.mp4')
file.write_bytes(b'fixture')
meta = {'url': arg('--url'), 'source': 'bilibili', 'title': 'Fixture', 'duration': 1}
pathlib.Path(arg('--meta-out')).write_text(json.dumps(meta), encoding='utf-8')
print(json.dumps({'type': 'progress', 'pct': 50, 'msg': '下载中'}), flush=True)
print(json.dumps({'type': 'done', 'file': str(file), 'meta': meta}), flush=True)
`);
  },
});
const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
const post = (body) => server.call('/api/projects', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const waitDone = async (id) => {
  const deadline = Date.now() + 8000;
  let data;
  while (Date.now() < deadline) {
    const r = await server.call('/api/projects/' + id + '/video-download');
    assert.equal(r.status, 200);
    data = await r.json();
    if (data.mediaFetch?.status === 'done') return data;
    if (data.mediaFetch?.status === 'error') throw new Error(data.mediaFetch.error);
    await new Promise(res => setTimeout(res, 100));
  }
  throw new Error('媒体下载未完成：' + JSON.stringify(data));
};

try {
  const online = await post({
    name: '在线获取导入', onlineOnly: true, fetch: { url },
    subtitle: { format: 'srt', name: 'test.srt', text: '1\n00:00:00,000 --> 00:00:01,000\nhello\n' },
  });
  assert.equal(online.status, 200, JSON.stringify(await online.clone().text()));
  const onlineMeta = await online.json();
  assert.equal(onlineMeta.playbackSource.url, url);
  assert.equal(onlineMeta.videoExists, false);
  assert.equal(onlineMeta.mediaFetch.audioOnly, true);
  const onlineDone = await waitDone(onlineMeta.id);
  assert.equal(onlineDone.videoExists, false, '在线获取不下载视频');
  const onlineRaw = JSON.parse(fs.readFileSync(path.join(server.root, 'projects', onlineMeta.id, 'project.json'), 'utf8'));
  assert.match(onlineRaw.sourceAudio.file, /^online-audio\//);
  assert.equal(onlineRaw.video.path, '');

  const local = await post({
    name: '完整视频导入', onlineOnly: false, fetch: { url },
    subtitle: { format: 'srt', name: 'test.srt', text: '1\n00:00:00,000 --> 00:00:01,000\nhello\n' },
  });
  assert.equal(local.status, 200, JSON.stringify(await local.clone().text()));
  const localMeta = await local.json();
  assert.equal(localMeta.playbackSource, null, '关闭在线获取后不保留在线播放源');
  assert.equal(localMeta.mediaFetch.audioOnly, false);
  const localDone = await waitDone(localMeta.id);
  assert.equal(localDone.videoExists, true, '关闭在线获取后下载完整视频');
  const localRaw = JSON.parse(fs.readFileSync(path.join(server.root, 'projects', localMeta.id, 'project.json'), 'utf8'));
  assert.match(localRaw.video.path, /[\\/]video[\\/]/);

  const noSourceDir = path.join(server.root, 'projects', 'p-no-source');
  fs.mkdirSync(noSourceDir, { recursive: true });
  fs.writeFileSync(path.join(noSourceDir, 'project.json'), JSON.stringify({
    id: 'p-no-source', name: '无播放源', video: { path: '', name: '' }, prepare: { status: 'none' },
  }));
  const noSource = await server.call('/api/projects/p-no-source/video-download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ quality: 'best' }),
  });
  assert.equal(noSource.status, 400);
  assert.match((await noSource.json()).error, /播放源/);

  const badQuality = await server.call('/api/projects/' + onlineMeta.id + '/video-download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ quality: 'invalid' }),
  });
  assert.equal(badQuality.status, 400);
  const missing = await server.call('/api/projects/p-missing/video-download');
  assert.equal(missing.status, 404);

  const editor = path.join(source || path.resolve('.'), 'editor');
  const tpl = fs.readFileSync(path.join(editor, 'studio.html'), 'utf8');
  const ui = fs.readFileSync(path.join(editor, 'js/project.js'), 'utf8');
  assert.match(tpl, /id="np-online-fetch"/);
  assert.doesNotMatch(tpl.match(/id="np-online-fetch"/)[0], /checked/);
  assert.match(tpl, /id="set-video-download-row" hidden/);
  assert.match(tpl, /id="btn-download-video"/);
  assert.match(ui, /add\('#np-row-url', false\)/);
  assert.match(ui, /add\('#np-row-online', false\)/);
  assert.match(ui, /\$\('#np-online-fetch'\)\.checked = false/);
  assert.match(ui, /const available = !!m\?\.playbackSource && !m\?\.videoExists/);
  assert.match(ui, /if \(m\.videoExists \|\| !m\.playbackSource\)/);
  assert.match(ui, /onlineOnly: !!\$\('#np-online-fetch'\)\?\.checked/);
  assert.match(ui, /async function bindVideoFile\(file\)/);
  assert.match(ui, /project\.media = \{ onlineTrack: '', audioOnly: false \}/);
  assert.match(ui, /bindVideoFile,/);
  const mainJs = fs.readFileSync(path.join(editor, 'js/main.js'), 'utf8');
  assert.match(mainJs, /if \(!streaming\) setPlaybackAudioMode\(null, false\)/);
  assert.match(mainJs, /Projects\.bindVideoFile\(file\)/);
  assert.match(mainJs, /const mediaGroup = byId\('sf-editor-media'\);/);
  assert.doesNotMatch(mainJs, /set-open-video/);
  const exportJs = fs.readFileSync(path.join(editor, 'js/export-video.js'), 'utf8');
  assert.match(exportJs, /querySelectorAll\('\.sf-ev-step'\)[\s\S]*?hidden = true/);
  const css = fs.readFileSync(path.join(editor, 'css/studio.css'), 'utf8');
  assert.match(css, /#tab-settings \.settings-list #set-video-download-row \.setting-val \{[^}]*white-space:normal;[^}]*overflow-wrap:anywhere;/);
  const serverJs = fs.readFileSync(path.join(editor, 'server.js'), 'utf8');
  assert.match(serverJs, /if \(!input && meta\.draft\.fetch\?\.url\) \{/);
  assert.match(ui, /m\.from === 'fetch' \? '下载' : '音频提取'/);
  console.log('online-fetch: 默认关闭、在线音频/完整视频导入、下载状态、换行、下载失败重试与绑定本地视频切轨契约通过');
} finally {
  await server.close();
}
