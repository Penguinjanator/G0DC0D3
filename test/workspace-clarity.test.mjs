import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/server.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';

test('chat context, task labels and optional navigation preferences survive a reload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-clarity-'));
  const providers = new Map([['mock', { id: 'mock', kind: 'http', available: true }]]);
  const app = await createApp({ dataDir: dir, providers, startScheduler: false, cliDiscovery: { home: dir, environment: { PATH: '' } } });
  const pool = new BrowserPool({ forceHeadless: true }), sid = 'reader';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const rt = app.runtime;
  createSetup(rt.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  const workspace = join(dir, 'project');
  await mkdir(workspace);
  const { id } = await rt.createTask({ workspace, objective: 'Draft an agenda', providers: ['mock'] });
  rt.store.updateTask(id, task => ({ ...task, status: 'paused' }));
  for (const foldedEvents of [1, 4, 0]) rt.store.appendEvent(id, 'task.compacted', { foldedEvents });
  await app.listen(0);
  const ev = async expression => JSON.parse((await pool.evaluate(sid, { expression: `JSON.stringify(${expression})` })).result);
  const wait = expr => waitForBrowserState(pool, sid, expr, expr, 15000);
  const key = (value, target = 'document.body') => ev(`${target}.dispatchEvent(new KeyboardEvent('keydown', { key: '${value}', bubbles: true, cancelable: true }))`);
  await pool.open(sid, { url: app.accessUrl, viewport: { width: 1150, height: 800 } });
  await wait("Boolean(window.G0DApp && !refreshing && document.querySelector('.task-item-status'))");
  assert.equal(await ev("$('.task-item-status').textContent"), 'Paused');
  assert.equal(await ev("document.querySelectorAll('.task-item-row [data-task-menu-trigger]').length"), 1);
  await ev("($('.task-item-row [data-task-menu-trigger]').click(), true)");
  await wait("Boolean($('.task-row-menu [data-rename-task]')?.checkVisibility())");
  await ev("($('.task-item-row [data-task-menu-trigger]').click(), true)");
  await wait("document.querySelectorAll('.context-note').length === 1");
  assert.match(await ev("$('.context-note').innerText"), /summarized for the model/);
  await ev("(openSettings('general'), true)");
  await wait("Boolean($('#settings-theme-grid [data-select-theme=contrast]'))");
  await ev("($('#settings-theme-grid [data-select-theme=contrast]').click(), true)");
  await wait("document.documentElement.dataset.themeSkin === 'contrast'");
  await ev("($('select[data-navigation-keys]').closest('details').querySelector('summary').click(), true)");
  await wait("$('select[data-navigation-keys]').checkVisibility()");
  const { nodes } = await pool.sessions.get(sid).send('Accessibility.getFullAXTree', {});
  for (const label of ['Focus message composer', 'Previous / next tab', 'Next / previous changed file']) {
    assert.ok(nodes.some(n => n.role?.value === 'combobox' && n.name?.value === label), label);
  }
  const theme = nodes.find(n => n.role?.value === 'button' && n.name?.value?.includes('High Contrast'));
  assert.equal(theme?.properties?.find(p => p.name === 'pressed')?.value.value, 'true');
  for (const [name, value] of [['focusKey', 'f'], ['fileKeys', ''], ['tabKeys', 'hl']]) {
    await ev(`(() => {
      const select = $('select[data-navigation-keys=${name}]');
      select.value = '${value}';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.equal(await ev(`G0DQol.get().${name}`), value);
  }
  await ev("($('#settings-dialog').close(), true)");
  await pool.open(sid, { url: new URL('/', app.accessUrl).href, viewport: { width: 400, height: 740 } });
  await wait("Boolean(window.G0DApp && !refreshing && document.querySelector('.context-note'))");
  assert.equal(await ev('document.documentElement.dataset.themeSkin'), 'contrast');
  assert.equal(await ev("getComputedStyle($('.context-note')).color"), 'rgb(221, 221, 221)');
  assert.equal(await ev("document.documentElement.scrollWidth <= innerWidth"), true);
  assert.equal(await ev("$('#shortcuts-dialog [data-navigation-keys=fileKeys]').textContent"), 'Off');
  assert.equal(await ev("G0DQol.get().tabKeys"), 'hl');
  assert.equal(await key('/'), true);
  assert.equal(await key('f'), false);
  assert.equal(await ev('document.activeElement.id'), 'composer-input');
  assert.equal(await key('f', 'document.activeElement'), true);
  await ev("(G0DQol.update({ focusKey: 'invalid' }), true)");
  assert.equal(await ev('G0DQol.get().focusKey'), '/');
});
