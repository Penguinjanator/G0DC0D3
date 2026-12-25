import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';

// All pages, typed values, and profiles in this suite are disposable fixtures.
test('browser reliability on changing pages and owner handoff', { timeout: 60000 }, async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const events = [];
  const pool = new BrowserPool({ forceHeadless: true, onEvent: event => events.push(event) });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>Disposable browser fixture</title>
      <style>body{padding:30px}button,input,select{margin:10px;padding:10px}</style>
      <label for="password">Fixture password</label><input id="password" type="password" value="fixture-secret-123">
      <label for="name">Display name</label><input id="name">
      <input id="readonly" readonly value="keep">
      <button id="first" onclick="window.clicked='first'">First</button>
      <button id="second" onclick="window.clicked='second'">Second</button>
      <select id="choice" disabled><option value="a">A</option><option value="b">B</option></select>
      <script>window.clicked='none'</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await pool.closeAll(); await new Promise(resolve => server.close(resolve)); });
  const id = 'reliability';
  const url = `http://127.0.0.1:${server.address().port}/`;
  const outbound = { privacy: { localOnly: true } };
  const open = () => pool.open(id, { url, waitMs: 0 }, outbound);
  const act = args => pool.act(id, { waitMs: 0, ...args }, outbound);
  const evaluate = async expression => (await pool.evaluate(id, { expression }, outbound)).result;

  await t.test('password values stay out of snapshots; labels name fields', async () => {
    const snap = await open();
    assert.ok(!JSON.stringify(snap).includes('fixture-secret-123'));
    assert.equal(snap.elements.find(el => el.type === 'password').value, '[redacted]');
    assert.equal(snap.elements.find(el => el.text === 'Display name')?.tag, 'input');
    await evaluate(`(() => { for (const type of ['one-time-code','cc-number']) { const el=document.createElement('input'); el.autocomplete=type; el.value='private-fixture-'+type; document.body.append(el); } return true; })()`);
    assert.ok(!JSON.stringify(await pool.snapshot(id, {})).includes('private-fixture-'));
    await act({ action: 'type', selector: '#password', text: 'typed-fixture-secret', clear: true });
    assert.ok(!JSON.stringify(events).includes('typed-fixture-secret'), 'activity labels must not echo typed input');
  });

  await t.test('references preserve node identity when elements are inserted and reordered', async () => {
    const snap = await open();
    const first = snap.elements.find(el => el.text === 'First').ref;
    await evaluate(`document.body.prepend(document.querySelector('#second')); true`);
    const fresh = await pool.snapshot(id, {});
    assert.equal(fresh.elements.find(el => el.text === 'First').ref, first);
    await act({ action: 'click', ref: first });
    assert.equal(await evaluate('window.clicked'), 'first');
  });

  await t.test('references cannot silently retarget a replacement or a new document', async () => {
    const snap = await open();
    const ref = snap.elements.find(el => el.text === 'First').ref;
    await evaluate(`document.querySelector('#first').replaceWith(document.querySelector('#first').cloneNode(true)); true`);
    await assert.rejects(act({ action: 'click', ref }), { code: 'BROWSER_ELEMENT_NOT_FOUND' });
    await open();
    await assert.rejects(act({ action: 'click', ref }), { code: 'BROWSER_ELEMENT_NOT_FOUND' });
    assert.equal(await evaluate('window.clicked'), 'none');
  });

  await t.test('covered controls fail without clicking the covering element', async () => {
    await open();
    await evaluate(`(() => { const cover=document.createElement('div'); cover.id='cover'; cover.style='position:fixed;inset:0;background:white;z-index:100'; cover.onclick=()=>window.clicked='cover'; document.body.append(cover); return true; })()`);
    await assert.rejects(act({ action: 'click', selector: '#first' }), { code: 'BROWSER_ELEMENT_OCCLUDED' });
    assert.equal(await evaluate('window.clicked'), 'none');
  });

  await t.test('click waits for a short overlay and a moving target to settle', async () => {
    await open();
    await evaluate(`(() => { const cover=document.createElement('div'); cover.style='position:fixed;inset:0;background:white;z-index:100'; document.body.append(cover); const b=document.querySelector('#first'); b.style='position:fixed;left:40px;top:180px'; b.animate([{transform:'translateX(0)'},{transform:'translateX(180px)'}],{duration:250,fill:'forwards'}); setTimeout(()=>cover.remove(),300); return true; })()`);
    await act({ action: 'click', selector: '#first' });
    assert.equal(await evaluate('window.clicked'), 'first');
  });

  await t.test('readonly inputs and disabled selects reject mutations', async () => {
    await open();
    await assert.rejects(act({ action: 'type', selector: '#readonly', text: 'replace', clear: true }), { code: 'BROWSER_ELEMENT_NOT_EDITABLE' });
    assert.equal(await evaluate(`document.querySelector('#readonly').value`), 'keep');
    await assert.rejects(act({ action: 'select', selector: '#choice', text: 'b' }), { code: 'BROWSER_ELEMENT_DISABLED' });
    await act({ action: 'hover', selector: '#choice' }); // Disabled controls can still expose explanatory tooltips.
    assert.equal(await evaluate(`document.querySelector('#choice').value`), 'a');
  });

  await t.test('snapshot discloses omitted controls', async () => {
    await open();
    await evaluate(`(() => { for(let i=0;i<90;i++){const b=document.createElement('button'); b.textContent='Extra '+i; document.body.append(b);} return true; })()`);
    const snap = await pool.snapshot(id, {});
    assert.equal(snap.elements.length, 80);
    assert.equal(snap.elementsTruncated, true);
    assert.ok(snap.elementCount >= 90);
  });

  await t.test('ambiguous selectors require the agent to choose a specific control', async () => {
    await open();
    await assert.rejects(act({ action: 'click', selector: 'button' }), { code: 'BROWSER_TARGET_AMBIGUOUS' });
    assert.equal(await evaluate('window.clicked'), 'none');
  });

  await t.test('press honors its explicit target instead of whichever control had focus', async () => {
    const snap = await open();
    await evaluate(`document.querySelector('#first').focus(); true`);
    await act({ action: 'press', ref: snap.elements.find(el => el.text === 'Second').ref, key: 'Enter' });
    assert.equal(await evaluate('window.clicked'), 'second');
  });

  await t.test('scroll honors an explicit nested scroll container', async () => {
    await open();
    await evaluate(`(() => { const panel=document.createElement('div'); panel.id='panel'; panel.style='height:100px;overflow:auto'; panel.innerHTML='<div style="height:1000px">Long fixture</div>'; document.body.prepend(panel); return true; })()`);
    await act({ action: 'scroll', selector: '#panel', deltaY: 240 });
    assert.equal(await evaluate(`document.querySelector('#panel').scrollTop`), '240');
    assert.equal(await evaluate('window.scrollY'), '0');
  });

  await t.test('clear handlers cannot redirect subsequent typing into another field', async () => {
    await open();
    await evaluate(`(() => { const other=document.createElement('input'); other.id='other'; document.body.append(other); const name=document.querySelector('#name'); name.value='before'; name.oninput=()=>{if(!name.value)other.focus();}; return true; })()`);
    await assert.rejects(act({ action: 'type', selector: '#name', text: 'new value', clear: true }), { code: 'BROWSER_ELEMENT_NOT_EDITABLE' });
    assert.equal(await evaluate(`document.querySelector('#other').value`), '');
  });

  await t.test('refs and editable checks work through open shadow roots', async () => {
    await open();
    await evaluate(`(() => { const host=document.createElement('div'); document.body.append(host); const root=host.attachShadow({mode:'open'}); root.innerHTML='<label for="shadowName">Shadow name</label><input id="shadowName"><button id="shadowSave">Save shadow</button>'; root.querySelector('button').onclick=()=>window.clicked=root.querySelector('input').value; return true; })()`);
    const snap = await pool.snapshot(id, {});
    await act({ action: 'type', ref: snap.elements.find(el => el.text === 'Shadow name').ref, text: 'shadow fixture' });
    await act({ action: 'click', ref: snap.elements.find(el => el.text === 'Save shadow').ref });
    assert.equal(await evaluate('window.clicked'), 'shadow fixture');
  });

  await t.test('disabled options and aria-readonly fields preserve their value', async () => {
    await open();
    await evaluate(`(() => { const el=document.querySelector('#choice'); el.disabled=false; el.options[1].disabled=true; document.querySelector('#name').setAttribute('aria-readonly','true'); return true; })()`);
    await assert.rejects(act({ action: 'select', selector: '#choice', text: 'b' }), { code: 'BROWSER_ELEMENT_DISABLED' });
    await assert.rejects(act({ action: 'type', selector: '#name', text: 'replace' }), { code: 'BROWSER_ELEMENT_NOT_EDITABLE' });
    assert.equal(await evaluate(`document.querySelector('#choice').value`), 'a');
  });

  await t.test('cancellation during target settling prevents the later click', async () => {
    await open();
    await evaluate(`(() => { const cover=document.createElement('div'); cover.style='position:fixed;inset:0;background:white;z-index:100'; document.body.append(cover); setTimeout(()=>cover.remove(),350); return true; })()`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      await assert.rejects(pool.act(id, { action: 'click', selector: '#first', waitMs: 0 }, outbound, { signal: controller.signal }), { code: 'BROWSER_CANCELLED' });
    } finally { clearTimeout(timer); }
    assert.equal(await evaluate('window.clicked'), 'none');
  });

  await t.test('an aborted queued action cannot run when its turn arrives', async () => {
    await open();
    let release;
    const held = pool._serialize(id, () => new Promise(resolve => { release = resolve; }));
    await new Promise(resolve => setImmediate(resolve));
    const controller = new AbortController();
    const queued = pool.act(id, { action: 'click', selector: '#first', waitMs: 0 }, outbound, { signal: controller.signal });
    const rejected = assert.rejects(queued, { code: 'BROWSER_CANCELLED' });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(); release(); await held; await rejected;
    assert.equal(await evaluate('window.clicked'), 'none');
  });

  await t.test('queued owner input cannot outlive a handoff', async () => {
    await open();
    const previous = pool.setTakeover(id, true);
    const input = { kind: 'type', text: 'synthetic', takeoverId: previous.takeoverId };
    const queued = pool.interact(id, input);
    pool.setTakeover(id, false);
    const next = pool.setTakeover(id, true);
    try {
      assert.notEqual(next.takeoverId, previous.takeoverId);
      await assert.rejects(queued, { code: 'BROWSER_CONTROL_CHANGED' });
      await assert.rejects(pool.interact(id, input), { code: 'BROWSER_CONTROL_CHANGED' });
    } finally { pool.setTakeover(id, false); }
    await assert.rejects(pool.interact(id, input), { code: 'BROWSER_CONTROL_CHANGED' });
  });

  await t.test('owner takeover cancels queued agent input without blocking owner controls', async () => {
    await open();
    let release;
    const held = pool._serialize(id, () => new Promise(resolve => { release = resolve; }));
    await new Promise(resolve => setImmediate(resolve));
    const queued = act({ action: 'click', selector: '#first' });
    const rejected = assert.rejects(queued, { code: 'BROWSER_HUMAN_TAKEOVER' });
    await new Promise(resolve => setImmediate(resolve));
    pool.setTakeover(id, true); release(); await held;
    try { await rejected; } finally { pool.setTakeover(id, false); }
    assert.equal(await evaluate('window.clicked'), 'none');
  });
});

test('already cancelled browser calls do not launch a session or enter the queue', async () => {
  const pool = new BrowserPool({ forceHeadless: true });
  const controller = new AbortController(); controller.abort();
  try {
    for (const method of ['open', 'act', 'evaluate']) {
      await assert.rejects(pool[method]('cancelled', { url: 'http://127.0.0.1:4567/' }, {}, { signal: controller.signal }), { code: 'BROWSER_CANCELLED' });
    }
    for (const method of ['snapshot', 'screenshot']) {
      await assert.rejects(pool[method]('cancelled', {}, { signal: controller.signal }), { code: 'BROWSER_CANCELLED' });
    }
    assert.equal(pool.sessions.size, 0);
    assert.equal(pool.transitions.size, 0);
  } finally { await pool.closeAll(); }
});
