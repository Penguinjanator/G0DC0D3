import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { openConclaveFixture } from './helpers/conclave-browser.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';

test('review preserves preview and distinguishes saved checks, acceptance and source application', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-project-review-')));
  const project = path.join(dir, 'site'), original = path.join(project, 'index.html');
  await fs.mkdir(project);
  await fs.writeFile(original, '<h1>Welcome</h1>');
  await fs.writeFile(path.join(project, 'package.json'), '{"scripts":{"test":"node --version"}}');
  let calls = 0;
  const provider = {
    id: 'demo', model: 'Hermes-4-405B', label: 'Demo', kind: 'http', available: true,
    baseUrl: 'https://example.invalid/v1', capabilities: { tools: true, nativeTools: true },
    async turn(context) {
      if (++calls === 1) {
        const expectedHash = context.files.find(file => file.path === 'index.html')?.sha256 ?? null;
        return { type: 'tool', calls: [{ id: 'heading', name: 'repo.write', args: { path: 'index.html', content: '<h1>Hello Alice</h1>', expectedHash } }], finish: 'continue' };
      }
      return { type: 'message', text: 'The heading says Hello Alice.', finish: 'done' };
    },
  };
  const app = await createApp({ dataDir: path.join(dir, 'data'), providers: new Map([[provider.id, provider]]),
    auth: false, startScheduler: false, cliDiscovery: { home: dir, environment: { PATH: '' } } });
  const pool = new BrowserPool(), id = 'project-review';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const click = await openConclaveFixture(app, pool, id, await app.listen(0));
  // Include AppContainer startup and the file worker's own 30-second deadline on Windows.
  const wait = (expression, label) => waitForBrowserState(pool, id, expression, label, process.platform === 'win32' ? 45000 : 20000);
  const read = async expression => (await pool.evaluate(id, { expression })).result;
  const type = (selector, text, submit = false) => pool.act(id, { action: 'type', selector, text, clear: true, submit }, { privacy: { localOnly: false } });
  const summary = text => wait(`Boolean($('.result-summary')?.innerText.includes(${JSON.stringify(text)}))`, text);
  const save = async () => {
    await click('#checks-form button[type=submit]');
    await wait('!settingsBusy && Boolean(selectedData.task.checks.length)', 'saved checks');
    await click('#settings-dialog [data-close="settings-dialog"]');
  };

  await click('#composer-project');
  await type('[data-project-quick-input]', project, true);
  await wait('Boolean(pendingProjectPreview?.snapshotHash)', 'project folder attached');
  await type('#composer-input', 'Change the heading to Hello Alice.', true);
  await summary('1 file not applied');
  await wait("Boolean($('#artifact-dock iframe')?.checkVisibility())", 'live preview');
  const preview = await read("$('#artifact-dock iframe').src");
  await click('.result-summary [data-tab=changes]');
  await wait("!$('#artifact-dock').checkVisibility() && $('.diff-viewer').clientWidth > 600", 'expanded diff');
  await click('#task-views-menu summary');
  await click('.workspace-tab[data-tab=timeline]');
  await wait("$('#artifact-dock').checkVisibility()", 'preview restored');
  assert.equal(await read("$('#artifact-dock iframe').src"), preview);
  await click('[data-review-checks]');
  await wait("Boolean($('#checks-form .check-chip')?.checkVisibility())", 'suggested project check');
  await click('#checks-form .check-chip');
  await save();
  await summary('1 check saved · commands off');
  assert.equal(await read("Boolean($('[data-run-checks]'))"), 'false');
  await click('.result-summary [data-action=accept]');
  await summary('Owner accepted');
  assert.equal(await fs.readFile(original, 'utf8'), '<h1>Welcome</h1>');
  await click('#new-thread');
  await click('[data-select-task]');
  await summary('1 file not applied');
  await click('.result-summary [data-source-preview]');
  await wait("!$('#source-review-confirm').disabled", 'reviewed source file');
  await click('#source-review-confirm');
  await summary('Applied to your project');
  assert.equal(await fs.readFile(original, 'utf8'), '<h1>Hello Alice</h1>');

  await type('#composer-input', 'Check the file again.', true);
  await summary('Checks from an earlier request');
  await click('[data-review-checks]');
  await click('#checks-form .verify-text');
  await type('#settings-checks', '@file index.html');
  await save();
  await summary('1 check saved · not run');
  await click('[data-run-checks]');
  await click('#confirm-cancel');
  assert.equal(calls, 3);
  await click('[data-run-checks]');
  await click('#confirm-accept');
  await summary('1 check saved · passed');
  assert.equal(calls, 3);
  assert.equal(await read('selectedData.task.status'), 'waiting_input');
  assert.equal(await read('selectedData.task.execution.enabled'), 'false');
});

test('manual verification is snapshot-bound, serialized, and never resumes an agent', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-review-')));
  const workspace = path.join(root, 'ws');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'proof.txt'), 'hello');
  let calls = 0;
  const provider = { id: 'local', async turn() { calls++; throw Error('unexpected model turn'); } };
  const app = await createApp({ dataDir: path.join(root, 'data'), providers: new Map([[provider.id, provider]]),
    auth: false, startScheduler: false, cliDiscovery: { home: root, environment: { PATH: '' } } });
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const rt = app.runtime;
  const { id } = await rt.createTask({ workspace, objective: 'Check proof', providers: [provider.id],
    permissionRules: [{ tool: 'process.run', action: 'deny' }] });
  rt.store.updateTask(id, task => ({ ...task, status: 'waiting_input', blocker: { code: 'UNREGISTERED_ACCEPTANCE' } }));
  const { taskSnapshot } = await import('../src/runtime-helpers.mjs');
  const { snapshotHash } = await taskSnapshot(workspace);
  function configure(command) {
    const task = rt.updateChecks(id, [{ name: 'proof', command }]);
    return { expectedEpoch: task.epoch, expectedSnapshotHash: snapshotHash, commands: [command] };
  }
  const run = opts => rt.runSavedChecks(id, opts);
  const old = configure('@file missing.txt');
  assert.equal((await run(old)).verification.status, 'fail');
  const fresh = configure('@file proof.txt');
  await assert.rejects(run(old), { code: 'CHECKS_STALE' });
  await assert.rejects(run({ ...fresh, commands: ['node --version'] }), { code: 'CHECKS_STALE' });
  const checking = run(fresh);
  await assert.rejects(run(fresh), { code: 'TASK_ACTIVE' });
  assert.equal((await checking).verification.status, 'pass');
  rt.updateExecution(id, { enabled: true, network: false });
  await assert.rejects(run(configure('node --version')), { code: 'CHECKS_DENIED' });
  if (process.platform === 'darwin' || process.platform === 'linux') {
    rt.store.updateTask(id, task => ({ ...task, permissionRules: [{ tool: 'process.run', action: 'ask' }] }));
    const approved = await run(configure('node --version'));
    assert.equal(approved.verification.status, 'pass', JSON.stringify(approved.verification.checks));
    assert.equal(approved.permissionRules[0].action, 'ask');
  }
  const passed = await run(configure('@file proof.txt'));
  const stale = { expectedEpoch: passed.epoch, expectedSnapshotHash: snapshotHash, commands: ['@file proof.txt'] };
  const events = rt.getEvents(id);
  await fs.writeFile(path.join(workspace, 'proof.txt'), 'different');
  await assert.rejects(run(stale), { code: 'CHECKS_STALE' });
  assert.deepEqual(rt.getTask(id), passed, 'stale checks must preserve the previous review and verification');
  assert.deepEqual(rt.getEvents(id), events);
  assert.equal(rt.runs.has(id), false);
  const freshHash = (await taskSnapshot(workspace)).snapshotHash;
  const reviewed = { ...stale, expectedSnapshotHash: freshHash };
  const pending = run(reviewed);
  rt.store.updateTask(id, task => ({ ...task, blocker: { ...task.blocker, message: 'Updated during snapshot' } }));
  const changed = rt.getTask(id);
  await assert.rejects(pending, { code: 'CHECKS_STALE' });
  assert.deepEqual(rt.getTask(id), changed);
  assert.equal((await run(reviewed)).verification.status, 'pass');
  assert.equal(calls, 0);
});
