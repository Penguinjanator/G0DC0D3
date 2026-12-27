import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { normalizeNorthStarInput, extractMetric, targetReached, isStrictlyBetter } from '../src/northstar.mjs';
import { clampProfileToProvider } from '../src/hypertuner.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { computeCompactionWatermark } from '../src/compaction.mjs';
import { appendRing, evictExitedDaemons, MAX_RETAINED_EXITED } from '../src/process-daemons.mjs';

test('1. NorthStar scoring aligns 256/257 regex limits, defaults exit_code to maximize, and gates nonzero exits explicitly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b3-ns-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Exact 256-char pattern accepted by both validation & extraction; 257-char rejected by both
  const p256 = 'x'.repeat(246) + '([0-9]+)';
  assert.equal(p256.length, 254);
  const exact256 = 'a'.repeat(248) + '([0-9]+)';
  assert.equal(exact256.length, 256);
  const over257 = 'a'.repeat(249) + '([0-9]+)';
  assert.equal(over257.length, 257);

  const cfg256 = normalizeNorthStarInput({ goal: 'g', evalCommand: 'echo 1', repoPath: dir, metricMode: 'regex', metricPattern: exact256 });
  assert.equal(cfg256.metricPattern.length, 256);
  assert.equal(extractMetric('a'.repeat(248) + '42', { metricMode: 'regex', metricPattern: exact256 }), 42);

  assert.throws(() => normalizeNorthStarInput({ goal: 'g', evalCommand: 'echo 1', repoPath: dir, metricMode: 'regex', metricPattern: over257 }));
  assert.equal(extractMetric('a'.repeat(249) + '42', { metricMode: 'regex', metricPattern: over257 }), null);

  // exit_code defaults to maximize so success (1) beats failure (0); explicit minimize is rejected
  const exitCfg = normalizeNorthStarInput({ goal: 'pass tests', evalCommand: 'npm test', repoPath: dir, metricMode: 'exit_code' });
  assert.equal(exitCfg.direction, 'maximize');
  assert.equal(isStrictlyBetter(extractMetric('', { metricMode: 'exit_code', exitCode: 0 }), extractMetric('', { metricMode: 'exit_code', exitCode: 1 }), exitCfg.direction), true);
  assert.throws(() => normalizeNorthStarInput({ goal: 'pass tests', evalCommand: 'npm test', repoPath: dir, metricMode: 'exit_code', direction: 'minimize' }));

  // Nonzero exits cannot satisfy numeric targets by default, but can when allowNonzeroExit: true
  assert.equal(exitCfg.allowNonzeroExit, false);
  assert.equal(extractMetric('loss=0.01', { metricMode: 'regex', metricPattern: 'loss=([0-9.]+)', exitCode: 1 }), null);
  assert.equal(extractMetric('loss=0.01', { metricMode: 'regex', metricPattern: 'loss=([0-9.]+)', exitCode: 1, allowNonzeroExit: true }), 0.01);
  assert.equal(targetReached(0.01, 0.05, 'minimize', { exitCode: 1, allowNonzeroExit: false }), false);
  assert.equal(targetReached(0.01, 0.05, 'minimize', { exitCode: 1, allowNonzeroExit: true }), true);
});

test('2. HyperTuner clamps again after rounding so valid fractional bounds never produce out-of-range values', () => {
  const provider = {
    id: 'strict-frac',
    protocol: 'openai-chat',
    model: 'custom-model',
    modelMetadata: {
      constraints: {
        temperature: { min: 0.0004, max: 0.9996 },
        top_p: { min: 0.0004, max: 0.9996 },
      },
    },
  };
  const hi = clampProfileToProvider({ id: 'hi', params: { temperature: 1.5, top_p: 1.5 } }, provider, {}, 'medium');
  assert.ok(hi.applied.temperature <= 0.9996, `temperature ${hi.applied.temperature} must not exceed 0.9996`);
  assert.ok(hi.applied.top_p <= 0.9996, `top_p ${hi.applied.top_p} must not exceed 0.9996`);

  const lo = clampProfileToProvider({ id: 'lo', params: { temperature: 0, top_p: 0 } }, provider, {}, 'medium');
  assert.ok(lo.applied.temperature >= 0.0004, `temperature ${lo.applied.temperature} must not fall below 0.0004`);
  assert.ok(lo.applied.top_p >= 0.0004, `top_p ${lo.applied.top_p} must not fall below 0.0004`);
});

test('3. Context accounting includes projectGuidance and detectedStack before computing final manifest.bytes', () => {
  const files = [
    { path: 'CLAUDE.md', content: '# Project Rules\n' + 'Always follow strict invariants.\n'.repeat(40), sha256: 'abc', bytes: 1300 },
    { path: 'package.json', content: '{"name":"demo","type":"module"}', sha256: 'def', bytes: 32 },
  ];
  const ctx = buildContext({
    task: { id: 't-ctx', objective: 'Check accounting', workspaceKind: 'project', calls: 1, recoveries: 0, policy: { maxCalls: 10 } },
    provider: { id: 'p', kind: 'http', capabilities: { tools: true, portableContext: true } },
    history: [],
    files,
    snapshotHash: 'snap1',
  });
  assert.ok(ctx.projectGuidance, 'projectGuidance must be present');
  const actualBytes = Buffer.byteLength(JSON.stringify(ctx), 'utf8');
  assert.equal(ctx.manifest.bytes, actualBytes, 'manifest.bytes must exactly match serialized context including projectGuidance');
});

test('4. Compaction retained-window boundary never splits a completed tool turn', () => {
  // Case A: Mid-turn user.message between model.response(tool) and tool.completed
  const events = [
    { id: 1, seq: 1, type: 'user.message', data: { message: 'Start' } },
    { id: 2, seq: 2, type: 'model.request', data: { call: 1 } },
    { id: 3, seq: 3, type: 'model.response', data: { response: { type: 'message', text: 'turn 1' } } },
    { id: 4, seq: 4, type: 'model.request', data: { call: 2 } },
    { id: 5, seq: 5, type: 'model.response', data: { response: { type: 'tool', calls: [{ id: 'c-split', name: 'repo.read', args: { path: 'a.js' } }] } } },
    { id: 6, seq: 6, type: 'user.message', data: { message: 'Interjected note' } },
    { id: 7, seq: 7, type: 'tool.completed', data: { callId: 'c-split', name: 'repo.read', status: 'succeeded', result: { ok: true } } },
    { id: 8, seq: 8, type: 'model.request', data: { call: 3 } },
    { id: 9, seq: 9, type: 'model.response', data: { response: { type: 'message', text: 'Done' } } },
  ];
  const wm = computeCompactionWatermark(events, 3);
  const retained = events.filter(e => e.seq > wm.compactedBeforeSeq);
  const folded = events.filter(e => e.seq <= wm.compactedBeforeSeq);
  // If tool.completed(c-split) is retained, its originating model.response(c-split) MUST also be retained
  if (retained.some(e => e.type === 'tool.completed' && e.data?.callId === 'c-split')) {
    assert.ok(retained.some(e => e.type === 'model.response' && e.data?.response?.calls?.some(c => c.id === 'c-split')),
      'compaction must not fold model.response(tool) while retaining its tool.completed');
  }
  assert.ok(folded.length > 0, 'earlier completed turn 1 should still fold cleanly');

  // Case B: Single turn with no later boundary must return compactedBeforeSeq=0 rather than splitting turn 0
  const singleTurn = [
    { id: 1, seq: 1, type: 'model.request', data: { call: 1 } },
    { id: 2, seq: 2, type: 'model.response', data: { response: { type: 'tool', calls: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] } } },
    { id: 3, seq: 3, type: 'tool.completed', data: { callId: 'c1', name: 'repo.read' } },
    { id: 4, seq: 4, type: 'tool.completed', data: { callId: 'c2', name: 'repo.read' } },
    { id: 5, seq: 5, type: 'tool.completed', data: { callId: 'c3', name: 'repo.read' } },
  ];
  const wmSingle = computeCompactionWatermark(singleTurn, 2);
  assert.equal(wmSingle.compactedBeforeSeq, 0, 'must not split a single tool turn when no earlier turn boundary exists');
});

test('5 & 6. Daemon logs preserve UTF-16 surrogate pairs on ring truncation and failed launches enforce exited retention cap', () => {
  // Surrogate pair boundary check: '🚀' is 2 UTF-16 code units (\uD83D\uDE80)
  const buf = 'abc' + '🚀' + 'def'; // length = 3 + 2 + 3 = 8
  // Slicing to maxChars=4 would land right on \uDE80 (low surrogate); appendRing must advance past it!
  const truncated = appendRing(buf, '', 4);
  assert.equal(truncated, 'def', 'must not leave an unpaired low surrogate at ring boundary');
  for (let i = 0; i < truncated.length; i++) {
    const code = truncated.charCodeAt(i);
    assert.ok(!(code >= 0xDC00 && code <= 0xDFFF), 'no lone low surrogate allowed');
  }

  // Failed daemon launches must evict down to MAX_RETAINED_EXITED just like normal exits
  const map = new Map();
  const total = MAX_RETAINED_EXITED + 4;
  for (let i = 0; i < total; i++) {
    map.set(`fail_${i}`, { processId: `fail_${i}`, running: false, startedAt: 1000 + i });
    evictExitedDaemons(map);
  }
  assert.equal(map.size, MAX_RETAINED_EXITED, `exited/failed daemon map must be capped at ${MAX_RETAINED_EXITED} records`);
  assert.equal(map.has('fail_0'), false);
  assert.equal(map.has(`fail_${total - 1}`), true);
});
