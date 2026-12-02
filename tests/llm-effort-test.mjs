/* 思考档位与分句提示词：按方案分别设置，思考始终开着，只控制想多久。
 * 不选就不发送任何档位参数（保持服务商默认）；分句和翻译互不影响。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedServer } from './helpers/isolated-server.mjs';
import { mockLlm, until } from './helpers/mock-llm.mjs';

const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa'];
const llm = await mockLlm((body) => {
  const list = body.messages.find(m => m.role === 'user').content;
  if (/^\d+\s/m.test(list)) {
    return { __rawContent: true, content: list.split('\n').map((l, i) => l.replace(/^\d+\s+/, '') + (i % 4 === 3 ? '.' : '')).join(' ') };
  }
  return [{ id: 1, source: 'hello world', translation: '你好世界' }];
});
const s = await isolatedServer();
try {
  const dir = path.join(s.root, 'projects/p-effort'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    id: 'p-effort', name: 'e', subtitle: { file: 'subtitle.ass' },
    draft: { status: 'error', failedStage: 'reseg', retries: 0, resegDone: false, wordLevel: true },
  }));
  fs.writeFileSync(path.join(dir, 'asr.json'), JSON.stringify({
    segments: [{ start: 0, end: 3, text: words.join(' '),
      words: words.map((word, i) => ({ word, start: i * 0.3, end: i * 0.3 + 0.25 })) }],
  }));
  fs.writeFileSync(path.join(dir, 'subtitle.ass'),
    '[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize\nStyle: Default,Arial,42\n[Events]\n'
    + 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n'
    + 'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hello world\n');

  const base = { provider: 'custom', baseUrl: llm.url, apiKey: 'test-key', model: 'fake', batchSize: 25, contextRows: 0 };
  const settle = async () => until(async () => {
    const d = await (await s.call('/api/projects/p-effort/draft')).json();
    return d.draft && d.draft.status !== 'running' ? d.draft : null;
  });
  const resegBodies = () => llm.requests.filter(b => /^\d+\s/m.test(b.messages.find(m => m.role === 'user').content));
  const trBodies = () => llm.requests.filter(b => !/^\d+\s/m.test(b.messages.find(m => m.role === 'user').content));

  // ① 默认：不发送任何档位参数
  s.settings({ translate: { ...base } });
  let n = llm.requests.length;
  assert.equal((await s.call('/api/projects/p-effort/retry', { method: 'POST' })).status, 200);
  await settle();
  for (const b of llm.requests.slice(n)) {
    assert.equal(b.reasoning_effort, undefined, '未选档位时不许发送 reasoning_effort');
    assert.equal(b.output_config, undefined, '未选档位时不许发送 output_config');
  }

  // ② 分句 max、翻译 low，互不串台；分句提示词用自定义明文
  const custom = 'MY CUSTOM RESEG PROMPT: echo the words and add punctuation.';
  s.settings({ translate: { ...base, resegEffort: 'max', translateEffort: 'low', resegPrompt: custom } });
  fs.writeFileSync(path.join(dir, 'reseg.json'), '{}');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
  meta.draft.resegDone = false; meta.draft.status = 'error';
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(meta));
  n = llm.requests.length;
  assert.equal((await s.call('/api/projects/p-effort/retry', { method: 'POST' })).status, 200);
  await settle();
  const rs = llm.requests.slice(n).filter(b => /^\d+\s/m.test(b.messages.find(m => m.role === 'user').content));
  assert.ok(rs.length, '本轮应当发生分句请求');
  assert.equal(rs[0].reasoning_effort, 'max');
  assert.equal(rs[0].messages.find(m => m.role === 'system').content, custom, '分句提示词必须用方案里的明文');

  const t = await s.call('/api/projects/p-effort/translate', { method: 'POST', body: '{"redo":true}' });
  assert.equal(t.status, 200);
  await settle();
  const tr = trBodies().at(-1);
  assert.equal(tr.reasoning_effort, 'low', '翻译走自己的档位');

  // ③ Anthropic 用 output_config.effort
  s.settings({ translate: { ...base, provider: 'anthropic', translateEffort: 'low' } });
  const t2 = await s.call('/api/projects/p-effort/translate', { method: 'POST', body: '{"redo":true}' });
  assert.equal(t2.status, 200);
  await settle();
  const an = trBodies().at(-1);
  assert.deepEqual(an.output_config, { effort: 'low' });
  assert.equal(an.reasoning_effort, undefined);

  // ④ 非法档位夹成空，不发送
  s.settings({ translate: { ...base, translateEffort: 'ultra' } });
  const cfg = await (await s.call('/api/translate/config')).json();
  assert.equal(cfg.cfg.translateEffort, '', '非法档位必须夹成空');

  // ⑤ 用量账本：请求数与 token 可见，日志里有本轮用量
  const u = await (await s.call('/api/translate/usage')).json();
  assert.equal(u.calls, llm.requests.length, '每次请求都要进账本');
  assert.ok(u.byKind && u.byKind.reseg && u.byKind.translate, '分句与翻译分别计账');
  const log = (await (await s.call('/api/projects/p-effort/draft')).json()).log || '';
  assert.match(log, /\[用量\] 本次用量：/, '处理日志要报出本轮 token 用量');

  console.log('llm-effort: 默认不发送、分句与翻译各自档位、Anthropic 用 output_config、分句提示词可覆盖、非法值夹空 —— 通过');
} finally {
  await s.close(); await llm.close();
}