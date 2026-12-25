import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createApp } from '../src/server.mjs';

test('Provider Settings API supports masked keyHint, in-place key rotation, and DELETE /api/providers/key', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-prov-keys-'));
  const app = await createApp({
    dataDir,
    auth: false,
    startScheduler: false,
    cliDiscovery: { probes: [] },
  });
  const baseUrl = await app.listen(0);
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };
  try {
    // 1. Connect OpenAI key
    const key1 = 'sk-test-first-key-1234567890';
    const addRes = await fetch(`${baseUrl}/api/providers/key`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'openai', key: key1 }),
    });
    assert.equal(addRes.status, 200);
    const addBody = await addRes.json();
    const prof1 = addBody.connectedApiProviders.find(p => p.provider === 'openai');
    assert.ok(prof1, 'openai profile present');
    assert.equal(prof1.keyHint, '••••7890');
    assert.equal(prof1.canRemoveKey, true);
    assert.ok(prof1.endpoint.startsWith('https://'));
    assert.equal(JSON.stringify(addBody).includes(key1), false, 'raw API key must never appear in response');

    // 2. Rotate API key in place
    const key2 = 'sk-test-rotated-key-9999WXYZ';
    const rotRes = await fetch(`${baseUrl}/api/providers/key`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'openai', key: key2 }),
    });
    assert.equal(rotRes.status, 200);
    const rotBody = await rotRes.json();
    const prof2 = rotBody.connectedApiProviders.find(p => p.provider === 'openai');
    assert.equal(prof2.keyHint, '••••WXYZ');
    assert.equal(JSON.stringify(rotBody).includes(key2), false, 'rotated raw key must never appear in response');

    // 3. DELETE /api/providers/key requires CSRF header
    const noCsrf = await fetch(`${baseUrl}/api/providers/key`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'openai' }),
    });
    assert.equal(noCsrf.status, 403);

    // 4. DELETE /api/providers/key removes saved key & registered instances
    const delRes = await fetch(`${baseUrl}/api/providers/key`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ provider: 'openai' }),
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.provider, 'openai');
    assert.ok(Array.isArray(delBody.removed) && delBody.removed.length > 0);
    const remainingOpenAi = delBody.connectedApiProviders.find(p => p.provider === 'openai');
    if (process.env.OPENAI_API_KEY) {
      assert.equal(remainingOpenAi?.storage, 'env');
      assert.equal(remainingOpenAi?.canRemoveKey, false);
    } else {
      assert.equal(remainingOpenAi, undefined);
    }
  } finally {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
