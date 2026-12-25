// Offline macOS/Linux smoke. Only disposable stand-ins receive the CLI prompts.
// Run with node --import ./test/helpers/isolated-home.mjs bench/smoke-conclave-adapters.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Runtime } from '../src/runtime.mjs';
import { CodexProvider, ClaudeCodeProvider } from '../src/providers-cli.mjs';
import { snapshotWorkspace } from '../src/broker.mjs';

// Each executable reads only stdin, checks the planner restrictions and emits
// the corresponding protocol. Pause the reviewer, restart, then steer its next turn.
function fixture() {
  const fs = require('node:fs');
  const input = fs.readFileSync(0, 'utf8');
  const claude = process.argv.includes('--print');
  const structured = process.argv.includes('--json-schema') || process.argv.includes('--output-schema');
  if (claude && (!process.argv.includes('--tools') || process.argv[process.argv.indexOf('--tools') + 1] !== '')) process.exit(20);
  if (!claude && !process.argv.includes('read-only')) process.exit(21);
  const provider = claude ? 'claude' : 'codex';
  let text, edit = false;
  if (structured && input.includes('CREW_FILE_')) {
    const owner = input.includes('CREW_FILE_claude') ? 'claude' : 'codex';
    if (provider === owner) {
      const marker = __dirname + '/edit-' + owner;
      if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, 'ok');
        edit = true;
      }
      text = 'Updated title.txt';
    } else {
      const paused = __dirname + '/pause-' + owner;
      const resumed = __dirname + '/resumed-' + owner;
      if (!fs.existsSync(resumed)) {
        fs.writeFileSync(fs.existsSync(paused) ? resumed : paused, 'waiting');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
        process.exit(23);
      }
      if (!input.includes('REVIEW_THE_TITLE')) process.exit(24);
      fs.writeFileSync(__dirname + '/received-' + owner, provider);
      text = '{"verdict":"approve","findings":[]}';
    }
  } else if (structured && input.includes('AFTER_RESTART')) {
    if (!input.includes('VERIFY_FOLLOW_UP') || !input.includes('RECHECKED_REPORT') || !input.includes('REF_REPORT')) process.exit(25);
    text = 'RECHECKED_REPORT: earlier conversation restored.';
  } else if (structured && input.includes('VERIFY_FOLLOW_UP') && input.includes('REF_REPORT') && input.includes('REF_PLANNED')) {
    text = 'RECHECKED_REPORT: quantity times price confirmed. Checks NOT RUN.';
  } else if (!structured && input.includes('RECHECKED_REPORT') && input.includes('REF_PLANNED')) {
    text = 'RECHECKED_DELIVERED. Checks NOT RUN.';
  } else if (structured && input.includes('You are the team lead.')) {
    text = 'Specialist 1: check the quantity and unit price in the evidence. REF_PLANNED';
  } else if (structured && input.includes('You are Specialist 1.') && input.includes('REF_PLANNED')) {
    text = 'REF_REPORT: quantity times price. Checks NOT RUN.';
  } else if (!structured && input.includes('REF_REPORT') && input.includes('REF_PLANNED')) {
    text = 'FIXTURE_DELIVERED. Checks NOT RUN.';
  } else process.exit(22);

  const value = edit
    ? { type: 'tool', text: '', finish: 'continue', calls: [{ id: 'edit', name: 'repo.write', arguments: JSON.stringify({ path: 'title.txt', content: 'Welcome' }) }] }
    : { type: 'message', text, finish: 'done', calls: [] };
  console.log(JSON.stringify(claude
    ? { type: 'result', subtype: 'success', result: text, structured_output: value }
    : { type: 'item.completed', item: { type: 'agent_message', text: structured ? JSON.stringify(value) : text } }));
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'conclave-adapters-'));
const binary = path.join(dir, 'fixture.cjs');
const environment = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir };
async function evaluator(task) {
  const { snapshotHash } = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
  const status = (await fs.readFile(path.join(task.workspace, 'title.txt'), 'utf8')) === 'Welcome' ? 'pass' : 'fail';
  return { status, snapshotHash, checks: [{ name: 'Title', status }] };
}
function createRuntime() {
  const providers = new Map([['codex', CodexProvider], ['claude', ClaudeCodeProvider]].map(([id, Provider]) =>
    [id, new Provider({ id, label: id, binary, environment, timeoutMs: 15000 })]));
  return new Runtime({ evaluator, dataDir: path.join(dir, 'state'), providers, startScheduler: false });
}

let runtime;
try {
  await fs.writeFile(binary, `#!${process.execPath}\n(${fixture.toString()})();\n`, { mode: 0o700 });
  runtime = createRuntime();
  for (const [lead, worker] of [['codex', 'claude'], ['claude', 'codex']]) {
    const workspace = path.join(dir, lead);
    await fs.mkdir(workspace);
    const t = await runtime.createTask({ workspace, workspaceKind: 'conversation', providers: [worker, lead],
      objective: 'Test fixture', effort: 'fast', policy: { mode: 'ask', maxCalls: 6, maxAttempts: 0, learning: false }, execution: { enabled: false } });
    runtime.store.updateTask(t.id, task => { task.status = 'waiting_input'; return task; });
    const result = await runtime.startConclaveRun(t.id, {
      mission: 'Assess a sample invoice for a math error.', workflowId: 'lead-team', specialistCount: 1,
      workflowAssignments: { lead, 'specialist-1': worker },
    }).promise;
    const cs = runtime.getTask(t.id).conclaveState;
    assert.equal(result.outcome, 'succeeded');
    assert.deepEqual(cs.blackboard.map(x => x.providerId), [lead, worker]);
    assert.equal(cs.synthesisProviderId, lead);
    assert.match(result.text, /FIXTURE_DELIVERED/);
    const edit = await runtime.resumeConclaveRun(t.id, {
      runId: cs.runId, revision: 0, action: 'followup', workerId: cs.blackboard[1].workerId, message: 'VERIFY_FOLLOW_UP',
    }).promise;
    assert.match(edit.text, /RECHECKED_REPORT/);
    assert.equal(runtime.getTask(t.id).calls, 4);
    await runtime.close();
    runtime = createRuntime();
    const continuation = await runtime.resumeConclaveRun(t.id, {
      runId: cs.runId, revision: 1, action: 'followup', workerId: edit.blackboard[1].workerId, message: 'AFTER_RESTART',
    }).promise;
    assert.match(continuation.text, /earlier conversation restored/);
    const finish = await runtime.resumeConclaveRun(t.id, { runId: cs.runId, revision: 2, action: 'synthesize' }).promise;
    assert.match(finish.text, /RECHECKED_DELIVERED/);
    assert.equal(runtime.getTask(t.id).calls, 6);
    console.log('PASS', lead, '→', worker, '→', lead, 'including follow-up, persisted conversation across restart and synthesis');

    const project = path.join(dir, 'project-' + lead);
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'title.txt'), 'Hello');
    const { id } = await runtime.createTask({ workspace: project, objective: 'CREW_FILE_' + lead + ' Change title.txt to Welcome.',
      providers: [worker, lead], acceptance: { checkType: 'fixture' },
      permissionRules: [{ tool: 'repo.write', action: 'allow' }], policy: { maxCalls: 14, learning: false } });
    runtime.store.updateTask(id, task => { task.status = 'waiting_input'; return task; });
    const setup = runtime.crew.options(id);
    assert.equal(setup.reason, '');
    await runtime.crew.start(id, { contract: setup.contract, assignments: { solver: lead, challenger: worker } });
    const initial = runtime.crew.jobs.get(id);
    async function waitForMarker(prefix) {
      const marker = path.join(dir, prefix + lead);
      for (let i = 0; i < 160 && !await fs.stat(marker).catch(() => null); i++) await delay(40);
      await fs.access(marker);
    }
    await waitForMarker('pause-');
    const before = runtime.crew.summary(id);
    assert.equal(before.phase, 'challenger');
    assert.equal(before.workers[0].status, 'completed');
    runtime.crew.pause(id);
    await initial.promise;
    assert.equal(runtime.crew.summary(id).status, 'paused');
    await runtime.close();
    runtime = createRuntime();
    assert.equal(runtime.crew.summary(id).status, 'paused');
    await runtime.crew.resume(id);
    const resumed = runtime.crew.jobs.get(id).promise;
    await waitForMarker('resumed-');
    const reviewerId = before.workers[1].taskId;
    const receipt = await runtime.queueWorkerSteer(id, reviewerId, 'REVIEW_THE_TITLE');
    assert.equal(receipt.state, 'queued');
    await resumed;
    assert.equal(await fs.readFile(path.join(dir, 'received-' + lead), 'utf8'), worker);
    assert.equal(runtime.getConclaveState(id).workers.find(w => w.workerId === reviewerId).steerState, 'applied');
    const after = runtime.crew.summary(id);
    assert.equal(after.status, 'ready', JSON.stringify(after.error));
    assert.equal(after.workers[0].taskId, before.workers[0].taskId);
    assert.equal(after.workers[0].calls, before.workers[0].calls);
    assert.equal(after.workers[1].taskId, before.workers[1].taskId);
    assert.equal(after.deadlineAt, before.deadlineAt);
    assert.equal(after.maxCalls, before.maxCalls);
    assert.deepEqual(after.workers.map(w => w.providerId), [lead, worker, null]);
    assert.equal((await runtime.crew.candidate(id)).files[0].after, 'Welcome');
    assert.equal(await fs.readFile(path.join(project, 'title.txt'), 'utf8'), 'Hello');
    console.log('PASS', lead, '→', worker, 'coding crew with runtime restart, targeted reviewer steering and independent checks');
  }
} finally {
  await runtime?.close();
  await fs.rm(dir, { recursive: true, force: true });
}
