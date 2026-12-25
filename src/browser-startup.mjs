const fault = (code, message) => Object.assign(new Error(message), { code });

// The DevTools listener can start before its first page target is ready. Retry
// only this read-only local discovery step, inside the original launch budget.
/** @param {number} debugPort @param {{deadline?: number, isClosed?: () => boolean}} options */
export async function discoverBrowserPageTarget(debugPort, { deadline, isClosed = () => false } = {}) {
  const endpoint = `http://127.0.0.1:${debugPort}/json/list`;
  let lastReason = 'No debuggable browser page target found.';
  while (Date.now() < deadline) {
    if (isClosed()) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))) });
      if (isClosed()) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status < 500) throw fault('BROWSER_LAUNCH_FAILED', `DevTools target list returned HTTP ${response.status}.`);
        lastReason = `DevTools target list returned HTTP ${response.status}.`;
      } else {
        const targets = await response.json();
        if (!Array.isArray(targets)) throw fault('BROWSER_LAUNCH_FAILED', 'DevTools target list was not an array.');
        const target = targets.find(t => t?.type === 'page' && t.webSocketDebuggerUrl) || targets.find(t => t?.webSocketDebuggerUrl);
        if (isClosed()) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
        if (target) return target;
      }
    } catch (error) {
      if (error.code === 'BROWSER_CLOSED' || error.code === 'BROWSER_LAUNCH_FAILED') throw error;
      if (error instanceof SyntaxError) throw fault('BROWSER_LAUNCH_FAILED', 'DevTools target list was not valid JSON.');
      lastReason = 'DevTools target discovery did not respond in time.';
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
  }
  if (isClosed()) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
  throw fault('BROWSER_LAUNCH_TIMEOUT', `Contained browser did not become ready within its launch budget. ${lastReason}`);
}
