import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContext } from '../src/context-builder.mjs';

function advertised(rules) {
  const context = buildContext({ task: { id: 'synthetic-tool-scope', objective: 'Inspect and repair a synthetic module.', workspaceKind: 'conversation', effort: 'medium', calls: 0, recoveries: 0, policy: { maxCalls: 10, maxAttempts: 2 }, execution: { enabled: true }, permissionRules: rules }, history: [], files: [], snapshotHash: 'fixture' });
  return new Set(context.tools.map(t => t.name));
}
test('agent context omits tools explicitly denied for every argument', () => {
  const names = advertised([{ tool: '*', action: 'allow' }, { tool: 'git.*', action: 'deny' }, { tool: 'web.*', action: 'deny' }]);
  assert.ok(!names.has('git.commit')); assert.ok(!names.has('web.fetch'));
  assert.ok(names.has('repo.read')); assert.ok(names.has('process.run'));
});
test('argument-specific grants and approval paths stay discoverable', () => {
  for (const grant of [{ pattern: 'src/*', action: 'allow' }, { pattern: 'src/*', action: 'ask' }, { argsHash: 'a'.repeat(64), action: 'allow' }]) {
    assert.ok(advertised([{ tool: 'repo.write', action: 'deny' }, { tool: 'repo.write', ...grant }]).has('repo.write'));
  }
  assert.ok(advertised([{ tool: 'repo.write', action: 'ask' }]).has('repo.write'));
  assert.ok(advertised([{ tool: 'repo.write', pattern: '*.secret', action: 'deny' }]).has('repo.write'));
});
test('last matching unconditional rule controls advertisement', () => {
  assert.ok(advertised([{ tool: 'repo.write', action: 'deny' }, { tool: 'repo.write', action: 'allow' }]).has('repo.write'));
  assert.ok(!advertised([{ tool: 'repo.write', pattern: 'src/*', action: 'allow' }, { tool: 'repo.*', action: 'deny' }]).has('repo.write'));
});

test('runtime advertisement follows inherited global rules and explicit chat overrides', async t => {
  const { Runtime } = await import('../src/runtime.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'godmode-tool-advertisement-'));
  const provider = { id: 'mock:advertisement', label: 'Synthetic provider', available: true, async turn() { return { type: 'message', text: 'Synthetic answer', finish: 'done' }; } };
  const runtime = new Runtime({ dataDir: join(dir, 'state'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  runtime.updateGlobalPermissions([{ tool: '*', action: 'allow' }, { tool: 'git.*', action: 'deny' }]);
  const task = await runtime.createTask({ objective: 'Inspect a synthetic workspace.', workspace: dir, workspaceKind: 'conversation', providers: [provider.id] });
  assert.ok(!(await runtime.contextForTask(task.id)).tools.some(t => t.name === 'git.commit'));
  runtime.updatePermissions(task.id, [{ tool: '*', action: 'allow' }]);
  assert.ok((await runtime.contextForTask(task.id)).tools.some(t => t.name === 'git.commit'));
});
