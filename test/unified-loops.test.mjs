import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { DreamManager, dreamNotebookExcerpt } from '../src/dream.mjs';
import { OverseerTwinManager } from '../src/overseer-twin.mjs';
import { ConversationAutopilotManager } from '../src/autopilot.mjs';
import { listLoopRuns, pauseAllLoops } from '../src/loop-controls.mjs';

const waitUntil = async predicate => {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for fixture');
};

function autopilotFixture() {
  let task = { id: 'ap-test', title: 'Fixture', status: 'queued', calls: 2, policy: { maxCalls: 20 }, epoch: 1 };
  let dispatched = 0;
  const runtime = {
    runs: new Map(), broker: { locks: new Map() },
    store: {
      getLocalState: () => null,
      listTaskSummaries: () => [structuredClone(task)],
      updateTask: (id, mutate) => { task = mutate(structuredClone(task)); return structuredClone(task); },
    },
    getTask: () => structuredClone(task),
    pause: () => { task.status = 'paused'; task.epoch++; runtime.runs.get(task.id)?.controller.abort(); return task; },
    addMessage: async () => { dispatched++; task.status = 'queued'; },
    run: async () => { task.status = 'completed'; },
  };
  const manager = new ConversationAutopilotManager({ runtime, providers: new Map(), startTimer: false });
  manager.configure(task.id, { durationMinutes: 5, maxTurns: 8, cooldownSec: 0 });
  return { runtime, manager, task: () => task, dispatched: () => dispatched };
}

test('Autopilot pause aborts active work; resume preserves time and turn budgets', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = autopilotFixture();
  const ctrl = new AbortController();
  f.task().status = 'running';
  f.task().autopilot.turnsCompleted = 3;
  f.runtime.runs.set('ap-test', { controller: ctrl });
  const startedAt = f.task().autopilot.startedAt;
  f.manager.pause('ap-test');
  assert.equal(ctrl.signal.aborted, true);
  assert.equal(f.task().autopilot.active, false);
  const remaining = f.task().autopilot.remainingMs;
  assert.ok(remaining > 290000 && remaining <= 300000);
  assert.throws(() => f.manager.resume('ap-test'), /settling/);
  f.runtime.runs.clear();
  t.mock.timers.tick(15000);
  f.manager.resume('ap-test');
  assert.equal(f.task().autopilot.turnsCompleted, 3);
  assert.equal(f.task().autopilot.maxTurns, 8);
  assert.equal(f.task().autopilot.startedAt, startedAt);
  assert.equal(Date.parse(f.task().autopilot.expiresAt) - Date.now(), remaining);
  f.manager.pause('ap-test');
  f.task().calls = 20;
  assert.throws(() => f.manager.resume('ap-test'), /budget/);
  assert.equal(f.task().policy.maxCalls, 20);
  f.manager.close();
});

test('Autopilot fences slow supervisor results on pause, expiry and steering', async () => {
  for (const intervention of ['pause', 'expire', 'steer']) {
    const f = autopilotFixture();
    f.task().status = 'completed';
    let release;
    f.manager._generateNextDecision = () => new Promise(r => { release = r; });
    const step = f.manager.stepTask('ap-test');
    await waitUntil(() => release);
    if (intervention === 'pause') f.manager.pause('ap-test');
    if (intervention === 'expire') f.task().autopilot.expiresAt = new Date(0).toISOString();
    if (intervention === 'steer') f.manager.steer('ap-test', 'Verify the parser before editing.');
    release({ action: 'continue', prompt: 'Stale suggestion' });
    const result = await step;
    assert.equal(f.dispatched(), 0, intervention);
    assert.ok(result.skipped || result.stopped);
    f.manager.close();
  }
});

test('Expired Autopilot interrupts an in-flight task and cannot auto-resume after restart', async () => {
  const f = autopilotFixture();
  const ctrl = new AbortController();
  f.task().status = 'running';
  f.task().autopilot.expiresAt = new Date(0).toISOString();
  f.runtime.runs.set('ap-test', { controller: ctrl });
  assert.equal((await f.manager.stepTask('ap-test')).status, 'completed_time');
  assert.equal(ctrl.signal.aborted, true);
  f.runtime.runs.clear();
  f.task().status = 'queued';
  f.manager.configure('ap-test', { durationMinutes: 30 });
  f.manager.init();
  assert.equal(f.task().autopilot.active, false);
  assert.equal(f.manager.summary().running, 0);
  f.manager.close();
});

test('Autopilot and Twin leave the go-ahead suggestion for the owner', async () => {
  const f = autopilotFixture();
  f.task().status = 'completed';
  f.task().objective = 'Review only. No edits.';
  f.task().autopilot.useTwin = true;
  f.runtime.getRecentEvents = () => [];
  f.manager._pickPrompterProvider = () => null;
  f.runtime.store.latestModelResponse = () => ({ text: 'Should I implement this?\nI can wait.' });
  const twin = new OverseerTwinManager({ dataDir: os.tmpdir(), runtime: f.runtime });
  twin._persist = async () => {};
  Object.assign(twin.state, { enabled: true, mode: 'autopilot', lastSynthesizedAt: '2026-01-01' });
  f.manager.twin = twin;
  f.task().pendingQuestion = { id: 'owner' };
  assert.equal((await f.manager.stepTask('ap-test')).reason, 'awaiting_answer');
  await assert.rejects(twin.runAutopilotStep('ap-test', { customPrompt: 'Wait.' }), { code: 'TWIN_NEEDS_OWNER' });
  delete f.task().pendingQuestion;
  const { suggestions } = await twin.suggestNextPrompts('ap-test');
  assert.match(suggestions[0].prompt, /^Yes/);
  await assert.rejects(twin.runAutopilotStep('ap-test'), { code: 'TWIN_NEEDS_OWNER' });
  assert.equal((await f.manager.stepTask('ap-test')).status, 'paused');
  assert.equal(f.dispatched(), 0);
  await twin.runAutopilotStep('ap-test', { customPrompt: 'No, only report findings.' });
  assert.equal(f.dispatched(), 1);
  f.manager.close();
});

test('Autopilot leaves room for reasoning and never dispatches a truncated supervisor decision', async () => {
  const f = autopilotFixture();
  f.runtime.getRecentEvents = () => [];
  const text = JSON.stringify({ action: 'continue', reason: 'Pending', prompt: 'Next step' });
  let allowance;
  for (const response of [{ type: 'message', finish: 'length', text }, { type: 'error', code: 'VENICE_OUTPUT_LIMIT' }]) {
    f.manager._pickPrompterProvider = () => ({
      kind: 'http', id: 'mock', draft: async (_, signal, limit) => { allowance = limit; return response; },
    });
    const decision = await f.manager._generateNextDecision(f.task(), f.task().autopilot, null);
    assert.equal(decision.action, 'pause');
    assert.equal(allowance, 2048);
  }
  f.manager.close();
});

test('Autopilot validates supervisor decisions against stop checks and preserves owner scope', async () => {
  const stop = { action: 'stop', milestoneMet: true, reason: 'Checks passed.', prompt: '' };
  const more = { action: 'continue', milestoneMet: false, reason: 'Missing coverage.', prompt: 'Review the tests.' };
  for (const [verdict, passed, expected] of [
    [stop, true, 'completed_milestone'],
    [stop, false, 'paused'],
    [stop, null, 'paused'], // no workspace for the configured check
    [{ ...stop, milestoneMet: false }, true, 'paused'],
    [{ ...stop, action: 'pause', milestoneMet: false }, true, 'paused'],
    [{ ...more, milestoneMet: 'false' }, true, 'paused'],
    [{ ...more, prompt: 42 }, true, 'paused'],
    ['malformed', true, 'paused'],
    [[stop], true, 'paused'],
    [more, false, 'running'],
  ]) {
    const f = autopilotFixture();
    Object.assign(f.task(), {
      status: 'completed', objective: 'Review ' + 'x'.repeat(700) + ' No edits.',
      followups: [{ source: 'autopilot', message: 'Synthetic approval' }],
    });
    Object.assign(f.task().autopilot, { stopCommand: 'test', milestone: 'Review complete.' });
    f.runtime.getRecentEvents = () => [
      { type: 'tool.completed', data: { name: 'check.run', result: { status: 'pass' } } },
      { type: 'tool.completed', data: { name: 'process.run', result: { exitCode: 1, stdout: 'PRIVATE_OUTPUT' } } },
    ];
    if (passed !== null) f.manager._runStopCommandCheck = async () => ({ ok: passed });
    let instruction;
    f.manager._pickPrompterProvider = () => ({
      kind: 'http', id: 'mock', draft: async messages => {
        instruction = messages[1].content;
        return { type: 'message', text: JSON.stringify(verdict) };
      },
    });
    await f.manager.stepTask('ap-test');
    if (passed !== null) {
      assert.match(instruction, /No edits/);
      assert.match(instruction, /check.run: succeeded\nprocess.run: failed or incomplete/);
      assert.doesNotMatch(instruction, /Synthetic approval|PRIVATE_OUTPUT/);
    }
    assert.equal(f.task().autopilot.status, expected, JSON.stringify(verdict));
    assert.equal(f.dispatched(), expected === 'running' ? 1 : 0);
    f.manager.close();
  }
});

test('Dream holds pending questions and approvals without cancellation, success or duplicate tasks', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-hold-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  for (const pending of [
    { status: 'waiting_input', pendingQuestion: { id: 'choice' } },
    { status: 'waiting_input' },
    { status: 'blocked', pendingApproval: { id: 'approval' } },
  ]) {
    let created = 0;
    let cancelled = 0;
    const task = { id: 'held', summary: 'Need owner input.', costUsd: 0.02, ...pending };
    const runtime = {
      createTask: async () => { created++; return task; },
      run: async () => task, getTask: () => task,
      cancel: async () => { cancelled++; },
    };
    const manager = new DreamManager({ dataDir, runtime });
    manager._syncCaffeinate = () => {};
    const dream = await manager.createDream({ goal: 'Review only.' });
    await fs.mkdir(path.join(dataDir, 'dream-workspaces', dream.id), { recursive: true });
    manager.startDream(dream.id);
    await waitUntil(() => !manager.activeLoops.has(dream.id));
    assert.equal(dream.status, 'paused');
    assert.equal(dream.lastTaskId, task.id);
    assert.equal(dream.spentUsd, 0.02);
    assert.equal(dream.currentCycle, 0);
    assert.deepEqual(dream.cycles, []);
    assert.equal(dream.notebook, '');
    assert.throws(() => manager.resumeDream(dream.id), { code: 'DREAM_TASK_PENDING' });
    assert.equal(created, 1);
    assert.equal(cancelled, 0);
  }
});

test('Dream notebook keeps the final result and next hypothesis within the cycle budget', () => {
  const result = '**Finding / Result**: Verified.\n**Dead Ends / Avoid**: Repeating.\n**Next Cycle Hypothesis**: Review.';
  assert.equal(dreamNotebookExcerpt('preamble'.repeat(500) + result), result);
  const long = dreamNotebookExcerpt(result.replace('Repeating.', 'x'.repeat(2000)));
  assert.equal(long.length, 900);
  assert.match(long, /Verified/);
  assert.match(long, /Review\.$/);
  assert.ok(dreamNotebookExcerpt('preamble'.repeat(500) + 'Conclusion').endsWith('Conclusion'));
});

test('Regular driver fallback respects the Twin opt-out and includes owner steering', async () => {
  const f = autopilotFixture();
  let twinCalls = 0;
  f.runtime.getRecentEvents = () => [];
  f.manager._pickPrompterProvider = () => null;
  f.manager.twin = {
    getState: () => ({ lastSynthesizedAt: '2026-01-01', profile: { personaSummary: 'Fixture voice' } }),
    suggestNextPrompts: async () => { twinCalls++; return { suggestions: [{ prompt: 'Twin direction.', autoEligible: true }] }; },
  };
  const ap = { ...f.task().autopilot, useTwin: false, steeringNote: 'Check the parser first.' };
  const regular = await f.manager._generateNextDecision(f.task(), ap, null);
  assert.equal(twinCalls, 0);
  assert.equal(regular.usedTwin, false);
  assert.match(regular.prompt, /Check the parser first/);
  const twin = await f.manager._generateNextDecision(f.task(), { ...ap, useTwin: true }, null);
  assert.equal(twinCalls, 1);
  assert.equal(twin.usedTwin, true);
  assert.match(twin.prompt, /Twin direction/);
  f.manager.close();
});

test('Shared run projection preserves workflow controls; pause-all reports partial failures', async () => {
  const lists = {
    autopilots: [{ taskId: 'ap', title: 'Chat', autopilot: { active: true, status: 'running', maxTurns: 12, useTwin: true } }],
    dreams: [{ id: 'dream', title: 'Research', status: 'running', cycles: [], maxCycles: 3, maxBudgetUsd: 1, spentUsd: .25 }],
    schedules: [{ id: 'sched', name: 'Daily', enabled: true }],
    northstar: [{ id: 'ns', status: 'completed', bestScore: 4, maxIterations: 8 }],
  };
  const runs = listLoopRuns(lists);
  assert.equal(runs.length, 4);
  assert.equal(runs.find(r => r.id === 'ap').driver, 'Overseer Twin');
  assert.match(runs.find(r => r.id === 'dream').budget, /0.25.*1.00/);
  assert.deepEqual(runs.find(r => r.id === 'ns').actions, [], 'completed optimizer must not offer a broken Resume');
  const seen = [];
  const result = await pauseAllLoops({
    autopilot: { listTasks: () => lists.autopilots, pause: id => seen.push(id) },
    runtime: { listScheduledJobs: () => lists.schedules, pauseScheduledJob: id => seen.push(id) },
    dreams: { listDreams: () => lists.dreams, pauseDream: () => { throw new Error('fixture pause failure'); } },
    northStar: { listRuns: () => [{ id: 'ns-live', status: 'running' }], pauseRun: id => seen.push(id) },
  });
  assert.deepEqual(seen.sort(), ['ap', 'ns-live', 'sched']);
  assert.deepEqual(result.errors, [{ kind: 'dream', id: 'dream', message: 'fixture pause failure' }]);
  assert.equal(result.paused.length, 3);
});

test('Unified HTTP controls pause schedules during creation and active inference', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unified-loops-'));
  let modelStarted = false;
  let aborted = false;
  const provider = { id: 'mock:loops', label: 'Loop fixture', kind: 'http', available: true,
    capabilities: { tools: true, nativeTools: true },
    async turn(context, { signal }) {
      modelStarted = true;
      await new Promise(resolve => { if (signal.aborted) { aborted = true; resolve(); } else signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }); });
      return { type: 'message', text: 'Paused fixture', finish: 'done' };
    },
  };
  const app = await createApp({ dataDir: dir, auth: false, startScheduler: false, providers: new Map([[provider.id, provider]]), cliDiscovery: { probes: [] } });
  const base = await app.listen(0);
  const post = async (url, body = {}) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, `${url}: ${res.status}`);
    return res.json();
  };
  try {
    const job = app.runtime.createScheduledJob({ name: 'Pause fixture', prompt: 'Wait for cancellation.', expression: '@daily', providerIds: [provider.id] });
    const createTask = app.runtime.createTask.bind(app.runtime);
    let releaseCreation;
    app.runtime.createTask = async (...args) => {
      await new Promise(resolve => { releaseCreation = resolve; });
      return createTask(...args);
    };
    const first = app.runtime.cron.triggerNow(job.id);
    await waitUntil(() => releaseCreation);
    await post('/api/loops/pause-all');
    releaseCreation();
    await first.promise;
    app.runtime.createTask = createTask;
    assert.equal(modelStarted, false, 'pause during async chat creation must fence dispatch');
    assert.equal(app.runtime.getScheduledJob(job.id).enabled, false);
    assert.equal(app.runtime.getScheduledRuns(job.id, 1)[0].status, 'paused');
    await post(`/api/loops/schedule/${job.id}/resume`);
    const second = app.runtime.cron.triggerNow(job.id);
    await waitUntil(() => modelStarted);
    const live = app.runtime.getScheduledRuns(job.id, 1)[0];
    assert.ok(live.taskId, 'active scheduled task must be discoverable before it finishes');
    await post(`/api/loops/schedule/${job.id}/pause`);
    await second.promise;
    assert.equal(aborted, true);
    const overview = await (await fetch(base + '/api/loops/overview')).json();
    assert.equal(overview.runs.find(r => r.kind === 'schedule').status, 'paused');
    assert.equal(app.runtime.getTask(live.taskId).status, 'paused');
  } finally { await app.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('Autopilot pauses when required verification contradicts a supervisor without a stop command', async () => {
  for (const status of ['fail','unknown',undefined,'pass']) {
    const f = autopilotFixture();
    Object.assign(f.task(), { status:'completed',checks:[{name:'fixture'}],verification:{status} });
    f.manager._generateNextDecision = async () => ({action:'stop',milestoneMet:true});
    const result = await f.manager.stepTask('ap-test');
    assert.equal(result.status,status==='pass' ? 'completed_milestone' : 'paused');
    assert.equal(f.dispatched(),0);
    f.manager.close();
  }
});

test('Autopilot can finish during cooldown without dispatching more work or bypassing checks', async () => {
  for (const outcome of ['pass', 'blocked', 'required', 'continue', 'pending', 'busy', 'no command']) {
    const f = autopilotFixture();
    const task = f.task();
    task.status = outcome === 'busy' ? 'running' : 'waiting_input';
    Object.assign(task.autopilot, { cooldownSec: 300, lastTurnAt: new Date().toISOString(),
      stopCommand: outcome === 'no command' ? '' : 'test', milestone: outcome === 'continue' ? 'Review' : '' });
    if (outcome === 'required') task.checks = [{ name: 'test' }];
    if (outcome === 'pending') task.pendingApproval = { id: 'pending' };
    let checks = 0;
    f.manager._runStopCommandCheck = async () => {
      checks++;
      return outcome === 'blocked' ? { blocked: true, summary: 'Denied' } : { ok: true };
    };
    f.manager._generateNextDecision = async () => ({ action: 'continue', prompt: 'Next step' });
    await f.manager.tick();
    await f.manager.tick();
    const expected = outcome === 'pass' ? 'completed_milestone' : ['blocked', 'required'].includes(outcome) ? 'paused' : 'running';
    assert.equal(f.task().autopilot.status, expected, outcome);
    assert.equal(checks, ['pending', 'busy', 'no command'].includes(outcome) ? 0 : 1, outcome);
    assert.equal(f.dispatched(), 0);
    f.manager.close();
  }
});

test('Autopilot checks a settled turn once and defers the supervisor until cooldown expires', async () => {
  for (const changed of [false, true]) {
    const f = autopilotFixture();
    f.task().status = 'completed';
    Object.assign(f.task().autopilot, { cooldownSec: 300, lastTurnAt: new Date().toISOString(), stopCommand: 'test' });
    let checks = 0, prompts = 0;
    f.manager._runStopCommandCheck = async () => ({ ok: ++checks > 1, summary: 'one item left' });
    f.manager._generateNextDecision = async (_task, _ap, result) => {
      assert.equal(result.summary, 'one item left');
      prompts++;
      return { action: 'continue', prompt: 'Next item' };
    };
    await f.manager.tick();
    await f.manager.tick();
    assert.deepEqual([checks, prompts, f.dispatched()], [1, 0, 0]);
    if (changed) f.task().version = 2;
    f.task().autopilot.cooldownSec = 0;
    await f.manager.tick();
    assert.deepEqual([checks, prompts, f.dispatched()], changed ? [2, 0, 0] : [1, 1, 1]);
    f.manager.close();
  }
});

test('a paused Autopilot discards an in-flight stop check and rechecks on resume', async () => {
  const f = autopilotFixture();
  f.task().status = 'completed';
  Object.assign(f.task().autopilot, { cooldownSec: 300, lastTurnAt: new Date().toISOString(), stopCommand: 'test' });
  let finish;
  f.manager._runStopCommandCheck = () => new Promise(resolve => { finish = resolve; });
  const checking = f.manager.stepTask('ap-test');
  f.manager.pause('ap-test');
  finish({ ok: true });
  assert.equal((await checking).reason, 'stopped_during_stop_check');
  assert.equal(f.task().autopilot.status, 'paused');
  f.manager.resume('ap-test');
  f.manager._runStopCommandCheck = async () => ({ ok: false });
  await f.manager.tick();
  assert.equal(f.task().autopilot.status, 'running');
  assert.equal(f.dispatched(), 0);
  f.manager.close();
});
