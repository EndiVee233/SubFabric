'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn: rawSpawn } = require('node:child_process');
let spawnImpl = rawSpawn;
function setSpawnImpl(fn) { spawnImpl = typeof fn === 'function' ? fn : rawSpawn; }

// Served by /capabilities. [label, default, min, max, step] or [label, boolean].
const ai = require('./hdr-ai.js');
const groups = {
  '上变换引擎': {
    aiEngine: ['上变换引擎', 0, 0, 3, 1, ai.engines],
    aiStrategy: ['CUDA 加速策略', 0, 0, ai.strategies.length - 1, 1, ai.strategies],
    aiDevice: ['推理设备', 0, 0, ai.devices.length - 1, 1, ai.devices],
  },
  '亮度与曲线': {
    peak: ['目标峰值 (nit)', 600, 300, 4000, 1], white: ['参考白 (nit)', 203, 80, 300, 1],
    exposure: ['曝光补偿 (EV)', 0, -2, 2, .05], black: ['黑位 (nit)', 0, 0, .1, .001],
    strength: ['整体增强 (%)', 100, 0, 100, 1], knee: ['高光起始点 (%)', 75, 40, 95, 1],
    gain: ['高光增益 (%)', 80, 0, 100, 1], power: ['高光曲率', 5, 1, 10, .1],
    softness: ['过渡柔和度 (%)', 50, 0, 100, 1], rolloff: ['高光滚降 (%)', 30, 0, 100, 1],
    protect: ['高光保护 (%)', 50, 0, 100, 1],
  },
  '暗部与对比度': {
    shadows: ['暗部提升 (%)', 0, -50, 50, 1], shadowGuard: ['暗部保护 (%)', 80, 0, 100, 1],
    mids: ['中间调 (%)', 0, -50, 50, 1], contrast: ['全局对比度', 1, .5, 1.5, .01],
    local: ['局部对比度 (%)', 15, 0, 100, 1], detail: ['细节恢复 (%)', 20, 0, 100, 1],
  },
  '色彩': {
    saturation: ['饱和度 (%)', 100, 0, 200, 1], vibrance: ['自然饱和度 (%)', 0, -100, 100, 1],
    desat: ['高光去饱和 (%)', 15, 0, 100, 1], gamut: ['色域扩展 (%)', 0, 0, 100, 1],
    hue: ['色相保护 (%)', 100, 0, 100, 1], compression: ['色域压缩 (%)', 100, 0, 100, 1],
  },
  '场景与游戏界面': {
    adaptive: ['场景自适应', true], percentile: ['峰值百分位 (%)', 99.5, 90, 100, .1],
    smooth: ['平滑时间 (秒)', .6, 0, 5, .1], cut: ['检测镜头切换', true],
    adapt: ['自适应强度 (%)', 60, 0, 100, 1], area: ['大面积高亮保护', true],
    ui: ['保护静态亮色界面（估算）', true], flicker: ['闪烁抑制', true],
  },
  '熟肉字幕': {
    independent: ['独立设置字幕亮度', true], colors: ['保留字幕颜色', true],
    zh: ['中文 (nit)', 203, 80, 500, 1], en: ['英文 (nit)', 203, 80, 500, 1],
    unsung: ['未唱英文 (nit)', 100, 20, 300, 1], outline: ['描边黑位 (nit)', 0, 0, 100, 1],
    glow: ['微光强度 (%)', 100, 0, 200, 1],
  },
  'B站 SDR 亮度补偿': {
    biliEnabled: ['启用亮度补偿', false],
    biliStrength: ['补偿强度 (%)', 75, 0, 100, 1],
    biliDark: ['暗部补偿 (%)', 40, 0, 100, 1],
    biliMid: ['中间调补偿 (%)', 90, 0, 100, 1],
    biliBright: ['高光补偿 (%)', 20, 0, 100, 1],
    biliPeak: ['保护 HDR 峰值', true],
    biliSubs: ['保护字幕亮度', true],
  },
};
const presets = {
  '自然': {}, '游戏增强': { peak: 1000, knee: 80, power: 6, saturation: 105, local: 20, desat: 10 },
  '电影感': { peak: 1000, white: 150, knee: 70, power: 4, saturation: 95, desat: 30, ui: false },
  '极致高光': { peak: 2000, knee: 85, power: 8, saturation: 105, local: 20, desat: 20 },
  '保真': { strength: 0, local: 0, detail: 0, adaptive: false, area: false, ui: false },
};
function settings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('HDR 参数格式错误');
  const result = {};
  for (const group of Object.values(groups)) for (const [key, [label, def, min, max]] of Object.entries(group)) {
    const v = Object.hasOwn(input, key) ? input[key] : def;
    if (typeof v !== typeof def || (typeof def === 'number' && (!Number.isFinite(v) || v < min || v > max)))
      throw Error('HDR 参数超出范围 · ' + label);
    if (key.startsWith('ai') && !Number.isInteger(v)) throw Error('无效的 AI 选项');
    result[key] = v;
  }
  return result;
}
const {compensateBili,pixel,pq,rec2020,luma,clip} = require('./js/hdr-curve.js');

function cube(file, o, expand) {
  const lines = ['LUT_3D_SIZE 33'];
  for (let b=0;b<=32;b++) for (let g=0;g<=32;g++) for (let r=0;r<=32;r++)
    lines.push(pixel([r/32,g/32,b/32], o, expand).map(v=>v.toFixed(8)).join(' '));
  fs.writeFileSync(file, lines.join('\n')+'\n');
}


// Six samples per second, one byte per tile. Only the gain mask is kept on disk.
const W = 64, H = 36, RATE = 6, SIZE = W*H;
function frameMask(frame, prev, o) {
  const hist = new Uint16Array(256), still = new Uint8Array(SIZE), mask = Buffer.alloc(SIZE);
  let bright=0, diff=0;
  for (let i=0;i<SIZE;i++) {
    hist[frame[i]]++;
    if (frame[i]>210) bright++;
    if (prev) diff += Math.abs(frame[i]-prev.frame[i]);
  }
  let top=255, count=0;
  while (top>0 && (count+=hist[top]) <= SIZE*(1-o.percentile/100)) top--;
  const reset = !prev || (o.cut && diff/SIZE>42);
  const weight = reset ? 1 : 1-Math.exp(-1/(RATE*Math.max(o.smooth,o.flicker ? .25 : 0)));
  let gain = o.adaptive ? 1-o.adapt/100*(1-clip((top-140)/110)) : 1;
  if (o.area) gain *= 1-.85*clip((bright/SIZE-.04)/.5);
  for (let i=0;i<SIZE;i++) {
    let k = gain;
    if (o.ui && !reset && Math.abs(frame[i]-prev.frame[i])<6) {
      still[i] = Math.min(12,prev.still[i]+1);
      // Bright, stationary, high-contrast edges are likely HUD, not a semantic UI detector.
      const edge = Math.abs(frame[i]-frame[i%W ? i-1 : i+1]);
      if (frame[i]>150 && edge>30) k *= 1-.9*clip(still[i]/4);
    }
    mask[i] = Math.round(reset ? k*255 : prev.mask[i]+weight*(k*255-prev.mask[i]));
  }
  return {frame,still,mask};
}
async function analyse(ffmpeg, m, o, file, signal, note, seek) {
  signal.throwIfAborted();
  let out = fs.openSync(file, 'wx');
  let prev, tail = Buffer.alloc(0), n=0, err='', writeErr=null, timer;
  try {
    const proc = spawnImpl(ffmpeg, ['-v','error','-nostdin',...seek,'-i',m.path,'-map','0:'+m.vIndex,
      '-vf','fps=6:round=up,scale=64:36:flags=area,format=gray','-f','rawvideo','pipe:1'],
      { windowsHide:true, stdio:['ignore','pipe','pipe'] });
    const stop = () => { try { proc.kill(); } catch {} };
    const watch = () => { clearTimeout(timer); timer=setTimeout(stop,120000); timer.unref?.(); };
    watch();
    signal.addEventListener('abort',stop,{once:true});
    try {
      await new Promise((resolve,reject)=>{
        proc.on('error',reject);
        proc.stderr.on('data',buf=>{ if (err.length<400) err+=buf; });
        proc.stdout.on('data',buf=>{
          if (writeErr) return;
          try {
            watch();
            tail = Buffer.concat([tail,buf]);
            while (tail.length>=SIZE) {
              prev=frameMask(tail.subarray(0,SIZE),prev,o);
              fs.writeSync(out,prev.mask);
              tail=tail.subarray(SIZE);
              if (++n%RATE===1) note('分析 HDR 场景… '+Math.floor(n/RATE)+' s');
            }
          } catch(e) {
            writeErr = e;
            try { proc.stdout.destroy(); } catch {}
            stop();
          }
        });
        proc.on('close',code=>{
          if (writeErr) return reject(writeErr);
          return code===0 && n && !tail.length ? resolve() : reject(Error('HDR 场景分析失败 · '+err));
        });
      });
    } finally { clearTimeout(timer); signal.removeEventListener('abort',stop); }
  } finally {
    if (out >= 0) { const fd = out; out = -1; fs.closeSync(fd); }
  }
}
async function prepare(ffmpeg, media, o, dir, signal, note, seek=[]) {
  if (['smpte2084','arib-std-b67'].includes(media.transfer) || media.primaries==='bt2020')
    throw Error('HDR 上变换仅支持 SDR 片源，请勿二次转换 HDR');
  if (media.width%2 || media.height%2) throw Error('HDR 4:2:0 编码需要偶数宽高');
  if (o.aiEngine) return ai.prepare(ffmpeg,media,o,dir,signal,note,seek,spawnImpl);
  const lut=path.join(dir,'hdr.cube'), base=path.join(dir,'base.cube'), mask=path.join(dir,'gain.gray');
  const dynamic = o.strength>0 && (o.adaptive || o.ui || o.area);
  if (dynamic) await analyse(ffmpeg,media,o,mask,signal,note,seek);
  signal.throwIfAborted();
  cube(lut,o,true);
  if (dynamic) cube(base,o,false);
  return {lut,base,mask:dynamic ? mask : null,o};
}

// All generated filter paths are task-owned. The second input repeats the last mask at EOF.
function filters(h, m, sub, escape) {
  const {o,mask,lut,base}=h;
  const rgb=/rgb|gbr|bgr/.test(m.pixFmt);
  const matrix=rgb?'gbr':({smpte170m:'170m',bt470bg:'470bg'}[m.matrix] || '709');
  const range=rgb || m.range==='pc' || m.pixFmt.startsWith('yuvj') ? 'full':'limited';
  const parts=[];
  if (!o.aiEngine && (o.local || o.detail)) {
    if (rgb) parts.push('format=gbrp16le,zscale=min=gbr:rin=full:m=709:r=full');
    parts.push('format=yuv444p16le');
    if (o.local) parts.push('unsharp=7:7:'+o.local/100);
    if (o.detail) parts.push('unsharp=5:5:'+o.detail/100);
  }
  const sourceMatrix = rgb && parts.length ? '709' : matrix;
  if (rgb && !parts.length) parts.push('format=gbrp16le');
  parts.push('zscale=min='+sourceMatrix+':rin='+range+':m=gbr:r=full,format=gbrpf32le');
  const lookup=f=>'lut3d=file='+escape(f)+':interp=tetrahedral,format=gbrp16le';
  let graph='[0:'+m.vIndex+']'+(mask?'setpts=PTS-STARTPTS,':'')+parts.join(',')+',';
  if (h.stream) graph='[1:v]setsar=1,';
  else if (mask) {
    graph+='split[full][soft];[full]'+lookup(lut)+'[a];[soft]'+lookup(base)+'[b];'+
      '[1:v]scale='+m.width+':'+m.height+':in_range=full:out_range=full:flags=bilinear,format=gbrp16le[weight];'+
      '[b][a][weight]maskedmerge,';
  } else graph+=lookup(lut)+',';
  if (h.trim) graph+='lut1d=file='+escape(h.trim)+':interp=linear,format=gbrp16le,';
  graph+='zscale=min=gbr:rin=full:m=2020_ncl:r=limited:dither=error_diffusion,';
  if (sub) graph+='format=yuv444p10le,setparams=range=limited:colorspace=bt2020nc,'+sub+',';
  graph+='format=yuv420p10le,setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc';
  return graph;
}


// Convert ASS BGR through linear Rec.2020. For active words normalize luminance,
// then bring extreme colors towards white only if a channel exceeds PQ's 10,000 nit limit.
function color(hex, nits, o, target=false, floor=0) {
  const v=parseInt(hex.slice(-6),16);
  let rgb=rec2020(...[0,8,16].map(shift=>((v>>shift & 255)/255)**2.2));
  const y=luma(rgb);
  if (!o.colors || (target && !y)) rgb.fill(target ? 1 : y);
  const gain=target ? nits/(luma(rgb)||1) : nits;
  const max=Math.max(...rgb)*gain;
  const k=max>10000 ? (10000-nits)/(max-nits) : 1;
  return rgb.reverse().map(c=>Math.round(255*pq(Math.max(floor,nits+(gain*c-nits)*k)))
    .toString(16).padStart(2,'0')).join('').toUpperCase();
}

function mapAss(text,o) {
  if (o.biliEnabled && !o.biliSubs) {
    const lift = n => compensateBili(o.independent ? n : o.white, o);
    o = {...o, independent:true, zh:lift(o.zh), en:lift(o.en), unsung:lift(o.unsung)};
  }
  // libass otherwise assumes TV.601 for older scripts and alters colored highlights.
  text = /^YCbCr Matrix\s*:/im.test(text)
    ? text.replace(/^YCbCr Matrix\s*:[^\r\n]*/im,'YCbCr Matrix: None')
    : text.replace(/^\[Script Info\]/im,'[Script Info]\nYCbCr Matrix: None');
  const styles=new Map();
  let fields=[], section='';
  return text.split(/\r?\n/).map(line=>{
    if (/^\[/.test(line)) section=line.toLowerCase();
    if (/^Format:/i.test(line)) fields=line.slice(7).toLowerCase().split(',').map(v=>v.trim());
    const at=k=>fields.indexOf(k);
    if (/^Style:/i.test(line) && section.includes('styles')) {
      const row=line.slice(6).split(',');
      const name=(row[at('name')]||'').trim();
      styles.set(name,(row[at('primarycolour')]||'').match(/[\da-f]{6}(?=&?\s*$)/i)?.[0] || 'FFFFFF');
      for (const [key,n] of [['primarycolour',o.en],['secondarycolour',o.unsung],['outlinecolour',o.white],
        ['tertiarycolour',o.white],['backcolour',o.white]]) {
        const i=at(key);
        if (row[i]) row[i]=row[i].replace(/(&H)([\da-f]{1,8})(&?\s*$)/i,(_,pre,h,suf)=>{
          const padded = h.padStart(6,'0');
          const alpha = padded.length > 6 ? padded.slice(0, padded.length - 6) : '';
          return pre + alpha + color(padded.slice(-6),
            Math.min(o.peak,o.independent?n:o.white),o,false,key==='outlinecolour'?o.outline:0) + suf;
        });
      }
      return 'Style:'+row.join(',');
    }
    if (!/^Dialogue:/i.test(line) || at('text')<0) return line;
    const row=line.slice(9).split(','), index=at('text');
    const body=row.slice(index).join(','), name=(row[at('style')]||'').trim();
    if (!body) return line;
    const en=!/chinese|中文|mandarin|(^|[-_])zh([-_]|$)|^(cn|chi)$/i.test(name)
      && (/english|英文|(^|[-_])en([-_]|$)/i.test(name) || !/[\u3400-\u9fff]/.test(body.replace(/\{[^}]*\}/g,'')));
    const karaoke=en && /\\[kK][fot]?\s*\d/.test(body);
    const spans=en && /\\1?c(?=\\|\})/.test(body);
    const normal=Math.min(o.peak,o.independent ? en?o.en:o.zh : o.white);
    const unlit=Math.min(o.peak,o.independent?o.unsung:o.white);
    const original=styles.get(name)||'FFFFFF';
    const base=color(original,karaoke?o.peak:spans?unlit:normal,o,karaoke||spans);
    const start='{\\1c&H'+base+'&'+(karaoke?'\\2c&H'+color(original,unlit,o,true)+'&':'')+'}';
    const mapped=body.replace(/\{[^{}]*\}/g,(block,pos)=>{
      const lit=karaoke || (spans && /^[^{}]+\{[^{}]*\\1?c(?=\\|\})/.test(body.slice(pos+block.length)));
      const glow=block.replace(/\\([34])a&H([\da-f]{2})&/gi,(_,ch,a)=>{
        const alpha=255-Math.round(clip((1-parseInt(a,16)/255)*o.glow/100)*255);
        return '\\'+ch+'a&H'+alpha.toString(16).padStart(2,'0')+'&';
      });
      return glow.replace(/\\([1234]?)c(?:&H([\da-f]{1,8})&?)?(?=\\|\}|[)])/gi,(tag,ch,h)=>{
        const slot=Number(ch||1);
        if (!h) return slot===1 ? '\\1c&H'+base+'&' : tag;
        const active=slot===1 && lit;
        const n=active?o.peak:slot===2||slot===1&&spans?unlit:normal;
        return '\\'+ch+'c&H'+color(h,Math.min(n,o.peak),o,active || (slot===2&&karaoke),slot===3?o.outline:0)+'&';
      });
    });
    return 'Dialogue:'+row.slice(0,index).join(',')+','+start+mapped;
  }).join('\n');
}

function verify(m) {
  if (m.transfer!=='smpte2084' || m.primaries!=='bt2020' || m.matrix!=='bt2020nc' ||
      m.pixFmt!=='yuv420p10le' || m.range!=='tv') throw Error('HDR 成片自检失败，请检查编码器的 10bit 和 PQ 支持');
}

// Generate a bounded, silent review clip. The reference and scopes are tapped
// before VP9 compression, from the same clock as the external monitor.
async function preview(ffmpeg, ffprobe, source, subtitle, o, at, dir, signal, tools, extraOpts = {}) {
  const m = tools.probeMedia(ffprobe, source);
  if (m.width % 2 || m.height % 2) throw Error('HDR 4:2:0 编码需要偶数宽高');
  const start = Math.min(at, Math.max(0, m.duration - .15));
  const duration = Math.min(3, m.duration > 0 ? m.duration - start : 3);
  const seek = ['-ss', String(start), '-t', String(duration)];
  const fit = (edge) => {
    const scale = Math.min(1, edge / Math.max(m.width, m.height));
    return [m.width,m.height].map(v => Math.max(2, 2*Math.round(v*scale/2)));
  };
  const [w,h] = fit(o.aiEngine>=2 ? 768 : 1280), [sw,sh] = fit(576);
  const media = {...m, width:w, height:h};
  const prepared = await prepare(ffmpeg, media, o, dir, signal, ()=>{}, seek);
  const fontsDir = extraOpts.fontsDir !== undefined
    ? extraOpts.fontsDir
    : (subtitle ? tools.findFontsDir(path.dirname(source), path.dirname(subtitle)) : '');
  const sub = subtitle ? tools.subFilterOpts(tools.prepareSubtitle(subtitle,dir,o).path, fontsDir) : '';
  const offset = Math.round(start*1000000);
  const srtNits = Math.min(o.peak, o.independent ? o.en : o.white);
  const subFilter = sub ? 'setpts=PTS+'+offset+'/1000000/TB,'+sub+
    (/\.(srt|vtt)$/i.test(subtitle) ? ':force_style=PrimaryColour=&H00'+color('FFFFFF',srtNits,o) : '')+
    ',setpts=PTS-STARTPTS' : '';
  const input = '[0:'+m.vIndex+']';
  let graph = filters(prepared, media, subFilter, tools.escapeFilterPath);
  graph = graph.replace('[1:v]scale=', '[1:v]fps=15:round=up,scale=');
  if (prepared.stream) {
    graph=input+'fps=15:round=up,scale='+sw+':'+sh+',format=rgb24[ref];'+graph;
  } else graph = input+'fps=15:round=up,scale='+w+':'+h+':flags=bicubic,setsar=1,split[in][original];'+
    '[original]scale='+sw+':'+sh+',format=rgb24[ref];[in]'+graph.slice(input.length);
  graph+=',fps=15:round=up,split[pq][scope];[scope]zscale=w='+sw+':h='+sh+':min=2020_ncl:rin=limited:m=gbr:r=full,format=gbrp10le[rgb]';
  const out = name => path.join(dir,name);
  const cmd = [ffmpeg,'-v','error','-nostdin',...seek,'-i',source];
  if (prepared.stream) {
    cmd.push(...prepared.stream.format);
    cmd.aiStream=prepared.stream;
  }
  if (prepared.mask) cmd.push('-f','rawvideo','-pixel_format','gray','-video_size','64x36','-framerate','6','-i',prepared.mask);
  cmd.push('-filter_complex_threads','4','-filter_complex',graph,
    '-map','[pq]','-an','-c:v','libvpx-vp9','-profile:v','2','-pix_fmt','yuv420p10le',
    '-deadline','realtime','-cpu-used','6','-row-mt','1','-threads','6','-g','15','-crf','16','-b:v','0',
    '-color_trc','smpte2084','-color_primaries','bt2020','-colorspace','bt2020nc','-color_range','tv',out('preview.webm'),
    '-map','[rgb]','-c:v','rawvideo','-threads','1','-f','rawvideo',out('pq.rgb'),
    '-map','[ref]','-c:v','rawvideo','-threads','1','-f','rawvideo',out('ref.rgb'));
  signal.throwIfAborted();
  const result=await tools.runEncode(cmd,duration,()=>{},signal);
  signal.throwIfAborted();
  if (result.code) throw Error('HDR 预览渲染失败 · '+String(result.error).slice(0,350));
  verify(tools.probeMedia(ffprobe,out('preview.webm')));
  const [video,rgb,ref]=await Promise.all(['preview.webm','pq.rgb','ref.rgb'].map(name=>fs.promises.readFile(out(name))));
  const count=Math.min(rgb.length/(6*sw*sh),ref.length/(3*sw*sh));
  if (!Number.isInteger(count) || !count || count>46) throw Error('预览帧数量异常');
  const info={sw,sh,count,start,duration:m.duration,width:m.width,height:m.height,video:video.length,rgb:count*6*sw*sh};
  return {info,body:Buffer.concat([video,rgb.subarray(0,info.rgb),ref.subarray(0,info.rgb/2)])};
}
module.exports={ai,preview,groups,presets,settings,prepare,filters,mapAss,color,verify,pixel,frameMask,setSpawnImpl};
