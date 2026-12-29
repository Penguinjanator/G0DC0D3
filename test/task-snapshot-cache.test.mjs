import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';

const snapshot = text => ({ snapshotHash: text, files: [{ path: 'a.txt', content: text }] });

test('the starting copy is read once, stays correct after every kind of change, and cannot be altered in place', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-snapshot-cache-'));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.createTask({ id: 'one', title: 'One', status: 'queued', workspace: join(dir, 'one'), initialSnapshot: snapshot('first'), importManifest: { files: [] } });

  let parsed = 0;
  const parse = store._parseSnapshot;
  store._parseSnapshot = function (...args) { parsed++; return parse.apply(this, args); };
  const first = store.getTask('one');
  parsed = 0;
  for (let i = 0; i < 20; i++) assert.equal(store.getTask('one').initialSnapshot, first.initialSnapshot);
  store.updateTask('one', task => { task.status = 'running'; return task; });
  assert.equal(store.getTask('one').initialSnapshot, first.initialSnapshot);
  assert.equal(parsed, 0);
  assert.throws(() => { first.initialSnapshot.files[0].content = 'changed'; }, TypeError);
  assert.equal(JSON.parse(JSON.stringify(store.getTask('one'))).initialSnapshot.files[0].content, 'first');

  // A new starting copy, a change that is rolled back, and deletion.
  store.updateTask('one', task => { task.initialSnapshot = snapshot('second'); return task; });
  assert.equal(store.getTask('one').initialSnapshot.snapshotHash, 'second');
  assert.throws(() => store.transaction(() => {
    store.updateTask('one', task => { task.initialSnapshot = snapshot('undone'); return task; });
    assert.equal(store.getTask('one').initialSnapshot.snapshotHash, 'undone');
    throw new Error('stop');
  }), /stop/);
  assert.equal(store.getTask('one').initialSnapshot.snapshotHash, 'second');
  store.purgeTask('one');
  assert.equal(store.getTask('one'), undefined);
  assert.equal(store._snapshotCache.size, 0);
});
