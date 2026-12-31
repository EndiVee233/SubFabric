import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {isolatedServer} from './helpers/isolated-server.mjs';

const server=await isolatedServer();
try {
  const dir=path.join(server.root,'projects','ocr');
  fs.mkdirSync(dir,{recursive:true});
  const video=path.join(dir,'sample.mp4');
  fs.writeFileSync(video,'fixture');
  fs.writeFileSync(path.join(dir,'project.json'),JSON.stringify({video:{path:video}}));
  const url='/api/projects/ocr/scenes/';
  const send=(name,data)=>server.call(url+name,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const valid={start:0,end:15,step:.5,region:[0,0,1,1]};
  for(const invalid of [{start:-1},{end:0},{step:0},{region:[0,0,2,1]},{region:[.5,0,.5,1]}]){
    assert.equal((await send('scan',{...valid,...invalid})).status,400);
  }
  for(const targets of [[],[{at:-1,q:[]}],[{at:1,q:[[0,0],[1,1],[0,1],[1,0]]}]]){
    assert.equal((await send('erase',{targets})).status,400);
  }
  assert.equal((await server.call(url+'scan')).status,405);
  assert.equal((await server.call('/editor/js/scene-ai.js')).status,200);
  assert.equal(fs.readFileSync(video,'utf8'),'fixture');
  assert.equal(fs.existsSync(path.join(dir,'scenes.json')),false);
} finally {await server.close();}
console.log('scene-ai-test: ok');
