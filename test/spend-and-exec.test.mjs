import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Runtime } from '../src/runtime.mjs';
import { chargeTask, priceFor, costOf, spendBlocker } from '../src/spend.mjs';
import { runExec } from '../src/cli-exec.mjs';
import { normalizePolicy } from '../src/context-builder.mjs';

const price = { inputPer1M: 10, outputPer1M: 100, cachedInputPer1M: 1 };
const usage = { prompt_tokens: 100_000, completion_tokens: 10_000 }; // $1 + $1
const paid = (turns, extra = {}) => {
  const seen = [];
  return { seen, id: 'http:paid', model: 'made-up-model', label: 'Paid', kind: 'http', baseUrl: 'https://api.example.com/v1', available: true, pricing: price, async close() {}, async turn(context) { seen.push(context); return structuredClone(turns[Math.min(seen.length, turns.length) - 1]); }, ...extra };
};
async function setup(t, provider) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-exec-'))), workspace = path.join(dir, 'w');
  await fs.mkdir(workspace);
  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await runtime.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return { dir, workspace, runtime };
}

test('costs follow each provider\'s accounting, and unknown is never free', () => {
  const rate = { free: false, input: 10, output: 100, cached: 1 };
  assert.equal(costOf(usage, rate), 2);
  assert.equal(costOf({ prompt_tokens: 100_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 100_000 } }, rate), 0.1);
  assert.equal(costOf({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0 }, rate), null);
  assert.equal(costOf({ input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 100_000 }, rate), 2.35);
  assert.equal(costOf({ ...usage, cost: 0.5 }, rate), 0.5, 'a reported charge beats an estimate');
  assert.deepEqual([costOf(null, rate), costOf(usage, null), costOf(null, { ...rate, free: true })], [null, null, 0]);
  assert.equal(priceFor({ id: 'http:x', kind: 'http', model: 'nobody-knows', baseUrl: 'https://api.example.com' }), null);
  assert.equal(priceFor({ id: 'c', kind: 'claude', model: 'x' }).free, true);
  assert.equal(spendBlocker({ policy: {} }, [null]), null);
  for (const bad of [0, -1, 'x', NaN, 20000]) assert.throws(() => normalizePolicy({ maxCostUsd: bad }), { code: 'INVALID_POLICY' });
  assert.equal(normalizePolicy({}).maxCostUsd, null);
});

test('a task pauses at its spending limit, continues when raised, and refuses an unpriced model', async t => {
  const read = i => ({ type: 'tool', calls: [{ id: 'c' + i, name: 'repo.read', args: { path: `f${i}.txt` } }], usage });
  const provider = paid([read(1), read(2), read(3), { type: 'message', text: 'done', finish: 'done', usage }]);
  const { runtime, workspace } = await setup(t, provider);
  for (const i of [1, 2, 3]) await fs.writeFile(path.join(workspace, `f${i}.txt`), 'x' + i);
  const task = await runtime.createTask({ objective: 'read', workspace, workspaceKind: 'conversation', providers: [provider.id], acceptance: { mode: 'owner' }, policy: { maxCostUsd: 3 } });
  let result = await runtime.run(task.id);
  assert.deepEqual([result.status, result.blocker.code, result.spend.usd, provider.seen.length], ['paused_budget', 'COST_LIMIT', 4, 2]);
  runtime.resume(task.id); result = await runtime.run(task.id);
  assert.deepEqual([result.blocker.code, provider.seen.length], ['COST_LIMIT', 2], 'resuming alone does not spend more');
  runtime.updatePolicy(task.id, { maxCostUsd: 50 });
  runtime.resume(task.id); result = await runtime.run(task.id);
  assert.equal(result.spend.usd, 8);
  provider.pricing = null;
  await runtime.submitMessage(task.id, 'again'); result = await runtime.run(task.id);
  assert.deepEqual([result.blocker.code, provider.seen.length], ['COST_UNKNOWN', 4]);
});

function sink() { let text = ''; return { write: chunk => { text += chunk; return true; }, get text() { return text; } }; }
test('exec prints only the answer, streams JSON events, and reports why it stopped', async t => {
  const write = { type: 'tool', calls: [{ id: 'w', name: 'repo.write', args: { path: 'new.txt', content: 'hi\n' } }], usage };
  const done = { type: 'message', text: 'All set.', finish: 'done', usage };
  const start = async (turns, options = {}) => {
    const provider = paid(turns), { runtime, dir } = await setup(t, provider), source = path.join(dir, 'src');
    await fs.mkdir(source); await fs.writeFile(path.join(source, 'a.txt'), 'a\n');
    const stdout = sink(), stderr = sink();
    const code = await runExec({ runtime, providers: runtime.providers, dataDir: path.join(dir, 'data'), prompt: 'go', policy: {}, stdout, stderr, ...options, ...(options.repo ? { sourcePath: source } : {}), ...(options.patch ? { patchFile: path.join(dir, 'out.patch') } : {}) });
    return { code, out: stdout.text, err: stderr.text, events: options.json ? stdout.text.trim().split('\n').map(line => JSON.parse(line)) : [], dir, source, provider };
  };
  const plain = await start([done]);
  assert.deepEqual([plain.code, plain.out], [0, 'All set.\n'], plain.err);
  const json = await start([write, done], { json: true, repo: true, patch: true });
  assert.equal(json.code, 0);
  assert.equal(json.events[0].type, 'task.started');
  assert.ok(json.events.some(event => event.type === 'tool.completed' && event.name === 'repo.write' && event.ok));
  const result = json.events.at(-1);
  assert.deepEqual([result.type, result.outcome, result.text, result.estimatedCostUsd], ['result', 'finished', 'All set.', 4]);
  assert.match(await fs.readFile(result.patchFile, 'utf8'), /\+hi/);
  await assert.rejects(fs.access(path.join(json.source, 'new.txt')), 'the original folder is untouched');
  const capped = await start([write, done], { json: true, policy: { maxCostUsd: 1 } });
  assert.deepEqual([capped.code, capped.events.at(-1).outcome], [4, 'budget_reached']);
  const remove = { type: 'tool', calls: [{ id: 'd', name: 'repo.delete', args: { path: 'a.txt' } }], usage };
  const asked = await start([remove, done], { repo: true });
  assert.equal(asked.code, 3);
  assert.match(asked.err, /Needs approval: repo\.delete a\.txt/);
  const denied = await start([remove, done], { repo: true, json: true, onApproval: 'deny' });
  assert.deepEqual([denied.code, denied.events.at(-1).approvalsDenied, denied.events.at(-1).text], [0, 1, 'All set.']);
  assert.equal((await start([done], { prompt: ' ' })).code, 2);
  assert.equal((await start([done], { providerIds: ['nope'] })).code, 2);
});

test('the godmode command works end to end against a model server, and its patch applies', { timeout: 60000 }, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-bin-'))), source = path.join(dir, 'src');
  await fs.mkdir(source); await fs.writeFile(path.join(source, 'a.txt'), 'a\n');
  const git = (...args) => promisify(execFile)('git', args, { cwd: source });
  await git('init', '-q');
  await git('config', 'core.autocrlf', 'false'); // Keep this synthetic repository's LF bytes on every OS.
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    if (req.method !== 'POST') { res.writeHead(404).end(); return; }
    const body = JSON.parse(text); requests.push(body);
    const tool = body.tools?.map(row => row.function?.name).find(name => /repo.*write/.test(name));
    const message = requests.length === 1 && tool
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: tool, arguments: JSON.stringify({ path: 'new.txt', content: 'hi\n' }) } }] }
      : { role: 'assistant', content: 'Wrote new.txt.' };
    const finish = message.tool_calls ? 'tool_calls' : 'stop', usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: finish }], usage })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = message.tool_calls ? { ...message, tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) } : message;
    res.end([{ choices: [{ index: 0, delta }] }, { choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }].map(row => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const bin = fileURLToPath(new URL('../bin/godmode.mjs', import.meta.url)), patch = path.join(dir, 'out.patch');
  const run = (args, input) => new Promise(resolve => {
    const child = execFile(process.execPath, ['--no-warnings', bin, 'exec', '--data', path.join(dir, 'data'), ...args], {
      cwd: source, env: { ...process.env, G0D_LOCAL_URL: `http://127.0.0.1:${server.address().port}/v1`, G0D_LOCAL_MODEL: 'tiny' },
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    child.stdin.end(input);
  });
  const result = await run(['--json', '--providers', 'local', '--patch', patch, '-'], 'add a file\n');
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([result.code, events.at(-1).outcome, events.at(-1).text, events.at(-1).estimatedCostUsd], [0, 'finished', 'Wrote new.txt.', 0], result.stderr);
  assert.match(JSON.stringify(requests[0]), /add a file/);
  await assert.rejects(fs.access(path.join(source, 'new.txt')), 'the repository itself is untouched');
  await git('apply', patch);
  assert.equal(await fs.readFile(path.join(source, 'new.txt'), 'utf8'), 'hi\n');
  assert.equal((await run(['--providers', 'local'], '')).code, 2);
  const early = await new Promise(resolve => {
    const child = execFile(process.execPath, ['--no-warnings', bin, 'exec', '--data', path.join(dir, 'data'), '--json', '--providers', 'local', 'hello'], {
      cwd: source, env: { ...process.env, G0D_LOCAL_URL: `http://127.0.0.1:${server.address().port}/v1`, G0D_LOCAL_MODEL: 'tiny' },
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stderr }));
    child.stdout.once('data', () => child.stdout.destroy());
  });
  assert.deepEqual(early, { code: 141, stderr: '' }, 'a closed pipe ends the run quietly');
});

test('a provider that stops reporting usage cannot run past the limit', () => {
  const quiet = paid([]), other = { ...paid([]), id: 'http:other' }, task = { policy: { maxCostUsd: 5 } };
  chargeTask(task, quiet, { type: 'error' });
  assert.equal(task.spend, undefined, 'a failed request is not a paid reply');
  chargeTask(task, quiet, { type: 'final', text: 'hi' });
  assert.equal(spendBlocker(task, [quiet]).code, 'COST_UNKNOWN');
  assert.equal(spendBlocker(task, [other]), null, 'another model may continue');
  chargeTask(task, quiet, { type: 'final', text: 'hi', usage });
  assert.equal(spendBlocker(task, [quiet]), null);
});
