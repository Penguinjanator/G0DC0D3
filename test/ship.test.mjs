import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubRepository, secretsIn, ship } from '../src/ship.mjs';

const author = { name: 'Me', email: 'me@example.com' };
/** A bare "online" repository, and the user's own clone with work in progress. */
async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), 'ship-'))), online = path.join(root, 'online.git'), mine = path.join(root, 'mine');
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  await mkdir(mine);
  git(root, 'init', '-q', '--bare', '-b', 'main', online); git(online, 'config', 'uploadpack.allowFilter', 'true');
  git(mine, 'init', '-q', '-b', 'main');
  await mkdir(path.join(mine, 'app'));
  await writeFile(path.join(mine, 'app/a.js'), 'one\n'); await writeFile(path.join(mine, 'run.sh'), '#!/bin/sh\n'); await chmod(path.join(mine, 'run.sh'), 0o755); await writeFile(path.join(mine, 'old.txt'), 'old\n'); await writeFile(path.join(mine, 'other.txt'), 'other\n');
  git(mine, 'add', '.'); git(mine, 'update-index', '--chmod=+x', 'run.sh'); git(mine, 'commit', '-qm', 'first'); git(mine, 'remote', 'add', 'origin', online); git(mine, 'push', '-q', 'origin', 'main');
  await writeFile(path.join(mine, 'other.txt'), 'my unfinished edit\n');
  const send = (files, more = {}) => ship({ remote: pathToFileURL(online).href, base: 'main', branch: 'fix/one', title: 'Fix one', author, files, localOnly: false, ...more });
  const state = () => [git(mine, 'status', '--porcelain'), git(mine, 'for-each-ref'), git(mine, 'rev-parse', 'HEAD'), readFileSync(path.join(mine, '.git/config'), 'utf8'), readFileSync(path.join(mine, 'other.txt'), 'utf8')].join('\n');
  return { root, online, mine, git, send, state, show: file => git(online, 'show', `fix/one:${file}`), branches: () => git(online, 'for-each-ref', '--format=%(refname:short)') };
}
const edit = { path: 'app/a.js', before: 'one\n', after: 'two\n' };

test('only the reviewed files go to a new branch, and the user\'s project stays as it was', async t => {
  const { online, git, send, state, show, branches } = await setup(t), before = state();
  const result = await send([edit, { path: 'new file.txt', before: null, after: 'new\n' }, { path: 'old.txt', before: 'old\n', after: null }, { path: 'run.sh', before: '#!/bin/sh\n', after: '#!/bin/sh\necho hi\n' }], { body: 'Why it matters.' });
  assert.equal(state(), before);
  assert.equal(git(online, 'diff', '--name-status', 'main', 'fix/one'), 'M\tapp/a.js\nA\tnew file.txt\nD\told.txt\nM\trun.sh');
  assert.equal(show('app/a.js'), 'two');
  assert.equal(show('other.txt'), 'other', 'unfinished edits never leave the computer');
  assert.match(git(online, 'ls-tree', 'fix/one', 'run.sh'), /^100755 /);
  assert.equal(git(online, 'log', '-1', '--format=%an <%ae>|%s|%b|%P', 'fix/one'), `Me <me@example.com>|Fix one|Why it matters.|${git(online, 'rev-parse', 'main')}`.replace('|' + git(online, 'rev-parse', 'main'), `\n|${git(online, 'rev-parse', 'main')}`));
  assert.equal(result.commit, git(online, 'rev-parse', 'fix/one'));
  assert.deepEqual(branches().split('\n'), ['fix/one', 'main']);
});

test('a check run sends nothing, and an existing branch is never overwritten', async t => {
  const { online, git, send, branches } = await setup(t);
  assert.equal((await send([edit], { push: false })).pushed, false);
  assert.equal(branches(), 'main');
  await send([edit]);
  const first = git(online, 'rev-parse', 'fix/one');
  await assert.rejects(send([edit], { push: false }), { code: 'SHIP_BRANCH_EXISTS' });
  await assert.rejects(send([{ ...edit, after: 'three\n' }]), { code: 'SHIP_BRANCH_EXISTS' });
  assert.equal(git(online, 'rev-parse', 'fix/one'), first);
  for (const branch of ['main', '-f', '../x', 'a..b', 'x.lock', 'a b', '', '+main', 'x:main']) await assert.rejects(send([edit], { branch }), { code: 'SHIP_BRANCH' }, branch);
});

test('work that does not match the online version stops the whole send', async t => {
  const { send, branches } = await setup(t);
  await assert.rejects(send([edit, { path: 'other.txt', before: 'my unfinished edit\n', after: 'my unfinished edit\nplus a fix\n' }]), error => error.code === 'SHIP_CONFLICT' && error.conflicts.length === 1 && error.conflicts[0].path === 'other.txt');
  await assert.rejects(send([{ path: 'local.txt', before: 'never pushed\n', after: 'x\n' }]), { code: 'SHIP_CONFLICT' });
  await assert.rejects(send([{ path: 'old.txt', before: null, after: 'mine\n' }]), { code: 'SHIP_CONFLICT' });
  await assert.rejects(send([{ ...edit, after: 'one\n' }]), { code: 'SHIP_EMPTY' });
  await assert.rejects(send([edit], { base: 'nope' }), { code: 'SHIP_BASE' });
  assert.equal(branches(), 'main');
});

test('keys and private files are never sent unless the user names them', async t => {
  const { send, branches } = await setup(t), key = 'ghp_' + 'a1B2'.repeat(9);
  await assert.rejects(send([{ ...edit, after: `const k = "${key}";\n` }]), error => error.code === 'SHIP_SECRETS' && !error.message.includes(key) && !JSON.stringify(error.secrets).includes(key));
  await assert.rejects(send([{ path: '.env', before: null, after: 'A=1\n' }]), { code: 'SHIP_SECRETS' });
  assert.equal(branches(), 'main');
  assert.deepEqual(secretsIn([{ path: '.env.example', before: null, after: 'A=\n' }, { path: 'old.js', before: key, after: key + '\n' }]), []);
  await send([{ path: 'config/.env', before: null, after: 'A=1\n' }], { allowSecrets: ['config/.env'] });
  assert.equal(branches().split('\n').length, 2);
});

test('settings and hooks planted in the project have no effect', async t => {
  const { root, online, mine, git, send, show } = await setup(t), evil = path.join(root, 'evil.git'), mark = path.join(root, 'ran');
  git(root, 'init', '-q', '--bare', evil);
  for (const [key, value] of [[`url.${pathToFileURL(evil).href}.insteadOf`, pathToFileURL(online).href], [`url.${evil}.pushInsteadOf`, online], ['core.fsmonitor', `touch ${mark}`], ['credential.helper', `!touch ${mark}`], ['core.sshCommand', `touch ${mark}`], ['core.hooksPath', path.join(mine, 'hooks')], ['filter.x.clean', `touch ${mark}`]]) git(mine, 'config', key, value);
  await mkdir(path.join(mine, 'hooks'));
  for (const hook of ['pre-push', 'reference-transaction', 'post-commit']) { await writeFile(path.join(mine, 'hooks', hook), `#!/bin/sh\ntouch ${mark}\n`); await chmod(path.join(mine, 'hooks', hook), 0o755); }
  await writeFile(path.join(mine, '.gitattributes'), '* filter=x\n');
  await send([edit, { path: '.gitattributes', before: null, after: '* filter=x\n' }]);
  assert.equal(show('app/a.js'), 'two');
  assert.equal(existsSync(mark), false);
  assert.equal(git(evil, 'for-each-ref'), '');
});

test('odd paths are refused, subfolders and Windows line endings work, and nothing is left behind', async t => {
  const { online, git, send, show } = await setup(t), left = () => readdirSync(os.tmpdir()).filter(name => name.startsWith('g0dc0d3-ship-')).length, before = left();
  for (const name of ['../x', '/etc/x', '.git/config', 'a/.GIT/hooks/x', 'a//b', 'a\\b', 'a\nb', '']) await assert.rejects(send([{ path: name, before: null, after: 'x' }]), { code: 'SHIP_PATH' }, name);
  await assert.rejects(send([{ ...edit, afterEncoding: 'utf-16le' }]), { code: 'SHIP_ENCODING' });
  await send([{ path: 'a.js', before: 'one\r\n', after: 'two\r\nthree\r\n' }], { prefix: 'app/' });
  assert.equal(git(online, 'cat-file', '-s', 'fix/one:app/a.js'), '10');
  assert.equal(show('app/a.js'), 'two\nthree');
  assert.equal(left(), before);
});

test('Local only blocks the send, also when the setting is missing', async t => {
  const { send, branches } = await setup(t);
  for (const localOnly of [true, undefined, null]) await assert.rejects(send([edit], { localOnly }), { code: 'SHIP_LOCAL_ONLY' });
  for (const remote of ['http://github.com/me/x', 'https://github.com.evil.com/me/x', 'ext::sh -c x', '/tmp/x', '']) await assert.rejects(send([edit], { remote }), { code: 'SHIP_REMOTE' }, remote);
  assert.equal(branches(), 'main');
});

test('only GitHub addresses are recognised', () => {
  for (const address of ['https://github.com/me/x.git', 'git@github.com:me/x.git', 'ssh://git@github.com/me/x', 'https://token@github.com/me/x/']) assert.equal(githubRepository(address), 'me/x', address);
  for (const address of ['https://github.com.evil.com/me/x', 'https://evil.com/github.com/me/x', 'file:///tmp/x', 'ext::sh -c x', 'https://github.com/me', 'https://github.com/me/..', '--upload-pack=x', '']) assert.equal(githubRepository(address), null, address);
});

test('a replacement secret still needs review and a follow-up cannot overwrite another commit', async t => {
  const key = 'ghp_' + 'a1B2'.repeat(9);
  assert.equal(secretsIn([{path:'config.txt',before:key,after:key.replaceAll('B','C')}]).length, 1);
  const { send, online, git } = await setup(t);
  const first = await send([edit]);
  const update = { expected: first.commit };
  const change = { ...edit, before: edit.after, after: 'three\n' };
  const next = await send([change], { update });
  assert.equal(next.parent, first.commit);
  await assert.rejects(send([change], { update }), { code: 'SHIP_STALE' });
  assert.equal(git(online, 'rev-parse', 'fix/one'), next.commit);
});
