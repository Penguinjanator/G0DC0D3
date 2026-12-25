import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createExecutionProxy, executionNetworkPolicy } from '../src/execution-network.mjs';

test('network policy snapshots scope and gives Airgap precedence over execution grants', () => {
  const privacy = { scopeAllow: ['example.com'], scopeDeny: [] };
  const scoped = executionNetworkPolicy({ network: true }, privacy);
  privacy.scopeAllow.length = 0;
  assert.deepEqual(scoped.scopeAllow, ['example.com']);
  assert.equal(executionNetworkPolicy({ network: true }, { localOnly: true }).mode, 'offline');
  assert.equal(executionNetworkPolicy({ network: false }, privacy).mode, 'offline');
  assert.equal(executionNetworkPolicy({ network: true }, privacy).mode, 'unrestricted');
});

test('private proxy enforces authentication, DNS/IP exclusions and CONNECT scope', async t => {
  let hits = 0;
  const origin = http.createServer((req, res) => {
    hits++;
    assert.equal(req.headers['proxy-authorization'], undefined, 'Proxy credentials must not reach the destination');
    res.end('TUNNEL_RECEIPT');
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => origin.close(resolve)));
  const authority = `127.0.0.1:${origin.address().port}`;
  const proxy = await createExecutionProxy({ scopeAllow: ['127.0.0.1'], scopeDeny: [] });
  t.after(() => proxy.close());
  const authorization = `Basic ${Buffer.from(`g0d:${proxy.token}`).toString('base64')}`;
  const request = (target, auth = authorization, instance = proxy) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: instance.port, path: target, headers: { 'proxy-authorization': auth } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  assert.equal(await request(`http://${authority}/`, 'invalid'), 407);
  assert.equal(await request(`http://${authority}/`), 200);
  assert.equal(await request('http://excluded.invalid/'), 403);
  const tunnel = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: authority, headers: { 'proxy-authorization': authorization } });
    req.on('error', reject);
    req.on('connect', (res, socket) => {
      assert.equal(res.statusCode, 200);
      let data = '';
      socket.setEncoding('utf8'); socket.on('data', chunk => { data += chunk; });
      socket.on('error', reject); socket.on('end', () => { socket.destroy(); resolve(data); });
      socket.write(`GET / HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
    });
    req.end();
  });
  assert.match(tunnel, /TUNNEL_RECEIPT/);
  const excluded = await createExecutionProxy({ scopeAllow: [], scopeDeny: ['127.0.0.1'] });
  t.after(() => excluded.close());
  const excludedAuth = `Basic ${Buffer.from(`g0d:${excluded.token}`).toString('base64')}`;
  assert.equal(await request(`http://localhost:${origin.address().port}/`, excludedAuth, excluded), 403, 'DNS resolution cannot evade excluded IPs');
  assert.equal(await request(`http://[::ffff:127.0.0.1]:${origin.address().port}/`, excludedAuth, excluded), 403, 'Mapped IPv6 cannot evade IPv4 exclusions');
  const deniedTunnel = await new Promise((resolve, reject) => {
    const socket = net.connect(proxy.port, '127.0.0.1', () => socket.write(`CONNECT excluded.invalid:443 HTTP/1.1\r\nHost: excluded.invalid\r\nProxy-Authorization: ${authorization}\r\n\r\n`));
    let data = ''; socket.on('data', chunk => { data += chunk; }); socket.on('error', reject);
    socket.on('end', () => { socket.destroy(); resolve(data); });
  });
  assert.match(deniedTunnel, /403 Forbidden/);
  assert.equal(hits, 2, 'Only the approved HTTP and CONNECT requests reach the origin');
});

test('approved external DNS names cannot silently grant access to local services', { timeout: 10000 }, async t => {
  let hits = 0;
  const origin = http.createServer((_req, res) => { hits++; res.end('LOCAL_CANARY'); });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => origin.close(resolve)));
  const cases = [
    { allow: ['*.allowed.test'], host: 'api.allowed.test', code: 403 },
    { allow: ['api.allowed.test'], host: 'api.allowed.test', code: 403 },
    { allow: ['*'], host: '127.0.0.1', code: 403 },
    { allow: ['*'], host: 'localhost', code: 403 },
    { allow: ['localhost'], host: 'localhost', code: 200 },
    { allow: ['api.allowed.test', '127.0.0.1'], host: 'api.allowed.test', code: 200 },
    { allow: ['api.allowed.test', '127.0.0.1'], deny: ['127.0.0.1'], host: 'api.allowed.test', code: 403 },
  ];
  for (const scenario of cases) {
    const proxy = await createExecutionProxy({ scopeAllow: scenario.allow, scopeDeny: scenario.deny || [] }, {
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    try {
      const code = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: proxy.port,
          path: `http://${scenario.host}:${origin.address().port}/`,
          headers: { 'proxy-authorization': `Basic ${Buffer.from(`g0d:${proxy.token}`).toString('base64')}` } }, res => {
          res.resume(); res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
      });
      assert.equal(code, scenario.code, JSON.stringify(scenario));
    } finally { await proxy.close(); }
  }
  assert.equal(hits, 2, 'only explicit local grants reach the canary service');
});

test('CONNECT validates every DNS answer, including private IPv6 and mixed public/private sets', { timeout: 10000 }, async t => {
  let attemptedConnections = 0;
  // A regression must never contact the public address used in the mixed fixture.
  t.mock.method(net, 'connect', () => { attemptedConnections++; throw new Error('Unexpected upstream connection'); });
  for (const addresses of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '::ffff:7f00:1', family: 6 }],
    [{ address: '64:ff9b::7f00:1', family: 6 }],
    [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
  ]) {
    const proxy = await createExecutionProxy({ scopeAllow: ['*.allowed.test'], scopeDeny: [] }, { resolveHost: async () => addresses });
    try {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: 'api.allowed.test:9',
          headers: { 'proxy-authorization': `Basic ${Buffer.from(`g0d:${proxy.token}`).toString('base64')}` } });
        req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 403, JSON.stringify(addresses));
      assert.equal(attemptedConnections, 0, 'deny before creating any upstream socket');
    } finally { await proxy.close(); }
  }
});

test('pinned DNS preserves IPv6-to-IPv4 fallback for HTTP and CONNECT', { timeout: 10000 }, async t => {
  let lookups = 0;
  const origin = http.createServer((_req, res) => res.end('PINNED_FALLBACK'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => origin.close(resolve)));
  const proxy = await createExecutionProxy({ scopeAllow: ['localhost'] }, {
    resolveHost: async () => { lookups++; return [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]; },
  });
  t.after(() => proxy.close());
  const headers = { 'proxy-authorization': `Basic ${Buffer.from(`g0d:${proxy.token}`).toString('base64')}` };
  const authority = `localhost:${origin.address().port}`;
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path: `http://${authority}/`, headers }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(status, 200);
  const connected = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: authority, headers });
    req.on('error', reject);
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.end();
  });
  assert.equal(connected, 200);
  assert.equal(lookups, 2, 'each request resolves once, then tries only validated addresses');
});

test('a client reset during WebSocket destination validation cannot crash the proxy', { timeout: 10000 }, async () => {
  let started;
  const resolving = new Promise(resolve => { started = resolve; });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const proxy = await createExecutionProxy({ scopeAllow: ['localhost'] }, {
    resolveHost: async () => { started(); await pending; return [{ address: '127.0.0.1', family: 4 }]; },
  });
  try {
    const socket = net.connect(proxy.port, '127.0.0.1');
    socket.on('error', () => {});
    await new Promise(resolve => socket.once('connect', resolve));
    socket.write(`GET http://localhost:9/ HTTP/1.1\r\nHost: localhost:9\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nProxy-Authorization: Basic ${Buffer.from(`g0d:${proxy.token}`).toString('base64')}\r\n\r\n`);
    await resolving;
    socket.resetAndDestroy();
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally { finish(); await proxy.close(); }
});
