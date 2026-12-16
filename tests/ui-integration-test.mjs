import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isolatedServer } from './helpers/isolated-server.mjs';
const root = path.resolve(import.meta.dirname, '..');
const themesContext = { window: {} }; vm.createContext(themesContext);
vm.runInContext(fs.readFileSync(path.join(root, 'editor/js/studio-themes.js'), 'utf8'), themesContext);
const themes = themesContext.window.SF_THEMES;
const stateSource = fs.readFileSync(path.join(root, 'editor/js/studio-state.js'), 'utf8');
const { ARCHIVE, reorderFolders, normalizeStudio, projectPhase, matchesProject, imageData, materialGreeting } = await import('data:text/javascript;base64,' + Buffer.from(stateSource).toString('base64'));
assert.equal(normalizeStudio(null, themes).themePack, 'windows-uwp');
assert.equal(materialGreeting(23), '该睡啦');
assert.equal(materialGreeting(2), '晚安 好梦');
assert.equal(materialGreeting(4), '凌晨好，你起得真早');
assert.equal(materialGreeting(7), '早上好');
assert.equal(materialGreeting(15), '下午好，继续加油');
assert.equal(materialGreeting(18), '傍晚好，收个尾吧');
assert.equal(materialGreeting(21), '晚上好，慢慢来');
assert.equal(materialGreeting(22), '夜深了，早点休息');
assert.ok(themes.get('windows-uwp').design === 'uwp', 'Windows 10 theme is built in');
assert.equal(themes.valid({ schema: 'subfabric-theme-v1', id: 'windows-uwp-copy', name: 'Windows UWP Copy', version: '1.0.0', description: 'test', design: 'uwp', seed: '#0078d4' }), true);
assert.equal(normalizeStudio({ themePack: 'bad', accent: 'url(evil)', mode: 'bad', image: '<svg>', motion: 'bad', custom: [{}] }, themes).accent, '#0078D7');
const perPack = normalizeStudio({ themePack: 'material-you', accent: '#669c3b', accentByPack: { 'windows-uwp': '#0078d7' } }, themes);
assert.equal(perPack.accent, '#669c3b');
assert.equal(perPack.accentByPack['windows-uwp'], '#0078d7', '不同主题包各自保存强调色');
const backUwp = normalizeStudio({ themePack: 'windows-uwp', accent: '#0078d7', accentByPack: perPack.accentByPack }, themes);
assert.equal(backUwp.accentByPack['material-you'], '#669c3b', '切回主题包仍保留自己的颜色');
assert.equal(imageData('data:image/svg+xml;base64,AAAA'), false);
assert.deepEqual(normalizeStudio({},themes).auroraColors,[],'old preferences inherit theme colors');
assert.equal(normalizeStudio({},themes).auroraMotion,'dynamic');
assert.equal(normalizeStudio({},themes).glassDim,80);
assert.equal(normalizeStudio({},themes).glassBlur,18);
assert.equal(normalizeStudio({},themes).glassOpacity,100);
for (const invalid of [NaN,Infinity,null,'18',{}]) {
  assert.equal(normalizeStudio({glassDim:invalid,glassBlur:invalid},themes).glassDim,80);
  assert.equal(normalizeStudio({glassDim:invalid,glassBlur:invalid},themes).glassBlur,18);
  assert.equal(normalizeStudio({glassOpacity:invalid},themes).glassOpacity,100);
}
assert.equal(normalizeStudio({glassDim:0,glassBlur:99},themes).glassDim,72);
assert.equal(normalizeStudio({glassDim:0,glassBlur:99},themes).glassBlur,32);
assert.equal(normalizeStudio({glassOpacity:0},themes).glassOpacity,20);
assert.equal(normalizeStudio({glassOpacity:101},themes).glassOpacity,100);
assert.equal(normalizeStudio({},themes).rimEnabled,true);
assert.equal(normalizeStudio({},themes).rimSatLow,0.85);
assert.equal(normalizeStudio({},themes).rimBriGain,0.58);
assert.equal(normalizeStudio({},themes).rimSpecBase,0.60);
assert.equal(normalizeStudio({},themes).rimPower,1.5);
const rimPrefs = normalizeStudio({ rimSatLow: 0, rimBriGain: 99, rimSpecBase: 0, rimPower: 99 }, themes);
assert.equal(rimPrefs.rimSatLow,0.70); assert.equal(rimPrefs.rimBriGain,0.80);
assert.equal(rimPrefs.rimSpecBase,0.45); assert.equal(rimPrefs.rimPower,2.20);
assert.equal(normalizeStudio({rimEnabled:false},themes).rimEnabled,false);
const colors=['#123456','#abcdef','#789abc'];
const normalized=normalizeStudio({auroraColors:colors,auroraMotion:'static'},themes);
assert.deepEqual(normalized.auroraColors,colors); colors[0]='#000000'; assert.equal(normalized.auroraColors[0],'#123456','colors copied');
for(const invalid of [['url(evil)','#123456','#123456'],['#123456'],[1,2,3],null,'#123456'])assert.deepEqual(normalizeStudio({auroraColors:invalid},themes).auroraColors,[]);
assert.equal(normalizeStudio({auroraMotion:'bad'},themes).auroraMotion,'dynamic');
const prefs = normalizeStudio({ folders: [{ id: 'f-one', name: 'Folder' }, { id: 'f-one', name: 'duplicate' }, { id: '../x', name: 'bad' }], assignments: { 'p-one': 'f-one', 'p-bad': 'f-no' } }, themes);
const savedArchive = normalizeStudio({ ...prefs, archived: ['p-one', 'p-one', '../bad'] }, themes);
assert.deepEqual(savedArchive.archived, ['p-one']);
const archivedProject = { id: 'p-one', name: 'Film' };
for (const folder of ['', 'f-one', ARCHIVE]) {
  for (const archived of [true, false]) {
    assert.equal(matchesProject(archivedProject, { folder, archived }, savedArchive.assignments), archived === (folder === ARCHIVE));
  }
}
assert.equal(matchesProject(archivedProject, { folder: ARCHIVE, archived: true, search: 'missing' }), false);
const withoutFolder = normalizeStudio({ ...savedArchive, folders: [] }, themes);
assert.deepEqual(withoutFolder.assignments, {});
assert.deepEqual(withoutFolder.archived, ['p-one']);
const rows = ['a','b','c'].map(id => ({ id, name: id }));
assert.deepEqual(reorderFolders(rows, 'a', 'c', true), [rows[1], rows[2], rows[0]]);
assert.deepEqual(reorderFolders(rows, 'c', 'a', false), [rows[2], rows[0], rows[1]]);
assert.equal(reorderFolders(rows, 'a', ARCHIVE, true), rows);
assert.equal(reorderFolders(rows, ARCHIVE, 'a', false), rows);
assert.equal(prefs.folders.length, 1); assert.deepEqual(prefs.assignments, { 'p-one': 'f-one' });
const active = { id: 'p-one', name: 'Movie', draft: { status: 'running', progress: 30 } };
const ready = { id: 'p-ready', name: 'Ready', format: 'ass', videoExists: true };
const error = { id: 'p-error', name: 'Error', format: 'ass', draft: { status: 'paused' } };
assert.equal(projectPhase(active), 'active'); assert.equal(projectPhase(ready), 'ready'); assert.equal(projectPhase(error), 'attention');
assert.ok(matchesProject(active, { route: '#/tasks', filter: 'active', folder: 'f-one', search: 'MOV' }, prefs.assignments));
assert.equal(matchesProject(ready, { route: '#/tasks' }), false);
assert.equal(matchesProject(error, { filter: 'ready' }), false);
/* 在线源纯音频初稿本地就没有视频文件，做完必须进「可编辑」，不能永远留在「需处理」 */
const online = { id: 'p-online', name: 'Online', format: 'ass', videoExists: false, hasAudio: true,
  playbackSource: { url: 'https://example.com/watch?v=x' }, draft: { status: 'done', progress: 100 } };
assert.equal(projectPhase(online), 'ready');
assert.ok(matchesProject(online, { filter: 'ready' }));
assert.equal(matchesProject(online, { filter: 'attention' }), false);
assert.equal(projectPhase({ ...online, playbackSource: null }), 'ready', '只有本地音频也算媒体齐全');
assert.equal(projectPhase({ ...online, hasAudio: false }), 'ready', '只绑在线播放源也算媒体齐全');
assert.equal(projectPhase({ ...online, hasAudio: false, playbackSource: null }), 'attention', '真的没有任何媒体才进需处理');
assert.equal(projectPhase({ ...online, draft: { status: 'error' } }), 'attention', '在线稿件失败仍要进需处理');
assert.ok(matchesProject({ id: 'p-window', name: 'Creating', prepare: {} }, { route: '#/tasks' }), 'new prepare window remains in task center');
const fresh = fs.readFileSync(path.join(root, 'editor/studio.html'), 'utf8');
const studioCss = fs.readFileSync(path.join(root, 'editor/css/studio.css'), 'utf8');
const studioJs = fs.readFileSync(path.join(root, 'editor/js/studio.js'), 'utf8');
assert.doesNotMatch(fresh, /data-route="resources"|id="sf-resource-links"|data-resource=/, 'Studio exposes one global settings entry without duplicate resource shortcuts');
assert.doesNotMatch(fresh, /🧠|🎯|📥/, 'Studio action buttons use the shared SVG icon registry instead of emoji glyphs');
const generatorSource = fs.readFileSync(path.join(root, 'tools/generate-studio.mjs'), 'utf8');
assert.doesNotMatch(generatorSource, /data-route="resources"/, 'Studio generator keeps the resource route out of the sidebar');
// Studio now owns the production markup; the former legacy entry is intentionally absent.
assert.equal(fs.existsSync(path.join(root, 'editor/index.html')), false);
assert.equal(fs.existsSync(path.join(root, 'editor/css/style.css')), false);
assert.equal(fs.existsSync(path.join(root, 'editor/css/ui.css')), false);
assert.ok(fresh.includes('id="sf-settings-tab-theme"'));
assert.match(fresh, /毛玻璃压暗/);
assert.match(fresh, /毛玻璃模糊度/);
assert.match(studioCss, /data-theme=light[\s\S]*sf-glass-light-surface[\s\S]*backdrop-filter:blur\(var\(--sf-glass-blur\)\)/, 'light mode uses the shared glass settings');
assert.match(studioCss, /data-theme=dark[\s\S]*sf-glass-surface[\s\S]*backdrop-filter:blur\(var\(--sf-glass-blur\)\)/, 'dark mode keeps the shared glass settings');
assert.match(studioCss, /\[data-design=material\] #sf-folders \{ scrollbar-width:none; \}/, 'Material You hides the folder list scrollbar');
assert.match(studioCss, /\[data-design=material\] #sf-folders::-webkit-scrollbar \{ width:0; height:0; display:none; \}/, 'Material You hides the WebKit folder scrollbar');
assert.match(studioCss, /#cue-list \{ scrollbar-color: color-mix\(in srgb, var\(--muted\) 70%, transparent\) transparent; \}/, 'subtitle list uses a brighter Firefox scrollbar');
assert.match(studioCss, /#cue-list::-webkit-scrollbar-thumb \{[\s\S]*?background: color-mix\(in srgb, var\(--muted\) 70%, transparent\)/, 'subtitle list uses a brighter WebKit scrollbar');
assert.match(studioCss, /#cue-list::-webkit-scrollbar-thumb:hover \{ background: var\(--accent\)/, 'subtitle scrollbar brightens to the accent on hover');
assert.match(studioCss, /#tab-settings \.settings-list \.setting-row \{[^}]*min-width:0;[^}]*gap:8px;/, 'editor settings rows tighten their gaps when the panel narrows');
assert.match(studioCss, /#tab-settings \.settings-list \.setting-row \.setting-name \{[^}]*flex:0 1 92px;[^}]*min-width:56px;/, 'editor settings labels yield room when the panel narrows');
assert.match(studioCss, /#tab-settings \.settings-list \.setting-row \.range \{[^}]*flex:1 1 0;[^}]*min-width:44px;/, 'editor settings sliders shrink with the draggable panel width');
assert.match(studioCss, /#tab-settings \.settings-list \.setting-row \.setting-val \{[^}]*min-width:52px;[^}]*white-space:nowrap;/, 'editor settings values keep a readable column without overflowing');
assert.match(studioCss, /#tab-settings #ass-style-order-val \{[^}]*flex:0 0 100%/, 'the language order hint gets its own full-width line');
assert.match(fresh, /class="setting-row ass-order-row"/, 'the language order row opts into the wrapped layout');
assert.match(fresh, /sf-mu-clock-hour[\s\S]*?sf-mu-clock-minute/, 'minute hand paints above the hour hand');
assert.match(studioCss, /\.sf-mu-clock-hour \{[^}]*stroke-width:7;[\s\S]*?\.sf-mu-clock-minute \{[^}]*stroke-width:7;/, 'hour and minute hands share the same stroke width');
assert.match(studioCss, /#note-bar #note-input,[\s\S]*?#note-bar #btn-note-send \{ height:34px; min-height:34px; box-sizing:border-box; \}/, 'note input, dwell select and send button share one height');
assert.match(studioCss, /\[data-design=material\] #note-bar #note-input \{ border-radius:12px; \}/, 'Material You note input uses the design-language radius');
assert.match(studioCss, /\.sf-theme-color-panel \{[^}]*background:var\(--surface-2\)/, 'custom color and swatches share one masked panel');
assert.match(studioCss, /\[data-design=material\] \.sf-theme-color-panel \{ border-radius:24px; \}/, 'the theme color mask follows the Material You radius');
assert.match(studioJs, /--sf-glass-light-surface/);
assert.match(studioJs, /--sf-glass-light-raised/);
const ids = text => [...text.replace(/<!--[\s\S]*?-->/g, '').matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
// Regeneration must preserve the redesigned settings, without writing any output or assets.
const generated = new Map();
const generatorContext = {
  fs: { readFileSync: fs.readFileSync, writeFileSync: (file, contents) => generated.set(file, contents), copyFileSync() {} },
  path, fileURLToPath: () => path.join(root, 'tools/generate-studio.mjs'), console: { log() {} }
};
vm.createContext(generatorContext);
const generator = fs.readFileSync(path.join(root, 'tools/generate-studio.mjs'), 'utf8')
  .replace(/^import .*;\r?\n/gm, '').replaceAll('import.meta.url', "'generator'");
vm.runInContext(generator, generatorContext);
const regenerated = generated.get(path.join(root, 'editor/studio.html'));
for (const id of new Set(ids(fresh))) assert.ok(ids(regenerated).includes(id), 'regenerator missing control ' + id);
assert.deepEqual(ids(regenerated).filter((id, i, all) => all.indexOf(id) !== i), [], 'regenerated IDs remain unique');
assert.ok(regenerated.includes('id="sf-settings-tab-translate"'));
assert.ok(!regenerated.includes('id="sf-settings-tab-general"'));
assert.ok(regenerated.includes('id="sf-asr-families"'));
assert.ok(regenerated.includes('id="st-scheme-name"'));
for (const [id, icon] of [...fresh.matchAll(/id="sf-settings-tab-([^\"]+)"[^>]*data-ico="([^\"]+)"/g)].map(m => [m[1], m[2]])) {
  const { ico } = await import('../editor/js/icons.js');
  assert.ok(ico(icon), 'registered settings icon ' + id);
}
assert.equal(/SF_DEMO|data\.js|prototypes\/|localStorage/.test(fresh), false);
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'docs/ui-integration-baseline.json')));
const crypto = await import('node:crypto');
assert.equal(fs.existsSync(path.join(root, 'editor/index.html')), false, 'legacy entry removed');
assert.match(fs.readFileSync(path.join(root, 'editor/js/main.js'), 'utf8'), /allocateWordTimes/, 'legacy editor keeps the shared letter-weighted word allocator');
/* 编辑器三大板块入场：视频 → 右侧列表 → 时间轴，逐个淡入上浮，跟随主题时长与“减少动效”。 */
assert.match(studioCss, /@keyframes sf-editor-panel-in\s*\{[\s\S]*?translate:0 14px/, 'editor panels use the fade/float entrance');
assert.match(studioCss, /#app\.is-editor-panels-entering :is\(#stage-wrap, #editor-panel, #timeline-panel\)/, 'editor panels entrance covers the three work areas');
assert.match(studioCss, /#app\.is-editor-panels-entering #stage-wrap \{ --sf-panel-delay:0ms; \}/, 'video stage enters first');
assert.match(studioCss, /#app\.is-editor-panels-entering #editor-panel \{ --sf-panel-delay:90ms; \}/, 'right list enters second');
assert.match(studioCss, /#app\.is-editor-panels-entering #timeline-panel \{ --sf-panel-delay:180ms; \}/, 'timeline enters third');
assert.match(studioCss, /prefers-reduced-motion:reduce[\s\S]*?#app\.is-editor-panels-entering :is\(#stage-wrap, #editor-panel, #timeline-panel\) \{ animation:none; \}/,
  'editor panels entrance respects reduced motion');
assert.match(studioCss, /\[data-motion=off\][\s\S]*?#app\.is-editor-panels-entering/, 'editor panels entrance respects data-motion=off');
assert.match(studioJs, /function animateEditorPanels\(\)/, 'studio.js owns the editor panels entrance');
assert.match(studioJs, /if \(firstRoute \|\| !wasEditor \|\| h !== previous\) animateEditorPanels\(\)/, 'entrance replays on refresh / editor entry / project switch only');
assert.match(studioJs, /const firstRoute = !routeBooted/, 'refresh is treated as a first route so the entrance still plays');
assert.match(studioJs, /clearEditorPanelsEntrance\(\)/, 'leaving the editor clears the entrance state');
const server = await isolatedServer({ source: process.argv[2] ? path.resolve(process.argv[2]) : undefined });
try {
  async function entry(value) {
    const config = path.join(server.root, 'ui-config.json');
    if (value === null) { if (fs.existsSync(config)) fs.unlinkSync(config); } else fs.writeFileSync(config, value);
    const response = await server.call('/', { redirect: 'manual' });
    assert.equal(response.status, 302); assert.equal(response.headers.get('cache-control'), 'no-store'); return response.headers.get('location');
  }
  assert.equal(await entry(null), '/editor/studio.html');
  for (const value of ['{"ui":"new"}', '{}', 'bad-json', '{"ui":"../private"}', 'x'.repeat(17000)]) assert.equal(await entry(value), '/editor/studio.html');
  assert.equal(await entry('{"ui":"legacy"}'), '/editor/studio.html');
  assert.equal(await entry('\uFEFF{"ui":"legacy"}'), '/editor/studio.html');
  assert.equal((await server.call('/index.html', { redirect: 'manual' })).headers.get('location'), '/editor/studio.html');
  for (const name of ['subtitles-octopus.js', 'subtitles-octopus-worker.js', 'subtitles-octopus-worker.wasm', 'fonts/NotoSansCJKsc-Regular.otf']) { const f = path.join(server.root, 'editor/vendor', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'test resource'); }
  const seen = new Set(), queue = ['/editor/studio.html'];
  while (queue.length) {
    const url = queue.shift(); if (seen.has(url)) continue; seen.add(url);
    const r = await server.call(url); assert.equal(r.status, 200, url);
    const text = await r.text();
    const refs = url.endsWith('.html') ? [...text.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]) : [...text.matchAll(/(?:from\s*|import\s*\()?['"]((?:\.{1,2}\/|\/)[^'"\n]+\.js(?:\?[^'"\n]*)?)['"]/g)].map(m => m[1]);
    for (const ref of refs) if (!ref.startsWith('#') && !/^[a-z]+:/i.test(ref)) queue.push(new URL(ref, server.origin + url).pathname);
  }
  for (const ref of ['/editor/js/studio.js', '/editor/js/studio-state.js', '/editor/js/studio-themes.js', '/editor/js/studio-progress.js', '/editor/css/studio.css']) assert.ok(seen.has(ref), ref);
  assert.equal((await server.call('/ui-config.json')).status, 403);
  console.log(`Studio parity: ${new Set(ids(fresh)).size} controls, ${seen.size} resources, single-entry/config privacy and real-state filters passed`);
} finally { await server.close(); }
