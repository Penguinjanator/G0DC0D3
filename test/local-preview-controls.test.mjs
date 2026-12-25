import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('local preview keeps titles literal and supports reload, fullscreen and close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-composer-controls-'));
  const provider = { id: 'fixture', label: 'Fixture', model: 'Hermes-4-405B', kind: 'http',
    baseUrl: 'https://example.invalid/v1', available: true, tier: 'frontier',
    async turn() { throw new Error('No model requests expected'); } };
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[provider.id, provider]]),
    startScheduler: false, cliDiscovery: { home: dir, environment: { HOME: dir, PATH: dir } } });
  const pool = new BrowserPool(), id = 'composer-controls';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = await app.listen(0);
  const read = async expr => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expr})` })).result);
  const run = expression => pool.evaluate(id, { expression });
  const click = selector => pool.act(id, { action: 'click', selector });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  await pool.open(id, { url: root, viewport: { width: 1280, height: 820 } });
  await waitFor(() => read("!!window.G0DApp && state.setup?.status === 'deferred' && !refreshing && !document.querySelector('dialog[open]')"), 'empty workspace', 20000);
  let loads = 0;
  const preview = createServer((req, res) => { if (req.url === '/') loads++; res.end('OK'); });
  await new Promise(r => preview.listen(0, '127.0.0.1', r));
  t.after(() => preview.close());
  const href = 'http://127.0.0.1:' + preview.address().port + '/';
  // Shown on the other loopback name so the app session cookie stays private.
  const shown = href.replace('127.0.0.1', 'localhost');
  await run("openLocalUrlPreview(" + JSON.stringify(href) + ", 'Report <b>literal</b>')");
  await waitFor(() => loads > 0, 'local page loads');
  assert.equal(await read("document.querySelector('#artifact-dock .artifact-title').textContent"), "Report <b>literal</b>");
  assert.equal(await read("document.querySelector('#artifact-dock iframe').src"), shown);
  assert.equal(await read("document.querySelector('#artifact-dock [data-preview-link]').href"), shown);
  const before = loads;
  await click('[data-local-preview-reload]');
  await waitFor(() => loads > before, 'preview reloads');
  await click('[data-local-preview-full]');
  assert.ok(await read("document.querySelector('#artifact-dock').classList.contains('is-fullscreen')"));
  await click('[data-local-preview-close]');
  assert.ok(await read("document.querySelector('#artifact-dock').classList.contains('hidden')"));
});
