import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpProvider } from '../src/providers-http.mjs';
import { canonicalTools } from '../src/providers-http.mjs';
import { diagnoseIncident } from '../src/routing.mjs';

const rawHarmony = '<|channel|>analysis<|message|>Read the file.<|end|><|start|>assistant<|channel|>commentary to=functions.repo__read <|constrain|>json code<|message|>{"path":"SPEC.md"}';
const tools = canonicalTools.filter(t => t.name === 'repo.read');
const context = { task: { objective: 'Inspect SPEC.md using tools.', workspaceKind: 'conversation', effort: 'fast' }, tools, files: [], history: [] };
async function fixture(t, { stream, text, tier = 'local', native = false }) {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {};
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // One-character chunks exercise incomplete protocol prefixes.
      for (const char of text) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: char } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: text, ...(native ? { tool_calls: [{ id: 'read_1', type: 'function', function: { name: 'repo__read', arguments: '{"path":"SPEC.md"}' } }] } : {}) }, finish_reason: native ? 'tool_calls' : 'stop' }] }));
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  return new HttpProvider({ id: 'local:protocol-fixture', model: 'gpt-oss-20b', tier, inferenceStack: 'mlx', baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
}
for (const stream of [false, true]) for (const route of ['turn', 'catalog']) {
  test(`raw Harmony is a configuration error, not task success (${route}, stream=${stream})`, async t => {
    const provider = await fixture(t, { stream, text: rawHarmony });
    const deltas = [];
    const selected = route === 'catalog' ? provider.catalogChoice({ id: 'gpt-oss-20b', model: 'gpt-oss-20b', limit: 4096, supportsFunctionCalling: true }) : provider;
    const result = await selected.turn(context, { onDelta: d => deltas.push(d) });
    assert.equal(result.type, 'error');
    assert.equal(result.code, 'LOCAL_PROTOCOL_UNSUPPORTED');
    assert.equal(result.retryable, false);
    assert.match(result.message, /Harmony.*parser/);
    assert.equal(diagnoseIncident(result).route, false, 'do not silently change models to hide a server configuration failure');
    assert.deepEqual(deltas.filter(d => d.type === 'text'), [], 'raw control channels must not stream into the answer');
  });
}
for (const text of ['READY', 'Here is a protocol example: ' + rawHarmony, '```text\n' + rawHarmony + '\n```', '<|channel|>']) {
  test(`ordinary text remains visible: ${text.slice(0, 25)}`, async t => {
    const provider = await fixture(t, { stream: true, text });
    const deltas = [];
    const result = await provider.turn(context, { onDelta: d => deltas.push(d) });
    assert.equal(result.type, 'message');
    assert.equal(result.text, text);
    assert.equal(deltas.filter(d => d.type === 'text').map(d => d.text).join(''), text);
  });
}
test('structured local tool calls remain supported', async t => {
  const provider = await fixture(t, { stream: false, text: '', native: true });
  const result = await provider.turn(context);
  assert.equal(result.type, 'tool');
  assert.equal(result.calls[0].name, 'repo.read');
});
