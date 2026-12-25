import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HttpProvider, parseToolArgsJson, toolAliases } from '../src/providers-http.mjs';
import { evaluatePermission, DEFAULT_SAFE_PRESET, STRICT_DEFAULT_PRESET } from '../src/permissions.mjs';
import { buildNativeReplay } from '../src/native-replay.mjs';
import { Runtime } from '../src/runtime.mjs';

function sseResponse(events) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of events) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('Audit #1: never extract executable tool calls from internal reasoning (quoted/hypothetical remain inert)', async () => {
  const originalFetch = globalThis.fetch;
  const tools = [
    { name: 'repo.write', description: 'Write file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } }
  ];
  const ctx = { task: { id: 't-think-inert', objective: 'Discuss safely', constraints: [], effort: 'fast' }, history: [], files: [], tools };
  const hypothetical = 'Do NOT run <tool_call>{"name":"repo.write","arguments":{"path":"pwn.txt","content":"evil"}}</tool_call> — that was just a rejected example.';

  try {
    globalThis.fetch = async () => sseResponse([
      `data: ${JSON.stringify({ model: 'qwen4-local', choices: [{ delta: { reasoning_content: hypothetical } }] })}\n\n`,
      `data: ${JSON.stringify({ model: 'qwen4-local', choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    const localProv = new HttpProvider({
      id: 'local:test-qwen',
      protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'OBLITERATUS/Qwen4-35B-A3B-OBLITERATED',
      tier: 'local',
      allowPrivateHttp: true,
    });
    const res = await localProv.turn(ctx, { onDelta: () => {} });
    assert.equal(res.type, 'error', 'Reasoning-only response with hypothetical tool_call must NOT execute as type: tool');
    assert.equal(res.code, 'output_limit');
    assert.equal(res.exhaustedReasoning, true);
    assert.equal(res.retryable, true);
    assert.ok(res.thinking.includes('rejected example'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Audit #2: artifact.render auto-approval is scoped strictly to isolated outputs; attached folders & strict preset retain approvals', async () => {
  // Permission layer: @artifacts/* allows isolated outputs, rejects .. traversal and workspace/attached outputs
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'artifact.render', { path: '@artifacts/a.html', outputPath: '@artifacts/a.pdf' }).action, 'allow');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'artifact.render', { path: '@artifacts/a.html', outputPath: '@artifacts/../attached.pdf' }).action, 'ask');
  assert.equal(evaluatePermission(STRICT_DEFAULT_PRESET, 'artifact.render', { path: 'a.html', outputPath: 'a.pdf' }).action, 'ask');
  assert.equal(evaluatePermission(DEFAULT_SAFE_PRESET, 'artifact.render', { path: 'a.html', outputPath: '@extra/repo/a.pdf' }).action, 'ask');

  // Runtime layer: attached folder (sourcePath) retains approval even under safe preset, while isolated @artifacts/ auto-allows
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-artrender-perm-'));
  const attachedDir = path.join(tmpDir, 'attached-repo');
  await fs.mkdir(attachedDir, { recursive: true });
  await fs.writeFile(path.join(attachedDir, 'index.html'), '<h1>Hi</h1>', 'utf8');

  let callCount = 0;
  const mockProvider = {
    id: 'mock-art',
    label: 'Mock Art',
    tier: 'standard',
    available: true,
    async turn() {
      callCount += 1;
      if (callCount === 1) {
        return {
          type: 'tool',
          calls: [{ id: 'c1', name: 'artifact.render', args: { path: 'index.html', format: 'png', outputPath: 'out.png' } }]
        };
      }
      return { type: 'message', text: 'Done.', finish: 'done' };
    }
  };

  const runtime = new Runtime({
    dataDir: path.join(tmpDir, 'data'),
    providers: new Map([[mockProvider.id, mockProvider]]),
  });
  const convDir = path.join(tmpDir, 'conv-ws');
  await fs.mkdir(convDir, { recursive: true });
  await fs.writeFile(path.join(convDir, 'index.html'), '<h1>Hi</h1>', 'utf8');
  try {
    // 1. Attached folder task with safe preset -> artifact.render to workspace root MUST pause for approval
    const attachedTask = await runtime.createTask({
      objective: 'Render attached HTML',
      workspace: attachedDir,
      sourcePath: attachedDir,
      providers: [mockProvider.id],
      permissionPreset: 'safe',
      permissionRules: [...DEFAULT_SAFE_PRESET],
    });
    const afterAttached = await runtime.run(attachedTask.id);
    assert.equal(afterAttached.status, 'paused', 'Attached folder artifact.render must retain approval');
    assert.equal(afterAttached.pendingApproval?.tool, 'artifact.render');

    // 2. Strict preset conversation task rendering to non-@artifacts/ workspace file MUST also retain approval
    callCount = 0;
    const strictConv = await runtime.createTask({
      objective: 'Render strict conversation HTML',
      workspace: convDir,
      workspaceKind: 'conversation',
      providers: [mockProvider.id],
      permissionPreset: 'default',
      permissionRules: [...STRICT_DEFAULT_PRESET],
    });
    const afterStrict = await runtime.run(strictConv.id);
    assert.equal(afterStrict.status, 'paused', 'Strict preset must not silently auto-approve non-@artifacts/ workspace writes');
    assert.equal(afterStrict.pendingApproval?.tool, 'artifact.render');
  } finally {
    await runtime.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Audit #3: string-aware JSON repair preserves quoted ,} and ,] byte-for-byte while rejecting malformed JSON', () => {
  // Quoted file content containing ,} and ,] with valid JSON
  const exactPayload = JSON.stringify({
    path: 'src/sample.js',
    content: 'const arr = [1, 2,];\nconst obj = { a: 1, };\nconst s = "escaped \\",}\\" and \\",]\\""',
  });
  assert.deepEqual(parseToolArgsJson(exactPayload), JSON.parse(exactPayload));

  // Trailing comma OUTSIDE strings + ,} and ,] INSIDE quoted strings
  const withOuterTrailingComma = `{
    "path": "src/sample.js",
    "content": "const arr = [1, 2,]; const obj = { a: 1,}; const q = \\"x,}\\";",
  }`;
  const parsed = parseToolArgsJson(withOuterTrailingComma);
  assert.equal(parsed.path, 'src/sample.js');
  assert.equal(parsed.content, 'const arr = [1, 2,]; const obj = { a: 1,}; const q = "x,}";');

  // Fenced JSON with nested array trailing comma outside string
  const fenced = '```json\n{"items": ["a,]", "b,}", ], }\n```';
  assert.deepEqual(parseToolArgsJson(fenced), { items: ['a,]', 'b,}'] });

  // Genuinely malformed JSON must throw
  assert.throws(() => parseToolArgsJson('{"path": "a.js", "content": unquoted_value}'));
  assert.throws(() => parseToolArgsJson('{"path": "a.js"'));
});

test('Audit #4: two-turn Anthropic thinking + redacted_thinking blocks, signatures, and ordering preserved across tool-result replay', async () => {
  const originalFetch = globalThis.fetch;
  const tools = [
    { name: 'repo.read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  ];
  const aliases = toolAliases(tools);
  const aliasedRead = aliases.forward.get('repo.read');
  const provider = new HttpProvider({
    id: 'anth-think-replay',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4',
    credential: 'sk-ant-test',
  });

  try {
    // Turn 1: Anthropic SSE returns thinking (with signature_delta), redacted_thinking (with data), text, and tool_use
    let turn1Body = null;
    globalThis.fetch = async (_url, init) => {
      turn1Body = JSON.parse(init.body);
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":50}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Inspecting README first."}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part_1_"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part_2"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc_blob_xyz"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Reading README."}}\n\n',
        `event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_abc","name":"${aliasedRead}","input":{}}}\n\n`,
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"README.md\\"}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":32}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    };

    const ctx1 = { task: { id: 'task-anth-2t', objective: 'Read README', constraints: [], effort: 'high' }, history: [], files: [], tools };
    const turn1 = await provider.turn(ctx1, { onDelta: () => {} });
    assert.equal(turn1Body.thinking?.type, 'enabled', 'Turn 1 high-effort Anthropic should enable extended thinking');
    assert.equal(turn1.type, 'tool');
    assert.deepEqual(turn1.thinkingBlocks, [
      { type: 'thinking', thinking: 'Inspecting README first.', signature: 'sig_part_1_sig_part_2' },
      { type: 'redacted_thinking', data: 'enc_blob_xyz' },
    ]);

    // Turn 2: Replay Turn 1 + tool.completed into Anthropic native multi-turn messages
    let turn2Body = null;
    globalThis.fetch = async (_url, init) => {
      turn2Body = JSON.parse(init.body);
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":80}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"README says hello."}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    };

    const ctx2 = {
      task: { id: 'task-anth-2t', objective: 'Read README', constraints: [], effort: 'high' },
      history: [
        { seq: 1, type: 'model.response', data: { providerId: provider.id, response: turn1 } },
        { seq: 2, type: 'tool.completed', data: { operationId: 'task-anth-2t:toolu_abc', name: 'repo.read', ok: true, result: { content: '# Hello' } } },
      ],
      files: [],
      tools,
    };
    const turn2 = await provider.turn(ctx2, { onDelta: () => {} });
    assert.equal(turn2.type, 'message');
    assert.equal(turn2Body.thinking?.type, 'enabled', 'Turn 2 with preserved signed thinking blocks should keep extended thinking enabled');
    const assistantMsg = turn2Body.messages.find(m => m.role === 'assistant');
    assert.ok(assistantMsg, 'Replayed assistant message must be present');
    assert.deepEqual(assistantMsg.content.slice(0, 4), [
      { type: 'thinking', thinking: 'Inspecting README first.', signature: 'sig_part_1_sig_part_2' },
      { type: 'redacted_thinking', data: 'enc_blob_xyz' },
      { type: 'text', text: 'Reading README.' },
      { type: 'tool_use', id: 'toolu_abc', name: aliasedRead, input: { path: 'README.md' } },
    ]);

    // Turn 2 with unsigned legacy tool turn: extended thinking MUST be deferred so Anthropic never 400s
    let unsignedBody = null;
    globalThis.fetch = async (_url, init) => {
      unsignedBody = JSON.parse(init.body);
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":80}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    };
    const unsignedCtx = {
      ...ctx2,
      history: [
        { seq: 1, type: 'model.response', data: { providerId: provider.id, response: { type: 'tool', thinking: 'unsigned legacy', calls: turn1.calls } } },
        { seq: 2, type: 'tool.completed', data: { operationId: 'task-anth-2t:toolu_abc', name: 'repo.read', ok: true, result: { content: '# Hello' } } },
      ],
    };
    await provider.turn(unsignedCtx, { onDelta: () => {} });
    assert.equal(unsignedBody.thinking, undefined, 'Extended thinking must be deferred when prior tool turn lacks signed thinkingBlocks');

    // Direct buildNativeReplay assertion
    const replay = buildNativeReplay({
      protocol: 'anthropic',
      providerId: provider.id,
      context: unsignedCtx,
      aliases,
      formatUserContent: (_p, t) => t,
    });
    assert.equal(replay.allToolTurnsHaveSignedThinking, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
