import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeCompletionLedger, deriveTaskStatusView } from '../src/completion-ledger.mjs';
import { safeWebSearch } from '../src/web-fetch.mjs';
import { Runtime } from '../src/runtime.mjs';
import { snapshotWorkspace } from '../src/broker.mjs';
import { readRepositoryCommit } from '../src/version.mjs';

const hash = 'a'.repeat(64);
const snapshot = { snapshotHash: hash, files: [{ path: 'report.json', sha256: hash }] };
const base = { objective: 'Create report.json and run tests', contractVersion: 1, initialSnapshot: { files: [] } };
const op = (name, args = {}, result = {}) => ({ id: name, name, args, result, status: 'succeeded' });
const write = op('repo.write', { path: 'report.json' }, { path: 'report.json', sha256: hash });
const check = { name: 'unit tests', command: 'node --test' };
const verifiedTask = () => ({ ...base, checks: [check], checksContractVersion: 1, verification: {
  contractVersion: 1, snapshotHash: hash, status: 'pass', checks: [{ ...check, status: 'pass', exitCode: 0 }],
} });
const ids = ledger => ledger.completedRequirements.map(item => item.id);

test('file credit uses current observed paths and hashes, not historical writes', () => {
  const first = computeCompletionLedger(base, [], [write], { snapshot });
  assert.ok(ids(first).includes('report.json'));
  assert.equal(first.evidence[0].sha256, hash);
  const deletion = op('repo.delete', { path: 'report.json' });
  assert.ok(!ids(computeCompletionLedger(base, [], [write, deletion], { snapshot: { snapshotHash: 'b'.repeat(64), files: [] } })).includes('report.json'));
  assert.ok(!ids(computeCompletionLedger(base, [], [write], { snapshot: { snapshotHash: hash, files: [{ path: 'other/report.json', sha256: hash }] } })).includes('report.json'));
});

test('renamed files and shell deletion do not retain delivery credit', () => {
  const moved = computeCompletionLedger(base, [], [write, op('repo.move', { from: 'report.json', to: 'old.json' })], {
    snapshot: { snapshotHash: hash, files: [{ path: 'old.json', sha256: hash }] },
  });
  assert.ok(!ids(moved).includes('report.json'));
  assert.equal(moved.writtenFileCount, 1);
  const shellDeleted = computeCompletionLedger(base, [], [write, op('process.run', { command: 'rm report.json' }, { exitCode: 0 })], { snapshot: { snapshotHash: hash, files: [] } });
  assert.equal(shellDeleted.writtenFileCount, 0);
});

test('shell-created files count only when a changed artifact was observed', () => {
  const result = computeCompletionLedger(base, [], [op('process.run', { command: 'node build.mjs' }, { exitCode: 0 })], { snapshot });
  assert.ok(ids(result).includes('report.json'));
  const unchanged = computeCompletionLedger({ ...base, initialSnapshot: snapshot }, [], [], { snapshot });
  assert.ok(!ids(unchanged).includes('report.json'));
});

test('cached observations survive serialization but expire after operations or requirements change', () => {
  const task = { ...base, completionLedger: computeCompletionLedger(base, [], [write], { snapshot }) };
  const restored = JSON.parse(JSON.stringify(task));
  assert.ok(ids(deriveTaskStatusView(restored, { operations: [write] }).completionLedger).includes('report.json'));
  assert.ok(!ids(deriveTaskStatusView(restored, { operations: [write, op('repo.delete', { path: 'report.json' })] }).completionLedger).includes('report.json'));
  assert.ok(!ids(deriveTaskStatusView({ ...restored, contractVersion: 2 }, { operations: [write] }).completionLedger).includes('report.json'));
  assert.ok(!ids(deriveTaskStatusView({ ...restored, epoch: 2 }, { operations: [write] }).completionLedger).includes('report.json'));
});

test('unresolved effects cannot receive completion credit', () => {
  const ledger = computeCompletionLedger(verifiedTask(), [], [write, { ...op('process.run'), status: 'outcome_unknown' }], { snapshot });
  assert.deepEqual(ids(ledger), []);
  assert.equal(ledger.passedCheckEval, false);
});

test('echo test and unregistered process success do not establish test coverage', () => {
  for (const command of ['echo test', 'node --test', 'printf pytest', 'true # npm test']) {
    const ledger = computeCompletionLedger(base, [], [op('process.run', { command }, { exitCode: 0 })], { snapshot });
    assert.equal(ledger.passedTestRun, false, command);
  }
});

test('current registered check results satisfy matching requirements', () => {
  const ledger = computeCompletionLedger(verifiedTask(), [], [write], { snapshot });
  assert.deepEqual(ids(ledger), ['report.json', 'check:unit tests', 'executable-tests']);
  assert.equal(ledger.passedTestRun, true);
  assert.equal(ledger.passedCheckEval, true);
});

test('old passes cannot revive failed, cleared, stale or incomplete verification', () => {
  for (const verification of [null, { ...verifiedTask().verification, status: 'fail' },
    { ...verifiedTask().verification, snapshotHash: 'b'.repeat(64) },
    { ...verifiedTask().verification, contractVersion: 2 },
    { ...verifiedTask().verification, contractVersion: undefined },
    { ...verifiedTask().verification, checks: [] },
    { ...verifiedTask().verification, checks: [{ ...check, status: 'pass', exitCode: 0, timedOut: true }] },
  ]) {
    const task = { ...verifiedTask(), verification };
    const ledger = computeCompletionLedger(task, [{ type: 'evaluation.completed', data: { status: 'pass' } }], [op('check.run', {}, { status: 'pass' }), op('check.run', {}, { status: 'fail' })], { snapshot });
    assert.equal(ledger.passedCheckEval, false);
    assert.equal(ledger.passedTestRun, false);
  }
});

test('matching check names do not credit different commands or changed contracts', () => {
  const task = verifiedTask();
  task.verification.checks[0].command = 'echo test';
  const mismatched = computeCompletionLedger(task, [], [], { snapshot });
  assert.ok(!ids(mismatched).includes('check:unit tests'));
  assert.equal(mismatched.passedCheckEval, false);
  task.verification.checks[0].command = check.command;
  task.checksContractVersion = 0;
  assert.equal(computeCompletionLedger(task, [], [], { snapshot }).passedTestRun, false);
  task.checksContractVersion = 1;
  task.checks = [check, { name: 'missing', command: 'node --test missing.mjs' }];
  assert.equal(computeCompletionLedger(task, [], [], { snapshot }).passedCheckEval, false);
});

const htmlResponse = html => new Response(html, { headers: { 'content-type': 'text/html' } });
const search = html => safeWebSearch({ query: 'diagnostic' }, { fetchImpl: async () => htmlResponse(html) });
const resultHtml = '<div class="result"><a class="result__a" href="https://example.com">Robot check documentation</a><div class="result__snippet">No results found is an error message.</div></div>';

test('recognized search results and explicit empty pages remain successful', async () => {
  assert.equal((await search(resultHtml)).results.length, 1);
  for (const html of ['<div class="no-results">No results found</div>', "<div class='result result--no-result'><h1>No results found</h1></div>"]) {
    assert.deepEqual((await search(html)).results, []);
  }
});

test('search challenges, unexpected pages and throttling remain distinct errors', async () => {
  for (const html of ['<title>Robot check</title>', '<form id="challenge-form" action="/anomaly.js"></form>', '<div class="anomaly-modal">Confirm</div>']) {
    await assert.rejects(search(html), { code: 'SEARCH_CHALLENGE' });
  }
  // Text alone may be a quoted query or result snippet; it is not proof of an empty search.
  for (const html of ['', '<html><body>maintenance</body></html>', '<h1>No results found for your query</h1>', '<div class="not-no-results">Unrecognized</div>']) {
    await assert.rejects(search(html), { code: 'SEARCH_UNRECOGNIZED_RESPONSE' });
  }
  await assert.rejects(safeWebSearch({ query: 'test' }, { fetchImpl: async () => new Response('', { status: 429 }) }), { code: 'SEARCH_RATE_LIMITED' });
  await assert.rejects(safeWebSearch({ query: 'test' }, { fetchImpl: async () => new Response('', { status: 503 }) }), { code: 'SEARCH_FAILED' });
});

test('search privacy block performs no request', async () => {
  let calls = 0;
  await assert.rejects(safeWebSearch({ query: 'test' }, { privacy: { localOnly: true }, fetchImpl: async () => { calls++; return htmlResponse(resultHtml); } }), { code: 'PRIVACY_LOCAL_ONLY' });
  assert.equal(calls, 0);
});

test('Runtime final verification and persisted status agree after restart', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'godcode-ledger-')));
  const workspace = path.join(dir, 'workspace');
  await mkdir(workspace);
  let runtime;
  t.after(async () => { await runtime?.close(); await rm(dir, { recursive: true, force: true }); });
  let turns = 0;
  const provider = { id: 'offline', label: 'Offline', kind: 'test', async turn() {
    if (turns++ === 0) return { type: 'tool', calls: [{ id: 'write', name: 'repo.write', args: { path: 'report.json', content: '{"ok":true}', expectedHash: null } }] };
    return { type: 'message', text: 'Report ready.', finish: 'done' };
  } };
  const providers = new Map([['offline', provider]]);
  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers, evaluator: async task => {
    const current = await snapshotWorkspace(task.workspace);
    return { status: 'pass', snapshotHash: current.snapshotHash, checks: [{ name: 'report', status: 'pass' }] };
  } });
  const task = await runtime.createTask({ objective: 'Create report.json', workspace, providers: ['offline'], policy: { maxCalls: 5 } });
  await runtime.run(task.id);
  const done = runtime.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.verification.contractVersion, 1);
  assert.equal(done.completionLedger.passedCheckEval, true);
  assert.ok(ids(done.completionLedger).includes('report.json'));
  assert.equal((await runtime.contextForTask(task.id)).task.completionLedger, undefined, 'UI evidence cache must not consume model context');
  await runtime.close();
  runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers });
  const restored = runtime.getTask(task.id);
  const view = deriveTaskStatusView(restored, { operations: runtime.getOperations(task.id), events: runtime.getRecentEvents(task.id, 120) });
  assert.equal(view.completionLedger.passedCheckEval, true);
  assert.ok(ids(view.completionLedger).includes('report.json'));
});

test('build identity resolves normal, detached, shared loose and packed worktree refs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'godcode-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  await mkdir(path.join(repo, '.git/refs/heads'), { recursive: true });
  await writeFile(path.join(repo, '.git/HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(repo, '.git/refs/heads/main'), hash.slice(0, 40));
  assert.equal(readRepositoryCommit(repo), hash.slice(0, 12));
  const worktree = path.join(dir, 'worktree');
  await mkdir(worktree);
  const admin = path.join(repo, '.git/worktrees/w');
  await mkdir(admin, { recursive: true });
  await writeFile(path.join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/w\n');
  await writeFile(path.join(admin, 'commondir'), '../..\n');
  await writeFile(path.join(admin, 'HEAD'), 'ref: refs/heads/main\n');
  assert.equal(readRepositoryCommit(worktree), hash.slice(0, 12));
  await rm(path.join(repo, '.git/refs/heads/main'));
  await writeFile(path.join(repo, '.git/packed-refs'), `${'b'.repeat(40)} refs/heads/main\n`);
  assert.equal(readRepositoryCommit(worktree), 'b'.repeat(12));
  await writeFile(path.join(admin, 'HEAD'), 'c'.repeat(40));
  assert.equal(readRepositoryCommit(worktree), 'c'.repeat(12));
  await writeFile(path.join(admin, 'HEAD'), 'ref: refs/heads/révision\n');
  await writeFile(path.join(repo, '.git/refs/heads/révision'), 'd'.repeat(40));
  assert.equal(readRepositoryCommit(worktree), 'd'.repeat(12));
  assert.equal(readRepositoryCommit(path.join(dir, 'missing')), 'unknown');
});

test('an oversized search response cannot become a successful partial result', async () => {
  await assert.rejects(search(resultHtml + ' '.repeat(3 * 1024 * 1024)), { code: 'SEARCH_RESPONSE_TRUNCATED' });
});
