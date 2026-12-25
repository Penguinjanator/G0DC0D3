import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createApp } from '../src/server.mjs';

test('pages on other local ports cannot use the session, even for reads', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-site-'));
  const app = await createApp({ dataDir, providers: new Map(), startScheduler: false });
  t.after(async () => { await app.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const base = await app.listen(0), token = new URL(app.accessUrl).hash.split('=')[1];
  // fetch() does not let callers set Sec-Fetch-Site, so speak HTTP directly.
  const get = headers => new Promise((resolve, reject) => http.get(`${base}/api/state`, { headers: { cookie: `g0d_session=${token}`, ...headers } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  const results = {};
  for (const site of ['same-site', 'cross-site', 'same-origin', 'none']) results[site] = await get({ 'sec-fetch-site': site });
  results.absent = await get({});
  assert.deepEqual(results, { 'same-site': 403, 'cross-site': 403, 'same-origin': 200, none: 200, absent: 200 });
});
