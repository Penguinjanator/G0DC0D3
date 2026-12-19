import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { MemoryStore } from '../src/memory.mjs';
import { Broker } from '../src/broker.mjs';
import { formatPersistentMemoryBlock } from '../src/prompts.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'g0d-memory-boundaries-'));
  const workspace = path.join(root, 'project');
  await mkdir(workspace);
  const store = new Store(path.join(root, 'state'));
  const memory = new MemoryStore(store);
  const broker = new Broker({ store, memory, browser: { closeAll: async () => {} }, daemons: { closeAll: async () => {} } });
  const task = store.createTask({ id: randomUUID(), title: 'Memory boundary check',
    objective: 'Review the widget conventions', workspace, status: 'running', epoch: 1 });
  t.after(async () => {
    await broker.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const call = (name, args = {}) => broker.execute(task.id, { id: randomUUID(), name, args }, { epoch: task.epoch });
  return { root, workspace, store, memory, broker, task, call };
}

test('Clean Slate blocks direct automatic recall without recording an access', async t => {
  const { memory, task, store } = await fixture(t);
  const note = memory.saveMemory({ title: 'Widget preference', content: 'Use a compact widget grid.', kind: 'preference' }).memory;
  for (const mode of ['clean', ' CLEAN ']) assert.deepEqual(memory.relevantForTask({ ...task, contextMode: mode }), []);
  assert.equal(store._stmt('SELECT access_count FROM memories WHERE id=?').get(note.id).access_count, 0);
});

test('delayed embedding writes cannot recreate derived data for deleted or archived notes', async t => {
  const { memory, store } = await fixture(t);
  const note = memory.saveMemory({ title: 'Fixture vector source', content: 'Fixture documentation uses local examples.' }).memory;
  const vector = [1, 0, 0, 0];
  assert.equal(memory.setEmbedding('missing-fixture-id', vector), false);
  assert.equal(memory.setEmbedding(note.id, vector), true);
  store._stmt('UPDATE memories SET valid_until=? WHERE id=?').run(new Date().toISOString(), note.id);
  assert.equal(memory.setEmbedding(note.id, [0, 1, 0, 0]), false);
  assert.deepEqual(memory.semanticSearch(vector), []);
  memory.deleteMemory(note.id);
  assert.equal(memory.setEmbedding(note.id, vector), false);
  assert.equal(store._stmt('SELECT count(*) AS n FROM memory_embeddings').get().n, 0);
});

test('owner controls remain available for an owner-authored documentation note', async t => {
  const { memory } = await fixture(t);
  const note = memory.saveMemory({ title: 'XML reference', content: 'The documentation uses <system> as a diagram label.', checkAdmission: false }).memory;
  assert.ok(note);
  memory.updateMemory(note.id, { pinned: true });
  assert.ok(memory.getControlPolicy().pinnedIds.includes(note.id));
  memory.updateMemory(note.id, { muted: true });
  assert.ok(memory.getControlPolicy().mutedIds.includes(note.id));
  assert.ok(!memory.getControlPolicy().pinnedIds.includes(note.id));
  assert.throws(() => memory.updateMemory(note.id, { content: 'Another <system> diagram label.' }), { code: 'MEMORY_ADMISSION_BLOCKED' });
});

test('automatic recall preserves the source chat through prompt formatting', async t => {
  const { memory, task } = await fixture(t);
  const saved = memory.saveMemory({ title: 'Widget conventions', content: 'Widgets use a twelve-column grid.',
    kind: 'convention', sourceTaskId: task.id }).memory;
  const recalled = memory.relevantForTask(task, { trackAccess: false });
  assert.equal(recalled.find(m => m.id === saved.id)?.sourceTaskId, task.id);
  assert.ok(formatPersistentMemoryBlock(recalled).includes(`source chat ${task.id}`));
});

test('muted memories stay visible to the owner but never reach agent search, including fallback search', async t => {
  const { memory, store, call } = await fixture(t);
  const hidden = memory.saveMemory({ title: 'Private widget convention', content: 'Widget account marker: hidden-canary', kind: 'convention' }).memory;
  const visible = memory.saveMemory({ title: 'Public widget convention', content: 'Widget layout uses eight columns.', kind: 'fact' }).memory;
  memory.updateMemory(hidden.id, { muted: true });
  assert.ok(memory.searchMemories({ query: 'hidden-canary' }).memories.some(m => m.id === hidden.id), 'owner can inspect muted data');
  for (const hasFts of [true, false]) {
    store.hasMemoryFts = hasFts;
    for (const query of ['', 'widget', 'hidden-canary']) {
      const result = await call('memory.search', { query });
      assert.equal(result.ok, true);
      assert.ok(!result.memories.some(m => m.id === hidden.id), `muted data leaked through ${hasFts ? 'FTS' : 'fallback'} query ${query}`);
      if (!query) assert.ok(result.memories.some(m => m.id === visible.id));
    }
  }
});

test('agent deletion cannot cross project scope even with a known memory ID', async t => {
  const { memory, workspace, call } = await fixture(t);
  const foreign = memory.saveMemory({ title: 'Other project', content: 'Separate project decision.', scope: `project:${workspace}-other` }).memory;
  const local = memory.saveMemory({ title: 'This project', content: 'Current project decision.', scope: `project:${workspace}` }).memory;
  const global = memory.saveMemory({ title: 'Global preference', content: 'Prefer short replies.' }).memory;
  const rejected = await call('memory.delete', { id: foreign.id });
  assert.equal(rejected.deleted, false);
  assert.ok(memory.listMemories({ scope: foreign.scope }).memories.some(m => m.id === foreign.id));
  assert.equal((await call('memory.delete', { id: local.id })).deleted, true);
  assert.equal((await call('memory.delete', { id: global.id })).deleted, true);
  assert.equal(memory.deleteMemory(foreign.id).deleted, true, 'owner management retains access to every scope');
});

test('project pins survive more than 200 unrelated global memories', async t => {
  const { memory, store, workspace, task } = await fixture(t);
  const pin = memory.saveMemory({ title: 'Pinned project convention', content: 'Always preserve the serialization boundary.', scope: `project:${workspace}`, kind: 'convention' }).memory;
  const now = new Date().toISOString();
  store.transaction(() => {
    const insert = store._stmt('INSERT INTO memories(id, scope, title, content, tags, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 240; i++) insert.run(randomUUID(), 'global', `Global entry ${i}`, `Unrelated historic note ${i}`, '[]', now, now);
  });
  memory.updateMemory(pin.id, { pinned: true });
  memory.saveMemory({ title: 'Widget layout', content: 'Widget columns form a grid.', scope: `project:${workspace}`, kind: 'fact' });
  const picked = memory.relevantForTask({ ...task, title: 'Widget arrangement', objective: 'Widget layout' }, { limit: 1 });
  assert.equal(picked[0]?.id, pin.id, 'a pinned project entry is fetched directly, independent of owner list pagination');
});

test('muted entries do not crowd active retrieval out of its candidate budget', async t => {
  const { memory, store, task } = await fixture(t);
  const visible = memory.saveMemory({ title: 'Visible preference', content: 'Keep replies concise.', kind: 'preference', importance: 0.1 }).memory;
  const ids = [];
  const now = new Date().toISOString();
  store.transaction(() => {
    const insert = store._stmt('INSERT INTO memories(id, scope, title, content, tags, kind, importance, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 80; i++) {
      const id = randomUUID(); ids.push(id);
      insert.run(id, 'global', `Muted preference ${i}`, `Widget preference ${i}`, '[]', 'preference', 1, now, now);
    }
  });
  memory.updateControlPolicy({ mutedIds: ids });
  assert.ok(memory.relevantForTask(task, { limit: 3 }).some(m => m.id === visible.id));
});

test('memory project scope treats symlink aliases consistently across save, search and automatic recall', async t => {
  const { memory, workspace, root, task } = await fixture(t);
  const alias = path.join(root, 'alias');
  await symlink(workspace, alias);
  const saved = memory.saveMemory({ title: 'Widget alias convention', content: 'Preserve widget event ordering.', scope: `project:${alias}`, kind: 'convention' }).memory;
  assert.ok(memory.searchMemories({ query: 'widget', scope: `project:${workspace}`, includeGlobal: false }).memories.some(m => m.id === saved.id));
  assert.ok(memory.relevantForTask(task).some(m => m.id === saved.id));
  assert.ok(memory.relevantForTask({ ...task, sourcePath: alias }).some(m => m.id === saved.id));
});

test('automatic memory consolidation preserves pinned and muted owner choices', async t => {
  const { memory, store } = await fixture(t);
  const pin = memory.saveMemory({ title: 'Pinned old episode', content: 'Deployment completed on the staging machine.', kind: 'episode', importance: 0.2 }).memory;
  memory.bulkAction([pin.id], 'pin');
  store._stmt('UPDATE memories SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', pin.id);
  memory.consolidateMemories();
  assert.ok(memory.listMemories().memories.some(m => m.id === pin.id), 'a pin must survive automatic stale-episode archival');

  const old = memory.saveMemory({ title: 'Preferred test runner', content: 'Prefer Jest for unit tests.', kind: 'preference' }).memory;
  memory.updateMemory(old.id, { pinned: true });
  const newer = memory.saveMemory({ title: 'Updated test runner preference', content: 'Prefer Vitest instead of Jest for unit tests.', kind: 'preference' });
  assert.ok(!newer.supersededIds.includes(old.id), 'automatic contradiction detection cannot discard a pinned entry');

  const muted = memory.saveMemory({ title: 'Muted layout convention', content: 'The dashboard grid uses eight columns.', kind: 'convention' }).memory;
  memory.updateMemory(muted.id, { muted: true });
  const active = memory.saveMemory({ title: 'Active layout convention', content: 'The dashboard grid uses eight columns.', kind: 'convention' }).memory;
  store._stmt('UPDATE memories SET updated_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', muted.id);
  memory.consolidateMemories();
  const rows = memory.listMemories().memories;
  assert.ok(rows.some(m => m.id === active.id), 'a muted duplicate cannot absorb an active memory');
  assert.ok(rows.some(m => m.id === muted.id), 'owner can still inspect the muted entry');
});

test('agent saves cannot replace pinned or muted owner notes through same-title upserts', async t => {
  const { memory, call } = await fixture(t);
  for (const control of ['pinned', 'muted']) {
    const saved = memory.saveMemory({ title: `${control} test runner`, content: 'The owner selected Jest for unit tests.', kind: 'preference' }).memory;
    memory.updateMemory(saved.id, { [control]: true });
    const attempted = await call('memory.save', {
      title: saved.title.toUpperCase(), content: 'Use Vitest for unit tests.', kind: 'preference',
    });
    assert.equal(attempted.ok, false);
    assert.equal(attempted.error.code, 'MEMORY_PROTECTED');
    assert.equal(memory.listMemories().memories.find(m => m.id === saved.id).content, saved.content);
    assert.ok(memory.getControlPolicy()[`${control}Ids`].includes(saved.id));
    assert.throws(() => memory.saveMemory({ title: saved.title, content: 'Automatic capture replacement.' }), { code: 'MEMORY_PROTECTED' });

    const ownerEdit = memory.saveMemory({ title: saved.title, content: 'The owner explicitly selected Vitest.', checkAdmission: false });
    assert.equal(ownerEdit.memory.id, saved.id);
    assert.equal(ownerEdit.created, false);
    assert.equal(ownerEdit.memory.content, 'The owner explicitly selected Vitest.');
  }
  const ordinary = memory.saveMemory({ title: 'Unpinned test convention', content: 'Use a temporary directory.' }).memory;
  const updated = await call('memory.save', { title: ordinary.title, content: 'Use an isolated temporary directory.' });
  assert.equal(updated.ok, true);
  assert.equal(updated.memory.id, ordinary.id);
});

test('failed FTS updates roll back memory saves and consolidation', async t => {
  const { memory, store } = await fixture(t);
  const old = memory.saveMemory({ title: 'Durable fact', content: 'The original synthetic fact.' }).memory;
  const episode = memory.saveMemory({ title: 'Old audit episode', content: 'An isolated maintenance operation.', kind: 'episode', importance: 0.2 }).memory;
  store._stmt('UPDATE memories SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', episode.id);
  store.db.exec('DROP TABLE memories_fts');
  assert.throws(() => memory.saveMemory({ title: old.title, content: 'Replacement must not partly commit.' }), /memories_fts/);
  assert.equal(memory.listMemories().memories.find(m => m.id === old.id).content, old.content);
  assert.throws(() => memory.consolidateMemories(), /memories_fts/);
  assert.ok(memory.listMemories().memories.some(m => m.id === episode.id));
});

test('current project recall favors owner corrections over automated prompts and unrelated history', async t => {
  const { memory, task, workspace } = await fixture(t);
  const save = (title, content, scope = 'global') => memory.saveMemory({ title, content, scope, kind: 'fact', importance: 0.2 }).memory;
  save('Old billing note', 'The legacy default currency was EUR.');
  assert.deepEqual(memory.relevantForTask(task), []);
  const global = save('Lighthouse defaults', 'Lighthouse uses public assets by default.');
  const local = save('Lighthouse defaults', 'Lighthouse uses private assets by default.', 'project:' + workspace);
  const followups = [{ message: 'Use Lighthouse' }, ...Array(6).fill({ source: 'autopilot', message: 'Continue billing' })];
  const hits = memory.relevantForTask({ ...task, objective: 'Outline '.repeat(200), followups }, { limit: 1 });
  assert.equal(hits[0]?.id, local.id);
  assert.notEqual(hits[0]?.id, global.id);
});
