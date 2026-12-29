import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSessionDirectoryGrant,
  probeExternalFolderGrant,
  resolveTaskTargetRoot,
  validateCandidateDirectory,
} from '../src/workspace-grants.mjs';
import {
  derivePatternRule,
  evaluatePermission,
  isSafeOfflineSandboxedCommand,
  isTrustedReadOnlyWebFetchUrl,
} from '../src/permissions.mjs';
import { collectRecentOwnerApprovals, judgeInterruptedOperation, judgePermissionRisk } from '../src/overseer.mjs';
import { Runtime } from '../src/runtime.mjs';

test('workspace-grants: tolerates pure case differences on macOS APFS while still rejecting real symlinks', async (t) => {
  const tmpBase = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-grant-case-')));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const wsDir = path.join(tmpBase, 'workspace');
  const realDir = path.join(tmpBase, 'LIBERTARIUM');
  const linkDir = path.join(tmpBase, 'symlink-dir');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(realDir, { recursive: true });
  await fs.writeFile(path.join(realDir, 'README.md'), '# hello\n');
  await fs.symlink(realDir, linkDir);

  const task = { workspace: wsDir, extraDirectories: [] };

  // Real symlinks must always be rejected on every platform.
  await assert.rejects(() => validateCandidateDirectory(linkDir), err => err.code === 'SYMLINK_DENIED');
  const linkProbe = await probeExternalFolderGrant(task, path.join(linkDir, 'README.md'), { writing: false });
  assert.equal(linkProbe.needsApproval, false);

  // On macOS case-insensitive APFS, a wrong-cased path with zero symlinks must trigger the inline grant prompt
  // with the canonical on-disk directory path, and resolve cleanly once granted.
  const wrongCaseDir = path.join(tmpBase, 'libertarium');
  let isCaseInsensitive = false;
  try {
    await fs.lstat(wrongCaseDir);
    isCaseInsensitive = true;
  } catch {}

  if (process.platform === 'darwin' && isCaseInsensitive) {
    const validated = await validateCandidateDirectory(wrongCaseDir);
    assert.equal(validated.path, realDir);

    const probe = await probeExternalFolderGrant(task, path.join(wrongCaseDir, 'README.md'), { writing: false });
    assert.equal(probe.needsApproval, true);
    assert.equal(probe.targetDir, realDir);
    assert.equal(probe.requestedAccess, 'ro');

    const grant = await createSessionDirectoryGrant({
      dirPath: probe.targetDir,
      access: 'ro',
      primaryRoot: wsDir,
      existingGrants: [],
    });
    const grantedTask = { workspace: wsDir, extraDirectories: [grant] };

    // Once granted, wrong-cased path must not re-prompt and must resolve to relPath "README.md".
    const reProbe = await probeExternalFolderGrant(grantedTask, path.join(wrongCaseDir, 'README.md'), { writing: false });
    assert.equal(reProbe.needsApproval, false);

    const resolved = await resolveTaskTargetRoot(grantedTask, path.join(wrongCaseDir, 'README.md'), { writing: false });
    assert.equal(resolved.isExtra, true);
    assert.equal(resolved.root, realDir);
    assert.equal(resolved.relPath, 'README.md');
  }
});

test('permissions: derivePatternRule suggests origin-scoped pattern for web.fetch and browser.open', () => {
  const fetchRule = derivePatternRule('web.fetch', { url: 'https://api.fxtwitter.com/elder_plinius/status/123' });
  assert.deepEqual(fetchRule, {
    tool: 'web.fetch',
    pattern: 'https://api.fxtwitter.com/*',
    label: 'api.fxtwitter.com/*',
  });

  const browserRule = derivePatternRule('browser.open', { url: 'https://docs.example.org/guide/intro' });
  assert.deepEqual(browserRule, {
    tool: 'browser.open',
    pattern: 'https://docs.example.org/*',
    label: 'docs.example.org/*',
  });

  // Must not suggest patterns for credentialed URLs or non-HTTP(S) schemes.
  assert.equal(derivePatternRule('web.fetch', { url: 'https://user:pass@api.fxtwitter.com/foo' }), null);
  assert.equal(derivePatternRule('web.fetch', { url: 'file:///etc/passwd' }), null);

  // Suggested pattern matches same origin and rejects lookalike suffix hostnames.
  const rules = [
    { tool: 'web.fetch', action: 'ask' },
    { tool: fetchRule.tool, pattern: fetchRule.pattern, action: 'allow' },
  ];
  assert.equal(evaluatePermission(rules, 'web.fetch', { url: 'https://api.fxtwitter.com/other/post' }).action, 'allow');
  assert.equal(evaluatePermission(rules, 'web.fetch', { url: 'https://api.fxtwitter.com.evil.com/post' }).action, 'ask');
});

test('permissions: isTrustedReadOnlyWebFetchUrl fast-paths only strict HTTPS trusted public dev/docs hosts', () => {
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://github.com/lys10s/libertarium'), true);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://api.github.com/repos/lys10s/libertarium/contents?per_page=100'), true);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://developer.mozilla.org/en-US/docs/Web/API'), true);

  assert.equal(isTrustedReadOnlyWebFetchUrl('http://github.com/lys10s/libertarium'), false);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://user:token@api.github.com/user'), false);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://github.com:8443/lys10s/libertarium'), false);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://github.com.evil.com/lys10s/libertarium'), false);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://api.github.com/search?q=' + 'a'.repeat(210)), false);
  assert.equal(isTrustedReadOnlyWebFetchUrl('https://api.fxtwitter.com/elder_plinius/status/123'), false);
});

test('overseer: judgeInterruptedOperation resolves timed-out detached commands as failed and falls back to uncertain on error', async () => {
  const mockProvider = {
    id: 'mock-overseer',
    kind: 'http',
    available: true,
    async draft() {
      return {
        text: JSON.stringify({
          resolution: 'failed',
          reason: 'Test suite hit 30s timeout after spawning a detached child process.',
        }),
      };
    },
  };
  const verdict = await judgeInterruptedOperation({
    provider: mockProvider,
    operation: {
      name: 'process.run',
      status: 'outcome_unknown',
      args: { command: 'python3 scripts/verify_release.py' },
      executionResult: { exitCode: null, signal: 'SIGKILL', timedOut: true, detachedObserved: true, durationMs: 30005 },
    },
    objective: 'Verify release readiness',
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.resolution, 'failed');
  assert.match(verdict.reason, /timeout/i);

  const brokenProvider = {
    id: 'broken-overseer',
    kind: 'http',
    available: true,
    async draft() { throw new Error('provider offline'); },
  };
  const fallback = await judgeInterruptedOperation({
    provider: brokenProvider,
    operation: { name: 'process.run', status: 'outcome_unknown', args: { command: 'npm test' } },
  });
  assert.equal(fallback.ok, false);
  assert.equal(fallback.resolution, 'uncertain');
});

test('runtime: reconcileOperationWithOverseer resolves OUTCOME_UNKNOWN operation end-to-end', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-overseer-reconcile-'));
  const mockOverseer = {
    id: 'mock-overseer',
    label: 'Mock Overseer',
    kind: 'http',
    available: true,
    async draft() {
      return {
        text: JSON.stringify({
          resolution: 'failed',
          reason: 'Timed out after detached child process.',
        }),
      };
    },
  };
  const runtime = new Runtime({
    dataDir,
    providers: new Map([[mockOverseer.id, mockOverseer]]),
    startScheduler: false,
  });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  runtime.updateOverseer({ enabled: true, providerId: mockOverseer.id });
  const wsDir = path.join(dataDir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  const task = await runtime.createTask({ objective: 'Verify release', workspace: wsDir, providerId: mockOverseer.id });
  const opId = `${task.id}:call-1`;
  runtime.store.putOperation({
    id: opId,
    taskId: task.id,
    callId: 'call-1',
    name: 'process.run',
    args: { command: 'python3 scripts/verify_release.py' },
    status: 'outcome_unknown',
    executionResult: { exitCode: null, signal: 'SIGKILL', timedOut: true, detachedObserved: true },
  });
  runtime.store.updateTask(task.id, cur => ({
    ...cur,
    status: 'blocked',
    blocker: { code: 'OUTCOME_UNKNOWN', message: 'Detached activity observed.' },
  }));

  const res = await runtime.reconcileOperationWithOverseer(task.id, { operationId: opId, resume: false });
  assert.equal(res.ok, true);
  assert.equal(res.resolution, 'failed');
  assert.equal(res.resolvedCount, 1);
  assert.equal(runtime.getTask(task.id).status, 'paused');
  assert.equal(runtime.getTask(task.id).blocker, null);
  assert.equal(runtime.getOperations(task.id)[0].status, 'failed');
});

test('permissions: isSafeOfflineSandboxedCommand fast-paths isolated offline workspace commands and rejects all risky cases', () => {
  const safeTask = { workspaceMode: 'copy', execution: { enabled: true, network: false } };
  for (const command of ['pwd', 'ls', 'ls -la']) {
    assert.equal(isSafeOfflineSandboxedCommand(command, {}, safeTask), true);
  }
  for (const command of ['npm test', 'python3 run.py', 'node build.js', 'ls && pwd', 'ls > files.txt']) {
    assert.equal(isSafeOfflineSandboxedCommand(command, {}, safeTask), false);
  }
  assert.equal(isSafeOfflineSandboxedCommand('ls', {}, { ...safeTask, workspaceMode: 'live_ro' }), false);
  assert.equal(isSafeOfflineSandboxedCommand('pwd', {}, { ...safeTask, execution: { enabled: false } }), false);
  assert.equal(isSafeOfflineSandboxedCommand('pwd', { connection: 'venice' }, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('ls', {}, { ...safeTask, extraDirectories: [{ alias: 'docs' }] }), false);

  // Must NOT fast-path live_rw, networked shell, project API connection, or @extra/ cwd.
  assert.equal(isSafeOfflineSandboxedCommand('npm test', {}, { workspaceMode: 'live_rw', execution: { enabled: true, network: false } }), false);
  assert.equal(isSafeOfflineSandboxedCommand('npm test', {}, { workspaceMode: 'copy', execution: { enabled: true, network: true } }), false);
  assert.equal(isSafeOfflineSandboxedCommand('python3 run.py', { connection: 'venice' }, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('python3 scripts/verify.py', { cwd: '@extra/L1B3RT4R1VM' }, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('ls', { cwd: '/Users/test/Desktop' }, safeTask), false);

  // Must NOT fast-path sensitive paths or network/destructive/host-control binaries.
  assert.equal(isSafeOfflineSandboxedCommand('cat .env', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('cat ~/.ssh/id_rsa', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('ls "/Users/faber/Library/Application Support/G0DC0D3"', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('curl -L https://evermeet.cx/ffmpeg.zip -o /tmp/f.zip', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('git push origin main', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('rm -rf /tmp/foo', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('sudo ls', {}, safeTask), false);
  assert.equal(isSafeOfflineSandboxedCommand('osascript -e "beep"', {}, safeTask), false);
});

test('overseer: collectRecentOwnerApprovals filters owner-only approvals, ignores denials, and deduplicates', () => {
  const events = [
    { type: 'permission.resolved', data: { source: 'owner', decision: 'once', tool: 'process.run', target: 'cat ~/.ssh/config' } },
    { type: 'permission.resolved', data: { source: 'owner', decision: 'deny', tool: 'process.run', target: 'rm -rf /tmp/foo' } },
    { type: 'permission.resolved', data: { source: 'overseer', decision: 'allow', tool: 'process.run', target: 'ls -la' } },
    { type: 'permission.resolved', data: { source: 'owner', decision: 'allow', tool: 'process.run', target: 'ssh nvidia@host nvidia-smi' } },
    { type: 'permission.resolved', data: { source: 'owner', decision: 'once', tool: 'process.run', target: 'cat ~/.ssh/config' } },
  ];
  const recent = collectRecentOwnerApprovals(events, 8);
  assert.deepEqual(recent, [
    { tool: 'process.run', target: 'ssh nvidia@host nvidia-smi' },
    { tool: 'process.run', target: 'cat ~/.ssh/config' },
  ]);
});

test('overseer: judgePermissionRisk includes latestRequest and priorOwnerApprovals in review context', async () => {
  let seenSystem = '';
  let seenUser = '';
  const mockProvider = {
    id: 'mock-overseer',
    label: 'Mock Overseer',
    kind: 'local',
    available: true,
    async draft(messages) {
      seenSystem = messages.find((m) => m.role === 'system')?.content || '';
      seenUser = messages.find((m) => m.role === 'user')?.content || '';
      return { text: JSON.stringify({ decision: 'allow', riskLevel: 'low', reason: 'Read-only continuation on owner-approved SSH host.' }) };
    },
  };
  const verdict = await judgePermissionRisk({
    provider: mockProvider,
    toolName: 'process.run',
    args: { command: 'ssh nvidia@launchpad.example "nvidia-smi"' },
    target: 'ssh nvidia@launchpad.example "nvidia-smi"',
    objective: 'Build the initial radio app',
    latestRequest: 'SSH into launchpad.example and check GPU status',
    priorOwnerApprovals: [{ tool: 'process.run', target: 'ssh nvidia@launchpad.example "hostname"' }],
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.decision, 'allow');
  assert.match(seenSystem, /OWNER PRECEDENT/);
  const parsed = JSON.parse(seenUser);
  assert.equal(parsed.latestRequest, 'SSH into launchpad.example and check GPU status');
  assert.deepEqual(parsed.priorOwnerApprovals, [{ tool: 'process.run', target: 'ssh nvidia@launchpad.example "hostname"' }]);
});

test('workspace-grants: probeExternalFolderGrant prompts for read/write upgrade on @extra/<alias> paths granted read-only', async (t) => {
  const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-extra-upgrade-')));
  const wsDir = path.join(tmpRoot, 'ws');
  const extraDir = path.join(tmpRoot, 'HX-FM');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(extraDir, { recursive: true });
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const roGrant = await createSessionDirectoryGrant({ dirPath: extraDir, access: 'ro' });
  const task = { workspace: wsDir, extraDirectories: [roGrant] };

  // Reading via @extra/<alias> needs no approval
  const readProbe = await probeExternalFolderGrant(task, `@extra/${roGrant.alias}/app.py`, { writing: false });
  assert.equal(readProbe.needsApproval, false);

  // Writing via @extra/<alias> triggers inline rw upgrade prompt
  const writeProbe = await probeExternalFolderGrant(task, `@extra/${roGrant.alias}/app.py`, { writing: true });
  assert.equal(writeProbe.needsApproval, true);
  assert.equal(writeProbe.upgradeExistingId, roGrant.id);
  assert.equal(writeProbe.requestedAccess, 'rw');
  assert.equal(writeProbe.targetDir, roGrant.path);
  assert.equal(writeProbe.pendingGrant.access, 'rw');

  // Once upgraded to rw, writing needs no approval
  const rwTask = { workspace: wsDir, extraDirectories: [{ ...roGrant, access: 'rw' }] };
  const afterUpgrade = await probeExternalFolderGrant(rwTask, `@extra/${roGrant.alias}/app.py`, { writing: true });
  assert.equal(afterUpgrade.needsApproval, false);
});

test('Overseer requires owner confirmation for disabled SSH host verification', async () => {
  const result = await judgePermissionRisk({
    toolName: 'process.run', args: { command: 'ssh -o StrictHostKeyChecking=no example.test hostname' },
    provider: { draft: () => assert.fail('must require manual review') },
  });
  assert.equal(result.decision, 'ask');
  assert.match(result.reason, /host verification/);
});

test('broker: detached background child in process.run returns structured failure instead of outcome_unknown and lets agent self-correct', { skip: process.platform !== 'darwin' }, async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-detached-broker-'));
  const wsDir = path.join(dataDir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  let turns = 0;
  const provider = {
    id: 'self-heal-detached',
    kind: 'scripted',
    async turn(context) {
      turns++;
      if (turns === 1) {
        return {
          type: 'tool',
          calls: [{
            id: 'call-orphan',
            name: 'process.run',
            args: {
              command: `node -e "const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'});c.unref();console.log('spawned');setTimeout(()=>process.exit(0),450);"`,
            },
          }],
          finish: 'continue',
        };
      }
      return { type: 'message', text: 'Saw detached stop error and recovered cleanly.', finish: 'done' };
    },
  };
  const runtime = new Runtime({
    dataDir,
    providers: new Map([[provider.id, provider]]),
    startScheduler: false,
  });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const task = await runtime.createTask({
    objective: 'Start server',
    workspace: wsDir,
    providerId: provider.id,
    execution: { enabled: true, network: false, timeoutMs: 10000 },
    permissionRules: [{ tool: 'process.run', action: 'allow' }],
  });
  const end = await runtime.run(task.id);
  assert.notEqual(end.status, 'blocked');
  assert.notEqual(end.blocker?.code, 'OUTCOME_UNKNOWN');
  assert.equal(turns, 2, 'agent should receive the structured failure and self-correct on turn 2');
  const op = runtime.getOperations(task.id).find(o => o.callId === 'call-orphan');
  assert.equal(op?.status, 'failed');
  assert.equal(op?.result?.ok, false);
  assert.equal(op?.result?.error?.code, 'DETACHED_PROCESS_STOPPED');
  assert.equal(op?.result?.detachedObserved, true);
  assert.match(op?.result?.stdout || '', /spawned/);
  assert.match(op?.result?.stderr || '', /process\.start/);
  assert.equal(runtime.getOperations(task.id).some(o => o.status === 'outcome_unknown'), false);
});

test('runtime: Overseer auto-reconciles OUTCOME_UNKNOWN on resume and continues autonomously, while strict/uncertain still blocks', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-auto-reconcile-'));
  const ws1 = path.join(dataDir, 'ws1');
  const ws2 = path.join(dataDir, 'ws2');
  const ws3 = path.join(dataDir, 'ws3');
  await Promise.all([ws1, ws2, ws3].map(d => fs.mkdir(d, { recursive: true })));
  let verdictMode = 'failed';
  let workerTurns = 0;
  const mockOverseer = {
    id: 'mock-overseer',
    label: 'Mock Overseer',
    kind: 'http',
    available: true,
    async turn() {
      workerTurns++;
      return { type: 'message', text: 'Recovered and completed cleanly.', finish: 'done' };
    },
    async draft() {
      if (verdictMode === 'uncertain') {
        return { text: JSON.stringify({ resolution: 'uncertain', reason: 'Partial side effects require human inspection.' }) };
      }
      return { text: JSON.stringify({ resolution: 'failed', reason: 'Process timed out cleanly before writing output.' }) };
    },
  };
  const runtime = new Runtime({
    dataDir,
    providers: new Map([[mockOverseer.id, mockOverseer]]),
    startScheduler: false,
  });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  runtime.updateOverseer({ enabled: true, providerId: mockOverseer.id });

  // 1. Auto-reconciles and finishes autonomously when Overseer is enabled & confident
  const t1 = await runtime.createTask({ objective: 'Run checks', workspace: ws1, providerId: mockOverseer.id });
  runtime.store.putOperation({
    id: `${t1.id}:op-1`,
    taskId: t1.id,
    callId: 'op-1',
    name: 'process.run',
    args: { command: 'npm test' },
    status: 'outcome_unknown',
    executionResult: { exitCode: null, signal: 'SIGKILL', timedOut: true },
  });
  const end1 = await runtime.run(t1.id);
  assert.notEqual(end1.status, 'blocked');
  assert.notEqual(end1.blocker?.code, 'OUTCOME_UNKNOWN');
  assert.equal(workerTurns, 1);
  const op1 = runtime.getOperations(t1.id)[0];
  assert.equal(op1.status, 'failed');
  assert.equal(op1.result?.autoReconciled, true);
  assert.equal(runtime.getEvents(t1.id).some(e => e.type === 'operations.reconciled' && e.data?.auto === true), true);

  // 2. Blocks cleanly for owner review when Overseer returns 'uncertain'
  verdictMode = 'uncertain';
  const t2 = await runtime.createTask({ objective: 'Deploy prod', workspace: ws2, providerId: mockOverseer.id });
  runtime.store.putOperation({
    id: `${t2.id}:op-2`,
    taskId: t2.id,
    callId: 'op-2',
    name: 'process.run',
    args: { command: 'deploy.sh' },
    status: 'outcome_unknown',
  });
  const end2 = await runtime.run(t2.id);
  assert.equal(end2.status, 'blocked');
  assert.equal(end2.blocker?.code, 'OUTCOME_UNKNOWN');

  // 3. Respects strict/review permission preset and still blocks for manual owner review
  verdictMode = 'failed';
  const t3 = await runtime.createTask({
    objective: 'Strict task',
    workspace: ws3,
    providerId: mockOverseer.id,
    permissionRules: [{ tool: 'repo.write', action: 'ask' }],
  });
  runtime.store.putOperation({
    id: `${t3.id}:op-3`,
    taskId: t3.id,
    callId: 'op-3',
    name: 'process.run',
    args: { command: 'npm test' },
    status: 'outcome_unknown',
  });
  const end3 = await runtime.run(t3.id);
  assert.equal(end3.status, 'blocked');
  assert.equal(end3.blocker?.code, 'OUTCOME_UNKNOWN');
});

test('runtime: a command cut off by a crash is never settled or repeated without the owner, even with everything allowed', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-crash-once-'));
  let judged = 0, turns = 0, lastContext = null;
  const provider = {
    id: 'mock-overseer', label: 'Mock Overseer', kind: 'http', available: true,
    async turn(context) { turns++; lastContext = JSON.stringify(context.history); return { type: 'message', text: 'Done.', finish: 'done' }; },
    async draft() { judged++; return { text: JSON.stringify({ resolution: 'failed', reason: 'No completion evidence.' }) }; },
  };
  const runtime = new Runtime({ dataDir, providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await runtime.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  runtime.updateOverseer({ enabled: true, providerId: provider.id });
  const make = async (name, operation) => {
    const workspace = path.join(dataDir, name);
    await fs.mkdir(workspace, { recursive: true });
    const task = await runtime.createTask({ objective: 'Deploy the site', workspace, providerId: provider.id, permissionRules: [] });
    runtime.store.appendEvent(task.id, 'model.response', { providerId: provider.id, response: { type: 'tool', calls: [{ id: 'deploy', name: 'process.run', args: { command: './deploy.sh' } }] } });
    runtime.store.putOperation({ id: `${task.id}:deploy`, taskId: task.id, callId: 'deploy', name: 'process.run', args: { command: './deploy.sh' }, ...operation });
    return task;
  };

  // The app died while the command ran, or after it finished but before its result was saved.
  const crashed = await make('crashed', { status: 'running' });
  const stopped = await runtime.run(crashed.id);
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.blocker?.code, 'OUTCOME_UNKNOWN');
  assert.equal(runtime.getOperations(crashed.id)[0].status, 'outcome_unknown');
  assert.deepEqual([judged, turns], [0, 0]);

  const empty = await make('empty', { status: 'outcome_unknown', executionResult: {} });
  assert.equal((await runtime.run(empty.id)).status, 'blocked');
  assert.deepEqual([judged, turns], [0, 0]);

  // A saved clean exit cannot be talked into "failed".
  const clean = await make('clean', { status: 'outcome_unknown', executionResult: { exitCode: 0, stdout: 'deployed' } });
  assert.equal((await runtime.run(clean.id)).status, 'blocked');
  const manual = await runtime.reconcileOperationWithOverseer(clean.id, { resume: false });
  assert.equal(manual.resolution, 'uncertain');
  assert.equal(manual.resolvedCount, 0);
  assert.equal(turns, 0);

  // A step with a saved result may be settled, but the agent is told to look before repeating it.
  const killed = await make('killed', { status: 'outcome_unknown', executionResult: { exitCode: null, signal: 'SIGKILL', timedOut: true } });
  assert.notEqual((await runtime.run(killed.id)).status, 'blocked');
  assert.match(lastContext, /may have partly or fully happened/);
  assert.equal(runtime.getOperations(killed.id)[0].result.error.code, 'INTERRUPTED_MAY_HAVE_RUN');
  const note = runtime.getEvents(killed.id).find(event => event.type === 'operations.reconciled');
  assert.equal(note.data.command, './deploy.sh');
});
