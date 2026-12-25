import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpRegistry } from '../src/mcp-credentials.mjs';
import { redactMcpServerForApi, probeMcpServer } from '../src/mcp-registry.mjs';
import { createApp } from '../src/server.mjs';

async function fixture(t, { cleanup = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-mcp-credentials-'));
  if (cleanup) t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const records = new Map();
  const vault = { read: async k => records.get(k), write: async (k, v) => { records.set(k, structuredClone(v)); }, delete: async k => { records.delete(k); } };
  return { dir, vault, records, file: path.join(dir, 'mcp-servers.json') };
}
const input = { name: 'fixture', command: 'node', args: ['fixture.mjs'], env: { FIXTURE_TOKEN: 'synthetic-mcp-token' } };

test('MCP credentials use the vault, survive restart, and never appear in metadata or API records', async t => {
  const { dir, vault, file, records } = await fixture(t);
  const registry = createMcpRegistry(dir, vault);
  const saved = await registry.upsert(input);
  assert.equal(saved.credentialStorage, 'keychain');
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('synthetic-mcp-token'));
  assert.ok(!JSON.stringify(redactMcpServerForApi(saved)).includes('synthetic-mcp-token'));
  assert.deepEqual((await createMcpRegistry(dir, vault).load()).fixture.env, input.env);
  await registry.update('fixture', { enabled: false });
  assert.equal((await registry.load()).fixture.enabled, false);
  await registry.delete('fixture');
  assert.equal(records.size, 0);
});

test('MCP session fallback is explicit and requires reconnect after restart or Burn Bag', async t => {
  const { dir, file } = await fixture(t);
  const registry = createMcpRegistry(dir);
  assert.equal((await registry.upsert(input)).credentialStorage, 'session');
  assert.deepEqual((await registry.load()).fixture.env, input.env);
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('synthetic-mcp-token'));
  assert.equal((await createMcpRegistry(dir).load()).fixture.needsCredentials, true);
  await registry.clearTransient();
  const disconnected = (await registry.load()).fixture;
  assert.equal(disconnected.needsCredentials, true);
  assert.deepEqual(registry.secrets(), []);
  const probe = await probeMcpServer(disconnected);
  assert.equal(probe.ok, false);
  assert.match(probe.error, /Reconnect/);
  const reconnected = await registry.update('fixture', { env: input.env });
  assert.equal(reconnected.needsCredentials, false);
  assert.deepEqual((await registry.load()).fixture.env, input.env);
});

test('legacy migration verifies vault storage before removing the original credential', async t => {
  const { dir, vault, file } = await fixture(t);
  await fs.writeFile(file, JSON.stringify({ mcpServers: { fixture: input } }));
  const unavailable = { ...vault, write: async () => { throw new Error('Fixture vault locked'); } };
  assert.equal((await createMcpRegistry(dir, unavailable).load()).fixture.credentialStorage, 'legacy-file');
  assert.ok((await fs.readFile(file, 'utf8')).includes('synthetic-mcp-token'));
  assert.equal((await createMcpRegistry(dir, vault).load()).fixture.credentialStorage, 'keychain');
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('synthetic-mcp-token'));
});

test('failed credential replacement retains the previous record and safe PATCH normalization', async t => {
  const { dir, vault, file } = await fixture(t);
  const registry = createMcpRegistry(dir, vault);
  await registry.upsert(input);
  const before = await fs.readFile(file, 'utf8');
  vault.write = async () => { throw new Error('Fixture vault locked'); };
  await assert.rejects(registry.update('fixture', { env: { FIXTURE_TOKEN: 'replacement' } }), { code: 'MCP_CREDENTIAL_WRITE_FAILED' });
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.deepEqual((await registry.load()).fixture.env, input.env);
  await assert.rejects(registry.update('fixture', { args: ['invalid\0argument'] }), { code: 'INVALID_MCP_ARGS' });
});

test('credential references are bound to configuration, and concurrent changes preserve both servers', async t => {
  const { dir, vault, file } = await fixture(t);
  const registry = createMcpRegistry(dir, vault);
  await Promise.all([registry.upsert(input), registry.upsert({ ...input, name: 'second' })]);
  assert.deepEqual(Object.keys(await registry.load()).sort(), ['fixture', 'second']);
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  config.mcpServers.fixture.args = ['different-fixture.mjs'];
  await fs.writeFile(file, JSON.stringify(config));
  const changed = (await registry.load()).fixture;
  assert.equal(changed.needsCredentials, true);
  assert.deepEqual(changed.env, {});
  assert.equal((await registry.load()).second.credentialStorage, 'keychain');
});

test('HTTP settings and runtime share session credentials and clear them during Burn Bag', async t => {
  const { dir, file } = await fixture(t, { cleanup: false });
  const home = path.join(dir, 'fixture-home'); await fs.mkdir(home);
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false,
    importHomeDir: home, overwatchHomeDir: home, cliDiscovery: { environment: { PATH: '' }, home } });
  t.after(async () => {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const base = await app.listen(0);
  const response = await fetch(`${base}/api/mcp/servers`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify(input) });
  assert.equal(response.status, 201);
  const text = await response.text();
  assert.ok(!text.includes('synthetic-mcp-token'));
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('synthetic-mcp-token'));
  assert.equal(JSON.parse(text).server.credentialStorage, 'session');
  assert.deepEqual((await app.runtime.broker.mcpRegistry.load()).fixture.env, input.env);
  await app.runtime.burnSession();
  assert.equal((await app.runtime.broker.mcpRegistry.load()).fixture.needsCredentials, true);
});
