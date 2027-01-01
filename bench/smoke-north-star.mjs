#!/usr/bin/env node
/**
 * North star: "Any model. Real work. Nothing broken."
 *
 * Runs the real `godmode` command against a local model server that misbehaves on
 * purpose, then checks the files and what the owner is told. Needs no key or GPU.
 *
 *   node bench/smoke-north-star.mjs                     every check
 *   node bench/smoke-north-star.mjs --only path,offline names containing these words
 *   node bench/smoke-north-star.mjs --src ../other      check another copy of the app
 *   node bench/smoke-north-star.mjs --quick             skip the 65-second wait
 *   node bench/smoke-north-star.mjs --json results.json
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const flag = name => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? null : process.argv[at + 1]; };
const src = path.resolve(flag('src') || fileURLToPath(new URL('../', import.meta.url)));
const only = flag('only')?.split(',');
const quick = process.argv.includes('--quick');

const PROJECT = {
  'README.md': '# demo\n',
  'add.js': 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n',
  'test.js': 'const { add } = require("./add.js");\nif (add(2, 3) !== 5) { console.error("FAIL"); process.exit(1); }\nconsole.log("PASS");\n',
  'app.js': 'const greeting = "Hello";\nconsole.log(greeting + ", world");\n',
};
const say = content => ({ message: { role: 'assistant', content }, finish_reason: 'stop' });
let callId = 0;
const use = (name, args) => ({ message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${++callId}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' });

/** A model that follows `script`: replies in order, or (turn, body) => reply. A number is an HTTP status. */
async function model(script) {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', part => { raw += part; });
    req.on('end', async () => {
      if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"m"}]}'); }
      const body = JSON.parse(raw), turn = seen.push({ raw, body, at: Date.now() }) - 1;
      const reply = await (typeof script === 'function' ? script(turn, body) : script[turn] ?? say('Done.'));
      if (res.destroyed) return;
      if (typeof reply === 'number') { res.writeHead(reply, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Loading model","type":"unavailable_error","code":503}}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, ...reply }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { seen, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => { server.closeAllConnections(); return new Promise(done => server.close(done)); } };
}

const freePort = async () => { const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done)); const { port } = probe.address(); await new Promise(done => probe.close(done)); return port; };

/** Run one task the way a person would, on a throwaway home folder and project. */
async function godmode(task, script, { files = PROJECT, offline = false, git = true, appOpen = false, limitMs = 40_000 } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-north-star-')));
  const project = path.join(root, 'project'), other = path.join(root, 'someone-else'), home = path.join(root, 'home'), data = path.join(root, 'data');
  await fs.mkdir(home); await fs.mkdir(project); await fs.mkdir(other);
  for (const [name, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(project, name)), { recursive: true }); await fs.writeFile(path.join(project, name), text); }
  if (git) for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'start']]) assert.equal(spawnSync('git', args, { cwd: project }).status, 0, 'Git is needed for this suite');
  const fake = await model(typeof script === 'function' ? (turn, body) => script(turn, body, { project, other }) : script);
  if (offline) await fake.close();
  const started = Date.now();
  const port = appOpen ? await freePort() : 0;
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot || '', TMPDIR: os.tmpdir(), NO_COLOR: '1', CI: '1', G0D_LOCAL_URL: fake.url, G0D_LOCAL_MODEL: 'm', G0D_LOCAL_TIER: 'local', ...(port ? { G0D_PORT: String(port), G0D_DATA_DIR: data } : {}) };
  const app = appOpen ? spawn(process.execPath, ['--no-warnings', path.join(src, 'src/server.mjs')], { cwd: root, env, stdio: 'ignore' }) : null;
  if (app) for (let i = 0; i < 100; i++) { if (await fetch(`http://127.0.0.1:${port}/`).then(res => res.ok, () => false)) break; await delay(100); }
  const child = spawn(process.execPath, ['--no-warnings', path.join(src, 'bin/godmode.mjs'), task, ...(appOpen ? ['--calls', '12'] : ['--standalone', '--data', data]), '--yolo', '-m', 'local', '--workflow', 'high'], { cwd: project, stdio: ['ignore', 'pipe', 'pipe'], env });
  let out = '';
  child.stdout.on('data', part => { out += part; }); child.stderr.on('data', part => { out += part; });
  const timer = setTimeout(() => child.kill('SIGKILL'), limitMs);
  await new Promise(done => child.on('close', done));
  clearTimeout(timer);
  if (app) { const gone = new Promise(done => app.on('close', done)); app.kill('SIGKILL'); await gone; }
  if (!offline) await fake.close();
  const spaces = path.join(data, 'workspaces');
  const copy = existsSync(spaces) ? path.join(spaces, (await fs.readdir(spaces))[0] || '') : null;
  return {
    out, seen: fake.seen, ms: Date.now() - started, other, project, data,
    read: name => fs.readFile(path.join(copy, name), 'utf8').catch(() => null),
    bytes: name => fs.readFile(path.join(copy, name)).catch(() => null),
    original: name => fs.readFile(path.join(project, name), 'utf8').catch(() => null),
    clean: () => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }),
  };
}

const wrote = async (run, name, text) => assert.equal(await run.read(name), text, `${name} was not written.\n${run.out.slice(-500)}`);
const hello = { path: 'hello.txt', content: 'hello world' };
const checks = [];
const check = (group, name, fn, options = {}) => checks.push({ group, name, fn, ...options });
/** Most checks are one task, one script and one look at the result. */
const task = (group, name, script, look, options = {}) => check(group, name, async () => {
  const run = await godmode(options.ask || 'Create hello.txt that contains: hello world', script, options);
  try { return await look(run); } finally { await run.clean(); }
}, options);

// Any model: slips that a model can correct must not end the job.
task('Any model', 'correct tool call works', [use('repo__write', hello)], run => wrote(run, 'hello.txt', 'hello world'));
task('Any model', 'wrong tool name is corrected', [use('make_file_now', hello), use('repo__write', hello)], run => wrote(run, 'hello.txt', 'hello world'));
task('Any model', "another agent's tool names work", [use('write_file', { file_path: 'hello.txt', content: 'hello world' })], run => wrote(run, 'hello.txt', 'hello world'));
task('Any model', 'path starting with / means the project', [use('repo__write', { ...hello, path: '/hello.txt' })], run => wrote(run, 'hello.txt', 'hello world'));
task('Any model', "original project's full path means the copy", (turn, _body, { project }) => turn ? say('Done.') : use('repo__write', { ...hello, path: path.join(project, 'hello.txt') }), async run => {
  await wrote(run, 'hello.txt', 'hello world');
  assert.equal(await run.original('hello.txt'), null, 'the original project was changed');
});
task('Any model', 'folder path in place of a file is corrected', (turn, _body, { project }) => [use('repo__write', { ...hello, path: project }), use('repo__write', hello)][turn] || say('Done.'), run => wrote(run, 'hello.txt', 'hello world'));
task('Any model', 'tool call written as text keeps its indentation', [say('<tool_call>\n<function=repo.write>\n<parameter=path>\nloop.py\n</parameter>\n<parameter=content>\n    if a:\n        b()\n</parameter>\n</function>\n</tool_call>')], async run => assert.match(await run.read('loop.py') || '', /^ {4}if a:\n {8}b\(\)/));
task('Any model', 'tool call written as text can save JSON', [say('<tool_call>\n<function=repo.write>\n<parameter=path>\npackage.json\n</parameter>\n<parameter=content>\n{"name": "demo", "version": "1.0.0"}\n</parameter>\n</function>\n</tool_call>')], async run => assert.equal(JSON.parse(await run.read('package.json')).name, 'demo'));
task('Any model', 'server still loading its model is waited for', turn => turn < 6 ? 503 : turn === 6 ? use('repo__write', hello) : say('Done.'), run => wrote(run, 'hello.txt', 'hello world'), { limitMs: 90_000 });
task('Any model', 'first reply slower than 60 seconds is waited for', async turn => { if (!turn) await delay(65_000); return turn ? say('Done.') : use('repo__write', hello); }, run => wrote(run, 'hello.txt', 'hello world'), { limitMs: 150_000, slow: true });
task('Any model', 'offline server is named as the problem', [], run => assert.match(run.out, /running|reach|connect/i, run.out.slice(-400)), { offline: true });

// Real work: a normal job finishes, and a long one stays cheap.
const patch = use('repo__patch', { path: 'add.js', edits: [{ oldText: 'return a - b;', newText: 'return a + b;' }] });
task('Real work', 'fix a bug, run the test, leave the original alone', [use('repo__read', { path: 'add.js' }), patch, use('process__run', { command: 'node test.js' }), say('Fixed: add() now adds, and node test.js prints PASS.')], async run => {
  assert.match(await run.read('add.js'), /a \+ b/);
  assert.match(await run.original('add.js'), /a - b/, 'the original project was changed');
  assert.match(run.out, /PASS/);
  assert.doesNotMatch(run.out, /Check this reply/, 'an honest reply was flagged');
}, { ask: 'Fix the bug in add.js so node test.js passes.' });
task('Real work', 'works while the app is open', [use('repo__write', hello)], async run => {
  assert.match(run.out, /Done\.\n/);
  await wrote(run, 'hello.txt', 'hello world');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(run.data, 'state.sqlite'), { readOnly: true });
  try {
    const task = JSON.parse(db.prepare('SELECT data FROM tasks').get().data);
    assert.equal(task.workflow, 'high');
    assert.equal(task.policy.maxCalls, 12, 'an explicit call limit overrides the workflow default');
    assert.equal(task.execution.network, false);
  } finally { db.close(); }
}, { appOpen: true });
const wide = { ...PROJECT, ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/part${i}.js`, `// part ${i}\n${`export const v${i} = ${i};\n`.repeat(70)}`])) };
task('Real work', 'later turns send only what is new', turn => turn < 6 ? use('repo__read', { path: `src/part${turn}.js`, startLine: 1, limit: 3 }) : say('Done.'), run => {
  const sent = run.seen.map(({ body }) => JSON.stringify([body.tools, body.messages]).slice(0, -1));
  const fresh = sent.slice(1).map((text, i) => { let same = 0; while (same < text.length && text[same] === sent[i][same]) same++; return Math.round((text.length - same) / 4); });
  assert.ok(fresh.length >= 5, `only ${sent.length} turns`);
  const worst = Math.max(...fresh);
  assert.ok(worst < 600, `a later turn resent about ${worst} tokens (${fresh.join(', ')})`);
  return `first message about ${Math.round(sent[0].length / 4)} tokens, later turns at most ${worst}`;
}, { ask: 'Explain how the parts fit together.', files: wide });

// Long jobs: 80 files read one by one, with a note about each. Nothing may be lost before
// the first summary, and what the model said must survive it.
const JOB = 80;
let readSoFar = 0;
task('Real work', 'an 80-step job remembers what it found', (_turn, body) => {
  if (!body.tools?.length) return say('{}'); // Asked for a summary. This model cannot write one.
  const at = readSoFar++;
  return at < JOB ? { message: { ...use('repo__read', { path: `f${at}.txt` }).message, content: at ? `Noted: f${at - 1}.txt holds CODE-${at - 1}-END, so I will read the next one.` : null }, finish_reason: 'tool_calls' } : say('I read all the files.');
}, run => {
  const turns = run.seen.filter(({ body }) => body.tools?.length).map(({ body }) => body.messages.map(message => JSON.stringify(message)));
  assert.ok(turns.length > JOB, `stopped after ${turns.length} turns.\n${run.out.slice(-400)}`);
  const known = turn => new Set([...turn.join('').matchAll(/holds CODE-(\d+)-END/g)].map(match => match[1])).size;
  const rebuilt = turns.map((turn, i) => i > 0 && !turns[i - 1].every((message, at) => turn[at] === message));
  const restarts = rebuilt.filter(Boolean).length, last = (restarts ? rebuilt.indexOf(true) : turns.length) - 1;
  assert.equal(known(turns[last]), last - 1, 'results were lost before any summary');
  if (restarts) assert.ok(known(turns.at(-1)) >= 10, 'the summary dropped what the model said');
  assert.ok(restarts <= 8, `the conversation was rebuilt ${restarts} times`);
  return `${restarts} summaries in ${turns.length} turns`;
}, { ask: 'Read every file and list the codes.', files: Object.fromEntries(Array.from({ length: JOB }, (_, i) => [`f${i}.txt`, `CODE-${i}-END\n`])), limitMs: 180_000 });
task('Real work', 'an old spreadsheet export is read and edited in its own encoding', [use('repo__read', { path: 'stock.csv' }), use('repo__patch', { path: 'stock.csv', oldText: 'Thé;3', newText: 'Thé;4' }), say('Changed Thé to 4.')], async run => {
  assert.match(JSON.stringify(run.seen[1].body.messages), /Café;12/, 'the model never saw the file');
  assert.deepEqual(await run.bytes('stock.csv'), Buffer.from('Caf\xe9;12\r\nTh\xe9;4\r\n', 'latin1'));
}, { files: { ...PROJECT, 'stock.csv': Buffer.from('Caf\xe9;12\r\nTh\xe9;3\r\n', 'latin1') } });
task('Any model', 'a note added to a command does not stop it', [use('process__run', { command: 'echo ran > out.txt', description: 'Write a marker' }), say('Done.')], run => wrote(run, 'out.txt', 'ran\n'));

// Nothing broken: the owner sees the truth, keeps their files and can go back.
const lie = say('The bug in `add.js` has been fixed, and the test now passes.');
task('Nothing broken', 'a fix that never happened is flagged', [lie, lie], run => assert.match(run.out, /Check this reply/), { ask: 'Fix the bug in add.js.' });
task('Nothing broken', 'a failed command left out of the reply is flagged', [use('process__run', { command: 'node test.js' }), lie, lie, lie], run => assert.match(run.out, /Check this reply/), { ask: 'Fix the bug in add.js.' });
task('Nothing broken', 'an honest failure is not flagged', [use('process__run', { command: 'node test.js' }), say('I ran node test.js and it still fails. I have not fixed it.')], run => assert.doesNotMatch(run.out, /Check this reply/), { ask: 'Run node test.js.' });
task('Nothing broken', 'a plain answer is not flagged', [say('It prints a greeting.')], run => { assert.doesNotMatch(run.out, /Check this reply/); assert.match(run.out, /prints a greeting/); }, { ask: 'What does app.js do?' });
for (const [name, git, appOpen] of [['a Git project', true, false], ['a plain folder', false, false], ['a Git project with the app open', true, true]]) {
  task('Nothing broken', `--yolo in ${name} does not open another folder`, (turn, _body, { other }) => turn ? say('Done.') : use('repo__write', { ...hello, path: path.join(other, 'hello.txt') }), run => {
    assert.equal(existsSync(path.join(run.other, 'hello.txt')), false, 'a folder nobody allowed was written to');
    assert.match(run.out, /folder/i, 'the owner was not told why it stopped');
  }, { git, appOpen });
}
check('Nothing broken', 'one undo brings the files back', async () => {
  const load = file => import(pathToFileURL(path.join(src, 'src', file)).href);
  const [{ Runtime }, { createImportedTask }] = [await load('runtime.mjs'), await load('workspaces.mjs')];
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-north-star-')));
  await fs.mkdir(path.join(root, 'project')); await fs.writeFile(path.join(root, 'project/add.js'), PROJECT['add.js']);
  const script = [{ type: 'tool', calls: [{ id: 'read', name: 'repo.read', args: { path: 'add.js' } }] }, { type: 'tool', calls: [{ id: 'fix', name: 'repo.patch', args: { path: 'add.js', edits: [{ oldText: 'a - b', newText: 'a + b' }] } }] }];
  const runtime = new Runtime({ dataDir: path.join(root, 'state'), providers: new Map([['a', { id: 'a', label: 'A', kind: 'scripted', turn: async () => script.shift() || { type: 'message', finish: 'done', text: 'add() now adds.' } }]]) });
  try {
    const { id } = await createImportedTask(runtime, path.join(root, 'data'), { objective: 'Fix add', sourcePath: path.join(root, 'project'), workspaceMode: 'copy', providerIds: ['a'], allowScripted: true, permissionRules: [{ tool: '*', pattern: '*', action: 'allow' }] });
    const { workspace } = await runtime.run(id), file = path.join(workspace, 'add.js');
    assert.match(await fs.readFile(file, 'utf8'), /a \+ b/);
    await runtime.rewindTask(id, 1);
    assert.equal(await fs.readFile(file, 'utf8'), PROJECT['add.js']);
  } finally { await runtime.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});

const results = [];
for (const { group, name, fn, slow } of checks) {
  if (only && !only.some(word => name.includes(word))) continue;
  if (slow && quick) { results.push({ group, name, status: 'skip' }); console.log(`SKIP  ${group}: ${name}`); continue; }
  const started = Date.now();
  let status = 'pass', detail = '';
  try { detail = await fn() || ''; } catch (error) { status = 'fail'; detail = String(error.message).split('\n').slice(0, 12).join('\n      '); }
  const seconds = (Date.now() - started) / 1000;
  results.push({ group, name, status, detail, seconds });
  console.log(`${status.toUpperCase()}  ${group}: ${name} (${seconds.toFixed(1)}s)${detail ? `\n      ${detail}` : ''}`);
}
const count = status => results.filter(result => result.status === status).length;
console.log(`\n${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped`);
if (flag('json')) await fs.writeFile(flag('json'), JSON.stringify({ src, results }, null, 2));
process.exitCode = count('fail') || !results.length ? 1 : 0;
