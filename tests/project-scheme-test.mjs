/* 本稿件方案：选方案只影响这份稿件，绝不写全局。
 * 实测事故：详情页选方案走的是全局 activate，同时在跑的别的稿件会被换掉模型；
 * 批量流程还得先切过去、跑完再切回来。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';
import { mockLlm, until } from './helpers/mock-llm.mjs';

const globalLlm = await mockLlm(() => ['全局译文']);
const mineLlm = await mockLlm(() => ['本稿件译文']);
const s = await isolatedServer();
try {
  const scheme = (id, name, url) => ({
    id, name, provider: 'custom', baseUrl: url, model: 'fake', apiKeyEnc: 'isolated-test',
    prompt: '', glossary: '', glossaryLang: '简体', batchSize: 25, temperature: 0.3, contextRows: 0,
  });
  s.settings({
    translate: { provider: 'custom', baseUrl: globalLlm.url, apiKeyEnc: 'isolated-test', model: 'fake', batchSize: 25, contextRows: 0 },
    translateSchemeId: 'sch-global',
    translateSchemes: [scheme('sch-global', '全局默认', globalLlm.url), scheme('sch-mine', '本稿件专用', mineLlm.url)],
  });

  const dir = path.join(s.root, 'projects/p-own'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id: 'p-own', name: 'own', subtitle: { file: 'subtitle.ass' } }));
  fs.writeFileSync(path.join(dir, 'subtitle.ass'),
    '[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize\nStyle: Default,Arial,42\n[Events]\n'
    + 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n'
    + 'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hello world\n');

  const activeId = async () => (await (await s.call('/api/translate/schemes')).json()).activeSchemeId;
  assert.equal(await activeId(), 'sch-global');

  const pick = await s.call('/api/projects/p-own/translate-config', { method: 'POST', body: JSON.stringify({ schemeId: 'sch-mine' }) });
  assert.equal(pick.status, 200);
  assert.equal((await pick.json()).translateSchemeId, 'sch-mine');
  assert.equal(await activeId(), 'sch-global', '选本稿件方案绝不能改全局默认');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')).translateSchemeId, 'sch-mine');

  const r = await s.call('/api/projects/p-own/translate', { method: 'POST', body: '{"redo":true}' });
  assert.equal(r.status, 200);
  await until(async () => {
    const d = await (await s.call('/api/projects/p-own/draft')).json();
    return d.draft && d.draft.status !== 'running' ? d.draft : null;
  });
  assert.equal(globalLlm.requests.length, 0, '本稿件的翻译不许打到全局方案的接口');
  assert.equal(mineLlm.requests.length, 1, '本稿件的翻译必须走自己选的方案');
  assert.ok(fs.readFileSync(path.join(dir, 'subtitle.ass'), 'utf8').includes('本稿件译文'));

  // 清空选择 → 回到跟随全局
  const clear = await s.call('/api/projects/p-own/translate-config', { method: 'POST', body: JSON.stringify({ schemeId: '' }) });
  assert.equal(clear.status, 200);
  assert.equal((await clear.json()).translateSchemeId, '');
  const r2 = await s.call('/api/projects/p-own/translate', { method: 'POST', body: '{"redo":true}' });
  assert.equal(r2.status, 200);
  await until(async () => {
    const d = await (await s.call('/api/projects/p-own/draft')).json();
    return d.draft && d.draft.status !== 'running' ? d.draft : null;
  });
  assert.equal(globalLlm.requests.length, 1, '清空后跟随全局默认');

  // 不存在的方案要拒绝，而不是静默回退
  const bad = await s.call('/api/projects/p-own/translate-config', { method: 'POST', body: JSON.stringify({ schemeId: 'nope' }) });
  assert.equal(bad.status, 404);

  console.log('project-scheme: 稿件级选择不动全局、翻译走自己的接口、清空回退、无效方案拒绝 —— 通过');
} finally {
  await s.close(); await globalLlm.close(); await mineLlm.close();
}