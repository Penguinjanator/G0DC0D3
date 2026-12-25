import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalProviderManager } from '../src/local-providers.mjs';
import { resolveContextByteLimit } from '../src/compaction.mjs';
import { HttpProvider, selectProgressiveTools } from '../src/providers-http.mjs';
import { formatCompactTurnContext } from '../src/prompts.mjs';
import { TOOLS } from '../src/tool-schema.mjs';
import { Runtime } from '../src/runtime.mjs';

test('local provider discovery & registration auto-detect n_ctx / max_model_len and wire contextWindow into compaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-local-ctx-'));
  const providers = new Map();
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v1/models')) {
      return new Response(JSON.stringify({
        object: 'list',
        data: [
          { id: 'vllm-qwen4', owned_by: 'vllm', max_model_len: 32768 },
          { id: 'lmstudio-llama', owned_by: 'lmstudio', loaded_context_length: 16384 },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/props')) {
      return new Response(JSON.stringify({
        model_alias: 'gguf-local',
        default_generation_settings: { n_ctx: 16384 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('Not Found', { status: 404 });
  };

  try {
    const mgr = await createLocalProviderManager({ dataDir: dir, providers, fetchImpl: mockFetch });
    const scan = await mgr.discover({ customBaseUrl: 'http://127.0.0.1:8000/v1', onlyCustom: true });
    assert.equal(scan.models.length, 2);
    assert.equal(scan.models[0].contextWindow, 32768);
    assert.equal(scan.models[1].contextWindow, 16384);

    // Registration without explicit contextWindow auto-probes /v1/models and populates contextWindow
    const reg = await mgr.register({ baseUrl: 'http://127.0.0.1:8000/v1', model: 'vllm-qwen4', stack: 'vllm' });
    assert.equal(reg.entry.contextWindow, 32768);
    const prov = providers.get(reg.id);
    assert.equal(prov.contextWindow, 32768);
    assert.equal(prov.modelMetadata.contextWindow, 32768);
    assert.equal(resolveContextByteLimit(prov), 48 * 1024, '32K local model must use 48 KiB compaction budget');

    // Registration with explicit 16K contextWindow uses 28 KiB compaction budget
    const reg16 = await mgr.register({ baseUrl: 'http://127.0.0.1:8000/v1', model: 'lmstudio-llama', contextWindow: 16384 });
    const prov16 = providers.get(reg16.id);
    assert.equal(resolveContextByteLimit(prov16), 28 * 1024, '16K local model must use 28 KiB compaction budget');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HttpProvider clamps max_tokens dynamically to remaining KV headroom on local models', async () => {
  const seenBodies = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seenBodies.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-1',
        model: 'local-16k',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 9000, completion_tokens: 100, total_tokens: 9100 },
      }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const prov = new HttpProvider({
      id: 'local:test-16k',
      label: 'Local 16K',
      protocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'local-16k',
      tier: 'local',
      allowPrivateHttp: true,
      contextWindow: 16384,
      maxOutputTokens: 24576,
      maxOutputTokensCeiling: 65536,
    });
    const bigObjective = 'A'.repeat(28000); // ~8,750 tokens
    const res = await prov.turn({ task: { workspaceKind: 'conversation', objective: bigObjective }, files: [], tools: [] }, {});
    assert.equal(res.type, 'message');
    assert.equal(seenBodies.length, 1);
    assert.ok(seenBodies[0].max_tokens < 16384, `Expected max_tokens clamped below 16384, got ${seenBodies[0].max_tokens}`);
    assert.ok(seenBodies[0].max_tokens >= 512, `Expected max_tokens >= 512, got ${seenBodies[0].max_tokens}`);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

for (const compaction of ['completed', 'failed']) test(`CONTEXT_OVERFLOW retries the same model and reports compaction ${compaction}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-ctx-heal-'));
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const seenMax = [];

  const localProv = {
    id: 'local:ctx-test',
    label: 'Local CTX Test',
    tier: 'local',
    kind: 'local',
    available: true,
    contextWindow: 16384,
    capabilities: { outputTokens: { initial: 16384, max: 65536 } },
    async turn(_ctx, opts) {
      const cap = opts?.requestProfile?.maxOutputTokens || 16384;
      seenMax.push(cap);
      if (seenMax.length === 1) {
        return { type: 'error', code: 'CONTEXT_OVERFLOW', message: 'exceed_context_size_error: prompt + max_tokens exceeds n_ctx', retryable: true };
      }
      return {
        type: 'message',
        text: 'Recovered cleanly after context overflow compaction.',
        finish: 'done',
        usage: { prompt_tokens: 8200, completion_tokens: 1800, total_tokens: 10000 },
      };
    },
  };

  const runtime = new Runtime({ dataDir: dir, providers: new Map([[localProv.id, localProv]]), startScheduler: false });
  try {
    const task = await runtime.createTask({
      workspace: ws,
      workspaceKind: 'conversation',
      objective: 'Test context overflow auto-heal',
      providerIds: [localProv.id],
      policy: { mode: 'ask' },
    });
    if (compaction === 'failed') runtime._compactHybrid = async () => { throw new Error('private-note-canary'); };
    const final = await runtime.run(task.id);
    const recovery = runtime.getRecentEvents(task.id).find(e => e.type === 'routing.profile_changed' && e.data.diagnosis === 'context_overflow');
    assert.equal(recovery?.data.compaction, compaction);
    if (compaction === 'completed') assert.ok(final.workingSummary);
    assert.doesNotMatch(JSON.stringify(recovery), /private-note-canary/);
    assert.equal(final.status, 'completed', `Expected completed, got ${final.status} (blocker=${JSON.stringify(final.blocker)})`);
    assert.deepEqual(seenMax, [16384, 8192], 'Expected CONTEXT_OVERFLOW auto-heal to halve/clamp maxOutputTokens to 8192 and retry on same model');
    assert.deepEqual(final.routing?.lastKvTelemetry, {
      usedTokens: 10000,
      promptTokens: 8200,
      completionTokens: 1800,
      contextWindow: 16384,
      utilizationPct: 61,
      isLocal: true,
    });
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local Qwen4 Fast effort sends chat_template_kwargs.enable_thinking=false and plain local chat trims tool schemas', async () => {
  const seenBodies = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      seenBodies.push(body);
      // Verify graceful HTTP 400 fallback strips chat_template_kwargs if server rejects it
      if (seenBodies.length === 1 && body.chat_template_kwargs) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown field chat_template_kwargs' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-fast',
        model: 'OBLITERATUS/Qwen4-35B-A3B-OBLITERATED',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'fast reply' } }],
      }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const prov = new HttpProvider({
      id: 'local:obliteratus-qwen4',
      label: 'OBLITERATUS Qwen4',
      protocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'OBLITERATUS/Qwen4-35B-A3B-OBLITERATED',
      tier: 'local',
      allowPrivateHttp: true,
      contextWindow: 32768,
      maxOutputTokens: 24576,
      maxOutputTokensCeiling: 65536,
    });
    const res = await prov.turn({
      task: { workspaceKind: 'conversation', effort: 'fast', objective: 'Hi' },
      files: [],
    }, {});
    assert.equal(res.type, 'message');
    assert.equal(seenBodies.length, 2, 'Expected retry after HTTP 400 on chat_template_kwargs');
    assert.deepEqual(seenBodies[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(seenBodies[1].chat_template_kwargs, undefined, 'Stage-1 HTTP 400 fallback must strip chat_template_kwargs');
    const toolNames = (seenBodies[0].tools || []).map(t => t.function?.name);
    assert.ok(toolNames.length <= 13, `Expected slim local chat toolset (<=13 tools), got ${toolNames.length}`);
    assert.ok(!toolNames.some(n => n.includes('autopilot') || n.includes('workflow') || n.includes('git_')), 'Heavy orchestration/git schemas should be omitted in plain local chat');
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('progressive tool disclosure trims project schemas by default and unlocks specialist groups by intent/history', () => {
  const plainCoding = selectProgressiveTools(TOOLS, {
    task: { workspaceKind: 'project', objective: 'Refactor auth token parser and fix unit tests' },
    files: [{ path: 'src/auth.mjs' }],
    history: [],
  }, { tier: 'frontier' });
  const plainNames = new Set(plainCoding.map(t => t.name));
  assert.ok(plainNames.has('repo.patch') && plainNames.has('process.run') && plainNames.has('git.diff'));
  assert.equal(plainNames.has('browser.open'), false, 'Browser tools should stay hidden on pure backend coding task');
  assert.equal(plainNames.has('autopilot.configure'), false, 'Autopilot tools should stay hidden unless requested');
  assert.equal(plainNames.has('task.history'), false, 'task.history should stay hidden before compaction');

  const webUiTask = selectProgressiveTools(TOOLS, {
    task: { workspaceKind: 'project', objective: 'Start the dev server on localhost:3000 and screenshot the login page', compactedBeforeSeq: 12 },
    files: [{ path: 'index.html' }],
    history: [],
  }, { tier: 'local' });
  const uiNames = new Set(webUiTask.map(t => t.name));
  assert.equal(uiNames.has('browser.open'), true, 'Browser tools must unlock when prompt mentions localhost/screenshot');
  assert.equal(uiNames.has('process.start'), true, 'Background server tools must unlock when prompt mentions dev server');
  assert.equal(uiNames.has('task.history'), true, 'task.history must unlock once compactedBeforeSeq > 0');

  const compact = formatCompactTurnContext({
    task: { workspaceKind: 'project', objective: 'Fix parser', execution: { enabled: true, network: false } },
    files: [{ path: 'src/auth.mjs', bytes: 512 }],
    tools: plainCoding,
  });
  assert.match(compact, /<environment>[\s\S]*web_and_browser_tools: enabled[\s\S]*<\/environment>/);
  assert.match(compact, /<workspace_files count="1">[\s\S]*src\/auth\.mjs/);
  assert.match(compact, /<objective>\nFix parser\n<\/objective>/);
});

test('everyday requests expose the right tools without relying on product names', () => {
  const probes = [
    ['Delegate one review to a second agent.', 'agent.spawn'],
    ['Use a subagent to review the patch.', 'agent.spawn'],
    ['Give me a clickable choice between these three options.', 'ui.ask'],
    ['Ask me to pick one of three alternatives.', 'ui.ask'],
    ['Open the checkout page and verify that the purchase button works.', 'browser.open'],
    ['Launch the site and verify it at phone width.', 'process.start'],
    ['Start a dev server and preview the website.', 'process.start'],
    ['Take a screenshot of the checkout page.', 'browser.screenshot'],
    ['Take a screenshot of this page.', 'browser.screenshot', true],
    ['Check the page in a browser and take a screenshot.', 'browser.screenshot', true],
    ['Save my preference in memory.', 'memory.save', true],
    ['Show me a clickable multiple choice question.', 'ui.ask', true],
    ['Search the web for the latest version.', 'web.search', true],
    ['Fix render.mjs and add a test.', 'browser.open', false, false],
    ['Fix pricing.mjs and add a test.', 'browser.open', false, false],
  ];
  for (const [objective, name, local, shown = true] of probes) {
    const tools = selectProgressiveTools(TOOLS, { task: { objective, workspaceKind: local ? 'conversation' : 'project' } },
      { tier: local ? 'local' : 'standard' });
    assert.equal(tools.some(t => t.name === name), shown, objective);
  }
});

test('discovery reveals only the requested group from the current allowed list', () => {
  const task = { workspaceKind: 'conversation', objective: 'Help me with this' };
  const discover = (group, ok = true) => ({ type: 'tool.completed', data: { name: 'tools.discover', result: { ok, group } } });
  const names = (history, registry = TOOLS) => selectProgressiveTools(registry, { task, history }, { tier: 'local' }).map(t => t.name);
  assert.ok(names([]).includes('tools.discover'));
  for (const [group, tool] of Object.entries({ agents: 'agent.spawn', memory: 'memory.save', workspace: 'repo.patch', browser: 'browser.open', server: 'process.start' })) {
    assert.ok(!names([discover(group, false)]).includes(tool));
    assert.ok(names([discover(group)]).includes(tool));
    assert.ok(!names([discover(group)], TOOLS.filter(t => t.name !== tool)).includes(tool));
  }
  assert.ok(!names([discover('browser')]).includes('agent.spawn'));
  assert.ok(names([{ type: 'tool.completed', data: { name: 'repo.patch' } }]).includes('repo.patch'));
  task.planMode = true;
  const restricted = names([discover('workspace'), discover('server'), discover('memory')]);
  assert.ok(!restricted.some(n => ['repo.patch', 'memory.save', 'process.start'].includes(n)));
  assert.deepEqual(names([discover('agents')], []), []);
});
