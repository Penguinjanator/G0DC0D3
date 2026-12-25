import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';

test('a model that restarts tool IDs every turn still edits files and gets fresh command results', { skip: !isSandboxSupportedPlatform(), timeout: 60000 }, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-ids-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'src', 'a.txt'), 'one');
  const step = (name, args) => ({ type: 'tool', calls: [{ id: 'call_0', name, args }] });
  const steps = [step('process.run', { command: 'cat a.txt' }), step('repo.write', { path: 'a.txt', content: 'two' }), step('process.run', { command: 'cat a.txt' }), step('repo.write', { path: 'a.txt', content: 'three' }), { type: 'message', text: 'Done.', finish: 'done' }];
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), startScheduler: false, providers: new Map([['a', { id: 'a', kind: 'scripted', available: true, async close() {}, async turn() { return steps.shift() || { type: 'message', text: 'Done.', finish: 'done' }; } }]]) });
  t.after(() => runtime.close());
  const task = await createImportedTask(runtime, path.join(dir, 'data'), { objective: 'x', sourcePath: path.join(dir, 'src'), workspaceMode: 'copy', providerIds: ['a'], allowScripted: true, execution: { enabled: true, network: false, timeoutMs: 10000 }, permissionRules: [{ tool: 'process.run', pattern: '*', action: 'allow' }] });
  await runtime.run(task.id);
  const done = runtime.getEvents(task.id).filter(event => event.type === 'tool.completed').map(event => event.data);
  assert.deepEqual(done.filter(item => item.name === 'process.run').map(item => item.result.stdout.trim()), ['one', 'two'], 'the second run is not the cached first one');
  assert.equal(await fs.readFile(path.join(task.workspace, 'a.txt'), 'utf8'), 'three');
});
