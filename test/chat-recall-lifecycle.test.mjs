import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { MemoryStore } from '../src/memory.mjs';
import { Runtime } from '../src/runtime.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-recall-lifecycle-'));
  let store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, get store() { return store; }, restart() { store.close(); store = new Store(dir); } };
}
function chat(store, id, extra = {}) {
  const now = new Date().toISOString();
  return store.createTask({ id, title: 'Ordinary fixture session', objective: 'Check fixture behavior.',
    workspace: store.dataDir, workspaceKind: 'conversation', contextMode: 'unified', status: 'completed',
    version: 1, eventSeq: 0, createdAt: now, updatedAt: now, ...extra });
}
function reply(store, id, text) { return store.appendEvent(id, 'model.response', { response: { text } }); }
const indexed = store => Number(store._stmt('SELECT COUNT(*) AS n FROM chat_turns_fts').get().n);
async function finishIndex(store) {
  for (let i = 0; i < 300; i++) {
    if (store.getLocalState('chatRecallIndex').complete) return;
    await nextTurn();
  }
  assert.fail('Fixture migration did not finish in bounded event-loop turns.');
}

test('chat deletion removes derived transcript rows and preserves unrelated chats across restart', async t => {
  const f = fixture(t);
  chat(f.store, 'one'); chat(f.store, 'two');
  reply(f.store, 'one', 'First fixture transcript.'); reply(f.store, 'two', 'Second fixture transcript.');
  await finishIndex(f.store);
  assert.equal(indexed(f.store), 2);
  assert.equal(f.store.purgeTask('one').deleted, true);
  assert.equal(indexed(f.store), 1);
  assert.equal(f.store._stmt("SELECT COUNT(*) AS n FROM chat_turns_fts WHERE task_id='one'").get().n, 0);
  f.restart(); await finishIndex(f.store);
  assert.equal(indexed(f.store), 1);
  assert.equal(f.store.searchPastConversations({ query: 'Second' })[0].id, 'two');
});

test('index cleanup failure rolls back source deletion and Clean Slate changes', t => {
  const { store } = fixture(t);
  chat(store, 'one'); reply(store, 'one', 'Retain this ordinary fixture until cleanup succeeds.');
  const remove = store.removeChatTurnsFromFts;
  store.removeChatTurnsFromFts = () => { throw new Error('Synthetic index storage failure'); };
  assert.throws(() => store.purgeTask('one'), /Synthetic/);
  assert.throws(() => store.updateTask('one', x => ({ ...x, contextMode: 'clean' })), /Synthetic/);
  assert.equal(store.getTask('one').contextMode, 'unified');
  assert.equal(indexed(store), 1);
  store.removeChatTurnsFromFts = remove;
  store.purgeTask('one');
  assert.equal(indexed(store), 0);
});

test('live indexing and migration share clean, fixture and worker exclusions', async t => {
  const { store } = fixture(t);
  for (const [id, extra] of [['normal', {}], ['clean', { contextMode: 'clean' }],
    ['fixture', { fixtureId: 'sample-fixture' }], ['worker', { crewMember: { parentId: 'normal' } }]]) {
    const { crewMember, ...settings } = extra;
    chat(store, id, settings);
    if (crewMember) store.updateTask(id, x => ({ ...x, crewMember }));
    reply(store, id, 'Shared ordinary transcript keyword.');
  }
  assert.equal(indexed(store), 1);
  await finishIndex(store);
  assert.equal(indexed(store), 1);
  assert.deepEqual(store.searchPastConversations({ query: 'keyword' }).map(x => x.id), ['normal']);
  store.updateTask('normal', x => ({ ...x, contextMode: 'clean' }));
  assert.equal(indexed(store), 0);
  await finishIndex(store);
  assert.equal(indexed(store), 0);
  store.updateTask('normal', x => ({ ...x, contextMode: 'unified' }));
  await finishIndex(store);
  assert.equal(indexed(store), 1);
});

test('updated user messages are indexed and rewound turns are excluded from FTS, fallback and digest excerpts', async t => {
  const { store } = fixture(t);
  chat(store, 'one');
  store.updateTask('one', x => x, 'user.message', { message: 'Original marmalade fixture discussion.' });
  const old = reply(store, 'one', 'Prior marmalade answer.');
  assert.equal(store.searchPastConversations({ query: 'marmalade' }).length, 1);
  store.updateTask('one', x => ({ ...x, historyExclusions: [[1, old.seq]], objective: 'Replacement task.' }));
  await finishIndex(store);
  assert.equal(indexed(store), 0);
  assert.deepEqual(store.searchPastConversations({ query: 'marmalade' }), []);
  assert.ok(!(store.searchPastConversations({ query: 'Ordinary' })[0].excerpt || '').includes('marmalade'));
  store.hasChatFts = false;
  assert.deepEqual(store.searchPastConversations({ query: 'marmalade' }), []);
  assert.ok(!(store.searchPastConversations({ query: 'Ordinary' })[0].excerpt || '').includes('marmalade'));
});

test('legacy migration resumes in batches beyond 12000 events even when a new message is indexed first', async t => {
  const f = fixture(t);
  chat(f.store, 'one');
  // Populate an old source ledger; all data belongs to this disposable fixture.
  f.store.transaction(() => {
    const insert = f.store._stmt('INSERT INTO events(task_id,seq,type,data) VALUES(?,?,?,?)');
    for (let i = 2; i < 13012; i++) {
      insert.run('one', i, 'user.message', JSON.stringify({ taskId: 'one', seq: i,
        type: 'user.message', time: '2026-01-01T00:00:00Z',
        data: { message: i === 2 ? 'Earliest apricot fixture detail.' : `Ordinary archived fixture ${i}.` } }));
    }
    f.store._stmt('UPDATE tasks SET event_seq=13011 WHERE id=?').run('one');
    f.store.setLocalState('chatRecallIndex', { version: 1 });
  });
  f.restart();
  reply(f.store, 'one', 'Newest fixture message.');
  assert.equal(indexed(f.store), 1);
  f.store._ensureChatFtsBackfilled();
  const checkpoint = f.store.getLocalState('chatRecallIndex');
  assert.equal(checkpoint.complete, false);
  assert.equal(f.store.chatRecallStatus.state, 'indexing');
  assert.ok(checkpoint.cursor > 0 && checkpoint.cursor <= 250);
  f.restart();
  assert.equal(f.store.getLocalState('chatRecallIndex').cursor, checkpoint.cursor);
  await finishIndex(f.store);
  assert.equal(indexed(f.store), 13011);
  assert.match(f.store.searchPastConversations({ query: 'apricot' })[0].excerpt, /Earliest apricot/);
  const count = indexed(f.store);
  f.restart(); await finishIndex(f.store);
  assert.equal(indexed(f.store), count, 'restart must not duplicate source events');
});

test('failed backfill reports content-free health, retains its cursor and recovers on retry', async t => {
  const { store } = fixture(t);
  chat(store, 'one'); reply(store, 'one', 'Temporary indexing fixture.');
  store.removeChatTurnsFromFts('one');
  store._restartChatBackfill();
  const write = store._writeChatRecallRow;
  store._writeChatRecallRow = () => { throw new Error('synthetic private database detail'); };
  store._ensureChatFtsBackfilled();
  assert.equal(store.getLocalState('chatRecallIndex').cursor, 0);
  assert.equal(store.chatRecallStatus.state, 'degraded');
  assert.ok(!JSON.stringify(store.chatRecallStatus).includes('private'));
  store._writeChatRecallRow = write;
  store._ensureChatFtsBackfilled();
  await finishIndex(store);
  assert.equal(store.chatRecallStatus.state, 'healthy');
  assert.equal(indexed(store), 1);
});

test('graph and vector retrieval share ordinary search scope and mute controls', t => {
  const { store } = fixture(t); const memory = new MemoryStore(store);
  const save = (title, tags, scope = 'global') => memory.saveMemory({ title, content: `${title} fixture decision.`, tags, scope }).memory;
  const visible = save('RootRelay public decision', ['RootRelay', 'VisibleNode']);
  const muted = save('RootRelay hidden bridge', ['RootRelay', 'HiddenBridge']);
  const linked = save('HiddenBridge distant detail', ['HiddenBridge', 'DistantNode']);
  const other = save('RootRelay other project', ['RootRelay', 'ForeignNode'], `project:${store.dataDir}/other`);
  for (const note of [visible, muted, linked, other]) memory.setEmbedding(note.id, [1, 0, 0, 0]);
  memory.updateMemory(muted.id, { muted: true });
  const ids = memory.searchMemories({ query: 'RootRelay', scope: 'global', includeMuted: false }).memories.map(x => x.id);
  assert.ok(ids.includes(visible.id));
  assert.ok(!ids.includes(muted.id) && !ids.includes(other.id) && !ids.includes(linked.id));
  const vectors = memory.searchMemories({ query: 'unrelated synonym', queryVector: [1, 0, 0, 0], scope: 'global', includeMuted: false }).memories.map(x => x.id);
  assert.ok(vectors.includes(visible.id));
  assert.ok(!vectors.includes(muted.id) && !vectors.includes(other.id));
  assert.ok(memory.searchMemories({ query: 'RootRelay', scope: 'global' }).memories.some(x => x.id === muted.id), 'owner management still sees muted notes');
});

test('memory edits invalidate stale vectors; deletion cleans every derived table atomically', t => {
  const { store } = fixture(t); const memory = new MemoryStore(store);
  const note = memory.saveMemory({ title: 'AlphaRelay fixture', content: 'AlphaRelay links BetaNode.', tags: ['AlphaRelay', 'BetaNode'] }).memory;
  memory.setEmbedding(note.id, [1, 0, 0, 0]);
  memory.updateMemory(note.id, { pinned: true });
  assert.equal(store._stmt('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 1);
  memory.updateMemory(note.id, { content: 'AlphaRelay now links GammaNode.' });
  assert.equal(store._stmt('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 0);
  memory.setEmbedding(note.id, [0, 1, 0, 0]);
  const stmt = memory._stmt;
  memory._stmt = function(sql) { if (sql.startsWith('DELETE FROM memory_embeddings WHERE memory_id IN')) throw new Error('Synthetic cleanup failure'); return stmt.call(this, sql); };
  assert.throws(() => memory.deleteMemory(note.id), /Synthetic/);
  assert.ok(memory.getControlPolicy().pinnedIds.includes(note.id));
  assert.equal(memory.listMemories().memories.length, 1);
  memory._stmt = stmt;
  assert.equal(memory.deleteMemory(note.id).deleted, true);
  for (const table of ['memory_edges', 'memory_embeddings', 'memories_fts']) assert.equal(store._stmt(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
});

test('runtime rewind, recall health and full Burn Bag use the same derived-data lifecycle', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-runtime-recall-')); const workspace = join(dir, 'workspace'); mkdirSync(workspace);
  const provider = { id: 'fixture', kind: 'http', protocol: 'openai-chat', available: true,
    async turn() { return { type: 'message', text: 'Fixture complete.', finish: 'done' }; } };
  const runtime = new Runtime({ dataDir: join(dir, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const task = await runtime.createTask({ objective: 'Ordinary fixture task.', workspace, workspaceKind: 'conversation', contextMode: 'full', providers: [provider.id], acceptance: { mode: 'owner' } });
  reply(runtime.store, task.id, 'Earlier persimmon fixture answer.');
  runtime.rewindConversation(task.id, { messageId: 'objective', message: 'Replacement task.', revision: 0 });
  await finishIndex(runtime.store);
  assert.deepEqual(runtime.store.searchPastConversations({ query: 'persimmon' }), []);
  const note = runtime.memory.saveMemory({ title: 'Relay fixture note', content: 'AlphaRelay connects BetaNode.', tags: ['AlphaRelay','BetaNode'] }).memory;
  runtime.memory.setEmbedding(note.id, [1,0,0,0]);
  runtime.store.chatRecallStatus = { state: 'degraded', code: 'CHAT_RECALL_INDEX_UNAVAILABLE' };
  runtime._memoriesForTask(task);
  assert.equal(runtime.memoryRecallStatus.state, 'degraded', 'healthy notes cannot hide failed transcript recall');
  const result = await runtime.burnSession({ includeTasks: true });
  assert.equal(result.burned, true, JSON.stringify(result.failures));
  assert.equal(result.cleared.tasksSkipped, 0);
  await nextTurn();
  for (const table of ['chat_turns_fts','memory_edges','memory_embeddings']) assert.equal(runtime.store._stmt(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  assert.equal(runtime.memoryRecallStatus.state, 'not_checked');
});

for (const fallback of [false, true]) test(`labeled recall respects message date, exclusion and deletion (${fallback ? 'fallback' : 'indexed'})`, async t => {
  const { store } = fixture(t);
  const nowMs = new Date(2026, 11, 13, 14).getTime();
  const at = day => new Date(2026, 11, day, 10).toISOString();
  for (const id of ['saffron', 'teal', 'deleted', 'clean', 'self']) {
    chat(store, id, { contextMode: id === 'clean' ? 'clean' : 'unified', lastMessageAt: at(13) });
    store._appendEvent(id, 'model.response', { response: { text: `${id} ledger quasar${id} ${id === 'teal' ? 'ひまわり' : ''}`, internalFence: 'phantomneedle' } }, at(id === 'teal' ? 11 : 12));
  }
  store._appendEvent('saffron', 'model.response', { response: { text: 'Recent saffron ledger includes kumquat' } }, at(13));
  await finishIndex(store);
  store.purgeTask('deleted');
  if (fallback) store.hasChatFts = false;
  else assert.equal(store.hasChatFts, true);
  const cases = [
    ['ledger yesterday', ['saffron']], ['ledger 2026-12-11', ['teal']],
    ['ledger 2026-02-30', []], ['ledger 2027-00-12', []], ['ledger 2026-12-10', []], ['ledger last month', []],
    ['quasarteal yesterday', []], ['quasarteal', ['teal']], ['ひまわり', ['teal']],
    ['kumquat yesterday', []], ['kumquat today', ['saffron']], ['quasarself', []],
    ['quasarclean', []], ['quasardeleted', []], ['phantomneedle', []], ['what did you do', []],
  ];
  for (const [query, ids] of cases) {
    const hits = store.searchPastConversations({ query, nowMs, excludeTaskId: 'self' });
    assert.deepEqual(hits.map(hit => hit.id), ids, query);
    if (query === 'ledger yesterday') assert.doesNotMatch(JSON.stringify(hits), /kumquat/);
  }
  if (!fallback) assert.notEqual(store.chatRecallStatus.state, 'degraded');
});

test('date filters use local calendar days, Monday weeks, and real month boundaries', async () => {
  const { parseTemporalFilter } = await import('../src/recall-time.mjs');
  const ms = (m, d, h = 0) => new Date(2026, m - 1, d, h).getTime();
  for (const [month, day] of [[3, 8], [11, 1], [10, 25]]) {
    const now = ms(month, day + 1, 12);
    const y = parseTemporalFilter('yesterday', now);
    assert.equal(y.afterMs, ms(month, day));
    assert.equal(y.beforeMs, ms(month, day + 1));
    assert.equal(parseTemporalFilter(`2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, now).beforeMs, y.beforeMs);
  }
  const now = ms(3, 11, 11);
  assert.deepEqual(parseTemporalFilter('last month', now), { afterMs: ms(2, 1), beforeMs: ms(3, 1), label: 'last month' });
  assert.deepEqual(parseTemporalFilter('last week', now), { afterMs: ms(3, 2), beforeMs: ms(3, 9), label: 'last week' });
  assert.equal(parseTemporalFilter('this week', now).afterMs, ms(3, 9));
  assert.equal(parseTemporalFilter('this month', now).afterMs, ms(3, 1));
});

test('owner search excludes private reasoning, Clean chats and removed messages even after selecting a result', async t => {
  const {store} = fixture(t);
  chat(store,'a'); chat(store,'b',{contextMode:'clean'});
  store.appendEvent('a','model.response',{response:{text:'visible brass telescope', thinking:'hidden moonlight'}});
  reply(store,'b','another brass telescope');
  await finishIndex(store);
  const hits = store.searchMessages('brass tel');
  assert.equal(hits.length,1);
  assert.equal(store.searchMessages('moonlight').length,0);
  assert.equal(store.messageText('a',hits[0].seq),'visible brass telescope');
  store.updateTask('a',task=>({...task,historyExclusions:[[hits[0].seq,hits[0].seq]]}));
  assert.equal(store.searchMessages('brass').length,0);
  assert.equal(store.messageText('a',hits[0].seq),null);
});
