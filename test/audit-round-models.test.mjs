import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpProvider } from '../src/providers-http.mjs';
import { createLocalProviderManager } from '../src/local-providers.mjs';
import { splitInlineThinkTags, createThinkTagSplitter } from '../src/provider-thinking.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createImportedTask } from '../src/workspaces.mjs';

async function server(t, answer) {
  const app = http.createServer((req, res) => { let raw = ''; req.on('data', chunk => { raw += chunk; }); req.on('end', () => { const { status = 200, json } = answer(raw ? JSON.parse(raw) : {}, req); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json ?? {})); }); });
  await new Promise(done => app.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { app.close(done); app.closeAllConnections(); }));
  return `http://127.0.0.1:${app.address().port}/v1`;
}
const chat = (content, finish = 'stop', usage) => ({ json: { choices: [{ message: { content }, finish_reason: finish }], ...(usage ? { usage } : {}) } });
async function folder(t) { const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'audit-models-'))); t.after(() => fs.rm(dir, { recursive: true, force: true })); return dir; }
const picture = { name: 'a.png', mediaType: 'image/png', dataUrl: `data:image/png;base64,${'A'.repeat(140000)}` };

test('a picture does not shrink the reply, and continued replies keep the picture and report usage', async t => {
  const bodies = [], url = await server(t, body => { bodies.push(body); return chat('More text.', 'stop', { prompt_tokens: 5, completion_tokens: 7 }); });
  const provider = new HttpProvider({ id: 'x', protocol: 'openai-chat', baseUrl: url, model: 'some-model', maxOutputTokens: 8192, contextWindow: 32768 });
  const context = { task: { id: 't', workspaceKind: 'conversation', objective: 'What is this?', attachments: [picture] }, files: [], tools: [], history: [] };
  await provider.turn(context, {});
  const more = await provider.continueTurn(context, 'Partial', undefined, {});
  assert.ok(bodies[0].max_tokens >= 8000, String(bodies[0].max_tokens));
  assert.ok(JSON.stringify(bodies[1].messages).includes(picture.dataUrl));
  assert.deepEqual(more.usage, { prompt_tokens: 5, completion_tokens: 7 });
});

test('the loaded context size wins over the size a model was trained for', async t => {
  const dir = await folder(t);
  const url = await server(t, (_, req) => req.url === '/v1/models' ? { json: { data: [{ id: 'm', meta: { n_ctx_train: 40960 } }] } }
    : req.url === '/props' ? { json: { default_generation_settings: { n_ctx: 8192 } } }
    : req.url === '/api/show' ? { json: { parameters: 'stop "x"\nnum_ctx                        8192', model_info: { 'qwen3.context_length': 40960 } } } : { status: 404 });
  for (const stack of ['llamacpp', 'ollama']) {
    const providers = new Map(), manager = await createLocalProviderManager({ dataDir: path.join(dir, stack), providers });
    const { id } = await manager.register({ baseUrl: url, model: 'm', stack });
    assert.equal(providers.get(id).contextWindow, 8192, stack);
  }
});

test('the same model on two local servers gives two entries, and the built-in engine keeps one', async t => {
  const dir = await folder(t), manager = await createLocalProviderManager({ dataDir: dir, providers: new Map(), fetchImpl: async () => new Response('{}', { status: 404 }) });
  await manager.register({ baseUrl: 'http://127.0.0.1:1111/v1', model: 'qwen3:8b', stack: 'ollama' });
  await manager.register({ baseUrl: 'http://127.0.0.1:2222/v1', model: 'qwen3-8b', stack: 'lmstudio' });
  await manager.register({ baseUrl: 'http://localhost:2222/v1/', model: 'qwen3-8b', stack: 'lmstudio' });
  assert.deepEqual(manager.list().registered.map(row => row.model).sort(), ['qwen3-8b', 'qwen3:8b']);
  for (const port of [3001, 3002]) await manager.register({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'engine', stack: 'llamacpp' }, () => true);
  assert.equal(manager.list().registered.filter(row => row.model === 'engine').length, 1);
});

test('an answer that mentions a thinking tag is shown whole', () => {
  for (const text of ['It wraps its reasoning in a `<think>` tag. Then parse the rest.', 'Split on `</think>` and keep the last part.', 'Use it:\n```xml\n<think>\nhi\n</think>\n```\nDone.'])
    assert.deepEqual(splitInlineThinkTags(text), { text, thinking: '' });
  assert.deepEqual(splitInlineThinkTags('<think>why</think>\nAnswer'), { text: 'Answer', thinking: 'why' });
  assert.deepEqual(splitInlineThinkTags('Hello.\n<think>why</think>\nAnswer'), { text: 'Hello.\nAnswer', thinking: 'why' });
  let shown = ''; const split = createThinkTagSplitter({ onText: chunk => { shown += chunk; } });
  for (const letter of 'The `<think>` tag.') split.push(letter);
  split.flush(); assert.equal(shown, 'The `<think>` tag.');
});

async function project(t, provider, files) {
  const dir = await folder(t), source = path.join(dir, 'source'); await fs.mkdir(source);
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(source, name), text);
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), startScheduler: false, providers: new Map([[provider.id, provider]]) });
  t.after(() => runtime.close());
  const task = await createImportedTask(runtime, path.join(dir, 'data'), { objective: 'Look at the notes', sourcePath: source, providerIds: [provider.id] });
  return { runtime, task };
}

test('a 16K model keeps room for a real reply after several reads', async t => {
  const limits = []; let n = 0;
  const url = await server(t, body => { if (!body.messages) return { status: 404 }; limits.push(body.max_tokens); return n < 4 ? { json: { choices: [{ message: { content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'repo__read', arguments: JSON.stringify({ path: `f${n++}.txt` }) } }] }, finish_reason: 'tool_calls' }] } } : chat('Done.'); });
  const provider = new HttpProvider({ id: 'local:w', protocol: 'openai-chat', baseUrl: url, model: 'w', tier: 'local', maxOutputTokens: 4096, contextWindow: 16384 });
  const { runtime, task } = await project(t, provider, Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.txt`, 'plain filler line of words\n'.repeat(300)])));
  await runtime.run(task.id);
  assert.ok(limits.length >= 5 && Math.min(...limits) >= 2500, String(limits));
});

test('code that a local model quotes never replaces the file it comes from', async t => {
  const whole = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const provider = { id: 'local:q', label: 'q', model: 'q', kind: 'http', tier: 'local', available: true, async turn() { return { type: 'message', finish: 'done', text: 'The bug is in `app.js`\n```js\nx();\n```\nA new file `new.js`\n```js\ny();\n```' }; } };
  const { runtime, task } = await project(t, provider, { 'app.js': whole });
  await runtime.run(task.id);
  assert.equal(await fs.readFile(path.join(task.workspace, 'app.js'), 'utf8'), whole);
});

for (const contextWindow of [8192, 16384, 32768]) test(`a model with ${contextWindow} tokens sees the file it just read`, async t => {
  const seen = [];
  const provider = { id: 'local:s', label: 's', model: 's', kind: 'http', tier: 'local', available: true, contextWindow, modelMetadata: { contextWindow }, async turn(context) {
    seen.push(JSON.stringify(context.history).includes('BANANA'));
    assert.ok(JSON.stringify(context).length < contextWindow * 3.6, 'the request still fits');
    return seen.length === 1 ? { type: 'tool', calls: [{ id: 'r', name: 'repo.read', args: { path: 'note.txt' } }] } : { type: 'message', finish: 'done', text: 'BANANA' };
  } };
  const { runtime, task } = await project(t, provider, { 'note.txt': 'The word is BANANA.\n' + 'plain filler line of words\n'.repeat(300), 'other.txt': 'x '.repeat(20000) });
  await runtime.run(task.id);
  assert.equal(seen[1], true);
});
