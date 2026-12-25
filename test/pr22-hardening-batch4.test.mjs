import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import { mergeAnchoredSemantic } from '../src/compaction.mjs';
import { AcpHarnessProvider } from '../src/providers-cli.mjs';
import { Runtime } from '../src/runtime.mjs';
import { extractMetric } from '../src/northstar.mjs';

test('1. Compaction preserves compatible instructions and only retires explicitly identified superseded items', () => {
  const prev = {
    compactionPasses: 1,
    constraintsAndPrefs: [
      'Back up production data before every migration.',
      'Use 2-space indentation.',
    ],
  };
  const next = {
    constraintsAndPrefs: [
      'Do not use production data for tests.',
      'Use tabs for indentation.',
    ],
    superseded: ['Use 2-space indentation.'],
  };
  const merged = mergeAnchoredSemantic(prev, next);
  assert.ok(
    merged.constraintsAndPrefs.includes('Back up production data before every migration.'),
    'compatible instruction sharing "production data" must survive'
  );
  assert.ok(
    merged.constraintsAndPrefs.includes('Do not use production data for tests.'),
    'new instruction must be added'
  );
  assert.ok(
    !merged.constraintsAndPrefs.includes('Use 2-space indentation.'),
    'explicitly superseded instruction must be retired'
  );
  assert.equal(merged.retiredFacts?.length, 1);
  assert.equal(merged.retiredFacts[0].fact, 'Use 2-space indentation.');
});

test('2. Unconfirmed ACP settings remain null while requested settings and fallbacks are stored separately', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b4-acp-unconf-'));
  const mockBin = path.join(dir, 'mock-acp-unconf.mjs');
  await writeFile(mockBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') {
    // Deliberately omit models, modes, and configOptions so nothing is confirmed
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-unconf-1' } });
  }
  if (msg.method.startsWith('session/set_')) {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'rejected' } });
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-unconf-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
      },
    });
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(mockBin, 0o755);
  const provider = new AcpHarnessProvider({
    id: 'mock-unconf',
    harnessId: 'mock-unconf',
    label: 'Mock Unconfirmed',
    binary: mockBin,
    acpArgs: [],
    model: 'requested-frontier-model',
    zdrClass: 'local',
  });
  t.after(async () => {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  });

  const res = await provider.turn(
    { task: { id: 't-u', objective: 'Hi', effort: 'high', workspaceKind: 'conversation' }, history: [] },
    {}
  );
  assert.equal(res.type, 'message');
  assert.equal(res.model, null, 'unconfirmed ACP model must remain null, not requested model');
  assert.equal(res.requestedModel, 'requested-frontier-model');
  assert.equal(res.effectiveSettings?.model, null);
  assert.equal(res.effectiveSettings?.mode, null);
  assert.equal(res.effectiveSettings?.effort, null);
  assert.equal(res.effectiveSettings?.requested?.model, 'requested-frontier-model');
  assert.equal(res.effectiveSettings?.requested?.mode, 'default');
  assert.equal(res.effectiveSettings?.requested?.effort, 'high');
  assert.equal(res.effectiveSettings?.fallbacks?.length, 3);
});

test('3. Both thrown and returned provider errors preserve originalError, attemptHistory, and usage metadata', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b4-err-meta-'));
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  const meta = {
    code: 'PROVIDER_CONFIGURATION',
    message: 'Primary ACP transport failed',
    retryable: false,
    httpStatus: 502,
    originalError: { code: 'acp_error', message: 'upstream_502' },
    attemptHistory: [
      { transport: 'acp-v1', code: 'acp_error', message: 'upstream_502' },
      { transport: 'subprocess', code: 'cli_error', message: 'fallback failed' },
    ],
    usage: { inputTokens: 120, outputTokens: 15 },
  };

  const pThrow = {
    id: 'p-throw', kind: 'http', available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() { throw Object.assign(new Error(meta.message), meta); },
  };
  const pReturn = {
    id: 'p-return', kind: 'http', available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() { return { type: 'error', ...meta }; },
  };

  runtime = new Runtime({
    dataDir: path.join(dir, 'state'),
    providers: new Map([['p-throw', pThrow], ['p-return', pReturn]]),
  });

  for (const pid of ['p-throw', 'p-return']) {
    const ws = path.join(dir, `ws-${pid}`);
    await mkdir(ws);
    const task = await runtime.createTask({
      objective: 'Test error metadata',
      workspace: ws,
      workspaceKind: 'conversation',
      providers: [pid],
      policy: { mode: 'ask', maxAttempts: 0 },
    });
    const done = await runtime.run(task.id);
    assert.equal(done.status, 'blocked');
    assert.deepEqual(done.blocker?.originalError, meta.originalError, `${pid} must preserve originalError`);
    assert.deepEqual(done.blocker?.attemptHistory, meta.attemptHistory, `${pid} must preserve attemptHistory`);
    assert.deepEqual(done.blocker?.usage, meta.usage, `${pid} must preserve usage`);
    assert.equal(done.blocker?.httpStatus, 502, `${pid} must preserve httpStatus`);
  }
});

test('4. Inner transient retry increments physicalAttempts for every actual provider dispatch while keeping logicalTurns=1', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b4-phys-'));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  let dispatches = 0;
  const provider = {
    id: 'p-flaky', kind: 'http', available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() {
      dispatches += 1;
      if (dispatches === 1) {
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      }
      return { type: 'message', finish: 'done', text: 'Recovered on inner retry.' };
    },
  };
  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['p-flaky', provider]]) });

  const task = await runtime.createTask({
    objective: 'Hello',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: ['p-flaky'],
    policy: { mode: 'adaptive', maxCalls: 5, maxAttempts: 3 },
    acceptance: { mode: 'owner' },
  });
  const done = await runtime.run(task.id);
  assert.equal(dispatches, 2, 'provider must have been dispatched twice');
  assert.equal(done.physicalAttempts, 2, 'physicalAttempts must count both dispatches');
  assert.equal(done.logicalTurns, 1, 'logicalTurns must remain 1');
});

test('5. NorthStar extractMetric scans past 500 matches instead of silently returning a stale earlier value', () => {
  const output = 'score=1\n'.repeat(500) + 'score=9\n';
  const score = extractMetric(output, { metricMode: 'regex', metricPattern: 'score=([0-9]+)' });
  assert.equal(score, 9, 'must return the final metric (9) rather than stopping at match 500 (1)');
});
