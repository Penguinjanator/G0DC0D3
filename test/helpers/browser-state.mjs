import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// Poll actual UI state rather than assuming scripts and late refreshes settle on a fixed delay.
export async function waitForBrowserState(pool, session, expression, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const { result } = await pool.evaluate(session, { expression });
    if (JSON.parse(result)) return;
    await delay(70);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}
