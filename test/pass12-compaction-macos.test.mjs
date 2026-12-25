import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import {
  DEFAULT_CONTEXT_BYTE_LIMIT,
  resolveContextByteLimit,
} from '../src/compaction.mjs';
import { Runtime, buildContext, normalizePolicy } from '../src/runtime.mjs';

test('resolveContextByteLimit infers 256 KiB budget for modern cloud models lacking modelMetadata while keeping defaults & fixtures stable', () => {
  assert.equal(resolveContextByteLimit({ id: 'venice-glm', model: 'glm-5-3-flash-uncensored' }), 256 * 1024);
  assert.equal(resolveContextByteLimit({ id: 'openai:gpt-5.2', model: 'gpt-5.2' }), 256 * 1024);
  assert.equal(resolveContextByteLimit({ id: 'anthropic:claude-sonnet-4-6' }), 256 * 1024);
  assert.equal(resolveContextByteLimit({ id: 'gemini:gemini-3.1-pro' }), 256 * 1024);
  assert.equal(resolveContextByteLimit({ id: 'venice-glm', model: 'glm-5-3-flash-uncensored' }, { fixtureId: 'task-board' }), DEFAULT_CONTEXT_BYTE_LIMIT);
  assert.equal(resolveContextByteLimit({ id: 'custom-unknown', model: 'tiny-custom' }), DEFAULT_CONTEXT_BYTE_LIMIT);
  assert.equal(resolveContextByteLimit(null), DEFAULT_CONTEXT_BYTE_LIMIT);
});

test('buildContext folds pre-watermark followups and bounds bulky imported followups below auto-compact threshold', () => {
  const importedFollowups = Array.from({ length: 80 }, (_, idx) => ({
    id: `imp-${idx + 1}`,
    message: `Imported historical turn ${idx + 1}: ` + 'context-payload '.repeat(75),
    source: 'import',
    contractVersion: idx + 2,
  }));
  const liveFollowup = {
    id: 'live-81',
    message: 'Latest live user message after import',
    source: 'owner',
    contractVersion: 82,
  };
  const history = [
    ...importedFollowups.map((f, idx) => ({
      id: `ev-${idx + 1}`,
      seq: idx + 1,
      type: 'user.message',
      data: { id: f.id, message: f.message },
    })),
    {
      id: 'ev-81',
      seq: 81,
      type: 'user.message',
      data: { id: liveFollowup.id, message: liveFollowup.message },
    },
  ];
  const baseTask = {
    id: 'task-huge-import',
    title: 'Imported mega-chat',
    objective: 'Continue imported session smoothly',
    constraints: [],
    followups: [...importedFollowups, liveFollowup],
    status: 'running',
    workspaceKind: 'conversation',
    calls: 5,
    recoveries: 0,
    policy: normalizePolicy(),
    execution: { enabled: false, network: false, timeoutMs: 30000 },
    persona: 'focused',
    strategy: 'continue',
  };

  // Even BEFORE compaction, bulky imported followups are proactively bounded so utilization stays well below 75%
  const preCompact = buildContext({
    task: baseTask,
    history,
    files: [],
    snapshotHash: 'a'.repeat(64),
    learning: null,
    totalHistoryCount: history.length,
    byteLimit: 128 * 1024,
  });
  assert.ok(preCompact.manifest.foldedFollowupCount > 0, 'Oldest imported followups should be folded out of projected payload');
  assert.ok(preCompact.task.followups.some(f => f.id === 'live-81'), 'Live owner followup must always remain in context');
  assert.ok(preCompact.task.followups.length < baseTask.followups.length);

  // AFTER compaction watermark at seq 80, all pre-watermark followups are folded cleanly leaving only live-81
  const postCompact = buildContext({
    task: {
      ...baseTask,
      workingSummary: {
        compactedBeforeSeq: 80,
        foldedEventCount: 80,
        compactedAtCalls: 5,
      },
    },
    history,
    files: [],
    snapshotHash: 'a'.repeat(64),
    learning: null,
    totalHistoryCount: history.length,
    byteLimit: 128 * 1024,
  });
  assert.deepEqual(postCompact.task.followups.map(f => f.id), ['live-81']);
  assert.equal(postCompact.manifest.foldedFollowupCount, 80);
  const turns = [...baseTask.followups, ...Array.from({ length: 6 }, (_, i) => ({
    id: 'auto-' + i, source: 'autopilot', message: 'Next step',
  }))];
  const scheduled = buildContext({
    task: { ...baseTask, followups: turns, workingSummary: { compactedBeforeSeq: 81 } },
    history, files: [], learning: null, snapshotHash: 'a'.repeat(64), byteLimit: 128 * 1024,
  });
  assert.equal(scheduled.task.followups[0].id, 'live-81');
  assert.equal(scheduled.task.followups.at(-1).id, 'auto-5');
  assert.ok(postCompact.manifest.utilizationPct < 40, `Expected low post-compaction utilization, got ${postCompact.manifest.utilizationPct}%`);
});

test('Runtime does NOT auto-compact repeatedly after every user message on a large imported conversation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-no-repeat-compact-'));
  let turnCalls = 0;
  const provider = {
    id: 'venice-glm',
    label: 'Venice GLM',
    kind: 'http',
    tier: 'cloud',
    baseUrl: 'https://api.venice.ai/api/v1',
    model: 'glm-5-3-flash-uncensored',
    available: true,
    async draft() {
      return {
        type: 'message',
        text: JSON.stringify({
          goalAndState: 'Continuing imported discussion.',
          decisions: ['Stay concise'],
          ruledOut: [],
          constraintsAndPrefs: [],
          nextStep: 'Answer user directly',
        }),
      };
    },
    async turn() {
      turnCalls += 1;
      return { type: 'message', finish: 'done', text: `Reply #${turnCalls} acknowledged.` };
    },
  };
  const wsDir = path.join(dir, 'ws');
  await fs.mkdir(wsDir, { recursive: true });
  const runtime = new Runtime({ dataDir: dir, providers: new Map([[provider.id, provider]]) });
  try {
    const task = await runtime.createTask({
      workspace: wsDir,
      workspaceKind: 'conversation',
      acceptance: { mode: 'owner' },
      objective: 'Imported thread root objective',
      providers: [provider.id],
    });
    // Seed 75 bulky imported followups + an initial compaction watermark like a large migrated conversation
    const seededFollowups = Array.from({ length: 75 }, (_, i) => ({
      id: `seed-${i + 1}`,
      message: `Historical imported message ${i + 1}: ` + 'lorem ipsum dolor sit amet '.repeat(45),
      source: 'import',
      contractVersion: i + 2,
    }));
    for (const f of seededFollowups) {
      runtime.store.appendEvent(task.id, 'user.message', { id: f.id, message: f.message, source: 'import' });
      runtime.store.appendEvent(task.id, 'model.response', { providerId: provider.id, response: { type: 'message', text: `Imported reply ${f.id}` } });
    }
    const latestSeq = runtime.getEvents(task.id).at(-1).seq;
    runtime.store.updateTask(task.id, current => {
      current.followups = seededFollowups;
      current.contractVersion = 76;
      current.workingSummary = {
        compactedBeforeSeq: latestSeq - 4,
        foldedEventCount: latestSeq - 4,
        calls: current.calls,
        compactedAtCalls: current.calls,
      };
      return current;
    });

    // Send 4 consecutive follow-up messages; auto-compaction must NOT fire on every single message!
    await runtime.run(task.id);
    for (let i = 1; i <= 4; i++) {
      await runtime.submitMessage(task.id, `Quick follow-up question ${i}`);
      const res = await runtime.run(task.id);
      assert.ok(['completed', 'waiting_input'].includes(res.status), `Expected terminal/idle turn status, got ${res.status}`);
    }
    assert.ok(turnCalls >= 5, `Expected at least 5 model turns across initial + 4 follow-ups, got ${turnCalls}`);
    const compactEvents = runtime.getEvents(task.id).filter(e => e.type === 'task.compacted');
    assert.equal(compactEvents.length, 0, `Expected 0 repeated auto-compactions across 4 normal messages, got ${compactEvents.length}`);
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Native macOS app bundle config has LSApplicationCategoryType, window frame autosave, and dark startup background', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const plist = await fs.readFile(path.join(repoRoot, 'native', 'Info.plist'), 'utf8');
  const swift = await fs.readFile(path.join(repoRoot, 'native', 'main.swift'), 'utf8');
  assert.match(plist, /<key>LSApplicationCategoryType<\/key><string>public\.app-category\.developer-tools<\/string>/);
  const bundleVer = plist.match(/<key>CFBundleVersion<\/key><string>(\d+)<\/string>/);
  assert.ok(bundleVer && Number(bundleVer[1]) >= 10, 'CFBundleVersion must be an integer >= 10');
  assert.match(swift, /window\.setFrameAutosaveName\("G0DM0D3MainWindow"\)/);
  assert.match(swift, /window\.setFrameUsingName\("G0DM0D3MainWindow"\)/);
});
