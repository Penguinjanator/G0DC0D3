import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gitDiff, gitStatus } from '../src/git.mjs';
import { resolveCatalogEntry } from '../src/model-catalog.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { Runtime } from '../src/runtime.mjs';
import { decodeAnyText, encodeText } from '../src/text-encoding.mjs';
import { createImportedTask, createLiveWorkspaceTask, previewWorkspace, publishablePath } from '../src/workspaces.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
async function folder(t, files) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-files-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const [name, data] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await fs.writeFile(path.join(dir, name), data); }
  return dir;
}

/** Run one job against a model that makes `calls` one by one. Returns every request it was sent. */
async function requests(t, project, calls, { model = 'plain-model', live = true } = {}) {
  const data = await folder(t, {}), sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    if (!body.tools?.length) return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
    const call = calls[sent.push(options.body) - 1];
    return Response.json({ choices: [{ message: call ? { content: null, tool_calls: [{ id: `c${sent.length}`, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: 'done' }, finish_reason: call ? 'tool_calls' : 'stop' }] });
  });
  const provider = new HttpProvider({ id: 'fixture', protocol: 'openai-chat', baseUrl: 'https://fixture.example/v1', model, tier: 'standard' });
  const runtime = new Runtime({ dataDir: data, providers: new Map([['fixture', provider]]), startScheduler: false, evaluator: async () => ({ status: 'unknown', score: 0, checks: [] }) });
  const input = { sourcePath: project, objective: 'Look at the files', providerIds: ['fixture'], policy: { maxCalls: 10 }, execution: { enabled: true, network: false }, permissionRules: [{ tool: 'process.run', action: 'allow' }] };
  const task = await (live ? createLiveWorkspaceTask(runtime, data, { ...input, workspaceMode: 'live_rw', liveEditConfirmed: true }) : createImportedTask(runtime, data, input));
  await runtime.run(task.id);
  await runtime.close();
  provider.close();
  return sent;
}

test('a model that can see gets the picture, and one that cannot is told so', async t => {
  const project = await folder(t, { 'shot.png': PNG });
  for (const model of ['qwen2.5-vl-7b-abliterated', 'gemma-3-27b-it', 'llava:13b', 'glm-4.5v']) assert.equal(resolveCatalogEntry({ model }).capabilities.vision, true, model);
  for (const model of ['gemma-3-1b-it', 'glm-4.5', 'evil-7b', 'qwen3-coder-30b']) assert.equal(resolveCatalogEntry({ model }).capabilities.vision, false, model);
  const seen = await requests(t, project, [['repo__read', { path: 'shot.png' }]], { model: 'qwen2.5-vl-7b-abliterated' });
  assert.match(seen[1], /data:image\/png;base64/);
  t.mock.restoreAll();
  const blind = await requests(t, project, [['repo__read', { path: 'shot.png' }]]);
  assert.doesNotMatch(blind[1], /data:image/);
  assert.match(blind[1], /You cannot see it/);
  assert.match(blind[1], /imageAttached\\+":false/);
});

test('a project copy holds every kind of file, and never a key or password file', async t => {
  const project = await folder(t, {
    'src/app.cs': 'class App {}\n', 'run': '#!/bin/sh\n', 'logs/app.log': 'started\n', 'data/a b.jsonl': '{}\n', 'shot.png': PNG, 'Größe.pdf': '%PDF-1.4\n\0', 'empty.txt': '', 'tokens.css': ':root{}\n',
    'id_rsa': 'x', 'deploy_token.txt': 'x', 'site.jks': 'x', 'notes.txt': '-----BEGIN RSA PRIVATE KEY-----\n', 'users.sqlite': 'x', '.env': 'A=1', 'client-secret.txt': 'x',
  });
  const preview = await previewWorkspace(project, { includeContent: true }), names = preview.files.map(file => file.path);
  assert.deepEqual(names, [...names].sort());
  assert.deepEqual(new Set(names), new Set(['src/app.cs', 'run', 'logs/app.log', 'data/a b.jsonl', 'shot.png', 'Größe.pdf', 'empty.txt', 'tokens.css']));
  assert.deepEqual(preview.files.find(file => file.path === 'shot.png').data, PNG);
  assert.equal(publishablePath('data/a b.jsonl'), true);
  for (const name of ['id_rsa', '.env', 'site.jks', '../a', 'a/.git/config']) assert.equal(publishablePath(name), false, name);
  const sent = await requests(t, project, [['repo__read', { path: 'logs/app.log' }]], { live: false });
  assert.match(sent[1], /started/);
});

test('SQLite files and sidecars stay out of project copies and apply selections', async t => {
  const privateFiles = ['db.sqlite3', 'state/app.DB3', 'cache.db-journal', 'cache.db-wal',
    'cache.db-shm', 'events.sqlite-shm', 'nested/data.SQLITE3-WAL', 'db.sqlite3-journal'];
  const project = await folder(t, {
    ...Object.fromEntries(privateFiles.map(name => [name, 'fixture'])),
    'renamed.data': Buffer.from('SQLite format 3\0fixture'),
    'migrations/schema.sql': 'select 1;', 'db.sqlite3.md': 'documentation',
  });
  for (const includeContent of [false, true]) {
    const preview = await previewWorkspace(project, { includeContent });
    assert.deepEqual(preview.files.map(file => file.path), ['db.sqlite3.md', 'migrations/schema.sql']);
  }
  for (const name of privateFiles) assert.equal(publishablePath(name), false, name);
  assert.equal(publishablePath('migrations/schema.sql'), true);
});

test('large files of other kinds never push source files out of a project copy', async t => {
  const media = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`a${i}.bin`, Buffer.alloc(7 * 1024 * 1024, 0)]));
  const project = await folder(t, { ...media, 'z.js': 'x'.repeat(900 * 1024) });
  const full = await previewWorkspace(project);
  assert.equal(full.files.length, 6);
  const preview = await previewWorkspace(project, {maxBytes:32*1024*1024});
  assert.ok(preview.files.some(file => file.path === 'z.js'));
  assert.ok(preview.totalBytes <= 32 * 1024 * 1024);
  assert.ok(preview.omitted.some(item => item.reason === 'copy size limit'));
});

test('Windows "Unicode text" is read and written back unchanged', () => {
  const little = Buffer.from('\uFEFFNamn\tBelopp\r\nÅsa 日本\t12\r\n', 'utf16le'), big = Buffer.from(little).swap16();
  for (const [bytes, encoding] of [[little, 'utf-16le'], [big, 'utf-16be']]) {
    const read = decodeAnyText(bytes);
    assert.equal(read.encoding, encoding);
    assert.match(read.text, /Åsa 日本/);
    assert.deepEqual(encodeText(read.text, encoding), bytes);
  }
  assert.equal(decodeAnyText(Buffer.from([0xff, 0xfe, 0x00, 0xd8])), null, 'broken text stays binary');
  assert.equal(decodeAnyText(PNG), null);
});

test('a branch can be compared with another one', async t => {
  const project = await folder(t, { 'a.js': 'one\n' });
  const git = (...args) => promisify(execFile)('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: project });
  await git('init', '-q', '-b', 'main'); await git('add', '.'); await git('commit', '-qm', 'start'); await git('switch', '-qc', 'release/1.4');
  await fs.writeFile(path.join(project, 'a.js'), 'two\n'); await git('commit', '-qam', 'change');
  assert.equal(await gitDiff(project), '');
  assert.match(await gitDiff(project, { base: 'main' }), /-one\n\+two/);
  await assert.rejects(gitDiff(project, { base: '--output=x' }), /Not a branch/);
  await assert.rejects(gitDiff(project, { base: 'nope' }), /no branch, tag or commit named nope/);
});

test('a failed git status in a plain folder never claims a repository exists', async t => {
  const project = await folder(t, { 'a.js': 'one\n' });
  const sent = await requests(t, project, [['process__run', { command: 'git status' }]]);
  assert.doesNotMatch(sent[1], /this project does use Git/);
});

test('a model learns that the project uses Git although commands cannot open .git', async t => {
  const project = await folder(t, { 'a.js': 'one\n' });
  const git = (...args) => promisify(execFile)('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: project });
  await git('init', '-q', '-b', 'main'); await git('add', '.'); await git('commit', '-qm', 'start'); await git('tag', 'v1');
  await fs.writeFile(path.join(project, 'a.js'), 'two\n'); await fs.writeFile(path.join(project, 'new.js'), 'x\n');
  assert.equal(await gitStatus(project), '## main\n M a.js\n?? new.js\nlatest tag: v1');
  const sent = await requests(t, project, [['process__run', { command: 'git status' }], ['git__diff', {}]]);
  if (!/exitCode\\+":0/.test(sent[1])) assert.match(sent[1], /this project does use Git/);
  assert.match(sent[2], /\?\? new\.js/);
});

test('copy selection favors tracked source across folders without trusting the Git index for secrets', async t => {
  const root = await folder(t, {'early/a.js':'a','early/b.js':'b','late/z.js':'z','.env':'synthetic','untracked.js':'text'});
  const git = (...args) => promisify(execFile)('git',args,{cwd:root});
  await git('init','-q');
  await git('add','early','late','.env');
  const preview = await previewWorkspace(root,{maxFiles:2});
  assert.deepEqual(preview.files.map(f=>f.path),['early/a.js','late/z.js']);
  assert.ok(preview.omitted.some(f=>f.path==='.env' && f.reason!=='copy size limit'));
});
