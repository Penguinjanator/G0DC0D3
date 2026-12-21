import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { snapshotWorkspace } from '../src/broker.mjs';

test('Legacy tasks remain readable without exporting unchanged files or allowing ungrounded hunk edits', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-missing-init-snap-'));
  const app = await createApp({ dataDir, auth: false, startScheduler: false, cliDiscovery: { disabled: true } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  // Create a normal task, then delete its task_snapshots row to simulate a migrated/legacy task
  // whose initialSnapshot is undefined.
  const workspace = path.join(dataDir, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'original.txt'), 'pre-existing content');
  const task = await app.runtime.createTask({ title: 'Migrated task', objective: 'Say hi', workspace });
  app.runtime.store.db.prepare('DELETE FROM task_snapshots WHERE task_id = ?').run(task.id);
  const raw = app.runtime.store.getTask(task.id);
  assert.equal(raw.initialSnapshot, undefined);

  // Add a file to the workspace so fileDiff actually diffs against the missing initialSnapshot.
  await fs.writeFile(path.join(task.workspace, 'hello.txt'), 'hello world\n', 'utf8');

  const detailRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(task.id)}`, {
    headers: { 'x-g0d-request': '1' },
  });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.task.id, task.id);
  assert.ok(Array.isArray(detail.files));
  assert.ok(detail.files.some((f) => f.path === 'hello.txt'));
  assert.deepEqual(detail.diff, []);
  assert.equal(detail.missingBaseline, true);
  assert.throws(() => app.runtime.sourceChanges.base(raw), { code: 'MISSING_BASELINE' });

  const patchRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(task.id)}/patch`, {
    headers: { 'x-g0d-request': '1' },
  });
  assert.equal(patchRes.status, 409);
  assert.doesNotMatch(await patchRes.text(), /pre-existing content/);
  const edit = await fetch(`${baseUrl}/api/tasks/${task.id}/hunk`, {
    method: 'POST',
    headers: { 'x-g0d-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'original.txt', content: '' }),
  });
  assert.equal(edit.status, 409);
  assert.equal(await fs.readFile(path.join(task.workspace, 'original.txt'), 'utf8'), 'pre-existing content');
});

test('snapshotWorkspace degrades gracefully on maxTotalBytes and maxFiles when strictLimits is false, and still throws when strictLimits is true', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-snap-limits-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  for (let i = 0; i < 6; i++) {
    await fs.writeFile(path.join(dir, `file-${i}.txt`), 'a'.repeat(500), 'utf8');
  }

  // Exceeding maxTotalBytes degrades overflow files to metadata-only instead of throwing SNAPSHOT_LIMIT
  const budgetSnap = await snapshotWorkspace(dir, { maxTotalBytes: 1200, maxFileBytes: 1024, maxFiles: 20 });
  assert.equal(budgetSnap.files.length, 6);
  assert.ok(budgetSnap.oversizedCount >= 3);
  assert.ok(budgetSnap.files.some((f) => f.content !== null));
  assert.ok(budgetSnap.files.some((f) => f.content === null && f.oversized === true));
  assert.match(budgetSnap.snapshotWarning, /metadata only/);

  // Exceeding maxFiles truncates cleanly instead of throwing SNAPSHOT_LIMIT
  const fileCapSnap = await snapshotWorkspace(dir, { maxFiles: 3, maxTotalBytes: 100000, maxFileBytes: 1024 });
  assert.equal(fileCapSnap.files.length, 3);
  assert.equal(fileCapSnap.truncatedFileCount, 3);
  assert.match(fileCapSnap.snapshotWarning, /omitted/);

  // strictLimits: true still throws SNAPSHOT_LIMIT
  await assert.rejects(
    snapshotWorkspace(dir, { maxFiles: 3, maxTotalBytes: 100000, maxFileBytes: 1024, strictLimits: true }),
    (err) => err?.code === 'SNAPSHOT_LIMIT'
  );
});
