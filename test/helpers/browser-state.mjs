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

// macOS CI sometimes kills Chromium before its debug port opens. Retry only startup, once.
export async function launchBrowserFixture(launch) {
  try {
    return await launch();
  } catch (error) {
    if (process.platform !== 'darwin' || error.code !== 'BROWSER_LAUNCH_FAILED' ||
        !error.message.startsWith('Contained browser exited early (signal SIGKILL)')) throw error;
    console.warn('Chromium was killed before startup. Retrying launch once.');
    return launch();
  }
}
