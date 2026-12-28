import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  importNormalizedChat,
  parseClaudeJsonl,
  parseCodexJsonl,
  parseAntigravityJsonl,
  parseGeminiJson,
  parseUploadedExport,
  discoverHarnessChats,
} from '../src/chat-import.mjs';
import { createApp } from '../src/server.mjs';

const jsonl = (...rows) => rows.map(r => JSON.stringify(r)).join('\n');

test('import defaults use only registered, privacy-eligible routes and respect a matched model', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'import-defaults-'));
  t.after(() => fs.rm(dataDir, {recursive:true, force:true}));
  const glm = 'venice:glm', kimi = 'venice:obliteratus-kimi-k3-1-pro';
  const pool = new Map([[glm, {}], [kimi, {}]]);
  const runtime = {providers:pool, _privacyFilteredProviders: () => new Map([[glm, {}]])};
  const chat = {harness:'codex', title:'Test', messages:[{role:'user', text:'Hello'}]};
  let task;
  const store = {transaction:fn => fn(), createTask:value => { task = value; }, _appendEvent() {}};
  async function route(matchModel) {
    await importNormalizedChat({runtime, store, dataDir, chat, options:{deferGit:true, importMap:new Map(), matchModel}});
    return task.providers;
  }
  assert.deepEqual(await route(), [glm]);
  runtime._privacyFilteredProviders = () => pool;
  assert.deepEqual(await route(), [kimi, glm]);
  assert.deepEqual(await route(glm), [glm]);
  pool.set(kimi, {available:false});
  assert.deepEqual(await route(), [glm]);
});

test('parseClaudeJsonl filters sidechains & system wrappers while preserving turns and thinking', () => {
  const raw = jsonl(
    { type: 'custom-title', customTitle: 'Refactor SQLite FTS5 ranker', sessionId: 'cl-sess-1' },
    { type: 'user', sessionId: 'cl-sess-1', cwd: '/tmp/my-repo', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: '<local-command-caveat>ignore me</local-command-caveat>' } },
    { type: 'user', sessionId: 'cl-sess-1', cwd: '/tmp/my-repo', timestamp: '2026-10-01T10:01:00Z', message: { role: 'user', content: 'How should we combine Porter FTS5 with trigram RRF?' } },
    { type: 'assistant', sessionId: 'cl-sess-1', isSidechain: true, timestamp: '2026-10-01T10:01:30Z', message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'sidechain noise' }] } },
    { type: 'assistant', sessionId: 'cl-sess-1', timestamp: '2026-10-01T10:02:00Z', message: { role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'thinking', thinking: 'Compare BM25 and RRF weights.' }, { type: 'text', text: 'Use reciprocal rank fusion with k=60 across Porter BM25 and character trigrams.' }] } },
    { type: 'user', sessionId: 'cl-sess-1', timestamp: '2026-10-01T10:03:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'raw tool stdout' }] } },
    { type: 'user', sessionId: 'cl-sess-1', timestamp: '2026-10-01T10:04:00Z', message: { role: 'user', content: 'Great, write the SQL migration too.' } },
    { type: 'assistant', sessionId: 'cl-sess-1', timestamp: '2026-10-01T10:05:00Z', message: { role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'Here is the additive migration for memories_fts.' }] } },
  );

  const parsed = parseClaudeJsonl(raw);
  assert.ok(parsed);
  assert.equal(parsed.harness, 'claude');
  assert.equal(parsed.importKey, 'claude:cl-sess-1');
  assert.equal(parsed.title, 'Refactor SQLite FTS5 ranker');
  assert.equal(parsed.originalModel, 'claude-opus-4-6');
  assert.equal(parsed.sourceCwd, '/tmp/my-repo');
  assert.equal(parsed.messages.length, 4);
  assert.equal(parsed.messages[0].role, 'user');
  assert.match(parsed.messages[0].text, /Porter FTS5/);
  assert.equal(parsed.messages[1].thinking, 'Compare BM25 and RRF weights.');
  assert.equal(parsed.messages[2].text, 'Great, write the SQL migration too.');
});

test('parseCodexJsonl strips environment wrappers and extracts real conversation turns', () => {
  const raw = jsonl(
    { timestamp: '2026-11-20T09:00:00Z', type: 'session_meta', payload: { id: 'cx-123', cwd: '/tmp/codex-proj', timestamp: '2026-11-20T09:00:00Z' } },
    { timestamp: '2026-11-20T09:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex', cwd: '/tmp/codex-proj' } },
    { timestamp: '2026-11-20T09:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/tmp/codex-proj</cwd></environment_context>' }] } },
    { timestamp: '2026-11-20T09:00:03Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the race condition in preview server teardown.' }] } },
    { timestamp: '2026-11-20T09:00:10Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Wrapped server.close() in a guarded promise and tracked open sockets.' }] } },
  );

  const parsed = parseCodexJsonl(raw);
  assert.ok(parsed);
  assert.equal(parsed.harness, 'codex');
  assert.equal(parsed.importKey, 'codex:cx-123');
  assert.equal(parsed.originalModel, 'gpt-5.4-codex');
  assert.equal(parsed.sourceCwd, '/tmp/codex-proj');
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].text, 'Fix the race condition in preview server teardown.');
  assert.match(parsed.messages[1].text, /server\.close\(\)/);
});

test('parseAntigravityJsonl unwraps USER_REQUEST tags and ignores GENERIC tool outputs', () => {
  const raw = jsonl(
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-25T15:00:00Z', content: '<USER_REQUEST>\nDesign a local-first benchmark harness.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time: now</ADDITIONAL_METADATA>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-25T15:00:05Z', model: 'gemini-3-pro', thinking: 'Check workspace layout first.', tool_calls: [{ name: 'run_command' }] },
    { step_index: 2, type: 'GENERIC', created_at: '2026-11-25T15:00:06Z', content: 'noisy shell output' },
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-25T15:00:12Z', model: 'gemini-3-pro', thinking: 'Draft architecture.', content: 'Here is a zero-dependency local benchmark runner.' },
  );

  const parsed = parseAntigravityJsonl(raw, { sourceId: 'agy-conv-9' });
  assert.ok(parsed);
  assert.equal(parsed.harness, 'antigravity');
  assert.equal(parsed.importKey, 'antigravity:agy-conv-9');
  assert.equal(parsed.originalModel, 'gemini-3-pro');
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].text, 'Design a local-first benchmark harness.');
  assert.equal(parsed.messages[1].text, 'Here is a zero-dependency local benchmark runner.');
  assert.equal(parsed.messages[1].thinking, 'Draft architecture.');
});

test('parseGeminiJson and parseUploadedExport handle Gemini CLI, ChatGPT, Claude.ai, and Markdown', () => {
  const gem = parseGeminiJson(JSON.stringify({
    sessionId: 'gem-1',
    startTime: '2026-11-01T08:00:00Z',
    lastUpdated: '2026-11-01T08:05:00Z',
    messages: [
      { type: 'user', content: 'Explain Seatbelt profiles', timestamp: '2026-11-01T08:00:00Z' },
      { type: 'gemini', content: 'macOS sandbox-exec enforces path-level rules.', timestamp: '2026-11-01T08:02:00Z' },
    ],
  }));
  assert.equal(gem.harness, 'gemini');
  assert.equal(gem.messages.length, 2);

  // ChatGPT conversations.json tree
  const chatgpt = parseUploadedExport(JSON.stringify([{
    id: 'cgpt-42',
    title: 'Rust async traits',
    create_time: 1760000000,
    update_time: 1760000120,
    current_node: 'n3',
    mapping: {
      n1: { id: 'n1', parent: null, message: { author: { role: 'system' }, content: { parts: ['sys'] } } },
      n2: { id: 'n2', parent: 'n1', message: { author: { role: 'user' }, create_time: 1760000010, content: { parts: ['How do RPITIT traits work?'] } } },
      n3: { id: 'n3', parent: 'n2', message: { author: { role: 'assistant' }, create_time: 1760000020, metadata: { model_slug: 'gpt-5' }, content: { parts: ['Rust 1.75 stabilized return-position impl Trait in traits.'] } } },
    },
  }]), 'conversations.json');
  assert.equal(chatgpt.length, 1);
  assert.equal(chatgpt[0].harness, 'chatgpt');
  assert.equal(chatgpt[0].title, 'Rust async traits');
  assert.equal(chatgpt[0].messages.length, 2);

  // Claude.ai conversations.json
  const claudeWeb = parseUploadedExport(JSON.stringify([{
    uuid: 'cw-99',
    name: 'CSP Hardening',
    created_at: '2026-11-10T10:00:00Z',
    chat_messages: [
      { sender: 'human', text: 'Check my CSP header', created_at: '2026-11-10T10:00:00Z' },
      { sender: 'assistant', text: 'Remove unsafe-inline from style-src.', created_at: '2026-11-10T10:00:30Z' },
    ],
  }]), 'claude-export.json');
  assert.equal(claudeWeb.length, 1);
  assert.equal(claudeWeb[0].harness, 'claude_web');
  assert.equal(claudeWeb[0].messages.length, 2);

  // Markdown transcript
  const md = parseUploadedExport('# Kernel Notes\n\n## User\nWhat is epoll?\n\n## Assistant\nLinux I/O event notification facility.\n', 'notes.md');
  assert.equal(md.length, 1);
  assert.equal(md[0].harness, 'markdown');
  assert.equal(md[0].title, 'Kernel Notes');
  assert.equal(md[0].messages.length, 2);
});

test('HTTP /api/import discover, commit, deduplicate, upload, and ephemeral gate work end-to-end', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-import-test-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const dataDir = path.join(tmpRoot, 'data');

  // Seed fake Claude Code, Codex, and Antigravity sessions
  const claudeFile = path.join(fakeHome, '.claude', 'projects', '-tmp-demo-app', 'cl-101.jsonl');
  await fs.mkdir(path.dirname(claudeFile), { recursive: true });
  await fs.writeFile(claudeFile, jsonl(
    { type: 'user', sessionId: 'cl-101', cwd: '/tmp/demo-app', timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'Audit our auth cookie flags.' } },
    { type: 'assistant', sessionId: 'cl-101', timestamp: '2026-11-26T10:01:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Set HttpOnly, SameSite=Strict, and Path=/.' }] } },
    { type: 'user', sessionId: 'cl-101', timestamp: '2026-11-26T10:02:00Z', message: { role: 'user', content: 'Done — anything else?' } },
    { type: 'assistant', sessionId: 'cl-101', timestamp: '2026-11-26T10:03:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Also verify Host header on loopback.' }] } },
  ));

  const codexFile = path.join(fakeHome, '.codex', 'sessions', '2026', '11', '27', 'rollout-cx-202.jsonl');
  await fs.mkdir(path.dirname(codexFile), { recursive: true });
  await fs.writeFile(codexFile, jsonl(
    { timestamp: '2026-11-27T11:00:00Z', type: 'session_meta', payload: { id: 'cx-202', cwd: '/tmp/codex-lab' } },
    { timestamp: '2026-11-27T11:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4' } },
    { timestamp: '2026-11-27T11:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Benchmark SQLite WAL throughput.' }] } },
    { timestamp: '2026-11-27T11:00:15Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Batching writes inside BEGIN IMMEDIATE hits 45k rows/sec.' }] } },
  ));

  const agyFile = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'agy-303', '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(agyFile), { recursive: true });
  await fs.writeFile(agyFile, jsonl(
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-28T08:00:00Z', content: '<USER_REQUEST>Polish the macOS icon squircle.</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-28T08:01:00Z', model: 'gemini-3-pro', content: 'Scaled the inner mark 15% smaller inside the standard 824px squircle.' },
  ));

  const app = await createApp({ dataDir, auth: false, startScheduler: false, importHomeDir: fakeHome });
  const base = await app.listen(0);
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };

  try {
    // 1. Discover across all harnesses
    const discRes = await fetch(`${base}/api/import/discover`);
    assert.equal(discRes.status, 200);
    const disc = await discRes.json();
    assert.equal(disc.totalDiscovered, 3);
    assert.equal(disc.sessions.length, 3);
    const byHarness = Object.fromEntries(disc.harnesses.map(h => [h.id, h.count]));
    assert.equal(byHarness.claude, 1);
    assert.equal(byHarness.codex, 1);
    assert.equal(byHarness.antigravity, 1);

    // Filter by harness
    const agyOnly = await (await fetch(`${base}/api/import/discover?harness=antigravity`)).json();
    assert.equal(agyOnly.sessions.length, 1);
    assert.equal(agyOnly.sessions[0].harness, 'antigravity');

    // 2. Import Claude + Antigravity sessions
    const claudeToken = disc.sessions.find(s => s.harness === 'claude').id;
    const agyToken = disc.sessions.find(s => s.harness === 'antigravity').id;
    const impRes = await fetch(`${base}/api/import/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionIds: [claudeToken, agyToken] }),
    });
    assert.equal(impRes.status, 200);
    const imp = await impRes.json();
    assert.equal(imp.importedCount, 2);
    assert.equal(imp.skippedCount, 0);

    // Verify task + timeline events in G0DM0D3
    const claudeTaskId = imp.results.find(r => r.harness === 'claude').taskId;
    const taskRes = await (await fetch(`${base}/api/tasks/${encodeURIComponent(claudeTaskId)}`)).json();
    assert.equal(taskRes.task.workspaceKind, 'conversation');
    assert.equal(taskRes.task.status, 'completed');
    assert.equal(taskRes.task.objective, 'Audit our auth cookie flags.');
    assert.equal(taskRes.task.followups.length, 1);
    assert.equal(taskRes.task.followups[0].message, 'Done — anything else?');
    assert.equal(taskRes.task.importedFrom.harness, 'claude');
    assert.equal(taskRes.task.importedFrom.shortLabel, 'Claude');
    const modelEvs = taskRes.events.filter(e => e.type === 'model.response');
    assert.equal(modelEvs.length, 2);
    assert.match(modelEvs[0].data.providerId, /Claude Code · claude-sonnet-4-6/);
    assert.match(modelEvs[1].data.response.text, /Host header/);

    // 3. Re-discover shows alreadyImported=true and re-importing skips cleanly
    const discAfter = await (await fetch(`${base}/api/import/discover`)).json();
    assert.equal(discAfter.sessions.find(s => s.harness === 'claude').alreadyImported, true);
    assert.equal(discAfter.sessions.find(s => s.harness === 'claude').existingTaskId, claudeTaskId);
    const dupRes = await (await fetch(`${base}/api/import/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionIds: [claudeToken] }),
    })).json();
    assert.equal(dupRes.importedCount, 0);
    assert.equal(dupRes.skippedCount, 1);

    // 4. Upload preview & commit for ChatGPT export
    const uploadPayload = JSON.stringify([{
      id: 'cgpt-upload-1',
      title: 'WebGPU shaders',
      create_time: 1760500000,
      current_node: 'm2',
      mapping: {
        m1: { id: 'm1', parent: null, message: { author: { role: 'user' }, content: { parts: ['Explain WGSL workgroups.'] } } },
        m2: { id: 'm2', parent: 'm1', message: { author: { role: 'assistant' }, content: { parts: ['Workgroups execute threads in shared memory tiles.'] } } },
      },
    }]);
    const prev = await (await fetch(`${base}/api/import/upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'conversations.json', content: uploadPayload, previewOnly: true }),
    })).json();
    assert.equal(prev.totalFound, 1);
    assert.equal(prev.sessions[0].title, 'WebGPU shaders');

    const committed = await (await fetch(`${base}/api/import/upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'conversations.json', content: uploadPayload }),
    })).json();
    assert.equal(committed.importedCount, 1);

    // 5. Ephemeral / Burn Bag mode blocks persistent imports
    await fetch(`${base}/api/privacy`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ ephemeralSession: true }),
    });
    const blockedRes = await fetch(`${base}/api/import/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionIds: [disc.sessions.find(s => s.harness === 'codex').id] }),
    });
    assert.equal(blockedRes.status, 403);
  } finally {
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('discoverHarnessChats safely handles missing home directories without throwing', async () => {
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-import-empty-'));
  try {
    const res = await discoverHarnessChats({ homeDir: emptyDir });
    assert.equal(res.ok, true);
    assert.equal(res.totalDiscovered, 0);
    assert.deepEqual(res.sessions, []);
  } finally {
    await fs.rm(emptyDir, { recursive: true, force: true });
  }
});

test('imported multi-turn chat filters 0-user AGY subagents, allows setProviders + follow-ups past 20 turns, and builds structured workingSummary', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-import-cont-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const dataDir = path.join(tmpRoot, 'data');

  // Plant a 0-user background subagent dir AND a real 25-turn interactive Antigravity dir
  const subLogs = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'subagent-only-001', '.system_generated', 'logs');
  await fs.mkdir(subLogs, { recursive: true });
  await fs.writeFile(path.join(subLogs, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: { text: 'Internal subagent output only.' } }),
  ].join('\n'));

  const realLogs = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'real-convo-002', '.system_generated', 'logs');
  await fs.mkdir(realLogs, { recursive: true });
  const longLines = [];
  for (let i = 0; i < 85; i++) {
    longLines.push(JSON.stringify({ step_index: i * 2, type: 'USER_INPUT', timestamp: `2026-11-28T10:${String(Math.floor(i / 2)).padStart(2, '0')}:00Z`, content: { text: `User turn number ${i + 1} discussing module ${i}.` } }));
    longLines.push(JSON.stringify({ step_index: i * 2 + 1, type: 'PLANNER_RESPONSE', timestamp: `2026-11-28T10:${String(Math.floor(i / 2)).padStart(2, '0')}:30Z`, content: { text: `Assistant response ${i + 1}.` } }));
  }
  await fs.writeFile(path.join(realLogs, 'transcript.jsonl'), longLines.join('\n'));

  const liveProvider = {
    id: 'mock-live-model',
    label: 'Mock Live',
    kind: 'openai-compatible',
    model: 'mock-live',
    available: true,
    capabilities: { tools: true, portableContext: true, contextWindow: 128000, outputTokens: { initial: 4096, max: 16384 } },
    async turn() { return { type: 'message', text: 'Continuing imported conversation!', finish: 'done' }; },
  };
  const app = await createApp({ dataDir, auth: false, startScheduler: false, importHomeDir: fakeHome, providers: new Map([[liveProvider.id, liveProvider]]) });
  const base = await app.listen(0);
  const headers = { 'content-type': 'application/json', 'x-g0d-request': '1' };

  try {
    const disc = await (await fetch(`${base}/api/import/discover?harness=antigravity`)).json();
    assert.equal(disc.sessions.length, 1, '0-user Antigravity subagent directory must be filtered out');
    assert.equal(disc.sessions[0].importKey, 'antigravity:real-convo-002');

    const imp = await (await fetch(`${base}/api/import/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionIds: [disc.sessions[0].id] }),
    })).json();
    assert.equal(imp.importedCount, 1);
    const taskId = imp.results[0].taskId;
    const task = app.runtime.getTask(taskId);
    assert.equal(task.completionKind, 'imported');
    assert.ok(Array.isArray(task.policy.strategies) && task.policy.strategies.length >= 2);
    assert.ok(task.initialSnapshot?.snapshotHash);
    assert.equal(typeof task.workingSummary, 'object', 'Overflow workingSummary must be a structured object');
    assert.ok(task.workingSummary.note.includes('170 total turns'));

    // setProviders must succeed on imported conversations
    const provRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/providers`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ providerIds: [liveProvider.id] }),
    });
    assert.equal(provRes.status, 200, 'setProviders must succeed on imported conversation');

    // Sending a new follow-up must NOT hit MESSAGE_LIMIT despite >20 imported followups
    const msgRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Continue from where we left off.' }),
    });
    assert.equal(msgRes.status, 200, 'Follow-up on multi-turn imported chat must succeed');
  } finally {
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
