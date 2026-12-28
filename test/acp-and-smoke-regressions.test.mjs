import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AcpClient } from '../src/acp-client.mjs';
import { Runtime } from '../src/runtime.mjs';
import { extractEpisodicMemories } from '../src/brain.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');

async function writeMockAcpServer(dir, behavior) {
  const script = path.join(dir, `mock-acp-${behavior}.mjs`);
  const code = `
import readline from 'node:readline';
const mode = ${JSON.stringify(behavior)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let cancelled = false;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } });
    return;
  }
  if (msg.method === 'session/cancel') {
    cancelled = true;
    return;
  }
  if (msg.method === 'session/prompt') {
    const id = msg.id;
    const sessionId = msg.params.sessionId;
    if (mode === 'sustained_reasoning') {
      // Emit 64,000 chars of reasoning across 16 ticks (exceeding the old 48K-char / idle window)
      // while staying active on each tick, then emit the final answer text.
      let i = 0;
      const timer = setInterval(() => {
        if (cancelled) { clearInterval(timer); return; }
        i += 1;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'R'.repeat(4000) } } },
        });
        if (i >= 16) {
          clearInterval(timer);
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final verified answer after deep reasoning.' } } },
          });
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        }
      }, 100);
      return;
    }
    if (mode === 'idle_stall') {
      // Emit one initial thought chunk then go completely silent forever.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Starting...' } } },
      });
      return;
    }
    if (mode === 'exceed_deadline') {
      // Keep emitting reasoning chunks forever so idle timer never fires, testing hard task deadline.
      const timer = setInterval(() => {
        if (cancelled) { clearInterval(timer); return; }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Still thinking...' } } },
        });
      }, 30);
      return;
    }
  }
});
`;
  await fs.writeFile(script, code, 'utf8');
  return script;
}

test('ACP sustained reasoning beyond old 48K/cutoff succeeds while idle streams and hard deadlines still terminate', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-acp-reasoning-'));
  try {
    // 1. The 1.6s stream must outlast multiple 600ms idle windows. Keep the
    // same ratio while allowing the two processes to be scheduled on busy CI.
    const sustainedScript = await writeMockAcpServer(dir, 'sustained_reasoning');
    const c1 = new AcpClient({ binary: process.execPath, args: [sustainedScript], cwd: dir });
    try {
      const { sessionId } = await c1.createSession({ cwd: dir });
      const res = await c1.prompt({
        sessionId,
        text: 'Solve complex scheduling problem',
        timeoutMs: 5000,
        idleTimeoutMs: 600,
        effort: 'high',
      });
      assert.equal(res.text, 'Final verified answer after deep reasoning.');
      assert.ok(res.reasoning.length >= 60000, `Expected >=60K reasoning chars without premature cutoff, got ${res.reasoning.length}`);
    } finally {
      await c1.close();
    }

    // 2. Genuinely idle stream MUST still terminate with STREAM_IDLE_TIMEOUT
    const idleScript = await writeMockAcpServer(dir, 'idle_stall');
    const c2 = new AcpClient({ binary: process.execPath, args: [idleScript], cwd: dir });
    try {
      const { sessionId } = await c2.createSession({ cwd: dir });
      await assert.rejects(
        () => c2.prompt({ sessionId, text: 'Stall test', timeoutMs: 5000, idleTimeoutMs: 180 }),
        (err) => err?.code === 'STREAM_IDLE_TIMEOUT',
      );
    } finally {
      await c2.close();
    }

    // 3. Actively streaming past hard task deadline MUST still terminate with ETIMEDOUT
    const deadlineScript = await writeMockAcpServer(dir, 'exceed_deadline');
    const c3 = new AcpClient({ binary: process.execPath, args: [deadlineScript], cwd: dir });
    try {
      const { sessionId } = await c3.createSession({ cwd: dir });
      await assert.rejects(
        () => c3.prompt({ sessionId, text: 'Deadline test', timeoutMs: 1000, idleTimeoutMs: 600 }),
        (err) => err?.code === 'ETIMEDOUT',
      );
    } finally {
      await c3.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('bench/smoke-deep.mjs exits nonzero and reports incomplete checks when browser startup fails', async () => {
  let exitCode = 0;
  let stderr = '';
  let stdout = '';
  try {
    const out = await execFileAsync(process.execPath, [path.join(ROOT, 'bench', 'smoke-deep.mjs')], {
      cwd: ROOT,
      env: { ...process.env, G0D_BROWSER_PATH: process.platform === 'win32' ? process.execPath : '/usr/bin/false' },
      timeout: 30000,
    });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (err) {
    exitCode = Number(err.code || 1);
    stdout = String(err.stdout || '');
    stderr = String(err.stderr || '');
  }
  assert.notEqual(exitCode, 0, `smoke-deep.mjs must exit nonzero on browser startup failure; got 0 (stdout=${stdout})`);
  assert.match(stderr, /Deep !SMOKE checks did not complete/i, `Expected clear incomplete-checks error in stderr, got: ${stderr}`);
});

test('submitMessage deduplicates and rejects conflicting retries BEFORE pausing Autopilot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-autopilot-dedup-'));
  const dataDir = path.join(dir, 'data');
  let wsDir = path.join(dir, 'ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });
  wsDir = await fs.realpath(wsDir);

  const mockProvider = {
    id: 'mock-ap',
    label: 'Mock',
    available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'Done.' }; },
  };
  const runtime = new Runtime({ dataDir, providers: new Map([['mock-ap', mockProvider]]) });
  let pausedCount = 0;
  runtime.autopilot = { onUserMessage() { pausedCount += 1; } };
  try {
    const task = await runtime.createTask({
      title: 'Autopilot Dedup Test',
      objective: 'Initial task',
      workspace: wsDir,
      providers: ['mock-ap'],
    });
    await runtime.run(task.id);

    // 1. Accepted new message pauses Autopilot once
    const first = await runtime.submitMessage(task.id, 'First follow-up', 'msg-1');
    assert.equal(Boolean(first.duplicate), false);
    assert.equal(pausedCount, 1);

    // 2. Retrying the exact same messageId returns duplicate:true and does NOT pause Autopilot again
    const dup = await runtime.submitMessage(task.id, 'First follow-up', 'msg-1');
    assert.equal(dup.duplicate, true);
    assert.equal(pausedCount, 1, 'Duplicate message retry must NOT pause Autopilot');

    // 3. Conflicting retry throws MESSAGE_ID_CONFLICT and does NOT pause Autopilot
    await assert.rejects(
      () => runtime.submitMessage(task.id, 'Different conflicting text', 'msg-1'),
      (err) => err?.code === 'MESSAGE_ID_CONFLICT',
    );
    assert.equal(pausedCount, 1, 'Conflicting message retry must NOT pause Autopilot');
  } finally {
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('extractEpisodicMemories ignores questions ("Do I prefer ...?") while capturing declarative preferences', () => {
  const q1 = extractEpisodicMemories({
    id: 't-q1',
    title: 'Question check',
    objective: 'Do I prefer concise explanations?',
    followups: [{ message: 'Should we always use tabs instead of spaces?' }],
  });
  assert.equal(q1.filter((m) => m.kind === 'preference').length, 0, `Questions must never be saved as preferences: ${JSON.stringify(q1)}`);

  const decl = extractEpisodicMemories({
    id: 't-d1',
    title: 'Preference statement',
    objective: 'I prefer concise explanations with direct code examples.',
    followups: [],
  });
  assert.equal(decl.filter((m) => m.kind === 'preference').length, 1, 'Declarative preference must still be captured');
});

test('Follow-up verification wording omits "earlier fixture checks" on conversations without registered checks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-verif-wording-'));
  const dataDir = path.join(dir, 'data');
  let wsDir = path.join(dir, 'ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });
  wsDir = await fs.realpath(wsDir);
  await fs.writeFile(path.join(wsDir, 'a.txt'), 'hi\n', 'utf8');

  const runtime = new Runtime({ dataDir, providers: new Map() });
  try {
    const convEval = await runtime.evaluator({
      workspace: wsDir,
      contractVersion: 2,
      checks: [],
      followups: [{ message: 'Also add error handling' }],
    });
    assert.equal(convEval.status, 'unknown');
    assert.equal(convEval.code, 'UNREGISTERED_ACCEPTANCE');
    assert.equal(/fixture checks/i.test(convEval.checks[0].detail), false, `Conversation without checks should not mention fixture checks: ${convEval.checks[0].detail}`);
    assert.match(convEval.checks[0].detail, /no registered acceptance checks/i);

    const fixEval = await runtime.evaluator({
      workspace: wsDir,
      fixtureId: 'task-board',
      contractVersion: 2,
      checks: [{ name: 'old', command: 'true' }],
      checksContractVersion: 1,
      followups: [{ message: 'Extra requirement' }],
    });
    assert.equal(fixEval.status, 'unknown');
    assert.match(fixEval.checks[0].detail, /earlier fixture checks/i);
  } finally {
    runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
