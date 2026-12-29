/* global require, module, process, __dirname */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { compensateBili, pq } = require('./js/hdr-curve.js');

const engines = ['逆色调映射', 'HDRTVNet++ · 快速 LUT', 'HDRTVNet++ · 动态 AGCM', 'HDRTVNet++ · 联合增强'];
const devices = ['自动', 'Intel GPU', 'CPU', 'Intel NPU（实验）', 'NVIDIA CUDA'];
const models = [null,
  ['agcm_stable', 'ca3c243ec17f16d566d544de5039ba4dd1504e608dc449ccb8a6dd506ce71957'],
  ['agcm_dynamic', '4835af1d39f58467ae4734d5009253e93d6eff1d8033e86ca4733f7f2812e2bc'],
  ['ensemble_dynamic', 'c2b4ca6b18f71f5939932b824deb008f7fc054b55a24aa590ce07744c2f11636'],
];
const asr = path.resolve(__dirname, '../asr');
const python = process.env.SUBFABRIC_HDR_PYTHON || path.join(asr, 'runtime-whisper-npu', 'python.exe');
const cudaPython = process.env.SUBFABRIC_HDR_CUDA_PYTHON || path.join(asr, 'runtime-python', 'python.exe');
function cudaInstalled() {
  return fs.existsSync(cudaPython) && (Boolean(process.env.SUBFABRIC_HDR_CUDA_PYTHON) ||
    fs.existsSync(path.join(asr, 'runtime-hdr-cuda', 'onnxruntime', 'capi', 'onnxruntime_providers_cuda.dll')));
}
const modelDir = process.env.SUBFABRIC_HDR_MODELS || path.join(asr, 'models', 'hdrtvnetpp');
const worker = path.join(asr, 'hdrtvnet.py');
const modelFile = i => path.join(modelDir, 'hdrtvnetpp_' + models[i][0] + '.onnx');
function available(workerPath = worker) {
  return models.map((m,i) => !i || (fs.existsSync(python) || (i > 1 && cudaInstalled())) && [workerPath,modelFile(i)].every(p => fs.existsSync(p)));
}

function launch(command, stdio, start = spawn) {
  const child = start(command[0], command.slice(1), { windowsHide:true, stdio });
  let msg = '';
  child.stderr.on('data', b => { msg = (msg + b.toString()).slice(-1600); });
  const done = new Promise(resolve => {
    child.on('error', e => { msg = e.message; });
    child.on('close', code => resolve(code === 0 ? '' : msg.trim() || 'HDRTVNet++ 进程异常退出'));
  });
  return { child, done };
}

async function prepare(ffmpeg, media, o, dir, signal, note, seek, start) {
  signal.throwIfAborted();
  const id = o.aiEngine;
  if (!available()[id]) throw Error('缺少 HDRTVNet++ 模型或 OpenVINO 运行时');
  const model = modelFile(id);
  if (crypto.createHash('sha256').update(fs.readFileSync(model)).digest('hex') !== models[id][1])
    throw Error('HDRTVNet++ 模型校验失败');
  const device = id === 1 ? 'CPU' : ['AUTO','GPU','CPU','NPU','CUDA'][o.aiDevice];
  const useCuda = (device === 'AUTO' || device === 'CUDA') && cudaInstalled();
  if (device === 'CUDA' && !useCuda) throw Error('缺少 HDRTVNet++ CUDA 运行时');
  const runtime = useCuda ? cudaPython : python;
  if (!fs.existsSync(runtime)) throw Error('缺少 OpenVINO 运行时');
  const {width:w,height:h} = media;
  const lut = path.join(dir, 'ai.cube');
  const command = [runtime,'-I','-B',worker,model,useCuda && device === 'AUTO' ? 'AUTO_CUDA' : device,String(w),String(h),id===1 ? lut : '-'];
  note(engines[id] + (id===1 ? '' : ' · ' + devices[o.aiDevice]));
  // The network already returns BT.2020 PQ. Only apply output trim and peak limiting.
  const trim = path.join(dir,'trim.cube');
  const rows = ['LUT_1D_SIZE 4096'];
  for (let i=0; i<4096; i++) {
    const v=(i/4095)**(32/2523);
    const n=10000*(Math.max(0,v-3424/4096)/(2413/128-2392/128*v))**(16384/2610);
    const code=pq(Math.min(o.peak,compensateBili(n*2**o.exposure,o))).toFixed(8);
    rows.push([code,code,code].join(' '));
  }
  fs.writeFileSync(trim,rows.join('\n')+'\n');
  if (id===1) {
    const task=launch(command,['ignore','ignore','pipe'],start);
    const stop=()=>task.child.kill();
    const timer=setTimeout(stop,90000);
    signal.addEventListener('abort',stop,{once:true});
    try {
      const error=await task.done;
      signal.throwIfAborted();
      if (error) throw Error('HDRTVNet++ LUT · '+error);
    } finally { clearTimeout(timer); signal.removeEventListener('abort',stop); }
    return {lut,trim,o};
  }
  const preview=seek.length>0;
  const rate=preview?'15':media.frameRate;
  if (!rate || !(media.fps>0)) throw Error('AI 上变换无法确定源帧率');
  const format=['-f','rawvideo','-pix_fmt','gbrp16le','-video_size',w+'x'+h,'-framerate',rate,'-i','pipe:0'];
  const matrix=({smpte170m:'170m',bt470bg:'470bg'})[media.matrix] || '709';
  const rgb=/rgb|gbr|bgr/.test(media.pixFmt);
  const range=rgb || media.range==='pc' || media.pixFmt.startsWith('yuvj')?'full':'limited';
  const vf=(preview?'fps=15:round=up,scale='+w+':'+h+':flags=bicubic,':'fps='+rate+',')+
    (rgb?'format=gbrp16le':'zscale=min='+matrix+':rin='+range+':m=gbr:r=full,format=gbrp16le');
  const decoder=[ffmpeg,'-v','error','-nostdin',...seek,'-i',media.path,'-map','0:'+media.vIndex,'-an','-vf',vf,'-f','rawvideo','pipe:1'];
  return {o,trim,stream:{format,decoder,command,start}};
}

// Each stage is a direct child so cancel/timeout can stop all three without a shell.
function feed(proc, stream) {
  const ai=launch(stream.command,['pipe','pipe','pipe'],stream.start);
  const decoder=launch(stream.decoder,['ignore','pipe','pipe'],stream.start);
  const stop=()=>{ decoder.child.kill(); ai.child.kill(); };
  const fail=()=>{ stop(); proc.kill(); };
  let error='';
  for (const task of [ai,decoder]) task.done.then(e=>{ if(e){ error ||= e; fail(); } });
  for (const pipe of [ai.child.stdin,proc.stdin]) pipe.on('error',()=>{});
  decoder.child.stdout.pipe(ai.child.stdin);
  ai.child.stdout.pipe(proc.stdin);
  proc.once('close',stop);
  return Promise.all([ai.done,decoder.done]).then(()=>error);
}
module.exports={engines,devices,available,prepare,feed};
