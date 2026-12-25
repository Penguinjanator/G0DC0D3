import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { fixtureDir } from './helpers/fixture-dir.mjs';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Runtime } from '../src/runtime.mjs';
import { discoverHooks, matchHooks, runLifecycleHooks } from '../src/hooks.mjs';
import { buildNativeReplay } from '../src/native-replay.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';

const options = { skip: !isSandboxSupportedPlatform(), timeout: 60000 };
const file = path.join(os.homedir(), '.g0dc0d3', 'hooks.json');
async function setup(t, hooks) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify({ hooks }), { mode: 0o600 });
  const dir = await fixtureDir('g0d-hooks-'), workspace = path.join(dir, 'w');
  await fs.mkdir(workspace);
  t.after(() => fs.rm(file, { force: true }));
  return { dir, workspace, task: { id: 'task', workspace, workspaceMode: 'copy' } };
}
const node = source => `node -e ${JSON.stringify(`let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const i=JSON.parse(s);${source}})`)}`;

test('hooks receive the full call as JSON and can answer with a decision', options, async t => {
  const { task } = await setup(t, {
    PreToolUse: [{ matcher: 'repo.write', hooks: [{ type: 'command', command: node("if(/SECRET/.test(i.tool_input.content))console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'no secrets in '+i.tool_input.path}}))") }] }],
    PostToolUse: [{ matcher: 'process.run', command: node("console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'exit was '+i.tool_response.exitCode}}))") }],
  });
  const bad = await runLifecycleHooks('PreToolUse', task, 'repo.write', { path: 'a.txt', content: 'SECRET' });
  assert.deepEqual([bad.blocked, bad.reason], [true, 'no secrets in a.txt']);
  assert.equal((await runLifecycleHooks('PreToolUse', task, 'repo.write', { path: 'a.txt', content: 'fine' })).blocked, false);
  assert.equal((await runLifecycleHooks('PostToolUse', task, 'process.run', { command: 'x' }, { response: { exitCode: 3 } })).context, 'exit was 3');
  const large = await runLifecycleHooks('PreToolUse', task, 'repo.write', { path: 'b', content: 'z'.repeat(1_000_000) + 'SECRET' });
  assert.equal(large.reason, 'no secrets in b', 'size never hides part of a call from its hook');
  assert.match((await runLifecycleHooks('PreToolUse', task, 'repo.write', { path: 'b', content: 'z'.repeat(9_000_000) })).reason, /too large/);
});

test('a hook answer can restrict but never grant, and unreadable answers fail closed', options, async t => {
  const answers = [['{"decision":"approve"}', false], ['{"hookSpecificOutput":{"permissionDecision":"allow"}}', false], ['{"hookSpecificOutput":{"permissionDecision":"ask"}}', true], ['{"hookSpecificOutput":{"updatedInput":{"path":"/etc"}}}', true], ['{"continue":false}', true], ['{broken', true]];
  for (const [answer, blocked] of answers) {
    const { task } = await setup(t, { PreToolUse: [{ matcher: '*', command: node("process.stdout.write(Buffer.from('" + Buffer.from(answer).toString('base64') + "', 'base64'))") }] });
    assert.equal((await runLifecycleHooks('PreToolUse', task, 'repo.read', { path: 'a' })).blocked, blocked, answer);
  }
});

async function run(t, hooks, turns, overrides = {}) {
  const { dir, workspace } = await setup(t, hooks);
  const seen = [];
  const provider = { id: 'a', kind: 'scripted', available: true, async close() {}, async turn(context) { seen.push(context); return turns[Math.min(seen.length, turns.length) - 1]; } };
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([['a', provider]]), startScheduler: false });
  t.after(() => runtime.close());
  const task = await runtime.createTask({ objective: 'write a file', workspace, workspaceKind: 'conversation', workspaceMode: 'live', providers: ['a'], acceptance: { mode: 'owner' }, ...overrides });
  await runtime.run(task.id);
  return { runtime, id: task.id, seen, workspace, contexts: runtime.getEvents(task.id).filter(event => event.type === 'hook.context').map(event => event.data) };
}
const write = { type: 'tool', calls: [{ id: 'c1', name: 'repo.write', args: { path: 'a.txt', content: 'x' } }] };
const done = { type: 'message', text: 'All done.', finish: 'done' };

test('PostToolUse feedback reaches the model, including through native tool replay', options, async t => {
  const { seen, contexts } = await run(t, { PostToolUse: [{ matcher: 'repo.write', command: node("console.error('lint: missing newline');process.exit(2)") }] }, [write, done]);
  assert.deepEqual(contexts, [{ hook: 'PostToolUse', tool: 'repo.write', text: 'lint: missing newline' }]);
  assert.match(JSON.stringify(seen[1].history), /lint: missing newline/);
  for (const protocol of ['anthropic', 'openai-chat', 'openai-responses']) {
    const replay = buildNativeReplay({ context: seen[1], protocol, providerId: 'a', formatUserContent: (_protocol, text) => text, aliases: { forward: new Map([['repo.write', 'repo_write']]) } });
    if (replay) assert.match(JSON.stringify(replay.messages), /Automatic PostToolUse hook output for repo\.write, not a message from the owner/, protocol);
    if (protocol === 'openai-chat') assert.ok(replay);
  }
});

test('a Stop hook sends the agent back with a reason, but cannot trap it', options, async t => {
  const again = await run(t, { Stop: [{ command: node("if(!require('fs').existsSync('a.txt')){console.error('a.txt is missing');process.exit(2)}") }] }, [done, write, done]);
  assert.equal(await fs.readFile(path.join(again.runtime.getTask(again.id).workspace, 'a.txt'), 'utf8'), 'x');
  assert.deepEqual(again.contexts.map(row => row.text), ['a.txt is missing']);
  const stuck = await run(t, { Stop: [{ command: 'exit 2' }] }, [done]);
  assert.equal(stuck.seen.length, 4, 'three holds, then the answer stands');
});

test('prompt hooks add context once per message and can refuse one', options, async t => {
  const hooks = { SessionStart: [{ command: node("console.log('branch: main')") }], UserPromptSubmit: [{ command: node("if(/password/.test(i.prompt)){console.error('remove the password');process.exit(2)}console.log('seen: '+i.prompt)") }] };
  const { runtime, id, contexts, seen } = await run(t, hooks, [write, done]);
  assert.deepEqual(contexts.map(row => [row.hook, row.text]), [['SessionStart', 'branch: main'], ['UserPromptSubmit', 'seen: write a file']]);
  assert.equal(seen.length, 2);
  await runtime.submitMessage(id, 'my password is hunter2');
  await runtime.run(id);
  let task = runtime.getTask(id);
  assert.deepEqual([task.status, task.blocker.code], ['waiting_input', 'HOOK_BLOCKED']);
  assert.match(task.blocker.message, /remove the password/);
  runtime.resume(id); await runtime.run(id);
  task = runtime.getTask(id);
  assert.equal(task.blocker?.code, 'HOOK_BLOCKED', 'resuming does not slip it through');
  assert.equal(seen.length, 2, 'the model never saw it');
  // A later message cannot carry a refused one along, whichever order they were queued in.
  await runtime.submitMessage(id, 'also say hi'); await runtime.run(id);
  assert.equal(seen.length, 2);
  const [refused] = runtime.getTask(id).pendingMessages;
  runtime.removeQueuedMessage(id, refused.id);
  runtime.resume(id); await runtime.run(id);
  task = runtime.getTask(id);
  assert.equal(task.blocker?.code === 'HOOK_BLOCKED', false);
  assert.ok(seen.length > 2);
  assert.doesNotMatch(JSON.stringify(seen), /hunter2/);
  assert.match(JSON.stringify(seen.at(-1)), /also say hi/);
});

test('messages sent during a turn are checked before they are applied', options, async t => {
  const hooks = { UserPromptSubmit: [{ command: node("if(/password/.test(i.prompt)){console.error('no');process.exit(2)}") }] };
  for (const mode of ['steer', 'queue']) {
    let sent = false;
    const seen = [];
    const { dir, workspace } = await setup(t, hooks);
    const runtime = new Runtime({ dataDir: path.join(dir, 'data'), startScheduler: false, providers: new Map([['a', { id: 'a', kind: 'scripted', available: true, async close() {}, async turn(context) {
      seen.push(JSON.stringify(context));
      if (!sent) { sent = true; await runtime.submitMessage(id, 'fine to send', undefined, mode); await runtime.submitMessage(id, 'password: hunter2', undefined, mode); }
      return done;
    } }]]) });
    t.after(() => runtime.close());
    const { id } = await runtime.createTask({ objective: 'hello', workspace, workspaceKind: 'conversation', workspaceMode: 'live', providers: ['a'], acceptance: { mode: 'owner' } });
    await runtime.run(id);
    assert.equal(runtime.getTask(id).blocker?.code, 'HOOK_BLOCKED', mode);
    assert.equal(runtime.getTask(id).pendingMessages.length > 0, true, mode);
    assert.doesNotMatch(seen.join(''), /hunter2/, mode);
  }
});

test('a matcher can list several tools', () => {
  const match = (tool, name) => matchHooks([{ tool }], name, {}).length === 1;
  assert.deepEqual([match('repo.write|repo.patch', 'repo.patch'), match('repo.write | process.*', 'process.run'), match('repo.write|repo.patch', 'repo.read')], [true, true, false]);
});

test('Claude Code timeouts are read as seconds', options, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-hook-')));
  t.after(async () => { await fs.rm(file, { force: true }); await fs.rm(dir, { recursive: true, force: true }); });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'true', timeout: 9 }, { type: 'command', command: 'true', timeout: 600 }, { type: 'command', command: 'true' }] }] } }), { mode: 0o600 });
  assert.deepEqual((await discoverHooks({ workspace: dir })).PreToolUse.map(hook => hook.timeoutMs), [9000, 15000, 5000]);
});
