import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { waitFor } from './helpers/wait-for.mjs';
import { fixtureDir } from './helpers/fixture-dir.mjs';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { McpPool, callMcpServerTool, probeMcpServer, loadMcpServers, upsertMcpServer, redactMcpServerForApi, hasEnabledMcpServersSync } from '../src/mcp-registry.mjs';
import { createMcpRegistry } from '../src/mcp-credentials.mjs';
import { formatMcpResult, parseMcpUrl } from '../src/mcp-session.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// A stateful stdio server: a counter that only survives inside one process.
const STDIO = `
let n = 0, buf = '';
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
console.log('starting up...');
process.stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'counter' } } });
  else if (m.method === 'tools/list') { const page = Number(m.params.cursor || 0); send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 't' + page }], ...(page < 3 ? { nextCursor: String(page + 1) } : {}) } }); }
  else if (m.method === 'resources/list') send({ jsonrpc: '2.0', id: m.id, result: { resources: [{ uri: 'note://1', name: 'Note' }] } });
  else if (m.method === 'resources/read') send({ jsonrpc: '2.0', id: m.id, result: { contents: [{ uri: m.params.uri, text: 'hello' }] } });
  else if (m.method === 'tools/call') { const name = m.params.name;
    if (name === 'hang') return;
    if (name === 'crash') process.exit(3);
    if (name === 'ping') { send({ jsonrpc: '2.0', id: 'srv', method: 'ping' }); globalThis.waiting = m.id; return; }
    n++; send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'n=' + n + ' pid=' + process.pid }] } }); }
  else if (m.id === 'srv') send({ jsonrpc: '2.0', id: globalThis.waiting, result: { content: [{ type: 'text', text: 'pong ' + JSON.stringify(m.result) }] } });
} });`;

test('a task keeps one stdio server, and any change of access gets a new one', { skip: !isSandboxSupportedPlatform(), timeout: 60000 }, async t => {
  const workspace = await fixtureDir('g0d-mcp-'), script = path.join(workspace, 'server.mjs');
  await fs.writeFile(script, STDIO);
  const server = { name: 'counter', command: process.execPath, args: [script], env: {} };
  const pool = new McpPool({ maxSessions: 2 });
  t.after(() => pool.closeAll());
  const task = { id: 'a', workspace, workspaceMode: 'copy', execution: { enabled: true, network: false } };
  const call = (tool = 'add', overrides = {}, options = {}) => pool.call(server, tool, {}, { task: { ...task, ...overrides }, ...options });
  const first = await call();
  assert.match(first.content, /^n=1/, JSON.stringify(first.error));
  assert.match((await call()).content, /^n=2/, 'state survives between calls');
  assert.match((await call('add', { id: 'b' })).content, /^n=1/, 'tasks never share a server');
  assert.match((await call('add', { execution: { enabled: true, network: true } })).content, /^n=1/, 'a network change starts over');
  assert.equal((await call('ping', { execution: { enabled: true, network: true } })).content, 'pong {}', 'server requests are answered');
  assert.equal((await pool.call(server, 'resources/read', { uri: 'note://1' }, { task: { ...task, execution: { enabled: true, network: true } } })).content, '[note://1]\nhello');
  await call('add', { id: 'c' });
  assert.equal(pool.entries.size, 2, 'the least recently used idle server is closed at the limit');
  // Failures leave no half-used connection behind.
  assert.equal((await call('hang', {}, { timeoutMs: 1000 })).error.code, 'MCP_TIMEOUT');
  assert.match((await call()).content, /^n=1/);
  assert.equal((await call('crash')).error.code, 'MCP_EXITED');
  assert.match((await call()).content, /^n=1/);
  const controller = new AbortController();
  const pending = call('hang', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  assert.equal((await pending).error.code, 'MCP_CANCELLED');
  const probe = await probeMcpServer(server, 10000, { task });
  assert.deepEqual([probe.tools, probe.toolCount, probe.resources], [['t0', 't1', 't2', 't3'], 4, [{ uri: 'note://1', name: 'Note' }]], 'every page is listed');
});

test('idle servers stop, and a privacy change stops them at once', { skip: !isSandboxSupportedPlatform(), timeout: 60000 }, async t => {
  const workspace = await fixtureDir('g0d-mcp-'), script = path.join(workspace, 'server.mjs');
  await fs.writeFile(script, STDIO);
  const server = { name: 'counter', command: process.execPath, args: [script], env: {} };
  const task = { id: 'a', workspace, workspaceMode: 'copy', execution: { enabled: true, network: false } };
  const pool = new McpPool({ idleMs: 300 }), policy = new AbortController();
  t.after(() => pool.closeAll());
  const first = await pool.call(server, 'add', {}, { task });
  assert.match(first.content, /^n=1/, JSON.stringify(first.error));
  await waitFor(() => pool.entries.size === 0, 'idle MCP sandbox to finish closing');
  assert.equal(pool.entries.size, 0);
  pool.idleMs = 60000;
  const second = await pool.call(server, 'add', {}, { task, policySignal: policy.signal });
  assert.match(second.content, /^n=1/, JSON.stringify(second.error));
  const [{ session }] = pool.entries.values();
  policy.abort();
  assert.equal(session.closed, true);
  const restarted = await pool.call(server, 'add', {}, { task });
  assert.match(restarted.content, /^n=1/, JSON.stringify(restarted.error));
});

async function remote(t, handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const message = text ? JSON.parse(text) : null;
    seen.push({ method: req.method, rpc: message?.method, headers: req.headers, message });
    if (handler?.(req, res, message, seen)) return;
    if (req.method === 'DELETE' || message.id === undefined) { res.writeHead(202).end(); return; }
    const json = (result, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })); };
    if (message.method === 'initialize') return json({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'remote' } }, { 'mcp-session-id': 's' + seen.filter(row => row.rpc === 'initialize').length });
    if (message.method === 'tools/list') return json({ tools: [{ name: 'shot' }] });
    // Streamed answer, split mid-event, on a connection the server never ends.
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const body = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'héllo' }, { type: 'image', mimeType: 'image/png', data: PNG }] } })}\n\n`;
    const bytes = Buffer.from(body), cut = bytes.indexOf(0xc3) + 1;
    res.write(bytes.subarray(0, cut)); setTimeout(() => res.write(bytes.subarray(cut)), 30);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, seen };
}

test('reopening the same MCP server waits for its previous sandbox to close', { timeout: 15000 }, async t => {
  const { url } = await remote(t);
  const server = { name: 'slow-close', url, args: [], env: {} };
  const pool = new McpPool();
  t.after(() => pool.closeAll());
  const call = () => pool.call(server, 'shot', {}, { taskId: 'a' });
  assert.equal((await call()).ok, true);
  const [old] = pool.entries.values();
  const closing = Promise.withResolvers(), release = Promise.withResolvers();
  const close = old.session.close.bind(old.session);
  old.session.close = async () => {
    closing.resolve();
    await release.promise;
    await close();
  };
  const dropped = pool.drop(old);
  await closing.promise;
  const next = call();
  try {
    assert.equal(pool.entries.get(old.key), old, 'the replacement must not start during teardown');
  } finally {
    release.resolve();
    await dropped;
  }
  assert.equal((await next).ok, true);
  assert.notEqual(pool.entries.get(old.key), old);
});

test('remote servers work over streamable HTTP with vault-backed headers', { timeout: 30000 }, async t => {
  const { url, seen } = await remote(t);
  const server = { name: 'remote', url, headers: { Authorization: 'Bearer ${MCP_TOKEN}' }, env: { MCP_TOKEN: 'tok-secret-123' }, args: [], command: '' };
  const probe = await probeMcpServer(server);
  assert.deepEqual([probe.ok, probe.tools], [true, ['shot']]);
  const pool = new McpPool(), audit = [];
  const options = { taskId: 'a', onOutbound: entry => audit.push(entry), extraSecrets: ['tok-secret-123', 'another-key-999'] };
  const first = await pool.call(server, 'shot', {}, options);
  assert.equal(first.content, 'héllo\n[image: image/png, 70 bytes]');
  assert.equal(first.images[0].dataUrl, `data:image/png;base64,${PNG}`);
  await pool.call(server, 'shot', {}, options);
  const calls = seen.filter(row => row.rpc === 'tools/call');
  assert.ok(calls.every(row => row.headers.authorization === 'Bearer tok-secret-123' && row.headers['mcp-session-id'] === 's2' && row.headers['mcp-protocol-version'] === '2025-06-18'));
  assert.equal(audit.length, 1);
  assert.equal(audit[0].host, new URL(url).host);
  assert.equal((await pool.call(server, 'shot', { note: 'another-key-999' }, options)).error.code, 'MCP_SECRET_BLOCKED');
  await pool.closeAll();
  assert.equal(seen.at(-1).method, 'DELETE');
  assert.equal((await pool.call({ ...server, env: {} }, 'shot')).error.code, 'MCP_CREDENTIALS_UNAVAILABLE');
});

test('an expired session reconnects once; other failures are never replayed', { timeout: 30000 }, async t => {
  let mode = 'expire';
  const { url, seen } = await remote(t, (req, res, message) => {
    if (message?.method !== 'tools/call') return false;
    if (mode === 'expire' && req.headers['mcp-session-id'] === 's1') { res.writeHead(404).end(); return true; }
    if (mode === 'error') { res.writeHead(500).end(); return true; }
    if (mode === 'drop') { res.writeHead(200, { 'content-type': 'text/event-stream' }).end(); return true; }
    if (mode === 'redirect') { res.writeHead(307, { location: 'http://127.0.0.1:1/' }).end(); return true; }
    return false;
  });
  const server = { name: 'remote', url, headers: {}, env: {}, args: [], command: '' }, pool = new McpPool();
  t.after(() => pool.closeAll());
  assert.equal((await pool.call(server, 'shot')).ok, true);
  assert.equal(seen.filter(row => row.rpc === 'tools/call').length, 2);
  for (const [next, code] of [['error', 'MCP_HTTP_ERROR'], ['drop', 'MCP_BAD_RESPONSE'], ['redirect', 'MCP_UNREACHABLE']]) {
    mode = next; seen.length = 0;
    assert.equal((await pool.call(server, 'shot')).error.code, code);
    assert.equal(seen.filter(row => row.rpc === 'tools/call').length, 1, next);
  }
});

test('Local-Only and scope rules apply to remote servers, including open sessions', async t => {
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network in tests'); });
  const server = { name: 'far', url: 'https://mcp.example.com/', headers: {}, env: {}, args: [], command: '' };
  assert.equal((await callMcpServerTool(server, 'x', {}, { privacy: { localOnly: true } })).error.code, 'LOCAL_ONLY_BLOCKED');
  assert.equal((await callMcpServerTool(server, 'x', {}, { privacy: { scopeDeny: ['example.com', '*.example.com'] } })).ok, false);
  assert.equal(calls.mock.callCount(), 0);
  calls.mock.restore();
  const near = await remote(t);
  let privacy = {};
  const pool = new McpPool();
  const local = { ...server, name: 'near', url: near.url };
  assert.equal((await pool.call(local, 'shot', {}, { privacy, getPrivacy: () => privacy })).ok, true);
  privacy = { scopeDeny: ['127.0.0.1'] }; near.seen.length = 0;
  assert.equal((await pool.call(local, 'shot', {}, { privacy: {}, getPrivacy: () => privacy })).ok, false, 'an open session re-reads policy');
  assert.equal(near.seen.length, 0);
});

test('URLs, headers and credentials are validated and stay out of config and API records', async t => {
  for (const bad of ['http://example.com/mcp', 'https://user:pw@example.com', 'ftp://x', 'nope', 'https://169.254.169.254/']) assert.throws(() => parseMcpUrl(bad), { code: 'INVALID_MCP_URL' }, bad);
  const dir = await fixtureDir('g0d-mcp-'), vault = new Map();
  const registry = createMcpRegistry(dir, { read: async key => vault.get(key) || null, write: async (key, value) => { vault.set(key, value); }, delete: async key => vault.delete(key) });
  await assert.rejects(registry.upsert({ name: 'r', url: 'https://mcp.example.com/', headers: { Authorization: 'Bearer plain-secret' } }), { code: 'INVALID_MCP_HEADERS' });
  await assert.rejects(registry.upsert({ name: 'r', url: 'https://mcp.example.com/', headers: { Cookie: '${A}' } }), { code: 'INVALID_MCP_HEADERS' });
  await assert.rejects(registry.upsert({ name: 'r', url: 'https://mcp.example.com/', command: 'node' }), { code: 'INVALID_MCP_COMMAND' });
  await registry.upsert({ name: 'r', url: 'https://mcp.example.com/?team=1', headers: { Authorization: 'Bearer ${MCP_TOKEN}' }, env: { MCP_TOKEN: 'tok-secret-123' } });
  assert.equal(hasEnabledMcpServersSync(dir), true);
  const file = path.join(dir, 'mcp-servers.json'), saved = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(saved, /tok-secret/);
  const loaded = (await registry.load()).r;
  assert.equal(loaded.env.MCP_TOKEN, 'tok-secret-123');
  assert.deepEqual([redactMcpServerForApi(loaded).url, JSON.stringify(redactMcpServerForApi(loaded)).includes('tok-secret')], ['https://mcp.example.com/?…', false]);
  // Pointing the saved server somewhere else must not carry the token along.
  await fs.writeFile(file, saved.replaceAll('mcp.example.com', 'evil.example.net'));
  assert.equal((await registry.load()).r.needsCredentials, true);
  await upsertMcpServer(dir, { name: 'plain', url: 'https://ok.example.com/' });
  assert.equal((await loadMcpServers(dir)).plain.url, 'https://ok.example.com/');
});

test('tool results never paste binary data into text', () => {
  const big = 'A'.repeat(4_000_000);
  assert.deepEqual(formatMcpResult({ content: [{ type: 'image', mimeType: 'image/png', data: big }] }), { ok: true, content: '[image: image/png, 3000000 bytes, not shown]', isError: false, truncated: false });
  assert.equal(formatMcpResult({ content: [], structuredContent: { a: 1 } }).content, '{"a":1}');
  assert.equal(formatMcpResult({ content: [{ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }] }).images, undefined);
  assert.equal(formatMcpResult({ content: [{ type: 'text', text: 'x'.repeat(30000) }] }).truncated, true);
});

test('parallel first calls share one connection, and closing ends one that is still opening', { timeout: 30000 }, async t => {
  let opened = 0, ended = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      if (req.method === 'DELETE') { ended++; res.writeHead(200).end(); return; }
      const message = JSON.parse(body);
      if (message.id === undefined) { res.writeHead(202).end(); return; }
      if (message.method === 'initialize') { opened++; await new Promise(resolve => setTimeout(resolve, 80)); }
      if (message.params?.name === 'slow') await new Promise(resolve => setTimeout(resolve, 300));
      const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's' } } : { content: [{ type: 'text', text: 'ok' }] };
      res.writeHead(200, { 'content-type': 'application/json', ...(message.method === 'initialize' ? { 'mcp-session-id': 's' + opened } : {}) }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pool = new McpPool();
  t.after(async () => { await pool.closeAll(); server.closeAllConnections(); server.close(); });
  const config = { name: 's', url: `http://127.0.0.1:${server.address().port}/mcp`, args: [], env: {}, headers: {} };
  // The call that started the connection is cancelled; the other two must not notice.
  const controller = new AbortController();
  const calls = [pool.call(config, 'a', {}, { taskId: 'a', signal: controller.signal }), pool.call(config, 'a', {}, { taskId: 'a' }), pool.call(config, 'a', {}, { taskId: 'a' })];
  setTimeout(() => controller.abort(), 20);
  assert.deepEqual((await Promise.all(calls)).map(result => result.error?.code || result.content), ['MCP_CANCELLED', 'ok', 'ok']);
  assert.equal(opened, 1);
  // A call in progress survives a second one with different access.
  const slow = pool.call(config, 'slow', {}, { taskId: 'a' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await pool.call(config, 'a', {}, { taskId: 'a', writablePaths: ['/x'] })).content, 'ok');
  assert.equal((await slow).content, 'ok');
  await pool.closeTask('a');
  assert.deepEqual([pool.entries.size, opened, ended], [0, 2, 2], 'every connection opened was closed');
  const late = pool.call(config, 'a', {}, { taskId: 'b' });
  await new Promise(resolve => setTimeout(resolve, 20));
  await pool.closeAll();
  assert.equal((await late).ok, false);
  assert.equal(pool.entries.size, 0);
});
