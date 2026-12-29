import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { openConclaveFixture } from './helpers/conclave-browser.mjs';
import { waitFor } from './helpers/wait-for.mjs';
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
    await click('#inline-verification button[type=submit]');
    await wait('!settingsBusy && Boolean(selectedData.task.checks.length)', 'saved checks');
    await click('[data-pane=close]');
  };

  await click('#composer-project');
  await type('[data-project-quick-input]', project);
  await wait(`$('[data-project-quick-input]')?.value === ${JSON.stringify(project)}`, 'project path entered');
  await click('[data-project-quick-form] button[type=submit]');
  await wait('Boolean(pendingProjectPreview && !pendingProjectPreview.loading)', 'project folder scan');
  assert.equal(await read('Boolean(pendingProjectPreview.snapshotHash)'), 'true', await read('pendingProjectPreview.error || "project folder not attached"'));
  await type('#composer-input', 'Change the heading to Hello Alice.', true);
  await summary('1 file not applied');
  await wait("Boolean($('#artifact-dock iframe')?.checkVisibility())", 'live preview');
  const preview = await read("$('#artifact-dock iframe').src");
  await click('.result-summary [data-tab=changes]');
  await wait("!$('#artifact-dock').checkVisibility() && $('.diff-viewer').clientWidth > 300 && $('#panel-timeline').checkVisibility()", 'expanded diff');
  await click('#task-views-menu summary');
  await click('.workspace-tab[data-tab=timeline]');
  await wait("$('#artifact-dock').checkVisibility()", 'preview restored');
  assert.equal(await read("$('#artifact-dock iframe').src"), preview);
  await click('[data-review-checks]');
  await wait("Boolean($('#inline-verification .check-chip')?.checkVisibility())", 'suggested project check');
  await click('#inline-verification .check-chip');
  await save();
  await summary('1 check saved · commands off');
  assert.equal(await read("Boolean($('[data-run-checks]'))"), 'false');
  await click('.result-summary summary');
  await click('.result-summary [data-action=accept]');
  await summary('Owner accepted');
  assert.equal(await fs.readFile(original, 'utf8'), '<h1>Welcome</h1>');
  await click('#new-thread');
  await click('[data-select-task]');
  await summary('1 file not applied');
  await click('.result-summary [data-tab=changes]');
  await click('#panel-changes [data-source-preview]');
  await wait("!$('#source-review-confirm').disabled", 'reviewed source file');
  await click('#source-review-confirm');
  await summary('Applied to your project');
  assert.equal(await fs.readFile(original, 'utf8'), '<h1>Hello Alice</h1>');

  await click('[data-pane=close]');
  await type('#composer-input', 'Check the file again.', true);
  await summary('Checks from an earlier request');
  await click('[data-review-checks]');
  await click('#inline-verification .verify-text');
  await type('#inline-checks', '@file index.html');
  await save();
  await summary('1 check saved · not run');
  await click('[data-review-checks]');
  await click('#inline-run');
  await click('#confirm-cancel');
  assert.equal(calls, 3);
  await click('#inline-run');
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
  const shell = () => rt.runOwnerCommand(id, {command:'node --version', expectedEpoch:rt.getTask(id).epoch, expectedSnapshotHash:snapshotHash});
  await assert.rejects(shell(), {code:'CHECKS_DENIED'});
  const old = configure('@file missing.txt');
  assert.equal((await run(old)).verification.status, 'fail');
  const fresh = configure('@file proof.txt');
  await assert.rejects(run(old), { code: 'CHECKS_STALE' });
  await assert.rejects(run({ ...fresh, commands: ['node --version'] }), { code: 'CHECKS_STALE' });
  const checking = run(fresh);
  await assert.rejects(run(fresh), { code: 'TASK_ACTIVE' });
  assert.equal((await checking).verification.status, 'pass');
  rt.updateExecution(id, { enabled: true, network: false });
  await assert.rejects(shell(), {code:'CHECKS_DENIED'});
  await assert.rejects(run(configure('node --version')), { code: 'CHECKS_DENIED' });
  if (process.platform === 'darwin' || process.platform === 'linux') {
    rt.store.updateTask(id, task => ({ ...task, permissionRules: [{ tool: 'process.run', action: 'ask' }] }));
    const output = await shell();
    assert.equal(output.exitCode, 0);
    assert.match(output.stdout, /^v/);
    assert.equal(rt.getTask(id).verification, null);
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
  if (process.platform === 'darwin' || process.platform === 'linux') {
    await rt.accept(id, freshHash);
    const execute = command => rt.runOwnerCommand(id, {
      command, expectedEpoch: rt.getTask(id).epoch, expectedSnapshotHash: freshHash,
    });
    assert.equal((await execute('node --version')).exitCode, 0);
    assert.equal(rt.getTask(id).acceptedSnapshotHash, freshHash);
    assert.equal((await execute('printf modified > proof.txt')).exitCode, 0);
    const edited = rt.getTask(id);
    assert.equal(edited.status, 'waiting_input');
    assert.equal(edited.blocker.code, 'UNREGISTERED_ACCEPTANCE');
    assert.equal(edited.acceptedSnapshotHash, undefined);
    assert.equal(edited.completedAt, undefined);
    assert.equal(edited.verification, null);
    await assert.rejects(rt.accept(id, freshHash), { code: 'ACCEPTANCE_STALE' });
  }
  assert.equal(calls, 0);
});

test('a new change in the same hunk must start unreviewed', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-project-review-')));
  const project = path.join(dir, 'site'), original = path.join(project, 'index.html');
  await fs.mkdir(project);
  await fs.writeFile(original, '<h1>Welcome</h1>');
  let calls = 0;
  const provider = {
    id: 'demo', model: 'Hermes-4-405B', label: 'Demo', kind: 'http', available: true,
    baseUrl: 'https://example.invalid/v1', capabilities: { tools: true, nativeTools: true },
    async turn(context) {
      if (++calls === 1 || calls === 3) {
        const expectedHash = context.files.find(file => file.path === 'index.html')?.sha256 ?? null;
        return { type: 'tool', calls: [{ id: 'heading'+calls, name: 'repo.write', args: { path: 'index.html', content: calls===1 ? '<h1>Hello Alice</h1>' : '<h1>Hello Mina</h1>', expectedHash } }], finish: 'continue' };
      }
      return { type: 'message', text: calls===2?'The heading says Hello Alice.':'The heading says Hello Mina.', finish: 'done' };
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
  // The preview and the result card can move while the last refresh settles.
  // Require the same visible button in the same place before a single real click.
  const openChanges = async () => {
    await wait(`(async () => {
      const button = $('.result-summary [data-tab=changes]');
      if (refreshing || refreshQueued || !button?.checkVisibility() || button.disabled) return false;
      const before = button.getBoundingClientRect();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const after = button.getBoundingClientRect();
      return !refreshing && !refreshQueued && button.isConnected && button.checkVisibility()
        && before.x === after.x && before.y === after.y;
    })()`, 'stable review button');
    await click('.result-summary [data-tab=changes]');
  };
  const summary = text => wait(`Boolean($('.result-summary')?.innerText.includes(${JSON.stringify(text)}))`, text);
  await click('#composer-project');
  await type('[data-project-quick-input]', project, true);
  await wait('Boolean(pendingProjectPreview?.snapshotHash)', 'project folder attached');
  await type('#composer-input', 'Change the heading to Hello Alice.', true);
  await summary('1 file not applied');
  await wait("Boolean($('#artifact-dock iframe')?.checkVisibility())", 'live preview');
  await openChanges();
  await wait("$('.diff-viewer')?.innerText.includes('Alice')", 'first diff');

  // The diff can render while work is draining. Read the first available
  // review state atomically, without waiting for the expected value.
  const pressed = () => waitFor(
    () => read("$('.diff-viewer .hunk-accept')?.getAttribute('aria-pressed') || ''"),
    'review control in the current diff',
  );
  assert.equal(await pressed(), 'false');
  await click('.hunk-accept');
  assert.equal(await pressed(), 'true');
  await click('.diff-mode-btn[data-diff-view-mode=split]');
  assert.equal(await pressed(), 'true');
  await click('.diff-mode-btn[data-diff-view-mode=unified]');
  await pool.act(id, {action:'hover', selector:'.diff-add'}, {privacy:{localOnly:false}});
  await click('.diff-add [data-diff-comment]');
  await type('.diff-comment-input','Please keep this heading.');
  await click('.diff-comment-box button[type=submit]');
  assert.match(await read("$('#review-notes').innerText"), /new:L1/);
  await click('#review-notes button');
  await click('#task-views-menu summary');
  await click('.workspace-tab[data-tab=timeline]');
  await type('#composer-input', 'Change the heading to Hello Mina.', true);
  await wait("selectedData?.diff?.[0]?.after?.includes('Mina') && !selectedData.task.draining && !ACTIVE.has(selectedData.task.status) && !!$('.result-summary [data-tab=changes]')", 'updated diff');
  await openChanges();
  await wait("$('.diff-viewer')?.innerText.includes('Mina')", 'open new diff');
  assert.equal(await fs.readFile(original, 'utf8'), '<h1>Welcome</h1>');
  assert.equal(await pressed(), 'false', 'Hello Mina incorrectly inherited the review mark for Hello Alice');
  await wait("$('#turn-scope').options.length >= 3", 'two edit checkpoints');
  await read("$('#turn-scope').selectedIndex=1; $('#turn-scope').dispatchEvent(new Event('change')); true");
  await wait("$('#turn-diff').innerText.includes('Hello Mina')", 'exact second turn');
  assert.match(await read("$('#turn-diff').innerText"), /-<h1>Hello Alice/);
  await assert.rejects((await import('../src/git.mjs')).gitTurnDiff(project, 'HEAD'));
  await click('[data-pane=commands]');
  await click('#console-tabs button:last-child');
  assert.equal(await read("$('#terminal-command').disabled"), 'true');
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const taskId = await read('selectedId');
    app.runtime.updateExecution(taskId, { enabled:true, network:false });
    await read('refresh().then(() => true)');
    await wait("!$('#terminal-command').disabled", 'shell became available');
    await type('#terminal-command', 'node --version', true);
    await click('#confirm-accept');
    await wait("/v[0-9]+/.test($('#terminal-output').innerText) && $('#terminal-output').innerText.includes('Exit 0')", 'owner terminal output');
    await click('#console-tabs button:nth-child(3)');
    assert.equal(await read("$('#terminal-output').innerText"), '');
    await click('#console-tabs button:nth-child(2)');
    assert.match(await read("$('#terminal-output').innerText"), /Exit 0/);
    assert.equal(calls, 4);
  }
});

test('conversation chats without configured checks or project copies suppress the manual review banner', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-quiet-review-')));
  let calls = 0;
  const provider = {
    id: 'demo', model: 'Hermes-4-405B', label: 'Demo', kind: 'http', available: true,
    baseUrl: 'https://example.invalid/v1', capabilities: { tools: true, nativeTools: true },
    async turn() {
      if (++calls === 1) {
        return { type: 'tool', calls: [{ id: 'w1', name: 'repo.write', args: { path: 'notes.md', content: '# Draft\n' } }], finish: 'continue' };
      }
      return { type: 'message', text: 'Saved notes.md.', finish: 'done' };
    },
  };
  const app = await createApp({ dataDir: path.join(dir, 'data'), providers: new Map([[provider.id, provider]]),
    auth: false, startScheduler: false, cliDiscovery: { home: dir, environment: { PATH: '' } } });
  const pool = new BrowserPool(), id = 'quiet-review';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await openConclaveFixture(app, pool, id, await app.listen(0));
  const wait = (expression, label) => waitForBrowserState(pool, id, expression, label, process.platform === 'win32' ? 45000 : 20000);
  const read = async expression => (await pool.evaluate(id, { expression })).result;
  const type = (selector, text, submit = false) => pool.act(id, { action: 'type', selector, text, clear: true, submit }, { privacy: { localOnly: false } });
  await type('#composer-input', 'Create notes.md', true);
  await wait("selectedData?.task?.status === 'waiting_input' && selectedData?.diff?.length === 1 && !refreshing", 'conversation turn completed with file diff');
  assert.equal(await read("Boolean($('.result-summary'))"), 'false');
  assert.equal(await read("taskStatusLabel(selectedData.task)"), 'Replied');
});
