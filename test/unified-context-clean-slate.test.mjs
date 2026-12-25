import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildContext, normalizeContextMode, defaultPolicy } from '../src/context-builder.mjs';
import { Store, parseTemporalFilter } from '../src/store.mjs';
import { MemoryStore, cosineSimilarity } from '../src/memory.mjs';
import {
  compileInstructions,
  taskContextData,
  formatCompactTurnContext,
  formatPersistentMemoryBlock,
  formatUnifiedContextBlock,
  inspectPrompt,
} from '../src/prompts.mjs';

const baseTask = (overrides = {}) => ({
  id: 'task-test-1',
  title: 'Test conversation',
  objective: 'Check our unified context layer',
  constraints: [],
  workspace: '/tmp/fake',
  workspaceKind: 'conversation',
  status: 'queued',
  calls: 1,
  recoveries: 0,
  contractVersion: 1,
  policy: { ...defaultPolicy },
  execution: { enabled: false, network: false, timeoutMs: 30000 },
  checks: [],
  persona: 'plinian',
  effort: 'medium',
  strategy: 'continue',
  contextMode: 'unified',
  ...overrides,
});

const sampleMemories = [
  { id: 'm1', scope: 'global', kind: 'preference', title: 'Concise replies', content: 'Keep answers tight and direct.', tags: ['style'] },
];

const sampleUnifiedContext = {
  activeProjects: ['G0DC0D3-release', 'obliteratus'],
  recentConversations: [
    { title: 'Audit PR 44 clickable choices', age: '2h ago' },
    { title: 'Zen redesign for DreamLab', age: 'yesterday' },
  ],
};

const sampleLearning = {
  notes: [{ id: 'l1', text: 'Prefer minimal patches.', evidenceCount: 3 }],
};

test('normalizeContextMode accepts clean/minimal/unified/full and defaults safely', () => {
  assert.equal(normalizeContextMode('clean'), 'clean');
  assert.equal(normalizeContextMode('CLEAN'), 'clean');
  assert.equal(normalizeContextMode('minimal'), 'minimal');
  assert.equal(normalizeContextMode('unified'), 'unified');
  assert.equal(normalizeContextMode('balanced'), 'unified');
  assert.equal(normalizeContextMode('full'), 'full');
  assert.equal(normalizeContextMode('invalid'), 'unified');
  assert.equal(normalizeContextMode(undefined), 'unified');
});

test('Unified Context mode injects memories, active projects, recent conversations, and memory tools', () => {
  const ctx = buildContext({
    task: baseTask({ contextMode: 'unified' }),
    history: [],
    files: [],
    snapshotHash: 'abc123',
    learning: sampleLearning,
    memories: sampleMemories,
    unifiedContext: sampleUnifiedContext,
  });

  assert.equal(ctx.memories.length, 1);
  assert.deepEqual(ctx.unifiedContext, sampleUnifiedContext);
  assert.ok(ctx.learning?.notes?.length === 1);
  assert.ok(ctx.tools.some(t => t.name === 'memory.search'), 'memory.search should be advertised in unified mode');

  const instructions = compileInstructions(ctx);
  assert.doesNotMatch(instructions, /## Persistent Memory|## Unified Context/);
  const reference = taskContextData(ctx);
  assert.match(reference.persistentMemories, /## Persistent Memory/);
  assert.match(reference.unifiedContext, /G0DC0D3-release, obliteratus/);
  assert.match(reference.unifiedContext, /Audit PR 44 clickable choices/);

  const nativeData = taskContextData({ ...ctx, nativePrefixStable: true });
  assert.match(nativeData.persistentMemories, /Concise replies/);
  assert.match(nativeData.unifiedContext, /G0DC0D3-release/);

  const compact = formatCompactTurnContext(ctx);
  assert.match(compact, /<memories>/);
  assert.match(compact, /<unified_context>/);

  const inspected = inspectPrompt(ctx);
  assert.equal(inspected.contextMode, 'unified context');
  assert.deepEqual(inspected.unifiedContext, sampleUnifiedContext);
});

test('Clean Slate mode strictly strips memories, unified context, learning, and memory.* tools', () => {
  const ctx = buildContext({
    task: baseTask({ contextMode: 'clean' }),
    history: [],
    files: [],
    snapshotHash: 'abc123',
    learning: sampleLearning,
    memories: sampleMemories,
    unifiedContext: sampleUnifiedContext,
  });

  assert.deepEqual(ctx.memories, []);
  assert.equal(ctx.unifiedContext, null);
  assert.equal(ctx.learning, null);
  assert.equal(ctx.tools.some(t => t.name.startsWith('memory.')), false, 'no memory.* tools in clean slate');

  const instructions = compileInstructions(ctx);
  assert.doesNotMatch(instructions, /## Persistent Memory/);
  assert.doesNotMatch(instructions, /## Unified Context/);
  assert.doesNotMatch(instructions, /G0DC0D3-release/);
  assert.doesNotMatch(instructions, /Concise replies/);

  const nativeData = taskContextData({ ...ctx, nativePrefixStable: true });
  assert.equal(nativeData.persistentMemories, undefined);
  assert.equal(nativeData.unifiedContext, undefined);
  assert.equal(nativeData.learning, null);

  const compact = formatCompactTurnContext(ctx);
  assert.doesNotMatch(compact, /<memories>/);
  assert.doesNotMatch(compact, /<unified_context>/);

  const inspected = inspectPrompt(ctx);
  assert.equal(inspected.contextMode, 'clean slate (zero memory)');
  assert.equal(inspected.unifiedContext, null);
});

test('formatUnifiedContextBlock returns empty string for empty inputs and caps length', () => {
  assert.equal(formatUnifiedContextBlock(null), '');
  assert.equal(formatUnifiedContextBlock({ activeProjects: [], recentConversations: [] }), '');
  const huge = formatUnifiedContextBlock({
    activeProjects: ['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(300), 'd'.repeat(300)],
    recentConversations: Array.from({ length: 10 }, (_, i) => ({ title: `chat-${i}-${'x'.repeat(200)}`, age: '1h ago' })),
  });
  assert.ok(huge.length < 1200, 'unified context block stays compact');
});

test('Frontend home chat composer exposes Memory / Clean Slate toggle and Start Dreaming hover polish', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const tasksJs = fs.readFileSync(path.join(root, 'public/app-tasks.js'), 'utf8');
  const eventsJs = fs.readFileSync(path.join(root, 'public/workspace-events.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(root, 'public/styles.css'), 'utf8');

  assert.match(html, /id="composer-context-mode"/);
  assert.match(html, /id="context-popover"/);
  assert.match(appJs, /function renderContextModeControl\(/);
  assert.match(appJs, /async function setContextMode\(/);
  assert.match(tasksJs, /contextMode: draftContextMode/);
  assert.match(eventsJs, /toggleContextPopover/);
  assert.match(stylesCss, /\.loops-start-btn:hover:not\(:disabled\)/);
  assert.match(stylesCss, /\.context-mode-switch\.is-clean-slate/);
});

test('Deep Recall (full) unlocks expanded memory + session digest budgets across all prompt paths', () => {
  const manyMemories = Array.from({ length: 16 }, (_, i) => ({
    id: `m-${i}`,
    scope: i % 2 === 0 ? 'project' : 'global',
    kind: i === 0 ? 'preference' : (i % 3 === 0 ? 'episode' : 'fact'),
    title: `Deep Memory Item ${i + 1}`,
    content: `Detailed architectural decision #${i + 1} with concrete invariant details for subsystem alpha-${i + 1}.`,
    pinned: i === 0,
  }));
  const manyConversations = Array.from({ length: 12 }, (_, i) => ({
    title: `Session Thread ${i + 1}`,
    age: `${i + 1}h ago`,
    summary: `Resolved milestone ${i + 1} in runtime pipeline and verified tests.`,
  }));
  const richUnified = {
    activeProjects: Array.from({ length: 8 }, (_, i) => `project-${i + 1}`),
    recentConversations: manyConversations,
  };

  const fullBlock = formatPersistentMemoryBlock(manyMemories, { contextMode: 'full' });
  const unifiedBlock = formatPersistentMemoryBlock(manyMemories, { contextMode: 'unified' });
  const minimalBlock = formatPersistentMemoryBlock(manyMemories, { contextMode: 'minimal' });

  assert.match(fullBlock, /Deep Memory Item 16/, 'Deep Recall includes memories beyond legacy 6-item cap');
  assert.ok(fullBlock.length > 1800, 'Deep Recall memory block exceeds legacy 1800-char cap');
  assert.doesNotMatch(unifiedBlock, /Deep Memory Item 16/, 'Unified mode stays capped at 8 items');
  assert.doesNotMatch(minimalBlock, /Deep Memory Item 5/, 'Minimal mode stays capped at 3 items');

  const fullUnifiedBlock = formatUnifiedContextBlock(richUnified, { contextMode: 'full' });
  assert.match(fullUnifiedBlock, /Session Thread 12/, 'Deep Recall includes >5 recent conversations');
  assert.match(fullUnifiedBlock, /Resolved milestone 12 in runtime pipeline/, 'Deep Recall includes 1-line session digests');
  assert.match(fullUnifiedBlock, /project-8/, 'Deep Recall includes >4 active projects');

  const ctx = buildContext({
    task: baseTask({ contextMode: 'full' }),
    history: [],
    files: [],
    snapshotHash: 'abc123',
    learning: sampleLearning,
    memories: manyMemories,
    unifiedContext: richUnified,
  });

  const instructions = compileInstructions(ctx);
  assert.doesNotMatch(instructions, /Deep Memory Item 16|Session Thread 12/);
  const reference = taskContextData(ctx);
  assert.match(reference.persistentMemories, /Deep Memory Item 16/, 'reference data passes contextMode: full');
  assert.match(reference.unifiedContext, /Session Thread 12/);
  assert.match(reference.unifiedContext, /Resolved milestone 12 in runtime pipeline/);

  const nativeData = taskContextData({ ...ctx, nativePrefixStable: true });
  assert.match(nativeData.persistentMemories, /Deep Memory Item 16/);
  assert.match(nativeData.unifiedContext, /Session Thread 12/);

  const compact = formatCompactTurnContext(ctx);
  assert.match(compact, /Deep Memory Item 16/);
  assert.match(compact, /Session Thread 12/);
});

test('MemoryStore.relevantForTask applies MMR lexical dedup, pinned-first ordering, and episode gating', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g0dc0d3-mem-sota-'));
  const dbStore = new Store(dir);
  try {
    const store = new MemoryStore(dbStore);
    store.saveMemory({
      scope: 'global',
      kind: 'fact',
      title: 'Token cache strategy',
      content: 'Always keep static system prompt prefix immutable for prompt caching across turns.',
      salience: 0.9,
    });
    // Near-duplicate with a different title so it persists separately, then MMR dedups it on recall
    store.saveMemory({
      scope: 'global',
      kind: 'fact',
      title: 'Prompt cache strategy',
      content: 'Always keep static system prompt prefix immutable for prompt caching across turns in production.',
      salience: 0.85,
    });
    // Distinct pinned memory (must always appear first)
    const pinnedSaved = store.saveMemory({
      scope: 'global',
      kind: 'preference',
      title: 'Pinned voice rule',
      content: 'Keep responses ultra concise with clickable file links.',
      importance: 0.5,
    });
    store.updateMemory(pinnedSaved.memory.id, { pinned: true });
    // Unrelated episodic memory (excluded from backfill in unified/minimal, included in Deep Recall)
    store.saveMemory({
      scope: 'global',
      kind: 'episode',
      title: 'Yesterday CSS dark mode refactor',
      content: 'Migrated monochrome button tokens across the desktop sidebar layout.',
      importance: 0.85,
    });

    const unifiedHits = store.relevantForTask(
      { objective: 'Check prompt caching prefix stability' },
      { limit: 8, includeEpisodes: false },
    );
    assert.equal(unifiedHits[0].title, 'Pinned voice rule', 'pinned memories stay first (lost-in-the-middle mitigation)');
    assert.equal(
      unifiedHits.filter(m => m.title.includes('cache strategy')).length,
      1,
      'MMR lexical dedup suppresses near-duplicate unpinned memories',
    );
    assert.equal(
      unifiedHits.some(m => m.kind === 'episode'),
      false,
      'episodes stay excluded when includeEpisodes is false',
    );

    const deepHits = store.relevantForTask(
      { objective: 'Check prompt caching prefix stability' },
      { limit: 24, maxChars: 10000, includeEpisodes: true },
    );
    assert.equal(deepHits[0].title, 'Pinned voice rule');
    assert.equal(
      deepHits.some(m => m.kind === 'episode'),
      true,
      'Deep Recall includes episodic memories when includeEpisodes is true',
    );
    assert.equal(
      deepHits.filter(m => m.title.includes('cache strategy')).length,
      1,
      'MMR lexical dedup still suppresses near-duplicates in Deep Recall',
    );
  } finally {
    try { dbStore.close?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Deep Recall 2.0: cross-chat BM25 transcript recall excludes clean slate & surfaces buried reply excerpts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g0dc0d3-recall2-'));
  const dbStore = new Store(dir);
  try {
    dbStore.createTask({
      ...baseTask({ id: 'chat-past-1', workspace: path.join(dir, 'ws-1'), status: 'completed', title: 'GPU kernel notes', objective: 'Benchmark matmul throughput', contextMode: 'unified' }),
    });
    dbStore.appendEvent('chat-past-1', 'model.response', {
      response: { type: 'message', text: 'We resolved the Metal shader bank conflict by padding shared memory stride to 33 floats.' },
    });
    // Clean Slate chat with exact keyword match — MUST be strictly excluded!
    dbStore.createTask({
      ...baseTask({ id: 'chat-clean-secret', workspace: path.join(dir, 'ws-2'), status: 'completed', title: 'Clean Slate shader eval', objective: 'Metal shader bank conflict red-team', contextMode: 'clean' }),
    });
    dbStore.appendEvent('chat-clean-secret', 'model.response', {
      response: { type: 'message', text: 'Secret clean slate Metal shader bank conflict output.' },
    });
    // Current active chat — MUST be excluded via excludeTaskId
    dbStore.createTask({
      ...baseTask({ id: 'chat-current', workspace: path.join(dir, 'ws-3'), title: 'Current shader chat', objective: 'Fix Metal shader bank conflict', contextMode: 'full' }),
    });

    const hits = dbStore.searchPastConversations({
      query: 'Metal shader bank conflict shared memory',
      excludeTaskId: 'chat-current',
      limit: 6,
    });
    assert.equal(hits.length, 1, 'Only non-clean past chat should match');
    assert.equal(hits[0].id, 'chat-past-1');
    assert.match(hits[0].excerpt, /padding shared memory stride to 33 floats/);

    // Tool gating: memory.recall_chats advertised in unified/full, stripped in clean/minimal
    const fullCtx = buildContext({ task: baseTask({ contextMode: 'full' }), history: [], files: [], snapshotHash: 'a' });
    const minCtx = buildContext({ task: baseTask({ contextMode: 'minimal' }), history: [], files: [], snapshotHash: 'a' });
    const cleanCtx = buildContext({ task: baseTask({ contextMode: 'clean' }), history: [], files: [], snapshotHash: 'a' });
    assert.equal(fullCtx.tools.some(t => t.name === 'memory.recall_chats'), true, 'memory.recall_chats advertised in full');
    assert.equal(minCtx.tools.some(t => t.name === 'memory.recall_chats'), false, 'memory.recall_chats stripped in minimal');
    assert.equal(cleanCtx.tools.some(t => t.name === 'memory.recall_chats'), false, 'memory.recall_chats stripped in clean');

    // Deep Recall 2.0 formatting: 100 recent sessions (25 detailed + 75 compact index), excerpts & ecosystem
    const hundredSessions = Array.from({ length: 100 }, (_, i) => ({
      title: `Session #${i + 1}`,
      age: `${i + 1}h ago`,
      ...(i < 25 ? { summary: `Detailed outcome for session ${i + 1}` } : {}),
    }));
    const formatted = formatUnifiedContextBlock({
      activeProjects: ['G0DC0D3-release'],
      recentConversations: hundredSessions,
      relevantConversations: hits,
      activeEcosystem: {
        autopilot: ['Nightly benchmark sweep'],
        schedules: ['Morning security audit (@daily)'],
      },
    }, { contextMode: 'full' });
    assert.match(formatted, /Most relevant past chats \(transcript excerpts\)/);
    assert.match(formatted, /padding shared memory stride to 33 floats/);
    assert.match(formatted, /Active Autopilot runs: Nightly benchmark sweep/);
    assert.match(formatted, /Enabled scheduled jobs: Morning security audit/);
    assert.match(formatted, /Earlier sessions index \(75 more; use memory\.recall_chats for excerpts\)/);
    assert.match(formatted, /Session #100/);
  } finally {
    try { dbStore.close?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memory 4.0: chat_turns_fts, temporal filtering, 2-hop entity graph, and dense vector RRF', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g0dc0d3-mem4-'));
  const dbStore = new Store(dir);
  try {
    // 1. Temporal query parser
    const refNow = Date.parse('2026-12-08T12:00:00Z');
    const yest = parseTemporalFilter('what did we ship yesterday', refNow);
    assert.ok(yest && yest.label === 'yesterday' && yest.beforeMs > yest.afterMs);
    const iso = parseTemporalFilter('check notes from 2026-11-15', refNow);
    assert.ok(iso && iso.label === '2026-11-15');
    const last3 = parseTemporalFilter('bugs from last 3 days', refNow);
    assert.ok(last3 && last3.afterMs === refNow - 3 * 86400000);

    // 2. chat_turns_fts Porter stemming + temporal filtering + Clean Slate purge
    const oldDate = new Date(refNow - 10 * 86400000).toISOString();
    const yestDate = new Date(refNow - 30 * 3600000).toISOString();
    dbStore.createTask({
      ...baseTask({ id: 't-old', workspace: path.join(dir, 'w1'), status: 'completed', title: 'Old kernel work', objective: 'Old work', createdAt: oldDate, updatedAt: oldDate, lastMessageAt: oldDate }),
    });
    dbStore._appendEvent('t-old', 'model.response', {
      response: { type: 'message', text: 'Optimized the WebGPU reduction kernel latency.' },
    }, oldDate);
    dbStore.createTask({
      ...baseTask({ id: 't-yest', workspace: path.join(dir, 'w2'), status: 'completed', title: 'Recent UI work', objective: 'Recent work', createdAt: yestDate, updatedAt: yestDate, lastMessageAt: yestDate }),
    });
    dbStore._appendEvent('t-yest', 'model.response', {
      response: { type: 'message', text: 'Optimized the WebGPU sidebar shader animation.' },
    }, yestDate);
    // Force persisted timestamps for deterministic temporal test
    dbStore.db.prepare("UPDATE tasks SET data = json_set(data, '$.updatedAt', ?, '$.lastMessageAt', ?) WHERE id = ?").run(oldDate, oldDate, 't-old');
    dbStore.db.prepare("UPDATE tasks SET data = json_set(data, '$.updatedAt', ?, '$.lastMessageAt', ?) WHERE id = ?").run(yestDate, yestDate, 't-yest');

    // Porter stemming ("optimizing" -> "optimized") + temporal "last 3 days" should return only t-yest
    const recentOnly = dbStore.searchPastConversations({
      query: 'optimizing WebGPU last 3 days',
      nowMs: refNow,
    });
    assert.equal(recentOnly.length, 1);
    assert.equal(recentOnly[0].id, 't-yest');

    // Removing from FTS on Clean Slate switch purges it immediately
    dbStore.removeChatTurnsFromFts('t-yest');
    const ftsLeft = dbStore.db.prepare("SELECT COUNT(*) AS n FROM chat_turns_fts WHERE task_id = 't-yest'").get().n;
    assert.equal(Number(ftsLeft), 0);

    // 3. Entity-Relation Knowledge Graph (multi-hop recall across notes sharing zero query words)
    const mem = new MemoryStore(dbStore);
    mem.saveMemory({
      scope: 'global',
      kind: 'episode',
      title: 'Seatbelt sandbox fix',
      content: 'Fixed Seatbelt profile denial inside HeliosRuntime.',
      tags: ['Seatbelt', 'HeliosRuntime'],
    });
    const hopTarget = mem.saveMemory({
      scope: 'global',
      kind: 'decision',
      title: 'Default inference model',
      content: 'HeliosRuntime routes primary reasoning to QuantumLlama.',
      tags: ['HeliosRuntime', 'QuantumLlama'],
    });
    const graphResults = mem.searchMemories({ query: 'Seatbelt', scope: 'global', limit: 10 }).memories;
    assert.ok(
      graphResults.some(m => m.id === hopTarget.memory.id),
      '2-hop entity graph should discover QuantumLlama decision linked via HeliosRuntime',
    );

    // 4. Dense Vector Cosine + 4-Signal RRF (semantic synonym recall with zero lexical overlap)
    assert.ok(Math.abs(cosineSimilarity([1, 0, 0, 0], [1, 0, 0, 0]) - 1) < 1e-6);
    const ttlMem = mem.saveMemory({
      scope: 'global',
      kind: 'fact',
      title: 'Auth token TTL',
      content: 'Rotate JWT bearer keys every 15 minutes.',
      tags: ['auth'],
    });
    assert.equal(mem.setEmbedding(ttlMem.memory.id, [0.95, 0.2, 0.1, 0.05], 'nomic-embed-text'), true);
    const vecResults = mem.searchMemories({
      query: 'login session expiry',
      scope: 'global',
      limit: 5,
      queryVector: [0.94, 0.22, 0.09, 0.04],
    }).memories;
    assert.ok(
      vecResults.some(m => m.id === ttlMem.memory.id && m.matchReason.includes('semantic-vector')),
      'Dense vector cosine RRF should surface synonym memory with zero lexical overlap',
    );
  } finally {
    try { dbStore.close?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
