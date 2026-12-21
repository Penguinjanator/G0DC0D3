import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROMPT_COMMAND_CATALOG, PROMPT_COMMAND_CATEGORIES } from '../src/prompt-commands.mjs';
import { createApp } from '../src/server.mjs';

test('PROMPT_COMMAND_CATALOG entries are unique, valid !tags, and belong to declared categories', () => {
  const validCats = new Set(PROMPT_COMMAND_CATEGORIES.map((c) => c.id));
  assert.ok(validCats.size >= 5);
  assert.ok(PROMPT_COMMAND_CATALOG.length >= 12);
  const seen = new Set();
  for (const item of PROMPT_COMMAND_CATALOG) {
    assert.match(item.tag, /^![A-Z][A-Z0-9_-]{0,30}\+?$/);
    assert.equal(seen.has(item.tag), false, `duplicate catalog tag ${item.tag}`);
    seen.add(item.tag);
    assert.ok(validCats.has(item.category), `unknown category ${item.category} on ${item.tag}`);
    assert.ok(item.summary.trim().length >= 10);
    assert.ok(item.prompt.trim().length >= 30);
  }
});

test('GET /api/prompt-commands returns catalog & categories and PUT installs a catalog entry cleanly', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-meta-library-'));
  const app = await createApp({ dataDir, auth: false, startScheduler: false, cliDiscovery: { disabled: true } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  const res = await fetch(`${baseUrl}/api/prompt-commands`, { headers: { 'x-g0d-request': '1' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.catalog));
  assert.ok(Array.isArray(body.categories));
  const zen = body.catalog.find((c) => c.tag === '!ZEN');
  assert.ok(zen);

  const putRes = await fetch(`${baseUrl}/api/prompt-commands`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
    body: JSON.stringify({ tag: zen.tag, originalTag: zen.tag, version: null, prompt: zen.prompt }),
  });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.ok(putBody.commands.some((c) => c.tag === '!ZEN'));
});
