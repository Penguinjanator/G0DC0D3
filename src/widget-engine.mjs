import { APP_VERSION } from './version.mjs';
import { randomUUID } from 'node:crypto';
import { planWidgetRequest, parseDurationSeconds, parseWidgetNumber, WIDGET_CAPABILITY_INSTRUCTIONS } from './widget-contract.mjs';
import { veniceEndpoint } from './venice-catalog.mjs';
import { networkLocked, checkProviderPrivacyAllowed } from './privacy.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export const VALID_WIDGET_KINDS = new Set([
  'weather',
  'crypto',
  'stock',
  'fx',
  'github_repo',
  'feed',
  'pomodoro',
  'stopwatch',
  'breathing',
  'countdown',
  'counter',
  'habit',
  'checklist',
  'world_clock',
  'moon',
  'converter',
  'quote',
  'prompt_shortcut',
  'note',
]);

export const LIVE_WIDGET_KINDS = new Set(['weather', 'crypto', 'stock', 'fx', 'github_repo', 'feed']);

const CRYPTO_ID_MAP = Object.freeze({
  BTC: 'bitcoin',
  BITCOIN: 'bitcoin',
  ETH: 'ethereum',
  ETHEREUM: 'ethereum',
  SOL: 'solana',
  SOLANA: 'solana',
  DOGE: 'dogecoin',
  XRP: 'ripple',
  ADA: 'cardano',
  AVAX: 'avalanche-2',
  LINK: 'chainlink',
  SUI: 'sui',
  TON: 'the-open-network',
  BNB: 'binancecoin',
  LTC: 'litecoin',
  UNI: 'uniswap',
  ARB: 'arbitrum',
  OP: 'optimism',
  PEPE: 'pepe',
  XMR: 'monero',
  ZEC: 'zcash',
  TAO: 'bittensor',
  HYPE: 'hyperliquid',
  MATIC: 'matic-network',
  POL: 'matic-network',
  DOT: 'polkadot',
  ATOM: 'cosmos',
});

const CRYPTO_SYMBOL_ALIASES = Object.freeze({
  BITCOIN: 'BTC',
  ETHEREUM: 'ETH',
  SOLANA: 'SOL',
  DOGECOIN: 'DOGE',
  RIPPLE: 'XRP',
  CARDANO: 'ADA',
  AVALANCHE: 'AVAX',
  CHAINLINK: 'LINK',
  LITECOIN: 'LTC',
  MONERO: 'XMR',
  ZCASH: 'ZEC',
  BITTENSOR: 'TAO',
});

const WMO_CODES = Object.freeze({
  0: ['☀', 'Clear'],
  1: ['🌤', 'Mostly Clear'],
  2: ['⛅', 'Partly Cloudy'],
  3: ['☁', 'Overcast'],
  45: ['🌫', 'Fog'],
  48: ['🌫', 'Rime Fog'],
  51: ['🌦', 'Light Drizzle'],
  53: ['🌦', 'Drizzle'],
  55: ['🌧', 'Dense Drizzle'],
  56: ['🌧', 'Freezing Drizzle'],
  57: ['🌧', 'Freezing Drizzle'],
  61: ['🌦', 'Light Rain'],
  63: ['🌧', 'Rain'],
  65: ['🌧', 'Heavy Rain'],
  66: ['🌧', 'Freezing Rain'],
  67: ['🌧', 'Heavy Frz Rain'],
  71: ['🌨', 'Light Snow'],
  73: ['❄', 'Snow'],
  75: ['❄', 'Heavy Snow'],
  77: ['❄', 'Snow Grains'],
  80: ['🌦', 'Rain Showers'],
  81: ['🌧', 'Showers'],
  82: ['⛈', 'Heavy Showers'],
  85: ['🌨', 'Snow Showers'],
  86: ['❄', 'Heavy Snow'],
  95: ['⛈', 'Thunderstorm'],
  96: ['⛈', 'Storm + Hail'],
  99: ['⛈', 'Severe Storm'],
});

const KNOWN_ZONES = [
  ['tokyo', 'Asia/Tokyo', 'Tokyo'],
  ['london', 'Europe/London', 'London'],
  ['paris', 'Europe/Paris', 'Paris'],
  ['berlin', 'Europe/Berlin', 'Berlin'],
  ['amsterdam', 'Europe/Amsterdam', 'Amsterdam'],
  ['zurich', 'Europe/Zurich', 'Zurich'],
  ['sydney', 'Australia/Sydney', 'Sydney'],
  ['melbourne', 'Australia/Melbourne', 'Melbourne'],
  ['seoul', 'Asia/Seoul', 'Seoul'],
  ['singapore', 'Asia/Singapore', 'Singapore'],
  ['hong kong', 'Asia/Hong_Kong', 'Hong Kong'],
  ['shanghai', 'Asia/Shanghai', 'Shanghai'],
  ['beijing', 'Asia/Shanghai', 'Beijing'],
  ['dubai', 'Asia/Dubai', 'Dubai'],
  ['mumbai', 'Asia/Kolkata', 'Mumbai'],
  ['india', 'Asia/Kolkata', 'India'],
  ['new york', 'America/New_York', 'NYC'],
  ['nyc', 'America/New_York', 'NYC'],
  ['miami', 'America/New_York', 'Miami'],
  ['boston', 'America/New_York', 'Boston'],
  ['chicago', 'America/Chicago', 'Chicago'],
  ['austin', 'America/Chicago', 'Austin'],
  ['dallas', 'America/Chicago', 'Dallas'],
  ['denver', 'America/Denver', 'Denver'],
  ['los angeles', 'America/Los_Angeles', 'LA'],
  ['san francisco', 'America/Los_Angeles', 'SF'],
  ['seattle', 'America/Los_Angeles', 'Seattle'],
  ['vancouver', 'America/Vancouver', 'Vancouver'],
  ['toronto', 'America/Toronto', 'Toronto'],
  ['sao paulo', 'America/Sao_Paulo', 'São Paulo'],
  ['utc', 'UTC', 'UTC'],
  ['gmt', 'UTC', 'GMT'],
];

const METRIC_CITY_RE = /\b(tokyo|london|paris|berlin|sydney|seoul|singapore|dubai|toronto|vancouver|amsterdam|zurich|madrid|rome|lisbon|dublin|oslo|stockholm|mumbai|beijing|shanghai|hong kong|melbourne|auckland|mexico city|sao paulo)\b/i;

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 48) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function cleanCityName(raw) {
  return String(raw || '')
    .replace(/[<>"'`\\{}[\];]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function normalizeCryptoSymbol(raw) {
  const up = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  if (!up) return '';
  return CRYPTO_SYMBOL_ALIASES[up] || up;
}

function normalizeStockSymbol(raw) {
  const up = String(raw || '').toUpperCase().replace(/[^A-Z0-9.^=-]/g, '').slice(0, 10);
  return /^[A-Z0-9^][A-Z0-9.^=-]{0,9}$/.test(up) ? up : '';
}

function normalizeCurrency(raw, fallback = 'USD') {
  const up = String(raw || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  return /^[A-Z]{3}$/.test(up) ? up : fallback;
}

function titleCase(str) {
  return String(str || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map(w => (w === w.toUpperCase() && w.length <= 5 ? w : w[0].toUpperCase() + w.slice(1)))
    .join(' ');
}

function normalizeRepoSlug(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!clean || clean.includes('..') || clean.includes('\\')) return '';
  const parts = clean.split('/');
  if (parts.length < 2) return '';
  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(owner) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo)) return '';
  return `${owner}/${repo}`;
}

export function sanitizeWidgetSpec(raw, fallbackPrompt = '') {
  let kind = VALID_WIDGET_KINDS.has(raw?.kind) ? raw.kind : 'note';
  const title = String(raw?.title || fallbackPrompt || 'Custom Widget').trim().slice(0, 40) || 'Custom Widget';
  const defaultIcons = {
    weather: '⛅',
    crypto: '₿',
    stock: '↗',
    fx: '⇄',
    github_repo: '★',
    feed: '◈',
    pomodoro: '⏱',
    stopwatch: '⏲',
    breathing: '◎',
    countdown: '⌛',
    counter: '＋',
    habit: '●',
    checklist: '✓',
    world_clock: '◷',
    moon: '☾',
    converter: '⇌',
    quote: '✦',
    prompt_shortcut: '⚡',
    note: '✎',
  };
  const icon = String(raw?.icon || defaultIcons[kind] || '✦').trim().slice(0, 4) || defaultIcons[kind] || '✦';
  let value = String(raw?.value || '').trim().slice(0, 96);
  let sub = String(raw?.sub || '').trim().slice(0, 90);
  const cfg = raw?.config && typeof raw.config === 'object' ? raw.config : {};
  const config = {};

  if (kind === 'weather') {
    const city = cleanCityName(cfg.city || '') || 'San Francisco';
    const unitRaw = String(cfg.unit || '').toUpperCase();
    const unit = unitRaw === 'C' || unitRaw === 'CELSIUS'
      ? 'C'
      : unitRaw === 'F' || unitRaw === 'FAHRENHEIT'
        ? 'F'
        : (METRIC_CITY_RE.test(city) ? 'C' : 'F');
    const rawDays = cfg.forecastDays ?? cfg.forecast_days ?? cfg.days ?? raw?.forecastDays ?? raw?.forecast_days;
    const promptDaysMatch = String(fallbackPrompt || '').match(/\b(\d{1,2})\s*[- ]?\s*day(?:s)?\b/i);
    const parsedDays = Number.isFinite(Number(rawDays))
      ? Math.round(Number(rawDays))
      : promptDaysMatch
        ? Math.round(Number(promptDaysMatch[1]))
        : /\bweekly\b/i.test(String(fallbackPrompt || ''))
          ? 7
          : null;
    config.city = city;
    config.unit = unit;
    if (parsedDays != null && Number.isFinite(parsedDays) && parsedDays >= 1) {
      config.forecastDays = Math.min(14, Math.max(1, parsedDays));
    }
    if (!value || /^[—–?\s°CF]+$/.test(value)) value = 'Loading…';
    if (!sub) sub = config.forecastDays && config.forecastDays > 1
      ? `${city} · ${config.forecastDays}-day forecast`
      : `${city} · live weather`;
  } else if (kind === 'crypto') {
    const rawSyms = Array.isArray(cfg.symbols)
      ? cfg.symbols
      : typeof cfg.symbol === 'string' ? [cfg.symbol] : ['BTC', 'ETH'];
    const symbols = [...new Set(rawSyms.map(normalizeCryptoSymbol).filter(Boolean))].slice(0, 3);
    config.symbols = symbols.length ? symbols : ['BTC'];
    if (!value) value = 'Loading…';
    if (!sub) sub = `${config.symbols.join(' · ')} live`;
  } else if (kind === 'stock') {
    const rawSyms = Array.isArray(cfg.symbols)
      ? cfg.symbols
      : typeof cfg.symbol === 'string' ? [cfg.symbol] : ['SPY'];
    const symbols = [...new Set(rawSyms.map(normalizeStockSymbol).filter(Boolean))].slice(0, 3);
    config.symbols = symbols.length ? symbols : ['SPY'];
    if (!value) value = 'Loading…';
    if (!sub) sub = `${config.symbols.join(' · ')} market`;
  } else if (kind === 'fx') {
    config.base = normalizeCurrency(cfg.base || cfg.from, 'USD');
    config.target = normalizeCurrency(cfg.target || cfg.to, config.base === 'EUR' ? 'USD' : 'EUR');
    const amt = parseWidgetNumber(cfg.amount);
    config.amount = Number.isFinite(amt) && amt >= 0 && amt <= 1e9 ? amt : 1;
    if (!value) value = 'Loading…';
    if (!sub) sub = `${config.base} → ${config.target} live`;
  } else if (kind === 'github_repo') {
    const repo = normalizeRepoSlug(cfg.repo || fallbackPrompt) || 'elder-plinius/OBLITERATUS';
    config.repo = repo;
    if (!value) value = 'Loading…';
    if (!sub) sub = repo;
  } else if (kind === 'feed') {
    config.source = 'hn';
    config.query = String(cfg.query || '').replace(/[<>"'`]/g, '').trim().slice(0, 60);
    config.limit = Math.max(1, Math.min(4, Number(cfg.limit) || 3));
    if (!value) value = 'Loading…';
    if (!sub) sub = config.query ? `HN · ${config.query}` : 'Hacker News top';
  } else if (kind === 'pomodoro') {
    const seconds = Number(cfg.seconds ?? Number(cfg.minutes ?? 25) * 60);
    config.seconds = Math.min(10800, Math.max(1, Number.isFinite(seconds) ? Math.round(seconds) : 1500));
    config.minutes = config.seconds / 60;
    value = `${String(Math.floor(config.seconds / 60)).padStart(2, '0')}:${String(config.seconds % 60).padStart(2, '0')}`;
    if (!sub) sub = 'Click start · dbl-click reset';
  } else if (kind === 'stopwatch') {
    config.elapsedMs = 0;
    value = '00:00.0';
    if (!sub) sub = 'Start · Lap · Reset';
  } else if (kind === 'breathing') {
    const rawPhases = Array.isArray(cfg.phases) ? cfg.phases : [];
    const phases = rawPhases
      .map(p => p && typeof p === 'object' ? {
        label: String(p.label || 'Breathe').trim().slice(0, 16) || 'Breathe',
        seconds: Math.max(1, Math.min(20, Math.round(Number(p.seconds) || 4))),
      } : null)
      .filter(Boolean)
      .slice(0, 4);
    config.phases = phases.length >= 2 ? phases : [
      { label: 'Inhale', seconds: 4 },
      { label: 'Hold', seconds: 4 },
      { label: 'Exhale', seconds: 4 },
      { label: 'Hold', seconds: 4 },
    ];
    value = 'Ready';
    if (!sub) sub = config.phases.map(p => `${p.label} ${p.seconds}s`).join(' · ');
  } else if (kind === 'countdown') {
    const ts = typeof cfg.targetIso === 'string' ? Date.parse(cfg.targetIso.slice(0, 40)) : NaN;
    config.targetIso = Number.isFinite(ts) ? new Date(ts).toISOString() : new Date(Date.now() + 7 * 86400 * 1000).toISOString();
    if (!sub) sub = config.targetIso.slice(0, 10);
  } else if (kind === 'world_clock') {
    const rawZones = Array.isArray(cfg.zones) ? cfg.zones : [];
    const zones = rawZones
      .map(z => {
        if (typeof z === 'string' && isValidTimeZone(z)) return { label: z.split('/').pop().replace(/_/g, ' ').slice(0, 16), timeZone: z };
        if (z && typeof z === 'object' && isValidTimeZone(z.timeZone)) {
          return { label: String(z.label || z.timeZone.split('/').pop()).replace(/_/g, ' ').trim().slice(0, 16), timeZone: z.timeZone.trim() };
        }
        return null;
      })
      .filter(Boolean)
      .slice(0, 3);
    if (zones.length) {
      config.zones = zones;
      config.timeZone = zones[0].timeZone;
    } else {
      const tz = isValidTimeZone(cfg.timeZone) ? cfg.timeZone.trim() : 'UTC';
      config.timeZone = tz;
      config.zones = [{ label: tz === 'UTC' ? 'UTC' : tz.split('/').pop().replace(/_/g, ' ').slice(0, 16), timeZone: tz }];
    }
  } else if (kind === 'counter') {
    config.count = Number.isFinite(Number(cfg.count)) ? Math.max(0, Math.round(Number(cfg.count))) : 0;
    config.unit = String(cfg.unit || '').trim().slice(0, 20);
    const goal = Number(cfg.goal);
    if (Number.isFinite(goal) && goal > 0 && goal <= 100000) config.goal = Math.round(goal);
    if (!sub) sub = config.goal ? `Goal: ${config.goal}${config.unit ? ' ' + config.unit : ''}` : 'Tap + / − to tally';
  } else if (kind === 'habit') {
    config.habit = String(cfg.habit || title).trim().slice(0, 32);
    const days = Array.isArray(cfg.days) ? cfg.days.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(-30) : [];
    config.days = [...new Set(days)];
    if (!sub) sub = 'Tap today to log streak';
  } else if (kind === 'checklist') {
    const rawItems = Array.isArray(cfg.items) ? cfg.items : [];
    const items = rawItems
      .map(it => {
        if (typeof it === 'string' && it.trim()) return { text: it.trim().slice(0, 56), done: false };
        if (it && typeof it === 'object' && typeof it.text === 'string' && it.text.trim()) {
          return { text: it.text.trim().slice(0, 56), done: Boolean(it.done) };
        }
        return null;
      })
      .filter(Boolean)
      .slice(0, 8);
    config.items = items.length ? items : [
      { text: 'Top priority', done: false },
      { text: 'Deep work block', done: false },
      { text: 'Review & ship', done: false },
    ];
  } else if (kind === 'converter') {
    const preset = String(cfg.preset || '').toLowerCase();
    if (preset === 'temp' || preset === 'temperature') {
      config.preset = 'temp';
      config.fromUnit = String(cfg.fromUnit || '°F').slice(0, 8);
      config.toUnit = String(cfg.toUnit || '°C').slice(0, 8);
      config.input = Number.isFinite(Number(cfg.input)) ? Number(cfg.input) : 72;
    } else {
      config.fromUnit = String(cfg.fromUnit || 'km').trim().slice(0, 10) || 'km';
      config.toUnit = String(cfg.toUnit || 'mi').trim().slice(0, 10) || 'mi';
      const factor = Number(cfg.factor);
      config.factor = Number.isFinite(factor) && factor > 0 && factor < 1e9 ? factor : 0.621371;
      const offset = Number(cfg.offset);
      config.offset = Number.isFinite(offset) ? offset : 0;
      const inp = Number(cfg.input);
      config.input = Number.isFinite(inp) ? inp : 10;
    }
    if (!sub) sub = `${config.fromUnit} ⇄ ${config.toUnit}`;
  } else if (kind === 'quote') {
    const rawQuotes = Array.isArray(cfg.quotes) ? cfg.quotes : [];
    const trimQuote = (txt) => {
      const s = String(txt || '').trim();
      if (s.length <= 140) return s;
      const cut = s.slice(0, 139);
      const sp = cut.lastIndexOf(' ');
      return (sp > 60 ? cut.slice(0, sp) : cut) + '…';
    };
    const quotes = rawQuotes
      .map(q => {
        if (typeof q === 'string' && q.trim()) return { text: trimQuote(q), author: '' };
        if (q && typeof q === 'object' && typeof q.text === 'string' && q.text.trim()) {
          return { text: trimQuote(q.text), author: String(q.author || '').trim().slice(0, 40) };
        }
        return null;
      })
      .filter(Boolean)
      .slice(0, 6);
    if (quotes.length) {
      config.quotes = quotes;
      config.index = 0;
      value = quotes[0].text;
      if (quotes[0].author) sub = `${quotes[0].author} · next`;
    } else if (value) {
      config.quotes = [{ text: trimQuote(value), author: sub }];
      config.index = 0;
    }
  } else if (kind === 'moon') {
    value = sub = ''; // The client computes the current phase locally.
  } else if (kind === 'prompt_shortcut') {
    config.prompt = String(cfg.prompt || fallbackPrompt || '').trim().slice(0, 1200);
    if (!value) value = 'Launch';
    if (!sub) sub = 'Click to send to composer';
  } else {
    config.text = String(cfg.text || value || fallbackPrompt || '').trim().slice(0, 240);
    value = config.text || 'Pinned note';
    if (!sub) sub = 'Click to edit';
  }

  return {
    id: `custom-${randomUUID().slice(0, 8)}`,
    kind,
    title,
    icon,
    value,
    sub,
    config,
    enabled: true,
    createdAt: new Date().toISOString(),
  };
}

export function fallbackWidgetFromPrompt(prompt) {
  const s = String(prompt || '').trim();
  const low = s.toLowerCase();
  const parsedDuration = parseDurationSeconds(s);

  if (/^(?:(?:show|track|add|make|create|build) (?:me )?)?(?:(?:the|a) )?(?:current )?(?:moon|lunar)(?: phases?)?(?: tracker| widget| today)?[.!?]?$/.test(low)) {
    return sanitizeWidgetSpec({ kind: 'moon', title: 'Moon phase' }, s);
  }

  // 1. Live Weather
  if (/\b(weather|forecast|temperature|temp|rain|humidity)\b/.test(low) && !/\bconvert(er)?\b/.test(low)) {
    const cityMatch = s.match(/\b(?:in|for|at)\s+([A-Za-z][A-Za-z\s,.'-]{1,42}?)(?:\s+in\s+(?:celsius|fahrenheit|[cf])\b|$|\?|\.|!)/i);
    const knownHit = KNOWN_ZONES.find(([k]) => new RegExp(`\\b${k.replace(/\s+/g, '\\s+')}\\b`, 'i').test(low));
    const city = cleanCityName(cityMatch?.[1] || (knownHit && knownHit[2] !== 'UTC' && knownHit[2] !== 'GMT' ? knownHit[2] : '') || 'San Francisco');
    const unit = /\b(celsius|°c|\bin c\b)\b/i.test(low)
      ? 'C'
      : /\b(fahrenheit|°f|\bin f\b)\b/i.test(low)
        ? 'F'
        : (METRIC_CITY_RE.test(city) ? 'C' : 'F');
    const forecastMatch = low.match(/\b(\d{1,2})\s*[- ]?\s*day(?:s)?\b/);
    const forecastDays = forecastMatch
      ? Math.min(14, Math.max(1, Number(forecastMatch[1])))
      : /\bweekly\b/.test(low) ? 7 : undefined;
    return sanitizeWidgetSpec({
      kind: 'weather',
      title: city === 'San Francisco' && !cityMatch && !knownHit ? 'Weather' : `${city.slice(0, 24)} Weather`,
      icon: '⛅',
      value: 'Loading…',
      sub: forecastDays && forecastDays > 1 ? `${city} · ${forecastDays}-day forecast` : `${city} · live`,
      config: { city, unit, ...(forecastDays ? { forecastDays } : {}) },
    }, s);
  }

  // 2. Live GitHub Repo tracker
  const repoMatch = s.match(/(?:github\.com\/)?([A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100})\b/);
  if (repoMatch && /\b(github|repo|stars?|forks?|issues?|track)\b/.test(low)) {
    const repo = normalizeRepoSlug(repoMatch[1]);
    if (repo) {
      return sanitizeWidgetSpec({
        kind: 'github_repo',
        title: repo.split('/')[1].slice(0, 28),
        icon: '★',
        value: 'Loading…',
        sub: repo,
        config: { repo },
      }, s);
    }
  }

  // 3. Live FX / Currency exchange
  const fxMatch = s.match(/\b(USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|INR|MXN|BRL|KRW|SGD|HKD)\s*(?:to|\/|->|→|vs\.?)\s*(USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|INR|MXN|BRL|KRW|SGD|HKD)\b/i);
  if (fxMatch || /\b(exchange rate|forex|fx rate|currency rate)\b/.test(low)) {
    const base = normalizeCurrency(fxMatch?.[1], 'USD');
    const target = normalizeCurrency(fxMatch?.[2], base === 'EUR' ? 'USD' : 'EUR');
    const fxAmtMatch = s.match(/(?<![\d.,])(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|-?\.\d+)\s*(?:USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|INR|MXN|BRL|KRW|SGD|HKD)\b/i);
    const parsedAmt = fxAmtMatch ? parseWidgetNumber(fxAmtMatch[1]) : 1;
    const amount = Number.isFinite(parsedAmt) && parsedAmt >= 0 && parsedAmt <= 1e9 ? parsedAmt : 1;
    return sanitizeWidgetSpec({
      kind: 'fx',
      title: `${base} / ${target}`,
      icon: '⇄',
      value: 'Loading…',
      sub: 'Live FX rate',
      config: { base, target, amount },
    }, s);
  }

  // 4. Live Crypto tracker
  if (/\b(btc|bitcoin|eth|ethereum|sol|solana|doge|dogecoin|xrp|crypto|coin|token|ada|avax|sui|tao|xmr|zec|hype|pepe)\b/.test(low)) {
    const found = [];
    for (const token of Object.keys(CRYPTO_ID_MAP)) {
      if (new RegExp(`\\b${token}\\b`, 'i').test(s)) {
        const sym = normalizeCryptoSymbol(token);
        if (sym && !found.includes(sym)) found.push(sym);
      }
    }
    const symbols = found.length ? found.slice(0, 3) : ['BTC', 'ETH'];
    return sanitizeWidgetSpec({
      kind: 'crypto',
      title: symbols.length === 1 ? `${symbols[0]} Price` : 'Crypto Ticker',
      icon: '₿',
      value: 'Loading…',
      sub: symbols.join(' · '),
      config: { symbols },
    }, s);
  }

  // 5. Live Stock / ETF tracker
  if (/\b(stock|stocks|ticker|share price|nasdaq|nyse|etf|s&p|spy|qqq|nvda|aapl|msft|tsla|googl|amzn|meta|amd|pltr)\b/.test(low)) {
    const stopWords = new Set(['A', 'I', 'THE', 'FOR', 'AND', 'STOCK', 'STOCKS', 'TICKER', 'PRICE', 'LIVE', 'TRACK', 'TRACKER', 'BUILD', 'MAKE', 'WIDGET', 'ADD', 'ME', 'MY', 'ETF', 'MARKET', 'CHECK']);
    const explicit = (s.match(/\$?([A-Z]{1,5})\b/g) || [])
      .map(t => t.replace(/^\$/, ''))
      .filter(t => !stopWords.has(t));
    const knownTickers = ['NVDA', 'AAPL', 'MSFT', 'TSLA', 'GOOGL', 'AMZN', 'META', 'AMD', 'SPY', 'QQQ', 'PLTR', 'NFLX', 'COIN'];
    const mentioned = knownTickers.filter(tk => new RegExp(`\\b${tk}\\b`, 'i').test(s));
    const symbols = [...new Set([...mentioned, ...explicit])].slice(0, 3);
    const finalSyms = symbols.length ? symbols : ['SPY'];
    return sanitizeWidgetSpec({
      kind: 'stock',
      title: finalSyms.length === 1 ? `${finalSyms[0]} Stock` : 'Stock Ticker',
      icon: '↗',
      value: 'Loading…',
      sub: finalSyms.join(' · '),
      config: { symbols: finalSyms },
    }, s);
  }

  // 6. Live News / Hacker News feed
  if (/\b(hacker news|hackernews|\bhn\b|tech news|ai news|headlines|news feed)\b/.test(low)) {
    const qMatch = low.match(/\b(?:about|on|for)\s+([a-z0-9 +#.-]{2,32})/);
    const query = /\bai\b/.test(low) ? 'AI'
      : /\bsecurity|cyber\b/.test(low) ? 'security'
        : /\brust\b/.test(low) ? 'Rust'
          : (qMatch?.[1]?.trim() || '');
    return sanitizeWidgetSpec({
      kind: 'feed',
      title: query ? `HN · ${query}` : 'Hacker News',
      icon: '◈',
      value: 'Loading…',
      sub: query ? `Latest ${query} stories` : 'Top front-page stories',
      config: { source: 'hn', query, limit: 3 },
    }, s);
  }

  // 7. Breathing pacer
  if (/\b(breath|breathing|box breathing|4-7-8|meditation|calm)\b/.test(low)) {
    const is478 = /4[- ]?7[- ]?8/.test(low);
    const phases = is478
      ? [{ label: 'Inhale', seconds: 4 }, { label: 'Hold', seconds: 7 }, { label: 'Exhale', seconds: 8 }]
      : [{ label: 'Inhale', seconds: 4 }, { label: 'Hold', seconds: 4 }, { label: 'Exhale', seconds: 4 }, { label: 'Hold', seconds: 4 }];
    return sanitizeWidgetSpec({
      kind: 'breathing',
      title: is478 ? '4-7-8 Breath' : 'Box Breathing',
      icon: '◎',
      value: 'Ready',
      sub: phases.map(p => `${p.label} ${p.seconds}s`).join(' · '),
      config: { phases },
    }, s);
  }

  // 8. Stopwatch
  if (/\b(stopwatch|count up|elapsed|lap timer|chronometer)\b/.test(low)) {
    return sanitizeWidgetSpec({
      kind: 'stopwatch',
      title: 'Stopwatch',
      icon: '⏲',
      value: '00:00.0',
      sub: 'Start · Lap · Reset',
      config: { elapsedMs: 0 },
    }, s);
  }

  // 9. Unit / Temp converter (direction-aware + initial number extraction)
  if (/\b(convert|converter|km to mi|miles to km|kg to lb|lbs? to kg|pounds? to kg|px to rem|rem to px|celsius to fahrenheit|fahrenheit to celsius|f to c|c to f)\b/.test(low)) {
    const numMatch = s.match(/(?<![\d.,])(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|-?\.\d+)(?!\d)/);
    const explicitNum = numMatch ? parseWidgetNumber(numMatch[1]) : null;
    if (/\b(celsius|fahrenheit|f to c|c to f|temp)\b/.test(low)) {
      const cToF = /\b(celsius to fahrenheit|c to f)\b/.test(low);
      return sanitizeWidgetSpec({
        kind: 'converter',
        title: 'Temp Converter',
        icon: '⇌',
        sub: cToF ? '°C ⇄ °F' : '°F ⇄ °C',
        config: { preset: 'temp', fromUnit: cToF ? '°C' : '°F', toUnit: cToF ? '°F' : '°C', input: explicitNum ?? (cToF ? 22 : 72) },
      }, s);
    }
    if (/\b(kg|lb|lbs|pound|pounds|kilo)\b/.test(low)) {
      const lbToKg = /\b(lb|lbs|pounds?)\s+to\s+(kg|kilo)/.test(low);
      return sanitizeWidgetSpec({
        kind: 'converter',
        title: 'Weight',
        icon: '⇌',
        sub: lbToKg ? 'lb ⇄ kg' : 'kg ⇄ lb',
        config: lbToKg
          ? { fromUnit: 'lb', toUnit: 'kg', factor: 0.453592, input: explicitNum ?? 100 }
          : { fromUnit: 'kg', toUnit: 'lb', factor: 2.20462, input: explicitNum ?? 10 },
      }, s);
    }
    if (/\b(px|rem)\b/.test(low)) {
      const remToPx = /\brem\s+to\s+px\b/.test(low);
      return sanitizeWidgetSpec({
        kind: 'converter',
        title: 'CSS px / rem',
        icon: '⇌',
        sub: remToPx ? 'rem ⇄ px (16px)' : 'px ⇄ rem (16px)',
        config: remToPx
          ? { fromUnit: 'rem', toUnit: 'px', factor: 16, input: explicitNum ?? 1 }
          : { fromUnit: 'px', toUnit: 'rem', factor: 0.0625, input: explicitNum ?? 16 },
      }, s);
    }
    const miToKm = /\b(mi|miles?)\s+to\s+(km|kilometers?)\b/.test(low);
    return sanitizeWidgetSpec({
      kind: 'converter',
      title: 'Distance',
      icon: '⇌',
      sub: miToKm ? 'mi ⇄ km' : 'km ⇄ mi',
      config: miToKm
        ? { fromUnit: 'mi', toUnit: 'km', factor: 1.60934, input: explicitNum ?? 5 }
        : { fromUnit: 'km', toUnit: 'mi', factor: 0.621371, input: explicitNum ?? 10 },
    }, s);
  }

  // 10. Pomodoro / countdown timer
  if (/\b(pomodoro|timer|sprint|focus)\b/.test(low)) {
    const seconds = parsedDuration.matched
      ? Math.max(1, Math.min(10800, parsedDuration.seconds))
      : 1500;
    const minutes = seconds / 60;
    const customLabel = s.replace(/(?<![\d.,])(?:-?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:minutes?|mins?|m|seconds?|secs?|s|hours?|hrs?|h)\b)|\b(?:build|make|create|add|a|an|me|my|widget|for|pomodoro|focus)\b/gi, '').replace(/\s+/g, ' ').trim();
    const durLabel = seconds < 60
      ? `${seconds}s`
      : (seconds % 60 === 0 ? `${seconds / 60}m` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`);
    const title = customLabel && !/^timer$/i.test(customLabel) ? titleCase(customLabel).slice(0, 28) : `${durLabel} Focus`;
    return sanitizeWidgetSpec({
      kind: 'pomodoro',
      title,
      icon: '⏱',
      value: `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`,
      sub: 'Click start · dbl-click reset',
      config: { seconds, minutes },
    }, s);
  }

  // 11. Habit / streak tracker
  if (/\b(habit|streak|daily gym|workout streak|coding streak)\b/.test(low)) {
    const cleanTitle = s.replace(/\b(build|make|create|add|a|an|me|my|widget|for|daily|habit|streak|tracker)\b/gi, '').replace(/\s+/g, ' ').trim();
    const habit = titleCase(cleanTitle || 'Daily Habit').slice(0, 28);
    return sanitizeWidgetSpec({
      kind: 'habit',
      title: habit,
      icon: '●',
      value: '0d streak',
      sub: '7-day habit tracker',
      config: { habit, days: [] },
    }, s);
  }

  // 12. Checklists / routines
  if (/\b(checklist|todo|to-do|routine|tasks|launch list|packing list)\b/.test(low)) {
    const isRelease = /\b(release|launch|ship|deploy)\b/.test(low);
    const isMorning = /\b(morning)\b/.test(low);
    const rawTitle = s.replace(/\b(build|make|create|add|a|an|me|my|widget|for|interactive|shipping)\b/gi, '').replace(/\s+/g, ' ').trim();
    const title = isRelease ? 'Release Checklist' : (isMorning ? 'Morning Routine' : (titleCase(rawTitle).slice(0, 28) || 'Checklist'));
    const items = isRelease
      ? [
          { text: 'Run full test suite', done: false },
          { text: 'Verify build & changelog', done: false },
          { text: 'Tag & publish release', done: false },
        ]
      : isMorning
        ? [
            { text: 'Hydrate & stretch', done: false },
            { text: 'Review top 3 priorities', done: false },
            { text: '90m deep work block', done: false },
          ]
        : [
            { text: 'Top priority', done: false },
            { text: 'Deep work block', done: false },
            { text: 'Review & wrap up', done: false },
          ];
    return sanitizeWidgetSpec({
      kind: 'checklist',
      title,
      icon: '✓',
      value: `0 / ${items.length}`,
      sub: 'Click items to check off',
      config: { items },
    }, s);
  }

  // 13. Quotes / mantras
  if (/\b(quote|stoic|mantra|affirmation|wisdom)\b/.test(low)) {
    return sanitizeWidgetSpec({
      kind: 'quote',
      title: /stoic/.test(low) ? 'Daily Stoic' : 'Daily Mantra',
      icon: '✦',
      value: 'Control your mind, not outside events.',
      sub: 'Marcus Aurelius · next',
      config: {
        quotes: [
          { text: 'Control your mind, not outside events.', author: 'Marcus Aurelius' },
          { text: 'The obstacle is the way.', author: 'Marcus Aurelius' },
          { text: 'We suffer more in imagination than reality.', author: 'Seneca' },
          { text: 'Wealth consists in having few wants.', author: 'Epictetus' },
        ],
      },
    }, s);
  }

  // 14. Countdowns & deadlines
  if (/\b(countdown|days until|launch|deadline|new year|christmas|xmas)\b/.test(low) || /\bin\s+\d{1,3}\s+days?\b/.test(low)) {
    const now = new Date();
    const isoMatch = s.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    const daysMatch = low.match(/\bin\s+(\d{1,3})\s+days?\b/);
    const yearMatch = low.match(/\buntil\s+(20\d{2})\b/);
    let target;
    if (isoMatch) target = new Date(`${isoMatch[1]}T00:00:00Z`);
    else if (daysMatch) target = new Date(Date.now() + Math.max(1, Number(daysMatch[1])) * 86400 * 1000);
    else if (yearMatch) target = new Date(Date.UTC(Number(yearMatch[1]), 0, 1, 0, 0, 0));
    else if (/\b(christmas|xmas)\b/.test(low)) {
      const yr = (now.getUTCMonth() === 11 && now.getUTCDate() > 25) ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
      target = new Date(Date.UTC(yr, 11, 25, 0, 0, 0));
    } else if (low.includes('new year')) target = new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1, 0, 0, 0));
    else target = new Date(Date.now() + 7 * 86400 * 1000);
    if (Number.isNaN(target.getTime())) target = new Date(Date.now() + 7 * 86400 * 1000);
    const label = /\b(christmas|xmas)\b/.test(low) ? 'Christmas'
      : low.includes('new year') ? 'New Year'
        : yearMatch ? yearMatch[1]
          : titleCase(s.replace(/\b(\d{4}-\d{2}-\d{2}|countdown|to|my|days until|in \d+ days?|build|make|create|a|widget)\b/gi, '').replace(/\s+/g, ' ').trim()).slice(0, 28) || 'Countdown';
    return sanitizeWidgetSpec({
      kind: 'countdown',
      title: label,
      icon: '⌛',
      value: '…',
      sub: target.toISOString().slice(0, 10),
      config: { targetIso: target.toISOString() },
    }, s);
  }

  // 15. Counters / tally trackers
  if (/\b(counter|tracker|tally|count|reps|commits|water|hydrat|coffee|glasses|cups|pushups)\b/.test(low)) {
    const goalMatch = low.match(/\b(\d{1,4})\s*(?:glasses|cups|reps|pushups|commits|liters|oz|times)\b/);
    const title = /\b(water|hydrat)\b/.test(low) ? 'Hydration'
      : /\bcoffee\b/.test(low) ? 'Coffee'
        : s.replace(/\b(build|make|create|add|a|an|me|widget|for|counter|tracker|help me stay)\b/gi, '').trim() || 'Counter';
    const goal = goalMatch ? Number(goalMatch[1]) : (/\b(water|hydrat)\b/.test(low) ? 8 : undefined);
    const unit = /\b(water|hydrat)\b/.test(low) ? 'glasses' : (/\bcoffee\b/.test(low) ? 'cups' : '');
    return sanitizeWidgetSpec({
      kind: 'counter',
      title: title.slice(0, 32),
      icon: '＋',
      value: '0',
      sub: goal ? `Goal: ${goal}${unit ? ' ' + unit : ''}` : 'Tap + / −',
      config: { count: 0, unit, ...(goal ? { goal } : {}) },
    }, s);
  }

  // 16. World clocks (multi-city aware!)
  const matchedZones = [];
  for (const [kw, tz, label] of KNOWN_ZONES) {
    if (new RegExp(`\\b${kw.replace(/\s+/g, '\\s+')}\\b`, 'i').test(low)) {
      if (!matchedZones.some(z => z.timeZone === tz)) matchedZones.push({ label, timeZone: tz });
    }
  }
  if (/\b(clock|time in|timezone|tz)\b/.test(low) || matchedZones.length > 0) {
    const zones = matchedZones.length ? matchedZones.slice(0, 3) : [{ label: 'UTC', timeZone: 'UTC' }];
    return sanitizeWidgetSpec({
      kind: 'world_clock',
      title: zones.length === 1 ? `${zones[0].label} Time` : 'World Clock',
      icon: '◷',
      value: '--:--',
      sub: zones.map(z => z.label).join(' · '),
      config: { timeZone: zones[0].timeZone, zones },
    }, s);
  }

  // 17. Workflow prompt shortcuts
  if (/\b(shortcut|button|launcher|quick|run|smoke|audit|prompt|test|tests|diff|summarize|review)\b/.test(low)) {
    const title = titleCase(s.replace(/\b(build|make|create|add|a|an|quick|button|launcher|shortcut|widget|for|to)\b/gi, '').replace(/\s+/g, ' ').trim()) || 'Quick Launch';
    return sanitizeWidgetSpec({
      kind: 'prompt_shortcut',
      title: title.slice(0, 30),
      icon: '⚡',
      value: 'Launch',
      sub: 'Click to send to composer',
      config: { prompt: s },
    }, s);
  }

  // 18. Editable pinned note
  return sanitizeWidgetSpec({
    kind: 'note',
    title: 'Pinned Note',
    icon: '✎',
    value: s.slice(0, 96),
    sub: 'Click to edit',
    config: { text: s.slice(0, 240) },
  }, s);
}

function isTextCapableProvider(p, privacy) {
  if (!p || p.kind === 'scripted' || p.available === false || p.closed) return false;
  if (typeof p.draft !== 'function' && typeof p.plainChat !== 'function' && typeof p.catalogChat !== 'function') return false;
  if (privacy && !checkProviderPrivacyAllowed(p, privacy).allowed) return false;
  return true;
}

function pickWidgetProviders(providers, outboundOpts = {}) {
  const privacy = typeof outboundOpts?.getPrivacy === 'function' ? outboundOpts.getPrivacy() : outboundOpts?.privacy || null;
  const list = [];
  const pushUnique = (p) => {
    if (p && isTextCapableProvider(p, privacy) && !list.some(x => x.id === p.id)) list.push(p);
  };
  pushUnique(outboundOpts?.overseerProvider);
  const all = [...providers.values()].filter(p => isTextCapableProvider(p, privacy));
  // Prefer providers with direct draft() or plainChat() so we send a crisp system+user JSON request.
  for (const p of all.filter(p => typeof p.draft === 'function')) pushUnique(p);
  for (const p of all.filter(p => typeof p.plainChat === 'function')) pushUnique(p);
  for (const p of all.filter(p => p.baseUrl === veniceEndpoint && typeof p.catalogChat === 'function')) pushUnique(p);
  for (const p of all) pushUnique(p);
  return list.slice(0, 2);
}

async function callWidgetProvider(provider, systemPrompt, userPrompt, { maxTokens = 1600, signal, outboundOpts = {} } = {}) {
  const privacy = typeof outboundOpts?.getPrivacy === 'function' ? outboundOpts.getPrivacy() : outboundOpts?.privacy;
  const gate = checkProviderPrivacyAllowed(provider, privacy);
  if (!gate.allowed) throw Object.assign(fail(gate.message, 403), { code: gate.code });
  signal?.throwIfAborted();
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  const bound = Math.min(provider.maxOutputTokens || maxTokens, maxTokens);
  if (typeof provider.draft === 'function') {
    return provider.draft(messages, signal, bound, { temperature: 0.2 }, outboundOpts);
  }
  const choice = { ...provider, model: provider.model, maxOutputTokens: bound };
  if (typeof provider.plainChat === 'function') {
    return provider.plainChat(choice, messages, signal, { max_tokens: bound, temperature: 0.2 }, outboundOpts);
  }
  if (typeof provider.catalogChat === 'function' && provider.baseUrl === veniceEndpoint) {
    return provider.catalogChat(choice, { task: { objective: `${systemPrompt}\n\nUser widget request: ${userPrompt}`, persona: 'focused' }, history: [] }, signal, outboundOpts);
  }
  throw new Error('No compatible text method on provider');
}

function extractJsonObject(raw) {
  const cleaned = String(raw || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = cleaned.slice(start, end + 1);
    const parsed = JSON.parse(sliced);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }
  throw new Error('No valid JSON object in widget response');
}

const WIDGET_CONFIG_HINTS = {
  weather: '{"city":"user-provided city","unit":"F|C","forecastDays":3} — current modeled weather plus 1–14 daily forecasts. Never infer a user location.',
  crypto: '{"symbols":["BTC","ETH"]} — real live crypto prices & 24h change (1-3 ticker symbols).',
  stock: '{"symbols":["NVDA","SPY"]} — real live stock/ETF prices & day change (1-3 ticker symbols).',
  fx: '{"base":"USD","target":"EUR","amount":1} — real live currency exchange rate.',
  github_repo: '{"repo":"owner/name"} — real live GitHub repo stars, forks, open issues.',
  feed: '{"source":"hn","query":"optional topic","limit":3} — real live Hacker News stories (optional topic like "AI", "security", "Rust").',
  checklist: '{"items":[{"text":"Concrete actionable step","done":false},...]} — interactive clickable checkboxes (3-6 thoughtful domain items).',
  habit: '{"habit":"Gym","days":[]} — 7-day interactive habit streak tracker with clickable day dots.',
  pomodoro: '{"minutes":25} — countdown focus/sprint timer with progress bar.',
  stopwatch: '{"elapsedMs":0} — count-up elapsed stopwatch with lap & reset.',
  breathing: '{"phases":[{"label":"Inhale","seconds":4},{"label":"Hold","seconds":4},{"label":"Exhale","seconds":4},{"label":"Hold","seconds":4}]} — animated visual breathing pacer.',
  countdown: '{"targetIso":"YYYY-MM-DDT00:00:00Z"} — exact date calculated from today (Christmas = Dec 25).',
  world_clock: '{"zones":[{"label":"NYC","timeZone":"America/New_York"},{"label":"Tokyo","timeZone":"Asia/Tokyo"}]} — 1 to 3 live IANA timezones in one card.',
  counter: '{"count":0,"unit":"glasses","goal":8} — +/- tally tracker with progress bar when goal is set.',
  converter: '{"preset":"temp","fromUnit":"°F","toUnit":"°C","input":72} OR {"fromUnit":"km","toUnit":"mi","factor":0.621371,"input":10} — live interactive unit converter.',
  quote: '{"quotes":[{"text":"Short real quote <=90 chars","author":"Name"},...]} — 3-5 cycling quotes.',
  prompt_shortcut: '{"prompt":"complete actionable prompt"} — ONLY for AI/agent workflow launchers (e.g. code audit, !SMOKE, git diff review).',
  note: '{"text":"Pinned note text"} — editable pinned note (only if nothing more specialized fits).',
};

export async function generateHomeWidget(providers, body, outboundOpts = {}) {
  const rawPrompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (!rawPrompt || rawPrompt.length > 800) {
    throw fail('Widget idea must contain between 1 and 800 characters.');
  }
  const generationEpoch = dataCacheEpoch;
  const assertCurrent = () => {
    if (generationEpoch !== dataCacheEpoch) throw fail('Widget generation cancelled because the session was cleared.', 409);
  };
  const heuristic = fallbackWidgetFromPrompt(rawPrompt);
  const plan = planWidgetRequest(rawPrompt, heuristic, body?.answers);
  if (plan.status !== 'ready') return { ...plan, widget: null, fallback: false };
  const finalize = raw => {
    const matches = raw?.kind === plan.kind;
    const base = matches ? raw : { ...heuristic, kind: plan.kind };
    const config = { ...(matches ? raw.config : heuristic.kind === plan.kind ? heuristic.config : {}), ...plan.config };
    const widget = sanitizeWidgetSpec({ ...base, kind: plan.kind, config }, rawPrompt);
    // Initial live values are never supplied by the language model.
    if (LIVE_WIDGET_KINDS.has(widget.kind)) widget.value = 'Loading…';
    if (widget.kind === 'weather') { widget.title = `${widget.config.city} Weather`.slice(0, 40); widget.sub = widget.config.forecastDays > 1 ? `${widget.config.forecastDays}-day forecast` : 'Current conditions'; }
    return widget;
  };
  if (plan.fast) return { status: 'ready', widget: finalize(heuristic), model: 'built-in', fallback: false };
  const candidates = pickWidgetProviders(providers, outboundOpts);
  if (!candidates.length) {
    return { status: 'ready', widget: finalize(heuristic), model: 'local-fallback', fallback: true };
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  const systemPrompt = [
    `Configure one ${plan.kind} widget. Today is ${todayIso}. Preserve the validated fields in the request.`,
    `Return only JSON: {"status":"ready","title":"2–3 words","kind":"${plan.kind}","icon":"one glyph","value":"short display","sub":"short hint","config":{...}}`,
    `Config: ${WIDGET_CONFIG_HINTS[plan.kind]}`,
    WIDGET_CAPABILITY_INSTRUCTIONS,
  ].join('\n');
  const request = JSON.stringify({ request: rawPrompt, requiredConfig: plan.config });

  for (const provider of candidates) {
    const signal = AbortSignal.timeout(25000);
    try {
      assertCurrent();
      const result = await callWidgetProvider(provider, systemPrompt, request, {
        maxTokens: 1600,
        signal,
        outboundOpts,
      });
      assertCurrent();
      const currentPrivacy = typeof outboundOpts?.getPrivacy === 'function' ? outboundOpts.getPrivacy() : outboundOpts?.privacy;
      if (!checkProviderPrivacyAllowed(provider, currentPrivacy).allowed) continue;
      if (!result || result.type === 'error' || !result.text) continue;
      const parsed = extractJsonObject(result.text);
      if (parsed.status === 'needs_input' || parsed.status === 'unsupported') {
        return { status: parsed.status, widget: null, message: String(parsed.message || 'Please describe the missing requirement.').slice(0, 400), fallback: false };
      }
      if (!VALID_WIDGET_KINDS.has(parsed.kind)) continue;
      const widget = finalize(parsed);
      // Guardrail: if the LLM still tried to punt an obvious live-data request to prompt_shortcut/note, upgrade via smart parser.
      const low = rawPrompt.toLowerCase();
      if ((widget.kind === 'prompt_shortcut' || widget.kind === 'note')
        && /\b(weather|forecast|temperature|btc|bitcoin|eth|ethereum|crypto|stock|stocks|ticker|nvda|aapl|exchange rate|forex|hacker news|github\.com\/)\b/.test(low)) {
        const upgraded = fallbackWidgetFromPrompt(rawPrompt);
        if (LIVE_WIDGET_KINDS.has(upgraded.kind)) {
          return { status: 'ready', widget: finalize(upgraded), model: `${provider.label || provider.model || provider.id} (upgraded)`, fallback: false };
        }
      }
      return { status: 'ready', widget, model: provider.label || provider.model || provider.id, fallback: false };
    } catch {
      assertCurrent();
      // Try next candidate provider before local fallback.
    }
  }
  return { status: 'ready', widget: finalize(heuristic), model: 'local-fallback', fallback: true };
}

// ── Live Data Proxy (SSRF-safe, cached, privacy-aware) ─────────────────────
const dataCache = new Map();
let dataCacheEpoch = 0;
export function clearWidgetDataCache() { dataCache.clear(); dataCacheEpoch++; }
const MAX_CACHE_ENTRIES = 128;

function getCached(key) {
  const hit = dataCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    dataCache.delete(key);
    return null;
  }
  return hit.value;
}

function setCached(key, value, ttlMs) {
  if (dataCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = dataCache.keys().next().value;
    if (oldest !== undefined) dataCache.delete(oldest);
  }
  dataCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function widgetPrivacyBlocked(outboundOpts) {
  const privacy = typeof outboundOpts?.getPrivacy === 'function' ? outboundOpts.getPrivacy() : outboundOpts?.privacy;
  return networkLocked(privacy)
    || privacy?.mode === 'local_only' || privacy?.settings?.mode === 'local_only';
}

async function fetchJson(url, { timeoutMs = 8000, headers = {}, assertAllowed = () => {}, signal } = {}) {
  assertAllowed();
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': `G0DC0D3-Widget/${APP_VERSION}`, Accept: 'application/json', ...headers },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  assertAllowed();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  assertAllowed();
  return data;
}

const finiteWidgetNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));

async function fetchWeatherData(config, request, assertAllowed) {
  const city = cleanCityName(config?.city || '');
  if (!city) throw fail('Choose a city before requesting weather data.');
  const unit = String(config?.unit || 'F').toUpperCase() === 'C' ? 'C' : 'F';
  const forecastDays = Math.min(14, Math.max(1, Math.round(Number(config?.forecastDays ?? config?.forecast_days) || 1)));
  const cacheKey = `weather:${city.toLowerCase()}:${unit}:${forecastDays}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const geo = await request(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=5&language=en&format=json`);
  let loc = Array.isArray(geo?.results) ? geo.results[0] : null;
  if (!loc && city.includes(' ')) {
    // Handle "Austin Texas" or "Portland Oregon" without comma by geocoding the city part and matching admin1/country
    const parts = city.split(/[,\s]+/).filter(Boolean);
    const tail = parts.slice(1).join(' ').toLowerCase();
    const head = parts[0];
    const geo2 = await request(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(head)}&count=8&language=en&format=json`);
    const list = Array.isArray(geo2?.results) ? geo2.results : [];
    loc = list.find(r => {
      const hay = `${r.admin1 || ''} ${r.country || ''} ${r.country_code || ''}`.toLowerCase();
      return tail && hay.includes(tail);
    }) || list[0] || null;
  }
  if (!loc || !Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) {
    throw fail(`City "${city}" not found. Click the city name to try another location.`, 404);
  }
  const tempUnit = unit === 'C' ? 'celsius' : 'fahrenheit';
  const windUnit = unit === 'C' ? 'kmh' : 'mph';
  const wx = await request(
    `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}`
    + `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day`
    + `&daily=temperature_2m_max,temperature_2m_min,weather_code&temperature_unit=${tempUnit}&wind_speed_unit=${windUnit}&timezone=auto&forecast_days=${forecastDays}`
  );
  const cur = wx?.current || {};
  const daily = wx?.daily || {};
  const wmo = finiteWidgetNumber(cur.weather_code) ? WMO_CODES[Number(cur.weather_code)] || ['?', 'Unavailable'] : ['?', 'Unavailable'];
  const icon = (Number(cur.weather_code) === 0 && cur.is_day === 0) ? '☾' : wmo[0];
  const dailyDates = Array.isArray(daily.time) ? daily.time : [];
  const forecast = forecastDays > 1
    ? dailyDates.slice(0, forecastDays).map((date, idx) => {
        const dayWmo = finiteWidgetNumber(daily.weather_code?.[idx]) ? WMO_CODES[Number(daily.weather_code[idx])] || ['?', 'Unavailable'] : ['?', 'Unavailable'];
        return {
          date,
          icon: dayWmo[0],
          condition: dayWmo[1],
          high: finiteWidgetNumber(daily.temperature_2m_max?.[idx]) ? Math.round(Number(daily.temperature_2m_max[idx])) : null,
          low: finiteWidgetNumber(daily.temperature_2m_min?.[idx]) ? Math.round(Number(daily.temperature_2m_min[idx])) : null,
        };
      })
    : undefined;
  const result = {
    city: loc.name || city,
    region: loc.admin1 || loc.country_code || '',
    temp: finiteWidgetNumber(cur.temperature_2m) ? Math.round(Number(cur.temperature_2m)) : null,
    feelsLike: finiteWidgetNumber(cur.apparent_temperature ?? cur.temperature_2m) ? Math.round(Number(cur.apparent_temperature ?? cur.temperature_2m)) : null,
    unit,
    icon,
    condition: wmo[1],
    high: finiteWidgetNumber(daily.temperature_2m_max?.[0]) ? Math.round(Number(daily.temperature_2m_max[0])) : null,
    low: finiteWidgetNumber(daily.temperature_2m_min?.[0]) ? Math.round(Number(daily.temperature_2m_min[0])) : null,
    humidity: finiteWidgetNumber(cur.relative_humidity_2m) ? Math.round(Number(cur.relative_humidity_2m)) : null,
    wind: finiteWidgetNumber(cur.wind_speed_10m) ? Math.round(Number(cur.wind_speed_10m)) : null,
    windUnit: unit === 'C' ? 'km/h' : 'mph',
    forecastDays,
    ...(forecast ? { forecast } : {}),
    updatedAt: new Date().toISOString(),
  };
  assertAllowed();
  setCached(cacheKey, result, 5 * 60 * 1000);
  return result;
}

async function fetchCryptoData(config, request, assertAllowed) {
  const raw = Array.isArray(config?.symbols) ? config.symbols : ['BTC'];
  const symbols = [...new Set(raw.map(normalizeCryptoSymbol).filter(Boolean))].slice(0, 3);
  if (!symbols.length) throw fail('At least one crypto symbol is required.');
  const cacheKey = `crypto:${symbols.join(',')}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const idPairs = symbols.map(sym => [sym, CRYPTO_ID_MAP[sym] || sym.toLowerCase()]);
  let quotes = [];
  try {
    const ids = idPairs.map(([, id]) => id).join(',');
    const cg = await request(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd&include_24hr_change=true`);
    for (const [sym, id] of idPairs) {
      const row = cg?.[id];
      if (row && finiteWidgetNumber(row.usd)) {
        quotes.push({
          symbol: sym,
          price: Number(row.usd),
          change24h: finiteWidgetNumber(row.usd_24h_change) ? Number(row.usd_24h_change) : null,
        });
      }
    }
  } catch {
    // Fallback to Coinbase spot API per symbol
  }
  const missing = symbols.filter(sym => !quotes.some(q => q.symbol === sym));
  for (const sym of missing) {
    try {
      const cb = await request(`https://api.coinbase.com/v2/prices/${encodeURIComponent(sym)}-USD/spot`, { timeoutMs: 5000 });
      const amt = Number(cb?.data?.amount);
      if (finiteWidgetNumber(cb?.data?.amount)) quotes.push({ symbol: sym, price: amt, change24h: null });
    } catch {}
  }
  if (!quotes.length) throw fail(`Could not fetch live crypto prices for ${symbols.join(', ')}.`, 502);
  const result = { quotes, updatedAt: new Date().toISOString() };
  assertAllowed();
  setCached(cacheKey, result, 60 * 1000);
  return result;
}

async function fetchStockData(config, request, assertAllowed) {
  const raw = Array.isArray(config?.symbols) ? config.symbols : ['SPY'];
  const symbols = [...new Set(raw.map(normalizeStockSymbol).filter(Boolean))].slice(0, 3);
  if (!symbols.length) throw fail('At least one stock ticker is required.');
  const cacheKey = `stock:${symbols.join(',')}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const quotes = [];
  for (const sym of symbols) {
    try {
      const yf = await request(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=2d`, { timeoutMs: 6000 });
      const meta = yf?.chart?.result?.[0]?.meta;
      const price = Number(meta?.regularMarketPrice);
      const prev = Number(meta?.chartPreviousClose ?? meta?.previousClose);
      if (finiteWidgetNumber(meta?.regularMarketPrice)) {
        const changePct = (finiteWidgetNumber(meta?.chartPreviousClose ?? meta?.previousClose) && prev > 0) ? ((price - prev) / prev) * 100 : null;
        quotes.push({ symbol: sym, price, changePct, currency: typeof meta?.currency === 'string' ? meta.currency.slice(0, 8) : '' });
      }
    } catch {}
  }
  if (!quotes.length) throw fail(`Could not fetch live stock quote for ${symbols.join(', ')}.`, 502);
  const result = { quotes, updatedAt: new Date().toISOString() };
  assertAllowed();
  setCached(cacheKey, result, 60 * 1000);
  return result;
}

async function fetchFxData(config, request, assertAllowed) {
  const rawBase = String(config?.base ?? 'USD').trim().toUpperCase();
  const rawTarget = String(config?.target ?? (rawBase === 'EUR' ? 'USD' : 'EUR')).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(rawBase) || !/^[A-Z]{3}$/.test(rawTarget)) {
    throw fail('Provide valid 3-letter ISO currency codes (e.g. USD, EUR).', 400);
  }
  const base = rawBase;
  const target = rawTarget;
  const amount = finiteWidgetNumber(config?.amount) && Number(config.amount) >= 0 ? Number(config.amount) : 1;
  if (base === target) return { base, target, rate: 1, amount, converted: amount, updatedAt: new Date().toISOString() };
  const cacheKey = `fx:${base}:${target}`;
  let rateObj = getCached(cacheKey);
  if (!rateObj) {
    let rate = null;
    try {
      const fr = await request(`https://api.frankfurter.app/latest?from=${base}&to=${target}`, { timeoutMs: 6000 });
      if (finiteWidgetNumber(fr?.rates?.[target])) rate = Number(fr.rates[target]);
    } catch {}
    if (rate === null) {
      const er = await request(`https://open.er-api.com/v6/latest/${base}`, { timeoutMs: 6000 });
      if (finiteWidgetNumber(er?.rates?.[target])) rate = Number(er.rates[target]);
    }
    if (rate === null) throw fail(`Could not fetch live FX rate for ${base}/${target}.`, 502);
    rateObj = { base, target, rate, updatedAt: new Date().toISOString() };
    assertAllowed();
    setCached(cacheKey, rateObj, 10 * 60 * 1000);
  }
  return { ...rateObj, amount, converted: rateObj.rate * amount };
}

async function fetchGithubRepoData(config, request, assertAllowed) {
  const repo = normalizeRepoSlug(config?.repo || '');
  if (!repo) throw fail('Provide a valid GitHub repo slug like owner/repo.');
  const cacheKey = `gh:${repo.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await request(`https://api.github.com/repos/${repo}`, {
    timeoutMs: 7000,
    headers: { Accept: 'application/vnd.github+json' },
  });
  const result = {
    repo: data.full_name || repo,
    stars: Number(data.stargazers_count || 0),
    forks: Number(data.forks_count || 0),
    issues: Number(data.open_issues_count || 0),
    language: data.language || '',
    pushedAt: data.pushed_at || '',
    url: data.html_url || `https://github.com/${repo}`,
    updatedAt: new Date().toISOString(),
  };
  assertAllowed();
  setCached(cacheKey, result, 5 * 60 * 1000);
  return result;
}

async function fetchFeedData(config, request, assertAllowed) {
  const query = String(config?.query || '').replace(/[<>"'`]/g, '').trim().slice(0, 60);
  const limit = Math.max(1, Math.min(4, Number(config?.limit) || 3));
  const cacheKey = `hn:${query.toLowerCase()}:${limit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  let hits = [];
  if (query) {
    const res = await request(`https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=story&numericFilters=points>25&hitsPerPage=${limit + 2}`, { timeoutMs: 7000 });
    hits = Array.isArray(res?.hits) ? res.hits : [];
    if (hits.length < limit) {
      const res2 = await request(`https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=${limit + 2}`, { timeoutMs: 7000 });
      if (Array.isArray(res2?.hits) && res2.hits.length > hits.length) hits = res2.hits;
    }
  } else {
    const res = await request(`https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${limit + 2}`, { timeoutMs: 7000 });
    hits = Array.isArray(res?.hits) ? res.hits : [];
  }
  const items = hits
    .filter(h => h && typeof h.title === 'string' && h.title.trim())
    .slice(0, limit)
    .map(h => ({
      title: h.title.trim().slice(0, 88),
      points: Number(h.points || 0),
      url: typeof h.url === 'string' && /^https?:\/\//i.test(h.url)
        ? h.url
        : `https://news.ycombinator.com/item?id=${encodeURIComponent(String(h.objectID || ''))}`,
    }));
  const result = { source: 'Hacker News', query, items, updatedAt: new Date().toISOString() };
  assertAllowed();
  setCached(cacheKey, result, 3 * 60 * 1000);
  return result;
}

export async function fetchWidgetData(body, outboundOpts = {}) {
  const kind = String(body?.kind || '').trim();
  const config = body?.config && typeof body.config === 'object' ? body.config : {};
  if (!LIVE_WIDGET_KINDS.has(kind)) {
    throw fail(`Widget kind "${kind || 'unknown'}" does not use live data.`, 400);
  }
  const cacheEpoch = dataCacheEpoch;
  const blocked = () => ({ ok: false, blocked: true, code: 'PRIVACY_LOCAL_ONLY', error: 'Local-Only privacy mode blocks live web feeds.' });
  const assertAllowed = () => {
    if (cacheEpoch !== dataCacheEpoch) throw new Error('Widget refresh cancelled because the session was cleared.');
    if (widgetPrivacyBlocked(outboundOpts)) throw Object.assign(new Error(blocked().error), { code: 'PRIVACY_LOCAL_ONLY' });
    outboundOpts.signal?.throwIfAborted();
  };
  if (widgetPrivacyBlocked(outboundOpts)) return blocked();
  const request = (url, options = {}) => fetchJson(url, { ...options, assertAllowed, signal: outboundOpts.signal });
  if (body?.forceRefresh) {
    // Allow explicit manual refresh to bypass cache for this specific key prefix
    for (const k of [...dataCache.keys()]) {
      if (k.startsWith(`${kind}:`) || (kind === 'github_repo' && k.startsWith('gh:')) || (kind === 'feed' && k.startsWith('hn:'))) {
        dataCache.delete(k);
      }
    }
  }
  try {
    assertAllowed();
    let data;
    if (kind === 'weather') data = await fetchWeatherData(config, request, assertAllowed);
    else if (kind === 'crypto') data = await fetchCryptoData(config, request, assertAllowed);
    else if (kind === 'stock') data = await fetchStockData(config, request, assertAllowed);
    else if (kind === 'fx') data = await fetchFxData(config, request, assertAllowed);
    else if (kind === 'github_repo') data = await fetchGithubRepoData(config, request, assertAllowed);
    else if (kind === 'feed') data = await fetchFeedData(config, request, assertAllowed);
    assertAllowed();
    return { ok: true, kind, data };
  } catch (err) {
    if (err?.code === 'PRIVACY_LOCAL_ONLY' || widgetPrivacyBlocked(outboundOpts)) return blocked();
    return {
      ok: false,
      error: err?.message || `Could not refresh ${kind} data.`,
    };
  }
}
