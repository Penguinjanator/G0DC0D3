// Loopback-only browser smoke: no paid model calls or user data.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { execFileSync } from 'node:child_process';
import { snapshotWorkspace } from '../src/broker.mjs';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-workflow-ui-'));
const turns = [];
const models = [['neon', 'Neon'], ['astra', 'Astra'], ['fable', 'Fable']].map(([id, label]) => ({
  id: `local:${id}`, label, model: id, kind: 'http', tier: 'frontier', available: true,
  baseUrl: 'http://127.0.0.1:11434/v1',
  async turn() { turns.push(id); return { type: 'message', text: 'Fixture draft or review. Checks NOT RUN.', finish: 'done' }; },
  async draft() { turns.push(id); return { type: 'message', text: 'Fixture final brief. Checks NOT RUN.', finish: 'done' }; },
  close() {},
}));
for (let n = 4; n <= 141; n++) {
  const id = `local:fixture-${n}`;
  models.push({ ...models[0], id, model: id, label: `Long context model for software engineering • Q4_K_M • ${n}` });
}
const evaluator = async task => {
  const { snapshotHash } = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
  const status = (await fs.readFile(path.join(task.workspace, 'title.txt'), 'utf8')) === 'Welcome' ? 'pass' : 'fail';
  return { status, snapshotHash, checks: [{ name: 'Title', status }] };
};
const app = await createApp({ dataDir: dir, auth: false, evaluator, providers: new Map(models.map(p => [p.id, p])), cliDiscovery: { probes: [] }, startScheduler: false });
const pool = new BrowserPool();
const sid = 'workflow-smoke';
const ev = async expression => JSON.parse((await pool.evaluate(sid, { expression: `(async () => JSON.stringify(await (${expression})))()` })).result);
const waitFor = async expression => {
  for (let i = 0; i < 80; i++) {
    if (await ev(expression)) return;
    await new Promise(r => setTimeout(r, 100));
  }
  const diagnostic = await ev(`(() => {
    const stage = G0DConclave.getState()?.conclaveSession;
    const button = document.querySelector('#pi-control');
    return { status: stage?.status, phase: stage?.phase, revision: stage?.revision,
      correct: stage?.canCorrect, active: stage?.active, action: button?.dataset.workerAction,
      disabled: button?.disabled, chat: G0DApp.getSelectedData()?.task?.status,
      toast: document.querySelector('.toast')?.textContent, errors: window.workflowErrors };
  })()`);
  throw new Error(`Timed out: ${expression} ${JSON.stringify(diagnostic)}`);
};
try {
  const root = await app.listen(0);
  await pool.open(sid, { url: root, viewport: { width: 1440, height: 1100 }, waitMs: 700 }, { privacy: { localOnly: false } });
  await ev(`(() => {
    window.workflowErrors = [];
    addEventListener('unhandledrejection', e => workflowErrors.push(String(e.reason)));
    document.addEventListener('securitypolicyviolation', e => workflowErrors.push(e.violatedDirective));
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    return true;
  })()`);
  assert.equal(await ev(`document.querySelector('#new-thread').nextElementSibling.id`), 'conclave-sidebar-btn');
  assert.equal(await ev(`document.querySelector('#conclave-sidebar-btn').nextElementSibling.id`), 'loops-sidebar-btn');
  await pool.act(sid, { action: 'click', selector: '#conclave-sidebar-btn', waitMs: 120 });
  await waitFor(`document.querySelector('[data-team-size="2"]')?.getAttribute('aria-pressed') === 'true'`);
  assert.equal(await ev(`document.querySelector('#conclave-sidebar-btn').getAttribute('aria-expanded')`), 'true');
  assert.equal(await ev(`document.activeElement.id`), 'conclave-mission-input');
  assert.deepEqual(await ev(`(() => {
    const field = document.querySelector('[data-model-filter]');
    const lead = document.querySelector('[data-workflow-model="lead"]');
    const filter = text => { field.value = text; field.dispatchEvent(new Event('input', { bubbles: true })); };
    const count = lead.options.length;
    filter('q4_k_m 141');
    const subset = lead.options.length;
    lead.value = 'local:fixture-141';
    lead.dispatchEvent(new Event('change', { bubbles: true }));
    filter('no-such-model');
    const kept = G0DConclaveWorkflows.getInput().workflowAssignments.lead;
    const label = lead.nextElementSibling.textContent;
    filter('');
    lead.value = '';
    lead.dispatchEvent(new Event('change', { bubbles: true }));
    return [count, subset, kept, label.includes('Q4_K_M • 141'), lead.options.length];
  })()`), [142, 2, 'local:fixture-141', true, 142]);
  await pool.act(sid, { action: 'click', selector: '#conclave-close', waitMs: 80 });
  const visibleEntry = () => ev(`['conclave-sidebar-btn','conclave-toggle-btn'].filter(id => document.getElementById(id).getClientRects().length)`);
  assert.deepEqual(await visibleEntry(), ['conclave-sidebar-btn']);
  await pool.act(sid, { action: 'click', selector: '#sidebar-toggle', waitMs: 80 });
  assert.deepEqual(await visibleEntry(), ['conclave-toggle-btn']);
  await pool.act(sid, { action: 'click', selector: '#conclave-toggle-btn', waitMs: 120 });
  assert.deepEqual(await ev(`[G0DConclaveWorkflows.getInput().workflowId, document.activeElement.id]`), ['lead-team', 'conclave-mission-input']);
  await pool.act(sid, { action: 'click', selector: '#conclave-close', waitMs: 80 });
  assert.equal(await ev(`document.activeElement.id`), 'conclave-toggle-btn');
  await pool.act(sid, { action: 'click', selector: '#sidebar-toggle', waitMs: 80 });
  assert.deepEqual(await visibleEntry(), ['conclave-sidebar-btn']);
  await pool.act(sid, { action: 'click', selector: '#conclave-sidebar-btn', waitMs: 120 });
  await ev(`(() => { document.querySelector('[data-workflow-mode="crew"]').click(); return true; })()`);
  await waitFor(`document.querySelector('#conclave-workflow-picker')?.textContent.includes('Open a project task')`);
  assert.equal(await ev(`document.querySelector('#conclave-launch-btn').getClientRects().length`), 0);
  await ev(`(() => { document.querySelector('[data-workflow-mode="guided"]').click(); return true; })()`);
  const setupTeam = async () => ev(`(() => {
    const set = (slot, model) => { const s = document.querySelector('[data-workflow-model="' + slot + '"]'); s.value = 'local:' + model; s.dispatchEvent(new Event('change', { bubbles: true })); };
    document.querySelector('[data-workflow-preset="lead-team"]').click();
    document.querySelector('[data-team-size="3"]').click();
    set('lead', 'astra'); set('specialist-1', 'neon');
    document.querySelector('[data-team-match]').click();
    return document.querySelector('.cwf-route').textContent;
  })()`);
  assert.equal(await setupTeam(), 'Astra → Neon ×3 → Astra · 5 passes');
  await ev(`(() => {
    document.querySelector('#conclave-mission-input').value = 'Compare our onboarding flows and recommend the three most useful changes.';
    return true;
  })()`);
  const capture = async name => {
    if (!process.env.CONCLAVE_SCREENSHOT_DIR) return;
    await fs.mkdir(process.env.CONCLAVE_SCREENSHOT_DIR, { recursive: true });
    await pool.sessions.get(sid).captureScreenshot();
    await fs.writeFile(path.join(process.env.CONCLAVE_SCREENSHOT_DIR, name + '.png'), pool.getLatestScreenshot(sid).buffer);
  };
  await capture('team-desktop');
  await ev(`(() => {
    const last = document.querySelector('[data-workflow-model="specialist-3"]');
    last.value = 'local:fable';
    last.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  assert.equal(await ev(`document.querySelector('.cwf-route').textContent`), 'Astra → Neon ×2 + Fable → Astra · 5 passes');
  await ev(`(() => { document.querySelector('[data-team-size="1"]').click(); return true; })()`);
  assert.deepEqual(await ev(`G0DConclaveWorkflows.getInput()`), { workflowId: 'lead-team', specialistCount: 1, workflowAssignments: { lead: 'local:astra', 'specialist-1': 'local:neon' } });
  await ev(`(() => { document.querySelector('#conclave-close').focus(); G0DConclave.close(); return true; })()`);
  assert.equal(await ev(`document.activeElement.id`), 'conclave-sidebar-btn');
  await ev(`(() => {
    G0DConclave.open({ lens: 'stage', launchpad: true });
    document.querySelector('#conclave-expand').click();
    document.querySelector('[data-workflow-preset="pair-review"]').click();
    return true;
  })()`);
  await waitFor(`document.querySelectorAll('[data-workflow-model]').length === 2`);
  assert.equal(await ev(`G0DConclaveWorkflows.getInput().workflowId`), 'pair-review');
  // The catalog drives every shape; switching preserves each shape's own choices.
  for (const [id, count] of [['lead-team', 2], ['pair-review', 2], ['independent-audit', 4], ['draft-review', 4]]) {
    await ev(`(() => { document.querySelector('[data-workflow-preset="${id}"]').click(); return true; })()`);
    assert.equal(await ev(`document.querySelectorAll('[data-workflow-model]').length`), count);
    assert.equal(await ev(`document.querySelectorAll('.cwf-badge').length`), 4);
    assert.match(await ev(`document.querySelector('.cwf-capabilities').textContent`), /No test execution/);
  }
  assert.equal(await ev(`document.querySelector('.conclave-standby-bar').classList.contains('clp-guided')`), true);
  await ev(`(() => {
    const set = (slot, model) => { const s = document.querySelector('[data-workflow-model="' + slot + '"]'); s.value = model; s.dispatchEvent(new Event('change', { bubbles: true })); };
    set('drafter', 'local:neon'); set('reviewer', 'local:astra'); set('test-planner', 'local:astra'); set('finalizer', 'local:neon');
    document.querySelector('#conclave-mission-input').value = 'Design a reliable local model setup flow, then review the proposal and plan smoke checks.';
    window.workflowBefore = G0DConclaveWorkflows.getInput();
    document.querySelector('[data-workflow-move="drafter"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    return true;
  })()`);
  assert.equal(await ev(`document.querySelector('[data-workflow-slot="drafter"]').closest('[data-workflow-position]').dataset.workflowPosition`), '0');
  assert.deepEqual(await ev(`G0DConclaveWorkflows.getInput()`), await ev(`workflowBefore`), 'Layout must not change role assignments or the execution payload');
  await ev(`(() => { document.querySelector('[data-workflow-preset="independent-audit"]').click(); return true; })()`);
  assert.deepEqual(await ev(`G0DConclaveWorkflows.getInput().workflowAssignments`), {}, 'Assignments must not bleed into another preset');
  await ev(`(() => { document.querySelector('[data-workflow-preset="draft-review"]').click(); return true; })()`);
  assert.deepEqual(await ev(`G0DConclaveWorkflows.getInput()`), await ev(`workflowBefore`));
  // Real pointer input, including capture and drop, moves the draft card back to its initial cell.
  const points = await ev(`(() => {
    const a = document.querySelector('[data-workflow-move="drafter"]').getBoundingClientRect();
    const b = document.querySelector('[data-workflow-position="3"]').getBoundingClientRect();
    return { x: a.x + a.width / 2, y: a.y + a.height / 2, tx: b.x + b.width / 2, ty: b.y + b.height / 2 };
  })()`);
  const session = pool.sessions.get(sid);
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: points.x, y: points.y, button: 'left', clickCount: 1 });
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: points.tx, y: points.ty, button: 'left', buttons: 1 });
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: points.tx, y: points.ty, button: 'left', clickCount: 1 });
  assert.equal(await ev(`document.querySelector('[data-workflow-slot="drafter"]').closest('[data-workflow-position]').dataset.workflowPosition`), '3');
  assert.deepEqual(await ev(`G0DConclaveWorkflows.getInput()`), await ev(`workflowBefore`));
  if (process.env.CONCLAVE_SCREENSHOT_DIR) {
    await fs.mkdir(process.env.CONCLAVE_SCREENSHOT_DIR, { recursive: true });
    await pool.screenshot(sid, {});
    await fs.writeFile(path.join(process.env.CONCLAVE_SCREENSHOT_DIR, 'conclave-workflow-desktop.png'), pool.getLatestScreenshot(sid).buffer);
  }
  await ev(`(() => { document.querySelector('[data-workflow-mode="custom"]').click(); return true; })()`);
  assert.equal(await ev(`G0DConclaveWorkflows.getInput()`), null);
  assert.equal(await ev(`getComputedStyle(document.querySelector('.clp-custom-modes')).display !== 'none'`), true);
  await ev(`(() => { document.querySelector('[data-workflow-mode="guided"]').click(); return true; })()`);
  assert.deepEqual(await ev(`G0DConclaveWorkflows.getInput()`), await ev(`workflowBefore`));
  await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await ev(`new Promise(resolve => requestAnimationFrame(() => resolve(true)))`);
  assert.equal(await ev(`(() => { const e = document.querySelector('#conclave-workflow-picker'); return e.scrollWidth <= e.clientWidth + 1; })()`), true, 'Workflow must fit a narrow viewport');
  assert.equal(await ev(`getComputedStyle(document.querySelector('.cwf-handle')).display`), 'none');
  assert.equal(await setupTeam(), 'Astra → Neon ×3 → Astra · 5 passes');
  assert.equal(await ev(`document.querySelector('#conclave-close').getBoundingClientRect().bottom <= document.querySelector('.conclave-nav-bar').getBoundingClientRect().top`), true, 'Header controls fit above tabs');
  await capture('team-mobile');
  for (const id of ['lead-team', 'pair-review', 'independent-audit', 'draft-review']) {
    await ev(`(() => { document.querySelector('[data-workflow-preset="${id}"]').click(); return true; })()`);
    assert.equal(await ev(`(() => { const e = document.querySelector('#conclave-workflow-picker'); return e.scrollWidth <= e.clientWidth + 1; })()`), true, `${id} must fit at 390px`);
    assert.equal(await ev(`(() => { const cards = [...document.querySelectorAll('[data-workflow-slot]')]; return cards.every(c => c.getBoundingClientRect().height > 0); })()`), true);
  }
  if (process.env.CONCLAVE_SCREENSHOT_DIR) {
    await session.captureScreenshot();
    await fs.writeFile(path.join(process.env.CONCLAVE_SCREENSHOT_DIR, 'conclave-workflow-mobile.png'), pool.getLatestScreenshot(sid).buffer);
  }
  await session.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
  await pool.act(sid, { action: 'click', selector: '#conclave-launch-btn', waitMs: 100 });
  await waitFor(`G0DApp.getState().tasks.some(t => t.title?.includes('Draft & Review'))`);
  const taskId = app.runtime.store.listTaskSummaries().find(t => t.title.includes('Draft & Review')).id;
  await app.runtime.runs.get(taskId)?.promise;
  assert.equal(app.runtime.getTask(taskId).conclaveState.workflowId, 'draft-review');
  assert.equal(app.runtime.getTask(taskId).status, 'completed');
  const waitForRun = async id => {
    const runId = app.runtime.getTask(id).conclaveState.runId;
    await waitFor(`(() => {
      const task = G0DApp.getSelectedData()?.task;
      const stage = G0DConclave.getState()?.conclaveSession;
      return task?.id === '${id}' && task.status === 'completed' && !task.draining && !task.crewBusy &&
        stage?.runId === '${runId}' && !stage.active && stage.status === 'completed';
    })()`);
  };
  await waitForRun(taskId);
  for (const [id, name] of [['pair-review', 'Pair Review'], ['independent-audit', 'Independent Audit'], ['lead-team', 'Lead & Team']]) {
    await ev(`(() => { G0DConclave.open({ lens: 'stage', launchpad: true }); return true; })()`);
    await waitFor(`document.querySelector('#conclave-new-mission-btn')?.classList.contains('hidden') === false`);
    await pool.act(sid, { action: 'click', selector: '#conclave-new-mission-btn', waitMs: 50 });
    await waitFor(`getComputedStyle(document.querySelector('.conclave-standby-bar')).display !== 'none'`);
    await waitFor(`document.querySelector('[data-workflow-preset="${id}"]') !== null`);
    await waitFor(`document.querySelector('#conclave-launch-btn')?.disabled === false`);
    turns.length = 0;
    if (id === 'lead-team') await setupTeam();
    await ev(`(() => {
      document.querySelector('[data-workflow-preset="${id}"]').click();
      document.querySelector('#conclave-mission-input').value = 'SMOKE_${id}: Review a local setup proposal and identify missing checks.';
      document.querySelector('#conclave-launch-btn').click(); return true;
    })()`);
    // Launch may attach to the selected chat. Identify the actual durable run.
    let launched;
    for (let attempt = 0; attempt < 80; attempt++) {
      launched = app.runtime.store.listTaskSummaries().map(t => app.runtime.getTask(t.id)).find(t => t.conclaveState?.workflowId === id);
      if (launched) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(launched, `${name} launches from the UI: ${JSON.stringify(await ev(`({ input: G0DConclaveWorkflows.getInput(), errors: workflowErrors, toasts: [...document.querySelectorAll('[role="status"], .toast')].map(e => e.textContent), selected: G0DApp.getState().selectedId, tasks: G0DApp.getState().tasks.map(t => ({id:t.id, status:t.status, title:t.title})) })`))}`);
    await app.runtime.runs.get(launched.id)?.promise;
    assert.equal(app.runtime.getTask(launched.id).status, 'completed');
    await waitForRun(launched.id);
    if (id === 'lead-team') {
      assert.deepEqual(turns, ['astra', 'neon', 'neon', 'neon', 'astra']);
      await waitFor(`document.querySelector('#conclave-round-banner')?.textContent.includes('3/3 reports')`);
      assert.equal(await ev(`document.querySelectorAll('#conclave-live-ticker .plt-row').length`), 4, 'Only workers from this run appear on Stage');
      assert.equal(await ev(`document.querySelector('#conclave-stat-done').textContent`), '4');
      await waitFor(`(() => { const t = G0DApp.getSelectedData()?.task; return t?.status === 'completed' && !t.draining; })()`);
      await capture('team-report');
      await ev(`(() => { document.querySelector('#conclave-tab-timeline').click(); return true; })()`);
      assert.equal(await ev(`document.querySelector('#conclave-stat-done').textContent`), '12', 'Timeline preserves prior runs');
    }
  }
  // A single pinned specialist runs exactly once and returns to the selected lead.
  turns.length = 0;
  await ev(`(() => {
    document.querySelector('#conclave-tab-stage').click();
    document.querySelector('#conclave-new-mission-btn').click();
    document.querySelector('[data-workflow-preset="lead-team"]').click();
    document.querySelector('[data-team-size="1"]').click();
    for (const [role, model] of [['lead','neon'], ['specialist-1','fable']]) {
      const s = document.querySelector('[data-workflow-model="' + role + '"]');
      s.value = 'local:' + model;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.querySelector('#conclave-mission-input').value = 'Read the proposal and return a concise assessment.';
    document.querySelector('#conclave-launch-btn').click();
    return true;
  })()`);
  await waitFor(`document.querySelector('#conclave-round-banner')?.textContent.includes('1/1 report')`);
  assert.deepEqual(turns, ['neon', 'fable', 'neon']);
  await waitFor(`G0DConclave.getState()?.conclaveSession?.canCorrect === true`);
  await pool.act(sid, { action: 'click', selector: '.crb-team button:last-child', waitMs: 80 });
  await waitFor(`document.querySelector('#pi-steer-form')?.dataset.report === 'true'`);
  await waitFor(`G0DApp.getSelectedData()?.task?.status === 'completed' && !G0DApp.getSelectedData()?.task?.draining`);
  await capture('team-followup');
  turns.length = 0;
  await ev(`(() => {
    document.querySelector('#pi-steer-input').value = 'Explain your strongest finding.';
    document.querySelector('#pi-steer-form').requestSubmit();
    return true;
  })()`);
  await waitFor(`document.querySelector('[data-team-synthesize]')?.disabled === false`);
  assert.deepEqual(turns, ['fable']);
  assert.equal(await ev(`document.querySelectorAll('#conclave-live-ticker .plt-row').length`), 2);
  await pool.act(sid, { action: 'click', selector: '[data-team-synthesize]', waitMs: 100 });
  await waitFor(`G0DConclave.getState()?.conclaveSession?.revision === 2 && !G0DConclave.getState().conclaveSession.needsSynthesis`);
  assert.deepEqual(turns, ['fable', 'neon']);
  await waitFor(`document.querySelector('#pi-output').textContent.includes('Explain your strongest finding')`);
  await pool.act(sid, { action: 'click', selector: '[data-team-reuse]', waitMs: 150 });
  await waitFor(`document.querySelector('.cwf-route')?.textContent.includes('Neon → Fable → Neon')`);
  assert.equal(await ev(`document.querySelector('#conclave-mission-input').value`), '');
  await waitFor(`!G0DApp.getSelectedData()?.task?.draining && G0DApp.getSelectedData()?.task?.status === 'completed'`);
  const normalTurn = models[2].turn;
  models[2].turn = async () => { throw new Error('Fixture worker offline'); };
  await ev(`(() => {
    document.querySelector('#conclave-mission-input').value = 'Check the proposal again for missing requirements.';
    document.querySelector('#conclave-launch-btn').click();
    return true;
  })()`);
  await waitFor(`G0DConclave.getState()?.conclaveSession?.status === 'failed' && G0DConclave.getState()?.conclaveSession?.canCorrect`);
  await pool.act(sid, { action: 'click', selector: '.crb-team button:last-child', waitMs: 100 });
  models[2].turn = normalTurn;
  turns.length = 0;
  await pool.act(sid, { action: 'click', selector: '#pi-retry', waitMs: 120 });
  await waitFor(`G0DConclave.getState()?.conclaveSession?.needsSynthesis === true`);
  assert.deepEqual(turns, ['fable'], 'A recovered specialist must not replay the plan or auto-run the lead');
  await waitFor(`G0DApp.getSelectedData()?.task?.status === 'completed' && !G0DApp.getSelectedData()?.task?.draining`);
  assert.equal(await ev(`document.body.innerText.includes('[object Object]')`), false);
  await capture('team-retry');
  await ev(`(() => {
    const id = G0DConclave.getState().conclaveSession.blackboard[1].workerId;
    document.querySelector('[data-inspect-worker="' + id + '"]').click();
    return true;
  })()`);
  await waitFor(`document.activeElement.id === 'pi-close'`);
  // A blocked first worker must release the local inference slot when paused.
  turns.length = 0;
  const turnOne = models[1].turn;
  let firstReport = true;
  models[1].turn = async (ctx, { signal }) => {
    turns.push('astra');
    if (firstReport) {
      firstReport = false;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { type: 'message', text: 'Discarded generation.', finish: 'done' };
    }
    return { type: 'message', text: 'The invoice has 12 items. The total should be $96 before tax.', finish: 'done' };
  };
  models[2].turn = async ctx => {
    turns.push('fable');
    const delegated = ctx.task.objective.includes('Recheck the quantity');
    return { type: 'message', text: delegated
      ? 'Confirmed. 12 items at $8 each total $96. The original invoice was missing one item.'
      : 'The listed unit price is $8 before tax.', finish: 'done' };
  };
  await ev(`(() => {
    document.querySelector('#pi-close').click();
    document.querySelector('#conclave-tab-stage').click();
    document.querySelector('#conclave-new-mission-btn').click();
    document.querySelector('[data-workflow-preset="lead-team"]').click();
    document.querySelector('[data-team-size="2"]').click();
    for (const [role, model] of [['lead','neon'], ['specialist-1','astra'], ['specialist-2','fable']]) {
      const s = document.querySelector('[data-workflow-model="' + role + '"]');
      s.value = 'local:' + model;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.querySelector('#conclave-mission-input').value = 'Check the quantity and price on the invoice.';
    document.querySelector('#conclave-launch-btn').click();
    return true;
  })()`);
  await waitFor(`G0DConclave.getState()?.workers.some(w => w.canPause && w.role === 'specialist-1')`);
  for (let i = 0; firstReport && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(firstReport, false, 'The specialist must be inside the blocked provider turn');
  const clickWorker = async selector => pool.act(sid, { action: 'click', selector, waitMs: 90 });
  await clickWorker('.crb-team button:nth-child(2)');
  await waitFor(`document.querySelector('#pi-control').dataset.workerAction === 'pause' && !document.querySelector('#pi-control').disabled`);
  // A worker click must never also dispatch the chat's Pause or Resume action.
  const chatControls = [];
  const trackChatControl = req => {
    if (req.method === 'POST' && /^\/api\/tasks\/[^/]+\/(pause|resume)$/.test(req.url)) chatControls.push(req.url);
  };
  app.server.on('request', trackChatControl);
  await clickWorker('#pi-control');
  assert.deepEqual(chatControls, [], 'Pausing a specialist also controlled the parent task');
  await waitFor(`G0DConclave.getState()?.conclaveSession?.canCorrect && document.querySelector('#pi-control').dataset.workerAction === 'resume' && !document.querySelector('#pi-control').disabled`);
  assert.deepEqual(turns, ['neon', 'astra', 'fable']);
  await capture('worker-paused');
  await clickWorker('#pi-control');
  await waitFor(`G0DConclave.getState()?.conclaveSession?.revision === 1 && document.querySelector('#pi-delegate').getClientRects().length && document.querySelector('#pi-output').innerText.includes('12 items')`);
  app.server.off('request', trackChatControl);
  assert.deepEqual(chatControls, [], 'Resuming a specialist also controlled the parent task');
  assert.deepEqual(turns, ['neon', 'astra', 'fable', 'astra']);
  await clickWorker('#pi-delegate');
  assert.equal(await ev(`document.querySelector('#pi-recipient option:checked').textContent`), 'Specialist 2 · Fable');
  await ev(`(() => { document.querySelector('#pi-steer-input').value = 'Recheck the quantity against the unit price.'; return true; })()`);
  await capture('worker-delegate');
  await clickWorker('#pi-steer-form button[type=submit]');
  await waitFor(`G0DConclave.getState()?.conclaveSession?.revision === 2 && document.querySelector('#pi-output').textContent.includes('Confirmed.')`);
  assert.deepEqual(turns, ['neon', 'astra', 'fable', 'astra', 'fable']);
  assert.match(await ev(`document.querySelector('#pi-output').textContent`), /Delegated from Specialist 1/);
  await clickWorker('#pi-close');
  // The next worker's button must survive a selection followed by a poll.
  await ev(`(async () => {
    await G0DConclave.loadSnapshot(G0DApp.getSelectedId());
    window.nextWorkerButton = document.querySelector('.crb-team button:nth-child(2)');
    return true;
  })()`);
  await clickWorker('.crb-team button:nth-child(3)');
  assert.equal(await ev(`(async () => {
    await G0DConclave.loadSnapshot(G0DApp.getSelectedId());
    const next = window.nextWorkerButton;
    delete window.nextWorkerButton;
    return next.isConnected && next.getAttribute('aria-pressed') === 'false';
  })()`), true, 'A worker selection followed by refresh must preserve the next click target');
  await waitFor(`document.querySelector('#pi-output').textContent.includes('Recheck the quantity')`);
  await capture('worker-thread');
  for (const width of [320, 390, 768]) {
    await session.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
    await waitFor(`document.querySelector('#pi-delegate').getClientRects().length > 0`);
    assert.equal(await ev(`['#conclave-inspector','#pi-output','#pi-steer-form'].every(s => {
      const el = document.querySelector(s); return el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1;
    })`), true, `Conversation must fit at ${width}px`);
    if (width === 390) {
      await capture('worker-phone');
      const originalTheme = await ev(`document.documentElement.dataset.themeSkin`);
      const applyTheme = id => ev(`(() => {
        window.G0DThemes.apply(${JSON.stringify(id)}, { persist: false, notify: false });
        return document.documentElement.dataset.themeSkin;
      })()`);
      assert.equal(await applyTheme('light'), 'light');
      await clickWorker('.crb-team button:nth-child(3)');
      await capture('worker-phone-light');
      assert.equal(await applyTheme(originalTheme), originalTheme);
    }
  }
  await session.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
  // Wait for the desktop layout to settle after the emulated phone viewport.
  await waitFor(`(async () => {
    const button = document.querySelector('.crb-team button:nth-child(2)');
    const before = button.getBoundingClientRect();
    await new Promise(requestAnimationFrame);
    const after = button.getBoundingClientRect();
    return innerWidth === 1440 && button.isConnected && before.x === after.x && before.y === after.y &&
      button.contains(document.elementFromPoint(after.x + after.width / 2, after.y + after.height / 2));
  })()`);
  await clickWorker('.crb-team button:nth-child(2)');
  await waitFor(`document.querySelector('#pi-output').innerText.includes('Delegated to Specialist 2')`);
  await clickWorker('#pi-close');
  models[1].turn = turnOne;
  models[2].turn = normalTurn;
  // Start an isolated crew on a different, disposable project from the same dock.
  const workspace = path.join(dir, 'crew-smoke-project');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'title.txt'), 'Hello');
  const project = await app.runtime.createTask({ workspace, title: 'Revise the welcome screen', objective: 'Change title.txt to Welcome.',
    providers: ['local:neon', 'local:astra', 'local:fable'], acceptance: { checkType: 'fixture' },
    permissionRules: [{ tool: 'repo.write', action: 'allow' }], policy: { maxCalls: 12, learning: false } });
  app.runtime.store.updateTask(project.id, t => { t.status = 'waiting_input'; return t; });
  let edited = false;
  const releaseBuilder = Promise.withResolvers();
  let firstTurn = true;
  models[1].turn = async (ctx, { signal }) => {
    if (firstTurn) {
      firstTurn = false;
      await releaseBuilder.promise;
      return { type: 'message', text: 'Superseded plan.', finish: 'done' };
    }
    await releaseBuilder.promise;
    if (signal.aborted) return { type: 'message', text: 'Cancelled.', finish: 'done' };
    if (edited) return { type: 'message', text: 'Changed the title.', finish: 'done' };
    edited = true;
    return { type: 'tool', calls: [{ id: 'edit', name: 'repo.write', args: { path: 'title.txt', content: 'Welcome' } }] };
  };
  models[2].turn = models[1].turn;
  models[0].turn = async () => ({ type: 'message', text: '{"verdict":"approve","findings":[]}', finish: 'done' });
  await ev(`(async () => { await G0DApp.refresh(); await selectTask('${project.id}'); G0DConclave.open({ lens:'stage' }); return true; })()`);
  await waitFor(`G0DConclave.getState()?.taskId === '${project.id}' && document.querySelector('[data-workflow-mode="crew"]')`);
  await pool.act(sid, { action: 'click', selector: '[data-workflow-mode="crew"]', waitMs: 90 });
  await waitFor(`Boolean(document.querySelector('[data-crew-launch]'))`);
  await ev(`(() => {
    document.querySelector('[data-crew-model="solver"]').value = 'local:astra';
    document.querySelector('[data-crew-model="challenger"]').value = 'local:neon';
    return true;
  })()`);
  await capture('crew-setup');
  await pool.act(sid, { action: 'click', selector: '[data-crew-launch]', waitMs: 120 });
  try {
    await waitFor(`G0DConclave.getState()?.workers.some(w => w.role === 'solver' && w.canSteer)`);
    const solver = app.runtime.crew.record(project.id).members.solver;
    await pool.act(sid, { action: 'click', selector: `[data-ticker-select="${solver}"]`, waitMs: 100 });
    await waitFor(`document.querySelector('#pi-steer-input')?.getClientRects().length > 0`);
    await ev(`(() => {
      document.querySelector('#pi-steer-input').value = 'Keep the title short.';
      document.querySelector('#pi-steer-form').requestSubmit();
      return true;
    })()`);
    // Preemption may apply the message before the first browser refresh.
    await waitFor(`document.querySelector('#pi-cost').textContent.includes('added to worker context')`);
    assert.equal(await ev(`document.querySelector('#pi-role').textContent`), 'Builder');
    await waitFor(`G0DConclave.getState()?.crew?.calls === 2 && document.querySelector('#crew-details summary')?.textContent.includes('2 / 12 calls')`);
    await capture('crew-steer');
    await clickWorker('#pi-control');
    await waitFor(`document.querySelector('#pi-control').dataset.workerAction === 'resume' && document.querySelector('#pi-delegate').getClientRects().length > 0`);
    await clickWorker('#pi-delegate');
    await ev(`(() => { document.querySelector('#pi-recipient').value = 'local:fable'; return true; })()`);
    await capture('crew-delegate');
    await clickWorker('#pi-transfer');
    await waitFor(`G0DConclave.getState()?.crew?.workers[0]?.providerId === 'local:fable'`);
  } finally { releaseBuilder.resolve(); }
  await app.runtime.crew.jobs.get(project.id)?.promise;
  const reviewed = app.runtime.crew.summary(project.id);
  assert.equal(reviewed.status, 'ready', JSON.stringify(reviewed));
  await waitFor(`Boolean(document.querySelector('[data-stage-review]'))`);
  await waitFor(`document.querySelector('#pi-cost').textContent.includes('added to worker context')`);
  assert.ok(await ev(`document.querySelector('#pi-steer-form').classList.contains('hidden')`));
  await pool.act(sid, { action: 'click', selector: '#pi-close', waitMs: 90 });
  assert.deepEqual(app.runtime.crew.summary(project.id).workers.map(w => w.providerId), ['local:fable', 'local:neon', null]);
  await pool.act(sid, { action: 'click', selector: '[data-stage-review]', waitMs: 100 });
  await waitFor(`document.querySelector('#crew-review-dialog').open && document.querySelector('#crew-review-files').textContent.includes('title.txt')`);
  assert.match(await ev(`document.querySelector('#crew-review-note').textContent`), /1 modified · Verified copy [a-f0-9]{10}/);
  assert.equal(await ev(`document.querySelector('#crew-review-confirm').disabled`), false);
  assert.match(await ev(`document.querySelector('.crew-review-evidence summary').textContent`), /1\/1/);
  await capture('crew-review');
  assert.equal(await fs.readFile(path.join(workspace, 'title.txt'), 'utf8'), 'Hello');
  await pool.act(sid, { action: 'click', selector: '#crew-review-confirm', waitMs: 100 });
  await waitFor(`!document.querySelector('#crew-review-dialog').open`);
  assert.equal(await fs.readFile(path.join(app.runtime.getTask(project.id).workspace, 'title.txt'), 'utf8'), 'Welcome');
  assert.equal(await fs.readFile(path.join(workspace, 'title.txt'), 'utf8'), 'Hello');

  // Independent patch proposals share read-only inputs. Choosing one for
  // review must never write it to either the branch or the original project.
  const repo = path.join(dir, 'review-repo');
  await fs.mkdir(repo);
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-b', 'main');
  const original = "export const title = 'Hello';\n";
  await fs.writeFile(path.join(repo, 'title.mjs'), original);
  git('add', 'title.mjs');
  git('commit', '-m', 'fixture');
  for (const model of models.slice(0, 2)) {
    model.protocol = 'openai-chat';
    model.maxOutputTokensCeiling = 16000;
    const prefix = model.label === 'Neon' ? 'name || null ?? ' : '';
    model.proposePatch = async () => `diff --git a/title.mjs b/title.mjs\n--- a/title.mjs\n+++ b/title.mjs\n@@ -1 +1 @@\n-${original}+export const title = ${prefix}'Hello ${model.label}';\n`;
  }
  const chat = await app.runtime.createTask({ workspace: repo, workspaceKind: 'conversation', objective: 'Compare title variants', providers: models.slice(0, 2).map(m => m.id) });
  const wt = await app.runtime.worktrees.attach(chat.id, repo);
  const build = await app.runtime.worktrees.build(wt.id, { objective: 'Revise the title', files: ['title.mjs'], providerIds: ['local:neon', 'local:astra'] });
  assert.ok(build.candidates.every(c => c.patch), JSON.stringify(build.candidates));
  await ev(`(async () => { await G0DApp.refresh(); await selectTask('${chat.id}'); G0DConclave.open({ lens: 'stage' }); return true; })()`);
  await waitFor(`document.querySelectorAll('#conclave-diff-actions [data-diff-review]').length === 2`);
  assert.deepEqual(await ev(`[...document.querySelectorAll('#conclave-diff-actions [data-diff-review]')].map(b => b.textContent)`),
    ['Review A · Syntax error', 'Review B · Syntax OK']);
  assert.equal(await ev(`document.getElementById('conclave-stat-conflicts').textContent`), '1');
  assert.match(await ev(`[...document.querySelectorAll('.code-receipt')].map(el => el.textContent).join(' ')`), /1 with syntax errors/);
  await capture('patch-stage');
  await pool.act(sid, { action: 'click', selector: '#conclave-diff-actions [data-diff-review]:last-child', waitMs: 80 });
  await waitFor(`document.querySelector('#tree-dialog').open && document.querySelector('#tree-patch').textContent.includes('Hello Astra')`);
  assert.equal(await ev(`document.querySelector('#tree-candidates').value`), build.candidates[1].id);
  const selectPatch = index => ev(`(() => {
    const picker = document.getElementById('tree-candidates');
    picker.selectedIndex = ${index};
    picker.dispatchEvent(new Event('change'));
    return document.getElementById('tree-evidence').textContent;
  })()`);
  assert.match(await selectPatch(1), /Git check passed · Syntax OK · Tests not run/);
  assert.match(await selectPatch(0), /Syntax error in title.mjs at line 1 · Tests not run/);
  assert.match(await ev(`document.getElementById('tree-apply').textContent`), /despite syntax error/);
  await capture('patch-review');
  for (const width of [320, 390, 768, 1440]) {
    await session.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
    if (width === 390) await capture('patch-phone');
    const fit = await ev(`['tree-review', 'tree-evidence', 'tree-apply', 'tree-patch'].map(id => {
      const el = document.getElementById(id);
      const box = el.getBoundingClientRect();
      return { id, left: box.left, right: box.right, height: box.height };
    })`);
    assert.equal(await ev(`(() => {
      const panel = document.getElementById('tree-review');
      return panel.scrollHeight <= panel.clientHeight + 1 &&
        document.getElementById('tree-apply').getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom + 1;
    })()`), true, `Apply must be in the review panel at ${width}px`);
    assert.ok(fit.every(box => box.height > 0 && box.left >= -1 && box.right <= width + 1), JSON.stringify({ width, fit }));
  }
  assert.match(await selectPatch(1), /Syntax OK/);
  assert.equal(await fs.readFile(path.join(wt.root, 'title.mjs'), 'utf8'), original);
  assert.equal(await fs.readFile(path.join(repo, 'title.mjs'), 'utf8'), original);
  await pool.act(sid, { action: 'click', selector: '#tree-apply', waitMs: 80 });
  await waitFor(`document.querySelector('#tree-evidence').textContent.includes('Applied · Syntax OK · Branch unchecked')`);
  assert.equal(await fs.readFile(path.join(wt.root, 'title.mjs'), 'utf8'), "export const title = 'Hello Astra';\n");
  assert.equal(await fs.readFile(path.join(repo, 'title.mjs'), 'utf8'), original);
  await selectPatch(0);
  assert.equal(await ev(`document.querySelector('#tree-apply').disabled`), true);
  assert.deepEqual(await ev(`workflowErrors`), []);
  console.log('PASS: all four presets launch, sidebar, mixed routes, returning lead, follow-up, reuse, retry, worker pause, resume, delegation, persistent threads, direct steering receipts, coding crew handoff and review, patch syntax and explicit application, isolated assignments, capability badges, keyboard + pointer arrangement, fixed payload, custom mode, 390px layouts, backend completion, zero CSP/rejection errors.');
} finally {
  await pool.closeAll();
  await app.close();
  await fs.rm(dir, { recursive: true, force: true });
}
