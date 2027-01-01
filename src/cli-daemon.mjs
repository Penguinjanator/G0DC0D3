/**
 * Desktop daemon discovery, fuzzy model resolution, stdin piping,
 * and 1-click PATH installer helpers for the streamlined `godmode` CLI.
 */
import { promises as fs, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_SCRIPT = path.join(REPO_ROOT, 'bin', 'godmode.mjs');
const WRAPPER_MARKER = '# G0DM0D3-CLI-WRAPPER';

export function sessionTokenDirectory() {
  return path.join(
    os.tmpdir(),
    process.platform === 'win32'
      ? 'g0dc0d3-sessions-private-v2'
      : `g0dc0d3-sessions-${process.getuid?.() ?? 'user'}`
  );
}

export function defaultDesktopDataDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'G0DC0D3');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'G0DM0D3');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'g0dc0d3');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Discover a live local G0DM0D3.app / server.mjs daemon on loopback via
 * the private session token files published by `src/session.mjs`.
 */
export async function discoverDesktopSession({ fetchImpl = globalThis.fetch, dir = sessionTokenDirectory() } = {}) {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const stat = await fs.lstat(full);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const parsed = JSON.parse(await fs.readFile(full, 'utf8'));
      if (!parsed?.port || !parsed?.token || !isPidAlive(Number(parsed.pid))) continue;
      candidates.push({ ...parsed, mtimeMs: stat.mtimeMs, tokenPath: full });
    } catch {}
  }
  // Prefer most recently published live session
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const cand of candidates) {
    const baseUrl = `http://127.0.0.1:${cand.port}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 900);
      const res = await fetchImpl(`${baseUrl}/api/health`, {
        headers: { Authorization: `Bearer ${cand.token}` },
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      if (res.ok) {
        const health = await res.json().catch(() => ({}));
        return { baseUrl, port: cand.port, pid: cand.pid, token: cand.token, health };
      }
    } catch {}
  }
  return null;
}

/**
 * Fuzzy-match a short user query (`opus`, `deepseek`, `kimi`, `local`, `sonnet`)
 * against available provider/model IDs and labels.
 */
export function fuzzyMatchModel(query, candidates) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  const list = Array.isArray(candidates) ? candidates : [];
  const norm = item => {
    if (typeof item === 'string') return { id: item, label: item, available: true };
    return { id: String(item.id || ''), label: String(item.label || item.name || item.id || ''), available: item.available !== false, kind: item.kind || '' };
  };
  const items = list.map(norm).filter(x => x.id && x.available);
  // 1. Exact ID match
  const exact = items.find(x => x.id.toLowerCase() === q);
  if (exact) return exact.id;
  // 2. Exact suffix after colon or slash (e.g. "kimi-k2" matches "venice:kimi-k2")
  const suffix = items.find(x => {
    const low = x.id.toLowerCase();
    return low.endsWith(`:${q}`) || low.endsWith(`/${q}`);
  });
  if (suffix) return suffix.id;
  // 3. Special shortcut: "local" prefers local providers
  if (q === 'local') {
    const localHit = items.find(x => x.id.toLowerCase().startsWith('local:') || x.kind === 'local');
    if (localHit) return localHit.id;
  }
  // 4. Tokenized substring match (all query tokens appear in id or label)
  const tokens = q.split(/[\s\-_/:]+/).filter(Boolean);
  const scored = [];
  for (const item of items) {
    const hay = `${item.id} ${item.label}`.toLowerCase();
    if (tokens.every(t => hay.includes(t))) {
      // Prefer non-scripted live models & shorter closer matches
      let score = 100 - Math.min(60, item.id.length);
      if (item.kind === 'scripted' || item.id.startsWith('scripted-')) score -= 80;
      if (item.id.toLowerCase().includes(q)) score += 30;
      scored.push({ id: item.id, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.id || null;
}

/**
 * Parse human durations like "15m", "30m", "1h", "4h", "90", "1.5h" into integer minutes.
 */
export function parseDurationMinutes(raw, fallback = 30) {
  if (raw === undefined || raw === null || raw === '' || raw === true) return fallback;
  const s = String(raw).trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2] || 'm';
  const mins = unit.startsWith('h') ? Math.round(val * 60) : Math.round(val);
  return Math.max(1, Math.min(1440, mins));
}

/**
 * Read piped stdin when stdin is not a TTY (capped at 512 KiB).
 */
export async function readPipedStdin({ stream = process.stdin, maxBytes = 512 * 1024 } = {}) {
  if (!stream || stream.isTTY) return '';
  const chunks = [];
  let total = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (total + buf.length > maxBytes) {
      const remain = Math.max(0, maxBytes - total);
      if (remain > 0) chunks.push(buf.subarray(0, remain));
      truncated = true;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return '';
  return truncated ? `${text}\n\n[stdin truncated at ${Math.round(maxBytes / 1024)} KiB]` : text;
}

function defaultPreferredBinDirs() {
  if (process.platform === 'win32') {
    return [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'G0DM0D3', 'bin')];
  }
  return ['/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
}

async function isDirWritable(dir) {
  try {
    await fs.access(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isPathOnEnvPath(dir) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const resolved = path.resolve(dir);
  return (process.env.PATH || '').split(sep).some(p => p && path.resolve(p) === resolved);
}

const windows = process.platform === 'win32';
const commandName = name => windows ? name + '.cmd' : name;
const wrapperNames = name => windows ? [commandName(name), name + '.ps1'] : [name];

function wrapperSource(name) {
  if (name.endsWith('.cmd')) {
    const quote = value => '"' + value.replaceAll('%', '%%') + '"';
    return `@echo off\r\n:: ${WRAPPER_MARKER}\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul || exit /b 1\r\n${quote(process.execPath)} ${quote(BIN_SCRIPT)} %*\r\n`;
  }
  if (name.endsWith('.ps1')) {
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    return `\uFEFF${WRAPPER_MARKER}\r\n& ${quote(process.execPath)} ${quote(BIN_SCRIPT)} @args\r\nexit $LASTEXITCODE\r\n`;
  }
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  return `#!/bin/sh\n${WRAPPER_MARKER}\nexec ${quote(process.execPath)} ${quote(BIN_SCRIPT)} "$@"\n`;
}

async function inspectCommandTarget(filePath) {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.size > 16384) return { exists: true, isOurs: false };
    const content = await fs.readFile(filePath, 'utf8');
    const isOurs = content.replace(/^\uFEFF/, '').split(/\r?\n/).slice(0, 2)
      .some(line => line === WRAPPER_MARKER || line === ':: ' + WRAPPER_MARKER);
    return { exists: true, isOurs };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, isOurs: false };
    throw error;
  }
}

async function writeWrappers(dir, name) {
  const files = wrapperNames(name).map(file => path.join(dir, file));
  const existing = await Promise.all(files.map(inspectCommandTarget));
  if (existing.some(file => file.exists && !file.isOurs)) return null;
  for (const [index, file] of files.entries()) {
    const content = wrapperSource(file);
    const options = { flag: 'wx', mode: 0o755 };
    if (!existing[index].exists) {
      await fs.writeFile(file, content, options);
    } else {
      const staged = file + '.' + randomUUID();
      await fs.writeFile(staged, content, options);
      try { await fs.rename(staged, file); }
      finally { await fs.rm(staged, { force: true }); }
    }
  }
  return files[0];
}

/**
 * Check whether `godmode` (and optional `gm`) CLI wrappers are installed on PATH.
 */
export async function getCliInstallStatus({ binDir } = {}) {
  const dirs = binDir ? [path.resolve(binDir)] : defaultPreferredBinDirs();
  let installedPath = null;
  let gmInstalledPath = null;
  let gmConflict = null;
  let targetDir = dirs[dirs.length - 1];

  for (const dir of dirs) {
    if (await isDirWritable(dir)) {
      targetDir = dir;
      break;
    }
  }

  for (const dir of dirs) {
    const gmMain = await inspectCommandTarget(path.join(dir, commandName('godmode')));
    if (gmMain.exists && gmMain.isOurs && !installedPath) installedPath = path.join(dir, commandName('godmode'));
    const gmShort = await inspectCommandTarget(path.join(dir, commandName('gm')));
    if (gmShort.exists) {
      if (gmShort.isOurs && !gmInstalledPath) gmInstalledPath = path.join(dir, commandName('gm'));
      else if (!gmShort.isOurs && !gmConflict) gmConflict = path.join(dir, commandName('gm'));
    }
  }

  return {
    installed: Boolean(installedPath),
    commandPath: installedPath,
    gmInstalled: Boolean(gmInstalledPath),
    gmPath: gmInstalledPath,
    gmConflict,
    targetDir,
    inPath: isPathOnEnvPath(installedPath ? path.dirname(installedPath) : targetDir),
    nodePath: process.execPath,
    scriptPath: BIN_SCRIPT,
    available: await fs.stat(BIN_SCRIPT).then(st => st.isFile(), () => false),
  };
}

/**
 * Install the `godmode` (and optional `gm`) CLI wrapper into a writable bin directory.
 * Uses the app's own Node 22 binary (`process.execPath`) so it works with zero global Node deps.
 */
export async function installCliToPath({ aliasGm = false, binDir } = {}) {
  const status = await getCliInstallStatus({ binDir });
  if (!status.available) throw new Error('The godmode CLI entry point is missing.');
  const dir = status.targetDir;
  await fs.mkdir(dir, { recursive: true, mode: 0o755 });
  const mainPath = await writeWrappers(dir, 'godmode');
  if (!mainPath) throw new Error(`Refusing to overwrite an existing godmode command in ${dir}`);
  const gmPath = aliasGm && !status.gmConflict ? await writeWrappers(dir, 'gm') : null;
  const gmSkippedReason = aliasGm && !gmPath ? 'Skipped gm because another command already exists.' : null;
  return {
    installed: true,
    commandPath: mainPath,
    gmPath,
    gmSkippedReason,
    inPath: isPathOnEnvPath(dir),
    pathHint: isPathOnEnvPath(dir) ? null : windows ? `Add ${dir} to your Windows user PATH.` : `Add \`export PATH="${dir}:$PATH"\` to your ~/.zshrc or ~/.bashrc`,
  };
}

/**
 * Remove our installed `godmode` (and `gm` if ours) CLI wrappers.
 */
export async function uninstallCliFromPath({ binDir } = {}) {
  const dirs = binDir ? [path.resolve(binDir)] : defaultPreferredBinDirs();
  const removed = [];
  for (const dir of dirs) {
    for (const name of ['godmode', 'gm'].flatMap(wrapperNames)) {
      const full = path.join(dir, name);
      const info = await inspectCommandTarget(full);
      if (info.exists && info.isOurs) {
        await fs.unlink(full);
        removed.push(full);
      }
    }
  }
  return { removed };
}

/**
 * Minimal HTTP client for talking to a live local G0DM0D3.app daemon.
 */
export function createDaemonClient({ baseUrl, token, fetchImpl = globalThis.fetch }) {
  const headers = (extra = {}) => ({
    Authorization: `Bearer ${token}`,
    'X-G0D-Request': '1',
    'Content-Type': 'application/json',
    ...extra,
  });
  async function request(urlPath, opts = {}) {
    const res = await fetchImpl(`${baseUrl}${urlPath}`, {
      ...opts,
      headers: headers(opts.headers),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
      throw new Error(json?.error || json?.message || `Daemon request failed (${res.status}): ${urlPath}`);
    }
    return json;
  }
  return {
    baseUrl,
    getState: () => request('/api/state'),
    listTasks: async () => (await request('/api/state'))?.tasks || [],
    createTask: (body) => request('/api/tasks', { method: 'POST', body: JSON.stringify(body) }),
    sendMessage: (taskId, body) => request(`/api/tasks/${encodeURIComponent(taskId)}/messages`, { method: 'POST', body: JSON.stringify(body) }),
    getTask: (taskId) => request(`/api/tasks/${encodeURIComponent(taskId)}`),
    getEvents: (taskId) => request(`/api/tasks/${encodeURIComponent(taskId)}/events`),
    resolveApproval: (taskId, body) => request(`/api/tasks/${encodeURIComponent(taskId)}/approval`, { method: 'POST', body: JSON.stringify(body) }),
    startAutopilot: async (taskId, body) => {
      const started = await request(`/api/tasks/${encodeURIComponent(taskId)}/autopilot`, { method: 'POST', body: JSON.stringify(body) });
      if (started?.task?.status === 'queued') await request(`/api/tasks/${encodeURIComponent(taskId)}/run`, { method: 'POST', body: '{}' });
      return started?.autopilot ?? started;
    },
    resume: async (taskId, policy) => {
      if (policy && Object.keys(policy).length) await request(`/api/tasks/${encodeURIComponent(taskId)}/policy`, { method: 'PATCH', body: JSON.stringify(policy) });
      return request(`/api/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST', body: '{}' });
    },
  };
}
