import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { openConclaveFixture } from './helpers/conclave-browser.mjs';
import { waitForBrowserState } from './helpers/browser-state.mjs';

test('Conclave parallel agent.spawn fan-out runs concurrently, detects file overlaps, streams SSE events, and supports steer API', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-unit-'));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-repo-'));
  await fs.writeFile(path.join(workDir, 'shared.js'), 'export const x = 42;\n');

  let mainTurns = 0;
  let concurrentNow = 0;
  let maxConcurrent = 0;

  const provider = {
    id: 'mock:conclave-worker',
    label: 'Mock Conclave Frontier',
    model: 'mock-conclave-1',
    kind: 'scripted',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(context, opts = {}) {
      const obj = String(context?.task?.objective || '');
      if (obj.startsWith('Specialist role:')) {
        concurrentNow += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrentNow);
        try {
          // Step 1: read shared.js so both subagents touch the same file (conflict detection test)
          if ((context.task.calls || 1) === 1 && context.tools?.length) {
            await new Promise(r => setTimeout(r, 110));
            return {
              type: 'tool',
              calls: [{ id: `r-${Math.random().toString(36).slice(2, 7)}`, name: 'repo.read', args: { path: 'shared.js' } }],
            };
          }
          await new Promise(r => setTimeout(r, 60));
          opts.onDelta?.({ type: 'text', text: 'Inspected shared.js cleanly.' });
          return { type: 'message', finish: 'done', text: `Report from ${obj.split('\n')[0]}: shared.js exports x=42.` };
        } finally {
          concurrentNow -= 1;
        }
      }
      mainTurns += 1;
      if (mainTurns === 1) {
        return {
          type: 'tool',
          calls: [
            { id: 'spawn-explore-1', name: 'agent.spawn', args: { role: 'explore', prompt: 'Map shared.js exports' } },
            { id: 'spawn-reviewer-2', name: 'agent.spawn', args: { role: 'reviewer', prompt: 'Audit shared.js for bugs' } },
          ],
        };
      }
      return { type: 'message', finish: 'done', text: 'Both parallel specialists finished and reported back.' };
    },
  };

  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers: new Map([[provider.id, provider]]),
    cliDiscovery: { probes: [] },
  });
  const root = await app.listen(0);

  try {
    const task = await app.runtime.createTask({
      title: 'Parallel Conclave Test',
      objective: 'Analyze shared.js using parallel specialists.',
      workspace: workDir,
      providers: [provider.id],
      permissionRules: [{ tool: '*', action: 'allow' }],
    });
    const taskId = task.id;

    // Subscribe to runtime stream events
    const streamed = [];
    const unsub = app.runtime.subscribeStream(taskId, ev => streamed.push(ev));

    await app.runtime.run(taskId);
    unsub();

    // Assert genuine concurrent execution
    assert.ok(maxConcurrent >= 2, `Expected >=2 concurrent subagents, got maxConcurrent=${maxConcurrent}`);
    assert.ok(streamed.some(e => e.type === 'subagent.started'), 'Expected subagent.started SSE event');
    assert.ok(streamed.some(e => e.type === 'subagent.progress'), 'Expected subagent.progress SSE event');
    assert.ok(streamed.some(e => e.type === 'subagent.completed'), 'Expected subagent.completed SSE event');

    // Assert GET /api/tasks/:id/conclave returns unified state + file overlap detection
    const conclave = await fetch(`${root}/api/tasks/${encodeURIComponent(taskId)}/conclave`).then(r => r.json());
    assert.equal(conclave.mode, 'swarm');
    assert.equal(conclave.workers.length, 2);
    assert.equal(conclave.stats.completedWorkers, 2);
    assert.ok(conclave.workers.every(w => w.status === 'completed' && w.files.includes('shared.js')));
    assert.ok(conclave.fileConflicts.some(c => c.file === 'shared.js' && c.owners.length === 2), 'Expected shared.js overlap detected');

    // Assert POST /api/tasks/:id/conclave/steer succeeds cleanly
    const steerRes = await fetch(`${root}/api/tasks/${encodeURIComponent(taskId)}/conclave/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ workerId: 'spawn-explore-1', message: 'Focus on edge cases too.' }),
    }).then(r => r.json());
    assert.equal(steerRes.ok, true);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test('Conclave UI renders Stage, Cards, Timeline, Arena Race, Worker Inspector, and Light theme with 0 errors and 0 inline styles', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-ui-'));
  const stub = {
    id: 'openrouter:anthropic-claude-sonnet-5.5',
    label: 'Claude Sonnet 5.5 · OpenRouter',
    model: 'anthropic/claude-sonnet-5.5',
    kind: 'http',
    tier: 'frontier',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
  };
  const app = await createApp({
    dataDir: dir,
    auth: false,
    providers: new Map([[stub.id, stub]]),
    cliDiscovery: { probes: [] },
  });
  const root = await app.listen(0);
  const pool = new BrowserPool();
  const sid = 'conclave-ui';

  try {
    const click = await openConclaveFixture(app, pool, sid, root);
    // Keep the preview on the chosen workers until the explicit Arena switch.
    await pool.sessions.get(sid).send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await pool.evaluate(sid, {
      expression: `(() => {
        window.__CONCLAVE_ERRORS = [];
        window.addEventListener('error', e => window.__CONCLAVE_ERRORS.push(e.message));
        window.addEventListener('unhandledrejection', e => window.__CONCLAVE_ERRORS.push(String(e.reason)));
        return true;
      })()`,
    });

    // Open Conclave via sidebar button
    await click('#conclave-sidebar-btn', 350);
    const openCheck = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => ({
        open: window.G0DConclave?.isOpen(),
        inlineStyles: document.querySelectorAll('#conclave-dock [style]').length,
        hasPresets: document.querySelectorAll('[data-conclave-preset]').length,
      }))()`,
    })).result);
    assert.equal(openCheck.open, true);
    assert.equal(openCheck.inlineStyles, 0);
    assert.equal(openCheck.hasPresets, 2);

    // Click Preview Swarm, switch across Cards & Timeline & inspect a worker
    await click('#conclave-demo-btn', 350);
    await click('[data-conclave-lens="cards"]', 250);
    const cardCount = JSON.parse((await pool.evaluate(sid, { expression: `document.querySelectorAll('.conclave-card').length` })).result);
    assert.equal(cardCount, 3);

    // Inspect first worker & steer in demo mode
    const firstWorkerSelector = await pool.evaluate(sid, { expression: `JSON.stringify('[data-conclave-select="' + CSS.escape(document.querySelector('[data-conclave-select]').dataset.conclaveSelect) + '"]')` });
    await click(JSON.parse(firstWorkerSelector.result), 250);
    const inspectorVisible = JSON.parse((await pool.evaluate(sid, { expression: `!document.querySelector('#conclave-inspector')?.classList.contains('hidden')` })).result);
    assert.equal(inspectorVisible, true);

    await click('[data-conclave-lens="timeline"]', 250);

    // Switch to Conclave 3.0 Chamber: verify Living Artifact, Inline Margin Note, Decision Queue & Autonomy Dial
    await click('[data-conclave-lens="chamber"]', 250);
    const chamberCheck = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => ({
        sections: document.querySelectorAll('#conclave-view-chamber .chamber-section').length,
        decisions: document.querySelectorAll('#conclave-view-chamber .chamber-dec-card').length,
        dialBtns: document.querySelectorAll('#conclave-view-chamber .chamber-dial-btn').length,
        ribbonNodes: document.querySelectorAll('#conclave-view-chamber .chamber-ribbon-node').length,
        keycaps: document.querySelectorAll('#conclave-view-chamber .chamber-keycap').length,
        hasNudgeBar: Boolean(document.getElementById('chamber-nudge-input')),
        inlineStyles: document.querySelectorAll('#conclave-view-chamber [style]').length,
      }))()`,
    })).result);
    assert.equal(chamberCheck.sections, 3);
    assert.equal(chamberCheck.decisions, 2);
    assert.equal(chamberCheck.dialBtns, 3);
    assert.equal(chamberCheck.ribbonNodes, 3);
    assert.equal(chamberCheck.keycaps, 2);
    assert.equal(chamberCheck.hasNudgeBar, true);
    assert.equal(chamberCheck.inlineStyles, 0);

    // Open margin note on first section, submit a steer note, endorse a section, resolve first decision, nudge council, toggle Autonomy Dial
    await click('[data-chamber-note-open="demo-sec-1"]', 150);
    const chamberInteract = JSON.parse((await pool.evaluate(sid, {
      expression: `(() => {
        const inp = document.querySelector('#conclave-view-chamber [data-chamber-note-input]');
        if (inp) {
          inp.value = 'Keep this concise and verify edge cases.';
          inp.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
        document.querySelector('#conclave-view-chamber [data-chamber-lock]')?.click();
        document.querySelector('#conclave-view-chamber [data-chamber-decide]')?.click();
        document.querySelector('#conclave-view-chamber [data-chamber-autonomy="sovereign"]')?.click();
        const nudge = document.getElementById('chamber-nudge-input');
        if (nudge) {
          nudge.value = 'Prioritize zero-dependency simplicity.';
          nudge.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
        return {
          noteChips: document.querySelectorAll('#conclave-view-chamber .chamber-margin-chip').length,
          lockedSections: document.querySelectorAll('#conclave-view-chamber .chamber-section.is-locked').length,
          resolvedCards: document.querySelectorAll('#conclave-view-chamber .chamber-dec-card.is-resolved').length,
          sovereignActive: document.querySelector('#conclave-view-chamber [data-chamber-autonomy="sovereign"]')?.classList.contains('active'),
        };
      })()`,
    })).result);
    assert.equal(chamberInteract.noteChips, 2);
    assert.equal(chamberInteract.lockedSections, 1);
    assert.equal(chamberInteract.resolvedCards, 1);
    assert.equal(chamberInteract.sovereignActive, true);

    await click('[data-conclave-lens="stage"]', 250);

    // Creating the backend fixture below can select a new task on the next poll,
    // which correctly stops the demo. Finish the demo checks first.
    // Verify Arena Race mode renders cleanly too
    await pool.evaluate(sid, { expression: `window.G0DConclave.startDemo(5); true;` });
    const arenaMode = (await pool.evaluate(sid, { expression: `window.G0DConclave.getState()?.mode` })).result;
    assert.equal(arenaMode, 'arena');

    // Verify backend Chamber HITL endpoints (autonomy, margin-note, decide)
    const cTask = await app.runtime.createTask({
      title: 'Chamber Backend Test',
      objective: 'Chamber backend HITL test',
      workspace: dir,
      workspaceKind: 'conversation',
      providers: [stub.id],
    });
    const cTid = cTask.id;
    const postHdr = { 'content-type': 'application/json', 'x-g0d-request': '1' };
    const autoRes = await fetch(`${root}/api/tasks/${cTid}/conclave/autonomy`, {
      method: 'POST',
      headers: postHdr,
      body: JSON.stringify({ level: 'sovereign' }),
    }).then(r => r.json());
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.conclave.chamber.autonomy, 'sovereign');
    const noteRes = await fetch(`${root}/api/tasks/${cTid}/conclave/margin-note`, {
      method: 'POST',
      headers: postHdr,
      body: JSON.stringify({ sectionId: 'sec-1', workerId: 'orchestrator', text: 'Simplify this module.' }),
    }).then(r => r.json());
    assert.equal(noteRes.ok, true);
    assert.equal(noteRes.conclave.chamber.marginNotes.length, 1);
    const decRes = await fetch(`${root}/api/tasks/${cTid}/conclave/decide`, {
      method: 'POST',
      headers: postHdr,
      body: JSON.stringify({ decisionId: 'dec-1', choice: 'Option A', targetWorkerId: 'orchestrator' }),
    }).then(r => r.json());
    assert.equal(decRes.ok, true);

    const errors = JSON.parse((await pool.evaluate(sid, { expression: `window.__CONCLAVE_ERRORS || []` })).result);
    assert.deepEqual(errors, []);
  } finally {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('first-use Conclave keeps both briefs until acceptance and offers setup actions', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-first-conclave-'));
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map(), startScheduler: false });
  const pool = new BrowserPool(), sid = 'first-conclave';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const click = await openConclaveFixture(app, pool, sid, await app.listen(0));
  await click('#conclave-sidebar-btn', 0);
  await waitForBrowserState(pool, sid, "document.querySelector('#conclave-launch-btn')?.textContent === 'Connect model'", 'connect action');
  await click('#conclave-launch-btn', 0);
  await waitForBrowserState(pool, sid, "document.querySelector('#settings-dialog').open", 'connection settings');
  const run = expression => pool.evaluate(sid, { expression });
  await run("document.querySelector('#settings-dialog').close(); true");
  // The catalog refresh after closing Settings can finish in the middle of
  // a real click. Chromium drops it if the pressed button gets replaced.
  const point = await run(`(() => {
    const button = document.querySelector('[data-workflow-mode="crew"]');
    button.scrollIntoView({block:'nearest', behavior:'instant'});
    const { x, y, width, height } = button.getBoundingClientRect();
    return JSON.stringify({ x: x + width / 2, y: y + height / 2 });
  })()`);
  const mouse = type => pool.sessions.get(sid).send('Input.dispatchMouseEvent', {
    type, ...JSON.parse(point.result), button: 'left', clickCount: 1,
  });
  await mouse('mousePressed');
  try { await run('window.G0DConclaveWorkflows.refresh().then(() => true)'); }
  finally { await mouse('mouseReleased'); }
  await waitForBrowserState(pool, sid, "Boolean(document.querySelector('[data-crew-project]'))", 'project setup action');
  await click('[data-crew-project]', 0);
  await waitForBrowserState(pool, sid, "document.querySelector('#create-dialog').open && document.querySelector('#create-form .verify-add').checkVisibility()", 'project checks');
  await run("document.querySelector('#create-dialog').close(); true");
  await click('[data-workflow-mode="guided"]', 0);
  const result = await run(`(async () => {
    const stage = document.querySelector('#conclave-mission-input');
    stage.value = 'Keep this brief';
    stage.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#conclave-tab-chamber').click();
    const field = () => document.querySelector('#chamber-socratic-input');
    field().value = 'Council question';
    field().dispatchEvent(new Event('input', { bubbles: true }));
    const submit = () => document.querySelector('#chamber-socratic-form').requestSubmit();
    submit();
    await Promise.resolve();
    document.querySelector('#conclave-tab-stage').click();
    document.querySelector('#conclave-tab-chamber').click();
    const drafts = [stage.value, field().value];
    const sent = [];
    window.launchNativeConclave = async ({ mission }) => { sent.push(mission); return true; };
    submit();
    await Promise.resolve();
    return JSON.stringify({ drafts, sent, stage: stage.value, chamber: field().value });
  })()`);
  assert.deepEqual(JSON.parse(result.result), {
    drafts: ['Keep this brief', 'Council question'], sent: ['Council question'], stage: 'Keep this brief', chamber: ''
  });
  assert.equal(app.runtime.listTasks().length, 0);
});

test('saving project checks refreshes Coding crew without starting it', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-crew-setup-'));
  const provider = { id: 'test-crew', kind: 'api', model: 'Test', available: true, capabilities: { tools: true } };
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[provider.id, provider]]), startScheduler: false });
  const pool = new BrowserPool(), sid = 'crew-setup';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const click = await openConclaveFixture(app, pool, sid, await app.listen(0));
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-crew-project-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const task = await app.runtime.createTask({
    workspace, objective: 'Review the project', providers: [provider.id], execution: { enabled: true },
  });
  const run = expression => pool.evaluate(sid, { expression });
  await run(`(async () => { await selectTask(${JSON.stringify(task.id)}); return true; })()`);
  await click('#conclave-sidebar-btn', 0);
  await click('[data-workflow-mode="crew"]', 0);
  await waitForBrowserState(pool, sid, "Boolean(document.querySelector('[data-crew-checks]'))", 'configure checks');
  await click('[data-crew-checks]', 0);
  await waitForBrowserState(pool, sid, "document.activeElement.matches('#checks-form .verify-add')", 'focus on Add check after crew settings load', 20000);
  await click('#checks-form .verify-add', 0);
  await waitForBrowserState(pool, sid, "document.querySelector('#checks-form .verify-value')?.checkVisibility()", 'command editor');
  await run("document.querySelector('#checks-form .verify-value').value = 'npm test'; true");
  await click('#checks-form .verify-apply', 0);
  await waitForBrowserState(pool, sid, "document.querySelector('#settings-checks').value === 'npm test'", 'command added');
  await click('#checks-form button[type=submit]', 0);
  await waitForBrowserState(pool, sid, "window.G0DApp.getSelectedData().task.checks?.length === 1", 'saved checks');
  await run("document.querySelector('#settings-dialog').close(); true");
  await waitForBrowserState(pool, sid, "Boolean(document.querySelector('[data-crew-launch]'))", 'start action after saving checks');
  assert.equal(app.runtime.getTask(task.id).calls, 0);
  assert.equal(app.runtime.crew.summary(task.id), null);
});

test('Verification suggests local checks, keeps commands off and saves structured file checks', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-verify-ui-'));
  const workspace = path.join(dir, 'repo');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'echo demo' } }));
  const provider = { id: 'verify', kind: 'api', model: 'Test', available: true, capabilities: { tools: true } };
  const app = await createApp({ dataDir: path.join(dir, 'state'), auth: false, providers: new Map([[provider.id, provider]]), startScheduler: false });
  const pool = new BrowserPool(), sid = 'verification-ui';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const click = await openConclaveFixture(app, pool, sid, await app.listen(0));
  const task = await app.runtime.createTask({ workspace, objective: 'Prepare an audit', providers: [provider.id], execution: { enabled: false } });
  const read = async expr => (await pool.evaluate(sid, { expression: expr })).result;
  const wait = (expr, label) => waitForBrowserState(pool, sid, expr, label, 20000);
  await read(`openCreate(undefined, {source:'project', sourcePath:${JSON.stringify(workspace)}}); true`);
  await wait("document.querySelectorAll('#create-form .check-chip').length === 2", 'project suggestions');
  await click('#create-form .check-chip:first-of-type', 0);
  assert.equal(await read("JSON.stringify([$('#create-checks').value,$('#create-execution').checked])"), '["npm test",false]');
  await read(`(async () => { $('#create-dialog').close(); await selectTask('${task.id}'); await openSettings('tools',{scrollTo:'#checks-form'}); return true; })()`);
  const pick = selector => click('#checks-form ' + selector, 0);
  await wait("document.querySelectorAll('#checks-form .check-chip').length === 2", 'task suggestions');
  await pick('.check-chip:first-of-type');
  assert.equal(await read("JSON.stringify([$('#settings-checks').value,$('#settings-execution').checked])"), '["npm test",false]');
  await pick('.verify-remove');
  const add = async (kind, file) => {
    await pick('.verify-add');
    await read(`(() => {const el = $('#checks-form .verify-kind'); el.value='${kind}'; el.dispatchEvent(new Event('change')); $('#checks-form .verify-value').value='${file}';return true;})()`);
  };
  await add('file', 'guide.md');
  await pick('.verify-apply');
  await add('json', 'audit.json');
  await pick('.verify-more');
  await read(`(() => {
    const [a,b] = document.querySelectorAll('#checks-form .verify-field');
    a.firstChild.value = b.firstChild.value = 'count';
    a.querySelector('select').value = 'integer';
    b.querySelector('select').value = 'array';
    return true;
  })()`);
  await pick('.verify-apply');
  await wait("$('#checks-form .verify-error').textContent.includes('unique')", 'duplicate field rejected');
  await read("$('#checks-form .verify-field:last-child input').value='results';true");
  await pick('.verify-apply');
  await pick('.verify-text');
  assert.deepEqual(JSON.parse(await read("JSON.stringify($('#settings-checks').value.split('\\n'))")), ['@file guide.md', '@json audit.json count:integer results:array']);
  await pick('.verify-text');
  await pick('button[type=submit]');
  await wait("selectedData?.task?.checks?.length === 2", 'saved file checks');
  const saved = app.runtime.getTask(task.id);
  assert.equal(saved.execution.enabled, false);
  assert.equal(saved.calls, 0);
  assert.deepEqual(saved.checks.map(c => c.command), ['@file guide.md', '@json audit.json count:integer results:array']);
});
