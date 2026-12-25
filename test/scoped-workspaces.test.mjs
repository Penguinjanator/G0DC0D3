import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask, createLiveWorkspaceTask, previewWorkspace } from '../src/workspaces.mjs';
import { sandboxProfile, bwrapCommandArgs, runCommand, isSandboxSupportedPlatform } from '../src/runner.mjs';
import { createScriptedProviders } from '../bench/scripted.mjs';
import { PERMISSION_PRESETS } from '../src/permissions.mjs';
import { gitInit } from '../src/git.mjs';
import { createApp } from '../src/server.mjs';

async function makeTempRoot() {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-scoped-ws-'));
  return fs.realpath(raw);
}

function makeRuntime(dataDir) {
  const providers = createScriptedProviders();
  return new Runtime({ dataDir, providers });
}

test('#26 copy import leaves source folder untouched and reports git undo info', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const projectDir = path.join(root, 'project');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'index.js'), 'export const v = 1;\n');

  const runtime = makeRuntime(dataDir);
  try {
    const preview = await previewWorkspace(projectDir);
    assert.equal(preview.hasGit, false);
    assert.match(preview.undoBehaviors.copy, /isolated working copy/i);
    assert.match(preview.undoBehaviors.live_rw, /no git repository/i);

    const task = await createImportedTask(runtime, dataDir, {
      sourcePath: projectDir,
      objective: 'Update index.js',
      providerIds: ['scripted-primary'],
      allowScripted: true,
    });
    assert.equal(task.workspaceMode, 'copy');
    assert.notEqual(task.workspace, projectDir);

    // Mutate inside copied workspace via broker
    runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });
    const res = await runtime.broker.execute(task.id, {
      id: 'w1',
      name: 'repo.write',
      args: { path: 'index.js', content: 'export const v = 2;\n' },
    }, { epoch: task.epoch });
    assert.equal(res.ok, true);

    // Source folder must remain completely untouched
    const origContent = await fs.readFile(path.join(projectDir, 'index.js'), 'utf8');
    assert.equal(origContent, 'export const v = 1;\n');
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('#26 live_ro session rejects writes in both file tools and OS-sandboxed subprocesses', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const liveDir = path.join(root, 'live-project');
  await fs.mkdir(liveDir, { recursive: true });
  await fs.writeFile(path.join(liveDir, 'readme.md'), 'hello live ro\n');

  const runtime = makeRuntime(dataDir);
  try {
    const task = await createLiveWorkspaceTask(runtime, dataDir, {
      sourcePath: liveDir,
      workspaceMode: 'live_ro',
      objective: 'Inspect readme',
      providerIds: ['scripted-primary'],
      allowScripted: true,
      execution: { enabled: true, network: false },
    });
    assert.equal(task.workspaceMode, 'live_ro');
    assert.equal(task.workspace, liveDir);

    runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });

    // Read succeeds
    const readRes = await runtime.broker.execute(task.id, {
      id: 'r1', name: 'repo.read', args: { path: 'readme.md' },
    }, { epoch: task.epoch });
    assert.equal(readRes.ok, true);
    assert.match(readRes.content, /hello live ro/);

    // File write is rejected with WORKSPACE_READ_ONLY + boundaryCategory: workspace_scope
    const writeRes = await runtime.broker.execute(task.id, {
      id: 'w1', name: 'repo.write', args: { path: 'readme.md', content: 'mutated\n' },
    }, { epoch: task.epoch });
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.error.code, 'WORKSPACE_READ_ONLY');
    assert.equal(writeRes.error.boundaryCategory, 'workspace_scope');

    // File delete is rejected
    const delRes = await runtime.broker.execute(task.id, {
      id: 'd1', name: 'repo.delete', args: { path: 'readme.md' },
    }, { epoch: task.epoch });
    assert.equal(delRes.ok, false);
    assert.equal(delRes.error.code, 'WORKSPACE_READ_ONLY');

    // Subprocess read succeeds, subprocess write is blocked by OS sandbox
    if (isSandboxSupportedPlatform()) {
      const catCmd = process.platform === 'win32' ? 'type' : 'cat';
      const subRead = await runCommand(task, { command: `${catCmd} readme.md` });
      assert.equal(subRead.exitCode, 0);
      assert.match(subRead.stdout, /hello live ro/);
      assert.match(subRead.executionBoundary, /read-only$/);

      const subWrite = await runCommand(task, { command: 'echo pwn > hacked.txt' });
      assert.notEqual(subWrite.exitCode, 0);
      await assert.rejects(() => fs.stat(path.join(liveDir, 'hacked.txt')));
    }

    assert.equal(await fs.readFile(path.join(liveDir, 'readme.md'), 'utf8'), 'hello live ro\n');
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('#26 live_rw requires confirmation, writes to selected folder, blocks neighbor, restores after restart, fails closed on replacement', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const parentDir = path.join(root, 'monorepo');
  const nestedDir = path.join(parentDir, 'pkg-a');
  const siblingDir = path.join(parentDir, 'pkg-b');
  await fs.mkdir(nestedDir, { recursive: true });
  await fs.mkdir(siblingDir, { recursive: true });
  await fs.writeFile(path.join(nestedDir, 'app.js'), 'export const a = 1;\n');
  await fs.writeFile(path.join(siblingDir, 'secret.txt'), 'neighbor-secret\n');

  let runtime = makeRuntime(dataDir);
  let taskId;
  try {
    // Missing confirmation must fail with actionable Git/undo info
    await assert.rejects(
      () => createLiveWorkspaceTask(runtime, dataDir, {
        sourcePath: nestedDir,
        workspaceMode: 'live_rw',
        objective: 'Edit pkg-a',
        providerIds: ['scripted-primary'],
        allowScripted: true,
      }),
      err => err.code === 'LIVE_EDIT_CONFIRMATION_REQUIRED' && err.effectivePath === nestedDir && err.hasGit === false && /No Git repository/i.test(err.undoBehavior)
    );

    // Confirm live_rw on non-git nested folder
    const task = await createLiveWorkspaceTask(runtime, dataDir, {
      sourcePath: nestedDir,
      workspaceMode: 'live_rw',
      liveEditConfirmed: true,
      objective: 'Edit pkg-a',
      providerIds: ['scripted-primary'],
      allowScripted: true,
      execution: { enabled: true, network: false },
    });
    taskId = task.id;
    assert.equal(task.workspace, nestedDir);
    assert.equal(task.workspaceMode, 'live_rw');
    assert.equal(task.workspaceGitInfo.hasGit, false);

    runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });
    const writeRes = await runtime.broker.execute(task.id, {
      id: 'w1', name: 'repo.write', args: { path: 'app.js', content: 'export const a = 42;\n' },
    }, { epoch: task.epoch });
    assert.equal(writeRes.ok, true);
    assert.equal(await fs.readFile(path.join(nestedDir, 'app.js'), 'utf8'), 'export const a = 42;\n');

    // Neighbor folder is outside scope in file tools and subprocesses
    const escapeRes = await runtime.broker.execute(task.id, {
      id: 'e1', name: 'repo.read', args: { path: '../pkg-b/secret.txt' },
    }, { epoch: task.epoch });
    assert.equal(escapeRes.ok, false);
    assert.equal(escapeRes.error.code, 'PATH_DENIED');
    assert.equal(escapeRes.error.boundaryCategory, 'workspace_scope');

    if (isSandboxSupportedPlatform()) {
      const subNeighbor = await runCommand(task, { command: `cat ${JSON.stringify(path.join(siblingDir, 'secret.txt'))}` });
      assert.notEqual(subNeighbor.exitCode, 0);
    }

    // Pause and simulate restart
    runtime.store.updateTask(task.id, c => { c.status = 'paused'; return c; });
    await runtime.close();

    runtime = makeRuntime(dataDir);
    const restored = runtime.getTask(taskId);
    assert.equal(restored.workspaceMode, 'live_rw');
    assert.equal(restored.workspace, nestedDir);
    assert.equal(restored.workspaceGitInfo.hasGit, false);

    // Replace directory on disk (new inode) -> must fail closed!
    const movedAway = path.join(parentDir, 'pkg-a-moved');
    await fs.rename(nestedDir, movedAway);
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(path.join(nestedDir, 'app.js'), 'imposter\n');

    runtime.store.updateTask(taskId, c => { c.status = 'running'; return c; });
    const afterReplace = await runtime.broker.execute(taskId, {
      id: 'r2', name: 'repo.read', args: { path: 'app.js' },
    }, { epoch: restored.epoch });
    assert.equal(afterReplace.ok, false);
    assert.equal(afterReplace.error.code, 'WORKSPACE_IDENTITY_CHANGED');
    assert.equal(afterReplace.error.boundaryCategory, 'workspace_scope');

    if (isSandboxSupportedPlatform()) {
      await assert.rejects(
        () => runCommand(runtime.getTask(taskId), { command: 'ls' }),
        err => err.code === 'WORKSPACE_IDENTITY_CHANGED'
      );
    }
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('#26 live_rw detects Git repository and reports Git recovery info', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const gitDir = path.join(root, 'git-repo');
  await fs.mkdir(gitDir, { recursive: true });
  await fs.writeFile(path.join(gitDir, 'a.txt'), 'init\n');
  await gitInit(gitDir);

  const runtime = makeRuntime(dataDir);
  try {
    const task = await createLiveWorkspaceTask(runtime, dataDir, {
      sourcePath: gitDir,
      workspaceMode: 'live_rw',
      liveEditConfirmed: true,
      objective: 'Edit git repo',
      providerIds: ['scripted-primary'],
      allowScripted: true,
    });
    assert.equal(task.workspaceGitInfo.hasGit, true);
    assert.match(task.workspaceGitInfo.undoBehavior, /Git repository detected/i);
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('#27 saved directories never auto-grant; extra ro/rw grants, overlap rejection, revocation, and inode check', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const primaryDir = path.join(root, 'app');
  const docsDir = path.join(root, 'docs');
  const libDir = path.join(root, 'shared-lib');
  const neighborDir = path.join(root, 'private-neighbor');
  for (const d of [primaryDir, docsDir, libDir, neighborDir]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(primaryDir, 'main.js'), 'console.log(1);\n');
  await fs.writeFile(path.join(docsDir, 'guide.md'), '# Docs Guide\n');
  await fs.writeFile(path.join(libDir, 'util.js'), 'export const u = 1;\n');
  await fs.writeFile(path.join(neighborDir, 'nope.txt'), 'secret\n');

  const runtime = makeRuntime(dataDir);
  try {
    // Save directories globally — must NOT auto-grant to sessions
    const { directory: savedDocs } = await runtime.addSavedDirectory({ path: docsDir, maxAccess: 'ro', label: 'docs' });
    const { directory: savedLib } = await runtime.addSavedDirectory({ path: libDir, maxAccess: 'rw', label: 'shared-lib' });
    assert.equal(runtime.getSavedDirectories().length, 2);

    const task = await createLiveWorkspaceTask(runtime, dataDir, {
      sourcePath: primaryDir,
      workspaceMode: 'live_rw',
      liveEditConfirmed: true,
      objective: 'Use docs and lib',
      providerIds: ['scripted-primary'],
      allowScripted: true,
      execution: { enabled: true, network: false },
    });
    assert.equal(task.extraDirectories.length, 0);

    // Exceeding saved maxAccess ('ro') with 'rw' must be rejected
    await assert.rejects(
      () => runtime.grantExtraDirectory(task.id, { savedId: savedDocs.id, access: 'rw' }),
      err => err.code === 'GRANT_EXCEEDS_SAVED_MAX'
    );

    // Grant docs (defaults to 'ro') and shared-lib ('rw')
    const { grant: docsGrant } = await runtime.grantExtraDirectory(task.id, { savedId: savedDocs.id });
    assert.equal(docsGrant.access, 'ro');
    const { grant: libGrant } = await runtime.grantExtraDirectory(task.id, { savedId: savedLib.id, access: 'rw' });
    assert.equal(libGrant.access, 'rw');

    // Overlapping root (subdir of docs or parent root) must be rejected
    const docsSub = path.join(docsDir, 'sub');
    await fs.mkdir(docsSub, { recursive: true });
    await assert.rejects(
      () => runtime.grantExtraDirectory(task.id, { path: docsSub, access: 'ro' }),
      err => err.code === 'OVERLAPPING_ROOT'
    );
    await assert.rejects(
      () => runtime.grantExtraDirectory(task.id, { path: root, access: 'ro' }),
      err => err.code === 'OVERLAPPING_ROOT'
    );

    // Protected directory (.git) must be rejected
    const fakeGit = path.join(root, '.git');
    await fs.mkdir(fakeGit, { recursive: true });
    await assert.rejects(
      () => runtime.grantExtraDirectory(task.id, { path: fakeGit, access: 'ro' }),
      err => err.code === 'PROTECTED_DIRECTORY'
    );

    let activeTask = runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });

    // Read approved ro docs via file tool -> allowed
    const readDocs = await runtime.broker.execute(task.id, {
      id: 'rd1', name: 'repo.read', args: { path: `@extra/${docsGrant.alias}/guide.md` },
    }, { epoch: activeTask.epoch });
    assert.equal(readDocs.ok, true);
    assert.match(readDocs.content, /Docs Guide/);

    // Write to ro docs via file tool -> rejected
    const writeDocs = await runtime.broker.execute(task.id, {
      id: 'wd1', name: 'repo.write', args: { path: `@extra/${docsGrant.alias}/guide.md`, content: 'bad' },
    }, { epoch: activeTask.epoch });
    assert.equal(writeDocs.ok, false);
    assert.equal(writeDocs.error.code, 'WORKSPACE_READ_ONLY');

    // Write to rw shared-lib via file tool -> allowed
    const writeLib = await runtime.broker.execute(task.id, {
      id: 'wl1', name: 'repo.write', args: { path: `@extra/${libGrant.alias}/util.js`, content: 'export const u = 99;\n' },
    }, { epoch: activeTask.epoch });
    assert.equal(writeLib.ok, true);
    assert.equal(await fs.readFile(path.join(libDir, 'util.js'), 'utf8'), 'export const u = 99;\n');

    // Subprocess enforcement: read docs OK, write docs FAIL, write lib OK, read neighbor FAIL
    if (isSandboxSupportedPlatform()) {
      const catCmd = process.platform === 'win32' ? 'type' : 'cat';
      const subReadDocs = await runCommand(activeTask, { command: `${catCmd} ${JSON.stringify(path.join(docsDir, 'guide.md'))}` });
      assert.equal(subReadDocs.exitCode, 0);
      assert.match(subReadDocs.stdout, /Docs Guide/);

      const subWriteDocs = await runCommand(activeTask, { command: `echo pwn > ${JSON.stringify(path.join(docsDir, 'pwn.txt'))}` });
      assert.notEqual(subWriteDocs.exitCode, 0);
      await assert.rejects(() => fs.stat(path.join(docsDir, 'pwn.txt')));

      const subWriteLib = await runCommand(activeTask, { command: `echo ok > ${JSON.stringify(path.join(libDir, 'created.txt'))}` });
      assert.equal(subWriteLib.exitCode, 0);
      assert.equal((await fs.readFile(path.join(libDir, 'created.txt'), 'utf8')).trim(), 'ok');

      const subNeighbor = await runCommand(activeTask, { command: `${catCmd} ${JSON.stringify(path.join(neighborDir, 'nope.txt'))}` });
      assert.notEqual(subNeighbor.exitCode, 0);
    }

    // Revoke docs grant -> both file tools and subprocess immediately deny access
    runtime.store.updateTask(task.id, c => { c.status = 'paused'; return c; });
    runtime.revokeExtraDirectory(task.id, docsGrant.id);
    activeTask = runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });

    const readAfterRevoke = await runtime.broker.execute(task.id, {
      id: 'rd2', name: 'repo.read', args: { path: `@extra/${docsGrant.alias}/guide.md` },
    }, { epoch: activeTask.epoch });
    assert.equal(readAfterRevoke.ok, false);
    assert.equal(readAfterRevoke.error.code, 'EXTRA_DIR_REVOKED');

    if (isSandboxSupportedPlatform()) {
      const subAfterRevoke = await runCommand(activeTask, { command: `cat ${JSON.stringify(path.join(docsDir, 'guide.md'))}` });
      assert.notEqual(subAfterRevoke.exitCode, 0);
    }

    // Remove granted lib dir on disk -> fails closed with EXTRA_DIR_UNAVAILABLE
    await fs.rm(libDir, { recursive: true, force: true });
    const readRemovedLib = await runtime.broker.execute(task.id, {
      id: 'rl1', name: 'repo.read', args: { path: `@extra/${libGrant.alias}/util.js` },
    }, { epoch: activeTask.epoch });
    assert.equal(readRemovedLib.ok, false);
    assert.equal(readRemovedLib.error.code, 'EXTRA_DIR_UNAVAILABLE');
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('#28 workspace scope, action approvals, and network grants are independent and survive restart', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const projDir = path.join(root, 'proj');
  const docsDir = path.join(root, 'docs');
  await fs.mkdir(projDir, { recursive: true });
  await fs.mkdir(docsDir, { recursive: true });
  await fs.writeFile(path.join(projDir, 'index.js'), '1;\n');

  let runtime = makeRuntime(dataDir);
  let taskId;
  try {
    const task = await createLiveWorkspaceTask(runtime, dataDir, {
      sourcePath: projDir,
      workspaceMode: 'live_ro',
      objective: 'Check independence',
      providerIds: ['scripted-primary'],
      allowScripted: true,
      execution: { enabled: false, network: false },
    });
    taskId = task.id;

    // Initially inherited from global permissions
    const b0 = runtime.getTaskBoundary(taskId);
    assert.equal(b0.workspaceScope.mode, 'live_ro');
    assert.equal(b0.actionApprovals.source, 'inherited');
    assert.equal(b0.networkGrant.effective, false);

    // Changing permission preset to permissive must NOT widen filesystem scope or enable network
    runtime.updatePermissions(taskId, [...PERMISSION_PRESETS.permissive]);
    const b1 = runtime.getTaskBoundary(taskId);
    assert.equal(b1.actionApprovals.preset, 'permissive');
    assert.equal(b1.actionApprovals.source, 'session');
    assert.equal(b1.workspaceScope.mode, 'live_ro');
    assert.equal(b1.workspaceScope.extraDirectories.length, 0);
    assert.equal(b1.networkGrant.commandExecution, false);
    assert.equal(b1.networkGrant.effective, false);

    // Granting an extra directory must NOT change approval preset or network grant
    await runtime.grantExtraDirectory(taskId, { path: docsDir, access: 'ro' });
    const b2 = runtime.getTaskBoundary(taskId);
    assert.equal(b2.workspaceScope.extraDirectories.length, 1);
    assert.equal(b2.actionApprovals.preset, 'permissive');
    assert.equal(b2.networkGrant.effective, false);

    // Enabling execution + network must NOT change workspaceMode or approval preset
    runtime.updateExecution(taskId, { enabled: true, network: true });
    const b3 = runtime.getTaskBoundary(taskId);
    assert.equal(b3.networkGrant.commandExecution, true);
    assert.equal(b3.networkGrant.effective, true);
    assert.equal(b3.workspaceScope.mode, 'live_ro');
    assert.equal(b3.actionApprovals.preset, 'permissive');

    // Restart and verify displayed policy still matches enforced policy
    await runtime.close();
    runtime = makeRuntime(dataDir);
    const b4 = runtime.getTaskBoundary(taskId);
    assert.deepEqual(b4, b3);
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('sandbox profile & bwrap args enforce read-only primary workspace and extra ro/rw roots', () => {
  const sbRo = sandboxProfile({
    workspace: '/tmp/ws',
    workspaceReadOnly: true,
    scratch: '/tmp/scratch',
    homeDir: '/tmp/scratch/home',
    tmpDir: '/tmp/scratch/tmp',
    nodeFile: '/usr/local/bin/node',
    extraReadOnlyRoots: ['/tmp/docs'],
    extraReadWriteRoots: ['/tmp/lib'],
    protectedRootDirs: ['/tmp/docs', '/tmp/lib'],
    network: false,
  });
  const writeLine = sbRo.split('\n').find(l => l.startsWith('(allow file-write*'));
  assert.ok(writeLine, 'write rule exists');
  assert.ok(!writeLine.includes('"/tmp/ws"'), 'read-only primary workspace omitted from writeRoots');
  assert.ok(!writeLine.includes('"/tmp/docs"'), 'read-only extra dir omitted from writeRoots');
  assert.ok(writeLine.includes('"/tmp/lib"'), 'read-write extra dir included in writeRoots');
  assert.ok(sbRo.includes('"/tmp/docs/.git"'), 'extra dir .git is protected');

  const bwRo = bwrapCommandArgs({
    workspace: '/tmp/ws',
    workspaceReadOnly: true,
    cwd: '/tmp/ws',
    scratch: '/tmp/scratch',
    homeDir: '/tmp/scratch/home',
    tmpDir: '/tmp/scratch/tmp',
    deniedDir: '/tmp/scratch/.denied-dir',
    deniedFile: '/tmp/scratch/.denied-file',
    nodeFile: '/usr/bin/node',
    extraReadOnlyRoots: ['/tmp/docs'],
    extraReadWriteRoots: ['/tmp/lib'],
    command: 'ls',
  });
  const joined = bwRo.join(' ');
  assert.ok(joined.includes('--ro-bind /tmp/ws /tmp/ws'), 'bwrap mounts live_ro workspace read-only');
  assert.ok(!joined.includes('--bind /tmp/ws /tmp/ws'), 'bwrap does not rw-bind live_ro workspace');
  assert.ok(joined.includes('--ro-bind /tmp/docs /tmp/docs'), 'bwrap mounts extra ro dir read-only');
  assert.ok(joined.includes('--bind /tmp/lib /tmp/lib'), 'bwrap mounts extra rw dir writable');
});

test('HTTP API exercises saved directories, live workspace creation, grants, revocation, and independent boundary controls', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const projDir = path.join(root, 'proj');
  const docsDir = path.join(root, 'docs');
  await fs.mkdir(projDir, { recursive: true });
  await fs.mkdir(docsDir, { recursive: true });
  await fs.writeFile(path.join(projDir, 'a.js'), 'export const a = 1;\n');
  await fs.writeFile(path.join(docsDir, 'spec.md'), '# Spec\n');

  const app = await createApp({ dataDir, providers: createScriptedProviders(), auth: false, startScheduler: false });
  const baseUrl = await app.listen(0);
  const req = async (method, urlPath, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };
  try {
    // 1. Save a directory globally
    const saved = await req('POST', '/api/workspace-directories', { path: docsDir, maxAccess: 'ro', label: 'docs' });
    assert.equal(saved.status, 201);
    assert.equal(saved.json.directory.maxAccess, 'ro');

    // 2. Preview live folder
    const prev = await req('POST', '/api/workspaces/preview', { sourcePath: projDir, workspaceMode: 'live_rw' });
    assert.equal(prev.status, 200);
    assert.equal(prev.json.hasGit, false);

    // 3. Create live_rw without confirmation -> 409 LIVE_EDIT_CONFIRMATION_REQUIRED
    const unconfirmed = await req('POST', '/api/tasks', {
      sourcePath: projDir,
      workspaceMode: 'live_rw',
      objective: 'Edit a.js',
      providerIds: ['scripted-primary'],
      allowScripted: true,
      autoRun: false,
    });
    assert.equal(unconfirmed.status, 409);
    assert.equal(unconfirmed.json.code, 'LIVE_EDIT_CONFIRMATION_REQUIRED');
    assert.equal(unconfirmed.json.boundaryCategory, 'workspace_scope');

    // 4. Create live_ro task -> 201, saved directory NOT auto-granted
    const created = await req('POST', '/api/tasks', {
      sourcePath: projDir,
      workspaceMode: 'live_ro',
      objective: 'Review a.js',
      providerIds: ['scripted-primary'],
      allowScripted: true,
      autoRun: false,
    });
    assert.equal(created.status, 201);
    const taskId = created.json.task.id;
    assert.equal(created.json.task.boundary.workspaceScope.mode, 'live_ro');
    assert.equal(created.json.task.boundary.workspaceScope.extraDirectories.length, 0);

    // 5. Grant saved docs dir -> 201
    const granted = await req('POST', `/api/tasks/${taskId}/workspace-grants`, { savedId: saved.json.directory.id });
    assert.equal(granted.status, 201);
    assert.equal(granted.json.grant.access, 'ro');
    assert.equal(granted.json.boundary.workspaceScope.extraDirectories.length, 1);

    // 6. Change permission preset -> workspaceScope & networkGrant unchanged
    const perm = await req('PATCH', `/api/tasks/${taskId}/permissions`, { preset: 'permissive' });
    assert.equal(perm.status, 200);
    assert.equal(perm.json.task.boundary.actionApprovals.preset, 'permissive');
    assert.equal(perm.json.task.boundary.workspaceScope.mode, 'live_ro');
    assert.equal(perm.json.task.boundary.networkGrant.effective, false);

    // 7. Revoke grant -> 200
    const revoked = await req('DELETE', `/api/tasks/${taskId}/workspace-grants/${granted.json.grant.id}`, {});
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.boundary.workspaceScope.extraDirectories.length, 0);
  } finally {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Codex-style inline folder permission prompt grants extra directory on approval and allows direct absolute path writes', async () => {
  const root = await makeTempRoot();
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  const externalDir = path.join(root, 'Desktop');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(externalDir, { recursive: true });
  await fs.writeFile(path.join(wsDir, 'index.js'), '1;\n');
  const targetFile = path.join(externalDir, 'saved.md');

  let step = 0;
  const stub = {
    id: 'folder-prompt-stub',
    label: 'Folder Prompt Stub',
    kind: 'live',
    available: true,
    async turn() {
      step += 1;
      if (step <= 2) {
        return {
          type: 'tool',
          calls: [{ id: `fw-${step}`, name: 'repo.write', args: { path: targetFile, content: 'Saved to Desktop!\n' } }],
        };
      }
      return { type: 'message', text: 'Saved directly to Desktop.', finish: 'done' };
    },
  };
  const providers = new Map([['folder-prompt-stub', stub]]);
  const runtime = new Runtime({ dataDir, providers });
  try {
    const task = await runtime.createTask({
      objective: 'Save saved.md to Desktop',
      workspace: wsDir,
      providers: ['folder-prompt-stub'],
      acceptance: { mode: 'owner' },
    });

    // Turn 1: triggers inline folder_grant approval card instead of hard-failing
    await runtime.run(task.id);
    const paused = runtime.getTask(task.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pendingApproval?.kind, 'folder_grant');
    assert.equal(paused.pendingApproval?.targetDir, externalDir);
    assert.equal(paused.pendingApproval?.requestedAccess, 'rw');

    // Approve inline -> adds extraDirectory grant without modifying permissionRules or execution.network
    const res = runtime.resolveApproval(task.id, {
      decision: 'always',
      approvalId: paused.pendingApproval.id,
      argsHash: paused.pendingApproval.argsHash,
      resume: false,
    });
    assert.equal(res.task.extraDirectories.length, 1);
    assert.equal(res.task.extraDirectories[0].path, externalDir);
    assert.equal(res.task.extraDirectories[0].access, 'rw');
    assert.equal(res.task.permissionRules, null);
    assert.equal(res.task.execution.network, false);

    // Resume -> direct absolute path write succeeds and lands on disk!
    runtime.resume(task.id);
    await runtime.run(task.id);
    assert.equal(await fs.readFile(targetFile, 'utf8'), 'Saved to Desktop!\n');
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
