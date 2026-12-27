import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createApp } from '../src/server.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { veniceEndpoint } from '../src/venice-catalog.mjs';

test('Venice catalog high-ceiling models get 131072 on max effort and auto-recover from truncated streaming tool calls', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'g0d-output-limit-'));
  const base = new HttpProvider({
    id: 'venice',
    label: 'Venice',
    protocol: 'openai-chat',
    baseUrl: veniceEndpoint,
    model: 'obliteratus-kimi-k3-1-pro',
    credential: 'fixture-key',
    timeoutMs: 30000,
    maxOutputTokens: 32768,
    maxOutputTokensCeiling: 200000,
  });
  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers: new Map([['venice', base]]),
    fetchCatalog: async () => Response.json({
      data: [{
        id: 'obliteratus-kimi-k3-1-pro',
        type: 'text',
        model_spec: {
          name: 'Obliteratus Kimi K3.1 Pro',
          availableContextTokens: 1000000,
          maxCompletionTokens: 200000,
          capabilities: { supportsReasoning: true, supportsFunctionCalling: true },
          privacy: 'private',
        },
      }],
    }),
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const nativeFetch = globalThis.fetch;
  const root = await app.listen(0);
  const modelsRes = await (await nativeFetch(root + '/api/providers/venice-models')).json();
  const kimiId = modelsRes.models[0]?.id;
  assert.equal(kimiId, 'venice-catalog:obliteratus-kimi-k3-1-pro');

  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url !== veniceEndpoint + '/chat/completions') return nativeFetch(url, init);
    const body = JSON.parse(init.body);
    seen.push({ max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort, body });
    const enc = new TextEncoder();
    const sse = chunks => new Response(new ReadableStream({
      start(ctrl) {
        for (const chunk of chunks) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
        ctrl.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

    // Call 1 (131072): truncated streaming tool call -> should boost to 200000
    // Call 2 (200000): truncated streaming tool call at hard ceiling -> should step down reasoning_effort + inject coaching
    // Call 3 (200000, medium reasoning): succeeds cleanly!
    if (seen.length <= 2) {
      return sse([
        { choices: [{ delta: { reasoning_content: 'Deep reasoning before giant write...' }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_trunc', type: 'function', function: { name: 'repo_write', arguments: '{"path":"big.js","content":"' } }] }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
      ]);
    }
    return sse([
      { choices: [{ delta: { content: 'Recovered cleanly with smaller edits.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
  });

  const createRes = await nativeFetch(root + '/api/conversations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
    body: JSON.stringify({
      objective: 'Implement the full module.',
      providerIds: [kimiId],
      effort: 'max',
      policy: { mode: 'adaptive', maxCalls: 10, maxAttempts: 6 },
    }),
  });
  const { task } = await createRes.json();
  await app.runtime.run(task.id);
  const final = await (await nativeFetch(root + '/api/tasks/' + task.id)).json();

  assert.equal(final.task.status, 'completed', `Expected completed, got ${final.task.status}: ${JSON.stringify(final.task.blocker)}`);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].max_tokens, 131072, 'Max effort starts at 131072 on 200k-capable models');
  assert.equal(seen[0].reasoning_effort, 'high');
  assert.equal(seen[1].max_tokens, 200000, 'First truncated streaming tool call boosts to full 200000 model ceiling');
  assert.equal(seen[1].reasoning_effort, 'high');
  assert.equal(seen[2].max_tokens, 200000, 'Second retry stays at 200000 ceiling');
  assert.equal(seen[2].reasoning_effort, undefined, 'Steps down reasoning_effort from high to medium default when truncated at hard ceiling');
  const profileChanges = final.events.filter(e => e.type === 'routing.profile_changed');
  assert.equal(profileChanges.at(-1)?.data?.requestProfile?.reasoningCap, 'medium');
  assert.match(JSON.stringify(seen[2].body), /smaller incremental repo\.patch/, 'Injects chunked-edit coaching on truncated streaming tool call');
  const finalResp = final.events.findLast(e => e.type === 'model.response')?.data?.response;
  assert.equal(finalResp?.text, 'Recovered cleanly with smaller edits.');
});
