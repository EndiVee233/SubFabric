/* global require, module, process, __dirname */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { compensateBili, pq } = require('./js/hdr-curve.js');

const engines = ['逆色调映射', 'HDRTVNet++ · 快速 LUT', 'HDRTVNet++ · 动态 AGCM', 'HDRTVNet++ · 联合增强'];
const devices = ['自动', 'Intel GPU', 'CPU', 'Intel NPU（实验）', 'NVIDIA CUDA'];
const strategies = ['标准推理', 'FP16 分块', '动态 LUT · 65³', '动态 LUT · 65³ 快速'];
const modes = ['', 'stripe', 'lut', 'lut-fast'];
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
function accelerated(workerPath) {
  if (!fs.existsSync(workerPath) || !fs.existsSync(cudaPython)) return false;
  if (process.env.SUBFABRIC_HDR_CUDA_PYTHON) return true;
  const packages = path.join(path.dirname(cudaPython), 'Lib', 'site-packages');
  return fs.existsSync(path.join(packages, 'torch', 'lib', 'torch_cuda.dll')) &&
    [packages, path.join(asr, 'runtime-hdr-cuda')].some(p => fs.existsSync(path.join(p, 'onnx', '__init__.py')));
}
function available(workerPath = worker) {
  return models.map((m,i) => !i || (fs.existsSync(python) || (i > 1 && (cudaInstalled() || accelerated(path.join(asr,'hdrtvnet_cuda.py'))))) && [workerPath,modelFile(i)].every(p => fs.existsSync(p)));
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
  const mode = id > 1 && device === 'CUDA' && modes[o.aiStrategy];
  if (mode && !accelerated(path.join(asr, 'hdrtvnet_cuda.py')))
    throw Error('CUDA 加速策略需要安装 CUDA 版 PyTorch 和 ONNX');
  const useCuda = !!mode || (device === 'AUTO' || device === 'CUDA') && cudaInstalled();
  if (device === 'CUDA' && !useCuda) throw Error('缺少 HDRTVNet++ CUDA 运行时');
  const runtime = useCuda ? cudaPython : python;
  if (!fs.existsSync(runtime)) throw Error('缺少 OpenVINO 运行时');
  const {width:w,height:h} = media;
  const lut = path.join(dir, 'ai.cube');
  const command = [runtime,'-I','-B',worker,model,useCuda && device === 'AUTO' ? 'AUTO_CUDA' : device,String(w),String(h),id===1 ? lut : '-'];
  if (mode) command.push(mode);
  note(engines[id] + (id===1 ? '' : ' · ' + devices[o.aiDevice]) + (mode ? ' · ' + strategies[o.aiStrategy] : ''));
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
    let expired = false;
    const timer=setTimeout(() => { expired = true; stop(); },90000);
    signal.addEventListener('abort',stop,{once:true});
    try {
      const error=await task.done;
      signal.throwIfAborted();
      if (expired) throw Error('HDRTVNet++ LUT 生成超时');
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
async function feed(proc, stream, signal) {
  const tasks = [];
  let stopping = false, error = '', pipeTimer;
  function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(pipeTimer);
    for (const {child} of tasks) {
      child.stdout.destroy();
      child.stdin?.destroy();
      if (child.exitCode === null && !child.killed) child.kill();
    }
    proc.stdin.destroy();
  }
  function fail(message) {
    if (stopping) return;
    error = message;
    stop();
    if (!proc.killed) proc.kill();
  }
  function pipeError(e) {
    // Give the receiver a chance to explain EPIPE before forcing shutdown.
    if (!stopping && !pipeTimer) pipeTimer = setTimeout(() => fail(e.message), 1500);
  }
  function stage(command, input) {
    const task = launch(command, [input, 'pipe', 'pipe'], stream.start);
    tasks.push(task);
    task.child.stdout.on('error', pipeError);
    task.child.stdin?.on('error', pipeError);
    task.done.then(message => { if (message) fail(message); });
    return task.child;
  }
  proc.once('error', stop);
  proc.once('exit', stop);
  proc.once('close', stop);
  proc.stdin.on('error', pipeError);
  signal?.addEventListener('abort', stop, {once:true});
  try {
    if (signal?.aborted) stop();
    else {
      const ai = stage(stream.command, 'pipe');
      const decoder = stage(stream.decoder, 'ignore');
      decoder.stdout.pipe(ai.stdin);
      // Only signal encoder EOF after both upstream exit codes are known.
      ai.stdout.pipe(proc.stdin, {end:false});
    }
  } catch (e) {
    fail(e.message);
  }
  await Promise.all(tasks.map(t => t.done));
  if (!stopping && !proc.stdin.destroyed) proc.stdin.end();
  signal?.removeEventListener('abort', stop);
  return error;
}
module.exports={engines,devices,strategies,accelerated,available,prepare,feed};
