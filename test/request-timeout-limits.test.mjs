import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { createConversationTask } from '../src/workspaces.mjs';
import { normalizePolicy, effectiveTurnTimeoutMs } from '../src/context-builder.mjs';
for (const tier of ['local', 'standard']) for (const effort of ['fast', 'medium', 'high', 'max']) {
  test(`explicit request timeout is not enlarged for ${tier} ${effort}`, () => {
    const policy = normalizePolicy({ requestTimeoutMs: 30000 });
    assert.equal(effectiveTurnTimeoutMs({ effort, policy }, { tier }), 30000);
    assert.equal(policy.explicitRequestTimeout, true);
    assert.equal(normalizePolicy({ mode: 'ask' }, policy).explicitRequestTimeout, true);
  });
}
test('automatic default patience remains available without an owner timeout', () => {
  const policy = normalizePolicy();
  assert.equal(policy.explicitRequestTimeout, false);
  assert.equal(effectiveTurnTimeoutMs({ effort: 'medium', policy }, { tier: 'local' }), 900000);
  const adaptive = normalizePolicy({ requestTimeoutMs: 300000, explicitRequestTimeout: false });
  assert.equal(effectiveTurnTimeoutMs({ effort: 'high', policy: adaptive }, { tier: 'standard' }), 360000);
});
test('legacy saved timeouts without an intent marker remain upper bounds', () => {
  const legacy = { requestTimeoutMs: 30000 };
  assert.equal(effectiveTurnTimeoutMs({ effort: 'max', policy: legacy }, { tier: 'local' }), 30000);
  const updated = normalizePolicy({ mode: 'ask' }, legacy);
  assert.equal(updated.explicitRequestTimeout, true);
});
test('the UI distinguishes untouched defaults from an edited request limit', async () => {
  let saved = {};
  const source = await readFile(new URL('../public/recovery.js', import.meta.url), 'utf8');
  const ui = vm.runInNewContext(source + '\nRecoveryUI', { localStorage: { getItem: () => JSON.stringify(saved) } });
  assert.equal(ui.policy(null).explicitRequestTimeout, false);
  const initial = normalizePolicy(ui.policy(null));
  for (const key of ['maxCalls', 'explicitMaxCalls', 'requestTimeoutMs', 'maxContinuations']) {
    assert.equal(initial[key], normalizePolicy()[key], key);
  }
  saved = { policy: ui.updatedPolicy({ maxCalls: 18 }) };
  assert.equal(normalizePolicy(ui.policy(null)).explicitMaxCalls, true);
  saved = { policy: { maxCalls: 600 } };
  assert.equal(ui.policy(null).explicitMaxCalls, true, 'legacy saved ceilings stay fixed');
  saved = { policy: ui.updatedPolicy({ requestTimeoutMs: 30000 }) };
  assert.equal(ui.policy(null).explicitRequestTimeout, true);
  assert.equal(effectiveTurnTimeoutMs({ effort: 'high', policy: normalizePolicy(ui.policy(null)) }, { tier: 'local' }), 30000);
  saved = { policy: { requestTimeoutMs: 45000 } };
  assert.equal(ui.policy(null).explicitRequestTimeout, true, 'legacy saved custom limits are not silently treated as automatic');
});

test('invalid timeout intent is rejected instead of silently enabling automatic extension', () => {
  assert.throws(() => normalizePolicy({ explicitRequestTimeout: 'false' }), /must be a boolean/);
});

test('ordinary local conversations inherit the automatic timeout and preserve owner overrides', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'g0d-local-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const local = { kind: 'local' };
  const runtime = { selectedProvider: () => local, createTask: input => ({ policy: normalizePolicy(input.policy) }) };
  const create = policy => createConversationTask(runtime, dir, { providerIds: ['local'], objective: 'Check limits', policy });
  assert.equal(effectiveTurnTimeoutMs(await create(), local), 900000);
  assert.equal(effectiveTurnTimeoutMs(await create({ requestTimeoutMs: 30000 }), local), 30000);
});

test('terminal chat uses runtime defaults and respects fixed flags and named workflows', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'g0d-cli-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  function policy(command, ...flags) {
    const data = path.join(dir, command + flags.length);
    const run = (cmd, ...args) => execFileSync(process.execPath,
      ['--import', './test/helpers/isolated-home.mjs', 'src/cli.mjs', cmd, '--data', data, ...args],
      { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    run(command, '--plan', '--providers', 'scripted-primary', '--prompt', 'Plan the next step', ...flags);
    return JSON.parse(run('list'))[0].policy;
  }
  assert.deepEqual(policy('chat'), normalizePolicy());
  const fixed = policy('tui', '--calls', '9', '--timeout', '31000', '--recoveries', '2');
  assert.equal(fixed.maxCalls, 9);
  assert.equal(fixed.maxAttempts, 2);
  assert.equal(fixed.requestTimeoutMs, 31000);
  assert.ok(fixed.explicitMaxCalls && fixed.explicitRequestTimeout);
  assert.equal(policy('chat', '--workflow', 'quick').maxCalls, 25);
});
