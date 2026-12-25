// Ground-truth rules shared by the widget planner and the live data adapters.
// Principle: identify the thing first, and return no value rather than a value
// for something the user did not ask for. This module performs no network I/O.

const normalize = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[.'’]/g, '').replace(/\s+/g, ' ').trim();
const compact = value => normalize(value).replace(/[^\p{L}\p{N}]/gu, '');

// ── Numbers and times ──────────────────────────────────────────────────────
export const finiteOrNull = value => {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
export const positiveOrNull = value => { const number = finiteOrNull(value); return number !== null && number > 0 ? number : null; };
export const countOrNull = value => { const number = finiteOrNull(value); return number !== null && number >= 0 ? number : null; };

/** Provider UNIX seconds → ISO. Rejects absent, non-positive and clearly future times. */
export function isoFromUnix(seconds, now = Date.now()) {
  const value = positiveOrNull(seconds);
  if (value === null || value * 1000 > now + 10 * 60 * 1000) return null;
  return new Date(value * 1000).toISOString();
}
/** Open-Meteo returns local wall time plus a separate UTC offset. */
export function isoFromLocal(time, offsetSeconds) {
  const offset = finiteOrNull(offsetSeconds);
  if (offset === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(String(time || ''))) return null;
  const wall = Date.parse(`${time}Z`);
  return Number.isFinite(wall) ? new Date(wall - offset * 1000).toISOString() : null;
}
/** A combined card is only as fresh as its oldest value; unknown stays unknown. */
export function oldestTime(times) {
  if (!times.length || times.some(time => !time)) return null;
  return times.reduce((oldest, time) => (Date.parse(time) < Date.parse(oldest) ? time : oldest));
}

// ── Coins ──────────────────────────────────────────────────────────────────
// Tickers are not unique. Only pairs that have been checked belong here; every
// other ticker is looked up in the provider's own index.
export const VERIFIED_COINS = Object.freeze({
  BTC: ['bitcoin', 'Bitcoin'], ETH: ['ethereum', 'Ethereum'], SOL: ['solana', 'Solana'],
  DOGE: ['dogecoin', 'Dogecoin'], XRP: ['ripple', 'XRP'], ADA: ['cardano', 'Cardano'],
  AVAX: ['avalanche-2', 'Avalanche'], LINK: ['chainlink', 'Chainlink'], SUI: ['sui', 'Sui'],
  TON: ['the-open-network', 'Toncoin'], BNB: ['binancecoin', 'BNB'], LTC: ['litecoin', 'Litecoin'],
  UNI: ['uniswap', 'Uniswap'], ARB: ['arbitrum', 'Arbitrum'], OP: ['optimism', 'Optimism'],
  PEPE: ['pepe', 'Pepe'], XMR: ['monero', 'Monero'], ZEC: ['zcash', 'Zcash'], TAO: ['bittensor', 'Bittensor'],
  HYPE: ['hyperliquid', 'Hyperliquid'], DOT: ['polkadot', 'Polkadot'], ATOM: ['cosmos', 'Cosmos Hub'],
});
const COIN_NAMES = Object.freeze({
  BITCOIN: 'BTC', ETHEREUM: 'ETH', SOLANA: 'SOL', DOGECOIN: 'DOGE', RIPPLE: 'XRP', CARDANO: 'ADA', AVALANCHE: 'AVAX',
  CHAINLINK: 'LINK', LITECOIN: 'LTC', MONERO: 'XMR', ZCASH: 'ZEC', BITTENSOR: 'TAO', UNISWAP: 'UNI', ARBITRUM: 'ARB',
  POLKADOT: 'DOT', HYPERLIQUID: 'HYPE',
});
export function normalizeCryptoSymbol(raw) {
  const symbol = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return symbol.length > 24 ? '' : COIN_NAMES[symbol] || symbol;
}

/**
 * Pick a coin from provider search results. The ticker or full name must match
 * exactly. The best-ranked match wins only when it is clearly the bigger coin;
 * otherwise the ticker is ambiguous and nothing is chosen.
 */
export function resolveCoin(coins, symbol) {
  const wanted = compact(symbol);
  const matches = (Array.isArray(coins) ? coins : []).filter(coin => coin && typeof coin.id === 'string' && /^[\w.-]{1,120}$/.test(coin.id)
    && (compact(coin.symbol) === wanted || compact(coin.name) === wanted));
  if (!wanted || !matches.length) return { status: 'unknown' };
  const ranked = matches.filter(coin => positiveOrNull(coin.market_cap_rank) !== null).sort((a, b) => a.market_cap_rank - b.market_cap_rank);
  const [first, second] = ranked.length ? ranked : matches;
  if (second && (!ranked.length || second.market_cap_rank < first.market_cap_rank * 3)) {
    return { status: 'ambiguous', names: (ranked.length ? ranked : matches).slice(0, 3).map(coin => String(coin.name || coin.id).slice(0, 40)) };
  }
  return { status: 'resolved', id: first.id, name: String(first.name || first.id).slice(0, 40), ticker: String(first.symbol || symbol).toUpperCase().slice(0, 24) };
}

const CRYPTO_WORDS = new Set('A AN AND API ALL BUY CAP CHANGE CHART CHECK COIN COINS CRYPTO CURRENT DAILY DAY FOR FROM GET HISTORY IN LIVE MARKET ME MY OF ON OR PLEASE PRICE PRICES SELL SHOW THE TICKER TICKERS TO TODAY TOKEN TOKENS TRACK TRACKER TRACKING USD USDT VS WATCH WIDGET WITH ADD BUILD MAKE CREATE'.split(' '));
/** Tickers the user actually wrote, in order. Never adds a default. */
export function cryptoSymbolsIn(prompt) {
  const found = [];
  for (const [token] of String(prompt || '').matchAll(/\$?[A-Za-z0-9]+/g)) {
    const bare = token.replace(/^\$/, ''), upper = bare.toUpperCase();
    const known = Object.hasOwn(VERIFIED_COINS, upper) || Object.hasOwn(COIN_NAMES, upper);
    // Several verified tickers are also English words ("link", "op", "dot").
    const plainWord = /^(?:link|dot|op|uni|sui|hype|ton|atom|arb)$/.test(bare);
    const written = token.startsWith('$') || (/^[A-Z][A-Z0-9]{1,9}$/.test(bare) && !CRYPTO_WORDS.has(upper));
    if ((known && !plainWord) || written) {
      const symbol = normalizeCryptoSymbol(bare);
      if (symbol && !/^\d+$/.test(symbol) && !found.includes(symbol)) found.push(symbol);
    }
  }
  return found;
}

// ── Stocks ─────────────────────────────────────────────────────────────────
const COMPANY_TICKERS = [
  [/\bs&p(?:\s*500)?\b/gi, '^GSPC'], [/\bdow jones\b/gi, '^DJI'], [/\bapple\b/gi, 'AAPL'], [/\bnvidia\b/gi, 'NVDA'], [/\btesla\b/gi, 'TSLA'],
  [/\bmicrosoft\b/gi, 'MSFT'], [/\bamazon\b/gi, 'AMZN'], [/\b(?:google|alphabet)\b/gi, 'GOOGL'], [/\bmeta\b/gi, 'META'],
  [/\bnetflix\b/gi, 'NFLX'], [/\bpalantir\b/gi, 'PLTR'], [/\bcoinbase\b/gi, 'COIN'],
  ...['NVDA', 'AAPL', 'MSFT', 'TSLA', 'GOOGL', 'AMZN', 'AMD', 'SPY', 'QQQ', 'PLTR', 'NFLX'].map(ticker => [new RegExp(`\\b${ticker}\\b`, 'gi'), ticker]),
];
const STOCK_WORDS = new Set('A I AN AND OR THE FOR OF IN ON AT TO VS WITH FROM STOCK STOCKS SHARE SHARES TICKER TICKERS PRICE PRICES LIVE TRACK TRACKER SHOW BUILD MAKE CREATE WIDGET ADD ME MY ETF ETFS MARKET CHECK WATCH NYSE US USA USD CEO TODAY DAILY DAY'.split(' '));
export function stockSymbolsIn(prompt) {
  const text = String(prompt || ''), hits = [];
  let rest = text;
  for (const [pattern, ticker] of COMPANY_TICKERS) {
    rest = rest.replace(pattern, (match, offset) => { hits.push([offset, ticker]); return ' '.repeat(match.length); });
  }
  for (const match of rest.matchAll(/(?<![A-Za-z0-9.&])(\$?)([A-Z]{1,5}(?:[.-][A-Z]{1,3})?)(?![A-Za-z0-9&])/g)) {
    if (match[1] || !STOCK_WORDS.has(match[2])) hits.push([match.index, match[2]]);
  }
  return [...new Set(hits.sort((a, b) => a[0] - b[0]).map(([, ticker]) => ticker))];
}

/** Previous regular close: the provider's own field, else the last bar from an earlier exchange day. */
export function previousClose(chart) {
  const meta = chart?.meta || {};
  const stated = positiveOrNull(meta.previousClose);
  if (stated !== null) return stated;
  const marketTime = positiveOrNull(meta.regularMarketTime), offset = finiteOrNull(meta.gmtoffset) ?? 0;
  const times = chart?.timestamp, closes = chart?.indicators?.quote?.[0]?.close;
  if (marketTime === null || !Array.isArray(times) || !Array.isArray(closes)) return null;
  const day = seconds => Math.floor((seconds + offset) / 86400);
  for (let index = times.length - 1; index >= 0; index--) {
    const close = positiveOrNull(closes[index]);
    if (close !== null && positiveOrNull(times[index]) !== null && day(times[index]) < day(marketTime)) return close;
  }
  return null;
}

// ── Currencies ─────────────────────────────────────────────────────────────
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const COMMON_CURRENCIES = new Set('USD EUR GBP JPY CAD AUD CHF CNY INR MXN BRL KRW SGD HKD'.split(' '));
export const isCurrency = code => typeof code === 'string' && CURRENCIES.has(code);
/** Less common codes must be capitalized: "all to try" is English, not two currencies. */
export function currencyPairIn(prompt) {
  for (const match of String(prompt || '').matchAll(/\b([A-Za-z]{3})\s*(?:to|\/|->|→|vs\.?)\s*([A-Za-z]{3})\b/gi)) {
    const pair = [match[1], match[2]].map(code => (CURRENCIES.has(code) || COMMON_CURRENCIES.has(code.toUpperCase()) ? code.toUpperCase() : ''));
    if (pair[0] && pair[1]) return { base: pair[0], target: pair[1] };
  }
  return null;
}

// ── Places ─────────────────────────────────────────────────────────────────
const US_STATES = Object.fromEntries(('al alabama|ak alaska|az arizona|ar arkansas|ca california|co colorado|ct connecticut|de delaware|dc district of columbia|fl florida|ga georgia|hi hawaii|id idaho|il illinois|in indiana|ia iowa|ks kansas|ky kentucky|la louisiana|me maine|md maryland|ma massachusetts|mi michigan|mn minnesota|ms mississippi|mo missouri|mt montana|ne nebraska|nv nevada|nh new hampshire|nj new jersey|nm new mexico|ny new york|nc north carolina|nd north dakota|oh ohio|ok oklahoma|or oregon|pa pennsylvania|ri rhode island|sc south carolina|sd south dakota|tn tennessee|tx texas|ut utah|vt vermont|va virginia|wa washington|wv west virginia|wi wisconsin|wy wyoming').split('|').map(row => [row.slice(0, 2), row.slice(3)]));
const CA_PROVINCES = { ab: 'alberta', bc: 'british columbia', mb: 'manitoba', nb: 'new brunswick', nl: 'newfoundland and labrador', ns: 'nova scotia', on: 'ontario', pe: 'prince edward island', qc: 'quebec', sk: 'saskatchewan' };
const COUNTRY_ALIASES = { usa: 'us', 'united states of america': 'us', america: 'us', uk: 'gb', britain: 'gb', 'great britain': 'gb', uae: 'ae', holland: 'nl', korea: 'kr', 'czech republic': 'cz' };
const CITY_ALIASES = { nyc: ['New York', ['New York']], la: ['Los Angeles', ['California']], sf: ['San Francisco', ['California']], dc: ['Washington', ['District of Columbia']], 'washington dc': ['Washington', ['District of Columbia']] };

function inRegion(place, qualifier) {
  const wanted = normalize(qualifier), country = normalize(place.country_code), region = normalize(place.admin1);
  return [region, normalize(place.admin2), normalize(place.country), country].includes(wanted)
    || COUNTRY_ALIASES[wanted] === country
    || (country === 'us' && US_STATES[wanted] === region)
    || (country === 'ca' && CA_PROVINCES[wanted] === region);
}
/** Ways to read a typed place, most literal first. Each names a city and what must match it. */
export function placeReadings(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const alias = CITY_ALIASES[normalize(text).replace(/,/g, '')];
  if (alias) return [{ name: alias[0], qualifiers: alias[1] }];
  const [name, ...qualifiers] = text.split(',').map(part => part.trim()).filter(Boolean);
  if (!name) return [];
  if (qualifiers.length) return [{ name, qualifiers }];
  const words = name.split(' '), readings = [{ name, qualifiers: [] }];
  // "Salt Lake City Utah": peel one, then two and three words off the end.
  for (let tail = 1; tail <= 3 && tail < words.length; tail++) readings.push({ name: words.slice(0, -tail).join(' '), qualifiers: [words.slice(-tail).join(' ')] });
  return readings;
}
export const placeLabel = place => [place.name, place.admin1 !== place.name && place.admin1, place.country || place.country_code].filter(Boolean).join(', ');
/** Never falls back to a place outside the stated region. */
export function pickPlace(results, reading) {
  const places = (Array.isArray(results) ? results : []).filter(place => place && finiteOrNull(place.latitude) !== null && finiteOrNull(place.longitude) !== null);
  const matching = places.filter(place => reading.qualifiers.every(qualifier => inRegion(place, qualifier)));
  const place = matching[0] || null;
  if (!place) return { place: null, alternatives: places.slice(0, 3).map(placeLabel) };
  const size = positiveOrNull(place.population);
  // Only flag look-alikes of similar size; every big city has tiny namesakes.
  const alternatives = matching.slice(1).filter(other => normalize(other.name) === normalize(place.name)
    && `${other.admin1}|${other.country_code}` !== `${place.admin1}|${place.country_code}`
    && size !== null && (positiveOrNull(other.population) ?? 0) >= size / 4).slice(0, 2).map(placeLabel);
  return { place, alternatives };
}

// ── Time zones ─────────────────────────────────────────────────────────────
const CITY_ZONES = [
  ['tokyo', 'Asia/Tokyo', 'Tokyo'], ['london', 'Europe/London', 'London'], ['paris', 'Europe/Paris', 'Paris'], ['berlin', 'Europe/Berlin', 'Berlin'],
  ['amsterdam', 'Europe/Amsterdam', 'Amsterdam'], ['zurich', 'Europe/Zurich', 'Zurich'], ['sydney', 'Australia/Sydney', 'Sydney'],
  ['melbourne', 'Australia/Melbourne', 'Melbourne'], ['seoul', 'Asia/Seoul', 'Seoul'], ['singapore', 'Asia/Singapore', 'Singapore'],
  ['hong kong', 'Asia/Hong_Kong', 'Hong Kong'], ['shanghai', 'Asia/Shanghai', 'Shanghai'], ['beijing', 'Asia/Shanghai', 'Beijing'],
  ['dubai', 'Asia/Dubai', 'Dubai'], ['mumbai', 'Asia/Kolkata', 'Mumbai'], ['delhi', 'Asia/Kolkata', 'Delhi'], ['india', 'Asia/Kolkata', 'India'],
  ['new york', 'America/New_York', 'NYC'], ['nyc', 'America/New_York', 'NYC'], ['miami', 'America/New_York', 'Miami'], ['boston', 'America/New_York', 'Boston'],
  ['chicago', 'America/Chicago', 'Chicago'], ['austin', 'America/Chicago', 'Austin'], ['dallas', 'America/Chicago', 'Dallas'], ['denver', 'America/Denver', 'Denver'],
  ['los angeles', 'America/Los_Angeles', 'LA'], ['san francisco', 'America/Los_Angeles', 'SF'], ['seattle', 'America/Los_Angeles', 'Seattle'],
  ['vancouver', 'America/Vancouver', 'Vancouver'], ['toronto', 'America/Toronto', 'Toronto'], ['sao paulo', 'America/Sao_Paulo', 'São Paulo'],
  ['reykjavik', 'Atlantic/Reykjavik', 'Reykjavík'], ['utc', 'UTC', 'UTC'], ['gmt', 'UTC', 'GMT'],
];
// Cities named by the IANA database itself, minus names that are ordinary words.
const ZONE_WORDS = new Set(['center', 'easter', 'christmas', 'reunion', 'troll', 'casey', 'davis', 'palmer', 'knox', 'nome', 'chatham', 'wake', 'midway']);
const IANA_CITIES = Intl.supportedValuesOf('timeZone').filter(zone => zone.includes('/') && !zone.startsWith('Etc/'))
  .map(zone => { const label = zone.split('/').at(-1).replaceAll('_', ' '); return [normalize(label), zone, label]; })
  .filter(([key]) => !ZONE_WORDS.has(key) && !CITY_ZONES.some(([known]) => known === key));
export function zonesIn(prompt) {
  const text = normalize(prompt);
  const lists = /\b(?:clocks?|time in|time zones?|timezones?|tz)\b/.test(text) ? [...CITY_ZONES, ...IANA_CITIES] : CITY_ZONES;
  const hits = [];
  for (const [key, timeZone, label] of lists) {
    const at = text.search(new RegExp(`\\b${key.replace(/[^\p{L}\p{N} ]/gu, '\\$&')}\\b`));
    if (at >= 0 && !hits.some(hit => hit.timeZone === timeZone)) hits.push({ at, label: label.slice(0, 16), timeZone });
  }
  return hits.sort((a, b) => a.at - b.at).map(({ label, timeZone }) => ({ label, timeZone }));
}

// ── Dates ──────────────────────────────────────────────────────────────────
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A date the prompt states outright, as midnight UTC. Null means "ask", never "in a week". */
export function countdownDateIn(prompt, now = new Date()) {
  const text = String(prompt || '').toLowerCase();
  const exact = (year, month, day) => { const date = new Date(Date.UTC(year, month, day)); return date.getUTCMonth() === month && date.getUTCDate() === day ? date : null; };
  const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return exact(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const days = text.match(/\bin\s+(\d{1,3})\s+days?\b/);
  if (days) return new Date(now.getTime() + Math.max(1, Number(days[1])) * 86400000);
  const month = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?', day = '(\\d{1,2})(?:st|nd|rd|th)?';
  const named = text.match(new RegExp(`\\b${month}\\s+${day}(?!\\d)(?:,?\\s+(20\\d{2}))?`)), reversed = text.match(new RegExp(`\\b${day}\\s+(?:of\\s+)?${month}(?:,?\\s+(20\\d{2}))?`));
  const found = named ? [named[1], named[2], named[3]] : reversed ? [reversed[2], reversed[1], reversed[3]] : null;
  const next = (monthIndex, dayNumber, year) => {
    const date = exact(year ? Number(year) : now.getUTCFullYear(), monthIndex, dayNumber);
    return date && !year && date.getTime() + 86400000 <= now.getTime() ? exact(now.getUTCFullYear() + 1, monthIndex, dayNumber) : date;
  };
  if (found) return next(MONTHS.indexOf(found[0]), Number(found[1]), found[2]);
  const year = text.match(/\b(20\d{2})\b/)?.[1];
  if (/\b(?:christmas|xmas)\b/.test(text)) return next(11, 25, year);
  if (/\bnew year/.test(text)) return year ? exact(Number(year), 0, 1) : exact(now.getUTCFullYear() + 1, 0, 1);
  const until = text.match(/\b(?:until|till|to)\s+(20\d{2})\b/);
  return until ? exact(Number(until[1]), 0, 1) : null;
}

// ── Units ──────────────────────────────────────────────────────────────────
const unitAliases = new Map();
/** @type {[string, string, number, string[]][]} */
const units = [
  ['km','length',1000,['km','kilometer','kilometers','kilometre','kilometres']],
  ['mi','length',1609.344,['mi','mile','miles']],
  ['m','length',1,['m','meter','meters','metre','metres']],
  ['cm','length',0.01,['cm','centimeter','centimeters','centimetre','centimetres']],
  ['in','length',0.0254,['in','inch','inches']],
  ['ft','length',0.3048,['ft','foot','feet']],
  ['kg','mass',1,['kg','kilogram','kilograms','kilo','kilos']],
  ['lb','mass',0.45359237,['lb','lbs','pound','pounds']],
  ['g','mass',0.001,['g','gram','grams']],
  ['L','volume',1,['l','liter','liters','litre','litres']],
  ['mL','volume',0.001,['ml','milliliter','milliliters','millilitre','millilitres']],
  ['px','css',1,['px']], ['rem','css',16,['rem']],
];
for (const [unit, dimension, scale, aliases] of units) for (const alias of aliases) unitAliases.set(alias, { unit, dimension, scale });
/** Exact factor from defined unit sizes, or null when the pair is unknown or incompatible. */
export function exactConversion(from, to) {
  const a = unitAliases.get(String(from || '').trim().toLowerCase()), b = unitAliases.get(String(to || '').trim().toLowerCase());
  return a && b && a.dimension === b.dimension ? { fromUnit: a.unit, toUnit: b.unit, factor: a.scale / b.scale } : null;
}

// ── Quotes ─────────────────────────────────────────────────────────────────
// Public-domain translations with a checkable location: G. Long (Marcus Aurelius,
// Epictetus) and R. M. Gummere (Seneca).
export const SOURCED_QUOTES = Object.freeze([
  { text: 'The soul is dyed by the thoughts.', author: 'Marcus Aurelius, Meditations 5.16' },
  { text: 'We suffer more often in imagination than in reality.', author: 'Seneca, Letters 13.4' },
  { text: 'Men are disturbed not by the things which happen, but by the opinions about the things.', author: 'Epictetus, Enchiridion 5' },
  { text: 'Nothing, Lucilius, is ours, except time.', author: 'Seneca, Letters 1.3' },
]);
