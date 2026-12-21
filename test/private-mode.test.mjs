import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool, assertBrowserUrlAllowed } from '../src/browser-env.mjs';
import { executionNetworkPolicy } from '../src/execution-network.mjs';
import { safeWebFetch, safeWebSearch } from '../src/web-fetch.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { checkProviderPrivacyAllowed, classifyProviderZdr, privateRoute } from '../src/privacy.mjs';
import { createVeniceCatalog, veniceEndpoint } from '../src/venice-catalog.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const privacy = { privateOnly: true };
const provider = model => new HttpProvider({ id: 'venice:' + model, baseUrl: veniceEndpoint, model, credential: 'fixture' });
const models = (level = 'private') => ({ data: [
  { id: 'alpha', type: 'text', model_spec: { name: 'Alpha', privacy: level } },
  { id: 'beta', type: 'text', model_spec: { name: 'Beta', privacy: 'anonymized' } },
  { id: 'gamma', type: 'text', model_spec: { name: 'Gamma' } },
  { id: 'e2ee-test', type: 'text', model_spec: { privacy: 'private' } },
] });
const ok = p => checkProviderPrivacyAllowed(p, privacy).allowed;

test('Private mode uses live model evidence, rechecks old choices and never falls back to host trust', async t => {
  const alpha = provider('alpha'), beta = provider('beta');
  const providers = new Map([[alpha.id, alpha], [beta.id, beta]]);
  t.after(() => { for (const p of providers.values()) p.close(); });
  let data = models();
  const catalog = createVeniceCatalog(providers, async () => Response.json(data), () => privacy);
  assert.equal(ok(alpha), false);
  assert.deepEqual((await catalog.list()).models.map(m => m.model), ['alpha']);
  assert.equal(ok(alpha), true);
  assert.equal(ok(beta), false);
  assert.equal(classifyProviderZdr(beta).label, 'ANONYMIZED');
  assert.equal(ok({ ...alpha, model: 'beta', modelMetadata: { privacy: 'private' } }), false);
  assert.equal(ok({ ...alpha, baseUrl: 'https://custom.venice.ai/api/v1' }), false);
  assert.equal(ok({ ...alpha, baseUrl: 'https://openrouter.ai/api/v1' }), false);
  assert.equal(ok({ ...alpha, baseUrl: 'http://127.0.0.1:11434/v1', tier: 'local' }), false);
  assert.equal(checkProviderPrivacyAllowed(alpha, { ...privacy, localOnly: true }).allowed, false);
  const choice = catalog.get('venice-catalog:alpha');
  const now = t.mock.method(Date, 'now', () => Number(new Date()) + 16 * 60000);
  assert.equal(ok(choice), false);
  assert.equal(ok(alpha), false);
  now.mock.restore();
  assert.equal(ok(choice), true);
  assert.equal(catalog.get('venice-catalog:beta'), undefined);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(url, veniceEndpoint + '/chat/completions');
    assert.equal(JSON.parse(options.body).model, 'alpha');
    assert.equal(JSON.parse(options.body).venice_parameters, undefined);
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  const draft = (p, args = {}) => p.draft([{ role: 'user', content: 'test' }], undefined, 128, args, { privacy });
  await assert.rejects(draft(alpha, { model: 'beta' }), { code: 'INVALID_PARAMETERS' });
  await assert.rejects(draft(alpha, { venice_parameters: { enable_web_search: 'on' } }), { code: 'INVALID_PARAMETERS' });
  assert.equal((await draft(alpha)).text, 'ok');
  assert.equal((await draft(choice)).text, 'ok');
  assert.equal((await draft(beta)).code, 'PRIVACY_STRICT_ZDR');
  data = models('anonymized');
  assert.deepEqual((await catalog.list(true)).models, []);
  assert.equal((await draft(choice)).code, 'PRIVACY_STRICT_ZDR');
  assert.equal(ok(alpha), false);
  data = models();
  await catalog.list(true);
  assert.equal(ok(alpha), true);
  data = {};
  const stale = await catalog.list(true);
  assert.ok(stale.stale);
  assert.deepEqual(stale.models, []);
  assert.equal(ok(alpha), false);
  assert.equal(ok(choice), false);
  assert.equal(calls, 2);
});

test('Private mode keeps offline tools and local previews but blocks search, public URLs and shell networking', async () => {
  const local = { kind: 'http', baseUrl: 'http://127.0.0.1:7531/v1', [privateRoute]: () => 'managed' };
  assert.equal(ok(local), true);
  assert.equal(ok({ ...local, remoteInference: true }), false);
  assert.equal(ok({ ...local, kind: 'claude' }), false);
  assert.deepEqual(executionNetworkPolicy({ network: true, enabled: true }, privacy), { mode: 'offline' });
  const opts = { privacy, fetchImpl: () => assert.fail('unexpected network request') };
  await assert.rejects(safeWebSearch({ query: 'test' }, opts), { code: 'PRIVACY_LOCAL_ONLY' });
  await assert.rejects(safeWebFetch({ url: 'https://example.org/' }, opts), { code: 'PRIVACY_LOCAL_ONLY' });
  assert.throws(() => assertBrowserUrlAllowed('https://example.org/', opts), { code: 'PRIVACY_LOCAL_ONLY' });
  assert.doesNotThrow(() => assertBrowserUrlAllowed('http://127.0.0.1:8080/', opts));
});

test('top bar switches the whole app, filters the picker and restores other preferences', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'private-mode-'));
  const beta = provider('beta');
  const app = await createApp({ dataDir, auth: false, startScheduler: false, providers: new Map([[beta.id, beta]]),
    fetchCatalog: async () => Response.json(models()) });
  const pool = new BrowserPool(), id = 'private-mode';
  t.after(async () => { await pool.closeAll(); await app.close(); await rm(dataDir, { recursive: true, force: true, maxRetries: 4 }); });
  // Exercise the toolbar in a returning session. A first-run dialog can open
  // after the catalog loads and cover the shield while the browser is clicking.
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  const before = app.runtime.getPrivacy().settings;
  const original = app.runtime.outboundOptions().policySignal;
  const evaluate = async expression => JSON.parse((await pool.evaluate(id, { expression: 'JSON.stringify(' + expression + ')' })).result);
  const click = async selector => {
    await waitFor(() => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled || !el.getClientRects().length) return false;
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })()`), selector + ' is ready for a pointer click');
    await pool.act(id, { action: 'click', selector, waitMs: 0 });
  };
  await pool.open(id, { url: await app.listen(0), viewport: { width: 1200, height: 800 } });
  await waitFor(() => evaluate("Boolean(window.G0DApp && !refreshing && veniceCatalog.models.length === 3)"), 'catalog loaded');
  assert.equal(await evaluate("state.setup.status"), 'deferred');
  // Force a clipping ancestor and check actual painted bounds, not just the label string.
  await evaluate("document.querySelector('.app-header').style.overflow = 'hidden'");
  for (const selector of ['#header-airgap-pill', '#header-shell-pill', '#split-toggle-btn']) {
    await pool.act(id, { action: 'hover', selector, waitMs: 0 });
    await waitFor(() => evaluate("!!document.querySelector('.toolbar-hint')"), selector + ' hint appeared');
    assert.ok(await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)});
      const hint = document.querySelector('.toolbar-hint');
      const bounds = hint.getBoundingClientRect();
      const inside = bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
      const description = button.getAttribute('aria-description');
      return hint.firstChild.textContent === button.dataset.hint && description &&
        hint.querySelector('span')?.textContent === description && hint.parentElement === document.body &&
        (!hint.showPopover || hint.matches(':popover-open')) && getComputedStyle(hint).pointerEvents === 'none' &&
        inside && bounds.width > 0 && bounds.height > 0 && bounds.top > button.closest('.app-header').getBoundingClientRect().bottom;
    })()`), selector + ' hint clears the header');
    await evaluate("document.querySelector('#task-workspace').dispatchEvent(new Event('scroll'))");
    assert.equal(await evaluate("!!document.querySelector('.toolbar-hint')"), true);
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
    assert.equal(await evaluate("!!document.querySelector('.toolbar-hint')"), false);
  }
  await evaluate("document.querySelector('.app-header').style.removeProperty('overflow')");
  if (await evaluate('state.executionAvailable')) {
    await evaluate("($('#header-airgap-pill').focus(), true)");
    await pool.act(id, { action: 'press', key: 'Tab' });
    assert.equal(await evaluate("document.activeElement.id"), 'header-shell-pill');
    const help = await evaluate("$('.toolbar-hint').innerText");
    assert.match(help, /New chat default/);
    assert.match(help, /run commands.*change files/);
    assert.match(help, /Network off.*Shift-click/);
    await pool.act(id, { action: 'press', key: 'Escape' });
    assert.equal(await evaluate("!$('.toolbar-hint') && document.activeElement.id === 'header-shell-pill'"), true);
  }
  assert.ok(await evaluate(`document.getElementById('header-network-label').offsetWidth === 0 &&
    document.getElementById('header-airgap-pill').dataset.hint === 'Privacy' &&
    [...document.querySelectorAll('.header-actions > button')].every(b=>b.dataset.hint && b.getAttribute('aria-label') && !b.title)`));
  // In both directions, deliver a real response from the previous policy last.
  const switchPrivateMode = async enabled => {
    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.releaseCatalog = null;
      window.catalogSettled = false;
      window.fetch = async (...args) => {
        if (args[0] !== '/api/providers/venice-models') return originalFetch(...args);
        window.fetch = originalFetch;
        const response = await originalFetch(...args);
        return new Promise(resolve => { window.releaseCatalog = () => resolve(response); });
      };
      void loadVeniceCatalog().then(() => { window.catalogSettled = true; });
      return true;
    })()`);
    await waitFor(() => evaluate("!!window.releaseCatalog && !$('#net-pop-private').disabled && !refreshing"), 'previous catalog held and switch ready');
    assert.equal(await evaluate("$('#net-pop-private').checked"), !enabled);
    await click('#net-pop-private');
    await waitFor(() => app.runtime.getPrivacy().settings.privateOnly === enabled, 'Private mode changed on server');
    const count = enabled ? 1 : 3;
    await waitFor(() => evaluate(`state.privacy.settings.privateOnly === ${enabled} && !refreshing && veniceCatalog.models.length === ${count}`), 'catalog reflects new mode');
    await evaluate('(window.releaseCatalog(), true)');
    await waitFor(() => evaluate('!!window.catalogSettled'), 'older catalog delivered');
    assert.equal(await evaluate('veniceCatalog.models.length'), count, 'late response must not replace the current catalog');
  };
  await click('#header-airgap-pill');
  await switchPrivateMode(true);
  assert.ok(original.aborted);
  const rt = app.runtime;
  assert.equal(rt.getPrivacy().providers.find(p => p.id === beta.id).allowedByPolicy, false);
  assert.equal(rt.getPrivacy().settings.ephemeralSession, before.ephemeralSession);
  assert.equal(rt.getPrivacy().settings.recallOtherChats, before.recallOtherChats);
  assert.equal(app.runtime._privacyFilteredProviders().has(beta.id), false);
  assert.deepEqual(await evaluate('selectableModels(null).map(p=>p.id)'), ['venice-catalog:alpha']);
  assert.deepEqual(await evaluate('newConversationProviders()'), ['venice-catalog:alpha']);
  assert.equal(await evaluate("document.getElementById('net-pop-shell').disabled"), true);
  assert.match(await evaluate("$('#header-shell-pill').getAttribute('aria-description')"), /Private mode blocks network access/);
  assert.equal(await evaluate("document.getElementById('header-network-label').textContent"), 'Private');
  assert.equal(await evaluate("document.getElementById('header-airgap-pill').dataset.hint"), 'Privacy · Private mode on');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.private-check')).display !== 'none'"), true);
  await switchPrivateMode(false);
  assert.deepEqual(app.runtime.getPrivacy().settings, before);
});

test('shell network switch grants just one chat, confirms enabling Shell and respects locks', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'shell-switch-'));
  const stub = { id: 'stub', label: 'Stub', kind: 'openai', model: 'stub', available: true,
    async turn() { return { type: 'message', text: 'Done.', finish: 'done' }; } };
  const app = await createApp({ dataDir, auth: false, startScheduler: false, providers: new Map([[stub.id, stub]]) });
  const pool = new BrowserPool(), id = 'shell-switch';
  t.after(async () => { await pool.closeAll(); await app.close(); await rm(dataDir, { recursive: true, force: true, maxRetries: 4 }); });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  const read = async expression => JSON.parse((await pool.evaluate(id, { expression: 'JSON.stringify(' + expression + ')' })).result);
  const click = selector => pool.act(id, { action: 'click', selector });
  const toggle = '#net-pop-shell';
  await pool.open(id, { url: await app.listen(0), viewport: { width: 1100, height: 800 } });
  await waitFor(() => read("Boolean(window.G0DApp && !refreshing && state.privacy?.settings)"), 'app ready');
  if (!await read('state.executionAvailable')) return t.skip('Sandbox unavailable');
  await read("(localStorage.setItem('g0dc0d3.defaults', JSON.stringify({executionEnabled:true})), true)");
  await click('#header-airgap-pill');
  assert.equal(await read("$('#net-pop-shell').disabled"), false, 'available before first send');
  await click(toggle);
  assert.equal(await read("$('#net-pop-shell').checked && $('#header-shell-pill').classList.contains('is-shell-net')"), true);
  await read("(startConversation('Synthetic check'), true)");
  await waitFor(() => read("!!selectedData?.task && !messageBusyTasks.has('welcome') && !ACTIVE.has(selectedData.task.status) && !selectedData.task.draining"), 'idle chat');
  const taskId = await read('selectedId');
  const execution = () => app.runtime.getTask(taskId).execution;
  assert.equal(execution().network, true);
  assert.match(await read("$('#header-shell-pill').dataset.hint"), /This chat/);
  assert.match(await read("$('#header-shell-pill').getAttribute('aria-description')"), /Network on/);
  await click('#header-airgap-pill');
  await click(toggle);
  await waitFor(() => !execution().network, 'revoked network');
  assert.equal(execution().enabled, true);
  await click('#header-shell-pill');
  await waitFor(() => read("selectedData.task.execution.enabled === false"), 'shell off');
  if (await read("$('#network-popover').classList.contains('hidden')")) await click('#header-airgap-pill');
  await click(toggle);
  await click('#confirm-cancel');
  assert.equal(execution().enabled, false);
  if (await read("$('#network-popover').classList.contains('hidden')")) await click('#header-airgap-pill');
  await click(toggle);
  await click('#confirm-accept');
  await waitFor(() => execution().network && execution().enabled, 'confirmed Shell and network');
  await read("(newConversation(), true)");
  await click('#header-airgap-pill');
  assert.equal(await read("$('#net-pop-shell').checked"), false, 'new chats start offline');
  await click(toggle);
  assert.equal(await read("(togglePlanMode(null, true), $('#net-pop-shell').disabled && !$('#net-pop-shell').checked)"), true);
  assert.equal(await read("(togglePlanMode(null, false), $('#net-pop-shell').checked)"), false);
  await click(toggle);
  assert.deepEqual(await read(`(() => {
    const saved = state.privacy;
    syncSecurityPostureChrome({settings:{localOnly:true}});
    const locked = $('#net-pop-shell').disabled && !$('#net-pop-shell').checked;
    syncSecurityPostureChrome(saved);
    return [locked, $('#net-pop-shell').checked];
  })()`), [true, false], 'Local Only clears a pending grant');
  await click('#header-shell-pill');
  await click(toggle);
  await click('#confirm-accept');
  assert.deepEqual(await read("[draftExecution().network, RecoveryUI.preferences().executionEnabled]"), [true, false]);
  assert.equal(await read("(newConversation(), draftExecution().enabled)"), false, 'discarding a draft drops both permissions');
  assert.equal(await read("(selectedId = 'loading', syncSecurityPostureChrome(), $('#net-pop-shell').disabled)"), true);
});
