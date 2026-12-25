import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('HTTP body cancellation survives GC for owner and privacy revocation across provider paths', { timeout: 30000 }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', fileURLToPath(new URL('./fixtures/http-cancellation-gc.mjs', import.meta.url))], { timeout: 25000, maxBuffer: 128 * 1024 });
  const cases = JSON.parse(stdout.trim());
  assert.equal(cases.length, 14);
  assert.ok(cases.every(result => result.disconnected && result.settled));
});
