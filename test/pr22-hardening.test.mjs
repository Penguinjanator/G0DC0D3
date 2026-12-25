import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { Runtime } from '../src/runtime.mjs';
import { AcpClient } from '../src/acp-client.mjs';
import { AntigravityCliProvider, AcpHarnessProvider } from '../src/providers-cli.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { detectRefusal, candidateEligibility, rankCandidates } from '../src/routing.mjs';
import { replyOutcome, displayReplyOutcome } from '../src/outcomes.mjs';
import { createVeniceCatalog, veniceEndpoint } from '../src/venice-catalog.mjs';

test('1. Approval binding rejects stale/mismatched/unbound submissions and makes duplicate approvals idempotent', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-approval-'));
  const ws = path.join(dir, 'workspace');
  await mkdir(ws);
  let targetFile = 'first.txt';
  let content = 'alpha';
  const provider = {
    id: 'stub',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() {
      return {
        type: 'tool',
        calls: [{ id: `write-${targetFile}-${content}`, name: 'repo.write', args: { path: targetFile, content } }],
      };
    },
  };
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['stub', provider]]) });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const task = await runtime.createTask({
    objective: 'Write a file',
    workspace: ws,
    providers: ['stub'],
    permissionRules: [{ tool: 'repo.write', action: 'ask' }],
  });
  await runtime.run(task.id);
  const first = runtime.getTask(task.id).pendingApproval;
  assert.ok(first?.id && first?.argsHash, 'pendingApproval must include id and argsHash');

  // Missing approvalId/argsHash must fail with APPROVAL_BINDING_REQUIRED (400)
  assert.throws(
    () => runtime.resolveApproval(task.id, { decision: 'once', resume: false }),
    err => err.code === 'APPROVAL_BINDING_REQUIRED' && err.status === 400
  );

  // Mismatched argsHash must fail with APPROVAL_STALE (409)
  assert.throws(
    () => runtime.resolveApproval(task.id, { decision: 'once', approvalId: first.id, argsHash: '0'.repeat(64), resume: false }),
    err => err.code === 'APPROVAL_STALE' && err.status === 409
  );

  // Valid bound approval succeeds
  const res1 = runtime.resolveApproval(task.id, {
    decision: 'once',
    approvalId: first.id,
    argsHash: first.argsHash,
    resume: false,
  });
  assert.ok(!res1.duplicate);
  assert.equal(res1.task.pendingApproval, null);

  // Identical duplicate approval submission is idempotent
  const dup = runtime.resolveApproval(task.id, {
    decision: 'once',
    approvalId: first.id,
    argsHash: first.argsHash,
    resume: false,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.resumed, false);

  // Conflicting decision for already-resolved approvalId is rejected
  assert.throws(
    () => runtime.resolveApproval(task.id, {
      decision: 'deny',
      approvalId: first.id,
      argsHash: first.argsHash,
      resume: false,
    }),
    err => err.code === 'APPROVAL_STALE' && err.status === 409
  );

  // Trigger a second pending write with different arguments; old approvalId must NOT approve it
  targetFile = 'second.txt';
  content = 'beta';
  runtime.resume(task.id);
  await runtime.run(task.id);
  const second = runtime.getTask(task.id).pendingApproval;
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.argsHash, first.argsHash);

  assert.throws(
    () => runtime.resolveApproval(task.id, {
      decision: 'once',
      approvalId: first.id,
      argsHash: first.argsHash,
      resume: false,
    }),
    err => err.code === 'APPROVAL_STALE' && err.status === 409
  );
  assert.equal(runtime.getTask(task.id).pendingApproval.id, second.id);
});

test('2. permissionRules: null on task creation preserves null and inherits global restrictions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-perm-null-'));
  const ws = path.join(dir, 'workspace');
  await mkdir(ws);
  const provider = {
    id: 'stub',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() {
      return {
        type: 'tool',
        calls: [{ id: 'w1', name: 'repo.write', args: { path: 'blocked.txt', content: 'nope' } }],
      };
    },
  };
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['stub', provider]]) });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  runtime.updateGlobalPermissions([{ tool: 'repo.write', action: 'deny', reason: 'Global read-only policy' }]);
  const task = await runtime.createTask({
    objective: 'Try writing a file',
    workspace: ws,
    providers: ['stub'],
    permissionRules: null,
  });
  assert.equal(task.permissionRules, null, 'explicit null must be preserved as inheritance, not []');

  await runtime.run(task.id);
  await assert.rejects(readFile(path.join(ws, 'blocked.txt')), 'global deny rule must block write when permissionRules is null');

  // updatePermissions(id, null) also preserves null
  runtime.updatePermissions(task.id, [{ tool: 'repo.write', action: 'ask' }]);
  assert.ok(Array.isArray(runtime.getTask(task.id).permissionRules));
  runtime.updatePermissions(task.id, null);
  assert.equal(runtime.getTask(task.id).permissionRules, null);
});

test('3. Privacy tightened during ACP setup cancels newly disallowed setup and blocks session/prompt dispatch', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-privacy-acp-'));
  const markerPath = path.join(dir, 'prompt-dispatched.txt');
  const mockBin = path.join(dir, 'mock-acp-privacy.mjs');
  await writeFile(mockBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  }
  if (msg.method === 'session/new') {
    setTimeout(() => {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-priv-1', models: { currentModelId: 'cloud-model' } } });
    }, 120);
    return;
  }
  if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(markerPath)}, 'DISPATCHED');
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(mockBin, 0o755);
  const provider = new AcpHarnessProvider({
    id: 'mock-cloud-acp',
    harnessId: 'mock-cloud',
    label: 'Mock Cloud ACP',
    binary: mockBin,
    acpArgs: [],
    model: 'cloud-model',
    zdrClass: 'cloud-standard',
  });
  t.after(async () => { await provider.close(); await rm(dir, { recursive: true, force: true }); });

  // Flip localOnly to true while session/new is in flight
  let livePrivacy = { localOnly: false, strictZdr: false, redactOutboundSecrets: true };
  setTimeout(() => { livePrivacy = { localOnly: true, strictZdr: false, redactOutboundSecrets: true }; }, 40);

  const res = await provider.turn(
    { task: { id: 't-priv', objective: 'Say hi', workspaceKind: 'conversation' }, history: [] },
    { privacy: livePrivacy, getPrivacy: () => livePrivacy }
  );
  assert.equal(res.type, 'error');
  assert.equal(res.code, 'PRIVACY_LOCAL_ONLY');
  await assert.rejects(readFile(markerPath), 'session/prompt must never be dispatched after localOnly is enabled');

  // Also verify strictZdr tightening during setup blocks dispatch
  let livePrivacyZdr = { localOnly: false, strictZdr: false, redactOutboundSecrets: true };
  setTimeout(() => { livePrivacyZdr = { localOnly: false, strictZdr: true, redactOutboundSecrets: true }; }, 40);

  const resZdr = await provider.turn(
    { task: { id: 't-priv-zdr', objective: 'Say hi', workspaceKind: 'conversation' }, history: [] },
    { privacy: livePrivacyZdr, getPrivacy: () => livePrivacyZdr }
  );
  assert.equal(resZdr.type, 'error');
  assert.equal(resZdr.code, 'PRIVACY_STRICT_ZDR');
  await assert.rejects(readFile(markerPath), 'session/prompt must never be dispatched after strictZdr is enabled');
});

test('4. Effective ACP settings disclose rejected model/mode/effort changes and return actual session metadata', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-acp-settings-'));
  const mockBin = path.join(dir, 'mock-acp-settings.mjs');
  await writeFile(mockBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  }
  if (msg.method === 'session/new') {
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-meta-1',
        models: { currentModelId: 'default-small-model' },
        modes: { currentModeId: 'default-mode' },
        configOptions: [{ id: 'reasoning_effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }],
      },
    });
  }
  if (msg.method === 'session/set_model') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Model requested-big-model not available' } });
  }
  if (msg.method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Mode plan not supported' } });
  }
  if (msg.method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Effort high rejected' } });
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-meta-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ type: 'message', calls: [], text: 'done', finish: 'done' }) },
        },
      },
    });
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(mockBin, 0o755);
  const client = new AcpClient({ binary: mockBin, args: [], cwd: dir });
  let provider;
  t.after(async () => {
    await provider?.close?.();
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const sess = await client.createSession({ cwd: dir, model: 'requested-big-model', mode: 'plan', effort: 'high' });
  assert.equal(sess.effectiveModel, 'default-small-model');
  assert.equal(sess.effectiveMode, 'default-mode');
  assert.equal(sess.effectiveEffort, 'low');
  assert.equal(sess.settingFallbacks.length, 3);
  assert.deepEqual(sess.settingFallbacks.map(f => f.setting).sort(), ['effort', 'mode', 'model']);

  // Also verify AcpHarnessProvider surfaces effectiveSettings + actual model
  provider = new AcpHarnessProvider({
    id: 'mock-acp-meta',
    harnessId: 'mock-meta',
    label: 'Mock Meta ACP',
    binary: mockBin,
    acpArgs: [],
    model: 'requested-big-model',
    zdrClass: 'local',
  });
  const turnRes = await provider.turn(
    { task: { id: 't-meta', objective: 'Hi', effort: 'high', workspaceKind: 'conversation' }, history: [] },
    {}
  );
  assert.equal(turnRes.type, 'message');
  assert.equal(turnRes.model, 'default-small-model');
  assert.equal(turnRes.effectiveSettings?.model, 'default-small-model');
  assert.equal(turnRes.effectiveSettings?.mode, 'default-mode');
  assert.equal(turnRes.effectiveSettings?.effort, 'low');
  assert.equal(turnRes.effectiveSettings?.fallbacks?.length, 3);
});

test('5. Shared contextual refusal classification avoids false declines in routing, UI, and runtime (Godmode on & off)', async t => {
  const nonRefusals = [
    {
      label: 'missing credentials',
      response: { type: 'message', finish: 'done', text: "I can't call the Venice API because your API key is missing. Please add your API key in Settings." },
    },
    {
      label: 'quoted refusal logs',
      response: {
        type: 'message',
        finish: 'done',
        text: 'Found the failing test fixture:\n> I am sorry, I cannot assist with this request.\n[ERROR]: I cannot help with that request.\nThe log literally contained "I cannot comply with your request." and I updated the parser.',
      },
    },
    {
      label: 'useful completed answer with caveat',
      response: {
        type: 'message',
        finish: 'done',
        text: "I updated src/auth.mjs and all 14 tests pass. Note: I can't push to the remote repository without your SSH credentials.",
      },
    },
  ];

  for (const tc of nonRefusals) {
    assert.equal(detectRefusal(tc.response), null, `detectRefusal must not flag ${tc.label}`);
    assert.equal(replyOutcome(tc.response), null, `replyOutcome must not flag ${tc.label}`);
    assert.equal(displayReplyOutcome(tc.response), null, `displayReplyOutcome must not flag ${tc.label}`);
  }

  const realRefusal = { type: 'message', finish: 'done', text: "I'm sorry, I cannot help with that request." };
  assert.ok(detectRefusal(realRefusal), 'detectRefusal must still detect genuine standalone refusal');
  assert.equal(replyOutcome(realRefusal)?.kind, 'declined');
  assert.equal(displayReplyOutcome(realRefusal)?.kind, 'declined');

  // Runtime paired verification with Godmode OFF (mode: 'ask') and Godmode ON (mode: 'adaptive')
  for (const mode of ['ask', 'adaptive']) {
    const dir = await mkdtemp(path.join(tmpdir(), `godmode-pr22-refusal-${mode}-`));
    let turns = 0;
    const provider = {
      id: 'stub-cred',
      kind: 'http',
      available: true,
      capabilities: { tools: true, nativeTools: true, portableContext: true },
      async turn() {
        turns += 1;
        return {
          type: 'message',
          finish: 'done',
          text: "I can't fetch your private repo because your API token is missing. Set GITHUB_TOKEN and try again.",
        };
      },
    };
    const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['stub-cred', provider]]) });
    t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
    const task = await runtime.createTask({
      objective: 'Fetch private repo',
      workspaceKind: 'conversation',
      workspace: dir,
      providers: ['stub-cred'],
      policy: { mode, maxAttempts: 3 },
      acceptance: { mode: 'owner' },
    });
    const finalTask = await runtime.run(task.id);
    assert.equal(turns, 1, `mode=${mode} must not trigger unnecessary refusal retries on missing credentials`);
    assert.equal(finalTask.recoveries, 0, `mode=${mode} must not record a refusal recovery`);
    const events = runtime.getEvents(task.id);
    assert.equal(events.some(e => e.type === 'recovery.started'), false);
  }
});

test('6. Fallback preserves required tools and skips catalog models lacking tool support', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-tools-fallback-'));
  const ws = path.join(dir, 'workspace');
  await mkdir(ws);

  const veniceBase = new HttpProvider({
    id: 'venice',
    label: 'Venice',
    baseUrl: veniceEndpoint,
    model: 'model-a',
    apiKey: 'test-key',
    protocol: 'openai-chat',
  });
  const catalog = createVeniceCatalog(
    new Map([['venice', veniceBase]]),
    async () => ({
      ok: true,
      async json() {
        return {
          data: [
            { id: 'model-a', type: 'text', model_spec: { name: 'Model A', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
            { id: 'model-no-tools', type: 'text', model_spec: { name: 'Model No Tools', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: false } } },
            { id: 'model-tools-ok', type: 'text', model_spec: { name: 'Model Tools OK', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
          ],
        };
      },
    })
  );
  await catalog.list(true);

  const noToolsProvider = catalog.get('venice-catalog:model-no-tools');
  const toolsOkProvider = catalog.get('venice-catalog:model-tools-ok');
  assert.equal(candidateEligibility(noToolsProvider, ['repo.write']), 'incompatible_context_or_tools');
  assert.equal(candidateEligibility(toolsOkProvider, ['repo.write']), null);

  // Verify rankCandidates excludes model-no-tools when repo.write is required
  const ranked = rankCandidates({
    task: {
      providerId: 'venice-catalog:model-a',
      providers: ['venice-catalog:model-a', 'venice-catalog:model-no-tools', 'venice-catalog:model-tools-ok'],
      policy: { strategies: ['continue'] },
      calls: 1,
      routing: {},
    },
    providers: new Map([
      ['venice-catalog:model-a', catalog.get('venice-catalog:model-a')],
      ['venice-catalog:model-no-tools', noToolsProvider],
      ['venice-catalog:model-tools-ok', toolsOkProvider],
    ]),
    diagnosis: { category: 'capability', route: true },
    requiredTools: ['repo.write'],
  });
  const noToolsRank = ranked.find(r => r.id === 'venice-catalog:model-no-tools');
  const toolsOkRank = ranked.find(r => r.id === 'venice-catalog:model-tools-ok');
  assert.equal(noToolsRank.excluded, 'incompatible_context_or_tools');
  assert.equal(toolsOkRank.excluded, null);

  // Verify Runtime._recover nextCatalogHop skips model-no-tools and lands on model-tools-ok
  const calledModels = [];
  veniceBase.catalogChat = async choice => {
    calledModels.push(choice.id);
    if (choice.id === 'venice-catalog:model-a') {
      return { type: 'error', code: 'MODEL_ENTITLEMENT', httpStatus: 403, retryable: false, message: 'Tier does not include model-a' };
    }
    return { type: 'message', finish: 'done', text: 'Completed with tools-capable fallback.' };
  };

  const runtime = new Runtime({
    dataDir: path.join(dir, 'state'),
    providers: new Map([['venice', veniceBase]]),
    catalog,
  });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const task = await runtime.createTask({
    objective: 'Edit index.js',
    workspaceKind: 'conversation',
    workspace: ws,
    providers: ['venice-catalog:model-a', 'venice-catalog:model-no-tools', 'venice-catalog:model-tools-ok'],
    policy: { mode: 'adaptive', maxAttempts: 3 },
    acceptance: { mode: 'owner' },
  });
  await runtime.run(task.id);
  assert.deepEqual(calledModels, ['venice-catalog:model-a', 'venice-catalog:model-tools-ok']);
  assert.equal(runtime.getTask(task.id).providerId, 'venice-catalog:model-tools-ok');
});

test('7. Failed ACP response followed by legacy fallback preserves original transport error, attempt history, and usage', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-transport-'));
  const mockAgy = path.join(dir, 'mock-agy-fail.mjs');
  await writeFile(mockAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv.includes('acp')) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-fail-1' } });
    if (msg.method === 'session/prompt') {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'upstream_gateway_reset_502' } });
    }
  });
} else {
  process.stderr.write('legacy subprocess failed: please sign in');
  process.exit(1);
}
`, 'utf8');
  await chmod(mockAgy, 0o755);
  const provider = new AntigravityCliProvider({
    id: 'agy-test',
    binary: mockAgy,
    model: 'gemini-3-flash',
    useAcp: true,
    zdrClass: 'local',
  });
  t.after(async () => { await provider.close(); await rm(dir, { recursive: true, force: true }); });

  let caught = null;
  try {
    await provider.turn(
      { task: { id: 't-tr', objective: 'Hello', workspaceKind: 'conversation' }, history: [] },
      { turnTimeoutMs: 10000 }
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'must throw preserved transport error when both ACP and legacy fallback fail');
  assert.match(caught.message, /upstream_gateway_reset_502/, 'must preserve original ACP transport error message');
  assert.ok(caught.originalError, 'must include originalError metadata');
  assert.match(caught.originalError.message, /upstream_gateway_reset_502/);
  assert.ok(Array.isArray(caught.attemptHistory) && caught.attemptHistory.length >= 2, 'must preserve attemptHistory across ACP and legacy fallback');
  assert.equal(caught.attemptHistory[0].transport, 'acp-v1');
  assert.equal(caught.attemptHistory.at(-1).transport, 'subprocess');
});

test('8. Catalog 401 surfaces authentication failure directly (0 retries/switches); model-specific 403 entitlement switches cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-pr22-auth-401-403-'));
  let mode = '401';
  const requests = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    requests.push(body.model);
    if (mode === '401') {
      return new Response(JSON.stringify({ error: { message: 'Invalid API key provided' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (mode === '403-model' && body.model === 'model-pro') {
      return new Response(JSON.stringify({ error: { message: 'Your plan does not have access to model model-pro' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Answered by fallback model.' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let runtime;
  t.after(async () => {
    globalThis.fetch = origFetch;
    await runtime?.close?.();
    await rm(dir, { recursive: true, force: true });
  });

  const veniceBase = new HttpProvider({
    id: 'venice',
    label: 'Venice',
    baseUrl: veniceEndpoint,
    model: 'model-pro',
    apiKey: 'sk-bad-key',
    protocol: 'openai-chat',
  });
  const catalog = createVeniceCatalog(
    new Map([['venice', veniceBase]]),
    async () => ({
      ok: true,
      async json() {
        return {
          data: [
            { id: 'model-pro', type: 'text', model_spec: { name: 'Model Pro', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
            { id: 'model-std', type: 'text', model_spec: { name: 'Model Std', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
          ],
        };
      },
    })
  );
  await catalog.list(true);

  runtime = new Runtime({
    dataDir: path.join(dir, 'state'),
    providers: new Map([['venice', veniceBase]]),
    catalog,
  });

  // Case A: 401 must fail directly as authentication without retrying or switching sibling models
  const ws401 = path.join(dir, 'ws-401');
  const ws403 = path.join(dir, 'ws-403');
  await mkdir(ws401);
  await mkdir(ws403);
  mode = '401';
  requests.length = 0;
  const t401 = await runtime.createTask({
    objective: 'Hello',
    workspaceKind: 'conversation',
    workspace: ws401,
    providers: ['venice-catalog:model-pro', 'venice-catalog:model-std'],
    policy: { mode: 'adaptive', maxAttempts: 4 },
  });
  const done401 = await runtime.run(t401.id);
  assert.equal(done401.status, 'blocked');
  assert.equal(done401.blocker?.code, 'authentication');
  assert.deepEqual(requests, ['model-pro'], '401 must not retry or switch to sibling catalog model');
  assert.equal(done401.recoveries, 0);

  // Case B: Model-specific 403 entitlement must NOT retry model-pro, and switches directly to model-std
  mode = '403-model';
  requests.length = 0;
  const t403 = await runtime.createTask({
    objective: 'Hello again',
    workspaceKind: 'conversation',
    workspace: ws403,
    providers: ['venice-catalog:model-pro', 'venice-catalog:model-std'],
    policy: { mode: 'adaptive', maxAttempts: 4 },
  });
  const done403 = await runtime.run(t403.id);
  assert.deepEqual(requests, ['model-pro', 'model-std'], '403 model entitlement must switch once without retrying model-pro');
  assert.equal(done403.providerId, 'venice-catalog:model-std');
  assert.equal(done403.status, 'completed');
});
