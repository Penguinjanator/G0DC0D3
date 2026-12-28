import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { normalizeModelKey, selectHyperTunerParams } from '../src/hypertuner.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const provider = { id: 'fixture', model: 'z-ai/GLM-5.3-flash', kind: 'http', protocol: 'openai-chat', available: true };
const modelKey = normalizeModelKey(provider);

test('model profile applies to cold tasks without replacing scoped pins or manual values', () => {
  const pins = { [modelKey + '::*']: 'focused', [modelKey + '::math']: 'surgical' };
  const pick = (domain, options = {}) => selectHyperTunerParams({ mode: 'passive', pins }, { provider, domain, ...options });
  for (const domain of ['general', 'swe', 'creative']) {
    assert.equal(pick(domain).receipt.profileId, 'focused');
    assert.equal(pick(domain).receipt.selectionMode, 'pinned');
  }
  assert.equal(pick('math').receipt.profileId, 'surgical');
  assert.equal(pick('swe', { manualGeneration: { temperature: 0.45 } }).reason, 'manual_override');
  assert.equal(pick('swe', { provider: { ...provider, model: 'other/GLM-5.3-flash' } }).reason, 'passive_cold_start');
});

test('Params saves, reopens and clears a namespaced model default before any learning', async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dataDir = await mkdtemp(join(tmpdir(), 'params-profile-'));
  const app = await createApp({ dataDir, providers: new Map([[provider.id, provider]]), auth: false,
    startScheduler: false, cliDiscovery: { home: dataDir, environment: { PATH: '' } } });
  const pool = new BrowserPool({ forceHeadless: true }), id = 'ht-params';
  t.after(async () => { await pool.closeAll(); await app.close(); await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  app.runtime.updateHyperTuner({ mode: 'passive', pin: { modelKey, domain: 'math', profileId: 'surgical' } });
  const ev = async expression => JSON.parse((await pool.evaluate(id, { expression: 'JSON.stringify(' + expression + ')' })).result);
  const open = async () => {
    await ev("($('#composer-parameters').click(), true)");
    await waitFor(() => ev("$('#generation-dialog').open && !$('#params-ht-sub').hidden && !$('#params-ht-pin').disabled"), 'profile menu');
    return ev("$('#params-ht-pin').value");
  };
  const choose = async value => {
    await ev(`(() => { const menu = $('#params-ht-pin'); menu.value = ${JSON.stringify(value)}; menu.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(() => ev("!$('#params-ht-pin').disabled"), 'profile saved');
    await ev("($('#generation-dialog').close(), true)");
  };
  await pool.open(id, { url: await app.listen(0), viewport: { width: 1100, height: 800 } });
  await waitFor(() => ev('Boolean(window.G0DApp && !refreshing && state.providers.length)'), 'model list', 30000);
  assert.equal(await open(), '');
  await choose('focused');
  const saved = app.runtime.getHyperTuner();
  assert.equal(saved.pins[modelKey + '::*'], 'focused');
  assert.equal(saved.learned.length, 0);
  assert.equal(selectHyperTunerParams(saved, { provider, domain: 'swe' }).receipt.selectionMode, 'pinned');
  assert.equal(await open(), 'focused');
  assert.equal(await ev("$('#params-ht-pin').selectedOptions[0].textContent"), 'Focused');
  await choose('');
  assert.deepEqual(app.runtime.getHyperTuner().pins, { [modelKey + '::math']: 'surgical' });
});
