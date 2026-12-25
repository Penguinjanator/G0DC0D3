import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-burn-result-'));
  const rt = new Runtime({ dataDir: dir, providers: new Map(), startScheduler: false });
  t.after(async () => { await rt.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, rt };
}
test('full deletion reports a failed file cleanup instead of claiming all data was removed', async t => {
  const { dir, rt } = await fixture(t);
  const target = path.join(dir, 'memory.md');
  await rm(target, { force: true }); await mkdir(target); await writeFile(path.join(target, 'retained.txt'), 'synthetic residual');
  const result = await rt.burnSession({ includeTasks: true });
  assert.equal(result.burned, false);
  assert.equal(result.partial, true);
  assert.ok(result.failures.some(f => f.area === 'memory.md'));
  assert.equal(await readFile(path.join(target, 'retained.txt'), 'utf8'), 'synthetic residual');
});
test('incomplete database compaction is visible in the deletion result', async t => {
  const { rt } = await fixture(t);
  rt.store.shredAndCompact = () => false;
  const result = await rt.burnSession({ includeTasks: true });
  assert.equal(result.burned, false);
  assert.ok(result.failures.some(f => f.area === 'database compaction'));
});
test('session cleanup reports browser and local-engine failures while continuing other cleanup', async t => {
  const { rt } = await fixture(t);
  const close = rt.broker.browser.closeAllSessions;
  rt.broker.browser.closeAllSessions = async () => { throw Object.assign(new Error('Synthetic close failure'), { code: 'EIO' }); };
  rt._onBurnSession = async () => { throw new Error('Synthetic local-engine failure'); };
  const result = await rt.burnSession();
  rt.broker.browser.closeAllSessions = close;
  assert.equal(result.burned, false);
  assert.equal(result.cleared.browsers, false);
  assert.ok(result.failures.some(f => f.area === 'local engine'));
});
test('successful full deletion removes memory owner IDs but retains privacy preferences', async t => {
  const { rt } = await fixture(t);
  const mem = rt.memory.saveMemory({ title: 'Synthetic retained fact', content: 'A synthetic note.' }).memory;
  rt.memory.updateMemory(mem.id, { pinned: true, muted: true });
  rt.memory.updateControlPolicy({ neverRememberPatterns: ['private-example'], autoCapture: { episode: false } });
  const result = await rt.burnSession({ includeTasks: true });
  assert.equal(result.burned, true);
  assert.equal(result.partial, false);
  assert.deepEqual(result.failures, []);
  assert.equal(rt.memory.listMemories({ includeInvalidated: true }).memories.length, 0);
  const policy = rt.memory.getControlPolicy();
  assert.deepEqual(policy.pinnedIds, []); assert.deepEqual(policy.mutedIds, []);
  assert.deepEqual(policy.neverRememberPatterns, ['private-example']); assert.equal(policy.autoCapture.episode, false);
});
