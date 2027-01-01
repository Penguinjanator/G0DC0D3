import { networkLocked } from './privacy.mjs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hasGit } from './git.mjs';
import { PERMISSION_PRESETS } from './permissions.mjs';
import { isPathWithin, pathsEqual, stripTrailingSep, windowsProtectedSubtrees } from './win-native.mjs';

export const WORKSPACE_MODES = Object.freeze(['copy', 'live_ro', 'live_rw']);
export const DIR_ACCESS_LEVELS = Object.freeze(['ro', 'rw']);

const FORBIDDEN_SYSTEM_SUBTREES = [
  '/etc', '/private/etc', '/System', '/Library', '/usr', '/bin', '/sbin',
  '/dev', '/proc', '/sys', '/boot',
  '/var/db', '/private/var/db', '/var/root', '/private/var/root',
  '/var/log', '/private/var/log',
];
const FORBIDDEN_EXACT_DIRS = new Set(['/var', '/private/var']);
const PROTECTED_DIR_SEGMENTS = new Set([
  '.git', '.g0dc0d3', '.ssh', '.gnupg', '.aws', '.kube', '.claude', '.opencode',
]);

/** Sharing a folder does not share the keys inside it. */
export const CREDENTIAL_FOLDERS = Object.freeze(['.ssh', '.gnupg', '.aws', '.kube']);
const credentialPart = relPath => String(relPath || '').split(/[\\/]/).find(part => CREDENTIAL_FOLDERS.includes(part.toLowerCase()));
/** @param {string} relPath */
export const holdsCredentials = relPath => Boolean(credentialPart(relPath));
function assertNoCredentials(relPath) {
  const name = credentialPart(relPath);
  if (name) throw boundaryError('PROTECTED_DIRECTORY', `"${name}" holds sign-in keys and stays closed, also inside a shared folder.`);
}

function boundaryError(code, message, boundaryCategory = 'workspace_scope', extra = {}) {
  return Object.assign(new Error(message), { code, boundaryCategory, ...extra });
}

export function rootsOverlap(a, b) {
  if (!a || !b) return false;
  return isPathWithin(a, b) || isPathWithin(b, a);
}

/**
 * Marks a folder the app made for a chat inside its own data folder. A symbol cannot arrive from a request, a model
 * or the saved task, so only code in this app can set it.
 */
export const APP_STORAGE = Symbol('app storage');

/** With appStorage, a folder below `.g0dc0d3` is allowed. The data folder itself and every other protected name are not. */
export function isProtectedDirectoryPath(canonicalPath, { appStorage = false } = {}) {
  const normalized = stripTrailingSep(canonicalPath);
  if (pathsEqual(normalized, path.parse(normalized).root)) return true;
  if (FORBIDDEN_EXACT_DIRS.has(normalized)) return true;
  if (FORBIDDEN_SYSTEM_SUBTREES.some(sys => normalized === sys || normalized.startsWith(`${sys}/`))) return true;
  if (process.platform === 'win32') {
    for (const sys of windowsProtectedSubtrees()) {
      if (isPathWithin(normalized, sys, 'win32')) return true;
    }
  }
  const parts = normalized.split(path.sep).filter(Boolean).map(p => p.toLowerCase());
  return parts.some((seg, i) => PROTECTED_DIR_SEGMENTS.has(seg)
    && !(appStorage && seg === '.g0dc0d3' && i < parts.length - 1 && parts.indexOf(seg) === i));
}

/**
 * Walk every path segment from the filesystem root to `resolvedPath` and return true
 * if any existing segment is a symbolic link. Used on case-insensitive macOS APFS to
 * distinguish pure case differences (`~/desktop/...` vs `/Users/.../Desktop/...`) from
 * actual symlink traversal without loosening symlink rejection.
 */
async function hasSymlinkSegment(resolvedPath) {
  const normalized = stripTrailingSep(resolvedPath);
  const { root } = path.parse(normalized);
  const rel = normalized.slice(root.length);
  if (!rel) return false;
  const parts = rel.split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Check whether `target` equals or lies underneath `grantRoot`, tolerating pure letter-case
 * differences on macOS APFS (the broker still validates every relative segment with lstat).
 */
function isPathWithinGrant(target, grantRoot) {
  if (isPathWithin(target, grantRoot)) return true;
  if (process.platform === 'darwin') {
    const normTarget = stripTrailingSep(target).toLowerCase();
    const normRoot = stripTrailingSep(grantRoot).toLowerCase();
    if (normTarget === normRoot) return true;
    const prefix = normRoot.endsWith('/') ? normRoot : normRoot + '/';
    return normTarget.startsWith(prefix);
  }
  return false;
}

/**
 * Validate a host directory for live workspace or extra-directory grant use.
 * Rejects relative paths, symlinks, filesystem roots, system directories, and protected dot-directories.
 */
export async function validateCandidateDirectory(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw boundaryError('INVALID_DIRECTORY', 'Choose an absolute directory path.');
  }
  const trimmed = expandHomePath(rawPath);
  if (!path.isAbsolute(trimmed)) {
    throw boundaryError('INVALID_DIRECTORY', 'Choose an absolute directory path.');
  }
  let lst;
  try {
    lst = await fs.lstat(trimmed);
  } catch (err) {
    if (err?.code === 'ENOENT') throw boundaryError('DIRECTORY_NOT_FOUND', `Directory does not exist: ${trimmed}`);
    throw boundaryError('DIRECTORY_UNAVAILABLE', `Cannot access directory "${trimmed}": ${err.message}`);
  }
  if (lst.isSymbolicLink()) {
    throw boundaryError('SYMLINK_DENIED', 'Symbolic links cannot be selected as a workspace or extra directory.');
  }
  if (!lst.isDirectory()) {
    throw boundaryError('INVALID_DIRECTORY', 'Selected path must be a directory.');
  }
  const real = await fs.realpath(trimmed);
  const resolved = path.resolve(trimmed);
  const caseOnlyDarwin = process.platform === 'darwin'
    && stripTrailingSep(real).toLowerCase() === stripTrailingSep(resolved).toLowerCase()
    && !(await hasSymlinkSegment(resolved));
  if (!pathsEqual(real, resolved) && !caseOnlyDarwin) {
    throw boundaryError('SYMLINK_DENIED', 'Selected directory traverses a symbolic link; choose its canonical path.');
  }
  if (pathsEqual(real, path.parse(real).root)) {
    throw boundaryError('INVALID_DIRECTORY', 'Filesystem root cannot be selected as a workspace directory.');
  }
  if (isProtectedDirectoryPath(real)) {
    throw boundaryError('PROTECTED_DIRECTORY', 'System and protected credential/metadata directories cannot be granted.');
  }
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) {
    throw boundaryError('INVALID_DIRECTORY', 'Selected path must be a directory.');
  }
  return {
    path: real,
    label: path.basename(real) || real,
    identity: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs },
  };
}

/**
 * Revalidate that a granted directory still exists at its canonical path, is not a symlink,
 * and matches the originally recorded inode identity (dev + ino). Fails closed on mismatch.
 */
export async function verifyDirectoryIdentity(expectedPath, expectedIdentity, { code = 'WORKSPACE_IDENTITY_CHANGED', label = 'Workspace directory', appStorage = false } = {}) {
  if (typeof expectedPath !== 'string' || !expectedPath || !path.isAbsolute(expectedPath)) {
    throw boundaryError(code, `${label} path is invalid; select the folder again.`);
  }
  let lst;
  try {
    lst = await fs.lstat(expectedPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw boundaryError(code, `${label} (${expectedPath}) was removed or moved. Select it again or revoke the grant.`);
    }
    throw boundaryError(code, `${label} (${expectedPath}) is unavailable: ${err.message}`);
  }
  if (lst.isSymbolicLink()) {
    throw boundaryError(code, `${label} (${expectedPath}) was replaced by a symbolic link. Select the folder again.`);
  }
  if (!lst.isDirectory()) {
    throw boundaryError(code, `${label} (${expectedPath}) is no longer a directory. Select it again.`);
  }
  const real = await fs.realpath(expectedPath);
  if (!pathsEqual(real, path.resolve(expectedPath))) {
    throw boundaryError(code, `${label} (${expectedPath}) was redirected through a symlink. Select it again.`);
  }
  if (isProtectedDirectoryPath(real, { appStorage })) {
    throw boundaryError('PROTECTED_DIRECTORY', `${label} (${expectedPath}) resolves to a protected directory.`);
  }
  if (expectedIdentity && typeof expectedIdentity === 'object') {
    if (lst.dev !== expectedIdentity.dev || lst.ino !== expectedIdentity.ino) {
      throw boundaryError(code, `${label} (${expectedPath}) was replaced on disk (inode changed). Re-select or re-grant it to continue.`);
    }
  }
  return { path: real, identity: { dev: lst.dev, ino: lst.ino, birthtimeMs: lst.birthtimeMs } };
}

export async function detectGitUndoInfo(canonicalDir, mode = 'copy') {
  const gitPresent = await hasGit(canonicalDir).catch(() => false);
  if (mode === 'copy') {
    return {
      hasGit: gitPresent,
      undoBehavior: 'Edits apply only to an isolated working copy. Original folder is untouched until reviewed Apply.',
    };
  }
  if (mode === 'live_ro') {
    return {
      hasGit: gitPresent,
      undoBehavior: 'Live folder is opened read-only. Both file tools and sandboxed commands are blocked from writing.',
    };
  }
  return {
    hasGit: gitPresent,
    undoBehavior: gitPresent
      ? 'Git repository detected: Git history and uncommitted diffs can be inspected and recovered with git. G0DM0D3 keeps .git protected from direct tool edits.'
      : 'No Git repository detected: edits write directly to this live folder with no Git history rollback. Back up important files or initialize Git first.',
  };
}

export function sanitizeDirAlias(raw, existingAliases = new Set()) {
  const base = String(raw || 'extra')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'extra';
  if (!existingAliases.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`;
    if (!existingAliases.has(candidate)) return candidate;
  }
  return `${base}-${randomUUID().slice(0, 6)}`;
}

export function assertNoOverlappingRoots(primaryRoot, existingGrants, candidatePath) {
  if (primaryRoot && rootsOverlap(primaryRoot, candidatePath)) {
    throw boundaryError('OVERLAPPING_ROOT', `Directory "${candidatePath}" overlaps with the primary workspace ("${primaryRoot}"). Choose a non-overlapping directory.`);
  }
  for (const grant of Array.isArray(existingGrants) ? existingGrants : []) {
    if (grant?.path && rootsOverlap(grant.path, candidatePath)) {
      throw boundaryError('OVERLAPPING_ROOT', `Directory "${candidatePath}" overlaps with existing granted directory "${grant.alias}" ("${grant.path}"). Overlapping roots are not supported.`);
    }
  }
}

export function normalizeSavedDirectories(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.path !== 'string' || !path.isAbsolute(item.path)) continue;
    const norm = path.resolve(item.path);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const maxAccess = item.maxAccess === 'rw' ? 'rw' : 'ro';
    list.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : randomUUID(),
      path: norm,
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : path.basename(norm),
      maxAccess,
      identity: item.identity && typeof item.identity === 'object'
        ? { dev: item.identity.dev, ino: item.identity.ino, birthtimeMs: item.identity.birthtimeMs }
        : null,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
    });
  }
  return list.slice(0, 50);
}

/** @param {{path?: string, label?: string, maxAccess?: string}} [input] */
export async function createSavedDirectoryRecord(input = {}) {
  if (!input || typeof input !== 'object') throw boundaryError('INVALID_DIRECTORY', 'Provide a directory path.');
  const maxAccess = input.maxAccess === undefined ? 'ro' : input.maxAccess;
  if (!DIR_ACCESS_LEVELS.includes(maxAccess)) {
    throw boundaryError('INVALID_ACCESS_LEVEL', 'maxAccess must be "ro" (read-only) or "rw" (read/write).');
  }
  const validated = await validateCandidateDirectory(input.path);
  const label = typeof input.label === 'string' && input.label.trim()
    ? input.label.trim().slice(0, 80)
    : validated.label;
  return {
    id: randomUUID(),
    path: validated.path,
    label,
    maxAccess,
    identity: validated.identity,
    createdAt: new Date().toISOString(),
  };
}

/** @param {{dirPath?: string, access?: string, alias?: string, savedEntry?: any, primaryRoot?: string, existingGrants?: any[]}} [options] */
export async function createSessionDirectoryGrant({
  dirPath,
  access = 'ro',
  alias = null,
  savedEntry = null,
  primaryRoot = null,
  existingGrants = [],
} = {}) {
  const effectiveAccess = access === undefined || access === null ? 'ro' : access;
  if (!DIR_ACCESS_LEVELS.includes(effectiveAccess)) {
    throw boundaryError('INVALID_ACCESS_LEVEL', 'Directory access must be "ro" (read-only) or "rw" (read/write).');
  }
  if (savedEntry) {
    if (savedEntry.maxAccess === 'ro' && effectiveAccess === 'rw') {
      throw boundaryError('GRANT_EXCEEDS_SAVED_MAX', `Saved directory "${savedEntry.label}" has a maximum access level of read-only ("ro").`);
    }
    dirPath = savedEntry.path;
  }
  const validated = await validateCandidateDirectory(dirPath);
  if (savedEntry?.identity) {
    await verifyDirectoryIdentity(validated.path, savedEntry.identity, {
      code: 'EXTRA_DIR_UNAVAILABLE',
      label: `Saved directory "${savedEntry.label}"`,
    });
  }
  assertNoOverlappingRoots(primaryRoot, existingGrants, validated.path);
  const existingAliases = new Set((existingGrants || []).map(g => g.alias));
  const finalAlias = sanitizeDirAlias(alias || savedEntry?.label || validated.label, existingAliases);
  return {
    id: randomUUID(),
    alias: finalAlias,
    path: validated.path,
    access: effectiveAccess,
    identity: validated.identity,
    savedId: savedEntry?.id || null,
    grantedAt: new Date().toISOString(),
  };
}

/**
 * Parse an extra-directory reference of the form "@extra/<alias>" or "@extra/<alias>/<relPath>".
 * Returns null for normal primary-workspace paths.
 */
export function parseExtraDirRef(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('@extra/')) return null;
  const rest = rawPath.slice('@extra/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) {
    const alias = rest.trim();
    return alias ? { alias, relPath: '' } : null;
  }
  const alias = rest.slice(0, slash).trim();
  const relPath = rest.slice(slash + 1);
  return alias ? { alias, relPath } : null;
}

/**
 * Parse a per-conversation artifact/scratch reference of the form "@artifacts" or "@artifacts/<relPath>".
 * Artifacts live in a private per-task directory outside the user's repo so plans, reports,
 * HTML visualizations, and scratch scripts never pollute live_rw/live_ro workspaces.
 */
export function parseArtifactsRef(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (trimmed === '@artifacts' || trimmed === '@artifacts/') return { relPath: '' };
  if (!trimmed.startsWith('@artifacts/')) return null;
  return { relPath: trimmed.slice('@artifacts/'.length) };
}

export async function resolveTaskArtifactsDir(task, dataDir = null, { create = false } = {}) {
  const safeId = String(task?.id || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!task?.artifactsDir && (!safeId || safeId === '.' || safeId === '..')) return null;
  const baseDir = task?.artifactsDir || (dataDir ? path.join(dataDir, 'artifacts', safeId) : null);
  if (!baseDir) return null;
  if (create) {
    try {
      const existing = await fs.lstat(baseDir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) return null;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
      await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    }
  }
  try {
    const st = await fs.lstat(baseDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const realBase = await fs.realpath(baseDir);
  if (!task?.artifactsDir && dataDir) {
    const realDataDir = await fs.realpath(dataDir).catch(() => path.resolve(dataDir));
    if (!isPathWithin(realBase, realDataDir) || pathsEqual(realBase, realDataDir)) return null;
  }
  return realBase;
}

export function expandHomePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Inspect whether a file-tool path targets an external host folder (e.g. "~/Desktop/notes.md"
 * or "/Users/alice/Desktop/notes.md") that is NOT yet granted to this session, and if eligible,
 * prepare a validated session directory grant for inline owner approval (Codex-style).
 */
export async function probeExternalFolderGrant(task, rawPath, { writing = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { needsApproval: false };
  const trimmed = rawPath.trim();
  const extraRef = parseExtraDirRef(trimmed);
  if (extraRef) {
    if (!writing) return { needsApproval: false };
    const grants = Array.isArray(task?.extraDirectories) ? task.extraDirectories : [];
    const grant = grants.find(g => g && g.alias === extraRef.alias);
    if (grant && grant.access !== 'rw') {
      return {
        needsApproval: true,
        upgradeExistingId: grant.id,
        targetDir: grant.path,
        requestedAccess: 'rw',
        pendingGrant: { ...grant, access: 'rw' },
      };
    }
    return { needsApproval: false };
  }
  if (trimmed.startsWith('@artifacts') || (!trimmed.startsWith('~/') && !(process.platform === 'win32' && trimmed.startsWith('~\\')) && !path.isAbsolute(trimmed))) {
    return { needsApproval: false };
  }
  // If this is a glob pattern like "~/Desktop/**/*.md", strip from the first glob wildcard segment.
  const rawExpanded = expandHomePath(trimmed);
  const globIdx = rawExpanded.search(/[*?[{]/);
  const globPrefix = globIdx >= 0 ? rawExpanded.slice(0, globIdx) : '';
  const baseForResolve = globIdx >= 0
    ? ((globPrefix.endsWith('/') || globPrefix.endsWith('\\')) ? stripTrailingSep(globPrefix) : path.dirname(globPrefix || rawExpanded))
    : rawExpanded;
  const expanded = path.resolve(baseForResolve);
  const wsRoot = await fs.realpath(task.workspace).catch(() => path.resolve(task.workspace));
  if (isPathWithin(expanded, wsRoot)) {
    return { needsApproval: false };
  }
  const grants = Array.isArray(task?.extraDirectories) ? task.extraDirectories : [];
  for (const grant of grants) {
    if (!grant?.path) continue;
    if (isPathWithinGrant(expanded, grant.path)) {
      if (!writing || grant.access === 'rw') return { needsApproval: false };
      // Already granted read-only, now requesting write access -> ask owner to upgrade to rw
      return {
        needsApproval: true,
        upgradeExistingId: grant.id,
        targetDir: grant.path,
        requestedAccess: 'rw',
        pendingGrant: { ...grant, access: 'rw' },
      };
    }
  }
  // Determine candidate directory: the path itself if it's an existing dir (or glob base),
  // otherwise walk up to the nearest existing ancestor directory (stopping before home/root).
  let candidateDir = globIdx >= 0 ? expanded : path.dirname(expanded);
  try {
    const st = await fs.lstat(expanded);
    if (st.isDirectory()) candidateDir = expanded;
  } catch {}
  const homeDir = path.resolve(os.homedir());
  const fsRoot = path.parse(candidateDir).root;
  while (candidateDir && candidateDir !== fsRoot && candidateDir !== homeDir) {
    try {
      const st = await fs.lstat(candidateDir);
      if (st.isDirectory()) break;
    } catch (err) {
      if (err?.code !== 'ENOENT') break;
    }
    const parent = path.dirname(candidateDir);
    if (parent === candidateDir) break;
    candidateDir = parent;
  }
  if (!candidateDir || candidateDir === fsRoot || candidateDir === homeDir) {
    return { needsApproval: false };
  }
  // Resolve canonical path for candidateDir if it's a symlinked macOS temp dir? No, keep strict symlink rejection
  // inside createSessionDirectoryGrant so symlinked folders are never silently granted.
  try {
    // A folder opened automatically gives way to its parent. The owner's own grants never do.
    const inner = grants.filter(grant => grant?.automatic && (writing || grant.access === 'ro') && isPathWithinGrant(grant.path, candidateDir));
    const requestedAccess = writing ? 'rw' : 'ro';
    const pendingGrant = await createSessionDirectoryGrant({
      dirPath: candidateDir,
      access: requestedAccess,
      primaryRoot: wsRoot,
      existingGrants: grants.filter(grant => !inner.includes(grant)),
    });
    if (inner.length) pendingGrant.replaces = inner.map(grant => grant.id);
    return {
      needsApproval: true,
      targetDir: pendingGrant.path,
      requestedAccess,
      pendingGrant,
    };
  } catch {
    // Protected system/credential directory, missing dir, symlink, or overlap -> do not prompt; let broker fail closed.
    return { needsApproval: false };
  }
}

/**
 * Folders Full access may open without the owner. Application data, settings and hidden
 * folders in the home folder hold sign-ins, messages and startup programs, so those still ask.
 */
export function opensWithoutOwner(dir, home = os.homedir(), platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (typeof dir !== 'string' || !paths.isAbsolute(dir)) return false;
  const fold = value => ['darwin', 'win32'].includes(platform) ? value.toLowerCase() : value;
  const target = fold(stripTrailingSep(dir, platform)), root = fold(stripTrailingSep(home, platform));
  if (isPathWithin(root, target, platform)) return false;
  if (target.split(/[\\/]/).some(part => part.startsWith('.') && part.length > 1)) return false;
  if (!isPathWithin(target, root, platform)) {
    if (platform === 'win32') return /^[a-z]:\\./.test(target) && !target.startsWith(fold(process.env.SystemDrive || 'c:'));
    return /^\/(?:volumes|mnt|media|srv|data)\/[^/]/.test(target.toLowerCase());
  }
  const [first, second] = paths.relative(root, target).split(paths.sep);
  if (first === fold('AppData')) return false;
  return first !== fold('Library') || ['mobile documents', 'cloudstorage'].includes((second || '').toLowerCase());
}

const LAST_IS_OUTPUT = new Set(['cp', 'ln', 'install', 'rsync', 'ditto', 'ffmpeg', 'convert', 'magick', 'sips']);
const ALL_ARE_OUTPUT = new Set(['mv', 'mkdir', 'touch', 'tee', 'truncate', 'mktemp']);
const TARGET_DIR = /^(?:-t|--target-directory)(?:=|$)/;
const OUTPUT_OPTION = /^--(?:out|output|outfile|outdir|out-dir|output-dir|output-file|destination)$/;
const SHORT_OUTPUT = new Set(['python', 'python3', 'node', 'ruby', 'ffmpeg', 'curl', 'pandoc', 'cc', 'gcc', 'clang', 'rustc', 'go', 'sort', 'sips']);
const RUNNERS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'nice']);

/** The literal value of one shell word, or '' when only the shell could know it. */
function literalWord(word) {
  const quoted = word.match(/^(?:"([^"$\\\x60]*)"|'([^']*)')$/);
  if (quoted) return quoted[1] ?? quoted[2];
  return /^(?:\\.|[^\s"'$\x60\\])+$/.test(word) ? word.replace(/\\(.)/g, '$1') : '';
}

/**
 * Full paths named in a command, and whether it writes there. Known destinations open for writing:
 * redirects, copies, moves, new folders, in-place edits, unpacking and output options. Everything else
 * is an input, including what "rm" names, so a delete never opens a folder by itself.
 */
export function commandPaths(command) {
  const segment = () => ({ words: [], inputs: [], outputs: [] });
  const segments = [segment()];
  let field = 'words';
  const tokens = String(command || '').matchAll(/\d*>&\d+|&>>?|\d*>>?|[;&|<()\n]|(?:\\.|"[^"]*"|'[^']*'|[^\s"'\\;&|<>()])+/g);
  for (const [word] of tokens) {
    if (/^\d*>&\d+$/.test(word)) continue;
    if (/^(?:&|\d*)>>?$/.test(word)) { field = 'outputs'; continue; }
    if (word === '<') { field = 'inputs'; continue; }
    if (/^[;&|()\n]$/.test(word)) { segments.push(segment()); field = 'words'; continue; }
    segments.at(-1)[field].push(word);
    field = 'words';
  }
  const found = new Map();
  const add = (value, writing) => {
    if (!value.startsWith('/') || value.startsWith('//')) return;
    const target = value.replace(/\/+$/, '');
    if (target && (found.size < 8 || found.has(target))) found.set(target, writing || found.get(target) === true);
  };
  const parsed = segments.map(({ words, inputs, outputs }) => {
    let start = 0;
    while (start < words.length && (/^[A-Za-z_]\w*=/.test(words[start]) || RUNNERS.has(words[start]))) start += 1;
    return { name: literalWord(words[start] || '').split('/').pop(), prefix: words.slice(0, start), args: words.slice(start + 1), inputs, outputs };
  });
  // Only an actual build or install can upgrade the preceding cd. A later cd changes the target.
  let cwd;
  for (const { name, prefix, args, inputs, outputs } of parsed) {
    for (const word of prefix) add(literalWord(word.replace(/^\w+=/, '')), false);
    if (name === 'cd' || name === 'pushd') cwd = literalWord(args.at(-1) || '');
    else if (cwd && (['make', 'ninja'].includes(name) ||
      (['npm', 'pnpm', 'yarn', 'bun', 'cargo'].includes(name) && /^(?:i|install|ci|add|build|run|test)$/.test(args[0])))) add(cwd, true);

    const flags = args.map(arg => literalWord(arg) || arg).filter(arg => arg.startsWith('-'));
    const deleting = ['rm', 'rmdir', 'shred', 'unlink'].includes(name) || (name === 'find' && flags.includes('-delete')) ||
      (name === 'rsync' && flags.some(arg => /^--(?:del|remove)/.test(arg)));
    const targetDir = ['cp', 'mv', 'ln', 'install'].includes(name) && flags.some(arg => TARGET_DIR.test(arg));
    const inPlace = ['sed', 'gsed', 'perl'].includes(name) && flags.some(arg => /^-(?:[a-zA-Z]*i|-in-place)/.test(arg));
    const tar = ['tar', 'bsdtar', 'gtar'].includes(name);
    const extracting = tar && (flags.includes('--extract') || flags.includes('--get') || /^-?[a-zA-Z]*x/.test(args[0]));
    const creating = tar && (flags.includes('--create') || /^-?[a-zA-Z]*[cru]/.test(args[0]));
    const plain = args.filter(arg => !arg.startsWith('-'));
    const clone = name === 'git' && args[0] === 'clone' && args.slice(1).filter((arg, i) =>
      !arg.startsWith('-') && !['--depth', '--branch', '-b', '--origin', '-o', '--reference', '--filter', '--config', '-c'].includes(args[i])).length === 2;
    const end = args.indexOf('--');
    args.forEach((arg, index) => {
      const options = end < 0 || index < end;
      const option = options && arg.match(/^(--[\w-]+)=(.*)$/s);
      const flag = options ? (option ? option[1] : args[index - 1]) : '';
      const value = literalWord(option ? option[2] : arg);
      const last = index === args.length - 1 && !option;
      const input = /^(?:-f|--file|-r|--reference|-i|-filter_script)$/.test(flag);
      const output = OUTPUT_OPTION.test(flag) || (flag === '-o' && SHORT_OUTPUT.has(name)) ||
        (targetDir && ['-t', '--target-directory'].includes(flag)) || (name === 'wget' && ['-O', '-P', '--directory-prefix'].includes(flag)) ||
        (name === 'unzip' && flag === '-d') || (name === 'zip' && arg === plain[0]) ||
        (extracting && ['-C', '--directory'].includes(flag)) ||
        (creating && (/^-?[a-zA-Z]*f$/.test(flag) || flag === '--file'));
      const operand = !option && !input && (inPlace || ALL_ARE_OUTPUT.has(name) ||
        (LAST_IS_OUTPUT.has(name) && last && plain.length > 1 && !targetDir) ||
        (clone && last));
      add(value, !deleting && (output || operand));
    });
    for (const word of inputs) add(literalWord(word), false);
    for (const word of outputs) add(literalWord(word), !deleting);
  }
  return [...found].map(([path, writing]) => ({ path, writing, optional: true }));
}

// Only the file worker needs this exception. Match the actual storage layout,
// never an arbitrary descendant or a custom artifacts directory.
async function isAppStorage(task, dataDir, root, artifacts = false) {
  if (!dataDir || !root || (!artifacts && (task.workspaceMode || 'copy') !== 'copy')) return false;
  const storage = await fs.realpath(dataDir).catch(() => null);
  if (!storage || path.basename(storage).toLowerCase() !== '.g0dc0d3' || !isPathWithin(root, storage)) return false;
  const parts = path.relative(storage, root).split(path.sep);
  if (parts.some(part => !part || PROTECTED_DIR_SEGMENTS.has(part.toLowerCase()))) return false;
  if (artifacts) return parts.length === 2 && parts[0] === 'artifacts' && parts[1] === task.id;
  if (parts[0] === 'workspaces' || parts[0] === 'dream-workspaces') return parts.length === 2;
  return (parts[0] === 'crews' || parts[0] === 'subagents') && parts.length === 3;
}

/**
 * Resolve and revalidate the target root for a file tool call on a task.
 * Enforces primary workspace mode (copy / live_ro / live_rw), primary identity on live workspaces,
 * extra-directory grant presence (via @extra/<alias>/... OR direct ~/ / absolute path inside a granted dir),
 * extra-directory identity, and ro/rw access level.
 */
export async function resolveTaskTargetRoot(task, rawPath, { writing = false, dataDir = null } = {}) {
  const artRef = parseArtifactsRef(rawPath);
  if (artRef) {
    const artRoot = await resolveTaskArtifactsDir(task, dataDir, { create: writing });
    if (!artRoot) {
      throw Object.assign(new Error(`No conversation artifacts exist yet for "${rawPath}". Write an artifact first with repo.write({ path: "@artifacts/...", content: "..." }).`), { code: 'ENOENT' });
    }
    return {
      root: artRoot,
      [APP_STORAGE]: writing && await isAppStorage(task, dataDir, artRoot, true),
      relPath: artRef.relPath,
      isArtifacts: true,
      isExtra: false,
      grant: null,
      readOnly: false,
    };
  }
  const extraRef = parseExtraDirRef(rawPath);
  if (extraRef) {
    const grants = Array.isArray(task?.extraDirectories) ? task.extraDirectories : [];
    const grant = grants.find(g => g && g.alias === extraRef.alias);
    if (!grant) {
      throw boundaryError(
        'EXTRA_DIR_REVOKED',
        `Extra directory "${extraRef.alias}" is not granted for this session (or was revoked). Grant access to this directory in Session Boundary Controls to use it.`
      );
    }
    await verifyDirectoryIdentity(grant.path, grant.identity, {
      code: 'EXTRA_DIR_UNAVAILABLE',
      label: `Extra directory "${grant.alias}"`,
    });
    if (writing && grant.access !== 'rw') {
      throw boundaryError(
        'WORKSPACE_READ_ONLY',
        `Extra directory "${grant.alias}" (${grant.path}) is granted read-only. Re-grant with read/write access to modify files there.`
      );
    }
    assertNoCredentials(extraRef.relPath);
    return {
      root: grant.path,
      relPath: extraRef.relPath,
      isExtra: true,
      grant,
      readOnly: grant.access !== 'rw',
    };
  }

  // Transparent absolute or ~/ path matching against granted extra directories or primary workspace
  if (typeof rawPath === 'string' && (rawPath.trim().startsWith('~/') || (process.platform === 'win32' && rawPath.trim().startsWith('~\\')) || path.isAbsolute(rawPath.trim()))) {
    const expanded = path.resolve(expandHomePath(rawPath));
    const grants = Array.isArray(task?.extraDirectories) ? task.extraDirectories : [];
    for (const grant of grants) {
      if (!grant?.path) continue;
      if (isPathWithinGrant(expanded, grant.path)) {
        await verifyDirectoryIdentity(grant.path, grant.identity, {
          code: 'EXTRA_DIR_UNAVAILABLE',
          label: `Extra directory "${grant.alias}"`,
        });
        if (writing && grant.access !== 'rw') {
          throw boundaryError(
            'WORKSPACE_READ_ONLY',
            `Extra directory "${grant.alias}" (${grant.path}) is granted read-only. Re-grant with read/write access to modify files there.`
          );
        }
        const relPath = isPathWithin(expanded, grant.path)
          ? path.relative(grant.path, expanded).split(path.sep).join('/')
          : stripTrailingSep(expanded).slice(stripTrailingSep(grant.path).length).replace(/^\/+/, '');
        assertNoCredentials(relPath);
        return {
          root: grant.path,
          relPath,
          isExtra: true,
          grant,
          readOnly: grant.access !== 'rw',
        };
      }
    }
    const wsRoot = await fs.realpath(task.workspace).catch(() => path.resolve(task.workspace));
    if (isPathWithin(expanded, wsRoot)) {
      const mode = task?.workspaceMode || 'copy';
      if (mode === 'live_ro' || mode === 'live_rw') {
        await verifyDirectoryIdentity(task.workspace, task.workspaceIdentity, {
          code: 'WORKSPACE_IDENTITY_CHANGED',
          label: 'Live workspace directory',
        });
      }
      if (writing && mode === 'live_ro') {
        throw boundaryError(
          'WORKSPACE_READ_ONLY',
          `Workspace (${task.workspace}) is opened in read-only live mode. Open it for editing or switch to a copy workspace to modify files.`
        );
      }
      const relPath = path.relative(wsRoot, expanded).split(path.sep).join('/');
      return {
        root: task.workspace,
        [APP_STORAGE]: writing && await isAppStorage(task, dataDir, task.workspace),
        relPath,
        isExtra: false,
        grant: null,
        readOnly: mode === 'live_ro',
      };
    }
    // External absolute or ~/ path that is NOT inside the primary workspace or any granted extra directory.
    throw boundaryError(
      'PATH_DENIED',
      isProtectedDirectoryPath(expanded)
        ? `Path "${rawPath}" targets a protected system or credential directory and is blocked.`
        : `External path "${rawPath}" is outside this session's granted workspace folders. Grant the folder via Session Boundary Controls or approve the folder access prompt.`
    );
  }

  const mode = task?.workspaceMode || 'copy';
  if (mode === 'live_ro' || mode === 'live_rw') {
    await verifyDirectoryIdentity(task.workspace, task.workspaceIdentity, {
      code: 'WORKSPACE_IDENTITY_CHANGED',
      label: 'Live workspace directory',
    });
  }
  if (writing && mode === 'live_ro') {
    throw boundaryError(
      'WORKSPACE_READ_ONLY',
      `Workspace (${task.workspace}) is opened in read-only live mode. Open it for editing or switch to a copy workspace to modify files.`
    );
  }
  return {
    root: task.workspace,
    [APP_STORAGE]: writing && await isAppStorage(task, dataDir, task.workspace),
    relPath: rawPath,
    isExtra: false,
    grant: null,
    readOnly: mode === 'live_ro',
  };
}

/**
 * Revalidate all active workspace roots (live primary + all extra directory grants) before
 * running a sandboxed subprocess. Returns normalized read-only and read-write extra roots.
 */
export async function revalidateTaskSandboxRoots(task) {
  const mode = task?.workspaceMode || 'copy';
  if (mode === 'live_ro' || mode === 'live_rw') {
    await verifyDirectoryIdentity(task.workspace, task.workspaceIdentity, {
      code: 'WORKSPACE_IDENTITY_CHANGED',
      label: 'Live workspace directory',
      appStorage: task[APP_STORAGE] === true,
    });
  }
  const extraReadOnlyDirs = [];
  const extraReadWriteDirs = [];
  for (const grant of Array.isArray(task?.extraDirectories) ? task.extraDirectories : []) {
    if (!grant?.path) continue;
    const verified = await verifyDirectoryIdentity(grant.path, grant.identity, {
      code: 'EXTRA_DIR_UNAVAILABLE',
      label: `Extra directory "${grant.alias || grant.path}"`,
    });
    if (grant.access === 'rw') extraReadWriteDirs.push(verified.path);
    else extraReadOnlyDirs.push(verified.path);
  }
  return {
    workspaceReadOnly: mode === 'live_ro',
    extraReadOnlyDirs,
    extraReadWriteDirs,
  };
}

export function detectPermissionPresetName(rules) {
  if (!Array.isArray(rules)) return 'safe';
  const target = JSON.stringify(rules);
  for (const [name, presetRules] of Object.entries(PERMISSION_PRESETS)) {
    if (JSON.stringify(presetRules) === target) return name;
  }
  return 'custom';
}

export function classifyBoundaryError(err) {
  if (!err) return null;
  if (err.boundaryCategory) return err.boundaryCategory;
  const code = String(err.code || '');
  if ([
    'PATH_DENIED', 'SYMLINK_DENIED', 'WORKSPACE_CHANGED', 'WORKSPACE_READ_ONLY',
    'WORKSPACE_IDENTITY_CHANGED', 'EXTRA_DIR_REVOKED', 'EXTRA_DIR_UNAVAILABLE',
    'PROTECTED_DIRECTORY', 'OVERLAPPING_ROOT', 'GRANT_EXCEEDS_SAVED_MAX',
  ].includes(code)) return 'workspace_scope';
  if (['APPROVAL_REQUIRED', 'PERMISSION_DENIED', 'EXECUTION_DENIED'].includes(code)) return 'action_approval';
  if (['NETWORK_DENIED', 'LOCAL_ONLY_BLOCKED', 'PRIVACY_LOCAL_ONLY'].includes(code)) return 'network_grant';
  return null;
}

export function computeEffectiveBoundary(task, { globalPermissions = null, privacy = null, executionAvailable = true } = {}) {
  const isConv = task?.workspaceKind === 'conversation' && !task?.sourcePath && !task?.workspaceMode;
  const mode = isConv ? 'conversation' : (task?.workspaceMode || 'copy');
  const readOnly = mode === 'live_ro';
  const sessionHasOwnRules = task?.permissionRules !== null && task?.permissionRules !== undefined;
  const effectiveRules = sessionHasOwnRules
    ? task.permissionRules
    : (Array.isArray(globalPermissions?.rules) ? globalPermissions.rules : [...PERMISSION_PRESETS.safe]);
  const preset = detectPermissionPresetName(effectiveRules);
  const localOnly = networkLocked(privacy);
  const execEnabled = Boolean(task?.execution?.enabled);
  const netRequested = Boolean(task?.execution?.network);
  const netEffective = Boolean(execEnabled && netRequested && !localOnly);

  return {
    workspaceScope: {
      mode,
      readOnly,
      path: task?.workspace || null,
      sourcePath: task?.sourcePath || null,
      hasGit: Boolean(task?.workspaceGitInfo?.hasGit),
      undoBehavior: task?.workspaceGitInfo?.undoBehavior || (mode === 'copy'
        ? 'Isolated working copy; original folder unchanged until reviewed Apply.'
        : mode === 'live_ro'
          ? 'Live folder opened read-only; writes blocked in file tools and subprocesses.'
          : mode === 'live_rw'
            ? 'Live folder opened for editing; changes write directly to the selected folder.'
            : 'Isolated conversation workspace.'),
      extraDirectories: (Array.isArray(task?.extraDirectories) ? task.extraDirectories : []).map(g => ({
        id: g.id,
        alias: g.alias,
        path: g.path,
        access: g.access,
        savedId: g.savedId || null,
        grantedAt: g.grantedAt,
      })),
      sandboxEnforced: Boolean(executionAvailable),
    },
    actionApprovals: {
      preset,
      source: sessionHasOwnRules ? 'session' : 'inherited',
      ruleCount: Array.isArray(effectiveRules) ? effectiveRules.length : 0,
      planMode: Boolean(task?.planMode),
    },
    networkGrant: {
      commandExecution: execEnabled,
      requested: netRequested,
      effective: netEffective,
      blockedByLocalOnly: Boolean(netRequested && localOnly),
      localOnly,
      source: task?.executionSource || 'default',
    },
  };
}
