import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { HttpProvider, decisionSchema, toolAliases, extractTextToolCalls, catalogMessages } from '../src/providers-http.mjs';
import { assertToolCallBatch, MAX_TOOL_CALLS_PER_RESPONSE, MAX_TOOL_BATCH_REPAIRS } from '../src/tool-batch.mjs';
import { compileInstructions, buildToolPlaybook } from '../src/prompts.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createSubagentSession, driveSubagentSession } from '../src/subagents.mjs';

const tools = [{ name: 'repo.write', description: 'Write a file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } }];
const alias = toolAliases(tools).forward.get('repo.write');
const calls = n => Array.from({ length: n }, (_, i) => ({ id: `call-${i}`, name: 'repo.write', args: { path: `file-${i}.txt`, content: String(i) } }));
const wireCalls = batch => batch.map(c => ({ id: c.id, type: 'function', function: { name: alias, arguments: JSON.stringify(c.args) } }));
const chat = (batch, content = 'Working on the files.') => ({ choices: [{ message: { content, ...(batch ? { tool_calls: wireCalls(batch) } : {}) }, finish_reason: batch ? 'tool_calls' : 'stop' }] });
const context = { task: { objective: 'Write the numbered files.', constraints: [] }, files: [], history: [], tools };

const MAX = MAX_TOOL_CALLS_PER_RESPONSE;
const OVER = MAX + 1;
const HALF = MAX / 2;

test('tool batch contract distinguishes malformed input and advertises the actual ceiling', () => {
  assert.doesNotThrow(() => assertToolCallBatch(calls(MAX)));
  assert.throws(() => assertToolCallBatch(null), { code: 'tool_protocol', message: 'Tool calls must be an array.' });
  assert.throws(() => assertToolCallBatch(calls(OVER)), { code: 'TOOL_BATCH_LIMIT', receivedCalls: OVER, maxCalls: MAX });
  assert.equal(decisionSchema(tools).properties.calls.maxItems, MAX);
  assert.equal(decisionSchema([]).properties.calls.maxItems, 0);
  assert.match(compileInstructions(context), new RegExp(`at most ${MAX} tool calls in one reply`));
  assert.match(buildToolPlaybook(['repo.write'], { transparency: { prompts: { toolPlaybook: '' } } }), new RegExp(`at most ${MAX}`));
  const xml = `<tool_call>${JSON.stringify(calls(OVER))}</tool_call>`;
  assert.throws(() => extractTextToolCalls(xml, toolAliases(tools), tools), { code: 'TOOL_BATCH_LIMIT' });
});

for (const protocol of ['openai-chat', 'openai-responses', 'anthropic']) {
  test(`${protocol} preserves ${MAX} calls and rejects all of a ${OVER}-call response`, async t => {
    let size = MAX;
    const provider = new HttpProvider({ id: 'fixture', protocol, baseUrl: 'https://fixture.example/v1', model: 'fixture' });
    t.after(() => provider.close());
    t.mock.method(globalThis, 'fetch', async () => {
      const batch = calls(size);
      if (protocol === 'anthropic') return Response.json({ content: batch.map(c => ({ type: 'tool_use', id: c.id, name: alias, input: c.args })), stop_reason: 'tool_use' });
      if (protocol === 'openai-responses') return Response.json({ status: 'completed', output: batch.map(c => ({ type: 'function_call', call_id: c.id, name: alias, arguments: JSON.stringify(c.args) })) });
      return Response.json(chat(batch));
    });
    assert.deepEqual((await provider.turn(context)).calls, calls(MAX));
    size = OVER;
    await assert.rejects(provider.turn(context), { code: 'TOOL_BATCH_LIMIT', receivedCalls: OVER });
  });
}

test('completed SSE tool batches and local text fallback propagate batch-limit errors', async t => {
  const provider = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model: 'fixture', tier: 'local' });
  t.after(() => provider.close());
  let textMode = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (textMode) return Response.json(chat(null, `<tool_call>${JSON.stringify(calls(OVER))}</tool_call>`));
    const event = { choices: [{ delta: { tool_calls: wireCalls(calls(OVER)).map((c, index) => ({ ...c, index })) }, finish_reason: 'tool_calls' }] };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  await assert.rejects(provider.turn(context, { onDelta() {} }), { code: 'TOOL_BATCH_LIMIT' });
  textMode = true;
  await assert.rejects(provider.turn(context), { code: 'TOOL_BATCH_LIMIT' });
});

async function fixture(t, provider, options = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-batch-repair-')));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  const alternate = { id: 'unused-backup', async turn() { throw new Error('Batch repair must not switch models.'); } };
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([[provider.id, provider], [alternate.id, alternate]]) });
  if (provider.id.startsWith('venice-catalog:')) rt.catalog = { list: async () => ({}), get: id => id === provider.id ? provider : null };
  t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const task = await rt.createTask({ objective: `Write all ${OVER} numbered files, preserving every file.`, workspace, workspaceKind: 'conversation',
    providers: [provider.id], permissionRules: [{ tool: 'repo.write', pattern: '*', action: options.askWrite ? 'ask' : 'allow' }],
    policy: { mode: 'adaptive', maxCalls: 20, maxAttempts: 12, learning: false, ...options.policy } });
  return { rt, task, workspace, dir };
}

for (const catalog of [false, true]) {
  test(`${catalog ? 'catalog' : 'ordinary'} HTTP runtime repairs with the same model and executes all ${OVER} requested writes exactly once`, async t => {
    const base = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model: 'fixture' });
    const provider = catalog ? base.catalogChoice({ id: 'venice-catalog:fixture', label: 'Fixture', model: 'fixture', limit: 5000, supportsFunctionCalling: true }) : base;
    t.after(() => base.close());
    const { rt, task, workspace } = await fixture(t, provider);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 2) {
        assert.deepEqual(await fs.readdir(workspace), [], 'Rejected batch must execute no prefix');
        assert.equal(rt.getOperations(task.id).length, 0);
        assert.match(JSON.stringify(requests.at(-1)), new RegExp(`Return at most ${HALF} tool calls now`));
      }
      if (requests.length === 3) {
        assert.equal(rt.getTask(task.id).lastIncident, null, 'A valid batch clears stale repair instructions');
        if (catalog) assert.ok(!requests.at(-1).messages.some(msg => msg.content?.includes('[Tool batch repair]')));
      }
      const batch = requests.length === 1 ? calls(OVER) : requests.length === 2 ? calls(OVER).slice(0, HALF)
        : requests.length === 3 ? calls(OVER).slice(HALF, MAX) : requests.length === 4 ? calls(OVER).slice(MAX) : null;
      return Response.json(chat(batch, batch ? 'I will write these files.' : `All ${OVER} numbered files are written.`));
    });
    const done = await rt.run(task.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.recoveries, 1);
    assert.equal(requests.length, 5);
    assert.equal(done.providerId, provider.id);
    assert.equal(rt.getEvents(task.id).filter(e => e.type === 'model.switched').length, 0);
    assert.equal(rt.getOperations(task.id).filter(op => op.status === 'succeeded').length, OVER);
    for (let i = 0; i < OVER; i++) assert.equal(await fs.readFile(path.join(workspace, `file-${i}.txt`), 'utf8'), String(i));
    // A rejected batch must never be replayed as an executed native assistant/tool turn.
    assert.ok(!requests.some(req => req.messages?.some(msg => msg.tool_calls?.length > MAX)));
    if (catalog) assert.equal(requests[0].messages[0].content, requests[1].messages[0].content, 'Repair instructions belong in the volatile tail');
  });
}

test('raw provider batches get bounded repair retries, including after restart', async t => {
  let turns = 0;
  const provider = { id: 'raw-fixture', async turn(context) {
    turns++;
    if (turns === 2) assert.match(context.task.recoverySummary.message, new RegExp(`at most ${HALF}`));
    if (turns === 3) assert.match(context.task.recoverySummary.message, new RegExp(`at most ${HALF / 2}`));
    return { type: 'tool', calls: calls(OVER) };
  } };
  const { rt, task, workspace, dir } = await fixture(t, provider);
  const done = await rt.run(task.id);
  assert.equal(turns, MAX_TOOL_BATCH_REPAIRS + 1);
  assert.equal(done.status, 'waiting_input');
  assert.equal(done.blocker.code, 'TOOL_BATCH_LIMIT');
  assert.equal(done.recoveries, MAX_TOOL_BATCH_REPAIRS);
  assert.equal(rt.getOperations(task.id).length, 0);
  assert.deepEqual(await fs.readdir(workspace), []);
  await rt.close();
  const resumed = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([[provider.id, provider]]) });
  try {
    resumed.resume(task.id);
    await resumed.run(task.id);
    assert.equal(turns, MAX_TOOL_BATCH_REPAIRS + 2, 'Resume cannot reset the per-contract repair cap');
    assert.equal(resumed.getTask(task.id).recoveries, MAX_TOOL_BATCH_REPAIRS);
  } finally { await resumed.close(); }
});

for (const policy of [{ mode: 'ask' }, { autoContinue: false }, { maxAttempts: 0 }, { maxCalls: 1 }]) {
  test(`batch repair respects policy ${JSON.stringify(policy)}`, async t => {
    let turns = 0;
    const provider = { id: 'bounded', async turn() { turns++; return { type: 'tool', calls: calls(OVER) }; } };
    const { rt, task } = await fixture(t, provider, { policy });
    await rt.run(task.id);
    assert.equal(turns, 1);
    assert.equal(rt.getTask(task.id).recoveries, 0);
    assert.equal(rt.getOperations(task.id).length, 0);
  });
}

test('a repaired batch still pauses at the original approval boundary', async t => {
  let turns = 0;
  const provider = { id: 'approval-fixture', async turn() { return { type: 'tool', calls: calls(++turns === 1 ? OVER : 1) }; } };
  const { rt, task, workspace } = await fixture(t, provider, { askWrite: true });
  const done = await rt.run(task.id);
  assert.equal(turns, 2);
  assert.equal(done.status, 'paused');
  assert.equal(done.blocker.code, 'APPROVAL_REQUIRED');
  assert.equal(done.pendingApproval.callId, 'call-0');
  assert.deepEqual(await fs.readdir(workspace), []);
});

test('catalog recovery guidance is included without mutating the static system prefix', () => {
  const before = catalogMessages(context, { enableTools: true });
  const after = catalogMessages({ ...context, task: { ...context.task, recoverySummary: { code: 'TOOL_BATCH_LIMIT', message: `Return at most ${HALF} tool calls now.` } } }, { enableTools: true });
  assert.equal(before[0].content, after[0].content);
  assert.match(after.at(-1).content, new RegExp(`Tool batch repair.*\\nReturn at most ${HALF}`));
  const fast = catalogMessages({ ...context, task: { ...context.task, objective: 'Hi', effort: 'fast' } }, { enableTools: true });
  assert.match(fast[0].content, new RegExp(`at most ${MAX} tool calls in one reply`));
});

test('malformed native and catalog batches report the shape error rather than a size limit or success', async t => {
  const base = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model: 'fixture' });
  const catalog = base.catalogChoice({ id: 'venice-catalog:fixture', label: 'Fixture', model: 'fixture', limit: 5000, supportsFunctionCalling: true });
  t.after(() => base.close());
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'Working.', tool_calls: {} }, finish_reason: 'tool_calls' }] }));
  await assert.rejects(base.turn(context), { code: 'tool_protocol', message: 'Tool calls must be an array.' });
  const result = await catalog.turn(context);
  assert.equal(result.type, 'error');
  assert.equal(result.code, 'tool_protocol');
  assert.equal(result.message, 'Tool calls must be an array.');
});

test('batch repair respects interruption, queued owner input, unresolved effects and shared recovery budget', async t => {
  const provider = { id: 'guard-fixture', async turn() { throw new Error('No dispatch expected'); } };
  const { rt, task } = await fixture(t, provider);
  const incident = { code: 'TOOL_BATCH_LIMIT', receivedCalls: OVER, message: 'Too many calls.' };
  rt.store.updateTask(task.id, state => ({ ...state, status: 'running' }));
  const controller = new AbortController(); controller.abort();
  await rt._recover(task.id, task.epoch, incident, controller.signal);
  assert.equal(rt.getTask(task.id).recoveries, 0);
  rt.store.updateTask(task.id, state => ({ ...state, pendingMessages: [{ id: 'owner', message: 'Change direction' }] }));
  await rt._recover(task.id, task.epoch, incident);
  assert.equal(rt.getTask(task.id).recoveries, 0);
  assert.equal(rt.getTask(task.id).status, 'running');
  rt.store.updateTask(task.id, state => ({ ...state, pendingMessages: [] }));
  const originalGetOperations = rt.getOperations.bind(rt);
  rt.getOperations = () => [{ status: 'prepared' }];
  await rt._recover(task.id, task.epoch, incident);
  assert.equal(rt.getTask(task.id).blocker.code, 'OUTCOME_UNKNOWN');
  assert.equal(rt.getTask(task.id).recoveries, 0);
  rt.getOperations = originalGetOperations;
  rt.store.updateTask(task.id, state => ({ ...state, status: 'running' }));
  rt.crew.reserveRecovery = () => false;
  await rt._recover(task.id, task.epoch, incident);
  assert.equal(rt.getTask(task.id).blocker.code, 'CREW_BUDGET');
  assert.equal(rt.getTask(task.id).recoveries, 0);
});

for (const keepsOversizing of [false, true]) {
  test(`subagent repairs on the same model with a shared budget (repeated oversize: ${keepsOversizing})`, async t => {
    let turns = 0;
    const provider = { id: 'worker-batch-fixture', async turn(context) {
      turns++;
      if (turns === 2) assert.match(context.task.recoverySummary.message, new RegExp(`at most ${HALF}`));
      if (turns === 3) assert.match(context.task.recoverySummary.message, new RegExp(`at most ${HALF / 2}`));
      return turns === 1 || keepsOversizing
        ? { type: 'tool', calls: calls(OVER).map(c => ({ ...c, name: 'repo.read', args: { path: c.args.path } })) }
        : { type: 'message', text: 'Inspection completed.', finish: 'done' };
    } };
    const { rt, task } = await fixture(t, provider);
    const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'explore', prompt: 'Inspect the workspace', mode: 'read_only', workerId: 'batch-worker' });
    session.providerChain.push({ id: 'must-not-switch', async turn() { throw new Error('Unexpected provider switch'); } });
    const result = await driveSubagentSession(session, { runtime: rt, parentTask: task, maxTurns: MAX_TOOL_BATCH_REPAIRS + 4 });
    assert.equal(turns, keepsOversizing ? MAX_TOOL_BATCH_REPAIRS + 1 : 2);
    assert.equal(result.ok, !keepsOversizing);
    assert.equal(session.providerId, provider.id);
    assert.equal(rt.getTask(task.id).calls, turns);
    assert.equal(rt.getTask(task.id).recoveries, keepsOversizing ? MAX_TOOL_BATCH_REPAIRS : 1);
    assert.equal(session.history.filter(e => e.type === 'tool.completed').length, 0);
    if (keepsOversizing) assert.equal(result.error.code, 'TOOL_BATCH_LIMIT');
  });
}
