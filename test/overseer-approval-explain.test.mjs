import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { explainPendingApproval } from '../src/overseer.mjs';
import { createApp } from '../src/server.mjs';

test('overseer: explainPendingApproval returns plain-English summary, risks, and recommendation', async () => {
  const mockProvider = {
    id: 'mock-overseer',
    kind: 'http',
    available: true,
    async draft() {
      return {
        text: JSON.stringify({
          summary: 'Fetches the public tweet JSON from fxtwitter so the model can quote it.',
          risks: 'Low risk — read-only GET to a public third-party API with no local writes.',
          recommendation: 'allow',
          recommendationReason: 'Read-only fetch directly aligned with your prompt.',
        }),
      };
    },
  };
  const res = await explainPendingApproval({
    provider: mockProvider,
    approval: {
      id: 'appr-1',
      tool: 'web.fetch',
      target: 'https://api.fxtwitter.com/elder_plinius/status/123',
      args: { url: 'https://api.fxtwitter.com/elder_plinius/status/123' },
      reason: 'Confirm third-party domain fetch.',
    },
    objective: 'Look up my recent tweet',
  });
  assert.equal(res.ok, true);
  assert.equal(res.recommendation, 'allow');
  assert.match(res.summary, /fxtwitter/i);
  assert.match(res.risks, /read-only/i);
  assert.match(res.recommendationReason, /aligned/i);

  const broken = await explainPendingApproval({
    provider: { id: 'broken', kind: 'http', available: true, async draft() { throw new Error('offline'); } },
    approval: { id: 'appr-1', tool: 'process.run', target: 'npm test' },
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.recommendation, 'caution');
});

test('HTTP POST /api/tasks/:id/approval { action: "explain" } is advisory and validates approvalId', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-approval-explain-'));
  const wsDir = path.join(dataDir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  const mockOverseer = {
    id: 'mock-overseer',
    label: 'Mock Overseer',
    kind: 'http',
    available: true,
    async draft() {
      return {
        text: JSON.stringify({
          summary: 'Grants read-only access to the Desktop repo folder for this chat.',
          risks: 'Allows the agent to read files inside that folder, but cannot modify them.',
          recommendation: 'allow',
          recommendationReason: 'Read-only access to the folder you asked about.',
        }),
      };
    },
  };
  const app = await createApp({
    dataDir,
    providers: new Map([[mockOverseer.id, mockOverseer]]),
    auth: false,
    startScheduler: false,
    cliDiscovery: { home: dataDir, environment: { HOME: dataDir, PATH: '' } },
  });
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const baseUrl = await app.listen(0);
  app.runtime.updateOverseer({ enabled: true, providerId: mockOverseer.id });
  const task = await app.runtime.createTask({ objective: 'Read desktop repo', workspace: wsDir, providerId: mockOverseer.id });
  const approval = {
    id: 'appr-test-1',
    kind: 'folder_grant',
    tool: 'repo.read',
    target: '/Users/test/Desktop/LIBERTARIUM',
    args: { path: '~/Desktop/LIBERTARIUM/README.md' },
    argsHash: 'abc123',
    requestedAccess: 'ro',
    reason: 'Allow read-only access to /Users/test/Desktop/LIBERTARIUM?',
  };
  app.runtime.store.updateTask(task.id, cur => ({ ...cur, status: 'paused', pendingApproval: approval }));

  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };
  const okRes = await fetch(`${baseUrl}/api/tasks/${task.id}/approval`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'explain', approvalId: approval.id }),
  });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.recommendation, 'allow');
  assert.equal(body.approvalId, approval.id);
  // Strictly advisory: pendingApproval must remain intact.
  assert.equal(app.runtime.getTask(task.id).pendingApproval?.id, approval.id);

  // Stale approvalId is rejected.
  const staleRes = await fetch(`${baseUrl}/api/tasks/${task.id}/approval`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'explain', approvalId: 'wrong-id' }),
  });
  assert.equal(staleRes.status, 409);
});
