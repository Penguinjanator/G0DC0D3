import { APP_VERSION } from './version.mjs';
import { todayLine } from './local-date.mjs';
import { randomUUID } from 'node:crypto';
import { planWidgetRequest, parseDurationSeconds, parseWidgetNumber, WIDGET_CAPABILITY_INSTRUCTIONS } from './widget-contract.mjs';
import {
  VERIFIED_COINS, SOURCED_QUOTES, normalizeCryptoSymbol, resolveCoin, cryptoSymbolsIn, stockSymbolsIn, previousClose, isCurrency, currencyPairIn,
  placeReadings, pickPlace, placeLabel, zonesIn, countdownDateIn, exactConversion, finiteOrNull, positiveOrNull, countOrNull, isoFromUnix, isoFromLocal, oldestTime,
} from './widget-truth.mjs';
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

function normalizeStockSymbol(raw) {
  const up = String(raw || '').toUpperCase().replace(/[^A-Z0-9.^=-]/g, '').slice(0, 10);
  return /^[A-Z0-9^][A-Z0-9.^=-]{0,9}$/.test(up) ? up : '';
}

function normalizeCurrency(raw) {
  const code = String(raw || '').trim().toUpperCase();
  return isCurrency(code) ? code : '';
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
    // An unusable subject stays empty. The live adapters then say what is missing
    // instead of reporting on a default the user never chose.
    const city = cleanCityName(cfg.city || '');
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
      : typeof cfg.symbol === 'string' ? [cfg.symbol] : [];
    const symbols = [...new Set(rawSyms.map(normalizeCryptoSymbol).filter(Boolean))].slice(0, 3);
    config.symbols = symbols;
    if (!value) value = 'Loading…';
    if (!sub) sub = `${config.symbols.join(' · ')} live`;
  } else if (kind === 'stock') {
    const rawSyms = Array.isArray(cfg.symbols)
      ? cfg.symbols
      : typeof cfg.symbol === 'string' ? [cfg.symbol] : [];
    const symbols = [...new Set(rawSyms.map(normalizeStockSymbol).filter(Boolean))].slice(0, 3);
    config.symbols = symbols;
    if (!value) value = 'Loading…';
    if (!sub) sub = `${config.symbols.join(' · ')} market`;
  } else if (kind === 'fx') {
    config.base = normalizeCurrency(cfg.base || cfg.from);
    config.target = normalizeCurrency(cfg.target || cfg.to);
    const amt = parseWidgetNumber(cfg.amount);
    config.amount = Number.isFinite(amt) && amt >= 0 && amt <= 1e9 ? amt : 1;
    if (!value) value = 'Loading…';
    if (!sub) sub = `${config.base} → ${config.target} daily rate`;
  } else if (kind === 'github_repo') {
    const repo = normalizeRepoSlug(cfg.repo);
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
    config.targetIso = Number.isFinite(ts) ? new Date(ts).toISOString() : '';
    if (!sub) sub = config.targetIso.slice(0, 10) || 'No target date set';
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
      // Defined unit sizes beat any supplied factor. An unknown pair keeps its own
      // factor; with none, use a complete km → mi card, never a borrowed number.
      const factor = Number(cfg.factor);
      const pair = exactConversion(cfg.fromUnit, cfg.toUnit)
        || (cfg.fromUnit && cfg.toUnit && Number.isFinite(factor) && factor > 0 && factor < 1e9
          ? { fromUnit: String(cfg.fromUnit).trim().slice(0, 10), toUnit: String(cfg.toUnit).trim().slice(0, 10), factor }
          : exactConversion('km', 'mi'));
      Object.assign(config, pair);
      const offset = Number(cfg.offset);
      config.offset = Number.isFinite(offset) && !exactConversion(config.fromUnit, config.toUnit) ? offset : 0;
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
      if (cfg.unverified === true) config.unverified = true;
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
    const knownHit = zonesIn(s).find(({ label }) => label !== 'UTC' && label !== 'GMT');
    const city = cleanCityName(cityMatch?.[1] || knownHit?.label || '');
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
      title: city ? `${city.slice(0, 24)} Weather` : 'Weather',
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
  const fxPair = currencyPairIn(s);
  if (fxPair || /\b(exchange rate|forex|fx rate|currency rate)\b/.test(low)) {
    const { base = '', target = '' } = fxPair || {};
    const fxAmtMatch = s.match(/(?<![\d.,])(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|-?\.\d+)\s*[A-Z]{3}\b/i);
    const parsedAmt = fxAmtMatch ? parseWidgetNumber(fxAmtMatch[1]) : 1;
    const amount = Number.isFinite(parsedAmt) && parsedAmt >= 0 && parsedAmt <= 1e9 ? parsedAmt : 1;
    return sanitizeWidgetSpec({
      kind: 'fx',
      title: fxPair ? `${base} / ${target}` : 'Exchange Rate',
      icon: '⇄',
      value: 'Loading…',
      sub: 'Daily FX rate',
      config: { base, target, amount },
    }, s);
  }

  // 4. Live Crypto tracker ("COIN stock" is the exchange's share, not a coin)
  if (/\b(btc|bitcoin|eth|ethereum|sol|solana|doge|dogecoin|xrp|crypto|cryptocurrency|coin|token|ada|avax|sui|tao|xmr|zec|hype|pepe)\b/.test(low)
    && !(/\b(?:stocks?|share price|etf)\b/.test(low) && !/\b(?:crypto|cryptocurrency|token)\b/.test(low) && stockSymbolsIn(s).length)) {
    const symbols = cryptoSymbolsIn(s).slice(0, 3);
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
    const finalSyms = stockSymbolsIn(s).slice(0, 3);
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
          ? { fromUnit: 'lb', toUnit: 'kg', input: explicitNum ?? 100 }
          : { fromUnit: 'kg', toUnit: 'lb', input: explicitNum ?? 10 },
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
          ? { fromUnit: 'rem', toUnit: 'px', input: explicitNum ?? 1 }
          : { fromUnit: 'px', toUnit: 'rem', input: explicitNum ?? 16 },
      }, s);
    }
    const miToKm = /\b(mi|miles?)\s+to\s+(km|kilometers?)\b/.test(low);
    return sanitizeWidgetSpec({
      kind: 'converter',
      title: 'Distance',
      icon: '⇌',
      sub: miToKm ? 'mi ⇄ km' : 'km ⇄ mi',
      config: miToKm
        ? { fromUnit: 'mi', toUnit: 'km', input: explicitNum ?? 5 }
        : { fromUnit: 'km', toUnit: 'mi', input: explicitNum ?? 10 },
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
      value: SOURCED_QUOTES[0].text,
      sub: `${SOURCED_QUOTES[0].author} · next`,
      config: { quotes: SOURCED_QUOTES },
    }, s);
  }

  // 14. Countdowns & deadlines
  if (/\b(countdown|days until|launch|deadline|new year|christmas|xmas)\b/.test(low) || /\bin\s+\d{1,3}\s+days?\b/.test(low)) {
    const yearMatch = low.match(/\buntil\s+(20\d{2})\b/);
    const targetIso = countdownDateIn(s)?.toISOString() || '';
    const label = /\b(christmas|xmas)\b/.test(low) ? 'Christmas'
      : low.includes('new year') ? 'New Year'
        : yearMatch ? yearMatch[1]
          : titleCase(s.replace(/\b(\d{4}-\d{2}-\d{2}|countdown|to|my|days until|in \d+ days?|build|make|create|a|widget)\b/gi, '').replace(/\s+/g, ' ').trim()).slice(0, 28) || 'Countdown';
    return sanitizeWidgetSpec({
      kind: 'countdown',
      title: label,
      icon: '⌛',
      value: '…',
      sub: targetIso.slice(0, 10),
      config: { targetIso },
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
  const matchedZones = zonesIn(s);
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
  crypto: '{"symbols":["BTC","ETH"]} — current crypto prices & 24h change (1-3 ticker symbols).',
  stock: '{"symbols":["NVDA","SPY"]} — real live stock/ETF prices & day change (1-3 ticker symbols).',
  fx: '{"base":"USD","target":"EUR","amount":1} — daily reference exchange rate.',
  github_repo: '{"repo":"owner/name"} — real live GitHub repo stars, forks, open issues + pull requests.',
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
  quote: '{"quotes":[{"text":"Short real quote <=90 chars","author":"Name"},...]} — 3-5 cycling quotes. Only quotes you are certain of; name the work.',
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
    // Model-written attributions cannot be checked here, so the card says so.
    if (widget.kind === 'quote' && matches && raw !== heuristic) widget.config.unverified = true;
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
  const today = todayLine();
  const systemPrompt = [
    `Configure one ${plan.kind} widget. Today is ${today}. Preserve the validated fields in the request.`,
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
// Every result says where it came from (`source`), when the provider says it was
// true (`asOf`, null when unstated), when it was fetched (`updatedAt`), and what
// is absent (`missing`). Nothing here substitutes a default for a missing answer.
const dataCache = new Map();
const lastGood = new Map();
let dataCacheEpoch = 0;
export function clearWidgetDataCache() { dataCache.clear(); lastGood.clear(); dataCacheEpoch++; }
const MAX_CACHE_ENTRIES = 128;
const MINUTE = 60 * 1000, HOUR = 60 * MINUTE;

function getCached(key) {
  const hit = dataCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    dataCache.delete(key);
    return null;
  }
  return hit.value;
}

function setBounded(map, key, value) {
  if (!map.has(key) && map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
function setCached(key, value, ttlMs) {
  setBounded(dataCache, key, { value, expiresAt: Date.now() + ttlMs });
}

function widgetPrivacyBlocked(outboundOpts) {
  const privacy = typeof outboundOpts?.getPrivacy === 'function' ? outboundOpts.getPrivacy() : outboundOpts?.privacy;
  return networkLocked(privacy)
    || privacy?.mode === 'local_only' || privacy?.settings?.mode === 'local_only';
}

// "Transient" means the provider could not answer, as opposed to answering "no such thing".
const transient = (message, status = 502) => Object.assign(fail(message, status), { transient: true });

async function fetchJson(url, { timeoutMs = 8000, headers = {}, assertAllowed = () => {}, signal, followTo = null } = {}) {
  assertAllowed();
  const host = new URL(url).hostname;
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': `G0DC0D3-Widget/${APP_VERSION}`, Accept: 'application/json', ...headers },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      redirect: followTo ? 'manual' : 'error',
    });
  } catch {
    assertAllowed();
    throw transient(`${host} could not be reached.`);
  }
  assertAllowed();
  if (followTo && [301, 302, 307, 308].includes(res.status)) {
    // One hop, and only to an address shape the caller vetted.
    const location = String(res.headers.get('location') || '');
    if (!followTo.test(location)) throw fail(`${host} redirected somewhere unexpected.`, 502);
    return fetchJson(location, { timeoutMs, headers, assertAllowed, signal });
  }
  if (!res.ok) {
    const limited = res.status === 429 || (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0');
    const message = limited ? `${host} is rate-limiting requests. Try again later.` : `${host} returned HTTP ${res.status}.`;
    throw limited || res.status >= 500 ? transient(message, res.status) : fail(message, res.status);
  }
  let data;
  try { data = await res.json(); } catch {
    assertAllowed();
    throw transient(`${host} sent an unreadable response.`);
  }
  assertAllowed();
  return data;
}

/**
 * Serve a fresh cached value, else load. If the provider is down, the last real
 * answer may be shown for `keepMs`, always marked stale and with its own times.
 */
async function loadLive(key, { ttlMs, keepMs }, assertAllowed, load) {
  const cached = getCached(key);
  if (cached) return cached;
  try {
    const result = { ...await load(), updatedAt: new Date().toISOString() };
    assertAllowed();
    setCached(key, result, ttlMs);
    setBounded(lastGood, key, { value: result, at: Date.now() });
    return result;
  } catch (err) {
    assertAllowed();
    const previous = lastGood.get(key);
    if (err?.transient && previous && Date.now() - previous.at <= keepMs) return { ...previous.value, stale: true, staleReason: err.message };
    throw err;
  }
}

/** Load up to three symbols. One bad symbol is reported beside the good ones, not dropped. */
async function loadQuotes(symbols, assertAllowed, loadOne) {
  const quotes = [], missing = [];
  let anyTransient = false;
  for (const symbol of symbols) {
    try { quotes.push({ symbol, ...await loadOne(symbol) }); }
    catch (err) {
      assertAllowed();
      anyTransient ||= Boolean(err?.transient);
      missing.push({ symbol, reason: err?.message || 'No quote available.' });
    }
  }
  if (!quotes.length) {
    const message = missing.map(({ symbol, reason }) => `${symbol}: ${reason}`).join(' ');
    throw anyTransient ? transient(message) : fail(message, 404);
  }
  return { quotes, missing, source: [...new Set(quotes.map(quote => quote.source))].join(' + '), asOf: oldestTime(quotes.map(quote => quote.asOf)) };
}
const olderThan = (iso, ms) => iso !== null && Date.now() - Date.parse(iso) > ms;
const rounded = value => { const number = finiteOrNull(value); return number === null ? null : Math.round(number); };

async function fetchWeatherData(config, request, assertAllowed) {
  const city = cleanCityName(config?.city || '');
  if (!city) throw fail('Choose a city before requesting weather data.');
  const unit = String(config?.unit || 'F').toUpperCase() === 'C' ? 'C' : 'F';
  const forecastDays = Math.min(14, Math.max(1, Math.round(Number(config?.forecastDays ?? config?.forecast_days) || 1)));
  return loadLive(`weather:${city.toLowerCase()}:${unit}:${forecastDays}`, { ttlMs: 5 * MINUTE, keepMs: 2 * HOUR }, assertAllowed, async () => {
    let loc = null, alternatives = [], elsewhere = [], reading = null;
    for (reading of placeReadings(city)) {
      const geo = await request(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(reading.name)}&count=10&language=en&format=json`);
      const picked = pickPlace(geo?.results, reading);
      if (picked.place) { loc = picked.place; alternatives = picked.alternatives; break; }
      if (!elsewhere.length) elsewhere = picked.alternatives;
    }
    if (!loc) {
      throw fail(elsewhere.length
        ? `No match for "${city}". Similar places: ${elsewhere.join('; ')}. Click the city name to choose one.`
        : `City "${city}" not found. Click the city name to try another location.`, 404);
    }
    const tempUnit = unit === 'C' ? 'celsius' : 'fahrenheit';
    const windUnit = unit === 'C' ? 'kmh' : 'mph';
    const wx = await request(
      `https://api.open-meteo.com/v1/forecast?latitude=${Number(loc.latitude)}&longitude=${Number(loc.longitude)}`
      + `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day`
      + `&daily=temperature_2m_max,temperature_2m_min,weather_code&temperature_unit=${tempUnit}&wind_speed_unit=${windUnit}&timezone=auto&forecast_days=${forecastDays}`
    );
    const cur = wx?.current || {};
    const daily = wx?.daily || {};
    const describe = code => (finiteOrNull(code) !== null && WMO_CODES[Number(code)]) || ['?', 'Unavailable'];
    const [glyph, condition] = describe(cur.weather_code);
    const dailyDates = Array.isArray(daily.time) ? daily.time : [];
    if (finiteOrNull(cur.temperature_2m) === null && !dailyDates.length) throw transient('Open-Meteo returned no weather for this place.');
    const forecast = forecastDays > 1
      ? dailyDates.slice(0, forecastDays).map((date, idx) => {
          const [dayIcon, dayCondition] = describe(daily.weather_code?.[idx]);
          return { date, icon: dayIcon, condition: dayCondition, high: rounded(daily.temperature_2m_max?.[idx]), low: rounded(daily.temperature_2m_min?.[idx]) };
        })
      : undefined;
    return {
      city: loc.name || city,
      region: loc.admin1 || loc.country_code || '',
      country: loc.country || loc.country_code || '',
      place: placeLabel(loc),
      timeZone: typeof wx?.timezone === 'string' ? wx.timezone.slice(0, 48) : '',
      temp: rounded(cur.temperature_2m),
      feelsLike: rounded(cur.apparent_temperature),
      unit,
      icon: Number(cur.weather_code) === 0 && cur.is_day === 0 ? '☾' : glyph,
      condition,
      high: rounded(daily.temperature_2m_max?.[0]),
      low: rounded(daily.temperature_2m_min?.[0]),
      humidity: rounded(cur.relative_humidity_2m),
      wind: rounded(cur.wind_speed_10m),
      windUnit: unit === 'C' ? 'km/h' : 'mph',
      forecastDays,
      ...(forecast ? { forecast } : {}),
      source: 'Open-Meteo model',
      asOf: isoFromLocal(cur.time, wx?.utc_offset_seconds),
      ...(alternatives.length ? { notice: `Similar places: ${alternatives.join('; ')}. Click the city to change it.` } : {}),
    };
  });
}

async function fetchCryptoData(config, request, assertAllowed) {
  const raw = Array.isArray(config?.symbols) ? config.symbols : [];
  const symbols = [...new Set(raw.map(normalizeCryptoSymbol).filter(Boolean))].slice(0, 3);
  if (!symbols.length) throw fail('At least one crypto symbol is required.');
  return loadLive(`crypto:${symbols.join(',')}`, { ttlMs: MINUTE, keepMs: 15 * MINUTE }, assertAllowed, async () => {
    const coins = new Map(), problems = new Map();
    for (const symbol of symbols) {
      if (Object.hasOwn(VERIFIED_COINS, symbol)) {
        const [id, name] = VERIFIED_COINS[symbol];
        coins.set(symbol, { id, name, ticker: symbol });
        continue;
      }
      const known = getCached(`coin-id:${symbol}`);
      if (known) { coins.set(symbol, known); continue; }
      try {
        const found = await request(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(symbol)}`);
        const match = resolveCoin(found?.coins, symbol);
        if (match.status === 'resolved') {
          coins.set(symbol, match);
          setCached(`coin-id:${symbol}`, match, 24 * HOUR);
        } else if (match.status === 'ambiguous') {
          problems.set(symbol, fail(`Several coins use this ticker: ${match.names.join(', ')}. Use the full coin name.`, 409));
        } else problems.set(symbol, fail('No coin with this exact ticker or name.', 404));
      } catch (err) { assertAllowed(); problems.set(symbol, err); }
    }
    let prices = {}, priceError = null;
    if (coins.size) {
      const ids = [...new Set([...coins.values()].map(coin => coin.id))].join(',');
      try { prices = await request(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`); }
      catch (err) { assertAllowed(); priceError = err; }
    }
    return loadQuotes(symbols, assertAllowed, async symbol => {
      const coin = coins.get(symbol), row = coin && prices?.[coin.id];
      const price = positiveOrNull(row?.usd);
      if (price !== null) {
        const asOf = isoFromUnix(row.last_updated_at);
        return {
          name: coin.name, price, change24h: finiteOrNull(row.usd_24h_change), source: 'CoinGecko', asOf,
          ...(olderThan(asOf, HOUR) ? { note: 'Not traded recently' } : {}),
        };
      }
      const problem = problems.get(symbol) || priceError || fail('CoinGecko has no current price for this coin.', 404);
      // Another exchange cannot settle which of several coins was meant.
      if (problem.status === 409) throw problem;
      const ticker = coin?.ticker || symbol;
      let spot;
      try { spot = (await request(`https://api.coinbase.com/v2/prices/${encodeURIComponent(ticker)}-USD/spot`, { timeoutMs: 5000 }))?.data; }
      catch { assertAllowed(); throw problem; }
      const amount = positiveOrNull(spot?.amount);
      const samePair = (!spot?.base || spot.base === ticker) && (!spot?.currency || spot.currency === 'USD');
      if (amount === null || !samePair) throw problem;
      return { name: coin?.name || '', price: amount, change24h: null, source: 'Coinbase spot', asOf: null };
    });
  });
}

async function fetchStockData(config, request, assertAllowed) {
  const raw = Array.isArray(config?.symbols) ? config.symbols : [];
  const symbols = [...new Set(raw.map(normalizeStockSymbol).filter(Boolean))].slice(0, 3);
  if (!symbols.length) throw fail('At least one stock ticker is required.');
  return loadLive(`stock:${symbols.join(',')}`, { ttlMs: MINUTE, keepMs: 15 * MINUTE }, assertAllowed, () => loadQuotes(symbols, assertAllowed, async symbol => {
    // Yahoo writes US share classes with a dash (BRK.B → BRK-B); longer suffixes are exchanges.
    const query = symbol.replace(/^([A-Z]{1,4})\.([AB])$/, '$1-$2');
    let chart;
    try { chart = (await request(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(query)}?interval=1d&range=5d`, { timeoutMs: 6000 }))?.chart?.result?.[0]; }
    catch (err) { throw err?.status === 404 ? fail('No listing with this ticker.', 404) : err; }
    const meta = chart?.meta || {};
    if (typeof meta.symbol === 'string' && meta.symbol.toUpperCase() !== query) throw fail(`Yahoo answered for ${meta.symbol.slice(0, 12)} instead.`, 502);
    const price = positiveOrNull(meta.regularMarketPrice);
    if (price === null) throw fail('No current price for this ticker.', 404);
    const previous = previousClose(chart), asOf = isoFromUnix(meta.regularMarketTime);
    const open = positiveOrNull(meta.currentTradingPeriod?.regular?.start), close = positiveOrNull(meta.currentTradingPeriod?.regular?.end);
    const now = Date.now() / 1000;
    return {
      name: String(meta.shortName || meta.longName || '').slice(0, 60),
      price,
      changePct: previous === null ? null : ((price - previous) / previous) * 100,
      currency: typeof meta.currency === 'string' ? meta.currency.slice(0, 8) : '',
      marketOpen: open === null || close === null ? null : now >= open && now < close,
      source: 'Yahoo Finance',
      asOf,
      // Long weekends reach four days; beyond that the listing itself has stopped.
      ...(olderThan(asOf, 5 * 24 * HOUR) ? { note: 'Not traded recently' } : {}),
    };
  }));
}

async function fetchFxData(config, request, assertAllowed) {
  const base = String(config?.base ?? '').trim().toUpperCase();
  const target = String(config?.target ?? '').trim().toUpperCase();
  if (!isCurrency(base) || !isCurrency(target)) {
    throw fail('Provide valid 3-letter ISO currency codes (e.g. USD, EUR).', 400);
  }
  const amount = finiteOrNull(config?.amount) !== null && Number(config.amount) >= 0 ? Number(config.amount) : 1;
  if (base === target) return { base, target, rate: 1, amount, converted: amount, source: 'Same currency', asOf: null, updatedAt: new Date().toISOString() };
  const rateObj = await loadLive(`fx:${base}:${target}`, { ttlMs: 10 * MINUTE, keepMs: 72 * HOUR }, assertAllowed, async () => {
    let down = null;
    try {
      const fr = await request(`https://api.frankfurter.app/latest?from=${base}&to=${target}`, { timeoutMs: 6000 });
      const rate = positiveOrNull(fr?.rates?.[target]);
      if (rate !== null && (fr.base === undefined || fr.base === base)) {
        return { base, target, rate, cadence: 'daily', source: 'ECB reference rate', asOf: /^\d{4}-\d{2}-\d{2}$/.test(fr.date) ? fr.date : null };
      }
    } catch (err) { assertAllowed(); if (err?.transient) down = err; }
    try {
      const er = await request(`https://open.er-api.com/v6/latest/${base}`, { timeoutMs: 6000 });
      const rate = positiveOrNull(er?.rates?.[target]);
      if (rate !== null && (er.base_code === undefined || er.base_code === base)) {
        return { base, target, rate, cadence: 'daily', source: 'ExchangeRate-API daily rate', asOf: isoFromUnix(er.time_last_update_unix) };
      }
    } catch (err) { assertAllowed(); if (err?.transient) down = err; }
    throw down ? transient(`Could not fetch an exchange rate for ${base}/${target}.`) : fail(`No published exchange rate for ${base}/${target}.`, 404);
  });
  return { ...rateObj, amount, converted: rateObj.rate * amount };
}

async function fetchGithubRepoData(config, request, assertAllowed) {
  const repo = normalizeRepoSlug(config?.repo || '');
  if (!repo) throw fail('Provide a valid GitHub repo slug like owner/repo.');
  return loadLive(`gh:${repo.toLowerCase()}`, { ttlMs: 5 * MINUTE, keepMs: 24 * HOUR }, assertAllowed, async () => {
    let data;
    try {
      data = await request(`https://api.github.com/repos/${repo}`, {
        timeoutMs: 7000,
        headers: { Accept: 'application/vnd.github+json' },
        followTo: /^https:\/\/api\.github\.com\/repositories\/\d+$/, // renamed or transferred
      });
    } catch (err) { throw err?.status === 404 ? fail(`GitHub has no public repository named ${repo}.`, 404) : err; }
    const fullName = normalizeRepoSlug(data?.full_name || '');
    if (!fullName) throw transient('GitHub returned no repository details.');
    const notices = [
      fullName.toLowerCase() !== repo.toLowerCase() ? `${repo} is now ${fullName}.` : '',
      data.archived === true ? 'Archived by its owner.' : '',
    ].filter(Boolean);
    return {
      repo: fullName,
      stars: countOrNull(data.stargazers_count),
      forks: countOrNull(data.forks_count),
      issues: countOrNull(data.open_issues_count), // GitHub counts open pull requests here too
      language: data.language || '',
      pushedAt: data.pushed_at || '',
      url: `https://github.com/${fullName}`,
      source: 'GitHub',
      asOf: new Date().toISOString(),
      ...(notices.length ? { notice: notices.join(' ') } : {}),
    };
  });
}

async function fetchFeedData(config, request, assertAllowed) {
  const query = String(config?.query || '').replace(/[<>"'`]/g, '').trim().slice(0, 60);
  const limit = Math.max(1, Math.min(4, Number(config?.limit) || 3));
  return loadLive(`hn:${query.toLowerCase()}:${limit}`, { ttlMs: 3 * MINUTE, keepMs: 12 * HOUR }, assertAllowed, async () => {
    const search = async path => {
      const res = await request(`https://hn.algolia.com/api/v1/${path}&hitsPerPage=${limit + 2}`, { timeoutMs: 7000 });
      if (!Array.isArray(res?.hits)) throw transient('Hacker News search returned no story list.');
      return res.hits.filter(hit => hit && typeof hit.title === 'string' && hit.title.trim());
    };
    let hits, notice = '';
    if (query) {
      const stories = `search_by_date?query=${encodeURIComponent(query)}&tags=story`;
      hits = await search(`${stories}&numericFilters=points>25`);
      if (hits.length < limit) {
        const recent = await search(stories);
        if (recent.length > hits.length) { hits = recent; notice = 'Few popular matches, so this includes new stories with few points.'; }
      }
    } else hits = await search('search?tags=front_page');
    const items = hits.slice(0, limit).map(hit => ({
      title: hit.title.trim().slice(0, 88),
      points: countOrNull(hit.points),
      createdAt: isoFromUnix(hit.created_at_i),
      url: typeof hit.url === 'string' && /^https?:\/\//i.test(hit.url)
        ? hit.url
        : `https://news.ycombinator.com/item?id=${encodeURIComponent(String(hit.objectID || ''))}`,
    }));
    return { source: 'Hacker News', query, items, asOf: new Date().toISOString(), ...(notice ? { notice } : {}) };
  });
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
