import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

test('GET /api/tasks/:id and /patch succeed when a legacy or migrated task has no initialSnapshot', async (t) => {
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
  assert.ok(detail.diff.some((d) => d.path === 'hello.txt'));

  const patchRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(task.id)}/patch`, {
    headers: { 'x-g0d-request': '1' },
  });
  assert.equal(patchRes.status, 200);
  const patchText = await patchRes.text();
  assert.match(patchText, /hello\.txt/);
});
