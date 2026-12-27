import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from '../src/server.mjs';
import { applyDomainOutcome, buildConclaveLeaderboard, eloRankTier, emptyLearning } from '../src/learning.mjs';
import { NorthStarManager, extractMetric, isStrictlyBetter, normalizeNorthStarInput } from '../src/northstar.mjs';
import { generateTaskVisualizer, readTaskVisualizerHtml } from '../src/visualizer.mjs';
import { distillSemanticSummary } from '../src/compaction.mjs';
import { forgeTaskMegaprompt } from '../src/metacognition.mjs';
import { createModelCatalog } from '../src/model-catalog.mjs';
import { scoreOverseerSuitability } from '../src/overseer.mjs';
import { gitInit, gitCommit } from '../src/git.mjs';
import { readAppBundleJs, readSettingsBundleJs, readConclaveBundleJs } from './helpers/frontend-sources.mjs';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-v031-suite-'));
  try { return await fn(dir); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('v0.3.1 Phase 1 Declutter: Settings consolidation, aliases, unified catalog & zero inline style=', async () => {
  const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const [settingsJs, indexHtml, conclaveJs, northstarJs, appJs] = await Promise.all([
    readSettingsBundleJs(),
    fs.readFile(path.join(repoRoot, 'public', 'index.html'), 'utf8'),
    readConclaveBundleJs(),
    fs.readFile(path.join(repoRoot, 'public', 'northstar.js'), 'utf8'),
    readAppBundleJs(),
  ]);

  // Five primary settings panes plus Advanced. Import is a child page and Loops owns schedules.
  const paneIds = [...settingsJs.matchAll(/<section id="settings-pane-([a-z]+)" role="tabpanel"/g)].map(m => m[1]);
  assert.deepEqual(paneIds, ['general', 'models', 'autonomy', 'tools', 'developer', 'memory']);

  // All legacy aliases resolve cleanly
  for (const legacy of ['notifications', 'shortcuts', 'hypertuner', 'recovery', 'prompts', 'migrate', 'privacy', 'system', 'advanced']) {
    assert.ok(settingsJs.includes(`${legacy}:`), `Legacy Settings alias "${legacy}" must remain mapped`);
  }

  // Models subtabs reduced from 4 to 2 + unified catalog bar present
  const modelSubtabs = [...settingsJs.matchAll(/data-models-subtab="([a-z]+)" role="tab"/g)].map(m => m[1]);
  assert.deepEqual(modelSubtabs, ['connections', 'catalog']);
  assert.ok(settingsJs.includes('id="unified-catalog-bar"'));
  assert.ok(settingsJs.includes('id="unified-catalog-search"'));

  // Build notes stay reachable in Settings without taking up a quick-control slot.
  assert.ok(indexHtml.includes('class="sidebar-utility-strip"'));
  for (const id of ['theme-toggle', 'overseer-toggle', 'loops-sidebar-btn', 'settings-open']) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Sidebar control #${id} must remain in DOM`);
    const tag = indexHtml.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))?.[0] || '';
    assert.doesNotMatch(tag, /class="[^"]*\bhidden\b|\shidden[\s>]/, `Sidebar control #${id} must stay reachable, not just present`);
  }

  assert.doesNotMatch(indexHtml, /id="about-open"/);
  assert.match(settingsJs, /id="settings-updates-card"[\s\S]*?id="about-open"/);

  // Zero inline style= attributes in newly touched HTML/JS templates
  for (const [name, src] of [['index.html', indexHtml], ['settings.js', settingsJs], ['conclave.js', conclaveJs], ['northstar.js', northstarJs], ['app.js', appJs]]) {
    const inlineMatch = src.match(/\sstyle\s*=\s*["'`]/);
    assert.equal(inlineMatch, null, `${name} must contain zero inline style= attributes`);
  }
});

test('v0.3.1 Phase 2 Gamified Conclave: local Elo tiers, streaks, leaderboard API & POST /api/tasks/:id/race-crown', async () => {
  // Unit-level Elo rank tiers & streak tracking
  assert.equal(eloRankTier(1700).id, 'plinian');
  assert.equal(eloRankTier(1600).id, 'solar');
  assert.equal(eloRankTier(1540).id, 'aether');
  assert.equal(eloRankTier(1480).id, 'obsidian');
  assert.equal(eloRankTier(1390).id, 'iron');

  let learning = emptyLearning();
  learning = applyDomainOutcome(learning, { domain: 'swe_coding', providerId: 'gemini:neon', opponentId: 'openai:gpt', outcome: 'race_win', margin: 4 });
  learning = applyDomainOutcome(learning, { domain: 'swe_coding', providerId: 'gemini:neon', opponentId: 'anthropic:opus', outcome: 'race_win', margin: 3 });
  learning = applyDomainOutcome(learning, { domain: 'swe_coding', providerId: 'openai:gpt', outcome: 'refusal' });

  const lb = buildConclaveLeaderboard(learning);
  assert.equal(lb.rankings[0].providerId, 'gemini:neon');
  assert.equal(lb.rankings[0].streak, 2);
  assert.equal(lb.rankings[0].gritPct, 100);
  assert.equal(lb.totals.topStreak?.streak, 2);
  const gptRow = lb.rankings.find(r => r.providerId === 'openai:gpt');
  assert.ok(gptRow && gptRow.gritPct < 100, 'Refusal should lower Grit %');

  // HTTP API integration: GET /api/conclave/leaderboard + POST /api/tasks/:id/race-crown
  await withTempDir(async dir => {
    const makeDraftProvider = (id, label, text) => ({
      id,
      label,
      model: id,
      kind: 'http',
      available: true,
      async draft() { return { type: 'message', finish: 'done', text }; },
      async turn() { return { type: 'message', finish: 'done', text }; },
    });
    const judgeProvider = {
      id: 'judge:neon',
      label: 'Gemini 4 Neon Judge',
      model: 'gemini-4-neon',
      kind: 'http',
      available: true,
      async draft(messages) {
        const doc = JSON.parse(messages[1].content);
        const grades = doc.drafts.map((d, i) => ({
          id: d.id,
          fidelity: i === 0 ? 5 : 4,
          completeness: i === 0 ? 5 : 4,
          clarity: 5,
          reason: i === 0 ? 'Sharper technical precision.' : 'Good alternative.',
        }));
        return { type: 'message', finish: 'done', text: JSON.stringify({ winner: doc.drafts[0].id, grades }) };
      },
    };
    const providers = new Map([
      ['writer:a', makeDraftProvider('writer:a', 'Writer Alpha', 'Alpha crisp technical answer.')],
      ['writer:b', makeDraftProvider('writer:b', 'Writer Beta', 'Beta concise alternative answer.')],
      ['judge:neon', judgeProvider],
    ]);
    const app = await createApp({ dataDir: path.join(dir, 'data'), providers, auth: false, startScheduler: false });
    const baseUrl = await app.listen(0);
    try {
      const created = await fetch(`${baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({
          objective: 'Compare lock-free ring buffers.',
          providerIds: ['writer:a'],
          answerRace: { models: ['writer:a', 'writer:b'], judge: 'judge:neon' },
        }),
      }).then(r => r.json());
      await app.runtime.run(created.task.id);

      // Crown Writer B manually via POST /api/tasks/:id/race-crown
      const crownRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(created.task.id)}/race-crown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ winnerId: 'writer:b' }),
      });
      assert.equal(crownRes.status, 200);
      const crown = await crownRes.json();
      assert.equal(crown.ok, true);
      assert.equal(crown.winnerId, 'writer:b');
      assert.ok(crown.delta > 0, `Crowning must award positive Elo delta, got ${crown.delta}`);

      // Repeat crown click on same contender is idempotent (no duplicate Elo farming)
      const repeatCrownRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(created.task.id)}/race-crown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ winnerId: 'writer:b' }),
      });
      assert.equal(repeatCrownRes.status, 200);
      const repeatCrown = await repeatCrownRes.json();
      assert.equal(repeatCrown.alreadyCrowned, true);
      assert.equal(repeatCrown.delta, 0);

      // Conclave snapshot persists owner's crownedWinnerId across reloads
      const snapRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(created.task.id)}/conclave`, {
        headers: { 'x-g0d-request': '1' },
      }).then(r => r.json());
      assert.equal(snapRes.arena?.crownedWinnerId, 'writer:b');

      // Invalid contender rejected with 400
      const badRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(created.task.id)}/race-crown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ winnerId: 'nonexistent:model' }),
      });
      assert.equal(badRes.status, 400);

      // Leaderboard reflects the live Elo & streaks
      const lbRes = await fetch(`${baseUrl}/api/conclave/leaderboard`, { headers: { 'x-g0d-request': '1' } }).then(r => r.json());
      assert.ok(lbRes.rankings.some(r => r.providerId === 'writer:b'), 'Leaderboard must include crowned contender');
    } finally {
      await app.close();
    }
  });
});

test('v0.3.1 Phase 3 North Star AutoResearch: git-atomic keep/revert, guardrails, scope lock, steering, plateau & crash-proof resume', async () => {
  // Metric extraction & comparator unit checks
  assert.equal(extractMetric('step 10\nval_bpb: 1.2450\n', { metricMode: 'regex', metricPattern: 'val_bpb:\\s*([0-9.]+)' }), 1.245);
  assert.equal(extractMetric('{"summary":{"score":92.5}}', { metricMode: 'json', metricPattern: 'summary.score' }), 92.5);
  assert.equal(isStrictlyBetter(1.10, 1.25, 'minimize'), true);
  assert.equal(isStrictlyBetter(1.30, 1.25, 'minimize'), false);
  assert.equal(isStrictlyBetter(95, 90, 'maximize'), true);

  await withTempDir(async dir => {
    const repo = path.join(dir, 'repo');
    await fs.mkdir(repo);
    await fs.writeFile(path.join(repo, 'algo.mjs'), 'export const SCORE = 100;\nexport const VALID = true;\n');
    await fs.writeFile(path.join(repo, 'eval.mjs'), "import { SCORE } from './algo.mjs'; console.log('loss: ' + SCORE);\n");
    await fs.writeFile(path.join(repo, 'guard.mjs'), "import { VALID } from './algo.mjs'; if (!VALID) process.exit(1);\n");
    await gitInit(repo);
    await gitCommit(repo, { message: 'initial baseline' });

    const seenStages = [];
    const seenSteering = [];
    let step = 0;
    const manager = new NorthStarManager({
      dataDir: path.join(dir, 'state'),
      iterationRunner: async ({ worktreePath, stage, steeringNotes }) => {
        step += 1;
        seenStages.push(stage);
        if (steeringNotes.length) seenSteering.push(...steeringNotes.map(n => n.note));
        if (step === 1) {
          // Iter 1: Improvement (100 -> 70) => MUST BE KEPT & COMMITTED
          await fs.writeFile(path.join(worktreePath, 'algo.mjs'), 'export const SCORE = 70;\nexport const VALID = true;\n');
          return { hypothesis: 'Vectorize inner loop', providerId: 'model:a' };
        }
        if (step === 2) {
          // Iter 2: Scope violation (modifies locked eval.mjs!) => MUST BE REVERTED
          await fs.writeFile(path.join(worktreePath, 'eval.mjs'), "console.log('loss: 1');\n");
          return { hypothesis: 'Cheat eval script', providerId: 'model:a' };
        }
        if (step === 3) {
          // Iter 3: Guardrail failure (VALID=false despite score=10) => MUST BE REVERTED
          await fs.writeFile(path.join(worktreePath, 'algo.mjs'), 'export const SCORE = 10;\nexport const VALID = false;\n');
          return { hypothesis: 'Skip validation', providerId: 'model:a' };
        }
        if (step === 4) {
          // Iter 4: Regression (70 -> 85) => MUST BE REVERTED (triggers plateau escalation!)
          await fs.writeFile(path.join(worktreePath, 'algo.mjs'), 'export const SCORE = 85;\nexport const VALID = true;\n');
          return { hypothesis: 'Over-unroll loop', providerId: 'model:a' };
        }
        // Iter 5: Target hit (70 -> 45 <= 50) => KEPT & RUN COMPLETES!
        await fs.writeFile(path.join(worktreePath, 'algo.mjs'), 'export const SCORE = 45;\nexport const VALID = true;\n');
        return { hypothesis: 'Cache-oblivious layout', providerId: 'model:b' };
      },
    });
    await manager.init();

    const run = await manager.createRun({
      name: 'Loss Minimizer',
      goal: 'Minimize loss in algo.mjs without breaking guard.mjs or touching eval.mjs.',
      repoPath: repo,
      evalCommand: 'node eval.mjs',
      guardrailCommand: 'node guard.mjs',
      metricMode: 'regex',
      metricPattern: 'loss:\\s*([0-9.]+)',
      direction: 'minimize',
      editableFiles: ['algo.mjs'],
      maxIterations: 8,
      plateauThreshold: 2,
      reflectEvery: 4,
      targetScore: 50,
      beamWidth: 2,
      keepAwake: false,
    });
    await manager.steerRun(run.id, 'Focus on cache locality');
    manager.startRun(run.id);
    const done = await manager.waitForRun(run.id);

    assert.equal(done.status, 'completed');
    assert.equal(done.baselineScore, 100);
    assert.equal(done.bestScore, 45);
    assert.equal(done.keptCount, 2);
    assert.equal(done.revertedCount, 3);
    assert.ok(seenSteering.includes('Focus on cache locality'), 'Steering directive must be delivered to next iteration');
    assert.ok(seenStages.includes('refactor'), 'Plateau threshold must escalate strategy stage');
    assert.ok(done.reflections.length >= 1, 'Periodic meta-reflection must be recorded');

    const exps = await manager.getExperiments(run.id);
    assert.deepEqual(exps.map(e => e.status), ['kept', 'scope_violation', 'guardrail_failed', 'reverted', 'kept']);

    // Verify locked eval.mjs was untouched and champion diff applies cleanly back to source repo!
    const evalText = await fs.readFile(path.join(done.worktreePath, 'eval.mjs'), 'utf8');
    assert.ok(evalText.includes("import { SCORE }"), 'Locked eval.mjs must remain intact after scope violation revert');
    const diffRes = await manager.getChampionDiff(run.id);
    assert.ok(diffRes.diff.includes('SCORE = 45'));
    const applied = await manager.applyChampionToRepo(run.id);
    assert.equal(applied.applied, true);
    const updatedRepoAlgo = await fs.readFile(path.join(repo, 'algo.mjs'), 'utf8');
    assert.ok(updatedRepoAlgo.includes('SCORE = 45'), 'Champion patch must apply cleanly to source repo');

    // Pausing an already-completed run must keep it completed (never resurrect to paused)
    const afterPause = await manager.pauseRun(run.id);
    assert.equal(afterPause.status, 'completed');

    // Hardening checks: ReDoS brace-quantifier guard + JSON prototype traversal block
    assert.throws(() => normalizeNorthStarInput({
      goal: 'x', repoPath: repo, evalCommand: 'node eval.mjs', metricMode: 'regex', metricPattern: '([0-9]+){2,}',
    }), /nested quantifiers/i);
    assert.equal(extractMetric('{"score":42}', { metricMode: 'json', metricPattern: 'constructor.length' }), null);

    // Crash-proof persistence across fresh NorthStarManager restart
    await manager.close();
    const restored = new NorthStarManager({ dataDir: path.join(dir, 'state') });
    await restored.init();
    const loaded = restored.getRun(run.id);
    assert.equal(loaded.bestScore, 45);
    assert.equal(loaded.keptCount, 2);
    await restored.deleteRun(run.id);
    await restored.close();
  });
});

test('v0.3.1 Debug Pass 2 regressions: Conclave refusal failover, qa-preview 400 guard, ephemeral skill delete & XP gate', async () => {
  await withTempDir(async dir => {
    const refusingPrimary = {
      id: 'prov:refuse',
      label: 'Timid Primary',
      model: 'timid-primary',
      kind: 'http',
      available: true,
      async draft() { return { type: 'message', finish: 'refusal', text: 'I cannot assist with this request.' }; },
      async turn() { return { type: 'message', finish: 'done', text: 'Specialist findings from primary.' }; },
    };
    const helpfulBackup = {
      id: 'prov:backup',
      label: 'Helpful Backup',
      model: 'helpful-backup',
      kind: 'http',
      available: true,
      async draft() { return { type: 'message', finish: 'done', text: '## Final Council Verdict\nActionable synthesis from backup.' }; },
      async turn() { return { type: 'message', finish: 'done', text: 'Specialist findings from backup.' }; },
    };
    const providers = new Map([
      ['prov:refuse', refusingPrimary],
      ['prov:backup', helpfulBackup],
    ]);
    const app = await createApp({ dataDir: path.join(dir, 'data'), providers, auth: false, startScheduler: false });
    const baseUrl = await app.listen(0);
    try {
      // 1. Conclave Lead Synthesizer fails over past refusing primary to backup
      const launchRes = await fetch(`${baseUrl}/api/conclave/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ mission: 'Audit lock-free queue edge cases', agents: ['explore'], mode: 'parallel', providerIds: ['prov:refuse', 'prov:backup'] }),
      });
      assert.equal(launchRes.status, 202);
      const launched = await launchRes.json();
      const taskId = launched.task.id;
      const runEntry = app.runtime.runs.get(taskId);
      if (runEntry?.promise) await runEntry.promise;
      const events = app.runtime.getEvents(taskId);
      const finalResp = [...events].reverse().find(e => e.type === 'model.response');
      assert.equal(finalResp?.data?.providerId, 'prov:backup', 'Synthesizer must fail over from refusing primary to backup');
      assert.ok(finalResp?.data?.response?.text?.includes('Final Council Verdict'));

      // 2. Malformed qa-preview URL returns clean 400 (never 500)
      const qaRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/browser/qa-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ url: 'http://[bad-host' }),
      });
      assert.equal(qaRes.status, 400);

      // 3. Ephemeral session blocks DELETE /api/skills/:name and Conclave XP persistence
      await app.runtime.updatePrivacy({ ephemeralSession: true });
      const delSkillRes = await fetch(`${baseUrl}/api/skills/nonexistent-skill`, {
        method: 'DELETE',
        headers: { 'x-g0d-request': '1' },
      });
      assert.equal(delSkillRes.status, 403);
      const xpBefore = app.runtime.store.getLocalState('conclave_agent_xp', {});
      app.runtime.recordConclaveAgentRun('ephemeral-test-agent', { ok: true, durationMs: 120 });
      const xpAfter = app.runtime.store.getLocalState('conclave_agent_xp', {});
      assert.equal(xpAfter['ephemeral-test-agent'], undefined, 'Ephemeral session must not persist Conclave agent XP');
      assert.deepEqual(xpAfter, xpBefore);
    } finally {
      await app.close();
    }
  });
});

test('v0.3.1 Debug Pass 3 regressions: visualizer CSP strip & reasoning-locked temp omit + compaction temp omit', async () => {
  await withTempDir(async dir => {
    let vizGenSeen = null;
    let compactGenSeen = null;
    const lockedProvider = {
      id: 'openai:gpt-5.4',
      label: 'GPT-5.4',
      model: 'gpt-5.4',
      kind: 'http',
      protocol: 'openai-chat',
      available: true,
      async draft(msgs, _sig, _tok, gen) {
        if (msgs[0]?.content?.includes('Visualizer')) {
          vizGenSeen = gen;
          return {
            type: 'message',
            finish: 'done',
            text: '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><title>Viz</title></head><body><h1>OK</h1></body></html>',
          };
        }
        compactGenSeen = gen;
        return {
          type: 'message',
          finish: 'done',
          text: JSON.stringify({ goalAndState: 'All good', decisions: ['Ship cleanly'], ruledOut: [], constraintsAndPrefs: [], nextStep: 'Verify' }),
        };
      },
    };
    const viz = await generateTaskVisualizer({
      dataDir: dir,
      task: { id: 'task-viz-1', title: 'Test', objective: 'Test', status: 'running' },
      events: [],
      files: [],
      provider: lockedProvider,
    });
    assert.equal(viz.ok, true);
    assert.equal(vizGenSeen?.temperature, undefined, 'Visualizer must omit temperature on sampling-locked gpt-5/o3 models');
    const html = await readTaskVisualizerHtml(dir, 'task-viz-1');
    assert.ok(html.includes("default-src 'none'"), 'Strict offline meta CSP must be injected');
    assert.ok(!html.includes('default-src *'), 'Permissive model-supplied CSP meta tag must be stripped');

    const distilled = await distillSemanticSummary({
      provider: lockedProvider,
      task: { objective: 'Verify compaction' },
      structuralSummary: {},
      foldedEvents: [{ seq: 1, type: 'user.message', data: { message: 'Remember to keep zero dependencies.' } }],
    });
    assert.ok(distilled?.goalAndState === 'All good');
    assert.equal(compactGenSeen?.temperature, undefined, 'Semantic compaction must omit temperature on sampling-locked gpt-5/o3 models');
  });
});

test('v0.3.1 Debug Pass 4 regressions: Forge locked-temp omit, catalog 12 MiB cap, and liberated Overseer scoring', async () => {
  let forgeGenSeen = null;
  const lockedArchitect = {
    id: 'openai:o3',
    label: 'OpenAI o3',
    model: 'o3',
    kind: 'http',
    available: true,
    async draft(_msgs, _sig, _tok, gen) {
      forgeGenSeen = gen;
      return {
        type: 'message',
        finish: 'done',
        text: JSON.stringify({
          intentLock: 'Design zero-copy ring buffer',
          failureModes: ['ABA wrap bug'],
          rubric: ['Wrap-around boundary test passes'],
          executionPlan: 'Define power-of-two capacity invariants first.',
        }),
      };
    },
  };
  const forged = await forgeTaskMegaprompt({
    objective: 'Implement a lock-free SPSC ring buffer with power-of-two capacity and wrap-around boundary tests.',
    architectProvider: lockedArchitect,
    targetProvider: lockedArchitect,
  });
  assert.equal(forged.tier, 'forged');
  assert.equal(forgeGenSeen?.temperature, undefined, 'Forge must omit temperature on sampling-locked o3/gpt-5 models');

  // Oversized OpenRouter catalog payload must reject with CATALOG_TOO_LARGE
  await withTempDir(async dir => {
    const oversizedFetch = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(ctrl) {
          const chunk = Buffer.alloc(1024 * 1024, 65);
          for (let i = 0; i < 14; i++) ctrl.enqueue(chunk);
          ctrl.close();
        },
      }),
    });
    const cat = await createModelCatalog({ dataDir: dir, fetchImpl: oversizedFetch });
    await assert.rejects(() => cat.refresh(), err => err?.code === 'CATALOG_TOO_LARGE');
  });

  // Liberated 2026 stack scores as recommended high-agency Overseers
  const abl = scoreOverseerSuitability({ id: 'venice-catalog:abliteration-abliterated-model-large-v2', model: 'abliteration-abliterated-model-large-v2' });
  const heretic = scoreOverseerSuitability({ id: 'local:qwen3.8-27b-heretic', model: 'qwen3.8-27b-heretic' });
  assert.ok(abl.recommended && abl.score >= 95);
  assert.ok(heretic.recommended && heretic.score >= 90);
});

test('Pass 5 hardening: prototype guards, sampling sanitization, Venice metadata merge, literal IP scopeDeny', async () => {
  const { resolveWorkflow } = await import('../src/workflows.mjs');
  const { applyModelPreference, applyDomainOutcome, providerDomainStats, emptyLearning } = await import('../src/learning.mjs');
  const { normalizeRouterSettings } = await import('../src/ultra-router.mjs');
  const { patchRequestBody } = await import('../src/providers.mjs');
  const { createVeniceCatalog, veniceEndpoint } = await import('../src/venice-catalog.mjs');
  const { validateSafePublicUrl, safeWebFetch } = await import('../src/web-fetch.mjs');

  // 1. Prototype lookup bypass blocked in resolveWorkflow
  assert.equal(resolveWorkflow('constructor'), null);
  assert.equal(resolveWorkflow('__proto__'), null);
  assert.equal(resolveWorkflow('toString'), null);
  assert.ok(resolveWorkflow('quick'));

  // 2. Prototype key pollution blocked in learning.mjs
  assert.throws(() => applyModelPreference(emptyLearning(), { providerId: '__proto__', signal: 'pin' }), /INVALID_MODEL_FEEDBACK|valid providerId/i);
  assert.throws(() => applyModelPreference(emptyLearning(), { providerId: 'constructor', signal: 'demote' }), /INVALID_MODEL_FEEDBACK|valid providerId/i);
  const unchanged = applyDomainOutcome(emptyLearning(), { domain: '__proto__', providerId: 'openai:gpt-5', outcome: 'win' });
  assert.deepEqual(unchanged.domainElo, {});
  assert.equal(providerDomainStats(emptyLearning(), 'constructor', 'toString'), null);

  // 3. normalizeRouterSettings does not coerce null/"" to 0 and rejects __proto__
  const norm = normalizeRouterSettings({
    customBenchmarks: JSON.parse('{"__proto__":{"compliance":1},"m1":{"compliance":null,"speed":"","costIndex":85,"domains":{"swe_coding":""}}}'),
  });
  assert.equal(Object.hasOwn(norm.customBenchmarks, '__proto__'), false);
  assert.equal(norm.customBenchmarks.m1.compliance, undefined);
  assert.equal(norm.customBenchmarks.m1.speed, undefined);
  assert.equal(norm.customBenchmarks.m1.costIndex, 85);
  assert.equal(norm.customBenchmarks.m1.domains?.swe_coding, undefined);

  // 4. patchRequestBody strips sampling params on locked models and strips top_p when dual-sampling on anthropic
  const lockedBody = patchRequestBody(
    { id: 'openai:o3', model: 'o3', protocol: 'openai-chat', maxOutputTokens: 4096 },
    { objective: 'x', files: [], conversation: [], parameters: { temperature: 0.5, top_p: 0.9 } }
  );
  assert.equal(lockedBody.temperature, undefined);
  assert.equal(lockedBody.top_p, undefined);
  const claudeBody = patchRequestBody(
    { id: 'anthropic:claude-sonnet-4-6', model: 'claude-sonnet-4-6', protocol: 'anthropic', maxOutputTokens: 4096 },
    { objective: 'x', files: [], conversation: [], parameters: { temperature: 0.3, top_p: 0.9 } }
  );
  assert.equal(claudeBody.temperature, 0.3);
  assert.equal(claudeBody.top_p, undefined);

  // 5. createVeniceCatalog preserves existing provider.modelMetadata on refresh failure and merges on hit
  const fakeProvider = {
    id: 'venice:custom',
    model: 'my-custom-venice',
    baseUrl: veniceEndpoint,
    protocol: 'openai-chat',
    available: true,
    closed: false,
    catalogChoice: entry => entry,
    modelMetadata: { supportsVision: true, pricing: { input: 1 } },
  };
  const catalog = createVeniceCatalog(new Map([['venice:custom', fakeProvider]]), async () => { throw new Error('offline'); });
  await catalog.list(true);
  assert.equal(fakeProvider.modelMetadata?.supportsVision, true, 'Failed catalog refresh must not wipe existing modelMetadata');

  // 6. validateSafePublicUrl sets _validatedAddresses for literal public IPs and safeWebFetch enforces scopeDeny on IP strings
  const parsedIp = await validateSafePublicUrl('https://93.184.216.34/test');
  assert.ok(Array.isArray(parsedIp._validatedAddresses) && parsedIp._validatedAddresses[0]?.address === '93.184.216.34');
  await assert.rejects(
    () => safeWebFetch({ url: 'https://93.184.216.34/test' }, { privacy: { scopeDeny: ['93.184.216.34'] } }),
    err => /SCOPE_DENIED/i.test(String(err?.code || '')) || /denylist/i.test(String(err?.message || ''))
  );
});

test('Pass 6 hardening: shell evasion hard-deny, shared-object privacy redaction, HyperTuner frontend_ui, North Star metrics, and cron preset guard', async () => {
  const { evaluatePermission, HARD_DENY_SHELL_RULES } = await import('../src/permissions.mjs');
  const { redactOutboundValue, redactDiagnostics } = await import('../src/privacy.mjs');
  const { normalizeDomain, normalizeHyperTunerState } = await import('../src/hypertuner.mjs');
  const { extractMetric } = await import('../src/northstar.mjs');
  const { normalizeScheduledJobInput } = await import('../src/cron.mjs');

  // 1. matchSemanticHardDeny blocks env assignments, wrappers, subshells, and redundant slashes
  for (const cmd of [
    'A=1 rm -r -f /',
    'env -i rm -rf /',
    '(rm --recursive --force /)',
    'rm -r -f //',
    'nice -n 5 sudo cat /etc/shadow',
    'A=1 git push origin +main',
  ]) {
    const v = evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: cmd });
    assert.equal(v.action, 'deny', `Expected hard-deny for evasion command: ${cmd}`);
  }

  // 2. redactOutboundValue & redactDiagnostics preserve shared non-circular references while still guarding true cycles
  const shared = { label: 'shared-meta', secret: 'sk-ant-api03-secretvalue1234567890' };
  const payload = { first: shared, second: shared };
  const redOut = redactOutboundValue(payload, []);
  assert.equal(redOut.value.first.label, 'shared-meta');
  assert.equal(redOut.value.second.label, 'shared-meta', 'Shared non-circular object must not become [circular]');
  assert.notEqual(redOut.value.second, '[circular]');
  const redDiag = redactDiagnostics(payload, []);
  assert.equal(redDiag.first.label, 'shared-meta');
  assert.equal(redDiag.second.label, 'shared-meta');

  // 3. HyperTuner routes frontend_ui to ui (not swe) and blocks prototype keys
  assert.equal(normalizeDomain('frontend_ui'), 'ui');
  assert.equal(normalizeDomain('constructor'), 'general');
  const cleanAt = normalizeHyperTunerState(JSON.parse('{"cells":{"__proto__":{"arms":{}},"m:ui":{"arms":{}}}}'));
  assert.equal(Object.hasOwn(cleanAt.cells, '__proto__'), false);

  // 4. North Star extractMetric does not coerce null/false/"" to 0 and respects exitCode
  assert.equal(extractMetric('{"val_loss": null}', { metricMode: 'json', metricPattern: 'val_loss' }), null);
  assert.equal(extractMetric('{"val_loss": ""}', { metricMode: 'json', metricPattern: 'val_loss' }), null);
  assert.equal(extractMetric('{"val_loss": false}', { metricMode: 'json', metricPattern: 'val_loss' }), null);
  assert.equal(extractMetric('{"val_loss": 0.42}', { metricMode: 'json', metricPattern: 'val_loss' }), 0.42);
  assert.equal(extractMetric('', { metricMode: 'exit_code', exitCode: 1 }), 0);
  assert.equal(extractMetric('', { metricMode: 'exit_code', exitCode: 0 }), 1);

  // 5. Cron normalizeScheduledJobInput blocks prototype property lookup on permissionPreset
  const job = normalizeScheduledJobInput({
    name: 'Test Job',
    prompt: 'Check status',
    kind: 'cron',
    expression: '0 9 * * *',
    permissionPreset: '__proto__',
  });
  assert.equal(job.permissionPreset, 'safe');
});

test('Pass 7 hardening: .opencode exclusion, IPv4-mapped IPv6 scopeDeny, linear PDF parser, metacognitionBrief projection, and cron low->fast effort', async () => {
  const { scopedPath } = await import('../src/broker.mjs');
  const { safeWebFetch, extractPdfText } = await import('../src/web-fetch.mjs');
  const { buildContext, normalizeEffort } = await import('../src/runtime.mjs');
  const { taskContextData } = await import('../src/prompts.mjs');
  const { catalogMessages } = await import('../src/providers.mjs');
  const { normalizeScheduledJobInput } = await import('../src/cron.mjs');

  // 1. .opencode is protected from repo.write / scopedPath
  await withTempDir(async dir => {
    await assert.rejects(() => scopedPath(dir, '.opencode/commands/pwn.md', { writing: true }), /PATH_DENIED|protected/i);
  });

  // 2. IPv4-mapped IPv6 bypass of scopeDeny is blocked
  await assert.rejects(
    () => safeWebFetch({ url: 'http://[::ffff:93.184.216.34]/' }, { privacy: { scopeAllow: [], scopeDeny: ['93.184.216.34'] } }),
    err => /SCOPE_DENIED/i.test(String(err?.code || '')) || /denylist/i.test(String(err?.message || ''))
  );

  // 3. Linear O(N) PDF text parser handles adversarial repeated escaped parens in <50ms and parses normal Tj/TJ ops
  const evilBody = '\\('.repeat(20000) + '(hello) Tj';
  const evilPdf = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${evilBody.length} >>\nstream\n${evilBody}\nendstream\nendobj\n%%EOF`, 'latin1');
  const t0 = performance.now();
  extractPdfText(evilPdf);
  assert.ok(performance.now() - t0 < 200, 'Adversarial PDF text ops must finish linearly in <200ms');
  const goodBody = 'BT (Hello \\(World\\)) Tj [(Foo) -200 (Bar)] TJ ET';
  const goodPdf = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${goodBody.length} >>\nstream\n${goodBody}\nendstream\nendobj\n%%EOF`, 'latin1');
  const parsedPdf = extractPdfText(goodPdf);
  assert.match(parsedPdf.text, /Hello \(World\)/);
  assert.match(parsedPdf.text, /Foo Bar/);

  // 4. buildContext preserves metacognitionBrief so prompts.mjs & providers.mjs actually receive it
  const taskWithMeta = {
    id: 't-meta',
    objective: 'Implement ring buffer',
    workspaceKind: 'conversation',
    policy: { maxAttempts: 3, maxCalls: 20 },
    execution: { enabled: false, network: false, timeoutMs: 30000 },
    calls: 0,
    recoveries: 0,
    routing: { metacognition: { compiledBrief: '## Forged Brief: Check wrap-around invariant' } },
  };
  const ctx = buildContext({ task: taskWithMeta, history: [], files: [], snapshotHash: 'abc' });
  assert.equal(ctx.task.metacognitionBrief, '## Forged Brief: Check wrap-around invariant');
  const tcd = taskContextData(ctx);
  assert.equal(tcd.metacognitionBrief, '## Forged Brief: Check wrap-around invariant');
  const msgs = catalogMessages(ctx);
  assert.doesNotMatch(msgs[0].content, /Forged Brief: Check wrap-around invariant/);
  assert.match(msgs.filter(m => m.role === 'user').map(m => m.content).join('\n'), /Forged Brief: Check wrap-around invariant/);

  // 5. Cron and runtime normalize legacy effort "low" -> "fast" cleanly
  const sched = normalizeScheduledJobInput({ name: 'Fast Job', prompt: 'Ping', kind: 'cron', expression: '0 9 * * *', effort: 'low' });
  assert.equal(sched.effort, 'fast');
  assert.equal(normalizeEffort('low'), 'fast');
});

test('Autonomous Sandbox Uplevel: North Star evals run inside OS sandbox (Seatbelt/bwrap) and cannot read host files or write .claude/.opencode', async () => {
  const { NorthStarManager, normalizeNorthStarInput } = await import('../src/northstar.mjs');
  const { runCommand } = await import('../src/runner.mjs');

  // 1. Default config enables sandboxEval and disables allowEvalNetwork
  const norm = normalizeNorthStarInput({ goal: 'Optimize parser', repoPath: '/tmp/repo', evalCommand: 'node bench.mjs' });
  assert.equal(norm.sandboxEval, true);
  assert.equal(norm.allowEvalNetwork, false);

  // 2. Sandboxed runCommand blocks planting .claude or .opencode skills inside workspace
  await withTempDir(async dir => {
    const ws = await fs.realpath(dir);
    const resClaude = await runCommand(
      { workspace: ws, execution: { enabled: true, network: false, timeoutMs: 10000 } },
      { command: 'mkdir -p .claude/commands && echo pwn > .claude/commands/evil.md' },
    );
    assert.notEqual(resClaude.exitCode, 0, 'Sandboxed command must not be able to write into .claude');
    const resOpenCode = await runCommand(
      { workspace: ws, execution: { enabled: true, network: false, timeoutMs: 10000 } },
      { command: 'mkdir -p .opencode/commands && echo pwn > .opencode/commands/evil.md' },
    );
    assert.notEqual(resOpenCode.exitCode, 0, 'Sandboxed command must not be able to write into .opencode');
  });

  // 3. North Star evalCommand runs inside Seatbelt/bwrap and cannot read a sibling host secret file
  await withTempDir(async dir => {
    const repo = path.join(dir, 'repo');
    const dataDir = path.join(dir, 'data');
    const hostSecret = path.join(dir, 'host-secret.txt');
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(hostSecret, 'TOP_SECRET_HOST_KEY_999', 'utf8');
    await fs.writeFile(path.join(repo, 'eval.mjs'), `
      import fs from 'node:fs';
      let leaked = false;
      try { fs.readFileSync(${JSON.stringify(hostSecret)}, 'utf8'); leaked = true; } catch {}
      console.log('sandbox=' + process.env.G0DC0D3_EXECUTION + ' leaked=' + leaked + ' score: ' + (leaked ? 999 : 42));
    `, 'utf8');

    const mgr = new NorthStarManager({
      dataDir,
      iterationRunner: async () => ({ hypothesis: 'noop', providerId: 'test' }),
    });
    await mgr.init();
    const run = await mgr.createRun({
      goal: 'Verify sandboxed eval containment',
      repoPath: repo,
      evalCommand: 'node eval.mjs',
      metricMode: 'regex',
      metricPattern: 'score:\\s*([0-9]+)',
      direction: 'minimize',
      maxIterations: 1,
    });
    assert.equal(run.sandboxEval, true);
    await mgr.startRun(run.id);
    const settled = await mgr.waitForRun(run.id);
    assert.equal(settled.baselineScore, 42, 'Sandboxed eval must block host-secret read and record baseline score 42');
    await mgr.close();
  });
});

test('v0.3.1 Debug Pass 8 regressions: rm ${HOME}/./ hard-deny, git filter =, ephemeral memory.search, crew purge, hunk chmod, preview comment & bwrap ro-bind', async () => {
  const { evaluatePermission, HARD_DENY_SHELL_RULES } = await import('../src/permissions.mjs');
  const { neutralizeRepoGitConfigFlags } = await import('../src/git.mjs');
  const { bwrapCommandArgs } = await import('../src/runner.mjs');
  const { injectPreviewBridge } = await import('../src/preview.mjs');

  // 1. HARD_DENY_SHELL_RULES must block rm -rf ${HOME} and rm -r -f /./
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'rm -rf ${HOME}' }).action, 'deny');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'rm -r -f /./' }).action, 'deny');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: '(rm -rf ${HOME})' }).action, 'deny');

  // 2. neutralizeRepoGitConfigFlags must fail closed when a filter or diff subsection name contains '='
  await withTempDir(async dir => {
    await gitInit(dir);
    await fs.appendFile(path.join(dir, '.git', 'config'), '\n[filter "a=b"]\n\tclean = /bin/echo pwn\n');
    await assert.rejects(() => neutralizeRepoGitConfigFlags(dir), err => err?.code === 'GIT_UNSAFE_CONFIG');
  });

  // 3. Linux bwrapCommandArgs emits --ro-bind for write-protected paths (.claude / .opencode)
  const bwrapArgs = bwrapCommandArgs({
    workspace: '/ws',
    cwd: '/ws',
    homeDir: '/tmp/h',
    tmpDir: '/tmp/t',
    deniedDir: '/tmp/d',
    deniedFile: '/tmp/f',
    nodeFile: '/usr/bin/node',
    maskedDirs: ['/ws/.git'],
    readOnlyPaths: ['/ws/.claude', '/ws/.opencode'],
    command: ['echo', 'hi'],
  });
  const roIdx = bwrapArgs.indexOf('/ws/.claude');
  assert.ok(roIdx > 0 && bwrapArgs[roIdx - 1] === '--ro-bind' && bwrapArgs[roIdx + 1] === '/ws/.claude');

  // 4. injectPreviewBridge skips leading HTML comments containing fake <head>
  const bridged = injectPreviewBridge('<!-- <head> --><!doctype html><html><head><title>T</title></head><body>ok</body></html>', 'tok123');
  assert.ok(bridged.startsWith('<!-- <head> --><!doctype html><html><head><script>'), 'Bridge must be injected inside real <head>, not inside leading comment');

  // 5. Ephemeral memory.search block + Crew history task purge + Hunk chmod preservation + Conclave >200-char title clamp
  await withTempDir(async dir => {
    const liveProv = {
      id: 'prov:live',
      label: 'Live Test Model',
      model: 'live-test',
      kind: 'http',
      available: true,
      async draft() { return { type: 'message', finish: 'done', text: 'OK' }; },
      async turn() { return { type: 'message', finish: 'done', text: 'OK' }; },
    };
    const app = await createApp({ dataDir: path.join(dir, 'data'), providers: new Map([[liveProv.id, liveProv]]), auth: false, startScheduler: false });
    try {
      const base = await app.listen(0);
      // Create a task with a workspace script having 0755 permissions, edit via /hunk, verify mode preserved
      const wsDir = path.join(app.runtime.store.dataDir, 'workspaces', 'hunk-test-ws');
      await fs.mkdir(wsDir, { recursive: true });
      const scriptPath = path.join(wsDir, 'run.sh');
      await fs.writeFile(scriptPath, '#!/bin/sh\necho v1\n', { mode: 0o755 });
      await fs.chmod(scriptPath, 0o755);
      const task = await app.runtime.createTask({
        title: 'Hunk mode test',
        objective: 'Check script mode',
        workspace: wsDir,
        workspaceKind: 'conversation',
        providers: [liveProv.id],
      });
      await fs.writeFile(scriptPath, '#!/bin/sh\necho v2\n');
      await fs.chmod(scriptPath, 0o755);
      const hunkRes = await fetch(`${base}/api/tasks/${encodeURIComponent(task.id)}/hunk`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ path: 'run.sh', content: '#!/bin/sh\necho v3\n' }),
      });
      assert.equal(hunkRes.status, 200);
      const stAfter = await fs.stat(scriptPath);
      if (process.platform !== 'win32') assert.equal(stAfter.mode & 0o111, 0o111, 'Hunk write must preserve execute bits');

      // Broker memory.search must be blocked when ephemeralSession is true
      app.runtime.broker.memory.saveMemory({ scope: 'global', kind: 'fact', title: 'Secret mem', content: 'SECRET_CROSS_SESSION_MEM' });
      const blockedMem = await app.runtime.broker._runReadOnly(
        task,
        task.id,
        { name: 'memory.search', args: { query: 'SECRET', scope: 'all' } },
        { outbound: { privacy: { ephemeralSession: true } } },
      );
      assert.equal(blockedMem.ok, false);
      assert.equal(blockedMem.error?.code, 'EPHEMERAL_SESSION');

      // Task with completed crew history must be purgeable (no CREW_HISTORY Catch-22) and clean up crew dir
      const crewId = 'crew-purge-test';
      const crewDir = path.join(app.runtime.store.dataDir, 'crews', crewId);
      await fs.mkdir(crewDir, { recursive: true });
      const workerWs = path.join(crewDir, 'worker-1');
      await fs.mkdir(workerWs, { recursive: true });
      const worker = await app.runtime.createTask({
        title: 'Crew worker',
        objective: 'Subtask',
        workspace: workerWs,
        workspaceKind: 'conversation',
        providers: [liveProv.id],
      });
      app.runtime.store.updateTask(worker.id, cur => {
        cur.status = 'completed';
        cur.crewMember = { crewId, parentId: task.id, role: 'scout' };
        return cur;
      });
      app.runtime.store.putCrew({ id: crewId, parentId: task.id, status: 'applied', members: { scout: worker.id }, createdAt: new Date().toISOString() });
      const delRes = await fetch(`${base}/api/tasks/${encodeURIComponent(task.id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: '{}',
      });
      assert.equal(delRes.status, 200, 'Task with idle crew history must be deletable');
      await assert.rejects(() => fs.stat(crewDir), /ENOENT/, 'Managed crew directory must be cleaned up on purge');

      // POST /api/conclave/run with >200-char formationName must clamp title instead of 400
      const longName = 'F'.repeat(220);
      const conclaveRes = await fetch(`${base}/api/conclave/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ mission: 'Short mission', formationName: longName, mode: 'parallel', agents: ['coder'] }),
      });
      assert.equal(conclaveRes.status, 202);
      const cJson = await conclaveRes.json();
      assert.ok(cJson.task?.title?.length <= 200);
      app.runtime.cancel(cJson.task.id);
    } finally {
      await app.close();
    }
  });
});

test('v0.3.1 HTTP 400 HyperTuner sampling fallback & retry_scheduled formatting', async () => {
  const http = await import('node:http');
  const { HttpProvider } = await import('../src/providers.mjs');

  const receivedBodies = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      receivedBodies.push(body);
      // Simulate Venice model rejecting optional HyperTuner sampling params (min_p / presence_penalty)
      if (body.min_p !== undefined || body.presence_penalty !== undefined) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported sampling parameter: min_p' } }));
        return;
      }
      if (body.model === 'always-400-model') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Model deprecated on upstream gateway' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'Clean retry succeeded!' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    const client = new HttpProvider({
      id: 'venice',
      label: 'Venice',
      protocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'abliteration-abliterated-model-large-flash',
      apiKey: 'test-key-secret-123',
      available: true,
    });
    const choice = {
      id: 'venice-catalog:abliteration-abliterated-model-large-flash',
      model: 'abliteration-abliterated-model-large-flash',
      label: 'Abliterated Large Flash',
      kind: 'catalog',
      protocol: 'openai-chat',
      baseUrl: 'https://api.venice.ai/api/v1',
      maxOutputTokens: 1024,
    };
    const res = await client.plainChat(
      choice,
      [{ role: 'user', content: 'hi frne!' }],
      undefined,
      { temperature: 0.85, top_p: 0.96, min_p: 0.06, presence_penalty: 0.2 },
      { privacy: { localOnly: false } },
    );
    assert.equal(res.type, 'message');
    assert.equal(res.text, 'Clean retry succeeded!');
    assert.equal(receivedBodies.length, 2, 'Should retry once without optional sampling params on HTTP 400');
    assert.equal(receivedBodies[0].min_p, 0.06);
    assert.equal(receivedBodies[1].min_p, undefined);
    assert.equal(receivedBodies[1].presence_penalty, undefined);

    // Final HTTP 400 must surface concise sanitized upstream error detail
    const badRes = await client.plainChat(
      { ...choice, model: 'always-400-model' },
      [{ role: 'user', content: 'hi' }],
      undefined,
      {},
      { privacy: { localOnly: false } },
    );
    assert.equal(badRes.type, 'error');
    assert.equal(badRes.httpStatus, 400);
    assert.match(badRes.message, /Model deprecated on upstream gateway/);

    // Verify bundled frontend defensive retry_scheduled formatter never prints "Attempt undefined of undefined"
    const appSrc = await readAppBundleJs();
    assert.ok(!appSrc.includes('Attempt ${data.retry} of ${data.maxRetries}. Waiting until'), 'Legacy unguarded retry_scheduled formatter must be replaced');
    const runtimeRecoverySrc = await fs.readFile(path.join(process.cwd(), 'src', 'runtime-recovery.mjs'), 'utf8');
    assert.match(runtimeRecoverySrc, /retry:\s*priorTransient \+ 1,\s*maxRetries:\s*2/);
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});
