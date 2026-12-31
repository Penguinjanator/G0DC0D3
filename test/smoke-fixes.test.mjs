import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';
import { finishWarning, unreportedSave } from '../src/finish-check.mjs';
import { taskOutcome } from '../src/outcomes.mjs';
import { APP_STORAGE, isProtectedDirectoryPath, revalidateTaskSandboxRoots, resolveTaskTargetRoot } from '../src/workspace-grants.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';
import { createApp } from '../src/server.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const reply = text => ({ type: 'message', finish: 'done', text });
const call = (name, args, id = 'c1') => ({ type: 'tool', calls: [{ id, name, args }] });

/** The default folder of `npm start`: a data folder named .g0dc0d3. */
async function fromSource(t, script, name = '.g0dc0d3') {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'from-source-')));
  const source = path.join(dir, 'project'), dataDir = path.join(dir, name);
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'calc.js'), 'export const add = (a, b) => a - b;\n');
  const seen = [];
  const provider = { id: 'a', label: 'A', kind: 'scripted', async turn(context) { seen.push(JSON.stringify(context)); return script.shift() || reply('Finished.'); } };
  const runtime = new Runtime({ dataDir, providers: new Map([['a', provider]]) });
  t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const task = await createImportedTask(runtime, dataDir, { objective: 'Repair add in calc.js', sourcePath: source, providerIds: ['a'], allowScripted: true,
    permissionRules: [{ tool: '*', pattern: '*', action: 'allow' }] });
  return { dir, source, dataDir, runtime, task, seen };
}

test('started from source, the agent can write, edit, move and delete files in its private copy', { skip: !isSandboxSupportedPlatform() }, async t => {
  const fixed = 'export const add = (a, b) => a + b;\n';
  const { source, runtime, task } = await fromSource(t, [
    call('repo.write', { path: 'calc.js', content: fixed }, 'c1'),
    call('repo.write', { path: 'notes/new.txt', content: 'one\n' }, 'c2'),
    call('repo.patch', { path: 'notes/new.txt', oldText: 'one', newText: 'two' }, 'c3'),
    call('repo.move', { from: 'notes/new.txt', to: 'moved.txt' }, 'c4'),
    call('repo.write', { path: '@artifacts/report.md', content: '# Report\n' }, 'c5'),
    call('repo.write', { path: 'gone.txt', content: 'x' }, 'c6'),
    call('repo.delete', { path: 'gone.txt' }, 'c7'),
  ]);
  await runtime.run(task.id);
  const failed = runtime.getOperations(task.id).filter(op => op.result?.ok === false).map(op => [op.name, op.result.error]);
  assert.deepEqual(failed, []);
  assert.equal(await fs.readFile(path.join(task.workspace, 'calc.js'), 'utf8'), fixed);
  assert.equal(await fs.readFile(path.join(task.workspace, 'moved.txt'), 'utf8'), 'two\n');
  await assert.rejects(fs.stat(path.join(task.workspace, 'gone.txt')));
  assert.match(await fs.readFile(path.join(source, 'calc.js'), 'utf8'), /a - b/, 'the project itself is untouched');
});

test('the data folder and every other protected folder stay closed', async t => {
  const { dir, dataDir, runtime, task } = await fromSource(t, []);
  const open = { appStorage: true };
  const systemFolder = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/etc/x';
  for (const folder of [dataDir, path.join(dir, '.git', 'x'), path.join(dir, '.ssh', 'x'), path.join(task.workspace, '.git'), path.join(task.workspace, '.claude', 'x'), systemFolder])
    assert.equal(isProtectedDirectoryPath(folder, open), true, folder);
  assert.equal(isProtectedDirectoryPath(task.workspace), true, 'nothing changes without the mark');
  assert.equal(isProtectedDirectoryPath(task.workspace, open), false);

  const marked = async (value, root = '') => (await resolveTaskTargetRoot({ ...task, ...value }, root || 'a.txt', { writing: true, dataDir }))[APP_STORAGE];
  assert.equal(await marked({}), true);
  assert.equal(await marked({ workspace: dataDir }), false, 'the data folder is no private copy');
  assert.equal(await marked({ workspace: path.join(dataDir, 'workspaces') }), false, 'nor is the folder that holds all copies');
  assert.equal(await marked({ workspace: dir }), false);

  assert.equal(await marked({ workspace: path.join(task.workspace, 'child') }), false);
  assert.equal(await marked({ workspace: path.join(dataDir, 'crews', 'one') }), false);
  assert.equal(await marked({ workspace: path.join(dataDir, 'crews', 'one', 'solver-1') }), true);
  assert.equal(await marked({ workspace: path.join(dataDir, 'subagents', 'one', 'worker-1') }), true);
  assert.equal(await marked({ workspace: path.join(dataDir, 'dream-workspaces', 'one') }), true);
  assert.equal(await marked({}, '@artifacts/x'), true);
  assert.equal(await marked({ artifactsDir: path.join(dataDir, 'artifacts', 'other') }, '@artifacts/x'), false);
  assert.equal(await marked({ artifactsDir: task.workspace }, '@artifacts/x'), false);
  assert.equal(isProtectedDirectoryPath(path.join(task.workspace, '.g0dc0d3', 'nested'), open), true);
  assert.equal((await resolveTaskTargetRoot(task, 'a.txt', { dataDir }))[APP_STORAGE], false, 'read tools need no exception');

  // A project cannot be opened there, and a name in a saved task or a request does not count as the mark.
  await assert.rejects(createImportedTask(runtime, dataDir, { objective: 'x', sourcePath: task.workspace, providerIds: ['a'], allowScripted: true }), { code: 'PROTECTED_DIRECTORY' });
  const stat = await fs.stat(task.workspace);
  const live = JSON.parse(JSON.stringify({ workspace: task.workspace, workspaceMode: 'live_rw', workspaceIdentity: { dev: stat.dev, ino: stat.ino }, appStorage: true, 'app storage': true, extraDirectories: [] }));
  await assert.rejects(revalidateTaskSandboxRoots(live), { code: 'PROTECTED_DIRECTORY' });
  await assert.rejects(revalidateTaskSandboxRoots({ ...live, workspaceMode: 'copy', extraDirectories: [{ alias: 'a', path: task.workspace, access: 'rw', identity: live.workspaceIdentity }] }), { code: 'PROTECTED_DIRECTORY' });
});

const op = (name, args, status = 'succeeded', error) => ({ name, args, status, epoch: 1, result: error ? { ok: false, error } : { ok: true, exitCode: name === 'process.run' ? 0 : undefined } });
const lost = { code: 'WRITE_LIMIT', message: 'Too large.' };

test('a reply that leaves out a failed save is sent back once, then the owner is told', async t => {
  const big = call('repo.write', { path: 'calc.js', content: 'x\0y' });
  const { runtime, task, seen } = await fromSource(t, [big, reply('Finished.'), reply('Finished.')]);
  const done = await runtime.run(task.id);
  assert.equal(seen.length, 3);
  assert.match(seen[2], /These files were not saved/);
  assert.equal(done.finishWarning, 'Check this reply: calc.js could not be saved, and the reply does not say so.');
});

test('a failed save is only reported while it is still a fact', () => {
  const failed = op('repo.write', { path: './src/a.js' }, 'failed', lost);
  const warns = (ops, text = 'Finished.') => Boolean(unreportedSave(ops, 1, text)) && /src\/a\.js could not be saved/.test(finishWarning(ops, 1, null, text) || '');
  assert.equal(warns([failed]), true);
  assert.equal(warns([failed, op('repo.write', { path: 'b.js' })]), true, 'another file does not make up for it');
  assert.equal(warns([failed, op('repo.patch', { path: 'src/a.js' })]), false, 'saved on the second try');
  assert.equal(warns([failed, op('repo.write', { path: 'lib/a.js' })]), false, 'saved under another folder');
  assert.equal(warns([failed, op('process.run', { command: 'cp x src/a.js' })]), false, 'a command may have written it');
  assert.equal(warns([failed], 'I could not save src/a.js.'), false, 'the reply says so');
  assert.equal(warns([op('repo.write', { path: 'src/a.js' }, 'failed', { code: 'PERMISSION_DENIED', message: 'No.' })]), false, 'the owner said no');
  assert.equal(warns([op('repo.write', { path: 'src/a.js' }, 'failed', { code: 'PATH_IS_FOLDER', message: 'Folder.' }), op('repo.write', { path: 'b.js' })]), false, 'a slip of the path');
  assert.equal(warns([{ ...failed, epoch: 0 }]), false, 'an earlier run');
});

test('with one model, the chat names what went wrong with it', () => {
  const outcome = lastIncident => taskOutcome({ status: 'blocked', providers: ['a'], blocker: { code: 'NO_ELIGIBLE_FALLBACK', message: 'No route.', lastIncident } });
  for (const [incident, label, detail] of [
    [{ code: 'HTTP_429', message: 'Slow down.' }, 'Rate limit reached', /\(Slow down\).*limits/],
    [{ code: 'rate_limit', message: '' }, 'Rate limit reached', /limits/],
    [{ code: 'INVALID_RESPONSE', message: 'Empty reply' }, 'Unusable answer', /empty or broken/],
    [{ code: 'HTTP_503', message: 'Down' }, 'Model service problem', /few minutes/],
    [{ code: 'ECONNREFUSED', message: 'refused' }, 'No answer from the model', /running and connected/],
    [undefined, 'Stopped', /choose another model/],
  ]) {
    const got = outcome(incident);
    assert.equal(got.label, label);
    assert.match(got.detail, detail);
    assert.match(got.detail, /no second model/);
  }
  assert.equal(outcome({ code: 'CONTENT_RESTRICTION', kind: 'refusal' }).label, 'Request declined');
});

test('a window that connects late gets the output a running command already printed', async t => {
  const { runtime, task } = await fromSource(t, []);
  runtime.runs.set(task.id, { controller: new AbortController(), promise: Promise.resolve() });
  t.after(() => runtime.runs.delete(task.id));
  const late = () => { const got = []; runtime.subscribeStream(task.id, event => got.push(event))(); return got.filter(event => event.type === 'command.chunk'); };
  const say = (callId, text) => runtime._emitStream(task.id, { type: 'command.chunk', callId, command: 'make', stream: 'stdout', text });
  runtime._emitStream(task.id, { type: 'turn_start' });
  runtime._emitStream(task.id, { type: 'tool.start', name: 'process.run', args: { command: 'make' } });
  assert.deepEqual(late(), []);
  say('c1', 'first\n'); say('c1', 'second\n');
  assert.deepEqual(late().map(event => [event.text, event.replay, event.command]), [['first\nsecond\n', true, 'make']]);
  say('c2', 'other\n');
  assert.equal(late()[0].text, 'other\n', 'never the output of the command before');
  say('c2', 'x'.repeat(40000));
  assert.equal(late()[0].text.length, 32768);
  runtime._emitStream(task.id, { type: 'tool.completed' });
  assert.deepEqual(late(), []);
});

const source = Object.fromEntries(await Promise.all(['app', 'timeline', 'workspace-docks', 'workspace-actions'].map(async name => [name, await fs.readFile(new URL(`../public/${name}.js`, import.meta.url), 'utf8')])));
const fn = (file, name) => { const start = source[file].indexOf(`function ${name}(`); assert.ok(start >= 0, name); return source[file].slice(start, source[file].indexOf('\n}', start) + 2); };

test('steps say what happened: not saved, stopped and timed out never read as done', () => {
  const context = { formatCompactBytes: bytes => `${bytes} B` };
  vm.runInNewContext(fn('timeline', 'humanizeToolStep') + '\n' + fn('timeline', 'stepIndicator'), context);
  const step = (name, args, result) => { const s = context.humanizeToolStep({ type: 'tool.completed', data: { name, args, result } }); return [s.verb, s.badge, context.stepIndicator(s)[0]]; };
  const no = { ok: false, error: { code: 'WRITE_LIMIT' } };
  assert.deepEqual(step('repo.write', { path: 'a.js', content: 'abc' }, no), ['Could not save', 'Not saved', 'is-err']);
  assert.deepEqual(step('repo.patch', { path: 'a.js' }, no), ['Could not edit', 'Not saved', 'is-err']);
  assert.deepEqual(step('repo.write', { path: 'a.js', content: 'abc' }, { ok: true, bytes: 3 }), ['Wrote', '3 B', 'is-ok']);
  assert.deepEqual(step('process.run', { command: 'make' }, { ok: true, exitCode: null, cancelled: true }), ['Stopped', '', 'is-skipped']);
  assert.deepEqual(step('process.run', { command: 'make' }, { ok: true, exitCode: null, timedOut: true }), ['Timed out', '', 'is-err']);
  assert.deepEqual(step('process.run', { command: 'make' }, { ok: true, exitCode: 0 }), ['Ran', 'exit 0', 'is-ok']);
});

test('work that starts while the window is idle speeds up the refresh at once', () => {
  const timers = [];
  const context = { document: { hidden: false }, refreshTimer: null, streamSource: null, state: { tasks: [] }, selectedData: null, ACTIVE: new Set(['running']),
    lastActiveWorkAt: 0, refreshIntervalMs: 0, Date, refresh() {}, setTimeout: (_run, ms) => timers.push(ms), clearTimeout() {} };
  vm.runInNewContext(['hasActiveWorkForPolling', 'wakeRefresh', 'scheduleRefresh'].map(name => fn('workspace-actions', name)).join('\n'), context);
  context.scheduleRefresh(); context.wakeRefresh();
  assert.deepEqual(timers, [10000], 'an idle window stays slow');
  context.state.tasks = [{ status: 'running' }];
  context.wakeRefresh(); context.wakeRefresh();
  assert.deepEqual(timers, [10000, 1100], 'woken once, not on every refresh');
});

test('the tool being prepared in one chat never shows in the next', () => {
  assert.match(fn('workspace-docks', 'disconnectStream'), /streamDraftTool = null;/);
  assert.match(fn('app', 'syncStreamConversation'), /streamDraftTool = null;/);
});

test('the review keeps indentation', async () => {
  const css = await fs.readFile(new URL('../public/workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.diff-text \{[^}]*white-space: pre-wrap/);
});

test('the keyboard stays in the message box after the first message and after an approval', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'keep-focus-')));
  const provider = { id: 'fixture', label: 'Fixture', kind: 'http', baseUrl: 'https://example.invalid/v1', available: true, tier: 'frontier',
    async turn({ task }) { return /approval/.test(task.objective) && !provider.asked++ ? call('repo.write', { path: 'a.txt', content: 'a' }) : reply('Done.'); }, asked: 0 };
  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: false, providers: new Map([[provider.id, provider]]), startScheduler: false,
    cliDiscovery: { home: dir, environment: { HOME: dir, PATH: dir } } });
  const pool = new BrowserPool(), id = 'keep-focus';
  t.after(async () => { await pool.closeAll(); await app.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  const read = async expression => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expression})` })).result);
  await pool.open(id, { url: await app.listen(0) + '/', viewport: { width: 1280, height: 820 } });
  await waitFor(() => read("!!window.G0DApp && state.providers?.length > 0 && !$('dialog[open]')"), 'window', 30000);
  await pool.evaluate(id, { expression: "newConversation(); $('#composer-input').focus(); $('#composer-input').value = 'Hello there'; $('#composer-input').dispatchEvent(new Event('input', { bubbles: true })); true" });
  await waitFor(() => read("!$('#composer-send').disabled"), 'send button');
  await pool.act(id, { action: 'press', key: 'Enter' });
  await waitFor(() => read("selectedData?.task?.objective === 'Hello there' && !$('#composer-input').disabled"), 'new chat', 30000);
  assert.equal(await read('document.activeElement.id'), 'composer-input');

  const project = path.join(dir, 'project');
  await fs.mkdir(project); await fs.writeFile(path.join(project, 'b.js'), '1\n');
  const task = await createImportedTask(app.runtime, path.join(dir, 'data'), { objective: 'Needs approval', sourcePath: project, providerIds: ['fixture'], permissionRules: [{ tool: '*', pattern: '*', action: 'ask' }] });
  await pool.evaluate(id, { expression: `refresh().then(() => new Promise(done => setTimeout(done, 300))).then(() => selectTask(${JSON.stringify(task.id)})).then(() => true)` });
  app.runtime.run(task.id);
  await waitFor(() => read("$('#approval-once').checkVisibility() && !$('#approval-once').disabled"), 'question', 30000);
  await pool.evaluate(id, { expression: "$('#approval-once').focus(); true" });
  await pool.act(id, { action: 'press', key: 'Enter' });
  await waitFor(() => app.runtime.getTask(task.id).pendingApproval === null, 'approval', 30000);
  await waitFor(() => read("document.activeElement.id === 'composer-input'"), 'focus in the message box', 10000);
});
