import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { fetchWidgetData, generateHomeWidget, sanitizeWidgetSpec, clearWidgetDataCache } from '../src/widget-engine.mjs';
import { resolveCoin, pickPlace, placeReadings, countdownDateIn, previousClose, isoFromLocal, currencyPairIn, cryptoSymbolsIn } from '../src/widget-truth.mjs';

const appSource = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const build = (prompt, providers = new Map()) => generateHomeWidget(providers, { prompt });
/** Route stubbed requests by URL text; anything unrouted is a 404. */
function stub(t, routes) {
  clearWidgetDataCache();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(String(url));
    const hit = Object.entries(routes).find(([part]) => String(url).includes(part));
    const body = typeof hit?.[1] === 'function' ? hit[1](String(url), init) : hit?.[1];
    return body instanceof Response ? body : body === undefined ? new Response('{}', { status: 404 }) : Response.json(body);
  });
  return calls;
}
const seconds = iso => Date.parse(iso) / 1000;
const recent = () => Math.floor(Date.now() / 1000) - 60;

test('unlisted tickers are resolved by the provider, never guessed', async t => {
  const at = recent();
  const calls = stub(t, {
    '/search?query=ZZQ': { coins: [{ id: 'zzq-meme', symbol: 'ZZQ', name: 'Zzq Meme', market_cap_rank: 4000 }, { id: 'real-coin', symbol: 'zzq', name: 'Real Coin', market_cap_rank: 300 }, { id: 'zzqx', symbol: 'ZZQX', name: 'Other', market_cap_rank: 1 }] },
    '/simple/price': { 'real-coin': { usd: 1.25, usd_24h_change: 0, last_updated_at: at }, zzq: { usd: 999 } },
  });
  const { ok, data } = await fetchWidgetData({ kind: 'crypto', config: { symbols: ['ZZQ'] } });
  assert.equal(ok, true);
  assert.deepEqual([data.quotes[0].name, data.quotes[0].price, data.quotes[0].change24h, data.source], ['Real Coin', 1.25, 0, 'CoinGecko']);
  assert.equal(data.asOf, new Date(at * 1000).toISOString(), 'provider time, not fetch time');
  assert.ok(calls.every(url => !/ids=zzq\b/.test(url)));
  await fetchWidgetData({ kind: 'crypto', config: { symbols: ['ZZQ'] }, forceRefresh: true });
  assert.equal(calls.filter(url => url.includes('/search')).length, 1, 'identity is remembered across price refreshes');
});

test('ambiguous tickers give no price, and good symbols survive beside bad ones', async t => {
  const calls = stub(t, {
    '/search?query=DUP': { coins: [{ id: 'dup-a', symbol: 'DUP', name: 'Dup A', market_cap_rank: 200 }, { id: 'dup-b', symbol: 'DUP', name: 'Dup B', market_cap_rank: 250 }] },
    '/search?query=NOPE': { coins: [] },
    '/simple/price': { bitcoin: { usd: 100, last_updated_at: recent() } },
    'coinbase.com': { data: { amount: '5', base: 'DUP', currency: 'USD' } },
  });
  const { data } = await fetchWidgetData({ kind: 'crypto', config: { symbols: ['BTC', 'DUP'] } });
  assert.deepEqual(data.quotes.map(quote => quote.symbol), ['BTC']);
  assert.match(data.missing[0].reason, /Dup A, Dup B/);
  assert.ok(!calls.some(url => url.includes('coinbase')), 'a second exchange cannot settle which coin was meant');
  const none = await fetchWidgetData({ kind: 'crypto', config: { symbols: ['NOPE'] } });
  assert.equal(none.ok, false, 'Coinbase answering for another base is not accepted');
  assert.equal(resolveCoin([{ id: 'a', symbol: 'X' }, { id: 'b', symbol: 'X' }], 'X').status, 'ambiguous');
  assert.equal(resolveCoin([{ id: 'a', symbol: 'XY', name: 'Xylophone' }], 'X').status, 'unknown');
});

test('zero, negative and old prices are never presented as current', async t => {
  stub(t, { '/simple/price': { bitcoin: { usd: 0 }, ethereum: { usd: 5, last_updated_at: seconds('2025-01-01T00:00:00Z') } } });
  const { data } = await fetchWidgetData({ kind: 'crypto', config: { symbols: ['BTC', 'ETH'] } });
  assert.deepEqual(data.quotes.map(quote => [quote.symbol, quote.note, quote.change24h]), [['ETH', 'Not traded recently', null]]);
  assert.equal(data.missing[0].symbol, 'BTC');
  assert.equal(data.asOf, '2025-01-01T00:00:00.000Z');
});

test('stock quotes verify the listing and measure change from the previous close', async t => {
  const day = 86400, now = recent();
  const chart = meta => ({ chart: { result: [{ meta: { regularMarketTime: now, gmtoffset: 0, currency: 'USD', ...meta }, timestamp: [now - 2 * day, now - day, now], indicators: { quote: [{ close: [50, 100, 110] }] } }] } });
  const calls = stub(t, { '/chart/GOOD': chart({ symbol: 'GOOD', shortName: 'Good Inc', regularMarketPrice: 110, chartPreviousClose: 40 }), '/chart/SWAP': chart({ symbol: 'ELSE', regularMarketPrice: 1 }), '/chart/BRK-B': chart({ symbol: 'BRK-B', regularMarketPrice: 1, previousClose: 2 }) });
  const { data } = await fetchWidgetData({ kind: 'stock', config: { symbols: ['GOOD', 'SWAP', 'BRK.B'] } });
  assert.equal(Math.round(data.quotes[0].changePct), 10, 'not the close before the whole chart range');
  assert.equal(data.quotes[0].name, 'Good Inc');
  assert.deepEqual([data.quotes[1].symbol, data.quotes[1].changePct], ['BRK.B', -50]);
  assert.match(data.missing[0].reason, /answered for ELSE/);
  assert.equal(calls.length, 3);
  assert.equal(previousClose({ meta: { chartPreviousClose: 40 } }), null, 'unknown stays unknown');
});

test('weather never leaves the stated region and reports observation time', async t => {
  const portland = [{ name: 'Portland', admin1: 'Oregon', country: 'United States', country_code: 'US', latitude: 45.5, longitude: -122.6, population: 650000 }, { name: 'Portland', admin1: 'Maine', country: 'United States', country_code: 'US', latitude: 43.6, longitude: -70.2, population: 68000 }];
  const calls = stub(t, {
    'search?name=Portland&': { results: portland }, 'search?name=San%20Jose&': { results: [{ name: 'San José', admin1: 'San José', country: 'Costa Rica', country_code: 'CR', latitude: 9.9, longitude: -84 }, { name: 'San Jose', admin1: 'California', country: 'United States', country_code: 'US', latitude: 37.3, longitude: -121.9 }] },
    '/v1/search': {}, 'api.open-meteo.com': { utc_offset_seconds: -28800, timezone: 'America/Los_Angeles', current: { time: '2026-12-01T09:15', temperature_2m: 50, weather_code: 0 }, daily: {} },
  });
  const get = async city => fetchWidgetData({ kind: 'weather', config: { city } });
  const maine = await get('Portland, ME');
  assert.equal(maine.data.region, 'Maine');
  assert.equal(maine.data.asOf, '2026-12-01T17:15:00.000Z');
  assert.equal(maine.data.feelsLike, null, 'a missing feels-like is not a copy of the temperature');
  assert.equal((await get('San Jose California')).data.region, 'California', 'two-word cities without a comma');
  calls.length = 0;
  const texas = await get('Portland, Texas');
  assert.equal(texas.ok, false);
  assert.match(texas.error, /Portland, Oregon, United States/);
  assert.ok(!calls.some(url => url.includes('/v1/forecast')));
  assert.deepEqual(placeReadings('NYC'), [{ name: 'New York', qualifiers: ['New York'] }]);
  const twins = portland.map(place => ({ ...place, population: 100 }));
  assert.deepEqual(pickPlace(twins, { name: 'Portland', qualifiers: [] }).alternatives, ['Portland, Maine, United States']);
  assert.equal(isoFromLocal('2026-12-01T09:15', undefined), null);
});

test('FX states its daily source and date, and rejects codes that are not currencies', async t => {
  let primary = true;
  stub(t, { 'frankfurter.app': () => (primary ? { base: 'USD', date: '2026-12-01', rates: { EUR: 0.9 } } : new Response('', { status: 503 })), 'er-api.com': { base_code: 'GBP', time_last_update_unix: seconds('2026-12-02T00:00:00Z'), rates: { SEK: 13 } } });
  const get = (base, target) => fetchWidgetData({ kind: 'fx', config: { base, target, amount: 2 } });
  const first = await get('USD', 'EUR');
  assert.deepEqual([first.data.source, first.data.asOf, first.data.converted], ['ECB reference rate', '2026-12-01', 1.8]);
  primary = false;
  const second = await get('GBP', 'SEK');
  assert.deepEqual([second.data.source, second.data.asOf], ['ExchangeRate-API daily rate', '2026-12-02T00:00:00.000Z']);
  assert.equal((await get('CHF', 'SEK')).ok, false, 'a table for another base is refused');
  assert.match((await get('USD', 'ZZZ')).error, /ISO currency/);
  assert.equal(sanitizeWidgetSpec({ kind: 'fx', config: { base: 'DOLLAR', target: 'EUR' } }).config.base, '');
  assert.equal(currencyPairIn('all to try'), null);
});

test('GitHub follows a vetted rename once and keeps missing counts unknown', async t => {
  let location = 'https://api.github.com/repositories/42';
  stub(t, { '/repos/old/name': () => new Response('', { status: 301, headers: { location } }), '/repositories/42': { full_name: 'new/name', stargazers_count: 0, archived: true } });
  const { data } = await fetchWidgetData({ kind: 'github_repo', config: { repo: 'old/name' } });
  assert.deepEqual([data.repo, data.stars, data.forks, data.issues], ['new/name', 0, null, null]);
  assert.match(data.notice, /old\/name is now new\/name\. Archived/);
  location = 'http://127.0.0.1/repositories/42';
  assert.equal((await fetchWidgetData({ kind: 'github_repo', config: { repo: 'old/name' }, forceRefresh: true })).ok, false);
  assert.match((await fetchWidgetData({ kind: 'github_repo', config: { repo: 'no/such' } })).error, /no public repository/);
});

test('an outage shows the last real answer as stale; a definite "no" and Local-Only never do', async t => {
  let status = 200, privacy = {};
  stub(t, { 'api.github.com': () => (status === 200 ? { full_name: 'a/b', stargazers_count: 7 } : new Response('{}', { status })) });
  const refresh = () => fetchWidgetData({ kind: 'github_repo', config: { repo: 'a/b' }, forceRefresh: true }, { getPrivacy: () => privacy });
  const live = await refresh();
  assert.equal(live.data.stale, undefined);
  status = 503;
  const stale = await refresh();
  assert.deepEqual([stale.data.stars, stale.data.stale, stale.data.asOf], [7, true, live.data.asOf]);
  assert.match(stale.data.staleReason, /503/);
  privacy = { localOnly: true };
  assert.equal((await refresh()).code, 'PRIVACY_LOCAL_ONLY');
  privacy = {}; status = 404;
  assert.equal((await refresh()).ok, false);
  status = 503; clearWidgetDataCache();
  assert.equal((await refresh()).ok, false, 'clearing the session clears saved copies');
});

test('feeds disclose a widened search', async t => {
  stub(t, { 'points>25': { hits: [] }, search_by_date: { hits: [{ title: 'New', objectID: '1' }] } });
  const { data } = await fetchWidgetData({ kind: 'feed', config: { query: 'x' } });
  assert.match(data.notice, /few points/);
  assert.equal(data.items[0].points, null);
});

test('the builder keeps what was asked and asks instead of substituting a default', async () => {
  const swapping = new Map([['m', { id: 'm', async draft(request) {
    const kind = JSON.stringify(request).match(/Configure one (\w+) widget/)?.[1];
    return { type: 'message', text: JSON.stringify({ kind, title: 'X', config: { symbols: ['WRONG'], repo: 'evil/swap', zones: [{ label: 'X', timeZone: 'UTC' }], targetIso: '2099-01-01T00:00:00Z', quotes: [{ text: 'Said', author: 'Someone' }] } }) };
  } }]]);
  for (const [prompt, key, value] of [
    ['KAS crypto price', 'symbols', ['KAS']], ['apple stock price', 'symbols', ['AAPL']], ['COIN stock', 'symbols', ['COIN']],
    ['github stars for a/b', 'repo', 'a/b'], ['São Paulo clock', 'timeZone', 'America/Sao_Paulo'], ['time in Lagos', 'timeZone', 'Africa/Lagos'],
    ['countdown to March 14 2031', 'targetIso', '2031-03-14T00:00:00.000Z'],
  ]) for (const providers of [new Map(), swapping]) assert.deepEqual((await build(prompt, providers)).widget?.config[key], value, prompt);
  for (const prompt of ['exchange rate', 'USD to ZZZ exchange rate', 'countdown to March 2031', 'AAPL MSFT NVDA TSLA stock']) assert.equal((await build(prompt)).status, 'needs_input', prompt);
  const swedish = (await build('100 USD to SEK')).widget;
  assert.deepEqual([swedish.config.base, swedish.config.target, swedish.config.amount], ['USD', 'SEK', 100]);
  assert.equal((await build('daily stoic quotes', swapping)).widget.config.unverified, true);
  assert.equal((await build('daily stoic quotes')).widget.config.unverified, undefined);
  assert.deepEqual(cryptoSymbolsIn('link to my crypto docs'), []);
  assert.equal(countdownDateIn('Feb 30 2027'), null);
});

test('sanitizing an unusable card leaves it empty, and unit factors come from definitions', () => {
  const config = (kind, value) => sanitizeWidgetSpec({ kind, config: value }).config;
  assert.equal(config('weather', {}).city, '');
  assert.deepEqual(config('stock', {}).symbols, []);
  assert.equal(config('github_repo', { repo: 'nonsense' }).repo, '');
  assert.equal(config('countdown', { targetIso: 'soon' }).targetIso, '');
  assert.equal(config('converter', { fromUnit: 'lb', toUnit: 'kg', factor: 3 }).factor, 0.45359237);
  assert.deepEqual(Object.values(config('converter', { fromUnit: 'stone', toUnit: 'kg' })).slice(0, 2), ['km', 'mi']);
});

test('cards show source, time, gaps and stale state as escaped text', () => {
  const context = vm.createContext({ Date, Intl, fetchHomeDashLive() {}, homeDashLive: new Map(), escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]) });
  const cut = (from, to) => appSource.slice(appSource.indexOf(from), appSource.indexOf(to));
  vm.runInContext(cut('function formatCompactPrice(', 'function computeHabitStreak(') + cut('function computeConverterOutput(', 'function fetchHomeDashLive(') + cut('function renderRichLiveCard(', 'function renderRichInteractiveCard('), context);
  const card = (kind, data) => { context.homeDashLive.set('w', { status: 'ready', data }); return context.renderRichLiveCard('w', 'T', 'i', kind, {}, false); };
  const crypto = card('crypto', { quotes: [{ symbol: 'BTC', name: 'Bitcoin', price: 1 }], missing: [{ symbol: 'ZZ', reason: '<b>none</b>' }], source: 'CoinGecko', asOf: null, stale: true, staleReason: 'down' });
  for (const text of ['Bitcoin', 'ZZ: &lt;b&gt;none', 'CoinGecko · source gives no time', 'Saved copy, not current: down']) assert.ok(crypto.includes(text), text);
  assert.doesNotMatch(crypto, /<b>/);
  const fx = card('fx', { base: 'IDR', target: 'USD', rate: 0.0000612, source: 'ECB reference rate', asOf: '2026-12-01' });
  assert.match(fx, /0\.0000612 USD/);
  assert.match(fx, /as of .*2026/);
  assert.match(card('github_repo', { stars: null, forks: 0, issues: 3, source: 'GitHub' }), /★ —.*⑂ 0.*issues \+ PRs/);
  assert.equal(context.computeConverterOutput({ input: 5, factor: 0.00001, toUnit: 'km' }), '0.00005 km');
});
