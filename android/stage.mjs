import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardsubBrowserModule } from './export-shared.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const assets=process.argv[2];
if(!assets) throw new Error('Pass the fresh Android assets directory');
const target=path.join(assets,'editor');
const download=path.join(assets,'download/python');fs.mkdirSync(path.join(download,'fetch'),{recursive:true});
const pythonFiles=['__init__.py','selector.py','bilibili.py','bili_format.py','yt_format.py','priority.py'];
for(const file of pythonFiles)fs.copyFileSync(path.join(root,'asr/fetch',file),path.join(download,'fetch',file));
fs.copyFileSync(path.join(root,'android/download.py'),path.join(download,'sf_download.py'));
const {createHash}=await import('node:crypto');
const wheels=['yt_dlp-2026.10.26-py3-none-any.whl','yt_dlp_ejs-0.8.0-py3-none-any.whl','certifi-2026.10.23-py3-none-any.whl'];
const digest=createHash('sha256');digest.update('2.0.2:'+wheels.join(','));
for(const wheel of wheels){const wheelPath=path.join(assets,'download',wheel);if(fs.existsSync(wheelPath))digest.update(fs.readFileSync(wheelPath));}
for(const file of ['sf_download.py',...pythonFiles.map(f=>'fetch/'+f)])digest.update(fs.readFileSync(path.join(download,file)));
fs.writeFileSync(path.join(assets,'download/runtime.json'),JSON.stringify({id:digest.digest('hex'),wheels}));
function replaceOnce(src,before,after,label){
  const parts=src.split(before);
  if(parts.length!==2)throw new Error(`Android stage replaceOnce failed (${label}): found ${parts.length-1} matches`);
  return parts[0]+after+parts[1];
}
function replaceAllChecked(src,before,after,label){
  if(!src.includes(before))throw new Error(`Android stage replaceAll failed (${label}): pattern missing`);
  return src.replaceAll(before,after);
}
fs.mkdirSync(target,{recursive:true});
for(const folder of ['js','css','assets','lang','vendor']) {
  const source=path.join(root,'editor',folder);
  if(!fs.existsSync(source)) throw new Error(`Missing ${folder}; run node editor/scripts/fetch-vendor.js`);
  fs.cpSync(source,path.join(target,folder),{recursive:true});
}
// Browser helpers imported from editor/js; desktop backend and secrets never enter the APK.
const visited=new Set();
function include(file) {
  if(visited.has(file))return;visited.add(file);
  const text=fs.readFileSync(path.join(root,file),'utf8');
  fs.mkdirSync(path.dirname(path.join(assets,file)),{recursive:true});fs.copyFileSync(path.join(root,file),path.join(assets,file));
  for(const match of text.matchAll(/(?:from\s*|import\s*\()(['"])(\.\.?\/[^'"\n]+\.js)\1/g)) {
    const next=path.posix.normalize(path.posix.join(path.posix.dirname(file),match[2]));
    if(!next.startsWith('editor/'))throw new Error(`Import escapes browser source: ${next}`);
    include(next);
  }
}
for(const file of fs.readdirSync(path.join(root,'editor/js')))if(file.endsWith('.js'))include('editor/js/'+file);
fs.mkdirSync(path.join(target,'themes'),{recursive:true});
fs.copyFileSync(path.join(root,'editor/themes/windows-uwp.theme.json'),path.join(target,'themes/windows-uwp.theme.json'));
// Pure translation contracts are shared with desktop; no server startup / credential code is staged.
const server=fs.readFileSync(path.join(root,'editor/server.js'),'utf8').replace(/\r\n/g,'\n');
function section(start,end){const a=server.indexOf(start),b=server.indexOf(end,a);if(a<0||b<0)throw new Error('Review Android LLM shared source: '+start);return server.slice(a,b);}
const presets=section('const LLM_PRESETS = [','/** 双引擎的分工配置。');
const prompts=section('function parseGlossary(text, lang)', 'function updateLlmKey(');
fs.writeFileSync(path.join(target,'android-llm-defaults.js'),`const ANTHROPIC_PROVIDER='anthropic';\n${presets}\n${prompts}\nexport {LLM_PRESETS,DEFAULT_TRANSLATE_PROMPT,systemPromptWithGlossary,parseGlossary};\n`);
const glossaryMerge=fs.readFileSync(path.join(root,'editor/glossary-merge.js'),'utf8');
if(!glossaryMerge.includes('module.exports = {'))throw new Error('Review Android glossary merge exports');
fs.writeFileSync(path.join(target,'android-glossary-merge.js'),glossaryMerge.replace('module.exports = {','export {'));
fs.writeFileSync(path.join(target,'android-glossary-doc.js'),fs.readFileSync(path.join(root,'android/glossary-doc.mjs'),'utf8').replaceAll("'../editor/js/","'./js/"));
const resegSectionStart=server.includes('  const RESEG_MAX_ROWS =')?'  const RESEG_MAX_ROWS =':'const RESEG_MAX_ROWS =';
const resegSectionEnd=server.includes('  /* ── 长稿反思纠错')?'  /* ── 长稿反思纠错':'/* ── 长稿反思纠错';
let reseg=section(resegSectionStart,resegSectionEnd);
reseg=replaceOnce(reseg,'async function planResegRows(id, rows, cfg, opts = {})','async function planResegRows(id, rows, cfg, llmChat, opts = {})','planResegRows');
reseg=replaceOnce(reseg,", debugFile: path.join(projDir(id), 'llm-debug.jsonl')",'','planResegRows debugFile');
if(/path\.|projDir/.test(reseg))throw new Error('Review Android semantic planning dependencies');
fs.writeFileSync(path.join(target,'android-reseg-plan.js'),reseg+'\nexport {planResegRows,parseJsonArrayLoose};\n');
const llmText=fs.readFileSync(path.join(root,'editor/llm-text.js'),'utf8');
if(!llmText.includes('module.exports = {'))throw new Error('Review Android LLM parser exports');
fs.writeFileSync(path.join(target,'android-llm-text.js'),llmText.replace('module.exports = {','export {'));
fs.writeFileSync(path.join(target,'android-translation-doc.js'),fs.readFileSync(path.join(root,'android/translation-doc.mjs'),'utf8').replaceAll("'../editor/js/","'./js/"));
fs.writeFileSync(path.join(target,'android-asr-doc.js'),fs.readFileSync(path.join(root,'android/asr-doc.mjs'),'utf8').replaceAll("'../editor/js/","'./js/"));
fs.writeFileSync(path.join(target,'android-alignment-doc.js'),fs.readFileSync(path.join(root,'android/alignment-doc.mjs'),'utf8').replaceAll("'../editor/js/","'./js/").replace("'./asr-doc.mjs'","'./android-asr-doc.js'"));
let html=fs.readFileSync(path.join(root,'editor/studio.html'),'utf8');
// Android omits the optional creator feed, including its DOM, cache reader and polling.
for(const pattern of [/<section class="sf-uwp-youtube"[\s\S]*?<\/section>/,/<section class="sf-mu-yt"[\s\S]*?<\/section>/,/<button type="button" class="sf-orbit"[\s\S]*?<\/button>/,/<section class="st-card" id="sf-youtube-follows"[\s\S]*?<\/section>/]){
  if(!pattern.test(html))throw new Error('Review Android creator feed markup');html=html.replace(pattern,'');
}
const studioFile=path.join(target,'js/studio.js');
let studio=fs.readFileSync(studioFile,'utf8').replace(/\r\n/g,'\n');
const feedStart=studio.indexOf('let ytState = null,'),feedEnd=studio.indexOf('function renderMaterialHome()',feedStart);
if(feedStart<0||feedEnd<0)throw new Error('Review Android creator feed module');
studio=studio.slice(0,feedStart)+studio.slice(feedEnd);
for(const text of ["  renderYoutubeUpdates();\n", "  loadYoutubeUpdates();\n", "  write('sf-mu-status-num', ytRecentWeekCount());\n", "  else if (!dashboard.hidden && document.body.dataset.design === 'uwp') { renderYoutubeUpdates(); loadYoutubeUpdates(); }\n", "$('sf-mu-temp').addEventListener('click', () => loadYoutubeUpdates(true));\n", "$('sf-uwp-yt-refresh')?.addEventListener('click', () => loadYoutubeUpdates(true));\n", "const youtubeTimer = setInterval(() => { if (!document.hidden) loadYoutubeUpdates(); }, YT_REFRESH_MS);\n", "if (youtubeTimer && typeof youtubeTimer.unref === 'function') youtubeTimer.unref();\n", "hydrateYoutubeCache();\n"]){
  if(!studio.includes(text))throw new Error('Review Android creator feed integration: '+text);studio=studio.replace(text,'');
}
if(/loadYoutubeUpdates|hydrateYoutubeCache|ytRecentWeekCount|\/api\/youtube\//.test(studio))throw new Error('Android creator feed is still connected');
fs.writeFileSync(studioFile,studio);

html=replaceOnce(html,'以下内容会被删除，且不会进入回收站。删除后只能通过重新识别、重新下载或重新安装恢复。','仅删除选中的音频与波形缓存；重新打开稿件时从原媒体生成。字幕、原媒体、模型、任务与配置不会删除。','html storage warning');
html=replaceOnce(html,'只支持 bilibili 与 YouTube 链接。下载的视频存在项目目录里（删项目会连视频一起删）。','支持 bilibili、YouTube 与可解析的媒体链接。下载保存在安卓本机，可关联已有字幕或新建 ASS 稿件。','html fetch hint');
html=replaceOnce(html,'Cookie 只存在本机 asr/settings.json，界面永远不会回显它的值。','Cookie 加密保存在安卓本机，界面不会回显。','html cookie hint');
html=replaceOnce(html,'模型操作和下载位置即时保存；已有模型不会随目录移动。','模型保存在安卓本机，可下载或从文件夹导入。','html model hint');
if(!/^\s*<a class="btn btn-mini" id="st-fetch-youtube-open"[^\n]*\n/m.test(html))throw new Error('Review Android YouTube open button markup');
html=html.replace(/^\s*<a class="btn btn-mini" id="st-fetch-youtube-open"[^\n]*\n/m,'\n');
html=replaceOnce(html,'<script src="js/accent.js">','<script src="/studio/android-boot.js"></script><script src="js/accent.js">','html boot script');
html=replaceOnce(html,'</head>','<link rel="stylesheet" href="/studio/android.css"><link rel="stylesheet" href="/studio/android-dialogs.css"></head>','html android css');
html=replaceOnce(html,'<script type="module" src="js/main.js"></script>','<script type="module" src="js/main.js"></script><script type="module" src="/studio/android-ui.js"></script>','html android ui script');
fs.writeFileSync(path.join(target,'studio.html'),html);
const storageFile=path.join(target,'js/storage.js');
let storage=fs.readFileSync(storageFile,'utf8');
for(const [before,after]of [['音频、波形与识别原始结果','音频与波形缓存；原稿与原媒体保留'],['删除后需要重新下载','模型保留，不参与本页清理'],['未启用的后端环境','应用组件与下载环境，均受保护'],['字节码缓存会自动重建','任务、字体与浏览器数据保留']]){
  if(!storage.includes(before))throw new Error('Review Android storage descriptions');storage=storage.replace(before,after);
}
for(const [before,after]of [
  ['if (state.loading && !force) return;','if (state.loading) return;'],
  ["    $('stg-scan-state').textContent = state.loading", "    $('stg-rescan').disabled = state.loading || state.busy;\n    $('stg-scan-state').textContent = state.loading"],
]){if(!storage.includes(before))throw new Error('Review Android storage scan serialization');storage=storage.replace(before,after);}
fs.writeFileSync(storageFile,storage);
// Keep shared source unchanged: this Android-only branch omits the missing-video modal for subtitle-only documents.
const projectFile=path.join(target,'js/project.js');
let project=fs.readFileSync(projectFile,'utf8');
const before='        video.removeAttribute(\'src\'); video.load();\n        // 有在线源时，解析失败只是暂时没就绪；不要再弹“没有可用的视频播放源”，\n        // 否则用户刚建完稿就被一个几分钟后自己会好的提示挡住。\n        if (!m.playbackSource) promptRelink(m);';
project=project.replace(/\r\n/g,'\n');
for(const [before,after]of [
 ['  function filterStatusModels(d) {','  function filterStatusModels(d) {\n    if(d?.android)return d;'],
 ['  function npSyncSpeakers() {',"  function npSyncSpeakers() {\n    if(window.androidRpc){$('#np-speakers').checked=false;$('#np-speakers').disabled=true;$('#np-spk-count').disabled=true;$('#np-row-spk').classList.add('disabled');return;}"],
 ['      if (generation !== asrRenderGeneration) return;\n      const preparing =','      if (generation !== asrRenderGeneration) return;\n      if(raw.android){const android=await import("/studio/android-asr.js");android.renderSettings(raw);return;}\n      const preparing ='],
]){if(project.split(before).length!==2)throw new Error('Review Android Parakeet UI integration');project=project.replace(before,after);}
project=replaceOnce(project,before,'        video.removeAttribute(\'src\'); video.load();\n        if (!m.playbackSource && !m.androidStandalone) promptRelink(m);','project standalone relink');
project=replaceOnce(project,'st && st.done && (st.cuda || st.vulkan)','st && st.done && (st.android || st.cuda || st.vulkan)','project welcome hardware');
const emptyGuard="if (!hasEvents) throw new Error('字幕没有有效事件');";
project=replaceOnce(project,emptyGuard,"if (!hasEvents && !(m.androidProject && isAss && /^\\s*\\[Events\\]/im.test(text))) throw new Error('字幕没有有效事件');",'project empty ass guard');
project=replaceOnce(project,'p.videoExists || p.fetching','p.videoExists || p.fetching || p.androidStandalone','project standalone library cards');
const libraryAnchor='  return {\n    openProject, detachProject, flushSave, saveNow,';
project=replaceOnce(project,libraryAnchor,'  window.__androidRefreshLibrary = renderList;\n'+libraryAnchor,'project library refresh hook');
const relinkBody='body: JSON.stringify({ videoPath: um.path })';
project=replaceOnce(project,relinkBody,'body: JSON.stringify({ videoPath: um.path, name: um.name })','project relink media name');
project=replaceOnce(project,"npVideo.name + '（浏览器选择）'",'npVideo.name','project browser video label');
const browserStart=project.indexOf('  function browserPickVideo() {'),browserEnd=project.indexOf('  /* ── 区域字幕导入',browserStart);
if(browserStart<0||browserEnd<0)throw new Error('Review Android browser media picker cancellation');
project=project.slice(0,browserStart)+`  function browserPickVideo() {
    return new Promise(resolve=>{
      const input=document.createElement('input');input.type='file';input.accept='video/*,.mkv,.avi,.mov,.m4v';input.hidden=true;
      let finished=false;
      const done=file=>{if(finished)return;finished=true;document.removeEventListener('android-media-picker-cancel',cancel);input.remove();resolve(file||null);};
      const cancel=()=>done(null);input.addEventListener('change',()=>done(input.files?.[0]));input.addEventListener('cancel',cancel);
      document.addEventListener('android-media-picker-cancel',cancel);document.body.append(input);input.click();
    });
  }
`+project.slice(browserEnd);
const gpuHintAnchor="    let why = '';\n    if (!hasSource) why =";
if(project.split(gpuHintAnchor).length!==2)throw new Error('Review Android Vulkan availability hint');
project=project.replace(gpuHintAnchor,"    let why = '';\n    if (npMode==='draft' && asrStatus?.android && !asrStatus.native?.gpu?.available) why = asrStatus.native?.gpu?.error || 'Vulkan GPU 不可用；CPU 识别已禁用';\n    else if (!hasSource) why =");
fs.writeFileSync(projectFile,project);
const stateFile=path.join(target,'js/studio-state.js');
let studioState=fs.readFileSync(stateFile,'utf8');
const missingMedia='project.videoExists === false';
if(!studioState.includes(missingMedia))throw new Error('Review Android standalone draft status');
studioState=studioState.replace(missingMedia,'(project.videoExists === false && !project.androidStandalone)');
fs.writeFileSync(stateFile,studioState);
const glossaryFile=path.join(target,'js/glossary-review.js');
let glossary=fs.readFileSync(glossaryFile,'utf8');
glossary=replaceOnce(glossary,"if (logOp) logOp('glossary',","if (state.project?.id === pid && logOp) logOp('glossary',",'glossary late-apply logOp guard');
if(!glossary.includes('if (state.project?.id === pid && projects && projects.openProject)'))throw new Error('Review Android glossary late-apply openProject guard');
fs.writeFileSync(glossaryFile,glossary);
const editorFile=path.join(target,'js/editor.js');
let editor=fs.readFileSync(editorFile,'utf8').replace(/\r\n/g,'\n');
const followAnchor='        // 正常跟随受 followPlayback 开关与"用户刚手动滚动"保护；切回字幕页的强制同步不受5秒保护影响。';
if(editor.split(followAnchor).length!==2)throw new Error('Review Android subtitle follow hook');
editor=editor.replace(followAnchor,'        if(window.__androidFollowPlaying?.(this,idx,force))return;\n'+followAnchor);
const restoreAnchor='    if (Number.isFinite(top)) this.listEl.scrollTop = Math.max(0, top);';
if(editor.split(restoreAnchor).length!==2)throw new Error('Review Android list measurement anchor');
editor=editor.replace(restoreAnchor,'    if (Number.isFinite(top)) { const before=this.listEl.scrollTop; this.listEl.scrollTop=Math.max(0,top); if(this.listEl.scrollTop!==before)this._progScroll=true; }');
const selectByTime="      if (t >= it.start && t < it.end) { this.select(it, 'keep'); return; }";
if(editor.split(selectByTime).length!==2)throw new Error('Review Android playback selection scroll');
editor=editor.replace(selectByTime,"      if (t >= it.start && t < it.end) { this.select(it, document.body.classList.contains('android-phone') ? false : 'keep'); return; }");
fs.writeFileSync(editorFile,editor);
const timelineFile=path.join(target,'js/timeline.js');
let timelineSource=fs.readFileSync(timelineFile,'utf8').replace(/\r\n/g,'\n');
const pressStart='        const entering = enterP < 1;',pressEnd='        if (entering) ctx.restore();';
if(timelineSource.split(pressStart).length!==2||timelineSource.split(pressEnd).length!==2)throw new Error('Review Android timeline press rendering');
timelineSource=timelineSource.replace(pressStart,`        const androidPressed = this.androidPressedCue === c;
        if(androidPressed){ctx.save();ctx.translate((x1+x2)/2,band.y+band.h/2+2);ctx.scale(.98,.94);ctx.translate(-(x1+x2)/2,-band.y-band.h/2);}
`+pressStart).replace(pressEnd,pressEnd+'\n        if(androidPressed) ctx.restore();');
fs.writeFileSync(timelineFile,timelineSource);
const mainFile=path.join(target,'js/main.js');
let main=fs.readFileSync(mainFile,'utf8').replace(/\r\n/g,'\n');
const phoneSeekAnchor='  previewSeekT = target;\n  const token = ++previewSeekToken;';
if(main.split(phoneSeekAnchor).length!==2)throw new Error('Review Android explicit seek follow');
main=main.replace(phoneSeekAnchor,phoneSeekAnchor+'\n  window.__androidFollowSeek?.(target);');
const debugAnchor='window.__dbg = { state, assPlayer,';
if(!main.includes(debugAnchor))throw new Error('Review Android project refresh hook');
main=main.replace(debugAnchor,'window.__androidRefreshProject = async id => { Projects.detachProject(); await Projects.openProject(id); };\n'+debugAnchor);
const applyAnchor='async function resegApplyNow() {\n';
if(!main.includes(applyAnchor))throw new Error('Review Android semantic preview apply guard');
main=main.replace(applyAnchor,applyAnchor+"  try { await window.__androidAssistCheck('reseg'); } catch(error) { toast(error.message,5000); return; }\n");
const loopAnchor='    for (const p of picked) {\n';
const resegStart=main.indexOf(applyAnchor),resegEnd=main.indexOf('function initResegLLM()',resegStart);
if(resegEnd<0||!main.slice(resegStart,resegEnd).includes(loopAnchor))throw new Error('Review Android semantic apply owner guard');
main=main.slice(0,resegStart)+main.slice(resegStart,resegEnd).replace(loopAnchor,loopAnchor+"      await window.__androidAssistOwner('reseg');\n")+main.slice(resegEnd);
main=replaceAllChecked(main,'未勾选/失败的行按句内时长平均分配','未勾选/失败的行保留整句字幕','main realign text');
main=replaceAllChecked(main,'（失败行按句内时长分配）','（失败行保留原句）','main realign failed text');
fs.writeFileSync(mainFile,main);
const hardsub=fs.readFileSync(path.join(root,'editor/hardsub.js'),'utf8');
fs.writeFileSync(path.join(target,'android-hardsub.js'),hardsubBrowserModule(hardsub));
const exportFile=path.join(target,'js/export-video.js');
let exporter=fs.readFileSync(exportFile,'utf8');
for(const [before,after] of [
  ["auto: '自动（优先独显）'","hardware: 'MediaCodec 硬件', auto: '自动（优先硬件）'"],
  ["const order = ['auto'];","const order = ['auto']; if(d.androidHardware)order.push('hardware');"],
  ["$('sf-ev-cap').textContent = bits.join(' · ');","$('sf-ev-cap').textContent = d.androidSummary || bits.join(' · ');\n    if(d.android){$('sf-ev-dir').readOnly=true;$('sf-ev-dir').placeholder='请选择安卓导出文件夹';$('sf-ev-dir').value=d.directory||'';const codec=$('sf-ev-codec'),chosen=codec.value;for(const option of [...codec.options])if(!d.codecs[option.value]?.software&&!d.codecs[option.value]?.hardware?.length)option.remove();codec.value=[...codec.options].some(o=>o.value===chosen)?chosen:codec.options[0]?.value||'';}"],
]){if(!exporter.includes(before))throw new Error('Review Android export controls: '+before);exporter=exporter.replace(before,after);}
const galleryAnchor="    $('sf-ev-k-subtitle').checked = $('sf-ev-k-subtitle').checked || !cap.hasVideo;";
if(!exporter.includes(galleryAnchor))throw new Error('Review Android gallery selection');
exporter=exporter.replace(galleryAnchor,`    document.body.classList.toggle('android-gallery-export',!!cap.album);
    $('sf-ev-browse').hidden=!!cap.album;
    $('sf-ev-k-subtitle').closest('label').hidden=true;
    $('sf-ev-overwrite').closest('label').hidden=!!cap.album;
    $('sf-ev-k-subtitle').checked=false;if(cap.hasVideo&&!kbd.checked&&!kr.checked)kbd.checked=true;
    if(cap.album)$('sf-ev-overwrite').checked=false;`);
exporter=replaceOnce(exporter,'这个项目没有关联视频，只能导出字幕文件。','请先关联视频，再导出到相册；字幕请使用导出菜单保存。','export no-video message');
fs.writeFileSync(exportFile,exporter);
console.log(`Android Studio: ${visited.size} shared browser modules, complete ASS editor + libass`);
