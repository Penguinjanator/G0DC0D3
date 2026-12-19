// Intent and capability checks shared by the model and offline widget builder.
// A valid JSON card is not evidence that the requested feature is implemented.
const ready = (kind, config = {}, extra = {}) => ({ status: 'ready', kind, config, ...extra });
const ask = (message, field = null) => ({ status: 'needs_input', message, field });
const unsupported = message => ({ status: 'unsupported', message });
const cities = ['San Francisco','New York','Boston','Tokyo','London','Paris','Berlin','Sydney','Dubai','Toronto','Vancouver','São Paulo','Reykjavík','Austin','Chicago','Los Angeles','Seattle','Singapore','Mumbai','Hong Kong','Melbourne'];
const normalize = s => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const cityHits = text => cities.filter(city => new RegExp(`\\b${normalize(city)}\\b`).test(normalize(text)));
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
for (const [unit, dimension, scale, aliases] of units) for (const alias of aliases) unitAliases.set(alias,{unit,dimension,scale});

const NUM_TOKEN = '(-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|-?\\.\\d+)';
const DURATION_PART_RE = new RegExp(`(?<![\\d.,])${NUM_TOKEN}\\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b`, 'gi');
const FX_AMOUNT_RE = new RegExp(`(?<![\\d.,])${NUM_TOKEN}\\s*(?:[A-Z]{3})\\b`, 'i');
const CONV_RE = new RegExp(`(?:\\bconvert(?:er)?\\s*)?(?:(?<![\\d.,])${NUM_TOKEN}\\s*)?(°?[a-z]+)\\s+(?:to|into|→)\\s*(°?[a-z]+)\\b`, 'i');

export function parseWidgetNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw !== 'string') return NaN;
  const cleaned = raw.trim().replace(/,/g, '');
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return NaN;
  return Number(cleaned);
}

export function parseDurationSeconds(text) {
  const s = String(text || '');
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(DURATION_PART_RE)) {
    const val = parseWidgetNumber(m[1]);
    if (!Number.isFinite(val)) continue;
    const unit = m[2].toLowerCase();
    const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
    total += val * mult;
    matched = true;
  }
  return matched ? { matched: true, seconds: Math.round(total) } : { matched: false, seconds: null };
}

function conversion(prompt) {
  const match = prompt.match(CONV_RE);
  if (!match) return ask('Which units and starting amount should this converter use?');
  const input = match[1] === undefined ? 1 : parseWidgetNumber(match[1]);
  if (!Number.isFinite(input)) return ask('Which units and starting amount should this converter use?');
  const from = match[2].toLowerCase(), to = match[3].toLowerCase();
  const temps = { c: '°C', '°c': '°C', celsius: '°C', f: '°F', '°f': '°F', fahrenheit: '°F' };
  if (temps[from] && temps[to] && temps[from] !== temps[to]) return ready('converter', { preset: 'temp', fromUnit: temps[from], toUnit: temps[to], input }, { fast: true });
  const a = unitAliases.get(from), b = unitAliases.get(to);
  if (!a || !b || a.dimension !== b.dimension) return unsupported('This conversion is not supported. Choose compatible length, weight, volume, temperature, or px/rem units.');
  return ready('converter', { fromUnit: a.unit, toUnit: b.unit, factor: a.scale / b.scale, input }, { fast: true });
}

export function planWidgetRequest(prompt, heuristic, answers = {}) {
  answers = answers && typeof answers === 'object' ? answers : {};
  const s=String(prompt||'').trim(),low=s.toLowerCase();
  // Explicit user-selected behavior wins over nouns appearing inside the content.
  if (/^(?:(?:write|pin|make|create|add)\s+(?:a\s+)?)?(?:sticky\s+)?note\b/i.test(s)||/\bnote saying\b/i.test(s)) return ready('note',{text:s.replace(/^note:\s*/i,'')});
  if (/\b(button|shortcut|launcher)\b/i.test(s)&&/\b(ask|agent|run|launch|audit|smoke|review)\b/i.test(s)) return ready('prompt_shortcut',{prompt:s});
  if (/\b(?:CPU|GPU|sensor|thermometer|body temperature)\b/i.test(s)) return unsupported('Home widgets have no hardware or sensor integration. A weather forecast cannot measure this temperature.');
  if (/\b(?:resets? automatically|automatically resets?|auto[- ]?resets?|repeats?|repeating)\b/i.test(s)) return unsupported('Home widgets do not support scheduled resets or repeating timer sequences. A manual counter or single timer would not fulfill this request.');
  const iana=s.match(/\b((?:Africa|America|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)\b/)?.[1];
  if (iana&&/\b(?:time|clock)\b/i.test(s)) {
    try { new Intl.DateTimeFormat('en',{timeZone:iana}).format(); }
    catch { return ask('That timezone is not recognized. Enter a valid IANA timezone.'); }
    return ready('world_clock',{timeZone:iana,zones:[{label:iana.split('/').at(-1).replaceAll('_',' '),timeZone:iana}]},{fast:true});
  }
  if (/\b(notify|notification|alert me|remind|reminder|alarm)\b/i.test(s)) return unsupported('Home widgets cannot send scheduled or background notifications. A forecast or on-screen timer is available, but it would not fulfill the notification request.');
  if (heuristic.kind==='moon') return ready('moon', {}, { fast:true });
  if (/\b(moon|lunar|calendar|meetings|package delivery|package tracking|tracking number|email inbox|gmail|spotify|bank balance|portfolio value|buy(?:s)? automatically|trading bot|radar|air quality|pollen|tides?)\b/i.test(s)) return unsupported('This needs a data source or action that home widgets do not support yet. No substitute counter, note, or shortcut has been created.');
  if (/\b(coin flip counter|tally|count my|manual counter)\b/i.test(s)) return ready('counter');
  if (/\b(weather|forecast|temperature|rain|humidity)\b/i.test(s)||/天气/.test(s)) {
    if (!/\bconvert(?:er)?\b/i.test(s)) {
      if (/\b(?:hourly|historical|history)\b/i.test(s)) return unsupported('Weather widgets provide current conditions and daily forecasts. Hourly and historical weather are not supported.');
      if (/\b(?:not|except|instead of)\s+(?:in\s+)?(?:celsius|fahrenheit)\b/i.test(s)) return ask('Which temperature unit should the widget use: Celsius or Fahrenheit? Please state the unit directly.');
      if (/\b(?:every|each)\s+(?:\d+\s*)?(?:second|seconds)\b/i.test(s)) return ask('Weather refreshes every five minutes. Edit the request to use that interval.');
      const hits=cityHits(s);
      if (hits.length>1) return unsupported('Each weather widget tracks one location. Create a separate weather widget for each city.');
      let city=typeof answers.city==='string' ? answers.city.trim() : '';
      if (!city) {
        const match=s.match(/\b(?:in|for|at)\s+([\p{L}][\p{L}\p{M}\s,.'’\-]+?)(?=\s+(?:in\s+(?:celsius|fahrenheit)|with|and|tomorrow|today|next|this|every|refresh|show)\b|[?!]|$)/iu);
        city=match?.[1]?.trim().replace(/,\s*$/,'')||hits[0]||(/东京/.test(s)?'Tokyo':'');
        if (/^(?:celsius|fahrenheit|c|f|my area|my town|this area)$/i.test(city)) city='';
      }
      if (!city||/^(?:here|my location|my city|me|my exact gps location)$/i.test(city)||/\b(?:here|my (?:exact )?gps|current location)\b/i.test(s)&&!answers.city) return ask('Which city should the weather widget track? Include the state or country if the name is ambiguous.','city');
      if (/^(?:springfield|portland|cambridge|richmond)$/i.test(city)) return ask(`Which ${city}? Add the state or country.`,'city');
      if (city.length>60||/[<>\n\r{}]/.test(city)) return ask('Enter a city name, with an optional state or country.','city');
      const unit=/\b(?:celsius|in c)\b|°c/i.test(s)?'C':/\b(?:fahrenheit|in f)\b|°f/i.test(s)?'F':/^(?:Boston|New York|Austin|Chicago|Los Angeles|Seattle|San Francisco)(?:,|$)/i.test(city)?'F':'C';
      const days=s.match(/\b(\d+)\s*[- ]?day\b/i);
      if (days&&(Number(days[1])<1||Number(days[1])>14)) return ask('Weather widgets support one to fourteen forecast days. How many would you like?');
      return ready('weather',{city,unit,forecastDays:days?Number(days[1]):/\bweekly\b/i.test(s)?7:/\b(?:tomorrow|next day)\b/i.test(s)?2:1},{fast:true});
    }
  }
  if (/\b(?:github|repo|pull requests?|PR)\b/i.test(s)&&/\b(?:PR|pull requests?|review queue|CI|build status|releases?)\b/i.test(s)) return unsupported('The GitHub widget shows repository stars, forks and open-issue count. Release feeds, pull-request queues and CI status need a different integration.');
  if (/\b(?:BBC|Reuters|RSS|news feed|live feed)\b/i.test(s)&&!/^.*\b(?:Hacker News|HN)\b/i.test(s)||/https?:\/\/(?:127\.|localhost|10\.|192\.168\.)/i.test(s)) return unsupported('The news widget currently supports Hacker News only. It does not fetch arbitrary feed URLs.');
  if (heuristic.kind==='stock'&&/\b(?:EUR|GBP|JPY|CAD|AUD)\b/.test(s)) return unsupported('Stock widgets show the exchange-reported quote currency. Currency-converted stock prices are not supported.');
  if (heuristic.kind==='stock'&&!/\$[A-Z]{1,6}\b|\b[A-Z]{2,6}\b|\b(?:apple|nvidia|tesla|microsoft|amazon|google|meta)\b/.test(s)) return ask('Which stock or ETF symbols should this widget track?');
  if (heuristic.kind==='crypto') {
    const symbols=[...new Set((s.match(/\b(?:BTC|ETH|SOL|DOGE|ADA|XRP|AVAX|SUI|TAO|XMR|ZEC|BNB|LTC|LINK|DOT|ATOM)\b/gi)||[]).map(x=>x.toUpperCase()))];
    if (!symbols.length&&!/\b(?:bitcoin|ethereum|solana|dogecoin|cardano|monero|zcash)\b/i.test(s)) return ask('Which crypto symbols should this widget track?');
    if (symbols.length>3) return ask('Choose up to three crypto symbols for this widget; additional symbols would be dropped.');
    if (/\b(?:history|historical|chart|buy|sell)\b/i.test(s)) return unsupported('Crypto widgets show current USD prices and available 24-hour changes. Historical charts and trading are not supported.');
  }
  const fx=s.match(/\b([A-Z]{3})\s*(?:to|\/|→)\s*([A-Z]{3})\b/i);
  if (fx&&heuristic.kind==='fx') {
    const amountMatch=s.match(FX_AMOUNT_RE);
    const amount=amountMatch?parseWidgetNumber(amountMatch[1]):1;
    if (!Number.isFinite(amount)||amount<0||amount>1e9) return ask('Choose an exchange amount between 0 and 1,000,000,000.');
    return ready('fx',{base:fx[1].toUpperCase(),target:fx[2].toUpperCase(),amount},{fast:true});
  }
  if (/\bconvert(?:er)?\b/i.test(s)) return conversion(s);
  if (heuristic.kind==='pomodoro') {
    const parsedDur = parseDurationSeconds(s);
    if (parsedDur.matched) {
      const seconds = parsedDur.seconds;
      if (seconds < 1 || seconds > 10800) return ask('Choose a timer duration between one second and three hours.');
      return ready('pomodoro', { seconds, minutes: seconds / 60 });
    }
    return ready('pomodoro');
  }
  if (heuristic.kind==='checklist') {
    const list=s.match(/\b(?:checklist|to-do|todo|packing list)\s*:\s*(.+)$/i)?.[1];
    if (list) {
      const items=list.split(/[,;\n]+/).map(text=>text.trim()).filter(Boolean);
      if (items.length>8) return ask('Choose up to eight checklist items, or split this into separate lists.');
      return ready('checklist',{items:items.map(text=>({text,done:false}))},{fast:true});
    }
  }
  if (heuristic.kind==='countdown') {
    const date=s.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    if (date) {
      const midnight=Date.parse(date+'T00:00:00Z');
      if (!Number.isFinite(midnight)||new Date(midnight).toISOString().slice(0,10)!==date) return ask('That calendar date is invalid. Enter a date such as 2027-05-14.');
      const time=s.match(/(?:\bat\s+|T)(\d{1,2}):(\d{2})(?:\s*)(Z|UTC|[+-]\d{2}:\d{2})?\b/i);
      if (time&&!time[3]) return ask('Specify the countdown timezone as UTC or a numeric offset, for example 17:30 UTC.');
      if (/\b\d{1,2}\s*(?:am|pm)\b/i.test(s)&&!time) return ask('Specify the countdown time in 24-hour format with a timezone, for example 17:30 UTC.');
      const ts=time?Date.parse(`${date}T${time[1].padStart(2,'0')}:${time[2]}:00${/^(?:UTC|Z)$/i.test(time[3])?'Z':time[3]}`):midnight;
      if (!Number.isFinite(ts)||time&&(Number(time[1])>23||Number(time[2])>59)) return ask('Enter a valid 24-hour time and timezone.');
      return ready('countdown',{targetIso:new Date(ts).toISOString()},{fast:true});
    }
    if (!/\bin\s+\d+\s+days?\b|\b(?:christmas|xmas|new year|20\d\d)\b/i.test(s)) return ask('What is the target date for this countdown? Include a timezone if you specify a time.');
  }
  if (heuristic.kind==='world_clock') {
    const hits=cityHits(s);
    if (hits.length+(/\bNYC\b/i.test(s)&&!hits.includes('New York')?1:0)>3) return ask('Choose up to three cities for this clock widget.');
    if (!hits.length&&!/\b(?:NYC|UTC|GMT)\b/i.test(s)) return ask('Which city or IANA timezone should the clock use?');
  }
  if (heuristic.kind==='note'&&!/\b(?:remember|note|pin)\b/i.test(s)) return unsupported('I could not match this request to a working home-widget capability. Supported widgets include weather, market quotes, Hacker News, clocks, timers, counters, habits, checklists, notes and unit conversion.');
  if (heuristic.kind==='counter'&&!/\b(?:counter|tally|count|reps|water|hydrated|hydration|coffee|glasses|cups|pushups|commits)\b/i.test(s)) return unsupported('This tracker needs a data source or behavior beyond a manual counter. No placeholder tracker has been created.');
  return ready(heuristic.kind);
}

export const WIDGET_CAPABILITY_INSTRUCTIONS = [
  'Treat the user request as a behavioral contract. Preserve explicit quantities, units, locations, dates and checklist items.',
  'You configure existing app widgets; you cannot invent new data sources, notifications, background jobs, history charts, trading, or integrations.',
  'Weather shows current modeled conditions plus 1–14 daily forecasts, fetched from Open-Meteo; refresh is five minutes while the dashboard is open.',
  'If essential information is missing, return {"status":"needs_input","message":"one specific question"}. Do not silently choose a city or date.',
  'If the requested behavior is unavailable, return {"status":"unsupported","message":"specific missing capability"}. Do not disguise it as a note, counter or prompt launcher.',
  'Return {"status":"ready",...widget fields} only when the entire request fits the supported runtime. Never supply fabricated live values.',
  'Notes containing words such as weather or bitcoin remain notes. Explicit agent-launcher requests remain launchers. Follow the intended action, not isolated keywords.',
].join('\n');
