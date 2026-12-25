import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { normalizeConclaveRunInput } from '../src/conclave-engine.mjs';

test('guided topology cannot be rewritten by client modes, personas or coordinates', () => {
  const result = normalizeConclaveRunInput({ mission: 'Review a design', workflowId: 'draft-review',
    mode: 'parallel', autoCast: true, agents: ['explore'], personas: [{ name: 'Override', baseRole: 'explore' }],
    positions: { drafter: 8 }, workflowAssignments: { reviewer: 'local:review' } });
  assert.equal(result.mode, 'critique');
  assert.equal(result.autoCast, false);
  assert.deepEqual(result.agents, ['drafter', 'reviewer', 'test-planner']);
  assert.equal(result.personas[1].providerId, 'local:review');
  assert.throws(() => normalizeConclaveRunInput({ mission: 'x', workflowId: 'unknown' }), /Unknown/);
  assert.throws(() => normalizeConclaveRunInput({ mission: 'x', workflowId: 'draft-review', workflowAssignments: { hacker: 'x' } }), /Invalid/);
});

test('guided workflow API, staged execution, pinned routing and durable resume', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-workflow-'));
  const emptyRouteDir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-workflow-empty-route-'));
  const calls = [];
  let failDraft = false;
  let failReview = false;
  let reviewerText;
  // A failed request must not change the next case's model response.
  t.afterEach(() => { reviewerText = undefined; failDraft = false; failReview = false; });
  const makeProvider = (role) => ({
    id: `local:${role}`, label: role, kind: 'http', model: role, tier: 'frontier', available: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    capabilities: { tools: true, nativeTools: true, portableContext: true, nativeToolReplay: false, toolNames: [], instructionRole: 'system' },
    async turn(ctx) {
      const prompt = ctx.task.objective;
      calls.push({ role, prompt, kind: 'turn' });
      if (prompt.includes('You are the team lead.')) {
        assert.doesNotMatch(prompt, /Specialist 2/);
        return { type: 'message', text: 'Specialist 1: inspect the queue timeout.', finish: 'done' };
      }
      if (prompt.includes('You are Specialist 1.')) {
        if (failReview) throw new Error('Specialist offline');
        if (prompt.includes('Explain the timeout')) {
          assert.match(prompt, /QUEUE_REPORT/);
          assert.ok(prompt.lastIndexOf('Explain the timeout') > prompt.lastIndexOf('QUEUE_REPORT'));
          return { type: 'message', text: 'QUEUE_REPORT: UPDATED timeout rationale.', finish: 'done' };
        }
        assert.match(prompt, /inspect the queue timeout/);
        return { type: 'message', text: 'QUEUE_REPORT: recommend a 30s timeout.', finish: 'done' };
      }
      if (prompt.includes('LEAD DRAFTER')) {
        assert.equal(role, 'drafter');
        if (failDraft) throw new Error('Draft model offline');
        return { type: 'message', text: 'DRAFT_ARTIFACT: A concrete implementation proposal.', finish: 'done' };
      }
      assert.match(prompt, /DRAFT_ARTIFACT/);
      assert.ok(['reviewer', 'test-planner'].includes(role));
      if (role === 'reviewer' && reviewerText) return { type: 'message', text: reviewerText, finish: 'done' };
      if (role === 'reviewer' && failReview) throw new Error('Review model offline');
      if (role === 'test-planner') assert.match(prompt, /NOT RUN/);
      return { type: 'message', text: `${role}_FINDINGS: checks NOT RUN; proposed fixes.`, finish: 'done' };
    },
    async draft(messages) {
      const prompt = messages.map(m => m.content).join('\n');
      calls.push({ role, prompt, kind: 'synthesis' });
      if (prompt.includes('Return as the team lead')) {
        assert.match(prompt, /QUEUE_REPORT/);
        return { type: 'message', text: 'Proposed timeout 30s. Checks NOT RUN.', finish: 'done' };
      }
      assert.equal(role, 'finalizer');
      assert.match(prompt, /DRAFT_ARTIFACT/);
      assert.match(prompt, /test-planner_FINDINGS/);
      assert.match(prompt, /NOT RUN/);
      return { type: 'message', text: 'Final brief. Outstanding checks: NOT RUN.', finish: 'done' };
    },
    close() {},
  });
  const roles = ['drafter', 'reviewer', 'test-planner', 'finalizer'];
  const providers = new Map(roles.map(role => { const p = makeProvider(role); return [p.id, p]; }));
  const app = await createApp({ dataDir: dir, auth: false, providers, cliDiscovery: { probes: [] }, startScheduler: false });
  const root = await app.listen(0);
  const request = async (url, body) => {
    // Workflows can outlive the server's idle socket. Never replay a POST.
    const headers = { connection: 'close' };
    const res = await fetch(root + url, body ? {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify(body),
    } : { headers });
    return { status: res.status, json: await res.json() };
  };
  const payload = { mission: 'Design a small rate limiter', workflowId: 'draft-review',
    providerIds: [...providers.keys()], workflowAssignments: Object.fromEntries(roles.map(r => [r, `local:${r}`])) };
  const run = async (extra = {}) => {
    const res = await request('/api/conclave/run', { ...payload, ...extra });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    const id = res.json.task.id;
    await app.runtime.runs.get(id)?.promise;
    return app.runtime.getTask(id);
  };
  try {
    await t.test('catalog exposes actual eligible models and rejects invalid requests before task creation', async () => {
      const meta = await request('/api/conclave/workflows');
      assert.deepEqual(meta.json.workflows.map(w => w.id), ['pair-review', 'independent-audit', 'draft-review', 'lead-team']);
      assert.equal(meta.json.workflows.find(w => w.id === 'draft-review').slots.length, 4);
      assert.equal(meta.json.providers.length, 4);
      const before = app.runtime.store.listTaskSummaries().length;
      assert.equal((await request('/api/conclave/run', { ...payload, workflowId: 'unknown' })).status, 400);
      assert.equal((await request('/api/conclave/run', { ...payload, workflowAssignments: { finalizer: 'missing' } })).status, 400);
      assert.equal(app.runtime.store.listTaskSummaries().length, before);
    });
    await t.test('a pinned specialist does not replace the automatic lead on a new chat', async () => {
      calls.length = 0;
      const task = await run({ workflowId: 'lead-team', specialistCount: 1,
        providerIds: ['local:drafter'], workflowAssignments: { 'specialist-1': 'local:reviewer' } });
      assert.equal(task.conclaveState.phase, 'Completed', JSON.stringify(task.blocker));
      assert.deepEqual(calls.map(c => c.role), ['drafter', 'reviewer', 'drafter']);
      const events = app.runtime.getEvents(task.id);
      const specialist = events.find(e => e.type === 'subagent.started' && e.data.role === 'specialist-1');
      assert.equal(specialist.data.providerId, 'local:reviewer');
      const lead = events.find(e => e.type === 'subagent.started' && e.data.role === 'lead');
      const routes = events.filter(e => e.type === 'subagent.progress' && e.data.workerId === lead.data.workerId);
      assert.deepEqual(routes.map(e => e.data.providerId), ['local:drafter']);
      assert.equal(task.conclaveState.synthesisProviderId, 'local:drafter');
      assert.equal(task.conclaveState.specialists.length, 2);
      assert.match(calls.at(-1).prompt, /Direct file reads: 0/);
      assert.match(calls.at(-1).prompt, /1 of 1 assigned specialist reports\. All assigned specialists reported\./);
    });
    await t.test('one follow-up, no automatic synthesis, stale click rejected and original evidence retained on error', async () => {
      const task = await run({ workflowId: 'lead-team', specialistCount: 1, workflowAssignments: { lead: 'local:drafter', 'specialist-1': 'local:reviewer' } });
      const url = `/api/tasks/${task.id}/conclave/correct`;
      const get = () => app.runtime.getConclaveState(task.id).conclaveSession;
      const current = () => ({ runId: get().runId, revision: get().revision, workerId: get().blackboard[1].workerId });
      const first = { ...current(), action: 'followup', message: 'Explain the timeout' };
      calls.length = 0;
      assert.ok(get().canCorrect);
      assert.notEqual((await request(url, { ...first, runId: 'stale' })).status, 202);
      assert.notEqual((await request(url, { ...first, workerId: get().blackboard[0].workerId })).status, 202);
      assert.notEqual((await request(url, { ...first, action: 'retry', message: '' })).status, 202);
      assert.notEqual((await request(url, { ...first, action: 'synthesize' })).status, 202);
      const correct = async body => {
        const res = await request(url, body);
        assert.equal(res.status, 202, JSON.stringify(res.json));
        await app.runtime.runs.get(task.id)?.promise;
      };
      await correct(first);
      assert.notEqual((await request(url, first)).status, 202);
      assert.deepEqual(calls.map(c => c.role), ['reviewer']);
      assert.equal(get().needsSynthesis, true);
      assert.match(get().blackboard[1].excerpt, /UPDATED/);
      const kept = current().workerId;
      assert.notEqual(kept, first.workerId);
      failReview = true;
      await correct({ ...first, ...current() });
      failReview = false;
      assert.equal(current().workerId, kept);
      assert.match(get().phase, /previous report kept/);
      assert.equal(get().needsSynthesis, true);
      await correct({ ...current(), action: 'synthesize' });
      assert.deepEqual(calls.map(c => c.role), ['reviewer', 'reviewer', 'drafter']);
      assert.match(calls.at(-1).prompt, /UPDATED/);
      assert.equal(get().needsSynthesis, false);
      assert.notEqual((await request(url, { ...current(), action: 'synthesize' })).status, 202);
      app.runtime.store.updateTask(task.id, t => { t.calls = t.policy.maxCalls; return t; });
      assert.notEqual((await request(url, { ...first, ...current() })).status, 202);
      assert.equal(calls.length, 3);
    });
    await t.test('one draft precedes both independent checks; finalizer receives their evidence', async () => {
      calls.length = 0;
      const task = await run({ mode: 'parallel', autoCast: true });
      assert.equal(task.status, 'completed');
      assert.equal(task.conclaveState.workflowId, 'draft-review');
      assert.deepEqual(calls.map(c => c.role), roles);
      assert.equal(task.conclaveState.blackboard.length, 3);
      assert.deepEqual(task.conclaveState.blackboard.map(e => e.round), [1, 2, 2]);
      assert.match(calls.at(-1).prompt, /reviewer_FINDINGS/);
      for (const call of calls.slice(1)) {
        const evidence = call.kind === 'synthesis' ? 'test-planner_FINDINGS' : 'DRAFT_ARTIFACT';
        assert.ok(call.prompt.lastIndexOf(payload.mission) > call.prompt.lastIndexOf(evidence));
      }
    });
    await t.test('human gate resumes at review without repeating draft or changing models', async () => {
      const seed = await app.runtime.createTask({ title: 'Resume workflow', objective: 'Seed', workspace: dir, workspaceKind: 'conversation', providers: [...providers.keys()] });
      app.runtime.store.updateTask(seed.id, current => { current.status = 'waiting_input'; current.conclaveState = { autonomy: 'tight' }; return current; });
      calls.length = 0;
      const paused = await run({ taskId: seed.id });
      assert.equal(paused.conclaveState.status, 'waiting_human');
      assert.deepEqual(calls.map(c => c.role), ['drafter']);
      await app.runtime.resumeConclaveRun(seed.id).promise;
      assert.equal(app.runtime.getTask(seed.id).status, 'completed');
      assert.deepEqual(calls.map(c => c.role), roles);
    });
    await t.test('failed explicit draft never falls back or starts dependent reviewers', async () => {
      calls.length = 0;
      failDraft = true;
      const task = await run();
      failDraft = false;
      assert.equal(task.status, 'failed');
      assert.equal(task.blocker.code, 'CONCLAVE_DEPENDENCY_FAILED');
      assert.ok(calls.length > 0 && calls.every(c => c.role === 'drafter'));
    });
    await t.test('a printed read request alone is incomplete evidence, while a report quoting XML is valid', async () => {
      const xml = '<read>\n<path>setup.txt</path>\n</read>';
      reviewerText = xml;
      calls.length = 0;
      const incomplete = await run();
      const report = incomplete.conclaveState.blackboard.find(e => e.role === 'reviewer');
      assert.equal(incomplete.conclaveState.phase, 'Partial');
      assert.equal(report.ok, false);
      assert.match(report.content, /file request as text/);
      assert.equal(calls.filter(c => c.role === 'reviewer').length, 1);
      assert.ok(!calls.find(c => c.kind === 'synthesis').prompt.includes(xml));
      reviewerText = '<output><read><repo__read><path>setup.txt</path></repo__read></read></output>';
      const wrapped = await run();
      assert.equal(wrapped.conclaveState.blackboard.find(e => e.role === 'reviewer').ok, false);
      reviewerText = '<output><task_complete>true</task_complete></output>';
      const empty = await run();
      assert.match(empty.conclaveState.blackboard.find(e => e.role === 'reviewer').content, /without a report/);
      reviewerText = 'Example payload in the documentation: ' + xml;
      const valid = await run();
      assert.equal(valid.conclaveState.blackboard.find(e => e.role === 'reviewer').ok, true);
    });
    await t.test('failed reviewer is retained as incomplete evidence, not a successful check', async () => {
      calls.length = 0;
      failReview = true;
      const task = await run();
      failReview = false;
      assert.equal(task.conclaveState.phase, 'Partial');
      assert.equal(task.conclaveState.blackboard.find(e => e.role === 'reviewer').ok, false);
      assert.equal(calls.filter(c => c.role === 'drafter').length, 1);
    });
    await t.test('explicit role stays pinned even when the existing chat has no provider route', async () => {
      const seed = await app.runtime.createTask({ title: 'Empty route', objective: 'Seed', workspace: emptyRouteDir, workspaceKind: 'conversation', providers: [...providers.keys()] });
      app.runtime.store.updateTask(seed.id, current => { current.status = 'waiting_input'; current.providers = []; current.providerId = null; return current; });
      calls.length = 0;
      failDraft = true;
      await app.runtime.startConclaveRun(seed.id, payload).promise;
      failDraft = false;
      assert.ok(calls.length > 0 && calls.every(c => c.role === 'drafter'));
    });
    await t.test('Airgap filters the catalog and blocks explicit remote assignments before creating a task', async () => {
      const remote = { ...makeProvider('remote'), id: 'http:remote', baseUrl: 'https://example.com/v1' };
      app.runtime.providers.set(remote.id, remote);
      await app.runtime.updatePrivacy({ localOnly: true });
      const meta = await request('/api/conclave/workflows');
      assert.ok(!meta.json.providers.some(p => p.id === remote.id));
      const before = app.runtime.store.listTaskSummaries().length;
      const res = await request('/api/conclave/run', { ...payload, workflowAssignments: { reviewer: remote.id } });
      assert.equal(res.status, 400);
      assert.equal(app.runtime.store.listTaskSummaries().length, before);
      await app.runtime.updatePrivacy({ localOnly: false });
    });
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(emptyRouteDir, { recursive: true, force: true });
  }
});
