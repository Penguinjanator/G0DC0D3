import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { discoverBrowserPageTarget } from '../src/browser-startup.mjs';

const target = { id: 'owned-page', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/owned-page' };
async function fixture(t, handler) {
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; handler(req, res, requests); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { port: server.address().port, count: () => requests };
}

test('ready Chromium target discovery takes one request', async t => {
  const f = await fixture(t, (_req, res) => res.end(JSON.stringify([target])));
  assert.deepEqual(await discoverBrowserPageTarget(f.port, { deadline: Date.now() + 3000 }), target);
  assert.equal(f.count(), 1);
});

test('Chromium discovery waits through transient startup and an empty target list', async t => {
  const f = await fixture(t, (_req, res, n) => {
    if (n === 1) { res.writeHead(503); res.end(); }
    else res.end(JSON.stringify(n === 2 ? [] : [target]));
  });
  assert.deepEqual(await discoverBrowserPageTarget(f.port, { deadline: Date.now() + 3000 }), target);
  assert.equal(f.count(), 3);
});

test('a stalled discovery request can recover within the existing launch deadline', async t => {
  const f = await fixture(t, (_req, res, n) => {
    if (n > 1) res.end(JSON.stringify([target]));
  });
  assert.deepEqual(await discoverBrowserPageTarget(f.port, { deadline: Date.now() + 3500 }), target);
  assert.equal(f.count(), 2);
});

test('discovery honors deadline and never continues after session closure', async t => {
  const f = await fixture(t, (_req, res) => res.end('[]'));
  await assert.rejects(discoverBrowserPageTarget(f.port, { deadline: Date.now() + 80 }), { code: 'BROWSER_LAUNCH_TIMEOUT' });
  const f2 = await fixture(t, (_req, res) => res.end('[]'));
  await assert.rejects(discoverBrowserPageTarget(f2.port, { deadline: Date.now() + 1000, isClosed: () => true }), { code: 'BROWSER_CLOSED' });
  assert.equal(f2.count(), 0);
  await assert.rejects(discoverBrowserPageTarget(f2.port, { deadline: Date.now() + 1000, isClosed: () => f2.count() > 0 }), { code: 'BROWSER_CLOSED' });
  assert.equal(f2.count(), 1);
});

for (const [name, status, body] of [['HTTP rejection', 403, ''], ['malformed JSON', 200, '{'], ['wrong shape', 200, '{}']]) {
  test(`discovery fails explicitly without retrying ${name}`, async t => {
    const f = await fixture(t, (_req, res) => { res.writeHead(status); res.end(body); });
    await assert.rejects(discoverBrowserPageTarget(f.port, { deadline: Date.now() + 1000 }), { code: 'BROWSER_LAUNCH_FAILED' });
    assert.equal(f.count(), 1);
  });
}
