import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpProvider } from '../../src/providers-http.mjs';

assert.equal(typeof global.gc, 'function');
const results = [];
for (const operation of ['turn-stream', 'turn-json', 'continue', 'catalog', 'anthropic-draft', 'responses-draft', 'patch']) {
  for (const revoke of ['owner', 'privacy']) {
    let entered, disconnected = false, requests = 0;
    const received = new Promise(resolve => { entered = resolve; });
    const streaming = ['turn-stream', 'continue', 'catalog'].includes(operation);
    const server = http.createServer((req, res) => {
      req.resume(); requests++;
      // Exercise the negotiated request, not only a first-attempt fetch.
      if (['turn-stream', 'turn-json', 'continue', 'catalog'].includes(operation) && requests === 1) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unexpected reasoning effort 'high'. Supported types are xhigh (default), medium, and low." } }));
        return;
      }
      res.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
      const chunk = streaming ? 'data: '+JSON.stringify({ choices: [{ delta: { reasoning_content: 'synthetic reasoning ' }, finish_reason: null }] })+'\n\n' : ' ';
      res.write(streaming ? chunk : '{');
      const timer = setInterval(() => res.write(chunk), 20);
      res.on('close', () => { disconnected = true; clearInterval(timer); });
      entered();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const owner = new AbortController(), privacy = new AbortController();
    const provider = new HttpProvider({ id: 'local:gc-fixture', model: 'fixture', tier: 'local', inferenceStack: 'mlx', allowPrivateHttp: true,
      protocol: operation === 'anthropic-draft' ? 'anthropic' : operation === 'responses-draft' ? 'openai-responses' : 'openai-chat',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, timeoutMs: 10000 });
    provider.modelMetadata.supportsReasoning = true;
    const ctx = { task: { workspaceKind: 'conversation', objective: 'Synthetic cancellation fixture.', effort: 'high' }, tools: [], files: [], history: [] };
    const opts = { signal: owner.signal, policySignal: privacy.signal, ...(streaming ? { onDelta() {} } : {}) };
    let pending;
    if (operation === 'continue') pending = provider.continueTurn(ctx, 'Partial', owner.signal, opts);
    else if (operation === 'catalog') pending = provider.catalogChoice({ id: 'fixture', model: 'fixture', limit: 8192, supportsReasoning: true }).turn(ctx, opts);
    else if (operation.endsWith('-draft')) pending = provider.draft([{ role: 'user', content: 'Synthetic fixture.' }], owner.signal, 512, {}, opts);
    else if (operation === 'patch') pending = provider.proposePatch({ objective: 'Synthetic fixture.', files: [], conversation: [], signal: owner.signal }, opts);
    else pending = provider.turn(ctx, opts);
    let settled = false;
    const observed = pending.then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    try {
      await Promise.race([received, observed.then(outcome => { throw new Error(`${operation}/${revoke}: request settled before streaming: ${JSON.stringify(outcome)}`); })]);
      for (let i = 0; i < 10; i++) { global.gc(); await new Promise(resolve => setTimeout(resolve, 20)); }
      (revoke === 'owner' ? owner : privacy).abort(new Error('Synthetic revocation'));
      for (let i = 0; i < 40 && (!disconnected || !settled); i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(disconnected, true, `${operation}/${revoke}: socket remained open after revocation and GC`);
      assert.equal(settled, true, `${operation}/${revoke}: body consumption remained pending`);
      const outcome = await observed;
      assert.ok(outcome.error, `${operation}/${revoke}: cancelled request must reject`);
      results.push({ operation, revoke, requests, disconnected, settled });
    } finally {
      owner.abort(); privacy.abort(); server.closeAllConnections();
      await new Promise(resolve => server.close(resolve)); provider.close();
    }
  }
}
console.log(JSON.stringify(results));
