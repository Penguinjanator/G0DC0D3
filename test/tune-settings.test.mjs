import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('Tune protects global settings, preserves drafts and recovers from failed reads', async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'g0d-tune-'));
  const provider = { id: 'stub', model: 'stub', label: 'Fixture', kind: 'http', available: true,
    async turn() { throw new Error('No model requests expected'); } };
  const app = await createApp({ dataDir: dir, providers: new Map([[provider.id, provider]]),
    auth: false, startScheduler: false, cliDiscovery: { home: dir, environment: { HOME: dir, PATH: dir } } });
  const pool = new BrowserPool({ forceHeadless: true });
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  app.runtime.updateTransparency({
    prompts: { customAppend: 'Keep this instruction' },
    tools: { 'repo.write': { enabled: false } },
    injections: { enabled: true, systemPrefix: 'Original', userSuffix: 'Advanced' },
  });
  const config = () => app.runtime.getTransparencyConfig();
  const initial = config();
  await pool.open('tune', { url: await app.listen(0), viewport: { width: 940, height: 680 } });
  const run = expression => pool.evaluate('tune', { expression });
  const read = async expression => JSON.parse((await run('JSON.stringify(' + expression + ')')).result);
  const click = selector => run("document.querySelector('" + selector + "').click();true");
  const ready = () => read("!$('#params-prefill-save').disabled");
  await waitFor(() => read("!!window.G0DApp && !refreshing && !document.querySelector('dialog[open]')"), 'workspace', 30000);
  await run(`const originalFetch = window.fetch;
    window.fetch = (url, opts) => String(url).startsWith('/api/transparency') && !opts?.method
      ? Promise.reject(new Error('Fixture unavailable')) : originalFetch(url, opts); true`);
  await click('#composer-parameters');
  await click('#tune-tab-prefill');
  await waitFor(() => read("!$('#params-retry').hidden"), 'retry after failed read');
  for (const id of ['sys-save', 'sys-reset', 'prefill-save', 'prefill-reset']) {
    assert.equal(await read("$('#params-" + id + "').disabled"), true);
  }
  assert.deepEqual(config(), initial);
  await run('window.fetch = originalFetch; true');
  await click('#params-retry');
  await waitFor(ready, 'loaded Tune settings');
  assert.equal(await read("$('#params-prefill-sys-prefix').value"), 'Original');
  await run(`$('#params-prefill-sys-prefix').value = 'Draft prefix';
    $('#tune-tab-prefill').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); true`);
  assert.equal(await read('document.activeElement.id'), 'tune-tab-system');
  await run(`$('#params-sys-input').value = 'Draft prompt';
    $('#params-sys-input').dispatchEvent(new Event('input'));
    const picker = $('#params-sys-select');
    picker.value = [...picker.options].find(o => o.value !== 'customAppend').value;
    picker.dispatchEvent(new Event('change'));
    picker.value = 'customAppend';
    picker.dispatchEvent(new Event('change')); true`);
  await click('#tune-tab-prefill');
  assert.equal(await read("$('#params-prefill-sys-prefix').value"), 'Draft prefix');
  await click('#params-prefill-save');
  await waitFor(ready, 'prefill save');
  assert.equal(config().injections.systemPrefix, 'Draft prefix');
  assert.equal(config().injections.userSuffix, 'Advanced');
  assert.deepEqual(config().prompts, initial.prompts);
  await click('#tune-tab-system');
  assert.equal(await read("$('#params-sys-input').value"), 'Draft prompt');
  await click('#params-sys-save');
  await waitFor(ready, 'prompt save');
  await click('#tune-tab-prefill');
  await click('#params-prefill-reset');
  await waitFor(ready, 'prefill reset');
  assert.equal(config().injections.enabled, false);
  assert.equal(config().injections.systemPrefix, '');
  assert.equal(config().prompts.customAppend, 'Draft prompt');
  assert.deepEqual(config().tools, initial.tools);
});
