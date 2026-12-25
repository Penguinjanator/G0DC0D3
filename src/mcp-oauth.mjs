// @ts-check
// Browser sign-in for remote MCP servers: discovery (RFC 9728 and 8414), client
// registration (RFC 7591), then authorization code with PKCE and the resource
// parameter (RFC 8707). Tokens go to the same credential store as pasted ones.
import * as crypto from 'node:crypto';
import http from 'node:http';
import { isLoopbackUrl, parseMcpUrl } from './mcp-session.mjs';

const { createHash, randomBytes, timingSafeEqual } = /** @type {any} */ (crypto);
const ACCESS = 'MCP_OAUTH_ACCESS', REFRESH = 'MCP_OAUTH_REFRESH', SECRET = 'MCP_OAUTH_SECRET', META = 'MCP_OAUTH_META';
const HEADER = `Bearer \${${ACCESS}}`;
const REPLY_LIMIT = 256 * 1024, REPLY_TIMEOUT_MS = 15000, SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000, EARLY_MS = 60_000;

/** @param {string} code @param {string} message @param {number} [status] */
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const text = (/** @type {unknown} */ value, max = 8000) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n\0]/.test(value) ? value : '';

/**
 * Addresses here are chosen by the MCP server, so they get the same rules as its
 * own, and a server on the internet may not point the app at this computer.
 * @param {unknown} raw @param {URL} server
 */
function remoteUrl(raw, server) {
  const url = parseMcpUrl(String(raw || ''));
  if (isLoopbackUrl(url) && !isLoopbackUrl(server)) throw fail('MCP_OAUTH_DISCOVERY', 'The server sent a sign-in address on this computer, which is not allowed.');
  return url;
}

/** @param {URL} url @param {RequestInit} init @param {{ signal?: AbortSignal | null, assertAllowed?: () => void, onOutbound?: (entry: any) => void }} options */
async function fetchJson(url, init, { signal, assertAllowed = () => {}, onOutbound }) {
  assertAllowed();
  onOutbound?.({ providerId: 'mcp-sign-in', host: url.host, protocol: 'oauth', zdrClass: 'third_party', zdrFlags: [], secretsRedacted: 0, blocked: false });
  const timeout = AbortSignal.timeout(REPLY_TIMEOUT_MS);
  const response = await fetch(url, { ...init, redirect: 'error', credentials: 'omit', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  let body = '', size = 0;
  const decoder = new TextDecoder();
  for await (const chunk of /** @type {any} */ (response.body || [])) {
    size += chunk.length;
    if (size > REPLY_LIMIT) throw fail('MCP_OAUTH_DISCOVERY', 'The sign-in server sent too much data.');
    body += decoder.decode(chunk, { stream: true });
  }
  let json = null;
  try { json = JSON.parse(body); } catch {}
  return { status: response.status, ok: response.ok, headers: response.headers, json: json && typeof json === 'object' && !Array.isArray(json) ? json : null };
}

/** Well-known addresses, most specific first. @param {URL} base @param {string} name */
function wellKnown(base, name) {
  const suffix = base.pathname.replace(/\/+$/, '');
  return [...new Set([`${base.origin}/.well-known/${name}${suffix}`, `${base.origin}/.well-known/${name}`])];
}
/** @param {string[]} addresses @param {URL} server @param {any} options */
async function firstJson(addresses, server, options) {
  for (const address of addresses) {
    const reply = await fetchJson(remoteUrl(address, server), { headers: { accept: 'application/json' } }, options).catch(cause => { if (options.signal?.aborted || cause?.code) throw cause; return null; });
    if (reply?.ok && reply.json) return reply.json;
  }
  return null;
}

/** Find where and how to sign in. @param {URL} server @param {any} options */
export async function discoverOAuth(server, options) {
  // An unauthenticated request makes the server name its metadata address.
  const probe = await fetchJson(server, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'g0dc0d3', version: '1' } } }) }, options).catch(cause => { if (options.signal?.aborted || cause?.code) throw cause; return null; });
  if (probe?.ok) throw fail('MCP_OAUTH_NOT_NEEDED', 'This server answered without signing in, so no sign-in is needed.');
  const challenge = probe?.headers.get('www-authenticate') || '';
  const parameter = (/** @type {string} */ name) => new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"([^"]{1,2000})"|([^\\s,"]{1,2000}))`, 'i').exec(challenge)?.slice(1).find(Boolean) || '';
  const named = parameter('resource_metadata');
  const resource = await firstJson(named ? [named] : wellKnown(server, 'oauth-protected-resource'), server, options);
  if (resource) {
    // RFC 9728 section 3.3: metadata for another resource must not be used.
    const claimed = remoteUrl(resource.resource, server), base = claimed.pathname.replace(/\/+$/, '');
    if (claimed.origin !== server.origin || !(server.pathname === claimed.pathname || `${server.pathname}/`.startsWith(`${base}/`))) throw fail('MCP_OAUTH_DISCOVERY', 'The server\'s sign-in details are for a different address.');
  }
  const issuer = remoteUrl(Array.isArray(resource?.authorization_servers) && resource.authorization_servers[0] || server.origin, server);
  const meta = await firstJson([...wellKnown(issuer, 'oauth-authorization-server'), ...wellKnown(issuer, 'openid-configuration'), `${issuer.href.replace(/\/+$/, '')}/.well-known/openid-configuration`], server, options);
  if (!meta) throw fail('MCP_OAUTH_UNSUPPORTED', 'This server does not offer browser sign-in. Paste an access token instead.');
  const same = (/** @type {unknown} */ value) => String(value || '').replace(/\/+$/, '');
  if (same(meta.issuer) !== same(issuer.href)) throw fail('MCP_OAUTH_DISCOVERY', 'The sign-in server\'s details do not match its address.');
  if (!Array.isArray(meta.code_challenge_methods_supported) || !meta.code_challenge_methods_supported.includes('S256')) throw fail('MCP_OAUTH_UNSUPPORTED', 'The sign-in server does not support PKCE, which is required to protect the sign-in.');
  const scopes = parameter('scope') || (Array.isArray(resource?.scopes_supported) ? resource.scopes_supported.filter((/** @type {unknown} */ item) => /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(String(item))).slice(0, 50).join(' ') : '');
  return {
    issuer: String(meta.issuer), resource: resource ? String(resource.resource) : server.href, scope: text(scopes, 2000),
    authorizationEndpoint: remoteUrl(meta.authorization_endpoint, server).href, tokenEndpoint: remoteUrl(meta.token_endpoint, server).href,
    registrationEndpoint: meta.registration_endpoint ? remoteUrl(meta.registration_endpoint, server).href : '',
    issParameter: meta.authorization_response_iss_parameter_supported === true,
  };
}

/** @param {any} details @param {Record<string, string>} fields @param {URL} server @param {any} options */
async function requestToken(details, fields, server, options) {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  const body = new URLSearchParams({ ...fields, resource: details.resource });
  if (details.clientSecret && details.authMethod === 'client_secret_basic') headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(details.clientId)}:${encodeURIComponent(details.clientSecret)}`).toString('base64')}`;
  else { body.set('client_id', details.clientId); if (details.clientSecret) body.set('client_secret', details.clientSecret); }
  const reply = await fetchJson(remoteUrl(details.tokenEndpoint, server), { method: 'POST', headers, body: body.toString() }, options);
  const access = text(reply.json?.access_token, 16000);
  if (!reply.ok || !access) throw Object.assign(fail('MCP_OAUTH_REFUSED', 'The sign-in server did not accept this sign-in. Sign in again.', 502), { rejected: reply.status >= 400 && reply.status < 500 });
  if (reply.json.token_type && !/^bearer$/i.test(reply.json.token_type)) throw fail('MCP_OAUTH_UNSUPPORTED', 'The sign-in server uses a token type that is not supported.');
  const seconds = Number(reply.json.expires_in);
  return { access, refresh: text(reply.json.refresh_token, 16000), expiresAt: Number.isFinite(seconds) && seconds > 0 ? Date.now() + Math.min(seconds, 31_536_000) * 1000 : 0 };
}

/** @param {any} details @param {{ access: string, refresh: string, expiresAt: number }} token */
const credentialsFor = (details, token) => ({
  [ACCESS]: token.access, ...(token.refresh ? { [REFRESH]: token.refresh } : {}), ...(details.clientSecret ? { [SECRET]: details.clientSecret } : {}),
  [META]: JSON.stringify({ issuer: details.issuer, resource: details.resource, tokenEndpoint: details.tokenEndpoint, clientId: details.clientId, authMethod: details.authMethod, expiresAt: token.expiresAt }),
});

export const usesOAuth = (/** @type {any} */ server) => Boolean(server?.url && server.headers?.Authorization === HEADER);

/**
 * One sign-in at a time. Its listener exists only while the browser is away and
 * is separate from the app's own server, so no app cookie or route is exposed.
 * @param {{ registry: any, outbound: () => any, onSignedIn?: (name: string) => any }} options
 */
export function createMcpSignIn({ registry, outbound, onSignedIn = () => {} }) {
  /** @type {any} */
  let current = null;
  const view = () => current ? { name: current.name, status: current.status, ...(current.error ? { error: current.error } : {}), ...(current.status === 'waiting' ? { authorizationUrl: current.authorizationUrl } : {}) } : { status: 'idle' };
  const finish = (/** @type {any} */ attempt, /** @type {string} */ status, error = '') => {
    if (!['starting', 'waiting', 'finishing'].includes(attempt.status)) return;
    Object.assign(attempt, { status, error, authorizationUrl: '', verifier: '' });
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    attempt.listener?.close();
  };

  /** @param {{ name: string, clientId?: string }} input */
  async function start({ name, clientId = '' }) {
    if (current) finish(current, 'cancelled');
    const { policySignal = null, assertAllowed, onOutbound } = outbound(), controller = new AbortController();
    /** @type {any} */
    const attempt = current = { name, status: 'starting', error: '', controller, authorizationUrl: '' };
    const options = { assertAllowed, onOutbound, signal: policySignal ? AbortSignal.any([policySignal, controller.signal]) : controller.signal };
    policySignal?.addEventListener('abort', () => finish(attempt, 'cancelled', 'Privacy settings changed, so the sign-in was stopped.'), { once: true });
    try {
      const saved = (await registry.load())[name];
      if (!saved?.url) throw fail('MCP_NOT_FOUND', 'Add this remote server first.', 404);
      const server = parseMcpUrl(saved.url), details = /** @type {any} */ (await discoverOAuth(server, options));
      const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url');
      const listener = attempt.listener = http.createServer((req, res) => { void callback(req, res); });
      await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', () => resolve(undefined)); });
      const redirectUri = `http://127.0.0.1:${/** @type {any} */ (listener.address()).port}/callback`;
      if (clientId) Object.assign(details, { clientId: text(clientId, 500), authMethod: 'none' });
      else {
        if (!details.registrationEndpoint) throw fail('MCP_OAUTH_CLIENT_ID', 'This server does not register apps by itself. Create an app in its settings, then enter that app\'s client ID.');
        const reply = await fetchJson(remoteUrl(details.registrationEndpoint, server), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ client_name: 'G0DC0D3', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(details.scope ? { scope: details.scope } : {}) }) }, options);
        const id = text(reply.json?.client_id, 2000);
        if (!reply.ok || !id) throw fail('MCP_OAUTH_CLIENT_ID', 'This server refused to register the app. Create an app in its settings, then enter that app\'s client ID.');
        Object.assign(details, { clientId: id, clientSecret: text(reply.json.client_secret), authMethod: reply.json.client_secret && reply.json.token_endpoint_auth_method !== 'client_secret_post' ? 'client_secret_basic' : 'none' });
      }
      const url = new URL(details.authorizationEndpoint);
      for (const [key, value] of Object.entries({ response_type: 'code', client_id: details.clientId, redirect_uri: redirectUri, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state, resource: details.resource, ...(details.scope ? { scope: details.scope } : {}) })) url.searchParams.set(key, value);
      if (attempt.status !== 'starting') throw fail('MCP_OAUTH_CANCELLED', 'This sign-in was stopped.', 409);
      Object.assign(attempt, { status: 'waiting', authorizationUrl: url.href });
      attempt.timer = setTimeout(() => finish(attempt, 'failed', 'The sign-in took too long. Start again.'), SIGN_IN_TIMEOUT_MS);
      attempt.timer.unref?.();
      return view();

      /** @param {any} req @param {any} res */
      async function callback(req, res) {
        const page = (/** @type {number} */ status, /** @type {string} */ message) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", connection: 'close' }).end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>G0DC0D3</title><body style="font:16px system-ui;max-width:32rem;margin:20vh auto;padding:0 1rem"><p>${message}</p>`);
        const query = new URL(req.url || '/', redirectUri), given = Buffer.from(query.searchParams.get('state') || ''), wanted = Buffer.from(state);
        // Host stops DNS rebinding. A wrong state is someone else's request: ignore it and keep waiting.
        if (req.method !== 'GET' || query.pathname !== '/callback' || req.headers.host !== new URL(redirectUri).host || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return page(400, 'This is not the sign-in G0DC0D3 is waiting for.');
        if (attempt.status !== 'waiting') return page(410, 'This sign-in has already finished.');
        attempt.status = 'finishing';
        try {
          const iss = query.searchParams.get('iss');
          if (iss ? iss !== details.issuer : details.issParameter) throw fail('MCP_OAUTH_REFUSED', 'The reply came from a different sign-in server.');
          const code = text(query.searchParams.get('code'));
          if (query.searchParams.has('error') || !code) throw fail('MCP_OAUTH_REFUSED', query.searchParams.get('error') === 'access_denied' ? 'Access was declined on the sign-in page.' : 'The sign-in page returned an error. Start again.');
          const token = await requestToken(details, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }, server, options);
          const latest = (await registry.load())[name];
          if (latest?.url !== saved.url) throw fail('MCP_OAUTH_CANCELLED', 'This server was changed during sign-in. Start again.');
          await registry.upsert({ name, url: saved.url, headers: { ...latest.headers, Authorization: HEADER }, env: { ...withoutTokens(latest.env), ...credentialsFor(details, token) }, enabled: latest.enabled, source: latest.source, description: latest.description });
          await onSignedIn(name);
          page(200, 'You\'re signed in. You can close this tab and return to G0DC0D3.');
          finish(attempt, 'signed_in');
        } catch (cause) {
          const error = /** @type {any} */ (cause)?.code ? /** @type {any} */ (cause).message : 'The sign-in could not be completed. Start again.';
          page(400, 'The sign-in did not finish. Return to G0DC0D3 to see why.');
          finish(attempt, 'failed', error);
        }
      }
    } catch (cause) {
      const known = /** @type {any} */ (cause);
      const error = known?.code && known?.status ? known : fail('MCP_OAUTH_UNREACHABLE', 'The sign-in server could not be reached. Check your connection and privacy settings.', 502);
      finish(attempt, 'failed', error.message);
      throw error;
    }
  }
  return { start, view, cancel: () => { if (current) finish(current, 'cancelled'); return view(); } };
}

/** @param {Record<string, string>} [env] */
export const withoutTokens = (env = {}) => Object.fromEntries(Object.entries(env).filter(([key]) => ![ACCESS, REFRESH, SECRET, META].includes(key)));

/** @type {WeakMap<object, Map<string, Promise<any>>>} */
const refreshing = new WeakMap();
/**
 * Return the server with a usable access token, renewing it when it is about to
 * expire or was just refused. Parallel calls share one renewal, because many
 * servers accept each refresh token only once.
 * @param {any} registry @param {any} server @param {{ force?: boolean, signal?: AbortSignal | null, assertAllowed?: () => void }} [options]
 */
export async function withFreshToken(registry, server, { force = false, signal = null, assertAllowed } = {}) {
  if (!usesOAuth(server) || server.needsCredentials) return server;
  const read = (/** @type {any} */ item) => { try { return JSON.parse(item.env[META]); } catch { return null; } };
  const meta = read(server);
  if (!meta || !(force || (meta.expiresAt && meta.expiresAt - EARLY_MS < Date.now()))) return server;
  let jobs = refreshing.get(registry);
  if (!jobs) refreshing.set(registry, jobs = new Map());
  let job = jobs.get(server.name);
  if (!job) {
    job = (async () => {
      const latest = (await registry.load())[server.name], details = latest && usesOAuth(latest) && read(latest);
      if (!details) throw fail('MCP_UNAUTHORIZED', 'Sign in to this MCP server again in Settings.');
      if (latest.env[ACCESS] !== server.env[ACCESS]) return latest; // Another call already renewed it.
      if (!latest.env[REFRESH]) throw fail('MCP_UNAUTHORIZED', 'Your sign-in to this MCP server has expired. Sign in again in Settings.');
      const token = await requestToken({ ...details, clientSecret: latest.env[SECRET] || '' }, { grant_type: 'refresh_token', refresh_token: latest.env[REFRESH] }, parseMcpUrl(latest.url), { signal: null, assertAllowed })
        .catch(cause => { throw cause.rejected ? fail('MCP_UNAUTHORIZED', 'Your sign-in to this MCP server has expired. Sign in again in Settings.') : fail('MCP_CONNECTION_FAILED', 'The MCP sign-in server could not be reached. Try again shortly.'); });
      return registry.upsert({ ...latest, env: { ...withoutTokens(latest.env), ...credentialsFor({ ...details, clientSecret: latest.env[SECRET] || '' }, { ...token, refresh: token.refresh || latest.env[REFRESH] }) } });
    })().finally(() => jobs.delete(server.name));
    jobs.set(server.name, job);
  }
  if (!signal) return job;
  signal.throwIfAborted();
  return Promise.race([job, new Promise((_, reject) => signal.addEventListener('abort', () => reject(fail('MCP_CANCELLED', 'MCP request cancelled.')), { once: true }))]);
}
