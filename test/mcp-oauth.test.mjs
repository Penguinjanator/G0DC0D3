import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createMcpRegistry } from '../src/mcp-credentials.mjs';
import { createMcpSignIn, discoverOAuth, usesOAuth, withFreshToken } from '../src/mcp-oauth.mjs';
import { probeMcpServer } from '../src/mcp-registry.mjs';

async function world(t, change = {}) {
  const state = { registered: null, code: null, access: 'access-1', refresh: 'refresh-1', renewals: 0, tokenCalls: [], ...change };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const base = `http://127.0.0.1:${server.address().port}`, url = new URL(req.url, base);
    const json = (status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
    if (url.pathname === '/mcp') {
      if (req.headers.authorization !== `Bearer ${state.access}`) return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="${base}/meta", scope="read write"` });
      const message = JSON.parse(body || '{}');
      if (message.id === undefined) return res.writeHead(202).end();
      return json(200, { jsonrpc: '2.0', id: message.id, result: message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's' } } : message.method === 'tools/list' ? { tools: [{ name: 'x' }] } : {} });
    }
    if (url.pathname === '/meta') return json(200, { resource: state.resource || `${base}/mcp`, authorization_servers: [`${base}/tenant`] });
    if (url.pathname === '/.well-known/oauth-authorization-server/tenant') return json(200, { issuer: state.issuer || `${base}/tenant`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: state.noRegistration ? undefined : `${base}/register`, code_challenge_methods_supported: state.noPkce ? undefined : ['S256'], authorization_response_iss_parameter_supported: true });
    if (url.pathname === '/register') { state.registered = JSON.parse(body); return json(201, { client_id: 'client-1' }); }
    if (url.pathname === '/token') {
      const form = Object.fromEntries(new URLSearchParams(body));
      state.tokenCalls.push(form);
      if (form.grant_type === 'refresh_token') {
        await new Promise(resolve => setTimeout(resolve, 60));
        if (form.refresh_token !== state.refresh) return json(400, { error: 'invalid_grant' });
        state.renewals++; state.access = `access-r${state.renewals}`; state.refresh = `refresh-r${state.renewals}`;
      } else if (form.code !== 'good' || createHash('sha256').update(form.code_verifier).digest('base64url') !== state.challenge) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: state.access, refresh_token: state.refresh, token_type: 'Bearer', expires_in: state.expiresIn ?? 3600 });
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-oauth-')), registry = createMcpRegistry(dir);
  const base = `http://127.0.0.1:${server.address().port}`;
  await registry.upsert({ name: 'docs', url: `${base}/mcp` });
  const signIn = createMcpSignIn({ registry, outbound: () => ({}) });
  t.after(async () => { signIn.cancel(); server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const begin = async (input = {}) => {
    const { authorizationUrl } = await signIn.start({ name: 'docs', ...input }), url = new URL(authorizationUrl);
    state.challenge = url.searchParams.get('code_challenge');
    return { url, back: (values, headers) => { const to = new URL(url.searchParams.get('redirect_uri')); for (const [key, value] of Object.entries({ state: url.searchParams.get('state'), iss: `${base}/tenant`, code: 'good', ...values })) if (value !== null) to.searchParams.set(key, value); return fetch(to, { headers }); } };
  };
  return { state, registry, signIn, begin, base, dir, saved: async () => (await registry.load()).docs };
}

test('signing in stores the token out of the config file and the server then works', async t => {
  const w = await world(t), { url, back } = await w.begin();
  assert.deepEqual(['response_type', 'code_challenge_method', 'resource', 'scope'].map(key => url.searchParams.get(key)), ['code', 'S256', `${w.base}/mcp`, 'read write']);
  assert.deepEqual(w.state.registered.redirect_uris, [url.searchParams.get('redirect_uri')]);
  assert.equal((await back({})).status, 200);
  assert.deepEqual(w.signIn.view(), { name: 'docs', status: 'signed_in' });
  const server = await w.saved();
  assert.equal(usesOAuth(server), true);
  assert.equal((await probeMcpServer(server)).toolCount, 1);
  assert.doesNotMatch(await fs.readFile(path.join(w.dir, 'mcp-servers.json'), 'utf8'), /access-1|refresh-1/);
  assert.ok(w.registry.secrets().includes('refresh-1'), 'known to the redactor');
  await assert.rejects(back({}), /fetch failed/, 'the listener is gone');
});

test('a forged reply is ignored and a mismatched sign-in server is refused', async t => {
  const w = await world(t);
  let attempt = await w.begin();
  assert.equal((await attempt.back({ state: 'x'.repeat(43) })).status, 400);
  assert.equal(w.signIn.view().status, 'waiting', 'a stranger cannot end the sign-in');
  assert.equal((await attempt.back({})).status, 200, 'the real reply still works');
  for (const [values, message] of [[{ iss: 'https://evil.example' }, /different sign-in server/], [{ iss: null }, /different sign-in server/], [{ error: 'access_denied', code: null }, /declined/], [{ code: 'stolen' }, /did not accept/]]) {
    attempt = await w.begin();
    assert.equal((await attempt.back(values)).status, 400);
    assert.match(w.signIn.view().error, message);
  }
});

test('unsafe or mismatched server details stop the sign-in before the browser opens', async t => {
  for (const [change, message] of [[{ noPkce: true }, /PKCE/], [{ issuer: 'https://other.example' }, /do not match/], [{ resource: 'https://other.example/mcp' }, /different address/], [{ noRegistration: true }, /client ID/]]) {
    const w = await world(t, change);
    await assert.rejects(w.signIn.start({ name: 'docs' }), message);
  }
  const manual = await world(t, { noRegistration: true }), { url } = await manual.begin({ clientId: 'mine' });
  assert.equal(url.searchParams.get('client_id'), 'mine');
  // A server on the internet must not steer the app to services on this computer.
  const real = globalThis.fetch, asked = [];
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async address => { asked.push(String(address)); return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="http://127.0.0.1:8080/admin"' } }); };
  await assert.rejects(discoverOAuth(new URL('https://mcp.example.com/mcp'), {}), /on this computer/);
  assert.deepEqual(asked, ['https://mcp.example.com/mcp']);
});

test('an expiring sign-in is renewed once for parallel calls, and asks again when refused', async t => {
  const w = await world(t, { expiresIn: 5 });
  await (await w.begin()).back({});
  const stale = await w.saved();
  w.state.expiresIn = 3600;
  const fresh = await Promise.all([1, 2, 3].map(() => withFreshToken(w.registry, stale)));
  assert.equal(w.state.renewals, 1);
  assert.deepEqual(new Set(fresh.map(server => server.env.MCP_OAUTH_ACCESS)), new Set(['access-r1']));
  assert.equal(w.state.tokenCalls.at(-1).resource, `${w.base}/mcp`);
  assert.equal((await withFreshToken(w.registry, fresh[0])).env.MCP_OAUTH_ACCESS, 'access-r1');
  assert.equal(w.state.renewals, 1, 'a valid token is left alone');
  assert.equal((await withFreshToken(w.registry, fresh[0], { force: true })).env.MCP_OAUTH_ACCESS, 'access-r2');
  w.state.refresh = 'revoked elsewhere';
  await assert.rejects(withFreshToken(w.registry, await w.saved(), { force: true }), /Sign in again/);
});
