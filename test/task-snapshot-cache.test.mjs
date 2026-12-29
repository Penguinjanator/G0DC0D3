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

test('shared bodies survive reopen and same-length replacement until last owner purges', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shared-snap-'));
  let store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, {recursive:true,force:true}); });
  for (const id of ['a','b']) store.createTask({id,workspace:join(dir,id),initialSnapshot:snapshot('abc')});
  const count = () => store._stmt('SELECT count(*) AS n FROM snapshot_contents').get().n;
  assert.equal(count(),1);
  store.close();
  store = new Store(dir);
  assert.equal(store.getTask('a').initialSnapshot.files[0].content,'abc');
  store.updateTask('a',task=>{task.initialSnapshot=snapshot('def');return task;});
  assert.equal(store.getTask('a').initialSnapshot.files[0].content,'def');
  assert.equal(count(),2);
  store.purgeTask('a');
  assert.equal(store.listTasks()[0].initialSnapshot.files[0].content,'abc');
  store.purgeTask('b');
  assert.equal(count(),0);
});

test('a large warm snapshot still sees equal-size edits, new files and redirected directories', async t => {
  const { mkdir, realpath, rename, symlink, writeFile } = await import('node:fs/promises');
  const { snapshotWorkspace } = await import('../src/broker.mjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'warm-copy-')));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const root = join(dir, 'root');
  const nested = join(root, 'z');
  await mkdir(nested, {recursive:true});
  for (let i=0; i<140; i++) await writeFile(join(root, 'a'+i), 'data');
  const file = join(nested,'file');
  await writeFile(file, 'first');
  const before = await snapshotWorkspace(root);
  assert.equal((await snapshotWorkspace(root)).snapshotHash, before.snapshotHash);
  await writeFile(file, 'other');
  const after = await snapshotWorkspace(root);
  assert.notEqual(after.snapshotHash, before.snapshotHash);
  assert.equal(after.files.find(f=>f.path==='z/file').content, 'other');
  await writeFile(join(nested,'new'), 'new');
  assert.equal((await snapshotWorkspace(root)).files.length,142);
  await rename(nested, join(dir,'outside'));
  await symlink(join(dir,'outside'),nested,process.platform==='win32'?'junction':'dir');
  assert.equal((await snapshotWorkspace(root)).files.length,140);
  await assert.rejects(snapshotWorkspace(root,{strictSymlinks:true}), {code:'SNAPSHOT_UNSUPPORTED'});
});
