import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp, realpath, chmod } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { Runtime } from '../src/runtime.mjs';
import { adoptSubagentWorktree, runSpecialistSubagent } from '../src/subagents.mjs';
import { snapshotWorkspace, applyPatchText } from '../src/broker.mjs';
import { AcpHarnessProvider } from '../src/providers-cli.mjs';

test('1. Revoking task permissions stops an already-running sidecar before its next tool dispatch', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b5-perm-revoke-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  await writeFile(path.join(ws, 'secret.txt'), 'TOP_SECRET_DATA\n');
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  let releaseTurn1;
  const turn1Started = new Promise(res => { releaseTurn1 = res; });
  let continueTurn1;
  const waitRevoke = new Promise(res => { continueTurn1 = res; });
  let turnNum = 0;
  let observedToolResult = null;

  const provider = {
    id: 'p-sidecar',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(ctx) {
      turnNum += 1;
      if (turnNum === 1) {
        releaseTurn1();
        await waitRevoke;
        return { type: 'tool', calls: [{ id: 'r1', name: 'repo.read', args: { path: 'secret.txt' } }] };
      }
      const lastTool = (ctx.history || []).findLast(e => e.type === 'tool.completed');
      observedToolResult = lastTool?.data?.result || null;
      return { type: 'message', finish: 'done', text: 'Finished.' };
    },
  };

  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['p-sidecar', provider]]) });

  const task = await runtime.createTask({
    objective: 'Main task',
    workspace: ws,
    providers: ['p-sidecar'],
    permissionRules: [{ tool: 'repo.read', action: 'allow' }],
  });

  const sc = await runtime.runParallelSidecar(task.id, 'Read secret.txt');
  await turn1Started;
  // Revoke permissions to deny all while the sidecar is already running!
  runtime.updatePermissions(task.id, [{ tool: '*', action: 'deny', reason: 'Revoked by owner' }]);
  continueTurn1();
  await sc.promise;

  assert.equal(observedToolResult?.ok, false, 'running sidecar must be blocked after permission revocation');
  assert.equal(observedToolResult?.error?.code, 'PERMISSION_DENIED');
  assert.ok(!JSON.stringify(observedToolResult).includes('TOP_SECRET_DATA'));
});

test('2. Adoption stops immediately when task is paused mid-adopt and reports partial completion accurately', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b5-adopt-pause-')));
  const parentWs = path.join(dir, 'parent');
  const worktreeWs = path.join(dir, 'worktree');
  await mkdir(parentWs);
  await mkdir(worktreeWs);
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(path.join(parentWs, 'a.txt'), 'orig-a\n');
  await writeFile(path.join(parentWs, 'b.txt'), 'orig-b\n');
  await cp(parentWs, worktreeWs, { recursive: true });
  const baselineSnapshot = await snapshotWorkspace(parentWs, { expectedRoot: parentWs });

  await writeFile(path.join(worktreeWs, 'a.txt'), 'new-a\n');
  await writeFile(path.join(worktreeWs, 'b.txt'), 'new-b\n');

  // Pause after observing the first committed file, independently of how many
  // ownership/preimage checks adoption performs while preparing that write.
  let status = 'running';
  const fakeRuntime = {
    _effectivePermissionRules: () => [],
    getTask: () => {
      if (readFileSync(path.join(parentWs, 'a.txt'), 'utf8') === 'new-a\n') status = 'paused';
      return { id: 't-pause', status, epoch: 1, workspace: parentWs, permissionRules: [] };
    },
  };

  const res = await adoptSubagentWorktree({
    runtime: fakeRuntime,
    parentTask: { id: 't-pause', workspace: parentWs, permissionRules: [] },
    session: { workerId: 'w-pause', mode: 'worktree', status: 'completed', worktreeDir: worktreeWs, baselineSnapshot },
    epoch: 1,
  });

  assert.equal(res.ok, false, 'paused adoption must not report ok:true');
  assert.equal(res.aborted, true);
  assert.equal(res.partial, true);
  assert.deepEqual(res.appliedPaths, ['a.txt']);
  assert.equal(await readFile(path.join(parentWs, 'a.txt'), 'utf8'), 'new-a\n');
  assert.equal(await readFile(path.join(parentWs, 'b.txt'), 'utf8'), 'orig-b\n', 'second file must NOT be written after pause');
});

test('3. Editing an earlier message resets the persistent ACP session and replays the edited history', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b5-acp-edit-')));
  const logFile = path.join(dir, 'acp-log.jsonl');
  const mockBin = path.join(dir, 'mock-acp-edit.mjs');
  await writeFile(mockBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let sessCount = 0;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') {
    sessCount += 1;
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'session/new', sessCount }) + '\\n');
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + sessCount, models: { currentModelId: 'm1' }, modes: { currentModeId: 'default' } } });
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map(b => b.text || '').join('\\n');
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'session/prompt', sessionId: msg.params?.sessionId, text }) + '\\n');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ack.' } } },
    });
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(mockBin, 0o755);
  const provider = new AcpHarnessProvider({
    id: 'mock-acp-edit',
    harnessId: 'mock-edit',
    label: 'Mock Edit',
    binary: mockBin,
    acpArgs: [],
    model: 'm1',
    zdrClass: 'local',
  });
  t.after(async () => { await provider.close(); await rm(dir, { recursive: true, force: true }); });

  // Turn 1: followup says "Use blue"
  await provider.turn({
    task: {
      id: 't-edit',
      objective: 'Pick a theme color',
      workspaceKind: 'conversation',
      followups: [{ id: 'f1', message: 'Use blue' }],
    },
    history: [],
  }, {});

  // Turn 2: earlier followup edited in-place from "Use blue" -> "Use green"
  await provider.turn({
    task: {
      id: 't-edit',
      objective: 'Pick a theme color',
      workspaceKind: 'conversation',
      followups: [{ id: 'f1', message: 'Use green' }],
    },
    history: [],
  }, {});

  const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const sessions = lines.filter(l => l.event === 'session/new');
  const prompts = lines.filter(l => l.event === 'session/prompt');
  assert.equal(sessions.length, 2, 'editing an earlier followup must reset the persistent ACP session');
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].text.includes('Use green'), 'replayed prompt must include edited message "Use green"');
  assert.ok(!prompts[1].text.includes('Continue and complete the objective.'), 'must not send empty continuation placeholder');
});

test('4 & 5. Parallel requests deduplicate messageId, reject conflicting reuse, and carry image attachments to worker context', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b5-parallel-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  let sidecarCalls = 0;
  let capturedAttachments = null;
  const provider = {
    id: 'p-par',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(ctx) {
      sidecarCalls += 1;
      capturedAttachments = ctx.task?.attachments || [];
      return { type: 'message', finish: 'done', text: 'Saw attachment.' };
    },
  };
  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['p-par', provider]]) });

  const task = await runtime.createTask({ objective: 'Main', workspace: ws, providers: ['p-par'] });
  // Mark task running so submitMessage takes the parallel path
  runtime.store.updateTask(task.id, c => { c.status = 'running'; return c; });

  const img = { name: 'ui.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  const r1 = await runtime.submitMessage(task.id, 'Inspect this screenshot', 'par-msg-1', 'parallel', [img]);
  assert.equal(r1.parallel, true);
  assert.ok(r1.workerId);

  // Wait for sidecar to finish
  const activeSet = runtime._sidecars.get(task.id);
  if (activeSet) await Promise.all([...activeSet].map(e => e.promise));

  // Identical retry with same messageId + attachment must return duplicate:true + same workerId and NOT launch another worker
  const r2 = await runtime.submitMessage(task.id, 'Inspect this screenshot', 'par-msg-1', 'parallel', [img]);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.workerId, r1.workerId);
  assert.equal(sidecarCalls, 1, 'duplicate parallel messageId must not launch a second worker');

  // Reusing same messageId with different text must throw MESSAGE_ID_CONFLICT
  await assert.rejects(
    () => runtime.submitMessage(task.id, 'Different parallel text', 'par-msg-1', 'parallel'),
    err => err.code === 'MESSAGE_ID_CONFLICT'
  );

  // Verify image attachment was actually carried into worker provider context
  assert.equal(capturedAttachments?.length, 1, 'parallel worker context must include the image attachment');
  assert.equal(capturedAttachments[0].mediaType, 'image/png');
});

test('6 & 7. Subagent worktree tools accept optional expectedHash and resolve multi-hunk patches against original file', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b5-subagent-patch-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  await writeFile(path.join(ws, 'swap.txt'), 'alpha\nbeta\n');
  await writeFile(path.join(ws, 'old.txt'), 'move me\n');
  await writeFile(path.join(ws, 'trash.txt'), 'delete me\n');
  let runtime;
  t.after(async () => { runtime?.close(); await rm(dir, { recursive: true, force: true }); });

  // Verify shared applyPatchText handles swap multi-hunk cleanly
  assert.equal(
    applyPatchText('alpha\nbeta\n', { edits: [{ oldText: 'alpha', newText: 'beta' }, { oldText: 'beta', newText: 'gamma' }] }),
    'beta\ngamma\n'
  );

  let step = 0;
  let toolResults = [];
  const provider = {
    id: 'p-wt',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(ctx) {
      step += 1;
      if (step === 1) {
        // Multi-hunk patch + move + delete ALL without expectedHash!
        return {
          type: 'tool',
          calls: [
            { id: 'c1', name: 'repo.patch', args: { path: 'swap.txt', edits: [{ oldText: 'alpha', newText: 'beta' }, { oldText: 'beta', newText: 'gamma' }] } },
            { id: 'c2', name: 'repo.move', args: { from: 'old.txt', to: 'moved.txt' } },
            { id: 'c3', name: 'repo.delete', args: { path: 'trash.txt' } },
          ],
        };
      }
      toolResults = (ctx.history || []).filter(e => e.type === 'tool.completed').map(e => e.data?.result);
      return { type: 'message', finish: 'done', text: 'All worktree edits applied.' };
    },
  };

  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['p-wt', provider]]) });
  const task = await runtime.createTask({ objective: 'Worktree ops', workspace: ws, providers: ['p-wt'] });

  const { result, session } = await runSpecialistSubagent({
    runtime,
    parentTask: task,
    role: 'builder',
    mode: 'worktree',
    prompt: 'Apply edits',
    retainSession: true,
  });
  t.after(() => rm(session.worktreeDir, { recursive: true, force: true }).catch(() => {}));

  assert.equal(result.ok, true);
  assert.equal(toolResults.length, 3);
  for (const r of toolResults) assert.equal(r.ok, true, `expected worktree tool success, got ${JSON.stringify(r)}`);
  assert.equal(await readFile(path.join(session.worktreeDir, 'swap.txt'), 'utf8'), 'beta\ngamma\n');
  assert.equal(await readFile(path.join(session.worktreeDir, 'moved.txt'), 'utf8'), 'move me\n');
  await assert.rejects(readFile(path.join(session.worktreeDir, 'trash.txt')));
});
