import http from 'node:http';
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import { networkLocked, checkTargetScope, isLoopbackUrl } from './privacy.mjs';
import { decodeMappedIpv4, isPrivateIp } from './network-addresses.mjs';

/** The same network decision is used by foreground commands, daemons and MCP. */
export function executionNetworkPolicy(execution, privacy) {
  if (!execution?.network || networkLocked(privacy)) return { mode: 'offline' };
  const scopeAllow = [...(privacy?.scopeAllow || [])];
  const scopeDeny = [...(privacy?.scopeDeny || [])];
  return scopeAllow.length || scopeDeny.length
    ? { mode: 'scoped', scopeAllow, scopeDeny }
    : { mode: 'unrestricted' };
}

export function proxyEnvironment(url) {
  return { HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, http_proxy: url, https_proxy: url, all_proxy: url, NO_PROXY: '', no_proxy: '' };
}

/** A private, per-execution HTTP/CONNECT proxy. The OS sandbox denies direct
 * sockets; environment variables alone are never treated as enforcement.
 * Resolve once, validate every address, then connect only to the pinned addresses.
 * CONNECT is a byte tunnel, not TLS interception or a content/DLP filter.
 */
export async function createExecutionProxy(policy, { socketPath = null, resolveHost = lookup, getPolicy = null, allowLoopback = false, checkDestination = null } = {}) {
  const token = randomBytes(24).toString('hex');
  const authorization = `Basic ${Buffer.from(`g0d:${token}`).toString('base64')}`;
  const sockets = new Set();
  let resolving = 0;
  let closed = false;
  const track = socket => {
    if (sockets.size >= 128) { socket.destroy(); return socket; }
    sockets.add(socket);
    // Upgraded/CONNECT sockets leave Node's HTTP error handling. A reset during
    // asynchronous destination validation must close the stream, not the app.
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(60_000, () => socket.destroy());
    return socket;
  };
  async function destination(raw, request) {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported proxy destination');
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const activePolicy = getPolicy ? getPolicy() : policy;
    const explicitAllow = (activePolicy?.scopeAllow || []).filter(pattern => typeof pattern === 'string' && !pattern.includes('*'));
    const decision = checkTargetScope(url.href, activePolicy);
    if (!decision.allowed) throw new Error(decision.code);
    if (networkLocked(activePolicy) && !isLoopbackUrl(url.href)) throw new Error('PRIVACY_LOCAL_ONLY');
    await checkDestination?.(url, request);
    if (resolving >= 32) throw new Error('Too many pending destinations');
    resolving++;
    let timer;
    let addresses;
    try {
      addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await Promise.race([
        resolveHost(host, { all: true, verbatim: true }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('DNS timeout')), 5000); }),
      ]);
    } finally { resolving--; clearTimeout(timer); }
    if (!addresses.length) throw new Error('No destination address');
    // A public hostname grant is not a LAN grant. Validate every answer before
    // opening a socket; explicit local IPs (or an exact localhost name resolving
    // to loopback) retain intentional access to development/private services.
    for (const { address } of addresses) {
      if (!net.isIP(address)) throw new Error('Invalid destination address');
      const authority = net.isIP(address) === 6 ? `[${address}]` : address;
      const aliases = [`http://${authority}`];
      const mapped = decodeMappedIpv4(address);
      if (mapped) aliases.push(`http://${mapped}`);
      if (aliases.some(url => !checkTargetScope(url, { ...activePolicy, scopeAllow: [] }).allowed)) throw new Error('SCOPE_EXCLUDED');
      const intentionalLoopback = allowLoopback && isLoopbackUrl(url.href) && aliases.some(url => isLoopbackUrl(url));
      if (isPrivateIp(address) && !intentionalLoopback && !explicitAllow.some(pattern =>
        aliases.some(url => checkTargetScope(url, { scopeAllow: [pattern] }).allowed)
        || ((host === 'localhost' || host.endsWith('.localhost'))
          && checkTargetScope(url.href, { scopeAllow: [pattern] }).allowed
          && aliases.some(url => isLoopbackUrl(url)))
      )) throw new Error('PRIVATE_DESTINATION_NOT_GRANTED');
    }
    if (closed) throw new Error('Execution ended');
    // Preserve IPv4/IPv6 fallback without a second, potentially rebound lookup.
    const pinnedLookup = (_host, options, callback) => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    };
    return { url, host, lookup: pinnedLookup, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) };
  }
  const server = http.createServer({ maxHeaderSize: 16384 }, async (req, res) => {
    if (req.headers['proxy-authorization'] !== authorization) { res.writeHead(407, { 'proxy-authenticate': 'Basic realm="Godmode scoped proxy"' }); res.end(); return; }
    try {
      const target = await destination(req.url, req);
      if (target.url.protocol !== 'http:') throw new Error('Use CONNECT for HTTPS');
      if (req.destroyed || closed) return;
      const headers = { ...req.headers, host: target.url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = http.request({ hostname: target.host, lookup: target.lookup, autoSelectFamily: true, port: target.port, path: target.url.pathname + target.url.search, method: req.method, headers, agent: false }, response => {
        res.writeHead(response.statusCode || 502, response.headers);
        response.pipe(res);
      });
      upstream.on('socket', track);
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch { res.writeHead(403); res.end('Destination denied by execution scope.'); }
  });
  server.on('connection', track);
  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('upgrade', async (req, socket, head) => {
    if (req.headers['proxy-authorization'] !== authorization) { socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Godmode scoped proxy"\r\nConnection: close\r\n\r\n'); return; }
    try {
      const target = await destination(String(req.url).replace(/^ws:/i, 'http:'), req);
      if (target.url.protocol !== 'http:' || req.method !== 'GET' || String(req.headers.upgrade).toLowerCase() !== 'websocket') throw new Error('Unsupported upgrade');
      if (socket.destroyed || closed) return;
      const headers = { ...req.headers, host: target.url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = http.request({ hostname: target.host, lookup: target.lookup, autoSelectFamily: true, port: target.port, path: target.url.pathname + target.url.search, method: 'GET', headers, agent: false });
      upstream.on('socket', track);
      upstream.on('upgrade', (response, peer, peerHead) => {
        if (socket.destroyed || closed) { peer.destroy(); return; }
        socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${response.rawHeaders.reduce((lines, value, index, all) => index % 2 ? lines : lines + `${value}: ${all[index + 1]}\r\n`, '')}\r\n`);
        if (peerHead.length) socket.write(peerHead);
        if (head.length) peer.write(head);
        socket.pipe(peer); peer.pipe(socket);
        socket.on('close', () => peer.destroy());
        peer.on('error', () => socket.destroy());
      });
      upstream.on('response', response => { response.resume(); socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.end();
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  server.on('connect', async (req, socket, head) => {
    if (req.headers['proxy-authorization'] !== authorization) { socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Godmode scoped proxy"\r\nConnection: close\r\n\r\n'); return; }
    try {
      // CONNECT accepts only an authority, never a URL/path or userinfo.
      if (!/^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9._-]+):[0-9]{1,5}$/.test(req.url || '')) throw new Error('Invalid CONNECT authority');
      const target = await destination(`https://${req.url}`, req);
      if (socket.destroyed || closed) return;
      const upstream = track(net.connect({ host: target.host, lookup: target.lookup, autoSelectFamily: true, port: target.port }));
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('connect', () => {
        if (socket.destroyed) { upstream.destroy(); return; }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream); upstream.pipe(socket);
      });
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 64;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath || { host: '127.0.0.1', port: 0 }, resolve);
  });
  if (socketPath) await chmod(socketPath, 0o600);
  const port = socketPath ? null : server.address().port;
  const proxyUrl = new URL('http://127.0.0.1');
  proxyUrl.port = String(port || 0);
  proxyUrl.username = 'g0d'; proxyUrl.password = token;
  return {
    port, socketPath, token,
    env: port ? proxyEnvironment(proxyUrl.href) : {},
    async close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
