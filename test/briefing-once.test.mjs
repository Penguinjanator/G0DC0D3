import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildNativeReplay } from '../src/native-replay.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { compileTaskContext } from '../src/prompts.mjs';
import { familiarArguments, familiarCall } from '../src/familiar-tools.mjs';
import { unbackedClaim, unreportedFailure } from '../src/finish-check.mjs';
import { TOOLS } from '../src/tool-schema.mjs';

const taskFor = (id, extra = {}) => ({ id, objective: 'Explain the limit', constraints: [], checks: [], calls: 2, recoveries: 0, contractVersion: 1, providerId: 'p', workspaceKind: 'project', policy: { maxCalls: 500 }, ...extra });
const turnsOf = (id, n) => Array.from({ length: n }, (_, i) => [
  { id: 2 * i + 1, seq: 2 * i + 1, type: 'model.response', data: { providerId: 'p', response: { type: 'tool', calls: [{ id: `c${i}`, name: 'repo.read', args: { path: `f${i}.js` } }] } } },
  { id: 2 * i + 2, seq: 2 * i + 2, type: 'tool.completed', data: { operationId: `${id}:c${i}`, name: 'repo.read', result: { ok: true, content: `file ${i}` } } },
]).flat();
const replay = (id, n, files, extra = {}) => {
  const { memories = [], task = {}, remaining } = extra;
  const history = turnsOf(id, n);
  const context = buildContext({ task: taskFor(id, { calls: n, ...task }), provider: { id: 'p', protocol: 'openai-chat', capabilities: { nativeToolReplay: true } }, history, totalHistoryCount: history.length, files, memories });
  if (remaining !== undefined) context.remainingCalls = remaining;
  return buildNativeReplay({ context, protocol: 'openai-chat', providerId: 'p', aliases: { forward: new Map([['repo.read', 'repo__read']]) }, formatUserContent: (_p, text) => String(text) }).messages;
};
const file = (path, content, sha256 = path) => ({ path, content, sha256, bytes: content.length });
const big = Array.from({ length: 80 }, (_, i) => file(`src/m${i}.js`, `// ${i}\n${'x'.repeat(1500)}`));

test('the project is described once: later turns only append', () => {
  const two = replay('once', 2, big), five = replay('once', 5, big);
  assert.deepEqual(five.slice(0, two.length), two);
  assert.equal(two.at(-1).role, 'tool', 'nothing new to say means no status message');
  assert.ok(JSON.stringify(five).length - JSON.stringify(two).length < 1500);
  assert.doesNotMatch(JSON.stringify(two), /contextManifest|xxxxxxxxxx/);
});

test('a small project is shown whole, and a changed file is named instead of repeated', () => {
  const start = [file('add.js', 'return a - b;', 'h1'), file('test.js', 'check()', 'h2')];
  const two = replay('small', 2, start);
  assert.match(two[0].content, /return a - b/);
  const three = replay('small', 3, [file('add.js', 'return a + b;', 'h9'), start[1]]);
  assert.equal(three[0].content, two[0].content);
  assert.deepEqual(JSON.parse(three.at(-1).content), { changedByCommandsOrByTheUser: ['add.js'] });
});

test("the model's own edits are never reported back to it as changes", () => {
  const start = [file('add.js', 'return a - b;', 'h1'), file('test.js', 'check()', 'h2'), file('old.js', 'gone()', 'h3')];
  const after = [file('add.js', 'return a + b;', 'h9'), start[1]];
  const talk = (id, files, ...results) => {
    const history = results.flatMap(([name, args, result], i) => [
      { id: 2 * i + 1, seq: 2 * i + 1, type: 'model.response', data: { providerId: 'p', response: { type: 'tool', calls: [{ id: `c${i}`, name, args }] } } },
      { id: 2 * i + 2, seq: 2 * i + 2, type: 'tool.completed', data: { operationId: `${id}:c${i}`, name, result } },
    ]);
    const make = list => buildNativeReplay({ context: buildContext({ task: taskFor(id), provider: { id: 'p', protocol: 'openai-chat', capabilities: { nativeToolReplay: true } }, history, totalHistoryCount: history.length, files: list }), protocol: 'openai-chat', providerId: 'p', aliases: { forward: new Map(results.map(([name]) => [name, name.replace('.', '__')])) }, formatUserContent: (_p, text) => String(text) }).messages;
    make(start);
    return make(files).at(-1);
  };
  const write = ['repo.write', { path: 'add.js' }, { ok: true, path: 'add.js', sha256: 'h9' }], gone = ['repo.delete', { path: 'old.js' }, { ok: true, path: 'old.js', deleted: true, sha256: 'h3' }];
  assert.equal(talk('own', after, write, gone).role, 'tool', 'nothing to say about its own work');
  assert.deepEqual(JSON.parse(talk('other', [file('add.js', 'return b;', 'h10'), start[1]], write, gone).content), { changedByCommandsOrByTheUser: ['add.js'] });
  assert.equal(talk('again', after, ['repo.read', { path: 'add.js' }, { ok: true, path: 'add.js', content: 'return a + b;', sha256: 'h9', offset: 0, truncated: false }], gone).role, 'tool', 'a file it has read again is not news');
});

test('new rules and low budgets still reach the model, and a deleted memory leaves at once', () => {
  const memories = [{ id: 'm1', title: 'Note', content: 'SECRET_PREFERENCE', scope: 'global' }];
  assert.match(replay('mem', 2, big, { memories })[0].content, /SECRET_PREFERENCE/);
  assert.doesNotMatch(JSON.stringify(replay('mem', 3, big)), /SECRET_PREFERENCE/);
  assert.equal(JSON.parse(replay('low', 2, big, { remaining: 3 }).at(-1).content).remainingCalls, 3);
});

test('the first turn of a large project carries no unrelated file contents or hashes', () => {
  const context = buildContext({ task: taskFor('first'), provider: { id: 'p', protocol: 'openai-chat' }, history: [], totalHistoryCount: 0, files: big });
  const text = compileTaskContext(context);
  assert.doesNotMatch(text, /xxxxxxxxxx/);
  assert.ok(text.length < 9000, String(text.length));
});

test("other agents' tool names and arguments are understood", () => {
  assert.equal(familiarCall('Bash', TOOLS), 'process.run');
  assert.equal(familiarCall('str_replace', TOOLS), 'repo.patch');
  assert.equal(familiarCall('launch_rocket', TOOLS), null);
  assert.equal(familiarCall('bash', TOOLS.filter(tool => tool.name !== 'process.run')), null, 'never reaches a tool that is not offered');
  const patch = TOOLS.find(tool => tool.name === 'repo.patch').parameters;
  assert.deepEqual(familiarArguments({ file_path: 'a.js', old_string: 'x', new_string: 'y' }, patch), { path: 'a.js', oldText: 'x', newText: 'y' });
  assert.deepEqual(familiarArguments({ path: 'a.js', file: 'b.js' }, patch), { path: 'a.js', file: 'b.js' });
});

test('a reply that hides a failed command is noticed, an honest one is not', () => {
  const run = (exitCode, epoch = 1) => ({ name: 'process.run', epoch, status: 'succeeded', args: { command: 'node test.js' }, result: { exitCode } });
  const edit = { name: 'repo.patch', epoch: 1, status: 'succeeded' };
  assert.match(unreportedFailure([run(1)], 1, 'All done, the test passes.'), /node test\.js.*code 1/);
  assert.match(unreportedFailure([run(1), edit], 1, 'Fixed.'), /not been run again/);
  for (const [operations, reply] of [[[run(1)], 'The test still fails.'], [[run(1), edit, run(0)], 'Fixed.'], [[run(1, 0)], 'Hello.'], [[], 'Hello.']]) assert.equal(unreportedFailure(operations, 1, reply), null);
});

test('a local server that is still loading its model is waited for', async t => {
  let calls = 0;
  const server = createServer((req, res) => { req.resume(); req.on('end', () => {
    if (++calls < 3) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Loading model","code":503}}'); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"message":{"content":"ready"},"finish_reason":"stop"}]}');
  }); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const provider = new HttpProvider({ id: 'local:m', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', tier: 'local' });
  const reply = await provider.turn({ task: taskFor('load'), snapshot: {}, files: [], history: [], tools: [], messages: [] });
  assert.equal(reply.text, 'ready');
  assert.equal(calls, 3);
});

test('project-rooted paths work, and real outside paths keep their rules', async t => {
  const { promises: fs } = await import('node:fs');
  const os = await import('node:os'); const path = await import('node:path');
  if (process.platform === 'win32') return t.skip('POSIX paths');
  const { projectPath, useProjectPaths } = await import('../src/project-paths.mjs');
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'project-paths-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const task = { workspace, workspaceMode: 'copy', sourcePath: '/srv-original/app' };
  assert.equal(await projectPath(task, '/no-such-top-folder/x.js'), 'no-such-top-folder/x.js');
  assert.equal(await projectPath(task, '/srv-original/app/src/x.js'), 'src/x.js');
  assert.equal(path.normalize(await projectPath(task, '/no-such/../../etc/passwd')), '/etc/passwd');
  for (const kept of ['/etc/passwd', '/usr/x', 'src/x.js', '~/x', path.join(workspace, 'x.js')]) assert.equal(await projectPath(task, kept), kept);
  assert.equal(await projectPath({ ...task, workspaceMode: 'live_rw' }, '/usr/../srv-original/app/x.js'), 'srv-original/app/x.js');
  const calls = [{ name: 'repo.read', args: { path: '/app-x.js' } }, { name: 'process.run', args: { command: 'cat /app-x.js' } },
    { name: 'process.run', args: { cwd: '/srv-original/app' } }, { name: 'process.run', args: { cwd: '/etc' } }];
  await useProjectPaths(task, calls);
  assert.deepEqual(calls.map(call => Object.values(call.args)[0]), ['app-x.js', 'cat /app-x.js', '.', '/etc']);
});

test('turn two continues the exact first message', async t => {
  const bodies = [];
  const server = createServer((req, res) => { let raw = ''; req.on('data', d => { raw += d; }); req.on('end', () => { bodies.push(JSON.parse(raw)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}'); }); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  for (const tier of ['local', 'standard']) {
    bodies.length = 0;
    const id = `open-${tier}`, provider = new HttpProvider({ id: 'p', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', tier, credential: 'k', allowPrivateHttp: true });
    const at = n => { const history = n ? turnsOf(id, n) : []; return buildContext({ task: taskFor(id, { calls: n }), provider, history, totalHistoryCount: history.length, files: big }); };
    const tools = TOOLS.filter(tool => tool.name === 'repo.read');
    await provider.turn({ ...at(0), tools });
    await provider.turn({ ...at(1), tools });
    assert.equal(bodies.length, 2, tier);
    assert.deepEqual(bodies[1].messages.slice(0, bodies[0].messages.length), bodies[0].messages, tier);
  }
});

test('naming the folder instead of a file is corrected, while a folder the owner never allowed still stops', async t => {
  const { promises: fs } = await import('node:fs');
  const os = await import('node:os'); const path = await import('node:path');
  const { Runtime } = await import('../src/runtime.mjs');
  const { createImportedTask } = await import('../src/workspaces.mjs');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'folder-slip-')));
  const source = path.join(dir, 'app'); await fs.mkdir(source); await fs.writeFile(path.join(source, 'a.js'), '1\n');
  let script = [];
  const say = args => ({ type: 'tool', calls: [{ id: `c${script.length}`, name: 'repo.write', args: { content: 'hello world', expectedHash: null, ...args } }] });
  const provider = { id: 'a', label: 'A', kind: 'scripted', async turn() { return script.shift() || { type: 'message', finish: 'done', text: 'Done.' }; } };
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['a', provider]]) });
  t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const start = () => createImportedTask(runtime, path.join(dir, 'data'), { objective: 'Create hello.txt', sourcePath: source, workspaceMode: 'copy', providerIds: ['a'], allowScripted: true, permissionRules: [{ tool: '*', pattern: '*', action: 'allow' }] });

  script = [say({ path: source }), say({ path: path.join(source, 'hello.txt') })];
  let task = await start();
  const done = await runtime.run(task.id);
  assert.notEqual(done.status, 'blocked', done.blocker?.message);
  assert.equal(await fs.readFile(path.join(done.workspace, 'hello.txt'), 'utf8'), 'hello world');
  await assert.rejects(fs.stat(path.join(source, 'hello.txt')), 'the original project is untouched');
  assert.equal(done.recoveries, 0);

  const lie = { type: 'message', finish: 'done', text: 'The bug has been fixed and the test now passes.' };
  script = [lie, lie];
  task = await start();
  const claimed = await runtime.run(task.id);
  assert.equal(script.length, 0, 'the claim is sent back once');
  assert.match(claimed.finishWarning, /no file was changed/);
  assert.equal(done.finishWarning || null, null);

  const outside = path.join(dir, 'private.txt');
  script = [say({ path: outside }), say({ path: 'later.txt' })];
  task = await start();
  const stopped = await runtime.run(task.id);
  assert.notEqual(stopped.status, 'completed');
  await assert.rejects(fs.stat(outside));
});

test('a reply that reports work nobody did is sent back once', () => {
  const readOnly = new Set(['repo.read', 'repo.search']);
  const op = (name, status = 'succeeded') => ({ name, status });
  const looked = [op('repo.read'), op('task.todo'), op('repo.write', 'failed')];
  for (const reply of ['The bug in the `add.js` file has been successfully fixed, and the test now passes.', "I've fixed it.", 'The bug in `add.js` has been successfully fixed, and the test should now pass.', 'The file "hello.txt" has been created.', 'I updated app.js.', 'All tests pass.']) {
    assert.match(unbackedClaim(looked, readOnly, reply) || '', /no file has been changed/, reply);
    for (const did of ['repo.patch', 'process.run', 'agent.spawn', 'mcp.call']) assert.equal(unbackedClaim([...looked, op(did)], readOnly, reply), null, did);
  }
  for (const reply of ['The port is 4817.', 'add.js subtracts instead of adding.', "I've created a plan with three steps.", 'I could not fix it.', 'To fix this, change the minus to a plus.', 'No change was made: the bug has been fixed already, so nothing was not done.']) assert.equal(unbackedClaim(looked, readOnly, reply), null, reply);
});
