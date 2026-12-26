import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpProvider, extractTextToolCalls, toolAliases } from '../src/providers-http.mjs';
import { createLocalProviderManager } from '../src/local-providers.mjs';
import { TOOLS } from '../src/tool-schema.mjs';

const aliases = toolAliases(TOOLS), name = 'repo__write', args = { path: 'a.txt', content: 'hi\n' }, J = JSON.stringify;
const find = (text, options) => extractTextToolCalls(text, aliases, TOOLS, options).map(call => [call.name, call.args]);
const written = [['repo.write', args]];

test('tool calls written as text are read in each model family\'s own format', () => {
  const forms = {
    hermes: `<tool_call>\n${J({ name, arguments: args })}\n</tool_call>`,
    unclosed: `Writing it.\n<tool_call>\n${J({ name, arguments: args })}`,
    trailingComma: `<tool_call>{"name":"${name}","arguments":{"path":"a.txt","content":"hi\\n",}}</tool_call>`,
    llama: `<|python_tag|>${J({ name, parameters: args })}`,
    qwen3: `<tool_call>\n<function=${name}>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\nhi\n\n</parameter>\n</function>\n</tool_call>`,
    glm: `<tool_call>${name}\n<arg_key>path</arg_key>\n<arg_value>a.txt</arg_value>\n<arg_key>content</arg_key>\n<arg_value>\nhi\n\n</arg_value>\n</tool_call>`,
    mistral: `[TOOL_CALLS][${J({ name, arguments: args })}]`,
    mistralNew: `[TOOL_CALLS]${name}[ARGS]${J(args)}`,
    kimi: `<|tool_calls_section_begin|><|tool_call_begin|>functions.${name}:0<|tool_call_argument_begin|>${J(args)}<|tool_call_end|><|tool_calls_section_end|>`,
    deepseek: `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>${name}\n\`\`\`json\n${J(args)}\n\`\`\`<｜tool▁call▁end｜><｜tool▁calls▁end｜>`,
    deepseekNew: `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>${name}<｜tool▁sep｜>${J(args)}<｜tool▁call▁end｜>`,
  };
  for (const [form, text] of Object.entries(forms)) assert.deepEqual(find(text), written, form);
  assert.deepEqual(find(forms.kimi + forms.kimi).length, 2);
});

test('file text that looks like markup survives, and typed arguments get their type', () => {
  const content = 'close </parameter> and </tool_call>\n  indented';
  assert.deepEqual(find(`<tool_call>\n<function=${name}>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\n${content}\n</parameter>\n</function>\n</tool_call>`), [['repo.write', { path: 'a.txt', content }]]);
  assert.deepEqual(find('<function=process__run>\n<parameter=command>\n12\n</parameter>\n<parameter=timeoutMs>\n5000\n</parameter>\n</function>'), [['process.run', { command: '12', timeoutMs: 5000 }]]);
});

test('examples, unknown tools, cut-off calls and prose are never run', () => {
  const call = `<tool_call>${J({ name, arguments: args })}</tool_call>`;
  for (const text of ['```\n' + call + '\n```', 'The `<tool_call>` tag wraps a call.', `<tool_call>${J({ name: 'nope', arguments: {} })}</tool_call>`,
    `<tool_call>{"name":"${name}","arguments":{"path":"a.txt","content":"hal`, `<function=${name}>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\nhal`,
    `Like this: ${J({ name, arguments: args })} and so on.`]) assert.deepEqual(find(text, { trailing: true }), [], text);
  const prose = `Writing it.\n${J({ name, arguments: args })}`;
  assert.deepEqual(find(prose), []);
  assert.deepEqual(find(prose, { trailing: true }), written);
});

test('a reply full of unfinished calls is read in bounded time', () => {
  const start = performance.now();
  for (const text of ['<tool_call>{'.repeat(1e5), '<tool_call>x<arg_key>'.repeat(5e4), '{"name":'.repeat(1e5)]) assert.deepEqual(find(text, { trailing: true }), []);
  assert.ok(performance.now() - start < 5000);
});

const snapshot = { workspaceId: 'w', files: [], diff: '', evaluation: null, snapshotHash: 'h' };
const complete = (provider, extra = {}) => provider.turn({ task: { id: 't', objective: 'Write a.txt', policy: {}, contractVersion: 1 }, snapshot, history: [], messages: [], ...extra });

test('hosted chat models get the same rescue', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: `<tool_call>\n<function=${name}>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\nhi\n</parameter>\n</function>\n</tool_call>` }, finish_reason: 'stop' }] });
  });
  const provider = new HttpProvider({ id: 'hosted', baseUrl: 'https://models.example/v1', model: 'm', tier: 'standard', credential: 'k' });
  const result = await complete(provider);
  assert.equal(result.type, 'tool', J(result));
  assert.deepEqual(result.calls.map(call => call.name), ['repo.write']);
});

test('Test model passes a model whose calls arrive as text', async () => {
  const replies = [], bodies = [];
  const manager = await createLocalProviderManager({ providers: new Map(), fetchImpl: async (url, init) => { if (init?.body) bodies.push(JSON.parse(init.body)); return replies.shift() || new Response('', { status: 404 }); } });
  const { entry } = await manager.register({ model: 'm', baseUrl: 'http://127.0.0.1:1234/v1', stack: 'lmstudio', contextWindow: 8192 });
  const say = content => Response.json({ choices: [{ message: { content } }] });
  const ping = '<tool_call>{"name":"ping","arguments":{"value":"OK"}}</tool_call>';
  replies.push(say('OK'), say(ping));
  assert.equal((await manager.check(entry.id, () => true)).tools, true);
  replies.push(say('OK'), Response.json({ error: 'm does not support tools' }, { status: 400 }), say(ping));
  const result = await manager.check(entry.id, () => true);
  assert.equal(result.tools, true);
  assert.match(result.detail, /text/i);
  assert.equal(bodies.at(-1).tools, undefined);
});
