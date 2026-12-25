import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpProvider } from '../src/providers.mjs';
import { TOOLS } from '../src/broker.mjs';
import { buildContext } from '../src/context-builder.mjs';

function startCaptureServer(responder) {
  return new Promise(resolve => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        requests.push({ url: req.url, headers: req.headers, body: parsed });
        const reply = responder(parsed, requests.length);
        res.writeHead(reply.status || 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise(done => server.close(done))
      });
    });
  });
}

function countCacheBreakpoints(body) {
  let count = 0;
  for (const t of body.tools || []) if (t?.cache_control) count++;
  for (const s of Array.isArray(body.system) ? body.system : []) if (s?.cache_control) count++;
  for (const m of body.messages || []) {
    if (Array.isArray(m.content)) {
      for (const b of m.content) if (b?.cache_control) count++;
    }
  }
  return count;
}

function makeBaseContext(overrides = {}) {
  return {
    task: {
      id: 'task-native-1',
      objective: 'Audit src/app.mjs and fix the auth bug.',
      constraints: ['Keep zero runtime dependencies.'],
      calls: 1,
      recoveries: 0,
      contractVersion: 1,
      workspaceKind: 'project',
      planMode: false,
      execution: { enabled: true, network: false, timeoutMs: 30000 },
      initialSnapshotHash: 'snap-init-0',
      ...(overrides.task || {})
    },
    tools: TOOLS.filter(t => ['repo.read', 'repo.patch'].includes(t.name)),
    files: [{ path: 'src/app.mjs', content: 'export const ok = true;\n', sha256: 'h1', bytes: 24, omitted: false }],
    history: overrides.history || [],
    strategy: 'continue',
    remainingCalls: 249,
    snapshotHash: overrides.snapshotHash || 'snap-turn-2',
    manifest: { byteLimit: 131072, bytes: 1200, utilizationPct: 1 }
  };
}

test('Anthropic native multi-turn tool replay preserves byte-identical prefix across turns and stays <= 3 cache breakpoints', async () => {
  const server = await startCaptureServer(() => ({
    body: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Done.' }],
      usage: { input_tokens: 100, output_tokens: 10 }
    }
  }));
  try {
    const provider = new HttpProvider({
      id: 'anthropic:claude-sonnet-4-6',
      protocol: 'anthropic',
      baseUrl: server.baseUrl,
      model: 'claude-sonnet-4-6',
      credential: 'test-ant-key'
    });

    const turn1Events = [
      {
        id: 'e1', seq: 1, type: 'model.response',
        data: {
          providerId: provider.id,
          response: {
            type: 'tool',
            text: 'Let me inspect src/app.mjs first.',
            calls: [{ id: 'toolu_read_1', name: 'repo.read', args: { path: 'src/app.mjs' } }]
          }
        }
      },
      {
        id: 'e2', seq: 2, type: 'tool.completed',
        data: {
          operationId: 'task-native-1:toolu_read_1',
          name: 'repo.read',
          result: { ok: true, path: 'src/app.mjs', content: 'export const ok = false;\n', sha256: 'h1' }
        }
      }
    ];

    const turn2Events = [
      ...turn1Events,
      {
        id: 'e3', seq: 3, type: 'model.response',
        data: {
          providerId: provider.id,
          response: {
            type: 'tool',
            calls: [{ id: 'toolu_patch_2', name: 'repo.patch', args: { path: 'src/app.mjs', find: 'false', replace: 'true', expectedHash: 'h1' } }]
          }
        }
      },
      {
        id: 'e4', seq: 4, type: 'tool.completed',
        data: {
          operationId: 'task-native-1:toolu_patch_2',
          name: 'repo.patch',
          result: { ok: true, path: 'src/app.mjs', sha256: 'h2' }
        }
      }
    ];

    await provider.turn(makeBaseContext({ task: { calls: 1 }, history: turn1Events, snapshotHash: 'snap-2' }));
    await provider.turn(makeBaseContext({ task: { calls: 2 }, history: turn2Events, snapshotHash: 'snap-3' }));

    assert.equal(provider.capabilities.nativeToolReplay, true);
    assert.equal(server.requests.length, 2);

    const req2 = server.requests[0].body;
    const req3 = server.requests[1].body;

    // Strict Anthropic breakpoint ceiling (tools=1 + system=1 + last tool_result=1 = 3 <= 4)
    assert.equal(countCacheBreakpoints(req2), 3);
    assert.equal(countCacheBreakpoints(req3), 3);

    // Strict role alternation (user, assistant, user, ...)
    for (const req of [req2, req3]) {
      assert.equal(req.messages[0].role, 'user');
      for (let i = 1; i < req.messages.length; i++) {
        assert.notEqual(req.messages[i].role, req.messages[i - 1].role, 'Anthropic roles must strictly alternate');
      }
    }

    // Native tool_use and tool_result blocks present
    assert.equal(req2.messages[1].role, 'assistant');
    assert.ok(req2.messages[1].content.some(b => b.type === 'tool_use' && b.id === 'toolu_read_1' && b.name === 'repo__read'));
    assert.equal(req2.messages[2].role, 'user');
    assert.equal(req2.messages[2].content[0].type, 'tool_result');
    assert.equal(req2.messages[2].content[0].tool_use_id, 'toolu_read_1');
    assert.deepEqual(req2.messages[2].content[0].cache_control, { type: 'ephemeral' });
    // Volatile tail comes AFTER the cached tool_result block and has NO cache_control
    assert.equal(req2.messages[2].content[1].type, 'text');
    assert.equal(req2.messages[2].content[1].cache_control, undefined);

    // Byte-for-byte prefix stability between Turn 2's cached prefix and Turn 3's historical prefix!
    assert.equal(JSON.stringify(req2.tools), JSON.stringify(req3.tools));
    assert.equal(JSON.stringify(req2.system[0]), JSON.stringify(req3.system[0]));
    assert.equal(JSON.stringify(req2.messages[0]), JSON.stringify(req3.messages[0]));
    assert.equal(JSON.stringify(req2.messages[1]), JSON.stringify(req3.messages[1]));
    const { cache_control: _cc, ...turn2CachedResult } = req2.messages[2].content[0];
    assert.equal(JSON.stringify(turn2CachedResult), JSON.stringify(req3.messages[2].content[0]));

    // Turn 3 places breakpoint #3 on toolu_patch_2's tool_result
    assert.equal(req3.messages[4].content[0].tool_use_id, 'toolu_patch_2');
    assert.deepEqual(req3.messages[4].content[0].cache_control, { type: 'ephemeral' });
  } finally {
    await server.close();
  }
});

test('OpenAI Responses and OpenAI Chat native multi-turn replay emit protocol-native tool pairs with byte-identical prefixes and HTTP 400 fallback', async () => {
  let chatAttempt = 0;
  const server = await startCaptureServer((body) => {
    if (body.input) {
      return {
        body: {
          id: 'resp_1',
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Responses OK.' }] }]
        }
      };
    }
    chatAttempt++;
    // Simulate a quirky proxy rejecting native replay on the 3rd chat request to prove Stage-2 fallback!
    if (chatAttempt === 3) {
      return { status: 400, body: { error: { message: 'unsupported tool role' } } };
    }
    return {
      body: {
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Chat OK.' } }]
      }
    };
  });
  try {
    const oaiResp = new HttpProvider({
      id: 'openai:gpt-5.4',
      protocol: 'openai-responses',
      baseUrl: server.baseUrl,
      model: 'gpt-5.4',
      credential: 'test-oai-key'
    });
    const oaiChat = new HttpProvider({
      id: 'gemini:gemini-3-pro',
      protocol: 'openai-chat',
      baseUrl: server.baseUrl,
      model: 'gemini-3-pro',
      credential: 'test-gem-key'
    });

    const mkHistory = (pid, withSecond = false) => [
      {
        id: 'e1', seq: 1, type: 'model.response',
        data: {
          providerId: pid,
          response: {
            type: 'tool',
            calls: [{
              id: 'call_r1',
              name: 'repo.read',
              args: { path: 'src/app.mjs' },
              thought_signature: 'sig-gemini-abc'
            }]
          }
        }
      },
      {
        id: 'e2', seq: 2, type: 'tool.completed',
        data: { operationId: 'task-native-1:call_r1', name: 'repo.read', result: { ok: true, content: 'hi' } }
      },
      ...(withSecond ? [
        {
          id: 'e3', seq: 3, type: 'model.response',
          data: {
            providerId: pid,
            response: {
              type: 'tool',
              calls: [{ id: 'call_r2', name: 'repo.read', args: { path: 'src/app.mjs', offset: 10 } }]
            }
          }
        },
        {
          id: 'e4', seq: 4, type: 'tool.completed',
          data: { operationId: 'task-native-1:call_r2', name: 'repo.read', result: { ok: true, content: 'there' } }
        }
      ] : [])
    ];

    // OpenAI Responses turns 2 & 3
    await oaiResp.turn(makeBaseContext({ task: { calls: 1 }, history: mkHistory(oaiResp.id, false), snapshotHash: 's2' }));
    await oaiResp.turn(makeBaseContext({ task: { calls: 2 }, history: mkHistory(oaiResp.id, true), snapshotHash: 's3' }));
    const r2 = server.requests[0].body;
    const r3 = server.requests[1].body;
    assert.equal(r2.prompt_cache_key, 'g0d:task-native-1');
    assert.equal(r2.input[1].type, 'function_call');
    assert.equal(r2.input[1].call_id, 'call_r1');
    assert.equal(r2.input[2].type, 'function_call_output');
    assert.equal(r2.input[2].call_id, 'call_r1');
    // Prefix items 0..2 byte-for-byte identical between turns 2 & 3!
    assert.equal(JSON.stringify(r2.input.slice(0, 3)), JSON.stringify(r3.input.slice(0, 3)));

    // OpenAI Chat turns 2 & 3 (preserving Gemini thought_signature)
    await oaiChat.turn(makeBaseContext({ task: { calls: 1 }, history: mkHistory(oaiChat.id, false), snapshotHash: 's2' }));
    await oaiChat.turn(makeBaseContext({ task: { calls: 2 }, history: mkHistory(oaiChat.id, true), snapshotHash: 's3' }));
    const c2 = server.requests[2].body;
    const c3 = server.requests[3].body;
    assert.equal(c2.messages[2].role, 'assistant');
    assert.equal(c2.messages[2].tool_calls[0].thought_signature, 'sig-gemini-abc');
    assert.equal(c2.messages[3].role, 'tool');
    assert.equal(c2.messages[3].tool_call_id, 'call_r1');
    // Prefix messages 0..3 byte-for-byte identical between turns 2 & 3!
    assert.equal(JSON.stringify(c2.messages.slice(0, 4)), JSON.stringify(c3.messages.slice(0, 4)));

    // Quirky proxy HTTP 400 fallback automatically retries with portable single-user JSON
    const fallbackOut = await oaiChat.turn(makeBaseContext({ task: { calls: 3 }, history: mkHistory(oaiChat.id, false), snapshotHash: 's4' }));
    assert.equal(fallbackOut.type, 'message');
    assert.equal(fallbackOut.text, 'Chat OK.');
    const retryReq = server.requests.at(-1).body;
    assert.equal(retryReq.messages.length, 2, 'Stage-2 HTTP 400 retry falls back to [system, single portable user]');
    assert.equal(retryReq.messages[1].role, 'user');
    assert.ok(retryReq.messages[1].content.includes('"recentEvents"'));
  } finally {
    await server.close();
  }
});

test('Native replay fails closed to portable JSON handoff on cross-provider failover, fixture tasks, or incomplete tool history', async () => {
  const server = await startCaptureServer(() => ({
    body: {
      id: 'msg_fb',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Fallback OK.' }]
    }
  }));
  try {
    const anthropic = new HttpProvider({
      id: 'anthropic:claude-sonnet-4-6',
      protocol: 'anthropic',
      baseUrl: server.baseUrl,
      model: 'claude-sonnet-4-6',
      credential: 'test-ant-key'
    });

    // Case 1: Cross-provider failover (different providerId in history)
    await anthropic.turn(makeBaseContext({
      history: [
        {
          id: 'e1', seq: 1, type: 'model.response',
          data: {
            providerId: 'openai:gpt-5.4',
            response: { type: 'tool', calls: [{ id: 'c1', name: 'repo.read', args: { path: 'src/app.mjs' } }] }
          }
        },
        { id: 'e2', seq: 2, type: 'tool.completed', data: { operationId: 'task-native-1:c1', name: 'repo.read', result: { ok: true } } }
      ]
    }));

    // Case 2: Missing paired tool.completed result
    await anthropic.turn(makeBaseContext({
      history: [
        {
          id: 'e1', seq: 1, type: 'model.response',
          data: {
            providerId: anthropic.id,
            response: { type: 'tool', calls: [{ id: 'c_orphan', name: 'repo.read', args: { path: 'src/app.mjs' } }] }
          }
        }
      ]
    }));

    // Case 3: Fixture task stays on portable JSON handoff
    await anthropic.turn(makeBaseContext({
      task: { fixtureId: 'task-board' },
      history: [
        {
          id: 'e1', seq: 1, type: 'model.response',
          data: {
            providerId: anthropic.id,
            response: { type: 'tool', calls: [{ id: 'c_fix', name: 'repo.read', args: { path: 'src/app.mjs' } }] }
          }
        },
        { id: 'e2', seq: 2, type: 'tool.completed', data: { operationId: 'task-native-1:c_fix', name: 'repo.read', result: { ok: true } } }
      ]
    }));

    assert.equal(server.requests.length, 3);
    for (let i = 0; i < 3; i++) {
      const req = server.requests[i].body;
      const hasNativeToolUse = req.messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use'));
      assert.equal(hasNativeToolUse, false, `Case ${i + 1} must fall back to portable JSON handoff`);
      const lastMsg = req.messages.at(-1);
      const rawText = typeof lastMsg.content === 'string' ? lastMsg.content : lastMsg.content.map(b => b.text || '').join('');
      assert.ok(rawText.includes('"recentEvents"'), `Case ${i + 1} must carry portable recentEvents JSON`);
    }
  } finally {
    await server.close();
  }
});

test('15-turn buildContext() -> HttpProvider.turn() integration preserves native replay, byte-identical cache prefix, and Anthropic few-shot adjacency', async () => {
  const server = await startCaptureServer(() => ({
    body: {
      id: 'msg_15',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'OK.' }]
    }
  }));
  try {
    const provider = new HttpProvider({
      id: 'anthropic:claude-sonnet-4-6',
      protocol: 'anthropic',
      baseUrl: server.baseUrl,
      model: 'claude-sonnet-4-6',
      credential: 'test-ant-key'
    });
    const baseTask = {
      id: 'task-15-turns',
      objective: 'Audit all 15 modules sequentially.',
      constraints: ['Keep zero deps.'],
      calls: 15,
      recoveries: 0,
      contractVersion: 1,
      workspaceKind: 'project',
      planMode: false,
      strategy: 'continue',
      policy: { maxCalls: 250, maxAttempts: 15, learning: false },
      execution: { enabled: true, network: false, timeoutMs: 30000 },
      initialSnapshot: { snapshotHash: 'init-15' }
    };
    const files = Array.from({ length: 15 }, (_, i) => ({
      path: `src/m${i}.mjs`,
      sha256: `sha_${i}`,
      bytes: 40,
      content: `export const m${i} = ${i};\n`
    }));

    const buildHistoryUpTo = (turns) => {
      const evs = [];
      let seq = 1;
      for (let t = 0; t < turns; t++) {
        const callId = `toolu_turn_${t}`;
        evs.push({ id: `req_${t}`, seq: seq++, type: 'model.request', data: { providerId: provider.id, call: t + 1, strategy: 'continue' } });
        evs.push({
          id: `resp_${t}`, seq: seq++, type: 'model.response',
          data: {
            providerId: provider.id,
            response: { type: 'tool', calls: [{ id: callId, name: 'repo.read', args: { path: `src/m${t}.mjs` } }] }
          }
        });
        evs.push({
          id: `tool_${t}`, seq: seq++, type: 'tool.completed',
          data: {
            operationId: `task-15-turns:${callId}`,
            name: 'repo.read',
            args: { path: `src/m${t}.mjs` },
            result: { ok: true, path: `src/m${t}.mjs`, content: `export const m${t} = ${t};\n`, sha256: `sha_${t}` }
          }
        });
      }
      return evs;
    };

    const ctx3 = buildContext({ task: { ...baseTask, calls: 3 }, provider, history: buildHistoryUpTo(3), files, snapshotHash: 'snap-3', learning: null });
    const ctx15 = buildContext({
      task: { ...baseTask, calls: 15 },
      provider,
      history: buildHistoryUpTo(15), // 45 events > 30-event cutoff & 15 reads > 6-read masking window
      files,
      snapshotHash: 'snap-15',
      learning: null,
      transparency: { injections: { enabled: true, fewShotUser: 'Be precise.', fewShotAssistant: 'Understood.' } }
    });

    await provider.turn(ctx3);
    await provider.turn(ctx15);

    const req3 = server.requests[0].body;
    const req15 = server.requests[1].body;

    // Turn 15 MUST still be in native multi-turn mode with all 15 tool_use turns intact!
    const toolUseIds = req15.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'tool_use').map(b => b.id) : []);
    assert.equal(toolUseIds.length, 15, `Expected all 15 native tool_use turns on Turn 15, got ${toolUseIds.length}`);
    assert.equal(countCacheBreakpoints(req15), 3);

    // Every assistant(tool_use) MUST be immediately followed by user(tool_result) (few-shot must NOT split them!)
    for (let i = 0; i < req15.messages.length; i++) {
      const m = req15.messages[i];
      if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use')) {
        const next = req15.messages[i + 1];
        assert.equal(next?.role, 'user');
        assert.ok(Array.isArray(next.content) && next.content[0]?.type === 'tool_result', `Broken tool_use->tool_result adjacency at index ${i}`);
      }
    }

    // Turn 3's cached historical tool_use/tool_result prefix (messages 1..2) MUST stay byte-identical on Turn 15 (shifted +2 by few-shot at front)
    assert.equal(JSON.stringify(req3.messages[1]), JSON.stringify(req15.messages[3]));
    const { cache_control: _cc, ...turn3FirstResult } = req3.messages[2].content[0];
    assert.equal(JSON.stringify(turn3FirstResult), JSON.stringify(req15.messages[4].content[0]));
  } finally {
    await server.close();
  }
});
