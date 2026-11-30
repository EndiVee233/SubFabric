import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isolatedServer } from '../tests/helpers/isolated-server.mjs';
import { launch } from './lib/cdp.mjs';
const id = 'p-collab-browser';
const assId = 'p-collab-browser-ass';
const fixtureAss = fs.readFileSync(new URL('../tests/fixture.ass', import.meta.url), 'utf8');
const studio = await isolatedServer({ prepare(root) {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, name: '本机协作校对验证', duration: 9,
    subtitle: { format: 'srt', file: 'subtitle.srt', name: 'fixture.srt' } }));
  fs.writeFileSync(path.join(dir, 'subtitle.srt'), '1\r\n00:00:01,000 --> 00:00:02,000\r\n第一句\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\n第二句\r\n\r\n3\r\n00:09:55,000 --> 00:10:05,000\r\n跨越十分钟\r\n\r\n4\r\n00:10:10,000 --> 00:10:15,000\r\n区间外\r\n');
  const assDir = path.join(root, 'projects', assId);
  fs.mkdirSync(assDir, { recursive: true });
  fs.writeFileSync(path.join(assDir, 'subtitle.ass'), fixtureAss);
  fs.writeFileSync(path.join(assDir, 'project.json'), JSON.stringify({ id: assId, name: '逐词协作校对验证', duration: 120,
    subtitle: { format: 'ass', file: 'subtitle.ass', name: 'fixture.ass' } }));

}});
async function port() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const value = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return value;
}
const click = (b, selector) => b.eval('document.querySelector(' + JSON.stringify(selector) + ').click()');
async function requestClaim(browser, start, end) {
  await browser.eval('document.querySelector("#claim-start").value=' + JSON.stringify(start) +
    ';document.querySelector("#claim-end").value=' + JSON.stringify(end) + ';document.querySelector("#claim-form").requestSubmit();');
}
const approval = '#claim-list button[data-action="approve"]';
let host, guest, observer;
try {
  host = await launch({ port: await port(), width: 1280, height: 820 });
  await host.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('sf-welcome-v1',JSON.stringify({done:true,vulkan:true}));" });
  await host.goto(studio.origin + '/#/project/' + id);
  await host.waitFor('!document.querySelector("#btn-collab")?.hidden && document.querySelector("#btn-collab")?.checkVisibility()');
  await click(host, '#btn-collab');
  await host.waitFor('document.querySelector("#collab-launch").open');
  const links = await host.eval('[document.querySelector("#collab-host-link").href,document.querySelector("#collab-invite-link").value]');
  assert.ok(links.every(url => url.startsWith('http://127.0.0.1:')));
  await host.goto(links[0]);
  guest = await launch({ port: await port(), width: 1000, height: 800 });
  await guest.goto(links[1]);
  await host.waitFor('document.querySelector("#connection").textContent.includes("主机")');
  await guest.waitFor('document.querySelector("#connection").textContent.includes("成员")');
  assert.equal(await guest.eval('location.hash'), '');
  await click(host, '#cues button[data-id="1"]');
  await host.waitFor('!document.querySelector("#fields").disabled');
  await click(guest, '#cues button[data-id="1"]');
  await guest.waitFor('!document.querySelector("#entry-readonly").hidden && document.querySelector("#fields").disabled');
  await requestClaim(guest, '0:00', '10min');
  await guest.waitFor('document.querySelector("#claim-list").textContent.includes("待审批")');
  assert.equal(await guest.eval('document.querySelector("#fields").disabled'), true, 'pending request stays read-only');
  await host.waitFor('document.querySelector("#claim-list").textContent.includes("0:00 – 10:05")');
  observer = await launch({ port: await port(), width: 780, height: 800 });
  await observer.goto(links[1]);
  await observer.waitFor('document.querySelector("#connection").textContent.includes("成员")');
  await click(host, approval);
  await guest.waitFor('document.querySelector("#range-summary").textContent.includes("仅可修改已获批的区域")');
  await observer.waitFor('Array.from(document.querySelectorAll(".range-mask")).some(node=>node.title.startsWith("0:00 – 10:05") && node.textContent === "您处于只读模式")');
  const glass = await observer.eval('(() => { const style=getComputedStyle(document.querySelector(".range-mask")); return [style.backgroundColor,style.backdropFilter] })()');
  assert.match(glass[0], /^rgba\(0, 0, 0, /);
  assert.match(glass[1], /blur/);
  assert.equal(await guest.eval('document.querySelector(\'#cues button[data-id="4"]\').dataset.readonly'), 'true');
  await click(host, '#cues button[data-id="1"]');
  await host.waitFor('!document.querySelector("#fields").disabled');
  await click(guest, '#cues button[data-id="1"]');
  await guest.waitFor('document.querySelector("#message").textContent.includes("另一位成员")');
  await click(guest, '#cues button[data-id="2"]');
  await guest.waitFor('!document.querySelector("#fields").disabled && document.querySelector("#body").value === "第二句"');
  await host.eval('document.querySelector("#body").value="主机已校对"; document.querySelector("#body").dispatchEvent(new Event("input",{bubbles:true}));');
  await click(host, '#save');
  await guest.waitFor('document.querySelector(\'#cues button[data-id="1"]\').textContent.includes("主机已校对")');
  await guest.eval('document.querySelector("#mode").value="time";document.querySelector("#mode").dispatchEvent(new Event("change")); document.querySelector("#start").value=6;document.querySelector("#end").value=7;document.querySelector("#end").dispatchEvent(new Event("input",{bubbles:true}));');
  await click(guest, '#save');
  await host.waitFor('document.querySelector(\'#cues button[data-id="2"]\').textContent.includes("6.00 – 7.00")');
  await guest.waitFor('!document.querySelector("#undo").disabled');
  await click(guest, '#undo');
  await host.waitFor('document.querySelector(\'#cues button[data-id="2"]\').textContent.includes("4.00 – 5.00")');
  assert.match(await host.eval('document.querySelector(\'#cues button[data-id="1"]\').textContent'), /主机已校对/);
  await guest.waitFor('!document.querySelector("#redo").disabled');
  await guest.eval('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Z",ctrlKey:true,shiftKey:true,cancelable:true}));');
  await host.waitFor('document.querySelector(\'#cues button[data-id="2"]\').textContent.includes("6.00 – 7.00")');
  await guest.waitFor('!document.querySelector("#fields").disabled');

  await guest.eval('document.querySelector("#mode").value="text";document.querySelector("#mode").dispatchEvent(new Event("change"));document.querySelector("#body").value="待恢复输入";document.querySelector("#body").dispatchEvent(new Event("input",{bubbles:true}));');
  assert.equal(await guest.eval('JSON.parse(sessionStorage.getItem("sf-room-recovery")).draft.text'), '待恢复输入');
  await click(host, '#claim-list button[data-action="release"]');
  await guest.waitFor('document.querySelector("#fields").disabled && !document.querySelector("#entry-readonly").hidden');
  assert.equal(await guest.eval('document.querySelector("#undo").disabled && document.querySelector("#history-note").textContent.includes("只读区域")'), true);

  assert.equal(await guest.eval('document.querySelector("#body").value'), '待恢复输入');
  await click(host, '#exit');
  await guest.waitFor('document.querySelector("#connection").textContent.includes("房间已结束")');
  assert.equal(await guest.eval('document.querySelector("#body").value'), '待恢复输入');
  assert.equal(await guest.eval('document.querySelector("#download").hidden'), false);
  const saved=fs.readFileSync(path.join(studio.root, 'projects',id,'subtitle.srt'),'utf8');
  assert.match(saved,/主机已校对/);
  assert.match(saved,/00:00:06,000 --> 00:00:07,000/);
  assert.doesNotMatch(saved,/待恢复输入/);
  await host.goto(studio.origin + '/#/project/' + assId);
  await host.waitFor('!document.querySelector("#btn-collab")?.hidden && document.querySelector("#btn-collab")?.checkVisibility()');
  await click(host, '#btn-collab');
  await host.waitFor('document.querySelector("#collab-launch").open');
  const assLinks = await host.eval('[document.querySelector("#collab-host-link").href,document.querySelector("#collab-invite-link").value]');
  await host.goto(assLinks[0]);
  await guest.goto(assLinks[1]);
  await host.waitFor('document.querySelector("#connection").textContent.includes("主机")');
  await guest.waitFor('document.querySelector("#connection").textContent.includes("成员")');
  await requestClaim(guest, '0:10', '0:15');
  await host.waitFor('!!document.querySelector(\'#claim-list button[data-action="approve"]\')');
  await click(host, approval);
  await guest.waitFor('document.querySelector("#range-summary").textContent.includes("仅可修改已获批的区域")');
  const selector = '#cues button[data-id="' + await guest.eval(
    'Array.from(document.querySelectorAll("#cues button")).find(button=>button.textContent.includes("row1 alpha beta gamma")).dataset.id') + '"]';
  await click(guest, selector);
  await guest.waitFor('!document.querySelector("#fields").disabled && document.querySelector("#word").options.length >= 4');
  await guest.eval('document.querySelector("#mode").value="word";document.querySelector("#mode").dispatchEvent(new Event("change"));document.querySelector("#edge").value="word-end";document.querySelector("#edge").dispatchEvent(new Event("change"));');
  const wordEnd = await guest.eval('Number(document.querySelector("#word-time").value)');
  const revised = Number((wordEnd - 0.1).toFixed(2));
  await guest.eval('document.querySelector("#word-time").value=' + revised +
    ';document.querySelector("#word-time").dispatchEvent(new Event("input",{bubbles:true}));');
  await click(guest, '#save');
  await host.waitFor('document.querySelector("#connection").textContent.includes("版本 1")');
  await guest.waitFor('!document.querySelector("#undo").disabled');
  await click(guest, '#undo');
  await host.waitFor('document.querySelector("#connection").textContent.includes("版本 2")');
  await guest.waitFor('!document.querySelector("#redo").disabled');
  await click(guest, '#redo');
  await host.waitFor('document.querySelector("#connection").textContent.includes("版本 3")');

  await click(guest, '#exit');
  await host.waitFor('!document.querySelector("#exit").disabled');
  await click(host, selector);
  await host.waitFor('!document.querySelector("#fields").disabled && document.querySelector("#word").options.length >= 4');
  await host.eval('document.querySelector("#mode").value="word";document.querySelector("#mode").dispatchEvent(new Event("change"));document.querySelector("#edge").value="word-end";document.querySelector("#edge").dispatchEvent(new Event("change"));');
  assert.ok(Math.abs(await host.eval('Number(document.querySelector("#word-time").value)') - revised) <= 0.01);
  await click(host, '#exit');
  assert.notEqual(fs.readFileSync(path.join(studio.root, 'projects', assId, 'subtitle.ass'), 'utf8'), fixtureAss);
  console.log('Chromium: approval, extension to 10:05, black-glass masking, SRT and ASS undo/redo, member isolation, revocation, and recovery passed.');
} catch (error) {
  console.error('Host:', host?.logs.filter(x=>x.includes('exception')).slice(-5));
  console.error('Guest:', guest?.logs.filter(x=>x.includes('exception')).slice(-5));
  for (const browser of [host, guest]) {
    console.error('Lock responses:', browser?.net.filter(item => item.phase === 'res' && item.url.endsWith('/api/lock')).map(item => item.status));
    console.error('Visible room state:', await browser?.eval('[...document.querySelectorAll("#connection,#message,#range-summary")].map(node=>node.textContent)').catch(() => []));

  }
  throw error;
} finally {
  await host?.close();
  await guest?.close();
  await observer?.close();
  await studio.close();
}
