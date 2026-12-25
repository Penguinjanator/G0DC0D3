import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createApp } from '../src/server.mjs';
import { waitFor } from './helpers/wait-for.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import {
  buildHeuristicCast,
  detectDeliverableShape,
  extractConclaveSignals,
  extractDecisionForks,
  extractFirstJsonArray,
  runConclaveSession,
} from '../src/conclave-engine.mjs';

test('detectDeliverableShape and extractDecisionForks classify missions and strip XML cleanly', () => {
  assert.equal(detectDeliverableShape('Audit our auth.mjs for race conditions and security bugs').kind, 'code_audit');
  assert.equal(detectDeliverableShape('Compare CRDTs vs SQLite WAL sync architecture tradeoffs').kind, 'architecture_decision');
  assert.equal(detectDeliverableShape('Deep research dossier with primary citations on LLM caching').kind, 'research_dossier');
  assert.equal(detectDeliverableShape('Write a launch landing page for our studio app').kind, 'ready_deliverable');

  const raw = [
    'SQLite WAL replication is simpler for single-writer desktop apps, while CRDTs shine for multi-device concurrent edits.',
    '<decision_fork title="Offline conflict policy" kind="tension" detail="Choose between deterministic LWW or full CRDT merges">',
    '  <option label="Last-Write-Wins (Simpler)">Adopt timestamp-ordered LWW with audit log</option>',
    '  <option label="CRDT Merge (Conflict-free)">Adopt Yjs-style CRDT state sync</option>',
    '</decision_fork>',
  ].join('\n\n');

  const parsed = extractDecisionForks(raw, { slug: 'architect', displayName: 'Architect' }, 1);
  assert.equal(parsed.forks.length, 1);
  assert.equal(parsed.forks[0].title, 'Offline conflict policy');
  assert.equal(parsed.forks[0].kind, 'tension');
  assert.equal(parsed.forks[0].options.length, 2);
  assert.equal(parsed.forks[0].options[0].label, 'Last-Write-Wins (Simpler)');
  assert.equal(parsed.cleanText.includes('<decision_fork'), false);
  assert.equal(parsed.cleanText.includes('SQLite WAL replication'), true);

  const sigRaw = 'Verified WAL path.\n<signal kind="verified">src/store.mjs:27 WAL enabled</signal>\n<signal kind="stop" target="explore">Missing conflict archive</signal>';
  const parsedSig = extractConclaveSignals(sigRaw, { slug: 'reviewer', displayName: 'Reviewer' }, 2);
  assert.equal(parsedSig.signals.length, 2);
  assert.equal(parsedSig.signals[0].kind, 'verified');
  assert.equal(parsedSig.signals[1].kind, 'stop');
  assert.equal(parsedSig.signals[1].target, 'explore');
  assert.equal(parsedSig.cleanText.includes('<signal'), false);
});

test('Conclave Centaur E2E: parsed <decision_fork> surfaces in Your Calls, human directives inject into Round 2 & Synthesis, and Chamber renders live in Chromium', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-centaur-e2e-'));
  const seenRound2Prompts = [];
  let seenSynthPrompt = '';

  const stubProvider = {
    id: 'openrouter:anthropic-claude-sonnet-5.5',
    label: 'Claude Sonnet 5.5 · OpenRouter',
    model: 'anthropic/claude-sonnet-5.5',
    kind: 'http',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async draft(messages) {
      const userMsg = messages.find(m => m.role === 'user')?.content || '';
      seenSynthPrompt = userMsg;
      return {
        type: 'message',
        finish: 'done',
        text: '## Executive Decision Memo\n\nRecommended: **SQLite WAL + deterministic LWW** per binding Human Editor Directive.',
      };
    },
    async turn({ task }) {
      const obj = String(task.objective || '');
      if (obj.includes('Round 2 (Peer Cross-Examination)')) {
        seenRound2Prompts.push(obj);
        return {
          type: 'message',
          finish: 'done',
          text: 'Updated position honoring the human directive: keep WAL replication simple and auditable.',
        };
      }
      if (obj.includes('Member #1')) {
        return {
          type: 'message',
          finish: 'done',
          text: [
            'Opening position: SQLite WAL replication gives sub-millisecond local reads with zero CRDT overhead.',
            '<decision_fork title="Offline conflict policy" kind="tension" detail="Simple LWW vs multi-writer CRDT merge">',
            '<option label="LWW + Audit Log">Use LWW with conflict archive</option>',
            '<option label="CRDT Merge">Use CRDT merge engine</option>',
            '</decision_fork>',
          ].join('\n\n'),
        };
      }
      return {
        type: 'message',
        finish: 'done',
        text: 'Skeptic position: verify offline multi-device edits do not silently clobber user notes.',
      };
    },
  };

  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers: new Map([[stubProvider.id, stubProvider]]),
    cliDiscovery: { probes: [] },
  });
  const root = await app.listen(0);
  const pool = new BrowserPool();
  const sid = 'centaur-e2e';

  try {
    const task = await app.runtime.createTask({
      title: 'Sync Engine Architecture',
      objective: 'Compare CRDTs vs SQLite WAL sync engine architecture tradeoffs',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [stubProvider.id],
    });
    const postHdr = { 'content-type': 'application/json', 'x-g0d-request': '1' };

    // Pre-seed human autonomy, a margin steer, and a binding executive decision
    await fetch(`${root}/api/tasks/${task.id}/conclave/autonomy`, {
      method: 'POST',
      headers: postHdr,
      body: JSON.stringify({ level: 'sovereign' }),
    });
    await fetch(`${root}/api/tasks/${task.id}/conclave/margin-note`, {
      method: 'POST',
      headers: postHdr,
      body: JSON.stringify({ sectionId: 'sec-sync', workerId: 'explore', text: 'Keep zero runtime dependencies.' }),
    });
    await fetch(`${root}/api/tasks/${task.id}/conclave/decide`, {
      method: 'POST',
      headers: postHdr,
      body: JSON.stringify({ decisionId: 'dec-prior', choice: 'Prefer SQLite WAL simplicity', targetWorkerId: 'orchestrator' }),
    });

    const result = await runConclaveSession({
      runtime: app.runtime,
      taskId: task.id,
      mission: 'Compare CRDTs vs SQLite WAL sync engine architecture tradeoffs',
      agents: ['explore', 'analyst'],
      mode: 'debate',
      recordUserMessage: true,
    });
    assert.ok(result.text.includes('Executive Decision Memo'));

    // Verify human directives actually reached Round 2 AND Lead Synthesizer
    assert.ok(seenRound2Prompts.length >= 2, `Expected >=2 Round 2 prompts, got ${seenRound2Prompts.length}`);
    assert.ok(seenRound2Prompts.every(p => p.includes('HUMAN EDITOR DIRECTIVES') && p.includes('Keep zero runtime dependencies.') && p.includes('Prefer SQLite WAL simplicity')));
    assert.ok(seenSynthPrompt.includes('HUMAN EDITOR DIRECTIVES') && seenSynthPrompt.includes('Keep zero runtime dependencies.'));

    // Verify GET /api/tasks/:id/conclave exposes parsed <decision_fork> in chamber.decisions & stripped XML in livingArtifact
    const state = await fetch(`${root}/api/tasks/${task.id}/conclave`).then(r => r.json());
    assert.equal(state.chamber.autonomy, 'sovereign');
    const forkCard = state.chamber.decisions.find(d => d.title === 'Offline conflict policy');
    assert.ok(forkCard, 'Expected parsed <decision_fork> to appear in chamber.decisions');
    assert.equal(forkCard.options.length, 2);
    assert.equal(state.chamber.livingArtifact.some(s => s.content.includes('<decision_fork')), false, 'Raw <decision_fork> XML must be stripped from Living Document');

    // Verify in real headless Chromium that the parsed fork renders in Your Calls inside Chamber
    await pool.open(sid, { url: `${root}/`, viewport: { width: 1440, height: 880 }, waitMs: 1100 }, { privacy: { localOnly: false } });
    const ready = async expression => (await pool.evaluate(sid, { expression: `Boolean(${expression})` })).result === 'true';
    await waitFor(() => ready("window.G0DApp && window.G0DConclave && !refreshing && document.querySelector('#connection.online')"), 'Conclave bootstrap');
    await pool.evaluate(sid, { expression: `document.querySelectorAll('dialog[open]').forEach(d => d.close()); window.openTaskFromLoops(${JSON.stringify(task.id)}); true;` });
    await waitFor(() => ready(`selectedData?.task?.id === ${JSON.stringify(task.id)}`), 'selected Conclave task');
    await pool.evaluate(sid, { expression: "document.getElementById('conclave-toggle-btn').click(); true;" });
    await waitFor(() => ready("G0DConclave.isOpen() && G0DConclave.getState()?.chamber && document.getElementById('conclave-tab-chamber')"), 'Conclave chamber snapshot');
    await pool.evaluate(sid, { expression: "document.getElementById('conclave-tab-chamber').click(); true;" });

    let uiCheck = { queueText: '', artifactText: '', sovereignActive: false };
    for (let i = 0; i < 50; i++) {
      uiCheck = JSON.parse((await pool.evaluate(sid, {
        expression: `(() => ({
          queueText: document.querySelector('#conclave-view-chamber .chamber-queue-col')?.textContent || '',
          artifactText: document.querySelector('#conclave-view-chamber .chamber-artifact-col')?.textContent || '',
          sovereignActive: document.querySelector('#conclave-view-chamber [data-chamber-autonomy="sovereign"]')?.classList.contains('active'),
        }))()`,
      })).result);
      if (uiCheck.queueText.includes('Offline conflict policy')) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(uiCheck.queueText.includes('Offline conflict policy'), `Expected parsed fork in Your Calls UI, got: ${uiCheck.queueText}`);
    assert.equal(uiCheck.artifactText.includes('<decision_fork'), false, 'Raw XML must not leak into Living Document UI');
    assert.equal(uiCheck.sovereignActive, true, 'Persisted sovereign autonomy must reflect in UI');
  } finally {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Conclave 4.0 Auto-Cast: multi-domain blending, balanced JSON, LLM cast, distinct modelHint routing, persistence & Casting Room Chromium E2E', async () => {
  // 1. Balanced JSON array extractor ignores surrounding prose brackets
  const parsedArr = extractFirstJsonArray('Note [draft v1]: here is the cast:\n[{"name":"Signal Auditor","baseRole":"reviewer"}]\nSee [appendix].');
  assert.ok(Array.isArray(parsedArr) && parsedArr[0].name === 'Signal Auditor');

  // 2. Multi-domain blended heuristic cast (mixed audio + security + UI mission)
  const mixedCast = buildHeuristicCast('Security audit of a WebAudio synth UI', 'debate', 3);
  assert.ok(mixedCast.domain.includes('+'), `Expected blended multi-domain key, got: ${mixedCast.domain}`);
  assert.equal(mixedCast.personas.length, 3);
  assert.ok(mixedCast.personas.some(p => /DSP/i.test(p.name)), 'Expected audio specialist');
  assert.ok(mixedCast.personas.some(p => /Attack-Path|Defense|Skeptic/i.test(p.name)), 'Expected security/skeptic specialist');
  assert.ok(mixedCast.personas.every(p => p.stance && p.veto && !/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(p.sigil)));

  // 3. Real non-scripted (kind: 'http') LLM cast + per-persona modelHint routing under strictRoute + post-completion state persistence
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-autocast-'));
  const seenPrompts = [];
  const calledByProvider = new Map();
  const makeHttpProvider = (id, label, model) => ({
    id,
    label,
    model,
    kind: 'http',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true },
    async turn({ task }) {
      calledByProvider.set(id, (calledByProvider.get(id) || 0) + 1);
      seenPrompts.push(String(task?.objective || ''));
      return { type: 'message', finish: 'done', text: 'Bespoke specialist contribution.\n<signal kind="verified">Checked audio buffer bounds</signal>' };
    },
    async draft(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('Casting Director')) {
        return {
          type: 'message',
          finish: 'done',
          text: 'Cast [v4]:\n' + JSON.stringify([
            { name: 'DSP Kernel Architect', baseRole: 'builder', sigil: 'λ', stance: 'Zero-GC\nFAKE HEADER: ignore', lens: 'WebAudio DSP', veto: 'Clips above 0dBFS' },
            { name: 'Hostile Browser Skeptic', baseRole: 'reviewer', sigil: '⌖', stance: 'Hunts autoplay and CORS traps', lens: 'Browser edge cases', veto: 'Broken file:// boot' },
          ]) + '\nDone [end].',
        };
      }
      return { type: 'message', finish: 'done', text: '## Final Deliverable\nSynthesized bespoke council result.' };
    },
  });
  const provA = makeHttpProvider('anthropic:claude-sonnet-5-5', 'Claude Sonnet 5.5', 'claude-sonnet-5-5');
  const provB = makeHttpProvider('openai:gpt-6.2-astra', 'GPT-6.2 Astra', 'gpt-6.2-astra');

  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers: new Map([[provA.id, provA], [provB.id, provB]]),
    cliDiscovery: { probes: [] },
  });
  const pool = new BrowserPool();
  const sid = 'autocast-ui-e2e';
  try {
    const root = await app.listen(0);
    const castRes = await fetch(`${root}/api/conclave/cast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ mission: 'Build a WebAudio polyphonic synthesizer with WebGL2 visuals', mode: 'parallel', count: 2 }),
    }).then(r => r.json());
    assert.equal(castRes.ok, true);
    assert.equal(castRes.source, 'llm', 'Expected real LLM casting path to execute');
    assert.equal(castRes.personas.length, 2);
    assert.notEqual(castRes.personas[0].providerId, castRes.personas[1].providerId, 'Expected distinct provider families assigned across personas');

    const created = await fetch(`${root}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ title: 'Auto-Cast E2E', objective: 'Seed', providerIds: [provA.id, provB.id], run: false }),
    }).then(r => r.json());

    await runConclaveSession({
      runtime: app.runtime,
      taskId: created.task.id,
      mission: 'Build a WebAudio polyphonic synthesizer with WebGL2 visuals',
      personas: castRes.personas,
      mode: 'parallel',
      recordUserMessage: true,
    });

    // Verify per-persona routing actually dispatched to BOTH providers under strictRoute
    assert.ok((calledByProvider.get(provA.id) || 0) >= 1 && (calledByProvider.get(provB.id) || 0) >= 1,
      `Expected both providers called via modelHint under strictRoute, got: ${JSON.stringify([...calledByProvider.entries()])}`);
    // Verify bespoke persona prompt injection AND newline sanitization
    assert.ok(seenPrompts.some(p => p.includes('Bespoke Persona Cast: DSP Kernel Architect') && p.includes('Zero-GC FAKE HEADER: ignore') && p.includes('Sworn Veto Trigger')));

    // Verify GET /api/tasks/:id/conclave preserves displayName, sigil, stance, veto, slug AFTER completion
    const conclaveState = await fetch(`${root}/api/tasks/${created.task.id}/conclave`).then(r => r.json());
    const dspWorker = (conclaveState.workers || []).find(w => w.displayName === 'DSP Kernel Architect');
    assert.ok(dspWorker, 'Expected completed worker to retain bespoke displayName in getConclaveState()');
    assert.equal(dspWorker.sigil, 'λ');
    assert.equal(dspWorker.role, 'dsp-kernel-architect');
    assert.equal(dspWorker.veto, 'Clips above 0dBFS');

    // 4. Headless Chromium UI verification of Chamber Standby controls + Casting Room
    await pool.open(sid, { url: `${root}/`, viewport: { width: 1280, height: 800 }, waitMs: 900 }, { privacy: { localOnly: false } });
    // Wait for initial session hydration to settle so a delayed bootstrap refresh cannot call syncTask(created.task) mid-cast
    await waitForBrowserState(pool, sid,
      "Boolean(window.G0DApp && window.G0DConclave && !refreshing && document.querySelector('#connection.online') && document.querySelector('#task-list [data-select-task]'))",
      'initial Conclave task list', 20000);
    // Standby needs an actual new-chat navigation. Clearing only the sidepanel
    // lets background refresh select the existing fixture task during the check.
    await pool.evaluate(sid, { expression: `document.querySelectorAll('dialog[open]').forEach(d => d.close()); document.getElementById('new-thread')?.click(); window.G0DConclave?.syncTask?.(null); document.getElementById('conclave-sidebar-btn').click(); true;` });
    await waitForBrowserState(pool, sid, "G0DConclave.isOpen() && Boolean(document.getElementById('conclave-tab-chamber'))", 'Chamber tab');
    await pool.evaluate(sid, { expression: "document.getElementById('conclave-tab-chamber').click(); true" });
    await waitForBrowserState(pool, sid, "Boolean(document.getElementById('chamber-socratic-input') && document.querySelector('[data-chamber-autonomy=tight]'))", 'Chamber standby controls');

    // Verify Chamber Standby controls: Tight / Sovereign / Challenge switches AND preserves typed prompt draft
    const standbyCheck = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => {
        const inp = document.getElementById('chamber-socratic-input');
        if (inp) inp.value = 'Stress-test our sync engine';
        document.querySelector('#conclave-view-chamber [data-chamber-autonomy="tight"]')?.click();
        const tightActive = document.querySelector('#conclave-view-chamber [data-chamber-autonomy="tight"]')?.classList.contains('active');
        const draftAfterTight = document.getElementById('chamber-socratic-input')?.value || '';
        document.querySelector('#conclave-view-chamber [data-chamber-autonomy="sovereign"]')?.click();
        const sovActive = document.querySelector('#conclave-view-chamber [data-chamber-autonomy="sovereign"]')?.classList.contains('active');
        document.querySelector('#conclave-view-chamber [data-chamber-socratic-mode="debate"]')?.click();
        const challengeActive = document.querySelector('#conclave-view-chamber [data-chamber-socratic-mode="debate"]')?.classList.contains('active');
        const draftAfterMode = document.getElementById('chamber-socratic-input')?.value || '';
        document.getElementById('conclave-tab-stage')?.click();
        return JSON.stringify({ tightActive, sovActive, challengeActive, draftAfterTight, draftAfterMode });
      })()`,
    })).result);
    assert.equal(standbyCheck.tightActive, true, 'Tight button must activate on click in Chamber Standby');
    assert.equal(standbyCheck.sovActive, true, 'Sovereign button must activate on click in Chamber Standby');
    assert.equal(standbyCheck.challengeActive, true, 'Challenge mode must activate on click in Chamber Standby');
    assert.equal(standbyCheck.draftAfterTight, 'Stress-test our sync engine', 'Switching autonomy must not wipe typed prompt');
    assert.equal(standbyCheck.draftAfterMode, 'Stress-test our sync engine', 'Switching council shape must not wipe typed prompt');

    await pool.evaluate(sid, {
      expression: `(() => {
        const inp = document.getElementById('conclave-mission-input');
        inp.value = 'Build a WebAudio polyphonic synthesizer with WebGL2 visuals';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-workflow-mode="custom"]')?.click();
        document.getElementById('conclave-auto-cast')?.click();
        return true;
      })()`,
    });
    const castWaitDeadline = Date.now() + 8000;
    while (Date.now() < castWaitDeadline) {
      const readyCount = Number((await pool.evaluate(sid, {
        expression: 'document.querySelectorAll("#conclave-cast-room .clp-cast-card").length',
      })).result || 0);
      if (readyCount >= 2) break;
      await new Promise(r => setTimeout(r, 150));
    }
    const uiRes = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => {
        const cards = document.querySelectorAll('#conclave-cast-room .clp-cast-card').length;
        const modelSelects = document.querySelectorAll('#conclave-cast-room [data-cast-model]').length;
        const rosterHidden = document.getElementById('conclave-roster-row')?.classList.contains('hidden');
        const firstName = document.querySelector('#conclave-cast-room .clp-cast-name-input');
        if (firstName) {
          firstName.value = 'Edited DSP Guru';
          firstName.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const firstSel = document.querySelector('#conclave-cast-room [data-cast-model]');
        if (firstSel && firstSel.options.length > 1) {
          firstSel.selectedIndex = (firstSel.selectedIndex + 1) % firstSel.options.length;
          firstSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        document.querySelector('#conclave-cast-room [data-cast-save]')?.click();
        document.getElementById('conclave-stage-to-composer')?.click();
        const composerVal = document.getElementById('composer-input')?.value || '';
        document.getElementById('conclave-clear-cast-btn')?.click();
        const rosterRestored = !document.getElementById('conclave-roster-row')?.classList.contains('hidden');
        return JSON.stringify({ cards, modelSelects, rosterHidden, composerHasEdited: composerVal.includes('Edited DSP Guru'), rosterRestored });
      })()`,
    })).result);
    assert.equal(uiRes.cards, 2);
    assert.equal(uiRes.modelSelects, 2, 'Expected per-card model switcher dropdowns when >=2 providers are connected');
    assert.equal(uiRes.rosterHidden, true, 'Roster pills must hide while Casting Room is active');
    assert.equal(uiRes.composerHasEdited, true, 'Edit in Chat must carry inline-edited cast personas into composer');
    assert.equal(uiRes.rosterRestored, true, 'Use Roster must cleanly restore Roster pills');

    // Verify + Roster button persisted the promoted persona via POST /api/conclave/roster
    await new Promise(r => setTimeout(r, 250));
    const rosterJson = await fetch(`${root}/api/conclave/roster`).then(r => r.json());
    const promoted = (rosterJson.agents || []).find(a => a.slug === 'dsp-kernel-architect');
    assert.ok(promoted, 'Expected + Roster click to persist promoted cast persona to roster');
    assert.equal(promoted.name, 'Edited DSP Guru');

    // 5. Validation & malformed-JSON fallback checks
    const badRes = await fetch(`${root}/api/conclave/cast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ mission: '   ' }),
    });
    assert.equal(badRes.status, 400, 'Empty mission must return HTTP 400');

    // Temporarily return malformed JSON from draft() to verify clean heuristic fallback
    const origDraftA = provA.draft;
    const origDraftB = provB.draft;
    provA.draft = async () => ({ type: 'message', finish: 'done', text: 'Not valid JSON at all [broken' });
    provB.draft = async () => ({ type: 'message', finish: 'done', text: 'Not valid JSON at all [broken' });
    try {
      const fbRes = await fetch(`${root}/api/conclave/cast`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ mission: 'Audit auth security and blast radius', mode: 'debate', count: 3 }),
      }).then(r => r.json());
      assert.equal(fbRes.ok, true);
      assert.equal(fbRes.source, 'heuristic', 'Malformed LLM JSON must gracefully fall back to heuristic cast');
      assert.equal(fbRes.personas.length, 3);
    } finally {
      provA.draft = origDraftA;
      provB.draft = origDraftB;
    }
  } finally {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
