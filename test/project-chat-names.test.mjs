import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';

test('chats started in one project folder are named after the request', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'chat-names-')));
  const dataDir = path.join(root, 'data'), sourcePath = path.join(root, 'shop');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'a.js'), 'export const a = 1;\n');
  const providers = new Map([['local', { id: 'local', label: 'Local', model: 'x', available: true, kind: 'http' }]]);
  const runtime = new Runtime({ dataDir, providers });
  try {
    for (const workspaceMode of ['copy', 'live_ro']) {
      const make = async extra => {
        const task = await createImportedTask(runtime, dataDir, { sourcePath, workspaceMode, providerIds: ['local'], ...extra });
        runtime.cancel(task.id); // A live folder allows one unfinished job at a time.
        return task;
      };
      const one = await make({ objective: 'fix the login page' });
      const two = await make({ objective: 'add a dark theme' });
      assert.equal(one.title, 'Fix the login page');
      assert.equal(two.title, 'Add a dark theme');
      assert.equal(one.titleSource, 'auto_draft', 'the chat can still get a better name later');
      assert.equal((await make({ objective: 'x y z', title: 'Mine' })).title, 'Mine');
      assert.equal((await make({ objective: 'Project chat', projectChat: true })).title, 'shop', 'an empty project chat keeps the folder name');
    }
  } finally {
    await runtime.close?.();
    await rm(root, { recursive: true, force: true });
  }
});
