import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContext } from '../src/context-builder.mjs';
import { compileTaskContext, inspectPrompt } from '../src/prompts.mjs';
import { buildNativeReplay } from '../src/native-replay.mjs';

test('same-provider tool turns replay reasoning_content within the active user turn without leaking to portable context', () => {
  const history = [
    {
      id: 1,
      seq: 1,
      type: 'model.response',
      data: {
        providerId: 'venice-catalog:obliteratus-kimi-k3-1-pro',
        response: {
          type: 'tool',
          thinking: 'OLD_TURN_REASONING_SHOULD_BE_DROPPED',
          calls: [{ id: 'c1', name: 'repo.read', args: { path: 'a.js' } }],
        },
      },
    },
    {
      id: 2,
      seq: 2,
      type: 'tool.completed',
      data: { operationId: 't1:c1', name: 'repo.read', result: { ok: true, content: 'old' } },
    },
    {
      id: 3,
      seq: 3,
      type: 'user.message',
      data: { message: 'Now fix the bug in b.js' },
    },
    {
      id: 4,
      seq: 4,
      type: 'model.response',
      data: {
        providerId: 'venice-catalog:obliteratus-kimi-k3-1-pro',
        response: {
          type: 'tool',
          thinking: 'ACTIVE_TURN_PLAN_STEP_1',
          calls: [{ id: 'c2', name: 'repo.read', args: { path: 'b.js' } }],
        },
      },
    },
    {
      id: 5,
      seq: 5,
      type: 'tool.completed',
      data: { operationId: 't1:c2', name: 'repo.read', result: { ok: true, content: 'buggy' } },
    },
  ];

  const task = {
    id: 't1',
    objective: 'Fix repo bugs',
    workspaceKind: 'conversation',
    calls: 2,
    recoveries: 0,
    policy: { maxCalls: 20 },
  };

  // 1. Same provider gets non-enumerable sameProviderToolReasoning ONLY for seq 4 (after latest user.message at seq 3)
  const sameCtx = buildContext({
    task,
    provider: { id: 'venice-catalog:obliteratus-kimi-k3-1-pro', kind: 'http', capabilities: { tools: true } },
    history,
    files: [],
    snapshotHash: 'abc',
  });
  assert.ok(sameCtx.sameProviderToolReasoning instanceof Map);
  assert.equal(sameCtx.sameProviderToolReasoning.has(1), false, 'stale pre-followup reasoning is dropped');
  assert.equal(sameCtx.sameProviderToolReasoning.get(4), 'ACTIVE_TURN_PLAN_STEP_1');

  // Portable serialization & prompt inspection must never see reasoning
  assert.doesNotMatch(JSON.stringify(sameCtx), /ACTIVE_TURN_PLAN_STEP_1|OLD_TURN_REASONING/);
  assert.doesNotMatch(compileTaskContext(sameCtx), /ACTIVE_TURN_PLAN_STEP_1|OLD_TURN_REASONING/);
  assert.doesNotMatch(JSON.stringify(inspectPrompt(sameCtx)), /ACTIVE_TURN_PLAN_STEP_1|OLD_TURN_REASONING/);

  // 2. Native OpenAI-chat replay attaches reasoning_content to the active assistant tool_calls turn
  const aliases = { forward: new Map([['repo.read', 'repo__read']]) };
  const replay = buildNativeReplay({
    protocol: 'openai-chat',
    providerId: 'venice-catalog:obliteratus-kimi-k3-1-pro',
    context: sameCtx,
    sameProviderToolReasoning: sameCtx.sameProviderToolReasoning,
    aliases,
    formatUserContent: (_p, text) => text,
  });
  assert.ok(replay);
  const assistantToolMsgs = replay.messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.equal(assistantToolMsgs.length, 2);
  assert.equal(assistantToolMsgs[0].reasoning_content, undefined);
  assert.equal(assistantToolMsgs[1].reasoning_content, 'ACTIVE_TURN_PLAN_STEP_1');

  // 3. Different provider gets NO sameProviderToolReasoning
  const otherCtx = buildContext({
    task,
    provider: { id: 'openrouter:other-model', kind: 'http', capabilities: { tools: true } },
    history,
    files: [],
    snapshotHash: 'abc',
  });
  assert.equal(otherCtx.sameProviderToolReasoning, undefined);
});
