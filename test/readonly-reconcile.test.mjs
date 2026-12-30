import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';

test('interrupted read-only operations (repo.glob/repo.search) auto-settle on startup, submitMessage, and reconcile without touching mutating ops or ui.ask', async (t) => {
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

  // Seed DB with 3 tasks before simulating a server restart:
  // 1) Task A: blocked with OUTCOME_UNKNOWN and 15 prepared repo.search + repo.glob ops
  // 2) Task B: blocked with 1 real outcome_unknown process.run + 5 prepared repo.search ops
  // 3) Task C: paused with pendingQuestion + prepared ui.ask (MUST NOT be auto-settled)
  await fs.mkdir(path.join(dir, 'ws-b'), { recursive: true });
  await fs.mkdir(path.join(dir, 'ws-c'), { recursive: true });
  const rt1 = new Runtime({ dataDir: stateDir, providers: new Map([[mockProvider.id, mockProvider]]), startScheduler: false });
  const taskA = await rt1.createTask({ title: 'Stuck Reads', objective: 'Search codebase', workspace: ws, providers: [mockProvider.id] });
  const taskB = await rt1.createTask({ title: 'Mixed Ops', objective: 'Run cmd', workspace: path.join(dir, 'ws-b'), providers: [mockProvider.id] });
  const taskC = await rt1.createTask({ title: 'Question Pending', objective: 'Ask user', workspace: path.join(dir, 'ws-c'), providers: [mockProvider.id] });

  const now = new Date().toISOString();
  for (let i = 0; i < 14; i++) {
    rt1.store.putOperation({ id: `${taskA.id}:s${i}`, taskId: taskA.id, callId: `s${i}`, name: 'repo.search', args: { query: 'foo' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  }
  rt1.store.putOperation({ id: `${taskA.id}:g1`, taskId: taskA.id, callId: 'g1', name: 'repo.glob', args: { pattern: '**/*.js' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.updateTask(taskA.id, cur => ({ ...cur, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Review the remaining interrupted steps.' } }));

  rt1.store.putOperation({ id: `${taskB.id}:cmd1`, taskId: taskB.id, callId: 'cmd1', name: 'process.run', args: { command: 'npm run deploy' }, status: 'outcome_unknown', epoch: 1, createdAt: now, updatedAt: now });
  for (let i = 0; i < 5; i++) {
    rt1.store.putOperation({ id: `${taskB.id}:rs${i}`, taskId: taskB.id, callId: `rs${i}`, name: 'repo.search', args: { query: 'bar' }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  }
  rt1.store.updateTask(taskB.id, cur => ({ ...cur, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Review the remaining interrupted steps.' } }));

  rt1.store.putOperation({ id: `${taskC.id}:ask1`, taskId: taskC.id, callId: 'ask1', name: 'ui.ask', args: { questions: [] }, status: 'prepared', epoch: 1, createdAt: now, updatedAt: now });
  rt1.store.updateTask(taskC.id, cur => ({ ...cur, status: 'waiting_input', pendingQuestion: { id: 'q1', questions: [] } }));
  await rt1.close();

  // Restart runtime -> startup auto-settlement runs
  const rt2 = new Runtime({ dataDir: stateDir, providers: new Map([[mockProvider.id, mockProvider]]), startScheduler: false });
  t.after(() => rt2.close());

  // Task A: all 15 read-only ops settled automatically; blocker cleared; status unblocked to paused
  const aAfter = rt2.getTask(taskA.id);
  assert.equal(aAfter.status, 'paused');
  assert.equal(aAfter.blocker, null);
  assert.equal(rt2.getOperations(taskA.id).filter(op => !['succeeded', 'failed'].includes(op.status)).length, 0);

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

  // Task C: ui.ask with pendingQuestion MUST stay prepared untouched
  assert.equal(rt2.store.getOperation(`${taskC.id}:ask1`).status, 'prepared');
});
