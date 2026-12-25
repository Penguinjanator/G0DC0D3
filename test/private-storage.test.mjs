import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { protectLocalDataPath } from '../src/private-storage.mjs';

test('local store repairs permissive POSIX modes and preserves fixture data across restart', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-private-storage-'));
  let store;
  try {
    store = new Store(dir); store.setLocalState('fixture', { value: 'ordinary fixture' }); store.close();
    chmodSync(dir, 0o755); chmodSync(join(dir, 'state.sqlite'), 0o644);
    store = new Store(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'state.sqlite')).mode & 0o777, 0o600);
    assert.equal(store.getLocalState('fixture').value, 'ordinary fixture');
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('permission failures and ineffective permission changes produce an actionable failure', () => {
  const options = { platform: 'darwin', stat: () => ({ mode: 0o600, uid: process.getuid?.() }) };
  assert.throws(() => protectLocalDataPath('fixture', 0o600, { ...options, chmod() { throw Object.assign(new Error('fixture'), { code: 'EACCES' }); } }), { code: 'DATA_PERMISSIONS_UNSAFE' });
  assert.throws(() => protectLocalDataPath('fixture', 0o600, { ...options, chmod() {}, stat: () => ({ mode: 0o644, uid: process.getuid?.() }) }), { code: 'DATA_PERMISSIONS_UNSAFE' });
  assert.doesNotThrow(() => protectLocalDataPath('missing-fixture', 0o600, { ...options, optional: true, chmod() { throw Object.assign(new Error('fixture'), { code: 'ENOENT' }); } }));
  assert.doesNotThrow(() => protectLocalDataPath('windows-fixture', 0o600, { platform: 'win32', chmod() { assert.fail('POSIX mode is not an ACL check'); } }));
});
