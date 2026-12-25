import { readAppBundleJs, readWorkspaceBundleCss } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('pass18: unified GODMODƎ workspace removes manual mode wall and uses progressive disclosure via Folder pill & sidebar filter', async () => {
  const [indexHtml, appJs, wsCss] = await Promise.all([
    fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'),
    readAppBundleJs(),
    readWorkspaceBundleCss(),
  ]);

  // 1) Manual GODMODƎ/GODCODƎ top-left switcher is gone; brand stays GODMODƎ
  assert.ok(!indexHtml.includes('id="app-mode-switcher"'), 'Manual #app-mode-switcher wall must be removed');
  assert.ok(indexHtml.includes('id="sidebar-filter-bar"'), 'Auto-hidden All|Chats|Projects sidebar filter must exist');
  assert.ok(!indexHtml.includes('class="composer-option godcode-only" id="composer-project"'), '#composer-project (Folder) must be accessible on unified Home without mode switch');
  assert.ok(indexHtml.includes('id="composer-project-label">Folder<'), '#composer-project default label should be clean "Folder"');

  // 2) Progressive disclosure controls remain gated on workspace context
  assert.ok(appJs.includes('function syncWorkspaceContext('), 'Unified workspace must derive coding chrome from syncWorkspaceContext()');
  assert.ok(appJs.includes("document.body.dataset.hasWorkspace = String(hasWorkspace)"), 'Body must reflect derived hasWorkspace state');
  assert.ok(appJs.includes("const attached = pendingProject?.path ? pendingProject : null;"), 'Submitting with an attached folder must work directly from unified Home');
  assert.ok(wsCss.includes('.sidebar-filter-bar {') && wsCss.includes('#composer-project.has-project'), 'Unified workspace styles must be present');
  assert.ok(!/body\[data-app-mode="godmode"\]\s+#composer-project:not\(\.has-project\)\s*\{\s*display:\s*none/i.test(wsCss), 'Legacy godmode rule must not hide the Folder pill on unified Home');

  // 3) Zero inline style= in index.html (strict CSP intact)
  assert.ok(!/\bstyle\s*=/i.test(indexHtml), 'index.html must keep strict CSP with zero inline style=');
});
