import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { applyFileEffect } from '../src/file-effects.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';

test('sandboxed file effects preserve ordinary write, move, delete and binary output behavior', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-file-effects-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scope = relPath => ({ root, relPath, readOnly: false });
  const effect = (p, args, options) => applyFileEffect(scope(p), args, options);
  if (!isSandboxSupportedPlatform()) {
    await assert.rejects(effect('note.txt', { op: 'write', data: '' }), { code: 'ISOLATION_UNAVAILABLE' });
    return;
  }
  const data = Buffer.from('Fixture note.\n');
  const hash = createHash('sha256').update(data).digest('hex');
  await effect('notes/a.txt', { op: 'write', data: data.toString('base64'), expectedHash: null, mode: 0o640 });
  assert.deepEqual(await fs.readFile(path.join(root, 'notes/a.txt')), data);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(root, 'notes/a.txt'))).mode & 0o777, 0o640);
  }
  await assert.rejects(effect('notes/a.txt', { op: 'delete', expectedHash: 'stale' }), { code: 'PREIMAGE_MISMATCH', noEffect: true });
  await effect('notes/a.txt', { op: 'move', to: 'archive/a.txt', expectedHash: hash });
  await assert.rejects(fs.stat(path.join(root, 'notes/a.txt')), { code: 'ENOENT' });
  await effect('archive/a.txt', { op: 'delete', expectedHash: hash });
  const binary = Buffer.from([0, 1, 254, 255]);
  await effect('output.bin', { op: 'write', data: binary.toString('base64') });
  assert.deepEqual(await fs.readFile(path.join(root, 'output.bin')), binary);
  await assert.rejects(applyFileEffect({ ...scope('output.bin'), readOnly: true }, { op: 'delete' }), { code: 'WORKSPACE_READ_ONLY' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(effect('cancelled.txt', { op: 'write', data: '' }, { signal: controller.signal }), { code: 'EXECUTION_CANCELLED' });
  await assert.rejects(fs.stat(path.join(root, 'cancelled.txt')), { code: 'ENOENT' });
  const alias = path.join(root, 'root-alias');
  try {
    await fs.symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(applyFileEffect({ root: alias, relPath: 'note.txt' }, { op: 'write', data: '' }), { code: 'WORKSPACE_CHANGED' });
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
  }
});
