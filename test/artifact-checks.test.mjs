import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { evaluateTask } from '../src/evaluator.mjs';
import { validateChecks } from '../src/runner.mjs';
import { taskOutcome } from '../src/outcomes.mjs';
import { Runtime } from '../src/runtime.mjs';
import { buildNativeReplay } from '../src/native-replay.mjs';
import { TOOLS } from '../src/tool-schema.mjs';
import { catalogMessages, toolAliases, HttpProvider } from '../src/providers-http.mjs';
import { formatCompactTurnContext } from '../src/prompts.mjs';
import { computeCompletionLedger } from '../src/completion-ledger.mjs';
import { snapshotWorkspace } from '../src/broker.mjs';

const check = { name: 'Audit report', command: '@json report.json violationCount:integer decisions:array' };
const good = '{"decisions":[],"violationCount":13}';
const wrong = '{"decisions":[],"r8ViolationCount":13}';

async function fixture(t, close) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-artifact-')));
  t.after(async () => {
    // Windows keeps state.sqlite locked until the runtime closes.
    await close?.();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  return { workspace, checks: [check], contractVersion: 1, checksContractVersion: 1, execution: { enabled: false } };
}

test('ordinary JSON validation uses the saved file, independent of agent-authored tests, without a shell', async t => {
  const task = await fixture(t);
  const file = path.join(task.workspace, 'report.json');
  await fs.writeFile(path.join(task.workspace, 'test.js'), 'process.exit(0)');
  await fs.writeFile(file, wrong);
  const failure = await evaluateTask(task);
  assert.equal(failure.status, 'fail');
  assert.match(failure.checks[0].detail, /missing violationCount/i);
  assert.match(failure.checks[0].detail, /unexpected r8ViolationCount/i);
  await fs.writeFile(file, good);
  const pass = await evaluateTask(task);
  assert.equal(pass.status, 'pass');
  assert.notEqual(pass.snapshotHash, failure.snapshotHash);
  const verified = { ...task, verification: { ...pass, contractVersion: 1 } };
  const ledger = async () => computeCompletionLedger(verified, [], [], { snapshot: await snapshotWorkspace(task.workspace) });
  assert.equal((await ledger()).passedCheckEval, true);
  assert.equal((await ledger()).passedTestRun, false);
  await fs.writeFile(file, wrong);
  assert.equal((await ledger()).passedCheckEval, false);
  assert.equal((await evaluateTask({ ...task, contractVersion: 2 })).status, 'unknown');
});

test('invalid contracts cannot fall through to the shell', () => {
  for (const command of ['@json ../a.json count:integer', '@json /a.json a:number', '@json foo.json',
    '@json .git/file.json a:string', '@json report.json f:integer f:integer', '@json a.json x:unknown',
    '@json a.json x:string; echo hello', '@json a.json x:integer\ntrue']) {
    assert.throws(() => validateChecks([{ ...check, command }]), { code: 'INVALID_CHECKS' }, command);
  }
  assert.throws(() => validateChecks([{ ...check, command: '@json report.json count:integer\nother:boolean' }]), { code: 'INVALID_CHECKS' });
  assert.deepEqual(validateChecks([check, { name: 'test', command: 'npm test' }])[0], check);
});

test('missing, invalid, extra and mistyped results cannot pass or expose values', async t => {
  const task = await fixture(t);
  assert.equal((await evaluateTask(task)).status, 'fail');
  for (const content of ['null', '1', '[]', '{', '{"violationCount":1.5,"decisions":[]}',
    '{"violationCount":"private-value","decisions":[]}', '{"violationCount":0,"decisions":{}}',
    '{"decisions":[],"violationCount":3,"__proto__":"private-value"}']) {
    await fs.writeFile(path.join(task.workspace, 'report.json'), content);
    const result = await evaluateTask(task);
    assert.equal(result.status, 'fail');
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
  await fs.writeFile(path.join(task.workspace, 'report.json'), good + ' '.repeat(1024 * 1024));
  assert.equal((await evaluateTask(task)).status, 'unknown');
});

async function runTask(t, { repair = false, policy = {}, catalog = true } = {}) {
  let rt;
  const { workspace, checks } = await fixture(t, () => rt?.close());
  const contexts = [];
  const provider = { id: catalog ? 'venice-catalog:fixture' : 'fixture', directChat: catalog, capabilities: { nativeToolReplay: !catalog, tools: true },
    async turn(context) {
      contexts.push(context);
      const n = contexts.length;
      if (n === 1 || (repair && n === 3)) return { type: 'tool', calls: [{
        id: 'save-' + n, name: 'repo.write', args: { path: 'report.json', content: n === 1 ? wrong : good },
      }] };
      return { type: 'message', text: 'The audit is complete.', finish: 'done' };
    } };
  rt = new Runtime({ dataDir: path.join(workspace, '..', 'state'), evaluator: evaluateTask, providers: new Map([[provider.id, provider]]) });
  if (catalog) rt.catalog = { list: async () => ({}), get: id => id === provider.id ? provider : null };
  const task = await rt.createTask({ workspace, workspaceKind: 'conversation', objective: 'Save the audit in report.json.',
    providers: [provider.id], checks, permissionRules: [{ tool: 'repo.write', pattern: '*', action: 'allow' }],
    policy: { mode: 'adaptive', maxCalls: 10, maxAttempts: 4, learning: false, ...policy } });
  return { rt, contexts, done: await rt.run(task.id) };
}

for (const catalog of [true, false]) {
  test('repair ' + (catalog ? 'catalog' : 'ordinary') + ' result using the saved contract and fresh evidence', async t => {
    const { rt, contexts, done } = await runTask(t, { repair: true, catalog });
    assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
    assert.equal(done.completionKind, 'verified');
    assert.equal(done.recoveries, 1);
    assert.equal(contexts.length, 4);
    assert.ok(done.completionLedger.passedCheckEval);
    assert.equal(await fs.readFile(path.join(done.workspace, 'report.json'), 'utf8'), good);
    assert.ok(!rt.getOperations(done.id).some(op => op.customCommands));
    const compacted = { ...contexts[2], history: [], task: { ...contexts[2].task, workingSummary: { compactedBeforeSeq: 99 } } };
    const messages = catalogMessages(compacted, { enableTools: true });
    assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
    for (const wire of [messages[1].content, formatCompactTurnContext(compacted)]) {
      assert.match(wire, /violationCount:integer/);
      assert.match(wire, /unexpected r8ViolationCount/);
    }
  });
}

test('unchanged invalid file stops for review even when the agent claims success', async t => {
  const { done, contexts } = await runTask(t);
  assert.equal(done.status, 'waiting_input', JSON.stringify(done.blocker));
  assert.equal(done.blocker.code, 'ARTIFACT_MISMATCH');
  assert.equal(taskOutcome(done).label, 'Needs review');
  assert.equal(done.verification.status, 'fail');
  assert.match(done.blocker.message, /missing violationCount/);
  assert.equal(contexts.length, 3);
  assert.equal(done.recoveries, 1);
});

for (const policy of [{ mode: 'ask' }, { autoContinue: false }, { maxAttempts: 0 }, { maxCalls: 2 }]) {
  test('file repair respects ' + JSON.stringify(policy), async t => {
    const { contexts, done } = await runTask(t, { repair: true, policy });
    assert.equal(contexts.length, 2);
    assert.equal(done.recoveries, 0);
    assert.equal(done.status, policy.maxCalls ? 'paused_budget' : 'waiting_input');
  });
}

test('mixed checks still require the command grant and cannot borrow a file pass', async t => {
  const task = await fixture(t);
  await fs.writeFile(path.join(task.workspace, 'report.json'), good);
  task.checks.push({ name: 'Owner suite', command: 'npm test' });
  const result = await evaluateTask(task);
  assert.equal(result.checks[0].status, 'pass');
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 'EXECUTION_DENIED');
  assert.notEqual(result.evidenceKind, 'owner_artifact_checks');
});

test('a changed contract or wrong file digest invalidates a saved pass', async t => {
  const task = await fixture(t);
  await fs.writeFile(path.join(task.workspace, 'report.json'), good);
  const snapshot = await snapshotWorkspace(task.workspace);
  const verification = { ...await evaluateTask(task), contractVersion: 1 };
  const passed = current => computeCompletionLedger({ ...current, verification }, [], [], { snapshot }).passedCheckEval;
  assert.equal(passed(task), true);
  assert.equal(passed({ ...task, contractVersion: 2 }), false);
  assert.equal(passed({ ...task, checks: [{ ...check, command: '@json report.json total:number' }] }), false);
  verification.checks[0].artifactHash = 'wrong';
  assert.equal(passed(task), false);
});

test('restart retains the failed file fingerprint and an owner can still repair the file', async t => {
  const { rt, done, contexts } = await runTask(t, { catalog: false });
  const providers = rt.providers;
  await rt.close();
  const resumed = new Runtime({ dataDir: path.join(done.workspace, '..', 'state'), evaluator: evaluateTask, providers });
  try {
    await fs.writeFile(path.join(done.workspace, 'other.txt'), 'incidental edit');
    resumed.resume(done.id);
    const stalled = await resumed.run(done.id);
    assert.equal(stalled.status, 'waiting_input');
    assert.equal(stalled.recoveries, 1);
    assert.equal(contexts.length, 4);
    await fs.writeFile(path.join(done.workspace, 'report.json'), good);
    resumed.resume(done.id);
    const repaired = await resumed.run(done.id);
    assert.equal(repaired.completionKind, 'verified');
    assert.equal(contexts.at(-1).task.recoverySummary, null);
  } finally { await resumed.close(); }
});

test('native replay and catalog HTTP send the current file requirements and repair evidence', async t => {
  const { contexts } = await runTask(t, { repair: true, catalog: true });
  const ctx = contexts[2];
  const native = (await runTask(t, { repair: true, catalog: false })).contexts[2];
  assert.equal(native.nativePrefixStable, true);
  const replay = buildNativeReplay({
    protocol: 'openai-chat', providerId: native.task.providerId, aliases: toolAliases(TOOLS),
    formatUserContent: (_p, text) => text, context: native,
  });
  assert.ok(replay);
  assert.match(JSON.stringify(replay.messages), /violationCount:integer/);
  assert.match(JSON.stringify(replay.messages), /unexpected r8ViolationCount/);
  const scheduled = buildNativeReplay({
    protocol: 'openai-chat', providerId: native.task.providerId, aliases: toolAliases(TOOLS),
    formatUserContent: (_p, text) => text, context: { ...native, task: { ...native.task, autopilot: { active: true, turnsCompleted: 3 } } },
  });
  assert.deepEqual(scheduled.messages.slice(0, -1), replay.messages.slice(0, -1));
  assert.match(scheduled.messages.at(-1).content, /Autopilot cycle 4/);
  const http = new HttpProvider({ id: 'mock', baseUrl: 'https://fixture.example/v1', model: 'fixture' });
  t.after(() => http.close());
  const provider = http.catalogChoice({ id: ctx.task.providerId, label: 'Fixture', model: 'fixture', limit: 5000, supportsFunctionCalling: true });
  let request;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    request = JSON.parse(options.body);
    return Response.json({ choices: [{ message: { content: 'Reviewing the report.' }, finish_reason: 'stop' }] });
  });
  await provider.turn(ctx);
  assert.match(request.messages[1].content, /violationCount:integer/);
  assert.match(request.messages.at(-1).content, /unexpected r8ViolationCount/);
  assert.doesNotMatch(JSON.stringify(catalogMessages({ ...ctx, history: [], task: { ...ctx.task, contractVersion: 2 } })), /violationCount:integer/);
});

test('file presence checks share snapshot evidence with JSON without requiring a shell', async t => {
  const task = await fixture(t);
  task.checks.push({ name: 'Attachment', command: '@file reports/Audit summary.pdf' });
  await fs.writeFile(path.join(task.workspace, 'report.json'), good);
  const missing = await evaluateTask(task);
  assert.equal(missing.status, 'fail');
  assert.match(missing.checks[1].detail, /File missing/);
  await fs.mkdir(path.join(task.workspace, 'reports'));
  const file = path.join(task.workspace, 'reports', 'Audit summary.pdf');
  await fs.writeFile(file, Buffer.from([0, 22, 255]));
  const pass = await evaluateTask(task);
  assert.equal(pass.status, 'pass');
  assert.equal(pass.executionBoundary, 'workspace-snapshot');
  assert.equal(pass.checks[1].kind, 'file');
  const ledger = async () => computeCompletionLedger({ ...task, verification: { ...pass, contractVersion: 1 } },
    [], [], { snapshot: await snapshotWorkspace(task.workspace) });
  assert.equal((await ledger()).passedCheckEval, true);
  await fs.writeFile(file, 'updated');
  assert.equal((await ledger()).passedCheckEval, false);
});

test('malformed file references are rejected before command dispatch', () => {
  for (const command of ['@file', '@file ../x', '@file .git/info', '@file /tmp/x', '@file a\nb', '@file a; echo b', '@file a/../b']) {
    assert.throws(() => validateChecks([{ ...check, command }]), { code: 'INVALID_CHECKS' }, command);
  }
});
