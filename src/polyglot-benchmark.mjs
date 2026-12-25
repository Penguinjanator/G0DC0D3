// @ts-check
// A live coding benchmark: the Python exercises of Aider's public Polyglot set.
// The agent gets the instructions and the stub, never the tests. Its solution is
// graded in a fresh folder with the original tests, inside the offline sandbox.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Runtime } from './runtime.mjs';
import { runCommand } from './runner.mjs';
import { validateCandidateDirectory } from './workspace-grants.mjs';
import { priceFor } from './spend.mjs';
import { turnFinished } from './runtime-helpers.mjs';
import { createImportedTask } from './workspaces.mjs';
import { APP_COMMIT, APP_VERSION } from './version.mjs';

export const POLYGLOT_REPO = 'https://github.com/Aider-AI/polyglot-benchmark';
export const POLYGLOT_COMMIT = '7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f';
const EXERCISES = 'python/exercises/practice';
const EXERCISE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_DENIALS = 5;

const git = (/** @type {string[]} */ args, /** @type {string} */ cwd, /** @type {AbortSignal | undefined} */ signal) =>
  promisify(execFile)('git', args, { cwd, signal, timeout: 180000, maxBuffer: 1 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

/** Download the exact pinned commit once. @param {string} dir @param {AbortSignal} [signal] */
export async function fetchPolyglot(dir, signal) {
  const head = async () => (await git(['rev-parse', 'HEAD'], dir, signal)).stdout.trim();
  try { await fs.access(path.join(dir, '.git')); if (await head() === POLYGLOT_COMMIT) return dir; } catch {}
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  try {
    await git(['init', '-q'], dir, signal);
    await git(['fetch', '-q', '--depth', '1', POLYGLOT_REPO, POLYGLOT_COMMIT], dir, signal);
    await git(['checkout', '-q', POLYGLOT_COMMIT], dir, signal);
  } catch (cause) {
    await fs.rm(dir, { recursive: true, force: true });
    throw new Error(`Could not download the exercises from GitHub. ${/** @type {any} */ (cause)?.code === 'ENOENT' ? 'Git is not installed.' : 'Check your connection and try again.'}`);
  }
  return dir;
}

/** @param {string} root */
export async function loadExercises(root) {
  const base = path.join(root, EXERCISES), exercises = [];
  for (const id of (await fs.readdir(base)).sort()) {
    const folder = path.join(base, id), read = (/** @type {string} */ name) => fs.readFile(path.join(folder, name), 'utf8').catch(() => '');
    let files;
    try { files = JSON.parse(await read('.meta/config.json')).files; } catch { continue; }
    const text = [await read('.docs/introduction.md'), await read('.docs/instructions.md'), await read('.docs/instructions.append.md')].filter(Boolean).join('\n\n');
    const load = async (/** @type {string[]} */ names) => Promise.all(names.map(async name => ({ name, content: await read(name) })));
    const [solution, test, example] = [await load(files.solution), await load(files.test), await load(files.example)];
    exercises.push({ id, instructions: text, solution, test, example: solution.length === 1 && example.length === 1 ? [{ name: solution[0].name, content: example[0].content }] : [] });
  }
  if (!exercises.length) throw new Error('No Python exercises were found in the benchmark set.');
  return exercises;
}

// AppContainer intentionally has no host PATH. Only the offline grader gets
// read-only access to a full CPython runtime, never the caller's other tools.
async function windowsGrader() {
  for (const dir of (process.env.PATH || '').split(';')) {
    if (!/^[a-z]:[\\/]/i.test(dir) || !/(?:^|[\\/])Python(?:3[\d.]*)?(?:[\\/]|$)/i.test(dir)) continue;
    try {
      const root = (await validateCandidateDirectory(dir)).path;
      const names = (await fs.readdir(root, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name);
      if (!names.includes('python.exe') || !names.some(name => /^python3\d+t?\.dll$/i.test(name))) continue;
      await fs.access(path.join(root, 'Lib', 'unittest', '__init__.py'));
      await fs.access(path.join(root, 'DLLs'));
      return root;
    } catch { /* Not a complete local CPython installation. */ }
  }
  throw new Error('The offline grader needs a Python 3 installation on PATH with Lib and DLLs.');
}

// Granting AppContainer access to a host Lib tree also walks every installed
// package. Stage just the standard library once per run, outside all solutions.
/** @template T @param {(python: null | {directExe: string, extraDirectories: any[]}) => Promise<T>} run */
async function withGrader(run) {
  if (process.platform !== 'win32') return run(null);
  const root = await windowsGrader();
  const stage = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-python-')));
  try {
    await fs.cp(root, stage, { recursive: true, filter: async source => {
      if (source === root) return true;
      const relative = path.relative(root, source);
      const stat = await fs.lstat(source);
      if (stat.isSymbolicLink()) return false;
      if (!relative.includes(path.sep)) return /^(Lib|DLLs|python\.exe|python3[\dt]*\.dll|vcruntime140(?:_1)?\.dll)$/i.test(relative);
      if (stat.isDirectory()) return !/^(site-packages|__pycache__|test|tests|idlelib|ensurepip)$/i.test(path.basename(source));
      return stat.isFile() && /\.(py|pyd|dll)$/i.test(source);
    } });
    const grant = await validateCandidateDirectory(stage);
    return await run({ directExe: path.join(stage, 'python.exe'), extraDirectories: [{ ...grant, access: 'ro' }] });
  } finally { await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 }); }
}

/**
 * Run the original tests against a solution in a new folder. An exit code alone is
 * not proof: a solution could end the process early, so the full test count must be reported.
 * @param {any} exercise @param {Array<{ name: string, content: string }>} solution @param {{ expected?: number, signal?: AbortSignal }} [options]
 */
export async function gradeExercise(exercise, solution, options = {}) {
  return withGrader(python => gradeSolution(python, exercise, solution, options));
}

/** @param {any} python @param {any} exercise @param {Array<{name: string, content: string}>} solution @param {{expected?: number, signal?: AbortSignal}} [options] */
async function gradeSolution(python, exercise, solution, { expected = 0, signal } = {}) {
  const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-grade-')));
  try {
    for (const file of [...solution, ...exercise.test]) await fs.writeFile(path.join(workspace, path.basename(file.name)), file.content);
    const modules = exercise.test.map((/** @type {any} */ file) => path.basename(file.name)).filter((/** @type {string} */ name) => name.endsWith('_test.py')).map((/** @type {string} */ name) => name.slice(0, -3));
    const result = await runCommand({
      workspace, extraDirectories: python?.extraDirectories, execution: { enabled: true, network: false, timeoutMs: 60000 },
    }, { command: `python3 -B -m unittest ${modules.join(' ')}`, timeoutMs: 60000 }, {
      readOnly: true, authenticateGh: false, signal,
      ...(python && { directExe: python.directExe, readFiles: [python.directExe], directArgs: ['-E', '-S', '-B', '-X', 'utf8', '-m', 'unittest', ...modules] }),
    });
    const output = String(result.stderr || '') + String(result.stdout || '');
    const ran = Number(/^Ran (\d+) tests? in /m.exec(output)?.[1] || 0);
    return { passed: result.exitCode === 0 && !result.timedOut && /^OK\b/m.test(output) && ran > 0 && (!expected || ran === expected), ran, timedOut: Boolean(result.timedOut), output: output.replaceAll(workspace, '.').slice(-6000) };
  } finally { await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 }); }
}

/** 95% Wilson interval, in percent. @param {number} passed @param {number} total */
export function passRange(passed, total) {
  if (!total) return [0, 100];
  const z = 1.96, p = passed / total, d = 1 + z * z / total, c = p + z * z / (2 * total), m = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)].map(value => Math.round(value * 1000) / 10);
}

/** The same order every time, so a shorter run is a fixed sample rather than the first letters. @param {any[]} exercises */
const mixed = exercises => exercises.map((item, index) => ({ item, key: (index * 13 + 5) % exercises.length })).sort((a, b) => a.key - b.key || a.item.id.localeCompare(b.item.id)).map(row => row.item);

/** @param {any[]} results @param {number} planned @param {number} [uncountedUsd] Cost of interrupted attempts. */
export function summarize(results, planned, uncountedUsd = 0) {
  const count = (/** @type {(row: any) => boolean} */ test) => results.filter(test).length;
  const graded = count(row => !row.error), first = count(row => row.passedAt === 1), either = count(row => row.passedAt > 0);
  return {
    planned, graded, errors: results.length - graded, passedFirstTry: first, passedWithinTwo: either,
    firstTryPercent: graded ? Math.round(first / graded * 1000) / 10 : null, withinTwoPercent: graded ? Math.round(either / graded * 1000) / 10 : null,
    firstTryRange95: passRange(first, graded), withinTwoRange95: passRange(either, graded),
    costUsd: Number(results.reduce((sum, row) => sum + row.costUsd, uncountedUsd).toFixed(4)), calls: results.reduce((sum, row) => sum + row.calls, 0),
  };
}

/** @param {any} report */
export function polyglotMarkdown(report) {
  const { summary: s } = report, cell = (/** @type {any} */ value) => String(value ?? '').replace(/[|\r\n]+/g, ' ');
  return `# Aider Polyglot, Python: ${cell(report.model)} in G0DC0D3

| | Passed | 95% range |
|---|---|---|
| First try | ${s.passedFirstTry}/${s.graded}${s.graded ? ` (${s.firstTryPercent}%)` : ''} | ${s.firstTryRange95.join('–')}% |
| Within two tries | ${s.passedWithinTwo}/${s.graded}${s.graded ? ` (${s.withinTwoPercent}%)` : ''} | ${s.withinTwoRange95.join('–')}% |

- **Status:** ${report.status}${report.stoppedBecause ? `. ${cell(report.stoppedBecause)}` : ''}
- **Graded:** ${s.graded} of ${s.planned} planned${s.errors ? `; ${s.errors} could not be graded and are not counted above` : ''}
- **Estimated cost:** $${s.costUsd} over ${s.calls} model calls
- **G0DC0D3:** ${cell(report.version)} (${cell(report.commit)}), ${cell(report.finishedAt || report.startedAt)}
- **Exercises:** [${POLYGLOT_COMMIT.slice(0, 7)}](${POLYGLOT_REPO}/tree/${POLYGLOT_COMMIT}/${EXERCISES})

This is a self-run result on the Python part of the set, not the full six-language benchmark. The agent could run its own commands offline but never saw the tests. After a failed first try it got the test output once, as in Aider's own benchmark. These are public exercises, so a model may have seen them in training. Do not compare the result with Aider's leaderboard, which covers all six languages.

| Exercise | Result | Calls | Cost | Seconds |
|---|---|---|---|---|
${report.results.map((/** @type {any} */ row) => `| ${cell(row.id)} | ${row.error ? `not graded: ${cell(row.error).slice(0, 160)}` : row.passedAt === 1 ? 'passed' : row.passedAt === 2 ? 'passed on second try' : 'failed'} | ${row.calls} | $${row.costUsd} | ${row.seconds} |`).join('\n')}
`;
}

/**
 * @param {{ dir: string, provider: any, exercises?: any[], limit?: number, maxCostUsd: number, modelCatalog?: any, privacy?: any, outboundSecrets?: any,
 *   signal?: AbortSignal, onProgress?: (report: any) => void, onOutbound?: ((entry: any) => void) | null, exerciseTimeoutMs?: number }} options `dir` keeps the report; a stopped run in it continues.
 */
export async function runPolyglot(options) {
  return withGrader(python => runWithGrader(python, options));
}

/** @param {any} python @param {Parameters<typeof runPolyglot>[0]} options */
async function runWithGrader(python, { dir, provider, exercises, limit = Infinity, maxCostUsd, modelCatalog = null, privacy = null, outboundSecrets = () => [], signal, onProgress = () => {}, onOutbound = null, exerciseTimeoutMs = EXERCISE_TIMEOUT_MS }) {
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0.01) throw new Error('Choose a spending limit of at least $0.01.');
  if (!provider || provider.available === false) throw new Error('This model is not connected.');
  if (provider.directChat || provider.capabilities?.tools === false) throw new Error(`${provider.label || provider.id} cannot use tools, so it cannot edit files. Choose a coding model.`);
  if (!priceFor(provider, modelCatalog)) throw new Error(`No price is known for ${provider.label || provider.id}, so the spending limit cannot be enforced. Choose another model.`);
  await fs.mkdir(dir, { recursive: true });
  const all = exercises || await loadExercises(await fetchPolyglot(path.join(path.dirname(dir), 'polyglot-set'), signal));
  const chosen = mixed(all).slice(0, limit), reportFile = path.join(dir, 'report.json');
  /** @type {any} */
  let report = { benchmark: 'aider-polyglot-python', setCommit: POLYGLOT_COMMIT, providerId: provider.id, model: provider.model || provider.label || provider.id, version: APP_VERSION, commit: APP_COMMIT, maxCostUsd, startedAt: new Date().toISOString(), uncountedUsd: 0, results: [] };
  try {
    const saved = JSON.parse(await fs.readFile(reportFile, 'utf8'));
    if (saved.providerId !== provider.id || saved.setCommit !== POLYGLOT_COMMIT || saved.commit !== APP_COMMIT) throw new Error('This folder holds a run with another model or app version. Choose a new folder.');
    // Attempts that could not be graded run again, but what they cost still counts.
    const keep = (/** @type {any} */ row) => !row.error && chosen.some(item => item.id === row.id);
    report = { ...saved, maxCostUsd, results: saved.results.filter(keep), uncountedUsd: saved.uncountedUsd + saved.results.filter((/** @type {any} */ row) => !keep(row)).reduce((/** @type {number} */ sum, /** @type {any} */ row) => sum + row.costUsd, 0) };
  } catch (cause) { if (/** @type {any} */ (cause)?.code !== 'ENOENT') throw cause; }
  const save = async (/** @type {string} */ status, extra = {}) => {
    delete report.stoppedBecause;
    report = { ...report, status, ...extra, summary: summarize(report.results, chosen.length, report.uncountedUsd) };
    await fs.writeFile(reportFile + '.tmp', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(reportFile + '.tmp', reportFile);
    await fs.writeFile(path.join(dir, 'RESULTS.md'), polyglotMarkdown(report));
    onProgress(report);
  };
  await save('checking', { current: '' });

  // Prove the grader works here before spending anything: reference answers pass, empty stubs fail.
  const expected = new Map(), verified = new Map();
  for (const item of chosen) {
    if (signal?.aborted) { await save('stopped', { stoppedBecause: 'Stopped by you.' }); return report; }
    if (report.results.some((/** @type {any} */ row) => row.id === item.id)) continue;
    // Only identical reference files, stubs and tests can share a preflight in
    // this run. Every model attempt still gets its own fresh sandbox.
    const inputs = JSON.stringify([item.example, item.solution, item.test]);
    if (verified.has(inputs)) { expected.set(item.id, verified.get(inputs)); continue; }
    const good = item.example.length ? await gradeSolution(python, item, item.example, { signal }) : { passed: false, ran: 0, output: 'no reference answer' };
    const empty = await gradeSolution(python, item, item.solution, { signal, expected: good.ran });
    if (!good.passed || empty.passed) throw new Error(`The grader does not work on this computer (${item.id}), so nothing was run or charged. Python 3 is required. ${good.output.trim().split('\n').at(-1) || ''}`.trim());
    verified.set(inputs, good.ran);
    expected.set(item.id, good.ran);
  }

  let stop = '', failures = 0;
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-polyglot-')));
  const runtime = new Runtime({ dataDir: path.join(work, 'data'), providers: new Map([[provider.id, provider]]), startScheduler: false, outboundSecrets });
  /** @type {any} */ (runtime).modelCatalog = modelCatalog;
  if (onOutbound) {
    // The run has its own log. Copy each entry to the app's, so the owner sees every request in one place.
    const record = runtime.outboundAudit.record.bind(runtime.outboundAudit);
    runtime.outboundAudit.record = (/** @type {any} */ entry) => { onOutbound(entry); return record(entry); };
  }
  try {
    if (privacy) await runtime.updatePrivacy(privacy);
    for (const item of chosen) {
      if (report.results.some((/** @type {any} */ row) => row.id === item.id)) continue;
      if (signal?.aborted) { stop = 'Stopped by you.'; break; }
      const left = maxCostUsd - report.summary.costUsd;
      if (left < 0.01) { stop = `Reached the $${maxCostUsd} spending limit.`; break; }
      report.current = item.id;
      onProgress(report);
      const started = Date.now(), row = await attempt(item, left);
      if (signal?.aborted) { report.uncountedUsd += row.costUsd; stop = 'Stopped by you.'; break; }
      report.results.push({ id: item.id, ...row, seconds: Math.round((Date.now() - started) / 1000) });
      await save('running', { current: item.id });
      if (row.blocked === 'COST_LIMIT') { stop = `Reached the $${maxCostUsd} spending limit.`; break; }
      if (row.blocked === 'COST_UNKNOWN') { stop = row.error; break; }
      failures = row.error ? failures + 1 : 0;
      if (failures >= 3) { stop = `Three exercises in a row could not run: ${row.error}`; break; }
    }
  } finally {
    runtime.providers.clear(); // The connection belongs to the caller. Closing the runtime must not close it.
    await runtime.close();
    await fs.rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
  await save(stop ? 'stopped' : 'completed', { current: '', finishedAt: new Date().toISOString(), ...(stop ? { stoppedBecause: stop } : {}) });
  return report;

  /** @param {any} item @param {number} budget */
  async function attempt(item, budget) {
    const source = path.join(work, 'src', item.id), names = item.solution.map((/** @type {any} */ file) => file.name).join(', ');
    await fs.mkdir(source, { recursive: true });
    for (const file of item.solution) await fs.writeFile(path.join(source, path.basename(file.name)), file.content);
    let task = await createImportedTask(runtime, path.join(work, 'data'), {
      title: item.id, sourcePath: source, workspaceMode: 'copy', providerIds: [provider.id], allowScripted: provider.kind === 'scripted', contextMode: 'clean',
      objective: `${item.instructions}\n\n---\n\nImplement this in Python in ${names}. Keep the names of the existing functions and classes, because hidden tests call them. Use only the standard library. Finish without asking questions.`,
      execution: { enabled: true, network: false, timeoutMs: 30000 },
      permissionRules: [...['web.*', 'browser.*', 'mcp.call'].map(tool => ({ action: 'deny', tool, pattern: '*' })), { action: 'allow', tool: 'process.run', pattern: '*' }],
      policy: { maxCalls: 40, maxCostUsd: Math.max(0.01, Math.min(10000, budget)), learning: false },
    });
    const id = task.id, cancel = () => { try { runtime.cancel(id); } catch {} };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; cancel(); }, exerciseTimeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    const settle = async () => {
      let current = await runtime.run(id);
      for (let denied = 0; current.pendingApproval && denied < MAX_DENIALS; denied++) {
        const { id: approvalId, argsHash } = current.pendingApproval;
        runtime.resolveApproval(id, { decision: 'deny', approvalId, argsHash, resume: false });
        runtime.resume(id);
        current = await runtime.run(id);
      }
      return current;
    };
    const solution = () => Promise.all(item.solution.map(async (/** @type {any} */ file) => ({ name: file.name, content: await fs.readFile(path.join(task.workspace, path.basename(file.name)), 'utf8').catch(() => '') })));
    const done = (/** @type {any} */ extra) => ({ passedAt: 0, calls: task.calls || 0, costUsd: Number((task.spend?.usd || 0).toFixed(6)), ...extra });
    try {
      task = await settle();
      for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) return done({ error: 'Stopped.' });
        const code = task.blocker?.code;
        if (['COST_LIMIT', 'COST_UNKNOWN'].includes(code)) return done({ blocked: code, error: task.blocker.message });
        // Out of time or calls is the agent's failure. A model that never answered is not.
        if (!turnFinished(task) && !timedOut && task.status !== 'paused_budget') return done({ error: task.blocker?.message || `The run ended as ${task.status}.` });
        const grade = await gradeSolution(python, item, await solution(), { expected: expected.get(item.id), signal });
        if (grade.passed) return done({ passedAt: attempt });
        if (attempt === 2 || !turnFinished(task)) return done(timedOut ? { note: 'Ran out of time.' } : {});
        await runtime.submitMessage(id, `The hidden tests failed. Fix ${names}. Do not change or guess at the test files.\n\n${grade.output}`);
        task = await settle();
      }
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
  }
}
