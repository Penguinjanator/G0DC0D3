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
      // Every spelling that writes must need GitHub access. The real gh sends DELETE, PATCH or POST for each of these.
      for (const args of ['-XDELETE repos/a/b', '-X "DELETE" repos/a/b', "-X 'DELETE' repos/a/b", '"-X" DELETE repos/a/b', '-iXDELETE repos/a/b', '-X\\DELETE repos/a/b',
        '--method "PATCH" repos/a/b', '--method=DELETE repos/a/b', '--meth"od" DELETE repos/a/b', '-ftitle=hi repos/a/b/issues', '-Ftitle=hi repos/a/b/issues', '"-f" title=hi repos/a/b/issues',
        '"--input" body.json repos/a/b', '--input=body.json repos/a/b', '-X GET -XDELETE repos/a/b', '{-XDELETE,repos/a/b}', '[-]X* repos/a/b', '-H "X-HTTP-Method-Override: DELETE" repos/a/b',
        'graphql', 'https://example.com/x', '--hostname example.com user', '--jq env.GH_TOKEN user', '--jq "env.GH_TOKEN" user', '--verbose user', 'user extra', '-X', '', 'repos/a/b -q *', 'repos/a/b -q {.x,-XDELETE}', 'repos/a/b --jq ?XDELETE', 'repos/a/b --cache [-]X*'])
        assert.equal(await resolveAuthenticatedGh('gh api ' + args, opts), null, args);
      for (const args of ['user', '/repos/a/b', '"repos/a/b/issues?per_page=5&state=open"', '--paginate repos/a/b/commits', "repos/a/b --jq '.name'", 'repos/a/b -q .name', 'repos/a/b/commits -q .[0].sha', 'repos/a/b -q "{a, b}"', '--method=GET repos/a/b', '-X get repos/a/b',
        '-H "Accept: application/vnd.github+json" repos/a/b', 'repos/a/b/pulls --jq ".[].title" --cache 1h'])
        if (!args.includes('&')) assert.ok(await resolveAuthenticatedGh('gh api ' + args, opts), args);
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

    // Check effective sandbox enforcement on disk, not just the profile text.
    const commit = await runCommand(task, { command: 'echo edited >> README.md && git add README.md && git -c commit.gpgsign=false commit -m edit' });
    assert.equal(commit.exitCode, 0, commit.stderr);
    assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir, encoding: 'utf8' }).trim(), 'edit');
    for (const [command, target] of [
      ['mv .git .git2', '.git2'],
      ['git worktree add --detach ./mac-test-worktree HEAD', '.git/worktrees'],
      ['echo x > .git/commondir', '.git/commondir'],
    ]) {
      const result = await runCommand(task, { command });
      assert.notEqual(result.exitCode, 0, target);
      await assert.rejects(fs.lstat(path.join(dir, target)), { code: 'ENOENT' });
    }

    const blockedConfig = await runCommand(task, { command: 'echo "# evil" >> .git/config' });
    assert.notEqual(blockedConfig.exitCode, 0, '.git/config must remain write-denied even with githubAccess');

    const blockedHook = await runCommand(task, { command: 'echo "#!/bin/sh" > .git/hooks/post-checkout' });
    assert.notEqual(blockedHook.exitCode, 0, '.git/hooks must remain write-denied even with githubAccess');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('on a Mac, GitHub access never lets a command change where Git reads its settings', () => {
  const profile = sandboxProfile({ workspace: '/w', scratch: '/s', homeDir: '/s/h', tmpDir: '/s/t', nodeFile: '/n/node', gitReadable: true, gitWritable: true });
  const denied = profile.split('\n').filter(line => line.startsWith('(deny file-write*')).join('\n');
  // Git runs programs named in its config, also when the user runs it later outside the sandbox.
  const rules = [...denied.matchAll(/\(regex #"([^"]+)"\)/g)].map(match => new RegExp(match[1].replaceAll('\\\\', '\\')));
  const blocked = file => denied.includes(`(literal "${file}")`) || [...denied.matchAll(/\(subpath "([^"]+)"\)/g)].some(match => file === match[1] || file.startsWith(match[1] + '/')) || rules.some(rule => rule.test(file));
  for (const file of ['/w/.git', '/w/.GIT', '/w/.git/config', '/w/.git/hooks/pre-commit', '/w/.git/commondir', '/w/.git/CommonDir', '/w/.git/config.worktree', '/w/.git/modules/x/config', '/w/.git/worktrees/x/commondir']) assert.ok(blocked(file), file);
  for (const file of ['/w/.git/index', '/w/.git/index.lock', '/w/.git/HEAD', '/w/.git/refs/heads/feature', '/w/.git/objects/ab/cd', '/w/.git/FETCH_HEAD', '/w/.gitignore', '/w/src/config']) assert.ok(!blocked(file), file);
});
