import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpProvider } from '../src/providers-http.mjs';
const mismatch = 'Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.';
async function fixture(t, { tier = 'local', message = mismatch, alwaysReject = false } = {}) {
  const bodies = [], audits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)); bodies.push(body);
    if (alwaysReject || body.chat_template_kwargs?.reasoning_effort !== 'xhigh') {
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: message })); return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Synthetic answer.' }, finish_reason: 'stop' }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const provider = new HttpProvider({ id: 'mlx-fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model: 'Qwen3.5-fixture', tier, inferenceStack: 'mlx', maxOutputTokens: 2048, maxOutputTokensCeiling: 8192 });
  const context = effort => ({ task: { id: 'fixture-task', workspaceKind: 'conversation', objective: 'Check a fixture.', effort },
    tools: [{ name: 'repo.read', description: 'Read a workspace file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }], files: [], history: [], followups: [] });
  return { provider, bodies, audits, context, opts: { onOutbound: e => audits.push(e) } };
}
for (const effort of ['high', 'max']) for (const method of ['turn', 'draft', 'continue']) {
  test(`MLX ${effort} ${method} uses the explicitly advertised xhigh alias without losing controls`, async t => {
    const f = await fixture(t); const ctx = f.context(effort);
    const result = method === 'turn' ? await f.provider.turn(ctx, f.opts)
      : method === 'continue' ? await f.provider.continueTurn(ctx, 'Partial.', undefined, f.opts)
      : await f.provider.draft([{ role: 'user', content: 'Synthetic question.' }], undefined, 8192, {}, { ...f.opts, taskEffort: effort });
    assert.notEqual(result.type, 'error'); assert.equal(f.bodies.length, 2);
    assert.equal(f.bodies[0].chat_template_kwargs.reasoning_effort, 'high');
    assert.equal(f.bodies[1].chat_template_kwargs.reasoning_effort, 'xhigh');
    const original = structuredClone(f.bodies[0]); original.chat_template_kwargs.reasoning_effort = 'xhigh';
    assert.deepEqual(f.bodies[1], original, 'only the advertised effort value changes');
    assert.ok(f.bodies.every(b => b.max_tokens <= 8192));
    assert.equal(f.audits.length, 2); assert.match(f.audits[1].reason, /reasoning|effort/i);
    assert.equal(f.audits[1].requestSnapshot.body.chat_template_kwargs.reasoning_effort, 'xhigh');
  });
}
for (const options of [{ message: 'Model file not found.' }, { tier: 'standard' }]) {
  test(`unrelated/model-tier 404 is not treated as a local effort mismatch: ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, options); const result = await f.provider.turn(f.context('high'), f.opts);
    assert.equal(result.type, 'error'); assert.equal(f.bodies.length, 1);
  });
}
test('MLX effort negotiation is bounded to one retry when the server still rejects it', async t => {
  const f = await fixture(t, { alwaysReject: true }); const result = await f.provider.turn(f.context('high'), f.opts);
  assert.equal(result.type, 'error'); assert.equal(f.bodies.length, 2);
});
