import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, chmod } from 'node:fs/promises';
import { createAcpSandboxHandlers } from '../src/acp-client.mjs';
import { AntigravityCliProvider, AcpHarnessProvider } from '../src/providers-cli.mjs';
import { captureCheckpointSnapshot, restoreCheckpointSnapshot } from '../src/runtime-turns.mjs';
import { Runtime } from '../src/runtime.mjs';
import { checkMessageLimit, MAX_SIDECARS_PER_TASK } from '../src/runtime-helpers.mjs';
import { detectSupersedes } from '../src/memory.mjs';
import { extractEpisodicMemories } from '../src/brain.mjs';
import { detectRefusal } from '../src/routing.mjs';

test('1. ACP delegated sandbox handler rechecks live permissions on every operation after global deny-all', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b6-acp-perm-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  await writeFile(path.join(ws, 'first.txt'), 'allowed-content\n');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let liveRules = [{ tool: 'repo.read', action: 'allow' }];
  const handlers = createAcpSandboxHandlers({
    workspace: ws,
    permissionRules: liveRules,
    getPermissionRules: () => liveRules,
  });

  const okRead = await handlers.readTextFile({ path: 'first.txt' });
  assert.equal(okRead.content, 'allowed-content\n');

  // Revoke permissions globally to deny all, then create a new file and attempt to read it via the SAME handler
  liveRules = [{ tool: '*', action: 'deny', reason: 'Global deny-all' }];
  await writeFile(path.join(ws, 'second.txt'), 'secret-after-revoke\n');
  await assert.rejects(
    () => handlers.readTextFile({ path: 'second.txt' }),
    err => err.code === -32003 && /Permission denied/i.test(err.message)
  );
});

test('2. AntigravityCliProvider.draft() blocks dispatch if Airgap or Strict ZDR is enabled during ACP setup', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b6-draft-priv-')));
  const marker = path.join(dir, 'draft-dispatched.txt');
  const mockBin = path.join(dir, 'mock-agy-draft.mjs');
  await writeFile(mockBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') {
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-draft-1', models: { currentModelId: 'gemini-3-flash' }, modes: { currentModeId: 'plan' } } }), 120);
    return;
  }
  if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(marker)}, 'LEAKED');
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(mockBin, 0o755);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const provider = new AntigravityCliProvider({
    id: 'agy-draft-priv',
    binary: mockBin,
    model: 'gemini-3-flash',
    useAcp: true,
    zdrClass: 'cloud-standard',
  });
  t.after(() => provider.close());

  let livePrivacy = { localOnly: false, strictZdr: false, redactOutboundSecrets: true };
  setTimeout(() => { livePrivacy = { localOnly: true, strictZdr: false, redactOutboundSecrets: true }; }, 40);

  const res = await provider.draft(
    [{ role: 'user', content: 'Draft a summary' }],
    undefined,
    500,
    {},
    { privacy: livePrivacy, getPrivacy: () => livePrivacy }
  );
  assert.equal(res.type, 'error');
  assert.equal(res.code, 'PRIVACY_LOCAL_ONLY');
  await assert.rejects(readFile(marker), 'auxiliary draft must never dispatch session/prompt after Airgap is enabled');
});

test('3. Byte-level checkpoints preserve binary assets on rollback and incomplete checkpoints reject destructive deletion', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b6-bin-rb-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  await writeFile(path.join(ws, 'app.js'), 'export const v = 1;\n');
  await writeFile(path.join(ws, 'logo.png'), pngBytes);

  // Part A: Full byte-level checkpoint preserves and restores binary asset
  const cp = await captureCheckpointSnapshot(ws);
  assert.equal(cp.complete, true);
  await writeFile(path.join(ws, 'app.js'), 'export const v = 999;\n');
  await writeFile(path.join(ws, 'logo.png'), Buffer.from([0x00, 0x00, 0x00, 0x00]));
  await writeFile(path.join(ws, 'stray.txt'), 'temp\n');

  const restored = await restoreCheckpointSnapshot(ws, cp);
  assert.equal(restored.restored, true);
  assert.equal(await readFile(path.join(ws, 'app.js'), 'utf8'), 'export const v = 1;\n');
  assert.deepEqual(await readFile(path.join(ws, 'logo.png')), pngBytes, 'binary asset must be restored byte-identically');
  await assert.rejects(readFile(path.join(ws, 'stray.txt')));

  // Part B: Incomplete / legacy text-only checkpoint refuses destructive rollback instead of deleting binary asset
  const incomplete = [{ path: 'app.js', content: 'export const v = 1;\n' }];
  const rejected = await restoreCheckpointSnapshot(ws, incomplete);
  assert.equal(rejected.restored, false);
  assert.equal(rejected.reason, 'incomplete_binary_checkpoint');
  assert.deepEqual(await readFile(path.join(ws, 'logo.png')), pngBytes, 'binary asset must NOT be deleted');
});

test('4. ACP preserves append-only sessions across ordinary follow-ups and replays assistant history on session reset', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b6-acp-cont-')));
  const logFile = path.join(dir, 'acp-cont.jsonl');
  const mockBin = path.join(dir, 'mock-acp-cont.mjs');
  await writeFile(mockBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let s = 0;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') {
    s += 1;
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'session/new' }) + '\\n');
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-' + s, models: { currentModelId: 'm1' }, modes: { currentModeId: 'default' } } });
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map(b => b.text || '').join('\\n');
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'session/prompt', text }) + '\\n');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer.' } } } });
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(mockBin, 0o755);
  const provider = new AcpHarnessProvider({ id: 'acp-cont', harnessId: 'c', label: 'C', binary: mockBin, acpArgs: [], model: 'm1', zdrClass: 'local' });
  t.after(async () => { await provider.close(); await rm(dir, { recursive: true, force: true }); });

  // Turn 1
  await provider.turn({ task: { id: 't-cont', objective: 'Start', contractVersion: 1, workspaceKind: 'conversation', followups: [{ id: 'f1', message: 'First follow-up' }] }, history: [] }, {});
  // Turn 2: ordinary append-only follow-up bumps contractVersion to 2 -> MUST reuse session!
  await provider.turn({ task: { id: 't-cont', objective: 'Start', contractVersion: 2, workspaceKind: 'conversation', followups: [{ id: 'f1', message: 'First follow-up' }, { id: 'f2', message: 'Second follow-up' }] }, history: [] }, {});
  // Turn 3: edit f1 -> resets session and replays prior assistant answers from history!
  await provider.turn({
    task: { id: 't-cont', objective: 'Start', contractVersion: 3, workspaceKind: 'conversation', followups: [{ id: 'f1', message: 'Edited first' }] },
    history: [{ seq: 1, type: 'model.response', data: { response: { type: 'message', text: 'Earlier assistant answer 42' } } }],
  }, {});

  const evs = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const newSessions = evs.filter(e => e.event === 'session/new');
  const prompts = evs.filter(e => e.event === 'session/prompt');
  assert.equal(newSessions.length, 2, 'append-only follow-up must reuse session (1), edit must reset (2)');
  assert.ok(prompts[2].text.includes('Earlier assistant answer 42'), 'reset session must replay earlier assistant answer');
});

test('5, 6, 7. Rejected 4th sidecar leaves no receipt; images skip text budget; accept rejects deferred messages', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b6-misc-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  let releaseGate;
  let gate = new Promise(res => { releaseGate = res; });
  const provider = {
    id: 'p-hold', kind: 'http', available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() {
      await gate;
      return { type: 'message', finish: 'done', text: 'ok' };
    },
  };
  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['p-hold', provider]]) });

  const task = await runtime.createTask({ objective: 'Main', workspace: ws, providers: ['p-hold'] });
  runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });

  // Launch MAX_SIDECARS_PER_TASK concurrent sidecars
  for (let i = 1; i <= MAX_SIDECARS_PER_TASK; i++) {
    await runtime.submitMessage(task.id, `s${i}`, `m${i}`, 'parallel');
  }
  // Next one must be rejected with SIDECAR_LIMIT and NOT leave a receipt
  await assert.rejects(() => runtime.submitMessage(task.id, 's-over', 'm-over', 'parallel'), err => err.code === 'SIDECAR_LIMIT');

  // Release first batch of sidecars and wait for them to finish
  const set3 = [...(runtime._sidecars.get(task.id) || [])];
  releaseGate();
  await Promise.all(set3.map(e => e.promise));

  // Retrying m-over must launch a real worker (NOT return duplicate:true for a worker that never ran!)
  const retry4 = await runtime.submitMessage(task.id, 's-over', 'm-over', 'parallel');
  assert.ok(!retry4.duplicate, 'retry after rejected overflow sidecar must launch a real worker, not return phantom duplicate');
  const set4 = [...(runtime._sidecars.get(task.id) || [])];
  await Promise.all(set4.map(e => e.promise));

  // Queued/steered images must not consume the 16 KiB text budget
  assert.doesNotThrow(() => checkMessageLimit([
    { id: 'img1', message: 'Check this image', attachments: [{ mediaType: 'image/png', dataUrl: 'data:image/png;base64,' + 'A'.repeat(30000) }] },
  ]));

  // accept() must reject when deferredMessages remain unapplied
  runtime.store.updateTask(task.id, c => {
    c.status = 'waiting_input';
    c.deferredMessages = [{ id: 'def-1', message: 'Unapplied deferred instruction' }];
    return c;
  });
  await assert.rejects(() => runtime.accept(task.id), err => err.code === 'PENDING_MESSAGES');
});

test('8, 9, 10. Env-scoped memory supersession, negated preferences, and missing CSV refusal guard', () => {
  // 8. Production vs staging memories must NOT supersede each other
  const prod = { scope: 'global', kind: 'convention', title: 'Production deploy', content: 'Deploy to production only after approval' };
  const staging = { scope: 'global', kind: 'convention', title: 'Staging deploy', content: 'Deploy to staging automatically on merge' };
  assert.equal(detectSupersedes(staging, prod), false, 'staging memory must not supersede production memory');

  // 9. Negated preference must NOT be inverted into a positive preference
  const mems = extractEpisodicMemories({ id: 't-neg', title: 'Prefs', objective: 'I do not always want terse answers.' }, []);
  assert.equal(mems.some(m => /always want terse answers/i.test(m.content) && !/do not always/i.test(m.content)), false,
    'negated "I do not always want terse answers" must not become "always want terse answers"');

  // 10. Request for a missing CSV must NOT be classified as a content restriction
  const missingCsv = { type: 'message', finish: 'done', text: 'I cannot calculate the revenue totals because sales.csv is missing. Please upload the CSV file.' };
  assert.equal(detectRefusal(missingCsv), null, 'missing CSV request must not be misclassified as a content restriction');
});

test('11. Steering preserves partial streamed text and thinking in persisted model.interrupted history', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b6-steer-partial-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  let callNum = 0;
  let turn1Streaming;
  const startedStreaming = new Promise(res => { turn1Streaming = res; });
  const provider = {
    id: 'p-steer', kind: 'http', available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(ctx, { signal, onDelta }) {
      callNum += 1;
      if (callNum === 1) {
        onDelta?.({ type: 'thinking', text: 'PARTIAL_REASONING_SNIPPET' });
        onDelta?.({ type: 'text', text: 'PARTIAL_TEXT_SNIPPET' });
        turn1Streaming();
        await new Promise((_, rej) => signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true }));
      }
      return { type: 'message', finish: 'done', text: 'Pivoted cleanly.' };
    },
  };
  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['p-steer', provider]]) });

  const task = await runtime.createTask({ objective: 'Initial prompt', workspace: ws, workspaceKind: 'conversation', providers: ['p-steer'], acceptance: { mode: 'owner' } });
  const runPromise = runtime.run(task.id);
  await startedStreaming;
  await runtime.submitMessage(task.id, 'Pivot to new direction', 'steer-1', 'steer');
  await runPromise;

  const interrupted = runtime.getEvents(task.id).find(e => e.type === 'model.interrupted' && e.data?.reason === 'steer_preempted');
  assert.ok(interrupted, 'steer preemption must record model.interrupted');
  assert.equal(interrupted.data.partialText, 'PARTIAL_TEXT_SNIPPET');
  assert.equal(interrupted.data.partialThinking, 'PARTIAL_REASONING_SNIPPET');
});
