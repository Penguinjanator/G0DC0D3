import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';
import { taskOutcome } from '../src/outcomes.mjs';
import { sweepRunFolders } from '../src/runner.mjs';

const source = Object.fromEntries(await Promise.all(['app', 'timeline', 'settings'].map(async name => [name, await fs.readFile(new URL(`../public/${name}.js`, import.meta.url), 'utf8')])));
const fn = (file, name) => { const start = source[file].indexOf(`function ${name}(`); assert.ok(start >= 0, name); return source[file].slice(start, source[file].indexOf('\n}', start) + 2); };

test('the review heads each change with the lines it shows', () => {
  const context = {};
  vm.runInNewContext(fn('timeline', 'lineOperations') + '\n' + fn('timeline', 'computeHunks'), context);
  const heads = (before, after) => Array.from(context.computeHunks(before, after), h => `-${h.oldStart},${h.lines.filter(l => l.type !== 'add').length} +${h.newStart},${h.lines.filter(l => l.type !== 'remove').length} at ${h.changedAt}`);
  const ten = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`);
  assert.deepEqual(heads('a\nb\nc\nd\n', 'a\nB\nc\nd\n'), ['-1,4 +1,4 at 2']);
  assert.deepEqual(heads(ten.join(''), ten.with(7, 'eight\n').join('')), ['-5,6 +5,6 at 8']);
  assert.deepEqual(heads(ten.join(''), [...ten.slice(0, 5), 'new\n', ...ten.slice(5)].join('')), ['-3,6 +3,7 at 6']);
  assert.deepEqual(heads(null, 'one\n'), ['-0,0 +1,1 at 1'], 'a one-line file is one line');
  assert.deepEqual(heads('one\ntwo\n', null), ['-1,2 +0,0 at 1']);
  assert.deepEqual(heads(null, ''), ['-0,0 +0,0 at 1'], 'an empty file has no lines');
  assert.deepEqual(heads('a\n', 'a'), ['-1,2 +1,1 at 1'], 'a lost final line break still shows');
});

test('rejecting one change still gives back exactly the old text', () => {
  const context = {};
  vm.runInNewContext(fn('timeline', 'lineOperations') + '\n' + fn('timeline', 'computeHunks') + '\n' + fn('timeline', 'reconstructFileWithHunkAction'), context);
  const before = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n') + '\n', after = before.replace('l2\n', 'X\n').replace('l25\n', 'Y\nZ\n');
  assert.equal(context.computeHunks(before, after).length, 2);
  assert.equal(context.reconstructFileWithHunkAction(before, after, 0, 'reject'), before.replace('l25\n', 'Y\nZ\n'));
  assert.equal(context.reconstructFileWithHunkAction(before, after, 1, 'reject'), before.replace('l2\n', 'X\n'));
});

test('permissions that are not loaded never read as YOLO', () => {
  assert.match(fn('app', 'renderComposer'), /state\.permissions\.rules : null\)/);
  assert.match(fn('settings', 'permissionSummary'), /if \(!Array\.isArray\(rules\)\) return 'Unavailable';/);
});

test('a refused key is called a refused key', () => {
  const outcome = blocker => taskOutcome({ status: 'blocked', providers: ['a'], blocker }).label;
  assert.equal(outcome({ code: 'authentication', httpStatus: 401 }), 'Key not accepted');
  assert.equal(outcome({ code: 'AUTH_REQUIRED' }), 'Sign-in required');
});

test('failed tries do not make the next request larger', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'retry-size-'));
  const project = path.join(dir, 'project'), dataDir = path.join(dir, 'data'), seen = [];
  await fs.mkdir(project); await fs.writeFile(path.join(project, 'a.txt'), 'a\n');
  const fail = () => { throw Object.assign(new Error('The reply was empty'), { code: 'INVALID_RESPONSE', retryable: true }); };
  const provider = { id: 'a', label: 'A', kind: 'http', available: true, async turn(context) {
    seen.push(context.history);
    return seen.length === 1 ? { type: 'tool', calls: [{ id: 'c1', name: 'repo.read', args: { path: 'a.txt' } }] } : fail();
  } };
  const runtime = new Runtime({ dataDir, providers: new Map([['a', provider]]) });
  t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const task = await createImportedTask(runtime, dataDir, { objective: 'Read a.txt', sourcePath: project, providerIds: ['a'] });
  await runtime.run(task.id);
  assert.ok(seen.length >= 5);
  const size = history => JSON.stringify(history).length, count = (history, type) => history.filter(event => event.type === type).length;
  assert.ok(size(seen.at(-1)) - size(seen[2]) < 400, `${size(seen[2])} -> ${size(seen.at(-1))}`);
  assert.equal(count(seen.at(-1), 'recovery.started'), 1, 'the latest failure stays');
  assert.equal(count(seen.at(-1), 'tool.completed'), 1, 'finished work stays');
});

test('temporary command folders of a killed app are removed at the next start, and no others', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'sweep-'));
  const alive = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(async () => { alive.kill(); await fs.rm(base, { recursive: true, force: true }); });
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const make = async name => { await fs.mkdir(path.join(base, name, 'home'), { recursive: true }); return name; };
  await make(`g0dc0d3-run-${dead}-abc123`);
  const kept = [await make(`g0dc0d3-run-${alive.pid}-abc123`), await make(`g0dc0d3-run-${process.pid}-abc123`), await make('g0dc0d3-run-abc123'), await make(`other-${dead}-abc123`)];
  await fs.mkdir(path.join(base, 'mine')); await fs.writeFile(path.join(base, 'mine', 'keep.txt'), 'x');
  if (process.platform !== 'win32') { await fs.symlink(path.join(base, 'mine'), path.join(base, `g0dc0d3-run-${dead}-link12`)); kept.push(`g0dc0d3-run-${dead}-link12`); }
  await sweepRunFolders(base);
  assert.deepEqual((await fs.readdir(base)).sort(), [...kept, 'mine'].sort());
  assert.equal(await fs.readFile(path.join(base, 'mine', 'keep.txt'), 'utf8'), 'x');
});
