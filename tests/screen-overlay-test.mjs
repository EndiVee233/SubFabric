/* Verify screen-overlay pure logic, postprocess baking, and safe re-import stripping.
 * Run: node tests/screen-overlay-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  OVERLAY_META_KEY,
  OVERLAY_EVENT_PREFIX,
  createOverlayItem,
  normalizeOverlayItem,
  serializeOverlaysMeta,
  parseOverlaysFromAss,
  compileOverlaysToAssLines,
  injectOverlaysIntoAss,
  stripOverlayEvents,
  translateMcChatLine,
  wrapTextByUnits,
  hexToAssColor,
  opacityToAssAlpha,
  fmtAssTime,
} from '../editor/js/screen-overlay.js';
import { prepareAssPresentation, stripEffectTagsSafe } from '../editor/js/postprocess.js';

const BASE_ASS = `[Script Info]
Title: Test
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Microsoft YaHei,48,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,30,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello world
`;

// 1. Color / alpha / time helpers
assert.equal(hexToAssColor('#ff0088'), '&H8800FF&');
assert.equal(opacityToAssAlpha(1), '&H00&');
assert.equal(opacityToAssAlpha(0), '&HFF&');
assert.equal(fmtAssTime(3661.25), '1:01:01.25');

// 2. Roundtrip serialization
const sign = createOverlayItem('sign', 2);
sign.text = '禁止进入\n违者必究';
sign.quad = [[0.2, 0.3], [0.5, 0.25], [0.52, 0.55], [0.22, 0.58]];
sign.fadeMs = 80;

const book = createOverlayItem('book', 5);
book.pageHeader = '第 1 页，共 2 页';
book.text = '致读到这封信的人：\n我叫 Parrot。';

const chat = createOverlayItem('chat', 10);
chat.end = 25;
chat.coverFullBox = true;
chat.messages = [
  { id: 'm1', time: 10, duration: 10, text: 'Steve 加入了游戏', color: '#ffff55' },
  { id: 'm2', time: 12, duration: 10, text: 'Alex 被 Steve 杀死了', color: '#ffffff' },
];

const meta = serializeOverlaysMeta([sign, book, chat]);
const withMeta = BASE_ASS.replace('PlayResY: 1080', `PlayResY: 1080\n; ${OVERLAY_META_KEY}: ${meta}`);
const parsed = parseOverlaysFromAss(withMeta);
assert.equal(parsed.length, 3);
assert.equal(parsed[0].kind, 'sign');
assert.deepEqual(parsed[0].quad, sign.quad);
assert.equal(parsed[1].pageHeader, '第 1 页，共 2 页');
assert.equal(parsed[2].messages.length, 2);
assert.equal(parsed[2].coverFullBox, true);

// 3. Compilation checks
const lines = compileOverlaysToAssLines(parsed, 1920, 1080, 'Default', 'Microsoft YaHei');
assert.ok(lines.some(l => l.startsWith('Dialogue: 2,') && l.includes(OVERLAY_EVENT_PREFIX + sign.id) && l.includes('\\p1')));
assert.ok(lines.some(l => l.startsWith('Dialogue: 3,') && l.includes('\\frz') && l.includes('禁止进入\\N违者必究')));
assert.ok(lines.some(l => l.startsWith('Dialogue: 3,') && l.includes('\\an9') && l.includes('第 1 页，共 2 页')));
assert.ok(lines.some(l => l.startsWith('Dialogue: 3,') && l.includes('Alex 被 Steve 杀死了')));
assert.ok(lines.some(l => l.startsWith('Dialogue: 3,') && l.includes('0:00:12.00,0:00:20.00')), 'chat slice should overlap 12s-20s');

// 4. Escaping user braces & backslashes
const evil = normalizeOverlayItem({ kind: 'sign', start: 0, end: 2, text: 'a{b}c\\d' });
const evilLines = compileOverlaysToAssLines([evil], 1920, 1080, 'Default', 'Microsoft YaHei');
assert.ok(evilLines[1].includes('a｛b｝c＼d'));

// 5. prepareAssPresentation injects overlays even when postProcessConfig.enabled = false
const baked = prepareAssPresentation(withMeta, { enabled: false }, null, null);
assert.ok(baked.includes(OVERLAY_EVENT_PREFIX + sign.id));
assert.ok(baked.includes(OVERLAY_EVENT_PREFIX + book.id));
assert.ok(baked.includes(OVERLAY_EVENT_PREFIX + chat.id));
// Idempotent when run twice
const bakedTwice = injectOverlaysIntoAss(baked);
assert.equal(bakedTwice, baked);

// 6. stripEffectTagsSafe strips baked sf-overlay: events while preserving SubFabricOverlays meta
const reimported = stripEffectTagsSafe(baked);
assert.equal(reimported.cleaned, true);
assert.ok(!reimported.text.includes(OVERLAY_EVENT_PREFIX));
assert.ok(reimported.text.includes(OVERLAY_META_KEY));
assert.equal((reimported.text.match(/^Dialogue:/gm) || []).length, 1);
assert.equal(stripOverlayEvents(BASE_ASS), BASE_ASS);

// 7. Minecraft chat/death templates (expanded)
assert.deepEqual(translateMcChatLine('Venrus left the game'), { text: 'Venrus 退出了游戏', color: '#ffff55', matched: true });
assert.deepEqual(translateMcChatLine('shatator_820 was slain by lunesyx_73'), { text: 'shatator_820 被 lunesyx_73 杀死了', color: '#ffffff', matched: true });
assert.deepEqual(translateMcChatLine('GlitchNasenyx tried to swim in lava to escape kerarus_'), { text: 'GlitchNasenyx 在逃离 kerarus_ 时试图在熔岩里游泳', color: '#ffffff', matched: true });
assert.deepEqual(translateMcChatLine('silidon tried to swim in lava'), { text: 'silidon 试图在熔岩里游泳', color: '#ffffff', matched: true });
assert.equal(translateMcChatLine('Alex has made the advancement [Stone Age]').matched, true);
assert.equal(translateMcChatLine('Steve was smashed by Parrot with [Mace]').matched, true);
assert.equal(translateMcChatLine('hello world').matched, false);

// 7b. No 300-message cap + rawEn preservation + word-aware auto wrap
const bigChat = createOverlayItem('chat', 0);
bigChat.end = 1000;
bigChat.messages = Array.from({ length: 350 }, (_, i) => ({
  id: 'm' + i, time: i * 2, duration: 10, text: `玩家${i} 被对手用长武器击杀`, rawEn: `P${i} was slain`, color: '#ffffff',
}));
const normBig = normalizeOverlayItem(bigChat);
assert.equal(normBig.messages.length, 350, 'should not truncate chat messages at 300');
assert.equal(normBig.messages[0].rawEn, 'P0 was slain');
assert.equal(normBig.coverFullBox, false, 'default tight cover avoids big empty dark box');
assert.equal(normBig.bgOpacity, 1, 'default opaque cover avoids ghosting');
const wrapped = wrapTextByUnits('Parrot captured in Nether dimension', 12);
assert.ok(wrapped.length >= 2 && wrapped.every(r => !r.startsWith('rrot')), 'should not chop English words mid-word');

// 8. Guard: every module imported by main.js / studio.js must be whitelisted in server.js STATIC_RESOURCES
const root = path.resolve(import.meta.dirname, '..');
const srvText = fs.readFileSync(path.join(root, 'editor/server.js'), 'utf8');
const staticMatch = srvText.match(/const STATIC_RESOURCES = new Set\(\[([\s\S]*?)\]\);/);
assert.ok(staticMatch, 'STATIC_RESOURCES set must exist in editor/server.js');
const staticBlock = staticMatch[1];
const seenMods = new Set();
function checkStaticDeps(file) {
  if (seenMods.has(file)) return;
  seenMods.add(file);
  assert.ok(fs.existsSync(file), `missing imported module: ${file}`);
  const rel = '/' + path.relative(root, file).replace(/\\/g, '/');
  const stem = path.basename(file, '.js');
  if (rel.startsWith('/editor/')) {
    assert.ok(
      staticBlock.includes(`'${stem}'`) || staticBlock.includes(`'${rel}'`),
      `${rel} must be whitelisted in server.js STATIC_RESOURCES`,
    );
  }
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
    checkStaticDeps(path.resolve(path.dirname(file), m[1]));
  }
}
checkStaticDeps(path.join(root, 'editor/js/main.js'));
checkStaticDeps(path.join(root, 'editor/js/studio.js'));
assert.ok(staticBlock.includes("'screen-overlay'"));
assert.ok(staticBlock.includes("'screen-overlay-ui'"));

console.log('screen-overlay-test: ok');
