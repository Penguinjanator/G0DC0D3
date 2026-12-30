import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { sha256 } from '../src/broker.mjs';
import { createApp } from '../src/server.mjs';

test('interrupted read-only, non-destructive, and undispatched prepared ops auto-settle while preserving protected ops', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-ro-reconcile-')));
  const ws = path.join(dir, 'ws');
  const stateDir = path.join(dir, 'state');
  await fs.mkdir(ws, { recursive: true });
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const mockProvider = {
    id: 'mock:ro',
    label: 'Mock',
    model: 'mock',
    kind: 'http',
    available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'Done.' }; },
  };

  await fs.mkdir(path.join(dir, 'ws-b'), { recursive: true });
  await fs.mkdir(path.join(dir, 'ws-c'), { recursive: true });
  await fs.mkdir(path.join(dir, 'ws-d'), { recursive: true });
  const rt1 = new Runtime({ dataDir: stateDir, providers: new Map([[mockProvider.id, mockProvider]]), startScheduler: false });
  const taskA = await rt1.createTask({ title: 'Stuck Reads & Harmless', objective: 'Search codebase', workspace: ws, providers: [mockProvider.id] });
  const taskB = await rt1.createTask({ title: 'Mixed Ops', objective: 'Run cmd', workspace: path.join(dir, 'ws-b'), providers: [mockProvider.id] });
  const taskC = await rt1.createTask({ title: 'Question Pending', objective: 'Ask user', workspace: path.join(dir, 'ws-c'), providers: [mockProvider.id] });
  const taskD = await rt1.createTask({ title: 'Protected Prepared', objective: 'Reserved ops', workspace: path.join(dir, 'ws-d'), providers: [mockProvider.id] });

  const now = new Date().toISOString();
  // Task A: 14 prepared repo.search + 1 repo.glob + non-destructive task.todo / browser.open + undispatched prepared process.run
  for (let i = 0; i < 14; i++) {
    rt1.store.putOperation({ id: `${taskA.id}:s${i}`, taskId: taskA.id, callId: `s${i}`, name: 'repo.search', args: { query: 'foo' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  }
  rt1.store.putOperation({ id: `${taskA.id}:g1`, taskId: taskA.id, callId: 'g1', name: 'repo.glob', args: { pattern: '**/*.js' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.putOperation({ id: `${taskA.id}:td1`, taskId: taskA.id, callId: 'td1', name: 'task.todo', args: { items: [] }, status: 'outcome_unknown', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.putOperation({ id: `${taskA.id}:bo1`, taskId: taskA.id, callId: 'bo1', name: 'browser.open', args: { url: 'http://127.0.0.1:8080' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.putOperation({ id: `${taskA.id}:prep-cmd`, taskId: taskA.id, callId: 'prep-cmd', name: 'process.run', args: { command: 'echo never-ran' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.updateTask(taskA.id, cur => ({ ...cur, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Review the remaining interrupted steps.' } }));

  // Task B: 1 dispatched outcome_unknown process.run + 5 prepared repo.search ops
  rt1.store.putOperation({ id: `${taskB.id}:cmd1`, taskId: taskB.id, callId: 'cmd1', name: 'process.run', args: { command: 'npm run deploy' }, status: 'outcome_unknown', epoch: 1, createdAt: now, updatedAt: now });
  for (let i = 0; i < 5; i++) {
    rt1.store.putOperation({ id: `${taskB.id}:rs${i}`, taskId: taskB.id, callId: `rs${i}`, name: 'repo.search', args: { query: 'bar' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  }
  rt1.store.updateTask(taskB.id, cur => ({ ...cur, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Review the remaining interrupted steps.' } }));

  // Task C: ui.ask with pendingQuestion (MUST NOT be auto-settled)
  rt1.store.putOperation({ id: `${taskC.id}:ask1`, taskId: taskC.id, callId: 'ask1', name: 'ui.ask', args: { questions: [] }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.updateTask(taskC.id, cur => ({ ...cur, status: 'waiting_input', pendingQuestion: { id: 'q1', questions: [] } }));

  // Task D: protected reserved agent.spawn + crew verify ops (MUST NOT be auto-settled)
  rt1.store.putOperation({ id: `${taskD.id}:sp1`, taskId: taskD.id, callId: 'sp1', name: 'agent.spawn', args: { role: 'explore', prompt: 'hi' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.putOperation({ id: `${taskD.id}:vf1`, taskId: taskD.id, callId: 'vf1', name: 'verify', args: {}, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.updateTask(taskD.id, cur => ({ ...cur, status: 'paused' }));
  await rt1.close();

  // Restart runtime -> startup auto-settlement runs
  const rt2 = new Runtime({ dataDir: stateDir, providers: new Map([[mockProvider.id, mockProvider]]), startScheduler: false });
  t.after(() => rt2.close());

  // Task A: all 18 harmless/undispatched ops settled automatically; blocker cleared; status unblocked to paused
  const aAfter = rt2.getTask(taskA.id);
  assert.equal(aAfter.status, 'paused');
  assert.equal(aAfter.blocker, null);
  assert.equal(rt2.getOperations(taskA.id).filter(op => !['succeeded', 'failed'].includes(op.status)).length, 0);
  assert.equal(rt2.store.getOperation(`${taskA.id}:prep-cmd`).result.error.code, 'INTERRUPTED_BEFORE_EFFECT');

  // Task A can immediately accept a follow-up ("go on") even if a stale read op appears later
  rt2.store.putOperation({ id: `${taskA.id}:late-glob`, taskId: taskA.id, callId: 'late-glob', name: 'repo.glob', args: { pattern: '*.md' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  const sub = await rt2.submitMessage(taskA.id, 'go on', 'msg-go-on');
  assert.equal(sub.start, true);
  assert.equal(rt2.getOperations(taskA.id).filter(op => !['succeeded', 'failed'].includes(op.status)).length, 0);

  // Task B: 5 read-only ops auto-settled, 1 real process.run stays outcome_unknown & blocked
  const bAfter = rt2.getTask(taskB.id);
  assert.equal(bAfter.status, 'blocked');
  const bRemaining = rt2.getOperations(taskB.id).filter(op => !['succeeded', 'failed'].includes(op.status));
  assert.equal(bRemaining.length, 1);
  assert.equal(bRemaining[0].name, 'process.run');

  // Reconciling the single process.run unblocks Task B in 1 click (even if another prepared read op existed)
  rt2.store.putOperation({ id: `${taskB.id}:extra-read`, taskId: taskB.id, callId: 'extra-read', name: 'repo.read', args: { path: 'a.txt' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  const rec = rt2.resolveUnknownOperations(taskB.id, { operationId: `${taskB.id}:cmd1`, resolution: 'failed', resume: false });
  assert.equal(rec.task.status, 'paused');
  assert.equal(rec.task.blocker, null);
  assert.equal(rec.resolvedCount, 2);

  // Task C & Task D: protected prepared ops MUST stay prepared untouched
  assert.equal(rt2.store.getOperation(`${taskC.id}:ask1`).status, 'prepared');
  assert.equal(rt2.store.getOperation(`${taskD.id}:sp1`).status, 'prepared');
  assert.equal(rt2.store.getOperation(`${taskD.id}:vf1`).status, 'prepared');
});

test('hash-provable interrupted repo.write ops auto-reconcile on startup and follow-up; mismatched hashes stay blocked', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-hash-reconcile-')));
  const stateDir = path.join(dir, 'state');
  const wsApplied = path.join(dir, 'ws-applied');
  const wsUnapplied = path.join(dir, 'ws-unapplied');
  const wsMismatch = path.join(dir, 'ws-mismatch');
  await Promise.all([wsApplied, wsUnapplied, wsMismatch].map(d => fs.mkdir(d, { recursive: true })));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const beforeBuf = Buffer.from('original\n');
  const afterBuf = Buffer.from('updated\n');
  const alienBuf = Buffer.from('third-party-edit\n');
  await fs.writeFile(path.join(wsApplied, 'app.txt'), afterBuf);
  await fs.writeFile(path.join(wsUnapplied, 'app.txt'), beforeBuf);
  await fs.writeFile(path.join(wsMismatch, 'app.txt'), alienBuf);

  const mockProvider = {
    id: 'mock:hash',
    label: 'Mock',
    model: 'mock',
    kind: 'http',
    available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'Done.' }; },
  };

  const rt1 = new Runtime({ dataDir: stateDir, providers: new Map([[mockProvider.id, mockProvider]]), startScheduler: false });
  const tApplied = await rt1.createTask({ title: 'Write Applied', objective: 'Edit app', workspace: wsApplied, providers: [mockProvider.id] });
  const tUnapplied = await rt1.createTask({ title: 'Write Unapplied', objective: 'Edit app', workspace: wsUnapplied, providers: [mockProvider.id] });
  const tMismatch = await rt1.createTask({ title: 'Write Mismatch', objective: 'Edit app', workspace: wsMismatch, providers: [mockProvider.id] });

  const now = new Date().toISOString();
  const seedWrite = (taskId) => {
    rt1.store.putOperation({
      id: `${taskId}:w1`, taskId, callId: 'w1', name: 'repo.write',
      args: { path: 'app.txt', content: 'updated\n' },
      preHash: sha256(beforeBuf), postHash: sha256(afterBuf),
      status: 'dispatching', epoch: 1, createdAt: now, updatedAt: now,
    });
    rt1.store.updateTask(taskId, cur => ({ ...cur, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Inspect unresolved operation effects before continuing.' } }));
  };
  seedWrite(tApplied.id);
  seedWrite(tUnapplied.id);
  seedWrite(tMismatch.id);
  await rt1.close();

  // Restart -> background startup hash reconciliation settles provable file writes automatically
  const rt2 = new Runtime({ dataDir: stateDir, providers: new Map([[mockProvider.id, mockProvider]]), startScheduler: false });
  t.after(() => rt2.close());
  if (rt2._startupReconcile) await rt2._startupReconcile;

  // 1) Applied write (disk matches postHash) -> auto-succeeded and unblocked!
  assert.equal(rt2.store.getOperation(`${tApplied.id}:w1`).status, 'succeeded');
  assert.equal(rt2.getTask(tApplied.id).status, 'paused');
  assert.equal(rt2.getTask(tApplied.id).blocker, null);
  const sub1 = await rt2.submitMessage(tApplied.id, 'continue', 'msg-applied');
  assert.equal(sub1.start, true);

  // 2) Unapplied write (disk matches preHash) -> auto-failed (INTERRUPTED_BEFORE_EFFECT) and unblocked!
  assert.equal(rt2.store.getOperation(`${tUnapplied.id}:w1`).status, 'failed');
  assert.equal(rt2.store.getOperation(`${tUnapplied.id}:w1`).result.error.code, 'INTERRUPTED_BEFORE_EFFECT');
  assert.equal(rt2.getTask(tUnapplied.id).status, 'paused');
  assert.equal(rt2.getTask(tUnapplied.id).blocker, null);

  // 3) Mismatched write (disk has unexpected third-party content) -> MUST stay outcome_unknown & blocked!
  assert.equal(rt2.store.getOperation(`${tMismatch.id}:w1`).status, 'outcome_unknown');
  assert.equal(rt2.getTask(tMismatch.id).status, 'blocked');
  await assert.rejects(() => rt2.submitMessage(tMismatch.id, 'continue', 'msg-mismatch'), { code: 'OUTCOME_UNKNOWN' });
});

test('POST /api/tasks/:id/reconcile bulk resolves multiple uncertain commands in one request', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-bulk-reconcile-')));
  const ws = path.join(dir, 'ws');
  const stateDir = path.join(dir, 'state');
  await fs.mkdir(ws, { recursive: true });
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const mockProvider = {
    id: 'mock:bulk',
    label: 'Mock',
    model: 'mock',
    kind: 'http',
    available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'Done.' }; },
    async close() {},
  };

  const app = await createApp({
    dataDir: stateDir,
    providers: new Map([[mockProvider.id, mockProvider]]),
    auth: false,
    startScheduler: false,
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());

  const task = await app.runtime.createTask({ title: 'Multi Unknown', objective: 'Deploy', workspace: ws, providers: [mockProvider.id] });
  const now = new Date().toISOString();
  // A pending command before the recent-100 window must still be reviewable.
  for (const cid of ['cmd1', ...Array.from({ length: 100 }, (_, i) => 'done' + i), 'cmd2', 'cmd3']) {
    app.runtime.store.putOperation({
      id: `${task.id}:${cid}`, taskId: task.id, callId: cid, name: 'process.run',
      args: { command: `echo ${cid}` }, status: cid.startsWith('done') ? 'succeeded' : 'outcome_unknown', epoch: 1, createdAt: now, updatedAt: now,
    });
  }
  app.runtime.store.updateTask(task.id, cur => ({
    ...cur, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Review the remaining interrupted steps.' },
  }));

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const url = `${base}/api/tasks/${task.id}`;
  const detail = await (await fetch(url)).json();
  const ids = detail.operations.filter(op => op.status === 'outcome_unknown').map(op => op.id);
  assert.deepEqual(ids, ['cmd1', 'cmd2', 'cmd3'].map(cid => task.id + ':' + cid));
  assert.equal(detail.operations.length, 101);
  const review = selection => fetch(url + '/reconcile', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
    body: JSON.stringify({ ...selection, resolution: 'failed', resume: false }),
  });
  for (const selection of [
    {}, { operationId: '' }, { operationIds: ids.slice(1) }, { operationIds: [ids[0], ids[0], ids[1]] },
    { operationIds: [...ids.slice(1), 'stale'] }, { operationId: ids[0], operationIds: ids },
  ]) {
    const stale = await review(selection);
    assert.ok(!stale.ok);
    assert.ok(ids.every(id => app.runtime.store.getOperation(id).status === 'outcome_unknown'));
  }
  const res = await review({ operationIds: ids });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.resolvedCount, 3);
  assert.equal(body.task.status, 'paused');
  assert.equal(body.task.blocker, null);
  assert.equal(app.runtime.getOperations(task.id).filter(op => !['succeeded', 'failed'].includes(op.status)).length, 0);
});

for (const name of ['memory.save', 'memory.delete']) {
  test(`${name} interrupted after commit stays uncertain on restart and resume`, async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-memory-restart-')));
    const workspace = path.join(dir, 'ws');
    await fs.mkdir(workspace);
    const options = { dataDir: path.join(dir, 'state'), startScheduler: false,
      providers: new Map([['mock', { id: 'mock', kind: 'http', available: true }]]) };
    let rt = new Runtime(options);
    t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
    const task = await rt.createTask({ workspace, objective: 'Update a test preference', providers: ['mock'] });
    rt.store.updateTask(task.id, current => ({ ...current, status: 'running' }));
    const note = { title: 'Test preference', content: 'Use compact widgets.', kind: 'preference' };
    const args = name === 'memory.save' ? note : { id: rt.memory.saveMemory(note).memory.id };
    // Simulate losing just the completion record after the memory transaction.
    const put = rt.store.putOperation.bind(rt.store);
    rt.store.putOperation = (op, ...rest) => op.name === name && op.status === 'succeeded' ? undefined : put(op, ...rest);
    const result = await rt.broker.execute(task.id, { id: 'lost', name, args }, { epoch: task.epoch });
    assert.equal(name === 'memory.save' ? result.created : result.deleted, true);
    await rt.close();
    rt = new Runtime(options);
    const operationId = task.id + ':lost';
    assert.equal(rt.store.getOperation(operationId).status, 'prepared');
    assert.equal(await rt._reconcileIdleOperations(task.id), 0);
    const unknown = await rt.broker.reconcileTask(task.id);
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].result.error.code, 'OUTCOME_UNKNOWN');
    assert.equal(await rt._reconcileIdleOperations(task.id), 0);
    await assert.rejects(rt.reconcileOperationWithOverseer(task.id, { operationId }), { code: 'OWNER_REVIEW_REQUIRED' });
    assert.equal(rt.store.getOperation(operationId).status, 'outcome_unknown');
    assert.equal(rt.resolveUnknownOperations(task.id, { operationId, resolution: 'succeeded' }).resolvedCount, 1);
    assert.equal(rt.store.getOperation(operationId).status, 'succeeded');
  });
}
