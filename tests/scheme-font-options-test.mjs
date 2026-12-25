/* 字体方案开关（重叠字幕自动缩小字号、逐词高亮/已唱色跟随角色）与套用方案残留 \fs 清理回归测试。
 * Run: node tests/scheme-font-options-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AssDoc } from '../editor/js/ass.js';
import { stripInlineFontSizeOverrides, resetEventMarginV, orderOverlappingBilingualCues } from '../editor/js/karaoke.js';
import {
  DEFAULT_POSTPROCESS_CONFIG, cloneConfig, normalizeEffectScheme,
  applyPostProcess, prepareAssPresentation, stripEffectTagsSafe,
} from '../editor/js/postprocess.js';
import { makeStylePreset, parsePresetFile, serializePresetFile, presetSummary } from '../editor/js/style-preset.js';

const TARGETS = { zh: '中文字幕', en: 'Default' };
const HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Comic Sans MS,53,&H00C0C0C0,&H00FFFFFF,&H00121518,&H80000000,-1,0,0,0,100,100,0,0,1,3.2,1,2,48,48,92,1
Style: 中文字幕,PvZ2 Regular,65,&H00FFFFFF,&H00FFFFFF,&H00121518,&H80000000,-1,0,0,0,100,100,0,0,1,3.2,1,2,48,48,92,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

const makeAss = (lines) => [HEADER, ...lines, ''].join('\r\n');
const norm = (s) => String(s).replace(/\r\n/g, '\n');

// 1. 默认配置与方案序列化往返
{
  const def = cloneConfig(DEFAULT_POSTPROCESS_CONFIG);
  assert.equal(def.compactOverlap, false, '默认关闭重叠缩字以保持同方案字号一致');
  assert.equal(def.wordColorFollowRole, false, '默认关闭逐词高亮/已唱色跟随角色');

  const cfg = cloneConfig({ enabled: false, compactOverlap: true, wordColorFollowRole: true });
  assert.equal(cfg.compactOverlap, true);
  assert.equal(cfg.wordColorFollowRole, true);

  const snap = normalizeEffectScheme({ id: 'sch1', name: 'Test', config: cfg });
  assert.equal(snap.config.compactOverlap, true);
  assert.equal(snap.config.wordColorFollowRole, true);

  const preset = makeStylePreset({ name: '角色联动方案', fx: cfg });
  const round = parsePresetFile(serializePresetFile([preset]));
  assert.equal(round.ok, true);
  assert.equal(round.presets[0].fx.compactOverlap, true);
  assert.equal(round.presets[0].fx.wordColorFollowRole, true);
  const sum = presetSummary(round.presets[0]);
  assert.ok(sum.includes('角色高亮') && sum.includes('重叠缩字'), sum);
}

// 2. 重叠字幕缩小字号开关（compactOverlap）
{
  const triple = makeAss([
    'Dialogue: 0,0:00:01.00,0:00:04.00,Default,A,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k100}One {\\k200}line',
    'Dialogue: 0,0:00:01.00,0:00:04.00,中文字幕,A,0,0,0,,{\\c&H0C0CF3&}[A] 第一句',
    'Dialogue: 0,0:00:01.50,0:00:04.00,Default,B,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k100}Two {\\k150}line',
    'Dialogue: 0,0:00:01.50,0:00:04.00,中文字幕,B,0,0,0,,{\\c&HF65C8B&}[B] 第二句',
    'Dialogue: 0,0:00:02.00,0:00:04.00,Default,C,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k100}Three {\\k100}line',
    'Dialogue: 0,0:00:02.00,0:00:04.00,中文字幕,C,0,0,0,,{\\c&H8AD3FF&}[C] 第三句',
  ]);
  const off = prepareAssPresentation(triple, { enabled: false, compactOverlap: false }, TARGETS);
  assert.doesNotMatch(off, /sfSize1|\\fs\d+/, 'compactOverlap=false 时 3 句重叠也不缩小字号');

  const on = prepareAssPresentation(triple, { enabled: false, compactOverlap: true }, TARGETS);
  const evs = new AssDoc(on).events;
  assert.equal(evs.filter(e => e.style === '中文字幕' && e.text.includes('{sfSize1}{\\fs52}')).length, 3, '中文 65*0.8=52');
  assert.equal(evs.filter(e => e.style === 'Default' && e.text.includes('{sfSize1}{\\fs42}')).length, 3, '英文 53*0.8=42');
  assert.equal(norm(stripEffectTagsSafe(on).text), norm(orderOverlappingBilingualCues(triple)), '开启缩字后再导入无损还原');
}

// 3. 逐词高亮色 / 卡拉OK已唱色跟随角色（wordColorFollowRole），且不依赖特效总开关
{
  const mixed = makeAss([
    // 单词高亮（Spoke 红 0C0CF3）
    'Dialogue: 0,0:00:01.00,0:00:03.00,中文字幕,Spoke,0,0,0,,{\\c&H0C0CF3&}[Spoke] 你好',
    'Dialogue: 0,0:00:01.00,0:00:03.00,Default,Spoke,0,0,0,,{\\c&H00FF00&}Hello{\\c} world',
    // 卡拉OK带 \1c（Wemmbu 紫 F65C8B）
    'Dialogue: 0,0:00:04.00,0:00:06.00,中文字幕,Wemmbu,0,0,0,,{\\c&HF65C8B&}[Wemmbu] 再见',
    'Dialogue: 0,0:00:04.00,0:00:06.00,Default,Wemmbu,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k80}Bye {\\k120}now',
    // 卡拉OK不带 \1c（仅 \2c，Frosted 粉 FD9BE9）
    'Dialogue: 0,0:00:07.00,0:00:09.00,中文字幕,Frosted,0,0,0,,{\\c&HFD9BE9&}[Frosted] 来了',
    'Dialogue: 0,0:00:07.00,0:00:09.00,Default,Frosted,0,0,0,,{\\2c&HC0C0C0&\\kf100}Here {\\kf100}now',
    // 无角色色 → 回退原色
    'Dialogue: 0,0:00:10.00,0:00:12.00,中文字幕,,0,0,0,,旁白',
    'Dialogue: 0,0:00:10.00,0:00:12.00,Default,,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k100}Narration',
    // 角色色本身就是 #00ff00 → 与原高亮色相同，零多余标记
    'Dialogue: 0,0:00:13.00,0:00:15.00,中文字幕,JamatoP,0,0,0,,{\\c&H00FF00&}[JamatoP] 绿色角色',
    'Dialogue: 0,0:00:13.00,0:00:15.00,Default,JamatoP,0,0,0,,{\\c&H00FF00&}Green{\\c} role',
  ]);

  // 3a) 特效总开关关（enabled:false），仅开启 wordColorFollowRole
  const roleOnlyCfg = cloneConfig({ enabled: false, wordColorFollowRole: true });
  const out = prepareAssPresentation(mixed, roleOnlyCfg, TARGETS);
  const byName = (name) => new AssDoc(out).events.find(e => e.style === 'Default' && e.name === name);
  assert.ok(byName('Spoke').text.includes('{\\c&H0C0CF3&}Hello{\\c}'), '单词高亮跟随 Spoke 红色');
  assert.ok(byName('Wemmbu').text.includes('{\\1c&HF65C8B&\\2c&HC0C0C0&}'), '卡拉OK已唱色 \\1c 跟随 Wemmbu 紫色');
  assert.ok(byName('Frosted').text.includes('{sfRole1:add}{\\1c&HFD9BE9&}{\\2c&HC0C0C0&\\kf100}'), '缺 \\1c 的 k 行补入角色色 \\1c');
  const narrator = new AssDoc(out).events.find(e => e.style === 'Default' && e.text.includes('Narration'));
  assert.ok(narrator.text.includes('{\\1c&HFFFFFF&\\2c&HC0C0C0&}') && !narrator.text.includes('sfRole1'), '无角色回退原色');
  assert.ok(!byName('JamatoP').text.includes('sfRole1'), '角色色与原色一致时不插多余标记');
  assert.equal(prepareAssPresentation(out, roleOnlyCfg, TARGETS), out, '重复调用完全幂等');
  assert.equal(norm(stripEffectTagsSafe(out).text), norm(mixed), '再导入逐字节还原原色');

  // 3b) 与微光独立组合：逐词高亮色跟随角色，微光保持固定手动色 (#00ff88 -> 88FF00)
  const independentCfg = cloneConfig({
    enabled: true,
    wordColorFollowRole: true,
    glow: { enabled: true, target: 'active_word', followRole: false, en: { enabled: true, channel: 'shadow', color: '#00ff88', radius: 4, intensity: 100 } },
  });
  const indep = prepareAssPresentation(mixed, independentCfg, TARGETS);
  const indepSpoke = new AssDoc(indep).events.find(e => e.style === 'Default' && e.name === 'Spoke');
  assert.ok(indepSpoke.text.includes('\\c&H0C0CF3&') && indepSpoke.text.includes('\\4c&H88FF00&'), '逐词色跟角色、微光保持手动色');
  const indepWemmbuSlices = new AssDoc(indep).events.filter(e => e.style === 'Default' && e.name === 'Wemmbu');
  assert.ok(indepWemmbuSlices.length >= 2 && indepWemmbuSlices.every(e => e.text.includes('\\1c&HF65C8B&') && e.text.includes('\\4c&H88FF00&')),
    'renderKGroup 展开的每片都带角色 \\1c 与固定微光色');
  assert.equal(norm(stripEffectTagsSafe(indep).text), norm(mixed), '含微光展开与角色色后仍逐字节无损还原');

  // 3c) 同时段重叠对白（无 Name）：仍按配对中文行取各自角色色
  const simOverlap = makeAss([
    'Dialogue: 0,0:00:20.00,0:00:23.00,Default,,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k150}First {\\k150}cue',
    'Dialogue: 0,0:00:20.00,0:00:23.00,中文字幕,,0,0,0,,{\\c&H0C0CF3&}[A] 红角',
    'Dialogue: 0,0:00:20.00,0:00:23.00,Default,,0,0,0,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k150}Second {\\k150}cue',
    'Dialogue: 0,0:00:20.00,0:00:23.00,中文字幕,,0,0,0,,{\\c&H8AD3FF&}[B] 黄角',
  ]);
  const simOut = prepareAssPresentation(simOverlap, roleOnlyCfg, TARGETS);
  const simEn = new AssDoc(simOut).events.filter(e => e.style === 'Default');
  assert.ok(simEn[0].text.includes('\\1c&H0C0CF3&') && simEn[1].text.includes('\\1c&H8AD3FF&'),
    '同起止无 Name 重叠句各自拿到配对中文行角色色');
  assert.equal(norm(stripEffectTagsSafe(simOut).text), norm(orderOverlappingBilingualCues(simOverlap)));
}

// 4. stripInlineFontSizeOverrides：清掉外部导入 ASS 残留的 {\fs54}/{\fs49}/{sfSize1}，保留手工排版行 \pos
{
  const imported = makeAss([
    'Dialogue: 0,0:00:43.21,0:00:44.54,中文字幕,Assassinist,0,0,188,,{\\c&H8AD3FF&}{\\fs54}[Assassinist] 你看他那一下轨道炮',
    'Dialogue: 0,0:00:43.21,0:00:44.54,Default,Assassinist,0,0,120,,{\\1c&HFFFFFF&\\2c&HC0C0C0&\\fs49}{\\k16}You {\\k16}see',
    'Dialogue: 0,0:20:10.48,0:20:13.41,中文字幕,_Kavern,0,0,188,,{\\c&HFFE190&}{sfSize1}{\\fs46}{\\c&HFFE190&}{\\fs54}[_Kavern] 冷静',
    'Dialogue: 0,0:25:37.12,0:25:38.54,Default,VIVID_xm,0,0,452,,{sfSize1}{\\fs39}{\\fs42}{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k22}…or',
    // 手工定位排版行：必须原样保留 \fs45
    'Dialogue: 0,0:01:00.00,0:01:02.00,中文字幕,Note,0,0,0,,{\\an8\\pos(960,120)\\fs45}屏幕注释',
    // 带 \fscx120 和字面大括号：不能误伤
    'Dialogue: 0,0:01:05.00,0:01:07.00,Default,Keep,0,0,0,,{\\fscx120}Keep {\\fs} {literal}',
  ]);
  const doc = new AssDoc(imported);
  const changed = stripInlineFontSizeOverrides(doc, ['中文字幕', 'Default']);
  assert.equal(changed, 4);
  assert.equal(doc.events[0].text, '{\\c&H8AD3FF&}[Assassinist] 你看他那一下轨道炮');
  assert.equal(doc.events[1].text, '{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k16}You {\\k16}see');
  assert.equal(doc.events[2].text, '{\\c&HFFE190&}{\\c&HFFE190&}[_Kavern] 冷静');
  assert.equal(doc.events[3].text, '{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k22}…or');
  assert.equal(doc.events[4].text, '{\\an8\\pos(960,120)\\fs45}屏幕注释', '含 \\pos 的排版注释保留原 \\fs');
  assert.equal(doc.events[5].text, '{\\fscx120}Keep {\\fs} {literal}', '不误伤 \\fscx 与字面大括号');
}

// 5. 重叠组固定位置（placeOverlap）遵守「中文在下（en-top）」与「中文在上（zh-top）」，且 resetEventMarginV 清掉外部行级 MarginV
{
  const duet = makeAss([
    'Dialogue: 0,0:00:33.76,0:00:35.41,中文字幕,Assassinist,0,0,188,,{\\c&H8AD3FF&}[Assassinist] 第一句',
    'Dialogue: 0,0:00:35.21,0:00:37.80,中文字幕,Frosted,0,0,354,,{\\c&HFD9BE9&}[Frosted] 第二句',
    'Dialogue: 0,0:00:33.76,0:00:35.41,Default,Assassinist,0,0,120,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k80}First {\\k85}line',
    'Dialogue: 0,0:00:35.21,0:00:37.80,Default,Frosted,0,0,286,,{\\1c&HFFFFFF&\\2c&HC0C0C0&}{\\k100}Second {\\k159}line',
    'Dialogue: 0,0:01:00.00,0:01:02.00,中文字幕,Note,0,0,400,,{\\an8\\pos(960,120)}顶部注释',
  ]);
  // 5a) resetEventMarginV 清掉普通行级 MarginV，保留含 \pos/\an 的手工排版行
  const mvDoc = new AssDoc(duet);
  const mvChanged = resetEventMarginV(mvDoc, ['中文字幕', 'Default']);
  assert.equal(mvChanged, 4);
  assert.ok(mvDoc.events.slice(0, 4).every(ev => ev._rawParts[7] === '0'), '普通行级 MarginV 已归零');
  assert.equal(mvDoc.events[4]._rawParts[7], '400', '手工排版行保留原 MarginV');

  // 5b) 开启微光时，placeOverlap 对 en-top 必须把英文摆在中文上方（y 更小），对 zh-top 摆在中文下方（y 更大）
  const glowCfg = cloneConfig({ enabled: true, glow: { enabled: true, target: 'active_word', followRole: true } });
  const posY = (assText, style, name) => {
    const ev = new AssDoc(assText).events.find(e => e.style === style && e.name === name);
    const m = /\\pos\(\d+,(-?\d+)\)/.exec(ev.text);
    return m ? Number(m[1]) : null;
  };
  const cleanDuet = mvDoc.serialize();
  const enTopOut = prepareAssPresentation(cleanDuet, glowCfg, TARGETS, 'en-top');
  assert.ok(posY(enTopOut, 'Default', 'Frosted') < posY(enTopOut, '中文字幕', 'Frosted'),
    'en-top(中文在下): Frosted 英文 Y 必须小于中文 Y（英文在上）');
  assert.ok(posY(enTopOut, 'Default', 'Assassinist') < posY(enTopOut, '中文字幕', 'Assassinist'),
    'en-top(中文在下): Assassinist 英文 Y 必须小于中文 Y（英文在上）');
  const zhTopOut = prepareAssPresentation(cleanDuet, glowCfg, TARGETS, 'zh-top');
  assert.ok(posY(zhTopOut, '中文字幕', 'Frosted') < posY(zhTopOut, 'Default', 'Frosted'),
    'zh-top(中文在上): Frosted 中文 Y 必须小于英文 Y（中文在上）');
  assert.ok(posY(zhTopOut, '中文字幕', 'Assassinist') < posY(zhTopOut, 'Default', 'Assassinist'),
    'zh-top(中文在上): Assassinist 中文 Y 必须小于英文 Y（中文在上）');
  // 5c) 未显式传 order 时（重开项目 / 服务端导出），按稿件行序（中文在前 → en-top）自动推导出英文在上
  const inferredEnTop = prepareAssPresentation(cleanDuet, glowCfg, TARGETS);
  assert.ok(posY(inferredEnTop, 'Default', 'Frosted') < posY(inferredEnTop, '中文字幕', 'Frosted'),
    '从稿件中文在前自动反推 en-top，重叠组保持英文在上');
  // 5d) 置顶对齐（Alignment=8）同样遵守 en-top（英文 Y 更小）vs zh-top（中文 Y 更小）
  const topAligned = cleanDuet.replaceAll(',1,2,48,48,92,1', ',1,8,48,48,92,1');
  const topEnTop = prepareAssPresentation(topAligned, glowCfg, TARGETS, 'en-top');
  assert.ok(posY(topEnTop, 'Default', 'Frosted') < posY(topEnTop, '中文字幕', 'Frosted'),
    '置顶对齐 en-top：英文在上');
  const topZhTop = prepareAssPresentation(topAligned, glowCfg, TARGETS, 'zh-top');
  assert.ok(posY(topZhTop, '中文字幕', 'Frosted') < posY(topZhTop, 'Default', 'Frosted'),
    '置顶对齐 zh-top：中文在上');
}

// 6. 生成后的 studio.html 包含两个新开关控件
{
  const html = fs.readFileSync(new URL('../editor/studio.html', import.meta.url), 'utf8');
  assert.match(html, /id="st-subtitle-style"[\s\S]*id="st-subtitle-word-role"[\s\S]*id="st-subtitle-compact-overlap"/,
    'studio.html 字幕样式卡片内包含两个新开关');
}

console.log('scheme-font-options-test: all assertions passed');
