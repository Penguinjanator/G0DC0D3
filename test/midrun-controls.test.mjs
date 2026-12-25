import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Runtime } from '../src/runtime.mjs';

test('Thinking effort and generation parameters can be changed while a task is actively inferencing and apply on the next turn', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-midrun-controls-'));
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });

  let turnCount = 0;
  let releaseFirstTurn;
  let firstTurnStarted;
  const firstTurnGate = new Promise(resolve => { releaseFirstTurn = resolve; });
  const firstTurnReady = new Promise(resolve => { firstTurnStarted = resolve; });
  const observedTurns = [];

  const provider = {
    id: 'local:midrun-test',
    label: 'Midrun Test Model',
    kind: 'http',
    protocol: 'openai-chat',
    maxOutputTokensCeiling: 4096,
    tier: 'local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'midrun-model',
    available: true,
    async turn(context) {
      turnCount += 1;
      observedTurns.push({
        turn: turnCount,
        effort: context.task.effort,
        generation: structuredClone(context.task.generation || {}),
      });
      if (turnCount === 1) {
        firstTurnStarted();
        await firstTurnGate;
        return {
          type: 'tool',
          calls: [{ id: 'c-1', name: 'repo.write', args: { path: 'midrun.txt', content: 'step 1\n' } }],
        };
      }
      return { type: 'message', finish: 'done', text: 'Done with updated settings.' };
    },
  };

  const runtime = new Runtime({ dataDir: dir, providers: new Map([[provider.id, provider]]) });
  try {
    const task = await runtime.createTask({
      workspace: wsDir,
      workspaceKind: 'conversation',
      acceptance: { mode: 'owner' },
      objective: 'Test changing effort and generation parameters while inferencing.',
      providers: [provider.id],
      effort: 'fast',
      generation: { temperature: 0.9 },
    });

    const runPromise = runtime.run(task.id);
    await firstTurnReady;

    // Task is actively running inside turn 1 right now
    const runningTask = runtime.getTask(task.id);
    assert.equal(runningTask.status, 'running');

    // Update both thinking effort and generation parameters mid-inference
    const afterEffort = runtime.setEffort(task.id, 'high');
    assert.equal(afterEffort.effort, 'high');
    const afterGen = runtime.updateGeneration(task.id, { temperature: 0.25, max_tokens: 1024 });
    assert.equal(afterGen.generation.temperature, 0.25);
    assert.equal(afterGen.generation.max_tokens, 1024);

    // Release turn 1 so turn 2 starts and picks up the new settings
    releaseFirstTurn();
    const finished = await runPromise;
    assert.equal(finished.status, 'waiting_input');
    assert.equal(finished.effort, 'high');
    assert.equal(finished.generation.temperature, 0.25);

    assert.equal(observedTurns.length, 2);
    assert.equal(observedTurns[0].effort, 'fast');
    assert.equal(observedTurns[0].generation.temperature, 0.9);
    assert.equal(observedTurns[1].effort, 'high');
    assert.equal(observedTurns[1].generation.temperature, 0.25);
    assert.equal(observedTurns[1].generation.max_tokens, 1024);
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a queued model and effort switch together after the outgoing tool loop', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-handoff-'));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'ticket.txt'), 'SHIP-302');
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const makeProvider = id => ({
    id, label: id, available: true,
    ...(id === 'first' ? { kind: 'http', protocol: 'openai-chat' } : { kind: 'codex' }),
    async turn(ctx) {
      calls.push([id, ctx.task.effort, ctx.task.generation?.temperature]);
      if (calls.length === 1) {
        started.resolve();
        await release.promise;
        return { type: 'tool', calls: [{ id: 'read-ticket', name: 'repo.read', args: { path: 'ticket.txt' } }] };
      }
      return { type: 'message', finish: 'done', text: 'The ticket is SHIP-302.' };
    },
  });
  const providers = new Map(['first', 'second'].map(id => [id, makeProvider(id)]));
  const runtime = new Runtime({ dataDir: dir, providers, startScheduler: false });
  t.after(async () => {
    release.resolve();
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const task = await runtime.createTask({
    workspace, workspaceKind: 'conversation', providers: ['first'], effort: 'medium', generation: { temperature: 0.8 },
    objective: 'Read ticket.txt once.', permissionRules: [{ tool: 'repo.read', action: 'allow' }],
  });
  const job = runtime.run(task.id);
  await started.promise;
  runtime.setProviders(task.id, ['second']);
  runtime.setEffort(task.id, 'fast');
  const cancelled = runtime.setProviders(task.id, ['first']);
  assert.equal(cancelled.pendingEffort, null);
  assert.equal(cancelled.effort, 'medium');
  assert.equal(cancelled.generation.temperature, 0.8);
  runtime.setProviders(task.id, ['second']);
  const queued = runtime.setEffort(task.id, 'max');
  assert.equal(queued.pendingEffort, 'max');
  assert.equal(queued.effort, 'medium');
  assert.equal(queued.generation.temperature, 0.8);
  runtime.updateGeneration(task.id, { temperature: 0.4 });
  await runtime.submitMessage(task.id, 'Repeat the ticket.', undefined, 'queue');
  release.resolve();
  const done = await job;
  assert.deepEqual(calls, [['first', 'medium', 0.8], ['first', 'medium', 0.4], ['second', 'max', undefined]]);
  assert.deepEqual(done.generation, {});
  assert.equal(done.pendingEffort, null);
  assert.equal(done.effort, 'max');
  assert.deepEqual(done.permissionRules, task.permissionRules);
  assert.equal(runtime.getEvents(task.id).filter(e => e.type === 'tool.completed').length, 1);
});
