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
  const pool = new BrowserPool({ forceHeadless: true }), id = 'composer-controls';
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
  // Check the fixture over HTTP before the browser starts its own first refresh.
  // This separates cold runtime startup from a blocked or broken composer.
  const stateResponse = await fetch(root + '/api/state', {
    headers: { 'x-g0d-request': '1' }, signal: AbortSignal.timeout(30000),
  });
  assert.equal(stateResponse.status, 200);
  assert.equal((await stateResponse.json()).setup.status, 'deferred');
  const launch = () => pool.open(id, { url: root, viewport: { width, height } });
  try {
    await launch();
  } catch (error) {
    // macOS CI can kill Chromium before its debug port opens. Never retry UI actions.
    if (process.platform !== 'darwin' || error.code !== 'BROWSER_LAUNCH_FAILED' ||
        !error.message.startsWith('Contained browser exited early (signal SIGKILL)')) throw error;
    t.diagnostic('Chromium was killed before startup. Retrying launch once.');
    await launch();
  }
  // Polling can run while the composer is usable. Wait for the rendered controls
  // and keep the two-frame hit test above for each actual click.
  await waitFor(() => read("document.readyState === 'complete' && document.fonts.status === 'loaded' && !!window.G0DApp"),
    'loaded workspace scripts and fonts', 30000);
  await waitFor(() => read("state.setup?.status === 'deferred'"), 'workspace to load the deferred setup state', 30000);
  await waitFor(() => read("!document.querySelector('dialog[open]')"), 'unobstructed composer', 20000);
  await waitFor(() => read("!state.tasks.length && document.querySelector('#composer-input')?.checkVisibility() && !document.querySelector('#composer-input').disabled"),
    'enabled composer in the empty workspace');

  assert.deepEqual(await read("Array.from(document.querySelectorAll('#composer-delivery-label [data-delivery]'), x => x.dataset.delivery)"), ['steer', 'queue']);
  assert.equal(await read("document.querySelector('#composer-commands').textContent"), 'Commands');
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
  await clickStable('[data-commands-tab="slash"]');
  await clickStable('[data-quick-cmd-cat="chat"]');
  assert.ok(await read("document.querySelector('#commands-popover [data-quick-cmd-cat=chat][aria-selected=true]')?.checkVisibility()"), 'chat filter keeps the picker open');
  await clickStable('[data-quick-cmd-cat="all"]');
  await pool.act(id, { action: 'type', selector: '#commands-popover-search', text: '/plan' });
  await clickStable('[data-quick-slash-cmd="/plan"]');
  const draft = "document.querySelector('#composer-input').value";
  await waitFor(async () => (await read(draft)) === 'Keep this draft' && await read("document.querySelector('#commands-popover').classList.contains('hidden')"), 'mode switch preserves the draft');
  await openCommands();
  assert.equal(await read("document.querySelector('[data-commands-tab=slash]').getAttribute('aria-selected')"), 'true');
  assert.equal(await read("localStorage.getItem('g0dc0d3.commandsPopoverTab')"), 'slash');
  await pool.act(id, { action: 'type', selector: '#commands-popover-search', text: '/rename' });
  await clickStable('[data-quick-slash-cmd="/rename"]');
  await waitFor(async () => (await read(draft)) === '/rename Keep this draft', 'command takes arguments without sending');
  await openCommands();
  await clickStable('[data-commands-tab="bang"]');
  await clickStable('[data-quick-cmd-cat="mine"]');
  assert.ok(await read("document.querySelector('#commands-popover [data-quick-cmd-cat=mine][aria-selected=true]')?.checkVisibility()"), 'mine filter keeps the picker open');
  await clickStable('[data-quick-cmd-cat="all"]');
  const first = '#commands-popover-list [data-quick-cmd-tag]:first-child';
  const tag = await read("document.querySelector('" + first + "').dataset.quickCmdTag");
  await clickStable(first);
  await waitFor(async () => (await read("document.querySelector('#composer-input').value")) === tag + ' /rename Keep this draft', 'command inserted without sending');
  assert.ok(await read('promptLibrary.some(item => item.tag === ' + JSON.stringify(tag) + ')'));
  assert.equal(await read('state.tasks.length'), 0);

  if (!await read("document.querySelector('#sidebar').checkVisibility()")) await clickStable('#sidebar-toggle');
  assert.ok(await read(`(() => {
    const bell = document.querySelector('#notifications-toggle');
    const count = document.querySelector('#notifications-badge');
    bell.classList.add('has-unread');
    count.classList.remove('hidden');
    return ['1','12','99+'].every(n => {
      count.textContent = n;
      const box = count.getBoundingClientRect();
      return box.width > 0 && box.left >= bell.querySelector('svg').getBoundingClientRect().right
        && box.right <= bell.getBoundingClientRect().right;
    });
  })()`), 'notification counts fit beside the bell');
  assert.ok(await read("document.querySelector('#settings-open').getBoundingClientRect().bottom <= innerHeight"));
  await clickStable('#settings-open');
  await waitFor(() => read("document.querySelector('#settings-dialog').open"), 'settings open');
  await pool.evaluate(id, { expression: "document.querySelector('#about-open').scrollIntoView({block:'center', behavior:'instant'})" });
  await clickStable('#about-open');
  await waitFor(() => read("document.querySelector('#about-dialog').open && document.querySelector('#about-content').textContent.includes('License')"), 'license available from Settings');
  await clickStable('#about-dialog .dialog-close');
  assert.equal(await read("document.querySelector('#settings-dialog').open"), true);
});
