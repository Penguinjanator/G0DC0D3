import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { MemoryStore } from '../src/memory.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'godmode-memory-delete-'));
  let store = new Store(dir);
  let memory = new MemoryStore(store);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const marker = 'zebracanaryxyqv1234';
  let id;
  for (let i = 0; i < 30; i++) {
    const unique = createHash('sha256').update(String(i)).digest('hex');
    const row = memory.saveMemory({ title: unique.slice(0, 16), content: i === 0 ? marker : unique });
    if (i === 0) id = row.memory.id;
  }
  // Force an older merged index segment: tiny freshly inserted rows alone do
  // not reproduce FTS5's retained delete-key entries.
  store.db.exec("INSERT INTO memories_fts(memories_fts) VALUES('optimize'); PRAGMA wal_checkpoint(TRUNCATE)");
  return {
    dir, marker, id, get store() { return store; }, get memory() { return memory; },
    restart() { store.close(); store = new Store(dir); memory = new MemoryStore(store); },
    retained() { return ['state.sqlite', 'state.sqlite-wal', 'memory.md'].filter(name => existsSync(join(dir, name)) && readFileSync(join(dir, name)).includes(Buffer.from(marker))); },
  };
}

test('deleting a memory removes old FTS terms and current database/journal bytes', t => {
  const f = fixture(t);
  assert.ok(f.retained().length);
  f.memory.deleteMemory(f.id);
  assert.deepEqual(f.retained(), []);
  assert.equal(f.memory.listMemories({ limit: 100 }).memories.length, 29);
  f.restart();
  assert.equal(f.memory.searchMemories({ query: f.marker }).memories.length, 0);
  assert.deepEqual(f.retained(), []);
});

test('editing a memory removes superseded words without deleting unrelated memories', t => {
  const f = fixture(t);
  f.memory.updateMemory(f.id, { content: 'Replacement synthetic fact.' });
  assert.deepEqual(f.retained(), []);
  assert.equal(f.memory.listMemories({ limit: 100 }).memories.length, 30);
  assert.match(f.memory.searchMemories({ query: 'Replacement' }).memories[0].content, /Replacement/);
});

test('legacy FTS indexes are rebuilt once to remove old deletion remnants', t => {
  const f = fixture(t);
  f.store.db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 0)");
  f.store._stmt('DELETE FROM memories WHERE id = ?').run(f.id);
  f.store._stmt('DELETE FROM memories_fts WHERE id = ?').run(f.id);
  f.memory.syncMarkdown();
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.ok(f.retained().includes('state.sqlite'), 'fixture contains the historical FTS remnant');
  f.restart();
  assert.deepEqual(f.retained(), []);
  assert.equal(f.memory.listMemories({ limit: 100 }).memories.length, 29);
});

test('hard forget and bulk delete share complete memory deletion semantics', t => {
  for (const action of ['forget', 'bulk']) {
    const f = fixture(t);
    f.memory.updateMemory(f.id, { pinned: true });
    const result = action === 'forget'
      ? f.memory.forgetMemories({ query: f.marker, hard: true })
      : f.memory.bulkAction([f.id], 'delete');
    assert.equal(result.forgottenCount ?? result.affected, 1);
    assert.deepEqual(f.retained(), []);
    assert.ok(!f.memory.getControlPolicy().pinnedIds.includes(f.id));
  }
});

test('an FTS deletion failure rolls back the memory and control policy', t => {
  const f = fixture(t);
  f.memory.updateMemory(f.id, { pinned: true });
  f.store.db.exec('DROP TABLE memories_fts');
  assert.throws(() => f.memory.deleteMemory(f.id), /memories_fts/);
  assert.equal(f.memory.listMemories({ limit: 100 }).memories.length, 30);
  assert.ok(f.memory.getControlPolicy().pinnedIds.includes(f.id));
});

test('a failed memory mirror write rolls back deletion and remains retryable', t => {
  const f = fixture(t);
  f.memory.updateMemory(f.id, { pinned: true });
  const sync = f.memory.syncMarkdown;
  f.memory.syncMarkdown = () => { throw Object.assign(new Error('Synthetic disk write failure'), { code: 'EIO' }); };
  assert.throws(() => f.memory.deleteMemory(f.id), { code: 'EIO' });
  assert.ok(f.memory.listMemories({ limit: 100 }).memories.some(m => m.id === f.id), 'failed deletion must remain visible for retry');
  assert.ok(f.memory.getControlPolicy().pinnedIds.includes(f.id));
  f.memory.syncMarkdown = sync;
  assert.equal(f.memory.deleteMemory(f.id).deleted, true);
  assert.deepEqual(f.retained(), []);
});

test('a failed memory mirror write rolls back edits and same-title saves', t => {
  for (const action of ['edit', 'save']) {
    const f = fixture(t);
    const old = f.memory.listMemories({ limit: 100 }).memories.find(m => m.id === f.id);
    const sync = f.memory.syncMarkdown;
    f.memory.syncMarkdown = () => { throw Object.assign(new Error('Synthetic disk write failure'), { code: 'EIO' }); };
    assert.throws(() => action === 'edit' ? f.memory.updateMemory(f.id, { content: 'New data', pinned: true }) : f.memory.saveMemory({ title: old.title, content: 'New data' }), { code: 'EIO' });
    assert.equal(f.memory.listMemories({ limit: 100 }).memories.find(m => m.id === f.id).content, old.content);
    assert.ok(!f.memory.getControlPolicy().pinnedIds.includes(f.id));
    f.memory.syncMarkdown = sync;
  }
});

test('a database commit failure restores the mirror from rolled-back rows', t => {
  const f = fixture(t);
  const transaction = f.store.transaction.bind(f.store);
  f.store.transaction = work => transaction(() => { work(); throw Object.assign(new Error('Synthetic commit failure'), { code: 'EIO' }); });
  assert.throws(() => f.memory.updateMemory(f.id, { content: 'Uncommitted synthetic replacement.' }), { code: 'EIO' });
  f.store.transaction = transaction;
  assert.ok(f.memory.listMemories({ limit: 100 }).memories.find(m => m.id === f.id).content.includes(f.marker));
  const mirror = readFileSync(join(f.dir, 'memory.md'), 'utf8');
  assert.ok(mirror.includes(f.marker));
  assert.ok(!mirror.includes('Uncommitted synthetic replacement'));
});
