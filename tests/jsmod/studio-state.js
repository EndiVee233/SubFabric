// 只保存界面偏好/文件夹关系；字幕、任务、模型、凭据不进入浏览器演示状态。
export const STUDIO_KEY = 'subfabric-studio-v1';
export const defaults = Object.freeze({ themePack: 'windows-uwp', accent: '#5c7560', accentByPack: {}, mode: 'light', background: 'solid', image: '', imageBlur: 0, imageDim: 0, motion: 'on', auroraColors: [], auroraMotion: 'dynamic', auroraSpeed: 1, glassDim: 80, glassBlur: 18, glassOpacity: 100, rimEnabled: true, rimSatLow: 0.85, rimBriGain: 0.58, rimSpecBase: 0.60, rimPower: 1.5, custom: [], folders: [], assignments: {}, archived: [], recent: '', view: 'grid' });
const id = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const number = (v, lo, hi, fallback) => typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
/* 背景图在保存前会压到长边 2560 的 JPEG；这里只防超大数据把 localStorage 撑爆，
   不再沿用旧版 2MB 的输入上限。 */
export function imageData(s) {
  return typeof s === 'string' && s.length <= 16000000 && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(s);
}
export function normalizeStudio(value, themes) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const custom = themes.validList(v.custom) ? v.custom.map(pack => themes.asCustom(pack)).filter(Boolean) : [];
  const folders = Array.isArray(v.folders) ? v.folders.filter(f => f && id(f.id) && typeof f.name === 'string' && f.name.trim() && f.name.length <= 60).slice(0, 40).map(f => ({ id: f.id, name: f.name.trim() })) : [];
  const unique = folders.filter((f, i) => folders.findIndex(x => x.id === f.id) === i);
  const archived = Array.isArray(v.archived) ? [...new Set(v.archived.filter(id))] : [];
  const assignments = Object.fromEntries(Object.entries(v.assignments && typeof v.assignments === 'object' ? v.assignments : {}).filter(([p, f]) => id(p) && unique.some(x => x.id === f)).slice(0, 5000));
  const pack = themes.get(v.themePack, custom);
  const sourceMap = v.accentByPack && typeof v.accentByPack === 'object' && !Array.isArray(v.accentByPack) ? v.accentByPack : null;
  const accentByPack = Object.fromEntries(Object.entries(sourceMap || {})
    .filter(([key, hex]) => id(key) && themes.hex(hex)).slice(0, 200));
  const incomingAccent = themes.hex(v.accent) ? v.accent : '';
  if (incomingAccent) accentByPack[pack.id] = incomingAccent;
  if (!accentByPack[pack.id]) {
    const own = themes.hex(pack.personalization && pack.personalization.accent)
      ? pack.personalization.accent : '';
    const legacy = (pack.design === 'uwp' || pack.design === 'claude') && (!incomingAccent || incomingAccent === defaults.accent)
      ? pack.seed : (incomingAccent || defaults.accent);
    accentByPack[pack.id] = own || legacy;
  }
  const accent = accentByPack[pack.id] || defaults.accent;
  return { ...defaults, themePack: pack.id, accent, accentByPack,
    mode: ['light', 'dark', 'system'].includes(v.mode) ? v.mode : 'light', background: ['solid', 'aurora', 'image'].includes(v.background) ? v.background : 'solid',
    auroraColors: Array.isArray(v.auroraColors) && v.auroraColors.length === 3 && v.auroraColors.every(color => themes.hex(color)) ? [...v.auroraColors] : [],
    auroraMotion: v.auroraMotion === 'static' ? 'static' : 'dynamic',
    auroraSpeed: Math.round(number(v.auroraSpeed, 0.4, 2.5, defaults.auroraSpeed) * 10) / 10,
    glassDim: typeof v.glassDim === 'number' && Number.isFinite(v.glassDim) ? Math.max(72, Math.min(92, Math.round(v.glassDim))) : defaults.glassDim,
    glassBlur: typeof v.glassBlur === 'number' && Number.isFinite(v.glassBlur) ? Math.max(0, Math.min(32, Math.round(v.glassBlur))) : defaults.glassBlur,
    glassOpacity: typeof v.glassOpacity === 'number' && Number.isFinite(v.glassOpacity) ? Math.max(20, Math.min(100, Math.round(v.glassOpacity))) : defaults.glassOpacity,
    rimEnabled: v.rimEnabled !== false,
    rimSatLow: number(v.rimSatLow, 0.70, 1.00, defaults.rimSatLow),
    rimBriGain: number(v.rimBriGain, 0.30, 0.80, defaults.rimBriGain),
    rimSpecBase: number(v.rimSpecBase, 0.45, 0.75, defaults.rimSpecBase),
    rimPower: number(v.rimPower, 1.00, 2.20, defaults.rimPower),
    image: imageData(v.image) ? v.image : '',
    imageBlur: number(v.imageBlur, 0, 40, defaults.imageBlur),
    imageDim: number(v.imageDim, 0, 80, defaults.imageDim),
    motion: v.motion === 'off' ? 'off' : 'on', custom, folders: unique, assignments, archived, recent: id(v.recent) ? v.recent : '', view: v.view === 'list' ? 'list' : 'grid' };
}
/** 主页花形按钮上的问候语：语气轻、短，按本地小时切换。 */
export function materialGreeting(hour) {
  const h = Math.max(0, Math.min(23, Math.floor(Number(hour) || 0)));
  if (h >= 23 || h < 1) return '该睡啦';
  if (h < 3) return '晚安 好梦';
  if (h < 5) return '凌晨好，你起得真早';
  if (h < 8) return '早上好';
  if (h < 11) return '上午好，慢慢进入状态';
  if (h < 13) return '中午好，记得吃饭';
  if (h < 17) return '下午好，继续加油';
  if (h < 19) return '傍晚好，收个尾吧';
  if (h < 22) return '晚上好，慢慢来';
  return '夜深了，早点休息';
}
export function projectPhase(project) {  if (project.fetching || project.prepare?.status === 'running' || project.draft?.status === 'running') return 'active';
  /* 纯音频初稿与绑定在线播放源的稿件本地本来就没有视频文件，不算媒体丢失。
   * 与详情页 proj-missing 同一口径，否则做完的在线稿件永远留在「需处理」。 */
  const mediaMissing = project.videoExists === false && !project.hasAudio
    && !project.playbackSource && !project.fetching;
  if (['error', 'paused'].includes(project.draft?.status) || project.prepare?.status === 'error' || mediaMissing) return 'attention';
  if (project.format) return 'ready';
  return project.draft?.status ? 'attention' : 'active';
}
// 冒号不属于合法文件夹 ID，归档入口不会与用户文件夹冲突。
export const ARCHIVE = ':archive';
export function reorderFolders(folders, from, target, after) {
  if (from === target) return folders;
  const item = folders.find(f => f.id === from);
  const next = folders.filter(f => f.id !== from);
  const index = next.findIndex(f => f.id === target);
  if (!item || index < 0) return folders;
  next.splice(index + Number(after), 0, item);
  return next;
}
export function matchesProject(project, { route = '#/home', filter = 'all', search = '', folder = '', archived = false } = {}, assignments = {}) {
  if (route === '#/tasks' && !project.draft && projectPhase(project) !== 'active' && !project.fetching && project.prepare?.status !== 'error') return false;
  if (archived !== (folder === ARCHIVE)) return false;
  if (folder && folder !== ARCHIVE && assignments[project.id] !== folder) return false;
  if (filter !== 'all' && projectPhase(project) !== filter) return false;
  return `${project.name || ''} ${project.video?.name || ''}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
}
