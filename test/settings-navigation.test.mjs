import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserPool } from '../src/browser-env.mjs';
import { createApp } from '../src/server.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('Settings keeps import opt-in, opens folded search hits and fits desktop and compact windows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'settings-nav-'));
  const home = join(dir, 'fixture-home');
  await mkdir(join(home, '.codex', 'sessions'), { recursive: true });
  await writeFile(join(home, '.codex', 'sessions', 'one.jsonl'), JSON.stringify({
    type: 'event_msg', payload: { type: 'user_message', message: 'My synthetic project' },
  }));
  const app = await createApp({ dataDir: dir, importHomeDir: home, providers: new Map(), auth: false, startScheduler: false,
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
  await evaluate(`(() => {
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    const fetch = window.fetch;
    window.fetch = (url, opts) => {
      if (String(url).includes('/api/import/discover')) {
        window.scans++;
        return Promise.resolve(Response.json({ harnesses: [], sessions: [] }));
      }
      return fetch(url, opts);
    };
  })()`);
  for (const width of [1280, 390, 320]) {
    await evaluate('window.scans = 0');
    await evaluate("openSettings('general')");
    await pool.sessions.get(id).send('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    await waitFor(() => evaluate(`window.innerWidth === ${width}`), 'resized settings window');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('[data-settings-tab]'), t => t.dataset.settingsTab)"),
      ['general', 'models', 'autonomy', 'tools', 'memory', 'developer']);
    assert.equal(await evaluate("document.querySelector('#settings-section-picker').checkVisibility()"), width <= 390);
    for (const pane of ['general', 'models', 'autonomy', 'tools', 'developer', 'memory']) {
      await evaluate(`selectSettingsPane('${pane}')`);
      assert.equal(await evaluate(`document.querySelector('#settings-pane-${pane}').checkVisibility() &&
        document.querySelector('.settings-body').scrollWidth <= document.querySelector('.settings-body').clientWidth + 2`), true, width + ' / ' + pane);
    }
    await evaluate(`(() => {
      const input = document.querySelector('#settings-global-search');
      input.value = 'import history';
      input.dispatchEvent(new Event('input'));
    })()`);
    assert.equal(await evaluate('window.scans'), 0);
    await evaluate("document.querySelector('.settings-search-hit').click()");
    await waitFor(() => evaluate("document.querySelector('#show-chat-import').checkVisibility()"), 'workspace picker');
    assert.equal(await evaluate('window.scans'), 0);
    await evaluate("document.querySelector('#show-chat-import').click()");
    await waitFor(() => evaluate("window.scans === 1 && document.querySelector('#import-heading').checkVisibility()"), 'import opened explicitly');
    await evaluate("document.querySelector('#settings-import-back').click()");
    assert.equal(await evaluate("document.querySelector('#settings-import-open').checkVisibility()"), true);
    await evaluate(`(() => {
      const input = document.querySelector('#settings-global-search');
      document.querySelector('#hypertuner-card').closest('details').open = false;
      input.value = 'HyperTuner';
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    })()`);
    await waitFor(() => evaluate("document.querySelector('#hypertuner-card').checkVisibility()"), 'search expands tuning');
    await evaluate("openSettings('overseer')");
    assert.equal(await evaluate("document.querySelector('#overseer-backup-select').checkVisibility()"), true);
    await evaluate("openSettings('overwatch')");
    assert.equal(await evaluate("document.querySelector('#overwatch-panel').checkVisibility()"), true);
    assert.equal(await evaluate(`['#overseer-backup-select', '#overwatch-sweep-model', '[data-overwatch-mode="scheduled"]'].every(selector => {
      const el = document.querySelector(selector);
      return el && el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 2;
    })`), true, width + ' / supervision controls');
    await evaluate("openSettings('schedules')");
    await waitFor(() => evaluate("!document.querySelector('#settings-dialog').open && G0DLoops.isOpen()"), 'legacy schedules shortcut');
    await evaluate('G0DLoops.close()');
  }
  await evaluate("window.scans = 0");
  await evaluate("openSettings('import', { migrate: true })");
  assert.deepEqual(await evaluate("Array.from(document.querySelector('#workspace-source').options, o => o.value)"),
    ['codex', 'claude', 'antigravity', 'gemini', 'pi']);
  await evaluate("document.querySelector('#workspace-scan').click()");
  await waitFor(() => evaluate("!!document.querySelector('#workspace-apply')"), 'workspace preview');
  // A queued close from the previous Settings visit can arrive after a quick reopen.
  await evaluate("document.querySelector('#settings-dialog').dispatchEvent(new Event('close'))");
  assert.equal(await evaluate("!!document.querySelector('#workspace-apply')"), true, 'prior close must not discard a new preview');
  for (const value of ['claude','antigravity','gemini','pi','codex']) {
    await evaluate("(() => { const app = document.querySelector('#workspace-source'); app.value = '" + value + "'; app.dispatchEvent(new Event('change')); })()");
    assert.equal(await evaluate("!!document.querySelector('#workspace-apply')"), false, 'switching apps clears the review');
    await evaluate("document.querySelector('#workspace-scan').click()");
    await waitFor(() => evaluate("!!document.querySelector('#workspace-apply')"), value + ' review');
    assert.equal(await evaluate("document.querySelector('#workspace-apply').disabled"), value !== 'codex');
  }
  assert.equal(await evaluate('window.scans'), 0, 'Review should not scan unrelated apps');
  assert.equal(await evaluate("document.querySelector('.settings-body').scrollWidth <= document.querySelector('.settings-body').clientWidth + 2"), true);
  await evaluate("document.querySelector('#workspace-apply').click()");
  await waitFor(() => evaluate("!!document.querySelector('#workspace-library summary')"), 'imported chat');
  await evaluate("document.querySelector('#workspace-library summary').click()");
  await evaluate("document.querySelector('[data-move=archive]').click()");
  await waitFor(() => evaluate("document.querySelector('#workspace-transcript').innerText.includes('My synthetic project')"), 'archived transcript');
  assert.equal(await evaluate('window.scans'), 0);
});
