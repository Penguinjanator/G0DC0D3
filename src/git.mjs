import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { falseCommandPath, nullDevicePath, pathsEqual, requireGitBinary } from './win-native.mjs';

const NULL_DEV = nullDevicePath();
const FALSE_CMD = falseCommandPath();
const MAX_OUTPUT = 32768;
const MAX_BUFFER = 4 * 1024 * 1024;
export const SAFE_GIT_FLAGS = [
  '-c', `core.hooksPath=${NULL_DEV}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'core.pager=cat',
  '-c', 'diff.external=',
  '-c', `core.attributesfile=${NULL_DEV}`,
  '-c', `core.sshCommand=${FALSE_CMD}`,
];

export function sanitizedGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return { ...env, ...extra };
}

export async function neutralizeRepoGitConfigFlags(repoRoot) {
  const extra = [];
  if (!repoRoot) return extra;
  const dotGit = path.join(repoRoot, '.git');
  try {
    await fs.lstat(dotGit);
  } catch {
    return extra;
  }
  const ceiling = path.dirname(path.resolve(repoRoot));
  const raw = await new Promise((resolve, reject) => {
    execFile(requireGitBinary(repoRoot), [...SAFE_GIT_FLAGS, 'config', '--includes', '--list', '--null'], {
      cwd: repoRoot,
      timeout: 4000,
      maxBuffer: MAX_BUFFER,
      env: sanitizedGitEnv({
        GIT_CEILING_DIRECTORIES: ceiling,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: NULL_DEV,
        GIT_TERMINAL_PROMPT: '0',
      }),
    }, (error, stdout, stderr) => {
      if (error) { error.stderr = stderr; reject(error); }
      else resolve(stdout);
    });
  }).catch(err => {
    throw Object.assign(new Error(`Unable to inspect repository git config safely: ${err?.message || 'config error'}`), { code: 'GIT_UNSAFE_CONFIG' });
  });
  const filterNames = new Set();
  const diffNames = new Set();
  for (const record of String(raw || '').split('\0')) {
    if (!record) continue;
    const nl = record.indexOf('\n');
    const key = nl >= 0 ? record.slice(0, nl) : record;
    const val = nl >= 0 ? record.slice(nl + 1) : '';
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'core.worktree' && val.trim()) {
      throw Object.assign(new Error('Repository git config sets core.worktree, which is blocked for workspace safety.'), { code: 'GIT_UNSAFE_CONFIG' });
    }
    const fm = /^filter\.(.+)\.(clean|smudge|process|required)$/i.exec(key);
    if (fm && fm[1]) filterNames.add(fm[1]);
    const dm = /^diff\.(.+)\.(textconv|command)$/i.exec(key);
    if (dm && dm[1]) diffNames.add(dm[1]);
  }
  for (const name of filterNames) {
    if (/[=\r\n\0]/.test(name)) {
      throw Object.assign(new Error('Repository git config contains an un-neutralizable filter subsection name.'), { code: 'GIT_UNSAFE_CONFIG' });
    }
    extra.push('-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`);
  }
  for (const name of diffNames) {
    if (/[=\r\n\0]/.test(name)) {
      throw Object.assign(new Error('Repository git config contains an un-neutralizable diff subsection name.'), { code: 'GIT_UNSAFE_CONFIG' });
    }
    extra.push('-c', `diff.${name}.textconv=`, '-c', `diff.${name}.command=`);
  }
  return extra;
}

/** @param {string[]} args @param {{cwd?: string, timeout?: number}} [options] */
async function run(args, { cwd, timeout = 5000 } = {}) {
  const gitBinary = requireGitBinary(cwd);
  const extraFlags = cwd ? await neutralizeRepoGitConfigFlags(cwd) : [];
  return new Promise((resolve, reject) => {
    const ceiling = cwd ? path.dirname(path.resolve(cwd)) : undefined;
    execFile(gitBinary, [...SAFE_GIT_FLAGS, ...extraFlags, ...args], {
      cwd,
      timeout,
      maxBuffer: MAX_BUFFER,
      env: sanitizedGitEnv({
        ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: NULL_DEV,
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'g0dc0d3',
        GIT_AUTHOR_EMAIL: 'g0dc0d3@local',
        GIT_COMMITTER_NAME: 'g0dc0d3',
        GIT_COMMITTER_EMAIL: 'g0dc0d3@local',
      }),
    }, (error, stdout, stderr) => {
      if (error) { error.stderr = stderr; reject(error); }
      else resolve(stdout);
    });
  });
}

async function hasHead(workspace) {
  try {
    await run(['rev-parse', '--verify', 'HEAD'], { cwd: workspace, timeout: 3000 });
    return true;
  } catch { return false; }
}

// Ranking hint only. Never use Git output as authority to open a path.
export async function trackedProjectFiles(root) {
  if (!await hasGit(root)) return new Set();
  try { return new Set((await run(['ls-files','-z','--cached'], { cwd: root })).split('\0')); }
  catch { return new Set(); }
}

/** Start the private history of a folder the app made. With `all`, files that the project tells Git to ignore are kept too, so that Undo can bring them back. */
export async function gitInit(workspace, { all = false } = {}) {
  await run(['init', '-b', 'main'], { cwd: workspace });
  // This history only serves Undo, so every byte counts. The project's own rules would change line endings when a file comes back.
  await fs.mkdir(path.join(workspace, '.git', 'info'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.git', 'info', 'attributes'), '* -text -eol -ident -filter -working-tree-encoding\n');
  await run(['add', '-A', ...(all ? ['-f'] : [])], { cwd: workspace });
  await run(['commit', '-q', '-m', 'initial workspace', '--allow-empty'], { cwd: workspace });
}

export async function gitAutoCommit(workspace, message = 'auto') {
  try {
    if (!await hasGit(workspace)) return false;
    const status = await run(['status', '--porcelain'], { cwd: workspace });
    if (!status.trim()) return false;
    await run(['add', '-A'], { cwd: workspace });
    await run(['commit', '-q', '-m', message, '--allow-empty-message'], { cwd: workspace });
    return true;
  } catch { return false; }
}

/** Changes since the last commit, or everything that differs from another branch, tag or commit (`base`). */
export async function gitDiff(workspace, { staged = false, base = '' } = {}) {
  let from = '';
  if (base) {
    // A name that starts with "-" would be read as an option.
    if (!/^[\w@][\w./@{}^~+-]*$/.test(base)) throw Object.assign(new Error(`Not a branch, tag or commit name: ${base}`), { code: 'INVALID_TOOL' });
    try { from = (await run(['merge-base', base, 'HEAD'], { cwd: workspace, timeout: 5000 })).trim(); }
    catch { throw Object.assign(new Error(`This project has no branch, tag or commit named ${base} that shares history with the current one.`), { code: 'INVALID_TOOL' }); }
  }
  try {
    if (!await hasGit(workspace)) return '';
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--stat', '--patch'];
    if (from) args.push(from);
    else if (staged) args.push('--cached');
    else if (await hasHead(workspace)) args.push('HEAD');
    const output = await run(args, { cwd: workspace, timeout: 10000 });
    return output.slice(0, MAX_OUTPUT);
  } catch { return ''; }
}

/** Branch, latest tag, and changed or new files, as `git status --short --branch` prints them. */
export async function gitStatus(workspace) {
  try {
    if (!await hasGit(workspace)) return '';
    const status = await run(['status', '--short', '--branch'], { cwd: workspace, timeout: 5000 });
    const tag = await run(['describe', '--tags', '--abbrev=0'], { cwd: workspace, timeout: 3000 }).catch(() => '');
    return (status.trimEnd() + (tag.trim() ? `\nlatest tag: ${tag.trim()}` : '')).slice(0, 8000);
  } catch { return ''; }
}

export async function gitLog(workspace, { limit = 20 } = {}) {
  try {
    if (!await hasGit(workspace)) return '';
    const output = await run(['log', '--format=%h %cs %s', `-${Math.min(limit, 50)}`], { cwd: workspace, timeout: 5000 });
    return output.slice(0, MAX_OUTPUT);
  } catch { return ''; }
}

export async function gitDiffSummary(workspace) {
  try {
    if (!await hasGit(workspace)) return '';
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--stat'];
    if (await hasHead(workspace)) args.push('HEAD');
    const output = await run(args, { cwd: workspace, timeout: 5000 });
    return output.slice(0, 4096);
  } catch { return ''; }
}

/** Commits everything, or only `paths`. Other changes, staged ones included, are left as they were. */
export async function gitCommit(workspace, { message = 'commit', paths = [] } = {}) {
  if (!await hasGit(workspace)) return { ok: true, committed: false, hash: null, summary: 'No git repository in this workspace.' };
  const status = await run(['status', '--porcelain'], { cwd: workspace });
  if (!status.trim()) return { ok: true, committed: false, hash: null, summary: 'Nothing to commit — working tree clean.' };
  // Literal: a file name such as ":(glob)*" must never select more than itself.
  const scope = paths.length ? ['--', ...paths] : [], literal = paths.length ? ['--literal-pathspecs'] : [];
  if (paths.length && !(await run([...literal, 'status', '--porcelain', ...scope], { cwd: workspace })).trim()) return { ok: true, committed: false, hash: null, summary: 'Those files have no changes to commit.' };
  await run([...literal, 'add', '-A', ...scope], { cwd: workspace });
  const output = await run([...literal, 'commit', '-m', message, ...scope], { cwd: workspace, timeout: 10000 });
  const hash = (await run(['rev-parse', '--short', 'HEAD'], { cwd: workspace, timeout: 5000 })).trim() || null;
  return { ok: true, committed: true, hash, summary: output.trim().slice(0, 500) };
}

export async function hasGit(workspace) {
  try {
    const wsReal = await fs.realpath(workspace);
    const gitDir = path.join(wsReal, '.git');
    const st = await fs.lstat(gitDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return pathsEqual(await fs.realpath(gitDir), gitDir);
  } catch { return false; }
}

export async function gitCheckpoints(workspace, { limit = 25 } = {}) {
  try {
    if (!await hasGit(workspace)) return [];
    const max = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 25, 100));
    const output = await run(['log', `-n${max}`, '--format=%H%x1f%h%x1f%s%x1f%cI'], { cwd: workspace, timeout: 5000 });
    return output
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [hash = '', shortHash = '', subject = '', date = ''] = line.split('\x1f');
        return { hash, shortHash, subject, date };
      })
      .filter(item => item.hash);
  } catch { return []; }
}

// Only read an automatic turn that belongs to this workspace's recent history.
export async function gitTurnDiff(workspace, hash) {
  if (!/^[0-9a-f]{40}$/.test(hash) ||
      !(await gitCheckpoints(workspace)).some(cp => cp.hash === hash && /^turn \d+ \[/.test(cp.subject)))
    throw Object.assign(new Error('Choose a recent edit turn.'), { status: 409 });
  const patch = await run(['diff','--no-ext-diff','--no-textconv','--no-color', hash + '^', hash, '--'], { cwd: workspace });
  return { hash, patch };
}

async function restoreLive(workspace, target) {
  const git = async (...args) => (await run(args, {cwd:workspace,timeout:30000})).trim();
  if (await git('rev-parse','--show-prefix')) throw new Error('Restore from the repository root.');
  // Never put ignored secrets in Git or overwrite them with an older tracked file.
  const ignored = await run(['ls-files','--others','--ignored','--exclude-standard','-z'], {cwd:workspace});
  if (ignored) {
    const names = new Set((await run(['ls-tree','-rtz','--name-only',target], {cwd:workspace})).split('\0').map(n=>n.toLowerCase()));
    if (ignored.split('\0').some(n => n && names.has(n.toLowerCase()))) throw new Error('An ignored file would be overwritten. Move it before restoring.');
  }
  const branch = 'godmode/restore-' + randomUUID();
  const head = await git('rev-parse','HEAD');
  await git('branch',branch,head);
  let stash;
  try {
    if (await git('status','--porcelain','--untracked-files=all')) {
      await git('stash','push','--include-untracked','-m',branch);
      stash = await git('rev-parse','--verify','refs/stash');
      if (!(await git('log','-1','--format=%s',stash)).endsWith(branch) ||
          await git('rev-parse',stash+'^1') !== head) throw new Error('Backup could not be verified.');
    }
    if (await git('rev-parse','HEAD') !== head || await git('status','--porcelain','--untracked-files=all'))
      throw new Error('The worktree changed during backup.');
    await git('reset','--keep',target);
  } catch (err) {
    throw new Error('Restore stopped. Check branch ' + branch + ' and git stash list. ' + err.message);
  }
  return {branch, stash, recover: 'git switch ' + branch + (stash ? ' && git stash apply --index ' + stash : '')};
}

export async function gitRewind(workspace, stepsOrOptions = 1) {
  const opts = typeof stepsOrOptions === 'object' && stepsOrOptions !== null ? stepsOrOptions : { steps: stepsOrOptions };
  const hasHash = opts.hash !== undefined && opts.hash !== null;
  if (hasHash) {
    if (typeof opts.hash !== 'string' || !/^[0-9a-f]{7,40}$/i.test(opts.hash.trim())) {
      throw Object.assign(new Error('Checkpoint hash must be 7–40 hexadecimal characters.'), { code: 'INVALID_REWIND' });
    }
    if (!await hasGit(workspace) || !await hasHead(workspace)) {
      throw Object.assign(new Error('No git history in this workspace.'), { code: 'NO_GIT_HISTORY' });
    }
    const needle = opts.hash.trim().toLowerCase();
    const listText = await run(['rev-list', 'HEAD'], { cwd: workspace, timeout: 5000 });
    const commits = listText.trim().split('\n').filter(Boolean);
    const matches = commits.map((c, idx) => ({ hash: c, idx })).filter(item => item.hash === needle || item.hash.startsWith(needle));
    if (!matches.length) {
      throw Object.assign(new Error('Target commit hash is not in this workspace\'s git history.'), { code: 'INVALID_REWIND' });
    }
    if (matches.length > 1) {
      throw Object.assign(new Error('Checkpoint hash prefix is ambiguous; specify more characters.'), { code: 'INVALID_REWIND' });
    }
    const target = matches[0];
    if (target.idx === 0) {
      const dirty = (await run(['status', '--porcelain'], { cwd: workspace, timeout: 5000 })).trim();
      if (!dirty) {
        throw Object.assign(new Error('Workspace is already at this checkpoint.'), { code: 'INVALID_REWIND' });
      }
    }
    const fromHash = (await run(['rev-parse', '--short', 'HEAD'], { cwd: workspace, timeout: 5000 })).trim();
    const backup = opts.live ? await restoreLive(workspace, target.hash) : null;
    if (!backup) await run(['reset', '--hard', target.hash], { cwd: workspace, timeout: 10000 });
    if (!backup) await run(['clean', '-fd'], { cwd: workspace, timeout: 10000 });
    const toHash = (await run(['rev-parse', '--short', 'HEAD'], { cwd: workspace, timeout: 5000 })).trim();
    const summary = (await run(['log', '-1', '--pretty=%s'], { cwd: workspace, timeout: 5000 })).trim();
    return { ok: true, ...(backup ? {backup} : {}), steps: target.idx, fromHash, toHash, hash: target.hash, summary, remainingCommits: commits.length - target.idx };
  }
  const steps = opts.steps === undefined ? 1 : opts.steps;
  if (!Number.isInteger(steps) || steps < 1 || steps > 50) {
    throw Object.assign(new Error('Rewind steps must be an integer from 1 to 50.'), { code: 'INVALID_REWIND' });
  }
  if (!await hasGit(workspace) || !await hasHead(workspace)) {
    throw Object.assign(new Error('No git history in this workspace.'), { code: 'NO_GIT_HISTORY' });
  }
  // A step that was stopped half way has no checkpoint yet. Give it one, or going back one step would also take the finished step before it.
  await gitAutoCommit(workspace, 'unfinished step');
  const countText = await run(['rev-list', '--first-parent', '--count', 'HEAD'], { cwd: workspace, timeout: 5000 });
  const count = Number(countText.trim());
  if (!Number.isInteger(count) || count <= 1 || steps >= count) {
    throw Object.assign(new Error('Cannot rewind past the initial workspace commit.'), { code: 'REWIND_LIMIT' });
  }
  const fromHash = (await run(['rev-parse', '--short', 'HEAD'], { cwd: workspace, timeout: 5000 })).trim();
  await run(['reset', '--hard', `HEAD~${steps}`], { cwd: workspace, timeout: 10000 });
  await run(['clean', '-fd'], { cwd: workspace, timeout: 10000 });
  const hash = (await run(['rev-parse', 'HEAD'], { cwd: workspace, timeout: 5000 })).trim();
  const toHash = (await run(['rev-parse', '--short', 'HEAD'], { cwd: workspace, timeout: 5000 })).trim();
  const summary = (await run(['log', '-1', '--pretty=%s'], { cwd: workspace, timeout: 5000 })).trim();
  return { ok: true, steps, fromHash, toHash, hash, summary, remainingCommits: count - steps };
}

// Read raw configuration only. Never hand a project-controlled URL to a network command.
export async function gitPublishTarget(cwd) {
  const origin = await run(['config', '--local', '--no-includes', '--get', 'remote.origin.url'], { cwd });
  const prefix = await run(['rev-parse', '--show-prefix'], { cwd });
  return { origin: origin.trim(), prefix: prefix.replace(/\r?\n$/, '') };
}
