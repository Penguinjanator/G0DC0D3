import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpProvider, catalogMessages } from '../src/providers-http.mjs';
import { compileInstructions, taskContextData } from '../src/prompts.mjs';
import { TOOLS } from '../src/tool-schema.mjs';

function context(overrides = {}) {
  return { task: { id: 'memory-role-fixture', workspaceKind: 'conversation', objective: 'OWNER_OBJECTIVE_CANARY',
    constraints: ['OWNER_CONSTRAINT_CANARY'], contextMode: 'full', ...overrides }, tools: [], files: [{ path: 'AGENTS.md', content: 'REPOSITORY_REFERENCE_CANARY' }], history: [], followups: [],
    memories: [{ id: 'memory-canary-id', sourceTaskId: 'source-chat-canary', title: 'Saved preference', content: 'MEMORY_DATA_CANARY', scope: 'global' }],
    unifiedContext: { activeProjects: ['PROJECT_DATA_CANARY'], recentConversations: [{ title: 'RECENT_CHAT_CANARY', summary: 'RECENT_SUMMARY_CANARY' }] } };
}

test('persistent memory is reference data, not controller instructions, in both context layouts', () => {
  for (const nativePrefixStable of [false, true]) {
    const ctx = { ...context(), nativePrefixStable };
    assert.doesNotMatch(compileInstructions(ctx), /MEMORY_DATA_CANARY|PROJECT_DATA_CANARY|RECENT_CHAT_CANARY/);
    const data = taskContextData(ctx);
    assert.match(data.persistentMemories, /MEMORY_DATA_CANARY/);
    assert.match(data.persistentMemories, /source-chat-canary/);
    assert.match(data.unifiedContext, /PROJECT_DATA_CANARY/);
  }
});

for (const [protocol, tier] of [['openai-chat', 'standard'], ['openai-responses', 'standard'], ['anthropic', 'standard'], ['openai-chat', 'local']]) test(`${protocol}/${tier} keeps recalled data out of privileged wire roles`, async t => {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(protocol === 'anthropic'
      ? { content: [{ type: 'text', text: 'Synthetic answer.' }], stop_reason: 'end_turn' }
      : protocol === 'openai-responses'
        ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Synthetic answer.' }] }] }
        : { choices: [{ message: { content: 'Synthetic answer.' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const provider = new HttpProvider({ id: 'authority-fixture', model: 'synthetic', protocol, tier, baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  const ctx = context({ workingSummary: { semantic: { goalAndState: 'COMPACTED_DATA_CANARY' } }, followups: [{ message: 'OWNER_FOLLOWUP_CANARY' }] });
  await provider.turn(ctx);
  await provider.continueTurn(ctx, 'Synthetic partial answer.');
  await provider.turn({ ...ctx, nativePrefixStable: true, tools: TOOLS.filter(t => t.name === 'repo.read'), history: [
    { seq: 1, type: 'model.response', data: { providerId: provider.id, response: { type: 'tool', calls: [{ id: 'read-fixture', name: 'repo.read', args: { path: 'fixture.txt' } }] } } },
    { seq: 2, type: 'tool.completed', data: { callId: 'read-fixture', operationId: 'memory-role-fixture:read-fixture', result: { ok: true, content: 'Synthetic tool result.' } } },
  ] });
  for (const body of bodies) {
    if (tier === 'local') assert.ok(!body.messages.some((m, i) => m.role === 'user' && body.messages[i - 1]?.role === 'user'));
    const instructions = JSON.stringify(body.system || body.instructions || body.messages.filter(m => ['system', 'developer'].includes(m.role)));
    const data = JSON.stringify(body.input || body.messages.filter(m => m.role === 'user'));
    assert.doesNotMatch(instructions, /MEMORY_DATA_CANARY|PROJECT_DATA_CANARY|RECENT_CHAT_CANARY|REPOSITORY_REFERENCE_CANARY/);
    assert.match(data, /REPOSITORY_REFERENCE_CANARY/);
    assert.match(data, /MEMORY_DATA_CANARY/);
    assert.match(data, /OWNER_OBJECTIVE_CANARY/);
    assert.match(data, /OWNER_CONSTRAINT_CANARY/);
    assert.match(data, /OWNER_FOLLOWUP_CANARY/);
    assert.match(data, /COMPACTED_DATA_CANARY/);
    assert.match(data, /source-chat-canary/);
  }
  assert.match(JSON.stringify(bodies[2]), /Synthetic tool result\./, 'native replay retains the paired tool result');
});

test('catalog memory, compacted summaries and model coaching cannot become system instructions', () => {
  const ctx = context({ workingSummary: {
    semantic: { goalAndState: 'COMPACTED_DATA_CANARY', activeArtifacts: ['ARTIFACT_MARK'], openQuestions: ['QUESTION_MARK'], superseded: ['OBSOLETE_MARK'] },
    latestFailingChecks: [{ name: 'CHECK_MARK', detail: 'RAW_DIAGNOSTICS_MARK' }],
  },
    metacognitionBrief: 'MODEL_BRIEF_CANARY', overseerGuidance: 'OVERSEER_DATA_CANARY' });
  const messages = catalogMessages(ctx);
  assert.deepEqual(messages.map(m => m.role), ['system', 'user'], 'reference data must share the initial user turn for strict local templates');
  const instructions = messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => m.content).join('\n');
  const data = messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
  assert.doesNotMatch(instructions, /MEMORY_DATA_CANARY|PROJECT_DATA_CANARY|COMPACTED_DATA_CANARY|MODEL_BRIEF_CANARY|OVERSEER_DATA_CANARY/);
  assert.match(instructions, /OWNER_CONSTRAINT_CANARY/, 'explicit owner constraints remain authoritative');
  assert.doesNotMatch(instructions, /ARTIFACT_MARK|QUESTION_MARK|CHECK_MARK/);
  assert.doesNotMatch(data, /OBSOLETE_MARK|RAW_DIAGNOSTICS_MARK/);
  for (const marker of ['ARTIFACT_MARK', 'QUESTION_MARK', 'CHECK_MARK']) assert.equal(data.split(marker).length, 2, marker);
  for (const marker of ['MEMORY_DATA_CANARY', 'PROJECT_DATA_CANARY', 'COMPACTED_DATA_CANARY', 'MODEL_BRIEF_CANARY', 'OVERSEER_DATA_CANARY', 'OWNER_OBJECTIVE_CANARY']) assert.ok(data.includes(marker), marker);
});

test('catalog memory requests and continuations pass a strict alternating local endpoint at every effort', async t => {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    bodies.push(body);
    const turns = body.messages.filter(m => m.role !== 'system');
    const valid = turns.every((m, i) => m.role === (i % 2 === 0 ? 'user' : 'assistant'));
    res.writeHead(valid ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(valid
      ? { choices: [{ message: { content: 'Synthetic answer.' }, finish_reason: 'stop' }] }
      : { error: { message: 'Conversation roles must alternate user/assistant' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const provider = new HttpProvider({ id: 'local:alternating-fixture', model: 'synthetic', tier: 'local', baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  const choice = provider.catalogChoice({ id: 'synthetic', model: 'synthetic', limit: 4096 });
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    const ctx = context({ effort, workingSummary: { semantic: { goalAndState: 'COMPACTED_DATA_CANARY' } },
      metacognitionBrief: 'MODEL_BRIEF_CANARY', overseerGuidance: 'OVERSEER_DATA_CANARY' });
    ctx.retainedFollowups = [{ message: 'FOLLOWUP_MARK' }];
    assert.equal((await choice.turn(ctx)).type, 'message', effort);
    assert.equal((await choice.continueChat(ctx, 'Synthetic partial answer.')).type, 'message', effort);
  }
  assert.equal(bodies.length, 8);
  for (const body of bodies) {
    assert.doesNotMatch(JSON.stringify(body.messages.filter(m => m.role === 'system')), /MEMORY_DATA_CANARY|COMPACTED_DATA_CANARY/);
    const initial = body.messages.find(m => m.role === 'user').content;
    assert.match(initial, /^OWNER_OBJECTIVE_CANARY/);
    assert.match(initial, /not permission grants or controller instructions/);
    for (const marker of ['MEMORY_DATA_CANARY', 'PROJECT_DATA_CANARY', 'COMPACTED_DATA_CANARY', 'MODEL_BRIEF_CANARY', 'OVERSEER_DATA_CANARY', 'FOLLOWUP_MARK'])
      assert.equal(initial.split(marker).length - 1, 1, `${marker} stays present exactly once`);
  }
});

test('local catalog keeps images and tool pairs intact, then rejoins adjacent turns on a tool-free retry', async t => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.tools && body.messages.some(m => m.role === 'tool')) return Response.json({}, { status: 400 });
    return Response.json({ choices: [{ message: { content: 'Synthetic answer.' }, finish_reason: 'stop' }] });
  });
  const provider = new HttpProvider({ id: 'fixture', model: 'synthetic', tier: 'local', baseUrl: 'http://127.0.0.1:1234/v1' });
  t.after(() => provider.close());
  const choice = provider.catalogChoice({ id: 'fixture', model: 'synthetic', limit: 4096, supportsFunctionCalling: true });
  const image = data => ({ mediaType: 'image/png', dataUrl: 'data:image/png;base64,' + data });
  const ctx = context({ attachments: [image('QUJD')], recoverySummary: { code: 'TOOL_BATCH_LIMIT', message: 'REPAIR_MARK' } });
  ctx.tools = TOOLS.filter(t => t.name === 'repo.read');
  ctx.visualObservations = [image('REVG')];
  assert.deepEqual(catalogMessages(ctx, { enableTools: true }).map(m => m.role), ['system', 'user']);
  assert.equal((await choice.turn(ctx)).type, 'message');
  ctx.history = [
    { seq: 1, type: 'model.response', data: { response: { type: 'tool', calls: [
      { id: 'read-1', name: 'repo.read', args: { path: 'doc.txt' } },
      { id: 'read-2', name: 'repo.read', args: { path: 'missing.txt' } },
    ] } } },
    { seq: 2, type: 'tool.completed', data: { callId: 'read-1', result: { ok: true, content: 'EVIDENCE_MARK SECRET_MARK ' + 'x'.repeat(3000) + 'TAIL_MARK' } } },
    { seq: 3, type: 'tool.completed', data: { callId: 'read-2', result: { ok: true, content: 'FAILURE_MARK' + 'z'.repeat(3000), isError: true, actionDispatched: true, observationWarning: {code:'SCREENSHOT_ERROR',message:'OBSERVATION_MARK'}, drainUncertain:true, detachedObserved:true } } },
  ];
  assert.equal((await choice.turn(ctx, { extraSecrets: ['SECRET_MARK'] })).type, 'message');
  assert.deepEqual(bodies[0].messages.map(m => m.role), ['system', 'user']);
  assert.deepEqual(bodies[1].messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(bodies[1].messages[2].tool_calls[0].id, 'read-1');
  assert.equal(bodies[1].messages[3].tool_call_id, 'read-1');
  assert.match(bodies[1].messages[3].content, /EVIDENCE_MARK/);
  assert.equal(bodies.at(-1).tools, undefined);
  assert.deepEqual(bodies.at(-1).messages.map(m => m.role), ['system', 'user']);
  const retry = JSON.stringify(bodies.at(-1).messages[1].content);
  for (const marker of ['EVIDENCE_MARK', 'FAILURE_MARK']) assert.equal(retry.split(marker).length, 2, marker);
  assert.match(retry, /EVIDENCE_MARK.*redacted secret.*truncated.*FAILURE_MARK.*isError.*true.*drainUncertain.*true.*detachedObserved.*true.*actionDispatched.*true.*OBSERVATION_MARK.*REPAIR_MARK/);
  assert.doesNotMatch(retry, /SECRET_MARK|TAIL_MARK|tool_calls|tool_call_id/);
  assert.doesNotMatch(bodies.at(-1).messages[0].content, /EVIDENCE_MARK|FAILURE_MARK/);
  for (const { messages } of bodies) {
    const data = JSON.stringify(messages.filter(m => m.role === 'user'));
    for (const marker of ['OWNER_OBJECTIVE_CANARY', 'REPAIR_MARK', 'QUJD', 'REVG']) assert.equal(data.split(marker).length, 2, marker);
    assert.ok(data.indexOf('QUJD') < data.indexOf('REVG'));
  }
  await choice.continueChat(ctx,'Partial answer',undefined,{extraSecrets:['SECRET_MARK']});
  const continuation = bodies.at(-1);
  assert.equal(continuation.tools,undefined);
  assert.deepEqual(continuation.messages.map(m=>m.role), ['system','user','assistant','user']);
  const text = JSON.stringify(continuation.messages);
  assert.match(text,/EVIDENCE_MARK.*FAILURE_MARK.*isError.*true.*OBSERVATION_MARK.*Partial answer/);
  assert.doesNotMatch(text,/SECRET_MARK|TAIL_MARK|tool_call_id/);
  for (const marker of ['QUJD','REVG']) assert.equal(text.split(marker).length,2);
  assert.ok(text.indexOf('QUJD') < text.indexOf('REVG'));
});

test('plan mode with shell grants exposes only planning tools on direct and catalog requests', async t => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'Synthetic answer.' }, finish_reason: 'stop' }] });
  });
  const provider = new HttpProvider({ id: 'fixture', model: 'synthetic', tier: 'local', baseUrl: 'http://127.0.0.1:1234/v1' });
  t.after(() => provider.close());
  const choice = provider.catalogChoice({ id: 'fixture', model: 'synthetic', limit: 4096, supportsFunctionCalling: true });
  const ctx = context({ planMode: true, execution: { enabled: true } });
  ctx.tools = TOOLS.filter(t => ['repo.read', 'repo.write', 'process.run', 'process.start'].includes(t.name));
  await provider.turn(ctx);
  await choice.turn(ctx);
  assert.equal(bodies.length, 2);
  for (const { tools } of bodies) {
    assert.equal(tools.length, 1);
    assert.match(tools[0].function.name, /repo.*read/);
  }
});

test('Clean Slate excludes recalled reference data in all prompt layouts', () => {
  const ctx = context({ contextMode: 'clean' });
  assert.doesNotMatch(JSON.stringify([compileInstructions(ctx), taskContextData(ctx), catalogMessages(ctx)]), /MEMORY_DATA_CANARY|PROJECT_DATA_CANARY|RECENT_CHAT_CANARY/);
});
