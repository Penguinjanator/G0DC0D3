#!/usr/bin/env node
// Deterministic driver smoke, not an LLM benchmark. Uses only a disposable local
// site and ephemeral profiles; no real accounts, search traffic, or credentials.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';

const page = `<!doctype html><html><head><title>Browser workflow fixture</title>
<style>body{font:16px system-ui;padding:24px}button,input,select{padding:10px;margin:8px}dialog{max-width:80vw}#scroller{height:160px;overflow:auto;border:1px solid}#spacer{height:900px}</style></head><body>
<h1>Disposable workshop</h1><p>No real orders or accounts.</p>
<form id="search"><label for="query">Find a kit</label><input id="query"><button>Search</button></form>
<section id="results"></section><p id="cart">Cart empty</p>
<dialog id="details"><h2>Kit details</h2><label for="quantity">Quantity</label><input id="quantity" type="number" value="1"><button id="add">Add to cart</button></dialog>
<label for="shipping">Delivery</label><select id="shipping"><option value="pickup">Pickup</option><option value="post">Post</option></select>
<label><input id="terms" type="checkbox">Fixture agreement</label><button id="finish" disabled>Finish fixture</button><output id="receipt"></output>
<div id="cards"><button id="alpha">Alpha</button><button id="beta">Beta</button></div><button id="reorder">Reorder cards</button><output id="picked"></output>
<div id="shadow"></div><button id="route">Open detail route</button><output id="routeState">Home route</output>
<div id="scroller"><div id="spacer"></div><button id="bottom">Nested scroll action</button><output id="bottomResult"></output></div>
<button id="count">Count</button><output id="countValue">0</output>
<script>
const $=s=>document.querySelector(s);
$('#search').onsubmit=e=>{e.preventDefault();$('#results').innerHTML='<button id="kit">Open '+$('#query').value.replaceAll('<','')+' kit</button>';$('#kit').onclick=()=>$('#details').showModal();};
$('#add').onclick=()=>{$('#cart').textContent='Cart: '+$('#quantity').value+' kits';$('#details').close();};
$('#terms').onchange=()=>$('#finish').disabled=!$('#terms').checked;
$('#finish').onclick=()=>$('#receipt').textContent='Fixture complete: '+$('#cart').textContent+' / '+$('#shipping').value;
$('#reorder').onclick=()=>$('#cards').prepend($('#beta'));
for(const id of ['alpha','beta']) $('#'+id).onclick=()=>$('#picked').textContent=id;
const shadow=$('#shadow').attachShadow({mode:'open'});shadow.innerHTML='<label for="name">Workshop name</label><input id="name"><button>Save workshop</button><output></output>';
shadow.querySelector('button').onclick=()=>shadow.querySelector('output').textContent='Saved '+shadow.querySelector('input').value;
$('#route').onclick=()=>{history.pushState({},'', '/detail');$('#routeState').textContent='Detail route';};
onpopstate=()=>$('#routeState').textContent=location.pathname==='/detail'?'Detail route':'Home route';
$('#bottom').onclick=()=>$('#bottomResult').textContent='Nested action completed';
$('#count').onclick=()=>$('#countValue').textContent=String(Number($('#countValue').textContent)+1);
</script></body></html>`;

if (!await findChromiumBinary()) throw new Error('Chromium is required for browser smoke tests.');
const pool = new BrowserPool({ forceHeadless: true });
const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const outbound = { privacy: { localOnly: true } };
const checks = [];
let actions = 0;
const open = (id, viewport) => pool.open(id, { url, viewport, waitMs: 0 }, outbound);
const act = (id, args) => { actions++; return pool.act(id, { waitMs: 0, ...args }, outbound); };
const read = async (id, expression) => (await pool.evaluate(id, { expression }, outbound)).result;
const ref = (snap, text) => {
  const el = snap.elements.find(el => el.text === text);
  assert.ok(el, `Expected control: ${text}`);
  return el.ref;
};
async function check(name, fn) {
  const start = performance.now(), before = actions;
  try { const detail = await fn(); checks.push({ name, pass: true, ms: Math.round(performance.now() - start), actions: actions - before, detail }); }
  catch (error) { checks.push({ name, pass: false, ms: Math.round(performance.now() - start), actions: actions - before, error: error.message, code: error.code }); }
}

try {
  await check('Search, modal, quantity, cart, agreement and confirmation', async () => {
    const id = 'shop';
    let snap = await open(id);
    snap = await act(id, { action: 'type', ref: ref(snap, 'Find a kit'), text: 'Drawing', submit: true });
    snap = await act(id, { action: 'click', ref: ref(snap, 'Open Drawing kit') });
    snap = await act(id, { action: 'type', ref: ref(snap, 'Quantity'), text: '3', clear: true });
    snap = await act(id, { action: 'click', ref: ref(snap, 'Add to cart') });
    assert.match(snap.text, /Cart: 3 kits/);
    snap = await act(id, { action: 'select', ref: ref(snap, 'Delivery'), text: 'post' });
    snap = await act(id, { action: 'click', ref: ref(snap, 'Fixture agreement') });
    snap = await act(id, { action: 'click', ref: ref(snap, 'Finish fixture') });
    assert.match(snap.text, /Fixture complete: Cart: 3 kits \/ post/);
    return 'Seven real input actions; checked rendered receipt and selected delivery.';
  });
  await check('Reordered controls and shadow-root form', async () => {
    const id = 'dynamic';
    let snap = await open(id);
    const alpha = ref(snap, 'Alpha');
    snap = await act(id, { action: 'click', ref: ref(snap, 'Reorder cards') });
    assert.equal(ref(snap, 'Alpha'), alpha);
    await act(id, { action: 'click', ref: alpha });
    assert.equal(await read(id, `document.querySelector('#picked').textContent`), 'alpha');
    snap = await act(id, { action: 'type', ref: ref(snap, 'Workshop name'), text: 'North room' });
    snap = await act(id, { action: 'click', ref: ref(snap, 'Save workshop') });
    assert.match(snap.text, /Saved North room/);
    return 'Reused original ref after reorder; edited and saved inside open Shadow DOM.';
  });
  await check('SPA history back and forward', async () => {
    const id = 'history'; let snap = await open(id);
    snap = await act(id, { action: 'click', ref: ref(snap, 'Open detail route') });
    assert.equal(new URL(snap.url).pathname, '/detail');
    snap = await act(id, { action: 'back', waitMs: 100 });
    assert.match(snap.text, /Home route/);
    snap = await act(id, { action: 'forward', waitMs: 100 });
    assert.match(snap.text, /Detail route/);
    return 'Route and visible state checked after both history transitions.';
  });
  await check('Nested scrolling at desktop and narrow viewport sizes', async () => {
    for (const width of [1280, 390]) {
      const id = 'viewport-' + width;
      const snap = await open(id, { width, height: 680 });
      const result = await act(id, { action: 'click', ref: ref(snap, 'Nested scroll action') });
      assert.match(result.text, /Nested action completed/);
      assert.ok(Number(await read(id, `document.querySelector('#scroller').scrollTop`)) > 0);
    }
    return 'Target reached through a scroll container at 1280px and 390px.';
  });
  await check('Task storage isolation and profile removal', async () => {
    await open('storage-one');
    await read('storage-one', `localStorage.setItem('fixture','one'); true`);
    await open('storage-two');
    assert.equal(await read('storage-two', `localStorage.getItem('fixture')`), 'null');
    const profile = pool.sessions.get('storage-one').profileDir;
    await pool.closeSession('storage-one');
    await assert.rejects(fs.access(profile), { code: 'ENOENT' });
    return 'Storage separated between tasks and the closed profile removed.';
  });
  await check('Repeated clicks and snapshots with latency samples', async () => {
    const id = 'latency'; let snap = await open(id);
    const target = ref(snap, 'Count'), clickMs = [], snapshotMs = [];
    for (let i = 0; i < 20; i++) {
      let start = performance.now();
      snap = await act(id, { action: 'click', ref: target });
      clickMs.push(Math.round(performance.now() - start));
      start = performance.now(); await pool.snapshot(id, {}); snapshotMs.push(Math.round(performance.now() - start));
    }
    assert.equal(await read(id, `document.querySelector('#countValue').textContent`), '20');
    const stats = samples => { const s = [...samples].sort((a,b) => a-b); return { median: s[Math.floor(s.length / 2)], p95: s[Math.ceil(s.length * .95) - 1], samples }; };
    return { clickMs: stats(clickMs), snapshotMs: stats(snapshotMs), snapshotBytes: Buffer.byteLength(JSON.stringify(snap)), note: 'Clicks include screenshot capture; local driver latency, no model inference.' };
  });
} finally {
  await pool.closeAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
console.log(JSON.stringify({ benchmark: 'browser-driver-smoke', liveModel: false, externalTraffic: false, passed: checks.filter(c => c.pass).length, total: checks.length, actions, checks }, null, 2));
if (checks.some(check => !check.pass)) process.exitCode = 1;
