import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { snapshotWorkspace } from '../src/broker.mjs';
import { compileInstructions } from '../src/prompts.mjs';

test('only the reviewer is prompted to inspect the finished candidate using read tools', () => {
  const prompt = role => compileInstructions({ task: { workspaceKind: 'project', crewMember: { role } }, files: [], tools: [] });
  assert.match(prompt('challenger'), /inspect the affected files before judging/);
  assert.match(prompt('challenger'), /Do not edit files, run commands or request extra permissions/);
  assert.doesNotMatch(prompt('solver'), /inspect the affected files before judging/);
});

for (const action of ['default', 'steer', 'solver', 'challenger']) test({
  steer: 'Live steering reaches only the builder, with separate queued and applied receipts',
  default: 'Conclave assigns separate coding models, verifies independently and requires review before adoption',
  solver: 'An interrupted builder hands its existing copy to an eligible replacement',
  challenger: 'A paused reviewer can delegate without repeating the build or changing permissions',
}[action], async t => {
  const steer = action === 'steer';
  const delegate = ['solver', 'challenger'].includes(action);
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crew-routing-')));
  const workspace = path.join(dir, 'project');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'app.txt'), 'old\n');
  const calls = [];
  let edited = false;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sawDirection = new Set();
  const providers = new Map(['peer', 'builder', 'other', 'alternate'].map(id => [id, {
    id, label: id, kind: 'http', available: true, baseUrl: 'http://127.0.0.1:11434/v1',
    capabilities: { tools: true, nativeTools: true },
    async turn(ctx) {
      calls.push(id);
      if (((steer || action === 'solver') && calls.length === 1) || (action === 'challenger' && id === 'peer')) {
        started.resolve();
        await release.promise;
        return { type: 'message', text: 'Obsolete plan.', finish: 'done' };
      }
      if (JSON.stringify(ctx.task).includes('builder-only-direction')) sawDirection.add(id);
      if (id === 'peer' || (id === 'alternate' && action === 'challenger')) return { type: 'message', text: '{"verdict":"approve","findings":[]}', finish: 'done' };
      if (!edited) {
        edited = true;
        return { type: 'tool', calls: [{ id: 'edit', name: 'repo.write', args: { path: 'app.txt', content: 'new\n' } }] };
      }
      return { type: 'message', text: 'Updated app.txt.', finish: 'done' };
    }, close() {},
  }]));
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers, startScheduler: false,
    async evaluator(task) {
      const current = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
      const status = (await fs.readFile(path.join(task.workspace, 'app.txt'), 'utf8')) === 'new\n' ? 'pass' : 'fail';
      return { status, snapshotHash: current.snapshotHash, checks: [{ name: 'app text', status }] };
    },
  });
  t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const { id } = await rt.createTask({ workspace, objective: 'Replace old with new in app.txt',
    providers: ['peer', 'builder', 'alternate'], acceptance: { checkType: 'fixture' },
    permissionRules: [{ tool: 'repo.write', action: 'allow' }], policy: { maxCalls: 14, learning: false } });
  rt.store.updateTask(id, task => { task.status = 'waiting_input'; return task; });
  const setup = rt.crew.options(id);
  assert.equal(setup.reason, '');
  assert.deepEqual(setup.models.map(m => m.id), ['peer', 'builder', 'alternate']);
  const assignments = { solver: 'builder', challenger: 'peer' };
  const options = { contract: setup.contract, assignments };
  await assert.rejects(rt.crew.start(id, { ...options, contract: 'old' }), { code: 'CREW_STALE_PARENT' });
  await assert.rejects(rt.crew.start(id, { ...options, assignments: { ...assignments, solver: 'other' } }), { code: 'INVALID_CREW' });
  await assert.rejects(rt.crew.start(id, { ...options, assignments: { ...assignments, verifier: 'peer' } }), { code: 'INVALID_CREW' });
  providers.get('peer').available = false;
  await assert.rejects(rt.crew.start(id, options), { code: 'INVALID_CREW' });
  providers.get('peer').available = true;
  assert.equal(rt.crew.record(id) == null, true);
  await rt.crew.start(id, options);
  const job = rt.crew.jobs.get(id).promise;
  const inspect = role => rt.getConclaveState(id).workers.find(w => w.kind === 'crew' && w.role === role);
  if (steer) {
    await Promise.race([started.promise, job.then(() => assert.fail('Builder never started'))]);
    try {
      const builder = inspect('solver');
      assert.equal(builder.canSteer, true);
      const cap = rt.getTask(builder.workerId).policy.maxCalls;
      const receipt = await rt.queueWorkerSteer(id, builder.workerId, 'builder-only-direction');
      assert.equal(receipt.state, 'queued');
      assert.equal(rt.getTask(builder.workerId).policy.maxCalls, cap);
      assert.equal(inspect('solver').steerState, 'queued');
      assert.equal(rt.getTask(builder.workerId).pendingMessages.at(-1).id, receipt.steerId);
    } finally { release.resolve(); }
  }
  if (delegate) {
    await Promise.race([started.promise, job.then(() => assert.fail('Worker never started'))]);
    const live = inspect(action);
    const crewId = live.crewId;
    const workerId = live.workerId;
    const before = rt.crew.summary(id);
    const target = { crewId, workerId, epoch: live.epoch };
    assert.throws(() => rt.crew.pause(id, { ...target, workerId: 'stale' }), { code: 'CREW_STATE' });
    rt.crew.pause(id, target);
    release.resolve();
    await job;
    const paused = inspect(action);
    assert.ok(paused.canResume);
    assert.ok(paused.targets.some(p => p.id === 'alternate'));
    const selected = { ...target, epoch: paused.epoch, providerId: 'alternate' };
    const copy = rt.getTask(workerId).workspace;
    for (const bad of [target, { ...selected, workerId: 'stale' }, { ...selected, providerId: 'other' }]) {
      await assert.rejects(rt.crew.resume(id, bad));
    }
    providers.get('alternate').available = false;
    await assert.rejects(rt.crew.resume(id, selected), { code: 'INVALID_CREW' });
    providers.get('alternate').available = true;
    assert.equal(rt.crew.summary(id).status, 'paused');
    assert.equal(rt.getTask(workerId).providerId, live.providerId);
    await rt.crew.resume(id, selected);
    await rt.crew.jobs.get(id).promise;
    assert.equal(rt.getTask(workerId).workspace, copy);
    assert.equal(rt.crew.summary(id).deadlineAt, before.deadlineAt);
    assert.equal(rt.crew.summary(id).maxCalls, before.maxCalls);
    assert.equal(rt.crew.record(id).assignments[action], 'alternate');
    assert.deepEqual(rt.getTask(workerId).providers, ['alternate']);
    await assert.rejects(rt.crew.resume(id, selected));
  }
  await job;
  const result = rt.crew.summary(id);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.equal(calls[0], 'builder');
  const solver = action === 'solver' ? 'alternate' : 'builder';
  const challenger = action === 'challenger' ? 'alternate' : 'peer';
  assert.equal(calls.at(-1), challenger);
  assert.deepEqual(result.workers.map(w => w.providerId), [solver, challenger, null]);
  const [builder, reviewer, verifier] = result.workers.map(w => rt.getTask(w.taskId));
  assert.equal(new Set([workspace, builder.workspace, reviewer.workspace, verifier.workspace]).size, 4);
  assert.deepEqual(builder.providers, [solver]);
  assert.deepEqual(reviewer.providers, [challenger]);
  assert.equal(reviewer.execution.enabled, false);
  assert.equal(verifier.calls, 0);
  if (steer) {
    assert.deepEqual([...sawDirection], ['builder']);
    assert.equal(inspect('solver').steerState, 'applied');
    assert.equal(inspect('solver').canSteer, false);
    assert.equal(inspect('challenger').steerState, null);
    assert.equal(inspect('verifier').canSteer, false);
    await assert.rejects(rt.queueWorkerSteer(id, verifier.id, 'Change the verdict'), { code: 'INVALID_STEER' });
    const note = await rt.queueWorkerSteer(id, builder.id, 'After completion');
    assert.equal(note.target, 'note');
    assert.equal(note.queued, 0);
  }
  assert.equal(await fs.readFile(path.join(workspace, 'app.txt'), 'utf8'), 'old\n');
  const candidate = await rt.crew.candidate(id);
  assert.equal(candidate.files[0].after, 'new\n');
  assert.equal(candidate.verification.status, 'pass');
  if (action === 'default') {
    const stored = rt.crew.record(id);
    for (const bad of [{ snapshotHash: 'wrong' }, { checks: [] }, { checks: [{ status: 'fail' }] }]) {
      const verification = { ...stored.candidate.verification, ...bad };
      rt.store.putCrew({ ...stored, candidate: { ...stored.candidate, verification } }, 'crew.ready');
      await assert.rejects(rt.crew.apply(id, { crewId: candidate.crewId, snapshotHash: candidate.snapshotHash }), { code: 'CREW_UNVERIFIED' });
    }
    rt.store.putCrew(stored, 'crew.ready');
    const pending = { id: 'pending-check', taskId: verifier.id, name: 'verify', status: 'prepared' };
    rt.store.putOperation(pending);
    await assert.rejects(rt.crew.apply(id, { crewId: candidate.crewId, snapshotHash: candidate.snapshotHash }), { code: 'CREW_UNVERIFIED' });
    rt.store.deletePreparedOperation(pending.id);
  }
  await assert.rejects(rt.crew.apply(id, { crewId: candidate.crewId, snapshotHash: 'stale' }), { code: 'CREW_STALE_CANDIDATE' });
  await rt.crew.apply(id, { crewId: candidate.crewId, snapshotHash: candidate.snapshotHash });
  assert.equal(await fs.readFile(path.join(rt.getTask(id).workspace, 'app.txt'), 'utf8'), 'new\n');
  assert.equal(await fs.readFile(path.join(workspace, 'app.txt'), 'utf8'), 'old\n');
});
