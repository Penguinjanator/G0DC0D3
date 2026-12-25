import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import {
  generateHomeWidget,
  fetchWidgetData,
  fallbackWidgetFromPrompt,
  sanitizeWidgetSpec,
  LIVE_WIDGET_KINDS,
} from '../src/widget-engine.mjs';

test('Widget Engine v2: resolves all 19 interactive & live widget kinds cleanly', () => {
  const cases = [
    ['weather tracker', 'weather'],
    ['moon tracker', 'moon'],
    ['weather in Tokyo', 'weather'],
    ['BTC ETH SOL live price tracker', 'crypto'],
    ['NVDA and SPY stock ticker', 'stock'],
    ['USD to EUR exchange rate', 'fx'],
    ['track github stars for elder-plinius/OBLITERATUS', 'github_repo'],
    ['Hacker News AI headlines', 'feed'],
    ['box breathing pacer', 'breathing'],
    ['stopwatch for deep work', 'stopwatch'],
    ['10 minute tea timer', 'pomodoro'],
    ['morning launch checklist for shipping a release', 'checklist'],
    ['daily gym habit streak tracker', 'habit'],
    ['help me stay hydrated and hit 8 glasses a day', 'counter'],
    ['NYC London Tokyo world clock', 'world_clock'],
    ['convert 100 pounds to kg', 'converter'],
    ['how many days until 2027', 'countdown'],
    ['daily stoic quotes', 'quote'],
    ['quick button to run security audit', 'prompt_shortcut'],
    ['remember to call mom at 5pm', 'note'],
  ];
  for (const [prompt, expectedKind] of cases) {
    const w = fallbackWidgetFromPrompt(prompt);
    assert.equal(w.kind, expectedKind, `prompt "${prompt}" expected ${expectedKind}, got ${w.kind}`);
    assert.ok(w.id.startsWith('custom-'));
    assert.ok(w.title.length > 0 && w.title.length <= 40);
  }
  const conv = fallbackWidgetFromPrompt('convert 100 pounds to kg');
  assert.equal(conv.config.fromUnit, 'lb');
  assert.equal(conv.config.toUnit, 'kg');
  assert.equal(conv.config.input, 100);
  assert.equal(fallbackWidgetFromPrompt('10 minute tea timer').title, 'Tea Timer');
  assert.equal(fallbackWidgetFromPrompt('countdown to my birthday 2027-05-14').title, 'Birthday');
});

test('Widget Engine v2: rescues lazy LLM responses, blocks SSRF/traversal, and enforces Local-Only privacy', async () => {
  // 1. Lazy LLM guardrail upgrades prompt_shortcut -> real live weather widget
  const lazyProvider = {
    id: 'lazy-llm',
    label: 'LazyMock',
    async draft() {
      return {
        type: 'message',
        text: JSON.stringify({
          kind: 'prompt_shortcut',
          title: 'Weather',
          value: 'Check live',
          sub: 'Click to fetch live',
          config: { prompt: 'Check weather' },
        }),
      };
    },
  };
  const missingCity = await generateHomeWidget(new Map([['lazy-llm', lazyProvider]]), { prompt: 'weather tracker' });
  assert.equal(missingCity.status, 'needs_input');
  assert.equal(missingCity.widget, null);
  const rescued = await generateHomeWidget(new Map([['lazy-llm', lazyProvider]]), { prompt: 'weather tracker in Boston' });
  assert.equal(rescued.widget.kind, 'weather');
  assert.equal(rescued.widget.config.city, 'Boston');

  // 2. Local-Only privacy blocks all 6 live data adapters without outbound fetches
  for (const kind of LIVE_WIDGET_KINDS) {
    const blocked = await fetchWidgetData(
      { kind, config: { city: 'Tokyo', symbols: ['BTC'], base: 'USD', target: 'EUR', repo: 'a/b' } },
      { privacy: { mode: 'local_only' } }
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.code, 'PRIVACY_LOCAL_ONLY');
  }

  // 3. SSRF & path-traversal rejection
  for (const [kind, config] of [
    ['github_repo', { repo: '../../etc/passwd' }],
    ['github_repo', { repo: 'http://127.0.0.1:8080/admin' }],
    ['stock', { symbols: ['../secret'] }],
    ['fx', { base: '../../', target: 'EUR' }],
  ]) {
    const res = await fetchWidgetData({ kind, config });
    assert.equal(res.ok, false, `Expected ${kind} traversal/SSRF payload to be rejected`);
  }

  // 4. Sanitizer strips HTML/script chars from city and rejects invalid timeZones
  const wx = sanitizeWidgetSpec({ kind: 'weather', config: { city: '<script>alert(1)</script>' } });
  assert.equal(/[<>]/.test(wx.config.city), false);
  const clk = sanitizeWidgetSpec({ kind: 'world_clock', config: { timeZone: 'Not/A_Real_Zone' } });
  assert.equal(clk.config.timeZone, 'UTC');
});

test('Widget Engine v2 audit regressions: localOnly:true, forecastDays, retry backoff, out-of-order race, and hidden-tab timers', async (t) => {
  // Finding 1 (P1): Real runtime privacy shape { localOnly: true } and { settings: { localOnly: true } } must block with 0 outbound fetches
  let outboundCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    outboundCalls += 1;
    if (String(url).includes('geocoding-api.open-meteo.com')) {
      return Response.json({ results: [{ name: 'Boston', admin1: 'Massachusetts', latitude: 42.36, longitude: -71.06 }] });
    }
    return Response.json({
      current: { temperature_2m: 62, apparent_temperature: 60, relative_humidity_2m: 55, weather_code: 0, wind_speed_10m: 8, is_day: 1 },
      daily: {
        time: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'],
        temperature_2m_max: [65, 64, 63, 62, 61, 60, 59],
        temperature_2m_min: [48, 47, 46, 45, 44, 43, 42],
        weather_code: [0, 1, 2, 3, 0, 1, 2],
      },
    });
  });

  for (const privacyShape of [
    { privacy: { localOnly: true } },
    { privacy: { settings: { localOnly: true } } },
    { getPrivacy: () => ({ settings: { localOnly: true } }) },
  ]) {
    const blocked = await fetchWidgetData({ kind: 'weather', config: { city: 'Boston' } }, privacyShape);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.code, 'PRIVACY_LOCAL_ONLY');
  }
  assert.equal(outboundCalls, 0, 'localOnly: true must block before any outbound fetch');

  // Finding 4 (P2): forecastDays survives sanitizeWidgetSpec, fallbackWidgetFromPrompt, and fetchWidgetData
  const sanitizedWx = sanitizeWidgetSpec({ kind: 'weather', config: { city: 'Boston', unit: 'F', forecastDays: 7 } });
  assert.equal(sanitizedWx.config.forecastDays, 7);
  const promptWx = fallbackWidgetFromPrompt('7-day weather forecast for Tokyo');
  assert.equal(promptWx.config.forecastDays, 7);
  const wxData = await fetchWidgetData({ kind: 'weather', config: { city: 'Boston', unit: 'F', forecastDays: 7 } }, { privacy: { localOnly: false } });
  assert.equal(wxData.ok, true);
  assert.equal(wxData.data.forecastDays, 7);
  assert.equal(wxData.data.forecast?.length, 7);

  // Extract fetchHomeDashLive & hidden-tab tick behavior directly from public/app.js
  const appSrc = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const fetchFnMatch = appSrc.match(/function fetchHomeDashLive[\s\S]*?\n\}/);
  assert.ok(fetchFnMatch, 'fetchHomeDashLive must exist in public/app.js');

  // Finding 2 (P1): Feed failures must back off instead of looping immediately on renderHomeDashboard()
  let apiCalls = 0;
  const ctxBackoff = {
    Map, Date, Math, JSON, Promise,
    homeDashLive: new Map(),
    homeDashLiveSeq: 0,
    api: async () => {
      apiCalls += 1;
      throw new Error('HTTP 503');
    },
    renderHomeDashboard: () => {
      // Simulates renderRichLiveCard re-invoking fetchHomeDashLive on re-render
      if (apiCalls < 6) {
        ctxBackoff.fetchHomeDashLive('w1', 'feed', { query: 'AI' });
      }
    },
  };
  vm.runInNewContext(fetchFnMatch[0], ctxBackoff);
  ctxBackoff.fetchHomeDashLive('w1', 'feed', { query: 'AI' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls, 1, 'HTTP 503 must not trigger immediate retry loop');
  const errState = ctxBackoff.homeDashLive.get('w1');
  assert.equal(errState.status, 'error');
  assert.ok(errState.retryAfter > Date.now(), 'error state must set a future retryAfter backoff');

  // Finding 3 (P2): Out-of-order late Boston response must NOT overwrite newer Tokyo selection
  const deferred = [];
  const ctxRace = {
    Map, Date, Math, JSON, Promise,
    homeDashLive: new Map(),
    homeDashLiveSeq: 0,
    api: (_url, init) => new Promise((resolve) => {
      deferred.push({ body: JSON.parse(init.body), resolve });
    }),
    renderHomeDashboard: () => {},
  };
  vm.runInNewContext(fetchFnMatch[0], ctxRace);
  ctxRace.fetchHomeDashLive('wx1', 'weather', { city: 'Boston', unit: 'F' });
  ctxRace.fetchHomeDashLive('wx1', 'weather', { city: 'Tokyo', unit: 'C' });
  assert.equal(deferred.length, 2);
  // Resolve Tokyo (newer) first, then Boston (older) late
  deferred[1].resolve({ ok: true, data: { city: 'Tokyo', temp: 18, unit: 'C' } });
  await new Promise(r => setTimeout(r, 10));
  deferred[0].resolve({ ok: true, data: { city: 'Boston', temp: 52, unit: 'F' } });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ctxRace.homeDashLive.get('wx1')?.data?.city, 'Tokyo', 'late Boston response must not overwrite Tokyo');

  // Finding 5 (P2): Running 90-second timer must still tick down when #welcome dashboard is hidden
  const tickMatch = appSrc.match(/homeDashTick = setInterval\(\(\) => \{[\s\S]*?\}, 1000\);/);
  assert.ok(tickMatch, 'homeDashTick interval must exist in public/app.js');
  let capturedTick = null;
  let renderTicks = 0;
  let timerNow = 0;
  const timers = new Map([['focus', { running: true, remaining: 90, remainingMs: 90000, deadlineMs: 90000 }]]);
  const ctxTimer = {
    homeDashTick: null,
    Date: { now: () => timerNow },
    saveHomeDashState() {},
    homeDashTimers: timers,
    homeDashBreathing: new Map(),
    homeDashState: { custom: [] },
    $: (sel) => (sel === '#welcome' ? { classList: { contains: (cls) => cls === 'hidden' } } : null),
    toast: () => {},
    renderHomeDashboard: () => { renderTicks += 1; },
    setInterval: (fn) => { capturedTick = fn; return 1; },
  };
  const timerHelper = appSrc.slice(appSrc.indexOf('function advanceHomeDashTimer('), appSrc.indexOf('function getHomeDashTimer('));
  vm.runInNewContext(timerHelper + '\n' + tickMatch[0], ctxTimer);
  assert.equal(typeof capturedTick, 'function');
  for (let i = 0; i < 60; i++) { timerNow += 1000; capturedTick(); }
  assert.equal(timers.get('focus').remaining, 30, '90s timer must reach 30s after 60 ticks even while dashboard is hidden');
  assert.equal(renderTicks, 0, 'hidden dashboard should skip DOM re-renders while still advancing timers');
});
