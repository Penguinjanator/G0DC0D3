import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CodexProvider, ClaudeCodeProvider, AntigravityCliProvider } from '../../src/providers-cli.mjs';

export async function fakeApps(dir) {
  const binary = path.join(dir, 'fake-native.mjs');
  await writeFile(binary, '#!/usr/bin/env node\n(' + cli.toString() + ')();\n', { mode: 0o700 });
  const environment = { PATH: process.env.PATH, HOME: dir, SystemRoot: process.env.SystemRoot, TEST_SECRET: 'not inherited' };
  const providers = [CodexProvider, ClaudeCodeProvider, AntigravityCliProvider].map(Provider => new Provider({ binary, environment }));
  return new Map(providers.map(p => [p.id, p]));
}

async function cli() {
  const { randomUUID } = await import('node:crypto');
  const { createInterface } = await import('node:readline');
  const { default: assert } = await import('node:assert/strict');
  const args = process.argv.slice(2);
  const emit = x => console.log(JSON.stringify(x));
  const value = flag => args.includes(flag) && args[args.indexOf(flag) + 1];
  const wait = t => new Promise(resolve => setTimeout(resolve, t));
  assert.equal(process.env.TEST_SECRET, undefined);
  assert.equal(args.includes('--dangerously-skip-permissions'), false);
  assert.equal(args.join(' ').includes('fixture prompt'), false);
  if (args[0] === '--version') return console.log('1.5.22');
  if (args[0] === 'usage') {
    assert.deepEqual(args, ['usage', '--json']);
    return emit({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { window: 'weekly', remaining_fraction: 0.85, reset_time: new Date(Date.now() + 86400000).toISOString() },
        { window: '5h', remaining_fraction: 0.2 },
      ] },
      { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
    ] } } });
  }
  if (args[0] === 'login') return console.log('Logged in using ChatGPT');
  if (args[0] === 'auth') return emit({ loggedIn: true, authMethod: 'claude.ai' });
  if (args[0] === 'models') return console.log('fixture-1  Example');
  if (args[0] === 'app-server') {
    let id, liveTurn;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id: request, method, params } = JSON.parse(line);
      const reply = result => emit({ id: request, result });
      if (method === 'initialize') reply({});
      if (method === 'account/rateLimits/read') {
        assert.ok(args.includes('mcp_servers={}'));
        reply({ rateLimits: { primary: { usedPercent: 7, windowDurationMins: 10080 }, credits: 'private account details' } });
      }
      if (method === 'thread/read') {
        const cwd = params.threadId.startsWith('ffffffff') ? process.env.HOME : process.cwd();
        reply({ thread: { id: params.threadId, cwd, turns: [{ items: [
          { type: 'userMessage', content: [{ type: 'text', text: 'Earlier prompt' }] },
          { type: 'agentMessage', text: 'History from selected thread' },
        ] }] } });
      }
      if (method === 'thread/start' || method === 'thread/resume') {
        assert.equal(params.approvalPolicy, 'never');
        assert.equal(params.sandbox, 'read-only');
        assert.equal(params.cwd, process.cwd());
        assert.ok(method === 'thread/start' ? params.ephemeral === false : params.threadId);
        id = params.threadId || randomUUID();
        reply({ thread: { id, cwd: process.cwd() }, approvalPolicy: 'never', sandbox: { type: 'readOnly' } });
      }
      if (method === 'turn/steer') {
        assert.equal(params.expectedTurnId, liveTurn.id);
        assert.equal(params.threadId, id);
        if (params.input[0].text === 'reject') { emit({ id: request, error: { code: -32600 } }); continue; }
        reply({ turnId: liveTurn.id });
        emit({ method: 'item/completed', params: { threadId: id, turnId: liveTurn.id, item: {
          type: 'agentMessage', text: 'Steered · ' + params.input[0].text } } });
        emit({ method: 'turn/completed', params: { threadId: id, turn: { ...liveTurn, status: 'completed' } } });
      }
      if (method === 'turn/start') {
        assert.equal(params.threadId, id);
        const turn = { id: randomUUID(), status: 'inProgress' };
        reply({ turn });
        const emitItem = (name, item, threadId = id) => emit({ method: 'item/' + name, params: { threadId, turnId: turn.id, item } });
        emitItem('completed', { type: 'agentMessage', text: 'unrelated user content' }, randomUUID());
        emitItem('started', { type: 'commandExecution', command: 'private arguments' });
        const prompt = params.input[0].text;
        if (prompt === 'unsupported model') {
          emit({ method: 'turn/completed', params: { threadId: id, turn: {
            ...turn, status: 'failed', error: { message: 'Invalid model. Private vendor detail is not supported.' },
          } } });
          continue;
        }
        if (prompt === 'hold' || prompt === 'steer me') {
          liveTurn = turn;
          continue;
        }
        if (prompt === 'slow') await wait(1600);
        emitItem('completed', { type: 'agentMessage', text: 'Codex reply · ' + prompt });
        emit({ method: 'turn/completed', params: { threadId: id, turn: { ...turn, status: 'completed' } } });
      }
    }
  } else {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    assert.equal(value('--output-format'), 'stream-json');
    if (args.includes('--print')) {
      assert.equal(value('--permission-mode'), 'dontAsk');
      assert.ok(!args.includes('--no-session-persistence'));
      const session_id = value('--resume') || value('--session-id');
      emit({ type: 'system', subtype: 'init', session_id });
      emit({ type: 'rate_limit_event', session_id, rate_limit_info: {
        rateLimitType: 'seven_day', utilization: 0.25, private: 'private account details',
      } });
      if (input === 'hold' || input.includes('pause-review')) await wait(60000);
      if (input === 'slow') await wait(1700);
      emit({ type: 'assistant', session_id, message: { content: [{ type: 'tool_use', name: 'Read', input: 'private arguments' },
        { type: 'text', text: 'Claude reply · ' + input }] } });
      emit({ type: 'result', subtype: 'success', session_id });
    } else {
      assert.ok(args.includes('--sandbox'));
      assert.equal(value('--mode'), 'plan');
      const conversation_id = value('--conversation') || randomUUID();
      const text = JSON.parse(input).message.content;
      emit({ event: 'init', conversation_id, init: { permission_mode: 'request-review' } });
      const step_update = { conversation_id, step_type: 'tool', tool_name: 'view_file', step_index: 1, tool_info: { output: 'private arguments' } };
      emit({ event: 'step_update', step_update });
      emit({ event: 'step_update', step_update });
      if (text === 'hold') await wait(60000);
      if (text === 'slow') await wait(1700);
      emit({ event: 'result', result: { status: 'SUCCESS', response: 'Antigravity reply · ' + text, conversation_id } });
    }
  }
}
