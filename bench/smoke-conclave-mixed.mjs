// Opt-in, two already-running model servers. No downloads or cloud credentials.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Runtime } from '../src/runtime.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { isLoopbackUrl } from '../src/privacy.mjs';

const settings = ['', '_B'].map(suffix => {
  const baseUrl = process.env['CONCLAVE_MODEL_URL' + suffix];
  const model = process.env['CONCLAVE_MODEL' + suffix];
  if (!baseUrl || !isLoopbackUrl(baseUrl) || !model) {
    throw new Error('Set CONCLAVE_MODEL_URL and CONCLAVE_MODEL, plus the corresponding _B variables, for two loopback models.');
  }
  return { baseUrl, model };
});
assert.notDeepEqual(settings[0], settings[1], 'Select two different models or endpoints.');
const ids = ['local:smoke-a', 'local:smoke-b'];
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'conclave-mixed-'));
let runtime;
let onTurn;
const calls = [];
function open() {
  const providers = new Map(ids.map((id, index) => {
    const provider = new HttpProvider({ id, ...settings[index], tier: 'local', timeoutMs: 120000,
      contextWindow: 32768, maxOutputTokens: 2048, maxOutputTokensCeiling: 2048 });
    for (const method of ['turn', 'draft']) {
      const original = provider[method].bind(provider);
      provider[method] = async (...args) => {
        const start = Date.now();
        const pending = original(...args);
        calls.push({ id, method });
        if (method === 'turn') onTurn?.(id);
        try { return await pending; }
        finally { console.log(id, method, Date.now() - start, 'ms'); }
      };
    }
    return [id, provider];
  }));
  const rt = new Runtime({ providers, dataDir: path.join(dir, 'state'), startScheduler: false, outboundSecrets: () => [] });
  rt.updatePrivacy({ localOnly: true });
  return rt;
}

async function exercise(lead, worker) {
  const workspace = path.join(dir, lead.slice(-1));
  await fs.mkdir(workspace);
  const { id } = await runtime.createTask({ workspace, workspaceKind: 'conversation', providers: [worker, lead],
    objective: 'Audit a sample packing slip.', effort: 'fast', generation: { temperature: 0 },
    permissionRules: [{ tool: '*', action: 'deny' }],
    policy: { mode: 'ask', maxCalls: 12, maxAttempts: 0, learning: false, autoContinue: false }, execution: { enabled: false } });
  runtime.store.updateTask(id, task => { task.status = 'waiting_input'; task.conclaveState = { autonomy: 'sovereign' }; return task; });
  const state = () => runtime.getTask(id).conclaveState;
  const report = role => state().blackboard.find(e => e.role === role);
  const version = () => ({ runId: state().runId, revision: state().revision || 0 });
  const first = 'specialist-1', second = 'specialist-2';
  const edit = (action, message, targetWorkerId) => runtime.resumeConclaveRun(id, {
    ...version(), action, workerId: report(first).workerId, message, targetWorkerId,
  }).promise;

  const started = Promise.withResolvers();
  onTurn = providerId => { if (providerId === worker) started.resolve(); };
  const run = runtime.startConclaveRun(id, {
    mission: 'A packing slip has 7 boxes of 9 parts plus 4 loose parts. Report the total number of parts in digits. All roles use at most two sentences. All information is here. No tools or files.',
    workflowId: 'lead-team', specialistCount: 2, workflowAssignments: { lead, [first]: worker, [second]: lead },
  }).promise;
  await Promise.race([started.promise, run.then(() => assert.fail('Missing specialist call'))]);
  onTurn = null;
  await delay(250);
  const live = runtime.getConclaveState(id).workers.find(w => w.canPause && w.role === first);
  assert.ok(live, 'Expected a live first specialist');
  const pause = { ...version(), workerId: live.workerId, action: 'pause' };
  assert.throws(() => runtime.controlTeamWorker(id, { ...pause, runId: 'stale' }), { code: 'CONCLAVE_STALE' });
  runtime.controlTeamWorker(id, pause);
  await run;
  assert.ok(report(first).paused);
  assert.equal(report(second).ok, true);
  assert.equal(report(second).providerId, lead);
  const sibling = report(second).workerId;
  const before = calls.length;
  await runtime.close();
  runtime = open();
  await edit('resume');
  assert.equal(report(first).providerId, worker);
  assert.equal(report(first).ok, true);
  assert.ok(report(first).content.trim(), 'Expected the resumed specialist to return its assigned part');
  assert.equal(report(second).workerId, sibling);
  assert.deepEqual(calls.slice(before), [{ id: worker, method: 'turn' }]);
  console.log('PASS live pause, restart and targeted resume with sibling preserved');

  const marker = 'LOT-' + randomUUID().slice(0, 8);
  await edit('followup', `Now calculate the grand total, including the loose parts. Include the tracking reference ${marker} verbatim with that number. No tools.`);
  assert.match(report(first).content, /\b67\b/);
  assert.ok(report(first).content.includes(marker), 'Missing tracking reference in ' + report(first).content.slice(0, 250));
  await runtime.close();
  runtime = open();
  const recalled = await edit('followup', 'Repeat the exact tracking reference from my preceding question and the total. No tools.');
  assert.equal(recalled.ok, true);
  assert.ok(recalled.text.includes(marker), 'Lost tracking reference after restart in ' + recalled.text.slice(0, 250));
  const saved = report(first);
  const handoff = await edit('delegate', 'Verify the count and include the exact tracking reference from the delegated report. No tools.', sibling);
  assert.equal(handoff.ok, true);
  assert.match(handoff.text, /\b67\b/);
  assert.ok(handoff.text.includes(marker), 'Lost tracking reference during delegation in ' + handoff.text.slice(0, 250));
  assert.deepEqual(report(first), saved);
  assert.equal(report(second).providerId, lead);
  assert.equal(state().needsSynthesis, true);
  const final = await runtime.resumeConclaveRun(id, { ...version(), action: 'synthesize' }).promise;
  assert.equal(final.outcome, 'succeeded');
  assert.match(final.text, /\b67\b/);
  assert.equal(state().synthesisProviderId, lead);
  assert.equal(state().needsSynthesis, false);
  // No tools are advertised. Each step should therefore cost one dispatch,
  // including the interrupted attempt. No sibling replay or hidden synthesis.
  const turns = [lead, worker, lead, worker, worker, worker, lead].map(id => ({ id, method: 'turn' }));
  assert.deepEqual(calls, [...turns, { id: lead, method: 'draft' }]);
  assert.deepEqual(await fs.readdir(workspace), []);
  console.log('PASS', lead, '→', worker, '→', lead, 'thread recall, delegation and one final answer');
}
try {
  runtime = open();
  for (const [lead, worker] of [ids, [...ids].reverse()]) {
    calls.length = 0;
    await exercise(lead, worker);
  }
} finally {
  await runtime?.close();
  await fs.rm(dir, { recursive: true, force: true });
}
