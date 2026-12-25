import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dgram from 'node:dgram';
import { createHash } from 'node:crypto';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';

for (const preferHeadlessShell of [true, false]) test(`contained browser ${preferHeadlessShell ? 'headless-shell preference' : 'full Chrome preference'} blocks denied transports and preserves allowed sockets`, { timeout: 30000 }, async t => {
  const binary = await findChromiumBinary(undefined, { preferHeadlessShell });
  if (!binary) { t.skip('No local Chromium binary'); return; }
  const previousBinary = process.env.G0D_BROWSER_PATH;
  process.env.G0D_BROWSER_PATH = binary;
  t.after(() => { if (previousBinary === undefined) delete process.env.G0D_BROWSER_PATH; else process.env.G0D_BROWSER_PATH = previousBinary; });
  t.diagnostic(`Browser binary: ${binary.split('/').at(-1)}`);
  const hits = { deniedHttp: 0, deniedSocket: 0, allowedSocket: 0, udp: 0 };
  const sockets = new Set();
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => hits.udp++);
  await new Promise(resolve => udp.bind(0, '127.0.0.1', resolve));
  const server = http.createServer((req, res) => {
    assert.equal(req.headers['proxy-authorization'], undefined, 'proxy token never reaches the page server');
    if (req.url === '/denied') { hits.deniedHttp++; res.end('DENIED_CANARY'); return; }
    const port = server.address().port;
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Owned transport fixture</title><p>Owned fixture</p><script>
      window.receipt = '';
      fetch('http://localhost:${port}/denied').catch(()=>{});
      const permitted = new WebSocket('ws://127.0.0.1:${port}/allowed');
      permitted.onmessage = event => { window.receipt = event.data; };
      window.denied = new WebSocket('ws://localhost:${port}/denied');
      window.worker = new Worker(URL.createObjectURL(new Blob(["new WebSocket('ws://localhost:${port}/denied-worker')"],{type:'text/javascript'})));
      window.rtc = new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${udp.address().port}'}]});
      rtc.createDataChannel('owned-canary');rtc.createOffer().then(offer=>rtc.setLocalDescription(offer)).catch(()=>{});
    </script>`);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/allowed') { hits.deniedSocket++; socket.destroy(); return; }
    hits.allowedSocket++;
    assert.equal(req.headers['proxy-authorization'], undefined);
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const receipt = Buffer.from('ALLOWED_WS_RECEIPT');
    socket.write(Buffer.concat([Buffer.from([0x81, receipt.length]), receipt]));
    socket.on('error', () => {});
    socket.on('end', () => socket.destroy());
    socket.resume(); // Consume client frames and close the fixture's half on peer EOF.
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const outbound = { privacy: { localOnly: true, scopeAllow: ['127.0.0.1'], scopeDeny: ['localhost'] } };
  const pool = new BrowserPool({ forceHeadless: true, getOutboundOptions: () => outbound });
  t.after(async () => {
    await pool.closeAll();
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    udp.close();
  });
  const opened = await pool.open('transport-boundary', { url: `http://127.0.0.1:${server.address().port}/`, waitMs: 1000 }, outbound);
  assert.equal(opened.ok, true);
  await new Promise(resolve => setTimeout(resolve, 1500));
  const receipt = await pool.evaluate('transport-boundary', { expression: 'window.receipt' }, outbound);
  assert.equal(receipt.result, 'ALLOWED_WS_RECEIPT', 'ordinary local app WebSockets still work');
  assert.equal(hits.allowedSocket, 1);
  assert.equal(hits.deniedHttp, 0);
  assert.equal(hits.deniedSocket, 0, 'both page and worker sockets obey the destination policy');
  assert.equal(hits.udp, 0, 'WebRTC cannot bypass the proxy using UDP');
  outbound.privacy.scopeDeny.push('127.0.0.1');
  // Runtime policy tightening closes the pool; existing streams must die too.
  await pool.closeAll();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sockets.size, 0, 'closing the browser also closes proxied WebSocket streams');
});
