import assert from 'node:assert/strict';
import hdr from '../editor/hdr-export.js';
import { hdrPresetLibrary, validateHdrPreset } from '../editor/js/hdr-studio.js';

let raw = null;
let blocked = false;
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem() { return raw; },
  setItem(_, value) { if (blocked) throw Error('quota'); raw = value; },
} });
const values = hdr.settings({ peak: 850, adaptive: false });
const library = hdrPresetLibrary(hdr);
assert.throws(() => library.save('自然', values));
assert.throws(() => library.remove('保真'));
assert.equal(library.save('  Demo  ', values), 'Demo');
assert.throws(() => library.save('Demo', values));
const [file] = JSON.parse(raw);
assert.deepEqual(validateHdrPreset(hdr, file).values, values);
for (const invalid of [null, {}, { ...file, format: 'unknown' }, { ...file, name: ' ' },
  ...[{ peak: 5000 }, { adaptive: 1 }, { peak: '600' }, { unknown: 2 }].map(patch =>
    ({ ...file, values: { ...values, ...patch } }))]) {
  assert.throws(() => validateHdrPreset(hdr, invalid));
}
const reopened = hdrPresetLibrary(hdr);
assert.deepEqual(reopened.values('Demo'), values);
reopened.save('Game', { ...values, peak: 700 }, 'Demo');
assert.equal(reopened.values('Game').peak, 700);
assert.equal(reopened.values('Demo'), undefined);
blocked = true;
assert.throws(() => reopened.remove('Game'));
assert.deepEqual(reopened.names(), ['Game']);
blocked = false;
reopened.remove('Game');
assert.deepEqual(hdrPresetLibrary(hdr).names(), []);
raw = 'broken';
assert.throws(() => hdrPresetLibrary(hdr).save('Safe', values));
assert.equal(raw, 'broken');
console.log('HDR presets passed');

const legacy = Object.fromEntries(Object.entries(values).filter(([k]) => !k.startsWith('bili') && !k.startsWith('ai')));
assert.equal(Object.keys(legacy).length, 38);
assert.deepEqual(validateHdrPreset(hdr,{...file,values:legacy}).values,values);
assert.throws(() => validateHdrPreset(hdr,{...file,values:{...legacy,biliEnabled:true}}));
assert.throws(() => validateHdrPreset(hdr,{...file,values:{...legacy,extra:1}}));

const previous = {...values};
delete previous.aiStrategy;
assert.deepEqual(validateHdrPreset(hdr,{...file,values:previous}).values,values);
const accelerated = {...values,aiEngine:3,aiDevice:4,aiStrategy:2};
assert.deepEqual(validateHdrPreset(hdr,{...file,values:accelerated}).values,accelerated);
assert.throws(() => validateHdrPreset(hdr,{...file,values:{...accelerated,aiStrategy:1.5}}));
delete previous.aiEngine;
delete previous.aiDevice;
assert.deepEqual(validateHdrPreset(hdr,{...file,values:previous}).values,values);
assert.throws(() => validateHdrPreset(hdr,{...file,values:{...values,aiEngine:1.5}}));
