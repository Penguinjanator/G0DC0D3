import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Runtime } from '../src/runtime.mjs';
import { adoptSubagentWorktree, createSubagentSession } from '../src/subagents.mjs';
import { resolveAuthenticatedGh, shellQuote } from '../src/runner.mjs';
import { buildWindowsSandboxManifest } from '../src/win-native.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-boundaries-')));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'app.txt'), 'base\n');
  let turns = 0;
  const provider = { id: 'mock:boundary', label: 'Boundary fixture', async turn() {
    turns++;
    return { type: 'message', text: 'Fixture complete', finish: 'done' };
  } };
  const rt = new Runtime({ dataDir: path.join(root, 'state'), providers: new Map([[provider.id, provider]]) });
  t.after(async () => { await rt.close(); await fs.rm(root, { recursive: true, force: true }); });
  const task = await rt.createTask({ objective: 'Boundary fixture', workspace, providers: [provider.id], permissionRules: [
    { tool: 'repo.write', pattern: '*', action: 'allow' }, { tool: 'repo.delete', pattern: '*', action: 'allow' },
  ] });
  return { root, workspace: task.workspace, rt, task, turns: () => turns };
}
const spawnCall = (prompt = 'Inspect app.txt') => ({ id: 'one-worker', name: 'agent.spawn', args: { role: 'explore', prompt, mode: 'read_only' } });

test('concurrent identical spawn calls share one worker and conflicting arguments reject in-flight and after completion', async t => {
  const { rt, task, turns } = await fixture(t);
  const first = rt._executeAgentSpawn(task.id, task.epoch, spawnCall());
  const replay = rt._executeAgentSpawn(task.id, task.epoch, spawnCall());
  await assert.rejects(rt._executeAgentSpawn(task.id, task.epoch, spawnCall('A different requirement')), { code: 'OPERATION_ID_COLLISION' });
  const [a, b] = await Promise.all([first, replay]);
  assert.equal(a.ok, true); assert.equal(b.ok, true); assert.equal(b.deduplicated, true);
  assert.equal(turns(), 1); assert.equal(rt._subagentSessions.get(task.id).size, 1); assert.equal(rt._subagentSpawns.size, 0);
  await assert.rejects(rt._executeAgentSpawn(task.id, task.epoch, spawnCall('Different again')), { code: 'OPERATION_ID_COLLISION' });
  const completedReplay = await rt._executeAgentSpawn(task.id, task.epoch, spawnCall());
  assert.equal(completedReplay.deduplicated, true); assert.equal(turns(), 1);
});

test('an interrupted reserved spawn is not dispatched again', async t => {
  const { rt, task, turns } = await fixture(t);
  const original = rt._executeReservedAgentSpawn;
  rt._executeReservedAgentSpawn = async () => ({ ok: false, error: { code: 'FIXTURE_INTERRUPTED' } });
  await rt._executeAgentSpawn(task.id, task.epoch, spawnCall());
  rt._executeReservedAgentSpawn = original;
  assert.equal(rt.store.getOperation(`${task.id}:one-worker`).status, 'prepared');
  await assert.rejects(rt._executeAgentSpawn(task.id, task.epoch, spawnCall()), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(turns(), 0);
});

for (const action of ['burn', 'purge', 'close']) {
  test(`${action} drains a reserved spawn before removing its session and state`, async t => {
    const { rt, task, turns } = await fixture(t);
    // Hold session setup at a deterministic await, before a session exists.
    const original = rt._executeReservedAgentSpawn;
    let enter;
    const entered = new Promise(resolve => { enter = resolve; });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    rt._executeReservedAgentSpawn = async function(...args) { enter(); await gate; return original.apply(this, args); };
    const pending = rt._executeAgentSpawn(task.id, task.epoch, spawnCall());
    await entered;
    if (action === 'purge') rt.store.updateTask(task.id, state => { state.status = 'paused'; return state; });
    const cleanup = action === 'burn' ? rt.burnSession() : action === 'purge' ? rt.purgeTask(task.id) : rt.close();
    // Await one event-loop turn to allow lifecycle cleanup to abort its reservation.
    await new Promise(resolve => setImmediate(resolve));
    release();
    const result = await pending;
    await cleanup;
    assert.equal(result.ok, false); assert.equal(result.error.code, 'SUBAGENT_CANCELLED');
    assert.equal(turns(), 0); assert.equal(rt._subagentSpawns.size, 0); assert.equal(rt._subagentSessions.size, 0);
  });
}

for (const mutation of ['write', 'delete', 'create']) {
  test(`adoption preserves an owner ${mutation} made after the parent snapshot`, async t => {
    const { rt, task, workspace } = await fixture(t);
    if (mutation === 'create') await fs.unlink(path.join(workspace, 'app.txt'));
    const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'builder', prompt: 'Edit', mode: 'worktree', workerId: 'builder' });
    session.status = 'completed';
    if (mutation === 'delete') await fs.unlink(path.join(session.worktreeDir, 'app.txt'));
    else await fs.writeFile(path.join(session.worktreeDir, 'app.txt'), 'worker\n');
    const original = rt._effectivePermissionRules;
    let injected = false;
    rt._effectivePermissionRules = function(parent) {
      if (!injected) { injected = true; writeFileSync(path.join(workspace, 'app.txt'), 'owner-latest\n'); }
      return original.call(this, parent);
    };
    const result = await adoptSubagentWorktree({ runtime: rt, parentTask: task, session, epoch: task.epoch });
    assert.equal(injected, true); assert.equal(result.ok, false);
    assert.equal(result.conflicts[0].reason, 'parent_changed_during_adoption');
    assert.equal(await fs.readFile(path.join(workspace, 'app.txt'), 'utf8'), 'owner-latest\n');
    assert.deepEqual(result.appliedPaths, []); assert.deepEqual(result.deletedPaths, []);
    assert.equal(session.baselineSnapshot.files.find(file => file.path === 'app.txt')?.content, mutation === 'create' ? undefined : 'base\n');
  });
}

test('adoption waits for an existing broker mutation before taking its parent snapshot', async t => {
  const { rt, task, workspace } = await fixture(t);
  const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'builder', prompt: 'Edit', mode: 'worktree', workerId: 'builder' });
  session.status = 'completed';
  await fs.writeFile(path.join(session.worktreeDir, 'app.txt'), 'worker\n');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const ownerWrite = rt.broker.serialize(task.id, async () => { await gate; await fs.writeFile(path.join(workspace, 'app.txt'), 'broker-owner\n'); });
  const adoption = adoptSubagentWorktree({ runtime: rt, parentTask: task, session, epoch: task.epoch });
  release(); await ownerWrite;
  const result = await adoption;
  assert.equal(result.ok, false); assert.equal(result.conflicts[0].reason, 'parent_modified_since_baseline');
  assert.equal(await fs.readFile(path.join(workspace, 'app.txt'), 'utf8'), 'broker-owner\n');
});

test('authenticated gh binds an absolute host executable and rejects dependency shims or writable binaries', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-gh-bind-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const trusted = path.join(root, "host bin's $&"), deps = path.join(root, 'repo', 'node_modules', '.bin');
  await fs.mkdir(trusted, { recursive: true }); await fs.mkdir(deps, { recursive: true });
  // These files are never executed and contain no credentials.
  const ghName = process.platform === 'win32' ? 'gh.exe' : 'gh';
  const hostGh = path.join(trusted, ghName), fakeGh = path.join(deps, ghName);
  await fs.writeFile(hostGh, 'fixture host binary', { mode: 0o755 });
  await fs.writeFile(fakeGh, 'fixture dependency shim', { mode: 0o755 });
  const options = { trustedBinDirs: [deps, trusted], deniedRoots: [path.join(root, 'repo')] };
  const result = await resolveAuthenticatedGh('gh pr view 24 --json title', options);
  assert.equal(result.binary, hostGh);
  if (process.platform === 'win32') {
    assert.deepEqual(result.args, ['pr', 'view', '24', '--json', 'title']);
    // The Windows dispatch must use argv rather than a cmd.exe command line.
    const manifest = buildWindowsSandboxManifest({ exe: result.binary, args: result.args, cwd: root });
    assert.equal(manifest.exe, hostGh);
    assert.deepEqual(manifest.args, result.args);
    assert.equal(Object.hasOwn(manifest, 'rawCommandLine'), false);
  } else {
    assert.equal(result.command, shellQuote(hostGh) + ' pr view 24 --json title');
    // Run only our inert local fixtures with a synthetic credential and scrubbed
    // environment. A poisoned PATH must not select the dependency shim.
    await fs.writeFile(hostGh, '#!/bin/sh\nprintf "host:%s" "$GH_TOKEN"\n');
    await fs.writeFile(fakeGh, '#!/bin/sh\nprintf "dependency:%s" "$GH_TOKEN"\n');
    const output = execFileSync('/bin/sh', ['-c', result.command], { encoding: 'utf8', env: { PATH: deps, GH_TOKEN: 'synthetic-fixture-token' } });
    assert.equal(output, 'host:synthetic-fixture-token');
  }
  for (const command of ['gh pr create', 'gh pr view 24; echo nope', 'gh pr view $(echo nope)', 'node gh.js', 'gh pr view\ntrue']) {
    assert.equal(await resolveAuthenticatedGh(command, options), null);
  }
  if (process.platform !== 'win32') {
    await fs.unlink(hostGh); await fs.symlink(fakeGh, hostGh);
    await assert.rejects(resolveAuthenticatedGh('gh auth status', options), { code: 'GH_BINARY_UNAVAILABLE' });
    await fs.unlink(hostGh); await fs.writeFile(hostGh, 'writable fixture', { mode: 0o777 }); await fs.chmod(hostGh, 0o777);
    await assert.rejects(resolveAuthenticatedGh('gh repo list', options), { code: 'GH_BINARY_UNAVAILABLE' });
  }
});
