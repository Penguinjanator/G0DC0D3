import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessDaemonPool } from '../src/process-daemons.mjs';
import { CdpSession } from '../src/browser-env.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';
import { createApp } from '../src/server.mjs';

test('Continuity Gauntlet 1: PROCESS_NOT_FOUND returns active daemon IDs inline so models recover without extra turns', { skip: !isSandboxSupportedPlatform(), timeout: 30000 }, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'g0d-gauntlet-daemon-')));
  const pool = new ProcessDaemonPool();
  t.after(async () => {
    await pool.closeAll();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Empty pool tells the model no background processes are running
  assert.throws(
    () => pool.logs('t-empty', { processId: 'proc_missing' }),
    err => err.code === 'PROCESS_NOT_FOUND' && /No background processes are currently running/i.test(err.message),
  );

  const task = { id: 't-live', workspace: dir, execution: { enabled: true, network: false, timeoutMs: 30000 } };
  const started = await pool.start(task, { command: 'node -e "setInterval(() => {}, 10000)"', waitMs: 300 });
  assert.equal(started.running, true);

  // Stale ID on logs() and stop() surfaces the live running processId + command inline
  assert.throws(
    () => pool.logs(task.id, { processId: 'proc_stale999' }),
    err => err.code === 'PROCESS_NOT_FOUND' && err.message.includes(started.processId) && err.message.includes('running'),
  );
  await assert.rejects(
    () => pool.stop(task.id, { processId: 'proc_stale999' }),
    err => err.code === 'PROCESS_NOT_FOUND' && err.message.includes(started.processId),
  );
  await pool.stop(task.id, { processId: started.processId });
});

test('Continuity Gauntlet 2: stale BROWSER_ELEMENT_NOT_FOUND attaches fresh interactive refs inline', async () => {
  const fakeSession = Object.create(CdpSession.prototype);
  fakeSession.closed = false;
  fakeSession.disconnected = false;
  fakeSession.lastUrl = 'http://127.0.0.1:8666/';
  fakeSession._actInner = async () => {
    throw Object.assign(new Error('Snapshot reference is stale; take a new snapshot.'), { code: 'BROWSER_ELEMENT_NOT_FOUND' });
  };
  fakeSession.snapshot = async () => ({
    url: 'http://127.0.0.1:8666/live',
    elements: [
      { ref: '@e1', role: 'button', text: 'Launch Mission' },
      { ref: '@e2', role: 'textbox', placeholder: 'Model ID' },
    ],
  });

  await assert.rejects(
    () => fakeSession.act({ action: 'click', ref: '@e99' }, {}),
    err => err.code === 'BROWSER_ELEMENT_NOT_FOUND'
      && err.message.includes('Fresh snapshot on http://127.0.0.1:8666/live')
      && err.message.includes('@e1 [button] "Launch Mission"')
      && err.message.includes('@e2 [textbox] "Model ID"'),
  );
});

test('Continuity Gauntlet 3: compaction pins activeRuntime (live daemons, open browser URL, inspectedFiles) across compactions', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'g0d-gauntlet-compact-')));
  let srv;
  t.after(async () => {
    if (srv) await srv.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const ws = join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(join(ws, 'attacker.py'), 'print("ok")\n');
  const prov = {
    id: 'mock:compact', label: 'Mock', model: 'mock', kind: 'http', available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
  };
  srv = await createApp({ dataDir: join(dir, 'data'), providers: new Map([[prov.id, prov]]), auth: false, startScheduler: false });
  const created = await srv.runtime.createTask({
    title: 'Compaction continuity', objective: 'Keep state', workspace: ws, workspaceKind: 'conversation',
    providers: [prov.id], acceptance: { mode: 'owner' }, fixtureId: null,
  });

  // Simulate an active browser session + previously read files
  srv.runtime.broker.browser.sessions.set(created.id, { closed: false, lastUrl: 'http://127.0.0.1:8666/live', close: async () => {} });
  t.after(() => srv.runtime.broker.browser.sessions.delete(created.id));
  const events = [
    { seq: 1, type: 'tool.completed', data: { name: 'repo.read', status: 'succeeded', result: { ok: true, path: 'attacker.py' } } },
    { seq: 2, type: 'tool.completed', data: { name: 'repo.patch', status: 'succeeded', result: { ok: true, path: 'server.py' } } },
  ];
  const summary = srv.runtime._buildWorkingSummary(created, { snapshotHash: 'abc', files: [] }, events, 'periodic_checkpoint');
  assert.equal(summary.activeRuntime?.browserUrl, 'http://127.0.0.1:8666/live');
  assert.deepEqual(summary.activeRuntime?.inspectedFiles, ['attacker.py', 'server.py']);

  // Second compaction carries prior inspectedFiles forward even when older read events are folded out
  const taskWithPrev = { ...created, workingSummary: summary };
  const summary2 = srv.runtime._buildWorkingSummary(taskWithPrev, { snapshotHash: 'abc', files: [] }, [], 'periodic_checkpoint');
  assert.deepEqual(summary2.activeRuntime?.inspectedFiles, ['attacker.py', 'server.py']);
});

test('Continuity Gauntlet 4: non-fixture repetition attractor on primary auto-switches to backup model and completes without human intervention', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'g0d-gauntlet-switch-')));
  let srv;
  t.after(async () => {
    if (srv) await srv.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const ws = join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(join(ws, 'app.txt'), 'initial\n');

  let primaryTurns = 0;
  const primary = {
    id: 'mock:loopy-primary', label: 'Loopy Primary', model: 'loopy', kind: 'http', available: true,
    async turn() {
      primaryTurns++;
      // Keep returning identical non-progressing repo.list calls with changing IDs (simulating a model repetition attractor)
      return { type: 'tool', calls: [{ id: `loop-${primaryTurns}`, name: 'repo.list', args: { path: '.' } }] };
    },
  };
  let backupTurns = 0;
  const backup = {
    id: 'mock:healthy-backup', label: 'Healthy Backup', model: 'healthy', kind: 'http', available: true,
    async turn() {
      backupTurns++;
      if (backupTurns === 1) {
        return { type: 'tool', calls: [{ id: 'fix-1', name: 'repo.write', args: { path: 'result.txt', content: 'recovered-by-backup\n' } }] };
      }
      return { type: 'message', finish: 'done', text: 'Wrote result.txt cleanly after breaking the loop.' };
    },
  };

  srv = await createApp({
    dataDir: join(dir, 'data'),
    providers: new Map([[primary.id, primary], [backup.id, backup]]),
    auth: false,
    startScheduler: false,
  });
  const created = await srv.runtime.createTask({
    title: 'Loop recovery gauntlet',
    objective: 'Write result.txt',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: [primary.id, backup.id],
    policy: { mode: 'adaptive', maxAttempts: 10, maxNoProgressTurns: 5, maxCalls: 50 },
    acceptance: { mode: 'owner' },
    fixtureId: null,
  });

  const finished = await srv.runtime.run(created.id);
  assert.ok(['completed', 'waiting_input'].includes(finished.status), `Expected clean completion, got ${finished.status}: ${JSON.stringify(finished.blocker)}`);
  assert.ok(backupTurns >= 1, 'Expected runtime to auto-switch to healthy backup provider to break repetition attractor');
  const written = await fs.readFile(join(ws, 'result.txt'), 'utf8');
  assert.equal(written, 'recovered-by-backup\n');
});
