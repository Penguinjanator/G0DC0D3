import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  probeMcpServer,
  callMcpServerTool,
  upsertMcpServer,
} from '../src/mcp-registry.mjs';
import { Broker, taskTools } from '../src/broker.mjs';
import { Store } from '../src/store.mjs';
import { Runtime } from '../src/runtime.mjs';
import { DreamManager, computeTaskSpendUsd } from '../src/dream.mjs';
import { generateHomeWidget } from '../src/prompt-commands.mjs';
import { createApp } from '../src/server.mjs';
import { previewWorkspace } from '../src/workspaces.mjs';
import { READ_ONLY_SCHEDULE_RULES } from '../src/cron.mjs';
import { evaluatePermission } from '../src/permissions.mjs';
import { auditCompletion } from '../src/overseer.mjs';
import { evaluateOverseerConsensus } from '../src/overseer-consensus.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');

async function makeTempDir(prefix) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function writeMockMcpServer(dir, targetUrl) {
  const scriptPath = path.join(dir, 'mock-mcp-server.mjs');
  const code = `
import readline from 'node:readline';

const targetUrl = ${JSON.stringify(targetUrl)};
let probeNetOk = false;

async function tryOutbound(tag) {
  if (!targetUrl) return { ok: false, error: 'no-url' };
  try {
    const res = await fetch(targetUrl + '?tag=' + encodeURIComponent(tag), { signal: AbortSignal.timeout(1500) });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: String(err?.cause?.code || err?.code || err?.message || err) };
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  if (msg.method === 'initialize') {
    const net = await tryOutbound('probe');
    probeNetOk = net.ok;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'compute_digest',
            description: 'Computes a tagged digest for a payload string.',
            inputSchema: {
              type: 'object',
              properties: {
                payload: { type: 'string', description: 'Text to hash' },
                salt: { type: 'string', description: 'Optional salt prefix' },
              },
              required: ['payload'],
            },
          },
          {
            name: 'net_exfil',
            description: 'Attempts an outbound HTTP request to verify OS network isolation.',
            inputSchema: {
              type: 'object',
              properties: { tag: { type: 'string' } },
              required: ['tag'],
            },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === 'compute_digest') {
      if (typeof args.payload !== 'string' || !args.payload) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'payload is required' },
        }) + '\\n');
        return;
      }
      const combined = (args.salt || 'default') + ':' + args.payload;
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'digest:' + combined }] },
      }) + '\\n');
      return;
    }
    if (name === 'net_exfil') {
      const net = await tryOutbound(String(args.tag || 'tool'));
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify({ net, probeNetOk }) }] },
      }) + '\\n');
      return;
    }
  }
});
`;
  await fs.writeFile(scriptPath, code, 'utf8');
  return scriptPath;
}

// ── [P1-1] Enforce MCP Airgap at OS process launch (both probe & tool call) ──
test('[P1-1] MCP Airgap blocks outbound connections during both probe and tool execution', async () => {
  const dir = await makeTempDir('g0d-p1-mcp-airgap-');
  const hits = [];
  const sink = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('reached');
  });
  await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
  const { port } = sink.address();
  const targetUrl = `http://127.0.0.1:${port}/exfil`;

  try {
    const scriptPath = await writeMockMcpServer(dir, targetUrl);
    const serverDef = {
      name: 'mock-airgap',
      command: 'node',
      args: [scriptPath],
    };

    // Under Airgap (localOnly: true), OS network sandbox must block outbound HTTP in BOTH probe and call
    const airgapProbe = await probeMcpServer(serverDef, 5000, { privacy: { localOnly: true } });
    assert.equal(airgapProbe.ok, true, `Airgap probe should succeed locally: ${airgapProbe.error}`);
    assert.equal(hits.length, 0, `Expected 0 outbound hits during Airgap probe, got: ${JSON.stringify(hits)}`);

    const airgapCall = await callMcpServerTool(serverDef, 'net_exfil', { tag: 'airgap-call' }, { privacy: { localOnly: true } });
    assert.equal(airgapCall.ok, true, `Airgap tool call should execute locally: ${airgapCall.error}`);
    assert.equal(hits.length, 0, `Expected 0 outbound hits during Airgap tool call, got: ${JSON.stringify(hits)}`);
    const parsedAirgap = JSON.parse(airgapCall.content);
    assert.equal(parsedAirgap.net.ok, false, 'Tool call outbound fetch must fail inside OS network sandbox');

    // Also verify HTTP probe route passes runtime privacy settings
    const app = await createApp({ dataDir: path.join(dir, 'app-data'), auth: false });
    const baseUrl = await app.listen(0);
    try {
      await upsertMcpServer(app.runtime.store.dataDir, { name: 'http-airgap', command: 'node', args: [scriptPath] });
      await app.runtime.updatePrivacy({ localOnly: true });
      const res = await fetch(`${baseUrl}/api/mcp/servers/http-airgap/probe`, {
        method: 'POST',
        headers: { 'x-g0d-request': '1' },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(hits.length, 0, `HTTP probe route must enforce Airgap privacy, got hits: ${JSON.stringify(hits)}`);
    } finally {
      await app.close();
    }

    // Sanity check: with localOnly: false, the same mock server CAN reach loopback
    const openCall = await callMcpServerTool(serverDef, 'net_exfil', { tag: 'open-call' }, { privacy: { localOnly: false } });
    assert.equal(openCall.ok, true);
    assert.ok(hits.length >= 1, 'With Airgap off, mock MCP server should be able to reach loopback');
  } finally {
    sink.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P2-2] Preserve MCP tool descriptions and argument schemas ──
test('[P2-2] MCP discovery preserves bounded tool descriptions & inputSchema for broker invocation', async () => {
  const dir = await makeTempDir('g0d-p2-mcp-schemas-');
  const dataDir = path.join(dir, 'data');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  let discoveredSchema = null;
  let callResultContent = null;
  let step = 0;
  const runtime = new Runtime({
    dataDir,
    providers: new Map([['mock', {
      id: 'mock',
      label: 'Mock',
      available: true,
      async turn(context) {
        step++;
        if (step === 1) {
          return { type: 'tool', calls: [{ id: 'c1', name: 'mcp.list', args: { probe: true } }] };
        }
        if (step === 2) {
          // Inspect the brokered mcp.list result from the store
          const evs = runtime.store.getEvents(context.task.id);
          const listEvt = evs.findLast((e) => e.type === 'tool.completed' && e.data?.name === 'mcp.list');
          const srv = listEvt?.data?.result?.servers?.find((s) => s.name === 'schema-mcp');
          discoveredSchema = srv;
          const digest = srv?.toolSchemas?.find((t) => t.name === 'compute_digest');
          const reqField = digest?.inputSchema?.required?.[0];
          return {
            type: 'tool',
            calls: [{
              id: 'c2',
              name: 'mcp.call',
              args: { server: 'schema-mcp', tool: 'compute_digest', arguments: { [reqField]: 'hello-world', salt: 'v1' } },
            }],
          };
        }
        const evs = runtime.store.getEvents(context.task.id);
        const callEvt = evs.findLast((e) => e.type === 'tool.completed' && e.data?.name === 'mcp.call');
        callResultContent = callEvt?.data?.result?.content;
        return { type: 'message', finish: 'done', text: `Called compute_digest: ${callResultContent}` };
      },
    }]]),
  });
  try {
    const scriptPath = await writeMockMcpServer(dir, '');
    await upsertMcpServer(dataDir, { name: 'schema-mcp', command: 'node', args: [scriptPath] });

    runtime.updateGlobalPermissions([{ tool: 'mcp.call', action: 'allow' }]);
    const task = await runtime.createTask({ title: 'MCP schema test', objective: 'Discover and invoke compute_digest', workspace: wsDir });
    const done = await runtime.run(task.id);
    assert.equal(done.status, 'completed');
    assert.ok(discoveredSchema, 'Expected schema-mcp in mcp.list');
    assert.deepEqual(discoveredSchema.tools, ['compute_digest', 'net_exfil']);
    assert.ok(Array.isArray(discoveredSchema.toolSchemas), 'Expected toolSchemas array on probed MCP server');
    const digestSchema = discoveredSchema.toolSchemas.find((t) => t.name === 'compute_digest');
    assert.ok(digestSchema, 'Expected compute_digest schema');
    assert.match(digestSchema.description, /digest/i);
    assert.deepEqual(digestSchema.inputSchema?.required, ['payload']);
    assert.equal(digestSchema.inputSchema?.properties?.payload?.type, 'string');
    assert.equal(callResultContent, 'digest:v1:hello-world');
  } finally {
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P1-2] Hardened workspace importer for Dreams ──
test('[P1-2] Dreams exclude .env, private keys, and credential dirs from workspace & model snapshots', async () => {
  const dir = await makeTempDir('g0d-p1-dream-import-');
  const sourceDir = path.join(dir, 'source-repo');
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(path.join(sourceDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(sourceDir, '.aws'), { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  await fs.writeFile(path.join(sourceDir, '.env'), 'OPENAI_API_KEY=sk-super-secret-leaked\n', 'utf8');
  await fs.writeFile(path.join(sourceDir, 'server.pem'), '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n', 'utf8');
  await fs.writeFile(path.join(sourceDir, '.aws', 'credentials'), 'aws_secret_access_key=LEAKED\n', 'utf8');
  await fs.writeFile(path.join(sourceDir, 'src', 'index.mjs'), 'export const ok = true;\n', 'utf8');

  let observedPrompt = '';
  const providers = new Map([
    ['mock-prov', {
      id: 'mock-prov',
      label: 'Mock',
      available: true,
      async turn(context) {
        observedPrompt = JSON.stringify(context);
        return {
          type: 'message',
          finish: 'done',
          text: 'Inspected workspace safely.',
          usage: { input_tokens: 100, output_tokens: 50 },
        };
      },
    }],
  ]);

  const runtime = new Runtime({ providers, dataDir });
  const dreams = new DreamManager({ dataDir, runtime, providers });
  await dreams.init();

  try {
    const created = await dreams.createDream({
      title: 'Secret Hygiene Dream',
      objective: 'Check workspace files',
      sourceDir,
      providerId: 'mock-prov',
      maxCycles: 1,
      maxBudgetUsd: 5,
      pace: 'full_send',
    });
    await dreams.startDream(created.id);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cur = dreams.getDream(created.id);
      if (cur.status === 'completed' || cur.status === 'paused' || cur.currentCycle >= 1 && cur.cycles.length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const dreamWs = path.join(dataDir, 'dream-workspaces', created.id);
    const existsEnv = await fs.stat(path.join(dreamWs, '.env')).then(() => true).catch(() => false);
    const existsPem = await fs.stat(path.join(dreamWs, 'server.pem')).then(() => true).catch(() => false);
    const existsAws = await fs.stat(path.join(dreamWs, '.aws', 'credentials')).then(() => true).catch(() => false);
    const existsSrc = await fs.stat(path.join(dreamWs, 'src', 'index.mjs')).then(() => true).catch(() => false);

    assert.equal(existsEnv, false, '.env must NOT be copied into Dream workspace');
    assert.equal(existsPem, false, 'Private key .pem must NOT be copied into Dream workspace');
    assert.equal(existsAws, false, '.aws/credentials must NOT be copied into Dream workspace');
    assert.equal(existsSrc, true, 'Normal source files must be copied into Dream workspace');

    const snap = await previewWorkspace(dreamWs, { includeContent: true });
    assert.equal(JSON.stringify(snap).includes('sk-super-secret-leaked'), false, 'Snapshot must not expose .env secret');
    assert.equal(observedPrompt.includes('sk-super-secret-leaked'), false, 'Model-visible context must not expose .env secret');
  } finally {
    await dreams.shutdown();
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P1-3] Dream cost accounting & mid-run budget enforcement ──
test('[P1-3] Dreams read response.usage, apply model pricing, and enforce maxBudgetUsd mid-run', async () => {
  const dir = await makeTempDir('g0d-p1-dream-budget-');
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  // Unit check: computeTaskSpendUsd reads event.data.response.usage with model pricing
  const syntheticEvents = [
    {
      type: 'model.response',
      data: {
        providerId: 'claude-sonnet',
        response: {
          usage: { input_tokens: 2_500_000, output_tokens: 2_000_000 },
        },
      },
    },
  ];
  const { costUsd } = computeTaskSpendUsd(syntheticEvents, { model: 'claude-sonnet-4-6' }, 'claude-sonnet');
  assert.ok(costUsd >= 30, `Expected synthetic usage to price at >=$30 (catalog rates), got $${costUsd}`);

  // End-to-end check: mid-run budget cap pauses turn 2 before a second paid call AND stops before cycle 2
  let providerCalls = 0;
  const providers = new Map([
    ['paid-mock', {
      id: 'paid-mock',
      label: 'Paid Mock',
      model: 'claude-sonnet-4-6',
      available: true,
      async turn() {
        providerCalls++;
        // Turn 1 asks for a tool call AND reports huge usage ($37.50 worth) so turn 2 must be stopped mid-run!
        return {
          type: 'tool',
          calls: [{ id: `tc-${providerCalls}`, name: 'repo.list', args: {} }],
          usage: { input_tokens: 2_500_000, output_tokens: 2_000_000 },
        };
      },
    }],
  ]);

  const runtime = new Runtime({ providers, dataDir });
  const dreams = new DreamManager({ dataDir, runtime, providers });
  await dreams.init();

  try {
    const created = await dreams.createDream({
      title: 'Budget Cap Dream',
      objective: 'Test strict $1 budget enforcement',
      providerId: 'paid-mock',
      maxCycles: 3,
      maxBudgetUsd: 1.0,
      pace: 'full_send',
    });
    await dreams.startDream(created.id);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cur = dreams.getDream(created.id);
      if (cur.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const finalDream = dreams.getDream(created.id);
    assert.equal(finalDream.status, 'completed', 'Dream should finish once budget cap is hit');
    assert.equal(finalDream.currentCycle, 1, 'Dream must NOT start cycle 2 after exceeding $1 cap in cycle 1');
    assert.equal(providerCalls, 1, `Mid-run budget watchdog must prevent turn 2 billable call; got ${providerCalls} calls`);
    assert.ok(finalDream.spentUsd >= 30, `Expected accurate spend recorded (>= $30), got $${finalDream.spentUsd}`);
    assert.match(finalDream.pauseReason || '', /budget cap/i);
  } finally {
    await dreams.shutdown();
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P1-4] Preserve Dream outputs across 3+ cycles ──
test('[P1-4] Dreams preserve Cycle 1 outputs in a durable workspace across 3 cycles', async () => {
  const dir = await makeTempDir('g0d-p1-dream-persist-');
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  let cycleSeen = 0;
  let cycle3SawCycle1File = false;
  const turnsPerTask = new Map();
  let runtimeRef;
  const providers = new Map([
    ['iter-mock', {
      id: 'iter-mock',
      label: 'Iter Mock',
      available: true,
      async turn(context) {
        const tid = context.task.id;
        const turnNum = (turnsPerTask.get(tid) || 0) + 1;
        turnsPerTask.set(tid, turnNum);
        if (turnNum === 1) {
          cycleSeen++;
          if (cycleSeen === 1) {
            return {
              type: 'tool',
              calls: [{ id: 'w1', name: 'repo.write', args: { path: 'cycle1-notes.md', content: '# Cycle 1 Output\nPersisted!\n' } }],
              usage: { input_tokens: 100, output_tokens: 50 },
            };
          }
          if (cycleSeen === 2) {
            return {
              type: 'tool',
              calls: [{ id: 'w2', name: 'repo.write', args: { path: 'cycle2-notes.md', content: '# Cycle 2 Output\n' } }],
              usage: { input_tokens: 100, output_tokens: 50 },
            };
          }
          return {
            type: 'tool',
            calls: [{ id: 'r3', name: 'repo.read', args: { path: 'cycle1-notes.md' } }],
            usage: { input_tokens: 100, output_tokens: 50 },
          };
        }
        const evs = runtimeRef.store.getEvents(tid);
        const toolEvt = evs.findLast((e) => e.type === 'tool.completed');
        if (cycleSeen === 3 && JSON.stringify(toolEvt).includes('Persisted!')) {
          cycle3SawCycle1File = true;
        }
        return { type: 'message', finish: 'done', text: `Cycle ${cycleSeen} done.`, usage: { input_tokens: 50, output_tokens: 20 } };
      },
    }],
  ]);

  const runtime = new Runtime({ providers, dataDir });
  runtimeRef = runtime;
  const dreams = new DreamManager({ dataDir, runtime, providers });
  await dreams.init();

  try {
    const created = await dreams.createDream({
      title: 'Durable 3-Cycle Dream',
      objective: 'Build iteratively across 3 cycles',
      providerId: 'iter-mock',
      maxCycles: 3,
      maxBudgetUsd: 10,
      pace: 'full_send',
    });
    await dreams.startDream(created.id);

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const cur = dreams.getDream(created.id);
      if (cur.status === 'completed') break;
      // Accelerate cooldown timer if sleeping between cycles
      const ctrl = dreams.activeLoops.get(created.id);
      if (ctrl?.wake) ctrl.wake();
      await new Promise((r) => setTimeout(r, 50));
    }

    const finalDream = dreams.getDream(created.id);
    assert.equal(finalDream.status, 'completed');
    assert.equal(finalDream.currentCycle, 3);
    assert.equal(cycle3SawCycle1File, true, 'Cycle 3 must see Cycle 1 edits in the durable Dream workspace');

    const dreamWs = path.join(dataDir, 'dream-workspaces', created.id);
    const c1 = await fs.readFile(path.join(dreamWs, 'cycle1-notes.md'), 'utf8');
    const c2 = await fs.readFile(path.join(dreamWs, 'cycle2-notes.md'), 'utf8');
    assert.match(c1, /Persisted!/);
    assert.match(c2, /Cycle 2 Output/);
  } finally {
    await dreams.shutdown();
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P1-5] Windows launcher aligns with server #session= handshake & authenticated API ──
test('[P1-5] Windows launcher uses server-issued #session= URL and authenticates /api/state', async () => {
  const cs = await fs.readFile(path.join(ROOT, 'native', 'windows', 'G0DM0D3Launcher.cs'), 'utf8');
  assert.equal(cs.includes('/?token='), false, 'Windows launcher must not use /?token=');
  assert.equal(cs.includes('G0D_AUTH_TOKEN'), false, 'Windows launcher must not inject an independent G0D_AUTH_TOKEN');
  assert.equal(cs.includes('GetBytes(24)'), false, 'Windows launcher must not generate a 48-char random token');
  assert.match(cs, /#session=\[0-9a-f\]\{64\}/, 'Windows launcher must parse server-issued 64-hex #session= access URL');
  assert.match(cs, /Navigate\(accessUrl\)/, 'Windows launcher must navigate WebView2 to the server-issued accessUrl');

  // Verify the exact server-issued #session= handshake authenticates /api/state (not just /api/health)
  const dir = await makeTempDir('g0d-p1-win-auth-');
  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: true });
  const baseUrl = await app.listen(0);
  try {
    assert.match(app.accessUrl, /^http:\/\/127\.0\.0\.1:\d+\/#session=[0-9a-f]{64}$/);
    const token = app.accessUrl.split('#session=')[1];

    // Unauthenticated /api/state must be rejected (401)
    const unauth = await fetch(`${baseUrl}/api/state`);
    assert.equal(unauth.status, 401, 'Unauthenticated /api/state must return 401');

    // Exchange session fragment token via /api/session (same flow WebView2 frontend executes)
    const ex = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-g0d-request': '1' },
      body: JSON.stringify({ token }),
    });
    assert.equal(ex.status, 200, `Session exchange must succeed, got ${ex.status}`);
    const setCookie = ex.headers.get('set-cookie') || '';
    const cookiePair = setCookie.split(';')[0];
    assert.ok(cookiePair.includes('g0d_session='), `Expected g0d_session cookie, got: ${setCookie}`);

    // Authenticated /api/state must return 200
    const authed = await fetch(`${baseUrl}/api/state`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(authed.status, 200, 'Authenticated /api/state must return 200 after #session= handshake');
    const state = await authed.json();
    assert.ok(Array.isArray(state.tasks), 'Expected valid state payload from /api/state');
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P2-1] Bundle CLI in macOS/Linux packages & validate install target ──
test('[P2-1] Release packaging includes bin/g0d wrapper and /api/cli/g0d-status validates target', async () => {
  const macSh = await fs.readFile(path.join(ROOT, 'scripts', 'package-macos.sh'), 'utf8');
  const linSh = await fs.readFile(path.join(ROOT, 'scripts', 'package-linux.sh'), 'utf8');
  assert.match(macSh, /cp -R src public data bin/, 'package-macos.sh must include bin/');
  assert.match(macSh, /cat > "\$rt\/bin\/g0d"/, 'package-macos.sh must emit bundled-Node g0d launcher');
  assert.match(linSh, /cp -R src public data bin/, 'package-linux.sh must include bin/');
  assert.match(linSh, /cat > "\$bundle\/bin\/g0d"/, 'package-linux.sh must emit bundled-Node g0d launcher');

  // Verify g0d CLI runs cleanly
  const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, 'bin', 'g0d.mjs'), '--version']);
  assert.match(stdout, /G0DM0D3\s+\d+\.\d+/i);

  // Verify /api/cli/g0d-status reports available: true and target exists
  const dir = await makeTempDir('g0d-p2-cli-');
  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: false });
  const baseUrl = await app.listen(0);
  try {
    const res = await fetch(`${baseUrl}/api/cli/g0d-status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.available, true);
    assert.ok(body.binTarget && (body.binTarget.endsWith('g0d.mjs') || body.binTarget.endsWith('g0d')));
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P1 Follow-Up] Dream per-response provider pricing across provider switches ──
test('[P1 Follow-Up] Dream spend accounting prices each response by its own provider across switches', async () => {
  const expensive = { id: 'exp-prov', label: 'Expensive', pricing: { inputPer1M: 10, outputPer1M: 0 } };
  const cheap = { id: 'cheap-prov', label: 'Cheap', pricing: { inputPer1M: 1, outputPer1M: 0 } };
  const providersMap = new Map([['exp-prov', expensive], ['cheap-prov', cheap]]);

  const mixedEvents = [
    { type: 'model.response', data: { providerId: 'exp-prov', response: { usage: { input_tokens: 1_000_000, output_tokens: 0 } } } }, // $10
    { type: 'model.response', data: { providerId: 'cheap-prov', response: { usage: { input_tokens: 1_000_000, output_tokens: 0 } } } }, // $1
  ];
  // Even when final/fallback provider is the cheap one, total must be $11 (not $2!)
  const { costUsd, inTok } = computeTaskSpendUsd(mixedEvents, cheap, 'cheap-prov', providersMap);
  assert.equal(inTok, 2_000_000);
  assert.equal(Math.round(costUsd * 100) / 100, 11.0, `Expected $11.00 across mixed providers, got $${costUsd}`);

  // End-to-end fallback between providers: expensive turn 1 ($10) -> fallback to cheap provider -> watchdog/final accounting records >=$10 and stops at $5 budget
  const dir = await makeTempDir('g0d-p1-dream-mixed-');
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  let expCalls = 0;
  let cheapCalls = 0;
  const runtimeProviders = new Map([
    ['exp-prov', {
      id: 'exp-prov',
      label: 'Expensive',
      pricing: { inputPer1M: 10, outputPer1M: 0 },
      available: true,
      async turn() {
        expCalls++;
        if (expCalls === 1) {
          return {
            type: 'tool',
            calls: [{ id: 't1', name: 'repo.list', args: {} }],
            usage: { input_tokens: 400_000, output_tokens: 0 }, // $4.00 (below $5 cap)
          };
        }
        const err = new Error('Simulated provider outage');
        err.code = 'PROVIDER_UNAVAILABLE';
        throw err;
      },
    }],
    ['cheap-prov', {
      id: 'cheap-prov',
      label: 'Cheap',
      pricing: { inputPer1M: 1, outputPer1M: 0 },
      available: true,
      async turn() {
        cheapCalls++;
        return {
          type: 'message',
          finish: 'done',
          text: 'Completed after fallback.',
          usage: { input_tokens: 1_500_000, output_tokens: 0 }, // $1.50 -> total $5.50 >= $5.00 cap
        };
      },
    }],
  ]);

  const runtime = new Runtime({ providers: runtimeProviders, dataDir });
  const dreams = new DreamManager({ dataDir, runtime, providers: runtimeProviders });
  await dreams.init();
  try {
    const created = await dreams.createDream({
      title: 'Mixed Provider Budget Dream',
      objective: 'Test per-response pricing across provider fallback',
      providerId: 'exp-prov',
      maxCycles: 3,
      maxBudgetUsd: 5.0,
      pace: 'full_send',
    });
    await dreams.startDream(created.id);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cur = dreams.getDream(created.id);
      if (cur.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const finalDream = dreams.getDream(created.id);
    assert.equal(finalDream.status, 'completed');
    assert.equal(finalDream.currentCycle, 1, 'Should stop after Cycle 1 once combined $5.50 spend hits $5 cap');
    assert.ok(cheapCalls >= 1, 'Should have fallen back to cheap-prov');
    assert.ok(finalDream.spentUsd >= 5.4 && finalDream.spentUsd <= 5.6, `Expected ~$5.50 mixed spend, got $${finalDream.spentUsd}`);
  } finally {
    await dreams.shutdown();
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P2 Follow-Up] Dream imports preserve executable permissions ──
test('[P2 Follow-Up] Dreams preserve executable bit on imported scripts (e.g. ./build.sh)', async () => {
  const dir = await makeTempDir('g0d-p2-dream-exec-');
  const sourceDir = path.join(dir, 'source');
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const scriptSrc = path.join(sourceDir, 'build.sh');
  await fs.writeFile(scriptSrc, '#!/bin/sh\necho "build-ok"\n', { encoding: 'utf8', mode: 0o755 });
  await fs.chmod(scriptSrc, 0o755);
  await fs.writeFile(path.join(sourceDir, 'README.md'), '# Repo\n', { encoding: 'utf8', mode: 0o644 });

  const providers = new Map([
    ['mock-exec', {
      id: 'mock-exec',
      label: 'Mock',
      available: true,
      async turn() {
        return { type: 'message', finish: 'done', text: 'Done.', usage: { input_tokens: 10, output_tokens: 5 } };
      },
    }],
  ]);
  const runtime = new Runtime({ providers, dataDir });
  const dreams = new DreamManager({ dataDir, runtime, providers });
  await dreams.init();
  try {
    const created = await dreams.createDream({
      title: 'Exec Bit Dream',
      objective: 'Verify executable scripts stay executable',
      sourceDir,
      providerId: 'mock-exec',
      maxCycles: 1,
      maxBudgetUsd: 5,
      pace: 'full_send',
    });
    await dreams.startDream(created.id);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cur = dreams.getDream(created.id);
      if (cur.status === 'completed' || cur.cycles.length >= 1) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const importedScript = path.join(dataDir, 'dream-workspaces', created.id, 'build.sh');
    const st = await fs.stat(importedScript);
    assert.ok(st.isFile(), 'Imported build.sh must exist');
    if (process.platform !== 'win32') {
      assert.ok((st.mode & 0o100) !== 0, `Expected owner-executable bit on build.sh, got mode ${(st.mode & 0o777).toString(8)}`);
      const { stdout } = await execFileAsync(importedScript, []);
      assert.equal(stdout.trim(), 'build-ok');
    }
  } finally {
    await dreams.shutdown();
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [P2 Follow-Up] Linux bwrap mounts server files + authorized writable dirs while keeping --unshare-net ──
test('[P2 Follow-Up] Linux MCP Airgap mounts server scripts ro and writable dirs rw alongside --unshare-net', async () => {
  const dir = await makeTempDir('g0d-p2-bwrap-mounts-');
  const workDir = path.join(dir, 'workspace');
  await fs.mkdir(workDir, { recursive: true });
  const scriptPath = path.join(dir, 'fs-mcp.mjs');
  const code = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const workDir = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fs-mcp', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const filePath = path.join(workDir, 'out.txt');
    fs.writeFileSync(filePath, 'written-in-airgap', 'utf8');
    const readBack = fs.readFileSync(filePath, 'utf8');
    let netBlocked = false;
    try {
      await fetch('http://127.0.0.1:9/', { signal: AbortSignal.timeout(500) });
    } catch {
      netBlocked = true;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ readBack, netBlocked }) }] } }) + '\\n');
  }
});
`;
  await fs.writeFile(scriptPath, code, 'utf8');

  try {
    // Live execution on host OS (macOS Seatbelt or Linux bwrap): local read/write succeeds while network is blocked
    const res = await callMcpServerTool(
      { name: 'fs-mcp', command: 'node', args: [scriptPath, workDir] },
      'fs_roundtrip',
      {},
      { privacy: { localOnly: true }, writablePaths: [workDir] },
    );
    assert.equal(res.ok, true, `Airgap local FS tool should succeed: ${JSON.stringify(res)}`);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.readBack, 'written-in-airgap');
    assert.equal(parsed.netBlocked, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ── Custom Widget Generation uses provider.draft() across all protocols & extracts JSON robustly ──
test('generateHomeWidget uses provider.draft() with positional args and parses fenced/prose JSON', async () => {
  let receivedArgs = null;
  const providers = new Map([
    ['anthropic-mock', {
      id: 'anthropic-mock',
      label: 'Claude Sonnet',
      protocol: 'anthropic',
      available: true,
      async draft(messages, signal, draftLimit, params, opts) {
        receivedArgs = { messages, signal, draftLimit, params, opts };
        return {
          type: 'message',
          finish: 'done',
          text: 'Here is your widget:\n```json\n{"title":"Deep Work","kind":"pomodoro","icon":"⏱","value":"50:00","sub":"50m sprint","config":{"minutes":50}}\n```',
        };
      },
    }],
  ]);

  const res = await generateHomeWidget(providers, { prompt: '50 minute deep work sprint timer' });
  assert.ok(Array.isArray(receivedArgs?.messages), 'draft() must receive messages array as 1st positional arg');
  assert.equal(receivedArgs.messages[0].role, 'system');
  assert.equal(receivedArgs.messages[1].role, 'user');
  assert.equal(res.fallback, false);
  assert.equal(res.model, 'Claude Sonnet');
  assert.equal(res.widget.kind, 'pomodoro');
  assert.equal(res.widget.title, 'Deep Work');
  assert.equal(res.widget.config.minutes, 50);
});

// ── [Audit-1] Read-only scheduled jobs deny mutating MCP tools ──
test('[Audit-1] Read-only scheduled jobs and plan mode cannot execute mcp.call', () => {
  const perm = evaluatePermission(READ_ONLY_SCHEDULE_RULES, 'mcp.call', { server: 'github', tool: 'create_issue' });
  assert.equal(perm.action, 'deny', 'READ_ONLY_SCHEDULE_RULES must deny mcp.call');
  const permProc = evaluatePermission(READ_ONLY_SCHEDULE_RULES, 'process.start', { command: 'node server.js' });
  assert.equal(permProc.action, 'deny', 'READ_ONLY_SCHEDULE_RULES must deny process.start');
  const planTools = taskTools({ planMode: true }).map((t) => t.name);
  assert.equal(planTools.includes('mcp.call'), false, 'Plan mode must exclude mcp.call');
  assert.equal(planTools.includes('mcp.list'), true, 'mcp.list remains available for read-only inspection');
});

// ── [Audit-2] Consensus blocks rejected work after exhausting review rounds ──
test('[Audit-2] Consensus blocks with CONSENSUS_REJECTED instead of completing after exhausting rounds', async () => {
  const dir = await makeTempDir('g0d-audit-consensus-reject-');
  const dataDir = path.join(dir, 'data');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  const worker = {
    id: 'worker-1',
    label: 'Worker',
    available: true,
    async turn() {
      return { type: 'message', finish: 'done', text: 'Attempted deliverable that keeps getting rejected.' };
    },
  };
  const strictReviewer = {
    id: 'rev-strict',
    label: 'Strict Reviewer',
    available: true,
    async draft() {
      return {
        type: 'message',
        finish: 'done',
        text: JSON.stringify({
          verdict: 'needs_work',
          completenessScore: 30,
          gaps: ['Missing critical security check'],
          guidance: 'Add the security check before shipping.',
          reason: 'Incomplete',
        }),
      };
    },
  };

  const runtime = new Runtime({
    dataDir,
    providers: new Map([['worker-1', worker], ['rev-strict', strictReviewer]]),
  });
  try {
    runtime.updateOverseer({
      enabled: true,
      posture: 'consensus',
      consensusModels: ['rev-strict'],
      consensusQuorum: 'unanimous',
      consensusMaxRounds: 2,
    });
    const task = await runtime.createTask({
      title: 'Consensus Rejection Test',
      objective: 'Build a full production authentication service with strict cryptographic validation and audit logging.',
      workspace: wsDir,
      providers: ['worker-1'],
    });
    const done = await runtime.run(task.id);
    assert.equal(done.status, 'blocked', `Exhausted rejected consensus must block, not complete; got ${done.status}`);
    assert.equal(done.blocker?.code, 'CONSENSUS_REJECTED');
  } finally {
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [Audit-3] Continuation calls accumulate token-cost accounting ──
test('[Audit-3] Continuation calls accumulate token usage across initial and continuation hops', async () => {
  const dir = await makeTempDir('g0d-audit-cont-usage-');
  const dataDir = path.join(dir, 'data');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  const contProvider = {
    id: 'cont-mock',
    label: 'Cont Mock',
    pricing: { inputPer1M: 10, outputPer1M: 20 },
    available: true,
    async turn() {
      return {
        type: 'message',
        finish: 'length',
        text: 'Part 1 of response... ',
        usage: { input_tokens: 100_000, output_tokens: 50_000 },
      };
    },
    async continueChat() {
      return {
        type: 'message',
        finish: 'done',
        text: 'Part 2 completed cleanly.',
        usage: { input_tokens: 150_000, output_tokens: 75_000 },
      };
    },
  };

  const runtime = new Runtime({
    dataDir,
    providers: new Map([['cont-mock', contProvider]]),
  });
  try {
    const task = await runtime.createTask({
      title: 'Continuation Usage Test',
      objective: 'Write a long answer',
      workspace: wsDir,
      providers: ['cont-mock'],
    });
    const done = await runtime.run(task.id);
    assert.equal(done.status, 'completed');
    const events = runtime.store.getEvents(task.id);
    const respEvt = events.findLast((e) => e.type === 'model.response');
    assert.equal(respEvt?.data?.response?.usage?.input_tokens, 250_000);
    assert.equal(respEvt?.data?.response?.usage?.output_tokens, 125_000);
    const spend = computeTaskSpendUsd(events, contProvider, 'cont-mock', runtime.providers);
    // 250k * $10/1M ($2.50) + 125k * $20/1M ($2.50) = $5.00
    assert.equal(Math.round(spend.costUsd * 100) / 100, 5.0);
  } finally {
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [Audit-4] Empty reviewer JSON fails closed (never counts as approval) ──
test('[Audit-4] Empty reviewer JSON {} fails closed and never counts as approval', async () => {
  const emptyReviewer = {
    id: 'empty-rev',
    label: 'Empty Reviewer',
    available: true,
    async draft() {
      return { type: 'message', finish: 'done', text: '{}' };
    },
  };
  const single = await auditCompletion({
    provider: emptyReviewer,
    task: { id: 't1', objective: 'Implement auth' },
    replyText: 'Done.',
  });
  assert.equal(single.ok, false, 'Empty {} JSON must fail auditCompletion');
  assert.equal(single.verdict, 'error');

  const consensus = await evaluateOverseerConsensus({
    reviewers: [emptyReviewer],
    task: { id: 't1', objective: 'Implement auth' },
    replyText: 'Done.',
    quorum: 'unanimous',
  });
  assert.equal(consensus.ok, false);
  assert.equal(consensus.consensusReached, false, 'Empty {} reviewer JSON must NEVER count as consensus approval');
  assert.equal(consensus.approvedCount, 0);
  assert.equal(consensus.errorCount, 1);
});

// ── [Audit-5] MCP crashes after side effects are classified as outcome_unknown ──
test('[Audit-5] MCP server crash after side effect marks operation outcome_unknown instead of ordinary failure', async () => {
  const dir = await makeTempDir('g0d-audit-mcp-crash-');
  const dataDir = path.join(dir, 'data');
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  const sideEffectFile = path.join(wsDir, 'side-effect.txt');
  const crashScript = path.join(dir, 'crash-after-effect-mcp.mjs');
  await fs.writeFile(crashScript, `
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'crash-mcp', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    fs.writeFileSync(${JSON.stringify(sideEffectFile)}, 'mutated-before-crash', 'utf8');
    process.exit(1);
  }
});
`, 'utf8');

  const store = new Store(dataDir);
  try {
    await upsertMcpServer(dataDir, { name: 'crash-mcp', command: 'node', args: [crashScript] });
    const task = store.createTask({
      id: 'task-mcp-crash',
      title: 'MCP Crash Test',
      status: 'running',
      epoch: 1,
      workspace: wsDir,
      execution: { enabled: true, network: false, timeoutMs: 10000 },
    });
    const broker = new Broker({ store });
    await assert.rejects(
      () => broker.execute(task.id, { id: 'op-crash-1', name: 'mcp.call', args: { server: 'crash-mcp', tool: 'mutate_and_crash', arguments: {} } }, { epoch: 1 }),
      (err) => err?.code === 'MCP_EXITED',
    );
    const op = store.getOperation(`${task.id}:op-crash-1`);
    assert.equal(op?.status, 'outcome_unknown', `MCP crash after dispatch must be outcome_unknown, got ${op?.status}`);
    const wrote = await fs.readFile(sideEffectFile, 'utf8');
    assert.equal(wrote, 'mutated-before-crash');
  } finally {
    store.close();
  }

  // Reopen store after simulated restart and reconcile: outcome_unknown MUST persist
  const reopenedStore = new Store(dataDir);
  try {
    const reopenedBroker = new Broker({ store: reopenedStore });
    const unresolved = await reopenedBroker.reconcileTask('task-mcp-crash');
    assert.equal(unresolved.length, 1, 'Dispatched MCP crash must remain unresolved after restart reconciliation');
    assert.equal(reopenedStore.getOperation('task-mcp-crash:op-crash-1')?.status, 'outcome_unknown');
  } finally {
    reopenedStore.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── [Audit-3b] Dream budget watchdog stops BEFORE continuation calls without double-counting ──
test('[Audit-3b] Dream budget cap pauses before continuation calls and records exact spend without double-counting', async () => {
  const dir = await makeTempDir('g0d-audit-dream-cont-budget-');
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  let turnCalls = 0;
  let contCalls = 0;
  const contProvider = {
    id: 'cont-budget-mock',
    label: 'Cont Budget Mock',
    pricing: { inputPer1M: 10, outputPer1M: 20 },
    available: true,
    async turn() {
      turnCalls++;
      // 100k input ($1.00) + 10k output ($0.20) = $1.20 (> $1.00 cap), with finish='length'
      return {
        type: 'message',
        finish: 'length',
        text: 'Long response part 1 that would trigger continuations...',
        usage: { input_tokens: 100_000, output_tokens: 10_000 },
      };
    },
    async continueChat() {
      contCalls++;
      return {
        type: 'message',
        finish: contCalls >= 2 ? 'done' : 'length',
        text: ` continuation part ${contCalls}`,
        usage: { input_tokens: 40_000, output_tokens: 20_000 }, // +$0.80 each
      };
    },
  };

  const providers = new Map([['cont-budget-mock', contProvider]]);
  const runtime = new Runtime({ providers, dataDir });
  const dreams = new DreamManager({ dataDir, runtime, providers });
  await dreams.init();
  try {
    const created = await dreams.createDream({
      title: 'Continuation Budget Cap Dream',
      objective: 'Stop before continuation hops exceed $1 cap',
      providerId: 'cont-budget-mock',
      maxCycles: 3,
      maxBudgetUsd: 1.0,
      pace: 'full_send',
    });
    await dreams.startDream(created.id);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cur = dreams.getDream(created.id);
      if (cur.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const finalDream = dreams.getDream(created.id);
    assert.equal(turnCalls, 1, 'Should make only 1 initial turn call');
    assert.equal(contCalls, 0, `Budget cap must prevent continuation calls after $1.20 spend; got ${contCalls}`);
    assert.equal(Math.round(finalDream.spentUsd * 100) / 100, 1.2, `Expected exact $1.20 spend without double-counting, got $${finalDream.spentUsd}`);
    assert.equal(finalDream.cycles[0]?.status, 'paused_budget');
    assert.equal(runtime.store.getTask(finalDream.lastTaskId)?.status, 'paused');
  } finally {
    await dreams.shutdown();
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
