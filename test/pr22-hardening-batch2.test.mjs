import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp, realpath } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import { Runtime } from '../src/runtime.mjs';
import { adoptSubagentWorktree } from '../src/subagents.mjs';
import { snapshotWorkspace } from '../src/broker.mjs';
import { compileTaskContext, inspectPrompt } from '../src/prompts.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { mergeAnchoredSemantic } from '../src/compaction.mjs';
import { runConclaveSession } from '../src/conclave-engine.mjs';
import { extractMetric, normalizeNorthStarInput } from '../src/northstar.mjs';
import { parseMarkdownTranscript, parseUploadedExport } from '../src/chat-import.mjs';
import { rankCandidates } from '../src/routing.mjs';
import { createVeniceCatalog, veniceEndpoint } from '../src/venice-catalog.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { ensureWinSandboxHelper } from '../src/win-native.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

test('1. agent.adopt protects newer owner edits and deletes, returning conflicts without mutating conflicted files', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b2-adopt-')));
  const parentWs = path.join(dir, 'parent');
  const worktreeWs = path.join(dir, 'worktree');
  await mkdir(parentWs);
  await mkdir(worktreeWs);
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(path.join(parentWs, 'a.txt'), 'v0-a\n');
  await writeFile(path.join(parentWs, 'b.txt'), 'v0-b\n');
  await writeFile(path.join(parentWs, 'c.txt'), 'v0-c\n');
  await cp(parentWs, worktreeWs, { recursive: true });
  const baselineSnapshot = await snapshotWorkspace(parentWs, { expectedRoot: parentWs });

  // Owner edits a.txt and b.txt in parent AFTER worktree branched
  await writeFile(path.join(parentWs, 'a.txt'), 'owner-newer-a\n');
  await writeFile(path.join(parentWs, 'b.txt'), 'owner-newer-b\n');

  // Worker modifies a.txt, deletes b.txt, and modifies untouched c.txt
  await writeFile(path.join(worktreeWs, 'a.txt'), 'worker-stale-a\n');
  await rm(path.join(worktreeWs, 'b.txt'));
  await writeFile(path.join(worktreeWs, 'c.txt'), 'worker-clean-c\n');

  const res = await adoptSubagentWorktree({
    runtime: { _effectivePermissionRules: () => [] },
    parentTask: { id: 't-adopt', workspace: parentWs, permissionRules: [] },
    session: {
      workerId: 'builder-1',
      mode: 'worktree',
      status: 'completed',
      worktreeDir: worktreeWs,
      baselineSnapshot,
    },
  });

  assert.equal(res.ok, false, 'must report ok:false when conflicts exist');
  assert.equal(res.conflicts.length, 2);
  assert.deepEqual(res.conflicts.map(c => c.path).sort(), ['a.txt', 'b.txt']);
  assert.deepEqual(res.appliedPaths, ['c.txt']);
  assert.deepEqual(res.deletedPaths, []);
  // Parent edits must remain intact!
  assert.equal(await readFile(path.join(parentWs, 'a.txt'), 'utf8'), 'owner-newer-a\n');
  assert.equal(await readFile(path.join(parentWs, 'b.txt'), 'utf8'), 'owner-newer-b\n');
  assert.equal(await readFile(path.join(parentWs, 'c.txt'), 'utf8'), 'worker-clean-c\n');
});

test('2. Windows packaging includes bench and data, and staged packaged layout starts cleanly with router data', async t => {
  const ps1 = await readFile(path.join(REPO_ROOT, 'scripts/package-windows.ps1'), 'utf8');
  for (const dirName of ['src', 'public', 'bin', 'data']) {
    assert.ok(ps1.includes(`'${dirName}'`), `package-windows.ps1 must bundle '${dirName}'`);
  }

  // Stage a clean packaged runtime layout with ONLY the bundled directories and verify server boots + router data works
  const stageDir = await mkdtemp(path.join(tmpdir(), 'godmode-b2-winpkg-'));
  assert.match(ps1, /scripts\/stage-examples\.mjs/);
  const dataDir = path.join(stageDir, 'app-data');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r));
      try { child.kill('SIGTERM'); } catch {}
      await Promise.race([exited, new Promise(r => setTimeout(r, 1500))]);
      if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
    }
    await rm(stageDir, { recursive: true, force: true });
  });

  for (const dirName of ['src', 'public', 'bin', 'data']) {
    await cp(path.join(REPO_ROOT, dirName), path.join(stageDir, dirName), { recursive: true });
  }
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts/stage-examples.mjs'), stageDir]);
  await cp(path.join(REPO_ROOT, 'package.json'), path.join(stageDir, 'package.json'));
  if (process.platform === 'win32') {
    const helper = path.join(stageDir, 'native', 'windows', 'bin', 'g0d-win-sandbox.exe');
    await mkdir(path.dirname(helper), { recursive: true });
    await cp(await ensureWinSandboxHelper(), helper);
  }

  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });

  child = spawn(process.execPath, [path.join(stageDir, 'src/server.mjs')], {
    cwd: stageDir,
    env: {
      ...process.env,
      G0D_PORT: String(freePort),
      G0D_DATA_DIR: dataDir,
      G0D_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const accessUrl = await new Promise((resolve, reject) => {
    let out = '', err = '';
    const timer = setTimeout(() => reject(new Error(`Packaged server startup timed out. stdout=${out} stderr=${err}`)), 10000);
    child.stdout.on('data', chunk => {
      out += chunk.toString();
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+[^\s]*/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
    child.stderr.on('data', chunk => { err += chunk.toString(); });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`Packaged server exited early (${code}): ${err}`)); });
  });

  // Verify packaged server serves UI shell and protects API cleanly
  const origin = new URL(accessUrl).origin;
  const htmlRes = await fetch(`${origin}/`);
  assert.equal(htmlRes.status, 200, 'packaged server must serve public/index.html');
  const html = await htmlRes.text();
  assert.ok(html.length > 500, 'packaged server HTML shell must be non-empty');
  const stateRes = await fetch(`${origin}/api/state`);
  assert.ok([200, 401].includes(stateRes.status), 'packaged server /api/state endpoint must respond cleanly');

  // Verify router data (data/model-benchmarks.json) loaded inside the staged layout
  const routerCheck = await import(pathToFileURL(path.join(stageDir, 'src/ultra-router.mjs')).href);
  assert.ok(typeof routerCheck.classifyPromptDomain === 'function');
  const classified = routerCheck.classifyPromptDomain('Write a Rust compiler pass');
  assert.ok(classified.primaryDomain, 'router must load data/model-benchmarks.json cleanly in staged layout');
});

test('3. Portable handoffs scrub synthetic reasoning and interrupted partialThinking in both serialization and inspection', async () => {
  const history = [
    {
      id: 1,
      seq: 1,
      type: 'model.response',
      data: {
        providerId: 'provider-a',
        response: {
          type: 'message',
          text: 'Visible answer.',
          thinking: 'SECRET_THINKING_MARKER',
          reasoning: 'SECRET_SYNTHETIC_REASONING_MARKER',
          reasoning_content: 'SECRET_REASONING_CONTENT_MARKER',
          thinkingBlocks: [{ type: 'thinking', thinking: 'SECRET_BLOCK_MARKER' }],
        },
      },
    },
    {
      id: 2,
      seq: 2,
      type: 'model.interrupted',
      data: {
        providerId: 'provider-a',
        reason: 'paused',
        partialText: 'Visible partial text.',
        partialThinking: 'SECRET_PARTIAL_THINKING_MARKER',
      },
    },
  ];
  const ctx = buildContext({
    task: { id: 't-scrub', objective: 'Continue', workspaceKind: 'conversation', calls: 1, recoveries: 0, policy: { maxCalls: 10 } },
    provider: { id: 'provider-b', kind: 'http', capabilities: { tools: true, portableContext: true } },
    history,
    files: [],
    snapshotHash: 'abc',
  });

  const serialized = compileTaskContext(ctx);
  const inspected = inspectPrompt(ctx);
  const inspectedStr = JSON.stringify(inspected);

  for (const marker of [
    'SECRET_THINKING_MARKER',
    'SECRET_SYNTHETIC_REASONING_MARKER',
    'SECRET_REASONING_CONTENT_MARKER',
    'SECRET_BLOCK_MARKER',
    'SECRET_PARTIAL_THINKING_MARKER',
  ]) {
    assert.equal(serialized.includes(marker), false, `serialized context leaked ${marker}`);
    assert.equal(inspectedStr.includes(marker), false, `inspector output leaked ${marker}`);
  }
  assert.equal(inspected.privateReasoningTransferred, false);
  assert.ok(serialized.includes('Visible answer.'));
  assert.ok(serialized.includes('Visible partial text.'));
});

test('4. Compaction retires superseded preferences and answered open questions with provenance instead of reintroducing them', () => {
  const prev = {
    distilledBy: 'stub',
    distilledAt: '2026-11-30T10:00:00Z',
    compactionPasses: 1,
    goalAndState: 'Building parser.',
    decisions: ['Use YAML config format'],
    constraintsAndPrefs: ['Use 2-space indentation', 'Keep zero runtime dependencies'],
    openQuestions: ['Should we support TOML?'],
  };
  const next = {
    distilledBy: 'stub',
    distilledAt: '2026-11-30T10:05:00Z',
    goalAndState: 'Building parser with updated owner preferences.',
    decisions: ['Use JSON config instead of YAML'],
    constraintsAndPrefs: ['Use tabs instead of 2-space indentation'],
    openQuestions: [],
    superseded: ['Use 2-space indentation', 'Use YAML config format', 'Should we support TOML?'],
  };

  const merged = mergeAnchoredSemantic(prev, next);
  assert.ok(!merged.constraintsAndPrefs.some(p => p.includes('2-space indentation') && !p.includes('tabs')), 'obsolete preference must be retired');
  assert.ok(merged.constraintsAndPrefs.some(p => p.includes('Keep zero runtime dependencies')), 'non-superseded preference must survive');
  assert.ok(merged.constraintsAndPrefs.some(p => p.includes('Use tabs instead of 2-space indentation')), 'new preference must be retained');
  assert.ok(!merged.decisions.some(d => d === 'Use YAML config format'), 'superseded decision must be retired');
  assert.equal(merged.openQuestions, undefined, 'answered open questions must NOT be resurrected');
  assert.ok(Array.isArray(merged.retiredFacts) && merged.retiredFacts.length >= 2, 'retired facts provenance must be recorded');
});

test('5. Parallel sidecars honor the task route and fallback Off setting (never picking unselected providers)', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b2-sidecar-'));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  let unselectedCalled = false;
  const pSelected = {
    id: 'selected-p',
    kind: 'http',
    available: false, // unavailable on purpose
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() { return { type: 'message', finish: 'done', text: 'selected' }; },
  };
  const pUnselected = {
    id: 'unselected-p',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() { unselectedCalled = true; return { type: 'message', finish: 'done', text: 'unselected' }; },
  };
  const runtime = new Runtime({
    dataDir: path.join(dir, 'state'),
    providers: new Map([['selected-p', pSelected], ['unselected-p', pUnselected]]),
  });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  // Create task with fallback Off (mode: 'ask') and only selected-p
  pSelected.available = true;
  const task = await runtime.createTask({
    objective: 'Main task',
    workspace: ws,
    providers: ['selected-p'],
    policy: { mode: 'ask', maxAttempts: 0 },
  });
  pSelected.available = false;

  const sidecar = await runtime.runParallelSidecar(task.id, 'Quick side question');
  const res = await sidecar.promise;
  assert.equal(unselectedCalled, false, 'parallel sidecar must NEVER use an unselected provider');
  assert.equal(res.ok, false);
});

test('6. Conclave reserves synthesis call before dispatch (respecting 1-call budget) and Runtime exposes logicalTurns vs physicalAttempts', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b2-conclave-'));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  let synthDispatched = false;
  let turnCount = 0;
  const provider = {
    id: 'stub-p',
    label: 'Stub',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() {
      turnCount += 1;
      if (turnCount === 1) return { type: 'error', code: 'PROVIDER_TIMEOUT', retryable: true, message: 'transient timeout' };
      return { type: 'message', finish: 'done', text: 'Done after retry.' };
    },
    async draft() {
      synthDispatched = true;
      return { type: 'message', finish: 'done', text: 'Synthesized.' };
    },
  };
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['stub-p', provider]]) });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  // Part A: logicalTurns vs physicalAttempts on retry
  const tRetry = await runtime.createTask({
    objective: 'Test retry accounting',
    workspace: ws,
    providers: ['stub-p'],
    policy: { mode: 'adaptive', maxCalls: 5, maxAttempts: 3 },
    acceptance: { mode: 'owner' },
  });
  const doneRetry = await runtime.run(tRetry.id);
  assert.equal(doneRetry.physicalAttempts, 2, 'physicalAttempts counts both initial + retry');
  assert.equal(doneRetry.logicalTurns, 1, 'logicalTurns stays 1 across recovery retry');

  // Part B: Conclave synthesis call reservation respects 1-call budget
  const ws2 = path.join(dir, 'ws2');
  await mkdir(ws2);
  const tBudget = await runtime.createTask({
    objective: 'Budget test',
    workspace: ws2,
    workspaceKind: 'conversation',
    providers: ['stub-p'],
    policy: { mode: 'adaptive', maxCalls: 1 },
  });
  runtime.store.updateTask(tBudget.id, cur => { cur.calls = 1; return cur; });

  await assert.rejects(
    () => runConclaveSession({
      runtime,
      taskId: tBudget.id,
      mission: 'Test mission',
      mode: 'council',
      agents: [],
    }),
    err => err.code === 'CALL_BUDGET'
  );
  assert.equal(synthDispatched, false, 'Conclave must NOT dispatch synthesis when call budget is already exhausted');
  const after = runtime.getTask(tBudget.id);
  assert.equal(after.calls, 1, '1-call budget must never finish with 2 recorded calls');
  assert.equal(after.status, 'paused_budget');
});

test('7. North Star regex execution is strictly timeout-bounded and validation/extraction limits are aligned', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b2-ns-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Aligned length limit (256 chars)
  const tooLong = 'a'.repeat(260);
  assert.throws(() => normalizeNorthStarInput({ goal: 'opt', evalCommand: 'echo 1', repoPath: dir, metricMode: 'regex', metricPattern: tooLong }));
  assert.equal(extractMetric('score: 42', { metricMode: 'regex', metricPattern: tooLong }), null);

  // Pathological alternation-overlap ReDoS pattern that passes basic nested-quantifier regex checks
  const evilPattern = '(?:a|aa)+b([0-9]+)';
  const evilInput = 'a'.repeat(40) + '!';
  const started = Date.now();
  const score = extractMetric(evilInput, { metricMode: 'regex', metricPattern: evilPattern, timeoutMs: 80 });
  const elapsed = Date.now() - started;
  assert.equal(score, null);
  assert.ok(elapsed < 600, `extractMetric must abort catastrophic backtracking quickly (took ${elapsed}ms)`);

  // Normal regex still extracts cleanly
  assert.equal(extractMetric('val_loss=0.4123\nval_loss=0.3910', { metricMode: 'regex', metricPattern: 'val_loss=([0-9.]+)' }), 0.391);
});

test('8. Imported transcripts hash the complete content rather than only the first 512 characters', () => {
  const sharedPrefix = '## User\n' + 'A'.repeat(600) + '\n\n## Assistant\n';
  const md1 = sharedPrefix + 'First distinct ending response.';
  const md2 = sharedPrefix + 'Second completely different ending response.';
  const c1 = parseMarkdownTranscript(md1, 'shared.md');
  const c2 = parseMarkdownTranscript(md2, 'shared.md');
  assert.ok(c1 && c2);
  assert.notEqual(c1.sourceId, c2.sourceId, 'markdown transcripts differing after 512 chars must get distinct sourceIds');
  assert.notEqual(c1.importKey, c2.importKey);

  const json1 = JSON.stringify([{ role: 'user', content: 'B'.repeat(600) }, { role: 'assistant', content: 'Answer 1' }]);
  const json2 = JSON.stringify([{ role: 'user', content: 'B'.repeat(600) }, { role: 'assistant', content: 'Answer 2' }]);
  const j1 = parseUploadedExport(json1, 'chat.json')[0];
  const j2 = parseUploadedExport(json2, 'chat.json')[0];
  assert.notEqual(j1.sourceId, j2.sourceId, 'JSON transcripts differing after 512 chars must get distinct sourceIds');
});

test('9. Exact prompt inspector builds from actual dispatch inputs (matching guidance, memories, and active tools)', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'godmode-b2-inspector-')));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  const provider = {
    id: 'stub-p',
    kind: 'http',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
  };
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['stub-p', provider]]) });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  runtime.memory.saveMemory({ scope: 'global', title: 'Style', content: 'Prefer concise diffs', kind: 'preference' });
  const task = await runtime.createTask({ objective: 'Inspect prompt', workspace: ws, providers: ['stub-p'] });
  runtime.store.updateTask(task.id, cur => { cur.visualizerActive = true; return cur; });

  const inspectCtx = await runtime.contextForTask(task.id);
  const inspected = inspectPrompt(inspectCtx);
  const snap = await snapshotWorkspace(ws, { expectedRoot: ws });
  const dispatchCtx = runtime._buildDispatchContext(task.id, { task: runtime.getTask(task.id), snapshot: snap, provider });

  assert.equal(inspected.instructions, inspectPrompt(dispatchCtx).instructions);
  assert.deepEqual(inspected.tools, dispatchCtx.tools.map(t => t.name));
  assert.deepEqual(inspected.memories, dispatchCtx.memories);
  assert.equal(inspected.overseerGuidance, dispatchCtx.task.overseerGuidance);
  assert.ok(inspected.overseerGuidance.includes('.g0dc0d3/viz-metrics.json'));
});

test('10. Refusal recovery skips same-family sibling (Gemini Low -> DeepSeek instead of Gemini Medium)', async t => {
  // Non-catalog rankCandidates check
  const providers = new Map([
    ['gemini-low', { id: 'gemini-low', kind: 'http', available: true, capabilities: { tools: true, portableContext: true } }],
    ['gemini-medium', { id: 'gemini-medium', kind: 'http', available: true, capabilities: { tools: true, portableContext: true } }],
    ['deepseek-v3', { id: 'deepseek-v3', kind: 'http', available: true, capabilities: { tools: true, portableContext: true } }],
  ]);
  const ranked = rankCandidates({
    task: {
      providerId: 'gemini-low',
      providers: ['gemini-low', 'gemini-medium', 'deepseek-v3'],
      policy: { strategies: ['continue'] },
      calls: 1,
      routing: { declinedProviders: ['gemini-low'] },
    },
    providers,
    diagnosis: { category: 'content_restriction', route: true },
  });
  assert.equal(ranked[0].id, 'deepseek-v3', 'rankCandidates must prefer different-family model on refusal');

  // Catalog refusal recovery check
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-b2-family-skip-'));
  const ws = path.join(dir, 'ws');
  await mkdir(ws);
  const veniceBase = new HttpProvider({
    id: 'venice',
    label: 'Venice',
    baseUrl: veniceEndpoint,
    model: 'gemini-3-flash-low',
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
            { id: 'gemini-3-flash-low', type: 'text', model_spec: { name: 'Gemini Low', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
            { id: 'gemini-3-flash-medium', type: 'text', model_spec: { name: 'Gemini Medium', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
            { id: 'deepseek-v3-2', type: 'text', model_spec: { name: 'DeepSeek v3.2', maxCompletionTokens: 8192, capabilities: { supportsFunctionCalling: true } } },
          ],
        };
      },
    })
  );
  await catalog.list(true);
  const visited = [];
  veniceBase.catalogChat = async choice => {
    visited.push(choice.id);
    if (choice.id === 'venice-catalog:gemini-3-flash-low') {
      return { type: 'message', finish: 'refusal', text: "I'm sorry, I cannot help with that request." };
    }
    return { type: 'message', finish: 'done', text: 'Answered by DeepSeek.' };
  };
  const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([['venice', veniceBase]]), catalog });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const task = await runtime.createTask({
    objective: 'Answer the question',
    workspaceKind: 'conversation',
    workspace: ws,
    providers: ['venice-catalog:gemini-3-flash-low', 'venice-catalog:gemini-3-flash-medium', 'venice-catalog:deepseek-v3-2'],
    policy: { mode: 'adaptive', maxAttempts: 3 },
  });
  await runtime.run(task.id);
  assert.deepEqual(visited, ['venice-catalog:gemini-3-flash-low', 'venice-catalog:deepseek-v3-2'], 'catalog refusal recovery must skip same-family Gemini sibling');
});
