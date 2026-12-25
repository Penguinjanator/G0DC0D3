import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOLS } from '../src/tool-schema.mjs';
import {
  ACCEPT_EDITS_PRESET,
  DEFAULT_SAFE_PRESET,
  DONT_ASK_PRESET,
  STRICT_DEFAULT_PRESET,
  TOOL_RISK_CLASS,
  evaluatePermission,
  toolRiskClass,
} from '../src/permissions.mjs';
import { RUNNER_LIMITS, validateChecks } from '../src/runner.mjs';
import { evaluationTimeoutMs } from '../src/broker.mjs';
import { buildNativeReplay } from '../src/native-replay.mjs';
import { toolAliases } from '../src/providers.mjs';

test('every declared tool has an explicit risk class and unknown tools fail closed', () => {
  for (const tool of TOOLS) {
    const cls = toolRiskClass(tool.name);
    assert.ok(
      ['read_only', 'workspace_mutation', 'external_side_effect'].includes(cls),
      `Tool ${tool.name} must have a declared risk class in TOOL_RISK_CLASS, got ${cls}`,
    );
    assert.equal(TOOL_RISK_CLASS[tool.name], cls);
  }
  for (const rules of [[], DEFAULT_SAFE_PRESET, ACCEPT_EDITS_PRESET, STRICT_DEFAULT_PRESET, DONT_ASK_PRESET]) {
    const verdict = evaluatePermission(rules, 'undeclared.evil_tool', { target: 'x' });
    assert.equal(verdict.action, 'deny', 'Unknown tool must fail closed');
    assert.equal(verdict.riskClass, 'unknown');
    assert.match(String(verdict.reason || ''), /denied by default/i);
  }
});

test('DEFAULT_SAFE_PRESET, STRICT_DEFAULT_PRESET, and DONT_ASK_PRESET cover commits, browser mutations, memory, and workspace artifacts', () => {
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'git.commit', { message: 'x' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'memory.delete', { id: 'm1' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'artifact.render', { path: '@artifacts/a.html', outputPath: 'out.pdf' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'artifact.render', { path: '@artifacts/a.html', outputPath: '@artifacts/out.pdf' }).action, 'allow');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'repo.write', { path: 'src/a.mjs', content: 'x' }).action, 'allow');

  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'git.commit', { message: 'x' }).action, 'ask');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'browser.act', { action: 'click', ref: 'e1' }).action, 'ask');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'browser.eval', { expression: '1+1' }).action, 'ask');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'memory.save', { title: 't', content: 'c' }).action, 'ask');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'memory.delete', { id: 'm1' }).action, 'ask');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'repo.read', { path: 'src/a.mjs' }).action, 'allow');

  assert.equal(evaluatePermission(DONT_ASK_PRESET, 'browser.act', { action: 'click', ref: 'e1' }).action, 'deny');
  assert.equal(evaluatePermission(DONT_ASK_PRESET, 'browser.eval', { expression: '1+1' }).action, 'deny');
  assert.equal(evaluatePermission(DONT_ASK_PRESET, 'memory.delete', { id: 'm1' }).action, 'deny');
});

test('per-check timeoutMs supports up to 300s without raising global process.run 120s ceiling', () => {
  assert.equal(RUNNER_LIMITS.maxTimeoutMs, 120000);
  assert.equal(RUNNER_LIMITS.maxCheckTimeoutMs, 300000);
  const checks = validateChecks([
    { name: 'unit', command: 'npm test', timeoutMs: 240000 },
    { name: 'lint', command: 'npm run lint' },
  ]);
  assert.equal(checks[0].timeoutMs, 240000);
  assert.equal(checks[1].timeoutMs, undefined);
  assert.throws(() => validateChecks([{ name: 'too-long', command: 'npm test', timeoutMs: 300001 }]), /INVALID_CHECKS|timeoutMs/);

  const totalEvalMs = evaluationTimeoutMs({
    checks,
    execution: { enabled: true, network: false, timeoutMs: 30000 },
  });
  assert.equal(totalEvalMs, 2000 + (240000 + 5000) + (30000 + 5000));
});

test('native multi-turn replay deterministically bounds oversized tool results with head+tail preservation', () => {
  const huge = 'HEAD_MARKER\n' + 'x'.repeat(45000) + '\nTAIL_MARKER';
  const replay = buildNativeReplay({
    protocol: 'openai-chat',
    providerId: 'p1',
    aliases: toolAliases(TOOLS),
    formatUserContent: (_p, text) => text,
    context: {
      task: { id: 't1', objective: 'test', contractVersion: 1 },
      history: [
        { type: 'model.response', data: { providerId: 'p1', response: { type: 'tool', calls: [{ id: 'c1', name: 'process.run', args: { command: 'npm test' } }] } } },
        { type: 'tool.completed', data: { operationId: 't1:c1', name: 'process.run', result: { ok: true, stdout: huge } } },
      ],
    },
  });
  const toolMsg = replay.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg, 'Expected tool replay message');
  assert.ok(toolMsg.content.length < 34000, `Expected bounded tool result < 34k chars, got ${toolMsg.content.length}`);
  assert.ok(toolMsg.content.includes('HEAD_MARKER'), 'Must preserve head of tool output');
  assert.ok(toolMsg.content.includes('TAIL_MARKER'), 'Must preserve tail of tool output');
  assert.match(toolMsg.content, /truncated .* chars of tool output/i);
});
