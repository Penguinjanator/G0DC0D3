import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { normalizePrivacySettings, allowsCrossChatRecall } from '../src/privacy.mjs';

test('cross-chat context is independent of saved notes and remains off across profiles', () => {
  const settings = normalizePrivacySettings({ recallOtherChats: false });
  assert.equal(normalizePrivacySettings({ applyProfile: 'standard' }, settings).recallOtherChats, false);
  assert.throws(() => normalizePrivacySettings({ recallOtherChats: 'false' }), { code: 'INVALID_PRIVACY' });
  assert.equal(allowsCrossChatRecall({ contextMode: 'full' }, settings), false);
  assert.equal(allowsCrossChatRecall({ contextMode: 'full' }), true);
  for (const contextMode of ['clean', 'minimal', ' Minimal ']) assert.equal(allowsCrossChatRecall({ contextMode }), false);
});

test('owner opt-out blocks new cross-chat context and tool lookup while preserving saved-note recall', async t => {
  const root = mkdtempSync(join(tmpdir(), 'g0d-cross-chat-control-'));
  const workspace = join(root, 'workspace'); mkdirSync(workspace);
  const provider = { id: 'fixture', available: true, kind: 'http', async turn() { return { type: 'message', text: 'Fixture complete.', finish: 'done' }; } };
  let runtime = new Runtime({ dataDir: join(root, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const task = await runtime.createTask({ workspace, workspaceKind: 'conversation', objective: 'Check fixture preferences.', contextMode: 'full', providers: [provider.id], acceptance: { mode: 'owner' } });
  const otherWorkspace = join(root, 'other-workspace'); mkdirSync(otherWorkspace);
  await runtime.createTask({ workspace: otherWorkspace, workspaceKind: 'conversation', objective: 'Other fixture conversation.', providers: [provider.id], acceptance: { mode: 'owner' } });
  const note = runtime.memory.saveMemory({ title: 'Fixture preferences', content: 'Keep fixture explanations concise.', scope: 'global' }).memory;
  runtime.memory.updateMemory(note.id, { pinned: true });
  assert.ok(runtime._unifiedContextForTask(task));
  const oldOutbound = runtime.outboundOptions();
  await runtime.updatePrivacy({ recallOtherChats: false });
  assert.equal(oldOutbound.policySignal.aborted, true);
  assert.equal(runtime._unifiedContextForTask(task), null);
  assert.ok(runtime._memoriesForTask(task).some(item => item.id === note.id));
  const context = await runtime.contextForTask(task.id);
  assert.ok(!context.tools.some(tool => tool.name === 'memory.recall_chats'));
  assert.ok(context.tools.some(tool => tool.name === 'memory.search'));
  const running = runtime.store.updateTask(task.id, current => ({ ...current, status: 'running' }));
  const denied = await runtime.broker.execute(task.id, { id: 'fixture-recall', name: 'memory.recall_chats', args: { query: 'fixture' } }, { epoch: running.epoch, outbound: { privacy: { recallOtherChats: true } } });
  assert.equal(denied.error.code, 'CROSS_CHAT_RECALL_DISABLED');
  await runtime.close();
  runtime = new Runtime({ dataDir: join(root, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  assert.equal(runtime.getPrivacy().settings.recallOtherChats, false);
  await runtime.updatePrivacy({ recallOtherChats: true });
  assert.ok(runtime._unifiedContextForTask(runtime.getTask(task.id)));
});
