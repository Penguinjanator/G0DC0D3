import { DEFAULT_EFFORT_PROMPTS } from '../src/prompts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { createSubagentSession, driveSubagentSession } from '../src/subagents.mjs';
import { HttpProvider, catalogMessages } from '../src/providers-http.mjs';
import { READ_ONLY_TOOLS } from '../src/broker.mjs';
import { agentSampling } from '../src/provider-sampling.mjs';
import { evaluateTurnProgress, decideTurnAction } from '../src/recovery-controller.mjs';
import { ToolLoop, toolSignature } from '../src/tool-loop.mjs';

const final = { type: 'message', finish: 'done', text: 'The report is ready.' };
const read = id => ({ id, name: 'repo.read', args: { path: 'notes.txt', offset: 0 } });
const write = id => ({ id, name: 'repo.write', args: { path: 'notes.txt', content: 'edited' } });
const batch = (...calls) => ({ type: 'tool', calls });
const scripted = (...responses) => ({ id: 'test-loop', async turn() { return responses.shift() || final; } });

async function fixture(t, provider, { empty = false } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-tool-loop-')));
  const workspace = path.join(dir, 'project');
  await fs.mkdir(workspace);
  if (!empty) await fs.writeFile(path.join(workspace, 'notes.txt'), 'original');
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  if (provider.id.startsWith('venice-catalog:')) rt.catalog = { list: async () => ({}), get: () => provider };
  const task = await rt.createTask({ objective: 'Inspect the notes and summarize.', workspace, workspaceKind: 'conversation',
    providers: [provider.id], permissionRules: [{ tool: 'repo.write', pattern: '*', action: 'allow' }],
    policy: { mode: 'adaptive', maxCalls: 12, maxAttempts: 2, learning: false } });
  const reads = t.mock.method(rt.broker, '_runReadOnly');
  const result = id => rt.store.getOperation(`${task.id}:${id}`)?.result;
  return { rt, task, workspace, reads, result };
}

test('effort prompts keep reasoning control tokens out of local chat templates', () => {
  for (const level of ['fast', 'medium']) {
    assert.doesNotMatch(DEFAULT_EFFORT_PROMPTS[level], /<\/?(?:think|thought)>/i);
  }
});

test('canonical signatures ignore JSON formatting but preserve arrays, string spaces and tool names', () => {
  const sig = (json, name = 'sample') => toolSignature({ name, args: JSON.parse(json) });
  const key = sig('{"args":[2,1],"a":{"k":1,"x":"a b"}}');
  assert.equal(key, sig(' { "a": {"x":"a b", "k":1}, "args": [2, 1] } '));
  assert.notEqual(key, sig('{"args":[1,2],"a":{"k":1,"x":"a b"}}'));
  assert.notEqual(key, sig('{"args":[2,1],"a":{"k":1,"x":"ab"}}'));
  assert.notEqual(key, sig('{"args":[2,1],"a":{"k":1,"x":"a b"}}', 'other'));
});

test('parallel batch executes each distinct call once and pairs duplicate IDs with concise pointers', async t => {
  const other = { id: 'b', name: 'repo.list', args: {} };
  const same = { ...read('c'), args: { offset: 0, path: 'notes.txt' } };
  const { rt, task, result, reads } = await fixture(t, scripted(batch(read('a'), other, same, read('d'))));
  const parallel = t.mock.method(rt.broker, 'executeReadBatch');
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(parallel.mock.callCount(), 1);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('a').content, 'original');
  for (const id of ['c', 'd']) {
    assert.equal(result(id).code, 'DEDUPED_IN_BATCH');
    assert.equal(result(id).firstCallId, 'a');
    assert.ok(!('content' in result(id)));
  }
  assert.equal(rt.getOperations(task.id).length, 4);
});

for (const mode of ['native', 'catalog', 'catalog-stream']) {
  const catalog = mode !== 'native';
  test(`${mode} HTTP chat soft repeat uses prior output, hard repeat forces text with evidence`, async t => {
    const model = 'obliteratus-kimi-k3-1-pro';
    const base = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model,
      defaultParameters: { temperature: 0, frequency_penalty: 0.5 } });
    const provider = catalog ? base.catalogChoice({ id: 'venice-catalog:fixture', label: 'Fixture', model, limit: 5000, supportsFunctionCalling: true }) : base;
    t.after(() => base.close());
    const { rt, task, result, reads } = await fixture(t, provider);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      requests.push(JSON.parse(options.body));
      const n = requests.length;
      const args = n === 2 ? '{ "offset":0, "path": "notes.txt" }' : '{"path":"notes.txt","offset":0}';
      const tool_calls = [{ id: 'read-' + n, type: 'function', function: { name: 'repo__read', arguments: args } }];
      if (mode === 'catalog-stream') {
        const delta = n <= 3 ? { tool_calls } : { content: final.text };
        const frame = { choices: [{ delta, finish_reason: n <= 3 ? 'tool_calls' : 'stop' }] };
        return new Response(`data: ${JSON.stringify(frame)}\n\ndata: {"choices":[],"usage":{"prompt_tokens":54321}}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ usage: { prompt_tokens: 54321 }, choices: [{
        message: n <= 3 ? { content: '', tool_calls } : { content: final.text }, finish_reason: n <= 3 ? 'tool_calls' : 'stop' }] });
    });
    const done = await rt.run(task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
    assert.equal(requests.length, 4);
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(result('read-2').code, 'REPEAT_DETECTED');
    assert.equal(result('read-2').priorOutput.content, 'original');
    assert.equal(result('read-3').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
    assert.ok(requests.slice(0, 3).every(r => r.tools?.length));
    assert.equal(requests[3].tools, undefined);
    assert.match(JSON.stringify(requests[2].messages), /REPEAT_DETECTED/);
    assert.match(JSON.stringify(requests[3].messages), /CIRCUIT_BREAKER_TRIGGERED/);
    assert.match(JSON.stringify(requests[3].messages), /original/);
    if (catalog) {
      for (const request of requests) {
        for (const key of ['temperature', 'min_p', 'frequency_penalty']) {
          assert.ok(!Object.hasOwn(request, key), 'Use catalog sampling defaults for ' + key);
        }
      }
    } else {
      assert.ok(requests.slice(1).every(r => r.temperature > 0 && r.frequency_penalty === 0));
    }
    const warnings = rt.getEvents(task.id).filter(e => e.type === 'runtime.doom_loop');
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].data, { level: 'warn', code: 'CIRCUIT_BREAKER_TRIGGERED', model,
      tool: 'repo.read', contextTokens: 54321, estimated: false, repeatCount: 2 });
    assert.ok(!done.recentToolCalls.some(entry => entry.escape));
    await rt.submitMessage(task.id, 'Continue with a new request.', 'new-request');
    await rt.run(task.id);
    assert.ok(requests[4].tools.length, 'tools are enabled again on the next request');
  });
}

test('a write resets a previous warning and duplicate writes have no additional effects', async t => {
  const { rt, task, reads, result } = await fixture(t, scripted(batch(read('a')), batch(read('b')),
    batch(write('edit'), write('dup'), read('fresh'))));
  const run = t.mock.method(rt.broker, 'execute');
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('b').code, 'REPEAT_DETECTED');
  assert.equal(result('dup').code, 'DEDUPED_IN_BATCH');
  assert.equal(run.mock.calls.filter(c => c.arguments[1].name === 'repo.write').length, 1);
  assert.equal(result('fresh').content, 'edited');
  assert.equal(rt.getEvents(task.id).some(e => e.type === 'runtime.doom_loop'), false);
});

test('read → edit → read in one response returns the updated file', async t => {
  const { rt, task, result, reads } = await fixture(t, scripted(batch(read('a'), write('edit'), read('b'))));
  await rt.run(task.id);
  assert.equal(result('a').content, 'original');
  assert.equal(result('b').content, 'edited');
  assert.equal(reads.mock.callCount(), 2);
});

test('shell invalidates observations and repeated mutations never execute twice', () => {
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  const shell = { id: 'cmd', name: 'process.run', args: { command: 'node --version' } };
  assert.equal(first.take(read('a')), null);
  assert.equal(first.take(shell), null);
  assert.equal(first.take(read('b')), null);
  const next = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
  assert.equal(next.take({ ...shell, id: 'cmd2' }, () => ({ ok: true })).code, 'REPEAT_DETECTED');
  assert.equal(next.take(read('c'), () => ({})).code, 'REPEAT_DETECTED');
  assert.equal(new ToolLoop(READ_ONLY_TOOLS, 12, [...next.recent.values()]).take(read('new')), null);
});

test('alternating repeats stop trailing edits and reject tool requests during synthesis', async t => {
  const other = { name: 'repo.list', args: {} };
  const { rt, task, result, workspace } = await fixture(t, scripted(batch(read('a')), batch({ ...other, id: 'list' }),
    batch(read('b')), batch({ ...other, id: 'list2' }), batch(read('c'), write('tail')), batch(write('escape'))));
  rt.store.updateTask(task.id, state => ({ ...state, policy: { ...state.policy, mode: 'ask' } }));
  const done = await rt.run(task.id);
  assert.equal(result('c').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
  assert.equal(result('tail').error.code, 'SKIPPED_AFTER_ABORT');
  assert.equal(result('escape').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
  assert.equal(done.status, 'waiting_input');
  assert.equal(await fs.readFile(path.join(workspace, 'notes.txt'), 'utf8'), 'original');
});

test('specialist worker shares duplicate policy and requests a text-only synthesis before its budget runs out', async t => {
  const contexts = [];
  const provider = { id: 'worker', async turn(ctx) {
    contexts.push(ctx);
    const n = contexts.length;
    return n === 1 ? batch(read('first'), read('duplicate')) : n <= 3 ? batch(read('call-' + n)) : final;
  } };
  const { rt, task, reads } = await fixture(t, provider);
  const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'explore', prompt: 'Inspect notes', mode: 'read_only', workerId: 'worker1' });
  const done = await driveSubagentSession(session, { runtime: rt, parentTask: task, maxTurns: 6 });
  assert.equal(done.ok, true);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(contexts.length, 4);
  assert.equal(contexts[3].toolChoice, 'none');
  assert.deepEqual(contexts[3].tools, []);
  assert.deepEqual(session.history.filter(ev => ev.type === 'tool.completed').map(e => e.data.result.code || e.data.result.error?.code),
    [undefined, 'DEDUPED_IN_BATCH', 'REPEAT_DETECTED', 'CIRCUIT_BREAKER_TRIGGERED']);
});

test('loop sampling corrects unsafe defaults, warms low temperatures after repeat warnings, and respects overrides and locked models', () => {
  const p = { protocol: 'openai-chat', model: 'test' };
  const bad = { temperature: 0, frequency_penalty: 0.4 };
  assert.deepEqual(agentSampling(p, bad, {}, true), { temperature: 0.6, frequency_penalty: 0 });
  assert.deepEqual(agentSampling(p, bad, bad, true), bad);
  assert.deepEqual(agentSampling({ ...p, model: 'gpt-5' }, {}, {}, true), {});
  assert.deepEqual(agentSampling(p, {}, {}, false), {});
  // Low HyperTuner temperature (e.g. Surgical 0.1) stays untouched on normal turns,
  // but warms up to 0.6 after a REPEAT_DETECTED warning to break greedy repetition loops.
  assert.deepEqual(agentSampling(p, { temperature: 0.1 }, {}, true, false), { temperature: 0.1 });
  assert.deepEqual(agentSampling(p, { temperature: 0.1 }, {}, true, true), { temperature: 0.6 });
  assert.deepEqual(agentSampling(p, { temperature: 0.1 }, { temperature: 0.1 }, true, true), { temperature: 0.1 });
  assert.deepEqual(agentSampling(p, { temperature: 0.8 }, {}, true, true), { temperature: 0.8 });
});

for (const protocol of ['anthropic', 'openai-responses']) {
  test(`${protocol} omits tools during synthesis and still includes prior results`, async t => {
    const provider = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model: 'fixture', protocol });
    t.after(() => provider.close());
    const { rt, task, reads } = await fixture(t, provider);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      requests.push(JSON.parse(options.body));
      const n = requests.length;
      const { id, args } = read('call-' + n);
      const name = 'repo__read';
      const usage = { input_tokens: 45000 };
      if (protocol === 'anthropic') return Response.json({ usage, stop_reason: n <= 3 ? 'tool_use' : 'end_turn',
        content: n <= 3 ? [{ type: 'tool_use', id, name, input: args }] : [{ type: 'text', text: final.text }] });
      return Response.json({ usage, status: 'completed', output: n <= 3
        ? [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: final.text }] }] });
    });
    const done = await rt.run(task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(requests.length, 4);
    assert.equal(requests[3].tools, undefined);
    assert.match(JSON.stringify(requests[3]), /CIRCUIT_BREAKER_TRIGGERED/);
    assert.match(JSON.stringify(requests[3]), /original/);
    assert.equal(rt.getEvents(task.id).find(e => e.type === 'runtime.doom_loop').data.contextTokens, 45000);
  });
}

test('a read on the next model turn sees an intervening edit even after a warning', async t => {
  const { rt, task, result, reads } = await fixture(t, scripted(batch(read('one')), batch(read('two')),
    batch(write('update')), batch(read('after'))));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('two').code, 'REPEAT_DETECTED');
  assert.equal(result('after').content, 'edited');
});

test('a pair of repeated parallel reads counts once per turn, even when the first result is large', async t => {
  const { rt, task, reads, result, workspace } = await fixture(t, scripted(batch(read('a'), read('b')),
    batch(read('c'), read('d')), batch(read('e'))));
  await fs.writeFile(path.join(workspace,'notes.txt'), 'x'.repeat(6000));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result('b').code, 'DEDUPED_IN_BATCH');
  assert.equal(result('c').code, 'REPEAT_DETECTED');
  assert.ok(result('c').priorOutput.truncated);
  assert.equal(result('d').firstCallId, 'c');
  assert.equal(result('e').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
});

test('a full 32-call burst keeps one result per ID and one execution per signature', async t => {
  const calls = Array.from({ length: 32 }, (_, i) => ({ ...read('r' + i), args: { path: 'notes.txt', offset: i % 4 } }));
  const { rt, task, result, reads } = await fixture(t, scripted(batch(...calls)));
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 4);
  assert.equal(rt.getOperations(task.id).length, 32);
  for (let i = 4; i < 32; i++) assert.equal(result('r' + i).firstCallId, 'r' + (i % 4));
  assert.equal(rt.getTask(task.id).recentToolCalls.length, 4);
});

test('a provider recycling a read ID across an edit still gets a fresh observation', async t => {
  const { rt, task, reads } = await fixture(t, scripted(batch(read('call_0')), batch(write('edit')), batch(read('call_0'))));
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 2);
  const observed = rt.getEvents(task.id).filter(e => e.type === 'tool.completed' && e.data.name === 'repo.read');
  assert.deepEqual(observed.map(e => e.data.result.content), ['original', 'edited']);
});

test('resuming after an external edit invalidates cached reads', async t => {
  const { rt, task, reads, result, workspace } = await fixture(t, scripted(batch(read('before')), batch(read('after'))));
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 1 } }));
  assert.equal((await rt.run(task.id)).status, 'paused_budget');
  await fs.writeFile(path.join(workspace, 'notes.txt'), 'updated while paused');
  rt.resume(task.id, { maxCalls: 4 });
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('after').content, 'updated while paused');
});

test('an interrupted escape survives a budget checkpoint and restart without spending extra calls', async t => {
  const provider = scripted(batch(read('one')), batch(read('two')), batch(read('three')));
  const { rt, task, workspace } = await fixture(t, provider);
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 3 } }));
  const paused = await rt.run(task.id);
  assert.equal(paused.status, 'paused_budget');
  assert.equal(paused.calls, 3);
  await rt.close();
  const restored = new Runtime({ dataDir: path.join(path.dirname(workspace), 'state'),
    providers: new Map([[provider.id, provider]]), startScheduler: false });
  try {
    const turn = t.mock.method(provider, 'turn');
    restored.resume(task.id, { maxCalls: 5 });
    assert.equal((await restored.run(task.id)).status, 'completed');
    assert.equal(turn.mock.callCount(), 1);
    assert.deepEqual(turn.mock.calls[0].arguments[0].tools, []);
    assert.equal(restored.getEvents(task.id).filter(e => e.type === 'runtime.doom_loop').length, 1);
  } finally { await restored.close(); }
});

test('revoking read permission before a repeat never returns cached content', async t => {
  const { rt, task, reads, result } = await fixture(t, scripted(batch(read('before')), batch(read('denied'))));
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 1 } }));
  assert.equal((await rt.run(task.id)).status, 'paused_budget');
  rt.store.updateTask(task.id, s => ({ ...s, permissionRules: [{ tool: 'repo.read', action: 'deny' }] }));
  rt.resume(task.id, { maxCalls: 4 });
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result('denied').error.code, 'PERMISSION_DENIED');
  assert.doesNotMatch(JSON.stringify(result('denied')), /original|priorOutput/);
});

test('the repeat guard never treats a failed read as successful or includes arguments in warnings', async t => {
  const missing = id => ({ id, name: 'repo.read', args: { path: 'missing-fixture.txt' } });
  const { rt, task, reads, result } = await fixture(t, scripted(batch(missing('a')), batch(missing('b')), batch(missing('c'))));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result('b').code, 'REPEAT_DETECTED');
  assert.equal(result('b').ok, false);
  assert.equal(result('b').priorOutput.error.code, 'ENOENT');
  const warning = rt.getEvents(task.id).find(e => e.type === 'runtime.doom_loop').data;
  assert.doesNotMatch(JSON.stringify(warning), /missing-fixture|args|priorOutput/);
  assert.ok(warning.estimated && warning.contextTokens > 0);
});

test('new owner input resets the warning even when the next request uses identical arguments', async t => {
  const { rt, task, reads, result } = await fixture(t, scripted(batch(read('a')), batch(read('b')), final, batch(read('c'))));
  await rt.run(task.id);
  assert.equal(result('b').code, 'REPEAT_DETECTED');
  await rt.submitMessage(task.id, 'Check the notes again.', 'check-again');
  const done = await rt.run(task.id);
  assert.equal(done.status, 'waiting_input');
  assert.equal(done.blocker.code, 'UNREGISTERED_ACCEPTANCE');
  assert.equal(result('c').content, 'original');
  assert.equal(reads.mock.callCount(), 2);
});

test('context pressure compaction preserves the pending text-only turn', async t => {
  const provider = scripted(batch(read('a')), batch(read('b')), batch(read('c')));
  const { rt, task, reads } = await fixture(t, provider);
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 3 } }));
  assert.equal((await rt.run(task.id)).status, 'paused_budget');
  await rt._compactHybrid(task.id, rt.getTask(task.id), await rt.snapshotTask(task.id), 'context_pressure', { allowSemantic: false });
  const turn = t.mock.method(provider, 'turn');
  rt.resume(task.id, { maxCalls: 5 });
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(turn.mock.calls[0].arguments[0].toolChoice, 'none');
});

test('new evidence clears research coaching without falsifying write counts or extending a call budget', () => {
  const prev = { noArtifactTurns: 49, noEvidenceTurns: 48, noArtifactCoachCount: 2, coachCount: 1 };
  for (const [name, result] of [
    ['repo.read', { path: 'a', content: 'first' }],
    ['repo.search', { matches: [{ path: 'file', line: 1 }] }],
    ['web.search', { results: [{ url: 'https://example.org' }] }],
    ['web.fetch', { content: 'new article' }],
    ['browser.snapshot', { text: 'new snapshot' }],
  ]) {
    const calls = [{ name, id: 'seen' }];
    const observations = [{ callId: 'seen', result: { ok: true, ...result } }];
    const { state } = evaluateTurnProgress(prev, { calls, observations });
    assert.equal(state.noArtifactTurns, 50, name);
    assert.equal(state.noEvidenceTurns, 0, name);
    assert.equal(state.noArtifactCoachCount, 0);
    assert.equal(state.coachCount, 0);
    const opts = { progressState: state, callsSinceSwitch: 50 };
    assert.equal(decideTurnAction(opts).action, 'continue');
    assert.equal(decideTurnAction({ ...opts, task: { calls: 50, policy: { maxCalls: 50 } } }).code, 'CALL_BUDGET');
    const replay = evaluateTurnProgress(state, { calls: [{ ...calls[0], args: { query: 'cosmetic change' } }],
      observations: [{ callId: 'seen', result: { ...observations[0].result, timestamp: 102, requestId: 'other' } }] });
    assert.equal(replay.hasFreshEvidence, false, name);
    assert.equal(replay.state.noEvidenceTurns, 1);
  }
});

test('empty searches remain bounded even when queries change on every turn', () => {
  for (const [workspaceMode, limit] of [['copy', 32], ['live_ro', 48]]) {
    let state;
    const actions = [];
    for (let i = 1; i <= limit; i++) {
      const calls = [{ id: 'q', name: 'web.search', args: { query: 'query ' + i } }];
      const observations = [{ callId: 'q', result: { ok: true, query: 'query ' + i, results: [] } }];
      const progress = evaluateTurnProgress(state, { calls, observations });
      const decision = decideTurnAction({ task: { workspaceMode, calls: i }, progressState: progress.state, callsSinceSwitch: i });
      if (decision.action !== 'continue') actions.push([i, decision.action]);
      state = decision.nextState;
    }
    assert.deepEqual(actions, [[14, 'coach'], [24, 'change_strategy'], [limit, 'stop']]);
  }
});

test('missing, skipped and failed calls get no progress credit in a sparse batch', () => {
  const calls = [write('missing'), read('denied'), read('cached'), read('fresh')];
  const observations = [
    { callId: 'fresh', result: { ok: true, path: 'a', content: 'real result' } },
    { callId: 'denied', result: { ok: false, error: { code: 'EXECUTION_DENIED' } } },
    { callId: 'cached', result: { ok: true, skipped: true, content: 'cached' } },
  ];
  const progress = evaluateTurnProgress({ noArtifactTurns: 13 }, { calls, observations });
  assert.equal(progress.newObservationCount, 1);
  assert.equal(progress.state.noArtifactTurns, 14);
  const failed = evaluateTurnProgress(progress.state, { calls, observations: observations.slice(1) });
  assert.equal(failed.madeAnyProgress, false);
  assert.equal(failed.state.noEvidenceTurns, 1);
});

test('an identical unfinished text loop triggers recovery, distinct text or tools reset the streak', async t => {
  const partial = { type: 'message', finish: 'continue', text: 'Still working.' };
  const { rt, task } = await fixture(t, scripted(...Array(6).fill(partial), final), { empty: true });
  const done = await rt.run(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.recoveries, 1);
  const next = await fixture(t, scripted(...Array(4).fill(partial), batch({ id: 'a', name: 'repo.list', args: {} }), ...Array(4).fill(partial),
    { ...partial, text: 'Found the answer.' }, final), { empty: true });
  const ok = await next.rt.run(next.task.id);
  assert.equal(ok.status, 'completed');
  assert.equal(ok.recoveries, 0);
});

test('an intervening edit allows rechecking and a new shell request without replaying duplicate commands', () => {
  const command = { id: 'cmd', name: 'process.run', args: { command: 'node check.cjs' } };
  const check = { id: 'check', name: 'check.run', args: {} };
  for (const changed of [false, true]) {
    const first = new ToolLoop(READ_ONLY_TOOLS, 1);
    for (const call of [command, check, write('edit')]) assert.equal(first.take(call), null);
    first.afterEffect(write('edit'), { ok: true, sha256: changed ? 'new' : 'old' }, 'old');
    assert.equal(first.take({ ...command, id: 'again' }).code, 'DEDUPED_IN_BATCH');
    const next = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
    assert.equal(next.take({ ...check, id: 'check2' })?.code, changed ? undefined : 'REPEAT_DETECTED');
    assert.equal(next.take({ ...command, id: 'cmd2' })?.code, changed ? undefined : 'REPEAT_DETECTED');
  }
});

test('a local provider reusing a read ID for a different file receives both actual results', async t => {
  const { rt, task, workspace, reads } = await fixture(t, scripted(batch(read('r')), batch({ ...read('r'), args: { path: 'b' } })));
  await fs.writeFile(path.join(workspace, 'b'), 'second file');
  const done = await rt.run(task.id);
  assert.equal(done.recoveries, 0);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(rt.getEvents(task.id).filter(e => e.type === 'tool.completed').map(e => e.data.result.content), ['original', 'second file']);
});

test('polling observes changing state and still dedupes within each batch', () => {
  for (const name of ['agent.wait', 'process.logs', 'browser.snapshot', 'browser.screenshot']) {
    let recent = [];
    for (let turn = 1; turn <= 8; turn++) {
      const loop = new ToolLoop(READ_ONLY_TOOLS, turn, recent);
      const call = { name, id: 'p' + turn, args: {} };
      assert.equal(loop.take(call), null);
      assert.equal(loop.take({ ...call, id: 'duplicate' }).code, 'DEDUPED_IN_BATCH');
      recent = [...loop.recent.values()];
    }
  }
});

test('changing page content counts as progress while a frozen page still triggers recovery', () => {
  let state;
  for (let turn = 1; turn <= 16; turn++) {
    const calls = [{ id: 'page', name: 'browser.snapshot', args: {} }];
    const observations = [{ callId: 'page', result: { ok: true, text: 'Step ' + Math.min(11, turn), durationMs: turn } }];
    const progress = evaluateTurnProgress(state, { calls, observations });
    const action = decideTurnAction({ progressState: progress.state, callsSinceSwitch: turn });
    if (turn <= 11) assert.equal(action.action, 'continue');
    if (turn === 16) assert.equal(action.code, 'NO_PROGRESS');
    state = action.nextState;
  }
});

test('live polls reset after intervening actions, including within one model response', () => {
  for (const [poll, action] of [
    ['browser.snapshot', 'browser.act'], ['browser.screenshot', 'browser.open'],
    ['process.logs', 'process.stop'], ['agent.wait', 'agent.message'],
  ]) {
    const loop = new ToolLoop(READ_ONLY_TOOLS, 1);
    const call = { id: 'before', name: poll, args: {} };
    assert.equal(loop.take(call), null);
    assert.equal(loop.take({ id: 'action', name: action, args: {} }), null);
    assert.equal(loop.take({ ...call, id: 'after' }), null, poll);
    assert.equal(loop.take({ ...call, id: 'again' }).firstCallId, 'after');
  }
});

test('a cached poll cannot slip into a later parallel group without an intervening action', () => {
  const loop = new ToolLoop(READ_ONLY_TOOLS, 1);
  const poll = { id: 'before', name: 'browser.snapshot', args: {} };
  loop.take(poll);
  assert.equal(loop.freshEnd([read('read'), { ...poll, id: 'again' }], 0, 2), 1);
});

test('dialog transitions preserve batch dedupe, unchanged submits and uncertain dispatches', () => {
  const call = (id, ref) => ({ name: 'browser.act', args: { action: 'click', ref }, id });
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  for (const [ref, result] of [
    ['submit', { ok: true, dialogOpen: false }],
    ['uncertain', { ok: false, error: { code: 'BROWSER_ELEMENT_OCCLUDED', actionDispatched: true } }],
    ['dismiss', { ok: true, dialogOpen: false, dialogChanged: true }],
  ]) {
    const c = call(ref, ref);
    assert.equal(first.take(c), null);
    first.afterEffect(c, result);
  }
  const open = call('open', 'new');
  first.take(open);
  first.afterEffect(open, { ok: true, dialogOpen: true });
  assert.equal(first.take(call('again', 'dismiss')).code, 'DEDUPED_IN_BATCH');
  const next = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
  assert.equal(next.take(call('new-dismiss', 'dismiss')), null);
  for (const ref of ['submit', 'uncertain']) {
    assert.equal(next.take(call('again-' + ref, ref)).code, 'REPEAT_DETECTED');
  }
  const last = new ToolLoop(READ_ONLY_TOOLS, 3, [...next.recent.values()]);
  assert.equal(last.take(call('last', 'submit')).error.code, 'CIRCUIT_BREAKER_TRIGGERED');
});

test('Overseer distinguishes cached actions, failed commands and actual verification', async t => {
  const { rt, task } = await fixture(t, scripted());
  for (const [name, result] of [
    ['repo.write', { skipped: true, code: 'REPEAT_DETECTED', path: 'ghost.txt' }],
    ['process.run', { exitCode: 1 }], ['check.run', { status: 'unknown' }],
    ['process.run', { exitCode: 0, timedOut: true }], ['process.run', { exitCode: null }],
    ['process.run', { exitCode: 0 }], ['check.run', { status: 'pass' }],
  ]) rt.store.appendEvent(task.id, 'tool.completed', { name, status: 'succeeded', result: { ok: true, ...result } });
  const { recentToolTrace: trace, modifiedFiles } = rt._overseerEvidence(task.id, task);
  assert.deepEqual(trace.map(r => r.ok), [false, false, false, false, false, true, true]);
  assert.equal(trace[0].skipped, true);
  assert.equal(trace[1].exitCode, 1);
  assert.equal(trace[2].status, 'unknown');
  assert.ok(!modifiedFiles.includes('ghost.txt'));
});

test('an unchanged patch preserves the file and verification, and a corrected edit still runs', async t => {
  const { rt, task, workspace } = await fixture(t, scripted());
  const file = path.join(workspace, 'notes.txt');
  const before = await fs.stat(file);
  rt.store.updateTask(task.id, current => {
    current.status = 'running';
    current.verification = { status: 'pass', snapshotHash: 'a'.repeat(64) };
    return current;
  });
  const patch = (id, newText) => rt.broker.execute(task.id, {
    name: 'repo.patch', id, args: { path: 'notes.txt', edits: [{ oldText: 'original', newText }] },
  }, { epoch: task.epoch });
  const skipped = await patch('same', 'original');
  assert.equal(skipped.code, 'PATCH_UNCHANGED');
  assert.equal(skipped.skipped, true);
  assert.equal((await fs.stat(file)).ino, before.ino);
  assert.equal(rt.getTask(task.id).verification.status, 'pass');
  assert.deepEqual(rt._overseerEvidence(task.id, task).modifiedFiles, []);
  assert.equal((await patch('different', 'updated')).ok, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'updated');
  assert.equal(rt.getTask(task.id).verification, null);
});

test('owner review binds acceptance to the files shown and keeps it distinct from checks', async t => {
  const { rt, task } = await fixture(t, scripted(final));
  const before = await rt.snapshotTask(task.id);
  await fs.writeFile(path.join(task.workspace, 'notes.txt'), 'changed after review');
  await assert.rejects(rt.accept(task.id, before.snapshotHash), { code: 'ACCEPTANCE_STALE' });
  assert.notEqual(rt.getTask(task.id).status, 'completed');
  const after = await rt.snapshotTask(task.id);
  const done = await rt.accept(task.id, after.snapshotHash);
  assert.equal(done.completionKind, 'user_accepted');
  assert.equal(done.acceptedSnapshotHash, after.snapshotHash);
  assert.notEqual(done.verification?.status, 'pass');
});

test('discovery survives the broker round trip, without granting permission to use a hidden tool', async t => {
  const { selectProgressiveTools } = await import('../src/tool-selection.mjs');
  const seen = [];
  const provider = {
    id: 'test-loop',
    async turn(context) {
      seen.push(selectProgressiveTools(context.tools, context).map(tool => tool.name));
      return seen.length === 1 ? batch({ id: 'discover', name: 'tools.discover', args: { group: 'browser' } }) : final;
    },
  };
  const { rt, task, result } = await fixture(t, provider);
  rt.store.updateTask(task.id, s => ({ ...s, permissionRules: [{ tool: 'browser.eval', action: 'deny' }] }));
  await rt.run(task.id);
  assert.equal(result('discover').group, 'browser');
  assert.ok(seen[0].includes('tools.discover') && !seen[0].includes('browser.open'));
  assert.ok(seen[1].includes('browser.open') && !seen[1].includes('browser.eval'));
});

test('a reused skip receipt cannot suppress the first fresh command after an edit', () => {
  const run = id => ({ id, name: 'process.run', args: { command: 'node verify.mjs' } });
  const next = loop => new ToolLoop(READ_ONLY_TOOLS, loop.turn + 1, [...loop.recent.values()]);
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  assert.equal(first.take(run('before')), null);
  const edit = write('edit');
  assert.equal(first.take(edit), null);
  first.afterEffect(edit, { ok: true, sha256: 'new' }, 'old');
  const receipt = first.take(run('after'));
  assert.equal(receipt.code, 'DEDUPED_IN_BATCH');

  // Reusing the ID returns the stored skip receipt without starting a process.
  const replay = next(first);
  assert.equal(replay.take(run('after')), null);
  replay.afterEffect(run('after'), receipt);
  const fresh = next(replay);
  assert.equal(fresh.take(run('fresh')), null);
  fresh.afterEffect(run('fresh'), { ok: true, exitCode: 0 });
  assert.equal(fresh.take(run('dup')).code, 'DEDUPED_IN_BATCH');
  const repeated = next(fresh);
  assert.equal(repeated.take(run('again')).code, 'REPEAT_DETECTED');
  assert.equal(next(repeated).take(run('last')).error.code, 'CIRCUIT_BREAKER_TRIGGERED');
});

test('repeated IDs, errors and uncertain shell results retain the circuit breaker', () => {
  for (const [result, id] of [
    [{ ok: true, skipped: true, code: 'DEDUPED_IN_BATCH' }, 'a'],
    [{ ok: false, error: { code: 'OUTCOME_UNKNOWN' } }, 'b'],
    [{ ok: true, skipped: true, code: 'REPEAT_DETECTED' }, 'b'],
    [{ ok: true, exitCode: 1 }, 'b'],
  ]) {
    const cmd = { id: 'a', name: 'process.run', args: { command: 'node verify.mjs' } };
    const loop = new ToolLoop(READ_ONLY_TOOLS, 1);
    assert.equal(loop.take(cmd), null);
    loop.afterEffect(cmd, result);
    const second = new ToolLoop(READ_ONLY_TOOLS, 2, [...loop.recent.values()]);
    assert.equal(second.take({ ...cmd, id }).code, 'REPEAT_DETECTED');
  }
});

test('catalog autopilot carries the cycle boundary outside the system prefix', () => {
  const context = { task: { objective: 'One release per cycle.' }, history: [], tools: [] };
  const normal = catalogMessages(context);
  const scheduled = catalogMessages({ ...context, task: { ...context.task, autopilot: { active: true } } });
  assert.equal(scheduled[0].content, normal[0].content);
  assert.equal(normal[1].content, context.task.objective);
  assert.match(scheduled[1].content, /Only a new follow-up starts another cycle/);
});

test('a no-op write cannot erase a stall while a real edit still resets recovery', () => {
  const calls = [write('a')], observations = [{ callId: 'a', result: { ok: true } }];
  const run = afterSnapshotHash => evaluateTurnProgress({ noEvidenceTurns: 13, noArtifactTurns: 13 }, {
    calls, observations, beforeSnapshotHash: 'v1', afterSnapshotHash,
  });
  assert.equal(run('v1').state.noEvidenceTurns, 14);
  assert.equal(run('v2').state.noEvidenceTurns, 0);
  assert.equal(run('v2').madeArtifactProgress, true);
});

test('restart preserves uncertain steps until each one is reviewed without replay', async t => {
  const provider = scripted(final);
  const turn = t.mock.method(provider, 'turn');
  const { task, workspace, rt } = await fixture(t, provider);
  const { id } = task;
  rt.store.updateTask(id, current => ({ ...current, status: 'running' }));
  for (const callId of ['a', 'b']) rt.store.putOperation({
    id: id + ':' + callId, taskId: id, callId, name: 'process.run', args: { command: 'node --version' },
    status: 'outcome_unknown', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  await rt.close();
  const restarted = new Runtime({ dataDir: path.join(path.dirname(workspace), 'state'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  try {
    assert.equal(restarted.getTask(id).blocker.code, 'RESTART_RECONCILIATION');
    const mark = (callId, resolution) => restarted.resolveUnknownOperations(id, { operationId: id + ':' + callId, resolution });
    assert.equal(mark('a', 'succeeded').task.blocker.code, 'OUTCOME_UNKNOWN');
    assert.throws(() => mark('a', 'failed'), { code: 'REVIEW_STALE' });
    assert.equal(mark('b', 'failed').task.status, 'paused');
    assert.equal(restarted.getOperations(id).length, 2);
    assert.equal(turn.mock.callCount(), 0);
  } finally { await restarted.close(); }
});

test('changed denied arguments cannot spin forever, and successful work resets the streak', async t => {
  const denied = i => batch({ id: 'denied-' + i, name: 'repo.read', args: { path: 'private-' + i } });
  const provider = scripted(denied(1), denied(2), batch(read('fresh')), denied(3), denied(4), denied(5), final);
  const { rt, task, reads } = await fixture(t, provider);
  const turn = t.mock.method(provider, 'turn');
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxNoProgressTurns: 3 },
    permissionRules: [{ tool: 'repo.read', pattern: 'private-*', action: 'deny' }] }));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(turn.mock.callCount(), 7);
  assert.ok(turn.mock.calls.slice(0, -1).every(c => c.arguments[0].tools.length > 0));
  assert.equal(turn.mock.calls.at(-1).arguments[0].toolChoice, 'none');
  assert.equal(rt.getEvents(task.id).filter(e => e.data?.code === 'REPEATED_DENIAL').length, 1);
});

test('browser.eval polls across turns without tripping circuit breaker, and browser/server actions clear prior process.run', () => {
  // 1. browser.eval is a live poll: deduped within a batch, never tripped across turns.
  let recent = [];
  for (let turn = 1; turn <= 5; turn++) {
    const loop = new ToolLoop(READ_ONLY_TOOLS, turn, recent);
    const poll1 = { id: `eval-${turn}-a`, name: 'browser.eval', args: { expression: 'window.__recState' } };
    const poll2 = { id: `eval-${turn}-b`, name: 'browser.eval', args: { expression: 'window.__recState' } };
    assert.equal(loop.take(poll1), null);
    assert.equal(loop.take(poll2)?.code, 'DEDUPED_IN_BATCH');
    assert.equal(loop.tripped, null);
    recent = [...loop.recent.values()];
  }

  // 2. process.run is invalidated after a browser.eval / browser.act / process.start step.
  let loop1 = new ToolLoop(READ_ONLY_TOOLS, 1, []);
  const checkCmd = id => ({ id, name: 'process.run', args: { command: 'ls -la out.mp4' } });
  assert.equal(loop1.take(checkCmd('p1')), null);
  loop1.afterEffect(checkCmd('p1'), { ok: true, exitCode: 0 });
  const evalCall = { id: 'e1', name: 'browser.eval', args: { expression: 'exportVideo()' } };
  assert.equal(loop1.take(evalCall), null);
  loop1.afterEffect(evalCall, { ok: true, result: 'done' });
  const loop2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...loop1.recent.values()]);
  assert.equal(loop2.take(checkCmd('p2')), null);
});

test('status polls do not reset command protection, and browser actions invalidate earlier observations', () => {
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  const cmd = { id: 'c', name: 'process.run', args: {command:'npm test'} };
  first.take(cmd);
  for (const call of [
    {id:'poll', name:'browser.eval', args:{expression:'window.status'}},
    {id:'wait', name:'agent.wait', args:{}},
  ]) {
    first.take(call);
    first.afterEffect(call, {ok:true});
  }
  const next = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
  assert.equal(next.take({...cmd,id:'again'}).code, 'REPEAT_DETECTED');
  const snap = { id:'s', name:'browser.snapshot', args:{} };
  const action = { id:'a', name:'browser.eval', args:{expression:'button.click()'} };
  next.take(snap);
  assert.equal(next.take(action), null);
  assert.equal(next.take({...snap,id:'s2'}), null);
  const final = new ToolLoop(READ_ONLY_TOOLS, 3, [...next.recent.values()]);
  assert.equal(final.take({...action,id:'a2'}).code, 'REPEAT_DETECTED');
});

test('confirmed close/reopen and local reload expire stale preview actions between batches', () => {
  const url = 'http://127.0.0.1:5500/preview';
  const open = { id: 'open', name: 'browser.open', args: { url } };
  const close = { id: 'close', name: 'browser.close', args: {} };
  const click = { id: 'click', name: 'browser.act', args: { action: 'click', selector: '#preview' } };
  const reload = { id: 'reload', name: 'browser.act', args: { action: 'reload' } };
  for (const [step, result, fresh] of [
    [reload, { ok: true, url }, true],
    [reload, { ok: false, url }, false],
    [reload, { ok: true, url: 'http://127.0.0.1.example.org/preview' }, false],
    [reload, { ok: true, url: url + '/another' }, false],
    [close, { ok: true, closed: true }, true],
    [close, { ok: true, closed: false }, false],
  ]) {
    const first = new ToolLoop(READ_ONLY_TOOLS, 1);
    for (const call of [open, click, step]) {
      assert.equal(first.take(call), null);
      first.afterEffect(call, call === step ? result : { ok: true, url });
    }
    assert.equal(first.take({ ...click, id: 'duplicate' }).code, 'DEDUPED_IN_BATCH');
    const second = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
    if (step === close) {
      const reopen = { ...open, id: 'reopen' };
      assert.equal(second.take(reopen)?.code, fresh ? undefined : 'REPEAT_DETECTED');
      if (fresh) second.afterEffect(reopen, { ok: true, url });
    } else assert.equal(second.take({ ...reload, id: 'reload-again' }).code, 'REPEAT_DETECTED');
    assert.equal(second.take({ ...click, id: 'again' })?.code, fresh ? undefined : 'REPEAT_DETECTED');
    if (step === close && fresh) assert.equal(second.take({ ...close, id: 'close-again' }), null);
  }
});

test('local preview refresh preserves remote clicks, uncertain effects, submissions and arbitrary eval', () => {
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  const url = 'http://localhost:3000/';
  const guarded = [
    { id: 'remote', name: 'browser.act', args: { action: 'click', selector: '#remote' } },
    { id: 'failed', name: 'browser.act', args: { action: 'click', selector: '#failed' } },
    { id: 'submit', name: 'browser.act', args: { action: 'type', text: 'Hello', submit: true } },
    { id: 'js', name: 'browser.eval', args: { expression: 'document.querySelector("#send").click()' } },
    { id: 'assign', name: 'browser.eval', args: { expression: 'document.querySelector("#out").textContent = "changed"' } },
  ];
  for (const call of guarded) {
    first.take(call);
    first.afterEffect(call, { ok: call.id !== 'failed', url: call.id === 'remote' ? 'https://example.org/' : url });
  }
  const refresh = { id: 'refresh', name: 'browser.act', args: { action: 'reload' } };
  first.take(refresh);
  first.afterEffect(refresh, { ok: true, url });
  const second = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
  for (const call of guarded) assert.equal(second.take({ ...call, id: call.id + '-2' }).code, 'REPEAT_DETECTED');
});

test('literal DOM text can be read again after a click and unchanged polling still trips', () => {
  const poll = { id: 'text', name: 'browser.eval', args: { expression: 'document.querySelector("#result").textContent' } };
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  first.take(poll);
  first.afterEffect(poll, { ok: true });
  const click = { id: 'show', name: 'browser.act', args: { action: 'click', selector: '#show' } };
  first.take(click);
  first.afterEffect(click, { ok: true });
  const next = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
  const fresh = { ...poll, id: 'fresh' };
  assert.equal(next.take(fresh), null);
  next.afterEffect(fresh, { ok: true });
  const wait = { id: 'wait', name: 'browser.act', args: { action: 'wait' } };
  next.take(wait);
  next.afterEffect(wait, { ok: true });
  const again = new ToolLoop(READ_ONLY_TOOLS, 3, [...next.recent.values()]);
  assert.equal(again.take({ ...poll, id: 'again' }).code, 'REPEAT_DETECTED');
  const last = new ToolLoop(READ_ONLY_TOOLS, 4, [...again.recent.values()]);
  assert.equal(last.take({ ...poll, id: 'last' }).error.code, 'CIRCUIT_BREAKER_TRIGGERED');
});

test('navigating browser.open A -> B -> A is stateful and clears prior page evals while A -> A still dedupes', () => {
  const openA = { id: 'open-a1', name: 'browser.open', args: { url: 'https://example.org/a' } };
  const openB = { id: 'open-b1', name: 'browser.open', args: { url: 'https://example.org/b' } };
  const evalLen = { id: 'eval-1', name: 'browser.eval', args: { expression: 'document.body.innerText.slice(0, 100)' } };
  const t1 = new ToolLoop(READ_ONLY_TOOLS, 1);
  assert.equal(t1.take(openA), null);
  t1.afterEffect(openA, { ok: true, url: 'https://example.org/a' });
  assert.equal(t1.take(evalLen), null);
  t1.afterEffect(evalLen, { ok: true, url: 'https://example.org/a' });

  // Immediate repeat of A -> A still triggers REPEAT_DETECTED
  const tRepeat = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  assert.equal(tRepeat.take({ ...openA, id: 'open-a-dup' }).code, 'REPEAT_DETECTED');

  // Navigating to B invalidates A and prior page evals
  const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  assert.equal(t2.take(openB), null);
  t2.afterEffect(openB, { ok: true, url: 'https://example.org/b' });
  assert.equal(t2.take({ ...evalLen, id: 'eval-on-b' }), null);

  // Returning to A after visiting B succeeds without REPEAT_DETECTED or CIRCUIT_BREAKER_TRIGGERED
  const t3 = new ToolLoop(READ_ONLY_TOOLS, 3, [...t2.recent.values()]);
  assert.equal(t3.take({ ...openA, id: 'open-a-return' }), null);
});

test('linear unfiltered task.history pagination with advancing afterSeq is intercepted and trips circuit breaker', () => {
  const h = (id, afterSeq, query) => ({ id, name: 'task.history', args: { limit: 20, afterSeq, ...(query ? { query } : {}) } });
  const t1 = new ToolLoop(READ_ONLY_TOOLS, 1);
  assert.equal(t1.take(h('h1', 10442)), null);
  const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  assert.equal(t2.take(h('h2', 10454)), null);
  // 3rd unfiltered pagination is coached to use a query
  const t3 = new ToolLoop(READ_ONLY_TOOLS, 3, [...t2.recent.values()]);
  const coached = t3.take(h('h3', 10466));
  assert.equal(coached.code, 'HISTORY_PAGINATION_LIMIT');
  assert.equal(t3.tripped, null);
  // 4th unfiltered pagination trips circuit breaker
  const t4 = new ToolLoop(READ_ONLY_TOOLS, 4, [...t3.recent.values()]);
  const tripped = t4.take(h('h4', 10476));
  assert.equal(tripped.error.code, 'CIRCUIT_BREAKER_TRIGGERED');
  assert.ok(t4.tripped);
  // Targeted query calls remain allowed up to 4 within the window, and reset after a state-changing action
  const q1 = new ToolLoop(READ_ONLY_TOOLS, 1);
  assert.equal(q1.take(h('q1', 100, 'ssh')), null);
  const q2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...q1.recent.values()]);
  assert.equal(q2.take(h('q2', 200, 'spore')), null);
  const q3 = new ToolLoop(READ_ONLY_TOOLS, 3, [...q2.recent.values()]);
  assert.equal(q3.take(h('q3', 300, 'proxy')), null);
});

test('identical multi-command process.run batches cannot self-invalidate peer commands and are caught on turn 2', () => {
  const cmdA = id => ({ id, name: 'process.run', args: { command: 'python3 cli.py judge-saved --show' } });
  const cmdB = id => ({ id, name: 'process.run', args: { command: 'python3 cli.py mycelium control' } });
  const cmdC = id => ({ id, name: 'process.run', args: { command: 'python3 cli.py judge-saved --provider venice' } });

  // Turn 1: three distinct commands in one batch — peer commands must NOT erase each other
  const batch1 = [cmdA('a1'), cmdB('b1'), cmdC('c1')];
  const t1 = new ToolLoop(READ_ONLY_TOOLS, 1, [], batch1);
  for (const c of batch1) {
    assert.equal(t1.take(c), null);
    t1.afterEffect(c, { ok: true, exitCode: 0 });
  }

  // Turn 2: repeating the exact same batch immediately hits REPEAT_DETECTED on cmdA
  const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()], [cmdA('a2'), cmdB('b2'), cmdC('c2')]);
  assert.equal(t2.take(cmdA('a2'))?.code, 'REPEAT_DETECTED');
  assert.equal(t2.take(cmdB('b2'))?.code, 'REPEAT_DETECTED');
  assert.equal(t2.take(cmdC('c2'))?.code, 'REPEAT_DETECTED');

  // Turn 2 with a genuinely new command (e.g. npm install) STILL invalidates earlier-turn commands
  const t2Fix = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  const install = { id: 'inst', name: 'process.run', args: { command: 'npm install' } };
  assert.equal(t2Fix.take(install), null);
  t2Fix.afterEffect(install, { ok: true, exitCode: 0 });
  const t3 = new ToolLoop(READ_ONLY_TOOLS, 3, [...t2Fix.recent.values()]);
  assert.equal(t3.take(cmdA('a3')), null);
});

test('targeted history searches are never treated as paging, including after coaching', () => {
  const h = (id, query, afterSeq) => ({ id, name: 'task.history', args: { ...(query ? { query } : {}), ...(afterSeq === undefined ? {} : { afterSeq }) } });
  const loop = new ToolLoop(READ_ONLY_TOOLS, 1);
  assert.equal(loop.take(h('p1', '', 0)), null);
  assert.equal(loop.take(h('p2', '', 5)), null);
  assert.equal(loop.take(h('p3', '', 9)).code, 'HISTORY_PAGINATION_LIMIT');
  for (const query of ['auth', 'login', 'token', 'cookie', 'port', 'proxy']) assert.equal(loop.take(h(query, query)), null, query);
  assert.equal(loop.tripped, null);
  // The same search with only a new cursor is paging, with room for real multi-page results.
  for (const cursor of [1, 2, 3]) assert.equal(loop.take(h('a' + cursor, 'Auth ', cursor)), null);
  assert.equal(loop.take(h('a4', 'auth', 4)).code, 'HISTORY_PAGINATION_LIMIT');
  assert.equal(loop.take(h('a5', 'auth', 5)).error.code, 'CIRCUIT_BREAKER_TRIGGERED');
});

test('a parallel batch stops before the page over the limit, so finished reads cannot trip the breaker', () => {
  const page = i => ({ id: 'p' + i, name: 'task.history', args: { afterSeq: i } });
  const search = i => ({ id: 's' + i, name: 'task.history', args: { query: 'topic ' + i } });
  const loop = new ToolLoop(READ_ONLY_TOOLS, 1);
  const searches = [0, 1, 2, 3, 4, 5].map(search);
  assert.equal(loop.freshEnd(searches, 0, 6), 6);
  for (const call of searches) loop.take(call);
  assert.equal(loop.tripped, null);
  assert.equal(loop.freshEnd([page(0), page(1), page(2), page(3)], 0, 4), 2);
});

test('status commands may be repeated while they wait, other commands may not', () => {
  const again = command => {
    const call = id => ({ id, name: 'process.run', args: { command } });
    const first = new ToolLoop(new Set(), 1, []);
    first.take(call('a'), () => null);
    return new ToolLoop(new Set(), 2, [...first.recent.values()]).take(call('b'), () => ({ ok: true })) === null;
  };
  for (const command of ['gh run view 123', 'sleep 10 && gh pr checks 5', 'docker ps', 'tail -n 20 build.log', 'kubectl get pods -A', 'curl -s http://localhost:3000/health', 'date']) assert.equal(again(command), true, command);
  for (const command of ['npm test', 'tail a > b', 'date; rm x', 'docker rm x', 'gh pr merge 5', 'gh run view 1 && git push', 'curl -s https://example.com', 'curl -X POST http://localhost:3000/x', 'kubectl delete pod x', 'psql -c x', 'tail $(rm x)']) assert.equal(again(command), false, command);
});

test('only an exact command batch replay can reuse results predating a later command', () => {
  const shell = command => ({ name: 'process.run', args: { command } });
  const mcp = tool => ({ name: 'mcp.call', args: { server: 'fixture', tool, arguments: {} } });
  for (const [check, build] of [[shell('npm test'), shell('npm run build')],
    [mcp('get_status'), mcp('update_status')], [shell('npm test'), mcp('update_status')]]) {
    const calls = [check, build].map((c, i) => ({ ...c, id: 'a' + i }));
    const first = new ToolLoop(READ_ONLY_TOOLS, 1, [], calls);
    for (const c of calls) {
      assert.equal(first.take(c), null);
      first.afterEffect(c, { ok: true });
    }
    const recent = [...first.recent.values()];
    const again = calls.map((c, i) => ({ ...c, id: 'b' + i }));
    const replay = new ToolLoop(READ_ONLY_TOOLS, 2, recent, again);
    for (const c of again) assert.equal(replay.take(c)?.code, 'REPEAT_DETECTED');
    const third = new ToolLoop(READ_ONLY_TOOLS, 3, [...replay.recent.values()], again);
    assert.equal(third.take(again[0])?.error?.code, 'CIRCUIT_BREAKER_TRIGGERED');
    for (const changed of [[again[0]], [again[0], shell('npm run lint')]]) {
      const retry = new ToolLoop(READ_ONLY_TOOLS, 2, recent, changed);
      assert.equal(retry.take(again[0], () => assert.fail('stale result')), null);
    }
    const last = new ToolLoop(READ_ONLY_TOOLS, 2, recent, [again[1]]);
    assert.equal(last.take(again[1])?.code, 'REPEAT_DETECTED', 'protect the final side effect');
  }
});

test('localhost SPA interactive actions invalidate prior-turn form actions while keeping immediate and batch replays guarded', () => {
  const url = 'http://127.0.0.1:8667/index.html';
  const selectA = id => ({ id, name: 'browser.act', args: { action: 'click', ref: 'target-a' } });
  const selectB = id => ({ id, name: 'browser.act', args: { action: 'click', ref: 'target-b' } });
  const fillPrompt = id => ({ id, name: 'browser.act', args: { action: 'type', ref: 'goal-input', text: 'Run evaluation' } });
  const launch = id => ({ id, name: 'browser.act', args: { action: 'click', ref: 'launch-btn' } });

  // Turn 1: select target A, fill prompt, click Launch
  const t1 = new ToolLoop(READ_ONLY_TOOLS, 1);
  for (const c of [selectA('a1'), fillPrompt('p1'), launch('l1')]) {
    assert.equal(t1.take(c), null);
    t1.afterEffect(c, { ok: true, url });
  }

  // Immediate repeat of Launch without a distinct intervening action is still caught
  const immediate = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  assert.equal(immediate.take(launch('l-dup'))?.code, 'REPEAT_DETECTED');

  // Exact same-turn batch replay is still caught
  const batchReplay = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  assert.equal(batchReplay.take(selectA('a-dup'))?.code, 'REPEAT_DETECTED');
  assert.equal(batchReplay.take(fillPrompt('p-dup'))?.code, 'REPEAT_DETECTED');
  assert.equal(batchReplay.take(launch('l-dup2'))?.code, 'REPEAT_DETECTED');

  // Turn 2: selecting distinct target B on the same localhost SPA invalidates prior-turn prompt/launch
  const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
  const pickB = selectB('b1');
  assert.equal(t2.take(pickB), null);
  t2.afterEffect(pickB, { ok: true, url });
  const p2 = fillPrompt('p2');
  assert.equal(t2.take(p2), null);
  t2.afterEffect(p2, { ok: true, url });
  const l2 = launch('l2');
  assert.equal(t2.take(l2), null);
  t2.afterEffect(l2, { ok: true, url });
  assert.equal(t2.tripped, null);

  // Remote origins remain strictly guarded even after a distinct click
  const remoteUrl = 'https://example.org/app';
  const r1 = new ToolLoop(READ_ONLY_TOOLS, 1);
  assert.equal(r1.take(launch('rl1')), null);
  r1.afterEffect(launch('rl1'), { ok: true, url: remoteUrl });
  const r2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...r1.recent.values()]);
  assert.equal(r2.take(selectB('rb1')), null);
  r2.afterEffect(selectB('rb1'), { ok: true, url: remoteUrl });
  assert.equal(r2.take(launch('rl2'))?.code, 'REPEAT_DETECTED');
});

test('failing shell command repeated inside a changing multi-command batch trips the circuit breaker', () => {
  const show = (id, n) => ({ id, name: 'process.run', args: { command: `python3 cli.py show > .tmp/next${n}.json` } });
  const failExport = id => ({ id, name: 'process.run', args: { command: 'python3 cli.py export --dest launch/out.json' } });

  // Turn 1: sibling command succeeds, export fails with exitCode 2
  const b1 = [show('s1', 101), failExport('e1')];
  const t1 = new ToolLoop(READ_ONLY_TOOLS, 1, [], b1);
  assert.equal(t1.take(b1[0]), null);
  t1.afterEffect(b1[0], { ok: true, exitCode: 0 });
  assert.equal(t1.take(b1[1]), null);
  t1.afterEffect(b1[1], { ok: true, exitCode: 2, stderr: 'destination already exists' });

  // Turn 2: sibling command increments counter filename (next102.json), export repeats identically -> REPEAT_DETECTED
  const b2 = [show('s2', 102), failExport('e2')];
  const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()], b2);
  assert.equal(t2.take(b2[0]), null);
  t2.afterEffect(b2[0], { ok: true, exitCode: 0 });
  assert.equal(t2.take(b2[1])?.code, 'REPEAT_DETECTED');

  // Turn 3: sibling increments again (next103.json), export repeats a 3rd time -> CIRCUIT_BREAKER_TRIGGERED
  const b3 = [show('s3', 103), failExport('e3')];
  const t3 = new ToolLoop(READ_ONLY_TOOLS, 3, [...t2.recent.values()], b3);
  assert.equal(t3.take(b3[0]), null);
  t3.afterEffect(b3[0], { ok: true, exitCode: 0 });
  const tripped = t3.take(b3[1]);
  assert.equal(tripped?.error?.code, 'CIRCUIT_BREAKER_TRIGGERED');
  assert.ok(t3.tripped);

  // Intervening file edit clears the failed command so a real fix can retry cleanly
  const editCall = { id: 'w1', name: 'repo.delete', args: { path: 'launch/out.json' } };
  const t4 = new ToolLoop(READ_ONLY_TOOLS, 4, [...t2.recent.values()], [editCall, failExport('e4')]);
  assert.equal(t4.take(editCall), null);
  t4.afterEffect(editCall, { ok: true, deleted: true });
  assert.equal(t4.take(failExport('e4')), null);
});

test('two localhost buttons pressed in turn forever still trip the loop breaker', () => {
  const press = actions => {
    let recent = [], ran = 0;
    for (let turn = 1; turn <= 60; turn++) {
      const call = { id: 'c' + turn, name: 'browser.act', args: actions[turn % actions.length] };
      const loop = new ToolLoop(READ_ONLY_TOOLS, turn, recent, [call]);
      if (!loop.take(call, () => ({ ok: true }))) { ran += 1; loop.afterEffect(call, { ok: true, url: 'http://localhost:3000/' }, 'h'); }
      if (loop.tripped) return { turn, ran };
      recent = [...loop.recent.values()];
    }
    return { turn: null, ran };
  };
  const two = press([{ action: 'click', ref: 'e1' }, { action: 'click', ref: 'e2' }]);
  assert.ok(two.turn, 'the loop is stopped');
  assert.ok(two.ran >= 8 && two.ran <= 20, 'real use, such as adding several items, still works: ' + two.ran);
  assert.ok(press([{ action: 'click', ref: 'e1' }, { action: 'click', ref: 'e2' }, { action: 'type', ref: 'e3', text: 'a' }]).turn);
  assert.equal(press([{ action: 'click', ref: 'e1' }]).ran, 1);
});
