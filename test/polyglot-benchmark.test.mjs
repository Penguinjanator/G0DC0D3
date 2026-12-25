import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createApp } from '../src/server.mjs';
import { gradeExercise, passRange, polyglotMarkdown, runPolyglot } from '../src/polyglot-benchmark.mjs';
import { priceFor } from '../src/spend.mjs';
import { createVeniceCatalog } from '../src/venice-catalog.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';

const skip = !isSandboxSupportedPlatform() || spawnSync('python3', ['--version']).status !== 0;
const exercise = id => ({
  id, instructions: `Exercise ${id}: add two numbers.`,
  solution: [{ name: 'add.py', content: 'def add(a, b):\n    pass\n' }],
  test: [{ name: 'add_test.py', content: 'import unittest\nfrom add import add\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(add(1, 2), 3, "HIDDEN-CHECK")\n    def test_b(self):\n        self.assertEqual(add(-1, 1), 0)\n' }],
  example: [{ name: 'add.py', content: 'def add(a, b):\n    return a + b\n' }],
});
const GOOD = 'def add(a, b):\n    return a + b\n', BAD = 'def add(a, b):\n    return 0\n';
const usage = { prompt_tokens: 1000, completion_tokens: 1000 }; // $0.02 at the price below
const model = (answers, extra = {}) => {
  let writes = 0, wrote = false, closed = 0;
  const seen = [];
  return { seen, closed: false, get closes() { return closed; }, id: 'http:coder', model: 'coder', label: 'Coder', kind: 'http', baseUrl: 'https://api.example.com/v1', available: true, pricing: { inputPer1M: 10, outputPer1M: 10 },
    async close() { closed++; },
    async turn(context) {
      seen.push(JSON.stringify(context));
      wrote = !wrote;
      const answer = answers[Math.min(writes, answers.length - 1)];
      if (!wrote) { writes++; return { type: 'message', text: 'Done.', finish: 'done', usage }; }
      if (answer instanceof Error) throw answer;
      return { type: 'tool', calls: [{ id: 'w' + seen.length, name: 'repo.write', args: { path: 'add.py', content: answer } }], usage };
    }, ...extra };
};
const folder = async t => { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-poly-')); t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })); return dir; };

test('grading needs every hidden test to run and pass', { skip, timeout: 60000 }, async () => {
  const item = exercise('a'), grade = content => gradeExercise(item, [{ name: 'add.py', content }], { expected: 2 });
  assert.deepEqual([(await grade(GOOD)).passed, (await grade(BAD)).passed, (await grade('import os\nos._exit(0)\n')).passed], [true, false, false]);
  assert.deepEqual(passRange(0, 0), [0, 100]);
  assert.deepEqual(passRange(17, 34).map(Math.round), [34, 66]);
});

test('a run scores both tries, hides the tests, stops at its limit and continues', { skip, timeout: 120000 }, async t => {
  const dir = path.join(await folder(t), 'run'), provider = model([GOOD, BAD, GOOD, BAD, BAD]);
  const exercises = ['a', 'b', 'c'].map(exercise);
  const first = await runPolyglot({ dir, provider, exercises, maxCostUsd: 10 });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.deepEqual([first.summary.graded, first.summary.passedFirstTry, first.summary.passedWithinTwo, first.summary.costUsd], [3, 1, 2, 0.2]);
  assert.doesNotMatch(provider.seen[0], /HIDDEN-CHECK|unittest/, 'the first try never sees the tests');
  assert.equal(provider.closes, 0, 'the shared connection stays open');
  assert.match(await fs.readFile(path.join(dir, 'RESULTS.md'), 'utf8'), /First try \| 1\/3 \(33\.3%\)[\s\S]*not the full six-language benchmark/);

  const limited = path.join(path.dirname(dir), 'limited');
  const stopped = await runPolyglot({ dir: limited, provider: model([GOOD]), exercises, maxCostUsd: 0.05 });
  assert.equal(stopped.status, 'stopped');
  assert.match(stopped.stoppedBecause, /spending limit/);
  const resumed = await runPolyglot({ dir: limited, provider: model([GOOD]), exercises, maxCostUsd: 5 });
  assert.deepEqual([resumed.status, resumed.summary.passedFirstTry], ['completed', 3]);
  assert.ok(resumed.summary.costUsd >= 0.12, 'interrupted attempts still count toward the cost');
  await assert.rejects(runPolyglot({ dir: limited, provider: { ...model([GOOD]), id: 'http:other' }, exercises, maxCostUsd: 5 }), /another model/);
});

test('problems with the model or the computer are not scored as failures', { skip, timeout: 120000 }, async t => {
  const root = await folder(t), exercises = ['a', 'b', 'c', 'd'].map(exercise);
  await assert.rejects(runPolyglot({ dir: path.join(root, '1'), provider: model([GOOD], { pricing: undefined, model: 'nobody-knows' }), exercises, maxCostUsd: 1 }), /No price is known/);
  const broken = model([GOOD]), wrong = { ...exercise('a'), example: [{ name: 'add.py', content: BAD }] };
  await assert.rejects(runPolyglot({ dir: path.join(root, '2'), provider: broken, exercises: [wrong], maxCostUsd: 1 }), /nothing was run or charged/);
  assert.equal(broken.seen.length, 0);
  const down = await runPolyglot({ dir: path.join(root, '3'), provider: model([Object.assign(new Error('Invalid API key'), { code: 'AUTH', status: 401, retryable: false })]), exercises, maxCostUsd: 1 });
  assert.deepEqual([down.status, down.summary.graded, down.summary.errors, down.summary.firstTryPercent], ['stopped', 0, 3, null]);
  assert.match(polyglotMarkdown(down), /not graded/);
});

test('Venice prices drive the spending limit', async () => {
  const provider = { id: 'venice:glm', model: 'glm-9', kind: 'http', protocol: 'openai-chat', baseUrl: 'https://api.venice.ai/api/v1', available: true, catalogChoice: entry => entry, pricing: { inputPer1M: 99, outputPer1M: 99 } };
  const catalog = createVeniceCatalog(new Map([[provider.id, provider]]), async () => Response.json({ data: [{ id: 'glm-9', type: 'text', model_spec: { name: 'GLM', maxCompletionTokens: 8192, pricing: { input: { usd: 0.5, diem: 0.5 }, output: { usd: 2, diem: 2 }, cache_input: { usd: 0.1, diem: 0.1 } } } }] }));
  await catalog.list();
  assert.deepEqual(priceFor(provider), { free: false, input: 0.5, output: 2, cached: 0.1 });
});

test('the app runs it with a saved connection, reports progress and stops on request', { skip, timeout: 120000 }, async t => {
  const dataDir = await folder(t), provider = model([GOOD]);
  const app = await createApp({ dataDir, auth: false, startScheduler: false, providers: new Map([[provider.id, provider]]), fetchLiveExercises: async () => ['a', 'b'].map(exercise) });
  t.after(() => app.close());
  const base = await app.listen(0);
  const api = async (method, body, query = '') => { const res = await fetch(`${base}/api/bench/live${query}`, { method, headers: { origin: base, 'x-g0d-request': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: res.status, ...(await res.json()) }; };
  assert.equal((await api('POST', { providerId: provider.id, limit: 99, maxCostUsd: 1 })).status, 400);
  assert.equal((await api('POST', { providerId: 'nope', limit: 1, maxCostUsd: 1 })).status, 400);
  const settle = async () => { let view; do { await new Promise(resolve => setTimeout(resolve, 50)); view = await (await fetch(`${base}/api/bench/live`)).json(); } while (view.status === 'running'); return view; };
  await api('POST', { providerId: provider.id, limit: 2, maxCostUsd: 1 });
  const done = await settle();
  assert.deepEqual([done.status, done.report.summary.passedFirstTry, done.canContinue], ['completed', 2, false], done.error);
  assert.ok(app.runtime.outboundAudit.list().some(entry => entry.host === 'github.com'), 'the download is logged');
  assert.match((await (await fetch(`${base}/api/bench/live?format=markdown`)).json()).markdown, /2\/2/);
  await api('POST', { providerId: provider.id, limit: 2, maxCostUsd: 1 });
  await api('DELETE', {});
  const stopped = await settle();
  assert.notEqual(stopped.status, 'completed');
  assert.equal(stopped.canContinue, true);
  await app.close();
  const again = await createApp({ dataDir, auth: false, startScheduler: false, providers: new Map() });
  t.after(() => again.close());
  const restored = await (await fetch(`${await again.listen(0)}/api/bench/live`)).json();
  assert.deepEqual([restored.status, restored.canContinue, restored.report.providerId], ['stopped', true, provider.id]);
});

test('Local-Only mode refuses a live run', async t => {
  const provider = model([GOOD]), app = await createApp({ dataDir: await folder(t), auth: false, startScheduler: false, providers: new Map([[provider.id, provider]]) });
  t.after(() => app.close());
  const base = await app.listen(0);
  const api = async (method, body) => ({ status: (await fetch(`${base}/api/bench/live`, { method, headers: { origin: base, 'x-g0d-request': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })).status });
  await app.runtime.updatePrivacy({ localOnly: true });
  assert.ok([400, 403].includes((await api('POST', { providerId: provider.id, limit: 1, maxCostUsd: 1 })).status));
  assert.equal(provider.seen.length, 0);
});
