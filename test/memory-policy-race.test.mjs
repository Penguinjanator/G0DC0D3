import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { handlePrivacyOpsRoutes } from '../src/routes/privacy-ops.mjs';
const cases = [
  ['POST', '/api/memory', { title: 'Synthetic note', content: 'Fixture content.' }],
  ['POST', '/api/memory/forget', { query: 'fixture' }],
  ['POST', '/api/memory/consolidate', {}],
  ['PATCH', '/api/memory/policy', { autoCapture: { fact: false } }],
  ['POST', '/api/memory/bulk', { ids: ['synthetic'], action: 'pin' }],
  ['PATCH', '/api/memory/synthetic', { content: 'Changed content.' }],
];
for (const [method, pathname, body] of cases) {
  test(`memory pause applies after an in-flight ${method} ${pathname} body arrives`, async () => {
    let paused = false, status, mutations = 0, release, entered;
    const gate = new Promise(r => { release = r; });
    const reading = new Promise(r => { entered = r; });
    const runtime = { getPrivacy: () => ({ settings: { ephemeralSession: paused } }),
      memory: new Proxy({}, { get: () => () => { mutations++; return {}; } }) };
    const pending = handlePrivacyOpsRoutes({ req: { method }, res: {}, url: new URL(pathname, 'http://127.0.0.1'), runtime,
      readBody: async () => { entered(); await gate; return body; }, send: (_res, code) => { status = code; } });
    await reading; paused = true; release(); await pending;
    assert.equal(status, 403); assert.equal(mutations, 0);
  });
}
test('memory save rechecks pause after asynchronous project-path resolution', async t => {
  let paused = false, status, mutations = 0, release, entered;
  const gate = new Promise(r => { release = r; }); const resolving = new Promise(r => { entered = r; });
  const realpath = fs.realpath; t.after(() => { fs.realpath = realpath; });
  fs.realpath = async value => { if (value !== '/synthetic-project') return realpath(value); entered(); await gate; return value; };
  const runtime = { getPrivacy: () => ({ settings: { ephemeralSession: paused } }), memory: { saveMemory() { mutations++; return {}; } } };
  const pending = handlePrivacyOpsRoutes({ req: { method: 'POST' }, res: {}, url: new URL('http://127.0.0.1/api/memory'), runtime,
    readBody: async () => ({ title: 'Synthetic', content: 'Fixture.', scope: 'project:/synthetic-project' }), send: (_res, code) => { status = code; } });
  await resolving; paused = true; release(); await pending;
  assert.equal(status, 403); assert.equal(mutations, 0);
});
