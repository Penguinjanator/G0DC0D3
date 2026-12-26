// @ts-check
import { checkTargetScope, networkLocked } from './privacy.mjs';
import { McpSession, attachHttp, attachStdio, isLoopbackUrl, mcpError, parseMcpUrl } from './mcp-session.mjs';
import path from 'node:path';
import os from 'node:os';
import { withTaskProcess, shellQuote } from './runner.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { promises as fs, lstatSync, readFileSync } from 'node:fs';

/**
 * @typedef {Object} McpCatalogEntry
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {'files'|'dev'|'data'|'web'|'reasoning'} category
 * @property {string} command
 * @property {string[]} args
 * @property {string[]} envKeys
 * @property {boolean} localOnlySafe
 */

/**
 * @typedef {Object} McpServerConfig
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {string} [url] Streamable HTTP endpoint; replaces command and args.
 * @property {Record<string, string>} [headers] Values refer to env names, e.g. "Bearer ${MCP_TOKEN}".
 * @property {Record<string, string>} [env]
 * @property {boolean} [enabled]
 * @property {string} [source]
 * @property {string} [description]
 * @property {string} [addedAt]
 * @property {string[]} [envKeys]
 * @property {string} [credentialRef]
 * @property {string} [credentialStorage]
 * @property {boolean} [needsCredentials]
 */

/** @type {readonly McpCatalogEntry[]} */
export const MCP_CATALOG = Object.freeze([
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Scoped local file read/write/search via the official MCP filesystem server.',
    category: 'files',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'git',
    name: 'Git',
    description: 'Inspect git status, diffs, commits, branches, and blame across local repos.',
    category: 'dev',
    command: 'uvx',
    args: ['mcp-server-git'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Manage issues, pull requests, branches, code search, and GitHub Actions.',
    category: 'dev',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    localOnlySafe: false,
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Query, inspect schemas, and analyze local SQLite databases.',
    category: 'data',
    command: 'uvx',
    args: ['mcp-server-sqlite', '--db-path', './data.db'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Read-only schema inspection and SQL queries against a PostgreSQL instance.',
    category: 'data',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/mydb'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'memory',
    name: 'Knowledge Graph Memory',
    description: 'Persistent entity/relation knowledge graph stored locally.',
    category: 'reasoning',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    description: 'Structured multi-step problem decomposition and revision tool.',
    category: 'reasoning',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'fetch',
    name: 'Web Fetch',
    description: 'Fetch and convert web pages to clean markdown for research.',
    category: 'web',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    envKeys: [],
    localOnlySafe: false,
  },
  {
    id: 'playwright',
    name: 'Playwright Browser',
    description: 'Drive headless or visible browsers with accessibility snapshots & clicks.',
    category: 'web',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    envKeys: [],
    localOnlySafe: false,
  },
  {
    id: 'context7',
    name: 'Context7 Docs',
    description: 'Pull up-to-date library documentation and code examples on demand.',
    category: 'dev',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    envKeys: [],
    localOnlySafe: false,
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Web and local search powered by the Brave Search API.',
    category: 'web',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    envKeys: ['BRAVE_API_KEY'],
    localOnlySafe: false,
  },
]);

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const ALLOWED_COMMANDS = new Set(['npx', 'uvx', 'node', 'python', 'python3', 'deno', 'bun', 'docker']);
const BLOCKED_MCP_ENV_KEYS = new Set(['PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS', 'PYTHONSTARTUP', 'PYTHONPATH', 'IFS']);

function normalizeMcpCommandBase(command) {
  const base = path.basename(String(command || '').trim());
  return process.platform === 'win32' ? base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() : base;
}

function isAllowedMcpCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd || /[\r\n\0]/.test(cmd)) return false;
  if (cmd === process.execPath) return true;
  if (cmd.includes('/') || cmd.includes('\\')) return false;
  return ALLOWED_COMMANDS.has(normalizeMcpCommandBase(cmd));
}

/** @param {McpServerConfig} server */
export function isMcpServerLocalOnlySafe(server) {
  if (server?.url) {
    try { return isLoopbackUrl(parseMcpUrl(server.url)); } catch { return false; }
  }
  const cmd = String(server?.command || '').trim();
  if (!isAllowedMcpCommand(cmd)) return false;
  const baseCmd = normalizeMcpCommandBase(cmd);
  if (baseCmd !== 'node' && baseCmd !== 'python' && baseCmd !== 'python3') return false;
  const catalogMatch = MCP_CATALOG.find(c => c.id === server?.name);
  if (catalogMatch) return catalogMatch.localOnlySafe === true;
  return true;
}

const ACTIVE_MCP_PIDS = new Set();
const CLOSED_MCP_CHILDREN = new WeakSet();
let mcpExitReaperRegistered = false;
function trackMcpChild(child) {
  if (!child?.pid) return;
  if (!mcpExitReaperRegistered) {
    mcpExitReaperRegistered = true;
    process.once('exit', () => {
      for (const pid of ACTIVE_MCP_PIDS) {
        try {
          if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
          else process.kill(pid, 'SIGKILL');
        } catch {}
      }
      ACTIVE_MCP_PIDS.clear();
    });
  }
  ACTIVE_MCP_PIDS.add(child.pid);
  child.once('close', () => { CLOSED_MCP_CHILDREN.add(child); });
}

/** @param {any} child */
async function killChildGroup(child) {
  const pid = child?.pid;
  const isWin = process.platform === 'win32';
  const kill = signal => {
    try {
      if (Number.isInteger(pid) && !isWin) process.kill(-pid, signal);
      else child?.kill(signal);
    } catch {}
  };
  if (!Number.isInteger(pid) || CLOSED_MCP_CHILDREN.has(child)) {
    kill('SIGKILL'); ACTIVE_MCP_PIDS.delete(pid); return;
  }
  await new Promise(resolve => {
    const finish = () => {
      clearTimeout(force); clearTimeout(limit);
      child.removeListener('close', finish);
      // A leader exiting is not evidence that its descendants have exited.
      if (!isWin || (child.exitCode === null && child.signalCode === null)) {
        kill('SIGKILL');
      }
      ACTIVE_MCP_PIDS.delete(pid);
      resolve(undefined);
    };
    // On Windows, child.kill('SIGTERM') invokes TerminateProcess immediately, which would
    // bypass g0d-win-sandbox.exe finally cleanup (ACLs, placeholders, AppContainer profile).
    // Closing stdin first signals pipe-cancel-on-eof for clean JobObject + ACL teardown.
    const force = setTimeout(() => kill('SIGKILL'), isWin ? 1500 : 400);
    const limit = setTimeout(() => {
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      finish();
    }, isWin ? 2500 : 1000);
    child.once('close', finish);
    try { child.stdin?.end?.(); } catch {}
    if (!isWin) kill('SIGTERM');
  });
}

/** All MCP launches, including discovery, use the task runner's filesystem,
 * environment and egress policy. Settings discovery gets an empty workspace.
 * File arguments grant only that file as runtime code; directory arguments do
 * not grant access. Workspace authority comes exclusively from the task.
 */
async function withMcpProcess(server, { task = null, writablePaths = [], privacy = null, signal = null, timeoutMs = 15000, discovery = false }, run) {
  if (server.needsCredentials) throw Object.assign(new Error('Reconnect this MCP server in Settings to restore its credentials.'), { code: 'MCP_CREDENTIALS_UNAVAILABLE' });
  let temporaryWorkspace;
  const readOnly = discovery && Boolean(task);
  try {
    if (!task) {
      const workspace = writablePaths[0] || (temporaryWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-mcp-probe-')));
      task = { workspace: await fs.realpath(workspace), execution: { enabled: true, network: !networkLocked(privacy) }, extraDirectories: [] };
      for (const extra of writablePaths.slice(1)) {
        const canonical = await fs.realpath(extra);
        const st = await fs.stat(canonical);
        task.extraDirectories.push({ path: canonical, access: 'rw', identity: { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs } });
      }
    }
    const args = await Promise.all((Array.isArray(server.args) ? server.args : []).map(async arg => {
      if (typeof arg !== 'string' || !path.isAbsolute(arg)) return arg;
      try { return await fs.realpath(arg); } catch { return arg; }
    }));
    const readFiles = [];
    for (const candidate of [server.command, ...args]) {
      if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
      try { if ((await fs.stat(candidate)).isFile()) readFiles.push(candidate); } catch {}
    }
    return await withTaskProcess(
      { ...task, execution: { ...task.execution, enabled: true } },
      { command: 'exec ' + [server.command, ...args].map(shellQuote).join(' '), timeoutMs: Math.max(1000, Math.min(60000, timeoutMs)) },
      { privacy, signal, readFiles, processEnv: server.env || {}, authenticateGh: false, readOnly, directExe: server.command, directArgs: args },
      run,
    );
  } finally {
    if (temporaryWorkspace) await fs.rm(temporaryWorkspace, { recursive: true, force: true });
  }
}

/**
 * Bound an MCP tool's inputSchema so prompt context stays compact and safe.
 * @param {any} rawSchema
 */
function boundMcpInputSchema(rawSchema) {
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return { type: 'object', properties: {} };
  }
  try {
    const json = JSON.stringify(rawSchema);
    if (json.length <= 2400) return JSON.parse(json);
    return {
      type: typeof rawSchema.type === 'string' ? rawSchema.type : 'object',
      ...(rawSchema.properties && typeof rawSchema.properties === 'object' ? { properties: Object.fromEntries(Object.entries(rawSchema.properties).slice(0, 16)) } : {}),
      ...(Array.isArray(rawSchema.required) ? { required: rawSchema.required.slice(0, 16) } : {}),
    };
  } catch {
    return { type: 'object', properties: {} };
  }
}

/**
 * @param {unknown} input
 * @returns {Record<string, string>}
 */
export function sanitizeMcpEnv(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return Object.fromEntries(Object.entries(input)
    .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && !BLOCKED_MCP_ENV_KEYS.has(key.toUpperCase()) && !String(value ?? '').includes('\0'))
    .map(([key, value]) => [key, String(value ?? '')]));
}

const HEADER_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g;
const RESERVED_HEADERS = /^(?:host|content-length|content-type|accept|connection|transfer-encoding|cookie|mcp-.*)$/i;
/**
 * Headers hold references, never secrets, so configuration files stay safe to read.
 * @param {unknown} input @returns {Record<string, string>}
 */
export function sanitizeMcpHeaders(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(input).slice(0, 12)) {
    const text = String(value ?? '');
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || RESERVED_HEADERS.test(name) || /[\r\n\0]/.test(text) || text.length > 500) throw Object.assign(new Error(`Header "${name.slice(0, 64)}" is not allowed.`), { status: 400, code: 'INVALID_MCP_HEADERS' });
    if (!text.match(HEADER_REFERENCE)) throw Object.assign(new Error(`Header "${name}" must refer to a saved credential, for example Bearer \${MCP_TOKEN}.`), { status: 400, code: 'INVALID_MCP_HEADERS' });
    out[name] = text;
  }
  return out;
}
/** @param {McpServerConfig} server @returns {Record<string, string>} */
function resolveMcpHeaders(server) {
  return Object.fromEntries(Object.entries(server.headers || {}).map(([name, value]) => [name, value.replace(HEADER_REFERENCE, (_, key) => {
    const secret = server.env?.[key];
    if (!secret) throw mcpError('MCP_CREDENTIALS_UNAVAILABLE', 'Reconnect this MCP server in Settings to restore its credentials.');
    return secret;
  })]));
}

/** @param {string} name @returns {string} */
export function sanitizeMcpName(name) {
  const clean = String(name || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!clean || RESERVED_KEYS.has(clean)) {
    throw Object.assign(new Error('Invalid MCP server name.'), { status: 400, code: 'INVALID_MCP_NAME' });
  }
  return clean;
}

/**
 * Fast synchronous check for whether any enabled MCP server is configured in `dataDir`.
 * Used by Runtime/context-builder to prune `mcp.list`/`mcp.call` schemas when 0 servers exist.
 * @param {string | null | undefined} dataDir
 * @returns {boolean}
 */
export function hasEnabledMcpServersSync(dataDir) {
  if (!dataDir) return false;
  const filePath = path.join(dataDir, 'mcp-servers.json');
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const map = raw?.mcpServers;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
    return Object.values(map).some((/** @type {any} */ s) => s && typeof s === 'object' && s.enabled !== false && [s.command, s.url].some(value => typeof value === 'string' && value.trim()));
  } catch {
    return false;
  }
}

/** A hand-edited file must not stop every other server from loading. @param {unknown} input */
function safeHeaders(input) { try { return sanitizeMcpHeaders(input); } catch { return {}; } }

/**
 * @param {string} dataDir
 * @returns {Promise<Record<string, McpServerConfig>>}
 */
export async function loadMcpServers(dataDir) {
  const filePath = path.join(dataDir, 'mcp-servers.json');
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) return Object.create(null);
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
    const map = raw?.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
      ? raw.mcpServers
      : {};
    /** @type {Record<string, McpServerConfig>} */
    const out = Object.create(null);
    for (const [k, v] of Object.entries(map)) {
      if (RESERVED_KEYS.has(k) || !v || typeof v !== 'object') continue;
      out[k] = {
        name: k,
        command: String(v.command || ''),
        args: Array.isArray(v.args) ? v.args.map(String) : [],
        ...(typeof v.url === 'string' && v.url ? { url: v.url, headers: safeHeaders(v.headers) } : {}),
        env: sanitizeMcpEnv(v.env),
        envKeys: Array.isArray(v.envKeys) ? v.envKeys.filter(k => typeof k === 'string') : [],
        credentialRef: /^mcp_[a-f0-9]{32}$/.test(v.credentialRef) ? v.credentialRef : undefined,
        credentialStorage: typeof v.credentialStorage === 'string' ? v.credentialStorage : 'none',
        enabled: v.enabled !== false,
        source: String(v.source || 'manual'),
        description: String(v.description || ''),
        addedAt: String(v.addedAt || ''),
      };
    }
    return out;
  } catch {
    return Object.create(null);
  }
}

/**
 * @param {string} dataDir
 * @param {Record<string, McpServerConfig>} servers
 */
export async function persistMcpServers(dataDir, servers, { allowLegacy = false } = {}) {
  if (Object.values(servers).some(s => Object.keys(s.env || {}).length && !(allowLegacy && s.credentialStorage === 'legacy-file'))) {
    throw Object.assign(new Error('Use the MCP credential manager to save environment values.'), { code: 'MCP_CREDENTIAL_STORE_REQUIRED' });
  }
  await fs.mkdir(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'mcp-servers.json');
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) throw Object.assign(new Error('Refusing to overwrite symlinked mcp-servers.json'), { status: 400 });
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
  }
  const tmpPath = path.join(dataDir, `.mcp-servers.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.writeFile(tmpPath, JSON.stringify({ mcpServers: servers }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmpPath, filePath);
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * Strip secret env values before returning MCP server records over HTTP API.
 * @param {McpServerConfig} server
 */
export function redactMcpServerForApi(server) {
  return {
    name: server.name,
    command: server.command,
    args: Array.isArray(server.args) ? [...server.args] : [],
    ...(server.url ? { url: server.url.replace(/\?.*$/, '?…'), headerNames: Object.keys(server.headers || {}) } : {}),
    envKeys: [...new Set([...(server.envKeys || []), ...Object.keys(server.env || {})])],
    credentialStorage: server.credentialStorage || 'none',
    needsCredentials: Boolean(server.needsCredentials),
    enabled: server.enabled !== false,
    source: server.source || 'manual',
    description: server.description || '',
    addedAt: server.addedAt || '',
  };
}

/**
 * @param {string} dataDir
 * @param {{ id?: string, name?: string, command?: string, url?: string, headers?: Record<string, string>, args?: string[], env?: Record<string, string>, enabled?: boolean, source?: string, description?: string }} input
 * @returns {Promise<McpServerConfig>}
 */
export async function upsertMcpServer(dataDir, input, registry = null) {
  const catalogEntry = input?.id ? MCP_CATALOG.find(c => c.id === input.id) : null;
  const name = sanitizeMcpName(input?.name || catalogEntry?.id || '');
  const command = String(input?.command || catalogEntry?.command || '').trim();
  const baseCmd = path.basename(command);
  const url = input?.url ? parseMcpUrl(input.url).href : '';
  const headers = url ? sanitizeMcpHeaders(input?.headers) : {};
  if (url && (input?.command || catalogEntry)) throw Object.assign(new Error('Choose a URL or a command, not both.'), { status: 400, code: 'INVALID_MCP_COMMAND' });
  if (!url && !isAllowedMcpCommand(command)) {
    throw Object.assign(new Error(`Unsupported MCP server command "${baseCmd || command}". Allowed: ${[...ALLOWED_COMMANDS].join(', ')}.`), { status: 400, code: 'INVALID_MCP_COMMAND' });
  }
  const args = Array.isArray(input?.args)
    ? input.args.map(a => String(a)).slice(0, 40)
    : (catalogEntry ? [...catalogEntry.args] : []);
  if (args.some(a => a.includes('\0'))) {
    throw Object.assign(new Error('MCP server arguments must not contain NUL bytes.'), { status: 400, code: 'INVALID_MCP_ARGS' });
  }
  const env = sanitizeMcpEnv(input?.env);
  const servers = await (registry ? registry.load() : loadMcpServers(dataDir));
  /** @type {McpServerConfig} */
  const record = {
    name,
    command,
    args: url ? [] : args,
    ...(url ? { url, headers } : {}),
    env,
    enabled: input?.enabled !== false,
    source: String(input?.source || (catalogEntry ? 'registry' : 'manual')),
    description: String(input?.description || catalogEntry?.description || ''),
    addedAt: servers[name]?.addedAt || new Date().toISOString(),
  };
  servers[name] = record;
  await (registry ? registry.persist(servers) : persistMcpServers(dataDir, servers));
  return record;
}

/**
 * @param {string} dataDir
 * @param {string} rawName
 * @param {{ enabled?: boolean, args?: string[], env?: Record<string, string> }} patch
 * @returns {Promise<McpServerConfig>}
 */
export async function updateMcpServer(dataDir, rawName, patch = {}, registry = null) {
  const name = sanitizeMcpName(rawName);
  const servers = await (registry ? registry.load() : loadMcpServers(dataDir));
  const existing = servers[name];
  if (!existing) throw Object.assign(new Error(`MCP server "${name}" not found.`), { status: 404, code: 'MCP_NOT_FOUND' });
  if (typeof patch.enabled === 'boolean') existing.enabled = patch.enabled;
  if (Array.isArray(patch.args)) existing.args = patch.args.map(String).slice(0, 40);
  if (existing.args.some(a => a.includes('\0'))) throw Object.assign(new Error('MCP arguments must not contain NUL bytes.'), { status: 400, code: 'INVALID_MCP_ARGS' });
  if (patch.env && typeof patch.env === 'object' && !Array.isArray(patch.env)) {
    existing.env = sanitizeMcpEnv(patch.env);
    existing.envKeys = Object.keys(existing.env);
    existing.credentialRef = undefined;
    existing.credentialStorage = 'none';
    existing.needsCredentials = false;
  }
  servers[name] = existing;
  await (registry ? registry.persist(servers) : persistMcpServers(dataDir, servers));
  return existing;
}

/**
 * @param {string} dataDir
 * @param {string} rawName
 * @returns {Promise<{ deleted: boolean, name: string }>}
 */
export async function deleteMcpServer(dataDir, rawName, registry = null) {
  const name = sanitizeMcpName(rawName);
  const servers = await (registry ? registry.load() : loadMcpServers(dataDir));
  if (!servers[name]) return { deleted: false, name };
  delete servers[name];
  await (registry ? registry.persist(servers) : persistMcpServers(dataDir, servers));
  return { deleted: true, name };
}

/**
 * @typedef {{ task?: any, taskId?: string, writablePaths?: string[], privacy?: any, getPrivacy?: any, policySignal?: AbortSignal | null,
 *   onOutbound?: (entry: any) => void, signal?: AbortSignal | null, timeoutMs?: number, discovery?: boolean, extraSecrets?: Iterable<string> }} McpOptions
 */

/** @param {McpServerConfig} server @param {any} privacy */
export function assertMcpAllowed(server, privacy) {
  if (!server.url) {
    const baseCmd = normalizeMcpCommandBase(server?.command);
    if (!baseCmd || !ALLOWED_COMMANDS.has(baseCmd)) throw mcpError('MCP_INVALID_COMMAND', `Unsupported MCP command "${baseCmd || server?.command}".`);
  } else {
    const scope = checkTargetScope(server.url, privacy || undefined);
    if (!scope.allowed) throw mcpError(String(scope.code), String(scope.message));
  }
  if (networkLocked(privacy) && !isMcpServerLocalOnlySafe(server)) throw mcpError('LOCAL_ONLY_BLOCKED', `Blocked by Local-Only Airgap: MCP server "${server?.name || server.command}" is not verified local-only safe.`);
}

/**
 * Open and initialize one connection. The caller owns it and must close it.
 * @param {McpServerConfig} server @param {McpOptions} [options]
 */
async function openMcpSession(server, options = {}, onLocalStart = () => {}) {
  const { privacy = null, getPrivacy = () => privacy, policySignal = null, signal = null, timeoutMs = 15000 } = options;
  assertMcpAllowed(server, privacy);
  if (server.needsCredentials) throw mcpError('MCP_CREDENTIALS_UNAVAILABLE', 'Reconnect this MCP server in Settings to restore its credentials.');
  const session = new McpSession(server.name);
  if (server.url) {
    const url = parseMcpUrl(server.url);
    // Re-read policy for every message: settings may tighten while a session is open.
    attachHttp(session, { url, headers: resolveMcpHeaders(server), signal: policySignal, assertAllowed: () => assertMcpAllowed(server, getPrivacy()) });
    options.onOutbound?.({ providerId: `mcp:${server.name}`, host: url.host, protocol: 'mcp-http', zdrClass: 'mcp', zdrFlags: [], secretsRedacted: 0, blocked: false, ...(options.taskId ? { taskId: options.taskId } : {}) });
  } else {
    await new Promise((resolve, reject) => {
      // Sandbox resources are held until the child exits, however long that is.
      const finished = withMcpProcess(server, options, (executable, args, launch) => new Promise((release, refuse) => {
        let child;
        try {
          child = spawn(executable, args, { cwd: launch.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: launch.env, detached: process.platform !== 'win32' });
        } catch (cause) { refuse(mcpError('MCP_SPAWN_ERROR', /** @type {Error} */ (cause)?.message || 'MCP spawn failed.')); return; }
        trackMcpChild(child);
        attachStdio(session, child, async () => { await killChildGroup(child); release(undefined); });
        const { transport } = session;
        if (transport) session.transport = { send: transport.send, close: async () => { await transport.close(); await finished.catch(() => {}); } };
        resolve(undefined);
      }));
      finished.catch(reject);
    });
    onLocalStart();
    policySignal?.addEventListener('abort', () => { void session.close(); }, { once: true });
    if (policySignal?.aborted) await session.close();
  }
  try {
    await session.initialize({ timeoutMs, signal });
    return session;
  } catch (cause) {
    await session.close();
    const failure = /** @type {any} */ (cause);
    if (failure.code === 'MCP_REMOTE_ERROR') throw mcpError('MCP_INIT_ERROR', failure.message);
    if (failure.code === 'MCP_TIMEOUT') throw mcpError('MCP_TIMEOUT', 'Timed out waiting for MCP initialize response. A cold package download can take longer; try again.');
    throw failure;
  }
}

/** @param {any} cause */
const failureOf = cause => ({ ok: false, error: {
  code: cause?.code === 'MCP_REMOTE_ERROR' ? 'MCP_TOOL_ERROR' : cause?.code || 'MCP_SANDBOX_ERROR',
  message: cause?.message || 'MCP sandbox failed.',
} });

/**
 * Connect, list what the server offers, and disconnect.
 * @param {McpServerConfig} server
 * @param {number} [timeoutMs]
 * @param {McpOptions} [opts]
 * @returns {Promise<{ ok: boolean, serverInfo: any, toolCount: number, tools: string[], toolSchemas: Array<{ name: string, description: string, inputSchema: any }>, resources?: Array<{ uri: string, name: string }>, prompts?: string[], error?: string }>}
 */
export async function probeMcpServer(server, timeoutMs = 15000, opts = {}) {
  let session = null, serverInfo = null;
  const budget = Math.max(500, Math.min(15000, timeoutMs));
  let deadline = Date.now() + budget;
  const left = () => ({ timeoutMs: Math.max(1, deadline - Date.now()), signal: opts.signal || null });
  try {
    // Local sandbox setup has its own timeout. Start the shared RPC budget at launch.
    session = await openMcpSession(server, { ...opts, ...left(), discovery: true }, () => { deadline = Date.now() + budget; });
    serverInfo = session.serverInfo;
    const list = await session.listTools(left());
    const optional = async (/** @type {string} */ capability, /** @type {string} */ method) => {
      if (!session?.capabilities[capability]) return [];
      return session.listAll(method, capability, left()).catch(() => []); // Extras never fail a working server.
    };
    const resources = await optional('resources', 'resources/list'), prompts = await optional('prompts', 'prompts/list');
    const toolSchemas = list.slice(0, 120).map(tool => ({
      name: String(tool.name).trim().slice(0, 160),
      description: String(tool.description || '').trim().slice(0, 400),
      inputSchema: boundMcpInputSchema(tool.inputSchema),
    }));
    return {
      ok: true, serverInfo, toolCount: list.length, tools: toolSchemas.map(tool => tool.name), toolSchemas,
      ...(resources.length ? { resources: resources.filter(item => typeof item?.uri === 'string').slice(0, 40).map(item => ({ uri: item.uri.slice(0, 500), name: String(item.name || '').slice(0, 120) })) } : {}),
      ...(prompts.length ? { prompts: prompts.map(item => String(item?.name || '').slice(0, 120)).filter(Boolean).slice(0, 40) } : {}),
    };
  } catch (cause) {
    const failure = /** @type {any} */ (cause);
    const error = failure?.code === 'MCP_CANCELLED' ? 'MCP discovery cancelled.'
      : failure?.code === 'MCP_TIMEOUT' && serverInfo ? 'Timed out waiting for MCP tools/list response.' : failure?.message || 'MCP sandbox failed.';
    return { ok: false, serverInfo, toolCount: 0, tools: [], toolSchemas: [], error };
  } finally { await session?.close(); }
}

/**
 * One call on its own connection. Tasks use McpPool so servers keep their state.
 * @param {McpServerConfig} server
 * @param {string} toolName
 * @param {Record<string, any>} [toolArgs]
 * @param {McpOptions} [opts]
 * @returns {Promise<{ ok: boolean, content?: string, images?: Array<{ dataUrl: string, mediaType: string }>, isError?: boolean, truncated?: boolean, error?: { code: string, message: string } }>}
 */
export async function callMcpServerTool(server, toolName, toolArgs = {}, opts = {}) {
  const pool = new McpPool();
  try { return await pool.call(server, toolName, toolArgs, opts); } finally { await pool.closeAll(); }
}

const IDLE_MS = 5 * 60 * 1000, MAX_SESSIONS = 8;
// After these, the connection's state is unknown. A fresh one is safer.
const POISONED = new Set(['MCP_TIMEOUT', 'MCP_CANCELLED', 'MCP_STDOUT_OVERFLOW', 'MCP_BAD_RESPONSE']);

/**
 * Keeps one connection per task and server, so browsers stay open and
 * in-memory state survives between calls. A session never outlives the access
 * it was opened with: any change to folders, network, credentials or
 * configuration opens a new one, and privacy changes close them all.
 */
/** Stop waiting when this caller is cancelled. @param {Promise<any>} work @param {AbortSignal | null | undefined} signal */
async function untilAborted(work, signal) {
  if (!signal) return work;
  let onAbort = () => {};
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(mcpError('MCP_CANCELLED', 'MCP request cancelled.'));
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
}

export class McpPool {
  constructor({ idleMs = IDLE_MS, maxSessions = MAX_SESSIONS } = {}) {
    this.idleMs = idleMs;
    this.maxSessions = maxSessions;
    /** @type {Map<string, any>} One entry per task, server and access; stored before it opens so parallel calls share it. */
    this.entries = new Map();
  }
  /** @param {McpServerConfig} server @param {McpOptions} options */
  static fingerprint(server, { task = null, writablePaths = [], privacy = null }) {
    return createHash('sha256').update(JSON.stringify([
      server.command, server.args, server.url, server.headers, server.env, networkLocked(privacy), writablePaths,
      task && [task.workspace, task.workspaceMode, task.workspaceIdentity, task.planMode, task.execution, task.extraDirectories],
    ])).digest('hex');
  }
  /**
   * @param {McpServerConfig} server @param {string} toolName @param {any} [toolArgs] @param {McpOptions} [options]
   * @returns {Promise<any>}
   */
  async call(server, toolName, toolArgs = {}, options = {}) {
    const timeoutMs = Math.max(1000, Math.min(60000, options.timeoutMs || 15000));
    try {
      if (!toolName || typeof toolName !== 'string' || toolName.length > 160) throw mcpError('INVALID_TOOL', 'MCP toolName must be a nonempty string.');
      assertMcpAllowed(server, options.privacy);
      if (options.signal?.aborted) throw mcpError('MCP_CANCELLED', 'MCP tool call cancelled before dispatch.');
      if (server.url) {
        const body = JSON.stringify(toolArgs ?? {}), own = new Set(Object.values(server.env || {}));
        for (const secret of options.extraSecrets || []) {
          if (typeof secret === 'string' && secret.length >= 8 && !own.has(secret) && body.includes(secret)) throw mcpError('MCP_SECRET_BLOCKED', 'Blocked: these arguments contain a saved credential that does not belong to this MCP server.');
        }
      }
      for (let attempt = 0; ; attempt++) {
        const entry = await this.acquire(server, { ...options, timeoutMs });
        try {
          return await entry.session.call(toolName, toolArgs, { timeoutMs, signal: options.signal || null });
        } catch (cause) {
          const code = /** @type {any} */ (cause)?.code;
          if (POISONED.has(code) || entry.session.closed) await this.drop(entry);
          // Only a refusal that proves the call never ran may be sent again.
          if (code === 'MCP_SESSION_EXPIRED' && attempt === 0) continue;
          throw cause;
        } finally { this.release(entry); }
      }
    } catch (cause) { return failureOf(cause); }
  }
  /** The caller owns one `busy` count and must release it. @param {McpServerConfig} server @param {McpOptions} options */
  async acquire(server, options) {
    const taskId = options.taskId || options.task?.id || '', fingerprint = McpPool.fingerprint(server, options);
    const key = `${taskId}\0${server.name}\0${fingerprint}`;
    // Access or settings changed: end the old connection, or let its running call finish first.
    for (const old of [...this.entries.values()]) if (old.taskId === taskId && old.name === server.name && old.key !== key) {
      if (old.busy) old.stale = true; else await this.drop(old);
    }
    let entry = this.entries.get(key);
    if (entry && !entry.closing && !entry.session?.closed) {
      clearTimeout(entry.timer);
      entry.stale = false;
      this.entries.delete(key); this.entries.set(key, entry); // Most recently used goes last.
    } else {
      // A policy abort marks the session closed before its sandbox releases the workspace.
      if (entry) { await this.drop(entry); return this.acquire(server, options); }
      if (this.entries.size >= this.maxSessions) {
        const idle = [...this.entries.values()].find(item => !item.busy);
        if (!idle) throw mcpError('MCP_BUSY', 'Too many MCP servers are in use. Try again when one finishes.');
        await this.drop(idle);
        return this.acquire(server, options);
      }
      // Opening belongs to the pool, not to whichever call came first: cancelling one call must not fail the others.
      const opening = new AbortController();
      entry = { key, taskId, name: server.name, busy: 0, stale: false, session: null, opening, timer: null };
      entry.ready = openMcpSession(server, { ...options, signal: opening.signal }).then(session => { entry.session = session; });
      entry.ready.catch(() => { if (this.entries.get(key) === entry) this.entries.delete(key); });
      this.entries.set(key, entry);
    }
    entry.busy++;
    try {
      await untilAborted(entry.ready, options.signal);
      return entry;
    } catch (cause) { this.release(entry); throw cause; }
  }
  /** @param {any} entry */
  release(entry) {
    entry.busy--;
    clearTimeout(entry.timer);
    if (entry.busy || entry.closing || this.entries.get(entry.key) !== entry) return;
    if (entry.stale) { void this.drop(entry); return; }
    entry.timer = setTimeout(() => { void this.drop(entry); }, this.idleMs);
    entry.timer.unref?.();
  }
  /** Also ends a connection that is still opening. @param {any} entry */
  drop(entry) {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    // Keep the slot until sandbox cleanup finishes. A reconnect must wait for
    // the old process to release its workspace, including Windows ACLs.
    entry.closing = entry.ready.catch(() => {}).then(() => entry.session?.close()).finally(() => {
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    });
    entry.opening.abort();
    return entry.closing;
  }
  /** @param {(entry: any) => boolean} matches */
  async closeWhere(matches) { await Promise.all([...this.entries.values()].filter(matches).map(entry => this.drop(entry))); }
  /** @param {string} taskId */
  closeTask(taskId) { return this.closeWhere(entry => entry.taskId === taskId); }
  /** @param {string} name */
  closeServer(name) { return this.closeWhere(entry => entry.name === name); }
  closeAll() { return this.closeWhere(() => true); }
}
