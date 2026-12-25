// Disposable first-session walkthrough. All model calls terminate in this fixture.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { waitFor } from '../test/helpers/wait-for.mjs';

const dir = await mkdtemp(join(tmpdir(), 'first-session-'));
const calls = [];
const providers = new Map(['Astra Local', 'Neon Local', 'Laptop 8B'].map(label => {
  const id = 'local:' + label.split(' ')[0].toLowerCase();
  return [id, {
    id, label, model: id, available: true, kind: 'http', baseUrl: 'http://127.0.0.1:11434/v1',
    async turn(ctx) {
      calls.push([id, ctx.task.effort]);
      if (calls.length === 1) return { type: 'error', code: 'provider_configuration', retryable: false, message: 'Model unavailable' };
      return { type: 'message', text: '1. Inspect the heading.\n2. Review the change.', finish: 'done' };
    },
  }];
}));
const app = await createApp({ dataDir: dir, auth: false, providers, startScheduler: false,
  cliDiscovery: { home: dir, environment: { HOME: dir, PATH: dir } } });
const pool = new BrowserPool();
const id = 'first-use';
const read = async expr => JSON.parse((await pool.evaluate(id, { expression: 'JSON.stringify((' + expr + ') ?? null)' })).result);
const click = selector => pool.act(id, { action: 'click', selector, waitMs: 120 });
const key = key => pool.act(id, { action: 'press', key, waitMs: 120 });
const type = (selector, text) => pool.act(id, { action: 'type', selector, text, waitMs: 100 });
const visible = selector => waitFor(() => read(`document.querySelector('${selector}')?.checkVisibility()`), selector);
try {
  const url = await app.listen(0);
  await pool.open(id, { url, viewport: { width: 1280, height: 760 }, waitMs: 500 });
  await visible('#setup-memory');
  for (const preference of [true, false]) {
    if (!preference) await click('#setup-recall');
    await click('#setup-memory');
    assert.equal(await read("$('#setup-recall').checkVisibility()"), false);
    await visible('#setup-recall-paused');
    await click('#setup-memory');
    assert.equal(await read("$('#setup-recall').checked"), preference);
  }
  await click('#setup-skip');
  for (const query of ['Add project', 'Attach repository', 'Folder', 'Airgap', 'Local Only']) {
    await click('#command-open');
    await type('#palette-input', query);
    assert.match(await read("$('#command-option-0').innerText"), /Airgap|Local/.test(query) ? /Privacy/ : /Attach folder/);
    await key('Escape');
  }
  for (const query of ['Airgap', 'local only', 'cross-chat recall', 'Add project']) {
    await click('#settings-open');
    await type('#settings-global-search', query);
    await visible('.settings-search-hit');
    const target = await read("$('.settings-search-hit').innerText");
    assert.match(target, query === 'Add project' ? /Attach folder/ : query === 'cross-chat recall' ? /Use other chats/ : /Local endpoints only/);
    await key('Escape');
  }
  console.log('PASS Privacy preferences and nine search routes');
  await click('#composer-model');
  await type('#model-picker-search', 'Neon');
  await key('Enter');
  await type('#composer-input', 'Review the heading');
  await key('Enter');
  await visible('[data-model-settings]');
  await click('[data-model-settings]');
  await visible('#settings-dialog');
  await key('Escape');
  await click('[data-connection-task] [data-action="resume"]');
  await waitFor(() => read("selectedData.task.status === 'completed'"), 'retry');
  assert.deepEqual(calls, [['local:neon', 'medium'], ['local:neon', 'medium']]);
  await click('#new-thread');
  await click('#command-open');
  await type('#palette-input', 'plan');
  await key('Enter');
  await type('#composer-input', 'Plan a heading edit');
  await key('Enter');
  await visible('#plan-approve-build');
  assert.equal(await read("!!$('#task-controls [data-action=resume]')"), false);
  assert.equal(calls.length, 3);
  console.log('PASS Connection recovery and plan actions');
  for (const [width, height] of [[390, 640], [640, 360]]) {
    await pool.open(id, { url, viewport: { width, height }, waitMs: 550 });
    await read("applyTextSize('extra-large')");
    await visible('#composer-model');
    await click('#composer-model');
    await visible('.model-picker-option');
    const sizes = await read(`(() => {
      const option = $('.model-picker-option');
      const area = $('#model-picker-results').getBoundingClientRect();
      const effort = $('#composer-model-effort');
      return { row: option.innerText, height: area.height, thermo: $('#model-picker-thermo').checkVisibility(),
        effort: effort.innerText, clipped: effort.getBoundingClientRect().right > $('#composer-model').getBoundingClientRect().right + 1,
        overflow: document.documentElement.scrollWidth - innerWidth };
    })()`);
    console.log(width, sizes);
    assert.match(sizes.row, /Local endpoint/i);
    assert.doesNotMatch(sizes.row, /Live ·|· HTTP/);
    assert.match(sizes.effort, /Med/);
    assert.ok(!sizes.clipped && !sizes.thermo && sizes.height >= 60 && sizes.overflow <= 0);
    await key('Escape');
  }
  console.log('PASS Largest text in portrait and landscape');
} finally {
  await pool.closeAll();
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
