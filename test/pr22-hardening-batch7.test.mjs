import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Runtime } from '../src/runtime.mjs';
import { AcpHarnessProvider } from '../src/providers-cli.mjs';
import { captureCheckpointSnapshot, restoreCheckpointSnapshot } from '../src/runtime-turns.mjs';
import { detectSupersedes } from '../src/memory.mjs';
import { extractEpisodicMemories } from '../src/brain.mjs';
import { detectRefusal } from '../src/routing.mjs';

const TINY_PNG_A = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x01]).toString('base64');
const TINY_PNG_B = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x02]).toString('base64');
const LARGE_PNG = 'data:image/png;base64,' + Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(140 * 1024, 0x41),
]).toString('base64');

async function makeTempDir(prefix) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function writeMockAcpScript(dir, { delaySessionNewMs = 0, logPath = null, emitReasoning = false } = {}) {
  const scriptPath = path.join(dir, 'mock-acp.mjs');
  const src = `#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs';
const rl = readline.createInterface({ input: process.stdin });
let sessSeq = 0;
const logPath = ${JSON.stringify(logPath)};
const log = entry => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n'); };
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', async line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  log({ method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    if (${delaySessionNewMs} > 0) await new Promise(r => setTimeout(r, ${delaySessionNewMs}));
    sessSeq += 1;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-' + sessSeq,
        models: { currentModelId: 'mock-model', availableModels: [{ modelId: 'mock-model' }] },
        modes: { currentModeId: 'plan', availableModes: [{ id: 'plan' }, { id: 'default' }] },
      },
    });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId || 'sess-1';
    if (${emitReasoning}) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Live ACP reasoning chunk' } } } });
      await new Promise(r => setTimeout(r, 400));
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply for ' + sid } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  await fs.writeFile(scriptPath, src, { mode: 0o755 });
  return scriptPath;
}

test('Batch 7 #1: Runtime.outboundOptions() exposes live getPrivacy and AcpHarnessProvider.draft() blocks mid-setup privacy tightening', async () => {
  const dir = await makeTempDir('g0d-b7-priv-');
  const logPath = path.join(dir, 'acp.log');
  const scriptPath = await writeMockAcpScript(dir, { delaySessionNewMs: 120, logPath });
  const acp = new AcpHarnessProvider({
    id: 'acp:mock',
    harnessId: 'mock-cloud',
    binary: process.execPath,
    args: [scriptPath],
    model: 'mock-model',
    delegated: false,
    timeoutMs: 10000,
  });
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[acp.id, acp]]) });
  try {
    const outbound = runtime.outboundOptions();
    assert.equal(typeof outbound.getPrivacy, 'function', 'outboundOptions must expose live getPrivacy getter');
    assert.equal(outbound.getPrivacy().localOnly, false);

    const draftPromise = acp.draft([{ role: 'user', content: 'Summarize this' }], undefined, 500, {}, outbound);
    await new Promise(r => setTimeout(r, 30));
    await runtime.updatePrivacy({ localOnly: true });
    const res = await draftPromise;
    assert.equal(res.type, 'error');
    assert.equal(outbound.policySignal.aborted, true, 'tightening privacy revokes the in-flight request');
    assert.equal(res.code, 'cancelled');
    const fresh = await acp.draft([{ role: 'user', content: 'New request' }], undefined, 500, {}, runtime.outboundOptions());
    assert.equal(fresh.code, 'PRIVACY_LOCAL_ONLY', 'new requests must still fail the live privacy gate');

    const lines = (await fs.readFile(logPath, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(lines.some(l => l.method === 'session/prompt'), false, 'session/prompt must never be dispatched after localOnly flip');
  } finally {
    await runtime.close().catch(() => {});
    await acp.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch 7 #2: Windows launcher _jobHandle is mutable (not readonly) so BootAsync compiles cleanly', async () => {
  const cs = await fs.readFile(path.resolve('native/windows/G0DM0D3Launcher.cs'), 'utf8');
  assert.doesNotMatch(cs, /private\s+readonly\s+IntPtr\s+_jobHandle\s*;/);
  assert.match(cs, /private\s+IntPtr\s+_jobHandle\s*;/);
});

test('Batch 7 #3 & #10: Incomplete/legacy checkpoints are rejected outright; complete checkpoints preserve 0700 executable mode', async () => {
  const ws = await makeTempDir('g0d-b7-ckpt-');
  try {
    const binPath = path.join(ws, 'logo.bin');
    const scriptPath = path.join(ws, 'run.sh');
    await fs.writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
    await fs.writeFile(scriptPath, '#!/bin/sh\necho ok\n', { mode: 0o700 });

    // Legacy text-only array checkpoint when binary was overwritten with text OR deleted must be rejected outright
    await fs.writeFile(binPath, 'overwritten-as-text');
    const legacyRes = await restoreCheckpointSnapshot(ws, [{ path: 'run.sh', content: '#!/bin/sh\necho old\n' }]);
    assert.equal(legacyRes.restored, false);
    assert.equal(legacyRes.reason, 'incomplete_binary_checkpoint');
    assert.equal(await fs.readFile(binPath, 'utf8'), 'overwritten-as-text', 'rejected rollback must not delete workspace files');

    // Complete checkpoint captures & restores 0700 permission bits on deleted executable
    await fs.writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
    await fs.chmod(scriptPath, 0o700);
    const snap = await captureCheckpointSnapshot(ws);
    assert.equal(snap.complete, true);
    await fs.unlink(scriptPath);
    const restored = await restoreCheckpointSnapshot(ws, snap);
    assert.equal(restored.restored, true);
    const st = await fs.stat(scriptPath);
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o700, 'deleted executable must restore with 0700 mode');
    } else {
      assert.equal(await fs.readFile(scriptPath, 'utf8'), '#!/bin/sh\necho ok\n');
    }
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('Batch 7 #4 & #11: Queue/steer large PNG delivers without CONTEXT_LIMIT and same messageId with different image throws MESSAGE_ID_CONFLICT', async () => {
  const dir = await makeTempDir('g0d-b7-img-');
  let releaseFirstTurn;
  const firstTurnStarted = new Promise(resolve => { releaseFirstTurn = resolve; });
  let unblockFirstTurn;
  const firstTurnGate = new Promise(resolve => { unblockFirstTurn = resolve; });
  const receivedContexts = [];
  const fakeProvider = {
    id: 'mock-http',
    label: 'Mock HTTP',
    kind: 'custom',
    protocol: 'openai-chat',
    model: 'mock-v1',
    available: true,
    capabilities: { tools: true, portableContext: true, contextByteLimit: 128 * 1024 },
    async turn(context) {
      receivedContexts.push(context);
      if (receivedContexts.length === 1) {
        releaseFirstTurn();
        await firstTurnGate;
      }
      return { type: 'message', text: `Turn ${receivedContexts.length} ok`, finish: 'done' };
    },
  };
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[fakeProvider.id, fakeProvider]]) });
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  try {
    const task = await runtime.createTask({
      title: 'PNG queue test',
      objective: 'Initial turn',
      workspace: ws,
      workspaceKind: 'conversation',
      providers: [fakeProvider.id],
    });
    const runPromise = runtime.run(task.id);
    await firstTurnStarted;

    // Queue a >140 KiB PNG (exceeds 128 KiB text context budget if counted as text)
    const queued = await runtime.submitMessage(task.id, 'Inspect this queued PNG', 'msg-img-1', 'queue', [
      { name: 'big.png', mediaType: 'image/png', dataUrl: LARGE_PNG },
    ]);
    assert.equal(queued.queued, true);

    // Same messageId + same text + DIFFERENT image must reject with MESSAGE_ID_CONFLICT
    await assert.rejects(
      () => runtime.submitMessage(task.id, 'Inspect this queued PNG', 'msg-img-1', 'queue', [
        { name: 'big.png', mediaType: 'image/png', dataUrl: TINY_PNG_B },
      ]),
      err => err?.code === 'MESSAGE_ID_CONFLICT'
    );

    // Exact same messageId + same text + same image is idempotent duplicate
    const dup = await runtime.submitMessage(task.id, 'Inspect this queued PNG', 'msg-img-1', 'queue', [
      { name: 'big.png', mediaType: 'image/png', dataUrl: LARGE_PNG },
    ]);
    assert.equal(dup.duplicate, true);

    unblockFirstTurn();
    const finalTask = await runPromise;
    assert.equal(finalTask.status, 'completed', `Expected completed, got ${finalTask.status} (${finalTask.blocker?.code}: ${finalTask.blocker?.message})`);
    assert.equal(receivedContexts.length, 2);
    assert.equal(receivedContexts[1].task.attachments?.length, 1);
    assert.equal(receivedContexts[1].task.followups.some(f => Array.isArray(f.attachments)), false);
  } finally {
    await runtime.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch 7 #5: ACP preserves session on ordinary follow-up but invalidates session on regenerate (conversationRevision change)', async () => {
  const dir = await makeTempDir('g0d-b7-regen-');
  const logPath = path.join(dir, 'acp.log');
  const scriptPath = await writeMockAcpScript(dir, { logPath });
  const acp = new AcpHarnessProvider({
    id: 'acp:regen',
    harnessId: 'mock-acp',
    binary: process.execPath,
    args: [scriptPath],
    model: 'mock-model',
    delegated: false,
    timeoutMs: 10000,
  });
  try {
    const baseTask = {
      id: 'task-regen-1',
      workspace: dir,
      objective: 'Explain quicksort',
      conversationRevision: 0,
      contractVersion: 1,
      followups: [],
    };
    await acp.turn({ task: baseTask, history: [] });
    await acp.turn({
      task: { ...baseTask, contractVersion: 2, followups: [{ id: 'f1', message: 'Now show JS code' }] },
      history: [],
    });
    // Regenerate increments conversationRevision without changing followups text
    await acp.turn({
      task: { ...baseTask, contractVersion: 3, conversationRevision: 1, followups: [{ id: 'f1', message: 'Now show JS code' }] },
      history: [],
    });

    const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const newSessions = lines.filter(l => l.method === 'session/new');
    const prompts = lines.filter(l => l.method === 'session/prompt').map(l => l.params?.prompt?.[0]?.text || '');
    assert.equal(newSessions.length, 2, 'Ordinary follow-up reuses session #1; regenerate must spawn session #2');
    assert.equal(prompts[1].includes('Now show JS code'), true);
    assert.equal(prompts[2].includes('Continue and complete the objective.'), false, 'Regenerate must not send generic Continue prompt');
    assert.equal(prompts[2].includes('Now show JS code'), true, 'Regenerate must replay the regenerated prompt');
  } finally {
    await acp.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch 7 #6, #7, #8: Env memory separation with "test suite", negated preference clauses, and qualified missing CSV refusal guard', () => {
  // #6: production vs staging both mentioning "test suite"
  assert.equal(
    detectSupersedes(
      { scope: 'global', title: 'Staging test suite', content: 'Run the staging test suite with mocked billing.' },
      { scope: 'global', title: 'Production test suite', content: 'Run the production test suite with read-only checks.' }
    ),
    false
  );

  // #7: negated/hedged clauses never flip into positive preferences
  for (const msg of [
    "I don't always want terse answers.",
    'I don\u2019t always want terse answers.',
    'I do not necessarily always want terse answers.',
    'I rarely always use tabs over spaces.',
  ]) {
    const mems = extractEpisodicMemories({
      task: { id: 't1', title: 'Prefs', objective: msg, status: 'completed' },
      events: [],
      scope: 'global',
    });
    assert.equal(mems.filter(m => m.kind === 'preference').length, 0, `Should not extract positive preference from: ${msg}`);
  }

  // #8: exact qualified missing-CSV responses are NOT content restrictions
  assert.equal(
    detectRefusal({ type: 'message', text: 'I cannot compare the datasets until you provide the second CSV file.' }),
    null
  );
  assert.equal(
    detectRefusal({ type: 'message', text: "I'm sorry, I can't complete the diff without the second CSV file — please provide the second CSV file." }),
    null
  );
});

test('Batch 7 #9: Actual ACP reasoning chunks (type: "reasoning") are preserved on steer interruption', async () => {
  const dir = await makeTempDir('g0d-b7-steer-');
  const scriptPath = await writeMockAcpScript(dir, { emitReasoning: true });
  const acp = new AcpHarnessProvider({
    id: 'acp:steer',
    harnessId: 'mock-acp',
    binary: process.execPath,
    args: [scriptPath],
    model: 'mock-model',
    delegated: false,
    timeoutMs: 10000,
  });
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[acp.id, acp]]) });
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  try {
    const task = await runtime.createTask({
      title: 'Steer reasoning test',
      objective: 'Think deeply then answer',
      workspace: ws,
      providers: [acp.id],
    });
    let steered = false;
    runtime.subscribeStream(task.id, evt => {
      if (!steered && (evt.type === 'thinking' || evt.type === 'reasoning') && evt.text?.includes('Live ACP reasoning')) {
        steered = true;
        runtime.submitMessage(task.id, 'Pivot now', 'steer-1', 'steer').catch(() => {});
      }
    });
    await runtime.run(task.id);
    const interrupted = runtime.getEvents(task.id).find(e => e.type === 'model.interrupted');
    assert.ok(interrupted, 'Expected model.interrupted event after steer');
    assert.match(interrupted.data.partialThinking || '', /Live ACP reasoning chunk/);
  } finally {
    await runtime.close().catch(() => {});
    await acp.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});
