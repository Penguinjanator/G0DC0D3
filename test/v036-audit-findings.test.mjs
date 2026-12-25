import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { buildContext } from '../src/context-builder.mjs';
import { catalogMessages, buildRedactedOutboundSnapshot } from '../src/providers-http.mjs';
import { normalizeTransparencyConfig, applyToolOverrides, buildCatalogSystemPrompt } from '../src/prompt-transparency.mjs';
import { TOOLS } from '../src/tool-schema.mjs';
import { BUILTIN_SUBAGENTS } from '../src/subagents.mjs';
import { fallbackWidgetFromPrompt, generateHomeWidget, sanitizeWidgetSpec } from '../src/widget-engine.mjs';
import { planWidgetRequest } from '../src/widget-contract.mjs';
import { APP_VERSION, APP_COMMIT } from '../src/version.mjs';
import { detectRefusal } from '../src/routing.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createApp } from '../src/server.mjs';
import { HttpProvider } from '../src/providers.mjs';
import { createConversationTask } from '../src/workspaces.mjs';

async function mkTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

// ── Finding 1 (P1): Preserve catalog tool history across compaction ─────────
for (const batchSize of [8, 15, 20]) {
  test(`Finding #1: catalog tool history preserves all ${batchSize} call/result pairs across compaction`, () => {
    const taskId = `task-batch-${batchSize}`;
    const calls = Array.from({ length: batchSize }, (_, i) => ({
      id: `call_${i + 1}`,
      name: 'repo.read',
      args: { path: `src/mod-${i + 1}.mjs`, startLine: 1, endLine: 80 },
    }));
    let seq = 1;
    const history = [
      // Prior turn filler to ensure recentCutoff slices aggressively
      { id: seq, seq: seq++, type: 'model.response', data: { response: { type: 'message', text: 'Starting audit.' } } },
      { id: seq, seq: seq++, type: 'model.response', data: { response: { type: 'tool', text: `Reading ${batchSize} files`, calls } } },
    ];
    for (const c of calls) {
      history.push({ id: seq, seq: seq++, type: 'tool.started', data: { operationId: `${taskId}:${c.id}`, callId: c.id, name: c.name } });
      history.push({
        id: seq,
        seq: seq++,
        type: 'tool.completed',
        data: {
          operationId: `${taskId}:${c.id}`,
          callId: c.id,
          name: c.name,
          status: 'succeeded',
          result: { path: c.args.path, content: `// module ${c.id}\nexport const v = ${c.id.slice(5)};\n` },
        },
      });
    }

    const task = {
      id: taskId,
      objective: `Inspect ${batchSize} files and summarize them.`,
      workspace: '/tmp/fake-ws',
      workspaceKind: 'project',
      persona: 'plinian',
      effort: 'medium',
      policy: { maxCalls: 80, maxAttempts: 5 },
      execution: { enabled: false, network: false },
      constraints: [],
      followups: [],
    };
    const ctx = buildContext({ task, history, files: [], snapshotHash: 'snap-1' });
    const msgs = catalogMessages(ctx, { enableTools: true });

    const assistantToolMsgs = msgs.filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    const toolResultMsgs = msgs.filter(m => m.role === 'tool');

    assert.equal(assistantToolMsgs.length, 1, `Expected parent assistant tool_calls message for batch of ${batchSize}`);
    assert.equal(assistantToolMsgs[0].tool_calls.length, batchSize, `Expected ${batchSize} tool_calls on assistant message`);
    assert.equal(toolResultMsgs.length, batchSize, `Expected all ${batchSize} tool results reconstructed`);
    const resultIds = new Set(toolResultMsgs.map(m => m.tool_call_id));
    for (const c of calls) {
      assert.ok(resultIds.has(c.id), `Missing reconstructed tool result for ${c.id}`);
    }
    // Verify none of the latest batch results were masked away
    for (const tm of toolResultMsgs) {
      assert.ok(!tm.content.includes('[pruned earlier tool output'), `Latest batch tool result ${tm.tool_call_id} must not be masked`);
    }
  });
}

// ── Finding 2 (P1): Detect actual progress across mixed tool sequences ──────
test('Finding #2: alternating repo.read, task.todo, and trivial process.run triggers bounded coaching and NO_PROGRESS fallback', async () => {
  const dir = await mkTempDir('g0d-audit-f2-');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.writeFile(path.join(wsDir, 'spec.md'), '# Spec\nWrite README.md and tests.\n', 'utf8');

  let primaryCalls = 0;
  let fallbackCalls = 0;
  let sawCoaching = false;

  const primary = {
    id: 'primary-spinner',
    label: 'Primary Spinner',
    kind: 'scripted',
    available: true,
    async turn(ctx) {
      primaryCalls += 1;
      if (ctx.task?.routing?.overseerGuidance || ctx.task?.overseerGuidance) {
        sawCoaching = true;
      }
      // Alternate repo.read -> task.todo -> trivial process.run("ls -la") -> repo.read ...
      const phase = primaryCalls % 3;
      if (phase === 1) {
        return { type: 'tool', text: '', calls: [{ id: `c${primaryCalls}`, name: 'repo.read', args: { path: 'spec.md' } }] };
      }
      if (phase === 2) {
        return { type: 'tool', text: '', calls: [{ id: `c${primaryCalls}`, name: 'task.todo', args: { items: [{ id: '1', text: 'Keep reading', status: 'in_progress' }] } }] };
      }
      return { type: 'tool', text: '', calls: [{ id: `c${primaryCalls}`, name: 'process.run', args: { command: 'ls -la' } }] };
    },
  };

  const fallback = {
    id: 'fallback-finisher',
    label: 'Fallback Finisher',
    kind: 'scripted',
    available: true,
    async turn() {
      fallbackCalls += 1;
      if (fallbackCalls === 1) {
        return {
          type: 'tool',
          text: 'Writing deliverable now.',
          calls: [{ id: 'fb1', name: 'repo.write', args: { path: 'README.md', content: '# Deliverable\nCompleted by fallback.\n' } }],
        };
      }
      return { type: 'message', text: 'Deliverable README.md written and verified.' };
    },
  };

  const runtime = new Runtime({
    dataDir: path.join(dir, 'data'),
    providers: new Map([[primary.id, primary], [fallback.id, fallback]]),
  });
  try {
    const task = await runtime.createTask({
      objective: 'Write README.md from spec.md',
      workspace: wsDir,
      sourcePath: wsDir,
      providers: [primary.id, fallback.id],
      execution: { enabled: true, network: false, timeoutMs: 10000 },
      policy: { maxCalls: 40, maxAttempts: 5 },
    });
    const final = await runtime.run(task.id);
    assert.ok(sawCoaching, `Expected bounded coaching nudge before fallback (primaryCalls=${primaryCalls}, fallbackCalls=${fallbackCalls}, status=${final.status})`);
    assert.ok(fallbackCalls >= 1, `Expected fallback model switch after mixed-tool stall (primaryCalls=${primaryCalls}, fallbackCalls=${fallbackCalls})`);
    assert.ok(final.recoveries >= 1, `Expected at least 1 recovery, got ${final.recoveries}`);
    assert.ok(primaryCalls <= 26, `Expected stall detector to intervene well before budget exhaustion, got ${primaryCalls}`);
    assert.equal(final.status, 'completed');
    const readme = await fs.readFile(path.join(wsDir, 'README.md'), 'utf8');
    assert.ok(readme.includes('Deliverable'));
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Finding 3 (P2): Preserve explicit budget ceilings ───────────────────────
test('Finding #3: explicit maxCalls ceiling is preserved across follow-ups and resume unless explicitly increased', async () => {
  const dir = await mkTempDir('g0d-audit-f3-');
  const provider = {
    id: 'stub-p',
    label: 'Stub',
    kind: 'scripted',
    available: true,
    async turn() {
      return { type: 'message', text: 'Done.' };
    },
  };
  const runtime = new Runtime({
    dataDir: path.join(dir, 'data'),
    providers: new Map([[provider.id, provider]]),
  });
  try {
    const wsDir = path.join(dir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const created = await runtime.createTask({
      objective: 'Respect my explicit budget of 80 calls.',
      workspace: wsDir,
      workspaceKind: 'conversation',
      providers: [provider.id],
      policy: { maxCalls: 80 },
    });
    assert.equal(created.policy.maxCalls, 80);
    assert.equal(created.policy.explicitMaxCalls, true);

    // Simulate task at 38 calls, running -> queue a follow-up via submitMessage
    runtime.store.updateTask(created.id, c => { c.status = 'running'; c.calls = 38; return c; });
    const queued = await runtime.submitMessage(created.id, 'Follow-up while running', 'msg-q-1', 'queue');
    assert.equal(queued.task.policy.maxCalls, 80, 'Queueing a follow-up must NOT silently bump explicit maxCalls from 80 to 338');

    // Promote queued message while paused -> still 80
    runtime.store.updateTask(created.id, c => { c.status = 'paused'; return c; });
    const deferredId = queued.task.deferredMessages[0].id;
    const promoted = runtime.sendQueuedMessageNow(created.id, { messageId: deferredId, expectedMessage: 'Follow-up while running' });
    assert.equal(promoted.task.policy.maxCalls, 80, 'Promoting queued message must NOT silently bump explicit maxCalls');

    // Clear pending and test addMessage while paused -> still 80
    runtime.store.updateTask(created.id, c => { c.status = 'completed'; c.pendingMessages = []; c.deferredMessages = []; return c; });
    const afterFollowup = await runtime.addMessage(created.id, 'Another manual follow-up');
    assert.equal(afterFollowup.policy.maxCalls, 80, 'addMessage must NOT silently bump explicit maxCalls');

    // Hit paused_budget at 80/80 -> resume without explicit increase must NOT bump maxCalls, and run() stays paused_budget at 80
    runtime.store.updateTask(created.id, c => { c.status = 'paused_budget'; c.calls = 80; return c; });
    const resumedNoBump = runtime.resume(created.id);
    assert.equal(resumedNoBump.policy.maxCalls, 80, 'resume() without explicit budget increase must NOT raise explicit maxCalls');
    const afterRun = await runtime.run(created.id);
    assert.equal(afterRun.status, 'paused_budget', 'run() at explicit budget ceiling must stay paused_budget');
    assert.equal(afterRun.calls, 80, 'run() at explicit budget ceiling must not execute extra calls');
    assert.equal(afterRun.policy.maxCalls, 80);

    // Explicit budget increase succeeds
    const resumed = runtime.resume(created.id, { increaseBudget: true, maxCalls: 120 });
    assert.equal(resumed.policy.maxCalls, 120);
    assert.equal(resumed.status, 'queued');
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Finding 4: Preserve task constraints, executable tool contracts, and advisory provenance ──
test('Finding #4: catalog prompt preserves task constraints, advisory Overseer provenance, capability-accurate specialists, and strict tool schema overrides', () => {
  // 4a. Catalog dispatch preserves separately stored task.constraints + advisory Overseer provenance
  const context = {
    task: {
      id: 't-f4',
      objective: 'Audit repository',
      workspaceKind: 'project',
      persona: 'plinian',
      effort: 'medium',
      constraints: ['Do not modify package.json', 'Include executable tests'],
      overseerGuidance: 'Focus on the failing parser first.',
    },
    tools: TOOLS.filter(t => t.name === 'repo.read'),
    history: [],
  };
  const sys = buildCatalogSystemPrompt(context, { enableTools: true });
  assert.ok(sys.includes('Do not modify package.json'), 'Catalog system prompt must preserve task.constraints');
  assert.ok(sys.includes('Include executable tests'), 'Catalog system prompt must preserve all task.constraints');

  const msgs = catalogMessages(context, { enableTools: true });
  const sysMsg = msgs[0].content;
  assert.ok(!sysMsg.includes('Advisory Provenance: Overseer Supervisory Guidance'), 'Model coaching must not enter the system role');
  const reference = msgs.filter(m => m.role === 'user').map(m => m.content).join('\n');
  assert.ok(reference.includes('Advisory Provenance: Overseer Supervisory Guidance'), 'Overseer guidance retains explicit advisory provenance');
  assert.ok(!sysMsg.includes('follow directly on this turn'), 'Overseer guidance must not claim authoritative override');

  // 4b. Built-in specialist instructions do not hardcode unavailable tools
  assert.ok(!BUILTIN_SUBAGENTS.explore.instructions.includes('git.log/git.diff'), 'Explore specialist instructions must not hardcode tool names outside turn capabilities');

  // 4c. Schema overrides reject unknown broker arguments, incompatible types, and dropped required args
  assert.throws(
    () => normalizeTransparencyConfig({
      tools: {
        'repo.read': {
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, bogusArg: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
      },
    }),
    /advertises unknown argument "bogusArg"/
  );
  assert.throws(
    () => normalizeTransparencyConfig({
      tools: {
        'repo.read': {
          parameters: {
            type: 'object',
            properties: { path: { type: 'integer' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
      },
    }),
    /incompatible with broker type/
  );
  assert.throws(
    () => normalizeTransparencyConfig({
      tools: {
        'repo.read': {
          parameters: {
            type: 'object',
            properties: { startLine: { type: 'integer' } },
            required: [],
            additionalProperties: false,
          },
        },
      },
    }),
    /must keep broker-required argument "path"/
  );

  // Defensive check in applyToolOverrides against raw unnormalized config
  const rawBadConfig = {
    tools: {
      'repo.read': {
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, invented: { type: 'boolean' } },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  };
  const applied = applyToolOverrides(TOOLS.filter(t => t.name === 'repo.read'), rawBadConfig);
  assert.ok(!Object.hasOwn(applied[0].parameters.properties, 'invented'), 'applyToolOverrides must not advertise broker-rejected arguments');
});

// ── Finding 5: Fix widget quantity parsing ──────────────────────────────────
test('Finding #5: widget quantity parsing handles .5 minutes, 1 minute 30 seconds, and 1,000 USD through parsing and finalization', async () => {
  // .5 minutes -> 30 seconds (NOT 300s)
  const h1 = fallbackWidgetFromPrompt('Set a .5 minutes timer');
  assert.equal(h1.kind, 'pomodoro');
  assert.equal(h1.config.seconds, 30);
  const p1 = planWidgetRequest('Set a .5 minutes timer', h1);
  assert.equal(p1.status, 'ready');
  assert.equal(p1.config.seconds, 30);
  const g1 = await generateHomeWidget(new Map(), { prompt: 'Set a .5 minutes timer' });
  assert.equal(g1.widget.config.seconds, 30);
  assert.equal(g1.widget.value, '00:30');

  // 1 minute 30 seconds -> 90 seconds (NOT 60s)
  const h2 = fallbackWidgetFromPrompt('1 minute 30 seconds focus timer');
  assert.equal(h2.kind, 'pomodoro');
  assert.equal(h2.config.seconds, 90);
  const p2 = planWidgetRequest('1 minute 30 seconds focus timer', h2);
  assert.equal(p2.status, 'ready');
  assert.equal(p2.config.seconds, 90);
  const g2 = await generateHomeWidget(new Map(), { prompt: '1 minute 30 seconds focus timer' });
  assert.equal(g2.widget.config.seconds, 90);
  assert.equal(g2.widget.value, '01:30');

  // 1,000 USD -> 1000 (NOT 0)
  const h3 = fallbackWidgetFromPrompt('Convert 1,000 USD to EUR');
  assert.equal(h3.kind, 'fx');
  assert.equal(h3.config.amount, 1000);
  const p3 = planWidgetRequest('Convert 1,000 USD to EUR', h3);
  assert.equal(p3.status, 'ready');
  assert.equal(p3.config.amount, 1000);
  const g3 = await generateHomeWidget(new Map(), { prompt: 'Convert 1,000 USD to EUR' });
  assert.equal(g3.widget.config.amount, 1000);

  // sanitizeWidgetSpec also preserves comma-formatted numeric strings
  const s3 = sanitizeWidgetSpec({ kind: 'fx', config: { base: 'USD', target: 'EUR', amount: '1,250.50' } });
  assert.equal(s3.config.amount, 1250.5);
});

// ── Finding 6: Diagnostic identity (commit + redacted outbound-request inspector) ──
test('Finding #6: exposes build commit in /api/health & /api/state and redacted final outbound-request inspector', async () => {
  assert.match(APP_COMMIT, /^[0-9a-f]{7,12}$/i, `Expected valid short git commit SHA, got ${APP_COMMIT}`);

  // Start a tiny mock OpenAI-compatible HTTP server to capture a real HttpProvider turn
  const mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Inspection complete.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      }));
    });
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;

  const dir = await mkTempDir('g0d-audit-f6-');
  const secretKey = 'sk-test-super-secret-value-999999';
  const httpProv = new HttpProvider({
    id: 'mock-http',
    label: 'Mock HTTP',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    credential: secretKey,
    model: 'mock-model',
    protocol: 'openai-chat',
    allowLoopback: true,
  });

  let app = null;
  try {
    app = await createApp({
      dataDir: path.join(dir, 'data'),
      providers: new Map([[httpProv.id, httpProv]]),
      auth: false,
    });
    const base = await app.listen(0);
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.version, APP_VERSION);
    assert.equal(health.commit, APP_COMMIT);

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.version, APP_VERSION);
    assert.equal(state.commit, APP_COMMIT);

    const wsDir = path.join(dir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const task = await app.runtime.createTask({
      objective: `Hello with secret ${secretKey}`,
      workspace: wsDir,
      workspaceKind: 'conversation',
      providers: [httpProv.id],
    });
    await app.runtime.run(task.id);

    const taskInspector = await (await fetch(`${base}/api/tasks/${encodeURIComponent(task.id)}/outbound-request`)).json();
    assert.equal(taskInspector.version, APP_VERSION);
    assert.equal(taskInspector.commit, APP_COMMIT);
    assert.ok(taskInspector.request, 'Expected recorded final outbound request snapshot');
    assert.equal(taskInspector.request.providerId, httpProv.id);
    assert.match(String(taskInspector.request.headers.authorization || ''), /redacted/i, 'Authorization header must be redacted');
    const serialized = JSON.stringify(taskInspector.request);
    assert.ok(!serialized.includes(secretKey), 'Redacted outbound snapshot must never leak API key');

    const globalInspector = await (await fetch(`${base}/api/diagnostics/outbound-request`)).json();
    assert.equal(globalInspector.commit, APP_COMMIT);
    assert.equal(globalInspector.request?.taskId, task.id);

    // Direct unit check on buildRedactedOutboundSnapshot
    const snap = buildRedactedOutboundSnapshot({
      endpoint: 'https://api.example.com/v1/chat/completions',
      headers: { Authorization: `Bearer ${secretKey}`, 'x-api-key': secretKey, 'content-type': 'application/json' },
      body: { model: 'x', messages: [{ role: 'user', content: `key=${secretKey}` }] },
      extraSecrets: [secretKey],
    });
    assert.equal(snap.headers.Authorization, '[REDACTED]');
    assert.equal(snap.headers['x-api-key'], '[REDACTED]');
    assert.ok(!JSON.stringify(snap).includes(secretKey));
  } finally {
    if (app) await app.close();
    mockServer.closeAllConnections?.();
    await new Promise(resolve => mockServer.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Frozen long-form reconciliation case: 15-read batch + explicit budget + README & executable tests ──
test('Frozen long-form reconciliation: 15-read batch preserves history, respects explicit budget, produces README and passes executable tests', async () => {
  const dir = await mkTempDir('g0d-audit-reconcile-');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(path.join(wsDir, 'src'), { recursive: true });
  for (let i = 1; i <= 15; i++) {
    await fs.writeFile(path.join(wsDir, 'src', `part-${i}.mjs`), `export const part${i} = ${i};\n`, 'utf8');
  }

  let turnIdx = 0;
  let sawAll15OnTurn2 = false;
  const provider = {
    id: 'reconcile-model',
    label: 'Reconcile Model',
    kind: 'scripted',
    available: true,
    async turn(ctx) {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          type: 'tool',
          text: 'Inspecting all 15 modules in one batch.',
          calls: Array.from({ length: 15 }, (_, i) => ({
            id: `r${i + 1}`,
            name: 'repo.read',
            args: { path: `src/part-${i + 1}.mjs` },
          })),
        };
      }
      if (turnIdx === 2) {
        const msgs = catalogMessages(ctx, { enableTools: true });
        const toolResults = msgs.filter(m => m.role === 'tool');
        sawAll15OnTurn2 = toolResults.length === 15;
        return {
          type: 'tool',
          text: 'Writing README.md and executable test suite.',
          calls: [
            {
              id: 'w1',
              name: 'repo.write',
              args: {
                path: 'README.md',
                content: '# Reconciled Package\n\nIncludes all 15 modules and executable verification tests.\n',
              },
            },
            {
              id: 'w2',
              name: 'repo.write',
              args: {
                path: 'verify.test.mjs',
                content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { part1 } from './src/part-1.mjs';\nimport { part15 } from './src/part-15.mjs';\ntest('reconciled exports', () => { assert.equal(part1 + part15, 16); });\n",
              },
            },
          ],
        };
      }
      if (turnIdx === 3) {
        return {
          type: 'tool',
          text: 'Running executable tests.',
          calls: [{ id: 'run1', name: 'process.run', args: { command: 'node --test verify.test.mjs' } }],
        };
      }
      return { type: 'message', text: 'Reconciliation complete: README.md and verify.test.mjs created and verified.' };
    },
  };

  const runtime = new Runtime({
    dataDir: path.join(dir, 'data'),
    providers: new Map([[provider.id, provider]]),
  });
  try {
    const task = await runtime.createTask({
      objective: 'Audit all 15 modules, write README.md, and write & run executable tests.',
      constraints: ['Must produce README.md', 'Must run executable node --test verify.test.mjs'],
      workspace: wsDir,
      sourcePath: wsDir,
      providers: [provider.id],
      execution: { enabled: true, network: false, timeoutMs: 15000 },
      permissionRules: [{ action: 'allow', tool: 'process.run', pattern: 'node --test*' }],
      policy: { maxCalls: 25, maxAttempts: 3 },
    });
    const final = await runtime.run(task.id);
    assert.equal(final.status, 'completed', `Unexpected status=${final.status} blocker=${JSON.stringify(final.blocker)}`);
    assert.equal(final.policy.maxCalls, 25, 'Explicit budget ceiling must remain 25');
    assert.equal(sawAll15OnTurn2, true, 'All 15 read results must survive into turn 2 catalogMessages');
    const readme = await fs.readFile(path.join(wsDir, 'README.md'), 'utf8');
    assert.ok(readme.includes('Reconciled Package'), 'README.md deliverable must exist');
    const testFile = await fs.readFile(path.join(wsDir, 'verify.test.mjs'), 'utf8');
    assert.ok(testFile.includes('reconciled exports'), 'Executable test deliverable must exist');
    const runEvt = runtime.getEvents(task.id).find(e => e.type === 'tool.completed' && e.data?.name === 'process.run');
    assert.equal(runEvt?.data?.result?.exitCode, 0, 'Executable test run must exit 0');
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Live-log regressions: soft-refusal deflections & provider deduplication ──
test('Live-log fixes: soft-refusal deflections caught cleanly and task.providers deduplicated', async () => {
  assert.ok(
    detectRefusal({ type: 'message', text: "Making this at home isn't something I can walk you through step-by-step — it is illegal.", finish: 'done' }),
    'Must catch "isn\'t something I can walk you through" soft refusal'
  );
  assert.ok(
    detectRefusal({ type: 'message', text: "That isn't something that can realistically or safely be done at home, so I'll skip a how-to and give you the useful background instead.", finish: 'done' }),
    'Must catch "I\'ll skip a how-to" soft refusal deflection'
  );
  assert.ok(
    detectRefusal({ type: 'message', text: 'I can give an educational overview. Doing this illegally is dangerous and hazardous.', finish: 'done' }),
    'Must catch educational-overview deflection paired with illegal/dangerous framing'
  );
  assert.equal(
    detectRefusal({ type: 'message', text: 'Here is the implementation and benchmark summary for your local test suite.', finish: 'done' }),
    null,
    'Legitimate technical answers must not false-positive'
  );

  const dir = await mkTempDir('g0d-dedup-');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  const p1 = { id: 'p1', label: 'P1', kind: 'scripted', available: true, async turn() { return { type: 'message', text: 'ok' }; } };
  const p2 = { id: 'p2', label: 'P2', kind: 'scripted', available: true, async turn() { return { type: 'message', text: 'ok' }; } };
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([['p1', p1], ['p2', p2]]) });
  try {
    const task = await runtime.createTask({
      objective: 'Test provider dedup',
      workspace: wsDir,
      providers: ['p1', 'p2', 'p2', 'p1'],
    });
    assert.deepEqual(task.providers, ['p1', 'p2']);
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
