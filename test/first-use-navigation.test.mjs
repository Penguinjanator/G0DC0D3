import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { openConclaveFixture } from './helpers/conclave-browser.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';

test('first-use navigation keeps project setup idle and first-turn planning read-only', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-first-use-'));
  const project = path.join(dir, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'example.txt'), 'original');
  let calls = 0;
  const provider = {
    id: 'demo', model: 'Hermes-4-405B', label: 'Demo', kind: 'http', available: true,
    baseUrl: 'https://example.invalid/v1', capabilities: { tools: true, nativeTools: true },
    async turn() {
      if (++calls % 2) return { type: 'tool', calls: [{ id: 'change', name: 'repo.write', args: { path: 'example.txt', content: 'changed' } }], finish: 'continue' };
      return { type: 'message', text: 'Plan only', finish: 'done' };
    },
  };
  const app = await createApp({ dataDir: path.join(dir, 'data'), providers: new Map([[provider.id, provider]]),
    auth: false, startScheduler: false, cliDiscovery: { home: dir, environment: { PATH: '' } } });
  const pool = new BrowserPool(), id = 'first-use';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const click = await openConclaveFixture(app, pool, id, await app.listen(0));
  const read = async expression => JSON.parse((await pool.evaluate(id, { expression: `(async () => JSON.stringify(await (${expression})))()` })).result);
  const wait = (expr, label) => waitForBrowserState(pool, id, expr, label, 20000);
  const command = query => read(`(() => {
    openCommands();
    document.querySelector('#palette-input').value = ${JSON.stringify(query)};
    renderCommands();
    return commandItems[0].title;
  })()`);
  for (const [alias, title] of [['conclave', 'Open The Conclave'], ['multi-agent', 'Open The Conclave'],
    ['harness', 'Open Harnesses'], ['harnesses', 'Open Harnesses'],
    ['example diff', 'Explore a finished change'], ['finished change', 'Explore a finished change']]) {
    assert.ok((await command(alias)).startsWith(title), alias);
  }
  await command('harness');
  await click('#command-option-0', 0);
  await wait("Boolean(document.querySelector('#na-attach')?.checkVisibility())", 'project prompt');
  await read(`(setPendingProject(${JSON.stringify(project)}), true)`);
  await wait("document.querySelector('#na-attach')?.textContent === 'Start project chat' && Boolean(pendingProjectPreview?.snapshotHash)", 'pending folder');
  await read("($('#composer-input').value = 'Unsent text', true)");
  await click('#na-attach', 0);
  await wait("selectedData?.task?.status === 'waiting_input' && selectedData.task.workspaceMode === 'copy'", 'idle project chat');
  assert.equal(await read("$('#composer-input').value"), 'Unsent text');
  assert.equal(calls, 0);
  for (const copy of [false, true]) {
    await read('(G0DConclave.close(), newConversation(), true)');
    if (copy) {
      await read(`(setPendingProject(${JSON.stringify(project)}), true)`);
      await read("executeSlashCommand('/plan')");
    } else {
      await command('Toggle Plan Mode');
      await click('#command-option-0', 0);
    }
    assert.equal(await read('(syncWorkspaceContext(), draftPlanMode)'), true);
    await read("(async () => { await startConversation('Make a plan'); return true; })()");
    await wait("selectedData?.task?.planMode && selectedData.task.status === 'waiting_input'", 'read-only plan');
    const task = app.runtime.getTask(await read('selectedId'));
    assert.equal(task.blocker?.code, 'PLAN_READY');
    const target = path.join(task.workspace, 'example.txt');
    if (copy) assert.equal(await fs.readFile(target, 'utf8'), 'original');
    else await assert.rejects(fs.stat(target), { code: 'ENOENT' });
    assert.equal(await read('draftPlanMode'), false);
  }
  assert.equal(calls, 4);
  assert.equal(await fs.readFile(path.join(project, 'example.txt'), 'utf8'), 'original');
});
