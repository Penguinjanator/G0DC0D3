import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { evaluatePermission, insertTaskAllowRule, PERMISSION_PRESETS } from '../src/permissions.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('composer uses actual routing, effort and permission state and only approves by explicit interaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-composer-controls-'));
  const provider = { id: 'fixture', label: 'Fixture', model: 'Hermes-4-405B', kind: 'http',
    baseUrl: 'https://example.invalid/v1', available: true, tier: 'frontier',
    async turn() { throw new Error('No model requests expected'); } };
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[provider.id, provider]]),
    startScheduler: false, cliDiscovery: { home: dir, environment: { HOME: dir, PATH: dir } } });
  const pool = new BrowserPool(), id = 'composer-controls';
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const runtime = app.runtime;
  runtime.updateOverseer({ enabled: true, providerId: 'missing', backupProviderId: null });
  assert.ok(!runtime.getOverseer().effectiveProvider, 'missing reviewer cannot select a connected model without consent');
  runtime.updateOverseer({ enabled: true, providerId: 'missing', backupProviderId: provider.id });
  assert.equal(runtime.getOverseer().effectiveProvider?.id, provider.id);
  runtime.updateOverseer({ enabled: false });
  const rules = [...PERMISSION_PRESETS.safe, ...['web.*', 'browser.*'].map(tool =>
    ({ tool, action: 'deny', reason: 'Setup · Web & browser tools' }))];
  runtime.updateGlobalPermissions(rules);
  const root = await app.listen(0);
  const read = async expr => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expr})` })).result);
  const run = expression => pool.evaluate(id, { expression });
  const click = selector => pool.act(id, { action: 'click', selector });
  await pool.open(id, { url: root + '/', viewport: { width: 1280, height: 820 } });
  // A background poll can overlap setup. Wait for the exact controls and
  // permission data this test uses, then let dismissal finish before switching chats.
  await waitFor(() => read("!!window.G0DApp && !!$('#setup-dialog')?.open && $('#setup-skip').checkVisibility() && !$('#setup-skip').disabled"), 'setup', 30000);
  await click('#setup-skip');
  await waitFor(() => read("!$('dialog[open]') && !!state.permissions?.presets?.safe"), 'setup dismissed and permissions loaded', 30000);
  await run('newConversation();');
  await waitFor(() => read("!selectedId && $('#composer-input').checkVisibility()"), 'empty chat');
  let withGrants = insertTaskAllowRule(rules, { tool: 'repo.delete', action: 'allow', argsHash: 'a'.repeat(64),
    reason: 'Approved exact arguments for this task' });
  withGrants = insertTaskAllowRule(withGrants, { tool: 'process.run', action: 'allow', pattern: 'npm test*',
    reason: 'Approved "npm test" for this task' });
  assert.equal(await read(`permissionSummary(${JSON.stringify(withGrants)})`), 'Ask Shell & Deletes · Web blocked · 2 grants');
  assert.match(await read(`permissionSummary([{ tool: '*', action: 'allow' }, ...state.permissions.presets.safe])`), /^Custom/);
  assert.equal(await read("$('#composer-race').getAttribute('aria-label')"), 'Smart Router');
  await run("executeSlashCommand('/router').then(result => result.handled)");
  assert.equal(await read("$('#ultra-popover').checkVisibility()"), true);
  assert.equal(await read("$('.ultra-popover-head strong', $('#ultra-popover')).textContent"), 'Smart Router');
  assert.equal(await read("$('[data-ultra-pop-mode=auto_route] strong').textContent"), 'Auto');
  assert.equal(runtime.getRouterSettings().mode, 'off');
  await run("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); true");
  assert.equal(await read("$('#ultra-popover').checkVisibility()"), false);
  assert.equal(await read("document.activeElement.id"), 'composer-input');
  await click('#composer-model');
  assert.equal(await read("$('#model-picker-auto-route strong').textContent"), 'Auto');
  await click('[data-picker-effort="max"]');
  assert.match(await read("$('#composer-model-label').textContent"), /Max$/);
  for (const mode of ['auto_route', 'off']) {
    await click('#model-picker-auto-route');
    await waitFor(() => read(`!ultraRouterBusy && state.router.mode === '${mode}'`), mode);
    assert.equal(runtime.getRouterSettings().mode, mode);
    assert.equal(await read("$('#model-picker-auto-route').getAttribute('aria-checked')"), String(mode === 'auto_route'));
  }
  await run("$('#model-picker').close(); window.G0DConclave.open({launchpad:true});");
  await click('#conclave-race-btn');
  assert.equal(await read("$('#ultra-popover').checkVisibility()"), true);
  assert.equal(await read("$('#conclave-race-btn').getAttribute('aria-expanded')"), 'true');
  await click('[data-close-ultra-popover]');
  assert.equal(await read("$('#conclave-race-btn').getAttribute('aria-expanded')"), 'false');
  await run("window.G0DConclave.close();");
  const task = await runtime.createTask({ objective: 'Test permissions', workspace: await mkdtemp(join(dir, 'chat-')), workspaceKind: 'conversation',
    providers: [provider.id], acceptance: {mode: 'owner'}, execution: {enabled: false} });
  await run(`selectTask(${JSON.stringify(task.id)}).then(() => true)`);
  await click('#composer-permissions');
  assert.deepEqual(await read("Array.from(document.querySelectorAll('[data-perm-choice]'), b => b.dataset.permChoice)"), ['review', 'balanced', 'auto', 'permissive']);
  assert.match(await read("$('[data-perm-choice=balanced]').textContent"), /Allow edits/);
  await click('[data-perm-choice=balanced]');
  await waitFor(() => read("$('#composer-permissions-label').textContent === 'Balanced · Web blocked'"), 'per-chat preset');
  for (const tool of ['web.search', 'browser.open'])
    assert.equal(evaluatePermission(runtime.getTask(task.id).permissionRules, tool, {}).action, 'deny');
  assert.deepEqual(runtime.getGlobalPermissions().rules, rules);
  assert.match(await read("runDetails({...selectedData.task, contextMode:'minimal'})"), /Recall off/);
  // Exercise the actual key listener without dispatching any tool or invoking a model.
  await run(`window.approvalRequests = [];
    resolveApprovalAction = (task, decision) => window.approvalRequests.push(decision);
    selectedData.task.pendingApproval = {id:'grant', kind:'command_grant', tool:'process.run'};
    renderApprovalBanner(selectedData.task); $('#composer-input').focus();`);
  assert.equal(await read(`(() => {
    const note = $('#approval-overseer-note');
    renderApprovalOverseerNote(note, { recommendation: 'caution', summary: 'a'.repeat(230),
      risks: 'b'.repeat(190), recommendationReason: 'c'.repeat(175) });
    const fits = note.clientWidth > 0 && note.scrollWidth <= note.clientWidth + 1;
    renderApprovalOverseerNote(note, null);
    return fits;
  })()`), true, 'Long paths in approval explanations must wrap within the banner');
  await pool.act(id, { action: 'press', key: 'Enter' });
  assert.deepEqual(await read('window.approvalRequests'), []);
  await run(`selectedData.task.pendingApproval = {id:'write', tool:'repo.write'};
    renderApprovalBanner(selectedData.task); $('#approval-more-btn').click(); renderApprovalBanner(selectedData.task);`);
  assert.equal(await read("$('#approval-more-menu').checkVisibility()"), true);
  await run("$('#approval-more-btn').click(); $('#approval-once').focus();");
  await pool.act(id, { action: 'press', key: 'Enter' });
  assert.deepEqual(await read('window.approvalRequests'), ['once']);
});
