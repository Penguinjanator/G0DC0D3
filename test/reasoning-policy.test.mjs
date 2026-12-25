import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpProvider } from '../src/providers-http.mjs';
import { localEffortHints } from '../src/provider-reasoning.mjs';

async function fixture(t, config = {}) {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks)));
    if (config.reject?.(bodies.at(-1), bodies.length)) {
      res.writeHead(config.rejectStatus || 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Synthetic incompatible parameter.' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(config.protocol === 'anthropic'
      ? { content: [{ type: 'text', text: 'Synthetic answer.' }], stop_reason: 'end_turn' }
      : config.protocol === 'openai-responses'
        ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Synthetic answer.' }] }] }
        : { choices: [{ message: { role: 'assistant', content: 'Synthetic answer.' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const provider = new HttpProvider({ id: 'wire-fixture', tier: 'standard', model: 'gpt-6',
    maxOutputTokens: 16384, maxOutputTokensCeiling: 65536,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, ...config });
  return { provider, bodies };
}

const context = (effort, generation = {}) => ({ task: { workspaceKind: 'conversation', objective: 'Explain a synthetic system.', effort, generation }, files: [], tools: [], history: [], followups: [] });

test('recovery caps never raise Fast effort on Responses or catalog paths', async t => {
  const { provider, bodies } = await fixture(t, { protocol: 'openai-responses' });
  await provider.turn(context('fast'), { requestProfile: { maxOutputTokens: 16384, reasoningCap: 'medium' } });
  assert.equal(bodies[0].reasoning.effort, 'low');
  const chat = await fixture(t);
  const choice = chat.provider.catalogChoice({ id: 'catalog-fixture', model: 'gpt-6', limit: 65536, supportsReasoning: true });
  await choice.turn(context('fast'), { requestProfile: { maxOutputTokens: 16384, reasoningCap: 'medium' } });
  assert.equal(chat.bodies[0].reasoning_effort, 'low');
});

for (const cap of ['low', 'medium']) test(`local reasoning respects ${cap} recovery cap on initial and continued requests`, async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local' });
  const opts = { requestProfile: { maxOutputTokens: 16384, reasoningCap: cap } };
  await provider.turn(context('high'), opts);
  await provider.continueTurn(context('high'), 'Partial answer.', undefined, opts);
  for (const body of bodies) {
    assert.equal(body.reasoning_budget, cap === 'low' ? 0 : 2048);
    assert.equal(body.thinking_budget, cap === 'low' ? 128 : 2048);
    assert.notEqual(body.reasoning_effort, 'high');
  }
});

test('manual Anthropic thinking follows recovery cap and final output/context limits', async t => {
  const { provider, bodies } = await fixture(t, { protocol: 'anthropic', model: 'claude-sonnet-4-5' });
  await provider.turn(context('high', { max_tokens: 1500 }));
  await provider.turn(context('max'), { requestProfile: { maxOutputTokens: 16384, reasoningCap: 'low' } });
  assert.ok(!bodies[0].thinking || (bodies[0].thinking.budget_tokens >= 1024 && bodies[0].thinking.budget_tokens < bodies[0].max_tokens));
  assert.equal(bodies[1].thinking, undefined, 'low recovery disables optional manual thinking');
  const small = await fixture(t, { protocol: 'anthropic', model: 'claude-sonnet-4-5', contextWindow: 2048 });
  await small.provider.turn(context('max'));
  assert.ok(!small.bodies[0].thinking || small.bodies[0].thinking.budget_tokens < small.bodies[0].max_tokens);
});

for (const effort of ['fast', 'medium', 'high', 'max']) test(`Responses preserves ${effort} effort through continuation`, async t => {
  const { provider, bodies } = await fixture(t, { protocol: 'openai-responses' });
  await provider.turn(context(effort));
  await provider.continueTurn(context(effort), 'Partial answer.');
  const expected = { fast: 'low', medium: 'medium', high: 'high', max: 'xhigh' }[effort];
  assert.deepEqual(bodies.map(body => body.reasoning?.effort), [expected, expected]);
  assert.ok(bodies.every(body => body.reasoning?.summary === 'auto'));
});

test('catalog continuation retains effort and its recovery cap', async t => {
  const { provider, bodies } = await fixture(t);
  const choice = provider.catalogChoice({ id: 'catalog-fixture', model: 'gpt-6', limit: 65536, supportsReasoning: true });
  await choice.continueChat(context('max'), 'Partial answer.', undefined, { requestProfile: { maxOutputTokens: 16384, reasoningCap: 'low' } });
  assert.equal(bodies[0].reasoning_effort, 'low');
});

test('local reasoning budget leaves space for a visible answer after output clamping', async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local', contextWindow: 8192 });
  await provider.turn(context('high', { max_tokens: 2048 }));
  assert.ok(bodies[0].thinking_budget < bodies[0].max_tokens);
  assert.ok(bodies[0].reasoning_budget < bodies[0].max_tokens);
});

for (const effort of ['fast', 'medium', 'high', 'max']) test(`local ${effort} keeps the same budget policy on continuation`, async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local' });
  await provider.turn(context(effort));
  await provider.continueTurn(context(effort), 'Partial answer.');
  const expected = { fast: 128, medium: 2048, high: 8192, max: 24576 }[effort];
  assert.deepEqual(bodies.map(body => body.thinking_budget), [expected, expected]);
  assert.ok(bodies.every(body => body.thinking_budget < body.max_tokens));
});

test('non-reasoning models receive no invented thinking parameters', async t => {
  const { provider, bodies } = await fixture(t, { model: 'llama-3.1-8b', tier: 'local' });
  await provider.turn(context('max'));
  await provider.continueTurn(context('max'), 'Partial answer.');
  assert.ok(bodies.every(body => !body.thinking && !body.reasoning && body.thinking_budget === undefined && body.reasoning_effort === undefined));
});

test('direct Gemini uses its native thinking config on turns and continuations', async t => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Synthetic answer.' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  });
  const provider = new HttpProvider({ id: 'gemini-fixture', model: 'gemini-4-neon', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' });
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    await provider.turn(context(effort));
    await provider.continueTurn(context(effort), 'Partial answer.');
    const level = { fast: 'low', medium: 'medium', high: 'high', max: 'high' }[effort];
    assert.ok(bodies.slice(-2).every(body => body.extra_body?.google?.thinking_config?.thinking_level === level));
    assert.ok(bodies.slice(-2).every(body => body.extra_body.google.thinking_config.include_thoughts === true));
  }
});

for (const stack of ['ollama', 'mlx', 'mlx-vlm', 'llamacpp', 'vllm']) test(`${stack} uses its own reasoning dialect on every effort and continuation`, async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local', inferenceStack: stack });
  const preview = localEffortHints(provider);
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    await provider.turn(context(effort));
    await provider.continueTurn(context(effort), 'Partial.');
    for (const body of bodies.slice(-2)) {
      const budget = { fast: 128, medium: 2048, high: 8192, max: 24576 }[effort];
      const hint = body.chat_template_kwargs?.enable_thinking === false || body.reasoning_effort === 'none'
        ? 'off' : body.thinking_budget ?? body.thinking_token_budget ?? body.reasoning_budget_tokens
          ?? body.reasoning_effort ?? body.chat_template_kwargs?.reasoning_effort;
      assert.equal(preview[effort], hint);
      assert.equal(body.reasoning_budget, undefined, 'do not send an unsupported legacy field');
      if (stack === 'ollama') {
        assert.equal(body.reasoning_effort, { fast: 'none', medium: 'medium', high: 'high', max: 'high' }[effort]);
        assert.equal(body.chat_template_kwargs, undefined);
      } else if (stack === 'mlx') {
        assert.equal(body.chat_template_kwargs.enable_thinking, effort !== 'fast');
        assert.equal(body.chat_template_kwargs.reasoning_effort, effort === 'fast' ? 'low' : effort === 'max' ? 'high' : effort);
        assert.equal(body.reasoning_effort, undefined);
      } else if (stack === 'mlx-vlm') {
        assert.equal(body.enable_thinking, true, 'keep the budget counter active for pre-opened reasoning');
        assert.equal(body.thinking_budget, budget);
      } else {
        assert.equal(body[stack === 'vllm' ? 'thinking_token_budget' : 'reasoning_budget_tokens'], effort === 'fast' ? 0 : budget);
        assert.equal(body.chat_template_kwargs.enable_thinking, effort !== 'fast');
      }
      if (stack !== 'mlx-vlm') assert.equal(body.thinking_budget, undefined);
    }
  }
});

for (const model of ['claude-sonnet-4-6', 'claude-opus-4-7', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-mythos-preview']) test(`${model} uses adaptive thinking with bounded effort`, async t => {
  const { provider, bodies } = await fixture(t, { protocol: 'anthropic', model });
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    await provider.turn(context(effort, { temperature: 0.7, top_p: 0.9 }));
    await provider.continueTurn(context(effort), 'Partial.');
    for (const body of bodies.slice(-2)) {
      assert.equal(body.thinking.type, 'adaptive');
      assert.equal(body.thinking.budget_tokens, undefined);
      assert.equal(body.output_config.effort, effort === 'fast' ? 'low' : effort);
      assert.equal(body.temperature, undefined);
      assert.equal(body.top_p, undefined);
    }
  }
  await provider.turn(context('max'), { requestProfile: { reasoningCap: 'low' } });
  assert.equal(bodies.at(-1).output_config.effort, 'low');
});

for (const continued of [false, true]) test(`compatibility retry is bounded and audited (${continued ? 'continuation' : 'initial'})`, async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local', inferenceStack: 'vllm', reject: body => body.thinking_token_budget !== undefined });
  const outbound = [];
  const opts = { onOutbound: event => outbound.push(event), extraSecrets: ['synthetic-private-canary'] };
  const ctx = context('high');
  ctx.task.objective += ' synthetic-private-canary';
  const result = continued ? await provider.continueTurn(ctx, 'Partial.', undefined, opts) : await provider.turn(ctx, opts);
  assert.equal(result.type, 'message');
  assert.equal(bodies.length, 2);
  assert.equal(outbound.length, bodies.length, 'every attempt has an audit event');
  assert.match(outbound.at(-1).reason, /Compatibility retry/);
  assert.equal(outbound.at(-1).requestSnapshot.body.thinking_token_budget, undefined);
  assert.ok(!JSON.stringify(outbound).includes('synthetic-private-canary'));
});

for (const status of [401, 429]) test(`reasoning compatibility does not retry HTTP ${status}`, async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local', inferenceStack: 'vllm', reject: () => true, rejectStatus: status });
  await provider.turn(context('high'));
  await provider.continueTurn(context('high'), 'Partial.');
  assert.equal(bodies.length, 2);
});

test('local catalog turns preserve server dialect, final output clamp and retry audit', async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen4-8B', tier: 'local', inferenceStack: 'vllm', contextWindow: 8192, reject: body => body.thinking_token_budget !== undefined });
  const choice = provider.catalogChoice({ id: 'catalog-local', model: provider.model, limit: 65536, supportsReasoning: true });
  const outbound = [];
  const ctx = context('max'); ctx.task.id = 'synthetic-catalog-task';
  for (const continued of [false, true]) {
    const opts = { onOutbound: event => outbound.push(event), requestProfile: { reasoningCap: 'low' } };
    const result = continued ? await choice.continueChat(ctx, 'Partial.', undefined, opts) : await choice.turn(ctx, opts);
    assert.equal(result.type, 'message');
  }
  assert.equal(bodies.length, 4);
  assert.deepEqual(bodies.map(b => b.thinking_token_budget), [0, undefined, 0, undefined]);
  assert.ok(bodies.every(b => b.max_tokens < 8192));
  assert.equal(outbound.length, 4);
  assert.ok(outbound.every(e => e.taskId === ctx.task.id));
  assert.match(outbound.at(-1).reason, /Compatibility retry/);
  assert.equal(outbound.at(-1).requestSnapshot.body.thinking_token_budget, undefined);
});

test('explicit output ceilings survive catalog inference, effort escalation and recovery profiles', async t => {
  const { provider, bodies } = await fixture(t, { model: 'Qwen2.5-1.5B-Instruct', tier: 'local', inferenceStack: 'mlx', maxOutputTokens: 2048, maxOutputTokensCeiling: 4096 });
  assert.equal(provider.maxOutputTokensCeiling, 4096, 'catalog defaults cannot increase an owner-declared ceiling');
  assert.equal(provider.capabilities.outputTokens.max, 4096);
  assert.ok(provider.modelMetadata.maxOutput <= 4096);
  await assert.rejects(provider.turn(context('fast'), { requestProfile: { maxOutputTokens: 32768 } }), { code: 'provider_configuration' });
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    await provider.turn(context(effort), { requestProfile: { maxOutputTokens: 4096 } });
    await provider.continueTurn(context(effort), 'A partial synthetic answer.', undefined, { requestProfile: { maxOutputTokens: 4096 } });
  }
  const choice = provider.catalogChoice({ id: 'catalog-ceiling-fixture', model: provider.model, limit: 65536, supportsReasoning: true });
  await choice.turn(context('max'));
  await choice.continueChat(context('max'), 'A partial synthetic answer.');
  await choice.draft([{ role: 'user', content: 'Synthetic draft.' }], undefined, 32768);
  for (const body of bodies) assert.ok(body.max_tokens <= 4096, `request exceeded explicit ceiling: ${body.max_tokens}`);
});

test('catalog output defaults still apply when no ceiling is declared', async t => {
  const { provider } = await fixture(t, { model: 'Qwen2.5-1.5B-Instruct', tier: 'local', maxOutputTokens: 2048, maxOutputTokensCeiling: undefined });
  assert.ok(provider.maxOutputTokensCeiling >= provider.maxOutputTokens);
  assert.equal(provider.maxOutputTokensCeiling, 16384);
});
