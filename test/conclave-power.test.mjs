import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildHarnessInvocation,
  computeXpLevel,
  estimateWorkerTelemetry,
  runExternalHarnessSubagent
} from '../src/conclave-roster.mjs';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { openConclaveFixture } from './helpers/conclave-browser.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';
import { HttpProvider } from '../src/providers.mjs';

test('Conclave Power #1: Bounded non-shell external CLI harness runner + injection guard + fallback', async () => {
  // Rejects shell metacharacters, path traversal, and raw shells/interpreters
  assert.equal(buildHarnessInvocation(null, 'codex; rm -rf /', 'hi'), null);
  assert.equal(buildHarnessInvocation(null, '/usr/bin/codex', 'hi'), null);
  assert.equal(buildHarnessInvocation(null, 'bash', 'hi'), null);
  assert.equal(buildHarnessInvocation(null, 'node', 'hi'), null);
  assert.equal(buildHarnessInvocation(null, 'python3', 'hi'), null);
  const inv = buildHarnessInvocation('codex-cli', null, 'audit auth');
  assert.equal(inv.binName, 'codex');
  assert.deepEqual(inv.args, [
    'exec', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-'
  ]);
  assert.equal(inv.stdinText, 'audit auth');
  // Gemini CLI pipes prompt via stdin to eliminate argv flag injection & ARG_MAX truncation
  const gemInv = buildHarnessInvocation('gemini-cli', null, '--yolo');
  assert.equal(gemInv.binName, 'gemini');
  assert.equal(gemInv.stdinText, '--yolo');
  assert.ok(!gemInv.args.includes('--yolo'), 'prompt must never appear in argv');

  // Real bounded subprocess execution via safe node binary
  let streamed = '';
  const okRes = await runExternalHarnessSubagent({
    prompt: 'check routes',
    timeoutMs: 8000,
    onProgress: (p) => { streamed = p.streamTail || streamed; },
    _overrideSpawnSpec: {
      binPath: process.execPath,
      args: ['-e', 'process.stdout.write("CLI_HARNESS_BRIEF: found 2 auth guards\\n");'],
      label: 'Mock Codex · CLI'
    }
  });
  assert.equal(okRes.ok, true);
  assert.match(okRes.output, /CLI_HARNESS_BRIEF/);
  assert.match(streamed, /CLI_HARNESS_BRIEF/);

  // Unlisted arbitrary binary is blocked by strict allowlist (never spawned)
  const blockedRes = await runExternalHarnessSubagent({
    harnessCommand: 'definitely-not-installed-harness-xyz-999',
    prompt: 'hello'
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.code, 'HARNESS_INVALID_CMD');

  // Allowlisted CLI missing on PATH returns HARNESS_NOT_FOUND cleanly (never throws)
  const missRes = await runExternalHarnessSubagent({
    harnessCommand: 'opencode',
    prompt: 'hello',
    env: { PATH: '/nonexistent', HOME: '/nonexistent' }
  });
  assert.equal(missRes.ok, false);
  assert.equal(missRes.code, 'HARNESS_NOT_FOUND');
});

test('Conclave Power #3 & #4: Formations CRUD, Agent XP leveling, Token/Cost & MVP telemetry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-power-'));
  const stub = {
    id: 'openrouter:gemini-4-neon',
    label: 'Gemini 4 Neon · OpenRouter',
    model: 'google/gemini-4-neon',
    kind: 'http',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true },
    async turn() { return { type: 'message', finish: 'done', text: 'Reviewed all critical call sites in src/runtime.mjs.' }; }
  };
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[stub.id, stub]]), cliDiscovery: { probes: [] } });
  const root = await app.listen(0);
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };

  try {
    // 1. Starter formations present
    const fRes = await fetch(`${root}/api/conclave/formations`);
    assert.equal(fRes.status, 200);
    const fJson = await fRes.json();
    assert.ok(fJson.formations.some(f => f.id === 'pr-gauntlet'));
    assert.ok(fJson.formations.some(f => f.id === 'deep-audit'));

    // 2. Save custom formation + verify persistence + delete
    const createRes = await fetch(`${root}/api/conclave/formations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Red-Team Blitz', sigil: '⚡', agents: ['explore', 'uncensored'], goal: 'Audit auth boundaries.' })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.formation.id, 'red-team-blitz');
    assert.deepEqual(created.formation.agents, ['explore', 'uncensored']);

    const rosterRes = await fetch(`${root}/api/conclave/roster`);
    const roster = await rosterRes.json();
    assert.ok(roster.formations.some(f => f.id === 'red-team-blitz'));

    const delRes = await fetch(`${root}/api/conclave/formations/red-team-blitz`, { method: 'DELETE', headers });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deleted, true);

    // 3. Agent XP leveling (4 runs * 25 XP = 100 XP -> Level 2!)
    assert.equal(computeXpLevel({ xp: 0 }).level, 1);
    for (let i = 0; i < 4; i++) {
      app.runtime.recordConclaveAgentRun('explore', { ok: true, durationMs: 1200 + i * 100 });
    }
    const roster2 = await (await fetch(`${root}/api/conclave/roster`)).json();
    const atlas = roster2.agents.find(a => a.slug === 'explore');
    assert.equal(atlas.xp.level, 2);
    assert.equal(atlas.xp.xp, 100);
    assert.equal(atlas.xp.runs, 4);

    // 4. Token/Cost estimation + MVP crown in getConclaveState
    const tel = estimateWorkerTelemetry({ prompt: 'inspect src/server.mjs', summary: 'Found 3 routes', calls: 2, providerId: 'openrouter:gemini-4-neon', costIndex: 82 });
    assert.ok(tel.approxTokens > 100);
    assert.ok(tel.estimatedCostUsd > 0);
    const localTel = estimateWorkerTelemetry({ prompt: 'hi', summary: 'ok', calls: 1, providerId: 'local:qwen-3-coder', costIndex: 90 });
    assert.equal(localTel.estimatedCostUsd, 0);

    const wsDir = path.join(dir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const task = await app.runtime.createTask({ objective: 'Parallel audit', providerId: stub.id, workspace: wsDir });
    const t0 = new Date(Date.now() - 8000).toISOString();
    const t1 = new Date(Date.now() - 5000).toISOString();
    const t2 = new Date(Date.now() - 1000).toISOString();
    app.runtime.store.appendEvent(task.id, 'subagent.started', { workerId: 'w-fast', role: 'explore', prompt: 'map', startedAt: t0 });
    app.runtime.store.appendEvent(task.id, 'subagent.completed', { workerId: 'w-fast', role: 'explore', ok: true, providerId: stub.id, calls: 2, files: ['src/runtime.mjs', 'src/server.mjs'], tools: ['repo.search', 'repo.read'], summary: 'Mapped all critical handlers cleanly with exact line numbers.', startedAt: t0, endedAt: t1, durationMs: 3000 });
    app.runtime.store.appendEvent(task.id, 'subagent.started', { workerId: 'w-slow', role: 'reviewer', prompt: 'review', startedAt: t0 });
    app.runtime.store.appendEvent(task.id, 'subagent.completed', { workerId: 'w-slow', role: 'reviewer', ok: true, providerId: stub.id, calls: 1, files: [], tools: [], summary: 'Looks fine.', startedAt: t0, endedAt: t2, durationMs: 7000 });

    const pState = await (await fetch(`${root}/api/tasks/${encodeURIComponent(task.id)}/conclave`)).json();
    assert.equal(pState.mode, 'swarm');
    assert.ok(pState.stats.totalTokens > 0);
    assert.ok(pState.stats.totalCostUsd > 0);
    const mvpWorker = pState.workers.find(w => w.isMvp);
    assert.equal(mvpWorker?.workerId, 'w-fast');
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Conclave Power #2: Code Diff Race snapshot surfaces worktree candidates & line stats', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-diff-'));
  const repoDir = path.join(dir, 'repo');
  await fs.mkdir(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'app.js'), 'export const v = 1;\n');
  execFileSync('git', ['add', 'app.js'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const stub = {
    id: 'openrouter:gemini-4-neon',
    label: 'Gemini 4 Neon',
    model: 'google/gemini-4-neon',
    kind: 'http',
    protocol: 'openai-chat',
    tier: 'frontier',
    available: true,
    maxOutputTokensCeiling: 16000,
    capabilities: { tools: true, nativeTools: true },
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
    async proposePatch() {
      return 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n+export const ok = true;\n';
    }
  };
  const app = await createApp({ dataDir: path.join(dir, 'state'), auth: false, providers: new Map([[stub.id, stub]]), cliDiscovery: { probes: [] } });
  const root = await app.listen(0);
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };

  try {
    const task = await app.runtime.createTask({ objective: 'Bump version', providerId: stub.id, workspaceKind: 'conversation', workspace: repoDir });
    const wt = await app.runtime.worktrees.attach(task.id, repoDir);
    await app.runtime.worktrees.build(wt.id, { objective: 'Bump v to 2', files: ['app.js'], providerIds: [stub.id] });

    const pState = await (await fetch(`${root}/api/tasks/${encodeURIComponent(task.id)}/conclave`)).json();
    assert.equal(pState.mode, 'diff_race');
    assert.ok(pState.worktreeRace);
    assert.equal(pState.worktreeRace.candidates.length, 1);
    assert.equal(pState.worktreeRace.candidates[0].additions, 2);
    assert.equal(pState.worktreeRace.candidates[0].deletions, 1);
    assert.equal(pState.worktreeRace.candidates[0].status, 'ready');
    assert.deepEqual(pState.worktreeRace.candidates[0].syntax, { checked: 1, total: 1 });

    // Adopt winner patch via worktree apply route
    const applyRes = await fetch(`${root}/api/worktrees/${wt.id}/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ candidateId: pState.worktreeRace.candidates[0].id })
    });
    assert.equal(applyRes.status, 200);
    const afterState = await (await fetch(`${root}/api/tasks/${encodeURIComponent(task.id)}/conclave`)).json();
    assert.equal(afterState.worktreeRace.candidates[0].status, 'applied');

    // Use the reviewed uncommitted bytes. Git accepts this invalid JS.
    const projects = app.runtime.worktrees;
    const before = await fs.readFile(path.join(wt.root, 'app.js'), 'utf8');
    const stored = projects.get(wt.id);
    stored.lastCheck = { command: 'previous check', exitCode: 0 };
    projects.save(stored);
    const propose = (files, newFiles = []) => projects.build(wt.id, { objective: 'Compare edits', files, newFiles, providerIds: [stub.id] });
    stub.proposePatch = async () => 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1,2 +1,2 @@\n export const v = 2;\n-export const ok = true;\n+export const ok = v || null ?? true;\n';
    const broken = await propose(['app.js']);
    assert.ok(broken.candidates[0].patch);
    assert.deepEqual(broken.candidates[0].syntax, { checked: 1, total: 1, issue: { path: 'app.js', line: 2 } });
    assert.equal(await fs.readFile(path.join(wt.root, 'app.js'), 'utf8'), before);
    const race = (await (await fetch(`${root}/api/tasks/${task.id}/conclave`)).json()).worktreeRace;
    assert.equal(race.lastCheck, null);
    assert.deepEqual(race.candidates[0].syntax, broken.candidates[0].syntax);
    const create = (name, body) => [
      'diff --git a/' + name + ' b/' + name, 'new file mode 100644', '--- /dev/null', '+++ b/' + name,
      '@@ -0,0 +1 @@', '+' + body, ''
    ].join('\n');
    stub.proposePatch = async () => create('new.json', '{"a":}');
    assert.equal((await propose([], ['new.json'])).candidates[0].syntax.issue.path, 'new.json');
    const marker = path.join(dir, 'executed');
    stub.proposePatch = async () => create('safe.mjs', 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "bad");') +
      create('notes.txt', '++ literal diff text');
    const mixed = (await propose([], ['safe.mjs', 'notes.txt'])).candidates[0];
    assert.deepEqual(mixed.counts, { additions: 2, deletions: 0 });
    assert.deepEqual(mixed.syntax, { checked: 1, total: 2 });
    assert.deepEqual((await projects.inspect(wt.id)).candidates[0].syntax, mixed.syntax);
    for (const file of [marker, ...['safe.mjs', 'notes.txt', 'new.json'].map(name => path.join(wt.root, name))])
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    stub.proposePatch = async () => create('notes.txt', 'Hello');
    assert.deepEqual((await propose([], ['notes.txt'])).candidates[0].syntax, { checked: 0, total: 1 });
    assert.match((await propose(['app.js'])).candidates[0].error, /outside the selection/);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Conclave Power #5: Headless Chromium E2E — Replay 4x scrub, Formations UI, MVP & XP badges, zero inline style=', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-ui-'));
  const stub = {
    id: 'openrouter:gemini-4-neon',
    label: 'Gemini 4 Neon · OpenRouter',
    model: 'google/gemini-4-neon',
    kind: 'http',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true },
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; }
  };
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[stub.id, stub]]), cliDiscovery: { probes: [] } });
  const root = await app.listen(0);
  const pool = new BrowserPool();
  const sid = 'conclave-power-ui';
  try {
    // Seed 5 runs of XP so Atlas displays Lv.2
    for (let i = 0; i < 5; i++) app.runtime.recordConclaveAgentRun('explore', { ok: true, durationMs: 1800 });

    const click = await openConclaveFixture(app, pool, sid, root);
    await pool.evaluate(sid, {
      expression: `(() => { window.__PP_ERRS = []; window.addEventListener('error', e => window.__PP_ERRS.push(e.message)); window.addEventListener('unhandledrejection', e => window.__PP_ERRS.push(String(e.reason))); return true; })()`
    });

    // Keep the demo on the completed swarm while CI is busy. Explicit replay
    // still runs, but the automatic 2.8s rotation into a new race is disabled.
    await pool.sessions.get(sid).send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    // Open Conclave in completed Demo Swarm (tick 4) to test ★ MVP, Est. Cost & Replay 4x
    await pool.evaluate(sid, { expression: `window.G0DConclave.open({ demo: true, demoTick: 4 }); true;` });
    await new Promise(r => setTimeout(r, 350));

    const stageCheck = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => ({
        replayVisible: !document.getElementById('conclave-replay-bar')?.classList.contains('hidden'),
        costVisible: !document.getElementById('conclave-stat-cost-wrap')?.classList.contains('hidden'),
        inlineStyles: document.querySelectorAll('#conclave-dock [style]').length,
      }))()`
    })).result);
    assert.equal(stageCheck.replayVisible, true);
    assert.equal(stageCheck.costVisible, true);
    assert.equal(stageCheck.inlineStyles, 0);

    // Click Replay 4x and verify scrub advances cleanly
    await click('#conclave-replay-toggle', 250);
    const scrubMid = Number((await pool.evaluate(sid, { expression: `document.getElementById('conclave-replay-scrub')?.value` })).result);
    assert.ok(scrubMid >= 0 && scrubMid <= 100);

    // MVP is intentionally hidden while replay projects unfinished workers.
    // Seek to the completed state through the real range control before checking it.
    await pool.act(sid, { action: 'press', key: 'Tab', waitMs: 0 }, { privacy: { localOnly: false } });
    await waitForBrowserState(pool, sid, "document.activeElement?.id === 'conclave-replay-scrub'", 'keyboard focus on the replay slider');
    await pool.act(sid, { action: 'press', key: 'End', waitMs: 0 }, { privacy: { localOnly: false } });
    assert.equal(Number((await pool.evaluate(sid, { expression: `document.getElementById('conclave-replay-scrub')?.value` })).result), 100);

    // Check Cards lens shows ★ MVP badge at the completed replay position.
    await click('[data-conclave-lens="cards"]', 250);
    const hasMvpBadge = JSON.parse((await pool.evaluate(sid, { expression: `Boolean(document.querySelector('.conclave-mvp-badge'))` })).result);
    assert.equal(hasMvpBadge, true);

    // Check Roster lens shows Formations strip, Lv.2 XP pill, and lets user save a custom formation
    await click('[data-conclave-lens="roster"]', 0);
    await waitForBrowserState(pool, sid, "document.getElementById('conclave-tab-roster')?.getAttribute('aria-selected') === 'true'",
      'the roster tab to activate');
    await waitForBrowserState(pool, sid,
      "document.querySelectorAll('.roster-formations [data-formation-launch]').length >= 2",
      'the saved formations to load', 15000);
    const rosterCheck = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => ({
        formations: document.querySelectorAll('.roster-formations [data-formation-launch]').length,
        xpPills: [...document.querySelectorAll('.roster-xp-pill')].map(el => el.textContent.trim()),
        inlineStyles: document.querySelectorAll('#conclave-dock [style]').length,
      }))()`
    })).result);
    assert.ok(rosterCheck.formations >= 2);
    assert.ok(rosterCheck.xpPills.some(t => t.startsWith('Lv.2')));
    assert.equal(rosterCheck.inlineStyles, 0);

    // Save a custom formation via UI
    await click('#roster-save-formation-toggle', 200);
    await pool.act(sid, { action: 'type', selector: '#rf-name', text: 'Ship Squad', waitMs: 150 }, { privacy: { localOnly: false } });
    await click('#rf-save', 0);
    await waitForBrowserState(pool, sid,
      `Boolean(document.querySelector('.roster-formations [data-formation-launch="ship-squad"]'))`,
      'the newly saved Ship Squad formation');
    const formAfter = JSON.parse((await pool.evaluate(sid, {
      expression: `[...document.querySelectorAll('.roster-formations [data-formation-launch]')].map(el => el.dataset.formationLaunch)`
    })).result);
    assert.ok(formAfter.includes('ship-squad'));

    const errs = JSON.parse((await pool.evaluate(sid, { expression: `window.__PP_ERRS || []` })).result);
    assert.deepEqual(errs, []);
  } finally {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Ultra-Plinian 3-Way Arena Race & arenaSize routing across non-Venice providers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-ultra-3way-'));
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  const mkProv = (id, label, model, answer) => ({
    id, label, model, kind: 'http', tier: 'frontier', available: true,
    maxOutputTokensCeiling: 16000,
    capabilities: { tools: true, nativeTools: true },
    async turn() { return { type: 'message', finish: 'done', text: answer }; },
    async draft() { return { type: 'message', finish: 'done', text: answer }; }
  });
  const judge = {
    id: 'nous:hermes-4-405b', label: 'Hermes 4 405B', model: 'hermes-4-405b', kind: 'http', tier: 'frontier', available: true,
    maxOutputTokensCeiling: 16000,
    capabilities: { tools: true, nativeTools: true },
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
    async draft(input) {
      const payload = JSON.parse(input[1].content);
      assert.equal(payload.drafts.length, 3);
      assert.deepEqual(payload.drafts.map(d => d.id), ['A', 'B', 'C']);
      const grades = payload.drafts.map((d, idx) => ({
        id: d.id,
        fidelity: idx === 0 ? 5 : 4,
        completeness: idx === 0 ? 5 : 4,
        clarity: 5,
        reason: `Draft ${d.id} reviewed cleanly.`
      }));
      return { type: 'message', finish: 'done', text: JSON.stringify({ winner: 'A', grades }) };
    }
  };
  const providers = new Map([
    ['openrouter:gemini-4-neon', mkProv('openrouter:gemini-4-neon', 'Gemini 4 Neon', 'google/gemini-4-neon', 'Gemini answer')],
    ['openrouter:claude-sonnet-5.5', mkProv('openrouter:claude-sonnet-5.5', 'Claude Sonnet 5.5', 'anthropic/claude-sonnet-5.5', 'Claude answer')],
    ['openai:gpt-5.4', mkProv('openai:gpt-5.4', 'GPT-5.4', 'gpt-5.4', 'GPT answer')],
    [judge.id, judge]
  ]);
  const app = await createApp({ dataDir: path.join(dir, 'state'), auth: false, providers, cliDiscovery: { probes: [] } });
  const root = await app.listen(0);
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };

  try {
    // 1. Update router to auto_arena with arenaSize: 3 and verify preview returns 3 distinct contenders!
    const patchRes = await fetch(`${root}/api/router`, {
      method: 'PATCH', headers, body: JSON.stringify({ mode: 'auto_arena', arenaSize: 3 })
    });
    assert.equal(patchRes.status, 200);
    const preview = await (await fetch(`${root}/api/router/preview`, {
      method: 'POST', headers, body: JSON.stringify({ objective: 'Design a zero-copy ring buffer in Rust.' })
    })).json();
    assert.equal(preview.arenaSize, 3);
    assert.equal(preview.arenaModels?.length, 3);
    assert.ok(preview.judgeId);

    // 2. Run a real 3-contender Answer Race end-to-end and verify Conclave Arena snapshot!
    const task = await app.runtime.createTask({
      objective: 'Compare three sorting algorithms concisely.',
      workspaceKind: 'conversation',
      workspace: wsDir,
      providers: ['openrouter:gemini-4-neon'],
      answerRace: {
        models: ['openrouter:gemini-4-neon', 'openrouter:claude-sonnet-5.5', 'openai:gpt-5.4'],
        judge: judge.id
      }
    });
    await app.runtime.run(task.id);
    const done = app.runtime.getTask(task.id);
    assert.equal(done.status, 'completed');
    const pState = await (await fetch(`${root}/api/tasks/${encodeURIComponent(task.id)}/conclave`)).json();
    assert.equal(pState.mode, 'arena');
    assert.equal(pState.arena.contenders.length, 3);
    assert.equal(pState.arena.contenders.filter(c => c.isWinner).length, 1);

    // 3. Invalid arenaSize rejected with 400
    const badSize = await fetch(`${root}/api/router`, {
      method: 'PATCH', headers, body: JSON.stringify({ arenaSize: 9 })
    });
    assert.equal(badSize.status, 400);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Audit regression: HttpProvider Anthropic/Responses draft(), supportsFunctionCalling & Gemini nullable schema', async (t) => {
  const captured = [];
  const replies = [
    { content: [{ type: 'text', text: '{"winner":"A"}' }], stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 6 } },
    { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Responses draft ok' }] }], status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } },
    { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const idx = captured.length;
    captured.push({ url, body: JSON.parse(init.body) });
    const payload = replies[idx];
    return Response.json(payload);
  });

  // 1. Anthropic direct draft() sends /messages with system prompt preserved & supportsFunctionCalling = true
  const anth = new HttpProvider({
    id: 'anthropic:claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    baseUrl: 'https://api.anthropic.com/v1',
    credential: 'sk-ant-test',
    model: 'claude-sonnet-4-6',
    protocol: 'anthropic'
  });
  assert.equal(anth.modelMetadata.supportsFunctionCalling, true);
  const anthDraft = await anth.draft([
    { role: 'system', content: 'You are a strict blind judge.' },
    { role: 'user', content: 'Grade A vs B.' }
  ], undefined, 512);
  assert.equal(anthDraft.text, '{"winner":"A"}');
  assert.match(captured[0].url, /\/messages$/);
  assert.equal(captured[0].body.system, 'You are a strict blind judge.');

  // 2. OpenAI Responses direct draft() sends /responses with instructions preserved
  const oai = new HttpProvider({
    id: 'openai:gpt-5.4',
    label: 'GPT-5.4',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'sk-test',
    model: 'gpt-5.4',
    protocol: 'openai-responses'
  });
  const oaiDraft = await oai.draft([
    { role: 'system', content: 'System forge rule' },
    { role: 'user', content: 'Draft answer' }
  ], undefined, 256);
  assert.equal(oaiDraft.text, 'Responses draft ok');
  assert.match(captured[1].url, /\/responses$/);
  assert.equal(captured[1].body.instructions, 'System forge rule');

  // 3. Gemini plainChat sanitizes JSON Schema union arrays ['string', 'null'] -> { type: 'string', nullable: true }
  const gem = new HttpProvider({
    id: 'gemini:gemini-2.5-pro',
    label: 'Gemini 2.5 Pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    credential: 'AIza-test',
    model: 'gemini-2.5-pro',
    protocol: 'openai-chat'
  });
  await gem.plainChat(
    { id: gem.id, label: gem.label, model: gem.model, protocol: gem.protocol, baseUrl: gem.baseUrl, tier: gem.tier, maxOutputTokens: 1024, maxOutputTokensCeiling: 4096 },
    [{ role: 'user', content: 'hi' }],
    undefined,
    {},
    {
      tools: [{
        name: 'demo',
        description: 'Demo tool',
        parameters: {
          type: 'object',
          properties: { note: { type: ['string', 'null'] } },
          additionalProperties: false
        }
      }]
    }
  );
  const sentParams = captured[2].body.tools[0].function.parameters;
  assert.equal(sentParams.properties.note.type, 'string');
  assert.equal(sentParams.properties.note.nullable, true);
  assert.equal('additionalProperties' in sentParams, false);
});

test('External workers receive owner constraints and redacted role guidance over stdin', async () => {
  const secret = 'synthetic-credential-for-conclave-test';
  const result = await runExternalHarnessSubagent({
    instructions: 'Review layouts. ' + 'a'.repeat(1600) + ' ROLE_END',
    prompt: `Compare both designs. ${secret} ${'x'.repeat(8300)} MISSION_END ${'y'.repeat(2100)} OWNER_END`,
    outbound: { extraSecrets: [secret] },
    _overrideSpawnSpec: { binPath: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'] },
  });
  assert.equal(result.ok, true);
  assert.match(result.output, /ROLE_END[\s\S]*STRICTLY READ-ONLY[\s\S]*Compare both designs[\s\S]*MISSION_END[\s\S]*OWNER_END$/);
  assert.ok(!result.output.includes(secret));
  assert.ok(result.output.split('Task: ')[1].length <= 8000);
});
