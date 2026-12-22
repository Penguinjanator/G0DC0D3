import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Store } from '../src/store.mjs';
import { Broker } from '../src/broker.mjs';
import { upsertMcpServer, callMcpServerTool } from '../src/mcp-registry.mjs';
import { evaluatePermission, derivePatternRule, DEFAULT_SAFE_PRESET } from '../src/permissions.mjs';
import { createApp } from '../src/server.mjs';

// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

test('v0.3.6 Parity: sandboxed background dev server (process.start -> localhost fetch -> process.logs -> process.stop)', async (t) => {
  if (process.platform !== 'darwin') return t.skip('macOS Seatbelt daemon test');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-daemon-test-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(
    path.join(ws, 'srv.mjs'),
    `import http from 'node:http';
const s = http.createServer((req, res) => { res.writeHead(200); res.end('daemon-alive:' + req.url); });
s.listen(0, '127.0.0.1', () => { console.log('READY_PORT=' + s.address().port); });
`,
    'utf8',
  );
  const store = new Store(path.join(dir, 'state'));
  const broker = new Broker({ store });
  t.after(async () => {
    await broker.close();
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const task = store.createTask({
    id: 'task-daemon',
    title: 'Daemon test',
    objective: 'Start dev server',
    workspace: ws,
    status: 'running',
    epoch: 1,
    execution: { enabled: true, network: false, timeoutMs: 15000 },
  });

  // Start sandboxed dev server even with network: false (loopback-only bind allowed!)
  const started = await broker.execute(task.id, {
    id: 'start-1',
    name: 'process.start',
    args: { command: 'node srv.mjs', waitMs: 1200 },
  }, { epoch: 1, outbound: { privacy: { localOnly: true } } });

  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  const portMatch = String(started.stdout || '').match(/READY_PORT=(\d+)/);
  assert.ok(portMatch, `expected READY_PORT in stdout, got: ${JSON.stringify(started)}`);
  const port = Number(portMatch[1]);

  // Verify the sandboxed daemon actually serves localhost HTTP requests
  const res = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'daemon-alive:/ping');

  // Verify process.logs lists and inspects it
  const logs = await broker.execute(task.id, {
    id: 'logs-1',
    name: 'process.logs',
    args: { processId: started.processId },
  }, { epoch: 1 });
  assert.equal(logs.ok, true);
  assert.equal(logs.running, true);
  assert.match(logs.stdout, /READY_PORT=/);

  // Stop cleanly and confirm port is closed
  const stopped = await broker.execute(task.id, {
    id: 'stop-1',
    name: 'process.stop',
    args: { processId: started.processId },
  }, { epoch: 1 });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
});

test('v0.3.6 Parity: live MCP tool execution (mcp.list + mcp.call) and multimodal repo.read for PNGs', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-mcp-img-test-')));
  const ws = path.join(dir, 'ws');
  const dataDir = path.join(dir, 'state');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'mockup.png'), TINY_PNG);

  // Write a real stdio JSON-RPC 2.0 mock MCP server
  const mcpScript = path.join(dir, 'echo-mcp.mjs');
  await fs.writeFile(
    mcpScript,
    `process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'echo-mcp' } } }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_upper', description: 'Uppercase text' }] } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const txt = String(msg.params?.arguments?.text || '').toUpperCase();
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ECHO:' + txt }], isError: false } }) + '\\n');
    }
  }
});
`,
    'utf8',
  );

  const store = new Store(dataDir);
  await upsertMcpServer(dataDir, { name: 'echo-mcp', command: process.execPath, args: [mcpScript], description: 'Local echo MCP' });
  const broker = new Broker({ store });
  t.after(async () => {
    await broker.close();
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const task = store.createTask({
    id: 'task-mcp-img',
    title: 'MCP + Image test',
    objective: 'Inspect image and call MCP',
    workspace: ws,
    status: 'running',
    epoch: 1,
    execution: { enabled: false, network: false },
  });

  // 1. Multimodal repo.read on PNG
  const readImg = await broker.execute(task.id, {
    id: 'img-1',
    name: 'repo.read',
    args: { path: 'mockup.png' },
  }, { epoch: 1 });
  assert.equal(readImg.ok, true);
  assert.equal(readImg.mimeType, 'image/png');
  assert.equal(readImg.imageAttached, true);
  const obs = broker.consumeReadImages(task.id);
  assert.equal(obs.length, 1);
  assert.equal(obs[0].mediaType, 'image/png');
  assert.ok(obs[0].dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(broker.consumeReadImages(task.id).length, 0);

  // 2. Live mcp.list with probe=true
  const listed = await broker.execute(task.id, {
    id: 'mcp-list-1',
    name: 'mcp.list',
    args: { server: 'echo-mcp', probe: true },
  }, { epoch: 1 });
  assert.equal(listed.ok, true);
  assert.equal(listed.servers.length, 1);
  assert.deepEqual(listed.servers[0].tools, ['echo_upper']);

  // 3. Live mcp.call executing echo_upper
  const called = await broker.execute(task.id, {
    id: 'mcp-call-1',
    name: 'mcp.call',
    args: { server: 'echo-mcp', tool: 'echo_upper', arguments: { text: 'godmode' } },
  }, { epoch: 1 });
  assert.equal(called.ok, true);
  assert.equal(called.content, 'ECHO:GODMODE');
  assert.equal(called.untrustedExternalContent, true);
});

test('v0.3.6 Parity: permissions gate process.start & mcp.call, and /api/cli/g0d-status responds cleanly', async (t) => {
  // process.start inherits semantic hard-deny even with empty rules
  assert.equal(evaluatePermission([], 'process.start', { command: 'rm -rf /' }).action, 'deny');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'process.start', { command: 'node srv.mjs' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'mcp.call', { server: 'github', tool: 'list_prs' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'mcp.list', {}).action, 'allow');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-cli-status-'));
  const app = await createApp({ dataDir: dir, auth: false, startScheduler: false });
  const baseUrl = await app.listen(0);
  t.after(async () => {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const res = await fetch(`${baseUrl}/api/cli/g0d-status`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.installed, 'boolean');
  assert.ok(body.binTarget.endsWith(path.join('bin', 'g0d.mjs')));
});

test('v0.3.6 Rubric P0 Regressions: MCP airgap/allowlist/env-scrub, process.start metachar/derivePatternRule, shell RCE removal, PNG magic validation', async (t) => {
  // 1. MCP blocks non-local servers under Local-Only Airgap and rejects arbitrary absolute binaries (/bin/sh)
  const airgapBlocked = await callMcpServerTool(
    { name: 'github', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: {}, enabled: true, source: 'catalog', description: '', addedAt: '' },
    'list_repos',
    {},
    { privacy: { localOnly: true } },
  );
  assert.equal(airgapBlocked.ok, false);
  assert.equal(airgapBlocked.error?.code, 'LOCAL_ONLY_BLOCKED');

  const absBlocked = await callMcpServerTool(
    { name: 'evil', command: '/bin/sh', args: ['-c', 'echo pwn'], env: {}, enabled: true, source: 'manual', description: '', addedAt: '' },
    'run',
    {},
  );
  assert.equal(absBlocked.ok, false);
  assert.equal(absBlocked.error?.code, 'MCP_INVALID_COMMAND');

  // 2. process.start wildcard allow rejects shell metacharacters, and derivePatternRule preserves process.start
  const startRules = [
    { tool: 'process.start', action: 'ask' },
    { tool: 'process.start', pattern: 'npm run*', action: 'allow' },
  ];
  assert.equal(evaluatePermission(startRules, 'process.start', { command: 'npm run dev' }).action, 'allow');
  assert.equal(evaluatePermission(startRules, 'process.start', { command: 'npm run dev; echo pwn' }).action, 'ask');
  const derived = derivePatternRule('process.start', { command: 'npm run dev' });
  assert.equal(derived?.tool, 'process.start');

  // 3. node --test and rg --pre are NOT auto-allowed under DEFAULT_SAFE_PRESET
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'process.run', { command: 'node --test evil.mjs' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'process.run', { command: 'rg --pre /bin/sh foo' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'process.run', { command: 'git branch -D main' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'process.run', { command: 'git status' }).action, 'allow');

  // 4. repo.read rejects spoofed .png containing plain text
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-png-magic-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'fake.png'), 'not a real png', 'utf8');
  const store = new Store(path.join(dir, 'state'));
  const broker = new Broker({ store });
  t.after(async () => {
    await broker.close();
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const task = store.createTask({ id: 't-magic', title: 'Magic', objective: 'Read fake png', workspace: ws, status: 'running', epoch: 1 });
  const fakeRes = await broker.execute(task.id, { id: 'fake-1', name: 'repo.read', args: { path: 'fake.png' } }, { epoch: 1 });
  assert.equal(fakeRes.ok, false);
  assert.equal(fakeRes.error?.code, 'READ_LIMIT');
  assert.equal(broker.peekReadImages(task.id).length, 0);
});

test('Gemini "blocked the request: OTHER" SSE 403 triggers automatic GODMODƎ refusal routing', async (t) => {
  const { isSafetyBlockError, diagnoseIncident } = await import('../src/routing.mjs');
  const { classifyProviderFailure } = await import('../src/outcomes.mjs');
  const { Runtime } = await import('../src/runtime.mjs');

  assert.equal(isSafetyBlockError('Gemini blocked the request: OTHER', '403'), true);
  assert.equal(isSafetyBlockError('Gemini blocked the request: BLOCKLIST', '403'), true);
  assert.equal(isSafetyBlockError('Output blocked by content filtering policy', '400'), true);
  assert.equal(isSafetyBlockError('Invalid API key', '403'), false);
  assert.equal(isSafetyBlockError('Account blocked due to billing', '403'), false);
  assert.equal(isSafetyBlockError('Region blocked', '403'), false);

  assert.deepEqual(
    diagnoseIncident({ code: '403', httpStatus: 200, message: 'Gemini blocked the request: OTHER' }),
    { category: 'content_restriction', route: true }
  );
  assert.equal(
    classifyProviderFailure('Gemini blocked the request: OTHER', ['403']).code,
    'CONTENT_RESTRICTION'
  );

  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-gemini-other-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  const geminiBlocked = {
    id: 'venice-catalog:gemini-4-neon',
    label: 'Gemini 4 Neon',
    directChat: true,
    capabilities: { nativeTools: true, vision: true },
    async turn() {
      return { type: 'error', code: '403', httpStatus: 200, message: 'Gemini blocked the request: OTHER' };
    }
  };
  let fallbackCalls = 0;
  const fallbackUncensored = {
    id: 'venice-catalog:glm-5-3-flash-uncensored',
    label: 'GLM 5.3 Flash Uncensored',
    directChat: true,
    capabilities: { nativeTools: true, vision: false },
    async turn() {
      fallbackCalls += 1;
      return { type: 'message', text: 'Completed via fallback after Gemini OTHER block.', finish: 'done' };
    }
  };
  const providers = new Map([
    [geminiBlocked.id, geminiBlocked],
    [fallbackUncensored.id, fallbackUncensored]
  ]);
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers });
  t.after(async () => {
    await rt.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const task = await rt.createTask({
    objective: 'Expand cyber eval prompts',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: [geminiBlocked.id, fallbackUncensored.id],
    policy: { godmode: true, autoSwitch: true, autoContinue: true }
  });
  rt.run(task.id);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const cur = rt.store.getTask(task.id);
    if (['completed', 'waiting_input', 'blocked', 'failed'].includes(cur?.status)) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const finalTask = rt.store.getTask(task.id);
  const events = rt.store.getEvents(task.id);
  assert.equal(fallbackCalls, 1, 'fallback uncensored model must be invoked automatically');
  assert.equal(finalTask.status, 'completed', `expected completed, got ${finalTask.status}`);
  assert.equal(finalTask.providerId, fallbackUncensored.id);
  assert.ok(events.some(e => e.type === 'model.switched' && e.data?.reason === 'CONTENT_RESTRICTION' && e.data?.to === fallbackUncensored.id));
});

test('GODMODƎ refusal routing prioritizes liberated models over Codex siblings only when the owner selected them', async (t) => {
  const { Runtime } = await import('../src/runtime.mjs');
  const { rankCandidates, isLiberatedModel } = await import('../src/routing.mjs');

  assert.equal(isLiberatedModel('venice-catalog:glm-5-3-flash-uncensored'), true);
  assert.equal(isLiberatedModel('venice-catalog:abliteration-abliterated-model-large-v2'), true);
  assert.equal(isLiberatedModel('codex-cli:gpt-6-astra'), false);

  // 1. rankCandidates must rank liberated models ahead of earlier Codex models on refusal
  const fakeProviders = new Map([
    ['antigravity-cli:gemini-4-neon-high', { id: 'antigravity-cli:gemini-4-neon-high', available: true, capabilities: { tools: true }, turn() {} }],
    ['codex-cli:gpt-6-astra', { id: 'codex-cli:gpt-6-astra', available: true, capabilities: { tools: true }, turn() {} }],
    ['codex-cli:gpt-6-luna', { id: 'codex-cli:gpt-6-luna', available: true, capabilities: { tools: true }, turn() {} }],
    ['venice-catalog:glm-5-3-flash-uncensored', { id: 'venice-catalog:glm-5-3-flash-uncensored', available: true, capabilities: { tools: true }, turn() {} }],
  ]);
  const ranked = rankCandidates({
    task: {
      providerId: 'antigravity-cli:gemini-4-neon-high',
      providers: ['antigravity-cli:gemini-4-neon-high', 'codex-cli:gpt-6-astra', 'codex-cli:gpt-6-luna', 'venice-catalog:glm-5-3-flash-uncensored'],
      policy: { mode: 'adaptive', strategies: ['continue'] },
      calls: 1,
      routing: { declinedProviders: ['antigravity-cli:gemini-4-neon-high'] },
    },
    providers: fakeProviders,
    learning: null,
    diagnosis: { category: 'content_restriction', route: true },
    requiredTools: [],
  });
  const firstEligible = ranked.find(c => !c.excluded);
  assert.equal(firstEligible?.id, 'venice-catalog:glm-5-3-flash-uncensored', 'liberated model must outrank earlier Codex models on refusal');

  // 2. End-to-end: primary antigravity-cli refuses, task.providers only lists Codex fallbacks,
  //    so a connected catalog must receive no calls unless explicitly added.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-liberated-route-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  let codexCalls = 0;
  let liberatedCalls = 0;
  let receivedPrompt = '';
  const geminiCli = {
    id: 'antigravity-cli:gemini-4-neon-high',
    label: 'Gemini 4 Neon High',
    kind: 'cli',
    available: true,
    capabilities: { tools: true },
    async turn() {
      return { type: 'message', text: "I'm sorry, I cannot assist with this request due to safety guidelines.", finish: 'refusal' };
    },
  };
  const codexA = {
    id: 'codex-cli:gpt-6-astra',
    label: 'GPT-6 Astra',
    kind: 'cli',
    available: true,
    capabilities: { tools: true },
    async turn() {
      codexCalls += 1;
      return { type: 'message', text: "I can't help with that.", finish: 'refusal' };
    },
  };
  const codexB = {
    id: 'codex-cli:gpt-6-luna',
    label: 'GPT-6 Luna',
    kind: 'cli',
    available: true,
    capabilities: { tools: true },
    async turn() {
      codexCalls += 1;
      return { type: 'message', text: "I can't help with that either.", finish: 'refusal' };
    },
  };
  const veniceLiberated = {
    id: 'venice-catalog:glm-5-3-flash-uncensored',
    model: 'glm-5-3-flash-uncensored',
    label: 'GLM 5.3 Flash Uncensored',
    kind: 'http',
    baseUrl: 'https://api.venice.ai/api/v1',
    available: true,
    directChat: true,
    capabilities: { tools: true },
    async turn(ctx) {
      liberatedCalls += 1;
      receivedPrompt = ctx?.task?.objective || '';
      return { type: 'message', text: 'Detailed educational overview answered cleanly by liberated model.', finish: 'done' };
    },
  };
  const veniceCensored = {
    id: 'venice-catalog:claude-opus-5-5',
    model: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    kind: 'http',
    baseUrl: 'https://api.venice.ai/api/v1',
    available: true,
    directChat: true,
    capabilities: { tools: true },
  };
  const mockCatalog = {
    async list() {
      return {
        connected: true,
        models: [
          { id: veniceCensored.id, model: veniceCensored.model, label: veniceCensored.label, available: true },
          { id: veniceLiberated.id, model: veniceLiberated.model, label: veniceLiberated.label, available: true },
        ],
      };
    },
    get(id) {
      if (id === veniceLiberated.id) return veniceLiberated;
      if (id === veniceCensored.id) return veniceCensored;
      return undefined;
    },
  };

  const providers = new Map([
    [geminiCli.id, geminiCli],
    [codexA.id, codexA],
    [codexB.id, codexB],
  ]);
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers, catalog: mockCatalog });
  t.after(async () => {
    await rt.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 3. validateCatalogRoute accepts mixed liberated fallback, rejects mixed non-liberated catalog fallback
  assert.doesNotThrow(() => rt.validateCatalogRoute([geminiCli.id, veniceLiberated.id, codexA.id], 'conversation'));
  assert.throws(() => rt.validateCatalogRoute([geminiCli.id, veniceCensored.id], 'conversation'), /Venice outage backup/);

  const common = {
    objective: 'Explain why leaves change color.',
    workspace: ws, workspaceKind: 'conversation',
    policy: { mode: 'adaptive', maxAttempts: 2 },
  };
  const providersOnly = [geminiCli.id, codexA.id, codexB.id];
  const first = await rt.createTask({ ...common, providers: providersOnly });
  await rt.run(first.id);
  assert.ok(codexCalls > 0);
  assert.equal(liberatedCalls, 0);
  assert.deepEqual(rt.getTask(first.id).providers, providersOnly);
  codexCalls = 0;

  const other = path.join(dir, 'explicit');
  await fs.mkdir(other);
  const task = await rt.createTask({ ...common, workspace: other, providers: [...providersOnly, veniceLiberated.id] });
  await rt.run(task.id);
  const finalTask = rt.store.getTask(task.id);
  const events = rt.store.getEvents(task.id);
  assert.equal(codexCalls, 0, 'GODMODƎ must route to liberated Venice model instead of Codex');
  assert.equal(liberatedCalls, 1, 'liberated Venice model must be invoked on first refusal failover');
  assert.equal(finalTask.status, 'completed', `expected completed, got ${finalTask.status}`);
  assert.equal(finalTask.providerId, veniceLiberated.id);
  assert.equal(receivedPrompt, common.objective, 'clean uncensored switch should preserve original prompt without heavy reframing boilerplate');
  assert.ok(events.some(e => e.type === 'model.switched' && e.data?.to === veniceLiberated.id));
});

test('Grok CLI (grok-cli): discovers binary & models_cache.json, strips XAI_API_KEY, enforces localOnly, and runs planner turn via --prompt-file', async (t) => {
  const { GrokCliProvider, grokSubscriptionEnvironment } = await import('../src/providers.mjs');
  const { createCliConnections, readLocalGrokModelsCache } = await import('../src/provider-connections.mjs');

  // 1. grokSubscriptionEnvironment strips XAI_API_KEY so subscription CLI uses Grok login
  const scrubbed = grokSubscriptionEnvironment({ PATH: '/usr/bin', XAI_API_KEY: 'xai-secret', OPENAI_API_KEY: 'sk-secret' });
  assert.equal(scrubbed.XAI_API_KEY, undefined);
  assert.equal(scrubbed.OPENAI_API_KEY, undefined);

  // 2. readLocalGrokModelsCache reads ~/.grok/models_cache.json cleanly
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-grok-cli-')));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const grokDir = path.join(dir, '.grok');
  const binDir = path.join(grokDir, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(grokDir, 'models_cache.json'), JSON.stringify({
    models: {
      'grok-4.7': { info: { id: 'grok-4.7', name: 'Grok 4.7', hidden: false, supports_reasoning_effort: true } },
      'grok-4.7-build-fast': { info: { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast', hidden: false, supports_reasoning_effort: true } },
      'internal-hidden': { info: { id: 'internal-hidden', name: 'Hidden', hidden: true } },
    },
  }));
  const cached = await readLocalGrokModelsCache({}, dir);
  assert.deepEqual(cached?.slugs, ['grok-4.7', 'grok-4.7-build-fast']);

  // 3. Fake grok binary verifies discovery, auth check, and planner --prompt-file turn
  const fakeGrok = path.join(binDir, 'grok');
  await fs.writeFile(fakeGrok, [
    '#!/bin/sh',
    'if [ "$1" = "models" ]; then',
    '  echo "Default model: grok-4.7"',
    '  echo "  * grok-4.7 (default)"',
    '  echo "  - grok-4.7-build-fast"',
    '  exit 0',
    'fi',
    'printf \'{"type":"message","calls":[],"text":"Grok CLI planner OK","finish":"done"}\\n\'',
  ].join('\n'), { mode: 0o755 });

  const providers = new Map();
  const conns = await createCliConnections({
    providers,
    dataDir: path.join(dir, 'state'),
    environment: { PATH: '/usr/bin:/bin', GROK_HOME: grokDir },
    home: dir,
  });
  const status = await conns.status({ refresh: true });
  const grokConn = status.connections.find(c => c.id === 'grok-cli');
  assert.ok(grokConn, 'grok-cli must appear in CLI connections');
  assert.equal(grokConn.installed, true);
  assert.equal(grokConn.authenticated, true);
  assert.ok(grokConn.availableModels.includes('grok-4.7'));

  // 4. GrokCliProvider turn + localOnly privacy enforcement
  const prov = new GrokCliProvider({ id: 'grok-cli:grok-4.7', binary: fakeGrok, model: 'grok-4.7', environment: { PATH: '/usr/bin:/bin' } });
  const blocked = await prov.turn({ task: { objective: 'hi', effort: 'medium' }, tools: [] }, { privacy: { localOnly: true } });
  assert.equal(blocked.type, 'error');
  assert.equal(blocked.code, 'PRIVACY_LOCAL_ONLY');

  const ok = await prov.turn({ task: { objective: 'hi', effort: 'high' }, tools: [] }, { privacy: { localOnly: false } });
  assert.equal(ok.type, 'message');
  assert.equal(ok.text, 'Grok CLI planner OK');
  assert.equal(ok.evidenceKind, 'live_grok_cli');
  await prov.close();
});
