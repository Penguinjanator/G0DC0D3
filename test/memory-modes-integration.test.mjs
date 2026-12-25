import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Runtime } from '../src/runtime.mjs';
import { OverseerTwinManager, analyzeUserHistory } from '../src/overseer-twin.mjs';
import { ConversationAutopilotManager } from '../src/autopilot.mjs';

async function fixture(t, contextMode = 'clean') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-memory-modes-'));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  const seen = { contexts: [], drafts: [] };
  const provider = { id: 'memory-modes-fixture', kind: 'http', protocol: 'openai-chat', available: true, label: 'Memory mode fixture',
    async turn(context) { seen.contexts.push(context); return { type: 'message', text: 'Fixture complete.', finish: 'done' }; },
    async draft(messages) {
      seen.drafts.push(messages);
      return { text: JSON.stringify({ action: 'continue', prompt: 'Verify the fixture.', reason: 'One check remains.' }) };
    } };
  const runtime = new Runtime({ dataDir: path.join(root, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  const twin = new OverseerTwinManager({ dataDir: path.join(root, 'data'), runtime });
  await twin.init();
  await twin.updateSettings({ profile: { personaSummary: 'TWIN_CROSS_CHAT_CANARY', styleDirectives: ['TWIN_CROSS_CHAT_CANARY'] } });
  const autopilot = new ConversationAutopilotManager({ runtime, twin, startTimer: false });
  runtime.autopilot = autopilot;
  t.after(async () => { autopilot.close(); await runtime.close(); await twin._saveQueue; await fs.rm(root, { recursive: true, force: true }); });
  const task = await runtime.createTask({ objective: 'Check only the current conversation.', workspace,
    workspaceKind: 'conversation', acceptance: { mode: 'owner' }, contextMode, providers: [provider.id] });
  const ap = { useTwin: true, durationMinutes: 5, expiresAt: new Date(Date.now() + 300000).toISOString(), maxTurns: 5, turnsCompleted: 0 };
  return { runtime, task, twin, autopilot, ap, seen, provider };
}

test('recall health distinguishes a failed read from an empty library and resets on Burn Bag', async t => {
  const { runtime, task } = await fixture(t, 'unified');
  const recall = runtime.memory.relevantForTask.bind(runtime.memory);
  runtime.memory.relevantForTask = () => { throw new Error('synthetic private note text'); };
  assert.deepEqual(runtime._memoriesForTask(task), []);
  assert.deepEqual(runtime.memoryRecallStatus, { state: 'degraded', code: 'MEMORY_RECALL_UNAVAILABLE' });
  assert.ok(!JSON.stringify(runtime.memoryRecallStatus).includes('private note'));
  runtime.memory.relevantForTask = recall;
  runtime._memoriesForTask(task);
  assert.equal(runtime.memoryRecallStatus.state, 'healthy');
  await runtime.burnSession();
  assert.equal(runtime.memoryRecallStatus.state, 'not_checked');
});

for (const mode of ['clean', 'minimal', 'unified', 'full']) {
  test(`Autopilot respects the ${mode} memory mode when Twin is enabled`, async t => {
    const { autopilot, task, ap, seen } = await fixture(t, mode);
    const decision = await autopilot._generateNextDecision(task, ap, null);
    assert.equal(seen.drafts.length, 1);
    assert.equal(JSON.stringify(seen.drafts).includes('TWIN_CROSS_CHAT_CANARY'), mode !== 'clean');
    assert.equal(decision.usedTwin, mode !== 'clean');
  });
}

test('Clean Slate also excludes Twin from the deterministic Autopilot fallback', async t => {
  const { autopilot, twin, provider, task, ap } = await fixture(t);
  provider.draft = async () => ({ type: 'error' });
  let suggested = false;
  twin.suggestNextPrompts = async () => { suggested = true; return { suggestions: [{ prompt: 'TWIN_CROSS_CHAT_CANARY' }] }; };
  const decision = await autopilot._generateNextDecision(task, ap, null);
  assert.equal(suggested, false);
  assert.equal(decision.usedTwin, false);
  assert.ok(!decision.prompt.includes('TWIN_CROSS_CHAT_CANARY'));
});

test('Twin history excludes clean, learning-disabled and synthetic tasks before the sampling limit', () => {
  const excluded = Array.from({ length: 45 }, (_, i) => ({ id: `clean-${i}`, contextMode: 'clean', objective: 'Run !privatecanary on sensitive history', effort: 'max' }));
  excluded.push({ id: 'no-learn', policy: { learning: false }, objective: 'Run !disabledcanary on this chat' });
  excluded.push({ id: 'worker', crewMember: true, objective: 'Run !workercanary in this worker' });
  excluded.push({ id: 'fixture', fixtureId: 'sample', objective: 'Run !fixturecanary on synthetic data' });
  const normal = { id: 'normal', contextMode: 'minimal', objective: 'Please keep responses concise.', effort: 'medium' };
  const readIds = [];
  const profile = analyzeUserHistory([...excluded, normal], id => { readIds.push(id); return []; });
  assert.deepEqual(readIds, ['normal']);
  assert.equal(profile.sampleCount, 1);
  assert.equal(profile.preferredEffort, 'medium');
  assert.deepEqual(profile.favoriteCommands, []);
});

test('Ephemeral Session blocks Twin synthesis and profile use without deleting the owner profile', async t => {
  const { runtime, task, autopilot, ap, twin, seen } = await fixture(t, 'unified');
  const original = twin.getState();
  await runtime.updatePrivacy({ ephemeralSession: true });
  await assert.rejects(twin.synthesize(), { code: 'EPHEMERAL_SESSION' });
  const decision = await autopilot._generateNextDecision(task, ap, null);
  assert.equal(decision.usedTwin, false);
  assert.ok(!JSON.stringify(seen.drafts).includes('TWIN_CROSS_CHAT_CANARY'));
  assert.deepEqual(twin.getState(), original);
});

test('Clean Slate completion cannot train cross-chat routing outcomes', async t => {
  const { runtime, task } = await fixture(t);
  const before = runtime.getLearning();
  const done = await runtime.run(task.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
  assert.deepEqual(runtime.getLearning(), before);
});

test('Ephemeral Session removes learned procedures from the dispatched context', async t => {
  const { runtime, task, seen } = await fixture(t, 'unified');
  runtime.store.recordLearning('fixture-learning', [], ['verify-after-edit']);
  await runtime.updatePrivacy({ ephemeralSession: true });
  const done = await runtime.run(task.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
  assert.equal(seen.contexts.length, 1);
  assert.equal(seen.contexts[0].learning, null);
  assert.ok(!seen.contexts[0].tools.some(tool => tool.name.startsWith('memory.')));
});

test('Clean Slate disables adaptive HyperTuner generation without altering manual parameters', async t => {
  const { runtime, task, provider, seen } = await fixture(t);
  provider.tier = 'local';
  provider.model = 'qwen3-8b';
  runtime.updateHyperTuner({ mode: 'active' });
  const before = runtime.getHyperTuner();
  await runtime.run(task.id);
  assert.deepEqual(seen.contexts[0].task.generation, task.generation);
  assert.ok(!runtime.getEvents(task.id).some(event => event.type === 'hypertuner.selected'));
  assert.deepEqual(runtime.getHyperTuner(), before);
});

test('direct Twin suggestions and turns respect Clean Slate', async t => {
  const { runtime, task, twin } = await fixture(t);
  await twin.updateSettings({ mode: 'autopilot' });
  runtime.store.appendEvent(task.id, 'model.response', { response: { text: 'Would you like to proceed?' } });
  const suggestions = await twin.suggestNextPrompts(task.id);
  assert.ok(!JSON.stringify(suggestions).includes('TWIN_CROSS_CHAT_CANARY'));
  const before = twin.getState();
  await assert.rejects(twin.runAutopilotStep(task.id), { code: 'TWIN_CONTEXT_DISABLED' });
  assert.deepEqual(twin.getState(), before);
});

test('ordinary chats retain active HyperTuner sampling', async t => {
  const { runtime, task, provider, seen } = await fixture(t, 'unified');
  provider.tier = 'local';
  provider.model = 'qwen3-8b';
  runtime.updateHyperTuner({ mode: 'active' });
  await runtime.run(task.id);
  assert.equal(typeof seen.contexts[0].task.generation.temperature, 'number');
  assert.ok(runtime.getEvents(task.id).some(event => event.type === 'hypertuner.selected'));
});

for (const [mode, limit] of [['clean', 0], ['minimal', 3], ['unified', 8], ['full', 24]]) {
  test(`actual ${mode} dispatch bounds recall and excludes unrelated episodes outside Deep Recall`, async t => {
    const { runtime, task, seen } = await fixture(t, mode);
    for (let i = 0; i < 12; i++) {
      runtime.memory.saveMemory({ title: `Conversation preference ${i}`, content: `Check the current conversation with convention ${i}.`, kind: 'preference' });
      runtime.memory.saveMemory({ title: `Archived astronomy ${i}`, content: `Nebular spectroscopy and stellar classification sample ${i}.`, kind: 'episode' });
    }
    await runtime.run(task.id);
    const recalled = seen.contexts[0].memories;
    assert.ok(recalled.length <= limit);
    if (limit) assert.ok(recalled.length > 0);
    assert.equal(recalled.some(memory => memory.kind === 'episode'), mode === 'full');
  });
}

test('Clean Slate routing preview does not consult learned cross-chat statistics', async t => {
  const { runtime } = await fixture(t);
  let reads = 0;
  const original = runtime.getLearning.bind(runtime);
  runtime.getLearning = () => { reads++; return original(); };
  await runtime.previewUltraRoute({ objective: 'Check a simple arithmetic result.', contextMode: 'clean' });
  await runtime.previewUltraRoute({ objective: 'Check a simple arithmetic result.', contextMode: ' CLEAN ' });
  assert.equal(reads, 0);
  await runtime.previewUltraRoute({ objective: 'Check a simple arithmetic result.', contextMode: 'unified' });
  assert.ok(reads > 0, 'ordinary routing retains learned statistics');
});

test('Clean Slate failure recovery cannot save learned outcomes', async t => {
  const { runtime, task } = await fixture(t);
  runtime.store.updateTask(task.id, current => { current.status = 'running'; return current; });
  const before = runtime.getLearning();
  await runtime._recover(task.id, task.epoch, { code: 'NETWORK_ERROR', kind: 'transport', message: 'Synthetic connection failure.', retryable: true });
  assert.deepEqual(runtime.getLearning(), before);
});

test('Twin keeps quoted style examples in the active chat and out of its saved profile', async t => {
  const { runtime, task, twin, autopilot, ap, seen } = await fixture(t, 'unified');
  const privateText = 'OTHER_CHAT_CANARY please verify the summary.';
  const other = { id: 'other', objective: privateText };
  assert.doesNotMatch(JSON.stringify(analyzeUserHistory([other])), /OTHER_CHAT_CANARY/);
  await runtime.updatePrivacy({ recallOtherChats: false });
  // Simulate a stale profile written by an earlier build.
  twin.state.profile.voiceSamples = [privateText];
  twin.state.profile.sampleCount = 1;
  twin.state.lastSynthesizedAt = new Date(0).toISOString();
  let refreshes = 0;
  twin.synthesize = async () => { refreshes++; return twin.getState(); };
  await autopilot._generateNextDecision(task, ap, null);
  assert.equal(refreshes, 0);
  const draft = JSON.stringify(seen.drafts);
  assert.doesNotMatch(draft, /OTHER_CHAT_CANARY/);
  assert.match(draft, /Check only the current conversation/);
});
