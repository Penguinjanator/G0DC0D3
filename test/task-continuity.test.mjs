import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFollowups } from '../src/runtime-helpers.mjs';
import { synthesisTurn } from '../src/tool-loop.mjs';
import { decideTurnAction } from '../src/recovery-controller.mjs';
import { defaultPolicy } from '../src/context-builder.mjs';
import { Broker } from '../src/broker.mjs';
import { Store } from '../src/store.mjs';

test('withFollowups resets per-turn recoveries to 0 while accumulating totalRecoveries', () => {
  const exhausted = {
    id: 'chat-long',
    objective: 'Build Libertarium',
    providers: ['venice-catalog:obliteratus-kimi-k3-1-pro'],
    providerId: 'venice-catalog:obliteratus-kimi-k3-1-pro',
    providerIndex: 0,
    policy: { ...defaultPolicy, maxAttempts: 15 },
    recoveries: 15,
    totalRecoveries: 10,
    contractVersion: 40,
    blocker: { code: 'RECOVERY_LIMIT', message: 'Recovery attempt limit reached.' },
  };
  const next = withFollowups(exhausted, [{ id: 'f41', message: 'Continue', contractVersion: 41 }]);
  assert.equal(next.recoveries, 0);
  assert.equal(next.totalRecoveries, 25);
  assert.equal(next.blocker, null);
  assert.equal(next.contractVersion, 41);
});

test('repo.patch includes closest-line snippet hint on PATCH_NOT_FOUND', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'g0d-patch-hint-')));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const filePath = join(dir, 'attacker.py');
  await writeFile(filePath, [
    'PROVIDERS = {',
    '    "venice": {',
    '        "url": "https://api.venice.ai/api/v1/chat/completions",',
    '        "env": "VENICE_API_KEY",',
    '    },',
    '}',
    '',
  ].join('\n'));
  const taskId = 'task-patch-hint';
  store.createTask({
    id: taskId,
    objective: 'Patch attacker.py',
    status: 'running',
    epoch: 0,
    workspace: dir,
    providers: [],
    policy: defaultPolicy,
    execution: { enabled: true, network: false },
  });
  const broker = new Broker({ store });
  const res = await broker.execute(taskId, {
    id: 'p1',
    name: 'repo.patch',
    args: {
      path: 'attacker.py',
      oldText: '        "url": "https://api.venice.ai/v1/chat/completions",',
      newText: '        "url": os.getenv("VENICE_BASE_URL") + "/chat/completions",',
    },
  }, { epoch: 0 });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'PATCH_NOT_FOUND');
  assert.match(res.error.message, /Closest lines near L3:/);
  assert.match(res.error.message, /L3:.*"https:\/\/api\.venice\.ai\/api\/v1\/chat\/completions"/);
});

test('synthesisTurn clarifies that tools and shell permissions are NOT disabled', () => {
  const ctx = synthesisTurn({ task: { id: 't1' }, tools: [{ name: 'process.run' }] });
  assert.deepEqual(ctx.tools, []);
  assert.equal(ctx.toolChoice, 'none');
  assert.match(ctx.task.overseerGuidance, /NOT disabled/);
});

test('RECOVERABLE_BATCH_ERRORS includes browser/process lookup errors so multi-tool batches do not hard-abort', async () => {
  const { readFile } = await import('node:fs/promises');
  const turnsSrc = await readFile(new URL('../src/runtime-turns.mjs', import.meta.url), 'utf8');
  assert.match(turnsSrc, /RECOVERABLE_BATCH_ERRORS[\s\S]*PROCESS_NOT_FOUND[\s\S]*BROWSER_ELEMENT_NOT_FOUND[\s\S]*BROWSER_TIMEOUT/);
});
