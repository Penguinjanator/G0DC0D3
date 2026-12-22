import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { CONCLAVE_WORKFLOWS } from '../src/conclave-workflows.mjs';
import { normalizeConclaveRunInput } from '../src/conclave-engine.mjs';
import { runSpecialistSubagent } from '../src/subagents.mjs';

test('specialist fallback re-filters generation settings for the actual destination model', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-preset-fallback-'));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  const seen = [];
  const providers = new Map(['openai-chat', 'anthropic'].map(protocol => {
    const provider = { id: `local:${protocol}`, protocol, kind: 'http', available: true,
      baseUrl: 'http://127.0.0.1:11434/v1', async turn(ctx) {
        seen.push({ protocol, effort: ctx.task.effort, generation: { ...ctx.task.generation } });
        return protocol === 'openai-chat'
          ? { type: 'error', code: 'temporary_provider_error', message: 'Fixture unavailable' }
          : { type: 'message', finish: 'done', text: 'Fallback report. Checks NOT RUN.' };
      }, close() {} };
    return [provider.id, provider];
  }));
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers, startScheduler: false });
  try {
    const task = await runtime.createTask({ objective: 'Review fixture', workspace, providers: ['local:openai-chat'], effort: 'fast',
      generation: { temperature: 0, seed: 7 }, policy: { mode: 'adaptive', maxCalls: 5, maxAttempts: 2, learning: false } });
    // Add a backup after sampling was configured for the primary alone.
    task.providers = [...task.providers, 'local:anthropic'];
    const result = await runSpecialistSubagent({ runtime, parentTask: task, role: 'reviewer', prompt: 'Return a short review.', builtinOnly: true });
    assert.equal(result.ok, true);
    assert.equal(result.providerId, 'local:anthropic');
    assert.deepEqual(seen, [
      { protocol: 'openai-chat', effort: 'fast', generation: { temperature: 0, seed: 7 } },
      { protocol: 'anthropic', effort: 'fast', generation: { temperature: 0 } },
    ]);
  } finally { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('Lead & Team accepts only the active specialist slots', () => {
  const input = { mission: 'Assess the proposal', workflowId: 'lead-team', specialistCount: 1 };
  assert.deepEqual(normalizeConclaveRunInput(input).agents, ['lead', 'specialist-1']);
  for (const specialistCount of [0, 4, 1.5, '2', null]) {
    assert.throws(() => normalizeConclaveRunInput({ ...input, specialistCount }), /one to three/);
  }
  assert.throws(() => normalizeConclaveRunInput({ ...input, workflowAssignments: { 'specialist-2': 'local:hidden' } }), /Invalid/);
});

test('preset assignments cannot introduce extra roles, stages or capabilities', () => {
  for (const workflow of CONCLAVE_WORKFLOWS) {
    const normalized = normalizeConclaveRunInput({ mission: 'Audit evidence', workflowId: workflow.id,
      mode: 'debate', rounds: [], capabilities: { edit: true }, personas: [{ slug: 'intruder' }],
      workflowAssignments: Object.fromEntries(workflow.slots.map(s => [s.id, `local:${s.id}`])) });
    assert.equal(normalized.mode, workflow.mode);
    assert.deepEqual(normalized.agents, workflow.rounds.flatMap(r => r.roles));
    assert.equal(normalized.synthesisProviderId, `local:${workflow.finalRole}`);
    assert.equal(normalized.capabilities, undefined);
    assert.throws(() => normalizeConclaveRunInput({ mission: 'x', workflowId: workflow.id, workflowAssignments: { intruder: 'x' } }), /Invalid/);
  }
});

for (const workflow of CONCLAVE_WORKFLOWS) {
  test(`${workflow.name}: evidence, independence, bounded turns, resume and failures`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-preset-'));
    const workspace = path.join(dir, 'workspace');
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 'evidence.json'), '{"sum":26,"claimed":24}');
    const calls = [];
    let fail = null, active = 0, peak = 0, rt;
    const roleIds = workflow.rounds.flatMap(r => r.roles);
    const providers = new Map(workflow.slots.map(slot => {
      const p = { id: `local:${slot.id}`, kind: 'http', protocol: 'openai-chat', label: slot.id, tier: 'local', available: true,
        baseUrl: 'http://127.0.0.1:11434/v1', capabilities: { tools: true, nativeTools: true, portableContext: true },
        async turn(ctx) {
          const prompt = ctx.task.objective;
          calls.push({ role: slot.id, prompt, kind: 'turn', generation: ctx.task.generation });
          assert.ok(!ctx.tools.some(tool => /^(process\.|web\.|repo\.(write|patch|delete|move))/.test(tool.name)));
          assert.equal(ctx.task.execution.enabled, false);
          assert.equal(ctx.task.effort, 'fast');
          assert.equal(ctx.task.generation.temperature, 0);
          // Independent audits see neither sibling output nor sibling tool history,
          // even when the local concurrency limit serializes their inference.
          if (workflow.id === 'independent-audit') {
            for (const other of roleIds.filter(id => id !== slot.id)) {
              assert.ok(!JSON.stringify(ctx).includes(`EVIDENCE_${other}`));
            }
          }
          if (slot.id === fail || fail === '*') throw new Error('Fixture provider offline');
          active++; peak = Math.max(peak, active);
          await new Promise(resolve => setTimeout(resolve, 8)); active--;
          if (!ctx.history.some(e => e.type === 'tool.completed')) return { type: 'tool', calls: [
            { id: `read-${slot.id}`, name: 'repo.read', args: { path: 'evidence.json' } },
            { id: `miss-${slot.id}`, name: 'repo.read', args: { path: 'missing.json' } },
          ] };
          const observation = ctx.history.find(e => e.type === 'tool.completed');
          assert.equal(observation.data.result.ok, true);
          assert.match(JSON.stringify(observation.data.result), /26/);
          return { type: 'message', finish: 'done', text: `EVIDENCE_${slot.id}: expected 26, claimed 24. Checks NOT RUN.` };
        },
        async draft(messages, _signal, _maxTokens, parameters) {
          assert.equal(parameters.temperature, 0);
          const prompt = messages.map(m => m.content).join('\n');
          calls.push({ role: slot.id, prompt, kind: 'final', generation: parameters });
          assert.equal(slot.id, workflow.finalRole);
          for (const id of roleIds.filter(id => id !== fail)) assert.match(prompt, new RegExp(`EVIDENCE_${id}`));
          if (fail) assert.match(prompt, /FAILED \/ incomplete evidence/);
          assert.match(prompt, /NOT RUN/);
          if (workflow.id === 'independent-audit') assert.match(prompt, /majority vote is not proof/);
          return { type: 'message', finish: 'done', text: 'Expected 26, claimed 24. Checks NOT RUN.' };
        }, close() {} };
      return [p.id, p];
    }));
    rt = new Runtime({ dataDir: path.join(dir, 'state'), providers, startScheduler: false });
    const input = { mission: 'Read evidence.json. Review the arithmetic discrepancy and supply a correction proposal; checks NOT RUN.', workflowId: workflow.id,
      workflowAssignments: Object.fromEntries(workflow.slots.map(s => [s.id, `local:${s.id}`])) };
    const seed = async (maxCalls = 30, root = workspace) => {
      const task = await rt.createTask({ objective: 'Seed', workspace: root, workspaceKind: 'conversation', providers: [...providers.keys()], effort: 'fast', generation: { temperature: 0 },
        policy: { mode: 'ask', maxCalls, maxAttempts: 0, learning: false }, execution: { enabled: false },
        permissionRules: [{ tool: '*', action: 'deny' }, { tool: 'repo.read', action: 'allow' }] });
      rt.store.updateTask(task.id, current => { current.status = 'waiting_input'; return current; });
      return task.id;
    };
    const run = async id => { await rt.startConclaveRun(id, input).promise; return rt.getTask(id); };
    try {
      await t.test('real Broker reads, fixed order, isolated prompts, one local generation', async () => {
        // A custom roster cannot replace a guided role or dispatch an external harness.
        rt.store.setLocalState('conclave_roster', [{ slug: 'reviewer', instructions: 'ROSTER_OVERRIDE', engineType: 'custom_cli', harnessCommand: 'must-not-run' }]);
        const task = await run(await seed());
        assert.equal(task.status, 'completed', JSON.stringify({ blocker: task.blocker, evidence: task.conclaveState.blackboard }));
        assert.equal(task.conclaveState.phase, 'Completed');
        assert.equal(task.calls, roleIds.length * 2 + 1);
        assert.equal(peak, 1);
        assert.deepEqual(calls.filter(c => c.kind === 'turn').map(c => c.role), roleIds.flatMap(id => [id, id]));
        assert.equal(calls.filter(c => c.kind === 'final').length, 1);
        assert.ok(calls.every(c => !c.prompt.includes('ROSTER_OVERRIDE')));
        const reports = rt.store.getEvents(task.id).filter(e => e.type === 'subagent.completed');
        assert.equal(reports.length, roleIds.length);
        for (const { data } of reports) {
          assert.ok(data.files.includes('missing.json'));
          assert.deepEqual(data.readPaths, ['evidence.json']);
        }
        assert.equal(calls.at(-1).prompt.match(/Direct file reads: 1/g)?.length, roleIds.length);
        if (workflow.id === 'lead-team') {
          assert.equal(calls.at(-1).prompt.match(/\[Round /g)?.length, 3);
          assert.ok(calls.at(-1).prompt.indexOf('EVIDENCE_lead') < calls.at(-1).prompt.indexOf('Specialist reports'));
          assert.match(calls.at(-1).prompt, /3 of 3 assigned specialist reports\. All assigned specialists reported\./);
          for (const id of roleIds.slice(1)) {
            const name = workflow.slots.find(s => s.id === id).name;
            assert.ok(calls[0].prompt.includes(name));
            const report = calls.find(c => c.role === id).prompt;
            assert.ok(report.includes('You are ' + name));
            assert.match(report, /EVIDENCE_lead/);
            assert.doesNotMatch(report, /EVIDENCE_specialist/);
          }
        } else if (workflow.mode === 'critique') assert.match(calls.find(c => c.role === 'reviewer').prompt, /EVIDENCE_drafter/);
        assert.equal(await fs.readFile(path.join(workspace, 'evidence.json'), 'utf8'), '{"sum":26,"claimed":24}');
      });
      await t.test('human checkpoint resumes without replaying completed roles', async () => {
        calls.length = 0;
        const id = await seed();
        rt.store.updateTask(id, current => { current.conclaveState = { autonomy: 'tight' }; return current; });
        const paused = await run(id);
        assert.equal(paused.conclaveState.status, 'waiting_human');
        assert.deepEqual(calls.map(c => c.role), workflow.rounds[0].roles.flatMap(role => [role, role]));
        await rt.resumeConclaveRun(id).promise;
        assert.equal(rt.getTask(id).status, 'completed');
        assert.deepEqual(calls.filter(c => c.kind === 'turn').map(c => c.role), roleIds.flatMap(role => [role, role]));
      });
      if (workflow.id === 'lead-team') await t.test('a plan alone cannot be presented as a completed investigation', async () => {
        calls.length = 0;
        fail = 'specialist-1';
        const isolated = path.join(dir, 'failed-run');
        await fs.cp(workspace, isolated, { recursive: true });
        const id = await seed(30, isolated);
        await rt.startConclaveRun(id, { ...input, specialistCount: 1, workflowAssignments: { lead: 'local:lead', [fail]: 'local:' + fail } }).promise;
        assert.equal(rt.getTask(id).blocker.code, 'CONCLAVE_DEPENDENCY_FAILED');
        assert.ok(calls.some(c => c.role === fail));
        assert.ok(!calls.some(c => c.kind === 'final'));
        fail = null;
      });
      if (['independent-audit', 'lead-team'].includes(workflow.id)) await t.test('cloud specialist fan-out is bounded at two and remains independent', async () => {
        calls.length = 0; peak = 0;
        for (const provider of providers.values()) { provider.baseUrl = 'https://example.com/v1'; provider.tier = 'frontier'; }
        const task = await run(await seed());
        assert.equal(task.conclaveState.phase, 'Completed');
        assert.equal(peak, 2);
        assert.equal(task.conclaveState.workflowPolicy.maxConcurrent, 2);
        for (const provider of providers.values()) { provider.baseUrl = 'http://127.0.0.1:11434/v1'; provider.tier = 'local'; }
      });
      if (workflow.id === 'pair-review') await t.test('Auto revision returns to the model that actually wrote the draft', async () => {
        calls.length = 0;
        const id = await seed();
        await rt.startConclaveRun(id, { ...input, workflowAssignments: { reviewer: 'local:reviewer' } }).promise;
        assert.equal(rt.getTask(id).conclaveState.phase, 'Completed');
        assert.equal(calls.at(-1).role, calls[0].role);
        assert.equal(rt.getTask(id).conclaveState.synthesisProviderId, 'local:drafter');
      });
      if (workflow.id === 'pair-review') await t.test('mixed-model roles receive only sampling parameters their protocol supports', async () => {
        calls.length = 0;
        const id = await seed();
        rt.store.updateTask(id, current => { current.generation.seed = 7; return current; });
        providers.get('local:reviewer').protocol = 'anthropic';
        const task = await run(id);
        assert.equal(task.conclaveState.phase, 'Completed');
        assert.equal(calls.find(c => c.role === 'reviewer').generation.seed, undefined);
        assert.equal(calls.find(c => c.role === 'drafter').generation.seed, 7);
        assert.equal(calls.at(-1).generation.seed, 7);
        providers.get('local:reviewer').protocol = 'openai-chat';
      });
      await t.test('budget pause resumes at finalization without repeating evidence gathering', async () => {
        calls.length = 0;
        const id = await seed(roleIds.length * 2);
        const paused = await run(id);
        assert.equal(paused.conclaveState.status, 'paused_budget');
        assert.equal(calls.filter(c => c.kind === 'final').length, 0);
        rt.store.updateTask(id, current => { current.policy.maxCalls += 5; return current; });
        await rt.resumeConclaveRun(id).promise;
        assert.equal(rt.getTask(id).status, 'completed');
        assert.equal(calls.filter(c => c.kind === 'turn').length, roleIds.length * 2);
        assert.equal(calls.filter(c => c.kind === 'final').length, 1);
      });
      await t.test('a failed review stays incomplete; no silent model substitution', async () => {
        calls.length = 0; fail = roleIds.at(-1);
        const task = await run(await seed());
        assert.equal(task.conclaveState.phase, 'Partial');
        assert.equal(task.conclaveState.blackboard.find(e => e.role === fail).ok, false);
        assert.equal(calls.filter(c => c.kind === 'final').length, 1);
        fail = null;
        if (workflow.id === 'lead-team') {
          assert.match(calls.at(-1).prompt, /2 of 3 assigned specialist reports\. Missing reports: specialist-3\./);
          const cs = task.conclaveState;
          const before = cs.blackboard.slice(0, -1);
          calls.length = 0;
          const correction = { runId: cs.runId, workerId: cs.blackboard.at(-1).workerId, action: 'retry', revision: 0 };
          const started = rt.resumeConclaveRun(task.id, correction);
          assert.throws(() => rt.resumeConclaveRun(task.id, correction));
          await started.promise;
          assert.deepEqual(calls.map(c => c.role), ['specialist-3', 'specialist-3']);
          const after = rt.getTask(task.id).conclaveState;
          assert.deepEqual(after.blackboard.slice(0, -1), before);
          assert.equal(after.blackboard.at(-1).ok, true);
          assert.equal(after.needsSynthesis, true);
          assert.throws(() => rt.resumeConclaveRun(task.id, correction), /changed/);
        }
      });
      await t.test('no evidence means failure, not a fabricated final report', async () => {
        calls.length = 0; fail = '*';
        const task = await run(await seed());
        assert.equal(task.status, 'failed');
        assert.equal(task.blocker.code, 'CONCLAVE_DEPENDENCY_FAILED');
        assert.equal(calls.filter(c => c.kind === 'final').length, 0);
        fail = null;
      });
    } finally { await rt.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });
}
