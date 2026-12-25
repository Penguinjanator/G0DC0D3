import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';

// An owner download, never a model tool. Fixed source tables only: no credentials,
// local_state, workspace snapshots or derived indexes. No archive on server disk.
const SOURCES = [
  { table: 'tasks', type: 'chat', columns: `id,
    json_extract(data, '$.title') AS title,
    json_extract(data, '$.objective') AS objective,
    json_extract(data, '$.contextMode') AS contextMode,
    json_extract(data, '$.workingSummary') AS workingSummary,
    json_extract(data, '$.createdAt') AS createdAt,
    json_extract(data, '$.updatedAt') AS updatedAt,
    json_extract(data, '$.parentTaskId') AS parentTaskId`, decode: row => row },
  { table: 'events', type: 'event', columns: 'id, task_id, seq, type, data',
    decode: row => ({ ...row, data: JSON.parse(row.data) }) },
  { table: 'memories', type: 'memory', columns: `id, scope, title, content, tags, kind,
    importance, confidence, source_task_id, created_at, updated_at, valid_until, superseded_by`,
    decode: row => ({ ...row, tags: JSON.parse(row.tags) }) },
];

export async function* exportOwnerData(store) {
  const changes = () => store._stmt('SELECT total_changes() AS n').get().n;
  const startedChanges = changes();
  const limits = SOURCES.map(({ table }) => store._stmt(`SELECT COALESCE(MAX(rowid), 0) AS n FROM ${table}`).get().n);
  const counts = { chat: 0, event: 0, memory: 0 };
  const line = value => JSON.stringify(value) + '\n';
  yield line({ type: 'manifest', schema: 'godmode-owner-data', version: 1,
    startedAt: new Date().toISOString(), consistency: 'live, bounded at start; pause work for a stable export',
    includes: ['chat metadata', 'full event history including rewound events', 'active and archived memory notes'],
    excludes: ['credential stores', 'settings', 'workspace files and snapshots', 'derived indexes'],
    warning: 'Plaintext. Chat and note content can contain secrets you supplied. Not a restorable installation backup.' });
  for (let index = 0; index < SOURCES.length; index++) {
    const { table, type, columns, decode } = SOURCES[index];
    const query = store._stmt(`SELECT rowid AS exportRow, ${columns} FROM ${table} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 32`);
    let cursor = 0;
    while (cursor < limits[index]) {
      const rows = query.all(cursor, limits[index]);
      if (!rows.length) break;
      for (const { exportRow, ...row } of rows) {
        cursor = exportRow;
        counts[type]++;
        yield line({ type, data: decode(row) });
      }
      await setImmediate(); // No SQLite iterator/transaction held across I/O.
    }
  }
  yield line({ type: 'end', complete: true, counts, unchangedDuringExport: changes() === startedChanges,
    finishedAt: new Date().toISOString() });
}

export async function sendOwnerData(res, store) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8',
    'content-disposition': 'attachment; filename="godmode-chats-and-notes.jsonl"', 'cache-control': 'no-store' });
  // pipeline provides backpressure and cancels the reader on disconnect. A failed
  // download has no completion record; it must never look like a complete export.
  try { await pipeline(Readable.from(exportOwnerData(store), { objectMode: false }), res); }
  catch { res.destroy(); }
}
