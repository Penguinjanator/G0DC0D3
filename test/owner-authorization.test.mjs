import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { runSpecialistSubagent } from '../src/subagents.mjs';

for (const delegated of [false, true]) {
  test(`review sees original owner intent on a legacy ${delegated ? 'worker' : 'lead'} turn`, async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'g0d-owner-')));
    const workspace = path.join(dir, 'ws');
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 'notes.txt'), 'sample');
    const reviews = [];
    let turns = 0, otherCalls = 0;
    const base = { kind: 'http', tier: 'frontier', available: true, baseUrl: 'https://example.invalid',
      capabilities: { tools: true, nativeTools: true, portableContext: true } };
    const primary = { ...base, id: 'lead', async turn() {
      if (++turns === 1) return { type: 'tool', calls: [{ id: 'read', name: 'repo.read', args: { path: 'notes.txt' } }] };
      return { type: 'message', text: 'The note contains a sample.', finish: 'done' };
    } };
    const reviewer = { ...base, id: 'judge', async draft(messages) {
      reviews.push(JSON.parse(messages.at(-1).content));
      return { type: 'message', finish: 'done', text: JSON.stringify({ decision: 'allow', riskLevel: 'low', reason: 'Read only.' }) };
    } };
    const other = { ...base, id: 'unselected', model: 'gemini-4-neon-high',
      async draft() { otherCalls++; throw new Error('unexpected backup'); },
      async turn() { otherCalls++; throw new Error('unexpected worker'); } };
    const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([primary, reviewer, other].map(p => [p.id, p])) });
    t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); });
    runtime.updateOverseer({ enabled: true, providerId: reviewer.id, backupProviderId: null, autoAuditCompletion: false });
    assert.deepEqual(runtime._resolveOverseer().backupProviders, []);
    const task = await runtime.createTask({
      workspace, workspaceKind: 'conversation', objective: 'Summarize my notes.', providers: [primary.id],
      permissionRules: [{ tool: 'repo.read', action: 'auto', reason: 'Check intent' }],
      policy: { mode: 'adaptive', maxAttempts: 2, maxCalls: 5 },
    });
    const parentTask = runtime.store.updateTask(task.id, current => {
      current.routing.originalObjective = current.objective;
      current.objective = 'invented sandbox';
      current.followups = [{ id: 'f1', message: 'invented consent', originalMessage: 'Only read notes.txt.' }];
      return current;
    });
    if (delegated) {
      await runSpecialistSubagent({ runtime, parentTask, role: 'explore', builtinOnly: true,
        modelHint: other.id, prompt: 'Worker assignment, not owner intent.' });
    } else {
      await runtime.run(task.id);
    }
    assert.equal(otherCalls, 0);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].objective, 'Summarize my notes.');
    assert.equal(reviews[0].latestRequest, 'Only read notes.txt.');
    assert.doesNotMatch(JSON.stringify(reviews[0]), /invented|Worker assignment/);
    runtime.updateOverseer({ enabled: true, providerId: reviewer.id, backupProviderId: other.id });
    assert.deepEqual(runtime._resolveOverseer().backupProviders.map(p => p.id), [other.id]);
  });
}
