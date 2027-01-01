import { isArtifactCheck } from './artifact-checks.mjs';
import { regexSearch } from './regex-search.mjs';
import { TOOLS, validateTool } from './tool-schema.mjs';
import { isSandboxSupportedPlatform, runCommand, validateExecution, validateChecks } from './runner.mjs';
import { applyFileEffect } from './file-effects.mjs';
import { gitDiff, gitStatus, gitLog, gitCommit, hasGit } from './git.mjs';
import { queryWorkspaceSymbols } from './symbols.mjs';
import { MemoryStore } from './memory.mjs';
import { safeWebFetch, safeWebSearch } from './web-fetch.mjs';
import { BrowserPool } from './browser-env.mjs';
import { ProcessDaemonPool } from './process-daemons.mjs';
import { assertMcpAllowed, probeMcpServer, McpPool } from './mcp-registry.mjs';
import { usesOAuth, withFreshToken } from './mcp-oauth.mjs';
import { createMcpRegistry } from './mcp-credentials.mjs';
import {
  resolveTaskTargetRoot,
  parseExtraDirRef,
  parseArtifactsRef,
  verifyDirectoryIdentity,
  classifyBoundaryError,
  holdsCredentials,
} from './workspace-grants.mjs';
import {
  withEphemeralArtifactServer,
  resolvePdfOptions,
  countPdfPages,
} from './artifact-render.mjs';
export { TOOLS } from './tool-schema.mjs';
import { checkSyntaxDiagnostics } from './syntax-diagnostics.mjs';
import { randomUUID } from 'node:crypto';
import { sha256, stableJson } from './stable-json.mjs';
import { deduped } from './tool-loop.mjs';
export { sha256, stableJson } from './stable-json.mjs';
import { promises as fs, constants, realpathSync, lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { decodeAnyText, encodeText } from './text-encoding.mjs';
import { assertSecretsKept } from './privacy.mjs';
import { isPathWithin, pathsEqual } from './win-native.mjs';

export const MAX_TEXT_FILE_BYTES = 1024 * 1024;
export const MAX_EDITABLE_FILE_BYTES = 16 * 1024 * 1024;
const protectedComponents = new Set(['.git', '.g0dc0d3', '.claude', '.opencode']);
const writeProtectedComponents = new Set([...protectedComponents, 'node_modules']);
const excluded = new Set([...writeProtectedComponents, 'dist', 'build', 'target', 'coverage', '__pycache__', '.venv', 'venv', '.next', '.cache', '.pytest_cache']);
const error = (code, message) => Object.assign(new Error(message), { code });
/** How to get at a file that is not text. The model cannot guess what this app offers. */
const binaryAdvice = file => {
  const how = { pdf: 'pdftotext, or python3 with pypdf', xlsx: 'python3 with openpyxl, or unzip -p', xls: 'python3 with pandas', docx: 'python3 with python-docx, pandoc, or unzip -p', pptx: 'python3 with python-pptx, or unzip -p', zip: 'unzip -l, then unzip -p', gz: 'gzip -dc', tar: 'tar -tf', db: "python3's sqlite3 module", sqlite: "python3's sqlite3 module" }[path.extname(file).slice(1).toLowerCase()];
  return how ? `If you can run commands, read it with a tool that is installed, such as ${how}. Do not guess what it contains.` : 'If you can run commands, use a program for this file type. Do not guess what it contains.';
};
const activeStates = new Set(['running', 'recovering', 'verifying']);
export const READ_ONLY_TOOLS = new Set(['repo.list', 'repo.read', 'repo.search', 'repo.glob', 'repo.symbols', 'git.diff', 'git.log', 'tools.discover', 'task.history', 'memory.search', 'memory.recall_chats', 'web.fetch', 'web.search', 'browser.snapshot', 'browser.screenshot', 'process.logs', 'mcp.list']);
export const HARMLESS_INTERRUPTED_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  'task.todo',
  'task.focus',
  'ui.open',
  'browser.open',
  'browser.close',
  'agent.wait',
  'artifact.render',
  'task.schedule',
  'task.schedule.cancel',
  'autopilot.configure',
  'autopilot.stop',
  'workflow.run',
  'agent.message',
]);
// A memory write can commit before tool.completed is recorded. Even legacy
// 'prepared' entries are ambiguous until the owner checks the saved state.
export const MEMORY_MUTATIONS = new Set(['memory.save', 'memory.delete']);
export const PROTECTED_PREPARED_OPS = new Set(['ui.ask', 'agent.spawn', 'verify', ...MEMORY_MUTATIONS]);
export const PLAN_MODE_TOOLS = new Set([...READ_ONLY_TOOLS, 'task.todo', 'task.focus', 'task.schedule', 'task.schedule.cancel', 'ui.open', 'artifact.render', 'ui.ask', 'workflow.run', 'autopilot.stop', 'agent.spawn', 'agent.message', 'agent.wait', 'browser.open', 'browser.close']);
const challengerTools = new Set(['repo.list', 'repo.read', 'repo.search', 'repo.glob', 'repo.symbols', 'task.history']);
const transferIdentity = (...scopes) => sha256(stableJson(scopes.map(s => [s.root, s.relPath, s.grant?.id ?? null])));
export const MUTATING_FILE_OPS = new Set(['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy']);
const mutatingFileOps = MUTATING_FILE_OPS;
const execTools = new Set(['process.run', 'process.start', 'process.logs', 'process.stop']);
const daemonTools = new Set(['process.start', 'process.logs', 'process.stop']);
export const conversationWithoutChecks = task => task?.workspaceKind === 'conversation' && !task.fixtureId && !task.sourcePath && !task.checks?.length;
export const taskTools = task => {
  let base = task?.crewMember?.role === 'challenger' ? TOOLS.filter(tool => challengerTools.has(tool.name))
    : task?.planMode === true ? TOOLS.filter(tool => PLAN_MODE_TOOLS.has(tool.name))
      : conversationWithoutChecks(task) ? TOOLS.filter(tool => tool.name !== 'check.run') : TOOLS;
  if (!isSandboxSupportedPlatform()) {
    base = base.filter(tool => !daemonTools.has(tool.name));
  }
  return (task && task.execution && task.execution.enabled === false)
    ? base.filter(tool => !execTools.has(tool.name))
    : base;
};

function tokenizeGlob(pattern) {
  const tokens = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.slice(i, i + 3) === '**/') {
      tokens.push({ kind: 'globstar_dir' });
      i += 2;
    } else if (pattern.slice(i, i + 2) === '**') {
      tokens.push({ kind: 'globstar' });
      i += 1;
    } else if (pattern[i] === '*') {
      tokens.push({ kind: 'star' });
    } else if (pattern[i] === '?') {
      tokens.push({ kind: 'qmark' });
    } else {
      tokens.push({ kind: 'lit', ch: pattern[i] });
    }
  }
  return tokens;
}

function matchGlobTokens(tokens, candidate) {
  const n = candidate.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (const tok of tokens) {
    const next = new Uint8Array(n + 1);
    if (tok.kind === 'lit') {
      for (let j = 0; j < n; j++) {
        if (dp[j] && candidate[j] === tok.ch) next[j + 1] = 1;
      }
    } else if (tok.kind === 'qmark') {
      for (let j = 0; j < n; j++) {
        if (dp[j] && candidate[j] !== '/') next[j + 1] = 1;
      }
    } else if (tok.kind === 'star') {
      for (let j = 0; j <= n; j++) {
        if (dp[j]) next[j] = 1;
        else if (j > 0 && next[j - 1] && candidate[j - 1] !== '/') next[j] = 1;
      }
    } else if (tok.kind === 'globstar') {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = true;
        if (seen) next[j] = 1;
      }
    } else if (tok.kind === 'globstar_dir') {
      let earliest = -1;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) {
          next[j] = 1;
          if (earliest === -1) earliest = j;
        }
        if (earliest !== -1 && j > earliest + 1 && candidate[j - 1] === '/') {
          next[j] = 1;
        }
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

export function compileGlob(pattern) {
  if (typeof pattern !== 'string' || !pattern.length || pattern.length > 200 || pattern.includes('\0') || pattern.includes('\\') || pattern.startsWith('/')) {
    throw error('INVALID_TOOL', 'Glob pattern must be a bounded repository-relative pattern without backslashes or NUL bytes.');
  }
  const stripped = pattern.replace(/^(?:\.\/)+/, '');
  if (!stripped || stripped.split('/').some(segment => segment === '..')) {
    throw error('INVALID_TOOL', 'Glob pattern cannot contain parent directory traversal.');
  }
  const normalized = stripped.replace(/(?:\*\*\/)+/g, '**/').replace(/\*{3,}/g, '**');
  let wildcardCount = 0;
  const validateSegment = (segment, allowBraces) => {
    for (let i = 0; i < segment.length; i++) {
      const ch = segment[i];
      if (segment.slice(i, i + 3) === '**/') {
        if (++wildcardCount > 12) throw error('INVALID_TOOL', 'Glob pattern contains too many wildcard segments.');
        i += 2; continue;
      }
      if (segment.slice(i, i + 2) === '**') {
        if (++wildcardCount > 12) throw error('INVALID_TOOL', 'Glob pattern contains too many wildcard segments.');
        i += 1; continue;
      }
      if (ch === '*') {
        if (++wildcardCount > 12) throw error('INVALID_TOOL', 'Glob pattern contains too many wildcard segments.');
        continue;
      }
      if (ch === '{') {
        if (!allowBraces) throw error('INVALID_TOOL', 'Nested brace expressions are not supported in glob patterns.');
        const close = segment.indexOf('}', i + 1);
        if (close < 0) throw error('INVALID_TOOL', 'Unclosed brace expression in glob pattern.');
        const inner = segment.slice(i + 1, close);
        if (inner.includes('{')) throw error('INVALID_TOOL', 'Nested brace expressions are not supported in glob patterns.');
        const parts = inner.split(',');
        if (parts.length > 20 || parts.some(part => !part.length)) throw error('INVALID_TOOL', 'Brace expression must contain 1–20 non-empty alternatives.');
        for (const part of parts) validateSegment(part, false);
        i = close;
        continue;
      }
      if (ch === '}') throw error('INVALID_TOOL', 'Unmatched closing brace in glob pattern.');
    }
  };
  validateSegment(normalized, true);

  // Bounded brace expansion into linear-time DP token matchers (eliminates RegExp ReDoS).
  let expanded = [''];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === '{') {
      const close = normalized.indexOf('}', i + 1);
      const parts = normalized.slice(i + 1, close).split(',');
      const next = [];
      for (const prefix of expanded) {
        for (const part of parts) {
          if (next.length >= 128) throw error('INVALID_TOOL', 'Glob brace expansion exceeds maximum alternatives.');
          next.push(prefix + part);
        }
      }
      expanded = next;
      i = close;
    } else {
      for (let k = 0; k < expanded.length; k++) expanded[k] += normalized[i];
    }
  }
  const compiled = expanded.map(tokenizeGlob);
  return candidate => typeof candidate === 'string' && compiled.some(tokens => matchGlobTokens(tokens, candidate));
}

async function globWorkspace(workspace, matcher, /** @type {{limit?: number, maxFileBytes?: number, expectedRoot?: string}} */ { limit = 200, maxFileBytes = MAX_TEXT_FILE_BYTES, expectedRoot } = {}) {
  const root = await fs.realpath(workspace);
  if (expectedRoot && !pathsEqual(root, path.resolve(expectedRoot))) throw error('WORKSPACE_CHANGED', 'Canonical task workspace was replaced or redirected.');
  const files = [];
  let truncated = false;
  const visit = async relative => {
    if (truncated) return;
    const directory = path.join(root, relative);
    if (!pathsEqual(await fs.realpath(directory), directory)) throw error('SNAPSHOT_CHANGED', 'A workspace directory was redirected.');
    let rawEntries;
    try { rawEntries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (err) {
      if (['EACCES', 'EPERM', 'ENOENT'].includes(err?.code)) return;
      throw err;
    }
    const entries = rawEntries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      if (truncated) break;
      const lowerName = entry.name.toLowerCase();
      if (excluded.has(lowerName) || lowerName.startsWith('.g0d-write-')) continue;
      if (entry.isSymbolicLink()) continue;
      const name = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) { await visit(name); continue; }
      if (!entry.isFile()) continue;
      if (!matcher(name)) continue;
      if (files.length >= limit) { truncated = true; break; }
      const filename = path.join(root, name);
      let inspected;
      try {
        if (!pathsEqual(await fs.realpath(filename), filename)) throw error('SNAPSHOT_CHANGED', 'A workspace file was redirected.');
        inspected = await fs.lstat(filename);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      if (inspected.size > maxFileBytes) continue;
      const stable = await readStableSnapshotFile(filename, inspected, maxFileBytes, 'READ_LIMIT', { allowVolatile: true })
        .catch(err => (err?.code === 'READ_LIMIT' ? null : Promise.reject(err)));
      if (!stable || !('content' in stable) || !stable.content) continue;
      files.push({ path: name, sha256: sha256(stable.content), bytes: stable.content.length });
    }
  };
  await visit('');
  return { files, truncated };
}

export async function readBoundedFile(target, maxBytes = MAX_TEXT_FILE_BYTES, limitCode = 'READ_LIMIT', /** @type {{expectedIdentity?: {dev: number, ino: number, size?: number, mtimeMs?: number}}} */ { expectedIdentity } = {}) {
  let handle;
  try { handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)); }
  catch (cause) { if (cause.code === 'ELOOP') throw error('SYMLINK_DENIED', 'Symbolic links are not supported by scoped tools.'); throw cause; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw error('PATH_DENIED', 'Only regular files are supported.');
    // Re-verify canonical realpath + inode identity after open to defeat intermediate-dir symlink TOCTOU.
    const [realAfterOpen, lstatAfterOpen] = await Promise.all([
      fs.realpath(target).catch(() => null),
      fs.lstat(target).catch(() => null),
    ]);
    if (!realAfterOpen || !pathsEqual(realAfterOpen, path.resolve(target)) || !lstatAfterOpen || lstatAfterOpen.dev !== stat.dev || lstatAfterOpen.ino !== stat.ino) {
      throw error('SYMLINK_DENIED', 'Path changed or traversed a symlink during open.');
    }
    if (expectedIdentity && (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino || (expectedIdentity.size !== undefined && stat.size !== expectedIdentity.size) || (expectedIdentity.mtimeMs !== undefined && stat.mtimeMs !== expectedIdentity.mtimeMs))) throw error('FILE_CHANGED_DURING_READ', 'Opened file does not match the previously inspected inode.');
    if (stat.size > maxBytes) throw error(limitCode, `File exceeds the ${maxBytes}-byte limit.`);
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes) + 1);
    let read = 0;
    while (read < buffer.length) {
      const result = await handle.read(buffer, read, buffer.length - read, read);
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    if (read > maxBytes) throw error(limitCode, `File exceeds the ${maxBytes}-byte limit.`);
    const after = await handle.stat();
    if (after.size !== read || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw error('FILE_CHANGED_DURING_READ', 'File changed during capture; retry from a fresh snapshot.');
    return buffer.subarray(0, read);
  } finally { await handle.close(); }
}

async function readStableSnapshotFile(filename, initialStat, maxFileBytes, limitCode, { allowVolatile = false, maxAttempts = 3 } = {}) {
  let currentStat = initialStat;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const content = await readBoundedFile(filename, maxFileBytes, limitCode, { expectedIdentity: currentStat });
      return { content, stat: currentStat };
    } catch (err) {
      if (err?.code === 'ENOENT') return { vanished: true };
      if (err?.code !== 'FILE_CHANGED_DURING_READ') throw err;
      if (attempt + 1 >= maxAttempts) {
        if (!allowVolatile) throw err;
        const latestStat = await fs.lstat(filename).catch(e => (e?.code === 'ENOENT' ? null : currentStat));
        if (!latestStat) return { vanished: true };
        return { volatile: true, stat: latestStat };
      }
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 15 : 35));
      try {
        const real = await fs.realpath(filename);
        if (!pathsEqual(real, filename)) throw error('SNAPSHOT_CHANGED', 'A snapshot file was redirected.');
        currentStat = await fs.lstat(filename);
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') return { vanished: true };
        throw statErr;
      }
      if (currentStat.size > maxFileBytes) throw error(limitCode, `File exceeds the ${maxFileBytes}-byte limit.`);
    }
  }
  return { vanished: true };
}

export function bindVerification(result, before, after) {
  if (!result || !['pass', 'fail', 'unknown'].includes(result.status) || !Array.isArray(result.checks) || result.checks.length === 0) return { status: 'unknown', snapshotHash: after.snapshotHash, checks: [{ name: 'evaluator contract', status: 'unknown', detail: 'Invalid or empty evaluation result.' }] };
  if (result.status === 'pass' && (before.snapshotHash !== after.snapshotHash || result.snapshotHash !== after.snapshotHash || result.checks.some(check => check.status !== 'pass'))) return { ...result, status: 'unknown', checks: [...result.checks, { name: 'snapshot binding', status: 'unknown', detail: 'Checks did not certify the unchanged current snapshot.' }] };
  return result;
}

/** Owner checks each receive the owner command cap, plus bounded setup/drain
 * overhead per command and final snapshot time. Fixture probes keep their 10s cap.
 */
export function evaluationTimeoutMs(task) {
  if (!task.checks?.length) return 10000;
  const checks = validateChecks(task.checks), execution = validateExecution(task.execution);
  return 2000 + checks.reduce((sum, chk) => sum + ((chk.timeoutMs ?? execution.timeoutMs) + 5000), 0);
}

/** Bound controller waiting even when an evaluator fails to honor cancellation. */
export async function evaluateBounded(evaluator, task, /** @type {{signal?: AbortSignal, timeoutMs?: number}} */ { signal, timeoutMs = evaluationTimeoutMs(task) } = {}) {
  if (signal?.aborted) throw error('EVALUATION_CANCELLED', 'Evaluation cancelled.');
  const controller = new AbortController();
  let timer, abort;
  const stopped = new Promise((_, reject) => {
    abort = () => { controller.abort(signal?.reason); reject(error('EVALUATION_CANCELLED', 'Evaluation cancelled.')); };
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { controller.abort(); reject(error('EVALUATION_TIMEOUT', `Evaluation exceeded ${timeoutMs} ms.`)); }, timeoutMs);
  });
  try { return await Promise.race([Promise.resolve().then(() => evaluator(task, { signal: controller.signal, timeoutMs })), stopped]); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

// After the link-free walk, macOS may return a different case or Unicode
// spelling. Only use that spelling for the same entry under the exact root.
async function verifiedScopedEntry(root, entry, observed) {
  const real = await fs.realpath(entry);
  if (isPathWithin(real, root)) {
    if (pathsEqual(real, entry)) return entry;
    if (process.platform === 'darwin' && observed && real !== root
        && real.normalize('NFC').toLowerCase() === entry.normalize('NFC').toLowerCase()) {
      const actual = await fs.lstat(real);
      if (!actual.isSymbolicLink() && actual.dev === observed.dev && actual.ino === observed.ino) return real;
    }
  }
  throw error('SYMLINK_DENIED', 'Could not verify the path inside the workspace. Check the folder and use its direct path without symbolic links.');
}

export async function scopedPath(workspace, relative, { writing = false, withStat = false } = {}) {
  if (typeof relative !== 'string' || relative.includes('\0') || relative.includes('\\')) throw error('PATH_DENIED', 'Use a valid file path without null bytes or backslashes.');
  if (!relative) throw error('PATH_IS_FOLDER', 'Path points to a directory root, not a file. Add the file name, for example "notes.txt". Specify a file path or use repo.glob / repo.search.');
  if (path.isAbsolute(relative)) throw error('PATH_DENIED', 'Path must be workspace-relative or inside a granted session folder.');
  const cleaned = relative.replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') throw error('PATH_IS_FOLDER', 'Path points to a directory root, not a file. Add the file name, for example "notes.txt". Specify a file path or use repo.glob / repo.search.');
  const components = cleaned.split('/').filter(part => part !== '.');
  if (!components.length) throw error('PATH_IS_FOLDER', 'Path points to a directory root, not a file. Add the file name, for example "notes.txt". Specify a file path or use repo.glob / repo.search.');
  const blocked = writing ? writeProtectedComponents : protectedComponents;
  const badPart = components.find(part => {
    const lower = part.toLowerCase();
    return !part || part === '..' || blocked.has(lower) || lower.startsWith('.g0d-write-');
  });
  if (badPart !== undefined) throw error('PATH_DENIED', `Path component "${badPart}" is protected or traverses outside the workspace.`);
  const root = await fs.realpath(workspace);
  if (!pathsEqual(path.resolve(workspace), root)) throw error('WORKSPACE_CHANGED', 'Canonical task workspace was replaced or redirected.');
  let current = root;
  let finalStat, deepestStat;
  let deepestExisting = root;
  for (let i = 0; i < components.length; i++) {
    current = path.join(current, components[i]);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw error('SYMLINK_DENIED', 'Symbolic links are not supported by scoped tools.');
      if (i < components.length - 1 && !stat.isDirectory()) throw error('PATH_DENIED', 'A parent path is not a directory.');
      if (i === components.length - 1 && !stat.isFile()) throw error('PATH_DENIED', 'Target must be a regular file.');
      deepestExisting = current;
      deepestStat = stat;
      if (i === components.length - 1) finalStat = stat;
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
      if (!writing && i < components.length - 1) throw cause;
    }
  }
  if (!isPathWithin(current, root) || pathsEqual(current, root)) throw error('PATH_DENIED', 'Path escapes workspace.');
  const verified = await verifiedScopedEntry(root, deepestExisting, deepestStat);
  const target = verified === deepestExisting ? current : path.join(verified, path.relative(deepestExisting, current));
  return withStat ? { target, stat: finalStat } : target;
}

/** Validate a repository-relative file OR directory prefix for read-only search (supports "src", "src/", "./src", "."). */
export async function scopedSearchPath(workspace, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || path.isAbsolute(rawPath) || rawPath.includes('\\')) {
    throw error('PATH_DENIED', 'Use a repository-relative search path.');
  }
  const trimmed = rawPath.replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!trimmed || trimmed === '.') return { normalized: '', isDir: true };
  const components = trimmed.split('/').filter(part => part !== '.');
  if (!components.length) return { normalized: '', isDir: true };
  const badPart = components.find(part => {
    const lower = part.toLowerCase();
    return !part || part === '..' || protectedComponents.has(lower) || lower.startsWith('.g0d-write-');
  });
  if (badPart !== undefined) throw error('PATH_DENIED', `Path component "${badPart}" is protected or traverses outside the workspace.`);
  const root = await fs.realpath(workspace);
  if (!pathsEqual(path.resolve(workspace), root)) throw error('WORKSPACE_CHANGED', 'Canonical task workspace was replaced or redirected.');
  let current = root;
  let finalStat = null;
  for (let i = 0; i < components.length; i++) {
    current = path.join(current, components[i]);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (cause) {
      if (cause?.code === 'ENOENT') throw error('ENOENT', `Search path "${rawPath}" does not exist in this workspace.`);
      throw cause;
    }
    if (stat.isSymbolicLink()) throw error('SYMLINK_DENIED', 'Symbolic links are not supported by scoped tools.');
    if (i < components.length - 1 && !stat.isDirectory()) throw error('PATH_DENIED', 'A parent path is not a directory.');
    if (i === components.length - 1) finalStat = stat;
  }
  if (!isPathWithin(current, root) || pathsEqual(current, root)) throw error('PATH_DENIED', 'Path escapes workspace.');
  const verified = await verifiedScopedEntry(root, current, finalStat);
  return { normalized: path.relative(root, verified).split(path.sep).join('/'), isDir: Boolean(finalStat?.isDirectory()) };
}

// Stat-keyed workspace file cache: skips redundant disk reads, UTF-8 decodes, and SHA-256 hashing
// for unchanged files while preserving full realpath + lstat symlink/redirect security checks.
const SNAPSHOT_FILE_CACHE = new Map();
const MAX_SNAPSHOT_CACHE_ENTRIES = 25000;
const MAX_SNAPSHOT_CACHE_BYTES = 192 * 1024 * 1024;
let snapshotCacheBytes = 0;

export function clearSnapshotFileCache() {
  SNAPSHOT_FILE_CACHE.clear();
  snapshotCacheBytes = 0;
}

function setSnapshotCacheEntry(key, entry) {
  const prev = SNAPSHOT_FILE_CACHE.get(key);
  if (prev) {
    snapshotCacheBytes = Math.max(0, snapshotCacheBytes - (prev.bytes || 0));
    SNAPSHOT_FILE_CACHE.delete(key);
  }
  if ((entry.bytes || 0) > MAX_SNAPSHOT_CACHE_BYTES / 4) return;
  while (
    SNAPSHOT_FILE_CACHE.size >= MAX_SNAPSHOT_CACHE_ENTRIES
    || (snapshotCacheBytes + (entry.bytes || 0) > MAX_SNAPSHOT_CACHE_BYTES && SNAPSHOT_FILE_CACHE.size > 0)
  ) {
    const oldestKey = SNAPSHOT_FILE_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = SNAPSHOT_FILE_CACHE.get(oldestKey);
    snapshotCacheBytes = Math.max(0, snapshotCacheBytes - (evicted?.bytes || 0));
    SNAPSHOT_FILE_CACHE.delete(oldestKey);
  }
  SNAPSHOT_FILE_CACHE.set(key, entry);
  snapshotCacheBytes += (entry.bytes || 0);
}

export async function snapshotWorkspace(workspace, limits = {}) {
  const { maxFiles = 25000, maxFileBytes = 1024 * 1024, maxTotalBytes = 256 * 1024 * 1024, expectedRoot, strictSymlinks = false, strictLimits = false } = limits;
  const root = await fs.realpath(workspace);
  if (expectedRoot && !pathsEqual(root, path.resolve(expectedRoot))) throw error('WORKSPACE_CHANGED', 'Canonical task workspace was replaced or redirected.');
  const searchPath = limits.searchPath || '';
  const files = [];
  let totalBytes = 0;
  let oversizedCount = 0;
  let truncatedFileCount = 0;
  // Avoid thousands of thread-pool round trips on a large warm tree.
  // Keep the same redirect and identity checks, yielding between short slices.
  let deadline = 0;
  let warm = false;
  const yieldSlice = async () => {
    await new Promise(resolve => setImmediate(() => resolve(undefined)));
    deadline = performance.now() + 4;
  };
  const visit = async relative => {
    if (warm && performance.now() >= deadline) await yieldSlice();
    const directory = path.join(root, relative);
    let realDir;
    try { realDir = warm ? realpathSync.native(directory) : await fs.realpath(directory); }
    catch (err) {
      if (!strictSymlinks && relative && err?.code === 'ENOENT') return;
      throw err;
    }
    if (!pathsEqual(realDir, directory)) throw error('SNAPSHOT_CHANGED', 'A snapshot directory was redirected.');
    let rawSnapEntries;
    try { rawSnapEntries = warm ? readdirSync(directory, { withFileTypes: true }) : await fs.readdir(directory, { withFileTypes: true }); }
    catch (err) {
      if (!strictSymlinks && ['EACCES', 'EPERM', 'ENOENT'].includes(err?.code)) return;
      throw err;
    }
    const entries = rawSnapEntries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    let realDirAfter;
    try { realDirAfter = warm ? realpathSync.native(directory) : await fs.realpath(directory); }
    catch (err) {
      if (!strictSymlinks && relative && err?.code === 'ENOENT') return;
      throw err;
    }
    if (!pathsEqual(realDirAfter, directory)) throw error('SNAPSHOT_CHANGED', 'A snapshot directory changed during enumeration.');
    for (const entry of entries) {
      if (warm && performance.now() >= deadline) await yieldSlice();
      const lowerName = entry.name.toLowerCase();
      const name = relative ? relative + '/' + entry.name : entry.name;
      // Only enter dependency trees explicitly named by a validated search path.
      const onPath = searchPath && (searchPath === name || searchPath.startsWith(name + '/'));
      if (searchPath && !onPath && !name.startsWith(searchPath + '/')) continue;
      if (lowerName.startsWith('.g0d-write-')) continue;
      if (lowerName === 'node_modules' ? !onPath : excluded.has(lowerName)) continue;
      if (entry.isSymbolicLink()) {
        if (strictSymlinks) throw error('SNAPSHOT_UNSUPPORTED', `Cannot certify symbolic link: ${name}`);
        continue;
      }
      if (entry.isDirectory()) { await visit(name); continue; }
      if (!entry.isFile()) {
        if (strictSymlinks) throw error('SNAPSHOT_UNSUPPORTED', `Cannot certify special file: ${name}`);
        continue;
      }
      // A huge project still gets its own top-level instructions.
      const instructions = !relative && !strictLimits && ['AGENTS.md', 'CLAUDE.md', '.g0dc0d3.md'].includes(entry.name);
      if (files.length >= maxFiles && !instructions) {
        if (strictLimits) throw error('SNAPSHOT_LIMIT', `Project exceeds workspace snapshot limit (${maxFiles} files / ${Math.round(maxTotalBytes / (1024 * 1024))} MiB / ${Math.round(maxFileBytes / 1024)} KiB per file).`);
        truncatedFileCount += 1;
        continue;
      }
      const filename = path.join(root, name);
      let inspected;
      try {
        if (!warm && !strictSymlinks && !strictLimits && !searchPath && files.length >= 128 && SNAPSHOT_FILE_CACHE.has(filename)) {
          warm = true;
          await yieldSlice();
        }
        const real = warm ? realpathSync.native(filename) : await fs.realpath(filename);
        if (!pathsEqual(real, filename)) throw error('SNAPSHOT_CHANGED', 'A snapshot file was redirected.');
        inspected = warm ? lstatSync(filename) : await fs.lstat(filename);
      } catch (err) {
        if (!strictSymlinks && err?.code === 'ENOENT') continue;
        throw err;
      }
      if (!strictLimits && (inspected.size > maxFileBytes || totalBytes + inspected.size > maxTotalBytes)) {
        oversizedCount += 1;
        files.push({
          path: name,
          content: null,
          sha256: sha256(`oversized:${inspected.size}:${inspected.mtimeMs}`),
          bytes: inspected.size,
          oversized: true,
        });
        continue;
      }
      const cached = SNAPSHOT_FILE_CACHE.get(filename);
      if (
        cached
        && cached.dev === inspected.dev
        && cached.ino === inspected.ino
        && cached.size === inspected.size
        && cached.mtimeMs === inspected.mtimeMs
        && cached.ctimeMs === inspected.ctimeMs
        && cached.bytes <= maxFileBytes
      ) {
        if (!strictLimits && totalBytes + cached.bytes > maxTotalBytes) {
          oversizedCount += 1;
          files.push({
            path: name,
            content: null,
            sha256: sha256(`oversized:${inspected.size}:${inspected.mtimeMs}`),
            bytes: inspected.size,
            oversized: true,
          });
          continue;
        }
        totalBytes += cached.bytes;
        if (cached.bytes > maxFileBytes || totalBytes > maxTotalBytes || (files.length >= maxFiles && !instructions)) throw error('SNAPSHOT_LIMIT', `Project exceeds workspace snapshot limit (${maxFiles} files / ${Math.round(maxTotalBytes / (1024 * 1024))} MiB / ${Math.round(maxFileBytes / 1024)} KiB per file).`);
        files.push({ path: name, content: cached.content, sha256: cached.sha256, bytes: cached.bytes, ...(cached.encoding ? { encoding: cached.encoding } : {}) });
        continue;
      }
      let content, realFileAfter;
      try {
        const stable = await readStableSnapshotFile(filename, inspected, maxFileBytes, 'SNAPSHOT_LIMIT', {
          allowVolatile: !strictSymlinks && !strictLimits,
        });
        if (stable.vanished) {
          if (strictSymlinks) throw error('FILE_CHANGED_DURING_READ', 'File vanished during capture; retry from a fresh snapshot.');
          continue;
        }
        if (stable.volatile) {
          const st = stable.stat || inspected;
          files.push({
            path: name,
            content: null,
            sha256: sha256(`volatile:${st.size}:${st.mtimeMs}`),
            bytes: st.size,
            volatile: true,
          });
          continue;
        }
        content = stable.content;
        inspected = stable.stat || inspected;
        realFileAfter = await fs.realpath(filename);
      } catch (err) {
        if (!strictSymlinks && err?.code === 'ENOENT') continue;
        throw err;
      }
      if (!pathsEqual(realFileAfter, filename)) throw error('SNAPSHOT_CHANGED', 'A snapshot file changed during capture.');
      if (!strictLimits && totalBytes + content.length > maxTotalBytes) {
        oversizedCount += 1;
        files.push({
          path: name,
          content: null,
          sha256: sha256(`oversized:${content.length}:${inspected.mtimeMs}`),
          bytes: content.length,
          oversized: true,
        });
        continue;
      }
      totalBytes += content.length;
      if (content.length > maxFileBytes || totalBytes > maxTotalBytes || (files.length >= maxFiles && !instructions)) throw error('SNAPSHOT_LIMIT', `Project exceeds workspace snapshot limit (${maxFiles} files / ${Math.round(maxTotalBytes / (1024 * 1024))} MiB / ${Math.round(maxFileBytes / 1024)} KiB per file).`);
      // Snapshots hold UTF-8 text only. A text file in an older encoding is marked, so search can find it.
      const readable = decodeAnyText(content), utf8 = readable?.encoding === 'utf-8';
      const decoded = utf8 ? readable.text : null, encoding = readable && !utf8 ? { encoding: readable.encoding } : {};
      const digest = sha256(content);
      setSnapshotCacheEntry(filename, {
        dev: inspected.dev, ino: inspected.ino, size: inspected.size,
        mtimeMs: inspected.mtimeMs, ctimeMs: inspected.ctimeMs,
        content: decoded, sha256: digest, bytes: content.length, ...encoding,
      });
      files.push({ path: name, content: decoded, sha256: digest, bytes: content.length, ...encoding });
    }
  };
  await visit('');
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const warningParts = [];
  if (oversizedCount > 0) {
    warningParts.push(`${oversizedCount} file${oversizedCount === 1 ? '' : 's'} exceed the inline snapshot budget (${Math.round(maxFileBytes / 1024)} KiB/file or ${Math.round(maxTotalBytes / (1024 * 1024))} MiB total) and were indexed by metadata only.`);
  }
  if (truncatedFileCount > 0) {
    warningParts.push(`${truncatedFileCount} additional file${truncatedFileCount === 1 ? '' : 's'} exceeded the ${maxFiles}-file snapshot cap and were omitted; use repo.glob or a subdirectory path to inspect them.`);
  }
  const snapshotWarning = warningParts.length ? warningParts.join(' ') : null;
  return {
    snapshotHash: sha256(JSON.stringify(files.map(({ path, sha256 }) => [path, sha256]))),
    files,
    totalBytes,
    ...(oversizedCount > 0 ? { oversizedCount } : {}),
    ...(truncatedFileCount > 0 ? { truncatedFileCount } : {}),
    ...(snapshotWarning ? { snapshotWarning } : {}),
  };
}

const IMAGE_EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);
// Pictures grow by a third when encoded, and the Claude API refuses more than 10 MB encoded.
const MAX_IMAGE_READ_BYTES = 7 * 1024 * 1024;

function hasValidImageMagic(buf, mime) {
  if (!buf || buf.length < 8) return false;
  if (mime === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/gif') return buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
  if (mime === 'image/webp') return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

/**
 * Shared 3-tier unique multi-hunk patch applier: resolves ALL hunks against the
 * original file text, checks for overlaps, preserves indentation/CRLF, and applies
 * in reverse offset order. Used by both main broker and worktree subagents.
 */
export function applyPatchText(text, args = {}) {
  const hasEdits = Array.isArray(args.edits);
  const hasSingle = Object.hasOwn(args, 'oldText') || Object.hasOwn(args, 'newText');
  if ((hasEdits && hasSingle) || (!hasEdits && (!Object.hasOwn(args, 'oldText') || !Object.hasOwn(args, 'newText')))) {
    throw error('INVALID_TOOL', 'Provide either oldText and newText or a non-empty edits array.');
  }
  const hunks = hasEdits ? args.edits : [{ oldText: args.oldText, newText: args.newText }];
  if (!hunks.length) throw error('INVALID_TOOL', 'edits must contain at least one hunk.');
  const findUniqueHunkSpan = (source, target) => {
    const exact = source.indexOf(target);
    if (exact >= 0) {
      if (source.indexOf(target, exact + 1) >= 0) return { ambiguous: true };
      return { start: exact, end: exact + target.length };
    }
    const srcLines = source.match(/[^\n]*\n|[^\n]+/g) || [];
    const offsets = [];
    let pos = 0;
    for (const l of srcLines) { offsets.push(pos); pos += l.length; }
    const tgtLines = target.replace(/\r\n/g, '\n').split('\n');
    if (tgtLines.length && tgtLines[tgtLines.length - 1] === '' && target.endsWith('\n')) tgtLines.pop();
    if (!tgtLines.length || tgtLines.length > srcLines.length) return { notFound: true };
    const matchWith = (normFn, tier) => {
      const normTgt = tgtLines.map(normFn);
      const hits = [];
      for (let i = 0; i <= srcLines.length - normTgt.length; i++) {
        let ok = true;
        for (let j = 0; j < normTgt.length; j++) {
          if (normFn(srcLines[i + j].replace(/\r?\n$/, '')) !== normTgt[j]) { ok = false; break; }
        }
        if (ok) {
          const start = offsets[i];
          const lastIdx = i + normTgt.length - 1;
          const lastRaw = srcLines[lastIdx];
          const end = offsets[lastIdx] + (target.endsWith('\n') ? lastRaw.length : lastRaw.replace(/\r?\n$/, '').length);
          hits.push({ start, end, tier, startLine: i });
        }
      }
      return hits;
    };
    const tiers = [
      { fn: s => s.replace(/\r$/, '').replace(/[ \t]+$/, ''), tier: 'ws' },
      { fn: s => s.trim(), tier: 'trim' },
    ];
    for (const { fn, tier } of tiers) {
      const hits = matchWith(fn, tier);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return { ambiguous: true };
    }
    return { notFound: true };
  };
  const findClosestSnippetHint = (source, target) => {
    const srcLines = source.split(/\r?\n/);
    const needles = target.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!srcLines.length || !needles.length) return '';
    const anchor = needles.reduce((best, cur) => (cur.length > best.length ? cur : best), needles[0]);
    const tokens = anchor.toLowerCase().split(/[^a-z0-9_]+/).filter(t => t.length >= 3);
    let bestIdx = -1;
    let bestScore = 0;
    for (let idx = 0; idx < srcLines.length; idx++) {
      const lineTrim = srcLines[idx].trim();
      if (!lineTrim) continue;
      let score = 0;
      if (lineTrim.includes(anchor) || anchor.includes(lineTrim)) {
        score = 1;
      } else if (tokens.length) {
        const lower = lineTrim.toLowerCase();
        let hits = 0;
        for (const tok of tokens) if (lower.includes(tok)) hits++;
        score = hits / tokens.length;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }
    if (bestIdx < 0 || bestScore < 0.45) return '';
    const start = Math.max(0, bestIdx - 2);
    const end = Math.min(srcLines.length - 1, bestIdx + 2);
    const snippet = srcLines.slice(start, end + 1)
      .map((l, off) => `L${start + off + 1}: ${l.slice(0, 120)}`)
      .join('\n');
    return ` Closest lines near L${bestIdx + 1}:\n${snippet}\nUse the exact text from the current file.`;
  };
  const spans = [];
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    if (!hunk || typeof hunk.oldText !== 'string' || !hunk.oldText.length || typeof hunk.newText !== 'string') {
      throw error('INVALID_TOOL', 'Patch hunk requires non-empty oldText and string newText.');
    }
    const found = findUniqueHunkSpan(text, hunk.oldText);
    if (found.ambiguous) {
      throw error('PATCH_AMBIGUOUS', hasEdits ? `edits[${i}].oldText matched multiple locations in the current file; include more surrounding context.` : 'oldText matched multiple locations in the current file; include more surrounding context.');
    }
    if (found.notFound) {
      const hint = findClosestSnippetHint(text, hunk.oldText);
      throw error('PATCH_NOT_FOUND', `${hasEdits ? `edits[${i}].oldText` : 'oldText'} was not found in the current file.${hint}`);
    }
    let replacement = hunk.newText;
    const matchedOriginal = text.slice(found.start, found.end);
    if (found.tier === 'trim') {
      const origFirst = matchedOriginal.split(/\r?\n/).find(l => l.trim().length > 0) || '';
      const oldFirst = hunk.oldText.split(/\r?\n/).find(l => l.trim().length > 0) || '';
      const origIndent = (origFirst.match(/^[ \t]*/) || [''])[0];
      const oldIndent = (oldFirst.match(/^[ \t]*/) || [''])[0];
      if (origIndent !== oldIndent) {
        replacement = replacement.split('\n').map(line => {
          if (!line.trim()) return line;
          if (line.startsWith(oldIndent)) return origIndent + line.slice(oldIndent.length);
          return origIndent + line.replace(/^[ \t]*/, '');
        }).join('\n');
      }
    }
    if (text.includes('\r\n') && !replacement.includes('\r\n') && replacement.includes('\n')) {
      replacement = replacement.replace(/\n/g, '\r\n');
    }
    spans.push({ start: found.start, end: found.end, newText: replacement });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i - 1].end > spans[i].start) {
      throw error('PATCH_OVERLAP', 'Patch edits overlap in the target file.');
    }
  }
  let content = text;
  for (let i = spans.length - 1; i >= 0; i--) {
    content = content.slice(0, spans[i].start) + spans[i].newText + content.slice(spans[i].end);
  }
  return content;
}

/**
 * @typedef {{epoch?: number, signal?: AbortSignal, expectedHash?: string, readOnly?: boolean,
 *   onOutput?: Function, outbound?: import('./web-fetch.mjs').WebOptions & { getPrivacy?: Function },
 *   transfer?: boolean, authorize?: (task: object) => boolean, reviewedTarget?: object }} ExecutionOptions
 */
export class Broker {
  /** @type {ReturnType<typeof import('./project-connections.mjs').createProjectConnections>} */
  projectConnections;
  /** @type {(providerId: string) => boolean} */
  providerSupportsVision;
  /** @type {import('./task-timers.mjs').TaskTimerManager} */
  timers;
  /** @type {{ configure(id: string, options: object, meta: { source: string }): { autopilot: Record<string, unknown> }, stop(id: string, options: object): void }} */
  autopilot;

  constructor({ store, evaluator, faultInjector, memory, browser, daemons, mcpRegistry }) {
    this.store = store;
    this.evaluator = evaluator;
    this.faultInjector = faultInjector;
    this.memory = memory || new MemoryStore(store);
    this.browser = browser || new BrowserPool();
    this.daemons = daemons || new ProcessDaemonPool();
    this.readImageObs = new Map();
    this.locks = new Map();
    this.mcpRegistry = mcpRegistry || createMcpRegistry(store?.dataDir);
    this.mcpPool = new McpPool();
  }
  async close() {
    this.projectConnections?.revoke();
    this.readImageObs.clear();
    await this.mcpRegistry.clearTransient();
    await Promise.all([this.browser.closeAll(), this.daemons.closeAll(), this.mcpPool.closeAll()]);
  }
  addReadImage(taskId, image) {
    const list = this.readImageObs.get(taskId) || [];
    list.push(image);
    if (list.length > 6) list.shift();
    this.readImageObs.set(taskId, list);
  }
  peekReadImages(taskId) {
    const imgs = this.readImageObs.get(taskId);
    return imgs && imgs.length ? [...imgs] : [];
  }
  clearReadImages(taskId) {
    this.readImageObs.delete(taskId);
  }
  consumeReadImages(taskId) {
    const imgs = this.peekReadImages(taskId);
    this.readImageObs.delete(taskId);
    return imgs;
  }
  assertCurrent(taskId, epoch, signal) {
    const task = this.store.requireTask(taskId);
    if (signal?.aborted || task.epoch !== epoch || !activeStates.has(task.status)) throw error('STALE_RUN', 'Run no longer owns tool dispatch.');
    if (task.crewMember) {
      const crew = this.store.getCrew(task.crewMember.runId);
      const parent = this.store.getTask(task.crewMember.parentId);
      if (!crew || crew.parentId !== task.crewMember.parentId || crew.members?.[task.crewMember.role] !== task.id || !parent || parent.epoch !== crew.parentEpoch
        || !['running', 'verifying'].includes(crew.status) || !Number.isFinite(crew.deadlineAt) || Date.now() >= crew.deadlineAt)
        throw error('STALE_RUN', 'Crew no longer owns tool dispatch.');
    }
    return task;
  }
  async execute(taskId, call, options = {}) {
    const previous = this.locks.get(taskId) || Promise.resolve();
    const execution = previous.catch(() => {}).then(() => this._execute(taskId, call, options));
    this.locks.set(taskId, execution);
    try { return await execution; } finally { if (this.locks.get(taskId) === execution) this.locks.delete(taskId); }
  }
  async executeReadBatch(taskId, calls, options = {}) {
    const previous = this.locks.get(taskId) || Promise.resolve();
    const execution = previous.catch(() => {}).then(() => this._executeReadBatch(taskId, calls, options));
    this.locks.set(taskId, execution);
    try { return await execution; } finally { if (this.locks.get(taskId) === execution) this.locks.delete(taskId); }
  }
  async serialize(taskId, fn) {
    const previous = this.locks.get(taskId) || Promise.resolve();
    const run = previous.catch(() => {}).then(() => fn());
    this.locks.set(taskId, run);
    try { return await run; } finally { if (this.locks.get(taskId) === run) this.locks.delete(taskId); }
  }
  async _runReadOnly(task, taskId, call, /** @type {ExecutionOptions} */ { signal, outbound } = {}) {
    if (call.name === 'repo.list') {
      await resolveTaskTargetRoot(task, '', { writing: false });
      const snapshot = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
      const files = snapshot.files.map(({ path: filePath, sha256: digest, bytes }) => ({ path: filePath, sha256: digest, bytes }));
      for (const grant of Array.isArray(task.extraDirectories) ? task.extraDirectories : []) {
        if (!grant?.path || !grant?.alias) continue;
        await verifyDirectoryIdentity(grant.path, grant.identity, {
          code: 'EXTRA_DIR_UNAVAILABLE',
          label: `Extra directory "${grant.alias}"`,
        });
        const extraSnap = await snapshotWorkspace(grant.path, { expectedRoot: grant.path });
        for (const f of extraSnap.files) {
          if (holdsCredentials(f.path)) continue;
          files.push({ path: `@extra/${grant.alias}/${f.path}`, sha256: f.sha256, bytes: f.bytes });
        }
      }
      return { ok: true, files };
    }
    if (call.name === 'repo.read') {
      const rawReadPath = String(call.args.path || '').trim();
      if (/^(?:https?:\/\/|\/api\/tasks\/)/i.test(rawReadPath)) {
        throw error('INVALID_TOOL', 'repo.read expects a workspace-relative path (or @artifacts/<file>), not an HTTP or API URL. Browser screenshots are already attached directly to vision-capable models and saved at @artifacts/browser-screenshot.png.');
      }
      if (/^(?:\.\/)?\.g0dc0d3(?:\/|$)/.test(rawReadPath)) {
        throw error('PATH_DENIED', '.g0dc0d3/ is internal harness storage and cannot be read with repo.read. Use @artifacts/ for task-generated artifacts and @artifacts/browser-screenshot.png for the latest browser screenshot.');
      }
      const targetScope = await resolveTaskTargetRoot(task, call.args.path, { writing: false, dataDir: this.store?.dataDir });
      const inspected = await scopedPath(targetScope.root, targetScope.relPath, { withStat: true });
      const imgMime = IMAGE_EXT_MIME.get(path.extname(inspected.target).toLowerCase());
      if (imgMime) {
        const imgData = await readBoundedFile(inspected.target, MAX_IMAGE_READ_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat });
        if (!hasValidImageMagic(imgData, imgMime)) {
          throw error('READ_LIMIT', `File "${call.args.path}" does not contain valid ${imgMime} image data.`);
        }
        const digest = sha256(imgData);
        const canSee = typeof this.providerSupportsVision !== 'function' || this.providerSupportsVision(task.providerId);
        if (canSee) this.addReadImage(taskId, { dataUrl: `data:${imgMime};base64,${imgData.toString('base64')}`, mediaType: imgMime });
        const about = `Image file: ${call.args.path} (${imgData.byteLength} bytes, ${imgMime})`;
        const note = canSee ? `[${about} — attached to your visual observations for direct inspection.]`
          : `[${about}. You cannot see it, because the active model reads only text. Do not guess what it shows. Use other evidence, or tell the user that a model with vision is needed.]`;
        return {
          ok: true, path: call.args.path, content: note, sha256: digest,
          offset: 0, totalChars: note.length, nextOffset: null, truncated: false,
          mimeType: imgMime, imageAttached: canSee,
        };
      }
      const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;
      const data = await readBoundedFile(inspected.target, MAX_READ_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat });
      const decodedFile = decodeAnyText(data);
      if (!decodedFile) throw error('READ_LIMIT', `This is a binary file, so its bytes cannot be shown as text. ${binaryAdvice(inspected.target)}`);
      const text = decodedFile.text, encoding = decodedFile.encoding === 'utf-8' ? {} : { encoding: decodedFile.encoding };
      const lineMode = call.args.startLine !== undefined || call.args.endLine !== undefined;
      if (lineMode) {
        if (call.args.startLine !== undefined && call.args.endLine !== undefined && call.args.endLine < call.args.startLine) {
          throw error('INVALID_TOOL', 'endLine must be greater than or equal to startLine.');
        }
        const lineStarts = [0];
        for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1);
        const totalLines = text.length === 0 ? 0 : (text.endsWith('\n') ? lineStarts.length - 1 : lineStarts.length);
        const startLine = call.args.startLine ?? 1;
        const maxEndLine = startLine + 749;
        const requestedEnd = call.args.endLine !== undefined ? Math.min(call.args.endLine, maxEndLine) : maxEndLine;
        if (totalLines === 0 || startLine > totalLines) {
          return {
            ok: true, path: call.args.path, ...encoding, content: '', sha256: sha256(data),
            offset: text.length, totalChars: text.length, nextOffset: null,
            truncated: startLine > 1 && text.length > 0,
            startLine, endLine: totalLines === 0 ? 0 : Math.min(requestedEnd, totalLines), totalLines
          };
        }
        const endLine = Math.min(requestedEnd, totalLines);
        const startChar = lineStarts[startLine - 1];
        const endCharRaw = endLine < totalLines ? lineStarts[endLine] : text.length;
        const maxChars = call.args.limit || 131072;
        const endChar = Math.min(endCharRaw, startChar + maxChars);
        let actualEndLine = endLine;
        if (endChar < endCharRaw) {
          actualEndLine = startLine;
          while (actualEndLine < endLine && lineStarts[actualEndLine] < endChar) actualEndLine += 1;
        }
        return {
          ok: true, path: call.args.path, ...encoding, content: text.slice(startChar, endChar), sha256: sha256(data),
          offset: startChar, totalChars: text.length, nextOffset: endChar < text.length ? endChar : null,
          truncated: startChar > 0 || endChar < text.length,
          startLine, endLine: actualEndLine, totalLines
        };
      }
      const offset = call.args.offset || 0, limit = call.args.limit || 32768;
      const end = Math.min(offset + limit, text.length);
      return { ok: true, path: call.args.path, ...encoding, content: text.slice(offset, end), sha256: sha256(data), offset, totalChars: text.length, nextOffset: end < text.length ? end : null, truncated: offset > 0 || end < text.length };
    }
    if (call.name === 'repo.search') {
      const targetScope = await resolveTaskTargetRoot(task, call.args.path || '', { writing: false, dataDir: this.store?.dataDir });
      const searchScope = targetScope.relPath ? await scopedSearchPath(targetScope.root, targetScope.relPath) : null;
      const globMatcher = call.args.glob ? compileGlob(call.args.glob) : null;
      const whole = await snapshotWorkspace(targetScope.root, { expectedRoot: targetScope.root, searchPath: searchScope?.normalized });
      const snapshot = targetScope.isExtra ? { ...whole, files: whole.files.filter(file => !holdsCredentials(file.path)) } : whole;
      const prefix = targetScope.isArtifacts ? '@artifacts/' : (targetScope.isExtra ? `@extra/${targetScope.grant.alias}/` : '');
      for (const file of snapshot.files) if (file.encoding) {
        const bytes = await scopedPath(targetScope.root, file.path, { withStat: true }).then(({ target, stat }) => readBoundedFile(target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: stat })).catch(() => null);
        file.content = bytes && decodeAnyText(bytes)?.text || null;
      }
      const files = snapshot.files.filter(file => file.content !== null
        && (!searchScope || !searchScope.normalized || (searchScope.isDir ? (file.path === searchScope.normalized || file.path.startsWith(searchScope.normalized + '/')) : file.path === searchScope.normalized))
        && (!globMatcher || globMatcher(file.path)))
        .map(file => prefix ? { ...file, path: prefix + file.path } : file);
      const matches = [], limit = call.args.limit ?? 40; let truncated = false;
      if (call.args.regex) return regexSearch(files, call.args.query, limit, { signal });
      for (const file of files) {
        const lines = file.content.split('\n');
        for (let line = 0; line < lines.length; line++) {
          const index = lines[line].indexOf(call.args.query);
          if (index >= 0) {
            if (matches.length === limit) { truncated = true; break; }
            matches.push({ path: file.path, line: line + 1, text: lines[line].slice(Math.max(0, index - 80), index + 240), sha256: file.sha256 });
          }
        }
        if (truncated) break;
      }
      return { ok: true, matches, truncated };
    }
    if (call.name === 'repo.glob') {
      const rawPattern = String(call.args.pattern || '').trim();
      const artRef = parseArtifactsRef(rawPattern);
      const extraRef = parseExtraDirRef(rawPattern);
      const isExternalPattern = Boolean(artRef) || Boolean(extraRef) || rawPattern.startsWith('~/') || path.isAbsolute(rawPattern);
      let globRoot = task.workspace;
      let globPattern = rawPattern || '**/*';
      let prefix = '';
      if (isExternalPattern) {
        const targetScope = await resolveTaskTargetRoot(task, rawPattern, { writing: false, dataDir: this.store?.dataDir });
        globRoot = targetScope.root;
        globPattern = targetScope.relPath || '**/*';
        prefix = targetScope.isArtifacts ? '@artifacts/' : (targetScope.isExtra ? `@extra/${targetScope.grant.alias}/` : '');
      } else {
        await resolveTaskTargetRoot(task, '', { writing: false, dataDir: this.store?.dataDir });
      }
      const matcher = compileGlob(globPattern);
      const { files, truncated } = await globWorkspace(globRoot, matcher, { limit: call.args.limit ?? 200, expectedRoot: globRoot });
      return { ok: true, files: prefix ? files.map(f => ({ ...f, path: prefix + f.path })) : files, truncated };
    }
    if (call.name === 'repo.symbols') {
      const targetScope = await resolveTaskTargetRoot(task, call.args?.path || '', { writing: false, dataDir: this.store?.dataDir });
      const searchScope = targetScope.relPath ? await scopedSearchPath(targetScope.root, targetScope.relPath) : null;
      const symRes = await queryWorkspaceSymbols(targetScope.root, { ...(call.args || {}), path: searchScope?.normalized || '' });
      if ((targetScope.isExtra || targetScope.isArtifacts) && symRes?.ok) {
        const prefix = targetScope.isArtifacts ? '@artifacts/' : `@extra/${targetScope.grant.alias}/`;
        if (Array.isArray(symRes.symbols)) symRes.symbols = symRes.symbols.map(s => ({ ...s, path: prefix + s.path }));
        if (Array.isArray(symRes.overview)) symRes.overview = symRes.overview.map(f => ({ ...f, path: prefix + f.path }));
        if (Array.isArray(symRes.references)) symRes.references = symRes.references.map(r => ({ ...r, path: prefix + r.path }));
      }
      return symRes;
    }
    if (call.name === 'tools.discover') {
      return { ok: true, group: call.args.group, note: 'Check the next tool list. Only enabled tools are shown. Normal approvals still apply.' };
    }
    if (call.name === 'task.history') {
      return this.store.searchEvents(taskId, call.args);
    }
    if (call.name === 'memory.search') {
      if (outbound?.privacy?.ephemeralSession || task?.contextMode === 'clean') {
        const isClean = task?.contextMode === 'clean' && !outbound?.privacy?.ephemeralSession;
        return { ok: false, error: { code: isClean ? 'CLEAN_SLATE' : 'EPHEMERAL_SESSION', message: isClean ? 'Clean Slate mode is active — cross-session memory search is disabled for this conversation.' : 'Ephemeral / Burn Bag mode is active — cross-session memory search is paused.' } };
      }
      const requestedScope = call.args.scope || 'all';
      const projectScope = `project:${task.sourcePath || task.workspace}`;
      const scope = requestedScope === 'global' ? 'global' : projectScope;
      const includeGlobal = requestedScope === 'all';
      return this.memory.searchMemories({
        query: call.args.query || '',
        scope,
        includeGlobal,
        includeMuted: false,
        limit: call.args.limit ?? 10
      });
    }
    if (call.name === 'memory.recall_chats') {
      const currentPrivacy = outbound?.getPrivacy?.() || this.store.getLocalState('privacySettings', {});
      if (currentPrivacy.recallOtherChats === false || outbound?.privacy?.recallOtherChats === false) {
        return { ok: false, error: { code: 'CROSS_CHAT_RECALL_DISABLED', message: 'Other-chat context is disabled in Settings. Saved memory notes have separate controls.' } };
      }
      if (outbound?.privacy?.ephemeralSession || task?.contextMode === 'clean' || task?.contextMode === 'minimal') {
        const mode = task?.contextMode;
        const code = outbound?.privacy?.ephemeralSession ? 'EPHEMERAL_SESSION' : (mode === 'clean' ? 'CLEAN_SLATE' : 'MINIMAL_CONTEXT');
        const message = outbound?.privacy?.ephemeralSession
          ? 'Ephemeral / Burn Bag mode is active — cross-chat recall is paused.'
          : (mode === 'clean'
            ? 'Clean Slate mode is active — cross-chat recall is disabled for this conversation.'
            : 'Minimal Context mode is active — cross-chat transcript recall is disabled.');
        return { ok: false, error: { code, message } };
      }
      const conversations = this.store.searchPastConversations({
        query: call.args?.query || '',
        excludeTaskId: taskId,
        limit: call.args?.limit ?? 6,
        maxExcerptChars: 420,
      });
      return { ok: true, conversations };
    }
    if (call.name === 'process.logs') {
      return this.daemons.logs(taskId, call.args || {});
    }
    if (call.name === 'mcp.list') {
      const dataDir = this.store?.dataDir;
      if (!dataDir) return { ok: true, servers: [] };
      const map = await this.mcpRegistry.load({ taskId });
      const enabled = Object.values(map).filter(s => s && s.enabled !== false && (!call.args?.server || s.name === call.args.server));
      const servers = [];
      for (const srv of enabled) {
        if (call.args?.probe && !task.planMode) {
          const res = await probeMcpServer(await withFreshToken(this.mcpRegistry, srv, { signal }).catch(() => srv), undefined, { ...(outbound || {}), privacy: outbound?.privacy || null, task, taskId, signal });
          servers.push({
            name: srv.name,
            description: srv.description || '',
            command: srv.command,
            transport: srv.url ? 'http' : 'stdio',
            ...(res.resources ? { resources: res.resources } : {}),
            ...(res.prompts ? { prompts: res.prompts } : {}),
            tools: res.tools || [],
            toolSchemas: res.toolSchemas || [],
            ok: Boolean(res.ok),
            ...(res.error ? { error: String(res.error).slice(0, 300) } : {}),
          });
        } else {
          servers.push({ name: srv.name, description: srv.description || '', command: srv.command, transport: srv.url ? 'http' : 'stdio' });
        }
      }
      return { ok: true, servers };
    }
    if (call.name === 'git.diff') {
      const diff = await hasGit(task.workspace) ? await gitDiff(task.workspace, { base: call.args.base }) : '';
      return { ok: true, status: await gitStatus(task.workspace), diff };
    }
    if (call.name === 'git.log') {
      const limit = call.args.limit || 20;
      const log = await hasGit(task.workspace) ? await gitLog(task.workspace, { limit }) : '';
      return { ok: true, log };
    }
    if (call.name === 'web.fetch') {
      const res = await safeWebFetch(call.args, { signal, ...(outbound || {}) });
      return res?.ok ? { ...res, untrustedExternalContent: true } : res;
    }
    if (call.name === 'web.search') {
      const res = await safeWebSearch(call.args, { signal, ...(outbound || {}) });
      if (!res?.ok) return res;
      const empty = !Array.isArray(res.results) || res.results.length === 0;
      return {
        ...res,
        untrustedExternalContent: true,
        ...(empty ? { note: 'The search provider explicitly reported no matches for this query. This is not evidence that the requested information does not exist. Use a materially different query or another available source when more evidence is needed.' } : {}),
      };
    }
    if (call.name === 'browser.snapshot') {
      const res = await this.browser.snapshot(taskId, call.args, { signal });
      return res?.ok ? { ...res, untrustedExternalContent: true } : res;
    }
    if (call.name === 'browser.screenshot') {
      const res = await this.browser.screenshot(taskId, call.args, { signal });
      if (!res?.ok) return res;
      let artifactPath;
      const shot = this.browser.getLatestScreenshot?.(taskId);
      const isEphemeral = Boolean(outbound?.privacy?.ephemeralSession);
      try {
        if (!isEphemeral && shot?.buffer && shot.buffer.byteLength > 0 && this.store?.dataDir) {
          const artScope = await resolveTaskTargetRoot(task, '@artifacts/browser-screenshot.png', { writing: true, dataDir: this.store.dataDir });
          await applyFileEffect(artScope, { op: 'write', data: shot.buffer.toString('base64') }, { signal });
          artifactPath = '@artifacts/browser-screenshot.png';
        }
      } catch {}
      const shotFitsVision = Boolean(shot?.buffer && shot.buffer.byteLength > 0 && shot.buffer.byteLength <= 2 * 1024 * 1024);
      const supportsVision = (typeof this.providerSupportsVision === 'function'
        ? this.providerSupportsVision(task.providerId)
        : true) && shotFitsVision;
      const note = supportsVision
        ? `Image is attached directly to your next turn as a visual observation${artifactPath ? ` (also saved to ${artifactPath})` : ''}. Do not call repo.read on screenshotUrl.`
        : `Screenshot captured for the user's live viewer${artifactPath ? ` (saved to ${artifactPath})` : ''}. Your active model is text-only and cannot view images — use browser.snapshot or browser.eval to inspect page text and DOM instead of taking more screenshots.`;
      return {
        ...res,
        ...(artifactPath ? { artifactPath } : {}),
        visualAttached: Boolean(supportsVision),
        note,
      };
    }
    throw error('INVALID_TOOL', `Unsupported read-only tool: ${call.name}`);
  }
  async _executeReadBatch(taskId, calls, /** @type {ExecutionOptions} */ { epoch, signal, outbound } = {}) {
    const task = this.assertCurrent(taskId, epoch, signal);
    if (!Array.isArray(calls) || !calls.length) return [];
    const allowed = new Set(taskTools(task).map(tool => tool.name));
    // Pass 1: pure validation over all calls before mutating durable state or reconciling.
    const planned = [];
    const batchSeen = new Map();
    for (const call of calls) {
      if (!call || typeof call.id !== 'string' || !call.id || call.id.length > 240 || !READ_ONLY_TOOLS.has(call.name) || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)) {
        throw error('INVALID_TOOL', 'Read batch accepts valid read-only tool calls only.');
      }
      if (!allowed.has(call.name)) throw error('PERMISSION_DENIED', 'Tool is not permitted in the current task mode.');
      let validationError = null;
      try {
        validateTool(call.name, call.args);
      } catch (cause) {
        if (cause?.code === 'INVALID_TOOL') validationError = cause;
        else throw cause;
      }
      const argsHash = sha256(stableJson(call.args));
      const id = `${taskId}:${call.id}`;
      if (batchSeen.has(id)) {
        const prev = batchSeen.get(id);
        if (prev.name !== call.name || prev.argsHash !== argsHash) throw error('OPERATION_ID_COLLISION', 'A tool call ID was reused with different arguments.');
        planned.push({ call, id, argsHash, aliasOf: prev });
        continue;
      }
      const existing = this.store.getOperation(id);
      if (existing && (existing.name !== call.name || existing.argsHash !== argsHash)) {
        throw error('OPERATION_ID_COLLISION', 'A tool call ID was reused with different arguments.');
      }
      const entry = { call, id, argsHash, existing, reused: false, operation: null, result: null, validationError };
      batchSeen.set(id, { name: call.name, argsHash, entry });
      planned.push(entry);
    }
    // Pass 2: settle cached/reconciled entries and check unresolved task operations.
    let hasFresh = false;
    for (const entry of planned) {
      if (entry.aliasOf) continue;
      if (entry.existing) {
        let operation = entry.existing;
        if (operation.status === 'succeeded' || operation.status === 'failed') {
          this.store.appendEvent(taskId, 'tool.reused', { operationId: entry.id, status: operation.status });
          entry.reused = true;
          entry.result = operation.result;
          continue;
        }
        operation = await this.reconcile(operation);
        if (operation.status === 'succeeded' || operation.status === 'failed') {
          entry.reused = true;
          entry.result = operation.result;
          continue;
        }
        throw error('OUTCOME_UNKNOWN', 'A previous tool operation has an unresolved outcome.');
      }
      hasFresh = true;
    }
    if (hasFresh && this.store.getOperations(taskId).some(other => !['succeeded', 'failed'].includes(other.status))) {
      throw error('OUTCOME_UNKNOWN', 'Resolve this task’s pending or uncertain tool effects before dispatching another operation.');
    }
    const entries = planned;
    const freshEntries = entries.filter(entry => !entry.reused && !entry.aliasOf);
    for (const entry of freshEntries) {
      entry.operation = { id: entry.id, taskId, callId: entry.call.id, name: entry.call.name, args: entry.call.args, argsHash: entry.argsHash, epoch, status: 'prepared', createdAt: new Date().toISOString() };
      this.store.putOperation(entry.operation, 'tool.started');
    }
    // Deduplicate identical read-only calls within the same batch by (name, argsHash)
    // so parallel duplicate hallucinations (e.g. 6x identical web.fetch) only run once.
    const firstIds = new Map();
    const outcomes = await Promise.all(freshEntries.map(async entry => {
      if (entry.validationError) return { entry, ok: false, cause: entry.validationError };
      const sig = `${entry.call.name}:${entry.argsHash}`;
      if (firstIds.has(sig)) return { entry, ok: true, result: deduped(firstIds.get(sig)) };
      firstIds.set(sig, entry.call.id);
      try {
        if (this.faultInjector) await this.faultInjector('after_prepare', { taskId, operation: entry.operation });
        this.assertCurrent(taskId, epoch, signal);
        const result = await this._runReadOnly(task, taskId, entry.call, { signal, outbound });
        validateTool(entry.call.name, result, { result: true });
        return { entry, ok: true, result };
      } catch (cause) {
        return { entry, ok: false, cause };
      }
    }));
    const fatalCause = outcomes.find(o => !o.ok && (o.cause?.code === 'STALE_RUN' || o.cause?.simulateCrash))?.cause || null;
    if (fatalCause) {
      if (!fatalCause.simulateCrash) {
        for (const entry of freshEntries) this.store.deletePreparedOperation?.(entry.id);
      }
      throw fatalCause;
    }
    // Re-check epoch/signal before durably committing read results from a potentially superseded epoch.
    try {
      this.assertCurrent(taskId, epoch, signal);
    } catch (staleErr) {
      for (const entry of freshEntries) this.store.deletePreparedOperation?.(entry.id);
      throw staleErr;
    }
    for (const outcome of outcomes) {
      const { entry } = outcome;
      if (outcome.ok) {
        entry.operation.status = 'succeeded';
        entry.operation.result = outcome.result;
        entry.operation.finishedAt = new Date().toISOString();
        this.store.putOperation(entry.operation, 'tool.completed', { operationId: entry.id, name: entry.operation.name, result: outcome.result });
        entry.result = outcome.result;
      } else {
        const cause = outcome.cause;
        const boundaryCategory = classifyBoundaryError(cause);
        const isToolTimeout = !signal?.aborted && (
          cause?.name === 'TimeoutError'
          || cause?.cause?.name === 'TimeoutError'
          || cause?.code === 'ABORT_ERR'
          || cause?.name === 'AbortError'
        );
        const errCode = isToolTimeout
          ? 'TOOL_TIMEOUT'
          : (typeof cause?.code === 'string' && cause.code ? cause.code : 'TOOL_ERROR');
        const errMsg = isToolTimeout
          ? `${entry.operation.name} timed out before completing.`
          : String(cause?.message || 'Tool execution failed.');
        entry.operation.status = 'failed';
        entry.operation.result = { ok: false, error: { code: errCode, message: errMsg, ...(boundaryCategory ? { boundaryCategory } : {}) } };
        entry.operation.finishedAt = new Date().toISOString();
        this.store.putOperation(entry.operation, 'tool.completed', { operationId: entry.id, name: entry.operation.name, status: entry.operation.status, result: entry.operation.result });
        entry.result = entry.operation.result;
      }
    }
    return entries.map(entry => entry.aliasOf ? entry.aliasOf.entry.result : entry.result);
  }
  async _execute(taskId, call, /** @type {ExecutionOptions} */ { epoch, signal, expectedHash, onOutput, outbound, transfer = false, authorize, reviewedTarget, readOnly = false } = {}) {
    const task = this.assertCurrent(taskId, epoch, signal);
    if (!call || typeof call.id !== 'string' || !call.id || call.id.length > 240 || !TOOLS.some(tool => tool.name === call.name) || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)) throw error('INVALID_TOOL', 'Invalid tool call identity, name, or arguments.');
    if (authorize && !authorize(task)) throw error('PERMISSION_DENIED', 'Access changed before dispatch.');
    // A stale check request can receive a no-effect explanation, but never
    // gains execution permission or bypasses the Challenger's read-only role.
    const unavailableCheck = call.name === 'check.run' && conversationWithoutChecks(task) && task.crewMember?.role !== 'challenger' && task.planMode !== true;
    if (!taskTools(task).some(tool => tool.name === call.name) && !unavailableCheck) {
      throw error('PERMISSION_DENIED', task.planMode === true
        ? 'Plan mode is read-only; switch to build mode before editing files or running commands.'
        : 'Tool is not permitted in the current task mode.');
    }
    validateTool(call.name, call.args);
    if (['process.run', 'process.start'].includes(call.name) && call.args.connection &&
      !this.projectConnections?.list(task, outbound?.privacy).some(c => c.name === call.args.connection && c.granted)) {
      throw error('PROJECT_ACCESS_REQUIRED', 'This command needs Shell network and an approved saved connection for this chat.');
    }
    const argsHash = sha256(stableJson(call.args));
    const id = `${taskId}:${call.id}`;
    let operation = this.store.getOperation(id);
    if (operation) {
      if (operation.name !== call.name || operation.argsHash !== argsHash) throw error('OPERATION_ID_COLLISION', 'A tool call ID was reused with different arguments.');
      if (operation.status === 'succeeded' || operation.status === 'failed') {
        this.store.appendEvent(taskId, 'tool.reused', { operationId: id, status: operation.status });
        return operation.result;
      }
      operation = await this.reconcile(operation);
      if (operation.status === 'succeeded' || operation.status === 'failed') return operation.result;
      throw error('OUTCOME_UNKNOWN', 'A previous tool operation has an unresolved outcome.');
    }
    // A new logical operation cannot pass an unresolved effect elsewhere in
    // this task, even if a controller incorrectly attempts a provider fallback.
    // Cached settled results and same-ID reconciliation above remain safe.
    if (this.store.getOperations(taskId).some(other => !['succeeded', 'failed'].includes(other.status))) throw error('OUTCOME_UNKNOWN', 'Resolve this task’s pending or uncertain tool effects before dispatching another operation.');
    operation = { id, taskId, callId: call.id, name: call.name, args: call.args, argsHash, epoch, status: 'prepared', createdAt: new Date().toISOString() };
    this.store.putOperation(operation, 'tool.started');
    try {
      if (this.faultInjector) await this.faultInjector('after_prepare', { taskId, operation });
      this.assertCurrent(taskId, epoch, signal);
      let result;
      if (READ_ONLY_TOOLS.has(call.name)) {
        result = await this._runReadOnly(task, taskId, call, { signal, outbound });
      } else if (call.name === 'repo.write' || call.name === 'repo.patch') {
        if (call.name === 'repo.write' && (typeof call.args.content !== 'string' || call.args.content.includes('\0') || Buffer.byteLength(call.args.content) > MAX_EDITABLE_FILE_BYTES)) throw error('INVALID_TOOL', `Write content must be a UTF-8 text string without NUL bytes up to ${Math.round(MAX_EDITABLE_FILE_BYTES / (1024 * 1024))} MiB.`);
        const targetScope = await resolveTaskTargetRoot(task, call.args.path, { writing: true, dataDir: this.store?.dataDir });
        const inspected = await scopedPath(targetScope.root, targetScope.relPath, { writing: true, withStat: true });
        const target = inspected.target;
        const previous = await readBoundedFile(target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat }).catch(cause => { if (cause.code === 'ENOENT') return null; throw cause; });
        const previousMode = previous === null ? 0o644 : (inspected.stat?.mode ?? 0o644) & 0o777;
        const preHash = previous === null ? null : sha256(previous);
        const effectiveExpectedHash = Object.hasOwn(call.args, 'expectedHash') ? call.args.expectedHash : expectedHash;
        if (effectiveExpectedHash !== undefined && effectiveExpectedHash !== preHash) throw error('PREIMAGE_MISMATCH', 'File changed since the expected snapshot; read it again.');
        let content = call.args.content;
        const decodedPrevious = previous === null ? null : decodeAnyText(previous);
        if (call.name === 'repo.patch') {
          const text = decodedPrevious?.text ?? null;
          if (text === null) throw error('PATCH_TARGET_INVALID', 'Patch target must be an existing text file.');
          content = applyPatchText(text, call.args);
          if (Buffer.byteLength(content) > MAX_EDITABLE_FILE_BYTES) throw error('WRITE_LIMIT', `Patched file would exceed the ${Math.round(MAX_EDITABLE_FILE_BYTES / (1024 * 1024))} MiB text file limit.`);
        }
        // A model does not send back the invisible mark at the start of some Windows files. Without it they cannot be read again.
        if (call.name === 'repo.write' && decodedPrevious?.text?.startsWith('\uFEFF') && !content.startsWith('\uFEFF')) content = '\uFEFF' + content;
        assertSecretsKept(decodedPrevious?.text, content);
        operation.preHash = preHash;
        // Keep the file's own encoding: other programs still expect it.
        const data = encodeText(content, decodedPrevious?.encoding);
        if (!data) throw error('INVALID_TOOL', `This file is ${decodedPrevious.encoding} text and the new content has a character that encoding does not have. Use a plain equivalent, or convert the file with a command if that is what was asked.`);
        operation.postHash = sha256(data);
        if (call.name === 'repo.patch' && operation.postHash === preHash) {
          // A matched patch may still leave every byte unchanged. Preserve the
          // current verification and tell the model why there is no new evidence.
          result = { ok: true, skipped: true, code: 'PATCH_UNCHANGED', path: call.args.path,
            sha256: preHash, bytes: previous.length,
            message: 'Patch left the file unchanged. Compare the requested result with the current text before proposing a different edit.' };
        } else {
          // Preparation failures are known failures: no target rename has been
          // attempted yet. Persist the intended hashes before preparing the file.
          this.store.putOperation(operation);
          this.assertCurrent(taskId, epoch, signal);
          const recheckScope = await resolveTaskTargetRoot(this.store.requireTask(taskId), call.args.path, { writing: true, dataDir: this.store?.dataDir });
          this.assertCurrent(taskId, epoch, signal);
          if (this.store.requireTask(taskId).verification) this.store.updateTask(taskId, current => { current.verification = null; return current; });
          operation.status = 'dispatching';
          this.store.putOperation(operation);
          await applyFileEffect(recheckScope, { op: 'write', data: data.toString('base64'), mode: previousMode, expectedHash: preHash }, { signal });
          operation.effectObserved = true;
          if (this.faultInjector) await this.faultInjector('after_effect', { taskId, operation });
          const diagnostics = await checkSyntaxDiagnostics(call.args.path, content).catch(() => null);
          result = { ok: true, path: call.args.path, sha256: operation.postHash, bytes: data.length, ...(diagnostics?.length ? { diagnostics } : {}) };
        }
      } else if (call.name === 'repo.delete') {
        const targetScope = await resolveTaskTargetRoot(task, call.args.path, { writing: true, dataDir: this.store?.dataDir });
        const inspected = await scopedPath(targetScope.root, targetScope.relPath, { writing: true, withStat: true });
        const previous = await readBoundedFile(inspected.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat });
        const preHash = sha256(previous);
        const effectiveExpectedHash = Object.hasOwn(call.args, 'expectedHash') ? call.args.expectedHash : expectedHash;
        if (effectiveExpectedHash !== undefined && effectiveExpectedHash !== preHash) throw error('PREIMAGE_MISMATCH', 'File changed since the expected snapshot; read it again.');
        operation.preHash = preHash;
        operation.postHash = null;
        this.store.putOperation(operation);
        this.assertCurrent(taskId, epoch, signal);
        const recheckScope = await resolveTaskTargetRoot(this.store.requireTask(taskId), call.args.path, { writing: true, dataDir: this.store?.dataDir });
        const beforeDelete = await scopedPath(recheckScope.root, recheckScope.relPath, { writing: true, withStat: true });
        const immediatelyBefore = await readBoundedFile(beforeDelete.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: beforeDelete.stat });
        if (sha256(immediatelyBefore) !== preHash) throw error('PREIMAGE_MISMATCH', 'File changed during delete preparation.');
        this.assertCurrent(taskId, epoch, signal);
        if (this.store.requireTask(taskId).verification) this.store.updateTask(taskId, current => { current.verification = null; return current; });
        operation.status = 'dispatching';
        this.store.putOperation(operation);
        await applyFileEffect(recheckScope, { op: 'delete', expectedHash: preHash }, { signal });
        operation.effectObserved = true;
        if (this.faultInjector) await this.faultInjector('after_effect', { taskId, operation });
        result = { ok: true, path: call.args.path, deleted: true, sha256: preHash };
      } else if (call.name === 'repo.move' || call.name === 'repo.copy') {
        const moving = call.name === 'repo.move';
        const cleanFrom = String(call.args.from || '').replace(/^(?:\.\/)+/, '');
        const cleanTo = String(call.args.to || '').replace(/^(?:\.\/)+/, '');
        if (cleanFrom === cleanTo) throw error('INVALID_TOOL', 'Source and destination paths must differ.');
        const fromScope = await resolveTaskTargetRoot(task, call.args.from, { writing: moving, dataDir: this.store?.dataDir });
        const toScope = await resolveTaskTargetRoot(task, call.args.to, { writing: true, dataDir: this.store?.dataDir });
        const copying = !moving || fromScope.root !== toScope.root;
        const assertTransfer = () => {
          const current = this.assertCurrent(taskId, epoch, signal);
          if (copying && (!transfer || !authorize?.(current))) throw error('PERMISSION_DENIED', 'File access changed. Review the transfer again.');
        };
        assertTransfer();
        if (copying) operation.transfer = transferIdentity(fromScope, toScope);
        const src = await scopedPath(fromScope.root, fromScope.relPath, { writing: moving, withStat: true });
        const dst = await scopedPath(toScope.root, toScope.relPath, { writing: true, withStat: true });
        const isCaseOnlyRename = Boolean(
          !copying && dst.stat && src.stat
          && dst.stat.dev === src.stat.dev
          && dst.stat.ino === src.stat.ino
          && cleanFrom.toLowerCase() === cleanTo.toLowerCase()
          && path.dirname(src.target) === path.dirname(dst.target)
        );
        if (dst.stat && !isCaseOnlyRename) throw error('PATH_EXISTS', 'Destination file already exists.');
        const previous = await readBoundedFile(src.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: src.stat });
        const preHash = sha256(previous);
        const effectiveExpectedHash = Object.hasOwn(call.args, 'expectedHash') ? call.args.expectedHash : expectedHash;
        if (effectiveExpectedHash !== undefined && effectiveExpectedHash !== preHash) throw error('PREIMAGE_MISMATCH', 'Source file changed since the expected snapshot; read it again.');
        operation.preHash = preHash;
        operation.postHash = preHash;
        operation.bytes = previous.length;
        this.store.putOperation(operation);
        this.assertCurrent(taskId, epoch, signal);
        const latestTask = this.store.requireTask(taskId);
        const recheckFrom = await resolveTaskTargetRoot(latestTask, call.args.from, { writing: moving, dataDir: this.store?.dataDir });
        const recheckTo = await resolveTaskTargetRoot(latestTask, call.args.to, { writing: true, dataDir: this.store?.dataDir });
        if (fromScope.root !== recheckFrom.root || toScope.root !== recheckTo.root ||
            (copying && operation.transfer !== transferIdentity(recheckFrom, recheckTo))) {
          throw error('WORKSPACE_CHANGED', 'A folder changed during preparation.');
        }
        const srcBefore = await scopedPath(recheckFrom.root, recheckFrom.relPath, { writing: moving, withStat: true });
        const dstBefore = await scopedPath(recheckTo.root, recheckTo.relPath, { writing: true, withStat: true });
        const sameInodeBefore = Boolean(
          isCaseOnlyRename
          && dstBefore.stat && srcBefore.stat
          && dstBefore.stat.dev === srcBefore.stat.dev
          && dstBefore.stat.ino === srcBefore.stat.ino
        );
        if (dstBefore.stat && !sameInodeBefore) throw error('PATH_EXISTS', 'Destination file appeared during move preparation.');
        const srcData = await readBoundedFile(srcBefore.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: srcBefore.stat });
        if (src.stat?.dev !== srcBefore.stat?.dev || src.stat?.ino !== srcBefore.stat?.ino || sha256(srcData) !== preHash) throw error('PREIMAGE_MISMATCH', 'Source file changed during move preparation.');
        assertTransfer();
        if (this.store.requireTask(taskId).verification) this.store.updateTask(taskId, current => { current.verification = null; return current; });
        operation.status = 'dispatching';
        this.store.putOperation(operation);
        if (!copying) {
          await applyFileEffect(recheckFrom, { op: 'move', to: recheckTo.relPath, expectedHash: preHash }, { signal });
        } else {
          // Two one-root workers. Never give a worker both folders, or delete on recovery.
          await applyFileEffect(recheckTo, { op: 'create', data: srcData.toString('base64'),
            mode: srcBefore.stat.mode & 0o777, expectedHash: null }, { signal });
          operation.effectObserved = true;
          this.store.putOperation(operation);
          if (this.faultInjector) await this.faultInjector('after_copy', { taskId, operation });
          assertTransfer();
          const current = this.store.requireTask(taskId);
          const source = await resolveTaskTargetRoot(current, call.args.from, { writing: moving, dataDir: this.store.dataDir });
          const destination = await resolveTaskTargetRoot(current, call.args.to, { writing: true, dataDir: this.store.dataDir });
          if (transferIdentity(source, destination) !== operation.transfer) throw error('WORKSPACE_CHANGED', 'Folder access changed. Check both files.');
          const saved = await scopedPath(destination.root, destination.relPath, { writing: true, withStat: true });
          const bytes = await readBoundedFile(saved.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: saved.stat });
          if (sha256(bytes) !== preHash) throw error('PREIMAGE_MISMATCH', 'Could not verify the copy. The original was kept.');
          assertTransfer();
          if (moving) {
            // The source worker checks both identity and bytes immediately before removal.
            await applyFileEffect(source, { op: 'delete', expectedHash: preHash,
              identity: { dev: srcBefore.stat.dev, ino: srcBefore.stat.ino } }, { signal });
          }
        }
        operation.effectObserved = true;
        if (this.faultInjector) await this.faultInjector('after_effect', { taskId, operation });
        result = { ok: true, from: call.args.from, to: call.args.to, sha256: preHash, bytes: previous.length };
      } else if (call.name === 'process.run') {
        // General commands may change any copied source. Invalidate evidence
        // before launch and journal dispatch; a crash is never safely replayable.
        this.assertCurrent(taskId, epoch, signal);
        if (this.store.requireTask(taskId).verification) this.store.updateTask(taskId, current => { current.verification = null; return current; });
        operation.status = 'dispatching'; this.store.putOperation(operation);
        result = call.args.connection
          ? await this.projectConnections.run(task, call.args, { signal, outbound })
          : await runCommand(task, call.args, { signal, onOutput, readOnly, privacy: outbound?.privacy || null });
        // A sandboxed git status can fail with different diagnostics on each OS.
        const statusCommand = /^\s*git(?:\.exe)?\s+status(?:\s|$)/i.test(call.args.command);
        const hiddenGit = /not a git repository|error reading .*[/\\]\.git\b|\.git\b.*(?:permission denied|operation not permitted|access is denied)/i;
        if (result.exitCode && (statusCommand || hiddenGit.test(result.stderr || '')) && await hasGit(task.workspace)) {
          const note = 'Note from the app: this project does use Git. The sandbox restricts .git access. Use git.diff for status and changes, or git.log for history.';
          result = { ...result, stderr: [result.stderr?.trimEnd(), note].filter(Boolean).join('\n') + '\n' };
        }
        if (result.timedOut && !result.cancelled) {
          const note = 'Note from the app: this command reached its time limit and was stopped before it finished. Anything it had already written, such as a lock or half a file, is still there.';
          result = { ...result, stderr: [result.stderr?.trimEnd(), note].filter(Boolean).join('\n') + '\n' };
        }
        operation.executionResult = result;
        if (result.detachedObserved || result.drainUncertain) {
          const reason = result.detachedObserved
            ? 'Command left a detached background process running; the sandbox stopped it.'
            : 'Command stdout/stderr did not finish draining cleanly after exit.';
          const hint = 'Use process.start for long-running servers or background services instead of spawning daemons inside process.run, and inspect current state before retrying.';
          const noted = {
            ...result,
            stderr: [result.stderr?.trimEnd(), `Note from the app: ${reason} ${hint}`].filter(Boolean).join('\n') + '\n',
          };
          operation.executionResult = noted;
          operation.status = 'failed';
          operation.result = {
            ...noted,
            ok: false,
            error: {
              code: result.detachedObserved ? 'DETACHED_PROCESS_STOPPED' : 'COMMAND_DRAIN_UNCERTAIN',
              message: `${reason} ${hint}`,
            },
          };
          operation.finishedAt = new Date().toISOString();
          this.store.putOperation(operation, 'tool.completed', { operationId: id, name: operation.name, status: 'failed', result: operation.result });
          return operation.result;
        }
        operation.status = 'effect_recorded';
        if (this.faultInjector) await this.faultInjector('after_effect', { taskId, operation });
      } else if (call.name === 'process.start') {
        this.assertCurrent(taskId, epoch, signal);
        if (this.store.requireTask(taskId).verification) {
          this.store.updateTask(taskId, current => { current.verification = null; return current; });
        }
        const proxy = call.args?.connection
          ? await this.projectConnections.acquire(task, call.args.connection, { outbound })
          : null;
        try {
          result = await this.daemons.start(task, call.args || {}, {
            signal,
            privacy: outbound?.privacy || null,
            processEnv: proxy?.processEnv || null,
            redactTokens: proxy ? [proxy.token] : [],
            onCleanup: proxy?.close || null,
          });
        } catch (startErr) {
          proxy?.close?.();
          throw startErr;
        }
      } else if (call.name === 'process.stop') {
        this.assertCurrent(taskId, epoch, signal);
        result = await this.daemons.stop(taskId, call.args || {});
      } else if (call.name === 'mcp.call') {
        this.assertCurrent(taskId, epoch, signal);
        const dataDir = this.store?.dataDir;
        const map = dataDir ? await this.mcpRegistry.load({ taskId }) : Object.create(null);
        const srv = map[call.args.server];
        if (!srv || srv.enabled === false) {
          throw error('MCP_NOT_FOUND', `No enabled MCP server named "${call.args.server}" is configured in Settings -> Tools.`);
        }
        if (srv.needsCredentials) throw error('MCP_CREDENTIALS_UNAVAILABLE', 'Reconnect this MCP server in Settings to restore its credentials.');
        operation.status = 'dispatching';
        this.store.putOperation(operation);

        const access = { signal, assertAllowed: outbound?.getPrivacy ? () => assertMcpAllowed(srv, outbound.getPrivacy()) : undefined };
        const callMcp = target => this.mcpPool.call(target, call.args.tool, call.args.arguments || {}, {
          ...(outbound || {}),
          taskId,
          timeoutMs: call.args.timeoutMs || 60000,
          signal,
          privacy: outbound?.privacy || null,
          task,
        });
        const current = await withFreshToken(this.mcpRegistry, srv, access);
        let callRes = await callMcp(current);
        // Refused credentials mean the tool never ran, so one try with a renewed sign-in is safe.
        if (callRes.error?.code === 'MCP_UNAUTHORIZED' && usesOAuth(current)) callRes = await callMcp(await withFreshToken(this.mcpRegistry, current, { ...access, force: true }));
        if (!callRes.ok) {
          throw error(callRes.error?.code || 'MCP_TOOL_ERROR', callRes.error?.message || 'MCP tool call failed.');
        }
        const canSee = callRes.images?.length && (typeof this.providerSupportsVision !== 'function' || this.providerSupportsVision(task.providerId));
        if (canSee) for (const image of callRes.images) this.addReadImage(taskId, image);
        result = {
          ok: true,
          server: srv.name,
          tool: call.args.tool,
          content: callRes.content || '',
          ...(callRes.images?.length ? { visualAttached: Boolean(canSee) } : {}),
          isError: Boolean(callRes.isError),
          truncated: Boolean(callRes.truncated),
          untrustedExternalContent: true,
        };
      } else if (call.name === 'git.commit') {
        await resolveTaskTargetRoot(task, '', { writing: true });
        if (!await hasGit(task.workspace)) result = { ok: true, committed: false, hash: null, summary: 'No git repository in this workspace.' };
        else {
          this.assertCurrent(taskId, epoch, signal);
          const paths = call.args.paths || [];
          for (const name of paths) if (!name.trim() || path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw error('INVALID_TOOL', `Use a path inside the project: ${name}`);
          result = await gitCommit(task.workspace, { message: call.args.message, paths });
        }
      } else if (call.name === 'task.todo') {
        this.assertCurrent(taskId, epoch, signal);
        const items = call.args.items.map(item => ({ id: item.id, text: item.text, status: item.status }));
        const done = items.filter(item => item.status === 'done').length;
        const inProgress = items.filter(item => item.status === 'in_progress').length;
        const pending = items.filter(item => item.status === 'pending').length;
        const focus = typeof call.args.focus === 'string' && call.args.focus.trim() ? call.args.focus.trim().slice(0, 100) : null;
        const summary = { count: items.length, done, inProgress, pending, items, ...(focus ? { focus } : {}) };
        this.store.updateTask(taskId, current => {
          current.todos = items;
          current.todoUpdates = (current.todoUpdates || 0) + 1;
          if (focus) current.liveFocus = focus;
          else if (done === items.length && items.length > 0) current.liveFocus = null;
          return current;
        }, 'task.todo', summary);
        result = { ok: true, ...summary };
      } else if (call.name === 'ui.open') {
        this.assertCurrent(taskId, epoch, signal);
        const target = call.args.target;
        if (target === 'link') {
          let parsed;
          try { parsed = new URL(String(call.args.url || '')); } catch { parsed = null; }
          if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
            result = { ok: false, error: { code: 'INVALID_TOOL', message: 'ui.open target="link" requires a valid http:// or https:// url.' } };
          } else {
            const href = parsed.toString();
            const title = typeof call.args.title === 'string' && call.args.title.trim() ? call.args.title.trim().slice(0, 120) : parsed.hostname;
            result = { ok: true, target: 'link', opened: href, url: href, title, note: 'Opened link in user browser.' };
          }
        } else {
          const rawPath = String(call.args.path || '').trim();
          if (!rawPath) {
            result = { ok: false, error: { code: 'INVALID_TOOL', message: `ui.open target="${target}" requires a file path.` } };
          } else {
            const targetScope = await resolveTaskTargetRoot(task, rawPath, { writing: false, dataDir: this.store?.dataDir });
            const cleanedRel = targetScope.relPath.replace(/^(?:\.\/|\/)+/, '');
            const inspected = await scopedPath(targetScope.root, cleanedRel, { withStat: true });
            const relative = targetScope.isArtifacts ? `@artifacts/${cleanedRel}` : (targetScope.isExtra ? `@extra/${targetScope.grant.alias}/${cleanedRel}` : cleanedRel);
            if (!inspected?.stat || !inspected.stat.isFile()) {
              result = { ok: false, error: { code: 'ENOENT', message: `File not found: ${relative}` } };
            } else {
              const line = Number.isInteger(call.args.line) && call.args.line > 0 ? call.args.line : null;
              const title = typeof call.args.title === 'string' && call.args.title.trim() ? call.args.title.trim().slice(0, 120) : relative;
              result = {
                ok: true,
                target,
                opened: relative,
                path: relative,
                line,
                title,
                note: target === 'viewer' ? 'Opened in live Artifact Viewer.' : 'Opened in Files viewer.',
              };
            }
          }
        }
      } else if (call.name === 'artifact.render') {
        this.assertCurrent(taskId, epoch, signal);
        const rawPath = String(call.args.path || '').trim();
        const format = ['png', 'pdf', 'both'].includes(call.args.format) ? call.args.format : 'png';
        if (!rawPath) {
          result = { ok: false, error: { code: 'INVALID_TOOL', message: 'artifact.render requires a path to an .html, .htm, .svg, or .md file.' } };
        } else {
          const srcScope = await resolveTaskTargetRoot(task, rawPath, { writing: false, dataDir: this.store?.dataDir });
          const cleanedRel = srcScope.relPath.replace(/^(?:\.\/|\/)+/, '');
          const srcExt = path.extname(cleanedRel).toLowerCase();
          if (!['.html', '.htm', '.svg', '.md', '.markdown'].includes(srcExt)) {
            result = { ok: false, error: { code: 'INVALID_RENDER_SOURCE', message: `artifact.render supports .html, .htm, .svg, and .md files (got "${srcExt || 'none'}").` } };
          } else {
            const inspected = await scopedPath(srcScope.root, cleanedRel, { withStat: true });
            if (!inspected?.stat || !inspected.stat.isFile()) {
              result = { ok: false, error: { code: 'ENOENT', message: `Source artifact not found: ${rawPath}` } };
            } else {
              const sourceLabel = srcScope.isArtifacts ? `@artifacts/${cleanedRel}` : (srcScope.isExtra ? `@extra/${srcScope.grant.alias}/${cleanedRel}` : cleanedRel);
              const rawStem = path.basename(cleanedRel, srcExt).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'artifact';
              const customOut = typeof call.args.outputPath === 'string' && call.args.outputPath.trim() ? call.args.outputPath.trim() : '';
              const wantPdf = format === 'pdf' || format === 'both';
              if (customOut) {
                const expectedExt = wantPdf ? '.pdf' : '.png';
                if (path.extname(customOut).toLowerCase() !== expectedExt) {
                  throw error('INVALID_TOOL', `artifact.render outputPath must end with "${expectedExt}" for format="${format}".`);
                }
              }
              const pdfRelRequested = wantPdf ? (customOut || `@artifacts/${rawStem}.pdf`) : null;
              const pngRelRequested = format === 'png'
                ? (customOut || `@artifacts/${rawStem}-preview.png`)
                : `@artifacts/${rawStem}-preview.png`;

              if (task.planMode === true) {
                if ((pdfRelRequested && !parseArtifactsRef(pdfRelRequested)) || !parseArtifactsRef(pngRelRequested)) {
                  throw error('PLAN_MODE_READ_ONLY', 'In Plan Mode, artifact.render outputs must be written under @artifacts/.');
                }
              }

              // Pre-validate output paths before spinning up Chromium
              if (pdfRelRequested) {
                const prePdfScope = await resolveTaskTargetRoot(task, pdfRelRequested, { writing: true, dataDir: this.store?.dataDir });
                await scopedPath(prePdfScope.root, prePdfScope.relPath, { writing: true });
              }
              const prePngScope = await resolveTaskTargetRoot(task, pngRelRequested, { writing: true, dataDir: this.store?.dataDir });
              await scopedPath(prePngScope.root, prePngScope.relPath, { writing: true });

              const pdfOptions = wantPdf ? resolvePdfOptions({
                paper: call.args.paper || 'letter',
                landscape: Boolean(call.args.landscape),
                margins: call.args.margins || 'default',
                scale: call.args.scale ?? 1,
              }) : null;

              const rendered = await withEphemeralArtifactServer(
                { rootDir: srcScope.root, entryRelPath: cleanedRel },
                async ({ url }) => this.browser.renderPreviewUrl(taskId, url, {
                  wantPng: true,
                  wantPdf,
                  fullPage: call.args.fullPage !== false,
                  viewport: call.args.viewport || { width: 1280, height: 800 },
                  waitMs: call.args.waitMs ?? 350,
                  pdfOptions,
                  outboundOpts: outbound || {},
                  signal,
                })
              );

              // Re-check run ownership & re-validate paths right before writing (closes cancel + TOCTOU symlink races)
              const freshTask = this.assertCurrent(taskId, epoch, signal);
              if (wantPdf && (!rendered.pdfBuffer || rendered.pdfBuffer.byteLength === 0)) {
                throw error('RENDER_EMPTY', 'Chromium returned an empty PDF buffer.');
              }
              if (format === 'png' && (!rendered.pngBuffer || rendered.pngBuffer.byteLength === 0)) {
                throw error('RENDER_EMPTY', 'Chromium returned an empty PNG screenshot.');
              }

              let wroteWorkspace = false;
              operation.status = 'dispatching';
              this.store.putOperation(operation);
              if (freshTask.verification) this.store.updateTask(taskId, cur => { cur.verification = null; return cur; });
              let pdfPath = null;
              let pdfBytes = null;
              let pdfPages = null;
              if (wantPdf && rendered.pdfBuffer && rendered.pdfBuffer.byteLength > 0 && pdfRelRequested) {
                const pdfTargetScope = await resolveTaskTargetRoot(freshTask, pdfRelRequested, { writing: true, dataDir: this.store?.dataDir });
                await applyFileEffect(pdfTargetScope, { op: 'write', data: rendered.pdfBuffer.toString('base64') }, { signal });
                operation.effectObserved = true;
                const cleanPdfRel = pdfTargetScope.relPath.replace(/^(?:\.\/)+/, '');
                pdfPath = pdfTargetScope.isArtifacts ? `@artifacts/${cleanPdfRel}` : (pdfTargetScope.isExtra ? `@extra/${pdfTargetScope.grant.alias}/${cleanPdfRel}` : cleanPdfRel);
                if (!pdfTargetScope.isArtifacts && !pdfTargetScope.isExtra) wroteWorkspace = true;
                pdfBytes = rendered.pdfBuffer.byteLength;
                pdfPages = countPdfPages(rendered.pdfBuffer);
              }

              let previewPath = null;
              let previewBytes = null;
              let visualAttached = false;
              if (rendered.pngBuffer && rendered.pngBuffer.byteLength > 0) {
                const pngTargetScope = await resolveTaskTargetRoot(freshTask, pngRelRequested, { writing: true, dataDir: this.store?.dataDir });
                await applyFileEffect(pngTargetScope, { op: 'write', data: rendered.pngBuffer.toString('base64') }, { signal });
                operation.effectObserved = true;
                const cleanPngRel = pngTargetScope.relPath.replace(/^(?:\.\/)+/, '');
                previewPath = pngTargetScope.isArtifacts ? `@artifacts/${cleanPngRel}` : (pngTargetScope.isExtra ? `@extra/${pngTargetScope.grant.alias}/${cleanPngRel}` : cleanPngRel);
                if (!pngTargetScope.isArtifacts && !pngTargetScope.isExtra) wroteWorkspace = true;
                previewBytes = rendered.pngBuffer.byteLength;
                const supportsVision = typeof this.providerSupportsVision === 'function' ? this.providerSupportsVision(freshTask.providerId) : true;
                if (supportsVision && previewBytes <= 2 * 1024 * 1024) {
                  const list = this.readImageObs.get(taskId) || [];
                  list.push({ dataUrl: `data:image/png;base64,${rendered.pngBuffer.toString('base64')}`, mediaType: 'image/png' });
                  if (list.length > 6) list.shift();
                  this.readImageObs.set(taskId, list);
                  visualAttached = true;
                }
              }
              if (wroteWorkspace && freshTask.verification) {
                this.store.updateTask(taskId, cur => { cur.verification = null; return cur; });
              }

              const openedInViewer = Boolean(call.args.openInViewer);
              const noteParts = [];
              if (pdfPath) noteParts.push(`Exported ${pdfPages}-page PDF to ${pdfPath} (${pdfBytes} bytes).`);
              if (previewPath) noteParts.push(`Saved rendered preview PNG to ${previewPath} (${previewBytes} bytes).`);
              if (visualAttached) noteParts.push('Preview image attached to your next turn’s visual observations for layout inspection.');
              if (rendered.layout.overflowPx > 4) noteParts.push(`Warning: horizontal overflow of +${rendered.layout.overflowPx}px detected.`);
              if (rendered.layout.brokenImages.length) noteParts.push(`Warning: ${rendered.layout.brokenImages.length} broken image(s).`);
              if (rendered.layout.consoleErrors.length) noteParts.push(`Warning: ${rendered.layout.consoleErrors.length} console error(s).`);

              result = {
                ok: true,
                sourcePath: sourceLabel,
                format,
                pdfPath,
                pdfBytes,
                pdfPages,
                previewPath,
                previewBytes,
                visualAttached,
                openedInViewer,
                layout: rendered.layout,
                note: noteParts.join(' '),
              };
            }
          }
        }
      } else if (call.name === 'memory.save') {
        this.assertCurrent(taskId, epoch, signal);
        if (outbound?.privacy?.ephemeralSession || task?.contextMode === 'clean') {
          const isClean = task?.contextMode === 'clean' && !outbound?.privacy?.ephemeralSession;
          result = { ok: false, error: { code: isClean ? 'CLEAN_SLATE' : 'EPHEMERAL_SESSION', message: isClean ? 'Clean Slate mode is active — cross-session memory writes are disabled for this conversation.' : 'Ephemeral / Burn Bag mode is active — cross-session memory writes are paused.' } };
        } else {
          const resolvedScope = call.args.scope === 'project' ? `project:${task.sourcePath || task.workspace}` : 'global';
          result = this.memory.saveMemory({
            title: call.args.title,
            content: call.args.content,
            scope: resolvedScope,
            kind: call.args.kind || 'fact',
            importance: call.args.importance,
            sourceTaskId: taskId,
            tags: call.args.tags || []
          });
          operation.effectObserved = result.ok;
        }
      } else if (call.name === 'memory.delete') {
        this.assertCurrent(taskId, epoch, signal);
        if (outbound?.privacy?.ephemeralSession || task?.contextMode === 'clean') {
          const isClean = task?.contextMode === 'clean' && !outbound?.privacy?.ephemeralSession;
          result = { ok: false, error: { code: isClean ? 'CLEAN_SLATE' : 'EPHEMERAL_SESSION', message: isClean ? 'Clean Slate mode is active — cross-session memory deletions are disabled for this conversation.' : 'Ephemeral / Burn Bag mode is active — cross-session memory deletions are paused.' } };
        } else {
          result = this.memory.deleteMemory(call.args.id, {
            allowedScopes: ['global', `project:${task.sourcePath || task.workspace}`],
          });
          operation.effectObserved = result.deleted;
        }
      } else if (call.name === 'browser.open') {
        this.assertCurrent(taskId, epoch, signal);
        const res = await this.browser.open(taskId, call.args, outbound || {}, { signal });
        result = res?.ok ? { ...res, untrustedExternalContent: true } : res;
      } else if (call.name === 'browser.act') {
        this.assertCurrent(taskId, epoch, signal);
        let uploadFiles = null;
        const resolveUploadPaths = async (rawPaths) => {
          const list = Array.isArray(rawPaths) ? rawPaths : [];
          if (!list.length || list.length > 10) throw error('INVALID_TOOL', 'browser.act upload requires 1 to 10 workspace file paths.');
          const out = [];
          for (const rel of list) {
            const inspected = await scopedPath(task.workspace, String(rel || ''), { writing: false, withStat: true });
            if (!inspected.stat?.isFile()) throw error('PATH_IS_FOLDER', `Upload path must be a regular file inside the workspace: ${rel}`);
            out.push(inspected.target);
          }
          return out;
        };
        if (call.args?.action === 'upload') {
          uploadFiles = await resolveUploadPaths(call.args.paths);
        }
        const res = await this.browser.act(taskId, call.args, outbound || {}, { signal, reviewedTarget, uploadFiles });
        result = res?.ok ? { ...res, untrustedExternalContent: true } : res;
      } else if (call.name === 'browser.eval') {
        this.assertCurrent(taskId, epoch, signal);
        const res = await this.browser.evaluate(taskId, call.args, outbound || {}, { signal, reviewedTarget });
        result = res?.ok ? { ...res, untrustedExternalContent: true } : res;
      } else if (call.name === 'browser.close') {
        result = await this.browser.closeSession(taskId);
      } else if (call.name === 'autopilot.configure') {
        this.assertCurrent(taskId, epoch, signal);
        if (!this.autopilot) {
          result = { ok: false, error: { code: 'AUTOPILOT_UNAVAILABLE', message: 'Conversation Autopilot manager is unavailable.' } };
        } else {
          const updated = this.autopilot.configure(taskId, call.args || {}, { source: 'agent_tool' });
          const ap = updated.autopilot;
          result = {
            ok: true,
            active: Boolean(ap?.active),
            durationMinutes: Number(ap?.durationMinutes) || 60,
            expiresAt: String(ap?.expiresAt || ''),
            maxTurns: Number(ap?.maxTurns) || 20,
            useTwin: Boolean(ap?.useTwin),
            milestone: String(ap?.milestone || ''),
          };
        }
      } else if (call.name === 'autopilot.stop') {
        this.assertCurrent(taskId, epoch, signal);
        if (!this.autopilot) {
          result = { ok: false, error: { code: 'AUTOPILOT_UNAVAILABLE', message: 'Conversation Autopilot manager is unavailable.' } };
        } else {
          const reason = String(call.args?.reason || 'Stopped by agent tool').trim().slice(0, 300);
          this.autopilot.stop(taskId, { status: 'completed_milestone', reason });
          result = { ok: true, active: false, reason };
        }
      } else if (call.name === 'task.focus') {
        this.assertCurrent(taskId, epoch, signal);
        const focus = String(call.args?.focus || '').trim().slice(0, 100);
        if (!focus) {
          result = { ok: false, error: { code: 'INVALID_TOOL', message: 'task.focus requires a non-empty focus phrase.' } };
        } else {
          this.store.updateTask(taskId, current => {
            current.liveFocus = focus;
            return current;
          }, 'task.focus', { focus });
          result = { ok: true, focus };
        }
      } else if (call.name === 'task.schedule') {
        this.assertCurrent(taskId, epoch, signal);
        if (!this.timers) {
          result = { ok: false, error: { code: 'TIMER_UNAVAILABLE', message: 'Task timer manager is unavailable.' } };
        } else {
          result = this.timers.schedule(taskId, call.args || {});
        }
      } else if (call.name === 'task.schedule.cancel') {
        this.assertCurrent(taskId, epoch, signal);
        if (!this.timers) {
          result = { ok: false, error: { code: 'TIMER_UNAVAILABLE', message: 'Task timer manager is unavailable.' } };
        } else {
          result = this.timers.cancel(taskId, call.args?.timerId || 'all', call.args?.reason || 'Cancelled by agent');
        }
      } else if (call.name === 'ui.ask' || call.name === 'workflow.run') {
        result = { ok: false, error: { code: 'RUNTIME_REQUIRED', message: `${call.name} requires an active Runtime controller.` } };
      } else if (call.name === 'agent.spawn' || call.name === 'agent.message' || call.name === 'agent.wait' || call.name === 'agent.adopt') {
        result = { ok: false, error: { code: 'SUBAGENT_RUNTIME_REQUIRED', message: `${call.name} requires an active Runtime controller.` } };
      } else if (unavailableCheck) {
        const snapshot = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
        result = { status: 'unknown', code: 'NO_CONFIGURED_CHECKS', snapshotHash: snapshot.snapshotHash, checks: [{ name: 'conversation', status: 'unknown', detail: 'No owner checks are configured. No evaluator or command ran. Answer the request directly; artifacts still require owner review.' }] };
      } else {
        if (task.checks?.some(check => !isArtifactCheck(check))) {
          operation.customCommands = true; operation.status = 'dispatching'; this.store.putOperation(operation);
        }
        if (task.checks?.length && this.store.requireTask(taskId).verification) this.store.updateTask(taskId, current => { current.verification = null; return current; });
        const before = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
        if (!this.evaluator) result = { status: 'unknown', snapshotHash: before.snapshotHash, checks: [{ name: 'configured evaluator', status: 'unknown', detail: 'No evaluator configured.' }] };
        else result = await evaluateBounded(this.evaluator, this.store.requireTask(taskId), { signal });
        const after = await snapshotWorkspace(task.workspace, { expectedRoot: task.workspace });
        result = bindVerification(result, before, after);
        result = { ...result, contractVersion: task.contractVersion || 1 };
        if (result.code === 'EXECUTION_OUTCOME_UNKNOWN') throw error(result.code, 'Check command lifecycle needs owner review.');
        if (operation.customCommands) operation.status = 'effect_recorded';
        if (this.store.requireTask(taskId).epoch === epoch) this.store.updateTask(taskId, current => { current.verification = result; return current; }, 'evaluation.completed', result);
      }
      validateTool(call.name, result, { result: true });
      operation.status = 'succeeded';
      operation.result = result;
      operation.finishedAt = new Date().toISOString();
      this.store.putOperation(operation, 'tool.completed', { operationId: id, name: operation.name, result });
      return result;
    } catch (cause) {
      const preDispatchFailure = ['EXECUTION_DENIED', 'ISOLATION_UNAVAILABLE', 'INVALID_EXECUTION', 'INVALID_TOOL', 'PATH_DENIED', 'PATH_IS_FOLDER', 'ENOENT', 'ENOTDIR', 'SYMLINK_DENIED', 'GH_BINARY_UNAVAILABLE', 'GH_ARGUMENTS_UNSUPPORTED', 'WORKSPACE_CHANGED', 'WORKSPACE_READ_ONLY', 'WORKSPACE_IDENTITY_CHANGED', 'EXTRA_DIR_REVOKED', 'EXTRA_DIR_UNAVAILABLE', 'PROTECTED_DIRECTORY', 'EXECUTION_CANCELLED', 'MCP_NOT_FOUND', 'MCP_INVALID_COMMAND', 'LOCAL_ONLY_BLOCKED', 'MCP_SPAWN_ERROR', 'MCP_INIT_ERROR', 'MCP_WRITE_ERROR', 'MCP_TOOL_ERROR', 'MCP_SANDBOX_ERROR', 'MCP_CANCELLED'].includes(cause.code);
      const uncertain = operation.effectObserved || operation.status === 'dispatching' && !preDispatchFailure && !cause.noEffect || (call.name === 'process.run' || operation.customCommands) && operation.status === 'effect_recorded';
      const boundaryCategory = classifyBoundaryError(cause);
      const isToolTimeout = !signal?.aborted && (
        cause?.name === 'TimeoutError'
        || cause?.cause?.name === 'TimeoutError'
        || cause?.code === 'ABORT_ERR'
        || cause?.name === 'AbortError'
      );
      const errCode = isToolTimeout
        ? 'TOOL_TIMEOUT'
        : (typeof cause?.code === 'string' && cause.code ? cause.code : 'TOOL_ERROR');
      const errMsg = isToolTimeout
        ? `${operation.name} timed out before completing.`
        : String(cause?.message || 'Tool execution failed.');
      operation.status = uncertain ? 'outcome_unknown' : 'failed';
      operation.result = { ok: false, error: { code: errCode, message: errMsg, ...(cause.actionDispatched === true ? { actionDispatched: true } : {}), ...(boundaryCategory ? { boundaryCategory } : {}) } };
      operation.finishedAt = new Date().toISOString();
      this.store.putOperation(operation, 'tool.completed', { operationId: id, name: operation.name, status: operation.status, result: operation.result });
      if (cause.code === 'STALE_RUN' || uncertain || cause.simulateCrash) throw cause;
      return operation.result;
    }
  }
  async reconcile(operation) {
    const prevStatus = operation.status;
    if (['repo.write', 'repo.patch'].includes(operation.name) && operation.postHash) {
      const task = this.store.requireTask(operation.taskId);
      try {
        const targetScope = await resolveTaskTargetRoot(task, operation.args.path, { writing: true, dataDir: this.store?.dataDir });
        const inspected = await scopedPath(targetScope.root, targetScope.relPath, { writing: true, withStat: true });
        const data = await readBoundedFile(inspected.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat }).catch(cause => { if (cause.code === 'ENOENT') return null; throw cause; });
        const hash = data === null ? null : sha256(data);
        if (hash === operation.postHash) {
          operation.status = 'succeeded';
          operation.result = { ok: true, path: operation.args.path, sha256: hash, reconciled: true };
        } else if (hash === operation.preHash) {
          operation.status = 'failed';
          operation.result = { ok: false, error: { code: 'INTERRUPTED_BEFORE_EFFECT', message: 'Expected write did not occur; a new explicit attempt may be scheduled.' }, reconciled: true };
        } else operation.status = 'outcome_unknown';
      } catch { operation.status = 'outcome_unknown'; }
    } else if (operation.name === 'repo.delete' && operation.preHash) {
      const task = this.store.requireTask(operation.taskId);
      try {
        const targetScope = await resolveTaskTargetRoot(task, operation.args.path, { writing: true, dataDir: this.store?.dataDir });
        const inspected = await scopedPath(targetScope.root, targetScope.relPath, { writing: true, withStat: true });
        const data = await readBoundedFile(inspected.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat }).catch(cause => { if (cause.code === 'ENOENT') return null; throw cause; });
        if (data === null) {
          operation.status = 'succeeded';
          operation.result = { ok: true, path: operation.args.path, deleted: true, sha256: operation.preHash, reconciled: true };
        } else if (sha256(data) === operation.preHash) {
          operation.status = 'failed';
          operation.result = { ok: false, error: { code: 'INTERRUPTED_BEFORE_EFFECT', message: 'Expected delete did not occur; a new explicit attempt may be scheduled.' }, reconciled: true };
        } else operation.status = 'outcome_unknown';
      } catch { operation.status = 'outcome_unknown'; }
    } else if (operation.transfer && operation.postHash) {
      // Only observe. A crash between publication and deletion must never trigger a late delete.
      operation.status = 'outcome_unknown';
      operation.result = { ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'The transfer stopped. Check both files before continuing. Do not repeat it automatically.' } };
      try {
        const task = this.store.requireTask(operation.taskId);
        const moving = operation.name === 'repo.move';
        const { from, to } = operation.args;
        const source = await resolveTaskTargetRoot(task, from, { writing: moving, dataDir: this.store.dataDir });
        const destination = await resolveTaskTargetRoot(task, to, { writing: true, dataDir: this.store.dataDir });
        if (transferIdentity(source, destination) !== operation.transfer) throw error('WORKSPACE_CHANGED', 'Folder changed.');
        const digest = async (scope, writing) => {
          const file = await scopedPath(scope.root, scope.relPath, { writing, withStat: true });
          return file.stat ? sha256(await readBoundedFile(file.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: file.stat })) : null;
        };
        const dst = await digest(destination, true);
        const src = await digest(source, moving);
        if (dst === operation.postHash && (!moving || src === null)) {
          operation.status = 'succeeded';
          operation.result = { ok: true, from, to, sha256: dst, bytes: operation.bytes, reconciled: true };
        } else if (dst === null && src === operation.preHash && !operation.effectObserved) {
          operation.status = 'failed';
          operation.result = { ok: false, error: { code: 'INTERRUPTED_BEFORE_EFFECT', message: 'No copy was found. The original is unchanged.' }, reconciled: true };
        }
      } catch { /* Keep the operation unresolved if either grant or file cannot be checked. */ }
    } else if (operation.name === 'repo.move' && operation.preHash && operation.postHash) {
      const task = this.store.requireTask(operation.taskId);
      try {
        const fromScope = await resolveTaskTargetRoot(task, operation.args.from, { writing: true, dataDir: this.store?.dataDir });
        const toScope = await resolveTaskTargetRoot(task, operation.args.to, { writing: true, dataDir: this.store?.dataDir });
        const src = await scopedPath(fromScope.root, fromScope.relPath, { writing: true, withStat: true });
        const dst = await scopedPath(toScope.root, toScope.relPath, { writing: true, withStat: true });
        const caseOnly = operation.args.from.toLowerCase() === operation.args.to.toLowerCase() && path.dirname(src.target) === path.dirname(dst.target);
        if (caseOnly) {
          const dirEntries = await fs.readdir(path.dirname(src.target));
          const hasSrcName = dirEntries.includes(path.basename(src.target));
          const hasDstName = dirEntries.includes(path.basename(dst.target));
          const data = dst.stat
            ? await readBoundedFile(dst.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: dst.stat }).catch(() => null)
            : (src.stat ? await readBoundedFile(src.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: src.stat }).catch(() => null) : null);
          if (!hasSrcName && hasDstName && data && sha256(data) === operation.postHash) {
            operation.status = 'succeeded';
            operation.result = { ok: true, from: operation.args.from, to: operation.args.to, sha256: operation.postHash, bytes: operation.bytes ?? data.length, reconciled: true };
          } else if (hasSrcName && !hasDstName && data && sha256(data) === operation.preHash) {
            operation.status = 'failed';
            operation.result = { ok: false, error: { code: 'INTERRUPTED_BEFORE_EFFECT', message: 'Expected move did not occur; a new explicit attempt may be scheduled.' }, reconciled: true };
          } else operation.status = 'outcome_unknown';
        } else {
          const srcData = await readBoundedFile(src.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: src.stat }).catch(cause => { if (cause.code === 'ENOENT') return null; throw cause; });
          const dstData = await readBoundedFile(dst.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: dst.stat }).catch(cause => { if (cause.code === 'ENOENT') return null; throw cause; });
          if (srcData === null && dstData !== null && sha256(dstData) === operation.postHash) {
            operation.status = 'succeeded';
            operation.result = { ok: true, from: operation.args.from, to: operation.args.to, sha256: operation.postHash, bytes: operation.bytes ?? dstData.length, reconciled: true };
          } else if (srcData !== null && sha256(srcData) === operation.preHash && dstData === null) {
            operation.status = 'failed';
            operation.result = { ok: false, error: { code: 'INTERRUPTED_BEFORE_EFFECT', message: 'Expected move did not occur; a new explicit attempt may be scheduled.' }, reconciled: true };
          } else operation.status = 'outcome_unknown';
        }
      } catch { operation.status = 'outcome_unknown'; }
    } else if (MEMORY_MUTATIONS.has(operation.name)) {
      operation.status = 'outcome_unknown';
      operation.result = { ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'The memory change may have completed. Check saved memories before continuing.' } };
    } else if ((operation.name === 'process.run' || operation.name === 'mcp.call' || operation.customCommands) && operation.status !== 'prepared') {
      operation.status = 'outcome_unknown';
      operation.result = { ok: false, error: { code: 'OUTCOME_UNKNOWN', message: operation.name === 'mcp.call' ? 'MCP tool call may have executed side effects before interruption. Never replay automatically; inspect and resolve the operation.' : 'Command may have changed files before interruption. Never replay automatically; inspect the workspace and resolve the operation.' } };
    } else if (operation.status === 'prepared' || !mutatingFileOps.has(operation.name)) {
      operation.status = 'failed';
      operation.result = { ok: false, error: { code: 'INTERRUPTED', message: 'Read-only operation interrupted before a recorded result.' }, reconciled: true };
    }
    if (operation.status !== prevStatus || !['succeeded', 'failed', 'outcome_unknown'].includes(prevStatus)) {
      this.store.putOperation(operation, 'tool.reconciled', { operationId: operation.id, status: operation.status, result: operation.result });
    }
    return operation;
  }
  async reconcileTask(taskId) {
    for (const operation of this.store.getOperations(taskId)) if (!['succeeded', 'failed'].includes(operation.status)) await this.reconcile(operation);
    return this.store.getOperations(taskId).filter(operation => operation.status === 'outcome_unknown');
  }
}
