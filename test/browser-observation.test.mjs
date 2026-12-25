import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { validateTool } from '../src/tool-schema.mjs';
import { Store } from '../src/store.mjs';
import { ToolLoop } from '../src/tool-loop.mjs';
import { Broker, READ_ONLY_TOOLS } from '../src/broker.mjs';

test('browser observations preserve action evidence and support scoped page reads', { timeout: 45000 }, async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const root = await mkdtemp(path.join(os.tmpdir(), 'g0d-browser-observation-'));
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>Owned observation fixture</title>
      <button id="count" onclick="document.querySelector('#receipt').textContent='Count: '+(++window.count)">Count</button>
      <button id="first" onclick="document.querySelector('dialog').showModal()">A</button>
      <button id="second" onclick="document.querySelector('dialog').showModal()">B</button>
      <button id="third" onclick="document.querySelector('dialog').showModal()">C</button>
      <dialog><button onclick="this.closest('dialog').close()">Back to list</button>
        <form method="dialog"><button>Submit</button></form></dialog>
      <div>${'Synthetic filler text '.repeat(1400)}</div><output id="receipt">Count: 0</output>
      <section id="shadow"></section><script>window.count=0;document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<section id="shadow-section"><label for="name">Fixture name</label><input id="name"><button>Save fixture</button></section>';</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pool = new BrowserPool({ forceHeadless: true });
  const store = new Store(path.join(root, 'state'));
  const task = store.createTask({ id: 'observation-fixture', workspace: root, status: 'running', epoch: 1 });
  const broker = new Broker({ store, browser: pool });
  const outbound = { privacy: { localOnly: true } };
  const url = `http://127.0.0.1:${server.address().port}/`;
  let seq = 0;
  const call = (name, args) => broker.execute(task.id, { id: `call-${++seq}`, name, args }, { epoch: 1, outbound });
  const readCount = async () => (await pool.evaluate(task.id, { expression: 'window.count' }, outbound)).result;
  t.after(async () => { await broker.close(); store.close(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  await call('browser.open', { url, waitMs: 0 });

  await t.test('scoped reads find a confirmation omitted from the whole-page summary', async () => {
    const clicked = await call('browser.act', { action: 'click', selector: '#count', waitMs: 0 });
    assert.equal(clicked.ok, true);
    assert.equal(clicked.truncated, true);
    assert.doesNotMatch(clicked.text, /Count: 1/);
    const receipt = await call('browser.snapshot', { selector: '#receipt' });
    assert.equal(receipt.text, 'Count: 1');
    assert.equal(receipt.truncated, false);
    assert.deepEqual(receipt.scope, { selector: '#receipt' });
    validateTool('browser.snapshot', receipt, { result: true });
  });

  await t.test('scoped refs include the root control and preserve identity', async () => {
    const snapshot = await call('browser.snapshot', {});
    const ref = snapshot.elements.find(e => e.text === 'Count').ref;
    const scoped = await call('browser.snapshot', { ref });
    assert.deepEqual(scoped.elements.map(e => e.ref), [ref]);
    assert.deepEqual(scoped.scope, { ref });
  });

  await t.test('scopes inspect open shadow roots and reject missing or ambiguous targets', async () => {
    const shadow = await call('browser.snapshot', { selector: '#shadow-section' });
    assert.equal(shadow.ok, true);
    assert.equal(shadow.elements.length, 2);
    assert.match(shadow.text, /Save fixture/);
    assert.doesNotMatch(shadow.text, /Synthetic filler/);
    assert.equal((await call('browser.snapshot', { selector: '#missing' })).error.code, 'BROWSER_ELEMENT_NOT_FOUND');
    assert.equal((await call('browser.snapshot', { selector: 'button' })).error.code, 'BROWSER_TARGET_AMBIGUOUS');
  });

  await t.test('an image timeout preserves the page result and never repeats input', async () => {
    const session = pool.sessions.get(task.id), capture = session.captureScreenshot;
    const before = Number(await readCount());
    session.captureScreenshot = async () => { throw Object.assign(new Error('Injected fixture image timeout'), { code: 'BROWSER_TIMEOUT' }); };
    let result;
    try { result = await call('browser.act', { action: 'click', selector: '#count', waitMs: 0 }); }
    finally { session.captureScreenshot = capture; }
    assert.equal(result.ok, true);
    assert.equal(result.actionDispatched, true);
    assert.equal(result.observationWarning.code, 'BROWSER_TIMEOUT');
    assert.equal(result.screenshotBytes, 0);
    assert.equal(result.screenshotUrl, undefined, 'an old image must not be presented as current');
    assert.equal(await readCount(), String(before + 1));
    validateTool('browser.act', result, { result: true });
    assert.ok((await call('browser.screenshot', {})).bytes > 0);
    assert.equal(await readCount(), String(before + 1));
  });

  await t.test('a lost DOM observation retains dispatch evidence through durable failure replay', async () => {
    const session = pool.sessions.get(task.id), snapshot = session.snapshot;
    const before = Number(await readCount());
    session.snapshot = async () => { throw Object.assign(new Error('Injected fixture snapshot timeout'), { code: 'BROWSER_TIMEOUT' }); };
    const operation = { id: 'lost-observation', name: 'browser.act', args: { action: 'click', selector: '#count', waitMs: 0 } };
    let result;
    try { result = await broker.execute(task.id, operation, { epoch: 1, outbound }); }
    finally { session.snapshot = snapshot; }
    assert.equal(result.ok, false);
    assert.equal(result.error.actionDispatched, true);
    assert.match(result.error.message, /inspect current state before retrying/);
    validateTool('browser.act', result, { result: true });
    assert.deepEqual(await broker.execute(task.id, operation, { epoch: 1, outbound }), result);
    assert.equal(await readCount(), String(before + 1));
  });

  await t.test('a shared dialog can be dismissed twice and the covered target becomes actionable', async () => {
    let recent = [], turn = 0;
    async function click(target) {
      const loop = new ToolLoop(READ_ONLY_TOOLS, ++turn, recent);
      const op = { id: 'click-' + turn, name: 'browser.act', args: { action: 'click', waitMs: 10, ...target } };
      assert.equal(loop.take(op, () => undefined), null);
      const result = await call(op.name, op.args);
      validateTool(op.name, result, { result: true });
      loop.afterEffect(op, result);
      recent = [...loop.recent.values()];
      return result;
    }
    const dismiss = snap => snap.elements.find(el => el.text === 'Back to list').ref;
    const ref = dismiss(await click({ selector: '#first' }));
    assert.equal((await click({ ref })).dialogChanged, true);
    assert.equal(dismiss(await click({ selector: '#second' })), ref);
    assert.equal((await click({ selector: '#third' })).error.code, 'BROWSER_ELEMENT_OCCLUDED');
    assert.equal((await click({ ref })).dialogOpen, false);
    assert.equal((await click({ selector: '#third' })).dialogOpen, true);
    assert.equal((await click({ ref })).dialogOpen, false);
    assert.equal((await click({ selector: '#second' })).dialogOpen, true);
    const submit = await click({ selector: 'form button' });
    assert.equal(submit.dialogOpen, false);
    assert.equal(submit.dialogChanged, undefined);
  });

  await t.test('post-action destination checks still fail closed before image capture', async () => {
    const session = pool.sessions.get(task.id), capture = session.captureScreenshot;
    let captures = 0;
    session.captureScreenshot = async () => { captures++; throw new Error('Should not capture a denied destination'); };
    try {
      await assert.rejects(pool.act(task.id, { action: 'wait', waitMs: 0 }, { privacy: { localOnly: true, scopeDeny: ['127.0.0.1'] } }), error => {
        assert.equal(error.code, 'SCOPE_EXCLUDED');
        return true;
      });
    } finally { session.captureScreenshot = capture; }
    assert.equal(captures, 0);
  });
});
