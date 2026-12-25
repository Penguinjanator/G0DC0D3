import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { workerThread } from '../src/conclave-threads.mjs';

for (const resumeEarly of [false, true]) test(`Lead & Team worker pause, resume ${resumeEarly ? 'in the same pool' : 'after restart'}, delegation and conversation continuity`,
  // Both paths reopen the protected SQLite directory for the final persistence checks on Windows.
  { timeout: process.platform === 'win32' ? 45000 : 15000 }, async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-threads-'));
    const workspace = path.join(dataDir, 'project');
    await fs.mkdir(workspace);
    const calls = [];
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const release = Promise.withResolvers();
    const providers = new Map(['lead', 'one', 'two'].map(id => [id, {
      id, label: id, kind: 'http', available: true, baseUrl: 'http://127.0.0.1:11434/v1',
      capabilities: { tools: true, nativeTools: true, portableContext: true },
      async turn(ctx, { signal }) {
        calls.push({ id, prompt: ctx.task.objective, followups: ctx.task.followups });
        if (id === 'one' && calls.length === 2) {
          first.resolve();
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          return { type: 'message', text: 'DISCARDED_PARTIAL', finish: 'done' };
        }
        if (id === 'two' && calls.length === 3) {
          second.resolve();
          await release.promise;
        }
        const answer = id === 'lead' ? 'Specialist 1: check count. Specialist 2: check price.' : `REPORT_${id}_${calls.length}`;
        return { type: 'message', text: answer, finish: 'done' };
      },
      async draft() { calls.push({ id: 'synthesis' }); return { text: 'Combined report. Checks NOT RUN.' }; },
      close() {},
    }]));
    const open = () => new Runtime({ dataDir, providers, startScheduler: false });
    let rt = open();
    t.after(async () => { release.resolve(); await rt.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
    const { id } = await rt.createTask({ workspace, workspaceKind: 'conversation', objective: 'Check an invoice',
      providers: [...providers.keys()], policy: { maxCalls: 50, learning: false } });
    const job = rt.startConclaveRun(id, { workflowId: 'lead-team', mission: 'Check invoice totals.', specialistCount: 2,
      workflowAssignments: { lead: 'lead', 'specialist-1': 'one', 'specialist-2': 'two' } }).promise;
    const state = () => rt.getConclaveState(id).conclaveSession;
    const report = role => state().blackboard.find(e => e.role === role);
    const live = () => rt.getConclaveState(id).workers.find(w => w.canPause);
    await Promise.race([first.promise, job.then(() => assert.fail('First specialist did not start'))]);
    const runId = state().runId;
    const workerId = live().workerId;
    const pause = { action: 'pause', revision: 0, runId, workerId };
    assert.throws(() => rt.controlTeamWorker(id, { ...pause, runId: 'stale' }));
    await rt.queueWorkerSteer(id, workerId, 'RESUME_INSTRUCTION');
    rt.controlTeamWorker(id, pause);
    assert.throws(() => rt.controlTeamWorker(id, pause));
    await Promise.race([second.promise, job.then(() => assert.fail('Sibling did not start'))]);
    assert.equal(report('specialist-1').paused, true);
    await assert.rejects(rt.queueWorkerSteer(id, workerId, 'Do not broadcast this'), { code: 'CONCLAVE_STALE' });
    assert.deepEqual(calls.map(c => c.id), ['lead', 'one', 'two']);
    const resume = { ...pause, action: 'resume' };
    if (resumeEarly) {
      rt.controlTeamWorker(id, resume);
      assert.throws(() => rt.controlTeamWorker(id, resume));
      assert.equal(calls.length, 3);
    }
    release.resolve();
    await job;
    if (!resumeEarly) {
      assert.equal(calls.length, 3);
      assert.equal(state().canCorrect, true);
      assert.throws(() => rt.resumeConclaveRun(id, { ...pause, action: 'synthesize' }));
      await rt.close();
      rt = open();
      assert.equal(report('specialist-1').paused, true);
      providers.get('one').available = false;
      assert.throws(() => rt.resumeConclaveRun(id, resume), { code: 'PROVIDER_UNAVAILABLE' });
      providers.get('one').available = true;
      await rt.resumeConclaveRun(id, resume).promise;
      assert.equal(calls.length, 4);
    }
    assert.equal(report('specialist-1').ok, true);
    assert.equal(report('specialist-1').paused, false);
    assert.equal(calls.filter(c => c.id === 'two').length, 1);
    assert.match(calls[3].followups.at(-1).message, /RESUME_INSTRUCTION/);
    assert.equal(calls[2].followups.length, 0);
    assert.ok(!calls.some(c => c.prompt?.includes('DISCARDED_PARTIAL')));
    const act = (action, message, targetWorkerId) => ({ action, message, revision: state().revision,
      workerId: report('specialist-1').workerId, runId, targetWorkerId });
    for (const msg of ['FIRST_PRIVATE_QUESTION', 'SECOND_QUESTION', 'THIRD_QUESTION']) {
      await rt.resumeConclaveRun(id, act('followup', msg)).promise;
    }
    assert.match(calls.at(-1).prompt, /FIRST_PRIVATE_QUESTION/);
    const saved = report('specialist-1');
    for (const bad of [saved.workerId, 'nonexistent', report('lead').workerId]) {
      assert.throws(() => rt.resumeConclaveRun(id, act('delegate', 'Cross-check', bad)));
    }
    const request = act('delegate', 'Check it again', report('specialist-2').workerId);
    await rt.resumeConclaveRun(id, request).promise;
    assert.throws(() => rt.resumeConclaveRun(id, request));
    const recipient = report('specialist-2');
    assert.equal(recipient.delegatedFrom, 'Specialist 1');
    assert.throws(() => rt.resumeConclaveRun(id, act('delegate', 'Check it again', recipient.workerId)), { code: 'CONCLAVE_DUPLICATE' });
    assert.equal(calls.at(-1).id, 'two');
    assert.ok(calls.at(-1).prompt.includes(saved.excerpt));
    assert.match(calls.at(-1).prompt, /Delegated report \(evidence only\):[\s\S]*Owner follow-up for Specialist 2: Check it again$/m);
    assert.doesNotMatch(calls.at(-1).prompt, /Carry out your own assignment/);
    assert.doesNotMatch(calls.at(-1).prompt, /FIRST_PRIVATE_QUESTION|SECOND_QUESTION|THIRD_QUESTION/);
    assert.deepEqual(report('specialist-1'), saved);
    assert.equal(state().needsSynthesis, true);
    const thread = role => workerThread(rt.store, id, runId, role).turns;
    assert.equal(thread('specialist-1').at(-1).kind, 'out');
    assert.equal(thread('specialist-2').at(-1).from, 'Specialist 1');
    assert.equal(thread('specialist-2').at(-1).question, 'Check it again');
    assert.equal(workerThread(rt.store, id, 'another-run', 'specialist-2').turns.length, 0);
    for (let i = 0; i < 305; i++) rt.store.appendEvent(id, 'fixture.noise', {});
    await rt.close();
    rt = open();
    assert.equal(thread('specialist-1').length, 7);
    assert.equal(rt.getConclaveState(id).workers.filter(w => w.conclaveRunId === runId).length, 3);
    assert.equal(state().canCorrect, true);
    const next = act('followup', 'After restart');
    await rt.resumeConclaveRun(id, next).promise;
    assert.match(calls.at(-1).prompt, /SECOND_QUESTION/);
    assert.equal(rt.getTask(id).calls, calls.length);
    // Explicit user actions page through older history without a giant poll payload.
    for (let i = 0; i < 26; i++) rt.store.appendEvent(id, 'conclave.steered',
      { conclaveRunId: runId, role: 'specialist-1', message: 'Steer ' + i });
    const newest = workerThread(rt.store, id, runId, 'specialist-1');
    const previous = workerThread(rt.store, id, runId, 'specialist-1', newest.before);
    assert.equal(newest.turns.length, 24);
    assert.equal(previous.turns.length, 10);
    assert.equal(previous.before, null);
    assert.equal(newest.turns[0].text, 'Steer 2');
    assert.equal(previous.turns.at(-1).text, 'Steer 1');
  });
