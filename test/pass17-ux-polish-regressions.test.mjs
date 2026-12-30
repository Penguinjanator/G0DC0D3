import { readAppBundleJs, readWorkspaceBundleCss, readConclaveBundleJs } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('pass17: sidebar rows use clean right-click + single ⋯ 3-item menu (Pin, Rename, Delete) without AI reroll clutter', async () => {
  const [appJs, wsCss] = await Promise.all([
    readAppBundleJs(),
    readWorkspaceBundleCss(),
  ]);
  const renderTasksIdx = appJs.indexOf("$('#task-list').innerHTML = tasks.length");
  assert.ok(renderTasksIdx > 0);
  const rowEnd = appJs.indexOf('</section>', renderTasksIdx);
  assert.ok(rowEnd > renderTasksIdx);
  const rowSlice = appJs.slice(renderTasksIdx, rowEnd);
  assert.ok(rowSlice.includes('data-task-menu-trigger'), 'Sidebar row must expose single ⋯ trigger button');
  assert.ok(rowSlice.includes('task-row-menu'), 'Sidebar row must include 3-item popover menu');
  assert.ok(rowSlice.includes('data-pin-task') && rowSlice.includes('data-rename-task') && rowSlice.includes('data-delete-task'), 'Menu must include Pin, Rename, Delete');
  assert.ok(!rowSlice.includes('data-retitle-task'), 'Hover row must not include AI title reroll button clutter');
  assert.ok(appJs.includes("$('#task-list')?.addEventListener('contextmenu'"), 'Right-click contextmenu must open the 3-item menu');
  assert.ok(wsCss.includes('.task-row-menu {'), 'Task row menu must be styled via CSS without inline styles');
});

test('pass17: P0 fixes — draining/deferred in 304 crewSig, chooseTab before file preview, 3-col artifact-open & :not(.is-expanded) docks', async () => {
  const [serverMjs, appJs, wsCss, stylesCss, conclaveJs] = await Promise.all([
    fs.readFile(path.join(ROOT, 'src/server.mjs'), 'utf8'),
    readAppBundleJs(),
    readWorkspaceBundleCss(),
    fs.readFile(path.join(ROOT, 'public/styles.css'), 'utf8'),
    readConclaveBundleJs(),
  ]);

  // 1) 304 crewSig includes draining + pending + deferred counts
  assert.ok(serverMjs.includes('isDrainingNow') && serverMjs.includes('deferredLen'), 'server.mjs 304 crewSig must track draining & deferredMessages');
  assert.ok(appJs.includes('Boolean(task.draining)') && appJs.includes('(task.deferredMessages || []).length'), 'detailSignature must track draining & deferredMessages');

  // 2) .inline-file-link flushes chooseTab('files') BEFORE renderFileTree/renderFilePreview
  const fileLinkIdx = appJs.indexOf("event.target.closest('[data-open-workspace-file]')");
  const fileLinkSlice = appJs.slice(fileLinkIdx, fileLinkIdx + 3200);
  const chooseIdx = fileLinkSlice.indexOf("chooseTab('files')");
  const previewIdx = fileLinkSlice.indexOf('renderFilePreview()');
  assert.ok(chooseIdx >= 0 && previewIdx > chooseIdx, 'chooseTab(files) must run before renderFilePreview()');

  // 3) 3-column artifact-open grid & :not(.is-expanded) guard
  assert.match(wsCss, /body\.sidebar-collapsed\.artifact-open \.app-shell\s*\{\s*grid-template-columns: minmax\(280px, 1fr\) 8px clamp\(320px, var\(--artifact-width, 44vw\), calc\(100vw - 280px - 8px\)\);/,
    'The collapsed layout must reserve the 8px splitter and clamp the saved preview width to the available space');
  assert.ok(wsCss.includes('.conclave-dock:not(.is-expanded)'), 'Docked media width rule must not override expanded dock insets');

  // 4) Keyboard speedrunner + autocomplete + model picker wrapping + trailing fence streaming
  assert.ok(appJs.includes('suppressNextInput'), 'Autocomplete acceptItem must suppress synthetic input re-open');
  assert.ok(appJs.includes("$('#composer-input').blur()"), 'Escape must blur idle #composer-input for keyboard navigation');
  assert.ok(appJs.includes('((index % pickerModels.length) + pickerModels.length) % pickerModels.length'), 'Model picker ArrowDown/ArrowUp must wrap cleanly');
  assert.ok(appJs.includes('function findTrailingUnclosedFence('), 'Streaming code card must match trailing unclosed fence');

  // 5) Visual craft: top-center toast, equal split diffs, visible hunk buttons, sticky inspector, opaque plan banner, Conclave verdict maxWidth
  assert.ok(stylesCss.includes('top: 12px; bottom: auto; left: 50%;'), 'Toast must center at top to clear Settings × and Inspector');
  assert.ok(!wsCss.includes('min-width: max-content; width: 100%; border-bottom: 1px solid rgba(128, 128, 128, 0.08);'), 'Split diff row must not force min-width: max-content');
  assert.ok(wsCss.includes('position: sticky;') && wsCss.includes('.inspector .inspector-title'), 'Inspector header must be sticky');
  assert.ok(conclaveJs.includes('Math.max(120, bannerW - 20)'), 'Conclave Stage verdict banner must clamp text width cleanly');

  // 6) Expandable & scrollable live thinking box (clickable ticker, height expand toggle, scroll-lock + ↓ Live)
  assert.ok(appJs.includes('data-open-live-thinking') && appJs.includes('data-expand-thinking') && appJs.includes('data-thinking-follow'), 'Live thinking box must support ticker click, height expand, and ↓ Live follow pill');
  assert.ok(appJs.includes('function wireLiveThinkingScroll('), 'Live thinking box must wire scroll-lock pinning during fast token streaming');
  assert.ok(wsCss.includes('.thinking-block.is-tall .thinking-body') && wsCss.includes('resize: vertical;'), 'Thinking box must support expanded tall height and vertical drag resize');
});
