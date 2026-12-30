import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const hdr = require('../editor/hdr-export.js');
assert.equal(hdr.settings().aiEngine, 0);
assert.equal(hdr.ai.available()[0], true);
assert.equal(hdr.ai.engines.length, 4);
assert.equal(hdr.ai.devices[4], 'NVIDIA CUDA');
assert.equal(hdr.settings({aiDevice:4}).aiDevice, 4);
assert.equal(hdr.settings().aiDevice, 0);
assert.equal(hdr.settings().aiStrategy, 0);
for (const key of ['aiEngine', 'aiDevice', 'aiStrategy']) {
  for (const value of [-1, key === 'aiDevice' ? 5 : 4, 1.5, '1', true]) assert.throws(() => hdr.settings({[key]:value}));
  for (const value of [0,1,2,3]) assert.equal(hdr.settings({[key]:value})[key], value);
}
const command = [process.execPath, '-e', 'process.stdin.pipe(process.stdout)'];
for (const code of [0,1]) {
  const sink = spawn(command[0], command.slice(1));
  let output = '';
  sink.stdout.on('data', b => { output += b; });
  const closed = new Promise(resolve => sink.once('close',resolve));
  const decoder = [process.execPath,'-e',code ? 'console.error("bad frame");process.exit(1)' : 'process.stdout.write("frame")'];
  const result = await hdr.ai.feed(sink,{command,decoder});
  await closed;
  if (code) assert.match(result,/bad frame/);
  else {
    assert.equal(result, '');
    assert.equal(output, 'frame');
  }
}
// Cancelling the export must release both upstream children, even without a frame.
{
  const ctl = new AbortController();
  const sink = spawn(command[0], command.slice(1));
  const closed = new Promise(resolve => sink.once('close', resolve));
  const children = [];
  const start = (...args) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  };
  const decoder = [process.execPath, '-e', 'setTimeout(()=>{}, 5000)'];
  const pending = hdr.ai.feed(sink, {command, decoder, start}, ctl.signal);
  ctl.abort();
  sink.kill();
  assert.equal(await pending, '');
  await closed;
  assert.equal(children.length, 2);
  assert.ok(children.every(child => child.killed));
}
console.log('HDRTVNet++ settings and streaming passed');
