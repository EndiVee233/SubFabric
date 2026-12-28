'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Served by /capabilities. [label, default, min, max, step] or [label, boolean].
const groups = {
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
    result[key] = v;
  }
  return result;
}
const clip = x => Math.max(0, Math.min(1, x));
function pq(nits) {
  const v = clip(nits / 10000) ** (2610 / 16384);
  return ((3424 + 2413 * 32 * v) / (4096 + 2392 * 32 * v)) ** (2523 / 32);
}
function rec2020(r, g, b) {
  return [.627404*r + .329283*g + .043313*b, .069097*r + .91954*g + .011363*b,
    .016391*r + .088013*g + .895596*b];
}
const luma = ([r,g,b]) => .2627*r + .678*g + .0593*b;

// LUT input is full-range BT.709 RGB display signal, output is full-range BT.2020 PQ RGB.
// Expand the strongest channel together with the others to avoid shifting saturated lights.
function pixel(rgb, o, expand = true) {
  const s = Math.max(...rgb);
  if (!s) return [0,0,0].map(() => pq(o.black));
  const linear = rgb.map(c => c ** 2.4);
  const base = rec2020(...linear);
  const y = luma(base), x = s ** 2.4;
  const guard = (1-s) ** 4 * o.shadowGuard/100;
  const grade = (1-guard) * (o.exposure + o.mids/50 * 4*s*(1-s) + o.shadows/50 * (1-s)**3);
  const tone = clip(.18 * (x/.18) ** o.contrast * 2**grade);
  const t = clip((s-o.knee/100)/(1-o.knee/100));
  const smooth = t + o.softness/100 * t*(1-t)*(2*t-1);
  const u = smooth ** (1+(o.power-1)*(1-o.gain/110));
  const shoulder = u / (1 + (1-u)*o.protect/50);
  const lift = expand ? shoulder*(1+o.rolloff/100*(1-shoulder)) * o.strength/100 : 0;
  const peak = o.black + (o.white-o.black)*tone + (o.peak-o.white)*lift;
  const sat = o.saturation/100 * (1+o.vibrance/100*Math.min(...rgb)/s) * (1-o.desat/100*lift);
  const delta = base.map((c,i) => (c-y+(linear[i]-c)*o.gamut/100)*sat);
  let scale = 1;
  for (const d of delta) if (d) scale = Math.min(scale, d > 0 ? (x-y)/d : -y/d);
  return delta.map(d => {
    const a = clip((y+d)/x), b = clip((y+d*scale)/x);
    const ratio = a + (b-a)*o.hue/100*o.compression/100;
    return pq(o.black+(peak-o.black)*ratio);
  });
}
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
async function analyse(ffmpeg, m, o, file, signal, note) {
  signal.throwIfAborted();
  const out = fs.openSync(file, 'wx');
  let prev, tail = Buffer.alloc(0), n=0, err='', timer;
  try {
    const proc = spawn(ffmpeg, ['-v','error','-nostdin','-i',m.path,'-map','0:'+m.vIndex,
      '-vf','fps=6:round=up,scale=64:36:flags=area,format=gray','-f','rawvideo','pipe:1'],
      { windowsHide:true, stdio:['ignore','pipe','pipe'] });
    const stop = () => proc.kill();
    const watch = () => { clearTimeout(timer); timer=setTimeout(stop,120000); };
    watch();
    signal.addEventListener('abort',stop,{once:true});
    try {
      await new Promise((resolve,reject)=>{
        proc.on('error',reject);
        proc.stderr.on('data',buf=>{ if (err.length<400) err+=buf; });
        proc.stdout.on('data',buf=>{
          try {
            watch();
            tail = Buffer.concat([tail,buf]);
            while (tail.length>=SIZE) {
              prev=frameMask(tail.subarray(0,SIZE),prev,o);
              fs.writeSync(out,prev.mask);
              tail=tail.subarray(SIZE);
              if (++n%RATE===1) note('分析 HDR 场景… '+Math.floor(n/RATE)+' s');
            }
          } catch(e) { stop(); reject(e); }
        });
        proc.on('close',code=>code===0 && n && !tail.length ? resolve() : reject(Error('HDR 场景分析失败 · '+err)));
      });
    } finally { clearTimeout(timer); signal.removeEventListener('abort',stop); }
  } finally { fs.closeSync(out); }
}
async function prepare(ffmpeg, media, o, dir, signal, note) {
  if (['smpte2084','arib-std-b67'].includes(media.transfer) || media.primaries==='bt2020')
    throw Error('HDR 上变换仅支持 SDR 片源，请勿二次转换 HDR');
  if (media.width%2 || media.height%2) throw Error('HDR 4:2:0 编码需要偶数宽高');
  const lut=path.join(dir,'hdr.cube'), base=path.join(dir,'base.cube'), mask=path.join(dir,'gain.gray');
  const dynamic = o.strength>0 && (o.adaptive || o.ui || o.area);
  if (dynamic) await analyse(ffmpeg,media,o,mask,signal,note);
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
  if (o.local || o.detail) {
    if (rgb) parts.push('format=gbrp16le,zscale=min=gbr:rin=full:m=709:r=full');
    parts.push('format=yuv444p16le');
    if (o.local) parts.push('unsharp=7:7:'+o.local/100);
    if (o.detail) parts.push('unsharp=5:5:'+o.detail/100);
  }
  const sourceMatrix = rgb && parts.length ? '709' : matrix;
  if (rgb && !parts.length) parts.push('format=gbrp16le');
  parts.push('zscale=min='+sourceMatrix+':rin='+range+':m=gbr:r=full,format=gbrpf32le');
  const lookup=f=>'lut3d=file='+escape(f)+':interp=tetrahedral,format=gbrp16le';
  let graph='[0:'+m.vIndex+']'+parts.join(',')+',';
  if (mask) {
    graph+='split[full][soft];[full]'+lookup(lut)+'[a];[soft]'+lookup(base)+'[b];'+
      '[1:v]scale='+m.width+':'+m.height+':in_range=full:out_range=full:flags=bilinear,format=gbrp16le[weight];'+
      '[b][a][weight]maskedmerge,';
  } else graph+=lookup(lut)+',';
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
        if (row[i]) row[i]=row[i].replace(/[\da-f]{6}(?=&?\s*$)/i,h=>color(h,
          Math.min(o.peak,o.independent?n:o.white),o,false,key==='outlinecolour'?o.outline:0));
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
module.exports={groups,presets,settings,prepare,filters,mapAss,color,verify,pixel,frameMask};
