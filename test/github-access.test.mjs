import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeExecution } from '../src/context-builder.mjs';
import { validateExecution, sandboxProfile, resolveAuthenticatedGh, runCommand, isSandboxSupportedPlatform } from '../src/runner.mjs';
import { buildToolPlaybook } from '../src/prompts.mjs';

test('githubAccess execution grant requires enabled + network and clears when offline', () => {
  assert.equal(validateExecution({ enabled: true, network: true, githubAccess: true }).githubAccess, true);
  assert.equal(validateExecution({ enabled: true, network: false, githubAccess: true }).githubAccess, undefined);
  assert.equal(normalizeExecution({ enabled: true, network: true, githubAccess: true }).githubAccess, true);
  assert.equal(normalizeExecution({ network: false }, { enabled: true, network: true, githubAccess: true }).githubAccess, undefined);
  assert.throws(() => validateExecution({ enabled: true, network: true, githubAccess: 'yes' }), { code: 'INVALID_EXECUTION' });
});

test('read-only gh api GET and gh search are authenticated while mutating gh api stays unauthenticated by default', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-gh-ro-'));
  try {
    const fakeGh = path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh');
    await fs.writeFile(fakeGh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const opts = { trustedBinDirs: [dir] };
    if (process.platform !== 'win32') {
      assert.ok(await resolveAuthenticatedGh('gh api repos/lys10s/libertarium/commits?per_page=5', opts));
      assert.ok(await resolveAuthenticatedGh('gh api -X GET repos/lys10s/libertarium', opts));
      assert.ok(await resolveAuthenticatedGh('gh search repos libertarium', opts));
      assert.equal(await resolveAuthenticatedGh('gh api -X POST repos/lys10s/libertarium/issues', opts), null);
      assert.equal(await resolveAuthenticatedGh('gh api repos/lys10s/libertarium/issues -f title=hi', opts), null);
      assert.equal(await resolveAuthenticatedGh('gh api repos/lys10s/libertarium --input body.json', opts), null);
      assert.equal(await resolveAuthenticatedGh('gh auth status; gh api repos/a/b', opts), null);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('sandboxProfile with gitWritable keeps .git/config and .git/hooks write-denied while allowing git refs/objects', () => {
  const profile = sandboxProfile({
    workspace: '/tmp/repo',
    scratch: '/tmp/scratch',
    nodeFile: '/usr/local/bin/node',
    network: true,
    allowKeychain: true,
    gitReadable: true,
    gitWritable: true,
  });
  assert.match(profile, /\(literal "\/tmp\/repo\/\.git\/config"\)/);
  assert.match(profile, /\(subpath "\/tmp\/repo\/\.git\/hooks"\)/);
  assert.doesNotMatch(profile, /\(deny file-read\* file-write\*[^)]*\(subpath "\/tmp\/repo\/\.git"\)/);
});

test('tool playbook teaches agent about read-only gh and GitHub CLI & Git Privacy toggle', () => {
  const offPrompt = buildToolPlaybook(['process.run'], { execEnabled: true, networkEnabled: true, githubAccessEnabled: false });
  assert.match(offPrompt, /GitHub CLI & Git/);
  assert.match(offPrompt, /read-only gh api/);
  const onPrompt = buildToolPlaybook(['process.run'], { execEnabled: true, networkEnabled: true, githubAccessEnabled: true });
  assert.match(onPrompt, /GitHub CLI \(gh\) and HTTPS git auth .* are enabled for this chat/);
});

test('githubAccess sandbox allows git status/branch ops while still blocking .git/config and .git/hooks writes', { skip: process.platform !== 'darwin' || !isSandboxSupportedPlatform() }, async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-git-rw-')));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    await fs.writeFile(path.join(dir, 'README.md'), 'hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    const st = await fs.stat(dir);
    const task = {
      id: 'gh-access-test',
      workspace: dir,
      workspaceMode: 'live_rw',
      workspaceIdentity: { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs },
      extraDirectories: [],
      execution: { enabled: true, network: true, githubAccess: true, timeoutMs: 15000 },
    };
    const okStatus = await runCommand(task, { command: 'git status --short && git rev-parse --abbrev-ref HEAD' });
    assert.equal(okStatus.exitCode, 0, okStatus.stderr);
    assert.match(okStatus.stdout, /main/);

    const blockedConfig = await runCommand(task, { command: 'echo "# evil" >> .git/config' });
    assert.notEqual(blockedConfig.exitCode, 0, '.git/config must remain write-denied even with githubAccess');

    const blockedHook = await runCommand(task, { command: 'echo "#!/bin/sh" > .git/hooks/post-checkout' });
    assert.notEqual(blockedHook.exitCode, 0, '.git/hooks must remain write-denied even with githubAccess');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
