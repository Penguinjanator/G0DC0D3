import test from 'node:test';
import { auditFolder } from './helpers/audit-folder.mjs';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';
import { evaluatePermission, questionText } from '../src/permissions.mjs';
import { bwrapCommandArgs, sandboxProfile } from '../src/runner.mjs';
import { resolveTaskTargetRoot } from '../src/workspace-grants.mjs';
import { createGitPatch, repositoryPrefix, withExecutable } from '../src/patch-export.mjs';
import { createSession } from '../src/session.mjs';

const read = async name => (await fs.readFile(new URL(`../public/${name}`, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
const pick = (source, name) => { const start = source.indexOf(`function ${name}(`); assert.ok(start >= 0, name); return source.slice(start, source.indexOf('\n}', start) + 2); };
async function box(t, calls, { files = { 'a.txt': 'a\n' }, rules = [{ tool: '*', action: 'allow', reason: 't' }], ...extra } = {}) {
  const dir = await auditFolder(t, () => runtime.close(), os.homedir()), source = path.join(dir, 'source'); await fs.mkdir(source, { recursive: true });
  for (const [name, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true }); await fs.writeFile(path.join(source, name), text); }
  let n = 0; const queue = [...calls];
  const model = { id: 'm', label: 'm', kind: 'http', available: true, async turn() { const next = queue.shift(); return next ? { type: 'tool', calls: [{ id: `c${n++}`, ...next }] } : { type: 'message', finish: 'done', text: 'Done.' }; } };
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), startScheduler: false, providers: new Map([['m', model]]) });
  const task = await createImportedTask(runtime, path.join(dir, 'data'), { objective: 'Work', sourcePath: source, providerIds: ['m'], ...extra });
  runtime.store.updateTask(task.id, current => { current.permissionRules = rules; return current; });
  return { dir, source, runtime, id: task.id, workspace: task.workspace, queue, ops: () => runtime.getOperations(task.id) };
}

test('a rule for a folder holds for every way to write the path', () => {
  const rules = [{ tool: '*', action: 'allow' }, { tool: 'repo.read', pattern: 'private/*', action: 'deny' }, { tool: 'repo.write', pattern: '/work/p/locked/*', action: 'deny' }];
  const task = { workspace: '/work/p', extraDirectories: [{ path: '/home/me/docs', alias: 'docs' }] };
  for (const name of ['private/a', './private/a', './/private//a', '/work/p/private/a']) assert.equal(evaluatePermission(rules, 'repo.read', { path: name }, task).action, 'deny', name);
  assert.equal(evaluatePermission(rules, 'repo.write', { path: 'locked/x' }, task).action, 'deny', 'a full-path rule holds for a short path');
  const shared = [...rules, { tool: 'repo.read', pattern: '@extra/docs/secret*', action: 'deny' }];
  assert.equal(evaluatePermission(shared, 'repo.read', { path: '/home/me/docs/secret.txt' }, task).action, 'deny');
  for (const name of ['public/a', '/work/p2/private/a', 'x/private/a']) assert.equal(evaluatePermission(rules, 'repo.read', { path: name }, task).action, 'allow', name);
});

test('the place of the project on the disk never counts for a path rule', () => {
  const ask = { tool: 'repo.write', action: 'ask' }, check = (rules, tool, name, workspace) => evaluatePermission(rules, tool, { path: name }, { workspace }).action;
  assert.equal(check([ask, { tool: 'repo.write', pattern: '*test*', action: 'allow' }], 'repo.write', 'src/pay.js', '/home/u/latest-site'), 'ask');
  assert.equal(check([ask, { tool: 'repo.write', pattern: '*test*', action: 'allow' }], 'repo.write', '/home/u/latest-site/src/pay.js', '/home/u/latest-site'), 'ask');
  assert.equal(check([ask, { tool: 'repo.write', pattern: 'src/*', action: 'allow' }], 'repo.write', './src/pay.js', '/w'), 'allow');
  assert.equal(check([{ tool: 'repo.read', pattern: 'private/*', action: 'deny' }, { tool: 'repo.read', pattern: '*public*', action: 'allow' }], 'repo.read', 'private/a', '/srv/public/app'), 'deny');
  assert.equal(check([{ tool: 'repo.*', pattern: '*/build/*', action: 'deny' }], 'repo.read', 'src/a.js', '/home/u/build/app'), 'allow');
  assert.equal(check([{ tool: 'repo.*', pattern: '*/build/*', action: 'deny' }], 'repo.read', '/home/u/build/app/src/a.js', '/home/u/build/app'), 'allow');
});

test('a question shows what will really happen', async t => {
  assert.equal(questionText('repo.move', { from: 'a', to: 'b/c' }), 'a → b/c');
  assert.equal(questionText('process.run', { command: 'rm -r old', cwd: 'photos' }), 'rm -r old\n(in folder photos)');
  assert.match(questionText('mcp.call', { server: 'tickets', tool: 'create', arguments: { to: 'sam' } }), /tickets:create\n[^]*"to": "sam"/);
  const command = `echo ${'x'.repeat(200)} && echo LAST`;
  const { runtime, id } = await box(t, [{ name: 'process.run', args: { command } }], { rules: [{ tool: '*', action: 'allow' }] });
  await runtime.run(id);
  const approval = runtime.getTask(id).pendingApproval;
  assert.equal(approval.kind, 'command_grant');
  assert.equal(approval.target, command);
});

test('a yes that lasts for the chat says so in Conclave', async () => {
  const conclave = await read('conclave.js'), snapshot = await fs.readFile(new URL('../src/runtime-subagents-conclave.mjs', import.meta.url), 'utf8');
  assert.match(conclave, /connection \|\| helper \|\| lasting \? 'Allow for this chat'/);
  assert.match(snapshot, /'folder_grant', 'command_grant'[^\n]*'Allow for this chat'/);
});

test('taking access away stops the background jobs that still use it', async t => {
  const { runtime, id } = await box(t, []); const stopped = [];
  runtime.broker.daemons.stopAllForTask = async task => { stopped.push(task); };
  runtime.updateExecution(id, { enabled: true, network: true, timeoutMs: 10000 });
  assert.deepEqual(stopped, [], 'more access stops nothing');
  runtime.updateExecution(id, { enabled: true, network: false, timeoutMs: 10000 });
  assert.deepEqual(stopped, [id]);
  const shared = await auditFolder(t, null, os.homedir()), { grant } = await runtime.grantExtraDirectory(id, { path: shared, access: 'rw' });
  runtime.revokeExtraDirectory(id, grant.id);
  assert.equal(stopped.length, 2);
});

test('keys inside a shared folder stay closed', async t => {
  const shared = await auditFolder(t, null, os.homedir()); await fs.mkdir(path.join(shared, '.ssh')); await fs.writeFile(path.join(shared, '.ssh', 'id'), 'KEYTEXT'); await fs.writeFile(path.join(shared, 'note.txt'), 'hello');
  const { runtime, id, queue, ops } = await box(t, []);
  await runtime.grantExtraDirectory(id, { path: shared, access: 'ro', alias: 'home' });
  const task = runtime.getTask(id);
  for (const name of ['@extra/home/.ssh/id', path.join(shared, '.SSH', 'id')]) await assert.rejects(resolveTaskTargetRoot(task, name), { code: 'PROTECTED_DIRECTORY' });
  queue.push({ name: 'repo.search', args: { query: 'KEYTEXT', path: '@extra/home' } }, { name: 'repo.list', args: {} }, { name: 'repo.read', args: { path: '@extra/home/note.txt' } });
  await runtime.run(id);
  const text = JSON.stringify(ops().map(op => op.result));
  assert.ok(text.includes('hello') && !text.includes('.ssh'), text.slice(0, 600));
  if (['linux', 'darwin'].includes(process.platform)) {
    const keys = ['.ssh', '.AWS', '.gnupg', '.kube'].map(name => path.join(shared, 'a.b', name, 'id_test'));
    for (const key of keys) {
      await fs.mkdir(path.dirname(key), { recursive: true });
      await fs.writeFile(key, 'DEEPKEY');
    }
    runtime.updateExecution(id, { enabled: true, network: false, timeoutMs: 20000 });
    queue.push({ name: 'process.run', args: { command: `cat ${keys.map(key => JSON.stringify(key)).join(' ')}; cat ${JSON.stringify(path.join(shared, 'note.txt'))}` } });
    const sent = await runtime.submitMessage(id, 'Go on', undefined, 'queue'); if (sent.start) await runtime.run(id);
    const run = ops().find(op => op.name === 'process.run');
    if (run.result?.error?.code === 'ISOLATION_UNAVAILABLE') return t.skip('No OS sandbox');
    assert.equal(run.result.stdout, 'hello', JSON.stringify(run.result));
  }
  const profile = sandboxProfile({ workspace: '/w', scratch: '/s', nodeFile: '/n', extraReadOnlyRoots: ['/shared'] });
  assert.ok(profile.includes('(require-all (subpath "/shared")') && profile.includes('[sS][sS][hH]'), profile);
});

test('values for a program never stand in its arguments', async () => {
  const runner = await fs.readFile(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  assert.match(runner, /useSanitizedSpawnEnv: true/);
  const args = bwrapCommandArgs({ workspace: '/w', scratch: '/s', nodeFile: '/n', env: { TICKETS_TOKEN: 'hidden-value' }, command: ['true'], useSanitizedSpawnEnv: true });
  assert.ok(!args.join(' ').includes('hidden-value'));
});

test('a placeholder for a hidden key is never saved over the key', async t => {
  const key = 'sk-' + 'a1B2c3D4'.repeat(6);
  const made = await box(t, [{ name: 'repo.read', args: { path: 'config.js' } }], { files: { 'config.js': `const key = "${key}";\n` } });
  made.queue.push({ name: 'repo.write', args: { path: 'config.js', content: 'const key = "[redacted secret]";\n' } });
  await made.runtime.run(made.id);
  assert.ok((await fs.readFile(path.join(made.workspace, 'config.js'), 'utf8')).includes(key));
});

test('undo takes back edits without a checkpoint first, and keeps line endings', async t => {
  const { runtime, id, workspace } = await box(t, [{ name: 'repo.write', args: { path: 'a.txt', content: 'two\r\n' } }], { files: { 'a.txt': 'one\r\n', 'b.txt': 'b\r\n' } });
  await runtime.run(id);
  await fs.writeFile(path.join(workspace, 'b.txt'), 'changed\r\n');
  await runtime.rewindTask(id, 1);
  assert.equal(await fs.readFile(path.join(workspace, 'b.txt'), 'utf8'), 'b\r\n');
  assert.equal(await fs.readFile(path.join(workspace, 'a.txt'), 'utf8'), 'two\r\n', 'the finished step stays');
});

test('a patch keeps the run permission and the place in a larger repository, and names a file it cannot hold', async t => {
  const dir = await auditFolder(t, null, os.homedir()), app = path.join(dir, 'packages', 'app'); await fs.mkdir(app, { recursive: true }); await fs.writeFile(path.join(app, 'a.txt'), 'one\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q'); git('config', 'core.autocrlf', 'false'); git('add', '.'); git('commit', '-qm', 'first');
  const copy = await auditFolder(t, null, os.homedir()); await fs.writeFile(path.join(copy, 'run.sh'), '#!/bin/sh\n'); await fs.chmod(path.join(copy, 'run.sh'), 0o755);
  const prefix = await repositoryPrefix(app);
  assert.equal(prefix, 'packages/app/');
  assert.equal(await repositoryPrefix(copy), '');
  const patch = createGitPatch(await withExecutable(copy, [{ path: 'a.txt', before: 'one\n', after: 'two\n' }, { path: 'run.sh', before: null, after: '#!/bin/sh\n' }]), { prefix });
  await fs.writeFile(path.join(copy, 'p.patch'), patch);
  execFileSync('git', ['apply', path.join(copy, 'p.patch')], { cwd: app });
  assert.equal(await fs.readFile(path.join(app, 'a.txt'), 'utf8'), 'two\n');
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(app, 'run.sh'))).mode & 0o100);
  assert.throws(() => createGitPatch([{ path: 'logo.png', before: null, after: null, binary: true }]), /logo\.png is not\. Copy that file/);
});

test('the review counts a large edited file and labels images by what happened', async () => {
  const source = await read('timeline.js'), context = {};
  vm.runInNewContext(['lineOperations', 'computeHunks', 'changeKind', 'diffFileStats', 'reconstructFileWithHunkAction'].map(name => pick(source, name)).join('\n'), context);
  const before = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n') + '\n', after = before.replace('line 1500\n', 'changed\nadded\n');
  const { hunks, added, removed } = context.diffFileStats({ before, after });
  assert.deepEqual([added, removed, hunks.length, hunks[0].changedAt], [2, 1, 1, 1501]);
  assert.equal(context.reconstructFileWithHunkAction(before, after, 0, 'reject'), before);
  const other = Array.from({ length: 3000 }, (_, i) => `other ${i}`).join('\n') + '\n', whole = context.diffFileStats({ before, after: other });
  assert.deepEqual([whole.hunks, whole.added, whole.removed], [null, 3000, 3000]);
  assert.deepEqual([[null, 5], [5, null], [5, 6]].map(([beforeBytes, afterBytes]) => context.changeKind({ binary: true, before: null, after: null, beforeBytes, afterBytes })), ['Added', 'Deleted', 'Modified']);
});

test('two copies of the app in one browser keep their own sign-in', () => {
  const one = createSession(), two = createSession(), jar = [];
  const token = session => session.accessUrl('').split('=')[1];
  for (const [session, localPort] of [[one, 4317], [two, 4327]]) session.exchange(token(session), { socket: { localPort }, setHeader: (_, value) => jar.push(value.split(';')[0]) });
  assert.equal(new Set(jar.map(item => item.split('=')[0])).size, 2);
  for (const session of [one, two]) assert.equal(session.accepts({ headers: { cookie: jar.join('; ') } }), true);
  assert.equal(createSession().accepts({ headers: { cookie: jar.join('; ') } }), false);
});

test('one window never erases the unsent text of another', async () => {
  const app = await read('app.js'), start = app.indexOf('// Chats whose draft this window changed'), end = app.indexOf("if (typeof window !== 'undefined') {", start);
  const store = new Map(), localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) };
  const open = () => { const context = { localStorage, composerDrafts: new Map(), composerDraftTimes: new Map(), draftStorageAvailable: true, setTimeout: () => 0, clearTimeout() {}, Date, JSON, Number, Array, Map, Set }; vm.runInNewContext(app.slice(start, end) + pick(app, 'saveComposerDraft'), context); return context; };
  const one = open(), two = open();
  one.saveComposerDraft('A', 'long text', { immediate: true });
  two.saveComposerDraft('B', 'x', { immediate: true });
  assert.deepEqual(JSON.parse(store.get('g0dc0d3.drafts.v1')).map(row => row.key).sort(), ['A', 'B']);
  one.saveComposerDraft('A', '');
  assert.deepEqual(JSON.parse(store.get('g0dc0d3.drafts.v1')).map(row => row.key), ['B']);
  // Both windows are on the same chat. What window one sends must not take the text of window two.
  const box = { value: '' }, events = {};
  const listener = app.slice(app.indexOf("  window.addEventListener('storage', event => {"), app.indexOf('\n  });\n', app.indexOf("  window.addEventListener('storage', event => {")) + 6);
  Object.assign(two, { composerScope: 'C', $: () => box, window: { addEventListener: (name, run) => { events[name] = run; } } });
  vm.runInNewContext(listener, two);
  two.saveComposerDraft('C', box.value = 'typed in window two', { immediate: true });
  one.readStoredDrafts(); one.saveComposerDraft('C', '', { immediate: true });
  events.storage({ key: 'g0dc0d3.drafts.v1' });
  two.flushComposerDraftStorage();
  assert.equal(JSON.parse(store.get('g0dc0d3.drafts.v1')).find(row => row.key === 'C')?.text, 'typed in window two');
  two.forgetAllComposerDrafts(); one.flushComposerDraftStorage();
  assert.equal(store.has('g0dc0d3.drafts.v1'), false, 'cleared drafts stay cleared');

  // Hold the shared lock while eight independent windows all have a save pending.
  const pending = [], locks = { request(name, write) {
    assert.equal(name, 'g0dc0d3-drafts');
    return new Promise(resolve => pending.push(() => resolve(write())));
  } };
  const windows = Array.from({ length: 8 }, open);
  windows.forEach((tab, i) => {
    tab.navigator = { locks };
    tab.saveComposerDraft('chat-' + i, 'draft ' + i, { immediate: true });
  });
  assert.equal(pending.length, 8);
  pending.splice(0).reverse().forEach(save => save());
  const rows = JSON.parse(store.get('g0dc0d3.drafts.v1'));
  assert.deepEqual(rows.map(row => row.text).sort(), windows.map((_, i) => 'draft ' + i));
  windows[1].saveComposerDraft('chat-1', 'queued', { immediate: true });
  windows[0].forgetAllComposerDrafts();
  pending.shift()();
  assert.equal(store.has('g0dc0d3.drafts.v1'), false, 'a queued save cannot resurrect cleared drafts');
});

test('Alt Y and Alt N never answer a question in the middle of a text', async () => {
  assert.match(await read('app.js'), /event\.target\.id === 'composer-input' && \(event\.target\.value \|\| \(event\.code === 'KeyN' && \/Mac\/\.test/);
});

test('a tidy view of a JSON file never changes its numbers', async () => {
  assert.match(await read('file-preview.js'), /if \(bare\(tidy\) === bare\(plain\)\) content = tidy;/);
});

test('round and square brackets mark maths, and ordinary escaped brackets stay text', async () => {
  const context = { window: {}, document: undefined, console }; context.globalThis = context;
  vm.runInNewContext(await read('message-format.js') + '\n;globalThis.render = messageMarkdown;', context);
  assert.equal(context.render('So \\(a_1*b*c\\) holds.').replace(/<[^>]+>/g, ''), context.render('So $a_1*b*c$ holds.').replace(/<[^>]+>/g, ''));
  assert.match(context.render('Text\n\\[\n\\frac{n}{2}\n\\]\nafter'), /md-math-block/);
  assert.match(context.render('\\[see this\n\n```js\nconst a = 1;\n```\nlast\\]'), /const a = 1|hljs/);
  assert.ok(!context.render('\\[see this\n\n```js\nconst a = 1;\n```\nlast\\]').includes('md-math'));
  assert.match(context.render('It is \\(read-only\\) or \\(on/off\\).'), /\(read-only\) or \(on\/off\)/);
  assert.match(context.render('See \\[not a link\\] and \\(a note\\) here.'), /\[not a link\] and \(a note\)/);
});

test('a background command survives the reply and stops when Shell is disabled', { skip: process.platform === 'win32' }, async t => {
  const { runtime, id, ops } = await box(t, [{ name: 'process.start', args: { command: 'node -e "setTimeout(() => {}, 30000)"', waitMs: 200 } }]);
  runtime.updateExecution(id, { enabled: true, network: false, timeoutMs: 20000 });
  await runtime.run(id);
  const started = ops().find(op => op.name === 'process.start')?.result;
  if (started?.error?.code === 'ISOLATION_UNAVAILABLE') return t.skip('No OS sandbox');
  const daemons = runtime.broker.daemons;
  const record = daemons.byTask.get(id)?.values().next().value;
  assert.ok(record?.running, JSON.stringify(started));
  runtime.updateExecution(id, { enabled: false });
  for (let i = 0; i < 100 && daemons.byTask.has(id); i++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(daemons.byTask.has(id), false);
  assert.equal(record.running, false);
});
