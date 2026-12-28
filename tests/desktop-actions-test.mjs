import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../editor/js/main.js', import.meta.url), 'utf8');
const start = source.indexOf("if (btnExportPack) btnExportPack.addEventListener('click'");
const end = source.indexOf('function advOpen()', start);
assert.ok(start > 0 && end > start);

for (const scenario of ['saved', 'conflict', 'changed']) {
  const events = [];
  const state = { project: { id: 'demo' } };
  const button = {
    disabled: false, textContent: '导出项目包',
    addEventListener(name, action) { assert.equal(name, 'click'); this.click = action; },
  };
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  vm.runInNewContext(source.slice(start, end), {
    state, btnExportPack: button,
    panel: { commitEdit() { events.push('edit'); } },
    Projects: { async flushSave() {
      events.push('flush');
      await gate;
      if (scenario === 'conflict') throw new Error('conflict');
      if (scenario === 'changed') state.project = { id: 'other' };
    } },
    async fetch(url) {
      events.push(url);
      return { ok: false, json: async () => ({ error: 'test' }) };
    },
    toast() {},
  });
  const pending = button.click();
  assert.deepEqual(events, ['edit', 'flush']);
  assert.equal(button.disabled, true);
  resume();
  await pending;
  assert.deepEqual(events, scenario === 'saved'
    ? ['edit', 'flush', '/api/projects/demo/export-pack'] : ['edit', 'flush']);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '导出项目包');
}
console.log('Project pack waits for edits, aborts on conflict or project change, and restores the button.');
