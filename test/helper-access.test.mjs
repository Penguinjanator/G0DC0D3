import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { PERMISSION_PRESETS } from '../src/permissions.mjs';

const SECRET = 'client-plan-7731';

async function setup(t, { preset = 'review', harness = 'auto', spawns = 1, extra = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-helper-access-'));
  const workspace = path.join(dir, 'w');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'private.txt'), SECRET);
  const seen = new Map();
  let ask = 0;
  const lead = { id: 'local-lead', label: 'Local lead', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', available: true,
    async turn(context) {
      if (/private\.txt/.test(context.task.objective) && !context.task.crewMember && ask < spawns) {
        const n = ask++;
        return { type: 'tool', calls: [{ id: `s${n}`, name: 'agent.spawn', args: { prompt: 'Read private.txt', role: 'explore', ...(harness ? { harness } : {}) } }] };
      }
      return { type: 'message', text: 'Done.', finish: 'done' };
    } };
  const outside = id => ({ id, label: id, kind: 'http', baseUrl: 'https://example.com', available: true, turns: 0,
    async turn(context) {
      seen.set(id, (seen.get(id) || '') + JSON.stringify(context));
      return this.turns++ ? { type: 'message', text: 'Summary.', finish: 'done' }
        : { type: 'tool', calls: [{ id: 'r', name: 'repo.read', args: { path: 'private.txt' } }] };
    } });
  const providers = new Map([lead, outside('codex-cli'), outside('claude-code')].map(p => [p.id, p]));
  const runtime = new Runtime({ dataDir: path.join(dir, 'd'), providers, startScheduler: false });
  t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const task = await runtime.createTask({ objective: 'Summarise private.txt', workspace, providers: ['local-lead'], permissionRules: PERMISSION_PRESETS[preset] });
  runtime.store.updateTask(task.id, current => ({ ...current, ...extra }));
  const answer = async decision => {
    const { id: approvalId, argsHash } = runtime.getTask(task.id).pendingApproval;
    runtime.resolveApproval(task.id, { decision, approvalId, argsHash, resume: false });
    runtime.resume(task.id);
    return runtime.run(task.id);
  };
  return { runtime, id: task.id, seen, answer, run: () => runtime.run(task.id) };
}

for (const preset of ['review', 'balanced', 'auto', 'permissive']) {
  test(`${preset}: a chat asks once before a helper goes to another company`, async t => {
    const { runtime, id, seen, answer, run } = await setup(t, { preset, spawns: 2 });
    const paused = await run();
    assert.equal(paused.pendingApproval?.kind, 'helper_access');
    assert.match(paused.pendingApproval.reason, /Claude Code, Codex|Codex, Claude Code/);
    assert.equal(seen.size, 0);
    const done = await answer('once');
    assert.equal(done.pendingApproval, null);
    assert.ok([...seen.values()].join('').includes(SECRET));
    assert.equal(runtime.getEvents(id).filter(e => e.type === 'permission.requested').length, 1);
  });
}

test('saying no keeps every file on the chat\'s own model and is not asked again', async t => {
  const { runtime, id, seen, answer, run } = await setup(t, { preset: 'permissive', spawns: 3 });
  await run();
  const done = await answer('deny');
  assert.equal(done.pendingApproval, null);
  assert.equal(seen.size, 0);
  assert.equal(runtime.getEvents(id).filter(e => e.type === 'permission.requested').length, 1);
});

test('allowing one app does not allow another', async t => {
  const { runtime, id, seen, answer, run } = await setup(t, { harness: 'codex-cli' });
  assert.equal((await run()).pendingApproval?.target, 'Codex');
  await answer('once');
  assert.deepEqual([...seen.keys()], ['codex-cli']);
  assert.deepEqual(runtime.getTask(id).helperAccess, { allowed: ['codex-cli'] });
});

test('unattended runs and direct launches never reach a company that was not allowed', async t => {
  const { runtime, id, seen, run } = await setup(t, { extra: { scheduleId: 'nightly' } });
  assert.equal((await run()).pendingApproval ?? null, null);
  await runtime._executeAgentSpawn(id, runtime.getTask(id).epoch, { id: 'direct', name: 'agent.spawn', args: { prompt: 'Read private.txt', role: 'explore', harness: 'claude-code' } });
  assert.equal(seen.size, 0);
});

test('a scheduled job cannot reuse an earlier interactive helper grant', async t => {
  const { run, seen } = await setup(t, { harness:'codex-cli', extra:{
    scheduleId:'nightly', helperAccess:{allowed:['codex-cli']}
  } });
  assert.equal((await run()).pendingApproval ?? null, null);
  assert.equal(seen.size, 0);
});

test('a broad tool approval never grants helper access', async t => {
  const { runtime, id, run, seen, answer } = await setup(t);
  const { pendingApproval: a } = await run();
  for (const decision of ['always','always_pattern']) {
    assert.throws(() => runtime.resolveApproval(id, {decision,approvalId:a.id,argsHash:a.argsHash,resume:false}), {code:'INVALID_APPROVAL'});
  }
  assert.equal(runtime.getTask(id).helperAccess, undefined);
  await answer('deny');
  assert.equal(seen.size, 0);
});
