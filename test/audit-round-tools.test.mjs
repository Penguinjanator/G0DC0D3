import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';
import { createDaemonClient } from '../src/cli-daemon.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
async function folder(t) { const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'audit-tools-'))); t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })); return dir; }
async function project(t, files, calls, extra = {}) {
  const dir = await folder(t), source = path.join(dir, 'source'), queue = [...calls]; let n = 0;
  for (const [name, data] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true }); await fs.writeFile(path.join(source, name), data); }
  const model = { id: 'm', label: 'm', kind: 'http', available: true, async turn() { const next = queue.shift(); return next ? { type: 'tool', calls: [{ id: `c${n++}`, ...next }] } : { type: 'message', finish: 'done', text: 'Done.' }; } };
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), startScheduler: false, providers: new Map([['m', model]]) });
  t.after(() => runtime.close());
  const task = await createImportedTask(runtime, path.join(dir, 'data'), { objective: 'Work', sourcePath: source, providerIds: ['m'], ...extra });
  runtime.store.updateTask(task.id, current => { current.permissionRules = [{ tool: '*', action: 'allow', reason: 't' }]; return current; });
  return { source, runtime, id: task.id, workspace: task.workspace };
}
const write = (name, content) => ({ name: 'repo.write', args: { path: name, content } });

test('saving a file keeps its byte-order mark', async t => {
  const { runtime, id, workspace } = await project(t, { 'bom.csv': '\uFEFFa;b\r\n' }, [write('bom.csv', 'a;c\r\n')]);
  await runtime.run(id);
  assert.equal((await fs.readFile(path.join(workspace, 'bom.csv'))).subarray(0, 3).toString('hex'), 'efbbbf');
});

test('a fork made after applying starts from what was applied', async t => {
  const { runtime, id } = await project(t, { 'app.js': 'v0\n' }, [write('app.js', 'v1\n')]);
  await runtime.run(id);
  await runtime.sourceChanges.apply(id, (await runtime.sourceChanges.preview(id)).id);
  const fork = await runtime.forkTask(id);
  await fs.writeFile(path.join(runtime.getTask(fork.id).workspace, 'app.js'), 'v2\n');
  const preview = await runtime.sourceChanges.preview(fork.id);
  assert.deepEqual([preview.canApply, preview.files.map(file => [file.before, file.after, Boolean(file.conflict)])], [true, [['v1\n', 'v2\n', false]]]);
});

test('a file that the comparison left out is not offered for deletion', async t => {
  const { runtime, id } = await project(t, { 'a.txt': 'a\n', 'zoo.txt': 'mine\n' }, []);
  const real = runtime.snapshotTask.bind(runtime);
  runtime.snapshotTask = async (...args) => { const all = await real(...args); return { ...all, files: all.files.filter(file => file.path !== 'zoo.txt') }; };
  const preview = await runtime.sourceChanges.preview(id);
  const row = preview.files.find(file => file.path === 'zoo.txt');
  assert.ok(!row || row.conflict, JSON.stringify(row));
});

async function app(t, extra = {}) {
  const dir = await folder(t), instance = await createApp({ dataDir: path.join(dir, 'data'), providers: new Map(), auth: false, cliDiscovery: { probes: [] }, startScheduler: false, ...extra });
  await new Promise(done => instance.server.listen(0, '127.0.0.1', done));
  t.after(() => instance.close());
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  return { dir, app: instance, base, call: async (url, body, method = 'POST') => { const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: res.status, json: await res.json() }; } };
}

test('in a live folder, a reject must name the version it was made from', async t => {
  const model = { id: 'm', label: 'm', kind: 'http', available: true, async turn() { return { type: 'message', finish: 'done', text: 'ok' }; } };
  const made = await app(t, { providers: new Map([['m', model]]) }), source = path.join(made.dir, 'mine');
  await fs.mkdir(source); await fs.writeFile(path.join(source, 'a.txt'), 'one\n');
  const task = await createImportedTask(made.app.runtime, path.join(made.dir, 'data'), { objective: 'x', sourcePath: source, workspaceMode: 'live_rw', liveEditConfirmed: true, providerIds: ['m'] });
  await made.app.runtime.run(task.id);
  await fs.writeFile(path.join(source, 'a.txt'), 'my own words\n');
  const seen = (await made.call(`/api/tasks/${task.id}`, null, 'GET')).json.files.find(file => file.path === 'a.txt').sha256;
  assert.equal((await made.call(`/api/tasks/${task.id}/hunk`, { path: 'a.txt', content: 'one\n' })).status, 409);
  await fs.writeFile(path.join(source, 'a.txt'), 'later words\n');
  assert.equal((await made.call(`/api/tasks/${task.id}/hunk`, { path: 'a.txt', content: 'one\n', expectedHash: seen })).json.code, 'FILE_CHANGED');
  assert.equal(await fs.readFile(path.join(source, 'a.txt'), 'utf8'), 'later words\n');
  // Each answer names the new version, so a second reject in the same file works at once.
  const now = (await made.call(`/api/tasks/${task.id}`, null, 'GET')).json.files.find(file => file.path === 'a.txt').sha256;
  const first = await made.call(`/api/tasks/${task.id}/hunk`, { path: 'a.txt', content: 'half\n', expectedHash: now });
  assert.equal(first.status, 200);
  assert.equal((await made.call(`/api/tasks/${task.id}/hunk`, { path: 'a.txt', content: 'one\n', expectedHash: first.json.sha256 })).status, 200);
});

test('a second upload of a long export offers the chats that are still missing', async t => {
  const { call } = await app(t);
  const chat = i => ({ id: `c${i}`, title: `Chat ${i}`, create_time: 1700000000 - i, update_time: 1700000000 - i, current_node: 'b', mapping: { a: { id: 'a', parent: null, message: { author: { role: 'user' }, create_time: 1, content: { parts: [`question ${i}`] } } }, b: { id: 'b', parent: 'a', message: { author: { role: 'assistant' }, create_time: 2, content: { parts: [`answer ${i}`] } } } } });
  const body = { filename: 'conversations.json', content: JSON.stringify(Array.from({ length: 205 }, (_, i) => chat(i))) };
  const first = (await call('/api/import/upload', body)).json;
  assert.deepEqual([first.importedCount, first.remaining], [200, 5]);
  const again = (await call('/api/import/upload', { ...body, previewOnly: true })).json;
  assert.equal(again.sessions.filter(row => !row.alreadyImported).length, 5);
});

test('the terminal passes typed limits to the open app and starts Autopilot there', async () => {
  const seen = [], client = createDaemonClient({ baseUrl: 'http://x', token: 't', fetchImpl: async (url, options) => { seen.push([options.method, new URL(url).pathname, JSON.parse(options.body)]); return new Response(JSON.stringify({ task: { status: 'queued' }, autopilot: { active: true } })); } });
  assert.deepEqual(await client.startAutopilot('a', { durationMinutes: 60, milestone: 'goal' }), { active: true });
  assert.deepEqual(seen, [['POST', '/api/tasks/a/autopilot', { durationMinutes: 60, milestone: 'goal' }], ['POST', '/api/tasks/a/run', {}]]);
  const cli = await fs.readFile(path.join(root, 'src', 'cli.mjs'), 'utf8');
  assert.equal(cli.match(/\.\.\.typedLimits\(\)/g).length, 2);
});

async function terminal(t, { packaged = false } = {}) {
  const dir = await folder(t), home = path.join(dir, 'home'); await fs.mkdir(home);
  const model = http.createServer((req, res) => { req.resume().on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(req.method === 'POST' ? { choices: [{ message: { content: 'The answer.' }, finish_reason: 'stop' }] } : { data: [{ id: 'm' }] })); }); });
  await new Promise(done => model.listen(0, '127.0.0.1', done)); t.after(() => { model.closeAllConnections(); model.close(); });
  let app = root;
  if (packaged) {
    app = path.join(dir, 'App'); await fs.mkdir(app);
    for (const name of ['src', 'bin', 'public', 'bench', 'fixtures']) await fs.cp(path.join(root, name), path.join(app, name), { recursive: true });
    await fs.writeFile(path.join(app, 'package.json'), JSON.stringify({ ...JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')), buildCommit: 'abc' }));
  }
  const env = { PATH: process.env.PATH, HOME: home, LOCALAPPDATA: home, TMPDIR: dir, TEMP: dir, NO_COLOR: '1', G0D_LOCAL_URL: `http://127.0.0.1:${model.address().port}/v1`, G0D_LOCAL_MODEL: 'm', G0D_LOCAL_TIER: 'local' };
  return { dir, home, app, run: args => new Promise(done => { const child = spawn(process.execPath, ['--no-warnings', path.join(app, 'bin', 'godmode.mjs'), ...args], { cwd: dir, env }); let out = '', err = ''; child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; }); child.on('close', code => done({ code, out, err })); child.stdin.end(); }) };
}

test('a one-shot answer is all that standard output holds, and --json is all JSON', async t => {
  const { dir, run } = await terminal(t), data = ['--standalone', '--data', path.join(dir, 'd')];
  const plain = await run(['Say it', ...data]);
  assert.equal(plain.out.trim(), 'The answer.', plain.err);
  const json = await run(['Say it', '--json', ...data]);
  for (const line of json.out.trim().split('\n')) assert.doesNotThrow(() => JSON.parse(line), line);
});

test('an installed app keeps terminal chats outside its own folder and brings old ones along', { skip: process.platform === 'win32' }, async t => {
  const { home, app, run } = await terminal(t, { packaged: true });
  const old = path.join(app, '.g0dc0d3'), objective = 'Describe ' + path.join(old, 'workspaces', 'sample');
  await run([objective, '--standalone', '--data', old]);
  const list = await run(['list', '--standalone']);
  assert.equal(JSON.parse(list.out).length, 1, list.err);
  const found = (await fs.readdir(home, { recursive: true })).filter(name => name.endsWith('state.sqlite'));
  assert.equal(found.length, 1, String(found));
  const { workspace } = JSON.parse(list.out)[0];
  const copy = new DatabaseSync(path.join(home, found[0]), { readOnly: true });
  try { assert.equal(JSON.parse(copy.prepare('SELECT data FROM tasks').get().data).objective, objective); }
  finally { copy.close(); }
  assert.equal(JSON.parse((await run(['list', '--standalone'])).out).length, 1);
  await fs.access(path.join(old, 'state.sqlite'));
  await fs.rm(app, { recursive: true });
  await fs.access(path.join(home, found[0])); await fs.access(workspace);
});
