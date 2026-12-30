import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { openConclaveFixture } from './helpers/conclave-browser.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';
import {
  HARNESS_CATALOG,
  evaluateHarnessFuel,
  normalizeConclaveQuotaPolicy,
  parseRateLimitCooldown,
  rankHarnessesByQuota,
  buildConclaveQuotaSnapshot,
} from '../src/conclave-quotas.mjs';
import {
  CONCLAVE_PLAYBOOKS,
  resolveHarnessDialect,
  compileHarnessBrief,
  buildConclaveOrchestratorDoctrine,
  buildConclaveHarnessManifest,
  summarizeConclaveConvergence,
} from '../src/conclave-orchestrator.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { compileInstructionBlocks } from '../src/prompts.mjs';

function makeMockProvider(id, label, kind, extra = {}) {
  return {
    id,
    label,
    model: extra.model || id,
    kind,
    tier: extra.tier || 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(context) {
      if (typeof extra.onTurn === 'function') return extra.onTurn(context);
      return { type: 'message', finish: 'done', text: `Completed by ${label}` };
    },
    ...extra,
  };
}

test('Conclave v2 Quotas: real pace math, zero fabrication, cooldown parsing, and pacing router', () => {
  const now = 1_800_000_000_000;
  const claudeMeta = HARNESS_CATALOG.find(h => h.id === 'claude-code');
  const codexMeta = HARNESS_CATALOG.find(h => h.id === 'codex-cli');
  const agyMeta = HARNESS_CATALOG.find(h => h.id === 'antigravity-cli');

  // 1. Never fabricate percentages when no real CLI plan windows were observed
  const unchecked = evaluateHarnessFuel(claudeMeta, { connected: true, windows: [], now });
  assert.equal(unchecked.weeklyRemainingPct, null);
  assert.equal(unchecked.fiveHourRemainingPct, null);
  assert.equal(unchecked.paceDeltaPct, null);
  assert.equal(unchecked.status, 'unknown');
  assert.equal(unchecked.badge, 'READY');

  // 2. Exact weekly pace math: 74% left with 4.2/7 days left (60% expected) => +14% ahead (PREFER)
  const ahead = evaluateHarnessFuel(claudeMeta, {
    connected: true,
    now,
    windows: [
      { group: 'All models', period: 'Weekly', remaining: 74, resetsAt: now + 4.2 * 86400_000 },
      { group: 'Session', period: '5h', remaining: 86, resetsAt: now + 3.4 * 3600_000 },
    ],
  });
  assert.equal(ahead.weeklyRemainingPct, 74);
  assert.equal(ahead.fiveHourRemainingPct, 86);
  assert.equal(ahead.expectedRemainingPct, 60);
  assert.equal(ahead.paceDeltaPct, 14);
  assert.equal(ahead.status, 'ahead');
  assert.equal(ahead.badge, 'PREFER');

  // 3. Reserve floor protection: 18% left <= 20% global floor => RESERVE
  const reserved = evaluateHarnessFuel(codexMeta, {
    connected: true,
    now,
    windows: [{ group: 'Codex', period: 'Weekly', remaining: 18, resetsAt: now + 2.8 * 86400_000 }],
  });
  assert.equal(reserved.status, 'reserved');
  assert.equal(reserved.badge, 'RESERVE');

  // 4. Per-harness floor override + null reset
  const policyCustom = normalizeConclaveQuotaPolicy({
    mode: 'reserve_guard',
    reserveFloorPct: 20,
    harnessFloors: { 'claude-code': 40, 'codex-cli': null, 'antigravity-cli': '' },
  });
  assert.deepEqual(policyCustom.harnessFloors, { 'claude-code': 40 });
  const claudeAt35 = evaluateHarnessFuel(claudeMeta, {
    connected: true,
    policy: policyCustom,
    now,
    windows: [{ group: 'All models', period: 'Weekly', remaining: 35, resetsAt: now + 2 * 86400_000 }],
  });
  assert.equal(claudeAt35.status, 'reserved', 'Per-harness 40% floor must protect Claude at 35%');

  // 5. Rate-limit cooldown parsing
  const cdMin = parseRateLimitCooldown('HTTP 429 rate limit exceeded, try again in 12 minutes', now);
  assert.ok(cdMin && cdMin.cooldownUntil === now + 12 * 60_000);
  const cdHr = parseRateLimitCooldown('Quota limit hit. Resets in 2 hours.', now);
  assert.ok(cdHr && cdHr.cooldownUntil === now + 2 * 3600_000);
  const cdNone = parseRateLimitCooldown('SyntaxError: unexpected token }', now);
  assert.equal(cdNone, null);

  // 6. Quota-aware ranking under even_burn, reserve_guard, and cooldown failover
  const providers = [
    makeMockProvider('claude-code', 'Claude', 'claude'),
    makeMockProvider('codex-cli', 'Codex', 'codex'),
    makeMockProvider('antigravity-cli', 'AGY', 'antigravity-cli'),
  ];
  const usageByKind = {
    claude: [{ group: 'All', period: 'Weekly', remaining: 48, resetsAt: now + 4.5 * 86400_000 }],
    codex: [{ group: 'Codex', period: 'Weekly', remaining: 16, resetsAt: now + 3 * 86400_000 }],
    'antigravity-cli': [{ group: 'Gemini', period: 'Weekly', remaining: 91, resetsAt: now + 5 * 86400_000 }],
  };

  const snapEven = buildConclaveQuotaSnapshot({ providers, usageByKind, policy: { mode: 'even_burn', reserveFloorPct: 20 }, now });
  const rankedEven = rankHarnessesByQuota(snapEven.harnesses, { role: 'explore', policy: snapEven.policy });
  assert.equal(rankedEven[0].id, 'antigravity-cli', 'even_burn should prefer abundant AGY (91%) first');
  assert.equal(rankedEven.at(-1).id, 'codex-cli', 'even_burn should rank reserved Codex (16%) last');
  assert.equal(rankedEven.at(-1).eligible, false, 'Reserved Codex should be marked ineligible for auto routing');

  const snapGuard = buildConclaveQuotaSnapshot({ providers, usageByKind, policy: { mode: 'reserve_guard', reserveFloorPct: 20 }, now });
  const rankedGuard = rankHarnessesByQuota(snapGuard.harnesses, { role: 'builder', policy: snapGuard.policy });
  assert.equal(rankedGuard.find(h => h.id === 'codex-cli').eligible, false, 'reserve_guard must mark reserved Codex ineligible');

  // Cooldown failover: if AGY hits 429 cooldown, auto routing must skip AGY and select Claude
  const cooldowns = new Map([['antigravity-cli', { cooldownUntil: now + 10 * 60_000, reason: '429 rate limit' }]]);
  const snapCooldown = buildConclaveQuotaSnapshot({ providers, usageByKind, cooldowns, policy: { mode: 'even_burn', reserveFloorPct: 20 }, now });
  const rankedCooldown = rankHarnessesByQuota(snapCooldown.harnesses, { role: 'explore', policy: snapCooldown.policy });
  assert.equal(rankedCooldown[0].id, 'claude-code', 'Active cooldown on AGY must fail over to healthy Claude');
  assert.equal(rankedCooldown.find(h => h.id === 'antigravity-cli').eligible, false);
  assert.equal(snapCooldown.harnesses.find(h => h.id === 'antigravity-cli').status, 'cooldown');
  assert.equal(agyMeta.dialect, 'synthesis');
});

test('Conclave v2 Orchestrator: native prompt dialects, cache-safe manifest, and convergence analyzer', () => {
  // 1. All 4 native prompt dialects
  assert.equal(resolveHarnessDialect('claude-code'), 'xml');
  assert.equal(resolveHarnessDialect('codex-cli'), 'checklist');
  assert.equal(resolveHarnessDialect('antigravity-cli'), 'synthesis');
  assert.equal(resolveHarnessDialect('venice'), 'direct');

  const common = {
    role: 'reviewer',
    prompt: 'Audit auth token refresh for race conditions.',
    files: ['src/auth/refresh.mjs'],
    constraints: ['Read-only: do not edit files'],
    deliverable: 'List concrete race conditions with line references.',
  };

  const xmlOut = compileHarnessBrief({ ...common, harnessId: 'claude-code', dialect: 'auto' });
  assert.equal(xmlOut.dialect, 'xml');
  assert.match(xmlOut.prompt, /<mission>/);
  assert.match(xmlOut.prompt, /<focus_files>[\s\S]*src\/auth\/refresh\.mjs/);
  assert.match(xmlOut.prompt, /<constraints>[\s\S]*Read-only/);
  assert.match(xmlOut.prompt, /<deliverable>[\s\S]*line references/);

  const checklistOut = compileHarnessBrief({ ...common, harnessId: 'codex-cli', dialect: 'auto' });
  assert.equal(checklistOut.dialect, 'checklist');
  assert.match(checklistOut.prompt, /OBJECTIVE:/);
  assert.match(checklistOut.prompt, /TARGET FILES:/);
  assert.match(checklistOut.prompt, /CONSTRAINTS:/);

  const synthOut = compileHarnessBrief({ ...common, harnessId: 'antigravity-cli', dialect: 'auto' });
  assert.equal(synthOut.dialect, 'synthesis');
  assert.match(synthOut.prompt, /## Specialist Brief \(reviewer\)/);
  assert.match(synthOut.prompt, /### Relevant Files/);

  const directOut = compileHarnessBrief({ ...common, harnessId: 'venice', dialect: 'auto' });
  assert.equal(directOut.dialect, 'direct');
  assert.match(directOut.prompt, /Audit auth token refresh/);
  assert.match(directOut.prompt, /Deliverable:/);

  // 2. Doctrine & Manifest gating
  const doctrine = buildConclaveOrchestratorDoctrine();
  assert.match(doctrine, /agent\.spawn/);
  assert.match(doctrine, /harness="auto"/);

  const singleSnap = buildConclaveQuotaSnapshot({
    providers: [makeMockProvider('claude-code', 'Claude', 'claude')],
  });
  assert.equal(buildConclaveHarnessManifest(singleSnap), '', 'Manifest should stay silent when <2 harnesses connected');

  const disabledSnap = buildConclaveQuotaSnapshot({
    providers: [
      makeMockProvider('claude-code', 'Claude', 'claude'),
      makeMockProvider('codex-cli', 'Codex', 'codex'),
    ],
    policy: { orchestratorEnabled: false },
  });
  assert.equal(buildConclaveHarnessManifest(disabledSnap), '', 'Manifest should stay silent when orchestratorEnabled=false');

  const multiSnap = buildConclaveQuotaSnapshot({
    providers: [
      makeMockProvider('claude-code', 'Claude', 'claude'),
      makeMockProvider('codex-cli', 'Codex', 'codex'),
    ],
    usageByKind: {
      claude: [{ period: 'Weekly', group: 'All', remaining: 82, resetsAt: Date.now() + 4 * 86400_000 }],
      codex: [{ period: 'Weekly', group: 'Codex', remaining: 15, resetsAt: Date.now() + 3 * 86400_000 }],
    },
    policy: { mode: 'even_burn', reserveFloorPct: 20, orchestratorEnabled: true },
  });
  const manifest = buildConclaveHarnessManifest(multiSnap);
  assert.match(manifest, /claude-code \[PREFER\] \(weekly 82% left/);
  assert.match(manifest, /codex-cli \[RESERVE\] \(weekly 15% left/);

  // 3. Convergence analyzer (consensus, split, divergent, stopword hygiene)
  assert.equal(summarizeConclaveConvergence([{ status: 'completed', summary: 'Only one worker finished here cleanly.' }]), null);

  const consensus = summarizeConclaveConvergence([
    { workerId: 'w1', role: 'explore', modelLabel: 'Claude', status: 'completed', summary: 'Token refresh mutex prevents OAuth rotation race conditions in refresh.mjs with atomic swap.' },
    { workerId: 'w2', role: 'reviewer', modelLabel: 'Codex', status: 'completed', summary: 'OAuth token refresh mutex in refresh.mjs prevents duplicate rotation race conditions cleanly.' },
  ]);
  assert.equal(consensus.alignment, 'strong_consensus');
  assert.ok(consensus.sharedTerms.includes('refresh'));
  assert.ok(!consensus.sharedTerms.includes('with'), 'Stopword "with" must be filtered out');

  const split = summarizeConclaveConvergence([
    { workerId: 'w1', role: 'explore', modelLabel: 'Claude', status: 'completed', summary: 'Token refresh mutex prevents OAuth rotation race conditions in refresh.mjs.' },
    { workerId: 'w2', role: 'builder', modelLabel: 'Codex', status: 'completed', summary: 'Disagree on global token refresh mutex; per-account lock avoids blocking unrelated OAuth refresh.mjs sessions.' },
  ]);
  assert.equal(split.alignment, 'partial_split');

  assert.ok(CONCLAVE_PLAYBOOKS.length >= 4);
});

test('Conclave v2 Runtime Integration: KV-cache prompt split, quota-aware agent.spawn routing, dialect compilation & 429 failover', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-cv2-rt-'));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-cv2-ws-'));
  await fs.writeFile(path.join(workDir, 'auth.mjs'), 'export function refresh() { return true; }\n');

  const capturedPrompts = [];
  let failAgyOnce = false;

  const providers = new Map([
    ['claude-code', makeMockProvider('claude-code', 'Claude Code · Opus 4.7', 'claude', {
      onTurn(ctx) {
        const obj = String(ctx?.task?.objective || '');
        capturedPrompts.push({ provider: 'claude-code', obj });
        if (obj.includes('Specialist role:')) {
          return { type: 'message', finish: 'done', text: 'Claude XML audit complete: auth.mjs refresh needs mutex protection.' };
        }
        return { type: 'message', finish: 'done', text: 'Lead done.' };
      },
    })],
    ['codex-cli', makeMockProvider('codex-cli', 'Codex CLI · GPT-5.4', 'codex', {
      onTurn(ctx) {
        const obj = String(ctx?.task?.objective || '');
        capturedPrompts.push({ provider: 'codex-cli', obj });
        return { type: 'message', finish: 'done', text: 'Codex checklist implementation complete for auth.mjs.' };
      },
    })],
    ['antigravity-cli', makeMockProvider('antigravity-cli', 'Antigravity · Gemini 3.1 Pro', 'antigravity-cli', {
      onTurn(ctx) {
        const obj = String(ctx?.task?.objective || '');
        capturedPrompts.push({ provider: 'antigravity-cli', obj });
        if (failAgyOnce) {
          failAgyOnce = false;
          throw Object.assign(new Error('HTTP 429 rate limit exceeded, try again in 15 minutes'), { code: 'RATE_LIMIT', status: 429 });
        }
        return { type: 'message', finish: 'done', text: 'Antigravity synthesis complete: auth.mjs exports refresh().' };
      },
    })],
    ['local:qwen3', makeMockProvider('local:qwen3', 'Local · Qwen3', 'local', { baseUrl: 'http://127.0.0.1:11434/v1' })],
  ]);

  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers,
    cliDiscovery: { probes: [] },
  });
  for (const p of app.runtime.providers.values()) p.available = true;

  const now = Date.now();
  app.runtime.recordConclavePlanUsage({
    claude: [{ group: 'All', period: 'Weekly', remaining: 70, resetsAt: now + 4 * 86400_000 }],
    codex: [{ group: 'Codex', period: 'Weekly', remaining: 14, resetsAt: now + 3 * 86400_000 }],
    'antigravity-cli': [{ group: 'Gemini', period: 'Weekly', remaining: 94, resetsAt: now + 5 * 86400_000 }],
  });

  try {
    const task = await app.runtime.createTask({
      title: 'Conclave v2 Integration',
      objective: 'Coordinate across harnesses.',
      workspace: workDir,
      providers: ['claude-code'],
      permissionRules: [{ tool: '*', action: 'allow' }],
    });
    // The owner already let this chat use the other two. test/helper-access.test.mjs covers the question itself.
    app.runtime.store.updateTask(task.id, current => ({ ...current, helperAccess: { allowed: ['codex-cli', 'antigravity-cli'] } }));

    // 1. Verify KV-cache discipline: static doctrine in staticPrefix, live fuel manifest in dynamicTail
    const orchCtx = app.runtime.getConclaveOrchestratorContext();
    assert.equal(orchCtx.enabled, true);
    const built = buildContext({ task, history: [], files: [], snapshotHash: 'snap-1', learning: {}, conclaveOrchestrator: orchCtx });
    const compiled = compileInstructionBlocks(built);
    assert.match(compiled.staticPrefix, /Conclave Multi-Harness Orchestration/, 'Static doctrine must stay in cacheable staticPrefix');
    assert.doesNotMatch(compiled.staticPrefix, /weekly 94% left/, 'Volatile quota numbers must NEVER pollute staticPrefix');
    assert.match(compiled.dynamicTail, /Conclave Harnesses \(pacing: even_burn \(floor 20%\)\)/, 'Dynamic manifest must live in dynamicTail');
    assert.match(compiled.dynamicTail, /antigravity-cli \[PREFER\] \(weekly 94% left/);

    // 2. agent.spawn(harness: "auto") picks abundant AGY (94%), compiles synthesis dialect
    const rAuto = await app.runtime._executeAgentSpawn(task.id, task.epoch, {
      id: 'call-auto-1',
      name: 'agent.spawn',
      args: {
        role: 'explore',
        harness: 'auto',
        dialect: 'auto',
        prompt: 'Inspect auth.mjs refresh flow.',
        files: ['auth.mjs'],
        constraints: ['Read-only inspection'],
        deliverable: 'Summarize exports',
      },
    }, new AbortController().signal);
    assert.equal(rAuto.ok, true);
    assert.equal(rAuto.harnessId, 'antigravity-cli');
    assert.equal(rAuto.dialect, 'synthesis');
    assert.match(String(rAuto.quotaRouting || ''), /^even_burn:auto->antigravity-cli/);
    assert.match(capturedPrompts.at(-1).obj, /## Specialist Brief \(explore\)/);

    // 3. Explicit harness override respects user/lead choice even when Codex is in reserve (14%), compiles checklist dialect
    const rExplicit = await app.runtime._executeAgentSpawn(task.id, task.epoch, {
      id: 'call-codex-2',
      name: 'agent.spawn',
      args: {
        role: 'builder',
        harness: 'codex-cli',
        dialect: 'auto',
        prompt: 'Plan a backoff helper for auth.mjs.',
        files: ['auth.mjs'],
        constraints: ['Keep zero runtime dependencies'],
        deliverable: 'Concise patch checklist',
      },
    }, new AbortController().signal);
    assert.equal(rExplicit.ok, true);
    assert.equal(rExplicit.harnessId, 'codex-cli');
    assert.equal(rExplicit.dialect, 'checklist');
    assert.match(capturedPrompts.at(-1).obj, /OBJECTIVE:/);

    // 4. Rate-limit 429 on AGY records cooldown, fails over seamlessly in-flight, and routes subsequent auto spawn away from AGY
    failAgyOnce = true;
    const rCooldown = await app.runtime._executeAgentSpawn(task.id, task.epoch, {
      id: 'call-fail-3',
      name: 'agent.spawn',
      args: { role: 'explore', harness: 'antigravity-cli', prompt: 'Trigger rate limit' },
    }, new AbortController().signal);
    assert.equal(rCooldown.ok, true, 'Subagent should seamlessly fail over in-flight when AGY hits 429');
    assert.equal(rCooldown.providerId, 'claude-code', 'In-flight 429 failover should land on next healthy provider');
    const snapAfter429 = app.runtime.getConclaveQuotasSync();
    assert.equal(snapAfter429.harnesses.find(h => h.id === 'antigravity-cli').status, 'cooldown');

    const rFailover = await app.runtime._executeAgentSpawn(task.id, task.epoch, {
      id: 'call-failover-4',
      name: 'agent.spawn',
      args: {
        role: 'reviewer',
        harness: 'auto',
        dialect: 'auto',
        prompt: 'Audit auth.mjs after AGY cooldown.',
        files: ['auth.mjs'],
      },
    }, new AbortController().signal);
    assert.equal(rFailover.ok, true);
    assert.equal(rFailover.harnessId, 'claude-code', 'Auto routing must fail over from cooled-down AGY to healthy Claude');
    assert.equal(rFailover.dialect, 'xml');
    assert.match(capturedPrompts.at(-1).obj, /<mission>/);

    // 5. getConclaveState() surfaces harnessId, dialect, quotaRouting, convergence, and quotas
    const state = app.runtime.getConclaveState(task.id);
    const claudeWorker = state.workers.find(w => w.harnessId === 'claude-code');
    assert.ok(claudeWorker, 'Conclave state must preserve harnessId on completed worker');
    assert.equal(claudeWorker.dialect, 'xml');
    assert.ok(state.convergence && state.convergence.workerCount >= 2);
    assert.ok(state.quotas && state.quotas.connectedCount === 4);

    // 6. HTTP API endpoints + privacy tightening cache invalidation
    const root = await app.listen(0);
    const qRes = await fetch(`${root}/api/conclave/quotas`);
    assert.equal(qRes.status, 200);
    const qJson = await qRes.json();
    assert.equal(qJson.policy.mode, 'even_burn');
    assert.ok(Array.isArray(qJson.playbooks) && qJson.playbooks.length >= 4);

    const pRes = await fetch(`${root}/api/conclave/quotas`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ mode: 'reserve_guard', reserveFloorPct: 30, harnessFloors: { 'claude-code': 35 }, orchestratorEnabled: false }),
    });
    assert.equal(pRes.status, 200);
    const pJson = await pRes.json();
    assert.equal(pJson.policy.mode, 'reserve_guard');
    assert.equal(pJson.policy.reserveFloorPct, 30);
    assert.equal(pJson.policy.harnessFloors['claude-code'], 35);
    assert.equal(pJson.policy.orchestratorEnabled, false);
    assert.equal(app.runtime.getConclaveOrchestratorContext().enabled, false);

    // Privacy tightening to localOnly clears cached cloud plan usage and hides cloud harnesses
    app.runtime.updatePrivacy({ localOnly: true });
    const privSnap = app.runtime.getConclaveQuotasSync();
    assert.equal(privSnap.connectedCount, 1);
    assert.equal(privSnap.harnesses.find(h => h.id === 'local').connected, true);
    assert.equal(privSnap.harnesses.find(h => h.id === 'claude-code').connected, false);
    assert.equal(privSnap.refreshedAt, null, 'Privacy tightening must clear cached plan usage timestamp');
  } finally {
    await app.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Conclave v2 Chromium E2E: Fuel Bar, Quota Pacing Drawer persistence, Playbooks, Convergence Arbitration, Dialect Cards, Dark & Light themes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-cv2-e2e-'));
  const providers = new Map([
    ['claude-code', makeMockProvider('claude-code', 'Claude Code · Opus 4.7', 'claude')],
    ['codex-cli', makeMockProvider('codex-cli', 'Codex CLI · GPT-5.4', 'codex')],
    ['antigravity-cli', makeMockProvider('antigravity-cli', 'Antigravity · Gemini 3.1 Pro', 'antigravity-cli')],
    ['venice-catalog:glm-5', makeMockProvider('venice-catalog:glm-5', 'Venice · GLM-5', 'http', { baseUrl: 'https://api.venice.ai/api/v1' })],
    ['local:qwen3', makeMockProvider('local:qwen3', 'Local · Qwen3', 'local', { baseUrl: 'http://127.0.0.1:11434/v1' })],
  ]);

  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers,
    cliDiscovery: { probes: [] },
  });
  const now = Date.now();
  app.runtime.recordConclavePlanUsage({
    claude: [
      { group: 'All models', period: 'Weekly', remaining: 74, resetsAt: now + 4.2 * 86400_000 },
      { group: 'Session', period: '5h', remaining: 86, resetsAt: now + 3.4 * 3600_000 },
    ],
    codex: [
      { group: 'Codex', period: 'Weekly', remaining: 18, resetsAt: now + 2.8 * 86400_000 },
    ],
    'antigravity-cli': [
      { group: 'Gemini', period: 'Weekly', remaining: 92, resetsAt: now + 5.1 * 86400_000 },
    ],
  });

  const task = await app.runtime.createTask({
    title: 'Multi-Harness Auth Audit',
    objective: 'Audit session refresh across harnesses.',
    workspace: dir,
    providers: ['claude-code'],
  });
  app.runtime.store.appendEvent(task.id, 'subagent.completed', {
    workerId: 'wk-c1', callId: 'c1', role: 'reviewer', displayName: 'Claude Reviewer', ok: true,
    providerId: 'claude-code', modelLabel: 'Claude Code · Opus 4.7',
    harnessId: 'claude-code', dialect: 'xml', quotaRouting: { mode: 'even_burn' },
    files: ['src/auth.mjs'], tools: ['repo.read'], calls: 2, durationMs: 2400,
    summary: 'Token refresh mutex prevents OAuth rotation race conditions in src/auth.mjs cleanly.',
  });
  app.runtime.store.appendEvent(task.id, 'subagent.completed', {
    workerId: 'wk-x2', callId: 'c2', role: 'builder', displayName: 'Codex Builder', ok: true,
    providerId: 'codex-cli', modelLabel: 'Codex CLI · GPT-5.4',
    harnessId: 'codex-cli', dialect: 'checklist', quotaRouting: { mode: 'even_burn' },
    files: ['src/auth.mjs'], tools: ['repo.read', 'repo.write'], calls: 3, durationMs: 3100,
    summary: 'Disagree with global mutex; per-account lock in src/auth.mjs avoids blocking unrelated sessions.',
  });

  const root = await app.listen(0);
  const pool = new BrowserPool();
  const sid = 'cv2-e2e';

  try {
    const click = await openConclaveFixture(app, pool, sid, root);
    for (const p of app.runtime.providers.values()) p.available = true;

    // 1. Open Standby Launchpad & verify Fuel Bar chips
    await pool.evaluate(sid, { expression: `window.G0DConclave.syncTask(null); window.G0DConclave.open({ launchpad: true })` });
    await waitForBrowserState(pool, sid, `document.querySelectorAll('.cfuel-chip').length === 5`, '5 fuel chips');
    const fuelText = (await pool.evaluate(sid, { expression: `document.getElementById('conclave-fuel-bar').textContent` })).result;
    assert.match(fuelText, /Claude.*74%/);
    assert.match(fuelText, /Codex.*18%/);
    assert.match(fuelText, /AGY.*92%/);
    assert.match(fuelText, /Local.*Free/);

    // 2. Test Playbooks + @mention insertion in Standby
    await click('[data-conclave-playbook="scout_closer"]');
    await click('[data-conclave-mention="@claude"]');
    const missionVal = (await pool.evaluate(sid, { expression: `document.getElementById('conclave-mission-input').value` })).result;
    assert.match(missionVal, /Scout|abundant/i);
    assert.match(missionVal, /@claude/);

    // 3. Open Quota Drawer, switch to Reserve Guard, set per-harness floor, toggle Lead Tools, verify persistence
    await click('#conclave-pacing-btn');
    await waitForBrowserState(pool, sid, `Boolean(document.querySelector('#conclave-quota-drawer:not(.hidden)'))`, 'quota drawer open');
    await click('[data-conclave-pacing-mode="reserve_guard"]');
    await waitForBrowserState(pool, sid, `window.G0DConclave.getQuotas()?.policy?.mode === 'reserve_guard'`, 'reserve_guard saved');

    await pool.evaluate(sid, {
      expression: `(() => {
        const sel = document.querySelector('[data-conclave-harness-floor="claude-code"]');
        sel.value = '40';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    });
    await waitForBrowserState(pool, sid, `window.G0DConclave.getQuotas()?.policy?.harnessFloors?.['claude-code'] === 40`, 'per-harness floor saved');

    await click('#conclave-orchestrator-toggle');
    await waitForBrowserState(pool, sid, `window.G0DConclave.getQuotas()?.policy?.orchestratorEnabled === false`, 'orchestrator toggled off');
    await click('#conclave-orchestrator-toggle');
    await waitForBrowserState(pool, sid, `window.G0DConclave.getQuotas()?.policy?.orchestratorEnabled === true`, 'orchestrator toggled on');

    // Verify backend persisted everything
    const persisted = app.runtime.getConclaveQuotaPolicy();
    assert.equal(persisted.mode, 'reserve_guard');
    assert.equal(persisted.harnessFloors['claude-code'], 40);
    assert.equal(persisted.orchestratorEnabled, true);

    await click('#conclave-quota-close');

    // 4. Load active 2-worker task -> verify Convergence Bar + Arbitrate Split staging
    await pool.evaluate(sid, {
      expression: `(async () => {
        window.G0DConclave.syncTask({ id: ${JSON.stringify(task.id)} });
        window.G0DConclave.open();
        await window.G0DConclave.loadSnapshot(${JSON.stringify(task.id)});
      })()`,
    });
    await waitForBrowserState(pool, sid, `Boolean(document.querySelector('#conclave-convergence-bar:not(.hidden)'))`, 'convergence bar visible');
    await click('#conclave-arbitrate-btn');
    const stagedPrompt = (await pool.evaluate(sid, { expression: `document.getElementById('composer-input').value` })).result;
    assert.match(stagedPrompt, /Arbitrate/i);
    assert.match(stagedPrompt, /agent\.spawn/);

    // 5. Cards view shows dialect chips & Inspector shows provenance
    await click('#conclave-tab-cards');
    await waitForBrowserState(pool, sid, `document.querySelectorAll('.conclave-dialect-chip').length === 2`, '2 dialect chips');
    await click('[data-conclave-select="wk-c1"]');
    await waitForBrowserState(pool, sid, `Boolean(document.querySelector('#conclave-inspector:not(.hidden)'))`, 'inspector visible');
    const piMeta = (await pool.evaluate(sid, { expression: `document.getElementById('pi-meta').textContent` })).result;
    assert.match(piMeta, /claude-code/);
    assert.match(piMeta, /xml dialect/);

    // 6. Zero inline styles & zero horizontal overflow in both dark and light themes
    for (const theme of ['minimal', 'light']) {
      await pool.evaluate(sid, { expression: `window.G0DThemes.apply(${JSON.stringify(theme)})` });
      const rawCheck = (await pool.evaluate(sid, {
        expression: `(() => {
          const dock = document.getElementById('conclave-dock');
          const dRect = dock.getBoundingClientRect();
          let overflow = 0;
          for (const el of dock.querySelectorAll('*')) {
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden') continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.right > dRect.right + 2 && s.overflowX === 'visible') overflow++;
          }
          return { inlineStyles: dock.querySelectorAll('[style]').length, overflow };
        })()`,
      })).result;
      const check = typeof rawCheck === 'string' ? JSON.parse(rawCheck) : rawCheck;
      assert.equal(check.inlineStyles, 0, `Expected 0 inline style= in ${theme} theme`);
      assert.equal(check.overflow, 0, `Expected 0 horizontal overflow in ${theme} theme`);
    }
  } finally {
    await pool.closeAll().catch(() => {});
    await app.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
