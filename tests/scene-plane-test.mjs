import assert from 'node:assert/strict';
import { isolatedServer } from './helpers/isolated-server.mjs';
import { atTime, insertKey, convex, projection } from '../editor/js/scene-plane.js';
import fs from 'node:fs';
import path from 'node:path';

const q=[[.1,.2],[.8,.1],[.9,.7],[.2,.8]];
assert.ok(convex(q));
assert.ok(!convex([q[0],q[2],q[1],q[3]]));
const p=[[.12,.3],[.69,.15],[.9,.8],[.28,.88]];
const scene={start:0,end:2,text:'告示牌',keys:[],texture:'data:image/png;base64,AA=='};
insertKey(scene,2,p);
insertKey(scene,0,q);
insertKey(scene,0,q);
assert.equal(scene.keys.length,2);
assert.deepEqual(atTime(scene.keys,-1),q);
assert.deepEqual(atTime(scene.keys,3),p);
assert.ok(Math.abs(atTime(scene.keys,1)[0][0]-.11)<1e-7);
const m=projection(p,640,360).slice(9,-1).split(',').map(Number);
for(const [i,[x,y]] of [[0,0],[640,0],[640,360],[0,360]].entries()){
  const z=m[3]*x+m[7]*y+1;
  assert.ok(Math.abs((m[0]*x+m[4]*y+m[12])/z/640-p[i][0])<1e-7);
  assert.ok(Math.abs((m[1]*x+m[5]*y+m[13])/z/360-p[i][1])<1e-7);
}

const server=await isolatedServer();
try {
  const dir=path.join(server.root,'projects','plane');
  fs.mkdirSync(dir,{recursive:true});
  const video=path.join(dir,'video.mp4');
  fs.writeFileSync(video,'fixture');
  fs.writeFileSync(path.join(dir,'project.json'),JSON.stringify({video:{path:video}}));
  const api='/api/projects/plane/scenes';
  const post=(data,suffix='')=>server.call(api+suffix,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const payload={revision:0,scenes:[scene]};
  assert.equal((await post(payload)).status,200);
  assert.equal((await post(payload)).status,400);
  assert.deepEqual(await (await server.call(api)).json(),{revision:1,scenes:[scene]});
  assert.equal((await post({revision:1,scenes:[{...scene,end:-1}]})).status,400);
  assert.equal((await post({start:0,end:130,at:1,q},'/track')).status,400);
  assert.equal((await post({start:0,end:10,at:1,q:[]},'/track')).status,400);
  assert.equal((await post({revision:1,scenes:[]})).status,200);
} finally {await server.close();}
console.log('scene-plane-test: ok');
