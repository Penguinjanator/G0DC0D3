import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { waitForBrowserState } from './helpers/browser-state.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createSubagentSession, driveSubagentSession, adoptSubagentWorktree } from '../src/subagents.mjs';
import { runConclaveSession } from '../src/conclave-engine.mjs';

async function mkEnv(t, providers) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-coord-audit-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'app.txt'), 'v0\n', 'utf8');
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers });
  t.after(async () => {
    await rt.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, ws, rt };
}

test('Finding #1: Crew blocks start and adoption while parent task is in Plan Mode', async (t) => {
  const p = {
    id: 'mock:p1', label: 'Mock',
    async turn() { return { type: 'message', text: 'ok', finish: 'done' }; }
  };
  const { ws, rt } = await mkEnv(t, new Map([[p.id, p]]));
  const task = await rt.createTask({
    objective: 'Fix app.txt',
    workspace: ws,
    providers: [p.id],
    planMode: true,
    acceptance: { checkType: 'command', command: 'true' },
    execution: { enabled: true },
  });
  await assert.rejects(
    () => rt.crew.start(task.id),
    err => err?.code === 'PLAN_MODE_ACTIVE'
  );
});

test('Finding #2: UI steering uses queued/consumed states and preserves pending instructions on worker completion', async (t) => {
  let turns = 0;
  const p = {
    id: 'mock:steer', label: 'SteerMock',
    async turn() {
      turns += 1;
      return { type: 'message', text: `Done turn ${turns}`, finish: 'done' };
    }
  };
  const { ws, rt } = await mkEnv(t, new Map([[p.id, p]]));
  const task = await rt.createTask({ objective: 'Inspect', workspace: ws, providers: [p.id] });
  const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'explore', prompt: 'Check', mode: 'read_only', workerId: 'w-steer-1' });
  rt._subagentSessions.set(task.id, new Map([[session.workerId, session]]));

  // Queue a steer before running; verify queued -> consumed transition
  const ack1 = await rt.queueWorkerSteer(task.id, session.workerId, 'Focus on security');
  assert.equal(ack1.ok, true);
  assert.equal(ack1.state, 'queued');
  assert.equal(ack1.queued, 1);

  const res = await driveSubagentSession(session, { runtime: rt, parentTask: task, maxTurns: 2 });
  assert.equal(res.ok, true);
  assert.equal(session.steerQueue[0].state, 'consumed');
  assert.ok(session.steerQueue[0].consumedAt);

  // Queue a steer AFTER worker completes: must be preserved (not silently dropped!)
  const ack2 = await rt.queueWorkerSteer(task.id, session.workerId, 'Follow up on auth');
  assert.equal(ack2.ok, true);
  assert.equal(ack2.state, 'queued');
  assert.equal(session.steerQueue.filter(s => s.state === 'queued').length, 1);
});

test('Finding #3: Replayed spawn IDs deduplicate via operation journal and paused parent blocks post-setup launch', async (t) => {
  let turnCalls = 0;
  const p = {
    id: 'mock:spawn', label: 'SpawnMock',
    async turn() {
      turnCalls += 1;
      return { type: 'message', text: 'Worker finished', finish: 'done' };
    }
  };
  const { ws, rt } = await mkEnv(t, new Map([[p.id, p]]));
  const task = await rt.createTask({ objective: 'Build', workspace: ws, providers: [p.id] });

  // 1. Replayed spawn call ID returns deduplicated result without launching a 2nd worker
  const call = { id: 'spawn-replay-1', name: 'agent.spawn', args: { role: 'explore', prompt: 'Inspect app.txt', mode: 'read_only' } };
  const r1 = await rt._executeAgentSpawn(task.id, task.epoch, call, new AbortController().signal);
  assert.equal(r1.ok, true);
  assert.equal(turnCalls, 1);
  const r2 = await rt._executeAgentSpawn(task.id, task.epoch, call, new AbortController().signal);
  assert.equal(r2.ok, true);
  assert.equal(r2.deduplicated, true);
  assert.equal(turnCalls, 1, 'replayed spawn call must not invoke provider a second time');

  // 2. Paused parent blocks worker launch after async setup
  rt.store.updateTask(task.id, cur => ({ ...cur, status: 'paused' }));
  const callPaused = { id: 'spawn-paused-1', name: 'agent.spawn', args: { role: 'builder', prompt: 'Edit', mode: 'worktree' } };
  const rPaused = await rt._executeAgentSpawn(task.id, task.epoch, callPaused, new AbortController().signal);
  assert.equal(rPaused.ok, false);
  assert.equal(rPaused.aborted, true);
  assert.equal(turnCalls, 1, 'worker must not launch when parent is paused');
});

test('Finding #4: Resumed worker 2nd adoption & revert succeed while preserving owner-edit conflict protection', async (t) => {
  const p = { id: 'mock:wt', label: 'WtMock', async turn() { return { type: 'message', text: 'ok', finish: 'done' }; } };
  const { ws, rt } = await mkEnv(t, new Map([[p.id, p]]));
  await fs.writeFile(path.join(ws, 'other.txt'), 'owner0\n', 'utf8');
  const task = await rt.createTask({
    objective: 'Edit files',
    workspace: ws,
    providers: [p.id],
    permissionRules: [{ tool: 'repo.write', pattern: '*', action: 'allow' }],
  });
  const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'builder', prompt: 'Edit', mode: 'worktree', workerId: 'w-adopt-1' });
  session.status = 'completed';

  // Cycle 1: worker edits app.txt v0 -> v1, parent adopts
  await fs.writeFile(path.join(session.worktreeDir, 'app.txt'), 'v1\n', 'utf8');
  const adopt1 = await adoptSubagentWorktree({ runtime: rt, parentTask: task, session });
  assert.equal(adopt1.ok, true);
  assert.deepEqual(adopt1.appliedPaths, ['app.txt']);
  assert.equal(await fs.readFile(path.join(ws, 'app.txt'), 'utf8'), 'v1\n');

  // Cycle 2: resumed worker edits app.txt v1 -> v2 -> must NOT conflict with its own 1st edit!
  await fs.writeFile(path.join(session.worktreeDir, 'app.txt'), 'v2\n', 'utf8');
  const adopt2 = await adoptSubagentWorktree({ runtime: rt, parentTask: task, session });
  assert.equal(adopt2.ok, true, `expected 2nd adoption to succeed, got conflicts: ${JSON.stringify(adopt2.conflicts)}`);
  assert.deepEqual(adopt2.appliedPaths, ['app.txt']);
  assert.equal(await fs.readFile(path.join(ws, 'app.txt'), 'utf8'), 'v2\n');

  // Cycle 3: resumed worker REVERTS app.txt back to original v0 -> must NOT silently no-op!
  await fs.writeFile(path.join(session.worktreeDir, 'app.txt'), 'v0\n', 'utf8');
  const adoptRevert = await adoptSubagentWorktree({ runtime: rt, parentTask: task, session });
  assert.equal(adoptRevert.ok, true);
  assert.deepEqual(adoptRevert.appliedPaths, ['app.txt']);
  assert.equal(await fs.readFile(path.join(ws, 'app.txt'), 'utf8'), 'v0\n');

  // Owner conflict protection still holds for concurrent owner edits
  await fs.writeFile(path.join(ws, 'other.txt'), 'owner-concurrent-edit\n', 'utf8');
  await fs.writeFile(path.join(session.worktreeDir, 'other.txt'), 'worker-edit\n', 'utf8');
  const adoptConflict = await adoptSubagentWorktree({ runtime: rt, parentTask: task, session });
  assert.equal(adoptConflict.ok, false);
  assert.equal(adoptConflict.conflicts.length, 1);
  assert.equal(adoptConflict.conflicts[0].path, 'other.txt');
  assert.equal(await fs.readFile(path.join(ws, 'other.txt'), 'utf8'), 'owner-concurrent-edit\n');
});

test('Finding #5: 7 requested tool calls all execute and final-turn tool call reports explicit incomplete/budget_exhausted', async (t) => {
  let step = 0;
  const p7 = {
    id: 'mock:seven', label: 'SevenMock',
    async turn() {
      step += 1;
      if (step === 1) {
        return {
          type: 'tool',
          calls: Array.from({ length: 7 }, (_, i) => ({ id: `tc-${i + 1}`, name: 'repo.read', args: { path: 'app.txt' } })),
        };
      }
      return { type: 'message', text: 'Read all 7.', finish: 'done' };
    }
  };
  const { ws, rt } = await mkEnv(t, new Map([[p7.id, p7]]));
  const task = await rt.createTask({ objective: 'Read 7 times', workspace: ws, providers: [p7.id] });
  const s1 = await createSubagentSession({ runtime: rt, parentTask: task, role: 'explore', prompt: 'Read 7', mode: 'read_only', workerId: 'w-seven' });
  const r1 = await driveSubagentSession(s1, { runtime: rt, parentTask: task, maxTurns: 3 });
  assert.equal(r1.ok, true);
  const completedToolEvents = s1.history.filter(e => e.type === 'tool.completed');
  assert.equal(completedToolEvents.length, 7, 'all 7 requested tool calls must produce tool.completed records');

  // Final-turn tool call on maxTurns=1 must report incomplete / budget_exhausted (NOT completed)
  const pExhaust = {
    id: 'mock:exhaust', label: 'ExhaustMock',
    async turn() {
      return { type: 'tool', calls: [{ id: 'final-tc-1', name: 'repo.read', args: { path: 'app.txt' } }] };
    }
  };
  rt.providers.set(pExhaust.id, pExhaust);
  const ws2 = path.join(path.dirname(ws), 'ws2');
  await fs.mkdir(ws2, { recursive: true });
  await fs.writeFile(path.join(ws2, 'app.txt'), 'v0\n', 'utf8');
  const task2 = await rt.createTask({ objective: 'Exhaust', workspace: ws2, providers: [pExhaust.id] });
  const s2 = await createSubagentSession({ runtime: rt, parentTask: task2, role: 'explore', prompt: 'Exhaust', mode: 'read_only', workerId: 'w-exhaust' });
  const r2 = await driveSubagentSession(s2, { runtime: rt, parentTask: task2, maxTurns: 1 });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 'incomplete');
  assert.equal(r2.outcome, 'budget_exhausted');
  assert.equal(r2.unexecutedCalls.length, 1);
  assert.ok(s2.history.some(e => e.type === 'tool.completed' && e.data?.callId === 'final-tc-1' && e.data?.result?.error?.code === 'TURN_BUDGET_EXHAUSTED'));
});

test('Findings #6 & #7: Conclave respects route policy, counts physical attempts, reports all-failed honestly, and honors learning toggle', async (t) => {
  let unselectedCalled = 0;
  let primaryCalled = 0;
  const pPrimary = {
    id: 'mock:primary-fail', label: 'PrimaryFail',
    async turn() { primaryCalled += 1; return { type: 'error', code: 'PROVIDER_ERROR', message: 'boom' }; },
    async draft() { primaryCalled += 1; return { type: 'error', code: 'PROVIDER_ERROR', message: 'boom' }; }
  };
  const pFallback = {
    id: 'mock:fallback-fail', label: 'FallbackFail',
    async turn() { return { type: 'error', code: 'PROVIDER_ERROR', message: 'boom2' }; },
    async draft() { return { type: 'error', code: 'PROVIDER_ERROR', message: 'boom2' }; }
  };
  const pUnselected = {
    id: 'mock:unselected', label: 'Unselected',
    async turn() { unselectedCalled += 1; return { type: 'message', text: 'Should never be called', finish: 'done' }; },
    async draft() { unselectedCalled += 1; return { type: 'message', text: 'Should never be called', finish: 'done' }; }
  };
  const { ws, rt } = await mkEnv(t, new Map([
    [pPrimary.id, pPrimary],
    [pFallback.id, pFallback],
    [pUnselected.id, pUnselected],
  ]));

  const recordedOutcomes = [];
  const origRecord = rt.store.recordDomainOutcome.bind(rt.store);
  rt.store.recordDomainOutcome = (arg) => { recordedOutcomes.push(arg); return origRecord(arg); };

  const task = await rt.createTask({
    objective: 'Conclave failure test',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: [pPrimary.id, pFallback.id],
    policy: { learning: false, maxCalls: 20, maxAttempts: 2, mode: 'adaptive' },
  });

  const out = await runConclaveSession({
    runtime: rt,
    taskId: task.id,
    mission: 'Analyze system',
    mode: 'parallel',
    agents: ['explore', 'analyst'],
  });

  assert.equal(unselectedCalled, 0, 'Conclave must NOT call unselected providers outside task.providers');
  assert.equal(out.ok, false);
  assert.equal(out.outcome, 'failed');
  assert.equal(rt.getTask(task.id).status, 'failed', 'all-failed Conclave must report failed, never completed');
  assert.equal(recordedOutcomes.length, 0, 'Conclave must honor policy.learning === false');
  assert.ok(rt.getTask(task.id).physicalAttempts >= 2, 'Conclave must count all physical synthesis attempts');
});

test('Long-session audit fixes: subagent alias resolution, helpful SUBAGENT_NOT_FOUND, Overseer modifiedFiles & dead-model cooldown', async (t) => {
  const { callOverseerChain, resetOverseerCooldowns } = await import('../src/overseer.mjs');
  resetOverseerCooldowns();

  // 1. Subagent alias ("builder-1") resolves opaque workerId & SUBAGENT_NOT_FOUND lists available workers
  const workerProv = { id: 'worker', available: true, capabilities: { tools: true }, async turn() { return { type: 'message', text: 'Done.', finish: 'done' }; } };
  const { rt, ws } = await mkEnv(t, new Map([[workerProv.id, workerProv]]));
  const task = await rt.createTask({ objective: 'Subagent alias & evidence test', workspace: ws, providers: ['worker'] });
  const spawnRes = await rt._executeAgentSpawn(task.id, task.epoch, {
    id: 'chatcmpl-tool-opaque1234',
    name: 'agent.spawn',
    args: { role: 'builder', mode: 'read_only', prompt: 'Inspect files' },
  }, new AbortController().signal);
  assert.equal(spawnRes.ok, true);

  // Resolve by human-friendly alias "builder-1"
  const msgByAlias = await rt._executeAgentMessage(task.id, task.epoch, {
    id: 'msg-alias-1',
    name: 'agent.message',
    args: { workerId: 'builder-1', message: 'Follow up via alias' },
  }, new AbortController().signal);
  assert.equal(msgByAlias.ok, true, 'agent.message must resolve human-friendly alias "builder-1"');
  assert.equal(msgByAlias.workerId, 'chatcmpl-tool-opaque1234');

  // Unknown workerId returns helpful availableWorkers list in error message & payload
  const missing = await rt._executeAgentMessage(task.id, task.epoch, {
    id: 'msg-missing-1',
    name: 'agent.message',
    args: { workerId: 'builder-99', message: 'Who is there?' },
  }, new AbortController().signal);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'SUBAGENT_NOT_FOUND');
  assert.match(missing.error.message, /builder-1/);
  assert.match(missing.error.message, /chatcmpl-tool-opaque1234/);
  assert.equal(missing.availableWorkers.length, 1);

  // 2. _overseerEvidence tracks modifiedFiles across full operations + subagent.adopted even after >80 read events
  const nowIso = new Date().toISOString();
  rt.store.putOperation({
    id: `${task.id}:write-1`, taskId: task.id, callId: 'write-1', name: 'repo.write',
    args: { path: 'dataset_batch_001.jsonl' }, argsHash: 'h1', epoch: task.epoch,
    status: 'succeeded', result: { ok: true, path: 'dataset_batch_001.jsonl' }, createdAt: nowIso, updatedAt: nowIso,
  }, 'tool.completed', { operationId: `${task.id}:write-1`, name: 'repo.write', status: 'succeeded', result: { ok: true, path: 'dataset_batch_001.jsonl' } });
  rt.store.putOperation({
    id: `${task.id}:adopt-1`, taskId: task.id, callId: 'adopt-1', name: 'agent.adopt',
    args: { workerId: 'chatcmpl-tool-opaque1234' }, argsHash: 'h2', epoch: task.epoch,
    status: 'succeeded', result: { ok: true, appliedPaths: ['audit_harness.py'], deletedPaths: [] }, createdAt: nowIso, updatedAt: nowIso,
  }, 'subagent.adopted', { workerId: 'chatcmpl-tool-opaque1234', appliedPaths: ['audit_harness.py'], deletedPaths: [] });
  for (let i = 0; i < 90; i++) {
    rt.store.appendEvent(task.id, 'tool.completed', { name: 'repo.read', status: 'succeeded', result: { ok: true, path: `file_${i}.txt` } });
  }
  const ev = rt._overseerEvidence(task.id, rt.getTask(task.id));
  assert.ok(ev.modifiedFiles.includes('dataset_batch_001.jsonl'), 'Overseer must see earlier repo.write beyond 80-event window');
  assert.ok(ev.modifiedFiles.includes('audit_harness.py'), 'Overseer must see subagent.adopted files');

  // 3. callOverseerChain cools down broken primary so subsequent calls go straight to healthy backup
  let brokenCalls = 0, backupCalls = 0;
  const brokenPrimary = {
    id: 'broken-overseer',
    available: true,
    async draft() { brokenCalls += 1; return { type: 'error', code: 'PROVIDER_ERROR', message: 'model not found' }; },
  };
  const healthyBackup = {
    id: 'healthy-overseer',
    available: true,
    async draft() { backupCalls += 1; return { type: 'message', text: '{"status":"on_track","diagnosis":"ok"}', finish: 'done' }; },
  };
  const r1 = await callOverseerChain({ provider: brokenPrimary, backupProviders: [healthyBackup], system: 'sys', user: 'u1' });
  assert.equal(r1.ok, true);
  assert.equal(r1.providerId, 'healthy-overseer');
  assert.equal(r1.failoverFrom, 'broken-overseer');
  assert.equal(brokenCalls, 1);

  const r2 = await callOverseerChain({ provider: brokenPrimary, backupProviders: [healthyBackup], system: 'sys', user: 'u2' });
  assert.equal(r2.ok, true);
  assert.equal(r2.providerId, 'healthy-overseer');
  assert.equal(r2.failoverFrom, null, 'cooled-down primary should be skipped cleanly without repeating failover');
  assert.equal(brokenCalls, 1, 'broken primary must NOT be called again while cooling down');
  assert.equal(backupCalls, 2);
  resetOverseerCooldowns();
});

test('Smoke: live progress, folded activity and task.todo liveFocus work end-to-end in runtime and browser DOM', async (t) => {
  const { createApp } = await import('../src/server.mjs');
  const { BrowserPool } = await import('../src/browser-env.mjs');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-aside-smoke-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'seed.txt'), 'hello\n', 'utf8');

  let turn = 0;
  let observedLiveFocusMidRun = null;
  const scriptedAsideProvider = {
    id: 'mock:aside-smoke',
    label: 'Aside Smoke Model',
    kind: 'http',
    available: true,
    capabilities: { tools: true },
    async turn() {
      turn += 1;
      if (turn === 1) {
        return {
          type: 'tool',
          text: 'Found 500 baseline records. Authoring batch 1 now.',
          calls: [
            {
              id: 'c1',
              name: 'task.todo',
              args: {
                focus: 'Authoring batch 1 of 2',
                items: [
                  { id: 's1', text: 'Write batch 1', status: 'in_progress' },
                  { id: 's2', text: 'Verify output', status: 'pending' },
                ],
              },
            },
            { id: 'c2', name: 'repo.write', args: { path: 'batch1.txt', content: 'row-1\nrow-2\n' } },
          ],
          finish: 'continue',
        };
      }
      if (turn === 2) {
        observedLiveFocusMidRun = app.runtime.getTask(createdTaskId)?.liveFocus || null;
        return {
          type: 'tool',
          text: 'Wrote batch1.txt cleanly. ' + 'x'.repeat(440) + ' <b>Checklist complete</b>',
          calls: [
            {
              id: 'c3',
              name: 'task.todo',
              args: {
                items: [
                  { id: 's1', text: 'Write batch 1', status: 'done' },
                  { id: 's2', text: 'Verify output', status: 'done' },
                ],
              },
            },
          ],
          finish: 'continue',
        };
      }
      return {
        type: 'message',
        text: 'All batches authored and verified cleanly.',
        finish: 'done',
      };
    },
  };

  const app = await createApp({
    dataDir: path.join(dir, 'state'),
    auth: false,
    providers: new Map([[scriptedAsideProvider.id, scriptedAsideProvider]]),
  });
  const pool = new BrowserPool({ dataDir: path.join(dir, 'browser') });
  t.after(async () => {
    await pool.closeAll().catch(() => {});
    await app.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });

  const baseUrl = await app.listen(0);
  const task = await app.runtime.createTask({
    objective: 'Author dataset batch and report progress asides',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: [scriptedAsideProvider.id],
    policy: { mode: 'adaptive', maxCalls: 20 },
  });
  const createdTaskId = task.id;
  await app.runtime.run(task.id);

  const finalTask = app.runtime.getTask(task.id);
  assert.equal(finalTask.status, 'completed');
  assert.equal(observedLiveFocusMidRun, 'Authoring batch 1 of 2', 'task.todo focus must set task.liveFocus mid-run');
  assert.equal(finalTask.liveFocus, null, 'completing all todos must clear task.liveFocus');

  // Replay the live prefix, then inspect the completed turn in the same browser.
  const sid = 'aside-smoke';
  await pool.open(sid, { url: `${baseUrl}/`, viewport: { width: 1280, height: 800 } }, { privacy: { localOnly: false } });
  const taskButton = JSON.stringify(`#task-list [data-select-task="${task.id}"]`);
  // A fresh workspace selects its only chat. Background refresh can stay busy
  // during Windows startup, so wait for the actual view and avoid a second selection.
  await waitForBrowserState(pool, sid,
    `Boolean(window.G0DApp && typeof RecoveryUI !== 'undefined' && document.querySelector(${taskButton})
      && selectedData?.task?.id === ${JSON.stringify(task.id)} && document.querySelector('.message.message-assistant'))`,
    'the completed progress task, recovery UI and assistant timeline', 30000);

  const dom = JSON.parse((await pool.evaluate(sid, {
    expression: `JSON.stringify((() => {
      const { events, task } = selectedData;
      const first = events.findIndex(e => e.type === 'model.response' && e.data?.response?.type === 'tool');
      const running = { ...task, status: 'running' };
      const response = events[first].data.response;
      renderTimeline(events.slice(0, first), first, running);
      const slot = document.querySelector('#stream-slot');
      const showPreview = () => {
        const previous = streamText;
        streamText = response.text;
        slot.innerHTML = buildStreamPreviewHtml();
        streamText = previous;
      };
      const metrics = p => {
        const style = getComputedStyle(p);
        return [style.fontSize, style.lineHeight, p.clientWidth];
      };
      showPreview();
      const prose = slot.querySelector('.message-markdown p');
      const streamed = metrics(prose);
      handOffToolProgress('another-chat', 'c1');
      const stayed = slot.contains(prose);
      handOffToolProgress(task.id, 'c1');
      slot.textContent = '';
      const pending = prose.isConnected ? metrics(prose) : null;
      renderTimeline(events.slice(0, first + 1), first + 1, running);
      const saved = metrics(document.querySelector('#timeline-history .agent-aside p'));
      // Replay a late tool notification after its snapshot has already landed.
      selectedData.events = events.slice(0, first + 1);
      showPreview();
      handOffToolProgress(task.id, response.calls[0].id);
      slot.textContent = '';
      selectedData.events = events;
      const asides = () => [...document.querySelectorAll('#timeline-history .agent-aside')].map(el => ({
        text: el.textContent.trim(), height: el.getBoundingClientRect().height,
        overflowX: el.scrollWidth - el.clientWidth,
      }));
      const live = asides();
      renderTimeline(events, events.length, task);
      const history = document.querySelector('#timeline-history');
      const inline = asides();
      const folded = history.querySelectorAll('.work-folded-note').length;
      const finalMsgs = [...history.querySelectorAll('.message.message-assistant')].map(el => el.textContent.trim());
      const focusStatus = typeof RecoveryUI !== 'undefined'
        ? RecoveryUI.harnessStatus({ status: 'running', liveFocus: 'Authoring batch 1 of 2' }, null, {})
        : null;
      return { stayed, streamed, pending, saved, live, inline, folded, finalMsgs, focusStatus };
    })())`,
  })).result);

  assert.equal(dom.focusStatus, 'Authoring batch 1 of 2', 'RecoveryUI.harnessStatus must display task.liveFocus');
  assert.ok(dom.stayed, 'another task cannot take the visible preview');
  assert.deepEqual(dom.pending, dom.streamed, 'progress stays visible at the same size while waiting for history');
  assert.deepEqual(dom.saved, dom.streamed, 'saved progress preserves streamed typography and measure');
  assert.equal(dom.live.length, 1, 'a late tool notification cannot duplicate saved progress');
  assert.match(dom.live[0].text, /Found 500 baseline records/);
  assert.equal(dom.inline.length, 2, 'completed progress stays visible inline');
  assert.equal(dom.inline[0].text, dom.live[0].text);
  assert.equal(dom.inline[1].text, 'Wrote batch1.txt cleanly. ' + 'x'.repeat(440) + ' <b>Checklist complete</b>');
  assert.equal(dom.folded, 0, 'no duplicate progress in the activity drawer');
  assert.ok([...dom.live, ...dom.inline].every(a => a.height > 16 && a.overflowX <= 1), 'progress fits without horizontal overflow');
  assert.equal(dom.finalMsgs.length, 1);
  assert.match(dom.finalMsgs[0], /All batches authored and verified cleanly/);

  // Verify scrolling upward within 40px of the bottom stays unpinned and is NOT yanked back down on re-render
  const scrollCheck = JSON.parse((await pool.evaluate(sid, {
    expression: `JSON.stringify((() => {
      const scroller = document.querySelector('#task-content');
      const filler = document.createElement('div');
      filler.style.height = '1800px';
      document.querySelector('#panel-timeline')?.prepend(filler);
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
      const targetTop = Math.max(0, scroller.scrollTop - 40);
      scroller.scrollTop = targetTop;
      updateLatestButton();
      const pinnedAfterSmallUp = autoFollowPinned;
      if (typeof renderSelected === 'function' && selectedData) renderSelected(selectedData, true);
      const topAfterRender = scroller.scrollTop;
      filler.remove();
      return { targetTop: Math.round(targetTop), topAfterRender: Math.round(topAfterRender), pinnedAfterSmallUp };
    })())`,
  })).result);
  assert.equal(scrollCheck.pinnedAfterSmallUp, false, 'upward wheel must stay unpinned even within 40px of bottom');
  assert.ok(Math.abs(scrollCheck.topAfterRender - scrollCheck.targetTop) <= 2, `re-render must not yank scrollTop back to bottom: ${JSON.stringify(scrollCheck)}`);
});
