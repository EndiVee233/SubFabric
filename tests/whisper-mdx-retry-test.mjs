import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fasterWhisper = require('../editor/faster-whisper.js');
const source = fs.readFileSync(new URL('../editor/server.js', import.meta.url), 'utf8');
const begin = source.indexOf('async function runFasterWhisper(');
const end = source.indexOf('/* ── 全模型速度测试', begin);
assert.ok(begin >= 0 && end > begin);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subfabric-whisper-mdx-test-'));
const input = path.join(root, 'samples.wav');
const model = path.join(root, 'faster-whisper-large-v2');
const options = '--ff_vocal_extract --mdx_chunk --voc_device';

function wav(filename, whole = true) {
  const audio = Buffer.alloc(64);
  audio.write('RIFF');
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVE', 8);
  fs.writeFileSync(filename, whole ? audio : audio.subarray(0, 48));
}

const trace = 'Traceback (most recent call last):\n  File "faster_whisper\\mdx_infer.py", line 200, in demix_base\n'
  + 'onnxruntime.capi.onnxruntime_pybind11_state.RuntimeException\n';
function worker({args, make, fail = true}) {
  const p = new EventEmitter();
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.finish = code => {
    if (p.finished) return;
    p.finished = true;
    p.emit('close', code);
  };
  queueMicrotask(() => {
    if (p.finished) return;
    if (args.includes('--ff_dump')) {
      wav(args[0] + '_mdx1.wav');
      wav(args[0] + '_dump.wav', false);
    }
    // A failed CUDA separator can already have produced data and may exit successfully.
    make(p);
    if (fail && !args.includes('cpu')) {
      p.stderr.emit('data', trace.slice(0, 80));
      p.stderr.emit('data', trace.slice(80));
      p.finish(0);
    }
  });
  return p;
}

try {
  wav(input);
  const calls = [], logs = [];
  let fail = true;
  const ctx = vm.createContext({
    fs,os,path,Buffer,process,Date,fasterWhisper,setTimeout,clearTimeout,setInterval,clearInterval,
    FASTER_WHISPER_RUNTIME:{dir:root},
    fasterWhisperRuntimeOk:()=>true, fasterWhisperCli:()=> 'fixture-xxl',
    fasterWhisperHelp:async()=>options,
    modelDirFor:()=>model, modelById:()=>({}), dirHasModelFile:()=>true,
    killProc:p=>queueMicrotask(()=>p.finish(137)),
    spawn(_exe,args) {
      calls.push(args);
      return worker({args,fail,make(p) {
        if (!args.includes('--ff_dump')) {
          const name=path.basename(args[0],'.wav');
          const dest=path.join(args[args.indexOf('--output_dir')+1],name+'.json');
          fs.writeFileSync(dest,JSON.stringify({segments:[{text:'Verified words.',start:0,end:1}]}));
          if (!fail || args.includes('cpu')) p.finish(0);
          return;
        }
        if (!fail || args.includes('cpu')) {
          p.stdout.emit('data','Filtered audio is dumped to ');
          // Keep the partial file alive for a poll. It must not trigger termination.
          setTimeout(() => {
            if (p.finished) return;
            wav(args[0] + '_dump.wav');
            p.stdout.emit('data','the final dump.\n');
          }, 290);
        }
      }});
    },
  });
  vm.runInContext(source.slice(begin,end)+'\nglobalThis.run=runFasterWhisper; globalThis.prepare=prepareWhisperxMdxAudio;',ctx);
  const record = { onLog: m=>logs.push(m), mdxState: {} };

  const xxl = await ctx.run(input,model,null,record);
  assert.equal(xxl.segments[0].text,'Verified words.');
  assert.equal(calls.length,3);
  assert.ok(calls[1].includes('--mdx_chunk') && calls[1].includes('5'));
  assert.ok(calls[2].includes('--voc_device') && calls[2].includes('cpu'));
  assert.ok(!calls[2].includes('--device'),'ASR device stays with the CUDA runtime');
  assert.equal(logs.length,2);
  assert.ok(logs.every(log=>log.includes('RuntimeException')));
  assert.equal(fs.readdirSync(root).filter(name=>name.startsWith('.fw-out-')).length,0);

  calls.length=0;
  await ctx.run(input,model,null,record);
  assert.equal(calls.length,1);
  assert.ok(calls[0].includes('cpu'),'later slices reuse the working separator');

  calls.length=0;
  const prepared = await ctx.prepare(input,model,null,{ ...record, mdxState: {} });
  assert.ok(prepared.audio.endsWith('_dump.wav'));
  assert.equal(fs.statSync(prepared.audio).size,64);
  assert.equal(calls.length,3);
  assert.equal(fs.readdirSync(root).filter(name=>name.startsWith('.whisperx-mdx-')).length,1);
  prepared.cleanup();
  assert.equal(fs.readdirSync(root).filter(name=>name.startsWith('.whisperx-mdx-')).length,0);
  assert.equal(fs.statSync(input).size,64);

  calls.length=0;
  fail=false;
  await ctx.run(input,model,null,{vocalExtract:false});
  assert.equal(calls.length,1);
  assert.ok(!calls[0].includes('--ff_vocal_extract'));

  calls.length=0;
  const ctl = new AbortController();
  const cancelled=ctx.prepare(input,model,null,{signal:ctl.signal,register:()=>ctl.abort()});
  await assert.rejects(cancelled,{name:'AbortError'});
  assert.equal(calls.length,1);
  assert.equal(fs.readdirSync(root).filter(name=>name.startsWith('.whisperx-mdx-')).length,0);
  const oldFlags = [];
  await fasterWhisper.retryMdx('--mdx_device', async args=>{
    oldFlags.push(args);
    if (!args.length) throw Object.assign(new Error('MDX'),{code:'MDX_RUNTIME'});
  });
  assert.deepEqual(oldFlags,[[],['--mdx_device','cpu']]);
  let unrelated=0;
  await assert.rejects(fasterWhisper.retryMdx(options,async()=>{
    unrelated++;
    throw new Error('ASR decoder out of memory');
  }),/decoder out of memory/);
  assert.equal(unrelated,1);
  console.log('Whisper MDX recovery: swallowed failures, legacy CPU flag, partial WAV, cancellation and unrelated errors verified');
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
