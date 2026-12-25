import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// Wait for observable readiness, not an assumed rendering or worker duration.
export async function waitFor(check, description, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}
