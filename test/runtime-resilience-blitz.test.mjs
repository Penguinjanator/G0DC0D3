import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promises as fs } from 'node:fs';
import { safeWebFetch } from '../src/web-fetch.mjs';
import { normalizeProviderErrorIncident } from '../src/runtime-turns.mjs';
import { diagnoseIncident } from '../src/routing.mjs';
import { classifyProviderFailure } from '../src/outcomes.mjs';
import { evaluateTurnProgress } from '../src/recovery-controller.mjs';
import { Runtime } from '../src/runtime.mjs';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('safeWebFetch decompresses gzip responses cleanly and rejects binary/PDF content-type', async () => {
  const html = '<!doctype html><html><head><title>Gzip Page</title></head><body><h1>Hello Gzip</h1><p>Readable content.</p></body></html>';
  const gz = zlib.gzipSync(Buffer.from(html, 'utf8'));

  const res = await safeWebFetch(
    { url: 'https://example.com/gzip-test', maxChars: 4000 },
    {
      lookup: publicLookup,
      fetchImpl: async () => new Response(gz, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
      }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.title, 'Gzip Page');
  assert.ok(res.content.includes('Hello Gzip'));
  assert.equal(res.content.includes('\u001f'), false);

  await assert.rejects(
    () => safeWebFetch(
      { url: 'https://example.com/file.pdf' },
      {
        lookup: publicLookup,
        fetchImpl: async () => new Response(Buffer.from('%PDF-1.7\0binary'), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        }),
      },
    ),
    err => err.code === 'WEB_FETCH_ERROR' && /binary content-type/i.test(err.message),
  );
});

test('safeWebFetch wraps internal AbortError/TimeoutError into WEB_FETCH_ERROR while user cancel throws EXECUTION_CANCELLED', async () => {
  await assert.rejects(
    () => safeWebFetch(
      { url: 'https://example.com/slow' },
      {
        lookup: publicLookup,
        fetchImpl: async () => {
          throw new DOMException('The operation was aborted', 'AbortError');
        },
      },
    ),
    err => err.code === 'WEB_FETCH_ERROR' && /timed out/i.test(err.message),
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => safeWebFetch(
      { url: 'https://example.com/cancelled' },
      {
        signal: ac.signal,
        lookup: publicLookup,
        fetchImpl: async () => {
          throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR', name: 'AbortError' });
        },
      },
    ),
    err => err.code === 'EXECUTION_CANCELLED',
  );
});

test('normalizeProviderErrorIncident, diagnoseIncident, and classifyProviderFailure handle Node 22 fetch/socket/500/529 errors', () => {
  const fetchErr = new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }) });
  const norm = normalizeProviderErrorIncident(fetchErr);
  assert.equal(norm.code, 'UND_ERR_SOCKET');
  assert.equal(diagnoseIncident(norm).category, 'transport');
  assert.equal(diagnoseIncident(norm).route, true);

  const timeoutDom = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError', code: 23 });
  const normTimeout = normalizeProviderErrorIncident(timeoutDom);
  assert.equal(normTimeout.code, 'PROVIDER_TIMEOUT');
  assert.equal(normTimeout.retryable, true);

  assert.equal(diagnoseIncident({ code: 'ENOTFOUND' }).category, 'transport');
  assert.equal(classifyProviderFailure('HTTP 529 overloaded_error').retryable, true);
  assert.equal(classifyProviderFailure('HTTP 500 internal server error').retryable, true);
});

test('evaluateTurnProgress aligns observations by callId and does not reset noArtifactTurns on failed write tools', () => {
  const prev = { noArtifactTurns: 3, seenObservationHashes: [], totalNewObservations: 0 };
  const calls = [
    { id: 'c1', name: 'repo.patch', args: { path: 'a.js' } },
    { id: 'c2', name: 'repo.read', args: { path: 'b.js' } },
  ];
  const observations = [
    { callId: 'c1', result: { ok: false, error: { code: 'PATCH_NOT_FOUND' } } },
    { callId: 'c2', result: { ok: true, content: 'hello' } },
  ];
  const { state: nextState } = evaluateTurnProgress(prev, {
    calls,
    observations,
    beforeSnapshotHash: 'h1',
    afterSnapshotHash: 'h1',
    workspaceChanged: false,
    checkPassed: false,
    requirementProgress: false,
  });
  assert.equal(nextState.noArtifactTurns, 4, 'failed repo.patch must not reset noArtifactTurns');
});

test('Runtime self-heals on READ_LIMIT (binary PDF read) and deduplicates 6 identical read-only calls in one batch without halting', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-resilience-'));
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-resilience-ws-'));
  let turnNum = 0;
  const fakeProvider = {
    id: 'mock:resilience',
    label: 'Mock Resilience',
    kind: 'openai-chat',
    available: true,
    capabilities: { tools: true },
    async turn() {
      turnNum += 1;
      if (turnNum === 1) {
        // Emit 6 identical repo.read calls in a single batch + 1 binary PDF read (READ_LIMIT)
        return {
          type: 'tool',
          calls: [
            { id: 'dup-1', name: 'repo.read', args: { path: 'notes.txt' } },
            { id: 'dup-2', name: 'repo.read', args: { path: 'notes.txt' } },
            { id: 'dup-3', name: 'repo.read', args: { path: 'notes.txt' } },
            { id: 'dup-4', name: 'repo.read', args: { path: 'notes.txt' } },
            { id: 'dup-5', name: 'repo.read', args: { path: 'notes.txt' } },
            { id: 'dup-6', name: 'repo.read', args: { path: 'notes.txt' } },
            { id: 'bin-1', name: 'repo.read', args: { path: 'doc.pdf' } },
          ],
        };
      }
      return { type: 'message', finish: 'done', text: 'Recovered cleanly after skipping binary PDF and reading notes.txt.' };
    },
  };

  await fs.writeFile(path.join(wsDir, 'notes.txt'), 'hello resilience\n', 'utf8');
  await fs.writeFile(path.join(wsDir, 'doc.pdf'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]));

  const runtime = new Runtime({
    dataDir,
    providers: new Map([[fakeProvider.id, fakeProvider]]),
    startScheduler: false,
  });

  try {
    const task = await runtime.createTask({
      workspace: wsDir,
      objective: 'Read notes and summarize',
      providerIds: [fakeProvider.id],
      policy: { mode: 'ask', maxAttempts: 1, maxCalls: 20 },
    });
    const finalTask = await runtime.run(task.id);
    assert.equal(finalTask.status, 'completed', `expected completed, got ${finalTask.status} (${finalTask.blocker?.code})`);
    assert.equal(turnNum, 2, 'should complete in 2 turns without halting on READ_LIMIT or 6x batch duplicates');
    const ops = runtime.getOperations(task.id);
    const binOp = ops.find(o => o.callId === 'bin-1');
    assert.equal(binOp?.result?.error?.code, 'READ_LIMIT');
    const dupOps = ops.filter(o => o.callId?.startsWith('dup-'));
    assert.equal(dupOps.length, 6, 'all 6 duplicate calls must have paired durable operations');
    assert.ok(dupOps.every(o => o.status === 'succeeded'));
  } finally {
    await runtime.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(wsDir, { recursive: true, force: true });
  }
});
