import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserPool } from '../src/browser-env.mjs';
import { createApp } from '../src/server.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('Updater shows actionable states, preserves verification and recovers from a failed install', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'settings-update-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false,
    cliDiscovery: { home: dir, environment: { HOME: dir, PATH: '' } } });
  const pool = new BrowserPool();
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const url = await app.listen(0);
  const id = 'settings';
  const evaluate = async expr => JSON.parse((await pool.evaluate(id, {
    expression: `(async () => JSON.stringify((await (${expr})) ?? null))()`,
  })).result);
  await pool.open(id, { url: url + '/', viewport: { width: 1280, height: 800 } });
  await waitFor(() => evaluate('Boolean(window.G0DApp && window.openSettings && !refreshing && document.readyState === "complete")'),
    'initial settings and workspace', 20000);
  await evaluate(`(async () => {
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    const fetch = window.fetch;
    window.fixture = { state: 'ready', currentVersion: '0.4.7', manualMacInstall: true,
      stagedFile: { verifiedSha256: true },
      latest: { tagName: 'v0.5.0', updateAvailable: true, releaseUrl: 'https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.5.0',
        notesPreview: '### Downloads **Windows** <img src=x>', downloadAsset: { url: 'https://example.test' } } };
    window.fetch = (url, opts) => {
      if (String(url).endsWith('/api/updates/status')) return Response.json(fixture);
      if (String(url).endsWith('/api/updates/install')) {
        if (window.auto) return Response.json({mode: 'auto_relaunch'});
        if (!window.retry) return Response.json({ error: 'Finder could not open' }, {status: 500});
        fixture.installerShown = true;
        return Response.json({mode: 'open_installer', manualMacInstall: true});
      }
      return fetch(url, opts);
    };
    window.readyFixture = { ...fixture };
    await openSettings('general');
    await pollUpdateStatus();
  })()`);
  const show = extra => evaluate(`(() => {
    // Serve the displayed state to scheduled polls, including the startup refresh.
    window.fixture = {...readyFixture, ...${JSON.stringify(extra)}};
    renderUpdateStatus(fixture);
    return document.getElementById('settings-update-result').innerText;
  })()`);
  const ready = await show({});
  assert.match(ready, /v0.5.0 is ready/);
  assert.match(ready, /SHA-256 verified/);
  assert.match(ready, /Show in Finder/);
  assert.doesNotMatch(ready, /Downloads|Windows|<img|restart/i);
  assert.equal(await evaluate("document.querySelector('#update-notes').href"), 'https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.5.0');
  assert.doesNotMatch(await show({ stagedFile: {} }), /SHA-256 verified/);
  assert.match(await show({ state: 'available' }), /no SHA-256 checksum/);
  assert.equal(await evaluate("document.querySelector('#settings-download-update-btn').offsetWidth"), 0);
  assert.match(await show({ localOnly: true }), /Updates paused/);
  await evaluate('pollUpdateStatus()'); // A background refresh can run between these assertions.
  assert.equal(await evaluate("document.querySelector('#settings-check-updates').disabled"), true);
  assert.match(await show({state: 'downloading', progress: {totalBytes: 123, percent: 120}}), /100%/);
  await show({state: 'downloading'});
  assert.equal(await evaluate("document.querySelector('#settings-update-result progress').hasAttribute('value')"), false);
  assert.match(await show({ state: 'installing' }), /Opening Finder/);
  assert.deepEqual(await evaluate(`(() => {
    const folder = { ...fixture, state: 'ready', manualMacInstall: false, showsFolder: true };
    const visible = () => document.querySelector('#settings-update-result').innerText.includes('Show in folder');
    renderUpdateStatus(folder);
    const ready = visible();
    renderUpdateStatus(folder, 'Could not open the update.');
    const retry = visible();
    renderUpdateStatus({ ...folder, stagedFile: null }, 'Download again.');
    return [ready, retry, visible()];
  })()`), [true, true, false]);
  assert.match(await show({ manualMacInstall: false, canAutoInstall: true }), /Install and restart/);
  await show({});
  const text = () => evaluate("document.querySelector('#settings-update-result').innerText");
  const installText = () => evaluate(`(async () => {
    await installStagedUpdate();
    return document.querySelector('#settings-update-result').innerText;
  })()`);
  assert.match(await installText(), /Update unavailable/);
  assert.equal(await evaluate("document.querySelector('#settings-check-updates').disabled"), false);
  await evaluate('pollUpdateStatus()');
  await evaluate('window.retry = true');
  const manual = await installText();
  assert.match(manual, /Finish installing.*Finder/);
  assert.match(manual, /Quit G0DM0D3.*Applications.*Replace/);
  await show({ manualMacInstall: false, canAutoInstall: true });
  // Supersede any in-flight Finder status before exercising the desktop-only install.
  await evaluate('pollUpdateStatus()');
  assert.match(await installText(), /Open the desktop app/);
  // The startup refresh must not erase the action the owner needs to take.
  await evaluate('pollUpdateStatus()');
  assert.match(await text(), /Open the desktop app/);
  await evaluate("fixture.latest = { ...fixture.latest, tagName: 'v0.5.1' }");
  await evaluate('pollUpdateStatus()');
  assert.match(await text(), /v0.5.1 is ready/);
  assert.doesNotMatch(await text(), /Open the desktop app/);
  await evaluate(`(() => {
    window.auto = true;
    window.quitMessages = [];
    window.webkit = {messageHandlers: {appUpdater: {postMessage: msg => quitMessages.push(msg)}}};
  })()`);
  await show({ manualMacInstall: false, canAutoInstall: true });
  await evaluate('Promise.all([installStagedUpdate(), installStagedUpdate()])');
  assert.deepEqual(await evaluate('quitMessages'), [{ action: 'quitForUpdate' }]);
  assert.match(await text(), /Installing v0.5.0/);
});
