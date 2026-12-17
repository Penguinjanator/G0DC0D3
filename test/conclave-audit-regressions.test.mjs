import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createApp } from '../src/server.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { waitFor } from './helpers/wait-for.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';
import {
  collectHumanDirectives,
  normalizeCustomPersonas,
  runConclaveSession,
} from '../src/conclave-engine.mjs';

function makeStubProvider(id, label, { onTurn, onDraft, turn, draft } = {}) {
  const turnFn = onTurn || turn;
  const draftFn = onDraft || draft;
  return {
    id,
    label,
    model: id.split(':')[1] || id,
    kind: 'http',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true },
    async turn(...args) {
      if (turnFn) return turnFn(...args);
      return { type: 'message', finish: 'done', text: `Reply from ${id}` };
    },
    async draft(...args) {
      if (draftFn) return draftFn(...args);
      return { type: 'message', finish: 'done', text: `## Synthesized Verdict\nFinal answer from ${id}.` };
    },
  };
}

test('Audit #9: normalizeCustomPersonas never produces duplicate slugs on foo / foo-2 / foo', () => {
  const out = normalizeCustomPersonas([
    { name: 'foo', baseRole: 'explore' },
    { name: 'foo-2', baseRole: 'analyst' },
    { name: 'foo', baseRole: 'reviewer' },
    { name: 'foo', baseRole: 'builder' },
  ]);
  const slugs = out.map(p => p.slug);
  assert.equal(new Set(slugs).size, 4, `Expected 4 unique slugs, got: ${JSON.stringify(slugs)}`);
});

test('Audit #1, #2, #4, #5, #6, #7: Tight/STOP gates, live nudges, Resume continuation, >300-event durability, run-scoped forks, and revocable endorsements', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-p1-'));
  let synthCalls = 0;
  let lastSynthPrompt = '';
  const r2Prompts = [];
  let releaseR1 = null;
  let r1StartedCount = 0;

  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }) {
      const obj = String(task?.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        r2Prompts.push(obj);
        return { type: 'message', finish: 'done', text: 'Round 2 cross-examination complete.' };
      }
      r1StartedCount += 1;
      if (releaseR1) await releaseR1;
      return {
        type: 'message',
        finish: 'done',
        text: [
          'Opening position with risk.',
          '<signal kind="stop" target="analyst">Missing WAL fsync invariant</signal>',
          '<decision_fork title="Durability mode" kind="tension" detail="Speed vs safety"><option label="WAL">Use WAL</option><option label="Sync">Use full fsync</option></decision_fork>',
        ].join('\n'),
      };
    },
    async draft(messages) {
      synthCalls += 1;
      lastSynthPrompt = String(messages?.[1]?.content || '');
      return { type: 'message', finish: 'done', text: '## Verdict\nFinal synthesized verdict.' };
    },
  });

  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  try {
    const root = await app.listen(0);
    const task = await app.runtime.createTask({
      title: 'Audit Gate Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    const taskId = task.id;
    app.runtime.store.updateTask(taskId, c => { c.status = 'waiting_input'; return c; });

    // The synchronous journal burst can outlive a pooled loopback connection on Windows.
    // Use a fresh socket for each request without retrying any state changes.
    const request = (url, opts = {}) => fetch(url, { ...opts, headers: { ...opts.headers, connection: 'close' } });

    // Audit #5: Set Tight autonomy + margin note, then append 310 unrelated events — controls must survive!
    await request(`${root}/api/tasks/${taskId}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'tight' }),
    });
    await request(`${root}/api/tasks/${taskId}/conclave/margin-note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ sectionId: 'sec-1', workerId: 'explore', text: 'Preserve zero-dep invariant.' }),
    });
    for (let i = 0; i < 310; i++) {
      app.runtime.store.appendEvent(taskId, 'tool.completed', { name: 'repo.read', idx: i });
    }
    const dirAfterNoise = collectHumanDirectives(app.runtime, taskId);
    assert.equal(dirAfterNoise.autonomy, 'tight', 'Tight autonomy must survive >300 unrelated events');
    assert.ok(dirAfterNoise.block.includes('Preserve zero-dep invariant.'), 'Margin note must survive >300 unrelated events');
    const stateAfterNoise = await request(`${root}/api/tasks/${taskId}/conclave`).then(r => r.json());
    assert.equal(stateAfterNoise.chamber.autonomy, 'tight');
    assert.equal(stateAfterNoise.chamber.marginNotes.length, 1);

    // Audit #1 + #2: Hold R1 in flight, send live nudge, release -> must GATE before R2/Synthesis!
    let unblock;
    releaseR1 = new Promise(r => { unblock = r; });
    let runErr = null;
    const runPromise = runConclaveSession({
      runtime: app.runtime,
      taskId,
      mission: 'Design crash-safe local storage',
      agents: ['explore', 'analyst'],
      mode: 'debate',
      recordUserMessage: true,
    }).catch(e => { runErr = e; return null; });
    for (let i = 0; i < 200 && r1StartedCount < 2 && !runErr; i++) await new Promise(r => setTimeout(r, 10));
    if (runErr) throw runErr;
    assert.equal(r1StartedCount, 2, `Expected 2 Round 1 turns started, got ${r1StartedCount}`);
    const nudgeRes = await app.runtime.queueWorkerSteer(taskId, 'orchestrator', 'prioritize offline recovery');
    assert.equal(nudgeRes.target, 'conclave', 'Active Conclave nudge must target conclave, not ordinary chat followups');
    unblock();
    releaseR1 = null;

    const gated = await runPromise;
    assert.equal(gated.outcome, 'waiting_human', 'Tight mode + STOP + unresolved fork must pause before synthesis');
    assert.equal(synthCalls, 0, 'Synthesizer must NOT run while human gate is active');
    assert.equal(app.runtime.getTask(taskId).status, 'waiting_input');
    assert.equal((app.runtime.getTask(taskId).pendingMessages || []).length, 0, 'Nudge must not leak into pendingMessages');

    // Audit #7: Idempotent set/unset endorsement
    const secId = (await request(`${root}/api/tasks/${taskId}/conclave`).then(r => r.json())).chamber.livingArtifact[0]?.id;
    assert.ok(secId);
    let endState = await request(`${root}/api/tasks/${taskId}/conclave/endorse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ sectionId: secId, workerId: 'explore', endorsed: true }),
    }).then(r => r.json());
    assert.equal(endState.conclave.chamber.livingArtifact.find(s => s.id === secId)?.locked, true);
    assert.ok(collectHumanDirectives(app.runtime, taskId).block.includes('Endorsed as ground truth'));

    endState = await request(`${root}/api/tasks/${taskId}/conclave/endorse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ sectionId: secId, workerId: 'explore', endorsed: false }),
    }).then(r => r.json());
    assert.equal(endState.conclave.chamber.livingArtifact.find(s => s.id === secId)?.locked, false);
    assert.equal(collectHumanDirectives(app.runtime, taskId).block.includes('Endorsed as ground truth'), false);

    // Resolve fork 1 and resume via HTTP POST /api/tasks/:id/resume (Audit #4)
    const fork1 = endState.conclave.chamber.decisions.find(d => d.title === 'Durability mode');
    assert.ok(fork1 && fork1.id.includes(gated.conclaveRunId), 'Fork ID must include conclaveRunId');
    await request(`${root}/api/tasks/${taskId}/conclave/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ decisionId: fork1.id, choice: 'Old choice A' }),
    });

    const resumeHttp = await request(`${root}/api/tasks/${taskId}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({}),
    });
    assert.equal(resumeHttp.status, 200);
    // Wait for resumed Conclave to finish Round 2 + Synthesis
    for (let i = 0; i < 60; i++) {
      const t = app.runtime.getTask(taskId);
      if (t.status === 'completed') break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(app.runtime.getTask(taskId).status, 'completed');
    assert.equal(synthCalls, 1, 'Resumed Conclave must complete through synthesis');
    assert.ok(r2Prompts.length >= 2, 'Resumed Conclave must execute Round 2 cross-examination');
    assert.ok(r2Prompts.every(p => p.includes('prioritize offline recovery')), 'Live nudge must reach Round 2 prompts');
    assert.ok(r2Prompts.every(p => p.includes('Missing WAL fsync invariant')), 'STOP signal evidence must carry into Round 2');
    assert.ok(lastSynthPrompt.includes('prioritize offline recovery'), 'Live nudge must be retained through final Synthesis (Audit P2)');
    assert.ok(lastSynthPrompt.includes('Autonomy Mode: TIGHT') && lastSynthPrompt.includes('Missing WAL fsync invariant'), 'Tight autonomy and STOP evidence must reach synthesis');

    for (const prompt of [...r2Prompts, lastSynthPrompt]) {
      const [evidence, owner] = prompt.split('HUMAN EDITOR DIRECTIVES');
      assert.match(evidence, /Missing WAL fsync invariant/);
      assert.match(owner, /prioritize offline recovery/);
      assert.doesNotMatch(owner, /Missing WAL fsync invariant/);
    }

    // Audit #6: Run a SECOND Conclave in the same chat — its fork must NOT be pre-resolved as "Old choice A"
    await request(`${root}/api/tasks/${taskId}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'sovereign' }),
    });
    const run2 = await runConclaveSession({
      runtime: app.runtime,
      taskId,
      mission: 'Second unrelated council',
      agents: ['explore'],
      mode: 'parallel',
      recordUserMessage: true,
    });
    assert.notEqual(run2.conclaveRunId, gated.conclaveRunId);
    const state2 = await request(`${root}/api/tasks/${taskId}/conclave`).then(r => r.json());
    const fork2 = state2.chamber.decisions.find(d => d.title === 'Durability mode');
    assert.ok(fork2, 'Second council must have its own fork');
    assert.notEqual(fork2.id, fork1.id, 'Second council fork ID must be distinct');
    assert.equal(fork2.resolved, false, 'Second council fork must NOT inherit resolution from first council');
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Audit #3 & #8: Fair 4-peer Round 2 context budget & explicit per-card model choice on existing chat', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-p3-'));
  const r2Seen = [];
  let provBCalls = 0;

  const provA = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }) {
      const obj = String(task?.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        r2Seen.push(obj);
        return { type: 'message', finish: 'done', text: 'Rebuttal done.' };
      }
      const m = obj.match(/Council Member #(\d)/);
      const num = m ? m[1] : 'X';
      return { type: 'message', finish: 'done', text: `PEER_${num}_MARKER ` + 'detail '.repeat(600) };
    },
  });
  const provB = makeStubProvider('openai:gpt-6.2-astra', 'GPT-6.2 Astra', {
    async turn({ task }) {
      provBCalls += 1;
      const obj = String(task?.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        r2Seen.push(obj);
        return { type: 'message', finish: 'done', text: 'Rebuttal from B.' };
      }
      return { type: 'message', finish: 'done', text: 'PEER_B_MARKER ' + 'detail '.repeat(600) };
    },
  });

  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers: new Map([[provA.id, provA], [provB.id, provB]]),
    cliDiscovery: { probes: [] },
  });
  try {
    const root = await app.listen(0);
    // Existing chat initially has ONLY provA in its route
    const task = await app.runtime.createTask({
      title: 'Existing Chat Route Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [provA.id],
    });
    const taskId = task.id;
    app.runtime.store.updateTask(taskId, c => { c.status = 'waiting_input'; return c; });

    // Set sovereign so 4-member debate runs straight through R1 -> R2 -> Synthesis
    await fetch(`${root}/api/tasks/${taskId}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'sovereign' }),
    });

    // Launch via POST /api/conclave/run on EXISTING taskId with 4 personas, one explicitly choosing provB
    const launchRes = await fetch(`${root}/api/conclave/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({
        taskId,
        mission: 'Debate 4-way architecture with detailed positions',
        mode: 'debate',
        personas: [
          { name: 'Peer One', baseRole: 'explore', providerId: provA.id },
          { name: 'Peer Two', baseRole: 'analyst', providerId: provA.id },
          { name: 'Peer Three', baseRole: 'reviewer', providerId: provA.id },
          { name: 'Peer Four', baseRole: 'strategist', providerId: provB.id },
        ],
      }),
    });
    assert.equal(launchRes.status, 202);
    for (let i = 0; i < 80; i++) {
      if (app.runtime.getTask(taskId).status === 'completed') break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(app.runtime.getTask(taskId).status, 'completed');
    assert.ok(provBCalls >= 1, 'Explicit per-card providerB choice on existing chat must be honored');
    assert.equal(r2Seen.length, 4, 'All 4 peers must execute Round 2');
    for (const prompt of r2Seen) {
      assert.ok(prompt.includes('PEER_1_MARKER'), 'Round 2 prompt must include Peer 1');
      assert.ok(prompt.includes('PEER_2_MARKER'), 'Round 2 prompt must include Peer 2');
      assert.ok(prompt.includes('PEER_3_MARKER'), 'Round 2 prompt must include Peer 3');
      assert.ok(prompt.includes('PEER_B_MARKER'), 'Round 2 prompt must include Peer 4');
    }
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Push-Audit E2: 10 long (~1070-char) margin notes still preserve mission, final note, and all 4 peers in Round 2', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-e2-'));
  const r2Prompts = [];
  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }) {
      const obj = String(task?.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        r2Prompts.push(obj);
        return { type: 'message', finish: 'done', text: 'Rebuttal done.' };
      }
      const m = obj.match(/Council Member #(\d)/);
      const num = m ? m[1] : 'X';
      return { type: 'message', finish: 'done', text: `E2_PEER_${num}_MARKER ` + 'analysis '.repeat(300) };
    },
  });
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  try {
    const root = await app.listen(0);
    const task = await app.runtime.createTask({
      title: 'Long Directives Budget Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    const taskId = task.id;
    app.runtime.store.updateTask(taskId, c => { c.status = 'waiting_input'; return c; });
    await fetch(`${root}/api/tasks/${taskId}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'sovereign' }),
    });
    for (let i = 1; i <= 10; i++) {
      const tag = i === 10 ? 'FINAL_NOTE_MARKER ' : `NOTE_${i} `;
      await fetch(`${root}/api/tasks/${taskId}/conclave/margin-note`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ sectionId: `sec-${i}`, workerId: 'explore', text: tag + 'constraint '.repeat(96) }),
      });
    }
    await runConclaveSession({
      runtime: app.runtime,
      taskId,
      mission: 'MISSION_ANCHOR_E2 compare 4 distributed storage engines',
      agents: ['explore', 'analyst', 'reviewer', 'strategist'],
      mode: 'debate',
      recordUserMessage: true,
    });
    assert.equal(r2Prompts.length, 4);
    for (const p of r2Prompts) {
      assert.ok(p.includes('MISSION_ANCHOR_E2'), 'Mission anchor must survive long directives');
      assert.ok(p.includes('FINAL_NOTE_MARKER'), 'Final margin note must survive compaction');
      assert.ok(p.includes('E2_PEER_1_MARKER'), 'Peer 1 must survive');
      assert.ok(p.includes('E2_PEER_2_MARKER'), 'Peer 2 must survive');
      assert.ok(p.includes('E2_PEER_3_MARKER'), 'Peer 3 must survive');
      assert.ok(p.includes('E2_PEER_4_MARKER'), 'Peer 4 must survive');
    }
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Push-Audit E1, E3, E4, E5: Crash/Budget Resume, partial-round dedup, and all-failed phantom council cleanup', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-e1345-'));
  let exploreCalls = 0;
  let reviewerCalls = 0;
  let synthCalls = 0;
  let blockReviewer = true;
  let failAll = false;

  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }, opts) {
      if (failAll) return { type: 'error', finish: 'error', error: { message: 'provider down' } };
      const obj = String(task?.objective || '');
      if (obj.includes('Specialist #1') || obj.includes('(explore)')) {
        exploreCalls += 1;
        return { type: 'message', finish: 'done', text: 'Explore completed once.' };
      }
      reviewerCalls += 1;
      if (blockReviewer) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { code: 'cancelled' }));
          if (opts?.signal?.aborted) return onAbort();
          opts?.signal?.addEventListener?.('abort', onAbort, { once: true });
        });
      }
      return { type: 'message', finish: 'done', text: 'Reviewer completed on resume.' };
    },
    async draft() {
      if (failAll) return { type: 'error', finish: 'error', error: { message: 'synth down' } };
      synthCalls += 1;
      return { type: 'message', finish: 'done', text: '## Final Verdict\nSynthesized cleanly.' };
    },
  });

  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  try {
    const root = await app.listen(0);
    // E3: Partial-round Stop -> Resume must NOT re-run Explore or duplicate blackboard entries
    const tE3 = await app.runtime.createTask({
      title: 'Partial Round Resume',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    app.runtime.store.updateTask(tE3.id, c => { c.status = 'waiting_input'; return c; });
    const ac = new AbortController();
    const pE3 = runConclaveSession({
      runtime: app.runtime,
      taskId: tE3.id,
      mission: 'Parallel partial resume test',
      agents: ['explore', 'reviewer'],
      mode: 'parallel',
      recordUserMessage: true,
      signal: ac.signal,
    }).catch(() => null);
    try {
      await waitFor(() => reviewerCalls > 0 && app.runtime.getTask(tE3.id).conclaveState?.blackboard?.some(entry => entry.ok),
        'Explore checkpoint while Reviewer is still working');
    } finally {
      ac.abort();
      await pE3;
    }
    assert.equal(exploreCalls, 1);

    // E1: Simulate server crash leaving durable conclaveState.status === 'running' while task is 'paused'
    app.runtime.store.updateTask(tE3.id, c => {
      c.status = 'paused';
      c.conclaveState = { ...c.conclaveState, status: 'running' };
      return c;
    });
    blockReviewer = false;
    const resE3 = await fetch(`${root}/api/tasks/${tE3.id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({}),
    });
    assert.equal(resE3.status, 200);
    for (let i = 0; i < 80; i++) {
      if (app.runtime.getTask(tE3.id).status === 'completed') break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(app.runtime.getTask(tE3.id).status, 'completed');
    assert.equal(exploreCalls, 1, 'Completed Explore must NOT run a second time on partial-round Resume (E3)');
    assert.equal(synthCalls, 1, 'Crash-recovered Conclave must resume through synthesis (E1)');
    const bbE3 = app.runtime.getTask(tE3.id).conclaveState.blackboard;
    assert.equal(bbE3.length, 2, `Expected exactly 2 unique blackboard entries, got ${bbE3.length}`);

    // E4: Budget exhaustion -> paused_budget -> Resume with increaseBudget continues Conclave synthesis
    const tE4 = await app.runtime.createTask({
      title: 'Budget Resume',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
      policy: { maxCalls: 2 },
    });
    app.runtime.store.updateTask(tE4.id, c => { c.status = 'waiting_input'; return c; });
    await runConclaveSession({
      runtime: app.runtime,
      taskId: tE4.id,
      mission: 'Budget exhaust test',
      agents: ['explore', 'reviewer'],
      mode: 'parallel',
      recordUserMessage: true,
    }).catch(() => null);
    assert.equal(app.runtime.getTask(tE4.id).status, 'paused_budget');
    assert.equal(app.runtime.getTask(tE4.id).conclaveState.status, 'paused_budget');

    const prevSynth = synthCalls;
    const resE4 = await fetch(`${root}/api/tasks/${tE4.id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ increaseBudget: true }),
    });
    assert.equal(resE4.status, 200);
    for (let i = 0; i < 80; i++) {
      if (app.runtime.getTask(tE4.id).status === 'completed') break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(app.runtime.getTask(tE4.id).status, 'completed');
    assert.equal(synthCalls, prevSynth + 1, 'Budget-resumed Conclave must complete through synthesis (E4)');

    // E5: All providers fail -> task.status === 'failed' AND conclaveState.status === 'failed' (no phantom running council)
    failAll = true;
    const tE5 = await app.runtime.createTask({
      title: 'All Failed Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    app.runtime.store.updateTask(tE5.id, c => { c.status = 'waiting_input'; return c; });
    await runConclaveSession({
      runtime: app.runtime,
      taskId: tE5.id,
      mission: 'Total failure test',
      agents: ['explore'],
      mode: 'parallel',
      recordUserMessage: true,
    });
    assert.equal(app.runtime.getTask(tE5.id).status, 'failed');
    assert.equal(app.runtime.getTask(tE5.id).conclaveState.status, 'failed', 'conclaveState must not stay running after total failure (E5)');
    const steerDead = await app.runtime.queueWorkerSteer(tE5.id, 'orchestrator', 'hello?');
    assert.equal(steerDead.target, 'note', 'Failed Conclave must not accept steers as an active conclave');
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Debug Pass: Round 1 directive compaction, unavailable persona.providerId 400 rejection, cancelled-task & __proto__ guards', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-debug-pass-'));
  const r1Seen = [];
  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }) {
      r1Seen.push(String(task?.objective || ''));
      return { type: 'message', finish: 'done', text: 'Round 1 reply.' };
    },
  });
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  try {
    const root = await app.listen(0);
    const task = await app.runtime.createTask({
      title: 'Debug Pass Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    app.runtime.store.updateTask(task.id, c => { c.status = 'waiting_input'; return c; });

    // 1. Reject unavailable/unknown persona.providerId with HTTP 400 (no silent fallback)
    const badProvRes = await fetch(`${root}/api/conclave/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({
        taskId: task.id,
        mission: 'Test unavailable model',
        mode: 'parallel',
        personas: [{ name: 'Ghost Spec', baseRole: 'explore', providerId: 'nonexistent:model-99' }],
      }),
    });
    assert.equal(badProvRes.status, 400, 'Unavailable persona providerId must return HTTP 400 instead of silent fallback');

    // 2. Reject __proto__ endorsement key
    const protoRes = await fetch(`${root}/api/tasks/${task.id}/conclave/endorse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ sectionId: '__proto__', endorsed: true }),
    });
    assert.equal(protoRes.status, 400);

    // 3. Round 1 with 8 x 1000-char pre-run margin notes must still preserve Mission anchor inside 8000 chars
    for (let i = 1; i <= 8; i++) {
      await fetch(`${root}/api/tasks/${task.id}/conclave/margin-note`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ sectionId: `s-${i}`, workerId: 'explore', text: `R1_NOTE_${i} ` + 'detail '.repeat(140) }),
      });
    }
    await fetch(`${root}/api/tasks/${task.id}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'sovereign' }),
    });
    await runConclaveSession({
      runtime: app.runtime,
      taskId: task.id,
      mission: 'R1_MISSION_ANCHOR must survive long pre-run margin notes',
      agents: ['explore'],
      mode: 'parallel',
      recordUserMessage: true,
    });
    assert.ok(r1Seen.length >= 1 && r1Seen[0].includes('R1_MISSION_ANCHOR'), 'Round 1 prompt must preserve Mission anchor even with 8KB+ pre-run directives');

    // 4. Cancelled task rejects autonomy/endorse mutations
    app.runtime.store.updateTask(task.id, c => { c.status = 'cancelled'; return c; });
    const cancelledRes = await fetch(`${root}/api/tasks/${task.id}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'tight' }),
    });
    assert.equal(cancelledRes.status, 400);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Handoff B1: Queued chat follow-up stays queued across a resumed Round 2 human gate', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-b1-'));
  let ordinaryCalls = 0;
  let r2Started;
  const r2StartedPromise = new Promise(resolve => { r2Started = resolve; });
  let releaseR2;
  const r2ReleasePromise = new Promise(resolve => { releaseR2 = resolve; });

  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }) {
      const obj = String(task?.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        r2Started();
        await r2ReleasePromise;
        return {
          type: 'message',
          finish: 'done',
          text: 'Round 2 surfaced a new fork.\n<decision_fork title="Round 2 Rollout" kind="tension" detail="Pick rollout strategy"><option label="Canary">Canary</option><option label="Blue-Green">Blue-Green</option></decision_fork>',
        };
      }
      if (obj.includes('Council Member #')) {
        return {
          type: 'message',
          finish: 'done',
          text: 'Round 1 position.\n<decision_fork title="Round 1 Transport" kind="tension" detail="Pick transport"><option label="SSE">SSE</option><option label="WebSocket">WebSocket</option></decision_fork>',
        };
      }
      ordinaryCalls += 1;
      return { type: 'message', finish: 'done', text: 'Ordinary follow-up reply.' };
    },
    async draft() {
      return { type: 'message', finish: 'done', text: '## Synthesized Verdict\nFinal.' };
    },
  });

  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  try {
    const root = await app.listen(0);
    const task = await app.runtime.createTask({
      title: 'B1 Resumed Gate Queue Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    app.runtime.store.updateTask(task.id, c => { c.status = 'waiting_input'; return c; });
    await fetch(`${root}/api/tasks/${task.id}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'tight' }),
    });
    const started = app.runtime.startConclaveRun(task.id, {
      mission: 'Compare rollout strategies',
      agents: ['explore', 'reviewer'],
      mode: 'debate',
    });
    await started.promise;
    assert.equal(app.runtime.getTask(task.id).conclaveState?.status, 'waiting_human');

    // Resolve Round 1 decision, then resume into Round 2
    const state1 = app.runtime.getConclaveState(task.id);
    const r1Dec = state1.chamber.decisions.find(d => !d.resolved);
    assert.ok(r1Dec);
    app.runtime.resolveConclaveDecision(task.id, { decisionId: r1Dec.id, choice: 'SSE' });

    const resumed = app.runtime.resumeConclaveRun(task.id);
    await r2StartedPromise;
    // Queue a normal follow-up while Round 2 is running
    app.runtime.store.updateTask(task.id, current => {
      current.pendingMessages = [...(current.pendingMessages || []), { id: 'msg-b1', text: 'Normal follow-up after council' }];
      return current;
    });
    releaseR2();
    await resumed.promise;
    await new Promise(r => setTimeout(r, 120));

    const after = app.runtime.getTask(task.id);
    assert.equal(after.conclaveState?.status, 'waiting_human', 'Council must return to waiting_human for Round 2 fork');
    assert.equal(ordinaryCalls, 0, 'Ordinary chat must NOT run while Conclave is paused at human gate');
    assert.equal((after.pendingMessages || []).length, 1, 'Queued follow-up must remain retained across human gate');
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Handoff B2/B3: Trailing mandatory clauses in 10 long margin notes & 3,642-char mission survive Round 1 and Round 2', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-b23-'));
  const r1Prompts = [];
  const r2Prompts = [];

  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', {
    async turn({ task }) {
      const obj = String(task?.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        r2Prompts.push(obj);
        return { type: 'message', finish: 'done', text: 'Round 2 complete.' };
      }
      r1Prompts.push(obj);
      const m = obj.match(/Council Member #(\d)/);
      const idx = m ? m[1] : 'X';
      return { type: 'message', finish: 'done', text: `B23_PEER_${idx}_MARKER concise analysis.` };
    },
    async draft() {
      return { type: 'message', finish: 'done', text: '## Final\nDone.' };
    },
  });

  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  try {
    const root = await app.listen(0);
    const task = await app.runtime.createTask({
      title: 'B2/B3 Binding Clauses Test',
      objective: 'Seed',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [prov.id],
    });
    app.runtime.store.updateTask(task.id, c => { c.status = 'waiting_input'; return c; });
    await fetch(`${root}/api/tasks/${task.id}/conclave/autonomy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ level: 'sovereign' }),
    });
    for (let i = 1; i <= 10; i++) {
      const bg = `background context ${i} `.repeat(35);
      await fetch(`${root}/api/tasks/${task.id}/conclave/margin-note`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ sectionId: `sec-${i}`, workerId: 'explore', text: `Note ${i}: ${bg} MANDATORY_CLAUSE_${i}` }),
      });
    }
    const longMission = ('Detailed architectural background for the mission. '.repeat(72) + 'FINAL_ACCEPTANCE_REQUIREMENT_XYZ').slice(0, 3642);
    const missionWithTail = longMission.endsWith('FINAL_ACCEPTANCE_REQUIREMENT_XYZ')
      ? longMission
      : `${longMission.slice(0, 3642 - 33)} FINAL_ACCEPTANCE_REQUIREMENT_XYZ`;

    await runConclaveSession({
      runtime: app.runtime,
      taskId: task.id,
      mission: missionWithTail,
      agents: ['explore', 'analyst', 'reviewer', 'strategist'],
      mode: 'debate',
      recordUserMessage: true,
    });

    assert.equal(r1Prompts.length, 4);
    assert.equal(r2Prompts.length, 4);
    for (const p of r1Prompts) {
      assert.ok(p.includes('FINAL_ACCEPTANCE_REQUIREMENT_XYZ'), 'Round 1 must retain final acceptance requirement of 3,642-char mission');
      for (let i = 1; i <= 10; i++) {
        assert.ok(p.includes(`MANDATORY_CLAUSE_${i}`), `Round 1 must retain trailing MANDATORY_CLAUSE_${i}`);
      }
    }
    for (const p of r2Prompts) {
      assert.ok(p.includes('FINAL_ACCEPTANCE_REQUIREMENT_XYZ'), 'Round 2 must retain final acceptance requirement');
      for (let i = 1; i <= 10; i++) {
        assert.ok(p.includes(`MANDATORY_CLAUSE_${i}`), `Round 2 must retain trailing MANDATORY_CLAUSE_${i}`);
      }
      for (let j = 1; j <= 4; j++) {
        assert.ok(p.includes(`B23_PEER_${j}_MARKER`), `Round 2 must retain peer ${j}`);
      }
    }
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Handoff UI6/UI7/UI8: Scoped Chamber drafts never leak across chats or reappear after submit, and widened Conclave clamps on narrow viewport', async () => {
  const { BrowserPool } = await import('../src/browser-env.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-audit-ui678-'));
  const prov = makeStubProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5');
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[prov.id, prov]]), cliDiscovery: { probes: [] } });
  const pool = new BrowserPool();
  try {
    // Test a returning user's workspace. A first-run modal can open after the
    // runtime connects, while the browser is still loading deferred scripts.
    createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
    const root = await app.listen(0);
    const wait = (expr, label) => waitForBrowserState(pool, 'ui', expr, label, 20000);
    const openDock = async (width, height) => {
      await pool.open('ui', { url: root + '/', viewport: { width, height }, waitMs: 0 }, { privacy: { localOnly: false } });
      await wait(`Boolean(document.readyState === 'complete' && window.G0DApp && window.G0DConclave &&
        !refreshing && document.querySelector('#connection.online') && !document.querySelector('dialog[open]') &&
        document.querySelector('#conclave-sidebar-btn:enabled'))`, 'Conclave bootstrap');
      await pool.evaluate('ui', { expression: "document.getElementById('conclave-sidebar-btn').click(); true" });
      await wait("G0DConclave.isOpen() && document.getElementById('conclave-dock').checkVisibility()", 'visible Conclave dock');
    };
    await openDock(1440, 880);
    await pool.evaluate('ui', { expression: "document.getElementById('conclave-demo-btn').click(); document.getElementById('conclave-tab-chamber').click(); true" });
    await wait("Boolean(document.querySelector('[data-chamber-note-open]'))", 'Chamber margin notes');

    // UI7: Submit a margin note, reopen that section's note form, verify submitted text does NOT return as draft
    await pool.evaluate('ui', { expression: `document.querySelector('[data-chamber-note-open]')?.click(); true;` });
    await wait("Boolean(document.querySelector('[data-chamber-note-input]'))", 'margin note input');
    await pool.evaluate('ui', { expression: `(() => { const inp = document.querySelector('[data-chamber-note-input]'); inp.value = 'Sent note should not return'; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); return true; })()` });
    await wait("!document.querySelector('[data-chamber-note-input]')", 'submitted margin note');
    await pool.evaluate('ui', { expression: `document.querySelector('[data-chamber-note-open]')?.click(); true;` });
    await wait("Boolean(document.querySelector('[data-chamber-note-input]'))", 'margin note input');
    const reopenedNoteVal = (await pool.evaluate('ui', { expression: `document.querySelector('[data-chamber-note-input]')?.value ?? '__missing__'` })).result;
    assert.equal(reopenedNoteVal, '', 'Submitted margin note must NOT reappear when reopening the note form');

    // UI6: Type an unsent nudge in demo/chat A, switch task via syncTask to chat B, verify nudge does NOT leak into B
    await pool.evaluate('ui', { expression: `(() => { const inp = document.getElementById('chamber-nudge-input'); inp.value = 'Chat A private nudge'; inp.dispatchEvent(new Event('input', { bubbles: true })); window.G0DConclave?.syncTask?.({ id: 'task-b-clean' }); return true; })()` });
    await new Promise(r => setTimeout(r, 200));
    const chatBNudgeVal = (await pool.evaluate('ui', { expression: `document.getElementById('chamber-nudge-input')?.value ?? ''` })).result;
    assert.equal(chatBNudgeVal, '', 'Unsent nudge from chat A must NOT leak into chat B');

    // UI8: Save a wide Conclave width (976px) at 1440px, then open at 1024px -> dock right edge must stay <= 1024px
    await pool.evaluate('ui', { expression: `localStorage.setItem('g0dc0d3.conclaveWidth', '976'); true;` });
    // Reopen in the same profile so the saved width is present at startup.
    await openDock(1024, 720);
    const dockRight = Number((await pool.evaluate('ui', { expression: "Math.round(document.getElementById('conclave-dock').getBoundingClientRect().right)" })).result);
    assert.ok(dockRight > 0, 'Conclave dock must be visible at 1024px');
    assert.ok(dockRight <= 1024, `Conclave dock must stay inside 1024px viewport (got right=${dockRight})`);
  } finally {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
