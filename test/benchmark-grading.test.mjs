import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import http from 'node:http';
import { missingDeliverables, scoreGrade } from '../bench/grade.mjs';
import { planAttempts, summarizeAttempts } from '../bench/reliability.mjs';
import { createApp } from '../src/server.mjs';

const rubric = ['Correct result', 'Clear explanation'];
const row = (score, index = 0) => ({ criterion: rubric[index], score });

test('autograding rejects missing, duplicate, unknown, malformed and out-of-range scores', () => {
  for (const scores of [[], null, [null, null], [row(5)], [row(4), row(5)], [row(4), row(5, 2)],
    ...[0, 6, 99, 1.5, '4', null].map(n => [row(4), row(n, 1)])]) {
    const grade = scoreGrade(JSON.stringify({ scores, passed: true, overallScore: 99 }), rubric, true);
    assert.equal(grade.passed, null);
    assert.equal(grade.overallScore, null);
  }
  assert.equal(scoreGrade('garbage', rubric, true).passed, null);
  assert.equal(scoreGrade('{"scores":[]}', [], true).passed, null);
});

test('runner recomputes the mean, gates mandatory checks and matches exact workspace paths', () => {
  const raw = JSON.stringify({ scores: [row(3, 1), row(5)], passed: false, overallScore: 99 });
  assert.equal(scoreGrade(raw, rubric, true).overallScore, 4);
  assert.equal(scoreGrade(raw, rubric, true).passed, true);
  assert.equal(scoreGrade(raw, rubric, false).passed, false);
  assert.equal(scoreGrade(JSON.stringify({ scores: [row(3), row(4, 1)], passed: true }), rubric, true).passed, false);
  assert.deepEqual(missingDeliverables(['notes/README.md', 'readme.md'], ['README.md', './notes/README.md']), ['README.md']);
});

test('reliability keeps missing grades, timeouts and partial groups out of complete comparisons', () => {
  const cases = [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }];
  for (const n of [0, 1.2, 6, NaN]) assert.throws(() => planAttempts(cases, n));
  assert.throws(() => planAttempts([{ id: 'slow', budget: { timeoutMs: -1 } }]));
  for (const id of ['ALPHA', 'summary', '']) assert.throws(() => planAttempts([...cases, { id }]));
  const plan = planAttempts(cases, 3);
  const records = plan.slice(0, 8).map(({ item, attempt }, i) => ({
    id: item.id, attempt, durationMs: (i + 1) * 10, recoveries: i === 0 ? 1 : 0,
    status: i === 5 ? 'timed_out' : 'completed',
    hasRequirements: item.id !== 'alpha', requirementsMet: i !== 5,
    grade: { passed: [true, true, true, false, true, null, true, true][i] },
  }));
  const rollup = summarizeAttempts(plan, records);
  assert.deepEqual(rollup.graded, { passed: 6, failed: 1, unknown: 2, completeCases: 2, all: 1, any: 2, mixed: 1 });
  assert.deepEqual(rollup.requirements, { passed: 4, failed: 1, unknown: 4, completeCases: 1, all: 1, any: 1, mixed: 0 });
  assert.deepEqual(rollup.candidateMs, { p50: 40, p95: 80 });
  assert.deepEqual([rollup.planned, rollup.recorded, rollup.remaining, rollup.timedOut, rollup.withRecovery], [9, 8, 1, 1, 1]);
  assert.throws(() => summarizeAttempts(plan, [...records, records[0]]));
});

test('benchmark CLI sends the task to a separate judge and records verification independently', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-grade-'));
  let app;
  t.after(async () => {
    // Windows keeps SQLite files locked until the runtime closes.
    try { await app?.close(); }
    finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  const prompt = 'Explain the contents of WORKSPACE.md in one sentence.';
  const objectives = [];
  const candidateIds = new Set();
  const provider = (id, respond) => ({
    id, label: id, kind: 'http', available: true, directChat: true,
    async turn(context) {
      if (id === 'candidate') candidateIds.add(context.task.id);
      return { type: 'message', text: respond(context.task.objective), finish: 'done' };
    },
  });
  const candidate = provider('candidate', () => 'It is the benchmark workspace.');
  const judge = provider('judge', objective => {
    objectives.push(objective);
    return JSON.stringify({ scores: [row(5), row(5, 1)], overallScore: 99, passed: true });
  });
  const providers = new Map([candidate, judge].map(p => [p.id, p]));
  app = await createApp({ dataDir: path.join(dir, 'runtime'), providers, auth: false, startScheduler: false });
  const url = await app.listen(0);
  const suite = path.join(dir, 'suite.json');
  const base = { prompt, rubric, requiredDeliverables: ['WORKSPACE.md'] };
  await fs.writeFile(suite, JSON.stringify([
    { ...base, id: 'ok', verificationCommands: [`node -e "require('fs').accessSync('WORKSPACE.md')"`] },
    { ...base, id: 'fail', verificationCommands: [`node -e "require('fs').writeFileSync('WORKSPACE.md','changed')"`] },
  ]));
  const run = async (...args) => {
    const output = await fs.mkdtemp(path.join(dir, 'results-'));
    await promisify(execFile)(process.execPath, [
      '--import', './test/helpers/isolated-home.mjs', 'bench/godmode-benchmark.mjs',
      '--url', url, '--suite', suite, '--out-dir', output, '--providers', 'candidate', ...args,
    ], { timeout: 60000 });
    const [report] = await fs.readdir(output);
    const summary = JSON.parse(await fs.readFile(path.join(output, report, 'summary.json'), 'utf8'));
    assert.deepEqual((await fs.readdir(path.join(output, report))).sort(),
      ['summary.json', ...summary.results.map(r => r.file)].sort());
    return summary;
  };
  await assert.rejects(run('--grader', 'candidate'), /outside --providers/);
  const repeated = await run('--limit', '1', '--effort', 'high', '--attempts', '2');
  assert.deepEqual(repeated.results.map(r => [r.attempt, r.effort, r.file]), [[1, 'high', 'ok.1.json'], [2, 'high', 'ok.2.json']]);
  assert.equal(repeated.reliability.requirements.all, 1);
  assert.equal(candidateIds.size, 2, 'each attempt starts a new task');
  assert.equal(repeated.reliability.graded.unknown, 2);
  const [checksOnly] = repeated.results;
  assert.equal(checksOnly.grade.passed, null);
  assert.equal(checksOnly.grade.skipped, true);
  assert.equal(objectives.length, 0);
  const { results, reliability, suiteSha256 } = await run('--grader', 'judge');
  assert.equal(suiteSha256, repeated.suiteSha256);
  assert.equal(reliability.graded.passed, 1);
  assert.equal(reliability.graded.failed, 1);
  assert.equal(objectives.length, 2);
  assert.ok(objectives.every(text => text.includes(prompt)));
  assert.deepEqual(results.map(r => r.grade.passed), [true, false]);
  assert.deepEqual(results.map(r => r.requirementsMet), [true, false]);
  assert.ok(results.every(r => r.graderProvider === 'judge' && r.gradingMs >= 0 && r.grade.overallScore === 5));
});

test('a stalled turn is cancelled, leaves no grade and survives a later API failure in the report', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-stall-'));
  let cancelled = 0, created = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/api/tasks/slow/run') return; // Never send headers.
    if (req.url === '/api/tasks/slow/cancel') cancelled++;
    if (req.url === '/api/tasks' && ++created > 1) res.statusCode = 503;
    res.end(JSON.stringify({ task: { id: 'slow' } }));
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const suite = path.join(dir, 'suite.json');
    await fs.writeFile(suite, JSON.stringify([{ id: 'stall', prompt: 'Wait', requiredDeliverables: ['result.json'], budget: { timeoutMs: 300 } }]));
    await assert.rejects(promisify(execFile)(process.execPath, [
      '--import', './test/helpers/isolated-home.mjs', 'bench/godmode-benchmark.mjs',
      '--url', `http://127.0.0.1:${server.address().port}`, '--suite', suite, '--out-dir', dir,
      '--providers', 'candidate', '--grader', 'judge', '--attempts', '2',
    ], { timeout: 30000 }), /HTTP 503/);
    assert.deepEqual([cancelled, created], [1, 2]);
    const folder = (await fs.readdir(dir)).find(name => name.startsWith('godmode-'));
    const { results, reliability } = JSON.parse(await fs.readFile(path.join(dir, folder, 'summary.json'), 'utf8'));
    assert.deepEqual([reliability.timedOut, reliability.recorded, reliability.remaining], [1, 1, 1]);
    assert.equal(reliability.requirements.failed, 1);
    assert.equal(results[0].grade.passed, null);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('benchmark requires an explicit route before connecting or touching saved credentials', async () => {
  const run = (...args) => promisify(execFile)(process.execPath, [
    '--import', './test/helpers/isolated-home.mjs', 'bench/godmode-benchmark.mjs', ...args,
  ], { timeout: 15000 });
  await assert.rejects(run('--skip-grade'), /Specify at least one candidate with --providers/);
  await assert.rejects(run('--url', 'http://127.0.0.1:1', '--providers', 'candidate', '--use-saved-connections'), /temporary runtime or --url/);
});
