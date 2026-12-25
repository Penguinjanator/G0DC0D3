// No vendor accounts or real chat stores. Exercise all three CLI protocols in Chromium.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { fakeApps } from '../test/helpers/native-cli-fixture.mjs';

const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'g0d-apps-browser-')));
const providers = await fakeApps(dir);
const binary = providers.get('codex-cli').binary;
const missing = path.join(dir, 'no-cli');
const cliDiscovery = { home: dir, environment: { HOME: dir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  G0D_CODEX_BINARY: binary, G0D_CLAUDE_BINARY: binary, G0D_ANTIGRAVITY_BINARY: binary,
  G0D_GEMINI_BINARY: missing, G0D_GROK_BINARY: missing, G0D_COPILOT_BINARY: missing } };
const app = await createApp({ dataDir: path.join(dir, 'state'), auth: false, providers, cliDiscovery, startScheduler: false });
const pool = new BrowserPool();
const sid = 'app-smoke';
const ev = async expression => JSON.parse((await pool.evaluate(sid, { expression: `(async () => JSON.stringify(await (${expression})))()` })).result);
const waitFor = async expression => {
  for (let i = 0; i < 80; i++) {
    if (await ev(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error(expression + ' ' + JSON.stringify(await ev(`[document.querySelector('#conclave-view-apps')?.innerText,window.appErrors]`)));
};
const click = id => pool.act(sid, { action: 'click', selector: '#' + id, waitMs: 60 });
const fill = (id, value) => ev(`(() => {
  const el = document.getElementById('na-${id}');
  el.value = ${JSON.stringify(value)};
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input'));
  return true;
})()`);
try {
  const workspace = path.join(dir, 'example');
  await fs.mkdir(workspace);
  const task = await app.runtime.createTask({ workspace, objective: 'Review the new dashboard', providers: ['codex-cli'], execution: { enabled: true } });
  const url = await app.listen(0);
  await pool.open(sid, { url, viewport: { width: 1440, height: 1024 }, waitMs: 650 });
  const browser = pool.sessions.get(sid);
  const capture = async name => {
    if (!process.env.CONCLAVE_SCREENSHOT_DIR) return;
    await fs.mkdir(process.env.CONCLAVE_SCREENSHOT_DIR, { recursive: true });
    await browser.captureScreenshot();
    await fs.writeFile(path.join(process.env.CONCLAVE_SCREENSHOT_DIR, name + '.png'), pool.getLatestScreenshot(sid).buffer);
  };
  await ev(`(async () => {
    window.appErrors = [];
    addEventListener('unhandledrejection', e => appErrors.push(String(e.reason)));
    addEventListener('error', e => appErrors.push(e.message));
    document.addEventListener('securitypolicyviolation', e => appErrors.push(e.violatedDirective));
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    newConversation();
    G0DConclave.open({ lens: 'apps' });
    return true;
  })()`);
  await waitFor(`document.querySelectorAll('#na-devices [data-status="ready"]').length === 3`);
  // Keep the panel open across both transitions. No focus event or manual refresh.
  if (await ev("Boolean(document.querySelector('#na-usage'))")) {
    await click('na-usage');
    await waitFor("Boolean(document.querySelector('#na-limits progress'))");
  }
  await click('header-airgap-pill');
  await click('net-pop-private');
  await waitFor("state.privacy.settings.privateOnly && !refreshing && document.querySelectorAll('#na-devices [data-status=restricted]').length === 3");
  assert.equal(await ev("Boolean(document.querySelector('#na-devices [data-message], #na-limits progress, #na-plan:not([hidden])'))"), false);
  assert.equal(await ev("document.querySelector('#net-pop-private').checkVisibility()"), true, 'Privacy menu stays open after clearing plan usage');
  await click('net-pop-private');
  await waitFor("!state.privacy.settings.privateOnly && !refreshing && document.querySelectorAll('#na-devices [data-status=ready]').length === 3");
  await click('header-airgap-pill');
  assert.equal(await ev(`document.querySelector('#na-form').hidden`), true);
  assert.deepEqual(await ev(`Array.from(document.querySelectorAll('#na-devices strong'), n => n.textContent)`),
    ['Codex', 'Claude Code', 'Antigravity']);
  assert.equal(await ev(`document.querySelector('#na-connect').checkVisibility()`), true);
  assert.equal(await ev(`document.querySelector('#na-plan').hidden`), true);
  await click('na-usage');
  await waitFor(`document.querySelectorAll('#na-limits progress').length === 4`);
  const limits = await ev(`document.querySelector('#na-limits').innerText`);
  for (const text of ['93% left', '85% left', '20% left', '100% left', '5h', 'Resets', 'Claude & GPT', '/usage'])
    assert.ok(limits.includes(text), text);
  assert.equal(await ev(`document.querySelector('#na-plan').scrollWidth <= document.querySelector('#na-plan').clientWidth`), true);
  await capture('plans');
  await click('na-refresh');
  await waitFor(`document.querySelectorAll('#na-limits progress').length === 4`);
  await click('na-usage');
  assert.equal(await ev(`document.querySelector('#na-limits').childElementCount`), 0);
  await ev(`(async () => {
    await selectTask('${task.id}');
    G0DConclave.open({ lens: 'apps' });
    return true;
  })()`);
  await waitFor(`document.querySelector('#na-app')?.options.length === 3`);
  await waitFor("document.querySelectorAll('#na-devices [data-message]').length === 3");
  // The shell control should immediately resolve a first-use Antigravity block.
  await click('na-devices [data-message="antigravity-cli"]');
  await click('header-shell-pill');
  await waitFor("document.querySelector('#na-shell')?.checkVisibility()");
  await fill('prompt', 'Unsent draft');
  await click('na-confirm');
  assert.equal(await ev("document.querySelector('#na-send').disabled"), true);
  await click('na-shell');
  await waitFor("document.querySelector('#na-shell').hidden && !document.querySelector('#na-confirm').checked");
  assert.equal(await ev("document.querySelector('#na-prompt').value"), 'Unsent draft');
  await click('na-devices [data-message="claude-code"]');
  assert.equal(await ev("document.activeElement.id"), 'na-prompt');
  assert.equal(await ev("document.querySelector('#na-app').value"), 'claude-code');
  assert.equal(await ev("document.querySelector('#na-prompt').value"), '');
  await fill('prompt', 'Only for Claude');
  await click('na-confirm');
  await ev("executeSlashCommand('/harness codex')");
  await waitFor("document.querySelector('#na-app').value === 'codex-cli' && document.activeElement.id === 'na-prompt'");
  assert.equal(await ev("document.querySelector('#na-prompt').value"), '');
  assert.equal(await ev("document.querySelector('#na-confirm').checked"), false);
  await fill('app', 'claude-code');
  assert.equal(await ev("document.querySelector('#na-prompt').value"), 'Only for Claude');
  await fill('app', 'codex-cli');
  assert.equal(await ev("document.querySelector('#na-prompt').value"), '');
  const shortcut = () => ev("document.querySelector('#na-prompt').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', metaKey:true, bubbles:true, cancelable:true}))");
  await shortcut();
  assert.equal(await ev('document.activeElement.id'), 'na-confirm');
  assert.equal(await ev("document.querySelector('#na-chats').childElementCount"), 0);
  await click('na-mission');
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), task.objective);
  assert.equal(await ev(`document.querySelector('#na-send').disabled`), true);
  await fill('prompt', 'slow');
  await click('na-confirm');
  await shortcut();
  await waitFor(`document.querySelector('#na-log').textContent.includes('Command')`);
  assert.match(await ev(`document.querySelector('#na-open').href`), /^codex:\/\/threads\/[0-9a-f-]{36}$/);
  await waitFor(`document.querySelector('#na-log').textContent.includes('Codex reply')`);
  await capture('apps-desktop');
  const active = `document.querySelector('#na-chats [aria-pressed=true]')`;
  const selectedId = () => ev(active + '.dataset.id');
  const switchTo = async id => {
    await ev(`(() => {document.querySelector('#na-chats [data-id="${id}"]').click();return true;})()`);
    await waitFor(active + '?.dataset.id === ' + JSON.stringify(id) + " && !document.querySelector('#na-form').hidden");
  };
  const delegate = async id => {
    await click('na-handoff');
    await fill('target', id);
    await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-source').hidden`);
    assert.equal(await ev(`document.querySelector('#na-confirm').checked`), false);
  };
  const submit = async text => {
    if (text) await fill('prompt', text);
    await click('na-confirm');
    await click('na-send');
  };
  const start = async (provider, text) => {
    await click('na-new');
    await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
    await fill('app', provider);
    await submit(text);
    await waitFor(`${active} && !document.querySelector('#na-form').hidden && document.querySelector('#na-log').textContent.includes('${text}')`);
    return selectedId();
  };
  const original = await selectedId();
  for (const [provider, label] of [['claude-code','Claude'], ['antigravity-cli','Antigravity']]) {
    await delegate('new:' + provider);
    if (label === 'Claude') assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Codex reply · slow');
    await submit();
    await waitFor(`document.querySelector('#na-log').textContent.includes('${label} reply') && document.querySelector('#na-stop').hidden`);
  }
  assert.match(await ev("document.querySelector('#na-ownership').textContent"), /Managed by CLI.*Only turns captured here/);
  await click('na-usage');
  await waitFor(`document.querySelector('#na-limits').innerText.includes('75% left')`);
  for (const width of [320, 390, 768]) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
    assert.equal(await ev(`['#na-form','#conclave-view-apps','#na-log','#na-ownership','#na-plan'].every(s => {
      const n = document.querySelector(s);
      return n.clientWidth > 0 && n.scrollWidth <= n.clientWidth+1 && n.getBoundingClientRect().right <= innerWidth+1;
    })`), true, 'Apps fits at ' + width);
    if (width === 390) await capture('plans-phone');
  }
  await click('na-usage');
  await capture('apps-phone');
  await switchTo(original);
  await click('na-sync');
  await waitFor(`document.querySelector('#na-log').textContent.includes('History from selected thread')`);
  await click('na-new');
  await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
  await fill('app', 'codex-cli');
  await fill('review', 'claude-code');
  assert.equal(await ev(`document.querySelector('#na-return').checked`), false);
  await fill('prompt', 'Check the new dashboard');
  await fill('minutes', '15');
  await click('na-confirm');
  await click('na-return');
  assert.equal(await ev(`document.querySelector('#na-confirm').checked`), false);
  assert.equal(await ev(`document.querySelector('#na-send').textContent`), 'Review & finalize');
  await click('na-confirm');
  await click('na-send');
  await waitFor(`!document.querySelector('#na-pair').hidden && document.querySelector('#na-stop').hidden`);
  await waitFor(`document.querySelector('#na-log').textContent.includes('final answer to the original request')`);
  await click('na-pair');
  await waitFor(`document.querySelector('#na-log').textContent.includes('Proposed answer')`);
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1024, deviceScaleFactor: 1, mobile: false });
  const writer = await start('codex-cli', 'steer me');
  await waitFor(`document.querySelector('#na-send').textContent === 'Steer now'`);
  await fill('prompt', 'Draft for Codex');
  await click('na-confirm');
  await click('conclave-tab-stage');
  await click('conclave-tab-apps');
  const restored = "document.querySelector('#na-prompt')?.value === 'Draft for Codex' && !document.querySelector('#na-confirm').checked";
  await waitFor(restored);
  await click('conclave-close');
  await waitFor("document.querySelector('#conclave-nav-count').textContent === '1 running'");
  const activity = () => ev("fetch('/api/state').then(r => r.json()).then(data => data.harnessActivity)");
  assert.deepEqual(await activity(), { counts: { [task.id]: 1 }, revision: 0 });
  await click('new-thread');
  await waitFor("!selectedId && document.querySelector('#conclave-nav-count').textContent === '1 running'");
  await capture('live-closed');
  await click('conclave-sidebar-btn');
  await waitFor(restored);
  assert.equal(await selectedId(), writer);
  const critic = await start('claude-code', 'hold');
  await waitFor(`document.querySelector('#na-send').textContent === 'Queue next'`);
  await submit('Check this later');
  await waitFor(`!document.querySelector('#na-unqueue').hidden`);
  await click('na-unqueue');
  await waitFor(`document.querySelector('#na-unqueue').hidden`);
  const assistant = await start('antigravity-cli', 'hold');
  await waitFor(`document.querySelector('#na-count').textContent === '3 running' && document.querySelector('#na-log').textContent.includes('view_file')`);
  await waitFor(`document.querySelectorAll('#na-chats [data-active=true] time').length === 3`);
  await capture('apps-live');
  await switchTo(writer);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Draft for Codex');
  await switchTo(original);
  await delegate(writer);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'History from selected thread');
  await fill('prompt', 'Edited delegation');
  await switchTo(critic);
  await switchTo(writer);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Edited delegation');
  assert.equal(await ev(`document.querySelector('#na-source').hidden`), false);
  await click('na-cancel');
  await waitFor(`document.querySelector('#na-log').textContent.includes('History from selected thread')`);
  await switchTo(writer);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Draft for Codex');
  await switchTo(original);
  await delegate(writer);
  await submit('Scope to onboarding');
  await waitFor(`document.querySelector('#na-log').textContent.includes('Steered · Scope to onboarding') && document.querySelector('#na-count').textContent === '2 running'`);
  await switchTo(critic);
  await click('na-stop');
  await waitFor(`document.querySelector('#na-count').textContent === '1 running'`);
  await switchTo(assistant);
  assert.equal(await ev(`document.querySelector('#na-stop').hidden`), false);
  // Drop exactly one status read. Finish outside this tab while it is stale.
  await ev(`(() => {
    const original = window.fetch;
    window.appReads = 0;
    window.fetch = (url, init) => {
      if (String(url).includes('/conclave/apps?session=') && ++window.appReads === 1)
        return Promise.reject(new Error('Transient status read'));
      return original.call(window, url, init);
    };
    return true;
  })()`);
  await waitFor(`!document.querySelector('#na-offline').hidden`);
  const running = (await app.runtime.nativeSessions.view(task.id)).sessions.find(s => s.id === assistant);
  await app.runtime.nativeSessions.action(task.id, { action: 'stop', id: assistant, runId: running.runId });
  await waitFor(`document.querySelector('#na-count').textContent === 'Harness chats' && document.querySelector('#na-offline').hidden`);
  assert.equal(await ev(`window.appReads >= 2 && document.querySelector('#na-stop').hidden`), true);
  await click('na-history');
  await waitFor(`document.querySelectorAll('#na-results button').length === 8`);
  await fill('search', 'dashboard');
  assert.equal(await ev(`document.querySelectorAll('#na-results button').length`), 2);
  await click('na-history');
  await switchTo(original);
  await delegate('new:claude-code');
  await fill('prompt', 'Preserve a new handoff');
  await switchTo(writer);
  await click('na-new');
  await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-source').hidden`);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Preserve a new handoff');
  assert.equal(await ev(`document.querySelector('#na-app').value`), 'claude-code');
  await click('conclave-tab-stage');
  await click('conclave-tab-apps');
  await waitFor("document.querySelector('#na-prompt')?.value === 'Preserve a new handoff' && !document.querySelector('#na-source').hidden");
  assert.equal(await ev("document.querySelector('#na-app').value"), 'claude-code');
  await click('na-cancel');
  await waitFor("!document.querySelector('#na-form').hidden && document.querySelector('#na-source').hidden");
  await click('na-new');
  await waitFor("!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden");
  await fill('prompt', 'Clear on session cleanup');
  await click('conclave-close');
  await app.runtime.burnSession({ includeTasks: false });
  assert.deepEqual(await activity(), { counts: {}, revision: 1 });
  await ev('(async () => { await refresh(); G0DConclave.open({lens:"apps"}); return true; })()');
  await waitFor("document.querySelector('#na-form') && !document.querySelector('#na-form').hidden");
  assert.equal(await ev("document.querySelector('#na-prompt').value"), '');
  assert.deepEqual(await ev('appErrors'), []);
  console.log('PASS · Plan usage, Message buttons, /harness, consent-gated shortcut, project brief, consent, Codex thread, tools, handoffs, three apps, history refresh, responsive layout, parallel turns, draft isolation, live delegation, steering, queue cancellation, independent stop, review return, draft restoration, folder history and automatic reconnect.');
} finally {
  await pool.closeAll();
  await app.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
