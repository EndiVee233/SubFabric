/* 穷人模式（手动导出提示词 / 粘贴回填）功能契约。
 * Run: node tests/budget-mode-test.mjs [path/to/server.js]
 * 确定性：从 server.js 抽出 manual* 函数，在 vm 沙箱里用真实 llm-text/reseg 解析 + 桩文件 ops 运行。
 * 不调用任何 API、不需要 GPU/网络/真实项目。 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'editor/server.js');
const src = fs.readFileSync(SRC, 'utf8');
const start = src.indexOf('function manualTranslateState(id)');
const end = src.indexOf('/** 把流水线步骤包一层', start);
if (start < 0 || end < 0) { console.log('FAIL  找不到 manual* 函数区域'); process.exit(1); }
const region = src.slice(start, end);
const editorDir = path.dirname(SRC);
const llmText = require(path.join(editorDir, 'llm-text.js'));
const resegMod = require(path.join(editorDir, 'reseg.js'));
const BS = String.fromCharCode(92);
const norm = (p) => String(p).split(BS).join('/');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok  ' + m); } else { fail++; console.log('FAIL  ' + m); } };

function harness({ segs, cached, asrWords, extreme }) {
  const store = {};
  const cap = { saved: null, finished: null, draft: null, logs: [] };
  if (asrWords) store['proj/x/asr.json'] = JSON.stringify({ segments: asrWords });
  const ffs = {
    readFileSync: (p) => { const k = norm(p); if (!(k in store)) { const e = new Error('ENOENT ' + k); e.code = 'ENOENT'; throw e; } return store[k]; },
    writeFileSync: (p, d) => { store[norm(p)] = d; },
    renameSync: (a, b) => { const ka = norm(a), kb = norm(b); store[kb] = store[ka]; delete store[ka]; },
    existsSync: (p) => norm(p) in store,
  };
  const source = { segs: segs || [], sourceKey: 'KEY', file: null, revision: null };
  const sandbox = {
    fs: ffs, path, console,
    projDir: (id) => 'proj/' + id,
    readMeta: () => ({ draft: { extremeReseg: !!extreme } }),
    translateCfgFor: () => ({ model: 'test-model', contextRows: 0, resegPrompt: null, batchSize: 100 }),
    subtitleSource: () => source,
    readTranslations: () => cached || null,
    saveTranslations: (id, model, lines, key) => { cap.saved = { model, lines: lines.slice(), key }; },
    finishTranslate: (id, s, lines, src2) => { cap.finished = { lines: lines.slice() }; },
    setDraft: (id, o) => { cap.draft = o; },
    pushDraftLog: (id, m) => cap.logs.push(m),
    draftJobs: new Set(),
    assertProjectWritable: () => {},
    systemPromptWithGlossary: (cfg, strict, multi) => 'SYS' + (multi ? '-multi' : ''),
    parseTranslationReply: llmText.parseTranslationReply,
    transBatchSize: () => 100,
    llmText, resegMod,
    STAGE: { translate: '翻译中' },
  };
  vm.createContext(sandbox);
  vm.runInContext(region + '\nthis.__api={manualExport,manualImport};', sandbox);
  return { api: sandbox.__api, cap, store, source };
}

console.log('\n== 1. 翻译导出：复用真实提示词构造，不调用 API ==');
{
  const segs = [{ text: 'Hello guys', zh: '' }, { text: 'Welcome back.', zh: '' }, { text: 'Let us go.', zh: '' }];
  const { api } = harness({ segs, cached: null });
  const ex = api.manualExport('x', 'translate');
  ok(ex.done === false && ex.stage === 'translate', '导出翻译批');
  ok(ex.count === 3 && ex.fromLine === 1 && ex.toLine === 3, '行范围 1–3');
  ok(ex.system === 'SYS-multi', '系统提示词来自 systemPromptWithGlossary');
  ok(ex.user.includes('Hello guys') && ex.user.includes('"id"'), '★ 用户消息为绑定序号原文的 JSON');
  ok(ex.sourceKey === 'KEY', '带 sourceKey');
}

console.log('\n== 2. 翻译回填：合法 JSON 逐行对应 → 落盘并暂停续翻 ==');
{
  const segs = [{ text: 'Hello guys', zh: '' }, { text: 'Welcome back.', zh: '' }, { text: 'Let us go.', zh: '' }];
  const { api, cap } = harness({ segs, cached: null });
  const reply = JSON.stringify([
    { id: 1, source: 'Hello guys', translation: '大家好' },
    { id: 2, source: 'Welcome back.', translation: '欢迎回来' },
    { id: 3, source: 'Let us go.', translation: '我们走' },
  ]);
  const r = api.manualImport('x', 'translate', reply);
  ok(r.ok && r.done === true && r.remainingLines === 0, '★ 全部回填 → done');
  ok(cap.saved && cap.saved.lines[0] === '大家好' && cap.saved.key === 'KEY', '★ saveTranslations 用既有 sourceKey 落盘');
  ok(cap.finished && cap.finished.lines[2] === '我们走', '★ 完成时调 finishTranslate 收尾');
}

console.log('\n== 3. 翻译回填：原文不匹配 → 拒绝（不静默） ==');
{
  const segs = [{ text: 'Hello guys', zh: '' }, { text: 'Welcome back.', zh: '' }];
  const { api, cap } = harness({ segs, cached: null });
  const bad = JSON.stringify([{ id: 1, source: 'WRONG', translation: 'x' }, { id: 2, source: 'Welcome back.', translation: 'y' }]);
  let threw = null; try { api.manualImport('x', 'translate', bad); } catch (e) { threw = e.message; }
  ok(threw && threw.includes('逐行对应校验'), '★ 原文不匹配抛错: ' + threw);
  ok(!cap.saved, '未落盘');
}

console.log('\n== 4. 翻译部分已有译文：只导出待译行 ==');
{
  const segs = [{ text: 'A', zh: '甲' }, { text: 'B', zh: '' }, { text: 'C', zh: '' }];
  const { api } = harness({ segs, cached: null });
  const ex = api.manualExport('x', 'translate');
  ok(ex.remainingLines === 2 && ex.count === 2 && ex.fromLine === 2, '★ 跳过已译行，只导出 B/C');
}

// 分句夹具：带尾标点的词
const asrWords = [{ start: 0, end: 10, text: '', words: [
  { word: 'Click', start: 0, end: 0.5 }, { word: 'go', start: 0.6, end: 1 }, { word: 'live', start: 1.1, end: 1.5 },
  { word: 'YouTube.', start: 1.6, end: 2 }, { word: 'I', start: 2.5, end: 2.7 }, { word: 'thought', start: 2.8, end: 3.2 },
  { word: 'we', start: 3.3, end: 3.5 }, { word: 'won,', start: 3.6, end: 4 }, { word: 'but', start: 4.5, end: 4.7 },
  { word: 'no.', start: 4.8, end: 5 }, { word: 'Anyway', start: 6, end: 6.4 }, { word: 'lets', start: 6.5, end: 6.8 },
  { word: 'go!', start: 6.9, end: 7.2 },
] }];

console.log('\n== 5. 分句导出：原词编号列表 + 极端提示词 ==');
{
  const { api } = harness({ asrWords, extreme: true });
  const ex = api.manualExport('x', 'reseg');
  ok(ex.done === false && ex.stage === 'reseg', '导出分句批');
  ok(ex.user.includes('0 Click') && ex.user.includes('3 YouTube'), '★ 用户消息为「全局序号 原词(去标点)」列表');
  ok(ex.system.includes('Semicolons'), '★ 极端模式提示词后缀');
  ok(typeof ex.sig === 'string' && ex.sig.includes('extreme'), '带 extreme 指纹');
}

console.log('\n== 6. 分句回填：合法复述 → 写断点；乱序 → 拒绝 ==');
{
  const { api, store } = harness({ asrWords, extreme: true });
  const ex = api.manualExport('x', 'reseg');
  // 合法复述：按原词顺序，词尾添加标点（模型该做的事）
  const reply = 'Click go live YouTube. I thought we won, but no. Anyway lets go!';
  const r = api.manualImport('x', 'reseg', reply);
  ok(r.ok && r.filled > 0, '★ 回填成功，标点标记数 ' + r.filled);
  const ck = JSON.parse(store['proj/x/reseg.json']);
  ok(ck.batches && ck.batches['0'] && ck.batches['0'].length > 0, '★ reseg.json 断点已写');
  ok(ck.sig === ex.sig, '指纹一致');
  // 乱序复述应被拒
  const { api: api2 } = harness({ asrWords, extreme: true });
  let threw = null; try { api2.manualImport('x', 'reseg', 'totally wrong words here'); } catch (e) { threw = e.message; }
  ok(threw && threw.includes('未解析到本批可用的标点'), '★ 乱序/无关内容抛错');
}

console.log('\n== 7. 全部完成后再导出 → done ==');
{
  const segs = [{ text: 'A', zh: '甲' }];
  const { api } = harness({ segs, cached: null });
  const ex = api.manualExport('x', 'translate');
  ok(ex.done === true && ex.remainingLines === 0, '★ 无待译行 → done');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);