// No desktop, user profile or project required. Drive the real renderer with a slow receiver.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EditorPanel } from '../editor/js/editor.js';

const rolesTab = {dataset:{tab:'roles'}};
let notesHidden;
const editor = Object.assign(Object.create(EditorPanel.prototype), {
  _tab:'settings', _rolesEnabled:true, _tabBtns:[rolesTab], onDualSidebar(active){ notesHidden = active; }, _applySplitPane(){}, _renderSplitRoles(){},
});
editor.setWorkspaceSplit(true, false);
assert.equal(editor._splitRoles,false);
editor.setWorkspaceSplit(true, true);
assert.equal(editor._splitRoles,true, 'keep the left pane on dual settings');
assert.ok(rolesTab.hidden && notesHidden);
editor._tab = 'logs';
editor._applySplit();
assert.equal(editor._splitRoles,true,'logs keep left roles and notes');
editor.setRolesEnabled(false);
assert.equal(notesHidden,false);
assert.equal(editor.dualColumns,true);
assert.equal(editor._splitRoles,false);
editor.setRolesEnabled(true);
assert.equal(editor._splitRoles,true);
editor.setWorkspaceSplit(true, false);
assert.equal(editor._splitRoles,false, 'exit dual to portrait without resizing');
assert.equal(rolesTab.hidden,false);
assert.equal(notesHidden,false);
assert.equal(editor.dualColumns,false);
editor.setRolesEnabled(false);
assert.equal(editor.dualColumns,false, 'portrait keeps tab navigation');
editor.setWorkspaceSplit(false, true);
assert.equal(editor.dualColumns,false, 'narrow fallback keeps tab navigation');
const visibleBodies = new Set();
editor._tabBtns = ['subs','roles','settings','logs'].map(tab => ({dataset:{tab},classList:{toggle(){}}}));
editor.panelEl = {
  classList:{toggle(){}, contains(){ return true; }},
  querySelector(id) {
    return { classList:{ toggle(_,on){ if (on) visibleBodies.add(id); else visibleBodies.delete(id); } } };
  },
};
editor.setWorkspaceSplit(true,true);
assert.deepEqual([...visibleBodies],['#tab-subs','#tab-settings','#tab-logs']);
assert.ok(editor._tabBtns.every(btn => btn.disabled));
const cues = [{start:1, end:3}];
Object.assign(editor, {
  items:cues, filtered:cues, _mode:'bi', _syncActiveRole(){}, _cardElAt(){}, _render(){},
  _cardTop:()=>400, _cardH:()=>40,
  listEl:{clientHeight:200, scrollTop:50, classList:{add(){},remove(){}}},
});
editor.setPlayingByTime(2,true);
clearTimeout(editor._followFocusTimer);
assert.equal(editor.listEl.scrollTop,320,'visible subtitles follow playback alongside logs');
editor.listEl.clientHeight = 0;
editor.listEl.scrollTop = 50;
editor.setPlayingByTime(2,true);
assert.equal(editor.listEl.scrollTop,50,'zero-height list never scrolls');
editor.listEl.clientHeight = 200;
assert.equal(notesHidden,false);
editor.setRolesEnabled(true);
assert.deepEqual([...visibleBodies],['#tab-logs']);
editor.setPlayingByTime(2,true);
assert.equal(editor.listEl.scrollTop,50,'hidden subtitles do not scroll on the logs tab');
assert.ok(editor._tabBtns.every(btn => !btn.disabled));
assert.equal(notesHidden,true);
assert.doesNotMatch(readFileSync(new URL('../editor/preview.html', import.meta.url),'utf8'),/cursor\s*:\s*none/);
import { initDisplayLayout, timelineLimit } from '../editor/js/display-layout.js';

assert.equal(timelineLimit(802, 86, 40), 716, 'dual screen can exceed 420px');
assert.equal(timelineLimit(606.5, 90.25, 40), 516, 'leave the entire first row visible');
assert.equal(timelineLimit(420, 84, 96), 324, 'reserve a taller tab strip');
assert.equal(timelineLimit(190, 92, 40), 132, 'preserve the timeline minimum');

const app = {dataset:{}, style:{setProperty(k,v){this[k]=v;}}};
const taskbar = {id:'sf-dual-taskbar'}, taskbarRow = {};
const prefs = new Map();
const menu = {setAttribute(){}, add(){}, replaceChildren(){}};
const video = Object.assign(new EventTarget(), {
  currentTime:2.3, paused:true, readyState:4, videoWidth:1280, videoHeight:720,
  getBoundingClientRect:() => ({width:960,height:540}),
});
const worker = new EventTarget();
const panel = {setWorkspaceSplit(value,dual){ this.split = value; this.dual = dual; }};
const frames = new Map(), sent = [], calls = [];
let channel, next = 0, pixels = 'initial';
Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), {
    __sfScreens:{displays:[{id:9,number:2,width:2560,height:1440}]},
    open:url => calls.push(url),
  }),
  innerWidth:780, innerHeight:1300, devicePixelRatio:2,
  document:{
    getElementById:id => ({'app':app,'sf-dual-taskbar':taskbar,'sf-dual-taskbar-row':taskbarRow})[id] || {after(){}},
    createElement:() => menu, querySelectorAll:() => [],
  },
  localStorage:{getItem:key=>prefs.get(key), setItem:(k,v)=>prefs.set(k,v)},
  ResizeObserver:class {
    constructor(fn){this.fn=fn;}
    observe(){this.fn([{borderBoxSize:[{blockSize:33.5}]}]);}
  },
  Option:class {}, MutationObserver:class {observe(){} disconnect(){}},
  requestAnimationFrame:fn => { frames.set(++next, fn); return next; },
  cancelAnimationFrame:id => frames.delete(id),
  BroadcastChannel:class {
    constructor(){ channel = this; }
    postMessage(bitmap){ sent.push(bitmap.content); }
    close(){ this.closed = true; }
  },
  OffscreenCanvas:class {
    constructor(w,h){ assert.deepEqual([w,h],[1920,1080]); this.width=w; this.height=h; }
    getContext(){ return {canvas:this,fillRect(){},drawImage(){},save(){},scale(){},restore(){}}; }
    transferToImageBitmap(){ return {content:pixels,close(){}}; }
  },
});
const tick = time => {
  const callbacks = [...frames.values()];
  frames.clear();
  for (const fn of callbacks) fn(time);
};
function choose(value){ menu.value=value; menu.onchange(); }
initDisplayLayout(panel,video,s=>s,{instance:{worker}},assert.fail);
assert.equal(app.style['--sf-home-height'],'33.5px');
assert.equal(app.dataset.layout,'portrait');
assert.equal(panel.split,true);
innerWidth = 1600;
window.dispatchEvent(new Event('resize'));
assert.equal(app.dataset.layout,undefined);
assert.equal(panel.split,false);
choose('9');
assert.equal(taskbarRow.hidden,false);
assert.equal(taskbar.checked,true);
assert.match(calls[0],/^\/editor\/preview.html#9:[a-f0-9-]{36}:1$/);
const key = calls[0].split(':')[1];
channel.onmessage({data:'ready'});
assert.equal(panel.dual,true);
choose('taskbar');
assert.equal(taskbar.checked,false);
assert.equal(menu.value,'active');
assert.equal(prefs.get(taskbar.id),'0');
assert.equal(calls.at(-1),'/editor/preview.html#taskbar:' + key + ':0');
assert.equal(channel.closed,undefined);
assert.equal(app.dataset.layout,'dual');
tick(10);
for (let i=0;i<60;i++) {
  pixels = 'seek' + i;
  video.dispatchEvent(new Event('seeked'));
  tick(30+i);
}
assert.deepEqual(sent,['initial'], 'no backlog before acknowledgement');
channel.onmessage({data:'drawn'});
tick(120);
assert.equal(sent.at(-1),'seek59');
channel.onmessage({data:'drawn'});
tick(140);
channel.onmessage({data:'drawn'});
worker.dispatchEvent(new Event('message'));
tick(160); // worker can update libass canvas after our first callback
pixels = 'edited while paused';
channel.onmessage({data:'drawn'});
tick(180);
assert.equal(sent.at(-1),pixels);
const stale = channel;
choose('stop');
assert.equal(stale.closed,true);
assert.equal(calls.at(-1),'/editor/preview.html#stop');
assert.equal(app.dataset.layout,undefined);
choose('9');
assert.match(calls.at(-1),/:0$/);
channel.onmessage({data:'ready'});
stale.onmessage({data:'closed'});
assert.equal(app.dataset.layout,'dual');
window.__sfScreens = {key:'',displays:[]};
window.dispatchEvent(new Event('sf-screens'));
assert.equal(channel.closed,true);
assert.equal(frames.size,0);
assert.equal(app.dataset.layout,undefined);
assert.equal(video.currentTime,2.3);
assert.equal(video.paused,true);
console.log('Display layout, backpressure, paused subtitles and session recovery PASS');
