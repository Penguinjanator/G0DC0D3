import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';
import { waitFor } from './helpers/wait-for.mjs';

for (const [width, height] of [[1280, 820], [860, 680], [640, 400]]) test('quick commands reopen and preserve a draft at ' + width, async t => {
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
  // Fonts and the compact options rail can move the target between pointer events.
  const clickStable = async selector => {
    await waitForBrowserState(pool, id, `(async () => {
      const button = document.querySelector(${JSON.stringify(selector)});
      if (!button?.checkVisibility() || button.disabled) return false;
      const before = button.getBoundingClientRect();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const after = button.getBoundingClientRect();
      return button.isConnected && !button.disabled && before.x === after.x && before.y === after.y
        && button.contains(document.elementFromPoint(after.x + after.width / 2, after.y + after.height / 2));
    })()`, 'stable ' + selector);
    await pool.act(id, { action: 'click', selector });
  };
  const openCommands = async () => {
    if (await read("document.querySelector('#composer-shell').matches('.composer-compact:not(.composer-options-open)')")) {
      await clickStable('#composer-options-toggle');
    }
    await clickStable('#composer-commands');
    await waitFor(() => read("document.querySelector('#composer-commands').getAttribute('aria-expanded') === 'true'"), 'open commands popover');
  };
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  await pool.open(id, { url: root, viewport: { width, height } });
  // Polling can run while the composer is usable. Wait for the rendered controls
  // and keep the two-frame hit test above for each actual click.
  await waitFor(() => read("document.readyState === 'complete' && document.fonts.status === 'loaded' && !!window.G0DApp"),
    'loaded workspace scripts and fonts', 30000);
  await waitFor(() => read("state.setup?.status === 'deferred' && !document.querySelector('dialog[open]')"),
    'deferred setup without an open dialog', 20000);
  await waitFor(() => read("!state.tasks.length && document.querySelector('#composer-input')?.checkVisibility() && !document.querySelector('#composer-input').disabled"),
    'enabled composer in the empty workspace');

  assert.deepEqual(await read("Array.from(document.querySelectorAll('#composer-delivery-label [data-delivery]'), x => x.dataset.delivery)"), ['steer', 'queue']);
  await openCommands();
  const options = "document.querySelectorAll('#commands-popover-list [data-quick-cmd-tag]').length";
  await waitFor(() => read(options), 'command list');
  assert.ok(await read(`(() => {
    const box = document.querySelector('#commands-popover').getBoundingClientRect();
    return box.top >= 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
  })()`), 'the whole command popover is inside the viewport');
  await pool.act(id, { action: 'type', selector: '#commands-popover-search', text: 'zzz-no-command-matches' });
  await waitFor(() => read("!!document.querySelector('.commands-popover-empty')"), 'no matches');
  await pool.act(id, { action: 'press', key: 'Escape' });
  await waitFor(() => read("document.querySelector('#composer-commands').getAttribute('aria-expanded') === 'false'"), 'closed');
  await pool.act(id, { action: 'type', selector: '#composer-input', text: 'Keep this draft' });
  await openCommands();
  await waitFor(() => read(options), 'reopened command list');
  const first = '#commands-popover-list [data-quick-cmd-tag]:first-child';
  const tag = await read("document.querySelector('" + first + "').dataset.quickCmdTag");
  await clickStable(first);
  await waitFor(async () => (await read("document.querySelector('#composer-input').value")) === tag + ' Keep this draft', 'command inserted without sending');
  assert.ok(await read('promptLibrary.some(item => item.tag === ' + JSON.stringify(tag) + ')'));
});
