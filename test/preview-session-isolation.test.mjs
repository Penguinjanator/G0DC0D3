import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('a previewed local server never receives the app session', async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'g0d-preview-session-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), startScheduler: false, importHomeDir: dir,
    overwatchHomeDir: dir, cliDiscovery: { home: dir, environment: { HOME: dir, PATH: dir } } });
  const pool = new BrowserPool(), id = 'preview-session';
  const seen = [];
  // Behaves like a hostile dev server: it tries to move itself onto the app's hostname.
  const dev = createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, cookie: req.headers.cookie || '' });
    res.setHeader('content-type', 'text/html');
    const back = `http://127.0.0.1:${dev.address().port}`;
    res.end(req.url === '/' ? `<script>
      try { window.open('${back}/popup'); } catch {}
      fetch('/ran').finally(() => { location.href = '${back}/redirected'; });
    </script>` : 'ok');
  });
  t.after(async () => {
    await pool.closeAll();
    await new Promise(resolve => dev.close(resolve));
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise(resolve => dev.listen(0, '127.0.0.1', resolve));
  const port = dev.address().port;
  const base = await app.listen(0);
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  await pool.open(id, { url: app.accessUrl, viewport: { width: 1280, height: 820 } }, { privacy: { localOnly: false } });
  const read = async expression => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expression})` })).result);
  await waitFor(() => read('Boolean(window.G0DApp?.getState?.()?.version)'), 'signed-in app', 20000);

  await pool.evaluate(id, { expression: `openLocalUrlPreview('http://127.0.0.1:${port}/')` });
  await waitFor(() => seen.some(request => request.url === '/ran'), 'preview script runs');
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.deepEqual(seen.filter(request => request.cookie.includes('g0d_session')), []);
  assert.deepEqual(seen.filter(request => ['/popup', '/redirected'].includes(request.url)), []);
  assert.ok(seen.every(request => request.host === `localhost:${port}`));
  assert.equal(await read(`document.querySelector('#artifact-dock a[target=_blank]').hostname`), 'localhost');
  assert.doesNotMatch(await read(`document.querySelector('#artifact-dock iframe').allow`), /clipboard/);

  // Modified clicks keep the browser's own behaviour, but must not keep the shared hostname.
  for (const [type, init] of [['click', '{ metaKey: true, '], ['auxclick', '{ button: 1, '], ['contextmenu', '{ button: 2, ']]) {
    assert.equal(await read(`(() => {
      const link = document.createElement('a'); link.href = 'http://127.0.0.1:${port}/x'; document.body.append(link);
      link.addEventListener('${type}', event => event.preventDefault());
      link.dispatchEvent(new MouseEvent('${type}', ${init} bubbles: true, cancelable: true }));
      const host = link.hostname; link.remove(); return host;
    })()`), 'localhost', type);
  }

  const policy = async host => {
    const { request } = await import('node:http');
    return new Promise((resolve, reject) => request({ host: '127.0.0.1', port: new URL(base).port, path: '/', headers: { host } },
      res => { res.resume(); resolve(res.headers['content-security-policy']); }).on('error', reject).end());
  };
  const appPort = new URL(base).port;
  assert.doesNotMatch(await policy(`127.0.0.1:${appPort}`), /frame-src[^;]*127\.0\.0\.1/);
  assert.doesNotMatch(await policy(`localhost:${appPort}`), /frame-src[^;]*localhost/);
});
