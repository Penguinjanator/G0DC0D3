// Tool calls that a model wrote as text because its chat template, or the
// server's parser for it, is missing. Finds the call; the caller still checks
// it against the advertised tools and it goes through the usual approvals.

const MARKER = /`{3,}|~{3,}|<tool_call\s*>|<function_call\s*>|<function=|\[TOOL_CALLS\]|<\|python_tag\|>|<\|tool_call_begin\|>|<｜tool▁call▁begin｜>/gi;

/** Index just past the JSON value that starts at `start`, or -1 if it never closes. */
function jsonEnd(text, start) {
  let depth = 0, quoted = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '\\') i++; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1;
  }
  return -1;
}
const skipSpace = (text, i) => { while (i < text.length && /\s/.test(text[i])) i++; return i; };
const trimLine = value => value.replace(/^\r?\n/, '').replace(/\r?\n$/, '');

/** Read a JSON value at `at`. Returns { value, end } or null. */
function readJson(text, at, parse) {
  const start = skipSpace(text, at);
  if (text[start] !== '{' && text[start] !== '[') return null;
  const end = jsonEnd(text, start);
  if (end < 0) return null;
  try { return { value: parse(text.slice(start, end)), end }; } catch { return null; }
}

/** `<function=NAME><parameter=KEY>value</parameter></function>`, as Qwen3-Coder writes it. */
function readXmlFunction(text, at) {
  const open = /^<function=([\w.:-]{1,200})\s*>/i.exec(text.slice(at, at + 240));
  if (!open) return null;
  const args = {};
  let i = skipSpace(text, at + open[0].length);
  while (text.startsWith('<parameter=', i)) {
    const nameEnd = text.indexOf('>', i);
    if (nameEnd < 0 || nameEnd - i > 220) return null;
    const from = nameEnd + 1, key = text.slice(i + 11, nameEnd).trim();
    // The value may itself contain "</parameter>": only accept one that is
    // followed by another parameter or the end of the call.
    let close = text.indexOf('</parameter>', from), next = -1;
    while (close >= 0) {
      next = skipSpace(text, close + 12);
      if (text.startsWith('<parameter=', next) || text.startsWith('</function>', next)) break;
      close = text.indexOf('</parameter>', close + 12);
    }
    if (close < 0 || Object.hasOwn(args, key)) return null;
    args[key] = trimLine(text.slice(from, close));
    i = next;
  }
  return text.startsWith('</function>', i) ? { call: { name: open[1], arguments: args, strings: true }, end: i + 11 } : null;
}

/** `NAME<arg_key>k</arg_key><arg_value>v</arg_value>`, as GLM writes it. */
function readArgPairs(inner) {
  const name = /^\s*([\w.:-]{1,200})\s*(?=<arg_key>|$)/.exec(inner);
  if (!name) return null;
  const args = {};
  let i = name[0].length;
  while (text(i).startsWith('<arg_key>')) {
    const keyEnd = inner.indexOf('</arg_key>', i);
    const open = keyEnd < 0 ? -1 : skipSpace(inner, keyEnd + 10);
    if (open < 0 || !inner.startsWith('<arg_value>', open)) return null;
    let close = inner.indexOf('</arg_value>', open), next = -1;
    while (close >= 0) {
      next = skipSpace(inner, close + 12);
      if (next === inner.length || inner.startsWith('<arg_key>', next)) break;
      close = inner.indexOf('</arg_value>', close + 12);
    }
    const key = inner.slice(i + 9, keyEnd).trim();
    if (close < 0 || Object.hasOwn(args, key)) return null;
    args[key] = trimLine(inner.slice(open + 11, close));
    i = next;
  }
  return i === inner.length ? { name: name[1], arguments: args, strings: true } : null;
  function text(at) { return inner.slice(at, at + 9); }
}

/**
 * @param {string} text
 * @param {{ parse: (raw: string) => any, trailing?: boolean }} options `trailing` also
 *   accepts one bare JSON call that ends a reply which starts with prose.
 * @returns {Array<Record<string, any>>} calls as written, in order
 */
export function findTextToolCalls(text, { parse, trailing = false }) {
  const calls = [];
  const add = value => { for (const call of Array.isArray(value) ? value : [value]) if (call && typeof call === 'object') calls.push(call); };
  MARKER.lastIndex = 0;
  let match, misses = 0;
  while ((match = MARKER.exec(text))) {
    const marker = match[0].toLowerCase(), after = match.index + match[0].length;
    let end = -1;
    if (marker[0] === '`' || marker[0] === '~') { // An example in a code block is not a call.
      const close = text.indexOf(marker, after);
      if (close < 0) break;
      end = close + marker.length;
    } else if (marker === '<function=') {
      const found = readXmlFunction(text, match.index);
      if (found) { add(found.call); end = found.end; }
    } else if (marker.startsWith('<tool_call') || marker.startsWith('<function_call')) {
      const at = skipSpace(text, after), json = readJson(text, at, parse);
      if (json) { add(json.value); end = json.end; }
      else if (text.startsWith('<function=', at)) {
        const found = readXmlFunction(text, at);
        if (found) { add(found.call); end = found.end; }
      } else {
        const close = text.indexOf('</tool_call>', at);
        const call = close < 0 ? null : readArgPairs(text.slice(at, close).trimEnd());
        if (call) { add(call); end = close + 12; }
      }
    } else if (marker === '[tool_calls]') {
      let at = after;
      const list = readJson(text, at, parse);
      if (list) { add(list.value); end = list.end; }
      else for (;;) { // NAME{...} or NAME[ARGS]{...}
        const name = /^\s*(?:\[TOOL_CALLS\]\s*)?([\w.:-]{1,200})\s*(?:\[ARGS\])?\s*(?=\{)/.exec(text.slice(at, at + 260));
        const args = name && readJson(text, at + name[0].length, parse);
        if (!args) break;
        add({ name: name[1], arguments: args.value });
        at = end = args.end;
      }
    } else if (marker === '<|python_tag|>') {
      let at = after;
      for (let json; (json = readJson(text, at, parse)); at = json.end + (text[json.end] === ';' ? 1 : 0)) { add(json.value); end = json.end; }
    } else if (marker === '<|tool_call_begin|>') { // functions.NAME:0<|tool_call_argument_begin|>{...}
      const head = /^\s*(?:functions\.)?([\w.-]{1,200})(?::\d+)?\s*<\|tool_call_argument_begin\|>/.exec(text.slice(after, after + 300));
      const args = head && readJson(text, after + head[0].length, parse);
      if (args) { add({ name: head[1], arguments: args.value }); end = args.end; }
    } else { // DeepSeek: function<sep>NAME ```json {...}``` or NAME<sep>{...}
      const head = /^\s*(?:function<｜tool▁sep｜>)?([\w.:-]{1,200})\s*(?:<｜tool▁sep｜>)?\s*(```json\s*)?(?=\{)/.exec(text.slice(after, after + 300));
      const args = head && readJson(text, after + head[0].length, parse);
      if (args) {
        add({ name: head[1], arguments: args.value });
        end = args.end;
        if (head[2]) { const close = skipSpace(text, end); if (text.startsWith('```', close)) end = close + 3; }
      }
    }
    if (end > after) MARKER.lastIndex = end;
    else if (++misses >= 16) break; // Each miss can scan the whole reply.
  }
  if (calls.length) return calls;
  const whole = text.trim(), fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(whole);
  const body = fence ? fence[1].trim() : whole;
  const start = body.startsWith('{') ? 0 : trailing && !body.includes('```') ? body.search(/\{\s*"name"\s*:/) : -1;
  if (start < 0) return [];
  const json = readJson(body, start, parse), call = json?.end === body.length ? json.value : null;
  return call && typeof call.name === 'string' && ['arguments', 'parameters', 'args'].some(key => call[key] !== undefined) ? [call] : [];
}

/** XML forms carry every value as text. Turn it into what the tool's schema asks for. */
export function typeTextArguments(args, schema) {
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    const types = [schema?.properties?.[key]?.type].flat();
    out[key] = value;
    if (typeof value !== 'string' || !types[0] || types.includes('string')) continue;
    try { out[key] = JSON.parse(value.trim()); } catch {}
  }
  return out;
}
