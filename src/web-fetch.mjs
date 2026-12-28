import { setTimeout, clearTimeout } from 'node:timers';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { networkLocked, DEFAULT_PRIVACY_SETTINGS, checkTargetScope, environmentSecrets, redactOutboundText, withPolicySignal } from './privacy.mjs';
import { APP_VERSION } from './version.mjs';
import { decodeMappedIpv4, isPrivateIp } from './network-addresses.mjs';
export { decodeMappedIpv4, isPrivateIp } from './network-addresses.mjs';

const MAX_REDIRECTS = 10;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 24000;
const HARD_MAX_CHARS = 100000;
const SEARCH_MIN_SPACING_MS = 1100;

let searchPaceTail = Promise.resolve();
let lastSearchStartAt = 0;

function paceSearchRequest(signal) {
  const wait = searchPaceTail.then(async () => {
    signal?.throwIfAborted?.();
    const delay = lastSearchStartAt + SEARCH_MIN_SPACING_MS - Date.now();
    if (delay > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve(undefined);
        }, delay);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
      });
    }
    signal?.throwIfAborted?.();
    lastSearchStartAt = Date.now();
  });
  searchPaceTail = wait.catch(() => {});
  return wait;
}

function fault(code, message) {
  return Object.assign(new Error(message), { code });
}

async function readBoundedResponseBuffer(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (!res.body || typeof res.body[Symbol.asyncIterator] !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    return { buffer: buf.subarray(0, maxBytes), exceeded: buf.length > maxBytes };
  }
  const chunks = [];
  let total = 0;
  let exceeded = false;
  for await (const chunk of res.body) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total + b.length > maxBytes) {
      const keep = maxBytes - total;
      if (keep > 0) chunks.push(b.subarray(0, keep));
      exceeded = true;
      try { await res.body.cancel?.(); } catch {}
      break;
    }
    chunks.push(b);
    total += b.length;
  }
  return { buffer: Buffer.concat(chunks), exceeded };
}

export async function validateSafePublicUrl(rawUrl, lookup = dns.lookup) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
    throw fault('INVALID_URL', 'Provide a valid HTTP(S) URL up to 2048 characters.');
  }
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch {
    throw fault('INVALID_URL', 'Invalid URL format.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw fault('INVALID_URL', 'Only http:// and https:// URLs are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw fault('INVALID_URL', 'Embedded credentials in URLs are not allowed.');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (!bareHost || bareHost === 'localhost' || bareHost.endsWith('.localhost') || bareHost.endsWith('.local') || bareHost.endsWith('.internal')) {
    throw fault('SSRF_BLOCKED', `Blocked private/local hostname: ${bareHost || 'empty'}`);
  }
  if (net.isIP(bareHost)) {
    if (isPrivateIp(bareHost)) throw fault('SSRF_BLOCKED', `Blocked private IP address: ${bareHost}`);
    const ipRec = { address: bareHost, family: net.isIP(bareHost) };
    Object.defineProperty(parsed, '_validatedAddresses', { value: [ipRec], enumerable: false });
    Object.defineProperty(parsed, '_validatedAddress', { value: ipRec, enumerable: false });
    return parsed;
  }
  let records;
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw fault('DNS_FAILED', `Could not resolve hostname: ${host}`);
  }
  if (!Array.isArray(records) || !records.length) {
    throw fault('DNS_FAILED', `No DNS records returned for ${host}`);
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw fault('SSRF_BLOCKED', `Blocked host ${host} resolving to private IP ${rec.address}.`);
    }
  }
  const validatedRecords = records.map(rec => ({ address: rec.address, family: rec.family || net.isIP(rec.address) || 4 }));
  Object.defineProperty(parsed, '_validatedAddresses', {
    value: validatedRecords,
    enumerable: false
  });
  Object.defineProperty(parsed, '_validatedAddress', {
    value: validatedRecords[0],
    enumerable: false
  });
  return parsed;
}

function stripPairedHtmlTag(input, tagName) {
  const lower = input.toLowerCase();
  const openNeedle = `<${tagName}`;
  const closeNeedle = `</${tagName}>`;
  let out = '';
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start < 0) { out += input.slice(pos); break; }
    const nextChar = lower[start + openNeedle.length];
    if (nextChar && !/[\s>/]/.test(nextChar)) {
      out += input.slice(pos, start + openNeedle.length);
      pos = start + openNeedle.length;
      continue;
    }
    const openEnd = lower.indexOf('>', start + openNeedle.length);
    if (openEnd < 0) { out += input.slice(pos); break; }
    if (input[openEnd - 1] === '/') {
      out += input.slice(pos, start) + ' ';
      pos = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closeNeedle, openEnd + 1);
    if (closeStart < 0) {
      out += input.slice(pos, start);
      break;
    }
    out += input.slice(pos, start) + ' ';
    pos = closeStart + closeNeedle.length;
  }
  return out;
}

function extractTitleLinear(raw) {
  const lower = raw.toLowerCase();
  let pos = 0;
  while (pos < raw.length) {
    const start = lower.indexOf('<title', pos);
    if (start < 0) return '';
    const nextChar = lower[start + 6];
    if (nextChar && !/[\s>]/.test(nextChar)) { pos = start + 6; continue; }
    const openEnd = lower.indexOf('>', start + 6);
    if (openEnd < 0) return '';
    const closeStart = lower.indexOf('</title>', openEnd + 1);
    if (closeStart < 0) return '';
    return raw.slice(openEnd + 1, closeStart).replace(/\s+/g, ' ').trim();
  }
  return '';
}

export function htmlToReadableText(html) {
  const raw = String(html || '');
  const title = extractTitleLinear(raw);
  let stripped = raw;
  for (const tag of ['script', 'style', 'noscript', 'svg', 'iframe', 'title']) {
    stripped = stripPairedHtmlTag(stripped, tag);
  }
  let text = stripped
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|pre|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

function decompressResponseBuffer(buf, contentEncoding = '') {
  if (!Buffer.isBuffer(buf) || !buf.length) return buf;
  const enc = String(contentEncoding || '').toLowerCase().trim();
  const hasGzipMagic = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const mode = enc.includes('br') ? 'br'
    : (enc.includes('gzip') || enc.includes('x-gzip') || hasGzipMagic) ? 'gzip'
    : enc.includes('deflate') ? 'deflate'
    : '';
  if (!mode) return buf;
  const opts = { maxOutputLength: MAX_DECOMPRESSED_BYTES };
  try {
    if (mode === 'br') return zlib.brotliDecompressSync(buf, { ...opts, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
    if (mode === 'gzip') return zlib.gunzipSync(buf, { ...opts, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    if (mode === 'deflate') {
      try { return zlib.inflateSync(buf, { ...opts, finishFlush: zlib.constants.Z_SYNC_FLUSH }); }
      catch { return zlib.inflateRawSync(buf, { ...opts, finishFlush: zlib.constants.Z_SYNC_FLUSH }); }
    }
  } catch (err) {
    // If truncated stream still produced partial decompressed output in err.buffer, return it; otherwise fail cleanly
    if (Buffer.isBuffer(err?.buffer) && err.buffer.length > 0) return err.buffer;
    if (hasGzipMagic || mode) {
      throw fault('WEB_FETCH_ERROR', `Failed to decompress ${mode} response body (${err?.code || err?.message || 'corrupt stream'}).`);
    }
  }
  return buf;
}

function isBinaryContentType(contentType = '') {
  const base = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!base) return false;
  if (/^(?:image|audio|video|font)\//.test(base)) return true;
  return [
    'application/octet-stream', 'application/zip', 'application/gzip', 'application/x-gzip',
    'application/x-tar', 'application/x-7z-compressed', 'application/x-rar-compressed',
    'application/wasm', 'application/pdf', 'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ].includes(base);
}

function wrapWebTransportError(err, { signal, timeout, code, targetLabel }) {
  if (err?.code && typeof err.code === 'string' && [
    'PRIVACY_LOCAL_ONLY', 'INVALID_URL', 'SSRF_BLOCKED', 'DNS_FAILED', 'TOO_MANY_REDIRECTS',
    'SCOPE_EXCLUDED', 'SCOPE_OUT_OF_BOUNDS', 'SCOPE_DENIED', 'WEB_FETCH_ERROR',
    'SEARCH_FAILED', 'SEARCH_RATE_LIMITED', 'SEARCH_CHALLENGE', 'SEARCH_RESPONSE_TRUNCATED', 'SEARCH_UNRECOGNIZED_RESPONSE',
  ].includes(err.code)) {
    return err;
  }
  if (signal?.aborted) {
    return fault('EXECUTION_CANCELLED', `${targetLabel} cancelled.`);
  }
  const isTimeout = Boolean(
    timeout?.aborted
    || err?.name === 'TimeoutError'
    || err?.cause?.name === 'TimeoutError'
    || err?.code === 'ABORT_ERR'
    || err?.name === 'AbortError'
    || err?.code === 'ETIMEDOUT'
    || err?.cause?.code === 'ETIMEDOUT'
  );
  if (isTimeout) {
    return fault(code, `${targetLabel} timed out after 15s.`);
  }
  const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code : (typeof err?.code === 'string' ? err.code : '');
  const detail = causeCode ? `${err?.message || 'network error'} (${causeCode})` : (err?.message || 'network error');
  return fault(code, `${targetLabel} failed: ${detail}`);
}

function pinnedHttpGet(targetUrl, { headers, signal, maxBytes = MAX_RESPONSE_BYTES }) {
  const pinnedList = targetUrl._validatedAddresses || (targetUrl._validatedAddress ? [targetUrl._validatedAddress] : null);
  const pinned = pinnedList?.[0] || null;
  const bareHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const isIpHost = net.isIP(bareHost) !== 0;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => { if (!settled) { settled = true; resolve(val); } };
    const finishReject = (err) => { if (!settled) { settled = true; reject(err); } };
    const mod = targetUrl.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: targetUrl.protocol,
      hostname: bareHost,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: 'GET',
      headers,
      signal,
      ...(targetUrl.protocol === 'https:' && !isIpHost ? { servername: bareHost } : {}),
      ...(pinned ? {
        lookup(_host, opts, cb) {
          if (typeof opts === 'function') { opts(null, pinned.address, pinned.family); return; }
          if (opts?.all) { cb(null, pinnedList.map(r => ({ address: r.address, family: r.family }))); return; }
          cb(null, pinned.address, pinned.family);
        }
      } : {})
    }, res => {
      const status = res.statusCode || 0;
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) { for (const item of v) respHeaders.append(k, item); }
        else if (typeof v === 'string') respHeaders.set(k, v);
      }
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.destroy();
        finishResolve({ status, headers: respHeaders, buffer: Buffer.alloc(0), exceeded: false });
        return;
      }
      const chunks = [];
      let total = 0;
      let exceeded = false;
      res.on('data', chunk => {
        if (settled) return;
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (total + b.length > maxBytes) {
          const keep = maxBytes - total;
          if (keep > 0) chunks.push(b.subarray(0, keep));
          exceeded = true;
          res.destroy();
          finishResolve({ status, headers: respHeaders, buffer: Buffer.concat(chunks), exceeded: true });
          return;
        }
        chunks.push(b);
        total += b.length;
      });
      res.on('end', () => finishResolve({ status, headers: respHeaders, buffer: Buffer.concat(chunks), exceeded }));
      res.on('error', err => {
        if (exceeded) finishResolve({ status, headers: respHeaders, buffer: Buffer.concat(chunks), exceeded: true });
        else finishReject(err);
      });
    });
    req.on('error', finishReject);
    req.end();
  });
}

/**
 * @typedef {{ privacy?: typeof DEFAULT_PRIVACY_SETTINGS | ReturnType<typeof import('./privacy.mjs').normalizePrivacySettings>,
 *   onOutbound?: (event: object) => void, signal?: AbortSignal, policySignal?: AbortSignal,
 *   extraSecrets?: string[], fetchImpl?: typeof fetch, lookup?: typeof dns.lookup }} WebOptions
 * @param {{url?: string, maxChars?: number, offset?: number}} request
 * @param {WebOptions} options
 */
export async function safeWebFetch({ url, maxChars = DEFAULT_MAX_CHARS, offset = 0 } = {}, { privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, signal, policySignal, fetchImpl = fetch, lookup = dns.lookup } = {}) {
  signal = withPolicySignal(signal, policySignal);
  const boundedMax = Math.max(256, Math.min(HARD_MAX_CHARS, Number(maxChars) || DEFAULT_MAX_CHARS));
  const startOffset = Math.max(0, Math.min(2_000_000, Math.floor(Number(offset) || 0)));
  if (networkLocked(privacy)) {
    onOutbound?.({ providerId: 'web.fetch', host: String(url || '').slice(0, 120), protocol: 'http', zdrClass: 'web-fetch', zdrFlags: [], secretsRedacted: 0, blocked: true, reason: privacy?.privateOnly ? 'Blocked by Private mode.' : 'Blocked by Local-Only privacy mode.' });
    throw fault('PRIVACY_LOCAL_ONLY', privacy?.privateOnly ? 'Private mode blocks web.fetch.' : 'Local-only inference is enabled; outbound web.fetch is blocked.');
  }
  // Enforce Rules-of-Engagement target scope BEFORE any DNS lookup
  let initialParsed;
  try { initialParsed = new URL(String(url || '').trim()); } catch { throw fault('INVALID_URL', 'Invalid URL.'); }
  const initialScope = checkTargetScope(initialParsed.href, privacy);
  if (!initialScope.allowed) {
    onOutbound?.({ providerId: 'web.fetch', host: initialParsed.hostname, protocol: initialParsed.protocol.replace(':', ''), zdrClass: 'web-fetch', zdrFlags: ['scope-guard'], secretsRedacted: 0, blocked: true, reason: initialScope.message });
    throw fault(initialScope.code, initialScope.message);
  }
  const assertResolvedScopeAllowed = (validatedUrl) => {
    const denyOnly = Array.isArray(privacy?.scopeDeny) && privacy.scopeDeny.length ? { scopeAllow: [], scopeDeny: privacy.scopeDeny } : null;
    if (!denyOnly) return;
    const addrs = Array.isArray(validatedUrl?._validatedAddresses)
      ? validatedUrl._validatedAddresses.map(r => r?.address).filter(Boolean)
      : (validatedUrl?._validatedAddress?.address ? [validatedUrl._validatedAddress.address] : []);
    for (const addr of addrs) {
      const mapped = decodeMappedIpv4(addr);
      for (const candidate of mapped ? [addr, mapped] : [addr]) {
        const ipScope = checkTargetScope(candidate, denyOnly);
        if (!ipScope.allowed) {
          onOutbound?.({ providerId: 'web.fetch', host: validatedUrl.hostname, protocol: validatedUrl.protocol.replace(':', ''), zdrClass: 'web-fetch', zdrFlags: ['scope-guard', 'dns-ip-deny'], secretsRedacted: 0, blocked: true, reason: ipScope.message });
          throw fault(ipScope.code, ipScope.message);
        }
      }
    }
  };
  let currentUrl = await validateSafePublicUrl(initialParsed.href, lookup);
  assertResolvedScopeAllowed(currentUrl);
  const timeout = AbortSignal.timeout(15000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const reqHeaders = {
    'user-agent': `G0DC0D3/${APP_VERSION} (research-harness)`,
    'accept': 'text/markdown, text/plain, text/html, application/json;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
  };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    onOutbound?.({ providerId: 'web.fetch', host: currentUrl.hostname, protocol: currentUrl.protocol.replace(':', ''), zdrClass: 'web-fetch', zdrFlags: ['ssrf-checked', 'dns-pinned'], secretsRedacted: 0, blocked: false });
    let status, respHeaders, buf, exceeded;
    try {
      if (fetchImpl === fetch && currentUrl._validatedAddress) {
        ({ status, headers: respHeaders, buffer: buf, exceeded } = await pinnedHttpGet(currentUrl, { headers: reqHeaders, signal: combinedSignal }));
      } else {
        const res = await fetchImpl(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          signal: combinedSignal,
          headers: reqHeaders
        });
        status = res.status;
        respHeaders = res.headers;
        if ([301, 302, 303, 307, 308].includes(status)) {
          try { await res.body?.cancel?.(); } catch {}
          buf = Buffer.alloc(0);
          exceeded = false;
        } else {
          ({ buffer: buf, exceeded } = await readBoundedResponseBuffer(res, MAX_RESPONSE_BYTES));
        }
      }
    } catch (err) {
      throw wrapWebTransportError(err, { signal, timeout, code: 'WEB_FETCH_ERROR', targetLabel: `Fetch ${currentUrl.hostname}` });
    }
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = respHeaders.get('location');
      if (!location || hop === MAX_REDIRECTS) throw fault('TOO_MANY_REDIRECTS', 'Redirect limit exceeded.');
      let nextParsed;
      try { nextParsed = new URL(location, currentUrl); } catch { throw fault('INVALID_URL', 'Malformed redirect Location URL.'); }
      const hopScope = checkTargetScope(nextParsed.href, privacy);
      if (!hopScope.allowed) {
        onOutbound?.({ providerId: 'web.fetch', host: nextParsed.hostname, protocol: nextParsed.protocol.replace(':', ''), zdrClass: 'web-fetch', zdrFlags: ['scope-guard'], secretsRedacted: 0, blocked: true, reason: hopScope.message });
        throw fault(hopScope.code, hopScope.message);
      }
      currentUrl = await validateSafePublicUrl(nextParsed.href, lookup);
      assertResolvedScopeAllowed(currentUrl);
      continue;
    }
    const contentType = String(respHeaders.get('content-type') || 'text/plain').toLowerCase();
    if (isBinaryContentType(contentType)) {
      throw fault('WEB_FETCH_ERROR', `Unsupported binary content-type (${contentType.split(';')[0].trim()}) at ${currentUrl.hostname}.`);
    }
    const contentEncoding = respHeaders.get('content-encoding') || '';
    const decodedBuf = decompressResponseBuffer(buf, contentEncoding);
    if (decodedBuf.includes(0)) {
      throw fault('WEB_FETCH_ERROR', `Response from ${currentUrl.hostname} contains binary NUL bytes and cannot be read as text.`);
    }
    const charsetMatch = /charset=([a-z0-9._-]+)/i.exec(contentType);
    let sliced;
    if (charsetMatch && !/^utf-?8$/i.test(charsetMatch[1])) {
      try { sliced = new TextDecoder(charsetMatch[1], { fatal: false }).decode(decodedBuf); }
      catch { sliced = decodedBuf.toString('utf8'); }
    } else {
      sliced = decodedBuf.toString('utf8');
    }
    let title = '';
    let content = sliced;
    if (contentType.includes('text/html') || /^\s*<!doctype html|^\s*<html/i.test(sliced)) {
      const parsed = htmlToReadableText(sliced);
      title = parsed.title;
      content = parsed.text;
    }
    const totalChars = content.length;
    const slice = content.slice(startOffset, startOffset + boundedMax);
    const nextOffset = startOffset + slice.length < totalChars ? startOffset + slice.length : null;
    const truncated = nextOffset !== null || exceeded;
    return {
      ok: true,
      url: currentUrl.href,
      status,
      contentType: contentType.split(';')[0].trim(),
      ...(title ? { title: title.slice(0, 200) } : {}),
      content: slice,
      offset: startOffset,
      totalChars,
      ...(nextOffset !== null ? { nextOffset } : {}),
      truncated
    };
  }
  throw fault('TOO_MANY_REDIRECTS', 'Redirect limit exceeded.');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => {
      const code = /^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    });
}

function htmlAttribute(attrs, name) {
  // Attribute order, quote style and extra class tokens vary between provider templates.
  for (const match of attrs.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    if (match[1].toLowerCase() === name) return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return '';
}

function hasHtmlClass(attrs, name) {
  return htmlAttribute(attrs, 'class').split(/\s+/).includes(name);
}

function unwrapSearchHref(rawHref) {
  try {
    const u = new URL(rawHref, 'https://html.duckduckgo.com');
    const providerHost = u.hostname === 'duckduckgo.com' || u.hostname.endsWith('.duckduckgo.com');
    const isRedirect = providerHost && /^\/l\/?$/.test(u.pathname);
    const target = isRedirect ? new URL(u.searchParams.get('uddg') || '') : u;
    return ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password && target.href.length <= 2048 ? target.href : '';
  } catch { return ''; }
}

export function parseDuckDuckGoHtml(html, limit = 6) {
  const results = [];
  const seen = new Set();
  const raw = String(html || '');
  const links = [...raw.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)]
    .filter(match => hasHtmlClass(match[1], 'result__a'));
  for (let i = 0; i < links.length && results.length < limit; i++) {
    const link = links[i];
    const url = unwrapSearchHref(htmlAttribute(link[1], 'href'));
    const title = decodeHtmlEntities(link[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!url || !title || seen.has(url)) continue;
    const tail = raw.slice(link.index + link[0].length, links[i + 1]?.index ?? raw.length);
    let snippet = '';
    for (const tag of tail.matchAll(/<(a|div|span)\b([^>]*)>/gi)) {
      if (!hasHtmlClass(tag[2], 'result__snippet')) continue;
      const rest = tail.slice(tag.index + tag[0].length);
      const end = rest.search(new RegExp(`</${tag[1]}\\s*>`, 'i'));
      if (end >= 0) snippet = decodeHtmlEntities(rest.slice(0, end).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 420);
      break;
    }
    seen.add(url);
    results.push({ title: title.slice(0, 200), url, snippet });
  }
  return results;
}

/**
 * @param {{query?: string, limit?: number}} request
 * @param {WebOptions} options
 */
export async function safeWebSearch({ query, limit = 6 } = {}, { privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, signal, policySignal, extraSecrets = [], fetchImpl = fetch } = {}) {
  signal = withPolicySignal(signal, policySignal);
  const q = String(query || '').trim();
  if (!q || q.length > 300) throw fault('INVALID_QUERY', 'Provide a search query between 1 and 300 characters.');
  const maxResults = Math.max(1, Math.min(25, Number(limit) || 6));
  if (networkLocked(privacy)) {
    onOutbound?.({ providerId: 'web.search', host: 'html.duckduckgo.com', protocol: 'https', zdrClass: 'web-search', zdrFlags: [], secretsRedacted: 0, blocked: true, reason: privacy?.privateOnly ? 'Blocked by Private mode.' : 'Blocked by Local-Only privacy mode.' });
    throw fault('PRIVACY_LOCAL_ONLY', privacy?.privateOnly ? 'Private mode blocks web.search.' : 'Local-only inference is enabled; outbound web.search is blocked.');
  }
  const scopeCheck = checkTargetScope('https://html.duckduckgo.com/html/', privacy);
  if (!scopeCheck.allowed) {
    onOutbound?.({ providerId: 'web.search', host: 'html.duckduckgo.com', protocol: 'https', zdrClass: 'web-search', zdrFlags: ['scope-guard'], secretsRedacted: 0, blocked: true, reason: scopeCheck.message });
    throw fault(scopeCheck.code, scopeCheck.message);
  }
  const allSecrets = [...environmentSecrets(), ...(Array.isArray(extraSecrets) ? extraSecrets : [])];
  const redactedQ = privacy?.redactOutboundSecrets !== false ? redactOutboundText(q, allSecrets) : { text: q, count: 0 };
  const safeQuery = redactedQ.text;
  const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(safeQuery)}`;
  const timeout = AbortSignal.timeout(15000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (fetchImpl === fetch) {
    try {
      await paceSearchRequest(combinedSignal);
    } catch (err) {
      throw wrapWebTransportError(err, { signal, timeout, code: 'SEARCH_FAILED', targetLabel: 'Web search' });
    }
  }
  onOutbound?.({ providerId: 'web.search', host: 'html.duckduckgo.com', protocol: 'https', zdrClass: 'web-search', zdrFlags: ['duckduckgo-html'], secretsRedacted: redactedQ.count, blocked: false });
  let res, htmlBuf, exceeded;
  try {
    res = await fetchImpl(endpoint, {
      method: 'GET',
      redirect: 'manual',
      signal: combinedSignal,
      headers: { 'user-agent': `G0DC0D3/${APP_VERSION} (research-harness)`, 'accept': 'text/html' }
    });
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      throw fault(res.status === 429 ? 'SEARCH_RATE_LIMITED' : 'SEARCH_FAILED', `Web search returned HTTP ${res.status}; no search results were established.`);
    }
    ({ buffer: htmlBuf, exceeded } = await readBoundedResponseBuffer(res, MAX_RESPONSE_BYTES));
  } catch (err) {
    throw wrapWebTransportError(err, { signal, timeout, code: 'SEARCH_FAILED', targetLabel: 'Web search' });
  }
  if (exceeded) throw fault('SEARCH_RESPONSE_TRUNCATED', 'Search response exceeded the response limit; results could not be established.');
  const html = htmlBuf.toString('utf8');
  // Detect challenge structure, not words inside ordinary result titles/snippets.
  const challengeMarkup = /<(?:form|div|input)\b[^>]*(?:id|class|action)\s*=\s*["'][^"']*(?:challenge-form|anomaly-modal|anomaly\.js|cf-challenge)[^"']*["']/i.test(html);
  if (challengeMarkup) throw fault('SEARCH_CHALLENGE', 'Search provider returned a verification challenge. No search results were established.');
  const results = parseDuckDuckGoHtml(html, maxResults);
  if (!results.length) {
    const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '';
    if (/robot check|captcha|verify (?:you are|you're) human|just a moment/i.test(title)) {
      throw fault('SEARCH_CHALLENGE', 'Search provider returned a verification challenge. No search results were established.');
    }
    const recognizedEmpty = [...html.matchAll(/<(?:div|section)\b[^>]*\bclass\s*=\s*(["'])(.*?)\1/gi)]
      .some(match => match[2].split(/\s+/).some(name => ['no-results', 'result--no-result'].includes(name)));
    if (!recognizedEmpty) throw fault('SEARCH_UNRECOGNIZED_RESPONSE', 'Search returned an unrecognized page; this does not establish that no matches exist.');
  }
  return { ok: true, query: q, results };
}

function unescapePdfLiteral(str) {
  return str.replace(/\\([nrt()\\]|[0-7]{1,3})/g, (_, tok) => {
    if (tok === 'n') return '\n';
    if (tok === 'r') return '\r';
    if (tok === 't') return '\t';
    if (tok === '(' || tok === ')' || tok === '\\') return tok;
    return String.fromCharCode(parseInt(tok, 8));
  });
}

function readPdfLiteralString(src, startIdx) {
  // startIdx points to '('; returns { value, nextIdx } or null if unterminated
  let i = startIdx + 1;
  let depth = 1;
  let raw = '';
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\') {
      if (i + 1 < len) {
        raw += ch + src[i + 1];
        i += 2;
        continue;
      }
      return null;
    }
    if (ch === '(') {
      depth += 1;
      raw += ch;
      i += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { value: unescapePdfLiteral(raw), nextIdx: i + 1 };
      raw += ch;
      i += 1;
    } else {
      raw += ch;
      i += 1;
    }
  }
  return null;
}

function skipWs(src, idx) {
  let i = idx;
  const len = src.length;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0) i += 1;
    else break;
  }
  return i;
}

function extractTextOps(chunk) {
  const src = String(chunk || '');
  const len = src.length;
  const out = [];
  let i = 0;
  while (i < len) {
    const ch = src[i];
    if (ch === '%') {
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      const parsed = readPdfLiteralString(src, i);
      if (!parsed) break;
      const afterWs = skipWs(src, parsed.nextIdx);
      if (src[afterWs] === 'T' && src[afterWs + 1] === 'j' && !/[A-Za-z0-9_]/.test(src[afterWs + 2] || '')) {
        out.push(parsed.value);
        i = afterWs + 2;
      } else {
        i = parsed.nextIdx;
      }
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let part = '';
      let closed = false;
      while (j < len) {
        const c = src[j];
        if (c === '(') {
          const parsed = readPdfLiteralString(src, j);
          if (!parsed) { j = len; break; }
          part += parsed.value;
          j = parsed.nextIdx;
        } else if (c === ']') {
          j += 1;
          closed = true;
          break;
        } else if ((c >= '0' && c <= '9') || c === '-' || c === '.') {
          let k = j + 1;
          while (k < len && ((src[k] >= '0' && src[k] <= '9') || src[k] === '.')) k += 1;
          const num = Number(src.slice(j, k));
          if (Number.isFinite(num) && num < -120) part += ' ';
          j = k;
        } else {
          j += 1;
        }
      }
      if (!closed) break;
      const afterWs = skipWs(src, j);
      if (src[afterWs] === 'T' && src[afterWs + 1] === 'J' && !/[A-Za-z0-9_]/.test(src[afterWs + 2] || '')) {
        if (part) out.push(part);
        i = afterWs + 2;
      } else {
        i = j;
      }
      continue;
    }
    i += 1;
  }
  return out.join(' ');
}

export function extractPdfText(buffer, maxChars = 48000) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (buf.length < 8 || !buf.subarray(0, 8).toString('latin1').includes('%PDF')) {
    throw fault('INVALID_PDF', 'File does not look like a valid PDF.');
  }
  const latin = buf.toString('latin1');
  const pieces = [];
  let pages = (latin.match(/\/Type\s*\/Page\b/g) || []).length || 1;

  // Extract from compressed FlateDecode streams as well as uncompressed content streams (bounded against zip bombs)
  const MAX_DECOMPRESSED_STREAM = 2 * 1024 * 1024;
  const MAX_TOTAL_DECOMPRESSED = 8 * 1024 * 1024;
  let totalDecompressed = 0;
  let streamCount = 0;
  let extractedChars = 0;
  let pos = 0;
  while (pos < latin.length && streamCount < 200 && totalDecompressed < MAX_TOTAL_DECOMPRESSED) {
    const start = latin.indexOf('stream', pos);
    if (start < 0) break;
    let bodyStart = start + 6;
    if (latin[bodyStart] === '\r' && latin[bodyStart + 1] === '\n') bodyStart += 2;
    else if (latin[bodyStart] === '\n') bodyStart += 1;
    else { pos = bodyStart; continue; }
    const end = latin.indexOf('endstream', bodyStart);
    if (end < 0) break;
    let bodyEnd = end;
    if (bodyEnd > bodyStart && latin[bodyEnd - 1] === '\n') bodyEnd -= 1;
    if (bodyEnd > bodyStart && latin[bodyEnd - 1] === '\r') bodyEnd -= 1;
    pos = end + 9;
    streamCount += 1;
    const rawSlice = latin.slice(bodyStart, bodyEnd);
    const rawStream = buf.subarray(bodyStart, bodyEnd);
    let decoded = null;
    try {
      const inflated = zlib.inflateSync(rawStream, { maxOutputLength: MAX_DECOMPRESSED_STREAM });
      totalDecompressed += inflated.length;
      decoded = inflated.toString('latin1');
    } catch (err) {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        totalDecompressed += MAX_DECOMPRESSED_STREAM;
      } else {
        try {
          const inflated = zlib.inflateRawSync(rawStream, { maxOutputLength: MAX_DECOMPRESSED_STREAM });
          totalDecompressed += inflated.length;
          decoded = inflated.toString('latin1');
        } catch (err2) {
          if (err2?.code === 'ERR_BUFFER_TOO_LARGE') totalDecompressed += MAX_DECOMPRESSED_STREAM;
          else if (rawSlice.length <= MAX_DECOMPRESSED_STREAM && totalDecompressed + rawSlice.length <= MAX_TOTAL_DECOMPRESSED) {
            totalDecompressed += rawSlice.length;
            decoded = rawSlice;
          } else {
            totalDecompressed += Math.min(rawSlice.length, MAX_DECOMPRESSED_STREAM);
            decoded = null;
          }
        }
      }
    }
    if (decoded && (decoded.includes('Tj') || decoded.includes('TJ'))) {
      const txt = extractTextOps(decoded).replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\u024f]/g, ' ').replace(/[ \t]+/g, ' ').trim();
      if (txt) { pieces.push(txt); extractedChars += txt.length; }
    }
    if (extractedChars > maxChars) break;
  }

  let text = pieces.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  const truncated = text.length > maxChars || ((streamCount >= 200 || totalDecompressed >= MAX_TOTAL_DECOMPRESSED) && latin.indexOf('stream', pos) !== -1);
  if (truncated) text = text.slice(0, maxChars);
  return { ok: true, pages, text, truncated };
}
