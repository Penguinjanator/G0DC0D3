// Runs INSIDE a Linux network namespace. Only the private Unix socket reaches
// the host proxy; the command has no direct host-network route.
import net from 'node:net';
import { spawn } from 'node:child_process';

const [socketPath, ...command] = process.argv.slice(2);
const token = process.env.G0D_EXECUTION_PROXY_TOKEN;
if (!socketPath || !token || !command.length) process.exit(2);
const sockets = new Set();
const server = net.createServer(socket => {
  const upstream = net.connect(socketPath);
  for (const peer of [socket, upstream]) {
    sockets.add(peer);
    peer.on('close', () => sockets.delete(peer));
    peer.on('error', () => { socket.destroy(); upstream.destroy(); });
  }
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
  socket.pipe(upstream); upstream.pipe(socket);
});
server.on('error', () => process.exit(1));
server.listen(0, '127.0.0.1', () => {
  const proxyUrl = new URL('http://127.0.0.1');
  proxyUrl.port = String(server.address().port);
  proxyUrl.username = 'g0d'; proxyUrl.password = token;
  const url = proxyUrl.href;
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env, HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, http_proxy: url, https_proxy: url, all_proxy: url, NO_PROXY: '', no_proxy: '' };
  delete env.G0D_EXECUTION_PROXY_TOKEN;
  const child = spawn(command[0], command.slice(1), { env, stdio: 'inherit' });
  child.on('error', () => process.exit(1));
  child.on('exit', (code, signal) => {
    for (const socket of sockets) socket.destroy();
    server.close();
    process.exit(code ?? (signal ? 1 : 0));
  });
});
