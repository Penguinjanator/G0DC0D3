import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactEvent, buildContext } from '../src/context-builder.mjs';
import { computeCompactionWatermark, COMPACTION_KEEP_TAIL_EVENTS, COMPACTION_KEEP_CONVERSATION_TURNS } from '../src/compaction.mjs';
import { catalogMessages } from '../src/providers-http.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createScriptedProviders } from '../bench/scripted.mjs';

test('tier-1 compaction preserves bounded assistant response text so catalogMessages never erases prior replies', () => {
  const shortResp = compactEvent({
    id: 'e1',
    seq: 1,
    type: 'model.response',
    data: { providerId: 'venice-catalog:glm-5', response: { type: 'message', text: 'The secret project codename is ORION-9.' } },
  }, 1);
  assert.equal(shortResp.data.response.text, 'The secret project codename is ORION-9.');
  assert.equal(shortResp.data._compacted, 'tier1');

  const longText = 'HEAD_MARKER ' + 'x'.repeat(2000) + ' TAIL_MARKER';
  const longResp = compactEvent({
    id: 'e2',
    seq: 2,
    type: 'model.response',
    data: { providerId: 'venice-catalog:glm-5', response: { type: 'message', text: longText } },
  }, 1);
  assert.ok(longResp.data.response.text.includes('HEAD_MARKER'));
  assert.ok(longResp.data.response.text.includes('TAIL_MARKER'));
  assert.ok(longResp.data.response.text.length < longText.length);

  // Build context with >70 events (forcing tier-1 compaction on early turns) and verify catalogMessages keeps early assistant reply
  const history = [];
  let seq = 1;
  history.push({ id: `ev-${seq}`, seq: seq++, type: 'model.response', time: '2026-12-02T00:00:01Z', data: { providerId: 'venice-catalog:glm-5', response: { type: 'message', text: 'Remember this: ALPHA_FACT_42.' } } });
  const followups = [];
  for (let i = 0; i < 20; i++) {
    const fid = `f-${i}`;
    followups.push({ id: fid, message: `Turn ${i}`, createdAt: `2026-12-02T00:01:${String(i).padStart(2, '0')}Z` });
    history.push({ id: `ev-${seq}`, seq: seq++, type: 'user.message', time: `2026-12-02T00:01:${String(i).padStart(2, '0')}Z`, data: { id: fid, message: `Turn ${i}` } });
    history.push({ id: `ev-${seq}`, seq: seq++, type: 'model.request', time: `2026-12-02T00:01:${String(i).padStart(2, '0')}Z`, data: { providerId: 'venice-catalog:glm-5', call: i + 1 } });
    history.push({ id: `ev-${seq}`, seq: seq++, type: 'model.response', time: `2026-12-02T00:01:${String(i).padStart(2, '0')}Z`, data: { providerId: 'venice-catalog:glm-5', response: { type: 'message', text: `Reply ${i}` } } });
    history.push({ id: `ev-${seq}`, seq: seq++, type: 'task.status', time: `2026-12-02T00:01:${String(i).padStart(2, '0')}Z`, data: { status: 'completed' } });
  }
  const task = {
    id: 'task-1',
    objective: 'Initial prompt',
    workspaceKind: 'conversation',
    policy: { maxCalls: 50, maxAttempts: 6 },
    calls: 20,
    recoveries: 0,
    followups,
    constraints: [],
    execution: { enabled: false, network: false },
  };
  const ctx = buildContext({ task, history, files: [], snapshotHash: 'abc', provider: { id: 'venice-catalog:glm-5' } });
  const msgs = catalogMessages(ctx);
  assert.ok(msgs.some(m => m.role === 'assistant' && String(m.content).includes('ALPHA_FACT_42')), 'early assistant reply survived tier-1 compaction into catalogMessages');
});

test('computeCompactionWatermark keeps recent conversational turns even after a large tool batch', () => {
  const events = [];
  let seq = 1;
  // 10 conversational turns (20 conv messages)
  for (let i = 0; i < 10; i++) {
    events.push({ seq: seq++, type: 'user.message', data: { id: `u-${i}`, message: `Question ${i}` } });
    events.push({ seq: seq++, type: 'model.response', data: { response: { type: 'message', text: `Answer ${i}` } } });
  }
  // Followed by 15 tool.completed events in the latest turn
  const calls = Array.from({ length: 15 }, (_, k) => ({ id: `c${k}`, name: 'repo.read', args: { path: `f${k}.js` } }));
  events.push({ seq: seq++, type: 'model.response', data: { response: { type: 'tool', calls } } });
  for (let k = 0; k < 15; k++) {
    events.push({ seq: seq++, type: 'tool.completed', data: { callId: `c${k}`, name: 'repo.read', result: { ok: true } } });
  }
  const { compactedBeforeSeq } = computeCompactionWatermark(events);
  const kept = events.filter(e => e.seq > compactedBeforeSeq);
  const keptConvMsgs = kept.filter(e => e.type === 'user.message' || (e.type === 'model.response' && e.data?.response?.type === 'message'));
  assert.ok(keptConvMsgs.length >= COMPACTION_KEEP_CONVERSATION_TURNS, `expected at least ${COMPACTION_KEEP_CONVERSATION_TURNS} kept conv messages, got ${keptConvMsgs.length}`);
  assert.ok(COMPACTION_KEEP_TAIL_EVENTS >= 8);
});

test('ui.open resolves workspace-relative and in-workspace absolute paths cleanly', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-ui-open-')));
  const dataDir = path.join(root, 'data');
  const ws = path.join(root, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'prompts.md'), '# Prompts\nHello\n');
  const runtime = new Runtime({ dataDir, providers: createScriptedProviders() });
  try {
    const task = await runtime.createTask({
      objective: 'Open prompts.md',
      workspace: ws,
      providers: ['scripted-primary'],
      acceptance: { mode: 'owner' },
    });
    runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });
    const resRel = await runtime.broker.execute(task.id, {
      id: 'u1',
      name: 'ui.open',
      args: { target: 'file', path: 'prompts.md' },
    }, { epoch: task.epoch });
    assert.equal(resRel.ok, true);
    assert.equal(resRel.path, 'prompts.md');
    assert.equal(resRel.target, 'file');

    const resAbs = await runtime.broker.execute(task.id, {
      id: 'u2',
      name: 'ui.open',
      args: { target: 'viewer', path: path.join(ws, 'prompts.md') },
    }, { epoch: task.epoch });
    assert.equal(resAbs.ok, true);
    assert.equal(resAbs.path, 'prompts.md');
    assert.equal(resAbs.target, 'viewer');

    const resOutside = await runtime.broker.execute(task.id, {
      id: 'u3',
      name: 'ui.open',
      args: { target: 'file', path: '/etc/passwd' },
    }, { epoch: task.epoch });
    assert.equal(resOutside.ok, false);
    assert.equal(resOutside.error.code, 'PATH_DENIED');
  } finally {
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
