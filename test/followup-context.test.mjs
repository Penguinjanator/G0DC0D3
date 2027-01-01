import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';

for (const delivery of ['immediate', 'pending', 'deferred']) {
  test(`small-model ${delivery} follow-ups use the dispatch permission and tool budget`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'g0d-followup-context-'));
    const workspace = path.join(root, 'workspace');
    await mkdir(workspace);
    const contexts = [];
    const message = 'Review these synthetic requirements. ' + 'Fixture detail. '.repeat(640);
    let runtime, task;
    const provider = { id: 'local:followup-fixture', kind: 'http', tier: 'local', available: true,
      modelMetadata: { contextWindow: 16384 },
      async turn(context) {
        contexts.push(context);
        if (delivery === 'deferred' && contexts.length === 1) {
          await runtime.submitMessage(task.id, message, 'deferred-fixture', 'queue');
        }
        return { type: 'message', text: 'Synthetic requirements reviewed.', finish: 'done' };
      } };
    runtime = new Runtime({ dataDir: path.join(root, 'state'), providers: new Map([[provider.id, provider]]), startScheduler: false });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    runtime.updateGlobalPermissions([{ tool: '*', action: 'deny' }, { tool: 'repo.read', action: 'allow' }]);
    task = await runtime.createTask({ objective: 'Review the synthetic requirements.', workspace, workspaceKind: 'conversation',
      acceptance: { mode: 'owner' }, providers: [provider.id], effort: 'max', contextMode: 'clean' });
    if (delivery === 'immediate') await runtime.addMessage(task.id, message, 'immediate-fixture');
    if (delivery === 'pending') runtime.store.updateTask(task.id, current => ({ ...current,
      pendingMessages: [{ id: 'pending-fixture', message, createdAt: new Date().toISOString(), mode: 'steer' }] }));
    const done = await runtime.run(task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
    assert.equal(contexts.length, delivery === 'deferred' ? 2 : 1);
    const last = contexts.at(-1);
    assert.deepEqual(last.tools.map(tool => tool.name), ['repo.read']);
    assert.ok(last.manifest.byteLimit >= 28 * 1024 && last.manifest.byteLimit <= 16384 * 3.2, String(last.manifest.byteLimit));
    assert.ok(last.manifest.bytes <= last.manifest.byteLimit);
    assert.ok(last.task.followups.some(f => f.message === message));
    assert.deepEqual(last.memories, []);
    assert.equal((done.pendingMessages || []).length, 0);
    assert.equal((done.deferredMessages || []).length, 0);
  });
}
