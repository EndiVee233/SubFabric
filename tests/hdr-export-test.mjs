import assert from 'node:assert/strict';
import hdr from '../editor/hdr-export.js';
import hardsub from '../editor/hardsub.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ass-font-'));
try {
  const source = path.join(dir, 'original.ass');
  const sample = [
    '[V4+ Styles]', 'Format: Name, Fontname, Fontsize',
    'Style: Default,霞鶩文楷 Medium,53', 'Style: Other,霞鶩文楷等宽,42',
    '[Events]', 'Format: Style, Text',
    'Dialogue: Default,{\\fn霞鶩文楷 Medium\\b1}Hey{\\fn} 霞鶩文楷 Medium',
  ].join('\r\n');
  fs.writeFileSync(source, sample);
  for (const settings of [undefined, hdr.settings({})]) {
    const prepared = fs.readFileSync(hardsub.prepareSubtitle(source, dir, settings).path, 'utf8');
    assert.ok(prepared.includes('Style: Default,LXGW WenKai Medium,53'));
    assert.ok(prepared.includes('Style: Other,霞鶩文楷等宽,42'));
    assert.ok(prepared.includes('{\\fnLXGW WenKai Medium\\b1}Hey{\\fn} 霞鶩文楷 Medium'));
    assert.equal(fs.readFileSync(source, 'utf8'), sample);
  }
} finally {
  fs.rmSync(dir, { recursive:true, force:true });
}

function nits(pq) {
  const v = pq ** (32 / 2523);
  return 1e4 * (Math.max(0, v - 3424/4096) / (2413/128 - 2392/128*v)) ** (16384/2610);
}
const options = hdr.settings({ peak:1000 });
for (const values of Object.values(hdr.presets)) {
  const o=hdr.settings(values);
  let previous=0;
  for(let i=0;i<=255;i++){
    const signal=hdr.pixel(Array(3).fill(i/255),o)[0];
    assert.ok(signal>=previous && signal<=1);
    previous=signal;
  }
  assert.ok(Math.abs(nits(previous)-(o.strength?o.peak:o.white))<.1);
}
for(const bad of [{peak:0},{peak:'600'},{area:1},{knee:100},{white:NaN},[]])
  assert.throws(()=>hdr.settings(bad));
for(const hex of ['FF0000','00FF00','0000FF','FFFFFF','000000']) {
  const rgb=hdr.color(hex,1000,options,true).match(/../g).reverse().map(h=>nits(parseInt(h,16)/255));
  assert.ok(Math.abs(.2627*rgb[0]+.678*rgb[1]+.0593*rgb[2]-1000)<25);
}
const ass = String.raw`[V4+ Styles]
Format: Name, PrimaryColour, SecondaryColour
Style: Default,&H00FFFFFF,&H00AAAAAA
[Events]
Format: Style, Text
Dialogue: Default,{\1c&HFFFFFF&\2c&HAAAAAA&}{\k20}One {\kf30}two
Dialogue: Default,{\pos(50,20)}{\c&HFFFFFF&\4c&HFFFF00&\blur3}one{\c\4c\blur} two
Dialogue: Chinese,{\c&HFFFFFF&}中文{\c}
Dialogue: Default,{\c&HFFFFFF&}Speaker name`;
const [,k,span,zh,role]=hdr.mapAss(ass,options).split('Dialogue:');
assert.ok(k.includes('\\1c&HC0C0C0&\\2c&H828282&') && k.includes('\\kf30'));
assert.ok(span.includes('\\c&HC0C0C0&') && span.includes('\\blur3'));
assert.ok(!zh.includes('C0C0C0') && !role.includes('C0C0C0'));
const field = new Uint8Array(64*36).fill(255);
const white=hdr.frameMask(field,null,options);
assert.ok(white.mask[0]<60);
const next=field.slice();
next.fill(50,70);
assert.equal(hdr.frameMask(next,white,options).mask[0],255);
await assert.rejects(hdr.prepare('',{transfer:'smpte2084'},options),/SDR/);
assert.throws(()=>hdr.verify({pixFmt:'yuv420p'}));
console.log('HDR curves, parameter bounds, color, karaoke, masks and metadata passed');
