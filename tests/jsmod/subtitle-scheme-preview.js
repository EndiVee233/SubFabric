import { AssDoc, applyAssStylePreset, assStylePresetOf } from './ass.js';
import { AssPlayer } from './assplayer.js';
import { assBgrToHex, hexToAssBgr, prepareAssPresentation } from './postprocess.js';
import { t } from './i18n.js';

const LANGS = ['zh', 'en'];
const TARGETS = { zh: 'Chinese', en: 'English' };
const MEDIA_URL = new URL('../assets/subtitle-preview.webm', import.meta.url).href;
const STILL_FRAME = 0.75;
const EXAMPLE = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Chinese,Noto Sans CJK SC,70,&H00FFFFFF,&H00FFFFFF,&H00121518,&H80000000,0,0,0,0,100,100,0,0,1,3.2,1,2,48,48,92,1
Style: English,Noto Sans CJK SC,58,&H00FFFFFF,&H00FFFFFF,&H00121518,&H80000000,0,0,0,0,100,100,0,0,1,3.2,1,2,48,48,92,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
const defaults = assStylePresetOf(new AssDoc(EXAMPLE), TARGETS, {
  wordColor: '#8cffaf', kBase: '#d9e2e7', kSweep: false,
});

function sampleAss(style, order, fx) {
  const wordBgr = hexToAssBgr(style.wordColor);
  const highlight = `{\\c&H${wordBgr}&}`;
  const k = style.kSweep ? '\\kf' : '\\k';
  const showRole = !!(fx?.wordColorFollowRole || (fx?.enabled && fx.glow?.enabled !== false && fx.glow?.followRole));
  const cues = [
    ['0:00:00.00', '0:00:01.00', `${highlight}Every{\\c} word matters.`],
    ['0:00:01.00', '0:00:01.65', `Every ${highlight}word{\\c} matters.`],
    ['0:00:01.65', '0:00:02.40', `Every word ${highlight}matters.{\\c}`],
    ['0:00:02.40', '0:00:04.80', `{\\1c&H${wordBgr}&\\2c&H${hexToAssBgr(style.kBase)}&${k}55}A {${k}70}new {${k}115}scene.`],
  ].map(([start, end, line]) => `Dialogue: 0,${start},${end},English,,0,0,0,,${line}`);
  const zh = showRole ? [
    'Dialogue: 0,0:00:00.00,0:00:02.40,Chinese,,0,0,0,,{\\c&H8484FF&}[角色A] 每个词都很重要。',
    'Dialogue: 0,0:00:02.40,0:00:04.80,Chinese,,0,0,0,,{\\c&HFFE190&}[角色B] 切换到下一幕。',
  ] : [
    'Dialogue: 0,0:00:00.00,0:00:02.40,Chinese,,0,0,0,,每个词都很重要。',
    'Dialogue: 0,0:00:02.40,0:00:04.80,Chinese,,0,0,0,,切换到下一幕。',
  ];
  const events = order === 'en-top' ? zh.concat(cues) : cues.concat(zh);
  const doc = new AssDoc(EXAMPLE + events.join('\n') + '\n');
  applyAssStylePreset(doc, style, TARGETS);
  return prepareAssPresentation(doc.serialize(), fx, TARGETS, order || undefined);
}

function toHex(value) {
  const ass = /^&H([a-f0-9]{1,8})&?$/i.exec(value || '');
  const decimal = /^-?\d+$/.test(value || '') ? (Number(value) >>> 0).toString(16) : '';
  return assBgrToHex((ass?.[1] || decimal || 'ffffff').padStart(6, '0').slice(-6));
}

function fieldValue(input, value) {
  if (input.type === 'checkbox') return Number(value) !== 0;
  if (input.dataset.styleField.endsWith('colour')) return toHex(value);
  return String(value ?? '');
}

function writeField(track, input, value) {
  const key = input.dataset.styleField;
  let pos = track.format.findIndex(name => name.toLowerCase() === key);
  if (pos < 0) {
    pos = track.format.length;
    track.format.push(key);
  }
  track.values[pos] = input.type === 'checkbox' ? (value ? '-1' : '0')
    : key.endsWith('colour') ? '&H00' + hexToAssBgr(value) : value;
}

export function initSubtitleSchemePreview({ ensureFont, enhanceFontInput, rememberFont, toast, onFxOption }) {
  const el = id => document.getElementById(id);
  const form = el('st-effect-form'), panel = el('st-panel-effects'), settings = el('st-view');
  const container = el('st-subtitle-style'), apply = el('st-subtitle-apply-style');
  const order = el('st-subtitle-order'), scale = el('st-subtitle-scale');
  const highlight = el('st-subtitle-highlight'), kBase = el('st-subtitle-k-base'), kSweep = el('st-subtitle-k-sweep');
  const wordRole = el('st-subtitle-word-role'), compactOverlap = el('st-subtitle-compact-overlap');
  const video = el('st-subtitle-video'), status = el('st-subtitle-preview-status');
  const play = el('st-subtitle-play');
  const projectSel = el('st-subtitle-preview-project');
  const seekBar = el('st-subtitle-seek'), curTimeEl = el('st-subtitle-cur'), durTimeEl = el('st-subtitle-dur');
  const sample = video.closest('.sf-subtitle-sample');
  video.muted = true;
  let shouldPlay = false;
  let missingFonts = [];
  let projectsCache = [];
  let selectedProject = null; // { id, name, videoPath, rawSub, targets }
  let seeking = false;
  const fmtTime = sec => {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const p = v => String(v).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
  };
  const syncSeekBar = () => {
    if (!seekBar || seeking) return;
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    seekBar.max = String(dur || 100);
    seekBar.value = String(dur ? Math.min(cur, dur) : 0);
    if (curTimeEl) curTimeEl.textContent = fmtTime(cur);
    if (durTimeEl) durTimeEl.textContent = fmtTime(dur);
  };
  async function loadProjectOptions() {
    if (!projectSel) return;
    try {
      const r = await fetch('/api/projects', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json().catch(() => ({}));
      const list = Array.isArray(d.projects) ? d.projects : (Array.isArray(d) ? d : []);
      projectsCache = list.filter(p => p && p.id && p.videoExists && p.format === 'ass');
      const prev = selectedProject?.id || '';
      projectSel.innerHTML = '';
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = t('内置示例视频');
      projectSel.append(defOpt);
      for (const p of projectsCache) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name || p.id;
        projectSel.append(opt);
      }
      projectSel.value = projectsCache.some(p => p.id === prev) ? prev : '';
    } catch {}
  }
  function detectTargets(doc) {
    const names = (Array.isArray(doc.styleNames) ? doc.styleNames : [])
      .map(s => String(s || ''))
      .filter((name, i, all) => name && all.findIndex(n => n.toLowerCase() === name.toLowerCase()) === i);
    if (names.length < 2) return { zh: names[0] || TARGETS.zh, en: names[0] || TARGETS.en };
    // 与 editor/js/main.js resolveAssStyleTargets 保持一致：Default 通常是英文轨，避免误判到中文轨。
    let en = names.find(n => /^(default|english|en|eng|英文)$/i.test(n))
      || names.find(n => /english|英文|(^|[-_])en([-_]|$)/i.test(n) && !/chinese|中文|mandarin|(^|[-_])zh([-_]|$)/i.test(n))
      || '';
    let zh = names.find(n => n.toLowerCase() !== String(en).toLowerCase()
      && /chinese|中文|mandarin|(^|[-_])zh([-_]|$)|^(cn|chi)$/i.test(n)) || '';
    if (!en || !zh) {
      // 样式名无明显语言线索时，按真实台词内容统计中文占比兜底。
      const stats = new Map(names.map(n => [n.toLowerCase(), { name: n, cjk: 0, total: 0 }]));
      for (const ev of (doc.events || [])) {
        const rec = stats.get(String(ev.style || '').toLowerCase());
        if (!rec) continue;
        const plain = String(ev.text || '').replace(/\{[^}]*\}/g, '');
        rec.total += plain.length;
        rec.cjk += (plain.match(/[\u4e00-\u9fff]/g) || []).length;
      }
      const ranked = [...stats.values()].filter(r => r.total > 0)
        .sort((a, b) => (b.cjk / b.total) - (a.cjk / a.total));
      if (!zh && ranked.length) zh = ranked[0].name;
      if (!en && ranked.length > 1) en = ranked[ranked.length - 1].name;
    }
    if (!en && zh) en = names.find(n => n.toLowerCase() !== zh.toLowerCase()) || '';
    if (!zh && en) zh = names.find(n => n.toLowerCase() !== en.toLowerCase()) || '';
    return { zh: zh || TARGETS.zh, en: en || TARGETS.en };
  }
  async function selectProject(pid) {
    if (!pid) {
      selectedProject = null;
      video.pause();
      shouldPlay = false;
      video.src = MEDIA_URL;
      fontKey = '';
      queue();
      return;
    }
    const metaRes = await fetch(`/api/projects/${encodeURIComponent(pid)}`, { cache: 'no-store' }).catch(() => null);
    const subRes = await fetch(`/api/projects/${encodeURIComponent(pid)}/subtitle`, { cache: 'no-store' }).catch(() => null);
    if (!metaRes?.ok || !subRes?.ok) {
      toast(t('读取预览稿件失败'));
      return;
    }
    const metaData = await metaRes.json().catch(() => ({}));
    const meta = metaData.project || metaData;
    const rawSub = await subRes.text();
    const videoPath = meta?.video?.path;
    if (!videoPath || !rawSub) {
      toast(t('该稿件缺少视频或字幕文件'));
      return;
    }
    const doc = new AssDoc(rawSub);
    selectedProject = {
      id: pid,
      name: meta.name || pid,
      videoPath,
      rawSub,
      targets: detectTargets(doc),
      format: (meta?.subtitle?.format || meta?.format || 'ass').toLowerCase(),
    };
    video.pause();
    shouldPlay = false;
    video.muted = true;
    video.src = '/api/media?path=' + encodeURIComponent(videoPath);
    fontKey = '';
    queue();
  }
  if (projectSel) {
    projectSel.addEventListener('change', () => { void selectProject(projectSel.value); });
  }
  if (seekBar) {
    seekBar.addEventListener('pointerdown', () => { seeking = true; });
    window.addEventListener('pointerup', () => { seeking = false; });
    seekBar.addEventListener('input', () => {
      const target = Number(seekBar.value) || 0;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.min(target, video.duration);
        player.seek(video.currentTime);
        if (curTimeEl) curTimeEl.textContent = fmtTime(video.currentTime);
      }
    });
  }
  video.addEventListener('timeupdate', syncSeekBar);
  video.addEventListener('durationchange', syncSeekBar);
  const player = new AssPlayer(video, msg => {
    status.textContent = msg === 'ASS 渲染就绪'
      ? (missingFonts.length ? t('预览使用内置字体') + ' · ' + missingFonts.join('、') : '') : t(msg);
    sample.dataset.previewReady = String(player.ready);
  });
  const controls = Object.fromEntries(LANGS.map(lang => {
    const track = container.querySelector(`[data-scheme-track="${lang}"]`);
    track.append(el('st-subtitle-track-fields').content.cloneNode(true));
    const inputs = [...track.querySelectorAll('[data-style-field]')];
    const fontInput = inputs[0];
    enhanceFontInput(fontInput);
    const file = track.querySelector('[data-scheme-font-file]');
    file.addEventListener('change', async () => {
      const font = fontInput.value.trim();
      const picked = file.files?.[0];
      file.value = '';
      if (!picked || !font) return;
      if (!/\.(?:ttf|otf)$/i.test(picked.name)) { toast(t('字体文件仅支持 .ttf 或 .otf')); return; }
      try {
        await player.cacheFont(font, picked);
        await rememberFont(font, picked);
        fontKey = '';
        queue();
      } catch (error) { toast(t('字体载入失败') + '：' + error.message); }
    });
    return [lang, inputs];
  }));
  let base = defaults, fx, timer, generation = 0, fontKey = '';
  const visible = () => !form.hidden && !panel.hidden && !settings.hidden;
  const valueOf = input => input.type === 'checkbox' ? input.checked : input.value.trim();

  function readStyle() {
    const style = structuredClone(base);
    for (const lang of LANGS) {
      const track = style.tracks[lang];
      for (const input of controls[lang]) {
        const value = valueOf(input);
        if (String(value) !== input.dataset.initial) writeField(track, input, value);
      }
    }
    style.wordColor = highlight.value;
    style.kBase = kBase.value;
    style.kSweep = kSweep.checked;
    return style;
  }

  function read() {
    return {
      style: apply.checked ? readStyle() : null, order: order.value,
      overlayFontScale: scale.value ? Number(scale.value) : undefined,
    };
  }

  function queue(newFx = fx) {
    fx = newFx;
    clearTimeout(timer);
    const current = ++generation;
    if (!visible() || !fx) return;
    timer = setTimeout(async () => {
      const style = readStyle();
      let ass;
      if (selectedProject && selectedProject.rawSub && selectedProject.format === 'ass') {
        const doc = new AssDoc(selectedProject.rawSub);
        if (apply.checked) applyAssStylePreset(doc, style, selectedProject.targets);
        ass = prepareAssPresentation(doc.serialize(), fx, selectedProject.targets, order.value || undefined);
      } else {
        ass = sampleAss(style, order.value, fx);
      }
      const fonts = LANGS.map(lang => controls[lang][0].value.trim());
      const key = (selectedProject?.id || 'sample') + ':' + JSON.stringify(fonts);
      if (!player.loaded || fontKey !== key) {
        const loaded = await Promise.allSettled(fonts.map(font => ensureFont(font, player)));
        if (current !== generation || !visible()) return;
        missingFonts = [...new Set(fonts.filter((font, index) => font && loaded[index].value === 'missing'))];
        fontKey = key;
        player.load(ass, fonts);
      } else {
        player.updateNow(ass);
      }
      video.muted = true;
      if (!video.getAttribute('src')) video.src = selectedProject ? '/api/media?path=' + encodeURIComponent(selectedProject.videoPath) : MEDIA_URL;
      if (video.paused && shouldPlay) void video.play().catch(() => {});
    }, 120);
  }

  function configure(preset) {
    shouldPlay = false;
    video.pause();
    if (video.readyState >= 1) video.currentTime = STILL_FRAME;
    base = preset.style || defaults;
    apply.checked = !!preset.style;
    container.disabled = !apply.checked;
    for (const lang of LANGS) {
      const track = base.tracks[lang], fallback = defaults.tracks[lang];
      const lookup = source => source.format.map(field => field.toLowerCase());
      const keys = lookup(track), options = lookup(fallback);
      for (const input of controls[lang]) {
        const key = input.dataset.styleField;
        const value = fieldValue(input, track.values[keys.indexOf(key)] ?? fallback.values[options.indexOf(key)]);
        if (input.type === 'checkbox') input.checked = value;
        else input.value = value;
        input.dataset.initial = String(valueOf(input));
      }
    }
    highlight.value = base.wordColor || defaults.wordColor;
    kBase.value = base.kBase || defaults.kBase;
    kSweep.checked = base.kSweep === true;
    if (wordRole) wordRole.checked = preset.fx?.wordColorFollowRole === true;
    if (compactOverlap) compactOverlap.checked = preset.fx?.compactOverlap === true;
    order.value = preset.order || '';
    scale.value = preset.overlayFontScale ?? '';
    queue(preset.fx);
  }

  apply.addEventListener('change', () => { container.disabled = !apply.checked; });
  if (wordRole) wordRole.addEventListener('change', () => {
    if (typeof onFxOption === 'function') onFxOption({ wordColorFollowRole: wordRole.checked });
  });
  if (compactOverlap) compactOverlap.addEventListener('change', () => {
    if (typeof onFxOption === 'function') onFxOption({ compactOverlap: compactOverlap.checked });
  });
  form.addEventListener('input', () => queue());
  form.addEventListener('change', () => queue());
  play.addEventListener('click', () => {
    shouldPlay = video.paused;
    if (shouldPlay) void video.play().catch(() => {});
    else video.pause();
  });
  video.addEventListener('play', () => { play.textContent = t('暂停预览'); });
  video.addEventListener('pause', () => { play.textContent = t('播放预览'); });
  video.addEventListener('loadedmetadata', () => {
    syncSeekBar();
    if (!shouldPlay && !selectedProject) video.currentTime = STILL_FRAME;
    else if (!shouldPlay && selectedProject) {
      const jump = video.duration > 3 ? Math.min(2, video.duration * 0.05) : 0;
      if (jump > 0) video.currentTime = jump;
    }
  });
  video.addEventListener('seeked', () => { player.seek(video.currentTime); syncSeekBar(); });
  el('st-subtitle-replay').addEventListener('click', () => {
    shouldPlay = true;
    video.currentTime = 0;
    void video.play().catch(() => {});
  });
  video.addEventListener('error', () => { status.textContent = t(selectedProject ? '稿件视频加载失败' : '示例视频加载失败'); });
  const observers = new MutationObserver(() => {
    if (visible()) { void loadProjectOptions(); queue(); }
    else {
      clearTimeout(timer);
      generation++;
      shouldPlay = false;
      fontKey = '';
      selectedProject = null;
      if (projectSel) projectSel.value = '';
      video.pause();
      if (video.getAttribute('src')) { video.removeAttribute('src'); video.load(); }
      player.dispose();
      sample.dataset.previewReady = 'false';
      syncSeekBar();
    }
  });
  for (const item of [form, panel, settings]) observers.observe(item, { attributes: true, attributeFilter: ['hidden'] });
  return { configure, queue, read, defaultStyle: defaults };
}
