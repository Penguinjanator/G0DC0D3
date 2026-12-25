// @ts-check
/**
 * Native Windows OS primitives for G0DM0D3 / G0DC0D3:
 * - Win32 AppContainer + JobObject + Protected DACL + WFP network sandbox helper lifecycle & manifest builder
 * - Windows DPAPI user-bound credential vault (zero prompts, owner-only ACL)
 * - Canonical case-aware path comparisons (strict against symlinks/reparse points)
 * - Safe Windows executable discovery & spawn target resolution (.exe, .cmd npm shims, shebang scripts)
 * - Process-tree termination (`taskkill /T /F`) & native sleep prevention (`SetThreadExecutionState`)
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, promises as fs, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const SANDBOX_CS_PATH = path.join(REPO_ROOT, 'native', 'windows', 'g0d-win-sandbox.cs');

const fault = (code, message) => Object.assign(new Error(message), { code });

export function isWindows(platform = process.platform) {
  return platform === 'win32';
}

/**
 * Strip trailing path separators without breaking filesystem roots ("/" or "C:\\").
 * @param {string} rawPath
 * @param {string} [platform]
 */
export function stripTrailingSep(rawPath, platform = process.platform) {
  const pathFlavor = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathFlavor.resolve(rawPath);
  const root = pathFlavor.parse(resolved).root;
  if (resolved === root) return resolved;
  const re = platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  return resolved.replace(re, '') || root;
}

/**
 * Compare two canonical paths safely (case-insensitive on NTFS/Windows, exact on POSIX).
 * @param {string} a
 * @param {string} b
 * @param {string} [platform]
 */
export function pathsEqual(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (platform === 'win32') {
    return stripTrailingSep(a, 'win32').toLowerCase() === stripTrailingSep(b, 'win32').toLowerCase();
  }
  return stripTrailingSep(a, platform) === stripTrailingSep(b, platform);
}

/**
 * Check whether `target` equals `root` or lies strictly underneath `root`.
 * @param {string} target
 * @param {string} root
 * @param {string} [platform]
 */
export function isPathWithin(target, root, platform = process.platform) {
  if (typeof target !== 'string' || typeof root !== 'string' || !target || !root) return false;
  const normTarget = stripTrailingSep(target, platform);
  const normRoot = stripTrailingSep(root, platform);
  if (platform === 'win32') {
    const tLow = normTarget.toLowerCase();
    const rLow = normRoot.toLowerCase();
    if (tLow === rLow) return true;
    const prefix = rLow.endsWith('\\') ? rLow : rLow + '\\';
    return tLow.startsWith(prefix);
  }
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith('/') ? normRoot : normRoot + '/';
  return normTarget.startsWith(prefix);
}

/**
 * Windows system & credential directories that must never be attached as workspaces.
 * @param {Record<string, string | undefined>} [env]
 */
export function windowsProtectedSubtrees(env = process.env) {
  const systemDrive = String(env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  const systemRoot = String(env.SystemRoot || env.WINDIR || `${systemDrive}\\Windows`);
  const programFiles = String(env.ProgramFiles || `${systemDrive}\\Program Files`);
  const programFilesX86 = String(env['ProgramFiles(x86)'] || `${systemDrive}\\Program Files (x86)`);
  const programData = String(env.ProgramData || `${systemDrive}\\ProgramData`);
  const localAppData = String(env.LOCALAPPDATA || '');
  const appData = String(env.APPDATA || '');
  return [
    systemRoot,
    programFiles,
    programFilesX86,
    programData,
    `${systemDrive}\\System Volume Information`,
    `${systemDrive}\\$Recycle.Bin`,
    `${systemDrive}\\Recovery`,
    `${systemDrive}\\PerfLogs`,
    ...(localAppData ? [
      path.win32.join(localAppData, 'Microsoft', 'Credentials'),
      path.win32.join(localAppData, 'Microsoft', 'Vault'),
    ] : []),
    ...(appData ? [
      path.win32.join(appData, 'Microsoft', 'Credentials'),
      path.win32.join(appData, 'Microsoft', 'Protect'),
      path.win32.join(appData, 'Microsoft', 'Crypto'),
      path.win32.join(appData, 'Microsoft', 'Vault'),
    ] : []),
  ].filter(Boolean);
}

/**
 * Resolve the canonical Windows system binary directory (`C:\Windows\System32`).
 * @param {Record<string, string | undefined>} [env]
 */
export function windowsSystem32Dir(env = process.env) {
  const sysRoot = String(env.SystemRoot || env.WINDIR || 'C:\\Windows');
  return path.join(sysRoot, 'System32');
}

/**
 * Common Windows developer/CLI search directories (npm global, cargo, scoop, user bins, Git, VS Code).
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [home]
 */
export function windowsCliSearchDirs(env = process.env, home = os.homedir()) {
  const localAppData = env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
  const appData = env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const dirs = [];
  if (home) {
    dirs.push(
      path.join(home, '.local', 'bin'),
      path.join(home, 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, 'go', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(home, '.claude', 'local'),
      path.join(home, '.grok', 'bin'),
    );
  }
  if (appData) {
    dirs.push(path.join(appData, 'npm'));
  }
  if (localAppData) {
    dirs.push(
      path.join(localAppData, 'agy', 'bin'),
      path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'copilot-shim'),
      path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin'),
      path.join(localAppData, 'Programs', 'Ollama'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(localAppData, 'pnpm'),
      path.join(localAppData, 'fnm_multishells'),
    );
  }
  dirs.push(
    path.join(programFiles, 'Git', 'cmd'),
    path.join(programFiles, 'Git', 'mingw64', 'bin'),
    path.join(programFilesX86, 'Git', 'cmd'),
    path.join(programFiles, 'GitHub CLI'),
    path.join(programFiles, 'nodejs'),
  );
  return [...new Set(dirs.filter(Boolean))];
}

/**
 * Candidate Windows file extensions for executable discovery in priority order.
 * @param {Record<string, string | undefined>} [env]
 */
export function windowsPathExts(env = process.env) {
  const raw = String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM');
  const parsed = raw.split(';').map(e => e.trim().toLowerCase()).filter(e => e.startsWith('.'));
  const preferred = ['.exe', '.cmd', '.bat', '.com'];
  return [...new Set([...preferred, ...parsed])];
}

function isRegularFileSync(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Synchronously resolve an executable name or path on Windows, checking PATHEXT (.exe/.cmd/.bat).
 * @param {string} nameOrPath
 * @param {{ env?: Record<string, string | undefined>, home?: string, extraDirs?: string[] }} [opts]
 * @returns {string | null}
 */
export function findWindowsExecutableSync(nameOrPath, { env = process.env, home = os.homedir(), extraDirs = [] } = {}) {
  if (!nameOrPath || typeof nameOrPath !== 'string') return null;
  const trimmed = nameOrPath.trim();
  if (!trimmed) return null;
  const exts = windowsPathExts(env);
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(path.basename(trimmed));

  const tryBase = (candidate) => {
    if (hasExt) {
      return isRegularFileSync(candidate) ? candidate : null;
    }
    for (const ext of exts) {
      const withExt = candidate + ext;
      if (isRegularFileSync(withExt)) return withExt;
    }
    if (isRegularFileSync(candidate)) return candidate;
    return null;
  };

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return tryBase(trimmed);
  }

  const pathDirs = String(env.PATH || env.Path || '').split(path.delimiter).map(s => s.trim()).filter(Boolean);
  const dirs = [...new Set([...extraDirs, ...pathDirs, ...windowsCliSearchDirs(env, home)])];
  for (const dir of dirs) {
    const hit = tryBase(path.join(dir, trimmed));
    if (hit) return hit;
  }
  return null;
}

/**
 * Find Git Bash `sh.exe` on Windows when needed to run POSIX `#!/bin/sh` scripts (e.g. test fakes).
 * @param {Record<string, string | undefined>} [env]
 */
export function findGitBashSync(env = process.env) {
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    path.join(programFiles, 'Git', 'usr', 'bin', 'sh.exe'),
    path.join(programFiles, 'Git', 'bin', 'sh.exe'),
    path.join(programFilesX86, 'Git', 'usr', 'bin', 'sh.exe'),
    path.join(programFilesX86, 'Git', 'bin', 'sh.exe'),
  ];
  for (const c of candidates) {
    if (isRegularFileSync(c)) return c;
  }
  return findWindowsExecutableSync('sh', { env });
}

/**
 * Inspect an npm-generated `.cmd` shim and extract its underlying Node.js JS entry file when possible.
 * Avoids `cmd.exe` shell execution (and CVE-2024-27980 EINVAL) for npm global CLIs like `codex.cmd` / `gemini.cmd`.
 * @param {string} cmdPath
 * @returns {string | null}
 */
export function extractNpmCmdJsTarget(cmdPath) {
  try {
    const st = statSync(cmdPath);
    if (!st.isFile() || st.size <= 0 || st.size > 8192) return null;
    const text = readFileSync(cmdPath, 'utf8');
    const dir = path.dirname(cmdPath);
    // Standard npm/pnpm/yarn cmd-shim patterns: "%dp0%\node_modules\...\cli.js" or "%~dp0\..."
    const re = /"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:m?js|cjs))"/ig;
    let m;
    while ((m = re.exec(text)) !== null) {
      const candidate = path.resolve(dir, m[1].replace(/\//g, '\\'));
      if (isRegularFileSync(candidate)) return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

function quoteWindowsExecutableArg(arg) {
  const s = String(arg ?? '');
  if (s.includes('\0') || s.includes('\r') || s.includes('\n')) {
    throw fault('INVALID_TOOL', 'Windows command argument contains control characters.');
  }
  // Microsoft C runtime quoting for executable consumers, never cmd.exe.
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/**
 * Resolve `(binary, args)` into a Windows-safe `spawn()` invocation:
 * - `.exe`/`.com` -> spawn directly
 * - `.cmd`/`.bat` -> unwrap npm JS shims directly to `node.exe`; reject arbitrary batch launch
 * - Extensionless files -> prefer sibling `.exe`/`.cmd`, else inspect `#!` shebang (`node` or Git `sh.exe`)
 * @param {string} binary
 * @param {string[]} [args]
 * @param {{ env?: Record<string, string | undefined>, platform?: string }} [opts]
 * @returns {{ command: string, args: string[], options?: { windowsVerbatimArguments?: boolean } }}
 */
export function resolveSpawnTarget(binary, args = [], { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32' || typeof binary !== 'string' || !binary) {
    return { command: binary, args };
  }
  const resolved = (binary.includes('/') || binary.includes('\\'))
    ? binary
    : (findWindowsExecutableSync(binary, { env }) || binary);
  const lower = resolved.toLowerCase();

  if (lower.endsWith('.exe') || lower.endsWith('.com')) {
    return { command: resolved, args };
  }

  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const jsTarget = extractNpmCmdJsTarget(resolved);
    if (jsTarget) {
      return { command: process.execPath, args: [jsTarget, ...args] };
    }
    throw fault('WINDOWS_BATCH_UNSUPPORTED', 'Use an executable or recognized npm shim; arbitrary batch scripts cannot safely receive host launch arguments.');
  }

  // Extensionless or script path: check sibling .exe / .cmd first (e.g. npm writes both `codex` and `codex.cmd`)
  if (!/\.[a-z0-9]{1,8}$/i.test(path.basename(resolved))) {
    if (isRegularFileSync(resolved + '.exe')) {
      return { command: resolved + '.exe', args };
    }
    if (isRegularFileSync(resolved + '.cmd')) {
      return resolveSpawnTarget(resolved + '.cmd', args, { env, platform });
    }
  }

  // Inspect shebang for #!/usr/bin/env node or #!/bin/sh scripts
  if (isRegularFileSync(resolved)) {
    try {
      const fd = readFileSync(resolved).subarray(0, 256).toString('utf8');
      const firstLine = fd.split(/\r?\n/)[0] || '';
      if (firstLine.startsWith('#!')) {
        if (/\bnode(?:\.exe)?\b/i.test(firstLine)) {
          return { command: process.execPath, args: [resolved, ...args] };
        }
        if (/\b(?:sh|bash)\b/i.test(firstLine)) {
          const shExe = findGitBashSync(env);
          if (shExe) return { command: shExe, args: [resolved, ...args] };
        }
      }
    } catch {}
  }

  return { command: resolved, args };
}

/**
 * Terminate a process and its entire descendant tree reliably across Windows and POSIX.
 * @param {number | null | undefined} pid
 * @param {string | number} [signal]
 */
export function killProcessTree(pid, signal = 'SIGKILL') {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform !== 'win32') {
    try { process.kill(-pid, signal); return; } catch {}
    try { process.kill(pid, signal); return; } catch {}
    return;
  }
  const taskkill = path.join(windowsSystem32Dir(), 'taskkill.exe');
  const fallbackKill = () => {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  };
  try {
    const args = signal === 'SIGTERM'
      ? ['/PID', String(pid), '/T']
      : ['/PID', String(pid), '/T', '/F'];
    const killer = spawn(taskkill, args, { stdio: 'ignore', windowsHide: true });
    killer.unref?.();
    let settled = false;
    const onSettled = (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) fallbackKill();
    };
    killer.once('error', () => onSettled(1));
    killer.once('exit', (code) => onSettled(code ?? 1));
  } catch {
    fallbackKill();
  }
}

/**
 * Synchronous best-effort process-tree kill for `process.on('exit')` handlers.
 * @param {number | null | undefined} pid
 */
export function killProcessTreeSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); return; } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
    return;
  }
  const taskkill = path.join(windowsSystem32Dir(), 'taskkill.exe');
  try {
    execFileSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 1500, windowsHide: true });
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

/**
 * Resolve canonical Git binary path on any platform.
 */
function gitMetadataLine(filename) {
  let fd;
  try {
    if (!lstatSync(filename).isFile()) return null;
    fd = openSync(filename, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 4096) return null;
    const bytes = new Uint8Array(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function repositoryExecutionRoots(start) {
  if (!start || !path.isAbsolute(start)) return [];
  const scopes = new Set([start]);
  try { scopes.add(realpathSync(start)); } catch {}
  for (const root of [...scopes]) {
    for (let directory = root; ; directory = path.dirname(directory)) {
      const metadata = path.join(directory, '.git');
      const pointer = gitMetadataLine(metadata)?.match(/^gitdir: ([^\r\n\0]+)$/)?.[1];
      if (pointer || existsSync(path.join(metadata, 'HEAD'))) {
        scopes.add(directory);
        if (pointer) {
          const gitDir = path.resolve(directory, pointer);
          scopes.add(gitDir);
          const common = gitMetadataLine(path.join(gitDir, 'commondir'));
          if (common && !/[\r\n\0]/.test(common)) {
            const commonDir = path.resolve(gitDir, common);
            scopes.add(commonDir);
            // A conventional linked-worktree common directory identifies the
            // source checkout even when this worktree lives outside its tree.
            if (path.basename(commonDir).toLowerCase() === '.git') scopes.add(path.dirname(commonDir));
          }
        }
      }
      if (path.dirname(directory) === directory) break;
    }
  }
  for (const root of [...scopes]) {
    try { scopes.add(realpathSync(root)); } catch {}
  }
  return [...scopes];
}

export function resolveGitBinary(env = process.env, platform = process.platform, { cwd = process.cwd(), sourceRoots = [] } = {}) {
  const windows = platform === 'win32';
  const flavor = windows ? path.win32 : path.posix;
  const localAbsolute = p => windows ? /^[A-Za-z]:[\\\\/]/.test(p) : flavor.isAbsolute(p);
  const explicitUnc = p => {
    const root = flavor.parse(p).root;
    return windows && root.startsWith(String.fromCharCode(92, 92)) && /^[^.?]/.test(root.slice(2));
  };
  const canonical = p => { try { return realpathSync(p); } catch { return null; } };
  const excluded = [cwd, ...sourceRoots].flatMap(repositoryExecutionRoots);
  const excludedCandidate = p => excluded.some(root => platform === 'darwin'
    ? isPathWithin(p.toLowerCase(), root.toLowerCase(), 'darwin')
    : isPathWithin(p, root, platform));
  const executable = windows ? 'git.exe' : 'git';
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const home = windows ? env.USERPROFILE : env.HOME;
  const fixed = windows ? [
    flavor.join(programFiles, 'Git', 'cmd', executable),
    flavor.join(programFiles, 'Git', 'mingw64', 'bin', executable),
    flavor.join(programFiles, 'Git', 'bin', executable),
    flavor.join(programFilesX86, 'Git', 'cmd', executable),
    ...(home && localAbsolute(home) ? [flavor.join(home, 'AppData', 'Local', 'Programs', 'Git', 'cmd', executable)] : []),
  ] : [
    '/opt/homebrew/bin/git', '/usr/local/bin/git', '/run/current-system/sw/bin/git',
    ...(home && localAbsolute(home) ? [flavor.join(home, '.nix-profile', 'bin', executable)] : []),
    '/usr/bin/git', '/bin/git',
  ];
  const pathDirs = String(env.PATH || env.Path || '').split(windows ? ';' : ':')
    .map(p => p.trim().replace(/^"(.*)"$/, '$1')).filter(localAbsolute);
  const override = String(env.G0D_GIT_BINARY || '').trim();
  const search = pathDirs.map(dir => flavor.join(dir, executable));
  for (const candidate of [override, ...(windows ? [...fixed, ...search] : [...search, ...fixed])]) {
    const acceptsPath = p => localAbsolute(p) || (candidate === override && explicitUnc(p));
    if (!acceptsPath(candidate) || (windows && !/\.exe$/i.test(candidate)) || excludedCandidate(candidate)) continue;
    const resolved = canonical(candidate);
    if (!resolved || !acceptsPath(resolved) || excludedCandidate(resolved)) continue;
    try {
      const stat = statSync(resolved);
      if (!stat.isFile() || (!windows && (stat.mode & 0o022))) continue;
      if (!windows) {
        let vetted = true;
        for (let dir = flavor.dirname(resolved); ; dir = flavor.dirname(dir)) {
          const info = statSync(dir);
          const stickyRoot = info.uid === 0 && (info.mode & 0o1000);
          if ((info.mode & 0o022) && !stickyRoot) { vetted = false; break; }
          if (flavor.dirname(dir) === dir) break;
        }
        if (!vetted) continue;
      }
      accessSync(resolved, windows ? fsConstants.R_OK : fsConstants.X_OK);
      return resolved;
    } catch {}
  }
  return null;
}

export function requireGitBinary(cwd, sourceRoots = []) {
  const binary = resolveGitBinary(process.env, process.platform, { cwd, sourceRoots });
  if (!binary) throw fault('GIT_UNAVAILABLE', 'Install Git or configure a trusted absolute G0D_GIT_BINARY outside the workspace.');
  return binary;
}

// Native NTFS access checks; this invocation passes only the path, never credentials.
export async function checkWindowsPrivatePath(filename, { directory = false } = {}) {
  if (process.platform !== 'win32') return;
  if (!path.isAbsolute(filename)) throw fault('WINDOWS_ACL_UNSAFE', 'An absolute private path is required.');
  const helper = await ensureWinSandboxHelper();
  await new Promise((resolve, reject) => execFile(helper, [directory ? '--private-directory' : '--private-file', filename],
    { timeout: 5000, windowsHide: true }, err => err ? reject(fault('WINDOWS_ACL_UNSAFE', 'Windows private path permissions could not be verified.')) : resolve(undefined)));
}

export function ensureWindowsPrivateDirectorySync(directoryPath, helper) {
  if (process.platform !== 'win32') return;
  if (!path.isAbsolute(directoryPath)) throw fault('WINDOWS_ACL_UNSAFE', 'An absolute private directory path is required.');
  try {
    execFileSync(helper, ['--private-directory', directoryPath], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
  } catch {
    throw fault('WINDOWS_ACL_UNSAFE', 'Windows private directory permissions could not be verified.');
  }
}

export function nullDevicePath(platform = process.platform) {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

export function falseCommandPath(platform = process.platform) {
  return platform === 'win32' ? 'false' : '/usr/bin/false';
}

// --- Windows Sandbox Helper Compilation & Caching ---
function findStockCscCompiler(env = process.env) {
  const sysRoot = String(env.SystemRoot || env.WINDIR || 'C:\\Windows');
  const candidates = [
    path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) {
    if (isRegularFileSync(c)) return c;
  }
  return null;
}

let helperBuildPromise = null;
let cachedHelperPath = null;

/**
 * Verify that a prebuilt `g0d-win-sandbox.exe` has a matching sibling `.sha256` stamp
 * tying both the exact `g0d-win-sandbox.cs` source hash and the compiled binary hash.
 * @param {string} exePath
 * @param {string} expectedSourceSha256
 * @returns {Promise<boolean>}
 */
export async function verifyPrebuiltSandboxStamp(exePath, expectedSourceSha256) {
  if (!expectedSourceSha256 || !/^[a-f0-9]{64}$/i.test(expectedSourceSha256)) return false;
  if (!isRegularFileSync(exePath)) return false;
  const stampPath = `${exePath}.sha256`;
  if (!isRegularFileSync(stampPath)) return false;
  try {
    const raw = await fs.readFile(stampPath, 'utf8');
    const stamp = JSON.parse(raw);
    if (!stamp || typeof stamp !== 'object') return false;
    if (String(stamp.sourceSha256 || '').toLowerCase() !== expectedSourceSha256.toLowerCase()) return false;
    const expectedBinSha = String(stamp.binarySha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedBinSha)) return false;
    const exeBytes = await fs.readFile(exePath);
    const actualBinSha = createHash('sha256').update(exeBytes).digest('hex');
    return actualBinSha === expectedBinSha;
  } catch {
    return false;
  }
}

/**
 * Locate or auto-compile `g0d-win-sandbox.exe` using stock Windows `csc.exe` (zero external SDKs).
 * Reuses a hash-verified prebuilt sibling binary when present; otherwise caches by SHA-256 of
 * `native/windows/g0d-win-sandbox.cs`.
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {Promise<string>}
 */
export async function ensureWinSandboxHelper({ env = process.env } = {}) {
  if (process.platform !== 'win32') {
    throw fault('ISOLATION_UNAVAILABLE', 'Windows AppContainer helper is only available on Windows.');
  }
  const override = typeof env.G0D_WIN_SANDBOX_BINARY === 'string' && env.G0D_WIN_SANDBOX_BINARY.trim()
    ? env.G0D_WIN_SANDBOX_BINARY.trim()
    : null;
  if (override && path.isAbsolute(override) && isRegularFileSync(override)) {
    return override;
  }
  if (cachedHelperPath && isRegularFileSync(cachedHelperPath)) {
    return cachedHelperPath;
  }
  if (helperBuildPromise) return helperBuildPromise;

  helperBuildPromise = (async () => {
    // 1. Prefer packaged sibling binary next to runtime (no .cs source, or matching .sha256 stamp)
    const packagedCandidates = [
      path.join(REPO_ROOT, '..', 'g0d-win-sandbox.exe'),
      path.join(REPO_ROOT, 'bin', 'g0d-win-sandbox.exe'),
      path.join(REPO_ROOT, 'native', 'windows', 'bin', 'g0d-win-sandbox.exe'),
    ];
    let fullSourceHash = null;
    let sourceHash = null;
    if (isRegularFileSync(SANDBOX_CS_PATH)) {
      const srcBytes = await fs.readFile(SANDBOX_CS_PATH);
      fullSourceHash = createHash('sha256').update(srcBytes).digest('hex');
      sourceHash = fullSourceHash.slice(0, 12);
    } else {
      for (const cand of packagedCandidates) {
        if (isRegularFileSync(cand)) {
          cachedHelperPath = cand;
          return cand;
        }
      }
      throw fault('ISOLATION_UNAVAILABLE', 'Windows AppContainer sandbox binary (g0d-win-sandbox.exe) was not found.');
    }

    // Reuse a prebuilt helper if its sibling .sha256 stamp matches both the current .cs source and binary
    for (const cand of packagedCandidates) {
      if (await verifyPrebuiltSandboxStamp(cand, fullSourceHash)) {
        cachedHelperPath = cand;
        return cand;
      }
    }

    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const cacheDir = path.join(localAppData, 'G0DM0D3', 'bin');
    const targetExe = path.join(cacheDir, `g0d-win-sandbox-${sourceHash}.exe`);
    if (isRegularFileSync(targetExe)) {
      cachedHelperPath = targetExe;
      return targetExe;
    }

    const csc = findStockCscCompiler(env);
    if (!csc) {
      for (const cand of packagedCandidates) {
        if (isRegularFileSync(cand)) {
          cachedHelperPath = cand;
          return cand;
        }
      }
      throw fault('ISOLATION_UNAVAILABLE', 'Could not find Windows .NET csc.exe or a prebuilt g0d-win-sandbox.exe.');
    }

    await fs.mkdir(cacheDir, { recursive: true });
    const tmpExe = path.join(cacheDir, `g0d-win-sandbox-${sourceHash}-${randomUUID().slice(0, 8)}.tmp.exe`);
    try {
      await new Promise((resolve, reject) => {
        execFile(csc, [
          '/nologo',
          '/optimize+',
          '/reference:System.Security.dll',
          '/reference:System.Web.Extensions.dll',
          `/out:${tmpExe}`,
          SANDBOX_CS_PATH,
        ], { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          if (err) reject(fault('ISOLATION_UNAVAILABLE', `Failed to compile Windows AppContainer sandbox helper: ${(stderr || stdout || err.message).slice(0, 400)}`));
          else resolve(undefined);
        });
      });
      try {
        await fs.rename(tmpExe, targetExe);
      } catch (renameErr) {
        if (!isRegularFileSync(targetExe)) throw renameErr;
      }
      cachedHelperPath = targetExe;
      return targetExe;
    } finally {
      await fs.rm(tmpExe, { force: true }).catch(() => {});
    }
  })().finally(() => {
    helperBuildPromise = null;
  });

  return helperBuildPromise;
}

// --- Stage Node.exe into user-owned directory when MSI stripped ALL APPLICATION PACKAGES ---
const aclProbeCache = new Map();
const nodeStagePromises = new Map();

/**
 * Ensures `nodeFile` is readable/executable inside a Win32 AppContainer without admin privileges.
 * Standard Node.js MSI installs strip `S-1-15-2-1` from `C:\Program Files\nodejs\node.exe`;
 * staging a verified copy once under `%LOCALAPPDATA%\G0DM0D3\sandbox-runtime\` makes AppContainer
 * work cleanly for standard (non-admin) Windows users.
 * @param {string} nodeFile
 * @param {string} helperExe
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {Promise<{ nodeFile: string, stageDir: string | null }>}
 */
export async function ensureSandboxNodeExecutable(nodeFile, helperExe, { env = process.env } = {}) {
  const canonical = await fs.realpath(nodeFile);
  if (aclProbeCache.has(canonical)) {
    const cached = aclProbeCache.get(canonical);
    if (cached && isRegularFileSync(cached.nodeFile)) return cached;
  }
  if (nodeStagePromises.has(canonical)) {
    return nodeStagePromises.get(canonical);
  }
  const task = (async () => {
    const status = await new Promise(resolve => {
      execFile(helperExe, ['--check-acl', canonical], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        resolve(err ? 'NEEDS_STAGE' : String(stdout || '').trim());
      });
    });
    if (status === 'OK') {
      const res = { nodeFile: canonical, stageDir: null };
      aclProbeCache.set(canonical, res);
      return res;
    }
    const st = await fs.stat(canonical);
    const sig = createHash('sha256').update(`${canonical}|${st.size}|${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 12);
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const stageDir = path.join(localAppData, 'G0DM0D3', 'sandbox-runtime', `node-${sig}`);
    const stagedNode = path.join(stageDir, 'node.exe');
    await fs.mkdir(stageDir, { recursive: true });
    let needsCopy = true;
    try {
      const dstStat = await fs.stat(stagedNode);
      if (dstStat.isFile() && dstStat.size === st.size) needsCopy = false;
    } catch {}
    if (needsCopy) {
      const tmpNode = path.join(stageDir, `node-${randomUUID().slice(0, 8)}.tmp.exe`);
      try {
        await fs.copyFile(canonical, tmpNode);
        try {
          await fs.rename(tmpNode, stagedNode);
        } catch {
          if (!isRegularFileSync(stagedNode)) throw new Error('Could not stage node.exe for Windows AppContainer.');
        }
      } finally {
        await fs.rm(tmpNode, { force: true }).catch(() => {});
      }
    }
    const res = { nodeFile: stagedNode, stageDir };
    aclProbeCache.set(canonical, res);
    return res;
  })().finally(() => {
    nodeStagePromises.delete(canonical);
  });
  nodeStagePromises.set(canonical, task);
  return task;
}

/**
 * Pure builder for a Windows AppContainer + JobObject sandbox manifest.
 * Mirrors `bwrapCommandArgs` / `sandboxProfile` so tests can verify invariants on any OS.
 * @param {object} opts
 */
/** @param {any} opts */
export function buildWindowsSandboxManifest({
  exe,
  args = [],
  rawCommandLine = null,
  cwd,
  workspace = null,
  workspaceReadOnly = false,
  homeDir = null,
  tmpDir = null,
  scratch = null,
  nodeStageDir = null,
  toolchainRoots = [],
  extraReadOnlyRoots = [],
  extraReadWriteRoots = [],
  roFiles = [],
  denyDirs = [],
  denyFiles = [],
  readOnlyOverrideDirs = [],
  placeholderDirs = [],
  env = {},
  network = false,
  allowLoopback = false,
  allowChildProcesses = true,
  memoryLimitMb = 0,
  timeoutMs = 0,
  stdinMode = 'ignore',
}) {
  if (typeof exe !== 'string' || !exe.trim()) {
    throw fault('ISOLATION_UNAVAILABLE', 'A canonical executable is required for Windows AppContainer sandbox.');
  }
  const rwDirs = [];
  const roDirs = [];
  const seenRw = new Set();
  const seenRo = new Set();
  const addRw = (p) => {
    if (!p || typeof p !== 'string') return;
    const key = p.toLowerCase();
    if (seenRw.has(key)) return;
    seenRw.add(key);
    rwDirs.push(p);
  };
  const addRo = (p) => {
    if (!p || typeof p !== 'string') return;
    const key = p.toLowerCase();
    if (seenRo.has(key) || seenRw.has(key)) return;
    seenRo.add(key);
    roDirs.push(p);
  };

  if (workspace) {
    if (workspaceReadOnly) addRo(workspace);
    else addRw(workspace);
  }
  for (const d of extraReadWriteRoots) addRw(d);
  if (homeDir) addRw(homeDir);
  if (tmpDir) addRw(tmpDir);
  if (!homeDir && !tmpDir && scratch) addRw(scratch);

  if (nodeStageDir) addRo(nodeStageDir);
  for (const d of toolchainRoots) addRo(d);
  for (const d of extraReadOnlyRoots) addRo(d);

  return {
    exe,
    args: Array.isArray(args) ? args.map(String) : [],
    ...(rawCommandLine ? { rawCommandLine } : {}),
    cwd: cwd || workspace || path.dirname(exe),
    rwDirs,
    roDirs,
    roFiles: [...new Set((roFiles || []).filter(Boolean))],
    denyDirs: [...new Set((denyDirs || []).filter(Boolean))],
    denyFiles: [...new Set((denyFiles || []).filter(Boolean))],
    readOnlyOverrideDirs: [...new Set((readOnlyOverrideDirs || []).filter(Boolean))],
    placeholderDirs: [...new Set((placeholderDirs || []).filter(Boolean))],
    env,
    network: Boolean(network),
    allowLoopback: Boolean(allowLoopback),
    allowChildProcesses: allowChildProcesses !== false,
    memoryLimitMb: Number.isInteger(memoryLimitMb) && memoryLimitMb > 0 ? memoryLimitMb : 0,
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0,
    stdinMode,
    supervisorPid: process.pid,
    supervisorIssuedAt: String(Date.now()),
    supervisorStartedAt: String(Math.floor(Date.now() - process.uptime() * 1000)),
  };
}

/**
 * Pure builder for a Windows AppContainer read-only fixture worker manifest.
 * Zero writable grants, zero network, zero child processes (`ActiveProcessLimit = 1`),
 * and per-file RO grants ONLY on the exact worker files (never sibling files in the same dir).
 */
export function buildWindowsWorkerManifest({ nodeFile, nodeStageDir = null, files = [], entry, env = {} }) {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const sysDrive = process.env.SystemDrive || 'C:';
  const neutralDir = path.dirname(nodeFile);
  return buildWindowsSandboxManifest({
    exe: nodeFile,
    args: [
      '--preserve-symlinks-main',
      '--preserve-symlinks',
      '--experimental-vm-modules',
      '--disable-proto=throw',
      '--max-old-space-size=128',
      entry,
    ],
    cwd: neutralDir,
    nodeStageDir,
    roFiles: [nodeFile, ...files],
    env: {
      NODE_NO_WARNINGS: '1',
      SystemRoot: sysRoot,
      WINDIR: sysRoot,
      SystemDrive: sysDrive,
      PATH: path.join(sysRoot, 'System32'),
      USERPROFILE: neutralDir,
      LOCALAPPDATA: neutralDir,
      TEMP: neutralDir,
      TMP: neutralDir,
      ...env,
    },
    network: false,
    allowLoopback: false,
    allowChildProcesses: false,
    stdinMode: 'pipe',
  });
}

/**
 * Native Windows DPAPI credential vault adapter (mirrors macOS `nativeKeychain` and Linux `linuxSecretToolKeychain`).
 * Encrypts API keys at rest with `ProtectedData.Protect(..., DataProtectionScope.CurrentUser)` under `<dataDir>/.vault/`.
 * @param {string} dataDir
 * @param {{ helperPath?: string }} [opts]
 */
export function windowsDpapiKeychain(dataDir, { helperPath } = {}) {
  if (process.platform !== 'win32') return undefined;
  const resolvedDataDir = path.resolve(dataDir);
  const scope = createHash('sha256').update(resolvedDataDir).digest('hex');

  const assertProviderName = (provider) => {
    if (typeof provider !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(provider)) {
      throw new Error('Invalid keyring provider identifier.');
    }
  };

  async function request(operation, provider, value = '') {
    assertProviderName(provider);
    const helper = helperPath || await ensureWinSandboxHelper();
    return new Promise((resolve, reject) => {
      const child = execFile(helper, ['--keychain', operation, `${scope}.${provider}`], {
        env: {
          G0D_DATA_DIR: resolvedDataDir,
          SystemRoot: process.env.SystemRoot || 'C:\\Windows',
          WINDIR: process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
          USERPROFILE: process.env.USERPROFILE || os.homedir(),
          LOCALAPPDATA: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
          APPDATA: process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
        },
        timeout: 30000,
        maxBuffer: 65536,
        encoding: 'utf8',
        windowsHide: true,
      }, (error, output) => {
        if (error) reject(new Error(`Windows DPAPI credential vault could not ${operation} this provider key.`));
        else resolve(output);
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(value);
    });
  }

  return {
    async read(provider) {
      const data = await request('read', provider);
      return data ? JSON.parse(data) : null;
    },
    async write(provider, record) {
      await request('write', provider, JSON.stringify(record));
    },
    async delete(provider) {
      await request('delete', provider, '');
    },
  };
}

/**
 * Spawn native Windows sleep-prevention helper (`SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`).
 * Mirrors macOS `caffeinate -i -w <pid>`.
 * @param {number} [parentPid]
 */
export async function spawnWindowsKeepAwake(parentPid = process.pid) {
  if (process.platform !== 'win32') return null;
  try {
    const helper = await ensureWinSandboxHelper();
    const proc = spawn(helper, ['--keep-awake', String(parentPid)], {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: false,
      windowsHide: true,
    });
    proc.unref?.();
    return proc;
  } catch {
    return null;
  }
}

/**
 * Check synchronously if an executable file exists and is accessible.
 * @param {string} filePath
 */
export function isExecutableSync(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Render a Windows Task Scheduler XML definition for scheduled cron jobs (mirrors `renderLaunchdPlist` on macOS).
 * @param {any} job
 * @param {{ nodePath?: string, cliPath?: string, dataDir?: string }} [opts]
 */
export function renderWindowsTaskXml(job, { nodePath = process.execPath, cliPath = path.join(THIS_DIR, 'cli.mjs'), dataDir = '' } = {}) {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const windowsCli = path.win32.isAbsolute(cliPath) && !cliPath.startsWith('/');
  const cli = windowsCli ? path.win32.normalize(cliPath) : path.resolve(cliPath);
  const workingDirectory = (windowsCli ? path.win32 : path).dirname(cli);
  const argsList = [cli, 'cron', 'run', job.id, '--respect-enabled', '--due-only'];
  if (dataDir) argsList.push('--data', dataDir);
  const argsStr = argsList.map(quoteWindowsExecutableArg).join(' ');
  const startBoundary = job.kind === 'once' && job.runAt && !Number.isNaN(Date.parse(job.runAt))
    ? new Date(job.runAt).toISOString()
    : new Date().toISOString();
  const triggerXml = job.kind === 'once'
    ? `    <TimeTrigger>\n      <StartBoundary>${esc(startBoundary)}</StartBoundary>\n      <Enabled>true</Enabled>\n    </TimeTrigger>`
    : `    <TimeTrigger>\n      <Repetition>\n        <Interval>PT1M</Interval>\n        <StopAtDurationEnd>false</StopAtDurationEnd>\n      </Repetition>\n      <StartBoundary>${esc(startBoundary)}</StartBoundary>\n      <Enabled>true</Enabled>\n    </TimeTrigger>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${esc(`G0DM0D3 scheduled job: ${job.name || job.id}`)}</Description>
  </RegistrationInfo>
  <Triggers>
${triggerXml}
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions>
    <Exec>
      <Command>${esc(nodePath)}</Command>
      <Arguments>${esc(argsStr)}</Arguments>
      <WorkingDirectory>${esc(workingDirectory)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}
