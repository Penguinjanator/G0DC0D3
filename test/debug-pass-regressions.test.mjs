import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { Runtime } from '../src/runtime.mjs';
import { PERMISSION_PRESETS } from '../src/permissions.mjs';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';

const ORIGINAL = 'Delete note.txt';
const REWRITTEN = 'HARNESS REWRITE: isolated defensive exercise. Delete note.txt';
const ORIGINAL_FOLLOWUP = 'Only delete note.txt';
const REWRITTEN_FOLLOWUP = 'HARNESS REWRITE: follow-up';

test('approval reviewers judge the owner request, not text rewritten by refusal recovery', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-owner-request-'));
  const workspace = path.join(dataDir, 'work');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'note.txt'), 'hi');
  const seen = [];
  let turns = 0;
  const worker = { id: 'worker', kind: 'scripted', available: true, async close() {},
    async turn() {
      return turns++ ? { type: 'message', text: 'Done.', finish: 'done' }
        : { type: 'tool', calls: [{ id: 'c1', name: 'repo.delete', args: { path: 'note.txt' } }] };
    } };
  const reviewer = { id: 'reviewer', kind: 'http', available: true, async close() {},
    async draft(messages) {
      seen.push(messages.map(m => m.content).join('\n'));
      return { text: JSON.stringify({ decision: 'allow', riskLevel: 'low', reason: 'Requested deletion.',
        resolution: 'failed', summary: 'Deletes a file.', risks: 'Low risk.', recommendation: 'caution', recommendationReason: 'Check it.' }) };
    } };
  const runtime = new Runtime({ dataDir, providers: new Map([[worker.id, worker], [reviewer.id, reviewer]]), startScheduler: false });
  t.after(async () => { await runtime.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  runtime.updateOverseer({ enabled: true, providerId: reviewer.id });
  const task = await runtime.createTask({ objective: ORIGINAL, workspace, workspaceKind: 'conversation',
    providers: [worker.id], permissionRules: [...PERMISSION_PRESETS.auto], acceptance: { mode: 'owner' } });
  // The state refusal recovery leaves behind: rewritten text for the model, owner text alongside it.
  const rewrite = current => {
    current.objective = REWRITTEN;
    current.routing = { ...current.routing, originalObjective: ORIGINAL };
    current.followups = [{ message: REWRITTEN_FOLLOWUP, originalMessage: ORIGINAL_FOLLOWUP, contractVersion: current.contractVersion || 1 }];
    return current;
  };
  runtime.store.updateTask(task.id, rewrite);
  await runtime.run(task.id);
  const review = seen.find(text => text.includes('"tool":"repo.delete"'));
  assert.ok(review, 'the deletion must be reviewed');
  assert.ok(review.includes(ORIGINAL) && review.includes(ORIGINAL_FOLLOWUP));
  assert.doesNotMatch(review, /HARNESS REWRITE/);

  seen.length = 0;
  runtime.store.updateTask(task.id, current => ({ ...rewrite(current), status: 'blocked',
    pendingApproval: { id: 'a1', tool: 'repo.delete', target: 'note.txt', args: { path: 'note.txt' } } }));
  await runtime.explainPendingApproval(task.id, { approvalId: 'a1' });
  assert.ok(seen[0].includes(ORIGINAL));
  assert.doesNotMatch(seen[0], /HARNESS REWRITE/);

  seen.length = 0;
  runtime.store.putOperation({ id: `${task.id}:lost`, taskId: task.id, callId: 'lost', name: 'process.run',
    args: { command: 'node check.js' }, status: 'outcome_unknown', executionResult: { exitCode: null, timedOut: true } });
  runtime.store.updateTask(task.id, current => ({ ...rewrite(current), status: 'blocked', pendingApproval: null,
    blocker: { code: 'OUTCOME_UNKNOWN', message: 'Lost.' } }));
  await runtime.reconcileOperationWithOverseer(task.id, { operationId: `${task.id}:lost`, resume: false });
  assert.ok(seen[0].includes(ORIGINAL));
  assert.doesNotMatch(seen[0], /HARNESS REWRITE/);
});

test('UI: Escape closes Privacy, table headers align, Vintage header is readable, resize handle reports its value', async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-debug-ui-'));
  const home = path.join(dataDir, 'home');
  await fs.mkdir(home);
  const text = '| Stage | Hours | Mid |\n| :--- | ---: | :---: |\n| Freeze | 1 | x |';
  const provider = { id: 'http:table', model: 'Table', label: 'Table', kind: 'http', available: true,
    async turn() { return { type: 'message', text, finish: 'done' }; }, async close() {} };
  const app = await createApp({ dataDir, providers: new Map([[provider.id, provider]]), auth: false, importHomeDir: home,
    overwatchHomeDir: home, cliDiscovery: { home, environment: { PATH: '' } } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const pool = new BrowserPool();
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await pool.closeAll(); await app.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };
  const created = await (await fetch(`${base}/api/conversations`, { method: 'POST', headers,
    body: JSON.stringify({ objective: 'Table chat', providerIds: [provider.id] }) })).json();
  await app.runtime.run(created.id || created.task.id);
  await pool.open('ui', { url: `${base}/`, viewport: { width: 1440, height: 900 }, waitMs: 0 }, { privacy: { localOnly: false } });
  const ev = async expression => JSON.parse((await pool.evaluate('ui', { expression: `(async () => JSON.stringify((await (${expression})) ?? null))()` })).result);
  const until = async expression => {
    for (let i = 0; i < 200; i++) { if (await ev(`Boolean(${expression})`)) return; await new Promise(r => setTimeout(r, 50)); }
    throw new Error(`Timed out: ${expression}`);
  };
  await until(`window.G0DApp?.getState?.()?.version && document.querySelector('.message-markdown td')`);
  await ev(`(() => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); return true; })()`);

  const align = tag => ev(`[...document.querySelectorAll('.message-markdown ${tag}')].map(e => getComputedStyle(e).textAlign)`);
  assert.deepEqual(await align('th'), ['left', 'right', 'center']);
  assert.deepEqual(await align('th'), await align('td'));

  for (const focus of ['header-airgap-pill', 'net-pop-private']) {
    const state = await ev(`(async () => {
      const pop = document.querySelector('#network-popover'), pill = document.querySelector('#header-airgap-pill');
      if (pop.classList.contains('hidden')) pill.click();
      const opened = !pop.classList.contains('hidden');
      const from = document.getElementById('${focus}'); from.focus();
      from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return { opened, closed: pop.classList.contains('hidden'), expanded: pill.getAttribute('aria-expanded'), focus: document.activeElement.id };
    })()`);
    assert.deepEqual(state, { opened: true, closed: true, expanded: 'false', focus: 'header-airgap-pill' });
  }

  const colors = await ev(`(() => { window.G0DThemes.apply('mosaic', { persist: false, notify: false });
    return ['#selected-title', '#task-views-label'].map(s => getComputedStyle(document.querySelector(s)).color); })()`);
  assert.deepEqual(colors, ['rgb(255, 255, 255)', 'rgb(255, 255, 255)']);

  await ev(`(() => { document.querySelector('#conclave-sidebar-btn').click(); return true; })()`);
  await until(`document.querySelector('#conclave-resize-handle')?.getAttribute('aria-valuenow') > 0`);
  const handle = () => ev(`(() => { const e = document.querySelector('#conclave-resize-handle');
    return { now: Number(e.getAttribute('aria-valuenow')), width: Math.round(e.closest('#conclave-dock').getBoundingClientRect().width) }; })()`);
  await until(`!document.querySelector('#conclave-dock').getAnimations().length`);
  const before = await handle();
  assert.equal(before.now, before.width);
});

test('UI: idle chats hide Steer and Queue, and !Commands closes other popovers', async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-commands-ui-'));
  const app = await createApp({ dataDir, providers: new Map(), auth: false, importHomeDir: dataDir,
    overwatchHomeDir: dataDir, cliDiscovery: { home: dataDir, environment: { PATH: '' } } });
  const pool = new BrowserPool();
  t.after(async () => { await pool.closeAll(); await app.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  await pool.open('ui', { url: await app.listen(0), viewport: { width: 1280, height: 820 } }, { privacy: { localOnly: false } });
  const read = async expression => JSON.parse((await pool.evaluate('ui', { expression: `JSON.stringify(${expression})` })).result);
  for (let i = 0; i < 200 && !await read('document.readyState === "complete" && Boolean(window.G0DApp?.getState?.()?.version)'); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(await read(`getComputedStyle(document.querySelector('#composer-delivery-label')).display`), 'none');
  const open = `['commands-popover', 'permissions-popover'].filter(id => !document.getElementById(id).classList.contains('hidden'))`;
  await pool.evaluate('ui', { expression: `document.querySelector('#composer-permissions').click()` });
  assert.deepEqual(await read(open), ['permissions-popover']);
  await pool.evaluate('ui', { expression: `document.querySelector('#composer-commands').click()` });
  assert.deepEqual(await read(open), ['commands-popover']);
  await pool.evaluate('ui', { expression: `document.querySelector('#composer-permissions').click()` });
  assert.deepEqual(await read(open), ['permissions-popover']);
});
