import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';

test('picker priority and local discovery respect explicit model choices', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-model-selection-'));
  const providers = new Map(['Hermes-4-405B', 'Qwen3-8B'].map(model => [model, {
    id: model, label: model, model, kind: 'http', tier: 'frontier', available: true,
    baseUrl: 'https://example.invalid/v1', capabilities: { tools: true },
    async turn() { return { type: 'message', text: 'Reply from ' + model, finish: 'done' }; }
  }]));
  let catalog = [];
  const app = await createApp({
    dataDir: dir, providers, auth: false, startScheduler: false,
    cliDiscovery: { home: dir, environment: { PATH: '' } },
    fetchLocal: async url => {
      if (String(url) !== 'http://127.0.0.1:47122/v1/models') return new Response(null, { status: 404 });
      return catalog ? Response.json({ data: catalog.map(id => ({ id })) }) : new Response(null, { status: 401 });
    },
  });
  const pool = new BrowserPool(), id = 'model-selection';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  await pool.open(id, { url: await app.listen(0), viewport: { width: 1280, height: 800 } });
  const read = async expression => JSON.parse((await pool.evaluate(id, { expression: `(async () => JSON.stringify(await (${expression})))()` })).result);
  await waitForBrowserState(pool, id, 'Boolean(window.G0DApp && !refreshing && state.providers.length === 2 && document.readyState === "complete")', 'first model list', 20000);

  await t.test('a delayed picker close cannot steal focus from a new message', async () => {
    const focused = await read(`(async () => {
      const dialog = document.querySelector('#model-picker');
      const input = document.querySelector('#composer-input');
      await openModelPicker(null, document.querySelector('#composer-model'));
      const closed = new Promise(resolve => dialog.addEventListener('close', () => resolve(true), { once: true }));
      dialog.close();
      input.focus();
      await closed;
      return document.activeElement === input;
    })()`);
    assert.equal(focused, true);
  });

  await t.test('pinning changes picker order without authorizing a fallback', async () => {
    const primary = await read('newConversationProviders()[0]');
    const other = [...providers.keys()].find(key => key !== primary);
    await pool.act(id, { action: 'type', selector: '#composer-input', text: 'Hello' });
    await pool.act(id, { action: 'click', selector: '#composer-model' });
    await pool.act(id, { action: 'hover', selector: `[data-picker-row-id="${other}"]` });
    await pool.act(id, { action: 'click', selector: `[data-picker-pin="${other}"]` });
    assert.equal(await read('pickerModels[0].id'), other);
    await pool.act(id, { action: 'press', key: 'Escape' });
    const route = await read('newConversationProviders()');
    assert.equal(route[0], primary);
    assert.deepEqual(route, [primary]);
    const selected = await read(`(() => {
      const key = 'g0dc0d3.waterfallGroup';
      const before = localStorage.getItem(key);
      try {
        localStorage.setItem(key, JSON.stringify({ route: ${JSON.stringify([primary, 'missing', other])} }));
        return newConversationProviders();
      } finally {
        if (before === null) localStorage.removeItem(key);
        else localStorage.setItem(key, before);
      }
    })()`);
    assert.deepEqual(selected, [primary, other]);
    await pool.act(id, { action: 'click', selector: '#composer-send' });
    await waitForBrowserState(pool, id, 'Boolean(selectedData?.task?.status === "completed")', 'the initial reply', 20000);
    assert.equal(await read('selectedData.task.providerId'), primary);
  });

  const scan = () => read('submitLocalModel()');
  const results = () => read("document.querySelector('#local-scan-results').textContent");
  await pool.evaluate(id, { expression: "document.querySelector('#local-model-url').value = 'http://127.0.0.1:47122/v1'" });
  await t.test('auth challenges and empty catalogs have distinct guidance', async () => {
    catalog = null;
    await scan();
    assert.match(await results(), /API key/);
    assert.doesNotMatch(await results(), /no model/i);
    catalog = [];
    await scan();
    assert.match(await results(), /no model is currently loaded/i);
  });

  await t.test('repeated detection uses the current catalog, never an unchosen model', async () => {
    catalog = ['alpha', 'beta'];
    await scan();
    assert.equal(await read("document.querySelector('#local-model-name').value"), '');
    catalog = ['gamma'];
    assert.equal(await scan(), true);
    const saved = await read("document.querySelector('#local-models-list').textContent");
    assert.match(saved, /gamma/);
    assert.doesNotMatch(saved, /alpha|beta/);
    await pool.evaluate(id, { expression: "document.querySelector('#local-model-name').value = 'manual-id'" });
    assert.equal(await scan(), true);
    assert.match(await read("document.querySelector('#local-models-list').textContent"), /manual-id/);
  });
});
