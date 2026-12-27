import test from 'node:test';
import { evaluatePermission } from '../src/permissions.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('first-run local setup, separate recall control and storage disclosure work in the browser without granting execution', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-sovereignty-ui-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false });
  const pool = new BrowserPool(), id = 'owner-controls-ui';
  t.after(async () => { await pool.closeAll(); await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const permissions = app.runtime.getGlobalPermissions();
  const root = await app.listen(0);
  const evaluate = async expression => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expression})` })).result);
  await pool.open(id, { url: root + '/', viewport: { width: 1100, height: 800 } });
  await waitFor(() => evaluate(`Boolean(window.G0DApp && !refreshing && document.querySelector('#setup-dialog[open]'))`), 'first-run setup');
  // CLI discovery changes the dialog height independently of /api/state.
  // Aim the physical click after that layout and the opening animation settle.
  await waitFor(() => evaluate(`!document.querySelector('#setup-refresh').disabled && document.querySelector('#setup-dialog').getAnimations().every(a => a.playState === 'finished')`), 'setup discovery and opening animation settled');
  assert.equal(await evaluate("document.querySelector('#setup-approval').value"), 'balanced');
  assert.deepEqual(app.runtime.getGlobalPermissions(), permissions, 'suggestion alone grants nothing');
  assert.match(await evaluate("$('#setup-approval-note').textContent"), /offline copies/);
  await evaluate("($('#setup-approval').value='safe',true)");
  assert.equal(await evaluate("document.querySelector('#setup-shell').checked === state.executionAvailable"), true);
  await evaluate("(() => { document.querySelector('#setup-web').value='deny'; document.querySelector('#setup-shell').checked=false; return true; })()");
  await pool.act(id, { action: 'click', selector: '#setup-continue' });
  await waitFor(() => evaluate("document.querySelector('#setup-local').checkVisibility()"), 'connection choices');
  assert.equal(await evaluate("document.querySelectorAll('#setup-connect .setup-paths button').length"), 3);
  assert.match(await evaluate("$('#setup-saved-shell').textContent"), /Shell is (off|unavailable)/);
  assert.equal(await evaluate("$('#setup-once').checkVisibility()"), false);
  const rules = app.runtime.getGlobalPermissions().rules;
  for (const name of ['web.fetch', 'web.search', 'browser.open', 'browser.act', 'browser.eval'])
    assert.equal(evaluatePermission(rules, name, {}).action, 'deny', name);
  assert.match(await evaluate('permissionSummary(state.permissions.rules)'), /Web blocked/);
  await pool.act(id, { action: 'click', selector: '#setup-back' });
  assert.equal(await evaluate("document.querySelector('#setup-web').value"), 'deny');
  await evaluate("(() => { document.querySelector('#setup-web').value='preset'; return true; })()");
  await pool.act(id, { action: 'click', selector: '#setup-continue' });
  await waitFor(() => evaluate("document.querySelector('#setup-local').checkVisibility()"), 'connection choices after restoring defaults');
  assert.deepEqual(app.runtime.getGlobalPermissions(), permissions);
  await pool.act(id, { action: 'click', selector: '#setup-apps' });
  assert.equal(await evaluate("document.activeElement.matches('#setup-refresh,#setup-connections input,#setup-connections summary')"), true);
  await pool.act(id, { action: 'click', selector: '#setup-local' });
  await waitFor(() => evaluate(`document.querySelector('#settings-dialog').open && document.activeElement.id === 'local-model-url'`), 'local model form focused').catch(async error => {
    error.message += `: ${JSON.stringify(await evaluate(`({ settingsOpen: document.querySelector('#settings-dialog').open, setupOpen: document.querySelector('#setup-dialog').open, active: document.activeElement?.id, localVisible: document.querySelector('#local-model-url')?.checkVisibility() })`))}`;
    throw error;
  });
  assert.equal(app.runtime.providers.size, 0);
  assert.deepEqual(app.runtime.getGlobalPermissions(), permissions);
  await pool.evaluate(id, { expression: `openSettings('tools')` });
  await waitFor(() => evaluate(`Boolean(document.querySelector('#privacy-recall-other-chats')?.checkVisibility() && document.querySelector('#privacy-recall-other-chats').checked)`), 'privacy toggle loaded and enabled');
  await pool.evaluate(id, { expression: `document.querySelector('#privacy-recall-other-chats').scrollIntoView({block:'center',behavior:'instant'})` });
  let lastPosition = '', stableSamples = 0;
  await waitFor(async () => {
    const position = await evaluate(`(() => { const r=document.querySelector('#privacy-recall-other-chats').getBoundingClientRect(); return [r.x,r.y,r.width,r.height]; })()`);
    const next = JSON.stringify(position);
    stableSamples = next === lastPosition ? stableSamples + 1 : 0;
    lastPosition = next;
    return stableSamples >= 2;
  }, 'privacy switch scroll position to settle before pointer interaction');
  await pool.act(id, { action: 'click', selector: '#privacy-recall-other-chats' });
  await waitFor(() => app.runtime.getPrivacy().settings.recallOtherChats === false, 'saved cross-chat opt-out');
  await pool.evaluate(id, { expression: `openSettings('memory')` });
  await waitFor(() => evaluate(`Boolean(document.querySelector('a[href="/api/privacy/export"]'))`), 'portable export displayed');
  assert.match(await evaluate(`document.querySelector('#memory-list').textContent`), /stored in plaintext/);
  assert.equal(await evaluate(`document.querySelectorAll('#memory-list [style]').length`), 0);
  assert.deepEqual(app.runtime.getGlobalPermissions(), permissions);

  // Drive genuine form and permission handlers. Inject only ephemeral state
  // so these checks cannot rely on configured accounts or personal history.
  const check = await evaluate(`(() => {
    document.querySelector('#settings-dialog').close();
    state.executionAvailable = true;
    syncSecurityPostureChrome();
    const shell = document.querySelector('#header-shell-pill');
    const off = shell.getAttribute('aria-pressed');
    shell.click();
    const enabled = RecoveryUI.preferences().executionEnabled;
    selectedId = 'pending-test';
    selectedData = null;
    shell.click();
    const stillEnabled = RecoveryUI.preferences().executionEnabled;
    const task = { id: selectedId, status:'paused', providerId: 'local:venice-test',
      execution:{ enabled:false, network:false }, policy:{maxCalls:20}, calls:7 };
    selectedData = { task, events: [{type:'overseer.audit_skipped',data:{reason:'brief'}}] };
    state.privacy = { settings:{ localOnly:true, recallOtherChats:false }, providers:[
      {id:task.providerId, allowedByPolicy:false, localOnly:false}
    ], audit: [
      {taskId:task.id, zdrClass:'zdr-enforced', zdrFlags:[], secretsRedacted:2},
      {taskId:task.id, zdrClass:'local-lan'},
      {taskId:'another-chat', zdrClass:'native-zdr', secretsRedacted:33}
    ] };
    const model = {id:task.providerId, kind:'http', tier:'local'};
    syncSecurityPostureChrome();
    const summary = document.querySelector('#sovereignty-summary').textContent;
    task.execution = {enabled:true, fullAccess:true, network:true};
    syncSecurityPostureChrome();
    return {off, enabled, stillEnabled, summary, hint:shell.dataset.hint, label:shell.getAttribute('aria-label'), blocked:modelEligibilityReason(model,task),
      networkDisabled:document.querySelector('#net-pop-shell').disabled};
  })()`);
  assert.equal(check.off, 'false');
  assert.equal(check.enabled, true);
  assert.equal(check.stillEnabled, true, 'switching chats cannot change a saved default');
  assert.equal(check.networkDisabled, true);
  assert.match(check.hint, /Full access, offline/);
  assert.equal(check.label, check.hint);
  assert.match(check.blocked, /Airgap/);
  assert.match(check.summary, /13 of 20 left.*Recall off.*Skipped for a short task/s);
  assert.match(check.summary, /Provider policy 1.*LAN 1.*Redactions 2/s);
  assert.doesNotMatch(check.summary, /On-Device|ZDR|33|35/);
  assert.equal(await evaluate('RecoveryUI.preferences().executionEnabled'), true);
});

test('setup cannot overwrite a newer privacy or tool policy in another window', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-setup-stale-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const root = await app.listen(0);
  const patch = (path, body) => fetch(root + '/api/' + path, {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify(body)
  });
  const expectedSettings = app.runtime.getPrivacy().settings;
  const { rules: expectedRules, presets } = app.runtime.getGlobalPermissions();
  await app.runtime.updatePrivacy({ localOnly: true });
  app.runtime.updateGlobalPermissions(presets.default);
  assert.equal((await patch('privacy', { localOnly: false, expectedSettings })).status, 409);
  assert.equal((await patch('permissions', { rules: [], expectedRules })).status, 409);
  assert.equal(app.runtime.getPrivacy().settings.localOnly, true);
  assert.deepEqual(app.runtime.getGlobalPermissions().rules, presets.default);
});

test('setup describes the saved approval rules, respects Local Only and lets the owner retry dismissal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-setup-review-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false });
  const pool = new BrowserPool(), id = 'setup-review';
  t.after(async () => { await pool.closeAll(); await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const read = async expr => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expr})` })).result);
  const run = expression => pool.evaluate(id, { expression });
  await pool.open(id, { url: (await app.listen(0)) + '/', viewport: { width: 1200, height: 800 } });
  await waitFor(() => read("!!document.querySelector('#setup-dialog[open]') && !document.querySelector('#setup-refresh').disabled"), 'setup');
  const labels = { allow: 'Automatic', auto: 'Overseer reviews', ask: 'Ask first', deny: 'Blocked' };
  const tools = { 'git.commit': 'local commits', 'web.search': 'searches', 'web.fetch': 'page fetches',
    'repo.write': 'edits', 'repo.delete': 'file deletions', 'browser.act': 'clicks and forms', 'mcp.call': 'MCP calls' };
  for (const mode of Object.keys(app.runtime.getGlobalPermissions().presets)) {
    for (const web of ['preset', 'ask', 'deny']) {
      await run(`$('#setup-approval').value='${mode}'; $('#setup-web').value='${web}';
        $('#setup-accept').checked=true; // YOLO cannot be saved until its risk is accepted.
        $('#setup-web').dispatchEvent(new Event('change', {bubbles:true})); true;`);
      const summary = await read("$('#setup-approval-note').textContent + ' ' + $('#setup-web-note').textContent");
      await run("$('#setup-continue').click(); true;");
      await waitFor(() => read("!$('#setup-connect').hidden"), 'saved ' + mode + ' ' + web);
      const { rules } = app.runtime.getGlobalPermissions();
      for (const [name, label] of Object.entries(tools)) {
        const expected = labels[evaluatePermission(rules, name, {}).action];
        assert.ok(summary.split('. ').some(line => line.startsWith(expected + ' · ') && line.includes(label)),
          `${mode} ${web}: ${name} should show ${expected} in ${summary}`);
      }
      const shell = await read("state.executionAvailable ? (RecoveryUI.preferences().executionEnabled ? 'on' : 'off') : 'unavailable'");
      assert.ok((await read("$('#setup-saved-shell').textContent")).includes('Shell is ' + shell));
      await run("$('#setup-back').click(); true;");
    }
  }

  await run("$('#setup-local-only').checked=true; $('#setup-continue').click(); true;");
  await waitFor(() => read("!$('#setup-connect').hidden"), 'saved Local Only');
  assert.equal(app.runtime.getPrivacy().settings.localOnly, true);
  assert.equal(await read("$('#setup-api').disabled && $('#setup-apps').disabled && !$('#setup-local').disabled"), true);
  assert.match(await read("$('#setup-connection-note').textContent"), /Local Only is on/);
  await run(`const originalFetch = window.fetch;
    window.fetch = async (url, opts) => {
      if (url === '/api/setup' && opts?.method === 'POST') {
        window.fetch = originalFetch;
        return new Response(JSON.stringify({error:'Fixture failure'}), {status:503,headers:{'content-type':'application/json'}});
      }
      return originalFetch(url, opts);
    };
    $('#setup-skip').click(); true;`);
  await waitFor(() => read("$('#setup-dialog').open && $('#setup-once').checkVisibility() && $('#setup-skip').textContent === 'Retry'"), 'retry after failed dismissal');
  assert.match(await read("$('#setup-feedback').textContent"), /Could not save/);
  await run("$('#setup-skip').click(); true;");
  await waitFor(() => read("!$('#setup-dialog').open && state.setup.status === 'deferred'"), 'retry saved');
});

test('first launch explains each mode, and YOLO needs a tick before it can be saved', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-setup-modes-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false });
  const pool = new BrowserPool(), id = 'setup-modes';
  t.after(async () => { await pool.closeAll(); await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const read = async expr => JSON.parse((await pool.evaluate(id, { expression: `JSON.stringify(${expr})` })).result);
  const pick = mode => pool.evaluate(id, { expression: `$('[data-setup-mode=${mode}]').click(); true;` });
  const saved = () => read("RecoveryUI.preferences().fullAccess === true");
  await pool.open(id, { url: (await app.listen(0)) + '/', viewport: { width: 1200, height: 800 } });
  await waitFor(() => read("!!document.querySelector('#setup-dialog[open]') && !document.querySelector('#setup-refresh').disabled"), 'setup');
  if (!await read('state.executionAvailable')) return t.skip('needs a sandbox');
  assert.equal(await read("$('[data-setup-mode][aria-checked=true]').dataset.setupMode"), 'balanced');
  assert.equal(await read("$('#setup-full').disabled && !$('#setup-full').checked && !$('.setup-risk')"), true);

  await pick('auto');
  assert.equal(await read("$('#setup-full').checked && !$('#setup-continue').disabled"), true);
  assert.match(await read("$('#setup-meaning').textContent"), /Uncensored.*not all/);

  await pick('permissive');
  assert.equal(await read("$('#setup-continue').disabled && !$('#setup-accept-row').hidden"), true);
  await pool.evaluate(id, { expression: "$('#setup-accept').click(); $('#setup-continue').click(); true;" });
  await waitFor(() => read("!$('#setup-connect').hidden"), 'saved YOLO');
  assert.deepEqual(app.runtime.getGlobalPermissions().rules, []);
  assert.equal(await saved(), true);
  assert.deepEqual(await read('draftExecution()'), { enabled: true, network: true, fullAccess: true, timeoutMs: 120000 });

  // Changing the mode anywhere ends Full access for new chats.
  await pool.evaluate(id, { expression: "applyPermissionPreset('balanced', null); true;" });
  await waitFor(async () => !await saved(), 'Full access off');
  assert.deepEqual(await read('draftExecution()'), { enabled: true, network: false, timeoutMs: 120000 });
});
