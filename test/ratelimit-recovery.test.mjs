import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpProvider } from '../src/providers-http.mjs';
import { providerIdentity } from '../src/routing.mjs';
import { Runtime } from '../src/runtime.mjs';

async function run(t, retryAfter, alternate) {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-ratelimit-'));
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { model } = JSON.parse(options.body);
    requests.push(model);
    if (retryAfter[model]) return Response.json({}, { status: 429, headers: { 'Retry-After': retryAfter[model] } });
    return Response.json({ choices: [{ message: { content: 'Hello there!' }, finish_reason: 'stop' }] });
  });
  const ids = ['first', 'second', 'third'];
  if (alternate) ids.push('alternate');
  const providers = new Map(ids.map(id => [id, new HttpProvider({
    id, model: id, baseUrl: 'https://fixture.invalid/v1', credential: 'fixture-key',
    ...(id === 'alternate' ? alternate : {}),
  })]));
  const runtime = new Runtime({ dataDir: join(dir, 'state'), providers });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const task = await runtime.createTask({
    workspace, workspaceKind: 'conversation', objective: 'Say hello.', providers: ids,
    policy: { mode: 'adaptive', learning: false, maxCalls: 5, maxAttempts: 3 },
  });
  const done = await runtime.run(task.id);
  const delayUntil = id => done.providerNotBefore?.[providerIdentity(id, providers.get(id))];
  return { requests, done, delayUntil };
}

test('two overlapping HTTP 429s defer a third model on the same account', async t => {
  const { requests, done, delayUntil } = await run(t, { first: '180', second: '90' });
  assert.deepEqual(requests, ['first', 'second']);
  assert.equal(done.status, 'waiting_input');
  assert.equal(done.blocker.code, 'RETRY_AFTER_LIMIT');
  assert.equal(done.blocker.retryAt, delayUntil('second'));
  assert.ok(delayUntil('first') > delayUntil('second'), 'preserve the longer first delay');
  assert.equal(delayUntil('third'), delayUntil('second'));
});

test('one HTTP 429 still allows a healthy sibling to answer', async t => {
  const { requests, done, delayUntil } = await run(t, { first: '90' });
  assert.deepEqual(requests, ['first', 'second']);
  assert.equal(done.status, 'completed');
  assert.ok(delayUntil('first') > Date.now());
  assert.equal(delayUntil('second'), undefined);
  assert.equal(delayUntil('third'), undefined);
});

for (const [field, value] of Object.entries({ credential: 'other-key', baseUrl: 'https://other.invalid/v1' })) {
  test(`shared HTTP 429s leave a route with a different ${field} available`, async t => {
    const alternate = { [field]: value };
    const { requests, done, delayUntil } = await run(t, { first: '180', second: '90' }, alternate);
    assert.deepEqual(requests, ['first', 'second', 'alternate']);
    assert.equal(done.status, 'completed');
    assert.equal(delayUntil('alternate'), undefined);
  });
}
