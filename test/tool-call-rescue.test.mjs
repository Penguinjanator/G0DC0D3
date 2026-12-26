import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpProvider, extractTextToolCalls, toolAliases } from '../src/providers-http.mjs';
import { createLocalProviderManager } from '../src/local-providers.mjs';
import { TOOLS } from '../src/tool-schema.mjs';

const readTool = TOOLS.find(t => t.name === 'repo.read');
const searchTool = TOOLS.find(t => t.name === 'repo.search');
const tools = [readTool, searchTool];
const aliases = toolAliases(tools);

test('extractTextToolCalls parses Qwen3-Coder, GLM, Mistral, DeepSeek, and Kimi formats while ignoring fenced examples', () => {
  // 1. Qwen3-Coder wrapped in <tool_call>
  const qwenWrapped = `<tool_call>
<function=repo_read>
<parameter=path>src/app.js</parameter>
<parameter=startLine>10</parameter>
<parameter=endLine>25</parameter>
</function>
</tool_call>`;
  const r1 = extractTextToolCalls(qwenWrapped, aliases, tools);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].name, 'repo.read');
  assert.deepEqual(r1[0].args, { path: 'src/app.js', startLine: 10, endLine: 25 });

  // 2. Bare Qwen3-Coder <function=...>
  const qwenBare = `Let me check that file:\n<function=repo_read><parameter=path>README.md</parameter></function>`;
  const r2 = extractTextToolCalls(qwenBare, aliases, tools);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].name, 'repo.read');
  assert.deepEqual(r2[0].args, { path: 'README.md' });

  // 3. GLM-4 / Zhipu <arg_key>/<arg_value>
  const glm = `<tool_call>repo_search\n<arg_key>query</arg_key><arg_value>VENICE_BASE_URL</arg_value>\n<arg_key>limit</arg_key><arg_value>15</arg_value></tool_call>`;
  const r3 = extractTextToolCalls(glm, aliases, tools);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].name, 'repo.search');
  assert.deepEqual(r3[0].args, { query: 'VENICE_BASE_URL', limit: 15 });

  // 4. Mistral [TOOL_CALLS] array & named forms
  const mistralArr = `[TOOL_CALLS] [{"name": "repo_read", "arguments": {"path": "index.html"}}]`;
  const r4 = extractTextToolCalls(mistralArr, aliases, tools);
  assert.equal(r4.length, 1);
  assert.equal(r4[0].name, 'repo.read');
  assert.deepEqual(r4[0].args, { path: 'index.html' });

  const mistralArgs = `[TOOL_CALLS]repo_search[ARGS]{"query":"hello"}`;
  const r4b = extractTextToolCalls(mistralArgs, aliases, tools);
  assert.equal(r4b.length, 1);
  assert.equal(r4b[0].name, 'repo.search');
  assert.deepEqual(r4b[0].args, { query: 'hello' });

  // 5. DeepSeek native delimiters + DSML
  const deepseek = '<｜tool▁call▁begin｜>function<｜tool▁sep｜>repo_read\n```json\n{"path": "server.py"}\n```<｜tool▁call▁end｜>';
  const r5 = extractTextToolCalls(deepseek, aliases, tools);
  assert.equal(r5.length, 1);
  assert.equal(r5[0].name, 'repo.read');
  assert.deepEqual(r5[0].args, { path: 'server.py' });

  const dsml = '<｜DSML｜invoke name="repo_search"><｜DSML｜parameter name="query" string="true">mycelium</｜DSML｜parameter></｜DSML｜invoke>';
  const r5b = extractTextToolCalls(dsml, aliases, tools);
  assert.equal(r5b.length, 1);
  assert.equal(r5b[0].name, 'repo.search');
  assert.deepEqual(r5b[0].args, { query: 'mycelium' });

  // 6. Kimi <|tool_call_begin|>functions.name:0<|tool_call_argument_begin|>{...}<|tool_call_end|>
  const kimi = '<|tool_call_begin|>functions.repo_read:0<|tool_call_argument_begin|>{"path":"attacker.py"}<|tool_call_end|>';
  const r6 = extractTextToolCalls(kimi, aliases, tools);
  assert.equal(r6.length, 1);
  assert.equal(r6[0].name, 'repo.read');
  assert.deepEqual(r6[0].args, { path: 'attacker.py' });

  // 7. Markdown fenced code blocks outside tool tags are ignored
  const fencedExample = 'Example:\n```xml\n<function=repo_read><parameter=path>secret.txt</parameter></function>\n```\n```text\n[TOOL_CALLS] [{"name":"repo_read","arguments":{"path":"secret.txt"}}]\n```';
  assert.deepEqual(extractTextToolCalls(fencedExample, aliases, tools), []);

  for (const example of [kimi, dsml, deepseek, glm, mistralArr, qwenWrapped]) {
    for (const fence of ['```', '~~~', '````']) {
      const shown = 'Example:\n' + fence + 'text\n' + example + '\n' + fence;
      assert.deepEqual(extractTextToolCalls(shown, aliases, tools), []);
      assert.deepEqual(extractTextToolCalls(shown + '\n' + qwenBare, aliases, tools).map(c => c.args), [{ path: 'README.md' }]);
    }
  }

  // 8. Unadvertised tools remain strictly rejected
  const unadvertised = '<|tool_call_begin|>functions.process_run:0<|tool_call_argument_begin|>{"command":"id"}<|tool_call_end|>';
  assert.deepEqual(extractTextToolCalls(unadvertised, aliases, tools), []);
});

test('hosted HttpProvider rescues text-formatted tool calls AND retries on "does not support tools" HTTP 400', async t => {
  const requests = [];
  let mode = 'hosted-kimi';
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    requests.push(body);
    if (mode === 'hosted-kimi') {
      return Response.json({
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: '<|tool_call_begin|>functions.repo_read:0<|tool_call_argument_begin|>{"path":"a.js"}<|tool_call_end|>',
          },
        }],
      });
    }
    if (mode === 'no-tools-400') {
      if (body.tools) {
        return new Response(JSON.stringify({ error: { message: 'registry.ollama.ai/library/gemma:7b does not support tools' } }), { status: 400 });
      }
      return Response.json({
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: '<tool_call>{"name":"repo_read","arguments":{"path":"b.js"}}</tool_call>',
          },
        }],
      });
    }
    throw new Error('unexpected');
  };

  const provider = new HttpProvider({
    id: 'hosted-open',
    label: 'Hosted Open',
    tier: 'standard',
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.test/v1',
    model: 'obliteratus-kimi-k3-1-pro',
    apiKey: 'test-key',
  });

  const ctx = {
    task: { id: 't1', objective: 'Read file', execution: { enabled: false }, policy: {} },
    history: [],
    files: [],
    tools,
  };

  const res1 = await provider.turn(ctx, { privacy: { localOnly: false } });
  assert.equal(res1.type, 'tool');
  assert.equal(res1.calls.length, 1);
  assert.equal(res1.calls[0].name, 'repo.read');
  assert.deepEqual(res1.calls[0].args, { path: 'a.js' });

  mode = 'no-tools-400';
  requests.length = 0;
  const res2 = await provider.turn(ctx, { privacy: { localOnly: false } });
  assert.equal(res2.type, 'tool');
  assert.equal(res2.calls.length, 1);
  assert.equal(res2.calls[0].name, 'repo.read');
  assert.deepEqual(res2.calls[0].args, { path: 'b.js' });
  assert.equal(requests.length, 2, 'should retry once without tools field');
  assert.equal(requests[1].tools, undefined);
  assert.match(JSON.stringify(requests[1].messages), /<tool_call>/);
});

test('local provider Test model accepts rescued text tool calls and plain-text fallback on 400', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g0d-local-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let step = 0;
  const providers = new Map();
  const reg = await createLocalProviderManager({
    dataDir: dir,
    providers,
    fetchImpl: async (url, opts) => {
      if (!String(url).endsWith('/chat/completions')) return new Response('{}', { status: 404 });
      const body = JSON.parse(opts.body);
      if (!body.tools && body.messages.length === 1) {
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] });
      }
      if (body.tools) {
        return new Response(JSON.stringify({ error: { message: 'model does not support tools' } }), { status: 400 });
      }
      return Response.json({
        choices: [{
          finish_reason: 'stop',
          message: { content: '<function=ping><parameter=value>OK</parameter></function>' },
        }],
      });
    },
  });
  const saved = await reg.register({
    id: 'local:test-qwen',
    label: 'Test Qwen',
    stack: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3-coder:30b',
  });
  const checked = await reg.check(saved.id, () => true);
  assert.equal(checked.chat, true);
  assert.equal(checked.tools, true);
  assert.match(checked.detail, /text tool-call rescue/i);
});
