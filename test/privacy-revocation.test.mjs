import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Runtime } from '../src/runtime.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { safeWebFetch, safeWebSearch } from '../src/web-fetch.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-privacy-revocation-')));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  let started, finish;
  const entered = new Promise(resolve => { started = resolve; });
  const observed = { aborted: false };
  const provider = { id: 'revocation-fixture', label: 'Synthetic revocation fixture', kind: 'http', available: true,
    async turn(_context, { signal }) {
      started();
      return new Promise(resolve => {
        finish = () => resolve({ type: 'message', finish: 'done', text: 'Fixture complete.' });
        signal.addEventListener('abort', () => { observed.aborted = true; finish(); }, { once: true });
      });
    } };
  const runtime = new Runtime({ dataDir: path.join(root, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { finish?.(); await runtime.close(); await fs.rm(root, { recursive: true, force: true }); });
  const task = await runtime.createTask({ workspace, workspaceKind: 'conversation', objective: 'Wait for a privacy policy change.',
    providers: [provider.id], acceptance: { mode: 'owner' }, execution: { enabled: true, network: true } });
  return { root, workspace: task.workspace, runtime, task, entered, observed, finish: () => finish?.() };
}

for (const patch of [{ localOnly: true }, { ephemeralSession: true }, { strictZdr: true }, { scopeDeny: ['example.com'] }, { recallOtherChats: false }]) {
  test(`tightening privacy revokes an active model turn: ${Object.keys(patch)[0]}`, { timeout: 5000 }, async t => {
    const { runtime, task, entered, observed } = await fixture(t);
    const running = runtime.run(task.id);
    await entered;
    await runtime.updatePrivacy(patch);
    assert.equal(observed.aborted, true, 'the in-flight provider receives cancellation');
    assert.equal(runtime.getTask(task.id).status, 'paused');
    assert.equal((await running).status, 'paused');
  });
}

test('unchanged and relaxed privacy settings do not interrupt an active turn', { timeout: 5000 }, async t => {
  const { runtime, task, entered, observed, finish } = await fixture(t);
  await runtime.updatePrivacy({ redactOutboundSecrets: true });
  const running = runtime.run(task.id);
  await entered;
  await runtime.updatePrivacy({ localOnly: false, redactOutboundSecrets: true });
  await runtime.updatePrivacy({ redactOutboundSecrets: false });
  assert.equal(observed.aborted, false);
  assert.equal(runtime.getTask(task.id).status, 'running');
  finish();
  assert.equal((await running).status, 'completed');
});

test('Airgap revokes a background command even when its parent has no active run', { skip: process.platform !== 'darwin' }, async t => {
  const { runtime, task, workspace } = await fixture(t);
  await fs.writeFile(path.join(workspace, 'heartbeat.cjs'), "const fs=require('node:fs');setInterval(()=>fs.appendFileSync('heartbeat.txt','tick\\n'),25)");
  const started = await runtime.broker.daemons.start(task, { command: 'node heartbeat.cjs', waitMs: 200 }, { privacy: runtime.getPrivacy().settings });
  assert.equal(started.running, true);
  await runtime.updatePrivacy({ localOnly: true });
  assert.ok(runtime.broker.daemons.logs(task.id).processes.every(p => !p.running));
  const stopped = await fs.readFile(path.join(workspace, 'heartbeat.txt'), 'utf8');
  await delay(100);
  assert.equal(await fs.readFile(path.join(workspace, 'heartbeat.txt'), 'utf8'), stopped);
});

for (const operation of ['draft', 'proposePatch']) test(`privacy revocation aborts auxiliary HTTP ${operation} outside runtime.runs`, { timeout: 5000 }, async t => {
  const { runtime } = await fixture(t);
  let received, disconnected;
  const entered = new Promise(resolve => { received = resolve; });
  const closed = new Promise(resolve => { disconnected = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { received(); });
    res.on('close', () => { disconnected(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const provider = new HttpProvider({ id: 'local:revocation', protocol: 'openai-chat', model: 'fixture',
    baseUrl: `http://127.0.0.1:${server.address().port}`, timeoutMs: 3000 });
  const request = operation === 'draft'
    ? provider.draft([{ role: 'user', content: 'Synthetic auxiliary request.' }], controller.signal, 100, {}, runtime.outboundOptions())
    : provider.proposePatch({ objective: 'Synthetic patch request.', files: [], conversation: [], signal: controller.signal }, runtime.outboundOptions());
  const pending = request
    .catch(error => ({ type: 'error', error }));
  await entered;
  await runtime.updatePrivacy({ ephemeralSession: true });
  const result = await Promise.race([pending, delay(1000).then(() => ({ type: 'timeout' }))]);
  assert.equal(result.type, 'error', 'the policy signal reaches requests outside the main task loop');
  await closed;
});

test('privacy revocation reaches web search and fetch requests', { timeout: 5000 }, async t => {
  const { runtime } = await fixture(t);
  const signals = [];
  let ready;
  const entered = new Promise(resolve => { ready = resolve; });
  const fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => {
    signals.push(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (signals.length === 2) ready();
  });
  const options = { ...runtime.outboundOptions(), fetchImpl, lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
  const results = Promise.allSettled([
    safeWebFetch({ url: 'https://example.com/' }, options),
    safeWebSearch({ query: 'synthetic privacy fixture' }, options),
  ]);
  await entered;
  await runtime.updatePrivacy({ scopeDeny: ['example.com'] });
  assert.ok(signals.every(signal => signal.aborted));
  assert.ok((await results).every(result => result.status === 'rejected'));
  assert.equal(runtime.outboundOptions().policySignal.aborted, false, 'future work receives the new policy generation');
});
