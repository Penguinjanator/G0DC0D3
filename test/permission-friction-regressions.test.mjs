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
