import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Store } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';
import { exportOwnerData, sendOwnerData } from '../src/data-export.mjs';

function seed(store) {
  store.transaction(() => {
    const task = store._stmt('INSERT INTO tasks(id, data) VALUES(?, ?)');
    const event = store._stmt('INSERT INTO events(task_id, seq, type, data) VALUES(?, ?, ?, ?)');
    for (let i = 0; i < 70; i++) {
      task.run(`chat-${i}`, JSON.stringify({ title: `Chat ${i}`, objective: 'Synthetic owner text',
        contextMode: i % 2 ? 'clean' : 'full', initialSnapshot: 'OMITTED_SNAPSHOT_CANARY' }));
      event.run(`chat-${i}`, 1, 'user.message', JSON.stringify({ type: 'user.message', data: { message: `Message ${i}` } }));
    }
    const note = store._stmt('INSERT INTO memories(id, scope, title, content, tags, created_at, updated_at, valid_until) VALUES(?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 2105; i++) note.run(`note-${i}`, 'global', `Note ${i}`, `Synthetic content ${i}.`, '[]', '2026-01-01', '2026-01-01', i === 2104 ? '2026-02-01' : null);
    store.setLocalState('credential-fixture', { token: 'OMITTED_LOCAL_STATE_CANARY' });
  });
}

test('owner download requires authentication and exports every source row, including clean chats and archived notes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-owner-export-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), startScheduler: false });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  seed(app.runtime.store);
  writeFileSync(join(dir, 'synthetic-credentials.json'), 'OMITTED_CREDENTIAL_FILE_CANARY');
  const root = await app.listen(0);
  assert.equal((await fetch(root + '/api/privacy/export')).status, 401);
  const token = new URLSearchParams(new URL(app.accessUrl).hash.slice(1)).get('session');
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(root + '/api/privacy/export', { headers: { ...headers, origin: 'https://untrusted.invalid' } })).status, 403);
  const response = await fetch(root + '/api/privacy/export', { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-disposition'), /attachment/);
  const text = await response.text();
  assert.doesNotMatch(text, /OMITTED_/);
  const rows = text.trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].schema, 'godmode-owner-data');
  assert.equal(rows.at(-1).complete, true);
  assert.equal(rows.at(-1).unchangedDuringExport, true);
  assert.deepEqual(rows.at(-1).counts, { chat: 70, event: 70, memory: 2105 });
  assert.equal(rows.find(row => row.type === 'event' && row.data.task_id === 'chat-69').data.data.data.message, 'Message 69');
  assert.equal(rows.find(row => row.type === 'memory' && row.data.id === 'note-2104').data.valid_until, '2026-02-01');
});

test('live export reports intervening writes and excludes rows appended after its initial boundary', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-live-export-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  seed(store);
  const reader = exportOwnerData(store);
  assert.equal(JSON.parse((await reader.next()).value).type, 'manifest');
  store._stmt('INSERT INTO tasks(id, data) VALUES(?, ?)').run('late-chat', '{}');
  const rows = [];
  for await (const line of reader) rows.push(JSON.parse(line));
  assert.equal(rows.at(-1).unchangedDuringExport, false);
  assert.equal(rows.at(-1).counts.chat, 70);
  assert.ok(!rows.some(row => row.data?.id === 'late-chat'));
});

test('disconnect cancels a backpressured export without draining the library', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-cancel-export-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  seed(store);
  const original = store._stmt.bind(store);
  let rowsRead = 0, output = '';
  store._stmt = sql => {
    const stmt = original(sql);
    if (!sql.includes('AS exportRow')) return stmt;
    return { all(...args) { const rows = stmt.all(...args); rowsRead += rows.length; return rows; } };
  };
  const response = new Writable({ highWaterMark: 1, write(chunk, encoding, done) {
    output += chunk.toString();
    setImmediate(() => { response.destroy(); done(); });
  } });
  response.writeHead = () => {};
  await sendOwnerData(response, store);
  assert.ok(rowsRead < 2245, 'aborted reader must stop instead of materializing the full library');
  assert.ok(!output.includes('"type":"end"'));
});
