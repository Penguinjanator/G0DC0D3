import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { PERMISSION_PRESETS } from '../src/permissions.mjs';
import { computeEffectiveBoundary } from '../src/workspace-grants.mjs';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const settingsSrc = read('../public/settings.js');
const actionsSrc = read('../public/workspace-actions.js');
const docksSrc = read('../public/workspace-docks.js');

const classifierSrc = settingsSrc.slice(
  settingsSrc.indexOf('function rulesSignature('),
  settingsSrc.indexOf('function activePermissionRulesForScope('),
);
const boundaryRendererSrc = actionsSrc.slice(
  actionsSrc.indexOf('function describeEffectiveBoundary('),
  actionsSrc.indexOf('function renderProjectBoundaryDialog('),
);

const inheritedPerms = { rules: PERMISSION_PRESETS.safe, presets: PERMISSION_PRESETS };

function createBoundaryHarness(task = null) {
  const dom = new Map();
  const state = { permissions: inheritedPerms, privacy: { settings: { localOnly: false } } };
  const context = {
    state,
    globalPermissionsState: inheritedPerms,
    selectedData: { task },
    $(sel) {
      if (!dom.has(sel)) dom.set(sel, { textContent: '', open: false });
      return dom.get(sel);
    },
  };
  const exports = runInNewContext(
    `${classifierSrc}\n${boundaryRendererSrc}\n({ rulesSignature, detectPermissionPreset, describeEffectiveBoundary, renderBoundarySummary })`,
    context,
  );
  return {
    state,
    dom,
    ...exports,
    summaryText: () => dom.get('#workspace-boundary-summary')?.textContent || '',
  };
}

function withBoundary(task, options = {}) {
  return {
    ...task,
    boundary: computeEffectiveBoundary(task, {
      globalPermissions: inheritedPerms,
      privacy: { localOnly: false },
      ...options,
    }),
  };
}

test('rulesSignature includes argsHash so argument-bound rules are never mislabeled as built-in presets', () => {
  const h = createBoundaryHarness();
  assert.equal(h.detectPermissionPreset(PERMISSION_PRESETS.safe), 'safe');

  // Inherited global rule with argsHash bound must classify as custom, not safe
  const boundInherited = PERMISSION_PRESETS.safe.map((rule, idx) => (idx === 0 ? { ...rule, argsHash: 'sha256:abc123' } : rule));
  assert.equal(h.detectPermissionPreset(boundInherited), 'custom');
  assert.notEqual(h.rulesSignature(PERMISSION_PRESETS.safe), h.rulesSignature(boundInherited));

  // Verify shared boundary renderer reports inherited and session-override argsHash rules as Custom
  const baseTask = withBoundary({ workspace: '/project', workspaceMode: 'copy', execution: { enabled: true, network: false } });
  h.state.permissions = { ...inheritedPerms, rules: boundInherited };
  const inheritedDesc = h.describeEffectiveBoundary(baseTask);
  assert.match(inheritedDesc.approvalsLine, /^Custom \(\d+\) \(inherited default\)$/);

  const overrideTask = withBoundary({
    workspace: '/project',
    workspaceMode: 'copy',
    permissionRules: boundInherited,
  });
  const overrideDesc = h.describeEffectiveBoundary(overrideTask);
  assert.match(overrideDesc.approvalsLine, /^Custom \(\d+\) \(session override\)$/);
});

test('shared boundary renderer handles copy, live_ro, and live_rw modes with extra directory grants', () => {
  const copyTask = withBoundary({ workspace: '/tmp/copy-1', workspaceMode: 'copy' });
  const roTask = withBoundary({ workspace: '/repo', workspaceMode: 'live_ro' });
  const rwTask = withBoundary({
    workspace: '/repo',
    workspaceMode: 'live_rw',
    extraDirectories: [
      { alias: 'docs', path: '/shared/docs', access: 'ro' },
      { alias: 'lib', path: '/shared/lib', access: 'rw' },
    ],
  });

  const h = createBoundaryHarness(rwTask);
  assert.equal(h.describeEffectiveBoundary(copyTask).workspaceLine, 'Isolated copy — /tmp/copy-1; no extra directory grants');
  assert.equal(h.describeEffectiveBoundary(roTask).workspaceLine, 'Live folder (read-only) — /repo; no extra directory grants');
  assert.equal(
    h.describeEffectiveBoundary(rwTask).workspaceLine,
    'Live folder (editable) — /repo; extra directories: @extra/docs: /shared/docs (read-only); @extra/lib: /shared/lib (read/write)',
  );

  h.renderBoundarySummary(rwTask);
  assert.match(h.summaryText(), /Live folder \(editable\) · \+2 extra dirs/);

  h.renderBoundarySummary(null);
  assert.equal(h.summaryText(), 'Select a session to inspect workspace boundaries.');
});

test('shared boundary renderer accurately reports Local-Only airgap, Plan Mode, unavailable sandbox, and fixtures', () => {
  const base = { workspace: '/repo', workspaceMode: 'copy', execution: { enabled: true, network: true } };
  const h = createBoundaryHarness();

  // Baseline allowed
  assert.equal(h.describeEffectiveBoundary(withBoundary(base)).networkLine, 'Granted for commands');

  // Local-Only airgap (live global privacy toggle overrides task snapshot)
  h.state.privacy = { settings: { localOnly: true } };
  assert.equal(h.describeEffectiveBoundary(withBoundary(base)).networkLine, 'Granted, but blocked by Local-Only airgap');
  h.state.privacy = { settings: { localOnly: false } };

  // Plan Mode
  const planTask = withBoundary({ ...base, planMode: true });
  assert.equal(h.describeEffectiveBoundary(planTask).networkLine, 'Granted, but command execution is blocked in Plan Mode');

  // Unavailable sandbox
  const noSandboxTask = withBoundary(base, { executionAvailable: false });
  assert.equal(h.describeEffectiveBoundary(noSandboxTask).networkLine, 'Granted, but the command sandbox is unavailable');

  // Test fixture
  const fixtureTask = { ...base, fixtureId: 'task-board' };
  assert.equal(h.describeEffectiveBoundary(fixtureTask).approvalsLine, 'No approval rules (test fixture)');
});

test('workspace-docks 304/SSE guard prevents stale 304 responses from reattaching the wrong SSE stream', () => {
  // Verify exact guard condition in workspace-docks.js
  assert.match(
    docksSrc,
    /if \(resp\.status !== 304\)[\s\S]+?else if \(id === selectedId && version === selectionVersion && selectedData\?\.task\?\.id === id\) \{\s+if \(typeof renderBoundarySummary === 'function'\) renderBoundarySummary\(selectedData\.task\);\s+\/\/ Re-attach SSE stream even on 304 Not Modified while a long LLM turn is actively streaming\.\s+if \(ACTIVE\.has\(selectedData\.task\.status\) && !streamSource\) manageStream\(selectedData\.task\);/,
  );

  // Extract and execute the 304 branch behavior under race conditions
  const eval304Branch = ({ id, selectedId, version, selectionVersion, selectedTask, streamSource }) => {
    const calls = { boundary: 0, stream: null };
    const ACTIVE = new Set(['running', 'recovering', 'verifying']);
    const selectedData = selectedTask ? { task: selectedTask } : null;
    const renderBoundarySummary = () => { calls.boundary += 1; };
    const manageStream = (t) => { calls.stream = t.id; };
    if (id === selectedId && version === selectionVersion && selectedData?.task?.id === id) {
      renderBoundarySummary(selectedData.task);
      if (ACTIVE.has(selectedData.task.status) && !streamSource) manageStream(selectedData.task);
    }
    return calls;
  };

  // Race 1: user switched away and back (selectionVersion bumped) -> stale 304 must NOT reattach
  assert.deepEqual(
    eval304Branch({ id: 't1', selectedId: 't1', version: 1, selectionVersion: 2, selectedTask: { id: 't1', status: 'running' }, streamSource: null }),
    { boundary: 0, stream: null },
  );

  // Race 2: selectedData still holds a different task -> stale 304 must NOT reattach
  assert.deepEqual(
    eval304Branch({ id: 't1', selectedId: 't1', version: 2, selectionVersion: 2, selectedTask: { id: 't2', status: 'running' }, streamSource: null }),
    { boundary: 0, stream: null },
  );

  // Valid 304 on current active task with detached stream -> refreshes summary and reattaches stream
  assert.deepEqual(
    eval304Branch({ id: 't1', selectedId: 't1', version: 2, selectionVersion: 2, selectedTask: { id: 't1', status: 'running' }, streamSource: null }),
    { boundary: 1, stream: 't1' },
  );
});

test('ask-mode recovery auto-bumps same-model maxOutputTokens once on local output_limit without ReferenceError', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Runtime } = await import('../src/runtime.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'g0d-ask-boost-'));
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  let seenMax = [];
  const localProv = {
    id: 'local:test-reasoner',
    label: 'Local Test Reasoner',
    tier: 'local',
    kind: 'local',
    available: true,
    capabilities: { outputTokens: { initial: 16384, max: 65536 } },
    async turn(_ctx, opts) {
      const cap = opts?.requestProfile?.maxOutputTokens || 16384;
      seenMax.push(cap);
      if (seenMax.length === 1) {
        return { type: 'error', code: 'OUTPUT_LIMIT', message: 'Spent output tokens on reasoning.', retryable: true };
      }
      return { type: 'message', text: 'Completed after automatic local ceiling bump.', finish: 'done' };
    },
  };
  const runtime = new Runtime({ dataDir: dir, providers: new Map([[localProv.id, localProv]]), startScheduler: false });
  try {
    const task = await runtime.createTask({
      workspace: ws,
      workspaceKind: 'conversation',
      objective: 'Test ask-mode local output_limit recovery',
      providerIds: [localProv.id],
      policy: { mode: 'ask' },
    });
    const final = await runtime.run(task.id);
    assert.equal(final.status, 'completed', `Expected completed, got ${final.status} (blocker=${JSON.stringify(final.blocker)}, seenMax=${JSON.stringify(seenMax)})`);
    assert.deepEqual(seenMax, [16384, 32768], 'Expected automatic single-step bump from 16384 to 32768');
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
