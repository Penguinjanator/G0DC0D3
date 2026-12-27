import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDir } from './helpers/fixture-dir.mjs';
import path from 'node:path';
import fs from 'node:fs/promises';
import { Store } from '../src/store.mjs';
import { Broker } from '../src/broker.mjs';

test('executeReadBatch isolates INVALID_TOOL schema errors to the bad call instead of aborting valid siblings', async (t) => {
  const dir = await fixtureDir('g0d-rb-val-');
  const dataDir = await fixtureDir('g0d-rb-data-');

  await fs.writeFile(path.join(dir, 'hello.txt'), 'hello world\n');
  const store = new Store(dataDir);
  t.after(() => store.close());
  const task = store.createTask({
    id: 'rb-val-1',
    title: 'Read batch validation isolation',
    workspace: dir,
    workspaceKind: 'project',
    mode: 'code',
    status: 'running',
    epoch: 1,
  });
  const broker = new Broker({ store });

  const results = await broker.executeReadBatch(task.id, [
    { id: 'c1', name: 'repo.search', args: { path: 'hello.txt', query: 'a'.repeat(1050), limit: 100 } },
    { id: 'c2', name: 'repo.read', args: { path: 'hello.txt' } },
  ], { epoch: 1 });

  assert.equal(results.length, 2);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].error?.code, 'INVALID_TOOL');
  assert.match(results[0].error?.message || '', /query|string bounds/i);
  assert.equal(results[1].ok, true);
  assert.match(results[1].content || '', /hello world/);
});
