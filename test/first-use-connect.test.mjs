import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { fakeApps } from './helpers/native-cli-fixture.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('unconnected chat keeps its draft through offline preview, keyboard setup and CLI consent', async t => {
  const home = await mkdtemp(join(tmpdir(), 'first-use-connect-'));
  const missing = join(home, 'missing');
  const binary = (await fakeApps(home)).get('codex-cli').binary;
  const cliDiscovery = { home, environment: {
    HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, G0D_CODEX_BINARY: binary,
    G0D_CLAUDE_BINARY: missing, G0D_ANTIGRAVITY_BINARY: missing, G0D_GEMINI_BINARY: missing,
    G0D_GROK_BINARY: missing, G0D_COPILOT_BINARY: missing,
  } };
  const app = await createApp({ dataDir: home, providers: new Map(), auth: false, startScheduler: false,
    cliDiscovery, importHomeDir: home, overwatchHomeDir: home });
  const pool = new BrowserPool(), id = 'first-use-connect';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const read = async expr => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify((${expr}) ?? null)` })).result);
  const ready = (expr, timeout) => waitFor(() => read(expr), expr, timeout);
  const click = selector => pool.act(id, { action: 'click', selector, waitMs: 100 });
  const press = key => pool.act(id, { action: 'press', key, waitMs: 100 });
  await pool.open(id, { url: await app.listen(0), viewport: { width: 1280, height: 800 } });
  // CLI discovery and background workspace polls finish independently on cold starts.
  await ready(`document.readyState === 'complete' && window.G0DApp && $('#setup-dialog')?.open &&
    !$('#setup-refresh').disabled && $('#setup-continue').checkVisibility() && !$('#setup-continue').disabled`, 30000);
  await read(`(() => {
    window.alertRequests = 0;
    window.Notification = { permission: 'default', requestPermission: async () => { window.alertRequests++; return 'granted'; } };
  })()`);
  // Headless browsers can deny notification permission by default. Reopen with the fake API.
  await read("($('#setup-dialog').close(), window.SetupUI.open(), true)");
  await ready("$('#setup-alerts').checkVisibility() && !$('#setup-continue').disabled");
  await click('#setup-continue');
  await ready("$('#setup-connect').checkVisibility()");
  assert.equal(await read("$('#setup-continue').checkVisibility()"), false);
  assert.equal(await read("$('#setup-skip').textContent"), 'Explore without a model');
  await click('#setup-skip');
  await ready("!$('dialog[open]') && $('#welcome-paths').checkVisibility()");
  assert.deepEqual(await read("Array.from(document.querySelectorAll('#welcome-paths strong'), el => el.textContent)"),
    ['Local model', 'Cloud provider', 'Installed app']);
  assert.equal(await read("$('#composer-send').innerText"), 'Connect to send');
  const background = "window.dispatchEvent(new CustomEvent('godmode-background-finished'))";
  await read(background);
  await ready("$('#composer-shell #setup-alerts-on')?.checkVisibility()");
  await read("$('#setup-alerts-on').click()");
  assert.equal(await read("window.alertRequests"), 0);
  await click('#setup-alerts-on');
  await ready("window.G0DAlerts.get().notificationsEnabled");
  assert.equal(await read("window.alertRequests"), 1);
  await click('#setup-alerts-skip');
  await read(background);
  assert.equal(await read("$('#setup-alerts').checkVisibility()"), false);
  const draft = 'Please plan a dinner for six.';
  await pool.act(id, { action: 'type', selector: '#composer-input', text: draft });
  await click('#welcome-example');
  await ready("$('#finished-change').open");
  await press('Escape');
  await click('#composer-input');
  await press('Enter');
  await ready("$('#setup-connect').checkVisibility() && !$('#setup-apps').disabled");
  assert.equal(await read("document.activeElement.id"), 'setup-local');
  await press('Escape');
  await ready("!$('dialog[open]') && document.activeElement.id === 'composer-input'");
  assert.equal(await read("$('#composer-input').value"), draft);
  assert.equal(await read("$('#composer-error').checkVisibility()"), false);
  await click('#welcome-apps');
  await ready("document.activeElement.dataset.setupCli === 'codex-cli'");
  assert.equal(await read('document.activeElement.checked'), false);
  assert.equal(app.runtime.providers.size, 0);
  await press('Space');
  await ready("$('#setup-continue').checkVisibility() && !$('#setup-continue').disabled");
  await click('#setup-continue');
  await ready("!$('dialog[open]') && $('#composer-send').dataset.iconMode === 'send' && document.activeElement.id === 'composer-input'");
  assert.equal(await read("document.activeElement.id"), 'composer-input');
  assert.equal(await read("$('#composer-input').value"), draft);
  assert.ok(app.runtime.providers.size > 0);
  assert.equal(app.runtime.store.listTaskSummaries().length, 0);
});
