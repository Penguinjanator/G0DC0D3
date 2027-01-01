import { isArtifactCheck, parseArtifactCheck } from './artifact-checks.mjs';
import { spawn } from 'node:child_process';
import { constants as fsConstants, promises as fs, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_FOLDERS, revalidateTaskSandboxRoots, resolveTaskTargetRoot } from './workspace-grants.mjs';
import { executionNetworkPolicy, createExecutionProxy } from './execution-network.mjs';
import {
  buildWindowsSandboxManifest,
  buildWindowsWorkerManifest,
  checkWindowsPrivatePath,
  ensureSandboxNodeExecutable,
  ensureWinSandboxHelper,
  isPathWithin,
  killProcessTree,
  pathsEqual,
  windowsCliSearchDirs,
  windowsSystem32Dir,
} from './win-native.mjs';

const fault = (code, message) => Object.assign(new Error(message), { code });
let swept = false;
/** A killed app cannot tidy up after itself. Once per start, remove the temporary command folders whose app is gone. */
export async function sweepRunFolders(base = os.tmpdir()) {
  for (const name of await fs.readdir(base).catch(() => [])) {
    const pid = Number(/^g0dc0d3-run-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    try { process.kill(pid, 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
    const folder = path.join(base, name), stat = await fs.lstat(folder).catch(() => null);
    if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
    await fs.chmod(path.join(folder, '.denied-dir'), 0o700).catch(() => {});
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
export function sweepRunFoldersOnce() {
  if (!swept) { swept = true; void sweepRunFolders(); }
}
const sbQuote = value => JSON.stringify(value);
export const RUNNER_LIMITS = Object.freeze({ maxTimeoutMs: 600000, maxCheckTimeoutMs: 900000, defaultTimeoutMs: 120000, ownerShellMs: 8 * 60 * 60 * 1000, maxOutputBytes: 262144, maxCommandChars: 65536 });
export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
// Use a deliberately narrow literal grammar for credentialed Windows gh.
// Unsupported quoting/operators never run with GitHub credentials.
export function parseWindowsAuthenticatedGh(command) {
  if (!isReadOnlyGhCommand(command)) return null;
  const tokens = command.trim().split(/ +/).slice(1);
  if (!tokens.every(token => /^[A-Za-z0-9_./:=,@+\-]+$/.test(token))) return null;
  // Do not forward any auth subcommand or short flags that can be bundled.
  // Credentialed dispatch is limited to literal read operations and known options.
  if (tokens[0] === 'auth') return null;
  if (tokens.some(token => token.startsWith('-') &&
      !/^(?:-R|--(?:repo|json|limit|state|author|assignee|label|base|head|comments|patch|name-only)(?:=[A-Za-z0-9_./:=,@+\-]+)?)$/.test(token))) return null;
  return tokens;
}

export function isSandboxSupportedPlatform(platform = process.platform) {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32';
}

export function executionBoundaryForPlatform(platform = process.platform, { readOnly = false } = {}) {
  if (platform === 'darwin') return readOnly ? 'macos-seatbelt-read-only' : 'macos-seatbelt';
  if (platform === 'linux') return readOnly ? 'linux-bwrap-read-only' : 'linux-bwrap';
  if (platform === 'win32') return readOnly ? 'windows-appcontainer-read-only' : 'windows-appcontainer';
  return undefined;
}

const USER_HOME = os.homedir();
// Strictly binary/runtime subdirectories only — NEVER mount ~/.cargo root (which holds credentials.toml) or top-level tool config dirs!
const USER_TOOLCHAIN_DIRS = USER_HOME ? [
  path.join(USER_HOME, '.cargo', 'bin'),
  path.join(USER_HOME, '.rustup', 'toolchains'),
  path.join(USER_HOME, 'go', 'bin'),
  path.join(USER_HOME, '.local', 'bin'),
  path.join(USER_HOME, '.bun', 'bin'),
  path.join(USER_HOME, '.nvm', 'versions'),
  path.join(USER_HOME, '.pyenv', 'shims'),
  path.join(USER_HOME, '.pyenv', 'versions'),
  path.join(USER_HOME, '.volta', 'bin'),
  path.join(USER_HOME, '.volta', 'tools'),
] : [];
const MACOS_TOOLCHAIN_READ_CANDIDATES = ['/opt/homebrew', '/usr/local/bin', '/usr/local/lib', '/Library/Developer/CommandLineTools', ...USER_TOOLCHAIN_DIRS];
const LINUX_TOOLCHAIN_READ_CANDIDATES = ['/usr/local/bin', '/usr/local/lib', '/snap/bin', ...USER_TOOLCHAIN_DIRS];
const WINDOWS_TOOLCHAIN_READ_CANDIDATES = USER_HOME ? [
  path.join(USER_HOME, '.cargo', 'bin'),
  path.join(USER_HOME, 'go', 'bin'),
  path.join(USER_HOME, '.local', 'bin'),
  path.join(USER_HOME, '.bun', 'bin'),
  path.join(USER_HOME, '.volta', 'bin'),
  path.join(USER_HOME, 'scoop', 'shims'),
  path.join(USER_HOME, 'AppData', 'Local', 'Python', 'bin'),
] : [];
const LINUX_SYSTEM_READ_CANDIDATES = [
  '/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32',
  '/etc/alternatives', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d',
  '/etc/localtime', '/etc/ssl/certs', '/etc/ca-certificates', '/etc/ca-certificates.conf',
  '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/group'
];
const LINUX_WORKER_READ_CANDIDATES = [
  '/usr/lib', '/usr/lib64', '/lib', '/lib64', '/lib32',
  '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/localtime'
];

export async function existingToolchainRoots(platform = process.platform) {
  const candidates = platform === 'linux'
    ? LINUX_TOOLCHAIN_READ_CANDIDATES
    : platform === 'win32'
      ? WINDOWS_TOOLCHAIN_READ_CANDIDATES
      : MACOS_TOOLCHAIN_READ_CANDIDATES;
  const roots = [];
  for (const candidate of candidates) {
    try {
      const real = await fs.realpath(candidate);
      if ((await fs.stat(real)).isDirectory()) roots.push(real);
    } catch {}
  }
  return [...new Set(roots)];
}

async function resolvePsBinary() {
  for (const candidate of ['/bin/ps', '/usr/bin/ps']) {
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export async function findBwrapBinary(env = process.env) {
  const candidates = [
    env.G0D_BWRAP_BINARY,
    '/usr/bin/bwrap',
    '/bin/bwrap',
    '/usr/local/bin/bwrap',
  ].filter(v => typeof v === 'string' && v.trim());
  for (const candidate of candidates) {
    try {
      const real = await fs.realpath(candidate.trim());
      await fs.access(real, fsConstants.X_OK);
      if ((await fs.stat(real)).isFile()) return real;
    } catch {}
  }
  return null;
}

async function inspectHostMountEntries(paths) {
  const entries = [];
  const seen = new Set();
  for (const target of paths) {
    if (!target || seen.has(target)) continue;
    seen.add(target);
    try {
      const lst = await fs.lstat(target);
      if (lst.isSymbolicLink()) {
        const linkTarget = await fs.readlink(target);
        entries.push({ kind: 'symlink', path: target, target: linkTarget });
      } else if (lst.isDirectory() || lst.isFile()) {
        entries.push({ kind: 'ro-bind', path: target });
      }
    } catch {}
  }
  return entries;
}

/**
 * Pure builder for bubblewrap (bwrap) command sandbox argv on Linux.
 * Mirrors macOS Seatbelt's deny-by-default filesystem & network isolation while
 * leveraging Linux PID/IPC/UTS/network namespaces + --die-with-parent cleanup.
 */
export function bwrapCommandArgs({
  workspace,
  workspaceReadOnly = false,
  cwd,
  scratch,
  homeDir,
  tmpDir,
  deniedDir,
  deniedFile,
  nodeFile,
  npmRoot = null,
  runtimeFiles = [],
  runtimeFileEntries = null,
  toolchainRoots = [],
  extraReadOnlyRoots = [],
  extraReadWriteRoots = [],
  systemEntries = [],
  resolvConfRealPath = null,
  maskedDirs = [],
  maskedFiles = [],
  readOnlyPaths = [],
  env = {},
  useSanitizedSpawnEnv = false,
  network = false,
  command,
}) {
  if (typeof nodeFile !== 'string' || !path.isAbsolute(nodeFile)) {
    throw fault('ISOLATION_UNAVAILABLE', 'A canonical Node executable is required.');
  }
  const args = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
  ];
  if (!network) args.push('--unshare-net');
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/run');

  const bound = new Set();
  const addRoBind = p => {
    if (!p || bound.has(p)) return;
    bound.add(p);
    args.push('--ro-bind', p, p);
  };
  for (const entry of systemEntries) {
    if (entry.kind === 'symlink') {
      if (!bound.has(entry.path)) {
        bound.add(entry.path);
        args.push('--symlink', entry.target, entry.path);
      }
    } else if (entry.kind === 'ro-bind') {
      addRoBind(entry.path);
    }
  }
  // Resolve systemd-resolved /etc/resolv.conf symlink target directly so DNS works under --tmpfs /run when network: true.
  if (network && resolvConfRealPath) {
    args.push('--ro-bind', resolvConfRealPath, '/etc/resolv.conf');
    bound.add('/etc/resolv.conf');
  }
  for (const root of toolchainRoots) addRoBind(root);
  for (const root of extraReadOnlyRoots) addRoBind(root);
  if (npmRoot) addRoBind(npmRoot);
  addRoBind(nodeFile);
  if (Array.isArray(runtimeFileEntries) && runtimeFileEntries.length) {
    for (const entry of runtimeFileEntries) {
      if (entry.kind === 'symlink' && !bound.has(entry.path)) {
        bound.add(entry.path);
        args.push('--symlink', entry.target, entry.path);
      } else if (entry.kind === 'ro-bind') {
        addRoBind(entry.path);
      }
    }
  } else {
    for (const file of runtimeFiles) addRoBind(file);
  }

  // Primary workspace is writable unless opened in read-only live mode; extra rw grants are bound writable.
  if (workspaceReadOnly) {
    args.push('--ro-bind', workspace, workspace);
  } else {
    args.push('--bind', workspace, workspace);
  }
  for (const rwRoot of extraReadWriteRoots) {
    if (rwRoot && !bound.has(rwRoot)) {
      bound.add(rwRoot);
      args.push('--bind', rwRoot, rwRoot);
    }
  }
  if (homeDir && tmpDir) {
    args.push('--bind', homeDir, homeDir);
    args.push('--bind', tmpDir, tmpDir);
  } else if (scratch) {
    args.push('--bind', scratch, scratch);
  }

  // Mask protected metadata (.git, .g0dc0d3) with chmod 0000 read-only sentinels so reads & writes return EACCES.
  for (const dir of maskedDirs) {
    if (deniedDir) args.push('--ro-bind', deniedDir, dir);
  }
  for (const file of maskedFiles) {
    if (deniedFile) args.push('--ro-bind', deniedFile, file);
  }
  // Bind write-protected workspace entries (.claude, .opencode) read-only so tracked files remain readable while writes return EROFS.
  for (const roPath of readOnlyPaths) {
    if (roPath) args.push('--ro-bind', roPath, roPath);
  }

  // Remount the root tmpfs read-only so auto-created ancestor dirs (e.g. /tmp/...) outside workspace/homeDir/tmpDir return EROFS.
  args.push('--remount-ro', '/');
  args.push('--chdir', cwd || workspace);
  // For project tokens the caller passes this same allowlisted env directly to
  // spawn. Repeating it in --setenv would expose the temporary bearer in argv.
  if (!useSanitizedSpawnEnv) {
    args.push('--clearenv');
    for (const [k, v] of Object.entries(env)) args.push('--setenv', k, String(v));
  }
  args.push('--');
  if (Array.isArray(command)) args.push(...command);
  else args.push('/bin/sh', '-c', 'umask 077; ulimit -f 262144; ' + command);
  return args;
}

/**
 * Pure builder for bubblewrap (bwrap) read-only fixture worker argv on Linux.
 * No writable mounts, no network namespace, no /usr/bin shell utilities bound.
 */
export function bwrapWorkerArgs({ nodeFile, files = [], systemEntries = [], entry }) {
  if (typeof nodeFile !== 'string' || !path.isAbsolute(nodeFile)) {
    throw fault('ISOLATION_UNAVAILABLE', 'A canonical Node executable is required.');
  }
  const args = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-net',
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
    '--proc', '/proc',
    '--dev', '/dev',
  ];
  const bound = new Set();
  for (const entryItem of systemEntries) {
    if (entryItem.kind === 'symlink') {
      if (!bound.has(entryItem.path)) {
        bound.add(entryItem.path);
        args.push('--symlink', entryItem.target, entryItem.path);
      }
    } else if (entryItem.kind === 'ro-bind') {
      if (!bound.has(entryItem.path)) {
        bound.add(entryItem.path);
        args.push('--ro-bind', entryItem.path, entryItem.path);
      }
    }
  }
  for (const file of [nodeFile, ...files]) {
    if (!bound.has(file)) {
      bound.add(file);
      args.push('--ro-bind', file, file);
    }
  }
  args.push(
    '--remount-ro', '/',
    '--chdir', '/',
    '--clearenv',
    '--setenv', 'NODE_NO_WARNINGS', '1',
    '--',
    nodeFile,
    '--experimental-vm-modules',
    '--disable-proto=throw',
    '--max-old-space-size=128',
    entry,
  );
  return args;
}

// Commands run with a clean environment, so without this they can fall back to UTC.
// Not for Windows, whose C library misreads names such as America/New_York.
function localClock() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  return /^[A-Za-z]+(?:[/_+-][A-Za-z0-9_+-]+)*$/.test(zone) && zone !== 'Etc/Unknown' ? { TZ: zone } : {};
}

function sbRegexEscape(value) {
  return String(value).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

const GH_API_SWITCHES = new Set(['--paginate', '--slurp', '-i', '--include', '--silent']);
const GH_API_VALUES = new Set(['-q', '--jq', '--template', '--cache', '-p', '--preview']);

/** Accept only options known to read. Anything else, however it is spelled, needs GitHub access:
 * "-XDELETE", "-X 'DELETE'" and "-ftitle=x" all write, so a list of bad spellings can never be complete. */
function isReadOnlyGhApi(command) {
  if (command.includes('\\')) return false;
  const words = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g).slice(2);
  // A word is one plain or one fully quoted value, optionally after "--option=".
  const plain = word => word.match(/^(--[a-z-]+=)?(?:"([^"]*)"|'([^']*)'|([^"']*))$/);
  let endpoint = null;
  for (let index = 0; index < words.length; index += 1) {
    const match = plain(words[index]);
    if (!match) return false;
    const inline = match[1]?.slice(0, -1), text = match[2] ?? match[3] ?? match[4];
    if (!inline && GH_API_SWITCHES.has(text)) continue;
    const option = inline || (text.startsWith('-') ? text : null);
    if (!option) {
      // The first character keeps the shell from expanding this word into an option.
      if (endpoint !== null || !/^\/?[A-Za-z]/.test(text) || text.includes('://') || /^\/?graphql\b/i.test(text)) return false;
      endpoint = text;
      continue;
    }
    let value = text;
    if (!inline) {
      const next = words[++index] === undefined ? null : plain(words[index]);
      if (!next || next[1]) return false;
      value = next[2] ?? next[3] ?? next[4];
    }
    // The shell expands unquoted wildcards and braces later, and a file can be named "-XDELETE". Expansion keeps the first character.
    const bare = (inline ? match : plain(words[index]))[4] || '';
    if (/[*?[{~]/.test(bare) && !/^[./A-Za-z]/.test(bare)) return false;
    if (['-X', '--method'].includes(option)) { if (!/^GET$/i.test(value)) return false; }
    else if (['-H', '--header'].includes(option)) { if (!/^(?:accept|x-github-api-version)\s*:/i.test(value)) return false; }
    // jq can print environment variables, which may hold the sign-in token.
    else if (!GH_API_VALUES.has(option) || /\benv\b/i.test(value)) return false;
  }
  return endpoint !== null;
}

const credentialSearches = new Map();
/** Key folders further down in a shared folder, such as another person's home in a backup. A bounded search, kept for five minutes. @param {string} root */
async function credentialFoldersBelow(root) {
  const known = credentialSearches.get(root);
  if (known && Date.now() - known.at < 5 * 60_000) return known.found;
  const found = [];
  let level = [root], seen = 0;
  for (let depth = 0; depth < 5 && level.length && seen < 3000; depth++) {
    const next = [];
    for (const dir of level) {
      if (++seen > 3000) break;
      for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        const child = path.join(dir, entry.name);
        if (CREDENTIAL_FOLDERS.includes(entry.name.toLowerCase())) { if (depth || entry.name !== entry.name.toLowerCase()) found.push(child); }
        else if (!['node_modules', '.git'].includes(entry.name)) next.push(child);
      }
    }
    level = next;
  }
  if (credentialSearches.size > 50) credentialSearches.clear();
  credentialSearches.set(root, { at: Date.now(), found });
  return found;
}

function isReadOnlyGhCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (/[;&|`$<>()\r\n]/.test(trimmed)) return false;
  if (/^gh\s+auth(?:\s|$)/.test(trimmed)) return /^gh\s+auth\s+status$/.test(trimmed);
  if (/(?:^|\s)(?:-t|--show-token)(?:=|\s|$)/.test(trimmed)) return false;
  if (/^gh\s+api(?:\s|$)/.test(trimmed)) return isReadOnlyGhApi(trimmed);
  // A filter or template can print environment variables, which may hold the sign-in token.
  if (/(?:^|\s)(?:-[A-Za-z]*[qt]|--jq|--template)/.test(trimmed) && /\benv\b/i.test(trimmed.replace(/["'\\]/g, ''))) return false;
  if (/^gh\s+search\s+(?:repos|issues|prs|commits|code)\b/.test(trimmed)) return true;
  return /^gh\s+(?:(?:repo|pr|issue|release|run|workflow)\s+(?:list|view|diff|checks|status)\b|status\b)/.test(trimmed);
}

export async function resolveHostGhBinary({ trustedBinDirs = TRUSTED_GH_BINS, deniedRoots = [] } = {}) {
  const excluded = await Promise.all(deniedRoots.filter(Boolean).map(root => fs.realpath(root).catch(() => path.resolve(root))));
  const ghNames = process.platform === 'win32' ? ['gh.exe'] : ['gh'];
  for (const directory of trustedBinDirs) {
    if (!path.isAbsolute(directory)) continue;
    for (const ghName of ghNames) {
      try {
        const binary = await fs.realpath(path.join(directory, ghName));
        if (excluded.some(root => withinRoot(binary, root)) || binary.split(path.sep).some(seg => seg.toLowerCase() === 'node_modules')) continue;
        const stat = await fs.stat(binary);
        if (!stat.isFile()) continue;
        if (process.platform !== 'win32' && (stat.mode & 0o022)) continue;
        await fs.access(binary, process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK);
        return binary;
      } catch {}
    }
  }
  return null;
}

const TRUSTED_GH_BINS = process.platform === 'win32'
  ? [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'GitHub CLI'),
      ...(USER_HOME ? [path.join(USER_HOME, 'AppData', 'Local', 'Programs', 'GitHub CLI'), path.join(USER_HOME, 'scoop', 'shims')] : []),
    ]
  : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', ...(USER_HOME ? [path.join(USER_HOME, '.local', 'bin')] : [])];
const withinRoot = (file, root) => isPathWithin(file, root);

/** Authentication belongs to the selected host executable, never to the first
 * `gh` found in a task/dependency PATH. The caller supplies only host tool roots;
 * this resolver never consults process.env.PATH or a workspace's node_modules.
 */
export async function resolveAuthenticatedGh(command, { trustedBinDirs = TRUSTED_GH_BINS, deniedRoots = [] } = {}) {
  if (!isReadOnlyGhCommand(command)) return null;
  const args = process.platform === 'win32' ? parseWindowsAuthenticatedGh(command) : null;
  if (process.platform === 'win32' && !args) {
    throw fault('GH_ARGUMENTS_UNSUPPORTED', 'Authenticated Windows GitHub commands require literal, space-separated arguments.');
  }
  const excluded = await Promise.all(deniedRoots.filter(Boolean).map(root => fs.realpath(root).catch(() => path.resolve(root))));
  const ghNames = process.platform === 'win32' ? ['gh.exe'] : ['gh'];
  for (const directory of trustedBinDirs) {
    if (!path.isAbsolute(directory)) continue;
    for (const ghName of ghNames) {
      try {
        const binary = await fs.realpath(path.join(directory, ghName));
        if (excluded.some(root => withinRoot(binary, root)) || binary.split(path.sep).some(seg => seg.toLowerCase() === 'node_modules')) continue;
        const stat = await fs.stat(binary);
        if (!stat.isFile()) continue;
        if (process.platform !== 'win32' && (stat.mode & 0o022)) continue;
        await fs.access(binary, process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK);
        if (args) return { binary, args, command };
        return { binary, command: command.replace(/^\s*gh(?=\s)/, () => shellQuote(binary)) };
      } catch {}
    }
  }
  throw fault('GH_BINARY_UNAVAILABLE', 'Authenticated GitHub commands require an executable host gh installation outside the task and its dependencies.');
}

/** A deny-by-default Seatbelt profile. Grants contain only canonical task/runtime paths. */
export function sandboxProfile({ workspace, workspaceReadOnly = false, scratch, homeDir = null, tmpDir = null, nodeFile, npmRoot = null, runtimeFiles = [], toolchainRoots = [], extraReadOnlyRoots = [], extraReadWriteRoots = [], protectedRootDirs = null, network = false, allowLoopback = false, proxyPort = null, allowKeychain = false, sshAuthSock = null, gitReadable = false, gitWritable = false }) {
  const readRoots = ['/System/Library', '/System/Cryptexes', '/usr/bin', '/usr/lib', '/usr/libexec', '/usr/share', '/bin', '/sbin', '/Library/Apple', ...(npmRoot ? [npmRoot] : []), ...toolchainRoots, ...extraReadOnlyRoots, ...extraReadWriteRoots, workspace, scratch];
  if (typeof nodeFile !== 'string' || !path.isAbsolute(nodeFile)) throw fault('ISOLATION_UNAVAILABLE', 'A canonical Node executable is required.');
  const validSshSock = typeof sshAuthSock === 'string' && path.isAbsolute(sshAuthSock) && !sshAuthSock.includes('\0') ? sshAuthSock : null;
  const ancestors = new Set(); for (const root of [...readRoots, nodeFile, ...runtimeFiles, ...(validSshSock ? [validSshSock] : [])]) { let part = path.dirname(root); while (part !== path.dirname(part)) { ancestors.add(part); part = path.dirname(part); } }
  // /usr/share/zoneinfo resolves through the /var symlink, including in offline commands.
  ancestors.add('/var');
  const baseWriteRoots = workspaceReadOnly ? [] : [workspace];
  const writeRoots = homeDir && tmpDir ? [...baseWriteRoots, ...extraReadWriteRoots, homeDir, tmpDir] : [...baseWriteRoots, ...extraReadWriteRoots, scratch];
  const rootsToProtect = [...new Set([workspace, ...(Array.isArray(protectedRootDirs) ? protectedRootDirs : []), ...extraReadWriteRoots].filter(Boolean))];
  const denyReadWriteClauses = [];
  const denyWriteClauses = [];
  // Keys inside a shared folder stay closed, in any letter case.
  // Seatbelt regex literals are raw. Keep the path in a subpath filter and match a literal dot with [.].
  const keyNames = CREDENTIAL_FOLDERS.map(name => name.slice(1).replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`));
  for (const dir of new Set([...extraReadOnlyRoots, ...extraReadWriteRoots])) {
    denyReadWriteClauses.push(`(require-all (subpath ${sbQuote(dir)}) (regex #"/[.](${keyNames.join('|')})(/|$)"))`);
  }
  for (const dir of rootsToProtect) {
    const esc = sbRegexEscape(dir.replace(/\/+$/, ''));
    const gitCaseRegex = `^${esc}/\\.[gG][iI][tT](/|$)`;
    const g0dCaseRegex = `^${esc}/\\.[gG]0[dD][cC]0[dD]3(/|$)`;
    const claudeCaseRegex = `^${esc}/\\.[cC][lL][aA][uU][dD][eE](/|$)`;
    const opencodeCaseRegex = `^${esc}/\\.[oO][pP][eE][nN][cC][oO][dD][eE](/|$)`;
    const gitClause = `(subpath ${sbQuote(path.posix.join(dir, '.git'))}) (regex #${sbQuote(gitCaseRegex)})`;
    denyReadWriteClauses.push(`(subpath ${sbQuote(path.posix.join(dir, '.g0dc0d3'))}) (regex #${sbQuote(g0dCaseRegex)})`);
    // Full access lets commands read Git history; explicit GitHub access also lets git fetch/pull/push
    // update refs/objects while keeping .git/config and .git/hooks write-denied to prevent hook/config RCE.
    if (gitWritable && dir === workspace) {
      const gitConfigRegex = `^${esc}/\\.[gG][iI][tT]/[cC][oO][nN][fF][iI][gG]$`;
      const gitRedirectRegex = `^${esc}/\\.[gG][iI][tT](/([cC][oO][mM][mM][oO][nN][dD][iI][rR]|[cC][oO][nN][fF][iI][gG]\\.[wW][oO][rR][kK][tT][rR][eE][eE]|([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])(/.*)?))?$`;
      const gitHooksRegex = `^${esc}/\\.[gG][iI][tT]/[hH][oO][oO][kK][sS](/|$)`;
      denyWriteClauses.push(
        `(literal ${sbQuote(path.posix.join(dir, '.git', 'config'))})`,
        `(subpath ${sbQuote(path.posix.join(dir, '.git', 'hooks'))})`,
        // Git also reads its config through these. Swapping the whole folder would replace the config too.
        `(literal ${sbQuote(path.posix.join(dir, '.git'))})`,
        ...['commondir', 'config.worktree'].map(name => `(literal ${sbQuote(path.posix.join(dir, '.git', name))})`),
        ...['modules', 'worktrees'].map(name => `(subpath ${sbQuote(path.posix.join(dir, '.git', name))})`),
        `(regex #${sbQuote(gitRedirectRegex)})`,
        `(regex #${sbQuote(gitConfigRegex)})`,
        `(regex #${sbQuote(gitHooksRegex)})`
      );
    } else {
      (gitReadable && dir === workspace ? denyWriteClauses : denyReadWriteClauses).push(gitClause);
    }
    denyWriteClauses.push(`(subpath ${sbQuote(path.posix.join(dir, '.claude'))}) (subpath ${sbQuote(path.posix.join(dir, '.opencode'))}) (regex #${sbQuote(claudeCaseRegex)}) (regex #${sbQuote(opencodeCaseRegex)})`);
  }
  const keychainMach = allowKeychain ? ' (global-name "com.apple.SecurityServer")' : '';
  const machServices = network
    ? `(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.opendirectoryd.libinfo")${keychainMach} (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.ocspd") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.networkd") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.mDNSResponder") (global-name "com.apple.dnssd.service"))\n(allow system-socket)\n(allow ipc-posix-shm-read-data (ipc-posix-name "com.apple.AppleDatabaseChanged"))`
    : `(allow mach-lookup (global-name "com.apple.system.logger")${keychainMach})`;
  const extraNetworkRead = (network || proxyPort) ? ' (literal "/etc") (literal "/etc/ssl") (literal "/private/etc") (literal "/var") (literal "/var/run") (literal "/var/run/mDNSResponder") (literal "/private/var") (literal "/private/var/run") (literal "/private/var/run/mDNSResponder") (subpath "/Library/Preferences/SystemConfiguration") (subpath "/private/etc/ssl") (subpath "/private/var/db/mds") (subpath "/Library/Security")' : '';
  const networkRules = proxyPort
    ? `(deny network*)\n(allow network-outbound (remote ip "localhost:${proxyPort}"))${allowLoopback ? '\n(allow network-bind (local ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))' : ''}`
    : network
    ? '(allow network*)'
    : allowLoopback
      ? '(deny network*)\n(allow network-bind (local ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))\n(allow network-outbound (remote ip "localhost:*"))'
      : '(deny network*)';
  const sshAgentRules = validSshSock
    ? `\n(allow file-read* file-write* (literal ${sbQuote(validSshSock)}))\n(allow network-outbound (remote unix-socket (path-literal ${sbQuote(validSshSock)})))`
    : '';
  return `(version 1)\n(deny default)\n(allow process-exec process-fork)\n(allow signal (target same-sandbox))\n(allow sysctl-read)\n${machServices}\n(allow file-read-metadata ${[...ancestors].map(root => `(literal ${sbQuote(root)})`).join(' ')})\n(allow file-read* file-map-executable ${[nodeFile, ...runtimeFiles].map(file => `(literal ${sbQuote(file)})`).join(' ')} ${readRoots.map(root => `(subpath ${sbQuote(root)})`).join(' ')})\n(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/var/select/sh") (literal "/private/etc/localtime") (subpath "/private/var/db/timezone") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf")${extraNetworkRead})\n(allow file-write* ${writeRoots.map(root => `(subpath ${sbQuote(root)})`).join(' ')} (literal "/dev/null"))\n(deny file-read* file-write* ${denyReadWriteClauses.join(' ')})\n(deny file-write* ${denyWriteClauses.join(' ')})\n${networkRules}${sshAgentRules}\n`;
}

/** Grant the exact executable and the verified npm package, never its install
 * prefix: standalone ~/node and /usr/local/bin/node must not expose sibling data.
 */
export async function nodeRuntimePaths(executable = process.execPath) {
  const nodeFile = await fs.realpath(executable);
  if (!(await fs.stat(nodeFile)).isFile()) throw fault('ISOLATION_UNAVAILABLE', 'Node executable must be a regular file.');
  let npmRoot = null; const runtimeFiles = [];
  if (process.platform === 'win32') {
    try {
      const candidate = path.join(path.dirname(nodeFile), 'node_modules', 'npm');
      const realCand = await fs.realpath(candidate);
      if (pathsEqual(realCand, candidate)) {
        const manifest = JSON.parse(await fs.readFile(path.join(realCand, 'package.json'), 'utf8'));
        if (manifest.name === 'npm') {
          npmRoot = realCand;
          for (const shim of ['npm.cmd', 'npx.cmd']) {
            const entry = path.join(path.dirname(nodeFile), shim);
            try { if ((await fs.stat(entry)).isFile()) runtimeFiles.push(entry); } catch {}
          }
        }
      }
    } catch {}
    return { nodeFile, npmRoot, runtimeFiles };
  }
  try {
    const npmFile = await fs.realpath(path.join(path.dirname(nodeFile), 'npm'));
    const candidate = path.dirname(path.dirname(npmFile));
    if (path.basename(npmFile) === 'npm-cli.js' && path.basename(path.dirname(npmFile)) === 'bin' && path.basename(candidate) === 'npm' && path.basename(path.dirname(candidate)) === 'node_modules' && await fs.realpath(candidate) === candidate) {
      const manifest = JSON.parse(await fs.readFile(path.join(candidate, 'package.json'), 'utf8'));
      if (manifest.name === 'npm') {
        npmRoot = candidate;
        for (const [binary, script] of [['npm', 'npm-cli.js'], ['npx', 'npx-cli.js']]) {
          const entry = path.join(path.dirname(nodeFile), binary);
          try { if (await fs.realpath(entry) === path.join(candidate, 'bin', script)) runtimeFiles.push(entry); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
        }
      }
    }
  } catch (cause) { if (!['ENOENT', 'ENOTDIR'].includes(cause.code)) throw fault('ISOLATION_UNAVAILABLE', 'Could not validate the installed npm runtime.'); }
  return { nodeFile, npmRoot, runtimeFiles };
}

/** @param {{enabled?: boolean, network?: boolean, sshAgent?: boolean, githubAccess?: boolean, projectApi?: boolean, fullAccess?: boolean, timeoutMs?: number}} value
 * @param {{maxTimeoutMs?: number}} [limits] */
export function validateExecution(value = {}, { maxTimeoutMs = RUNNER_LIMITS.maxTimeoutMs } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['enabled', 'network', 'sshAgent', 'githubAccess', 'projectApi', 'fullAccess', 'timeoutMs'].includes(key))) throw fault('INVALID_EXECUTION', 'Execution settings contain unsupported fields.');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean' || value.network !== undefined && typeof value.network !== 'boolean' || value.sshAgent !== undefined && typeof value.sshAgent !== 'boolean' || value.githubAccess !== undefined && typeof value.githubAccess !== 'boolean' || value.projectApi !== undefined && typeof value.projectApi !== 'boolean' || value.fullAccess !== undefined && typeof value.fullAccess !== 'boolean') throw fault('INVALID_EXECUTION', 'Execution grants must be booleans.');
  const limit = Number.isInteger(maxTimeoutMs) && maxTimeoutMs >= RUNNER_LIMITS.maxTimeoutMs && maxTimeoutMs <= 3_600_000
    ? maxTimeoutMs
    : RUNNER_LIMITS.maxTimeoutMs;
  const timeoutMs = value.timeoutMs ?? RUNNER_LIMITS.defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > limit) throw fault('INVALID_EXECUTION', `Execution timeout must be 100–${limit} ms.`);
  const enabled = value.enabled === true;
  const network = value.network === true;
  return {
    enabled,
    network,
    ...(enabled && network && value.sshAgent === true ? { sshAgent: true } : {}),
    ...(enabled && network && value.githubAccess === true ? { githubAccess: true } : {}),
    ...(enabled && network && value.projectApi === true ? { projectApi: true } : {}),
    ...(enabled && value.fullAccess === true ? { fullAccess: true } : {}),
    timeoutMs,
  };
}
export function validateChecks(checks = []) {
  if (!Array.isArray(checks) || checks.length > 8) throw fault('INVALID_CHECKS', 'Configure at most eight checks.');
  const names = new Set();
  return checks.map(check => {
    if (!check || typeof check !== 'object' || Array.isArray(check) || Object.keys(check).some(key => !['name', 'command', 'timeoutMs'].includes(key)) || typeof check.name !== 'string' || !check.name.trim() || check.name.length > 100 || typeof check.command !== 'string' || !check.command.trim() || check.command.length > RUNNER_LIMITS.maxCommandChars || check.command.includes('\0') || names.has(check.name)) throw fault('INVALID_CHECKS', `Each check needs a unique name (1–100 characters) and a nonempty command (up to ${RUNNER_LIMITS.maxCommandChars} characters).`);
    if (check.timeoutMs !== undefined && (!Number.isInteger(check.timeoutMs) || check.timeoutMs < 100 || check.timeoutMs > RUNNER_LIMITS.maxCheckTimeoutMs)) {
      throw fault('INVALID_CHECKS', `Check timeoutMs must be an integer between 100 and ${RUNNER_LIMITS.maxCheckTimeoutMs} ms.`);
    }
    if (isArtifactCheck(check)) parseArtifactCheck(check);
    names.add(check.name);
    return { name: check.name, command: check.command, ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {}) };
  });
}

export async function resolveDirectory(workspace, relative = '.') {
  const root = await fs.realpath(workspace);
  if (!pathsEqual(root, path.resolve(workspace))) throw fault('WORKSPACE_CHANGED', 'Canonical task workspace was replaced or redirected.');
  if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.includes('\\') || relative.includes('\0') || relative.split('/').some(part => part === '..' || ['.git', '.g0dc0d3'].includes(part.toLowerCase()))) throw fault('PATH_DENIED', 'Use a repository-relative working directory.');
  const candidate = path.resolve(root, relative);
  let canonical;
  try {
    canonical = await fs.realpath(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw fault('PATH_DENIED', `Working directory "${relative}" does not exist inside this workspace.`);
    }
    throw err;
  }
  if (!pathsEqual(canonical, candidate) || !isPathWithin(canonical, root) || !(await fs.stat(canonical)).isDirectory()) throw fault('PATH_DENIED', 'Working directory is outside the copied project or traverses a link.');
  return { root, cwd: canonical };
}

export async function resolveTaskCommandDirectory(task, rawCwd = '.') {
  const trimmed = typeof rawCwd === 'string' ? rawCwd.trim() : '.';
  if (trimmed && (trimmed.startsWith('@extra/') || trimmed.startsWith('~/') || path.isAbsolute(trimmed))) {
    const scope = await resolveTaskTargetRoot(task, trimmed, { writing: false });
    const { cwd } = await resolveDirectory(scope.root, scope.relPath || '.');
    const root = await fs.realpath(task.workspace);
    return { root, cwd };
  }
  return resolveDirectory(task.workspace, trimmed || '.');
}

function trimIncompleteTrailingUtf8(buf) {
  if (!buf.length) return buf;
  let i = buf.length - 1;
  while (i >= 0 && i >= buf.length - 4 && (buf[i] & 0xc0) === 0x80) i -= 1;
  if (i < 0) return buf;
  const lead = buf[i];
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, i);
  return (buf.length - i) < expected ? buf.subarray(0, i) : buf;
}

function skipLeadingUtf8Continuations(buf) {
  let start = 0;
  while (start < buf.length && start < 4 && (buf[start] & 0xc0) === 0x80) start += 1;
  return start > 0 ? buf.subarray(start) : buf;
}

function boundedStreamBuffer(maxBytes) {
  const headCap = Math.floor(maxBytes * 0.25);
  const tailCap = Math.max(0, maxBytes - headCap);
  const head = [];
  let headLen = 0;
  let tail = Buffer.alloc(0);
  let total = 0;
  let truncated = false;
  return {
    push(chunk) {
      total += chunk.length;
      if (!truncated && headLen + tail.length + chunk.length <= maxBytes) {
        head.push(chunk);
        headLen += chunk.length;
        return;
      }
      if (!truncated) {
        truncated = true;
        const combined = Buffer.concat([...head, chunk]);
        head.length = 0;
        const keepHead = combined.subarray(0, headCap);
        head.push(keepHead);
        headLen = keepHead.length;
        tail = tailCap > 0 ? Buffer.from(combined.subarray(Math.max(headCap, combined.length - tailCap))) : Buffer.alloc(0);
        return;
      }
      if (tailCap > 0) {
        if (chunk.length >= tailCap) tail = Buffer.from(chunk.subarray(chunk.length - tailCap));
        else {
          const next = Buffer.concat([tail, chunk]);
          tail = next.length > tailCap ? Buffer.from(next.subarray(next.length - tailCap)) : next;
        }
      }
    },
    get truncated() { return truncated; },
    toString() {
      if (!truncated) return Buffer.concat(head).toString('utf8');
      const safeHead = trimIncompleteTrailingUtf8(Buffer.concat(head));
      const safeTail = skipLeadingUtf8Continuations(tail);
      const dropped = Math.max(0, total - safeHead.length - safeTail.length);
      return safeHead.toString('utf8') + `\n… [${dropped} bytes omitted] …\n` + safeTail.toString('utf8');
    }
  };
}

export function redactCredentialOutput(text, credentials, { truncated = false } = {}) {
  if (!credentials.length) return text;
  if (truncated) return '[credentialed output omitted because it was truncated]';
  // A replacement marker must not itself equal a credential. Match the exact
  // injected values, longest first, in one pass without reprocessing replacements.
  const alternatives = [...new Set(credentials)].filter(Boolean).sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return alternatives.length ? text.replace(new RegExp(alternatives.join('|'), 'g'), '[redacted]') : text;
}

let cachedPsBinary;
// All processes inherit the OS sandbox. A separate process group is killed even
// after the shell exits, so ordinary background children cannot outlive a call.
// Bubblewrap starts a new session inside its PID namespace. Interrupt that
// session rather than the outer supervisor (which would end the whole shell).
function interruptOwnerShell(pid) {
  if (process.platform !== 'linux') return process.kill(-pid, 'SIGINT');
  let parent = pid;
  for (let depth = 0; depth < 4; depth++) {
    const child = Number(readFileSync(`/proc/${parent}/task/${parent}/children`, 'utf8').trim());
    if (!Number.isSafeInteger(child) || child <= 1) break;
    const stat = readFileSync(`/proc/${child}/stat`, 'utf8');
    const [, ppid, group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(ppid) !== parent) break;
    if (Number(session) === child && Number(group) === child) return process.kill(-child, 'SIGINT');
    parent = child;
  }
  throw fault('TERMINAL_BUSY', 'Shell is starting. Try again.');
}

/** @param {string} executable @param {string[]} args @param {{terminal?: {input?: (line:string|null)=>void}, cwd?: string, env?: Record<string, string>, timeoutMs?: number, signal?: AbortSignal, input?: string, maxOutputBytes?: number, onOutput?: Function, sampleDescendants?: boolean, cancelOnStdinEof?: boolean, redactSecrets?: string[]}} [options] */
async function spawnBounded(executable, args, { terminal = null, cwd, env, timeoutMs, signal, input, maxOutputBytes = RUNNER_LIMITS.maxOutputBytes, onOutput, sampleDescendants = true, cancelOnStdinEof = false, redactSecrets = [] } = {}) {
  if (cachedPsBinary === undefined) cachedPsBinary = process.platform === 'win32' ? null : await resolvePsBinary();
  const psBin = sampleDescendants ? cachedPsBinary : null;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child, timer, grace, monitor, sampling = false, detachedObserved = false, drainUncertain = false, settled = false, timedOut = false, cancelled = false;
    const stdoutBuf = boundedStreamBuffer(maxOutputBytes);
    const stderrBuf = boundedStreamBuffer(Math.max(16384, Math.floor(maxOutputBytes / 2)));
    const streamDecoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const observed = new Map(); // pid -> lstart string (prevents killing unrelated processes on PID reuse)
    const detachedPids = new Map(); // pid -> pgid for observed descendants in a separate process group
    const kill = ({ gracefulFirst = false, checkDetachedSurvivors = false } = {}) => {
      if (process.platform === 'win32') {
        if (gracefulFirst && cancelOnStdinEof && child?.stdin && !child.stdin.destroyed) {
          try { child.stdin.end(); return; } catch {}
        }
        if (child?.pid) {
          killProcessTree(child.pid, 'SIGKILL');
          try { child.kill('SIGKILL'); } catch {}
        }
        return;
      }
      if (checkDetachedSurvivors && detachedPids.size) {
        for (const [pid, pgid] of detachedPids.entries()) {
          let alive = false;
          try { process.kill(pid, 0); alive = true; } catch (err) { alive = err?.code === 'EPERM'; }
          if (alive) {
            detachedObserved = true;
            try { process.kill(pid, 'SIGKILL'); } catch {}
            if (pgid > 1 && pgid !== process.pid && pgid !== child?.pid) {
              try { process.kill(-pgid, 'SIGKILL'); } catch {}
            }
          }
        }
        detachedPids.clear();
      }
      for (const pid of observed.keys()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} try { child.kill('SIGKILL'); } catch {} }
    };
    const finish = (cause, code = null, sig = null) => {
      if (settled) return; settled = true; clearTimeout(timer); clearTimeout(grace); clearInterval(monitor); signal?.removeEventListener('abort', abort); kill({ checkDetachedSurvivors: true });
      const stdout = redactCredentialOutput(stdoutBuf.toString(), redactSecrets, { truncated: stdoutBuf.truncated || drainUncertain });
      const stderr = redactCredentialOutput(stderrBuf.toString(), redactSecrets, { truncated: stderrBuf.truncated || drainUncertain });
      if (typeof onOutput === 'function' && redactSecrets.length) {
        for (const [streamName, content] of [['stdout', stdout], ['stderr', stderr]]) {
          if (content) { try { onOutput(streamName, content); } catch {} }
        }
      } else if (typeof onOutput === 'function') {
        for (const streamName of ['stdout', 'stderr']) {
          const tail = streamDecoders[streamName].end();
          if (tail) { try { onOutput(streamName, tail); } catch {} }
        }
      }
      if (cause) reject(cause); else resolve({ ok: true, exitCode: code, signal: sig, stdout, stderr, timedOut, cancelled, truncated: stdoutBuf.truncated || stderrBuf.truncated, detachedObserved, drainUncertain, durationMs: Date.now() - started });
    };
    const stop = () => {
      kill({ gracefulFirst: true, checkDetachedSurvivors: true });
      grace ||= setTimeout(() => {
        kill({ gracefulFirst: false, checkDetachedSurvivors: true });
        drainUncertain = true;
        finish(null, null, 'SIGKILL');
      }, process.platform === 'win32' && cancelOnStdinEof ? 1800 : 1000);
    };
    const abort = () => { cancelled = true; stop(); };
    const stdinSpec = (terminal || input !== undefined || cancelOnStdinEof) ? 'pipe' : 'ignore';
    try { child = spawn(executable, args, { cwd, env, detached: process.platform !== 'win32', windowsHide: true, stdio: [stdinSpec, 'pipe', 'pipe'] }); }
    catch (cause) { finish(cause); return; }
    // Best-effort lineage sampling catches observed setsid descendants on macOS
    // (on Linux, bwrap --unshare-pid --die-with-parent enforces PID tree teardown in the kernel).
    if (psBin) {
      const sample = () => {
        if (sampling || settled || !child.pid) return; sampling = true;
        const ps = spawn(psBin, ['-axo', 'pid=,ppid=,pgid=,lstart='], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'] });
        let listing = ''; ps.stdout.on('data', bytes => { if (listing.length < 1024 * 1024) listing += bytes; });
        ps.on('error', () => { sampling = false; });
        ps.on('close', () => {
          sampling = false; if (settled) return;
          const rows = [];
          const liveByPid = new Map();
          for (const line of listing.split('\n')) {
            const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
            if (!m) continue;
            const pid = Number(m[1]), ppid = Number(m[2]), pgid = Number(m[3]), lstart = m[4].trim();
            rows.push([pid, ppid, pgid, lstart]);
            liveByPid.set(pid, lstart);
          }
          // Prune exited PIDs and any PID whose lstart changed (recycled by the OS to an unrelated process).
          for (const [pid, prevStart] of [...observed.entries()]) {
            const curStart = liveByPid.get(pid);
            if (!curStart || curStart !== prevStart) {
              observed.delete(pid);
              detachedPids.delete(pid);
            }
          }
          const family = new Set([child.pid, ...observed.keys()]); let added = true;
          while (added) {
            added = false;
            for (const [pid, ppid, , lstart] of rows) {
              if (family.has(ppid) && !family.has(pid)) {
                family.add(pid);
                observed.set(pid, lstart);
                added = true;
              }
            }
          }
          // Record descendants that switched process groups (e.g. start_new_session / setsid)
          // without killing them mid-flight; legitimate test suites spawn and reap their own
          // process-group children cleanly. Any survivor still alive at parent exit is reaped
          // and flagged as detachedObserved.
          for (const [pid, , pgid] of rows) {
            if (observed.has(pid) && pgid !== child.pid) {
              detachedPids.set(pid, pgid);
            }
          }
        });
      };
      sample(); monitor = setInterval(sample, 250); monitor.unref();
    }
    let streamedBytes = 0;
    const receive = (buf, streamName) => bytes => {
      buf.push(bytes);
      if (typeof onOutput === 'function' && !redactSecrets.length && (terminal || streamedBytes < maxOutputBytes)) {
        const remaining = terminal ? maxOutputBytes : maxOutputBytes - streamedBytes;
        const capped = bytes.length > remaining ? trimIncompleteTrailingUtf8(bytes.subarray(0, remaining)) : bytes;
        streamedBytes += bytes.length > remaining ? remaining : capped.length;
        const decoded = streamDecoders[streamName].write(capped);
        if (decoded) { try { onOutput(streamName, decoded); } catch {} }
      }
    };
    child.stdout.on('data', receive(stdoutBuf, 'stdout')); child.stderr.on('data', receive(stderrBuf, 'stderr'));
    child.on('error', cause => finish(cause));
    if (terminal) {
      child.stdin.on('error', () => {});
      // No PTY: keep foreground commands in the shell group for Ctrl+C.
      child.stdin.write('set +m\n');
      terminal.input = line => {
        if (settled || signal?.aborted || !child.stdin.writable || child.stdin.writableNeedDrain)
          throw fault('TERMINAL_BUSY', 'Wait for the current input to finish.');
        if (line === null) interruptOwnerShell(child.pid);
        else child.stdin.write(line + '\n');
      };
    } else if (input !== undefined) {
      child.stdin.on('error', cause => { if (cause.code !== 'EPIPE') finish(cause); });
      child.stdin.end(input);
    } else if (cancelOnStdinEof && child.stdin) {
      child.stdin.on('error', () => {});
    }
    // exit fires before close; kill children holding inherited pipe handles and flag any detached survivors.
    child.on('exit', () => { kill({ checkDetachedSurvivors: true }); grace ||= setTimeout(() => { drainUncertain = true; finish(null, child.exitCode, child.signalCode); }, 1000); });
    child.on('close', (code, sig) => finish(null, code, sig));
    timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
  });
}

// Trusted worker code is loaded by exact filename. Candidate files are supplied
// through stdin. The worker needs neither a writable directory nor a child process.
export async function runReadOnlyWorker(entry, modules, input, { signal, timeoutMs }) {
  if (!isSandboxSupportedPlatform()) throw fault('ISOLATION_UNAVAILABLE', 'Fixture evaluation requires macOS Seatbelt, Linux bubblewrap (bwrap), or Windows AppContainer.');
  if (signal?.aborted) throw fault('EVALUATION_CANCELLED', 'Evaluation cancelled.');
  const node = await fs.realpath(process.execPath);
  const files = await Promise.all([entry, ...modules].map(async filename => {
    const canonical = await fs.realpath(filename);
    if (!pathsEqual(canonical, filename) || !(await fs.stat(canonical)).isFile())
      throw fault('ISOLATION_UNAVAILABLE', 'Fixture worker modules must be regular files at their canonical paths.');
    return canonical;
  }));
  if (process.platform === 'win32') {
    const helper = await ensureWinSandboxHelper();
    const staged = await ensureSandboxNodeExecutable(node, helper);
    const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0dc0d3-worker-')));
    try {
      const manifest = buildWindowsWorkerManifest({
        nodeFile: staged.nodeFile,
        nodeStageDir: staged.stageDir,
        files,
        entry: files[0],
      });
      manifest.timeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000;
      const manifestDir = path.join(scratch, 'manifest');
      await checkWindowsPrivatePath(manifestDir, { directory: true });
      const manifestPath = path.join(manifestDir, 'worker-manifest.json');
      await fs.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
      return await spawnBounded(helper, ['--run-sandbox', manifestPath], {
        cwd: scratch,
        env: process.env,
        input,
        signal,
        timeoutMs: (manifest.timeoutMs || 10000) + 2500,
        maxOutputBytes: 512000,
        sampleDescendants: false,
      });
    } finally {
      await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (process.platform === 'linux') {
    const bwrap = await findBwrapBinary();
    if (!bwrap) throw fault('ISOLATION_UNAVAILABLE', 'Linux fixture evaluation requires bubblewrap (bwrap). Install it with: sudo apt install bubblewrap');
    const systemEntries = await inspectHostMountEntries(LINUX_WORKER_READ_CANDIDATES);
    const args = bwrapWorkerArgs({ nodeFile: node, files, systemEntries, entry });
    return spawnBounded(bwrap, args, {
      cwd: '/', env: { NODE_NO_WARNINGS: '1' }, input, signal, timeoutMs, maxOutputBytes: 512000, sampleDescendants: false,
    });
  }
  const literals = names => names.map(name => '(literal ' + sbQuote(name) + ')').join(' ');
  const ancestors = new Set(['/']);
  for (const file of [node, ...files]) {
    for (let dir = path.dirname(file); dir !== '/'; dir = path.dirname(dir)) ancestors.add(dir);
  }
  const profile = [
    '(version 1)', '(deny default)',
    '(allow process-exec ' + literals([node]) + ')',
    '(allow sysctl-read)', '(allow signal (target self))',
    '(allow file-read-metadata ' + literals([...ancestors]) + ')',
    '(allow file-read* file-map-executable ' + literals([node, ...files]) +
      ' (subpath "/System/Library") (subpath "/System/Cryptexes") (subpath "/usr/lib") (subpath "/Library/Apple"))',
    '(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/localtime"))',
  ].join('\n');
  return spawnBounded('/usr/bin/sandbox-exec', ['-p', profile, node, '--experimental-vm-modules',
    '--disable-proto=throw', '--max-old-space-size=128', entry], {
    cwd: '/', env: { NODE_NO_WARNINGS: '1' }, input, signal, timeoutMs, maxOutputBytes: 512000,
  });
}

const linuxPlaceholderRefcounts = new Map();
const linuxPlaceholderLocks = new Map();

async function withLinuxPlaceholderLock(candidate, fn) {
  const prev = linuxPlaceholderLocks.get(candidate) || Promise.resolve();
  let release;
  const next = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => next);
  linuxPlaceholderLocks.set(candidate, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (linuxPlaceholderLocks.get(candidate) === tail) linuxPlaceholderLocks.delete(candidate);
  }
}

async function acquireLinuxPlaceholder(candidate) {
  return withLinuxPlaceholderLock(candidate, async () => {
    const existing = linuxPlaceholderRefcounts.get(candidate) || 0;
    if (existing > 0) {
      linuxPlaceholderRefcounts.set(candidate, existing + 1);
      return true;
    }
    try {
      await fs.mkdir(candidate, { mode: 0o000 });
      linuxPlaceholderRefcounts.set(candidate, 1);
      return true;
    } catch {
      return false;
    }
  });
}

async function releaseLinuxPlaceholder(candidate) {
  return withLinuxPlaceholderLock(candidate, async () => {
    const count = linuxPlaceholderRefcounts.get(candidate) || 0;
    if (count <= 0) return;
    if (count > 1) {
      linuxPlaceholderRefcounts.set(candidate, count - 1);
      return;
    }
    linuxPlaceholderRefcounts.delete(candidate);
    await fs.chmod(candidate, 0o700).catch(() => {});
    await fs.rmdir(candidate).catch(() => {});
  });
}

const verifiedSandboxProbes = new Set();

/**
 * When an imported project has a verified non-symlink `node_modules` directory on the host,
 * expose it strictly read-only into the sandbox via NODE_PATH + PATH (.bin) so offline
 * `npm test` / `node --test` / `tsc` / `eslint` work without ever allowing writes to sourcePath.
 */
export async function resolveReadOnlySourceNodeModules(task, workspaceRoot) {
  const sourcePath = typeof task?.sourcePath === 'string' ? task.sourcePath.trim() : '';
  if (!sourcePath || !path.isAbsolute(sourcePath)) return null;
  try {
    await fs.lstat(path.join(workspaceRoot, 'node_modules'));
    return null; // Task copy already has its own node_modules.
  } catch (err) {
    if (err?.code !== 'ENOENT') return null;
  }
  try {
    const realSource = await fs.realpath(sourcePath);
    const srcStat = await fs.lstat(realSource);
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) return null;
    const candidate = path.join(realSource, 'node_modules');
    const nmStat = await fs.lstat(candidate);
    if (nmStat.isSymbolicLink() || !nmStat.isDirectory()) return null;
    const realNm = await fs.realpath(candidate);
    if (realNm !== candidate || !realNm.startsWith(realSource + path.sep)) return null;
    let binDir = null;
    try {
      const binCandidate = path.join(realNm, '.bin');
      const binStat = await fs.lstat(binCandidate);
      if (!binStat.isSymbolicLink() && binStat.isDirectory()) binDir = binCandidate;
    } catch {}
    return { dir: realNm, binDir };
  } catch {
    return null;
  }
}

/** No host fallback: unsupported or denied isolation is an explicit failure. */
/** A remote address or header in the config can hold a token, so then the folder stays hidden. */
async function gitHistoryReadable(root) {
  try {
    const dir = path.join(root, '.git');
    if (!(await fs.lstat(dir)).isDirectory()) return false;
    const config = await fs.readFile(path.join(dir, 'config'), 'utf8');
    return !/:\/\/[^/\s]*@|extraheader|\bpassword\b|\btoken\b/i.test(config);
  } catch { return false; }
}

// dash reads ahead on pipes and can consume the next answer to a prompt.
export const ownerShellCommand = process.platform === 'linux' && existsSync('/bin/bash')
  ? 'exec /bin/bash --noprofile --norc -i' : 'exec /bin/sh -i';

// The owner sees this shell and can stop it, so the agent's command limit does
// not apply: a dev server has to stay up. It ends on Stop, when the window or
// app closes, or after this long. No credentials, detached daemon, model tool or new policy grant.
export function runOwnerShell(task, options, terminal) {
  if (!['darwin','linux'].includes(process.platform)) throw fault('ISOLATION_UNAVAILABLE','Interactive shell requires macOS or Linux.');
  return withTaskProcess(task, {command:ownerShellCommand}, {...options, authenticateGh:false},
    (exe, args, runOptions) => spawnBounded(exe, args, {...runOptions, timeoutMs:RUNNER_LIMITS.ownerShellMs, terminal}));
}

export async function runCommand(task, args = {}, options = {}) {
  return withTaskProcess(task, args, options);
}

/** Prepare one task boundary and hold its resources until run() settles.
 * Protocol adapters may supply a stdio lifecycle, but cannot replace the launch
 * executable, sandbox arguments, private environment or network policy.
 * @param {any} task
 * @param {{command?: string, cwd?: string, timeoutMs?: number}} [args]
 * @param {{signal?: AbortSignal, input?: string, onOutput?: Function, extraEnv?: Record<string, string>, maxTimeoutOverrideMs?: number, privacy?: any, readFiles?: string[], processEnv?: Record<string, string>, allowLoopback?: boolean, authenticateGh?: boolean, readOnly?: boolean, directExe?: string | null, directArgs?: string[] | null}} [options]
 * @param {(executable: string, args: string[], options: any) => Promise<any>} [run]
 */
export async function withTaskProcess(task, { command, cwd = '.', timeoutMs } = {}, { signal, input, onOutput, extraEnv = null, maxTimeoutOverrideMs = null, privacy = null, readFiles = [], processEnv = null, allowLoopback = false, authenticateGh = true, readOnly = false, directExe = null, directArgs = null } = {}, run = spawnBounded) {
  /** @type {number} */
  const effectiveMaxTimeoutMs = Number.isInteger(maxTimeoutOverrideMs) && maxTimeoutOverrideMs >= RUNNER_LIMITS.maxTimeoutMs && maxTimeoutOverrideMs <= 3_600_000
    ? maxTimeoutOverrideMs
    : RUNNER_LIMITS.maxTimeoutMs;
  const grant = validateExecution(task.execution, { maxTimeoutMs: effectiveMaxTimeoutMs });
  if (!grant.enabled) throw fault('EXECUTION_DENIED', 'The owner has not enabled command execution for this task.');
  if (!isSandboxSupportedPlatform()) throw fault('ISOLATION_UNAVAILABLE', 'Command execution requires macOS Seatbelt, Linux bubblewrap (bwrap), or Windows AppContainer; disabled on this platform.');
  if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > RUNNER_LIMITS.maxCommandChars) throw fault('INVALID_TOOL', `Command must be nonempty and at most ${RUNNER_LIMITS.maxCommandChars} characters.`);
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > effectiveMaxTimeoutMs)) throw fault('INVALID_TOOL', 'Command timeout is outside the runner limits.');
  if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Command cancelled before dispatch.');
  const networkPolicy = executionNetworkPolicy(grant, privacy);
  const effectiveNetwork = networkPolicy.mode !== 'offline';
  const directNetwork = networkPolicy.mode === 'unrestricted';
  const validated = await revalidateTaskSandboxRoots(task);
  // Read-only protocol operations may narrow grants, never widen them or
  // replace the recorded identities of directories the owner authorized.
  const workspaceReadOnly = validated.workspaceReadOnly || readOnly;
  const extraReadOnlyDirs = [...validated.extraReadOnlyDirs, ...(readOnly ? validated.extraReadWriteDirs : [])];
  const extraReadWriteDirs = readOnly ? [] : validated.extraReadWriteDirs;
  const { root, cwd: directory } = await resolveTaskCommandDirectory(task, cwd);
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `g0dc0d3-run-${process.pid}-`)));
  let proxy;
  try {
    const [runtime, toolchainRoots, sourceDeps] = await Promise.all([
      nodeRuntimePaths(),
      existingToolchainRoots(),
      resolveReadOnlySourceNodeModules(task, root)
    ]);
    const extraReadOnlyRoots = [...(sourceDeps ? [sourceDeps.dir] : []), ...extraReadOnlyDirs];
    const extraReadOnlyFiles = [];
    for (const filename of readFiles) {
      const real = await fs.realpath(filename);
      if (!(await fs.stat(real)).isFile()) throw fault('PATH_DENIED', 'Integration runtime grants must name files, not directories.');
      if (process.platform === 'win32') extraReadOnlyFiles.push(real);
      else extraReadOnlyRoots.push(real);
    }
    const extraReadWriteRoots = [...extraReadWriteDirs];
    const extraRootsSig = `${workspaceReadOnly ? 'ro' : 'rw'}:${extraReadOnlyDirs.join(',')}|${extraReadWriteDirs.join(',')}`;
    const explicitGithubAccess = authenticateGh && grant.githubAccess === true && effectiveNetwork && process.platform !== 'win32';
    const hasReadableGit = process.platform !== 'win32' && await gitHistoryReadable(root);
    const gitWritable = Boolean(explicitGithubAccess && !workspaceReadOnly && hasReadableGit);
    const gitReadable = Boolean((grant.fullAccess === true || explicitGithubAccess) && hasReadableGit);
    // Reading must not try to refresh the index when .git is read-only.
    const devNetworkEnv = gitReadable && !gitWritable ? { GIT_OPTIONAL_LOCKS: '0' } : {};
    const authenticatedGh = !explicitGithubAccess && authenticateGh && effectiveNetwork && isReadOnlyGhCommand(command)
      ? await resolveAuthenticatedGh(command, { deniedRoots: [root, task.sourcePath, sourceDeps?.dir, scratch] })
      : null;
    const hostGhBinary = explicitGithubAccess
      ? await resolveHostGhBinary({ deniedRoots: [root, task.sourcePath, sourceDeps?.dir, scratch] })
      : authenticatedGh?.binary || null;
    const allowGhAuth = Boolean(authenticatedGh || explicitGithubAccess);
    if (authenticatedGh) {
      command = authenticatedGh.command;
      if (process.platform !== 'win32') extraReadOnlyRoots.push(authenticatedGh.binary);
    } else if (explicitGithubAccess && hostGhBinary) {
      extraReadOnlyRoots.push(hostGhBinary);
    }
    let realUserKeychains = null;
    if (allowGhAuth && USER_HOME) {
      const ghConfigDir = path.join(USER_HOME, '.config', 'gh');
      try {
        const realGh = await fs.realpath(ghConfigDir);
        extraReadOnlyRoots.push(realGh);
        devNetworkEnv.GH_CONFIG_DIR = realGh;
      } catch {}
      if (process.platform === 'darwin') {
        try {
          realUserKeychains = await fs.realpath(path.join(USER_HOME, 'Library', 'Keychains'));
          extraReadOnlyRoots.push(realUserKeychains);
        } catch {}
        try { extraReadOnlyRoots.push(await fs.realpath('/Library/Keychains')); } catch {}
        try { extraReadOnlyRoots.push(await fs.realpath(path.join(USER_HOME, 'Library', 'Preferences', 'com.apple.security.plist'))); } catch {}
      }
      // Windows passes tokens only through the verified helper's inherited environment; never in a manifest.
      if (process.platform !== 'win32') {
        if (process.env.GH_TOKEN) devNetworkEnv.GH_TOKEN = process.env.GH_TOKEN;
        if (process.env.GITHUB_TOKEN) devNetworkEnv.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
      }
    }
    const node = runtime.nodeFile;
    // Home, npm cache, temporary files and configuration are private to this call.
    const home = path.join(scratch, 'home'), temporary = path.join(scratch, 'tmp');
    await fs.mkdir(home); await fs.mkdir(temporary);
    if (realUserKeychains) {
      try {
        await fs.mkdir(path.join(home, 'Library'), { recursive: true });
        await fs.symlink(realUserKeychains, path.join(home, 'Library', 'Keychains'));
      } catch {}
      devNetworkEnv.XDG_STATE_HOME = path.join(home, '.local', 'state');
    }
    if (explicitGithubAccess && hostGhBinary) {
      const gitConfigPath = path.join(home, '.gitconfig');
      const helperLine = `!${shellQuote(hostGhBinary)} auth git-credential`;
      await fs.writeFile(
        gitConfigPath,
        `[credential "https://github.com"]\n\thelper =\n\thelper = ${helperLine}\n[credential "https://gist.github.com"]\n\thelper =\n\thelper = ${helperLine}\n`,
        { mode: 0o600 }
      );
      devNetworkEnv.GIT_CONFIG_GLOBAL = gitConfigPath;
    }
    const userBinCandidates = USER_HOME ? [
      path.join(USER_HOME, '.cargo', 'bin'),
      path.join(USER_HOME, '.bun', 'bin'),
      path.join(USER_HOME, '.local', 'bin'),
      path.join(USER_HOME, 'go', 'bin'),
      path.join(USER_HOME, '.volta', 'bin'),
      path.join(USER_HOME, '.pyenv', 'shims'),
    ] : [];
    const binCandidates = process.platform === 'linux' ? ['/usr/local/bin', '/snap/bin', ...userBinCandidates] : ['/opt/homebrew/bin', '/usr/local/bin', ...userBinCandidates];
    const extraBins = binCandidates.filter(b => toolchainRoots.some(r => b === r || b.startsWith(r + '/')));
    const pathEntries = [path.dirname(node), ...(!allowGhAuth && sourceDeps?.binDir ? [sourceDeps.binDir] : []), ...extraBins, '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    const env = { PATH: pathEntries.join(':'), ...(!allowGhAuth && sourceDeps ? { NODE_PATH: sourceDeps.dir } : {}), ...devNetworkEnv, HOME: home, TMPDIR: temporary, TMP: temporary, TEMP: temporary, ...localClock(), LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', NO_COLOR: '1', TERM: 'dumb', CI: '1', npm_config_cache: path.join(home, 'npm-cache'), npm_config_userconfig: path.join(home, 'npmrc'), npm_config_globalconfig: path.join(home, 'global-npmrc'), npm_config_prefix: path.join(home, 'npm-prefix'), npm_config_update_notifier: 'false', DO_NOT_TRACK: '1', G0DC0D3_EXECUTION: 'sandboxed' };
    let sshAuthSock = null;
    if (grant.sshAgent === true && effectiveNetwork && process.platform === 'darwin') {
      const rawSock = process.env.SSH_AUTH_SOCK;
      if (typeof rawSock === 'string' && path.isAbsolute(rawSock) && !rawSock.includes('\0')) {
        try {
          const realSock = await fs.realpath(rawSock);
          const sockStat = await fs.lstat(realSock);
          if (sockStat.isSocket()) {
            sshAuthSock = realSock;
            Object.assign(env, { SSH_AUTH_SOCK: realSock });
          }
        } catch {}
      }
    }
    // Only explicitly configured integration variables. Never inherit the host
    // environment or allow an adapter to replace private HOME/PATH/proxy settings.
    for (const [key, value] of Object.entries(processEnv || {})) {
      if (!Object.hasOwn(env, key) && /^[A-Z_][A-Z0-9_]*$/.test(key) && !/^(?:.*PROXY|NODE_OPTIONS|NODE_PATH|DYLD_.*|LD_.*|G0D_.*)$/.test(key) && typeof value === 'string' && !value.includes('\0')) env[key] = value;
    }
    /** @type {string | string[]} */
    let sandboxCommand = command;
    if (networkPolicy.mode === 'scoped') {
      proxy = await createExecutionProxy(networkPolicy, { socketPath: process.platform === 'linux' ? path.join(scratch, 'network.sock') : null });
      Object.assign(env, proxy.env);
      if (process.platform === 'linux') {
        const bridge = await fs.realpath(fileURLToPath(new URL('./execution-network-bridge.mjs', import.meta.url)));
        runtime.runtimeFiles.push(bridge);
        extraReadOnlyRoots.push(proxy.socketPath);
        Object.assign(env, { G0D_EXECUTION_PROXY_TOKEN: proxy.token });
        sandboxCommand = [node, bridge, proxy.socketPath, '/bin/sh', '-c', 'umask 077; ulimit -f 262144; ' + command];
      }
    }
    if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (/^G0D_HOOK_[A-Z0-9_]+$/.test(k) && typeof v === 'string' && !v.includes('\0')) {
          env[k] = v.slice(0, 2048);
        }
      }
    }

    if (process.platform === 'win32') {
      const helper = await ensureWinSandboxHelper();
      const staged = await ensureSandboxNodeExecutable(node, helper);
      if (runtime.npmRoot) extraReadOnlyRoots.push(runtime.npmRoot);
      const appData = path.join(home, 'AppData', 'Roaming');
      const localAppData = path.join(home, 'AppData', 'Local');
      await fs.mkdir(appData, { recursive: true });
      await fs.mkdir(localAppData, { recursive: true });

      const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
      const sys32 = windowsSystem32Dir();
      const comspec = process.env.ComSpec || path.join(sys32, 'cmd.exe');
      const gitCmdDir = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd');
      const gitMingwBin = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'mingw64', 'bin');
      const ghCliDir = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI');
      const winBinCandidates = [
        path.dirname(staged.nodeFile),
        ...(runtime.npmRoot ? [path.dirname(node)] : []),
        ...(!allowGhAuth && sourceDeps?.binDir ? [sourceDeps.binDir] : []),
        ...toolchainRoots,
        ...windowsCliSearchDirs().filter(d => toolchainRoots.some(r => isPathWithin(d, r))),
        gitCmdDir,
        gitMingwBin,
        ghCliDir,
        sys32,
        sysRoot,
        path.join(sys32, 'Wbem'),
        path.join(sys32, 'WindowsPowerShell', 'v1.0'),
      ];
      if (allowGhAuth && USER_HOME) {
        const winGhCfg = path.join(USER_HOME, 'AppData', 'Roaming', 'GitHub CLI');
        try {
          const realWinGh = await fs.realpath(winGhCfg);
          extraReadOnlyRoots.push(realWinGh);
          devNetworkEnv.GH_CONFIG_DIR = realWinGh;
        } catch {}
      }
      const winEnv = {
        PATH: [...new Set(winBinCandidates.filter(Boolean))].join(';'),
        SystemRoot: sysRoot,
        WINDIR: sysRoot,
        SystemDrive: process.env.SystemDrive || 'C:',
        ComSpec: comspec,
        PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
        ...(!allowGhAuth && sourceDeps ? { NODE_PATH: sourceDeps.dir } : {}),
        ...devNetworkEnv,
        HOME: home,
        USERPROFILE: home,
        APPDATA: appData,
        LOCALAPPDATA: localAppData,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        NODE_OPTIONS: '--preserve-symlinks-main --preserve-symlinks',
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        LANG: 'en_US.UTF-8',
        NO_COLOR: '1',
        TERM: 'dumb',
        CI: '1',
        npm_config_cache: path.join(home, 'npm-cache'),
        npm_config_userconfig: path.join(home, 'npmrc'),
        npm_config_globalconfig: path.join(home, 'global-npmrc'),
        npm_config_prefix: path.join(home, 'npm-prefix'),
        npm_config_update_notifier: 'false',
        DO_NOT_TRACK: '1',
        G0DC0D3_EXECUTION: 'sandboxed',
      };
      for (const [key, value] of Object.entries(processEnv || {})) {
        if (!Object.hasOwn(winEnv, key) && /^[A-Z_][A-Z0-9_]*$/.test(key) && !/^(?:.*PROXY|NODE_OPTIONS|NODE_PATH|DYLD_.*|LD_.*|G0D_.*)$/.test(key) && typeof value === 'string' && !value.includes('\0')) {
          winEnv[key] = value;
        }
      }
      if (proxy?.env) {
        Object.assign(winEnv, proxy.env);
      }
      if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
        for (const [k, v] of Object.entries(extraEnv)) {
          if (/^G0D_HOOK_[A-Z0-9_]+$/.test(k) && typeof v === 'string' && !v.includes('\0')) {
            winEnv[k] = v.slice(0, 2048);
          }
        }
      }

      const denyDirs = [];
      const denyFiles = [];
      const readOnlyOverrideDirs = [];
      const placeholderDirs = [];
      const inspectProtectedRoot = async (dirRoot, isWritableRoot) => {
        for (const name of ['.git', '.g0dc0d3']) {
          const candidate = path.join(dirRoot, name);
          try {
            const st = await fs.lstat(candidate);
            if (st.isSymbolicLink()) {
              if (pathsEqual(dirRoot, root)) {
                throw fault('SYMLINK_DENIED', `Protected workspace entry ${name} cannot be a symbolic link.`);
              }
              denyFiles.push(candidate);
            } else if (st.isDirectory()) {
              denyDirs.push(candidate);
            } else {
              denyFiles.push(candidate);
            }
          } catch (err) {
            if (err?.code === 'SYMLINK_DENIED') throw err;
            if (err?.code === 'ENOENT' && isWritableRoot) placeholderDirs.push(candidate);
          }
        }
        for (const name of ['.claude', '.opencode']) {
          const candidate = path.join(dirRoot, name);
          try {
            const st = await fs.lstat(candidate);
            if (st.isSymbolicLink()) denyFiles.push(candidate);
            else readOnlyOverrideDirs.push(candidate);
          } catch (err) {
            if (err?.code === 'ENOENT' && isWritableRoot) placeholderDirs.push(candidate);
          }
        }
      };

      await inspectProtectedRoot(root, !workspaceReadOnly);
      for (const extraDir of extraReadOnlyDirs) await inspectProtectedRoot(extraDir, false);
      for (const extraDir of extraReadWriteDirs) await inspectProtectedRoot(extraDir, true);

      const effectiveRunTimeout = maxTimeoutOverrideMs
        ? Math.min(timeoutMs ?? grant.timeoutMs, effectiveMaxTimeoutMs)
        : Math.min(timeoutMs ?? grant.timeoutMs, grant.timeoutMs);

      const winProbeKey = `win32:${effectiveNetwork ? 1 : 0}:${staged.nodeFile}:${root}:${sourceDeps?.dir || ''}:${extraRootsSig}`;
      if (!verifiedSandboxProbes.has(winProbeKey)) {
        const probeManifest = buildWindowsSandboxManifest({
          exe: staged.nodeFile,
          args: ['--preserve-symlinks-main', '-e', 'process.exit(0)'],
          cwd: directory,
          workspace: root,
          workspaceReadOnly,
          homeDir: home,
          tmpDir: temporary,
          nodeStageDir: staged.stageDir,
          toolchainRoots,
          extraReadOnlyRoots,
          extraReadWriteRoots,
          denyDirs,
          denyFiles,
          readOnlyOverrideDirs,
          placeholderDirs,
          env: winEnv,
          network: effectiveNetwork,
          timeoutMs: 12000,
          roFiles: [],
          stdinMode: 'cancel-on-eof',
        });
        const probeManifestDir = path.join(scratch, 'probe-manifest');
        await checkWindowsPrivatePath(probeManifestDir, { directory: true });
        const probeManifestPath = path.join(probeManifestDir, 'probe-manifest.json');
        await fs.writeFile(probeManifestPath, JSON.stringify(probeManifest), 'utf8');
        const probe = await spawnBounded(helper, ['--run-sandbox', probeManifestPath], {
          cwd: directory,
          env: process.env,
          timeoutMs: 15000,
          signal,
          sampleDescendants: false,
          cancelOnStdinEof: true,
        });
        if (probe.exitCode !== 0 || probe.timedOut || probe.cancelled) {
          throw fault(
            probe.cancelled ? 'EXECUTION_CANCELLED' : 'ISOLATION_UNAVAILABLE',
            `Could not enter Windows AppContainer sandbox (exit ${probe.exitCode}, timeout ${probe.timedOut}): ${probe.stderr.slice(0, 300)}`
          );
        }
        if (verifiedSandboxProbes.size >= 64) verifiedSandboxProbes.clear();
        verifiedSandboxProbes.add(winProbeKey);
      }

      if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Command cancelled before dispatch.');
      const resolvedDirectExe = directExe
        ? ((directExe === process.execPath || /^(?:node(?:\.exe)?)$/i.test(path.basename(directExe)))
            ? staged.nodeFile
            : directExe)
        : null;
      const winCommand = authenticatedGh
        ? command
        : command.replace(/\bnode(?:\.exe)?\s+--test\b(?!\s+--(?:experimental-)?test-isolation)/g, '$& --experimental-test-isolation=none');
      const winStdinMode = run !== spawnBounded
        ? 'pipe-cancel-on-eof'
        : (input !== undefined ? 'pipe' : 'cancel-on-eof');
      const runManifest = buildWindowsSandboxManifest({
        ...(authenticatedGh
          ? { exe: authenticatedGh.binary, args: authenticatedGh.args }
          : resolvedDirectExe
            ? { exe: resolvedDirectExe, args: Array.isArray(directArgs) ? directArgs : [] }
            : { exe: comspec, rawCommandLine: `"${comspec}" /d /s /c "${winCommand}"` }),
        cwd: directory,
        workspace: root,
        workspaceReadOnly,
        homeDir: home,
        tmpDir: temporary,
        nodeStageDir: staged.stageDir,
        toolchainRoots,
        extraReadOnlyRoots,
        extraReadWriteRoots,
        denyDirs,
        denyFiles,
        readOnlyOverrideDirs,
        placeholderDirs,
        env: winEnv,
        network: directNetwork,
        allowLoopback: Boolean(allowLoopback || networkPolicy.mode === 'scoped'),
        timeoutMs: effectiveRunTimeout,
        allowChildProcesses: !authenticatedGh,
        roFiles: [...runtime.runtimeFiles, ...extraReadOnlyFiles, ...(authenticatedGh ? [authenticatedGh.binary] : [])],
        stdinMode: winStdinMode,
      });
      const runManifestDir = path.join(scratch, 'run-manifest');
      await checkWindowsPrivatePath(runManifestDir, { directory: true });
      const runManifestPath = path.join(runManifestDir, 'run-manifest.json');
      await fs.writeFile(runManifestPath, JSON.stringify(runManifest), 'utf8');
      const { GH_TOKEN, GITHUB_TOKEN, ...helperEnv } = process.env;
      const helperArgs = ['--run-sandbox', runManifestPath];
      if (authenticatedGh) {
        helperArgs.push('--credentialed-gh', authenticatedGh.binary);
        if (GH_TOKEN) helperEnv.GH_TOKEN = GH_TOKEN;
        if (GITHUB_TOKEN) helperEnv.GITHUB_TOKEN = GITHUB_TOKEN;
      }
      const result = await run(helper, helperArgs, {
        cwd: directory,
        env: helperEnv,
        input,
        redactSecrets: authenticatedGh ? [GH_TOKEN, GITHUB_TOKEN].filter(Boolean) : [],
        timeoutMs: effectiveRunTimeout + 2000,
        signal,
        onOutput,
        sampleDescendants: false,
        cancelOnStdinEof: input === undefined,
      });
      const timedOut = Boolean(result?.timedOut || result?.exitCode === 124);
      return {
        ...result,
        timedOut,
        exitCode: timedOut ? null : result?.exitCode,
        signal: timedOut ? 'SIGKILL' : result?.signal,
        executionBoundary: executionBoundaryForPlatform('win32', { readOnly: workspaceReadOnly }),
        network: effectiveNetwork,
        networkMode: networkPolicy.mode,
        lifecycleBoundary: 'windows-job-object-kill-on-close',
      };
    }

    if (process.platform === 'linux') {
      const bwrap = await findBwrapBinary();
      if (!bwrap) throw fault('ISOLATION_UNAVAILABLE', 'Linux command execution requires bubblewrap (bwrap). Install it with: sudo apt install bubblewrap');
      // Create chmod 0000 sentinels outside writable home/tmp mounts to mask .git and .g0dc0d3 with EACCES.
      const deniedDir = path.join(scratch, '.denied-dir');
      const deniedFile = path.join(scratch, '.denied-file');
      await fs.mkdir(deniedDir, { mode: 0o000 });
      await fs.writeFile(deniedFile, '', { mode: 0o000 });
      await fs.chmod(deniedDir, 0o000);
      await fs.chmod(deniedFile, 0o000);
      const maskedDirs = [], maskedFiles = [], readOnlyPaths = [], heldPlaceholders = [];
      try {
      for (const name of ['.git', '.g0dc0d3']) {
        const candidate = path.join(root, name);
        if (linuxPlaceholderRefcounts.has(candidate) || linuxPlaceholderLocks.has(candidate)) {
          if (await acquireLinuxPlaceholder(candidate)) {
            heldPlaceholders.push(candidate);
            maskedDirs.push(candidate);
            continue;
          }
        }
        try {
          const st = await fs.lstat(candidate);
          if (st.isSymbolicLink()) {
            throw fault('SYMLINK_DENIED', `Protected workspace entry ${name} cannot be a symbolic link.`);
          }
          if (name === '.git' && gitReadable) readOnlyPaths.push(candidate);
          else if (st.isDirectory()) maskedDirs.push(candidate);
          else maskedFiles.push(candidate);
        } catch (err) {
          if (err?.code === 'SYMLINK_DENIED') throw err;
          if (err?.code === 'ENOENT' && !workspaceReadOnly) {
            if (await acquireLinuxPlaceholder(candidate)) {
              heldPlaceholders.push(candidate);
              maskedDirs.push(candidate);
            } else {
              throw fault('ISOLATION_UNAVAILABLE', `Unable to mask protected workspace path ${name}.`);
            }
          }
        }
      }
      for (const name of ['.claude', '.opencode']) {
        const candidate = path.join(root, name);
        if (linuxPlaceholderRefcounts.has(candidate) || linuxPlaceholderLocks.has(candidate)) {
          if (await acquireLinuxPlaceholder(candidate)) {
            heldPlaceholders.push(candidate);
            maskedDirs.push(candidate);
            continue;
          }
        }
        try {
          const st = await fs.lstat(candidate);
          if (st.isSymbolicLink()) {
            // Symlink at .claude/.opencode: do not follow it; keep it unmodifiable by mounting deniedFile over the link itself.
            maskedFiles.push(candidate);
          } else {
            readOnlyPaths.push(candidate);
          }
        } catch (err) {
          if (err?.code === 'ENOENT' && !workspaceReadOnly) {
            if (await acquireLinuxPlaceholder(candidate)) {
              heldPlaceholders.push(candidate);
              maskedDirs.push(candidate);
            }
          }
        }
      }
      for (const extraDir of [...extraReadOnlyDirs, ...extraReadWriteDirs]) {
        const isExtraRw = extraReadWriteDirs.includes(extraDir);
        for (const name of ['.git', '.g0dc0d3', ...CREDENTIAL_FOLDERS]) {
          const candidate = path.join(extraDir, name);
          try {
            const st = await fs.lstat(candidate);
            if (st.isSymbolicLink()) maskedFiles.push(candidate);
            else if (st.isDirectory()) maskedDirs.push(candidate);
            else maskedFiles.push(candidate);
          } catch (err) {
            if (isExtraRw && err?.code === 'ENOENT' && !CREDENTIAL_FOLDERS.includes(name)) {
              await acquireLinuxPlaceholder(candidate);
              heldPlaceholders.push(candidate);
              maskedDirs.push(candidate);
            }
          }
        }
      }
      for (const extraDir of [...extraReadOnlyDirs, ...extraReadWriteDirs]) maskedDirs.push(...(await credentialFoldersBelow(extraDir)).filter(dir => !maskedDirs.includes(dir)));
      for (const extraRwDir of extraReadWriteDirs) {
        for (const name of ['.claude', '.opencode']) {
          const candidate = path.join(extraRwDir, name);
          try {
            const st = await fs.lstat(candidate);
            if (st.isSymbolicLink()) maskedFiles.push(candidate);
            else readOnlyPaths.push(candidate);
          } catch (err) {
            if (err?.code === 'ENOENT') {
              await acquireLinuxPlaceholder(candidate);
              heldPlaceholders.push(candidate);
              maskedDirs.push(candidate);
            }
          }
        }
      }
      const [systemEntries, runtimeFileEntries] = await Promise.all([
        inspectHostMountEntries(LINUX_SYSTEM_READ_CANDIDATES),
        inspectHostMountEntries(runtime.runtimeFiles),
      ]);
      let resolvConfRealPath = null;
      if (directNetwork) {
        try { resolvConfRealPath = await fs.realpath('/etc/resolv.conf'); } catch {}
      }
      const common = {
        workspace: root, workspaceReadOnly, cwd: directory, scratch, homeDir: home, tmpDir: temporary, deniedDir, deniedFile,
        ...runtime, runtimeFileEntries, toolchainRoots, extraReadOnlyRoots, extraReadWriteRoots, systemEntries, resolvConfRealPath, maskedDirs, maskedFiles, readOnlyPaths,
        env, network: directNetwork,
        // Arguments can be read by every user of the computer. Values may be secrets, so pass them only through the environment.
        useSanitizedSpawnEnv: true,
      };
      // Real launch probe (cached per platform+network+bwrap+workspace+grants, bounded): fails closed if user namespaces / AppArmor deny bwrap entry.
      const linuxProbeKey = `linux:${effectiveNetwork ? 1 : 0}:${bwrap}:${root}:${sourceDeps?.dir || ''}:${extraRootsSig}`;
      if (!verifiedSandboxProbes.has(linuxProbeKey)) {
        const probeArgs = bwrapCommandArgs({ ...common, command: [node, '-e', 'process.exit(0)'] });
        const probe = await spawnBounded(bwrap, probeArgs, { cwd: directory, env, timeoutMs: 2500, signal, sampleDescendants: false });
        if (probe.exitCode !== 0 || probe.timedOut || probe.cancelled) {
          throw fault(
            probe.cancelled ? 'EXECUTION_CANCELLED' : 'ISOLATION_UNAVAILABLE',
            `Could not enter Linux bwrap sandbox (exit ${probe.exitCode}, signal ${probe.signal}, timeout ${probe.timedOut}): ${probe.stderr.slice(0, 300)}`
          );
        }
        if (verifiedSandboxProbes.size >= 64) verifiedSandboxProbes.clear();
        verifiedSandboxProbes.add(linuxProbeKey);
      }
      if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Command cancelled before dispatch.');
      const runArgs = bwrapCommandArgs({ ...common, command: sandboxCommand });
      const effectiveRunTimeout = maxTimeoutOverrideMs ? Math.min(timeoutMs ?? grant.timeoutMs, effectiveMaxTimeoutMs) : Math.min(timeoutMs ?? grant.timeoutMs, grant.timeoutMs);
      const result = await run(bwrap, runArgs, { cwd: directory, env, input, timeoutMs: effectiveRunTimeout, signal, onOutput, sampleDescendants: false,
        redactSecrets: allowGhAuth ? [devNetworkEnv.GH_TOKEN, devNetworkEnv.GITHUB_TOKEN].filter(Boolean) : [] });
      return { ...result, executionBoundary: executionBoundaryForPlatform('linux', { readOnly: workspaceReadOnly }), network: effectiveNetwork, networkMode: networkPolicy.mode, lifecycleBoundary: 'linux-pid-namespace-die-with-parent' };
      } finally {
        for (const ph of heldPlaceholders) {
          await releaseLinuxPlaceholder(ph);
        }
      }
    }

    const profile = sandboxProfile({
      workspace: root,
      workspaceReadOnly,
      scratch,
      homeDir: home,
      tmpDir: temporary,
      ...runtime,
      toolchainRoots,
      extraReadOnlyRoots,
      extraReadWriteRoots,
      protectedRootDirs: [...extraReadOnlyDirs, ...extraReadWriteDirs],
      network: directNetwork,
      proxyPort: proxy?.port,
      allowLoopback,
      allowKeychain: allowGhAuth,
      sshAuthSock,
      gitReadable,
      gitWritable,
    });
    const profileFile = path.join(scratch, 'runner.sb'); await fs.writeFile(profileFile, profile, { mode: 0o600 });
    // Real launch probe (cached per platform+network+workspace+grants, bounded): fails closed when Seatbelt cannot be entered.
    const macProbeKey = `darwin:${effectiveNetwork ? 1 : 0}:${sshAuthSock ? 1 : 0}:${allowGhAuth ? 1 : 0}:${gitWritable ? 1 : 0}:${root}:${sourceDeps?.dir || ''}:${extraRootsSig}`;
    if (!verifiedSandboxProbes.has(macProbeKey)) {
      const probe = await spawnBounded('/usr/bin/sandbox-exec', ['-f', profileFile, node, '-e', 'process.exit(0)'], { cwd: directory, env, timeoutMs: 2000, signal });
      if (probe.exitCode !== 0 || probe.timedOut || probe.cancelled) throw fault(probe.cancelled ? 'EXECUTION_CANCELLED' : 'ISOLATION_UNAVAILABLE', `Could not enter the required OS sandbox (exit ${probe.exitCode}, signal ${probe.signal}, timeout ${probe.timedOut}): ${probe.stderr.slice(0, 300)}`);
      if (verifiedSandboxProbes.size >= 64) verifiedSandboxProbes.clear();
      verifiedSandboxProbes.add(macProbeKey);
    }
    if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Command cancelled before dispatch.');
    const effectiveRunTimeout = maxTimeoutOverrideMs ? Math.min(timeoutMs ?? grant.timeoutMs, effectiveMaxTimeoutMs) : Math.min(timeoutMs ?? grant.timeoutMs, grant.timeoutMs);
    const result = await run('/usr/bin/sandbox-exec', ['-f', profileFile, '/bin/sh', '-c', 'umask 077; ulimit -f 262144; ' + command], { cwd: directory, env, input, timeoutMs: effectiveRunTimeout, signal, onOutput,
      redactSecrets: allowGhAuth ? [devNetworkEnv.GH_TOKEN, devNetworkEnv.GITHUB_TOKEN].filter(Boolean) : [] });
    return { ...result, executionBoundary: executionBoundaryForPlatform('darwin', { readOnly: workspaceReadOnly }), network: effectiveNetwork, networkMode: networkPolicy.mode, lifecycleBoundary: 'experimental-foreground-best-effort-descendant-cleanup' };
  } finally {
    await proxy?.close();
    // Restore permissions on chmod 0000 sentinels before recursive cleanup.
    await fs.chmod(path.join(scratch, '.denied-dir'), 0o700).catch(() => {});
    await fs.chmod(path.join(scratch, '.denied-file'), 0o600).catch(() => {});
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
