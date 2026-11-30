import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createSocket } from 'node:dgram';
import { isolatedServer } from '../tests/helpers/isolated-server.mjs';
import { launch } from './lib/cdp.mjs';

const { adapters } = createRequire(import.meta.url)('../editor/collab-discovery.js');
const interfaces = adapters();
const adapter = interfaces.find(item => item.address.startsWith('192.168.')) || interfaces[0];
if (!adapter) throw new Error('A private IPv4 interface is required');
const udp = createSocket('udp4');
await new Promise(resolve => udp.bind(0, resolve));
const env = { SUBFABRIC_TEST_MODE: '1', SUBFABRIC_COLLAB_DISCOVERY_PORT: String(udp.address().port) };
await new Promise(resolve => udp.close(resolve));
const id = 'p-collab-lan-browser';
const studio = await isolatedServer({ env, prepare(root) {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, name: '局域网草稿', duration: 10,
    subtitle: { format: 'srt', file: 'subtitle.srt', name: 'fixture.srt' } }));
  fs.writeFileSync(path.join(dir, 'subtitle.srt'), '1\n00:00:01,000 --> 00:00:02,000\n局域网原文\n');
}});
async function openBrowser(server) {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const browser = await launch({ port, width: 1280, height: 860 });
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source:
    "localStorage.setItem('sf-welcome-v1', JSON.stringify({done:true,vulkan:true}));" });
  await browser.goto(server.origin + '/#/home');
  return browser;
}
const click = (b, css) => b.eval('document.querySelector(' + JSON.stringify(css) + ').click()');
let peer, admin, guest;
try {
  peer = await isolatedServer({ env });
  admin = await openBrowser(studio);
  guest = await openBrowser(peer);
  const portal = '#sf-nav [data-route=collaboration]';
  for (const browser of [admin, guest]) {
    await browser.waitFor('document.querySelector("#home-view")?.checkVisibility()');
    assert.equal(await browser.eval('document.querySelector("#sf-nav [data-route=home]").nextElementSibling.textContent.trim()'), '共同协作');
    await click(browser, portal);
    await browser.waitFor('document.querySelector("#collab-view").checkVisibility()');
  }
  await admin.waitFor('!document.querySelector("#collab-create").disabled');
  await admin.eval('document.querySelector("#collab-host-project").value=' + JSON.stringify(id) +
    ';document.querySelector("#collab-host-name").value="局域网验收";document.querySelector("#collab-host-network").value=' +
    JSON.stringify(adapter.address) + ';document.querySelector("#collab-host-form").requestSubmit();');
  await admin.waitFor('!document.querySelector("#collab-active").hidden');
  const hostLink = await admin.eval('document.querySelector("#collab-open-active").href');
  assert.equal(new URL(hostLink).hostname, adapter.address);
  await guest.waitFor('!document.querySelector("#collab-scan").disabled');
  await click(guest, '#collab-scan');
  await guest.waitFor('Array.from(document.querySelectorAll("#collab-results li")).some(node=>node.textContent.includes("局域网验收"))');
  const joinLink = await guest.eval('document.querySelector("#collab-results a").href');
  assert.equal(new URL(joinLink).hostname, adapter.address);
  assert.equal(new URL(joinLink).hash, '');
  await admin.goto(hostLink);
  await guest.goto(joinLink);
  await guest.waitFor('!document.querySelector("#join-panel").hidden');
  await guest.eval('document.querySelector("#join-name").value="校对测试";document.querySelector("#join-form").requestSubmit();');
  await guest.waitFor('document.querySelector("#join-status").textContent.includes("等待管理员")');
  assert.equal(await guest.eval('document.querySelector("#room-work").hidden'), true);
  await admin.waitFor('document.querySelector("#join-requests").textContent.includes("校对测试")');
  await click(admin, '#join-requests [data-action=approve]');
  await guest.waitFor('document.querySelector("#connection").textContent.includes("成员")');
  await guest.waitFor('document.querySelector("#range-summary").textContent.includes("只读模式")');
  await guest.eval('document.querySelector("#claim-start").value="0:00";document.querySelector("#claim-end").value="0:03";document.querySelector("#claim-form").requestSubmit();');
  await admin.waitFor('document.querySelector("#claim-list").textContent.includes("校对测试")');
  await click(admin, '#claim-list [data-action=approve]');
  await guest.waitFor('document.querySelector("#range-summary").textContent.includes("仅可修改已获批")');
  await click(guest, '#cues button');
  await guest.waitFor('!document.querySelector("#fields").disabled');
  await guest.eval('document.querySelector("#body").value="局域网已校对";document.querySelector("#body").dispatchEvent(new Event("input",{bubbles:true}));');
  await click(guest, '#save');
  await admin.waitFor('document.querySelector("#cues").textContent.includes("局域网已校对")');
  await guest.waitFor('!document.querySelector("#undo").disabled');
  await click(guest, '#undo');
  await admin.waitFor('document.querySelector("#cues").textContent.includes("局域网原文")');
  await click(admin, '#exit');
  await guest.waitFor('document.querySelector("#connection").textContent.includes("房间已结束")');
  console.log('Chromium: sidebar, create, cross-instance UDP discovery, join approval, claim, edit and undo over private HTTP passed.');
} catch (err) {
  for (const browser of [admin, guest]) {
    console.error(browser?.logs.filter(line => line.includes('[exception]')).slice(-4));
  }
  throw err;
} finally {
  await admin?.close();
  await guest?.close();
  await peer?.close();
  await studio.close();
}
