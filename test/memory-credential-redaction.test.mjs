import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'godmode-memory-credentials-'));
  let secrets = ['lighthouse-orbit-cactus-62049'];
  const runtime = new Runtime({ dataDir: dir, providers: new Map(), startScheduler: false,
    outboundSecrets: () => { if (secrets instanceof Error) throw secrets; return secrets; } });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, runtime, secret: secrets[0], rotate(value) { secrets = value; } };
}
async function assertAbsent(f, secret) {
  assert.ok(!JSON.stringify(f.runtime.memory.listMemories()).includes(secret));
  assert.ok(!(await readFile(path.join(f.dir, 'memory.md'), 'utf8')).includes(secret));
  assert.equal(f.runtime.memory.searchMemories({ query: secret }).memories.length, 0);
  for (const name of ['state.sqlite', 'state.sqlite-wal']) {
    const bytes = await readFile(path.join(f.dir, name)).catch(() => Buffer.alloc(0));
    assert.ok(!bytes.includes(Buffer.from(secret)), `${name} must not receive the credential`);
  }
}
test('new memories redact known connection credentials before DB, FTS and mirror writes', async t => {
  const f = await fixture(t);
  const result = f.runtime.memory.saveMemory({ title: `Connection ${f.secret}`, content: `Use ${f.secret} for the fixture.`, tags: [f.secret], checkAdmission: false });
  assert.ok(!JSON.stringify(result).includes(f.secret));
  await assertAbsent(f, f.secret);
});
test('memory edits use the current credential set after connection rotation', async t => {
  const f = await fixture(t);
  const mem = f.runtime.memory.saveMemory({ title: 'Original note', content: 'Ordinary content.' }).memory;
  const rotated = 'compass-celestial-forest-62891'; f.rotate([rotated]);
  const result = f.runtime.memory.updateMemory(mem.id, { title: `Connection ${rotated}`, content: `Use ${rotated}.`, tags: [rotated] });
  assert.ok(!JSON.stringify(result).includes(rotated));
  await assertAbsent(f, rotated);
});
test('memory writes fail closed when the known-secret lookup fails', async t => {
  const f = await fixture(t); f.rotate(new Error('Synthetic credential lookup failure'));
  assert.throws(() => f.runtime.memory.saveMemory({ title: 'Secret note', content: f.secret }), /credential lookup/);
  assert.equal(f.runtime.memory.listMemories().memories.length, 0);
});
