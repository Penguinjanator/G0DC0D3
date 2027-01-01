import { setTimeout as delay } from 'node:timers/promises';
import { createSetup, SETUP_VERSION } from '../../src/setup.mjs';
import { launchBrowserFixture, waitForBrowserState } from './browser-state.mjs';

// This disposable workspace represents a returning owner. First-run dialogs
// have separate coverage in setup-consent and sovereignty-ui.
export async function openConclaveFixture(app, pool, sid, root) {
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  const policy = { privacy: { localOnly: false } };
  await launchBrowserFixture(() => pool.open(sid, { url: root + '/', viewport: { width: 1440, height: 900 } }, policy));
  await waitForBrowserState(pool, sid, `Boolean(document.readyState === 'complete' &&
    window.G0DConclave?.open && window.G0DApp && window.G0DNativeApps &&
    state.setup?.status === 'deferred' && !refreshing && document.querySelector('#connection.online') &&
    !document.querySelector('dialog[open]'))`, 'a connected workspace after setup', process.platform === 'win32' ? 45000 : 15000);

  // Occlusion is raised before mouse dispatch. Never replay an uncertain click.
  return async (selector, waitMs) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        return await pool.act(sid, { action: 'click', selector, waitMs }, policy);
      } catch (error) {
        if (error.code !== 'BROWSER_ELEMENT_OCCLUDED') {
          error.message = selector + ' · ' + error.message;
          throw error;
        }
        if (Date.now() >= deadline) {
          const { result } = await pool.evaluate(sid, { expression: `(() => {
            const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
            const top = box && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            return [top?.tagName, top?.id, top?.className, document.querySelector('dialog[open]')?.id];
          })()` });
          throw new Error(`Covered control ${selector} · hit ${result}`, { cause: error });
        }
        await delay(100);
      }
    }
  };
}
