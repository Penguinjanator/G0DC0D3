import test from 'node:test';
import assert from 'node:assert/strict';
import { RUNNER_LIMITS, validateExecution, validateChecks } from '../src/runner.mjs';
import { MAX_DAEMONS_PER_TASK, MAX_LOG_CHARS } from '../src/process-daemons.mjs';
import { MAX_TOOL_CALLS_PER_RESPONSE, MAX_TOOL_BATCH_REPAIRS } from '../src/tool-batch.mjs';
import { defaultPolicy, normalizePolicy, normalizeExecution } from '../src/context-builder.mjs';
import { MAX_SIDECARS_PER_TASK, checkMessageLimit } from '../src/runtime-helpers.mjs';
import { MAX_EDITABLE_FILE_BYTES } from '../src/broker.mjs';
import { TOOLS, validateTool } from '../src/tool-schema.mjs';

test('generous harness operational limits support long coding sessions while preserving runaway guardrails', () => {
  // Command execution & checks
  assert.equal(RUNNER_LIMITS.defaultTimeoutMs, 120000);
  assert.equal(RUNNER_LIMITS.maxTimeoutMs, 600000);
  assert.equal(RUNNER_LIMITS.maxCheckTimeoutMs, 900000);
  assert.equal(RUNNER_LIMITS.maxOutputBytes, 262144);
  assert.equal(RUNNER_LIMITS.maxCommandChars, 65536);
  assert.equal(normalizeExecution().timeoutMs, 120000);
  assert.equal(validateExecution({ enabled: true, timeoutMs: 600000 }).timeoutMs, 600000);
  assert.throws(() => validateExecution({ enabled: true, timeoutMs: 600001 }), { code: 'INVALID_EXECUTION' });
  assert.equal(validateChecks([{ name: 'long-suite', command: 'npm test', timeoutMs: 900000 }])[0].timeoutMs, 900000);
  assert.throws(() => validateChecks([{ name: 'too-long', command: 'npm test', timeoutMs: 900001 }]), { code: 'INVALID_CHECKS' });

  // Daemons & parallel sidecars
  assert.equal(MAX_DAEMONS_PER_TASK, 12);
  assert.equal(MAX_LOG_CHARS, 131072);
  assert.equal(MAX_SIDECARS_PER_TASK, 8);

  // Runtime policy & continuations
  assert.equal(defaultPolicy.maxAttempts, 40);
  assert.equal(defaultPolicy.maxContinuations, 24);
  assert.equal(normalizePolicy({ maxAttempts: 250, maxContinuations: 50, requestTimeoutMs: 1800000 }).maxContinuations, 50);
  assert.throws(() => normalizePolicy({ maxAttempts: 251 }), { code: 'INVALID_POLICY' });
  assert.throws(() => normalizePolicy({ maxContinuations: 51 }), { code: 'INVALID_POLICY' });
  assert.throws(() => normalizePolicy({ requestTimeoutMs: 1800001 }), { code: 'INVALID_POLICY' });

  // Tool batching & file size ceilings
  assert.equal(MAX_TOOL_CALLS_PER_RESPONSE, 64);
  assert.equal(MAX_TOOL_BATCH_REPAIRS, 4);
  assert.equal(MAX_EDITABLE_FILE_BYTES, 16 * 1024 * 1024);

  // Follow-up count ceiling handles long multi-hundred-turn threads without tripping MESSAGE_LIMIT
  const longThread = Array.from({ length: 1200 }, (_, i) => ({ id: `m-${i}`, message: 'ok' }));
  assert.doesNotThrow(() => checkMessageLimit(longThread));
  const runawayThread = Array.from({ length: 2001 }, (_, i) => ({ id: `m-${i}`, message: 'ok' }));
  assert.throws(() => checkMessageLimit(runawayThread), { code: 'MESSAGE_LIMIT' });

  // Tool schemas match raised operational limits
  const schemaByName = Object.fromEntries(TOOLS.map(t => [t.name, t]));
  assert.equal(schemaByName['process.run'].parameters.properties.timeoutMs.maximum, 600000);
  assert.equal(schemaByName['process.logs'].parameters.properties.tailChars.maximum, 131072);
  assert.equal(schemaByName['agent.spawn'].parameters.properties.maxTurns.maximum, 80);
  assert.equal(schemaByName['agent.wait'].parameters.properties.timeoutMs.maximum, 600000);
  assert.equal(schemaByName['workflow.run'].parameters.properties.items.maxItems, 100);
  assert.equal(schemaByName['web.fetch'].parameters.properties.maxChars.maximum, 100000);
  assert.equal(schemaByName['browser.snapshot'].parameters.properties.maxChars.maximum, 65536);
  assert.equal(schemaByName['mcp.call'].parameters.properties.timeoutMs.maximum, 300000);
  assert.doesNotThrow(() => validateTool('process.run', { command: 'npm test', timeoutMs: 480000 }));
  assert.doesNotThrow(() => validateTool('agent.spawn', { role: 'builder', prompt: 'Implement module', mode: 'worktree', maxTurns: 60 }));
});
