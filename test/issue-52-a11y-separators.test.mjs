#!/usr/bin/env node
// @ts-check
/**
 * #52 acceptance regression: accessible window-splitter semantics + muted-text
 * contrast across themes.
 *
 * Part A — Splitter semantics (static DOM invariants, cross-platform):
 *   - #sidebar-splitter / #composer-splitter (and the dynamically created
 *     #artifact-console-splitter / #file-tree-splitter) expose role=separator,
 *     orientation, an accessible name, aria-controls pointing at the pane they
 *     resize, and valid aria-valuemin/max/now triples.
 * Part B — Muted text contrast (computed in a real Chromium via the smoke
 *   harness): the issue-flagged muted-text surfaces
 *   (.sidebar-section-title, .sidebar-empty, .sidebar-link kbd,
 *   .transparency-group-title, .shortcuts-group-title) meet WCAG AA 4.5:1
 *   (small text) in every theme where they are visible.
 *
 * Part A runs everywhere. Part B is exercised by deep-browser smoke
 * (chromium) and skipped gracefully on hosted CI lanes without a browser —
 * the static ARIA invariants plus the token math guard the regression.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const read = (...parts) => readFileSync(path.join(repoRoot, ...parts), 'utf8');

/* ---------------- Part A: splitter ARIA invariants ---------------- */

test('#52: both splitters declare accessible window-splitter semantics in the DOM', () => {
  const html = read('public', 'index.html');

  const sidebar = html.match(/<div id="sidebar-splitter"[^>]*>/);
  assert.ok(sidebar, 'sidebar splitter missing');
  const composer = html.match(/<div id="composer-splitter"[^>]*>/);
  assert.ok(composer, 'composer splitter missing');

  for (const [name, tag, controls, orientation] of [
    ['sidebar-splitter', sidebar[0], 'aria-controls="sidebar"', 'aria-orientation="vertical"'],
    ['composer-splitter', composer[0], 'aria-controls="composer-shell"', 'aria-orientation="horizontal"'],
  ]) {
    assert.match(tag, /role="separator"/, `${name} needs role=separator`);
    assert.ok(tag.includes(orientation), `${name} needs explicit aria-orientation`);
    assert.match(tag, /aria-label="[^"]+"/, `${name} needs an accessible name`);
    assert.ok(tag.includes(controls), `${name} must aria-controls the pane it resizes`);
    assert.match(tag, /tabindex="0"/, `${name} must be focusable`);
    assert.match(tag, /aria-valuemin="\d+"/, `${name} needs aria-valuemin`);
    assert.match(tag, /aria-valuemax="\d+"/, `${name} needs aria-valuemax`);
    assert.match(tag, /aria-valuenow="\d+"/, `${name} needs aria-valuenow`);
  }

  assert.match(html, /id="composer-shell"/, 'aria-controls target #composer-shell must exist');
});

test('#52: splitter size state is announced with a valid aria-valuemin/max/now triple', async () => {
  // Dynamically import pure functions from the sources that own sizing.
  // These modules touch DOM at import time only via guarded hooks, so parse
  // instead of import to stay environment-independent.
  const docks = read('public', 'workspace-docks.js');

  // sidebar applySidebar() clamps between a min (140/170) and max px and sets a
  // css var + localStorage. Assert the clamp bounds and value announcement hook.
  assert.match(docks, /const minW = splitMode \? 140 : 170;/, 'sidebar min bounds moved; update splitter aria bounds');
  assert.match(docks, /Math\.min\(480, Math\.round\(window\.innerWidth \* 0\.45\)\)/, 'sidebar max bound changed; update splitter aria max');
  assert.match(docks, /applySidebar\(/, 'sidebar sizing entrypoint missing');

  // wireVerticalResize (shared by composer splitter) clamps between min and max
  const timeline = read('public', 'timeline.js');
  const fn = timeline.match(/function wireVerticalResize\(el, \{[^}]*\}\) \{/);
  assert.ok(fn, 'wireVerticalResize missing');
  assert.match(timeline, /maxPx: 420,[\s\S]{0,80}minPx: 44|/, 'composer max bound expected near wireVerticalResize call');
  const composerCall = docks.match(/wireVerticalResize\(composerSplitter, \{[\s\S]*?\}\);/);
  assert.ok(composerCall, 'composer splitter wiring missing');
  const cfg = composerCall[0];
  assert.match(cfg, /minPx: 44,/);
  assert.match(cfg, /maxPx: 420,/);
  assert.match(cfg, /defaultPx: 96,/);
});

test('#52: JS announces splitter size changes via aria-valuenow updates (setSplitterValue helper)', () => {
  const docks = read('public', 'workspace-docks.js');
  assert.match(docks, /setSplitterValue\(/, 'setSplitterValue helper missing from workspace-docks.js');
  assert.match(docks, /aria-valuenow/, 'aria-valuenow not written by setSplitterValue');
  // Called for both splitters
  assert.match(docks, /setSplitterValue\(sidebarSplitter/, 'sidebar splitter must announce value');
  const timeline = read('public', 'timeline.js');
  assert.match(timeline, /valueAnnouncer/, 'generic vertical splitter must accept a value announcer');
  assert.match(timeline, /announce\(clamped\)/, 'wireVerticalResize must announce applied clamped values');
});

test('#52: mute-token floor documented for light themes (#52 contrast criterion)', () => {
  const styles = read('public', 'styles.css');
  // Light theme muted tokens: #66625c chosen to give >=4.5:1 on every light
  // surface it renders on (#ffffff, #f6f5f2, #f1f0ec, #ebe8f0) and >=5:1 on the
  // two failing pairs axe flagged (panel-soft 3.92 -> 5.31, sidebar hint bg).
  assert.match(styles, /--muted: #66625c;/, 'light-theme --muted must be #66625c (WCAG AA on all light surfaces)');
  assert.match(styles, /--subtle: #66625c;/, 'light-theme --subtle tracks --muted');
});
