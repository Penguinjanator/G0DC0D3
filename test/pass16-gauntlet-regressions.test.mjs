import { readAppBundleJs, readWorkspaceBundleCss } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { promises as fs } from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..');

async function loadBrowserHelpers(relPaths) {
  const ctx = vm.createContext({ window: {}, document: { documentElement: { dataset: {} } } });
  for (const relPath of relPaths) {
    const code = await fs.readFile(path.join(ROOT, relPath), 'utf8');
    vm.runInContext(code, ctx, { filename: relPath });
  }
  return ctx;
}

test('pass16: math operators (\\log, \\sin, \\exp, \\min, \\max) render cleanly without raw backslashes', async () => {
  const ctx = await loadBrowserHelpers(['public/message-format.js']);
  const html = ctx.messageMarkdown('Complexity is $O(n \\log n)$ and loss uses $\\min(\\exp(x), \\sin(y))$.');
  assert.ok(html.includes('<span class="md-math-op">log</span>'), '\\log must render with md-math-op');
  assert.ok(html.includes('<span class="md-math-op">min</span>') && html.includes('<span class="md-math-op">exp</span>'), '\\min and \\exp must render with md-math-op');
  assert.ok(!html.includes('\\log') && !html.includes('\\min'), 'Raw LaTeX operator backslashes must not leak');
});

test('pass16: empty Mermaid fence renders graceful empty note without ▶ Diagram button; long/circle nodes stay bounded', async () => {
  const ctx = await loadBrowserHelpers(['public/mermaid-lite.js', 'public/message-format.js']);
  const emptyHtml = ctx.formatMessageBody('```mermaid\n\n```', true);
  assert.ok(emptyHtml.includes('mermaid-empty-note'), 'Empty Mermaid fence must show graceful empty note');
  assert.ok(!emptyHtml.includes('data-preview-code'), 'Empty Mermaid fence must not expose ▶ Diagram button');

  const longSvg = ctx.window.renderMermaidToSvg('flowchart LR\n  A["<img src=x onerror=alert(1)>SuperLongNodeLabelHere"] --> B((OAuth IdP))');
  assert.ok(longSvg.includes('<ellipse'), 'Circle nodes should render as label-fitted <ellipse> to prevent label clipping');
  assert.ok(longSvg.includes('&lt;img') && !longSvg.includes('<img'), 'HTML inside Mermaid labels must be escaped');
  assert.ok(longSvg.includes('<tspan') && !longSvg.includes('…'), 'Long Mermaid labels wrap without silently abbreviating their text');
});

test('pass16: Chromium /v-safe #save-skill-slug pattern, empty-string-safe timeline reconciliation, reactive sovereignty & responsive 1024px docks', async () => {
  const [indexHtml, appJs, settingsJs, css] = await Promise.all([
    fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'),
    readAppBundleJs(),
    fs.readFile(path.join(ROOT, 'public/settings.js'), 'utf8'),
    readWorkspaceBundleCss(),
  ]);

  // 1) HTML5 pattern attribute must compile cleanly under RegExp /v (unicodeSets)
  const patMatch = indexHtml.match(/id="save-skill-slug"[^>]*pattern="([^"]+)"/);
  assert.ok(patMatch, '#save-skill-slug pattern attribute must exist');
  assert.doesNotThrow(() => new RegExp(patMatch[1], 'v'), 'HTML5 pattern must be valid under RegExp /v flag');

  // 2) Timeline reconciliation filters out empty strings before indexing existingChildren
  assert.ok(appJs.includes('const renderedMessages = messages.filter('), 'renderTimeline must filter empty message slots before reconciling DOM children');

  // 3) Sovereignty telemetry re-renders reactively when privacy posture changes & survives deleted root
  assert.ok(appJs.includes('if (selectedData?.task) renderSovereigntySummary(selectedData.task, selectedData.events || [])'), 'syncSecurityPostureChrome must re-render sovereignty summary immediately');
  assert.ok(appJs.includes('branch-node-deleted'), 'renderBranchLineage must preserve surviving sibling forks when root is deleted');
  assert.ok(appJs.includes('renderBranchLineage(updated)'), 'renameTaskAction must update branch lineage tree immediately');

  // 4) Commands tab strips ANSI before Fix prompt & clears stale .terminal-live-block when inactive
  assert.ok(settingsJs.includes("panel.querySelectorAll('.terminal-live-block').forEach(el => el.remove())"), 'Commands panel must clear stale live blocks when task is no longer active');
  assert.ok(settingsJs.includes('plainOutput'), 'Commands tab must strip ANSI escapes from Fix prompt payload');

  // 5) Right docks auto-collapse sidebar <= 1220px, expanded docks clear topbar (inset: 52px), jump button belongs to the composer
  assert.ok(appJs.includes('window.innerWidth <= 1220') && appJs.includes('setSidebar(false)'), 'Opening right docks <= 1220px must auto-collapse sidebar cleanly');
  assert.ok(appJs.includes("artifact.entry === 'diagram.svg' || window.innerWidth < 1280"), 'Inline Mermaid and narrow viewports must not auto-open preview dock');
  assert.ok(css.includes('inset: 52px 14px 14px 14px;'), 'Expanded docks must clear top header bar');
  const entry = indexHtml.match(/<div class="composer-entry">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(entry, /<button type="button"[^>]*id="jump-latest"[^>]*aria-controls="task-content"[^>]*aria-label="Jump to latest"/);
});
