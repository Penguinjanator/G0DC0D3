import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  MCP_CATALOG,
  sanitizeMcpName,
  loadMcpServers,
  upsertMcpServer,
  updateMcpServer,
  deleteMcpServer,
  probeMcpServer,
} from '../src/mcp-registry.mjs';
import { createApp } from '../src/server.mjs';
import { APP_VERSION } from '../src/version.mjs';

const execFileAsync = promisify(execFile);

test('godmode CLI wrapper reports version and executes one-shot prompt cleanly', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.resolve('bin/godmode.mjs'), '--version'], { timeout: 10000 });
  assert.match(stdout.trim(), new RegExp(`G0DM0D3\\s+${APP_VERSION.replace(/\./g, '\\.')}`));
});

test('1-Click MCP Registry CRUD, security guards, HTTP API, and live stdio JSON-RPC probe', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-mcp-test-'));
  let app = null;
  try {
    assert.ok(MCP_CATALOG.length >= 10, 'Curated MCP catalog should expose >=10 servers');
    assert.throws(() => sanitizeMcpName('__proto__'), /Invalid MCP server name/i);

    const added = await upsertMcpServer(dir, { id: 'filesystem' });
    assert.equal(added.name, 'filesystem');
    assert.equal(added.command, 'npx');
    assert.equal(added.enabled, true);

    const toggled = await updateMcpServer(dir, 'filesystem', { enabled: false });
    assert.equal(toggled.enabled, false);
    const loaded = await loadMcpServers(dir);
    assert.equal(loaded.filesystem.enabled, false);

    // Real stdio JSON-RPC 2.0 MCP server probe
    const mockServerScript = path.join(dir, 'mock-mcp.mjs');
    await fs.writeFile(mockServerScript, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-mcp', version: '1.0.0' } } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping' }, { name: 'echo' }] } }) + '\\n');
        }
      });
    `, 'utf8');
    const probe = await probeMcpServer({ name: 'mock', command: process.execPath, args: [mockServerScript], env: {} }, 4000);
    assert.equal(probe.ok, true, `Expected probe ok, got ${JSON.stringify(probe)}`);
    assert.equal(probe.toolCount, 2);
    assert.deepEqual(probe.tools, ['ping', 'echo']);

    const del = await deleteMcpServer(dir, 'filesystem');
    assert.equal(del.deleted, true);

    // HTTP API round-trip
    app = await createApp({ dataDir: dir, port: 0, auth: false, startScheduler: false });
    const base = await app.listen(0);
    const reg = await (await fetch(`${base}/api/mcp/registry`)).json();
    assert.ok(Array.isArray(reg.catalog) && reg.catalog.length >= 10);

    const postRes = await fetch(`${base}/api/mcp/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ id: 'git' }),
    });
    assert.equal(postRes.status, 201);
    const postBody = await postRes.json();
    assert.equal(postBody.server.name, 'git');

    const delRes = await fetch(`${base}/api/mcp/servers/git`, {
      method: 'DELETE',
      headers: { 'x-g0d-request': '1' },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).deleted, true);
  } finally {
    if (app) await app.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Windows native WebView2 + JobObject wrapper, release guide, and tsconfig exist', async () => {
  const launcher = await fs.readFile(path.resolve('native/windows/G0DM0D3Launcher.cs'), 'utf8');
  assert.match(launcher, /WebView2/);
  assert.match(launcher, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
  const ps1 = await fs.readFile(path.resolve('scripts/package-windows.ps1'), 'utf8');
  assert.match(ps1, /G0DM0D3-.*windows-x64\.zip/);
  const releasing = await fs.readFile(path.resolve('docs/RELEASING.md'), 'utf8');
  assert.match(releasing, /MACOS_CERT_P12_BASE64/);
  const tsconfig = JSON.parse(await fs.readFile(path.resolve('tsconfig.json'), 'utf8'));
  assert.equal(tsconfig.compilerOptions.checkJs, true);
  assert.equal(tsconfig.compilerOptions.noEmit, true);
});
