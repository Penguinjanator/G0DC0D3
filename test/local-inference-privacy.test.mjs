import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalProviderManager } from '../src/local-providers.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { classifyProviderZdr, checkProviderPrivacyAllowed, prepareOutboundRequest, applyZdrRequestPolicy } from '../src/privacy.mjs';

const context = { task: { workspaceKind: 'conversation', objective: 'Synthetic private task', effort: 'medium' }, files: [], tools: [], history: [] };

test('known Ollama cloud tags cannot masquerade as local inference on loopback or LAN', () => {
  for (const model of ['gpt-oss:20b-cloud', 'deepseek:cloud']) {
    for (const baseUrl of ['http://127.0.0.1:11434/v1', 'http://192.168.1.3:11434/v1']) {
      const provider = { kind: 'http', tier: 'local', model, baseUrl };
      assert.equal(checkProviderPrivacyAllowed(provider, { localOnly: true }).allowed, false);
      assert.equal(checkProviderPrivacyAllowed(provider, { strictZdr: true }).allowed, false);
      assert.equal(classifyProviderZdr(provider).label, 'CLOUD VIA ENDPOINT');
    }
  }
  assert.equal(checkProviderPrivacyAllowed({ kind: 'http', model: 'qwen:8b', baseUrl: 'http://127.0.0.1:11434/v1' }, { localOnly: true }).allowed, true);
});

test('Ollama remote metadata is probed despite an explicit context size and survives restart and provider projections', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'godmode-inference-origin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let showCalls = 0, inferenceCalls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/show') { showCalls++; res.end(JSON.stringify({ remote_model: 'remote-fixture', remote_host: 'https://cloud.invalid' })); }
    else { inferenceCalls++; res.end(JSON.stringify({ choices: [{ message: { content: 'Synthetic answer' }, finish_reason: 'stop' }] })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const providers = new Map();
  const manager = await createLocalProviderManager({ dataDir: dir, providers });
  const registered = await manager.register({ model: 'opaque-alias', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, stack: 'ollama', contextWindow: 8192 });
  assert.equal(showCalls, 1);
  assert.equal(registered.entry.remoteInference, true);
  const provider = providers.get(registered.id);
  assert.equal(provider.contextWindow, 8192);
  const opts = { privacy: { localOnly: true } };
  assert.equal((await provider.turn(context, opts)).code, 'PRIVACY_LOCAL_ONLY');
  assert.equal((await provider.continueTurn(context, 'Partial', undefined, opts)).code, 'PRIVACY_LOCAL_ONLY');
  await assert.rejects(provider.proposePatch({ objective: 'Synthetic patch', files: [], conversation: [] }, opts), error => error.code === 'PRIVACY_LOCAL_ONLY');
  assert.equal((await provider.draft([{ role: 'user', content: 'Synthetic prompt' }], undefined, 4096, {}, opts)).code, 'PRIVACY_LOCAL_ONLY');
  const choice = provider.catalogChoice({ id: 'catalog-fixture', model: provider.model, limit: 8192 });
  assert.equal((await choice.turn(context, opts)).code, 'PRIVACY_LOCAL_ONLY');
  assert.equal(checkProviderPrivacyAllowed(provider.cloneWithModel({ id: 'clone', model: provider.model }), opts.privacy).allowed, false);
  const restoredProviders = new Map();
  await createLocalProviderManager({ dataDir: dir, providers: restoredProviders });
  assert.equal(checkProviderPrivacyAllowed(restoredProviders.get(registered.id), opts.privacy).allowed, false);
  assert.equal(inferenceCalls, 0, 'no inference request reaches even the local relay when the policy blocks it');
  assert.equal((await provider.turn(context, { privacy: { localOnly: false } })).type, 'message');
  assert.equal(inferenceCalls, 1, 'explicitly allowing cloud inference preserves normal use');
});

test('local endpoints keep outbound redaction and make no unverified no-egress promise', () => {
  const provider = new HttpProvider({ id: 'local:fixture', tier: 'local', model: 'owned-fixture', baseUrl: 'http://127.0.0.1:11434/v1' });
  const posture = classifyProviderZdr(provider);
  assert.equal(posture.label, 'LOCAL ENDPOINT');
  assert.equal(posture.skipSecretRedaction, false);
  assert.doesNotMatch(posture.detail, /never leave|zero.*egress/i);
  const body = prepareOutboundRequest(provider, { messages: [{ role: 'user', content: 'Synthetic secret sk-ant-api03-123456789012345678901234' }] }, { privacy: { localOnly: true, redactOutboundSecrets: true } });
  assert.doesNotMatch(JSON.stringify(body), /123456789012345678901234/);
  assert.match(JSON.stringify(body), /redacted/);
  assert.deepEqual(applyZdrRequestPolicy(provider, {}).zdrFlags, ['local-endpoint:operator-trusted']);
});
