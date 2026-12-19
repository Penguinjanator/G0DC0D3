import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { generateHomeWidget, fetchWidgetData, sanitizeWidgetSpec, clearWidgetDataCache } from '../src/widget-engine.mjs';

const appSource = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const weather = { current: { temperature_2m: 12, apparent_temperature: 10, weather_code: 0 }, daily: { time: ['2026-12-01'], temperature_2m_max: [15], temperature_2m_min: [null] } };

test('live widget privacy is rechecked after geocoding, before retries, and before cache publication', async t => {
  let privacy = { localOnly: false }, calls = [];
  let revokeAt = 'geo';
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    if (String(url).includes('geocoding-api')) {
      if (revokeAt === 'geo') privacy = { settings: { localOnly: true } };
      return Response.json({ results: [{ name: 'Boundaryville', latitude: 42, longitude: -71 }] });
    }
    return { ok: true, async json() { if (revokeAt === 'body') privacy = { localOnly: true }; return weather; } };
  });
  const body = { kind: 'weather', config: { city: 'Boundaryville' }, forceRefresh: true };
  let result = await fetchWidgetData(body, { getPrivacy: () => privacy });
  assert.equal(result.code, 'PRIVACY_LOCAL_ONLY');
  assert.equal(calls.length, 1, 'No forecast request after geocoder revokes privacy');
  privacy = {}; calls = []; revokeAt = 'body';
  result = await fetchWidgetData(body, { getPrivacy: () => privacy });
  assert.equal(result.code, 'PRIVACY_LOCAL_ONLY');
  assert.equal(calls.length, 2);
  privacy = {}; calls = []; revokeAt = '';
  result = await fetchWidgetData({ ...body, forceRefresh: false }, { getPrivacy: () => privacy });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2, 'Revoked response was not published to shared cache');
  assert.equal(result.data.low, null, 'Missing lows are not invented zero temperatures');
});

test('privacy revocation prevents every secondary quote/feed request and provider fallback', async t => {
  let privacy = {}, calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; privacy = { mode: 'local_only' }; throw new Error('upstream unavailable'); });
  for (const [kind, config] of [
    ['crypto', { symbols: ['BTC', 'ETH'] }], ['stock', { symbols: ['AAPL', 'MSFT'] }],
    ['fx', { base: 'GBP', target: 'JPY' }], ['feed', { query: 'guard-test' }], ['github_repo', { repo: 'test/guard' }],
  ]) {
    privacy = {}; calls = 0;
    const result = await fetchWidgetData({ kind, config, forceRefresh: true }, { getPrivacy: () => privacy });
    assert.equal(result.code, 'PRIVACY_LOCAL_ONLY', kind);
    assert.equal(calls, 1, kind + ' must not dispatch another request');
  }
});

test('aborted widget refreshes cannot publish data', async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, async json() { controller.abort(new Error('Refresh cancelled')); return {}; } }));
  const result = await fetchWidgetData({ kind: 'github_repo', config: { repo: 'test/cancel' }, forceRefresh: true }, { signal: controller.signal });
  assert.equal(result.ok, false);
  assert.match(result.error, /cancelled/);
});

test('builder reports missing and unsupported behavior instead of creating a substitute card', async () => {
  for (const [prompt, status] of [
    ['weather tracker', 'needs_input'], ['Weather in my location', 'needs_input'],
    ['CPU temperature tracker', 'unsupported'], ['hourly weather in Boston', 'unsupported'],
    ['GitHub PR review queue for a/b', 'unsupported'], ['Track releases of github.com/a/b', 'unsupported'],
    ['RSS https://example.com/feed.xml', 'unsupported'], ['counter that resets automatically daily', 'unsupported'],
    ['25 minute timer repeating with 5 minute breaks', 'unsupported'], ['moon rise and set times in Tokyo', 'unsupported'],
    ['my unusual connected sensor tracker', 'unsupported'],
  ]) {
    const result = await generateHomeWidget(new Map(), { prompt });
    assert.equal(result.status, status, prompt);
    assert.equal(result.widget, null, prompt);
    assert.ok(result.message.length > 10);
  }
  const selected = await generateHomeWidget(new Map(), { prompt: 'weather tracker', answers: { city: 'Boston' } });
  assert.equal(selected.widget.config.city, 'Boston');
  const note = await generateHomeWidget(new Map(), { prompt: 'Note saying weather in Tokyo is nice' });
  assert.equal(note.widget.kind, 'note');
});

test('explicit quantities, forecast days and signed converter values survive builder and sanitizer', async () => {
  const build = async prompt => (await generateHomeWidget(new Map(), { prompt })).widget;
  assert.equal((await build('7-day weather forecast for Tokyo')).config.forecastDays, 7);
  assert.equal((await build('1.5 minute tea timer')).config.seconds, 90);
  assert.equal((await build('30 second timer')).config.seconds, 30);
  assert.equal((await build('0 USD to EUR exchange rate')).config.amount, 0);
  assert.equal((await build('convert -5 kg to lb')).config.input, -5);
  assert.equal(sanitizeWidgetSpec({ kind: 'fx', config: { base: 'USD', target: 'USD', amount: 0 } }).config.target, 'USD');
});

function timerContext(saved = { presets: ['focus'], custom: [] }) {
  let now = 1_800_000_000_000, notifications = 0, renders = 0, tick;
  const values = new Map([['g0dc0d3.homeWidgets.v1', JSON.stringify(saved)]]);
  const context = vm.createContext({
    Date: class extends Date { static now() { return now; } },
    localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    $: () => ({ classList: { contains: () => true } }), toast: () => notifications++,
    renderHomeDashboard: () => renders++, clearInterval() {}, setInterval: callback => { tick = callback; return 1; },
  });
  const start = appSource.indexOf('const HOME_DASH_KEY');
  const end = appSource.indexOf('function formatClock', start);
  vm.runInContext(appSource.slice(start, end) + '\nthis.timerApi = { getHomeDashTimer, toggleHomeDashTimer, resetHomeDashTimer, homeDashTimerSeconds, clearHomeDashSession };', context);
  vm.runInContext(appSource.match(/homeDashTick = setInterval\(\(\) => \{[\s\S]*?\}, 1000\);/)[0], context);
  return { api: context.timerApi, advance: ms => { now += ms; }, tick: () => tick(), rawSaved: () => values.get('g0dc0d3.homeWidgets.v1'), saved: () => JSON.parse(values.get('g0dc0d3.homeWidgets.v1')), counts: () => ({ notifications, renders }) };
}

test('focus timers use elapsed time, persist deadlines, and preserve fractional pause/resume time', () => {
  const timer = timerContext();
  timer.api.toggleHomeDashTimer('preset-focus', 90);
  timer.advance(60000); timer.tick();
  assert.equal(timer.api.getHomeDashTimer('preset-focus').remaining, 30);
  for (let i = 0; i < 100; i++) timer.tick();
  assert.equal(timer.api.getHomeDashTimer('preset-focus').remaining, 30, 'callbacks cannot manufacture elapsed time');
  timer.advance(500);
  timer.api.toggleHomeDashTimer('preset-focus', 90);
  assert.equal(timer.api.getHomeDashTimer('preset-focus').remainingMs, 29500);
  timer.advance(60000); timer.tick();
  assert.equal(timer.api.getHomeDashTimer('preset-focus').remainingMs, 29500, 'paused time is preserved');
  timer.api.toggleHomeDashTimer('preset-focus', 90);
  const stored = timer.saved().timerState['preset-focus'];
  assert.equal(stored.deadlineMs, 1_800_000_150_000);
  const reload = timerContext(timer.saved());
  reload.advance(140000); reload.tick();
  assert.equal(reload.api.getHomeDashTimer('preset-focus').remaining, 10);
  reload.advance(20000); reload.tick(); reload.tick();
  assert.equal(reload.api.getHomeDashTimer('preset-focus').remaining, 0);
  assert.equal(reload.counts().notifications, 1);
  assert.equal(reload.counts().renders, 0, 'hidden dashboard skips DOM updates');
  reload.api.resetHomeDashTimer('preset-focus', 90);
  assert.equal(reload.saved().timerState['preset-focus'].running, false);
  assert.equal(reload.api.getHomeDashTimer('preset-focus').remaining, 90);
});

test('weather cards render every requested forecast row with accessible headers and escaped text', () => {
  const days = Array.from({ length: 7 }, (_, index) => ({ date: `2026-12-${String(index + 1).padStart(2, '0')}`, condition: '<img src=x>', high: index, low: null }));
  const context = vm.createContext({
    fetchHomeDashLive() {}, homeDashLive: new Map([['weather', { status: 'ready', data: { city: 'Boston', temp: 12, unit: 'C', forecast: days } }]]),
    escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
  });
  vm.runInContext(appSource.slice(appSource.indexOf('function renderRichLiveCard('), appSource.indexOf('function renderRichInteractiveCard(')), context);
  const html = context.renderRichLiveCard('weather', 'Boston Weather', '☀', 'weather', { city: 'Boston' }, false);
  assert.equal((html.match(/scope="row"/g) || []).length, 7);
  for (const day of days) assert.ok(html.includes(day.date));
  assert.match(html, /aria-label="Daily weather forecast"/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<td>—<\/td>/);
  assert.doesNotMatch(html, /style=/);
});

// These are known regression cases, not a blind benchmark or model comparison.
test('all 80 retained widget request contracts preserve intent or explain the missing capability', async () => {
  const cases = JSON.parse(await fs.readFile(new URL('./fixtures/widget-contract-cases.json', import.meta.url), 'utf8'));
  for (const { id, prompt, expected } of cases) {
    const result = await generateHomeWidget(new Map(), { prompt });
    const label = `${id}: ${prompt}`;
    if (expected.status) { assert.equal(result.status, expected.status, label); assert.equal(result.widget, null, label); }
    if (expected.kind) assert.equal(result.widget?.kind, expected.kind, label);
    for (const [key, value] of Object.entries(expected.config || {})) assert.deepEqual(result.widget?.config?.[key], value, label + ' / ' + key);
    if (expected.items) assert.deepEqual(result.widget?.config?.items?.map(item => item.text), expected.items, label);
    if (expected.date) assert.ok(result.widget?.config?.targetIso?.startsWith(expected.date), label);
    if (expected.forecast) assert.ok(result.widget?.config?.forecastDays >= 2, label);
  }
});

test('the widget architect rechecks live provider privacy before fallback and before accepting a result', async () => {
  let privacy = {}, secondCalls = 0;
  const providers = new Map([
    ['first', { id: 'first', kind: 'http', baseUrl: 'https://model.example', async draft() { privacy = { localOnly: true }; return { type: 'message', text: JSON.stringify({ kind: 'checklist', config: { items: [{ text: 'REMOTE RESULT', done: false }] } }) }; } }],
    ['second', { id: 'second', kind: 'http', baseUrl: 'https://other.example', async draft() { secondCalls++; throw new Error('Must not be invoked'); } }],
  ]);
  const result = await generateHomeWidget(providers, { prompt: 'morning checklist' }, { getPrivacy: () => privacy });
  assert.equal(secondCalls, 0);
  assert.equal(result.fallback, true);
  assert.ok(!JSON.stringify(result).includes('REMOTE RESULT'));
});

test('price and percentage displays distinguish missing numbers, zero, and non-USD currencies', () => {
  const start = appSource.indexOf('function formatCompactPrice('), end = appSource.indexOf('function computeHabitStreak(', start);
  const context = vm.createContext({});
  vm.runInContext(appSource.slice(start, end), context);
  assert.equal(context.formatCompactPrice(null), '—');
  assert.equal(context.formatDeltaBadge(null), '');
  assert.equal(context.formatDeltaBadge(''), '');
  assert.match(context.formatDeltaBadge(0), /0\.0%/);
  assert.match(context.formatCompactPrice(100, 'EUR'), /EUR$/);
  assert.match(context.formatCompactPrice(100, 'GBp'), /GBp$/);
  assert.doesNotMatch(context.formatCompactPrice(100, 'EUR'), /\$/);
  assert.match(context.formatCompactPrice(100, ''), /currency unavailable/);
  assert.equal(context.formatCompactPrice(0), '$0.00');
});


test('clearing widget data invalidates in-flight refreshes before they can refill the cache', async t => {
  let calls = 0, clearDuringBody = true;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return { ok: true, async json() { if (clearDuringBody) clearWidgetDataCache(); return { full_name: 'test/cache-clear', stargazers_count: 42 }; } };
  });
  const body = { kind: 'github_repo', config: { repo: 'test/cache-clear' } };
  const rejected = await fetchWidgetData(body);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /session was cleared/);
  clearDuringBody = false;
  const fresh = await fetchWidgetData(body);
  assert.equal(fresh.ok, true);
  assert.equal(calls, 2);
});

test('session clearing wipes persisted timer deadlines and shred removes the widget storage key', () => {
  const timer = timerContext();
  timer.api.toggleHomeDashTimer('preset-focus', 90);
  timer.api.clearHomeDashSession(false);
  assert.deepEqual(timer.saved().timerState, {});
  assert.equal(timer.api.getHomeDashTimer('preset-focus').running, false);
  timer.api.clearHomeDashSession(true);
  assert.equal(timer.rawSaved(), undefined);
});


test('clearing the session prevents an in-flight architect response from creating a new widget', async () => {
  const provider = { id: 'burn-builder', async draft() { clearWidgetDataCache(); return { type: 'message', text: JSON.stringify({ kind: 'checklist', config: { items: [{ text: 'late item' }] } }) }; } };
  await assert.rejects(generateHomeWidget(new Map([[provider.id, provider]]), { prompt: 'morning checklist' }), /session was cleared/);
});

test('Runtime burnSession clears previously cached widget responses', async t => {
  const { Runtime } = await import('../src/runtime.mjs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await fs.mkdtemp(join(tmpdir(), 'g0d-widget-burn-'));
  const runtime = new Runtime({ dataDir: dir, providers: new Map() });
  t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true }); });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ full_name: 'test/runtime-burn', stargazers_count: calls }); });
  const body = { kind: 'github_repo', config: { repo: 'test/runtime-burn' } };
  assert.equal((await fetchWidgetData(body)).data.stars, 1);
  assert.equal((await fetchWidgetData(body)).data.stars, 1);
  await runtime.burnSession();
  assert.equal((await fetchWidgetData(body)).data.stars, 2);
});

test('Moon tracker uses the device clock and never needs inference or a data feed', async () => {
  const providers = new Map([['test', { id: 'test', kind: 'http', async draft() { assert.fail('unexpected model request'); } }]]);
  for (const prompt of ['Moon tracker', 'lunar phase', 'show me the current moon phase']) {
    const result = await generateHomeWidget(providers, { prompt }, { localOnly: true });
    assert.equal(result.model, 'built-in');
    assert.equal(result.widget.kind, 'moon');
    assert.deepEqual(result.widget.config, {});
  }
  for (const prompt of ['moon phase alerts', 'lunar eclipse times', 'moon calendar']) {
    assert.equal((await generateHomeWidget(providers, { prompt })).status, 'unsupported');
  }
});

test('Moon illumination and next full moon track the US Naval Observatory phase table', async () => {
  const { moonPhaseAt } = await import('../public/moon.js');
  // https://aa.usno.navy.mil/calculated/moon/phases?year=2026 (UTC)
  for (const [date, name, fraction] of [
    ['2026-12-09T00:52Z', 'New moon', 0], ['2026-12-17T05:42Z', 'First quarter', 0.5],
    ['2026-12-24T01:28Z', 'Full moon', 1], ['2026-12-30T18:59Z', 'Last quarter', 0.5],
  ]) {
    const phase = moonPhaseAt(Date.parse(date));
    assert.equal(phase.name, name);
    assert.ok(Math.abs(phase.fraction - fraction) < 0.01);
  }
  assert.ok(Math.abs(moonPhaseAt(Date.parse('2026-12-19T00:00Z')).full.getTime() - Date.parse('2026-12-24T01:28Z')) < 3600000);
  assert.equal(moonPhaseAt(Date.parse('2026-12-26T00:00Z')).full.getUTCFullYear(), 2027);
  for (const [day, waxing] of [[12, true], [28, false]]) {
    assert.equal(moonPhaseAt(Date.UTC(2026, 11, day)).waxing, waxing);
  }
});
