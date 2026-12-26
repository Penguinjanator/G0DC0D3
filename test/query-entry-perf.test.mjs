import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { computeCompletionLedger } from '../src/completion-ledger.mjs';

test('Store operations cache, getRecentOperations, hasUnresolvedOperations, and slim listTaskSummaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-ops-perf-'));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const task = store.createTask({
    id: 'task-perf-1',
    title: 'Perf Task',
    objective: 'Check operations caching and summary slimming',
    status: 'waiting_input',
    workspace: join(dir, 'ws'),
    workspaceKind: 'conversation',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completionLedger: { bigPayload: 'x'.repeat(50000) },
    workingSummary: { summary: 'keep-me' },
  });

  // listTaskSummaries strips completionLedger while keeping workingSummary for chat recall
  const summaries = store.listTaskSummaries();
  const s = summaries.find(item => item.id === task.id);
  assert.ok(s);
  assert.equal(s.completionLedger, undefined);
  assert.deepEqual(s.workingSummary, { summary: 'keep-me' });

  // Populate 150 operations
  for (let i = 0; i < 150; i++) {
    store.putOperation({
      id: `op-${i}`,
      taskId: task.id,
      name: 'repo.read',
      status: 'succeeded',
      epoch: 0,
      args: { path: `file-${i}.txt` },
      result: { ok: true },
    });
  }

  // getRecentOperations returns the last N in chronological order
  const recent10 = store.getRecentOperations(task.id, 10);
  assert.equal(recent10.length, 10);
  assert.equal(recent10[0].id, 'op-140');
  assert.equal(recent10[9].id, 'op-149');
  assert.equal(store.hasUnresolvedOperations(task.id), false);

  // getOperations returns a frozen cached reference that stays stable across repeated reads
  const ops1 = store.getOperations(task.id);
  const ops2 = store.getOperations(task.id);
  assert.equal(ops1, ops2);
  assert.equal(Object.isFrozen(ops1), true);
  assert.equal(ops1.length, 150);

  // putOperation incrementally updates the cached list and exposes unresolved ops
  store.putOperation({
    id: 'op-pending',
    taskId: task.id,
    name: 'process.run',
    status: 'prepared',
    epoch: 0,
    args: { command: 'echo hi' },
  });
  assert.equal(store.hasUnresolvedOperations(task.id), true);
  const ops3 = store.getOperations(task.id);
  assert.notEqual(ops3, ops1);
  assert.equal(ops3.length, 151);

  // Update same op to succeeded in place
  store.putOperation({
    id: 'op-pending',
    taskId: task.id,
    name: 'process.run',
    status: 'succeeded',
    epoch: 0,
    args: { command: 'echo hi' },
    result: { ok: true },
  });
  assert.equal(store.hasUnresolvedOperations(task.id), false);
  assert.equal(store.getOperations(task.id).length, 151);

  // Frozen operations list works cleanly with computeCompletionLedger revision caching
  const ledger1 = computeCompletionLedger(task, [], store.getOperations(task.id));
  const ledger2 = computeCompletionLedger(task, [], store.getOperations(task.id));
  assert.equal(ledger1.observationCount, ledger2.observationCount);
  assert.equal(ledger1.observationCount, 151);

  // deletePreparedOperation invalidates cache cleanly
  store.putOperation({
    id: 'op-del',
    taskId: task.id,
    name: 'process.run',
    status: 'prepared',
    epoch: 0,
  });
  assert.equal(store.hasUnresolvedOperations(task.id), true);
  store.deletePreparedOperation('op-del');
  assert.equal(store.hasUnresolvedOperations(task.id), false);
  assert.equal(store.getOperations(task.id).length, 151);
});

test('operations cache follows outer rollbacks and nested savepoint rollbacks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-ops-rollback-'));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const taskId = 'rollback';
  store.createTask({ id: taskId, title: 'Rollback', workspace: dir, status: 'waiting_input' });
  const op = { id: 'question', taskId, name: 'ui.ask', status: 'prepared' };
  store.putOperation(op);
  const fail = () => {
    store.putOperation({ ...op, status: 'succeeded' });
    assert.equal(store.getOperations(taskId)[0].status, 'succeeded');
    throw new Error('abort answer');
  };
  const checkRollback = () => {
    assert.throws(() => store.transaction(fail), /abort answer/);
    assert.equal(store.hasUnresolvedOperations(taskId), true);
    assert.equal(store.getRecentOperations(taskId, 1)[0].status, 'prepared');
    assert.equal(store.getOperations(taskId)[0].status, 'prepared');
  };
  checkRollback(); // Cold cache populated inside the failed transaction.
  store.transaction(checkRollback); // Warm cache updated inside a savepoint.
  store.putOperation({ ...op, status: 'succeeded' });
  assert.equal(store.hasUnresolvedOperations(taskId), false);
});

test('composer input fast-path avoids full renderComposer and AudioContext init during typing', async () => {
  const [appSrc, actionsSrc, alertsSrc, cssSrc] = await Promise.all([
    fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workspace-actions.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/alerts.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workspace.css', import.meta.url), 'utf8'),
  ]);
  assert.match(appSrc, /composerFastState/, 'updateComposerInputFast uses cached fast state for O(1) send-button updates');
  assert.match(appSrc, /if \(!force && len >= prevLen\)/, 'resizeComposer skips height=auto layout thrash while growing');
  assert.match(actionsSrc, /if \(!event\.metaKey && !event\.ctrlKey && event\.key !== 'Escape' && event\.key !== 'Tab'\) return;/);
  assert.match(alertsSrc, /if \(event\?\.type === 'keydown'\)/);
  assert.match(cssSrc, /#composer-input\s*\{[^}]*contain:\s*layout style;/);
});
