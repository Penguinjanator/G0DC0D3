import { setTimeout, clearTimeout, setInterval, clearInterval } from 'node:timers';
import { spawn, execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { promises as fs, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import {
  KEY_MAP, parseKeySpec, REVIEW_TARGET_SCRIPT, SNAPSHOT_SCRIPT, CONTAINMENT_INIT_SCRIPT, TARGET_POINT_SCRIPT,
  FOCUSED_FIELD_SCRIPT, GROUNDING_SCRIPT, SELECT_SCRIPT, SCROLL_SCRIPT, FOCUS_TARGET_SCRIPT, WAIT_MATCH_SCRIPT,
  FILE_INPUT_SCRIPT,
} from './browser-interaction.mjs';
import { networkLocked, DEFAULT_PRIVACY_SETTINGS, checkTargetScope } from './privacy.mjs';
import { isPrivateIp } from './network-addresses.mjs';
import { createExecutionProxy } from './execution-network.mjs';
import { discoverBrowserPageTarget } from './browser-startup.mjs';
import { killProcessTree, killProcessTreeSync } from './win-native.mjs';

const fault = (code, message) => Object.assign(new Error(message), { code });

// Chromium helpers can finish writing while the parent exits. Retry the
// whole profile, including when a recursive removal races a new child entry.
async function removeBrowserProfile(dir) {
  for (const delay of [0, 50, 150, 350, 700, 1000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try { await fs.rm(dir, { recursive: true, force: true }); } catch { /* verify below */ }
    try { await fs.lstat(dir); } catch (err) {
      if (err.code === 'ENOENT') return;
    }
  }
  throw fault('BROWSER_PROFILE_CLEANUP_FAILED', 'Browser stopped, but removal of its temporary profile could not be verified.');
}

function buildWindowsChromiumCandidates(env = process.env) {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
    path.join(local, 'Chromium', 'Application', 'chrome.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
}

const CHROMIUM_CANDIDATES = process.platform === 'win32'
  ? buildWindowsChromiumCandidates()
  : [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Arc.app/Contents/MacOS/Arc',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/local/bin/chromium',
    ];

const IDLE_TTL_MS = 45 * 60 * 1000;
const MAX_CONSOLE_LOG = 400;
const MAX_DEBUG_LOG = 120;
const MAX_NETWORK_LOG = 80;
const MAX_WAIT_MS = 30_000;
const MAX_EVAL_CHARS = 65536;
const FRAME_EMIT_INTERVAL_MS = 95;

// Track every Chromium child PID spawned by this Node process so an unexpected exit
// never leaves orphaned Chrome instances burning CPU/RAM in the background.
const ACTIVE_BROWSER_PIDS = new Set();
let exitReaperRegistered = false;
function registerBrowserExitReaper() {
  if (exitReaperRegistered) return;
  exitReaperRegistered = true;
  process.once('exit', () => {
    for (const pid of ACTIVE_BROWSER_PIDS) {
      killProcessTreeSync(pid);
    }
    ACTIVE_BROWSER_PIDS.clear();
  });
}

/**
 * Best-effort startup sweep for orphaned G0DM0D3 Chrome processes (ppid === 1)
 * left behind by a previously killed or crashed server. Never touches the user's
 * normal Chrome or any browser still owned by a live parent process.
 */
export function reapOrphanedBrowserProcesses() {
  if (process.platform === 'win32' || process.env.NODE_ENV === 'test') return;
  execFile('ps', ['-eo', 'pid=,ppid=,command='], { maxBuffer: 4 * 1024 * 1024, timeout: 4000 }, (err, stdout) => {
    if (err || !stdout) return;
    for (const line of String(stdout).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3];
      if (ppid !== 1 || !Number.isInteger(pid) || pid <= 1) continue;
      if (!cmd.includes('g0dc0d3-browser-')) continue;
      if (ACTIVE_BROWSER_PIDS.has(pid)) continue;
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  });
}

export const DEFAULT_BROWSER_SETTINGS = Object.freeze({
  visibleWindow: false,
  liveMirror: true,
  autoOpenMirror: true,
});

/**
 * @typedef {{ visibleWindow: boolean, liveMirror: boolean, autoOpenMirror: boolean }} BrowserSettings
 * @param {Partial<BrowserSettings>} input
 * @param {BrowserSettings} current
 */
export function normalizeBrowserSettings(input = {}, current = DEFAULT_BROWSER_SETTINGS) {
  const base = { ...DEFAULT_BROWSER_SETTINGS, ...(current && typeof current === 'object' ? current : {}) };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  return {
    visibleWindow: typeof input.visibleWindow === 'boolean' ? input.visibleWindow : Boolean(base.visibleWindow),
    liveMirror: typeof input.liveMirror === 'boolean' ? input.liveMirror : base.liveMirror !== false,
    autoOpenMirror: typeof input.autoOpenMirror === 'boolean' ? input.autoOpenMirror : base.autoOpenMirror !== false,
  };
}

/**
 * @typedef {{ width: number, height: number }} Viewport
 * @param {{headless?: boolean, isHeadlessShell?: boolean, viewport?: Viewport, profileDir?: string, proxyPort?: number, platform?: string}} [options]
 */
export function buildChromiumLaunchArgs({
  headless = true,
  isHeadlessShell = false,
  viewport = { width: 1280, height: 800 },
  profileDir,
  proxyPort = null,
  platform = process.platform,
} = {}) {
  const w = Math.max(320, Math.min(2560, Number(viewport?.width) || 1280));
  const h = Math.max(240, Math.min(2000, Number(viewport?.height) || 800));
  return [
    ...(headless
      ? (isHeadlessShell ? ['--mute-audio', '--hide-scrollbars'] : ['--headless=new', '--mute-audio', '--hide-scrollbars'])
      : ['--window-position=80,60']),
    '--no-first-run',
    '--no-default-browser-check',
    '--no-service-autorun',
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-extensions',
    '--disable-sync',
    '--disable-notifications',
    '--disable-background-networking',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ...(proxyPort ? [`--proxy-server=http://127.0.0.1:${proxyPort}`, '--proxy-bypass-list=<-loopback>'] : []),
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-domain-reliability',
    '--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider',
    '--metrics-recording-only',
    ...(platform === 'linux' && headless ? ['--disable-gpu', '--disable-dev-shm-usage'] : platform === 'win32' && headless ? ['--disable-gpu'] : []),
    `--window-size=${w},${h}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
}

export async function findHeadlessShellBinary() {
  const home = os.homedir();
  const roots = process.platform === 'darwin'
    ? [path.join(home, 'Library', 'Caches', 'ms-playwright'), path.join(home, '.cache', 'ms-playwright')]
    : process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ms-playwright'), path.join(home, '.cache', 'ms-playwright')]
      : [path.join(home, '.cache', 'ms-playwright')];
  const subdirs = process.platform === 'darwin'
    ? (process.arch === 'arm64'
      ? ['chrome-headless-shell-mac-arm64/chrome-headless-shell', 'chrome-headless-shell-mac-x64/chrome-headless-shell']
      : ['chrome-headless-shell-mac-x64/chrome-headless-shell', 'chrome-headless-shell-mac-arm64/chrome-headless-shell'])
    : process.platform === 'win32'
      ? ['chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-win/headless_shell.exe']
      : ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell'];
  const accessMode = process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK;
  for (const root of roots) {
    let entries;
    try { entries = await fs.readdir(root); } catch { continue; }
    const shellDirs = entries
      .filter(name => /^chromium_headless_shell-\d+$/i.test(name))
      .sort((a, b) => Number(b.split('-').pop() || 0) - Number(a.split('-').pop() || 0));
    for (const dir of shellDirs) {
      for (const rel of subdirs) {
        const candidate = path.join(root, dir, rel);
        try {
          await fs.access(candidate, accessMode);
          return candidate;
        } catch {}
      }
    }
  }
  return null;
}

export async function findChromiumBinary(envPath = process.env.G0D_BROWSER_PATH, { preferHeadlessShell = false } = {}) {
  const accessMode = process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK;
  if (envPath) {
    try {
      await fs.access(envPath, accessMode);
      return envPath;
    } catch {}
  }
  if (preferHeadlessShell) {
    const shellBin = await findHeadlessShellBinary();
    if (shellBin) return shellBin;
  }
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (!candidate) continue;
    try {
      await fs.access(candidate, accessMode);
      return candidate;
    } catch {}
  }
  return null;
}

function decodeBrowserMappedIpv4(h) {
  const dotted = /^(?:::ffff:|::)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (dotted && net.isIPv4(dotted[1])) return dotted[1];
  const hex = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hex) {
    const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (isLoopbackHost(h)) return false; // Explicitly allow local dev servers in contained browser
  if (h === '0.0.0.0' || h === '::' || h === 'metadata.google.internal' || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (net.isIP(h) !== 0) return isPrivateIp(h);
  const mappedV4 = decodeBrowserMappedIpv4(h);
  if (mappedV4) return isPrivateIp(mappedV4);
  return false;
}

export function assertBrowserUrlAllowed(rawUrl, /** @type {import('./web-fetch.mjs').WebOptions} */ { privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound } = {}) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '').trim()); }
  catch { throw fault('BROWSER_URL_DENIED', 'Provide a valid http:// or https:// URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw fault('BROWSER_URL_DENIED', `Unsupported URL scheme "${parsed.protocol}". Only http:// and https:// are permitted in the contained browser.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (isBlockedPrivateHost(host)) {
    throw fault('SSRF_BLOCKED', `Blocked private network or cloud metadata host "${host}" in contained browser.`);
  }
  const scopeCheck = checkTargetScope(parsed.href, privacy);
  if (!scopeCheck.allowed) {
    onOutbound?.({
      providerId: 'browser',
      host,
      protocol: parsed.protocol.replace(':', ''),
      zdrClass: 'browser-env',
      zdrFlags: ['ephemeral-profile', 'scope-guard'],
      secretsRedacted: 0,
      blocked: true,
      reason: scopeCheck.message,
    });
    throw fault(scopeCheck.code, scopeCheck.message);
  }
  const local = isLoopbackHost(host);
  if (!local && networkLocked(privacy)) {
    onOutbound?.({
      providerId: 'browser',
      host,
      protocol: parsed.protocol.replace(':', ''),
      zdrClass: 'browser-env',
      zdrFlags: ['ephemeral-profile'],
      secretsRedacted: 0,
      blocked: true,
      reason: 'Privacy settings block external browsing. Local previews remain available.',
    });
    throw fault('PRIVACY_LOCAL_ONLY', `${privacy?.privateOnly ? 'Private' : 'Local-Only'} mode blocks external browser navigation to "${host}". Localhost dev servers remain allowed.`);
  }
  if (!local) {
    onOutbound?.({
      providerId: 'browser',
      host,
      protocol: parsed.protocol.replace(':', ''),
      zdrClass: 'browser-env',
      zdrFlags: ['ephemeral-profile'],
      secretsRedacted: 0,
      blocked: false,
    });
  }
  return parsed.toString();
}

const BLOCKED_LOOPBACK_DAEMON_PORTS = new Set([11434, 1234, 6379, 5432, 27017, 9222, 9229, 2375, 2376]);

export async function assertBrowserUrlDnsAllowed(rawUrl, outboundOpts = {}) {
  const safeUrl = assertBrowserUrlAllowed(rawUrl, outboundOpts);
  const parsed = new URL(safeUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackHost(host)) {
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (BLOCKED_LOOPBACK_DAEMON_PORTS.has(port)) {
      throw fault('SSRF_BLOCKED', `Blocked contained browser access to restricted local daemon port :${port}.`);
    }
    return safeUrl;
  }
  if (net.isIP(host) !== 0) return safeUrl;
  let records = [];
  try {
    records = await dns.lookup(host, { all: true });
  } catch (err) {
    throw fault('SSRF_BLOCKED', `Failed to verify DNS resolution for "${host}" (${err?.code || 'DNS_ERROR'}); failing closed to prevent DNS rebinding.`);
  }
  if (!Array.isArray(records) || !records.length) {
    throw fault('SSRF_BLOCKED', `DNS returned no records for "${host}"; failing closed.`);
  }
  const privacy = outboundOpts?.privacy || DEFAULT_PRIVACY_SETTINGS;
  const scopeDeny = Array.isArray(privacy?.scopeDeny) ? privacy.scopeDeny : [];
  for (const rec of records) {
    if (rec?.address && (isBlockedPrivateHost(rec.address) || isLoopbackHost(rec.address))) {
      throw fault('SSRF_BLOCKED', `Blocked DNS resolution of "${host}" to private/loopback address in contained browser.`);
    }
    if (rec?.address && scopeDeny.length) {
      const checkIps = [rec.address];
      const mapped = decodeBrowserMappedIpv4(rec.address);
      if (mapped) checkIps.push(mapped);
      for (const ip of checkIps) {
        const ipUrl = ip.includes(':') ? `http://[${ip}]/` : `http://${ip}/`;
        const scope = checkTargetScope(ipUrl, { ...privacy, scopeAllow: [], scopeDeny });
        if (!scope.allowed) {
          throw fault('SCOPE_DENIED', `Blocked DNS resolution of "${host}" to scope-denied IP (${ip}): ${scope.message || 'denied by scope policy'}.`);
        }
      }
    }
  }
  return safeUrl;
}

// URLs may contain credentials, private paths and sign-in parameters.
function browserOrigin(raw) {
  const url = URL.parse(raw);
  return url && ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
}

export class CdpSession {
  constructor({ taskId, binaryPath, viewport = { width: 1280, height: 800 }, headless = true, profileDir = null, onEvent = null, onUnexpectedExit = null, getOutboundOptions = null }) {
    this.taskId = taskId;
    this.binaryPath = binaryPath;
    this.viewport = {
      width: Math.max(320, Math.min(2560, Number.isInteger(viewport?.width) ? viewport.width : 1280)),
      height: Math.max(240, Math.min(2000, Number.isInteger(viewport?.height) ? viewport.height : 800)),
    };
    this.headless = headless !== false;
    this.proc = null;
    this.profileDir = profileDir || null;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.onUnexpectedExit = typeof onUnexpectedExit === 'function' ? onUnexpectedExit : null;
    this.getOutboundOptions = typeof getOutboundOptions === 'function' ? getOutboundOptions : null;
    this.ws = null;
    this.nextId = 1;
    this.refNamespace = randomBytes(6).toString('base64url');
    this.snapshotSequence = 0; // Session namespace + sequence prevents ref reuse after navigation.
    this.pending = new Map();
    this.consoleLogs = [];
    this.debugLogs = [];
    this.networkLogs = [];
    this.pendingRequests = new Map();
    this.latestScreenshot = null; // Buffer (PNG)
    this.screenshotSeq = 0;
    this.latestFrame = null; // { buffer: Buffer, mime: string, seq: number, width: number, height: number, time: number }
    this.frameSeq = 0;
    this.lastFrameEmitAt = 0;
    this.screencastActive = false;
    this.screencastDesired = false;
    this.lastAction = null;
    this.actionSeq = 0;
    this.lastUrl = 'about:blank';
    this.lastTitle = '';
    this.lastUsedAt = Date.now();
    this.disconnected = false;
    this.closed = false;
    this.cleanupPromise = null;
    // Startup has no navigation grant yet; background traffic must fail closed.
    this.activeOutboundOpts = { privacy: { ...DEFAULT_PRIVACY_SETTINGS, scopeDeny: ['*'] } };
    this.lastBlockedNavError = null;
    this.mainFrameId = null;
    this.mainTargetId = null;
    this.topLevelIsLoopback = false;
    this.explicitLoopbackNavPending = false;
    this.networkProxy = null;
  }

  touch() { this.lastUsedAt = Date.now(); }

  // An action is reported when it starts and again when the page settles.
  // Both reports share one id, so two real clicks stay two entries.
  _reportAction(details, finished = false) {
    const continues = finished && this.lastAction?.pending && this.lastAction.action === details.action;
    const id = continues ? this.lastAction.id : ++this.actionSeq;
    this.lastAction = { ...details, id, pending: !finished, time: Date.now() };
    this._emit({ type: 'browser.activity', active: true, ...this.lastAction, actionId: id });
  }
  _emit(evt) {
    if (!this.onEvent) return;
    try { this.onEvent({ taskId: this.taskId, headless: this.headless, viewport: this.viewport, ...evt }); } catch {}
  }

  async start() {
    if (this.closed) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    if (!this.profileDir) {
      const safeTag = String(this.taskId || 'task').slice(0, 8).replace(/[^a-zA-Z0-9._-]/g, '-');
      this.profileDir = await fs.mkdtemp(path.join(os.tmpdir(), `g0dc0d3-browser-${safeTag}-`));
    }
    if (this.closed) {
      const dir = this.profileDir;
      this.profileDir = null;
      if (dir) await removeBrowserProfile(dir);
      throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    }
    // Full Chrome reads the profile preference; headless_shell reads the launch
    // switch. Set both before navigation, including when reusing a takeover profile.
    const defaultProfile = path.join(this.profileDir, 'Default');
    await fs.mkdir(defaultProfile, { recursive: true, mode: 0o700 });
    const preferencesPath = path.join(defaultProfile, 'Preferences');
    let preferences = {};
    try { preferences = JSON.parse(await fs.readFile(preferencesPath, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw fault('BROWSER_PROFILE_INVALID', 'Cannot safely configure the contained browser profile.'); }
    preferences.webrtc = { ...(preferences.webrtc || {}), ip_handling_policy: 'disable_non_proxied_udp', ip_handling_url: [] };
    const tempPreferences = preferencesPath + '.g0d-tmp';
    await fs.writeFile(tempPreferences, JSON.stringify(preferences), { mode: 0o600 });
    await fs.rename(tempPreferences, preferencesPath);
    const isHeadlessShell = /headless[_-]?shell/i.test(path.basename(this.binaryPath || ''));
    if (this.closed) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    const networkProxy = await createExecutionProxy({}, {
      getPolicy: () => (this.getOutboundOptions?.() || this.activeOutboundOpts)?.privacy || DEFAULT_PRIVACY_SETTINGS,
      allowLoopback: true,
      checkDestination: (url, request) => {
        const outbound = this.getOutboundOptions?.() || this.activeOutboundOpts;
        assertBrowserUrlAllowed(url.href, { ...outbound, onOutbound: undefined });
        if (!isLoopbackHost(url.hostname)) return;
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        if (port === this.debugPort || port === this.networkProxy?.port || BLOCKED_LOOPBACK_DAEMON_PORTS.has(port)) throw fault('SSRF_BLOCKED', 'Restricted local browser destination.');
        const manualHeadedBlank = !this.headless && (!this.lastUrl || this.lastUrl === 'about:blank') && !request?.headers?.origin && !request?.headers?.referer;
        if (!this.topLevelIsLoopback && !this.explicitLoopbackNavPending && !manualHeadedBlank) throw fault('SSRF_BLOCKED', 'External pages cannot connect to loopback services.');
        const origin = request?.headers?.origin;
        if (typeof origin === 'string') {
          try { if (!isLoopbackHost(new URL(origin).hostname)) throw new Error('external origin'); }
          catch { throw fault('SSRF_BLOCKED', 'External frames cannot connect to loopback services.'); }
        }
      },
    });
    if (this.closed) {
      await networkProxy.close();
      throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    }
    this.networkProxy = networkProxy;
    const args = buildChromiumLaunchArgs({
      headless: this.headless,
      isHeadlessShell,
      viewport: this.viewport,
      profileDir: this.profileDir,
      proxyPort: this.networkProxy.port,
    });
    registerBrowserExitReaper();
    const launchTimeoutMs = process.platform === 'win32' ? 40000 : 25000;
    const launchDeadline = Date.now() + launchTimeoutMs;
    const proc = spawn(this.binaryPath, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    this.proc = proc;
    if (proc.pid) {
      ACTIVE_BROWSER_PIDS.add(proc.pid);
      proc.once('exit', () => { ACTIVE_BROWSER_PIDS.delete(proc.pid); });
    }
    if (this.closed) {
      await this.close().catch(() => {});
      throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    }
    let stderrBuf = '';
    const debugPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(fault('BROWSER_LAUNCH_TIMEOUT', `Contained browser did not open its DevTools port within ${Math.round(launchTimeoutMs / 1000)}s.`)), launchTimeoutMs);
      const onData = chunk => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
        if (m) {
          clearTimeout(timer);
          proc.stderr?.off('data', onData);
          proc.stderr?.resume();
          resolve(Number(m[1]));
        }
      };
      proc.stderr?.on('data', onData);
      proc.once('error', err => { clearTimeout(timer); reject(fault('BROWSER_LAUNCH_FAILED', err.message)); });
      proc.once('exit', (code, signal) => {
        clearTimeout(timer);
        const reason = signal ? `signal ${signal}` : `code ${code}`;
        reject(fault('BROWSER_LAUNCH_FAILED', `Contained browser exited early (${reason}). ${stderrBuf.slice(-300)}`));
      });
    });
    if (this.closed) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');

    this.debugPort = debugPort;

    // Discover page target WebSocket on loopback DevTools server
    const pageTarget = await discoverBrowserPageTarget(debugPort, {
      deadline: launchDeadline, isClosed: () => this.closed || proc.exitCode !== null || proc.signalCode !== null,
    });
    this.mainTargetId = pageTarget.id || null;

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(fault('BROWSER_CONNECT_TIMEOUT', 'Timed out connecting to contained browser WebSocket.')), process.platform === 'win32' ? 10000 : 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(undefined); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(fault('BROWSER_CONNECT_FAILED', 'Failed to connect to contained browser WebSocket.')); }, { once: true });
      ws.addEventListener('message', ev => this._onMessage(String(ev.data || '')));
      ws.addEventListener('close', () => {
        this.disconnected = true;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(fault('BROWSER_CLOSED', 'Contained browser session closed.'));
        }
        this.pending.clear();
        if (!this.closed && this.onUnexpectedExit) this.onUnexpectedExit(this);
      });
    });
    if (this.closed) throw fault('BROWSER_CLOSED', 'Contained browser session closed.');
    proc.once('exit', () => {
      this.disconnected = true;
      if (!this.closed && this.onUnexpectedExit) this.onUnexpectedExit(this);
    });

    await this.send('Page.enable');
    const frameTree = await this.send('Page.getFrameTree').catch(() => null);
    this.mainFrameId = frameTree?.frameTree?.frame?.id || null;
    await this.send('Runtime.enable');
    await this.send('Network.enable').catch(() => {});
    await this.send('Log.enable').catch(() => {});
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }], handleAuthRequests: true });
    await this.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: CONTAINMENT_INIT_SCRIPT }).catch(() => {});
    if (this.headless) {
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    }
  }

  async startScreencast({ quality = 68, maxWidth = 1280, maxHeight = 820, everyNthFrame = 1 } = {}) {
    if (this.closed || this.disconnected) return false;
    this.screencastDesired = true;
    if (this.screencastActive) return true;
    try {
      await this.send('Page.startScreencast', {
        format: 'jpeg',
        quality: Math.max(30, Math.min(92, Number(quality) || 68)),
        maxWidth: Math.max(320, Math.min(1600, Number(maxWidth) || 1280)),
        maxHeight: Math.max(240, Math.min(1200, Number(maxHeight) || 820)),
        everyNthFrame: Math.max(1, Math.min(4, Number(everyNthFrame) || 1)),
      }, 5000);
      if (!this.screencastDesired || this.closed || this.disconnected) {
        this.screencastActive = false;
        if (!this.closed && !this.disconnected) {
          await this.send('Page.stopScreencast', {}, 3000).catch(() => {});
        }
        return false;
      }
      this.screencastActive = true;
      this._emit({ type: 'browser.status', active: true, screencastActive: true, url: this.lastUrl, title: this.lastTitle });
    } catch {
      this.screencastActive = false;
    }
    return this.screencastActive;
  }

  async stopScreencast() {
    this.screencastDesired = false;
    const wasActive = this.screencastActive;
    this.screencastActive = false;
    if (wasActive && !this.closed && !this.disconnected) {
      await this.send('Page.stopScreencast', {}, 3000).catch(() => {});
    }
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(fault('BROWSER_CDP_ERROR', msg.error.message || 'CDP command failed.'));
      else entry.resolve(msg.result || {});
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const type = msg.params?.type || 'log';
      const text = (msg.params?.args || []).map(a => a.value ?? a.description ?? a.type ?? '').join(' ').slice(0, 400);
      if (type === 'error' || type === 'warning') {
        this._pushConsole(type === 'warning' ? 'warn' : 'error', text);
      } else if (type === 'log' || type === 'info' || type === 'debug') {
        this._pushDebug(type, text);
      }
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails;
      const text = details?.exception?.description || details?.text || 'Uncaught exception';
      this._pushConsole('error', String(text).slice(0, 400));
    } else if (msg.method === 'Page.javascriptDialogOpening') {
      const dlgType = msg.params?.type || 'alert';
      const dlgMsg = String(msg.params?.message || '').slice(0, 300);
      this._pushConsole('warn', `Auto-accepted JS ${dlgType}: ${dlgMsg}`);
      this.send('Page.handleJavaScriptDialog', {
        accept: true,
        ...(dlgType === 'prompt' ? { promptText: String(msg.params?.defaultPrompt || '') } : {}),
      }, 3000).catch(() => {});
    } else if (msg.method === 'Target.attachedToTarget') {
      const info = msg.params?.targetInfo;
      const childSessionId = msg.params?.sessionId || null;
      if (info && info.type === 'page' && info.targetId && this.mainTargetId && info.targetId !== this.mainTargetId) {
        this._pushConsole('warn', `Blocked secondary browser tab/popup: ${String(info.url || 'about:blank').slice(0, 160)}`);
        this.send('Target.closeTarget', { targetId: info.targetId }, 3000).catch(() => {});
      } else if (childSessionId) {
        void (async () => {
          try {
            await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }], handleAuthRequests: true }, 3000, childSessionId).catch(() => {});
            await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, 3000, childSessionId).catch(() => {});
          } finally {
            await this.send('Runtime.runIfWaitingForDebugger', {}, 3000, childSessionId).catch(() => {});
          }
        })();
      }
    } else if (msg.method === 'Target.targetCreated') {
      const info = msg.params?.targetInfo;
      if (info && info.type === 'page' && info.targetId && this.mainTargetId && info.targetId !== this.mainTargetId) {
        this._pushConsole('warn', `Blocked secondary browser tab/popup: ${String(info.url || 'about:blank').slice(0, 160)}`);
        this.send('Target.closeTarget', { targetId: info.targetId }, 3000).catch(() => {});
      }
    } else if (msg.method === 'Fetch.authRequired') {
      const challenge = msg.params?.authChallenge;
      const ownProxy = challenge?.source === 'Proxy' && this.networkProxy
        && challenge.origin === `http://127.0.0.1:${this.networkProxy.port}`;
      this.send('Fetch.continueWithAuth', { requestId: msg.params.requestId,
        authChallengeResponse: ownProxy ? { response: 'ProvideCredentials', username: 'g0d', password: this.networkProxy.token } : { response: 'Default' },
      }, 3000, msg.sessionId || null).catch(() => {});
    } else if (msg.method === 'Fetch.requestPaused') {
      void this._handleFetchPaused(msg.params, msg.sessionId || null);
    } else if (msg.method === 'Network.requestWillBeSent') {
      const reqId = msg.params?.requestId;
      const req = msg.params?.request;
      if (reqId && req?.url && /^https?:/i.test(req.url)) {
        if (this.pendingRequests.size >= 200) {
          const oldest = this.pendingRequests.keys().next().value;
          if (oldest) this.pendingRequests.delete(oldest);
        }
        this.pendingRequests.set(reqId, {
          url: this._sanitizeNetUrl(req.url),
          method: String(req.method || 'GET').slice(0, 16),
          resourceType: String(msg.params?.type || 'Other').slice(0, 24),
          startMs: Date.now(),
        });
      }
    } else if (msg.method === 'Network.responseReceived') {
      const reqId = msg.params?.requestId;
      const meta = reqId ? this.pendingRequests.get(reqId) : null;
      if (reqId) this.pendingRequests.delete(reqId);
      const resp = msg.params?.response;
      const status = Number(resp?.status || 0);
      const reqUrl = this._sanitizeNetUrl(resp?.url || meta?.url || '');
      const statusText = String(resp?.statusText || '').trim().slice(0, 80);
      if (reqUrl) {
        this._pushNetwork({
          url: reqUrl,
          method: meta?.method || 'GET',
          resourceType: String(msg.params?.type || meta?.resourceType || 'Other').slice(0, 24),
          status,
          ...(statusText ? { statusText } : {}),
          ok: status > 0 && status < 400,
          durationMs: meta ? Math.max(0, Date.now() - meta.startMs) : 0,
          time: new Date().toISOString(),
        });
      }
      if (status >= 400) {
        this._pushConsole('network', `HTTP ${status}${statusText ? ` ${statusText}` : ''} ${reqUrl}`.slice(0, 400));
      }
    } else if (msg.method === 'Network.loadingFailed') {
      const reqId = msg.params?.requestId;
      const meta = reqId ? this.pendingRequests.get(reqId) : null;
      if (reqId) this.pendingRequests.delete(reqId);
      const errText = String(msg.params?.errorText || '').trim().slice(0, 160);
      if (errText && !/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/i.test(errText)) {
        const resType = String(msg.params?.type || meta?.resourceType || 'resource').slice(0, 24);
        if (meta?.url) {
          this._pushNetwork({
            url: meta.url,
            method: meta.method || 'GET',
            resourceType: resType,
            status: 0,
            ok: false,
            failed: true,
            errorText: errText,
            durationMs: Math.max(0, Date.now() - meta.startMs),
            time: new Date().toISOString(),
          });
        }
        this._pushConsole('network', `Failed ${resType} load: ${errText}`.slice(0, 400));
      }
    } else if (msg.method === 'Page.frameNavigated') {
      const f = msg.params?.frame;
      if (f && (!f.parentId || f.id === this.mainFrameId) && typeof f.url === 'string' && f.url) {
        this.lastUrl = f.url;
        let committedLoopback = false;
        if (/^https?:/i.test(f.url)) {
          try { committedLoopback = isLoopbackHost(new URL(f.url).hostname); } catch {}
        }
        this.topLevelIsLoopback = committedLoopback;
        if (!committedLoopback) this.explicitLoopbackNavPending = false;
        this._emit({ type: 'browser.status', active: true, screencastActive: this.screencastActive, url: this.lastUrl, title: this.lastTitle });
      }
    } else if (msg.method === 'Page.screencastFrame') {
      const p = msg.params || {};
      if (p.sessionId !== undefined) {
        this.send('Page.screencastFrameAck', { sessionId: p.sessionId }, 3000).catch(() => {});
      }
      if (typeof p.data === 'string' && p.data.length) {
        const buf = Buffer.from(p.data, 'base64');
        const seq = ++this.frameSeq;
        const meta = p.metadata || {};
        this.latestFrame = {
          buffer: buf,
          mime: 'image/jpeg',
          seq,
          width: Number(meta.deviceWidth) || this.viewport.width,
          height: Number(meta.deviceHeight) || this.viewport.height,
          time: Date.now(),
        };
        const now = Date.now();
        if (now - this.lastFrameEmitAt >= FRAME_EMIT_INTERVAL_MS) {
          this.lastFrameEmitAt = now;
          this._emit({
            type: 'browser.frame',
            seq,
            url: this.lastUrl,
            title: this.lastTitle,
            frameUrl: `/api/tasks/${encodeURIComponent(this.taskId)}/browser/frame?v=${seq}`,
          });
        }
      }
    } else if (msg.method === 'Log.entryAdded') {
      const e = msg.params?.entry;
      if (e && (e.level === 'error' || e.level === 'warning')) {
        this._pushConsole(e.level === 'warning' ? 'warn' : 'error', String(e.text || '').slice(0, 400));
      }
    }
  }

  async _handleFetchPaused(params, sessionId = null) {
    const requestId = params?.requestId;
    if (!requestId) return;
    const reqUrl = String(params?.request?.url || '');
    const isMainFrameDoc = !sessionId && params?.resourceType === 'Document' && (!this.mainFrameId || params?.frameId === this.mainFrameId);
    let allowed = true;
    let blockedErr = null;
    if (/^https?:/i.test(reqUrl)) {
      try {
        const liveOutbound = this.getOutboundOptions ? this.getOutboundOptions() : this.activeOutboundOpts;
        await assertBrowserUrlDnsAllowed(reqUrl, liveOutbound);
        const parsedReq = new URL(reqUrl);
        const reqIsLoopback = isLoopbackHost(parsedReq.hostname);
        if (reqIsLoopback) {
          const reqPort = Number(parsedReq.port || (parsedReq.protocol === 'https:' ? 443 : 80));
          if (this.debugPort && reqPort === this.debugPort) {
            allowed = false;
            blockedErr = fault('SSRF_BLOCKED', 'Blocked browser request targeting Chromium DevTools debug port.');
          } else if (isMainFrameDoc) {
            const reqHdrs = params?.request?.headers || {};
            const hasExternalRef = Boolean(reqHdrs.Referer || reqHdrs.referer || reqHdrs.Origin || reqHdrs.origin);
            const manualHeadedBlank = !this.headless && (!this.lastUrl || this.lastUrl === 'about:blank') && !hasExternalRef;
            const allowLoopbackNav = this.explicitLoopbackNavPending || this.topLevelIsLoopback || manualHeadedBlank;
            if (!allowLoopbackNav) {
              allowed = false;
              blockedErr = fault('SSRF_BLOCKED', 'Blocked redirect or cross-origin navigation from external page to loopback host.');
            } else {
              this.topLevelIsLoopback = true;
            }
            this.explicitLoopbackNavPending = false;
          } else if (!this.topLevelIsLoopback) {
            allowed = false;
            blockedErr = fault('SSRF_BLOCKED', 'Blocked cross-origin subframe or resource request from external page to loopback host.');
          } else {
            // Even on a loopback top-level page, block external iframes from issuing loopback requests.
            const reqHeaders = params?.request?.headers || {};
            for (const [hk, hv] of Object.entries(reqHeaders)) {
              const lk = String(hk).toLowerCase();
              if ((lk === 'origin' || lk === 'referer') && typeof hv === 'string' && /^https?:/i.test(hv)) {
                try {
                  if (!isLoopbackHost(new URL(hv).hostname)) {
                    allowed = false;
                    blockedErr = fault('SSRF_BLOCKED', 'Blocked loopback request initiated by an external subframe.');
                    break;
                  }
                } catch {}
              }
            }
          }
        } else if (isMainFrameDoc) {
          // Immediately clear loopback trust before loading any external document (closes loopback->external redirect TOCTOU).
          this.topLevelIsLoopback = false;
          this.explicitLoopbackNavPending = false;
        }
      } catch (err) {
        allowed = false;
        blockedErr = err;
        if (isMainFrameDoc) this.explicitLoopbackNavPending = false;
      }
    } else if (/^(?:about:|blob:|data:)/i.test(reqUrl)) {
      if (isMainFrameDoc && /^about:/i.test(reqUrl)) {
        this.topLevelIsLoopback = false;
        this.explicitLoopbackNavPending = false;
      }
    } else {
      allowed = false;
      blockedErr = fault('BROWSER_URL_DENIED', `Blocked restricted browser URL scheme: ${reqUrl.slice(0, 120)}`);
    }
    if (allowed) {
      this.send('Fetch.continueRequest', { requestId }, 3000, sessionId).catch(() => {});
    } else {
      if (isMainFrameDoc) this.lastBlockedNavError = blockedErr;
      this._pushConsole('warn', `Blocked browser request to restricted URL: ${reqUrl.slice(0, 180)}`);
      this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, 3000, sessionId).catch(() => {});
    }
  }

  _sanitizeNetUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      // Strip query/hash tokens so secrets in URL parameters never leak into logs
      return `${u.origin}${u.pathname}`.slice(0, 200);
    } catch {
      return s.split(/[?#]/)[0].slice(0, 200);
    }
  }

  _pushConsole(level, message) {
    if (!message) return;
    this.consoleLogs.push({ level, message, time: new Date().toISOString() });
    if (this.consoleLogs.length > MAX_CONSOLE_LOG) this.consoleLogs.shift();
  }

  _pushDebug(level, message) {
    if (!message) return;
    this.debugLogs.push({ level, message, time: new Date().toISOString() });
    if (this.debugLogs.length > MAX_DEBUG_LOG) this.debugLogs.shift();
  }

  _pushNetwork(entry) {
    if (!entry?.url) return;
    this.networkLogs.push(entry);
    if (this.networkLogs.length > MAX_NETWORK_LOG) this.networkLogs.shift();
  }

  send(method, params = {}, timeoutMs = 30000, sessionId = null) {
    if (this.closed || this.disconnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(fault('BROWSER_CLOSED', 'Contained browser session is closed.'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(fault('BROWSER_TIMEOUT', `Browser command ${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(fault('BROWSER_CLOSED', err?.message || 'Contained browser socket write failed.'));
      }
    });
  }

  async wait(ms) {
    const clamped = Math.max(0, Math.min(MAX_WAIT_MS, Number(ms) || 0));
    if (clamped > 0) await new Promise(r => setTimeout(r, clamped));
  }

  async waitForLoad(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.closed && !this.disconnected) {
      try {
        const r = await this.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, 3000);
        if (r?.result?.value === 'complete' || r?.result?.value === 'interactive') return;
      } catch (err) {
        if (this.closed || this.disconnected || err?.code === 'BROWSER_CLOSED') return;
      }
      await this.wait(100);
    }
  }

  async captureScreenshot({ fullPage = false } = {}) {
    const res = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    }, 25000);
    const buf = Buffer.from(res.data || '', 'base64');
    if (buf.byteLength === 0) {
      return {
        bytes: 0,
        seq: this.screenshotSeq,
        screenshotUrl: `/api/tasks/${encodeURIComponent(this.taskId)}/browser/screenshot?v=${this.screenshotSeq}`,
      };
    }
    this.latestScreenshot = buf;
    this.screenshotSeq += 1;
    const fSeq = ++this.frameSeq;
    this.latestFrame = {
      buffer: buf,
      mime: 'image/png',
      seq: fSeq,
      width: this.viewport.width,
      height: this.viewport.height,
      time: Date.now(),
    };
    this._emit({
      type: 'browser.frame',
      seq: fSeq,
      url: this.lastUrl,
      title: this.lastTitle,
      frameUrl: `/api/tasks/${encodeURIComponent(this.taskId)}/browser/frame?v=${fSeq}`,
    });
    return {
      bytes: buf.length,
      seq: this.screenshotSeq,
      screenshotUrl: `/api/tasks/${encodeURIComponent(this.taskId)}/browser/screenshot?v=${this.screenshotSeq}`,
    };
  }

  /** @param {{maxChars?: number, maxElements?: number, query?: string, role?: string, ref?: string, selector?: string, includeNetwork?: boolean, includeConsole?: boolean}} [options] */
  async snapshot({ maxChars = 24000, maxElements = 80, query, role, ref, selector, includeNetwork = false, includeConsole = false } = {}) {
    const limit = Math.max(500, Math.min(65536, Number(maxChars) || 24000));
    const elemLimit = Math.max(10, Math.min(300, Number(maxElements) || 80));
    const snapshotArgs = JSON.stringify({
      maxChars: limit,
      maxElements: elemLimit,
      query: query ? String(query).slice(0, 160) : undefined,
      role: role ? String(role).slice(0, 40) : undefined,
      namespace: this.refNamespace,
      sequence: ++this.snapshotSequence,
      ref,
      selector,
    });
    let evaluated;
    try {
      evaluated = await this.send('Runtime.evaluate', {
        expression: `(${SNAPSHOT_SCRIPT})(${snapshotArgs})`,
        returnByValue: true,
      }, 12000);
    } catch (err) {
      if (!/context|destroyed|navigat/i.test(String(err?.message || ''))) throw err;
      await this.waitForLoad(6000);
      await this.wait(250);
      evaluated = await this.send('Runtime.evaluate', {
        expression: `(${SNAPSHOT_SCRIPT})(${snapshotArgs})`,
        returnByValue: true,
      }, 12000);
    }
    if (evaluated?.exceptionDetails) {
      throw fault('BROWSER_SNAPSHOT_ERROR', String(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || 'Snapshot evaluation failed').slice(0, 600));
    }
    const val = evaluated?.result?.value || { url: this.lastUrl, title: this.lastTitle, viewport: this.viewport, text: '', truncated: false, elements: [] };
    if (val.error) throw fault(val.error, val.message || 'Snapshot scope is unavailable.');
    this.dialogOpen = val.dialogOpen;
    this.lastUrl = val.url || this.lastUrl;
    this.lastTitle = val.title || this.lastTitle;
    return {
      ...val,
      consoleErrors: this.consoleLogs.slice(-30),
      ...(includeNetwork ? { networkLog: this.networkLogs.slice(-40) } : {}),
      ...(includeConsole ? { consoleLog: this.debugLogs.slice(-40) } : {}),
    };
  }

  async reviewTarget(args = {}) {
    if (String(args?.action || '').toLowerCase() === 'batch' && Array.isArray(args.steps) && args.steps.length) {
      if (args.steps.length > 12 || args.steps.some(s => !s || String(s.action).toLowerCase() === 'batch'))
        throw fault('INVALID_TOOL', 'Use up to 12 individual actions per batch.');
      const reviewed = [];
      let needsOwner = false;
      for (const step of args.steps.slice(0, 12)) {
        const sub = await this.reviewTarget(step);
        reviewed.push(sub.fingerprint);
        if (sub.needsOwner) needsOwner = true;
      }
      const first = await this.reviewTarget(args.steps[0]);
      const fingerprint = createHash('sha256').update(JSON.stringify([this.refNamespace, this.mainTargetId, 'batch', reviewed])).digest('hex');
      return { browser: first.browser, fingerprint, needsOwner };
    }
    const { action, ref, selector, role, name, x, y } = args || {};
    const evalArgs = JSON.stringify({ action, ref, selector, role, name, x, y });
    const response = await this.send('Runtime.evaluate', {
      expression: `(${REVIEW_TARGET_SCRIPT})(${evalArgs})`, returnByValue: true,
    }, 2500);
    const data = response?.result?.value;
    if (!data?.url || response.exceptionDetails) throw fault('BROWSER_ELEMENT_NOT_FOUND', 'Refresh the page snapshot before retrying.');
    // Expose origins and a fixed vocabulary only. Never send arbitrary page
    // labels, URL paths, queries, field contents or document IDs to a judge.
    const origin = url => {
      try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) return u.origin; } catch {}
      return 'unknown';
    };
    const hints = String(data.label || '').slice(0, 240).toLowerCase().match(/\b(?:next|previous|search|preview|open|view|read|refresh|cancel|close|delete|remove|save|publish|send|order|pay|buy|purchase|confirm|upload|download|share|submit|authorize|connect|subscribe|transfer|checkout)\b/g);
    const browser = { origin: origin(data.url), ...(data.tag ? {
      control: ['a','button','input','textarea','select','summary'].includes(data.tag) ? data.tag : 'other',
      hints: [...new Set(hints || [])], submitsForm: Boolean(data.submit),
      ...(data.destination ? { destinationOrigin: origin(data.destination) } : {}),
    } : {}) };
    const fingerprint = createHash('sha256').update(JSON.stringify([this.refNamespace, this.mainTargetId, data])).digest('hex');
    return { browser, fingerprint, needsOwner: Boolean(action === 'upload' || data.sensitive || data.coordinate ||
      (['click', 'double_click', 'press'].includes(action) && hints?.some(h => ['publish','pay','purchase','buy','transfer'].includes(h)))) };
  }

  async resolveTargetPoint({ ref = undefined, selector = undefined, role = undefined, name = undefined, x = undefined, y = undefined, focus = false, allowDisabled = false } = {}) {
    if (Number.isFinite(x) && Number.isFinite(y)) return { x: Number(x), y: Number(y) };
    if (!ref && !selector && !role && !name) throw fault('BROWSER_TARGET_REQUIRED', 'Provide a snapshot ref, selector, role/name, or x/y coordinates.');
    const res = await this.send('Runtime.evaluate', {
      expression: `(${TARGET_POINT_SCRIPT})(${JSON.stringify({ ref, selector, role, name, editable: focus, allowDisabled })})`,
      awaitPromise: true, returnByValue: true,
    }, 6000);
    const pt = res?.result?.value;
    if (pt?.error) throw fault(pt.error, pt.message);
    if (!pt) throw fault('BROWSER_ELEMENT_NOT_FOUND', 'Target unavailable; take a new snapshot.');
    return pt;
  }

  /** @param {{url: string, viewport?: Viewport, waitMs?: number}} options */
  async open({ url, viewport, waitMs = 350 }, outboundOpts, { assertActive = () => {} } = {}) {
    this.touch();
    const safeUrl = await assertBrowserUrlDnsAllowed(url, outboundOpts);
    assertActive();
    if (viewport && Number.isInteger(viewport.width) && Number.isInteger(viewport.height)) {
      this.viewport = {
        width: Math.max(320, Math.min(2560, viewport.width)),
        height: Math.max(320, Math.min(2000, viewport.height)),
      };
      if (this.headless) {
        await this.send('Emulation.setDeviceMetricsOverride', {
          width: this.viewport.width,
          height: this.viewport.height,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }
    }
    this.activeOutboundOpts = outboundOpts || {};
    this._reportAction({ action: 'navigate', label: safeUrl, x: null, y: null, url: safeUrl });
    this.lastBlockedNavError = null;
    const targetIsLoopback = isLoopbackHost(new URL(safeUrl).hostname);
    this.explicitLoopbackNavPending = targetIsLoopback;
    if (!targetIsLoopback) this.topLevelIsLoopback = false;
    this.consoleLogs.length = 0;
    this.debugLogs.length = 0;
    this.networkLogs.length = 0;
    this.pendingRequests.clear();
    const syncTopLevelLoopbackFromLastUrl = () => {
      let isLb = false;
      if (/^https?:/i.test(String(this.lastUrl || ''))) {
        try { isLb = isLoopbackHost(new URL(this.lastUrl).hostname); } catch {}
      }
      this.topLevelIsLoopback = isLb;
    };
    let nav;
    try {
      assertActive();
      nav = await this.send('Page.navigate', { url: safeUrl }, process.platform === 'win32' ? 35000 : 20000);
    } catch (err) {
      this.explicitLoopbackNavPending = false;
      syncTopLevelLoopbackFromLastUrl();
      throw err;
    }
    if (this.lastBlockedNavError) {
      const blocked = this.lastBlockedNavError;
      this.lastBlockedNavError = null;
      this.explicitLoopbackNavPending = false;
      syncTopLevelLoopbackFromLastUrl();
      throw blocked;
    }
    if (nav?.errorText) {
      this.explicitLoopbackNavPending = false;
      syncTopLevelLoopbackFromLastUrl();
      throw fault('BROWSER_NAV_FAILED', `Navigation failed: ${nav.errorText}`);
    }
    await this.waitForLoad(15000);
    await this.wait(Math.max(0, Math.min(MAX_WAIT_MS, Number(waitMs) || 0)));
    assertActive();
    if (this.lastBlockedNavError) {
      const blocked = this.lastBlockedNavError;
      this.lastBlockedNavError = null;
      this.topLevelIsLoopback = false;
      this.explicitLoopbackNavPending = false;
      throw blocked;
    }
    const snap = await this.observeAfterAction(outboundOpts, assertActive);
    this._reportAction({ action: 'navigate', label: snap.title || snap.url, x: null, y: null, url: snap.url, title: snap.title }, true);
    return { ok: true, ...snap };
  }

  async observeAfterAction(outboundOpts, assertActive) {
    try {
      const snap = await this.snapshot();
      // Preserve the post-navigation policy check independently of screenshot success.
      if (snap.url && snap.url !== 'about:blank') {
        try {
          await assertBrowserUrlDnsAllowed(snap.url, outboundOpts);
          this.topLevelIsLoopback = isLoopbackHost(new URL(snap.url).hostname);
        } catch (err) {
          this.topLevelIsLoopback = false;
          await this.send('Page.navigate', { url: 'about:blank' }, 5000).catch(() => {});
          throw err;
        }
      } else this.topLevelIsLoopback = false;
      this.explicitLoopbackNavPending = false;
      assertActive();
      let image;
      try {
        const shot = await this.captureScreenshot();
        if (!shot.bytes) throw fault('BROWSER_EMPTY_SCREENSHOT', 'Browser returned an empty screenshot.');
        image = { screenshotUrl: shot.screenshotUrl, screenshotBytes: shot.bytes };
      } catch (err) {
        assertActive();
        if (this.closed || this.disconnected) throw err;
        image = { screenshotBytes: 0, observationWarning: {
          code: err.code || 'BROWSER_SCREENSHOT_ERROR',
          message: 'Page state was read, but the screenshot failed. Request browser.screenshot to refresh the image; do not repeat the action just to obtain an image.',
        } };
      }
      return { ...snap, actionDispatched: true, ...image };
    } catch (err) {
      // A lost observation is not evidence that the input had no effect.
      err.actionDispatched = true;
      err.message = `The action was dispatched; inspect current state before retrying. ${err.message}`;
      throw err;
    } finally { this.explicitLoopbackNavPending = false; }
  }

  async act(args, outboundOpts, { assertActive = () => {}, uploadFiles = null } = {}) {
    try {
      return await this._actInner(args, outboundOpts, { assertActive, uploadFiles });
    } catch (err) {
      if (err?.code === 'BROWSER_ELEMENT_NOT_FOUND' && !this.closed && !this.disconnected) {
        assertActive();
        const fresh = await this.snapshot().catch(() => null);
        assertActive();
        const refs = (fresh?.elements || []).slice(0, 24).map(el => {
          const label = ['input', 'textarea', 'select'].includes(el.tag) ? el.name : el.text || el.name || el.placeholder;
          return `${el.ref} [${el.role || el.tag || 'el'}] ${JSON.stringify(String(label || '').slice(0, 40))}`;
        }).join(', ');
        if (refs) err.message += ` Fresh snapshot on ${browserOrigin(fresh.url) || 'page'}: ${refs}`;
      }
      throw err;
    }
  }

  async _dispatchSingleStep(args, assertActive, { uploadFiles = null } = {}) {
    assertActive();
    const action = String(args.action || '').toLowerCase();
    let actPt = null;
    let dialogBeforeClick;
    let recoveredRef = false;
    const actLabel = args.ref || args.selector || (args.role ? `${args.role}:${args.name || ''}` : args.name) || args.key || action;

    if (action === 'back') {
      await this.send('Runtime.evaluate', { expression: 'history.back()' });
      await this.waitForLoad(4000);
      await this.wait(args.waitMs ?? 350);
    } else if (action === 'forward') {
      await this.send('Runtime.evaluate', { expression: 'history.forward()' });
      await this.waitForLoad(4000);
      await this.wait(args.waitMs ?? 350);
    } else if (action === 'reload') {
      await this.send('Page.reload', { ignoreCache: false });
      await this.waitForLoad(10000);
      await this.wait(args.waitMs ?? 300);
    } else if (action === 'wait') {
      const budgetMs = Math.max(100, Math.min(MAX_WAIT_MS, Number(args.waitMs ?? 3000)));
      const css = args.ref || args.selector || args.role || args.name || '';
      const wantText = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : '';
      if (!css && !wantText) {
        await this.wait(budgetMs);
      } else {
        const deadline = Date.now() + budgetMs;
        let matched = false;
        while (Date.now() <= deadline && !this.closed && !this.disconnected) {
          try {
            const probe = await this.send('Runtime.evaluate', {
              expression: `(${WAIT_MATCH_SCRIPT})(${JSON.stringify({ ref: args.ref, selector: args.selector, role: args.role, name: args.name, text: wantText })})`,
              returnByValue: true,
            }, 3000);
            if (probe?.result?.value === true) { matched = true; break; }
          } catch (err) {
            if (this.closed || this.disconnected || err?.code === 'BROWSER_CLOSED') throw err;
          }
          await this.wait(100);
        }
        if (this.closed || this.disconnected) {
          throw fault('BROWSER_CLOSED', 'Contained browser session closed while waiting.');
        }
        if (!matched) {
          throw fault('BROWSER_WAIT_TIMEOUT', `Timed out after ${budgetMs}ms waiting for ${[css ? `target "${css}"` : '', wantText ? `text "${wantText}"` : ''].filter(Boolean).join(' and ')}.`);
        }
      }
    } else if (action === 'scroll') {
      const dx = Number(args.deltaX) || 0;
      const dy = args.deltaY === undefined ? 500 : (Number(args.deltaY) || 0);
      const scrolled = await this.send('Runtime.evaluate', {
        expression: `(${SCROLL_SCRIPT})(${JSON.stringify({ ref: args.ref, selector: args.selector, role: args.role, name: args.name, dx, dy })})`, returnByValue: true,
      });
      if (scrolled?.result?.value?.error) throw fault(scrolled.result.value.error, scrolled.result.value.message);
      await this.wait(args.waitMs ?? 200);
    } else if (action === 'hover' || action === 'click' || action === 'double_click') {
      const pt = await this.resolveTargetPoint({ ...args, allowDisabled: action === 'hover' });
      if (pt.recovered) recoveredRef = true;
      if (action === 'click' && pt.nonSubmitButton) dialogBeforeClick = this.dialogOpen;
      assertActive();
      actPt = { x: Math.round(pt.x), y: Math.round(pt.y) };
      this._reportAction({ action, label: actLabel, x: actPt.x, y: actPt.y, url: this.lastUrl, title: this.lastTitle });
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
      assertActive();
      if (action === 'click' || action === 'double_click') {
        const clicks = action === 'double_click' ? 2 : 1;
        for (let c = 1; c <= clicks; c++) {
          assertActive();
          await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: c });
          await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: c });
        }
      }
      await this.wait(args.waitMs ?? 300);
    } else if (action === 'drag') {
      const start = await this.resolveTargetPoint({ ref: args.ref, selector: args.selector, role: args.role, name: args.name, x: args.x, y: args.y });
      if (start.recovered) recoveredRef = true;
      const end = await this.resolveTargetPoint({ ref: args.toRef, selector: args.toSelector, x: args.toX, y: args.toY, allowDisabled: true });
      assertActive();
      actPt = { x: Math.round(end.x), y: Math.round(end.y) };
      this._reportAction({ action: 'drag', label: actLabel, x: Math.round(start.x), y: Math.round(start.y), url: this.lastUrl, title: this.lastTitle });
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y });
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 });
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        assertActive();
        const t = i / steps;
        const mx = start.x + (end.x - start.x) * t;
        const my = start.y + (end.y - start.y) * t;
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my, button: 'left', buttons: 1 });
        await this.wait(25);
      }
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', clickCount: 1 });
      await this.wait(args.waitMs ?? 250);
    } else if (action === 'upload') {
      const files = Array.isArray(uploadFiles) ? uploadFiles.filter(f => typeof f === 'string' && f) : [];
      if (!files.length) throw fault('INVALID_TOOL', 'browser.act upload requires verified workspace file paths.');
      await this.send('DOM.enable').catch(() => {});
      await this.send('DOM.getDocument', { depth: 0 }).catch(() => {});
      const evalRes = await this.send('Runtime.evaluate', {
        expression: `(${FILE_INPUT_SCRIPT})(${JSON.stringify({ ref: args.ref, selector: args.selector, role: args.role, name: args.name })})`,
        returnByValue: false,
      }, 5000);
      if (evalRes?.exceptionDetails || !evalRes?.result?.objectId) {
        const rawMsg = String(evalRes?.exceptionDetails?.exception?.description || evalRes?.exceptionDetails?.text || 'File input not found');
        const m = /\b(BROWSER_[A-Z_]+):([^\n]+)/.exec(rawMsg);
        if (m) throw fault(m[1], m[2].trim());
        throw fault('BROWSER_ELEMENT_NOT_FOUND', rawMsg.slice(0, 300));
      }
      const objectId = evalRes.result.objectId;
      try {
        const { nodeId } = await this.send('DOM.requestNode', { objectId }, 5000);
        if (!nodeId) throw fault('BROWSER_ELEMENT_NOT_FOUND', 'Could not resolve DOM node for file input.');
        await this.send('DOM.setFileInputFiles', { nodeId, files }, 5000);
      } finally {
        await this.send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
      await this.wait(args.waitMs ?? 250);
    } else if (action === 'type') {
      if (args.ref || args.selector || args.role || args.name || (Number.isFinite(args.x) && Number.isFinite(args.y))) {
        const pt = await this.resolveTargetPoint({ ...args, focus: true });
        if (pt.recovered) recoveredRef = true;
        assertActive();
        actPt = { x: Math.round(pt.x), y: Math.round(pt.y) };
        this._reportAction({ action: 'type', label: actLabel, x: actPt.x, y: actPt.y, url: this.lastUrl, title: this.lastTitle });
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
        assertActive();
        await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      }
      assertActive();
      const focused = await this.send('Runtime.evaluate', {
        expression: `(${FOCUSED_FIELD_SCRIPT})(${JSON.stringify({ ref: args.ref, selector: args.selector, role: args.role, name: args.name, clear: args.clear })})`,
        returnByValue: true,
      });
      if (focused?.result?.value !== true) throw fault('BROWSER_ELEMENT_NOT_EDITABLE', 'The intended editable field is not focused; take a new snapshot.');
      assertActive();
      if (typeof args.text === 'string' && args.text.length) {
        await this.send('Input.insertText', { text: args.text });
      }
      assertActive();
      if (args.submit) {
        const k = KEY_MAP.Enter;
        await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...k });
        await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      }
      await this.wait(args.waitMs ?? 250);
    } else if (action === 'press') {
      if (args.ref || args.selector || args.role || args.name) {
        const pt = await this.resolveTargetPoint(args);
        if (pt.recovered) recoveredRef = true;
        assertActive();
        const focused = await this.send('Runtime.evaluate', {
          expression: `(${FOCUS_TARGET_SCRIPT})(${JSON.stringify({ ref: args.ref, selector: args.selector, role: args.role, name: args.name })})`, returnByValue: true,
        });
        if (focused?.result?.value !== true) throw fault('BROWSER_ELEMENT_NOT_FOCUSABLE', 'Target did not receive keyboard focus; take a new snapshot.');
      }
      assertActive();
      const spec = parseKeySpec(args.key);
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...spec });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...spec });
      await this.wait(args.waitMs ?? 200);
    } else if (action === 'select') {
      const css = args.ref || args.selector || args.role || args.name;
      if (!css) throw fault('BROWSER_TARGET_REQUIRED', 'Provide ref, selector, or role/name for select action.');
      const pt = await this.resolveTargetPoint(args);
      if (pt.recovered) recoveredRef = true;
      assertActive();
      const res = await this.send('Runtime.evaluate', {
        expression: `(${SELECT_SCRIPT})(${JSON.stringify({ ref: args.ref, selector: args.selector, role: args.role, name: args.name, text: args.text })})`, returnByValue: true,
      });
      const selOut = res?.result?.value;
      if (selOut?.error) throw fault(selOut.error, selOut.message);
      if (!selOut?.ok) {
        if (selOut?.reason === 'option_missing') {
          throw fault('BROWSER_OPTION_NOT_FOUND', `Option "${args.text}" not found on ${args.ref || args.selector || args.name}. Available: ${(selOut.options || []).join(', ')}`);
        }
        throw fault('BROWSER_ELEMENT_NOT_FOUND', `Select element not found: ${args.ref || args.selector || args.name}`);
      }
      await this.wait(args.waitMs ?? 200);
    } else {
      throw fault('INVALID_TOOL', `Unsupported browser action: ${action}`);
    }
    return { actPt, actLabel, dialogBeforeClick, recoveredRef };
  }

  async _actInner(args, outboundOpts, { assertActive = () => {}, uploadFiles = null } = {}) {
    assertActive();
    this.touch();
    this.activeOutboundOpts = outboundOpts || {};
    this.lastBlockedNavError = null;
    const action = String(args.action || '').toLowerCase();
    let actPt = null;
    let dialogBeforeClick;
    let actLabel = args.ref || args.selector || args.name || args.key || action;
    let recoveredRef = false;
    let completedSteps;

    if (action === 'batch') {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      if (!steps.length || steps.length > 12) throw fault('INVALID_TOOL', 'browser.act batch requires 1 to 12 steps.');
      if (steps.some(s => String(s?.action).toLowerCase() === 'upload'))
        throw fault('INVALID_TOOL', 'Upload files separately so the owner can review the destination.');
      const invalid = steps.findIndex(step => !step?.action || String(step.action).toLowerCase() === 'batch');
      if (invalid !== -1) throw fault('INVALID_TOOL', `Invalid nested batch at step ${invalid + 1}.`);
      let done = 0;
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const stepFiles = uploadFiles instanceof Map ? uploadFiles.get(i) : null;
        try {
          const out = await this._dispatchSingleStep(step, assertActive, { uploadFiles: stepFiles });
          if (out.actPt) actPt = out.actPt;
          if (out.recoveredRef) recoveredRef = true;
          done += 1;
        } catch (err) {
          err.message = `Batch stopped at step ${i + 1}/${steps.length} (${step.action}): ${err.message}`;
          if (done > 0) err.actionDispatched = true;
          throw err;
        }
        if (this.lastBlockedNavError) break;
      }
      completedSteps = done;
      actLabel = `batch(${done})`;
    } else {
      const stepFiles = uploadFiles instanceof Map ? uploadFiles.get(-1) : uploadFiles;
      const out = await this._dispatchSingleStep(args, assertActive, { uploadFiles: stepFiles });
      actPt = out.actPt;
      actLabel = out.actLabel;
      dialogBeforeClick = out.dialogBeforeClick;
      recoveredRef = out.recoveredRef;
    }

    assertActive();
    // Re-check current URL after click/navigation against privacy policy
    if (this.lastBlockedNavError) {
      const blocked = this.lastBlockedNavError;
      this.lastBlockedNavError = null;
      this.explicitLoopbackNavPending = false;
      this.topLevelIsLoopback = false;
      await this.send('Page.navigate', { url: 'about:blank' }, 5000).catch(() => {});
      throw blocked;
    }
    const snap = await this.observeAfterAction(outboundOpts, assertActive);
    this._reportAction({ action, label: actLabel, x: actPt?.x ?? null, y: actPt?.y ?? null, url: snap.url, title: snap.title }, true);
    const dialogChanged = typeof dialogBeforeClick === 'boolean' && typeof snap.dialogOpen === 'boolean' && snap.dialogOpen !== dialogBeforeClick;
    return {
      ok: true,
      action,
      ...snap,
      ...(dialogChanged ? { dialogChanged: true } : {}),
      ...(recoveredRef ? { recoveredRef: true } : {}),
      ...(completedSteps !== undefined ? { completedSteps } : {}),
    };
  }

  async evaluate({ expression, timeoutMs }, outboundOpts = null) {
    this.touch();
    if (outboundOpts && typeof outboundOpts === 'object') this.activeOutboundOpts = outboundOpts;
    const evalBudget = Math.max(1000, Math.min(30000, Number(timeoutMs) || 15000));
    const res = await this.send('Runtime.evaluate', {
      expression: String(expression || ''),
      awaitPromise: true,
      returnByValue: true,
    }, evalBudget);
    if (res?.exceptionDetails) {
      throw fault('BROWSER_EVAL_ERROR', String(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed').slice(0, 600));
    }
    const hrefProbe = await this.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, 3000).catch(() => null);
    const currentUrl = typeof hrefProbe?.result?.value === 'string' ? hrefProbe.result.value : this.lastUrl;
    if (currentUrl && currentUrl !== 'about:blank') {
      try {
        await assertBrowserUrlDnsAllowed(currentUrl, this.activeOutboundOpts);
        this.lastUrl = currentUrl;
        this.topLevelIsLoopback = /^https?:/i.test(currentUrl) && isLoopbackHost(new URL(currentUrl).hostname);
      } catch (err) {
        this.topLevelIsLoopback = false;
        this.explicitLoopbackNavPending = false;
        await this.send('Page.navigate', { url: 'about:blank' }, 5000).catch(() => {});
        throw err;
      }
    }
    const remote = res?.result;
    const serialized = remote?.unserializableValue !== undefined
      ? String(remote.unserializableValue)
      : remote?.value !== undefined
        ? (typeof remote.value === 'string' ? remote.value : JSON.stringify(remote.value, null, 2))
        : (remote?.type && remote.type !== 'undefined' && remote?.description ? String(remote.description) : 'undefined');
    const truncated = serialized.length > MAX_EVAL_CHARS;
    return {
      ok: true,
      url: this.lastUrl,
      result: truncated ? serialized.slice(0, MAX_EVAL_CHARS) + '\n[…truncated…]' : serialized,
      truncated,
    };
  }

  async close({ preserveProfile = false } = {}) {
    if (this.cleanupPromise) return this.cleanupPromise;
    const stopP = this.stopScreencast().catch(() => {});
    this.closed = true;
    this.disconnected = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      try { entry.reject(fault('BROWSER_CLOSED', 'Contained browser session closed.')); } catch {}
    }
    this.pending.clear();
    this.cleanupPromise = (async () => {
      await this.networkProxy?.close().catch(() => {});
      this.networkProxy = null;
      await Promise.race([stopP, new Promise(r => setTimeout(r, 800))]);
      try { this.ws?.close(); } catch {}
      this.ws = null;
      const proc = this.proc;
      this.proc = null;
      if (proc && proc.exitCode === null && proc.signalCode === null && !proc.killed) {
        const sendSig = sig => {
          try {
            if (process.platform === 'win32' && Number.isInteger(proc.pid)) {
              killProcessTree(proc.pid, 'SIGKILL');
              if (sig === 'SIGKILL') {
                try { proc.kill('SIGKILL'); } catch {}
              }
            } else if (process.platform !== 'win32' && Number.isInteger(proc.pid)) {
              process.kill(-proc.pid, sig);
            } else {
              proc.kill(sig);
            }
          } catch {}
        };
        sendSig('SIGTERM');
        await new Promise(resolve => {
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(killT); clearTimeout(finalT); resolve(undefined); };
          const killT = setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) sendSig('SIGKILL');
          }, 1500);
          killT.unref?.();
          const finalT = setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) {
              sendSig('SIGKILL');
            }
            finish();
          }, 2500);
          finalT.unref?.();
          // Wait for inherited stdio to drain, not only the parent exit.
          proc.once('close', finish);
        });
      }
      if (proc) {
        try { proc.stderr?.destroy(); } catch {}
        try { proc.unref?.(); } catch {}
      }
      this.latestScreenshot = null;
      this.latestFrame = null;
      if (!preserveProfile && this.profileDir) {
        await removeBrowserProfile(this.profileDir);
        this.profileDir = null;
      }
      if (!preserveProfile) {
        this._emit({ type: 'browser.closed', active: false });
      }
    })();
    return this.cleanupPromise;
  }
}

export class BrowserPool {
  constructor({ getSettings = null, getOutboundOptions = null, isTaskActive = null, onEvent = null, forceHeadless = false } = {}) {
    this.sessions = new Map();
    this.transitions = new Map();
    this.sessionVisibleOverrides = new Map();
    this.screencastWatchers = new Set();
    this.takeoverGates = new Map();
    this.ephemeralSessions = new Set();
    this.getSettings = typeof getSettings === 'function' ? getSettings : (() => DEFAULT_BROWSER_SETTINGS);
    this.getOutboundOptions = typeof getOutboundOptions === 'function' ? getOutboundOptions : null;
    this.isTaskActive = typeof isTaskActive === 'function' ? isTaskActive : null;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.forceHeadless = Boolean(forceHeadless);
    this.reapTimer = setInterval(() => this._reapIdle(), 60 * 1000);
    this.reapTimer.unref?.();
    reapOrphanedBrowserProcesses();
  }

  _serialize(taskId, fn) {
    const prev = this.transitions.get(taskId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const wrapped = next.then(() => {}, () => {}).finally(() => {
      if (this.transitions.get(taskId) === wrapped) this.transitions.delete(taskId);
    });
    this.transitions.set(taskId, wrapped);
    return next;
  }

  async _waitTransition(taskId) {
    const t = this.transitions.get(taskId);
    if (t) await t.catch(() => {});
  }

  _isLive(session) {
    if (!session || session.closed || session.disconnected || session.ws?.readyState !== WebSocket.OPEN) return false;
    if (session.proc && (session.proc.exitCode !== null || session.proc.signalCode !== null || session.proc.killed)) return false;
    return true;
  }

  _shouldRunHeadless(taskId) {
    if (this.forceHeadless || process.env.G0D_FORCE_HEADLESS === '1' || process.env.NODE_ENV === 'test') return true;
    if (this.sessionVisibleOverrides.has(taskId)) return !this.sessionVisibleOverrides.get(taskId);
    const settings = normalizeBrowserSettings(this.getSettings?.());
    return !settings.visibleWindow;
  }

  _reapIdle() {
    const now = Date.now();
    for (const [taskId, session] of this.sessions) {
      if (this.takeoverGates.get(taskId)?.active) continue;
      if (this.isTaskActive?.(taskId)) {
        session.touch();
        continue;
      }
      if (now - session.lastUsedAt > IDLE_TTL_MS) {
        this.closeSession(taskId).catch(() => {});
      }
    }
  }

  _handleUnexpectedExit(taskId, deadSession) {
    if (this.sessions.get(taskId) !== deadSession) return;
    this.sessions.delete(taskId);
    const gate = this.takeoverGates.get(taskId);
    if (gate) {
      gate.active = false;
      this.takeoverGates.delete(taskId);
      try { (gate.reject || gate.resolve)?.(fault('BROWSER_CLOSED', 'Contained browser exited during Human Takeover.')); } catch {}
    }
    deadSession.close().catch(() => {});
  }

  async _launchSession(taskId, viewport, { profileDir = null, headlessOverride = null } = {}) {
    const existing = this.sessions.get(taskId);
    if (this._isLive(existing)) {
      existing.touch();
      return existing;
    }
    if (existing) {
      this.sessions.delete(taskId);
      await existing.close().catch(() => {});
    }
    const MAX_SESSIONS = 8;
    if (this.sessions.size >= MAX_SESSIONS) {
      let victimId = null;
      let oldestAt = Infinity;
      for (const [id, sess] of this.sessions.entries()) {
        if (id === taskId) continue;
        if (this.takeoverGates.get(id)?.active) continue;
        const t = Number(sess?.lastUsedAt || 0);
        if (t < oldestAt) { oldestAt = t; victimId = id; }
      }
      if (!victimId) {
        throw fault('BROWSER_POOL_BUSY', `Maximum contained browser sessions (${MAX_SESSIONS}) are currently active in Human Takeover. Release one before opening another.`);
      }
      await this.closeSession(victimId).catch(() => {});
    }
    const headless = typeof headlessOverride === 'boolean' ? headlessOverride : this._shouldRunHeadless(taskId);
    const binaryPath = await findChromiumBinary(process.env.G0D_BROWSER_PATH, { preferHeadlessShell: headless });
    if (!binaryPath) {
      throw fault('BROWSER_UNAVAILABLE', 'No Chromium-compatible browser (Chrome, Brave, Chromium, Edge, Arc) was found. Set G0D_BROWSER_PATH to configure one.');
    }
    const next = new CdpSession({
      taskId,
      binaryPath,
      viewport,
      headless,
      profileDir,
      onEvent: this.onEvent,
      getOutboundOptions: this.getOutboundOptions,
      onUnexpectedExit: (dead) => this._handleUnexpectedExit(taskId, dead),
    });
    this.sessions.set(taskId, next);
    try {
      await next.start();
      const settings = normalizeBrowserSettings(this.getSettings?.());
      if (this.screencastWatchers.has(taskId) && settings.liveMirror) {
        await next.startScreencast().catch(() => {});
      }
      return next;
    } catch (err) {
      if (this.sessions.get(taskId) === next) this.sessions.delete(taskId);
      await next.close().catch(() => {});
      throw err;
    }
  }

  _getOrCreate(taskId, viewport, opts = {}) {
    return this._serialize(taskId, () => this._launchSession(taskId, viewport, opts));
  }

  getLatestScreenshot(taskId) {
    const session = this.sessions.get(taskId);
    if (!this._isLive(session) || !session.latestScreenshot) return null;
    return {
      buffer: session.latestScreenshot,
      seq: session.screenshotSeq,
      url: session.lastUrl,
      title: session.lastTitle,
    };
  }

  getLatestFrame(taskId) {
    const session = this.sessions.get(taskId);
    if (!this._isLive(session)) return null;
    if (session.latestFrame?.buffer) return session.latestFrame;
    if (session.latestScreenshot) {
      return {
        buffer: session.latestScreenshot,
        mime: 'image/png',
        seq: session.screenshotSeq,
        width: session.viewport.width,
        height: session.viewport.height,
        time: session.lastUsedAt,
      };
    }
    return null;
  }

  agentOrigin(taskId) {
    if (this.takeoverGates.get(taskId)?.active) return null;
    const session = this.sessions.get(taskId);
    return this._isLive(session) ? browserOrigin(session.lastUrl) : null;
  }

  getStatus(taskId) {
    const settings = normalizeBrowserSettings(this.getSettings?.());
    const session = this.sessions.get(taskId);
    const active = this._isLive(session);
    return {
      active,
      headless: active ? session.headless : this._shouldRunHeadless(taskId),
      visibleWindow: active ? !session.headless : !this._shouldRunHeadless(taskId),
      url: active ? session.lastUrl : null,
      title: active ? session.lastTitle : null,
      viewport: active ? session.viewport : { width: 1280, height: 800 },
      screencastActive: active ? Boolean(session.screencastActive) : false,
      hasFrame: active ? Boolean(session.latestFrame?.buffer || session.latestScreenshot) : false,
      frameSeq: active ? session.frameSeq : 0,
      lastAction: active ? session.lastAction : null,
      consoleErrors: active ? session.consoleLogs.slice(-15) : [],
      takeover: Boolean(this.takeoverGates.get(taskId)?.active),
      takeoverId: this.takeoverGates.get(taskId)?.id ?? null,
      settings,
    };
  }

  _assertAgentTurn(taskId, signal) {
    if (signal?.aborted) throw fault('BROWSER_CANCELLED', 'Browser operation cancelled.');
    if (this.takeoverGates.get(taskId)?.active) throw fault('BROWSER_HUMAN_TAKEOVER', 'Owner took control before this action ran. Retry after Human Takeover ends.');
  }

  async _waitIfTakeover(taskId, signal = null) {
    if (signal?.aborted) throw fault('BROWSER_CANCELLED', 'Browser operation cancelled.');
    const gate = this.takeoverGates.get(taskId);
    if (!gate?.active || !gate.promise) return;
    if (signal?.aborted) throw fault('BROWSER_CANCELLED', 'Browser operation cancelled while paused for Human Takeover.');
    if (!signal) {
      await gate.promise;
      return;
    }
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(fault('BROWSER_CANCELLED', 'Browser operation cancelled while paused for Human Takeover.'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([gate.promise, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  setTakeover(taskId, active) {
    const want = Boolean(active);
    const existing = this.takeoverGates.get(taskId);
    if (want) {
      if (!existing?.active) {
        let resolve;
        let reject;
        const promise = new Promise((r, j) => { resolve = r; reject = j; });
        promise.catch(() => {});
        this.takeoverGates.set(taskId, { id: randomBytes(12).toString('hex'), active: true, promise, resolve, reject });
        const sess = this.sessions.get(taskId);
        if (sess) sess.touch();
      }
    } else if (existing) {
      existing.active = false;
      this.takeoverGates.delete(taskId);
      try { existing.resolve?.(); } catch {}
    }
    const status = this.getStatus(taskId);
    if (this.onEvent) {
      try { this.onEvent({ type: 'browser.status', taskId, ...status }); } catch {}
    }
    return status;
  }

  async interact(taskId, action = {}, outboundOpts = {}) {
    const gate = this.takeoverGates.get(taskId);
    const session = this.sessions.get(taskId);
    return this._serialize(taskId, async () => {
      // Never deliver queued human input into another page session or a later handoff.
      if (!gate?.active || gate !== this.takeoverGates.get(taskId) || gate.id !== action.takeoverId ||
          session !== this.sessions.get(taskId)) throw fault('BROWSER_CONTROL_CHANGED', 'Take over the live browser before interacting.');
      if (!this._isLive(session)) throw fault('BROWSER_NOT_OPEN', 'No contained browser session is open for this task.');
      if (outboundOpts && Object.keys(outboundOpts).length) session.activeOutboundOpts = outboundOpts;
      session.touch();
      const kind = String(action.kind || '').toLowerCase();
      if (kind === 'click') {
        const x = Math.max(0, Math.round(Number(action.x) || 0));
        const y = Math.max(0, Math.round(Number(action.y) || 0));
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
        await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        await new Promise(r => setTimeout(r, 120));
        await session.captureScreenshot().catch(() => {});
        return { ok: true, kind: 'click', x, y, status: this.getStatus(taskId) };
      }
      if (kind === 'type') {
        const text = String(action.text || '').slice(0, 1000);
        if (text) await session.send('Input.insertText', { text });
        await new Promise(r => setTimeout(r, 80));
        await session.captureScreenshot().catch(() => {});
        return { ok: true, kind: 'type', length: text.length, status: this.getStatus(taskId) };
      }
      if (kind === 'key') {
        const key = String(action.key || 'Enter').slice(0, 32);
        const spec = parseKeySpec(key);
        await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...spec });
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...spec });
        await new Promise(r => setTimeout(r, 80));
        await session.captureScreenshot().catch(() => {});
        return { ok: true, kind: 'key', key, status: this.getStatus(taskId) };
      }
      if (kind === 'scroll') {
        const x = Math.max(0, Math.round(Number(action.x ?? 640)));
        const y = Math.max(0, Math.round(Number(action.y ?? 400)));
        const deltaY = Math.max(-1600, Math.min(1600, Math.round(Number(action.deltaY) || 240)));
        await session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
        await new Promise(r => setTimeout(r, 120));
        await session.captureScreenshot().catch(() => {});
        return { ok: true, kind: 'scroll', deltaY, status: this.getStatus(taskId) };
      }
      if (kind === 'navigate' && typeof action.url === 'string') {
        assertBrowserUrlAllowed(action.url, outboundOpts);
        await session.open({ url: action.url, waitMs: 300 }, outboundOpts);
        return { ok: true, kind: 'navigate', url: session.lastUrl, status: this.getStatus(taskId) };
      }
      throw fault('INVALID_INTERACT', 'Unsupported browser interaction kind.');
    });
  }

  async getGrounding(taskId) {
    await this._waitTransition(taskId);
    const session = this.sessions.get(taskId);
    if (!this._isLive(session)) return { ok: true, active: false, elements: [], viewport: { width: 1280, height: 800 } };
    session.touch();
    try {
      const evalRes = await session.send('Runtime.evaluate', { expression: GROUNDING_SCRIPT, returnByValue: true }, 4000);
      const val = evalRes?.result?.value || { elements: [], viewport: session.viewport };
      return { ok: true, active: true, elements: Array.isArray(val.elements) ? val.elements : [], viewport: val.viewport || session.viewport };
    } catch {
      return { ok: true, active: true, elements: [], viewport: session.viewport };
    }
  }

  async runPreviewQa(taskId, previewUrl, outboundOpts = {}, { signal = null } = {}) {
    if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Auto-QA cancelled.');
    assertBrowserUrlAllowed(previewUrl, outboundOpts);
    const binaryPath = await findChromiumBinary(process.env.G0D_BROWSER_PATH, { preferHeadlessShell: true });
    if (!binaryPath) {
      throw fault('BROWSER_UNAVAILABLE', 'No Chromium-compatible browser (Chrome, Brave, Chromium, Edge, Arc) was found. Set G0D_BROWSER_PATH to configure one.');
    }
    // Use an isolated, ephemeral headless session so Auto-QA never clobbers an active
    // browser.open session, never pops a visible window, never triggers the Live Browser dock,
    // and never leaves Chrome running after finishing.
    const session = new CdpSession({
      taskId: `${taskId || 'preview'}:qa:${Date.now()}`,
      binaryPath,
      viewport: { width: 1280, height: 800 },
      headless: true,
      getOutboundOptions: this.getOutboundOptions,
    });
    this.ephemeralSessions.add(session);
    const onAbort = () => { session.close().catch(() => {}); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Auto-QA cancelled.');
      await session.start();
      session.consoleLogs = [];
      await session.open({ url: previewUrl, waitMs: 500 }, outboundOpts);
      const probeExpr = `(() => {
        const textLen = (document.body?.innerText || '').trim().length;
        const canvasCount = document.querySelectorAll('canvas,svg').length;
        const brokenImgs = [...document.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth === 0).map(i => i.getAttribute('src') || 'img');
        const interactive = [...document.querySelectorAll('button,a[href],input,select,textarea,[role="button"]')];
        const unlabeledButtons = [...document.querySelectorAll('button')].filter(b => !(b.innerText || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim()).length;
        const overflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
        return {
          title: document.title || '',
          textLen,
          canvasCount,
          brokenImgs: brokenImgs.slice(0, 8),
          interactiveCount: interactive.length,
          unlabeledButtons,
          overflowPx,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      })()`;

      const desktopEval = await session.send('Runtime.evaluate', { expression: probeExpr, returnByValue: true }, 5000);
      const desktop = desktopEval?.result?.value || {};

      // Responsive check at mobile 390x844
      let mobile = {};
      try {
        await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }).catch(() => {});
        await new Promise(r => setTimeout(r, 150));
        const mobileEval = await session.send('Runtime.evaluate', { expression: probeExpr, returnByValue: true }, 4000);
        mobile = mobileEval?.result?.value || {};
      } catch {}

      const consoleErrors = (session.consoleLogs || []).filter(l => l.level === 'error' || l.level === 'network');
      const checks = [
        {
          id: 'render_non_empty',
          label: 'Non-empty render',
          passed: (desktop.textLen || 0) > 0 || (desktop.canvasCount || 0) > 0,
          detail: `${desktop.textLen || 0} chars · ${desktop.canvasCount || 0} canvas/svg`,
        },
        {
          id: 'zero_runtime_errors',
          label: 'Zero console/network errors',
          passed: consoleErrors.length === 0,
          detail: consoleErrors.length ? consoleErrors.slice(0, 3).map(e => e.message).join(' | ') : 'Clean console',
        },
        {
          id: 'no_broken_images',
          label: 'No broken images',
          passed: !Array.isArray(desktop.brokenImgs) || desktop.brokenImgs.length === 0,
          detail: desktop.brokenImgs?.length ? `Broken: ${desktop.brokenImgs.join(', ')}` : 'All images loaded',
        },
        {
          id: 'desktop_no_overflow',
          label: 'Desktop layout (1280px)',
          passed: (desktop.overflowPx || 0) <= 4,
          detail: (desktop.overflowPx || 0) > 4 ? `Horizontal overflow: +${desktop.overflowPx}px` : 'No horizontal overflow',
        },
        {
          id: 'mobile_no_overflow',
          label: 'Mobile layout (390px)',
          passed: (mobile.overflowPx || 0) <= 8,
          detail: (mobile.overflowPx || 0) > 8 ? `Horizontal overflow: +${mobile.overflowPx}px` : 'Responsive cleanly',
        },
        {
          id: 'accessible_buttons',
          label: 'Accessible controls',
          passed: (desktop.unlabeledButtons || 0) === 0,
          detail: desktop.unlabeledButtons ? `${desktop.unlabeledButtons} unlabeled <button> element(s)` : `${desktop.interactiveCount || 0} interactive elements verified`,
        },
      ];
      const passCount = checks.filter(c => c.passed).length;
      const score = Math.round((passCount / checks.length) * 100);
      return {
        ok: true,
        passed: passCount === checks.length,
        score,
        checks,
        consoleErrors: consoleErrors.slice(0, 10),
        screenshotUrl: null,
        summary: `Auto-QA ${passCount}/${checks.length} checks passed (${score}%).`,
      };
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      this.ephemeralSessions.delete(session);
      await session.close().catch(() => {});
    }
  }

  /**
   * Render a local loopback preview/artifact URL in an isolated, ephemeral headless Chromium
   * session to produce a PNG screenshot, a PDF via CDP Page.printToPDF, and layout telemetry.
   * Never touches or interrupts any live interactive browser session for the task.
   */
  async renderPreviewUrl(taskId, localUrl, {
    wantPng = true,
    wantPdf = false,
    fullPage = true,
    viewport = { width: 1280, height: 800 },
    waitMs = 350,
    pdfOptions = null,
    outboundOpts = {},
    signal = null,
  } = {}) {
    if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Artifact render cancelled.');
    let parsed;
    try { parsed = new URL(String(localUrl || '')); }
    catch { throw fault('INVALID_RENDER_URL', 'Artifact render requires a valid local http://127.0.0.1 URL.'); }
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
      throw fault('INVALID_RENDER_URL', 'Artifact render only allows local loopback URLs.');
    }
    assertBrowserUrlAllowed(parsed.toString(), outboundOpts);

    const binaryPath = await findChromiumBinary(process.env.G0D_BROWSER_PATH, { preferHeadlessShell: true });
    if (!binaryPath) {
      throw fault('BROWSER_UNAVAILABLE', 'No Chromium-compatible browser (Chrome, Brave, Chromium, Edge, Arc) was found. Set G0D_BROWSER_PATH to configure one.');
    }

    const vpW = Math.max(320, Math.min(2560, Math.round(Number(viewport?.width) || 1280)));
    const vpH = Math.max(320, Math.min(2560, Math.round(Number(viewport?.height) || 800)));
    const settleMs = Math.max(0, Math.min(5000, Math.round(Number(waitMs) || 350)));

    const session = new CdpSession({
      taskId: `${taskId || 'artifact'}:render:${Date.now()}`,
      binaryPath,
      viewport: { width: vpW, height: vpH },
      headless: true,
      getOutboundOptions: this.getOutboundOptions,
    });
    this.ephemeralSessions.add(session);
    const onAbort = () => { session.close().catch(() => {}); };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Artifact render cancelled.');
      await session.start();
      session.consoleLogs = [];
      await session.open({ url: parsed.toString(), waitMs: settleMs }, outboundOpts);
      // Wait briefly for web/system fonts to finish loading so layout measurements are accurate
      await session.send('Runtime.evaluate', {
        expression: 'Promise.race([document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve(), new Promise(r => setTimeout(r, 1500))])',
        awaitPromise: true,
      }, 3000).catch(() => {});

      const probeExpr = `(() => {
        const textLen = (document.body?.innerText || '').trim().length;
        const canvasCount = document.querySelectorAll('canvas,svg').length;
        const brokenImages = [...document.querySelectorAll('img')]
          .filter(i => i.complete && i.naturalWidth === 0)
          .map(i => String(i.getAttribute('src') || 'img').slice(0, 120))
          .slice(0, 8);
        const scrollWidth = Math.round(document.documentElement.scrollWidth || 0);
        const scrollHeight = Math.round(document.documentElement.scrollHeight || 0);
        const overflowPx = Math.max(0, scrollWidth - window.innerWidth);
        return {
          title: String(document.title || '').slice(0, 160),
          width: window.innerWidth,
          height: window.innerHeight,
          scrollWidth,
          scrollHeight,
          overflowPx,
          textLen,
          canvasCount,
          brokenImages,
        };
      })()`;

      const probeRes = await session.send('Runtime.evaluate', { expression: probeExpr, returnByValue: true }, 5000).catch(() => null);
      const probed = probeRes?.result?.value || {};
      const consoleErrors = (session.consoleLogs || [])
        .filter(l => l.level === 'error' || l.level === 'network')
        .map(l => String(l.message || '').slice(0, 240))
        .slice(0, 10);

      let pngBuffer = null;
      if (wantPng) {
        const shotRes = await session.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          ...(fullPage ? { captureBeyondViewport: true } : {}),
        }, 20000);
        pngBuffer = Buffer.from(shotRes?.data || '', 'base64');
      }

      let pdfBuffer = null;
      if (wantPdf) {
        const opts = pdfOptions && typeof pdfOptions === 'object' ? pdfOptions : {
          landscape: false,
          displayHeaderFooter: false,
          printBackground: true,
          preferCSSPageSize: true,
          scale: 1,
          paperWidth: 8.5,
          paperHeight: 11,
          marginTop: 0.55,
          marginBottom: 0.55,
          marginLeft: 0.55,
          marginRight: 0.55,
        };
        const pdfRes = await session.send('Page.printToPDF', opts, 30000);
        pdfBuffer = Buffer.from(pdfRes?.data || '', 'base64');
      }

      return {
        ok: true,
        pngBuffer,
        pdfBuffer,
        layout: {
          title: String(probed.title || ''),
          width: Number(probed.width) || vpW,
          height: Number(probed.height) || vpH,
          scrollWidth: Number(probed.scrollWidth) || vpW,
          scrollHeight: Number(probed.scrollHeight) || vpH,
          overflowPx: Number(probed.overflowPx) || 0,
          textLen: Number(probed.textLen) || 0,
          canvasCount: Number(probed.canvasCount) || 0,
          brokenImages: Array.isArray(probed.brokenImages) ? probed.brokenImages : [],
          consoleErrors,
        },
      };
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      this.ephemeralSessions.delete(session);
      await session.close().catch(() => {});
    }
  }

  async setScreencastWatching(taskId, watching) {
    if (watching) this.screencastWatchers.add(taskId);
    else this.screencastWatchers.delete(taskId);
    await this._waitTransition(taskId);
    const session = this.sessions.get(taskId);
    if (!this._isLive(session)) {
      return this.getStatus(taskId);
    }
    const isWatching = this.screencastWatchers.has(taskId);
    const settings = normalizeBrowserSettings(this.getSettings?.());
    if (isWatching && settings.liveMirror) {
      await session.startScreencast().catch(() => {});
    } else if (!isWatching) {
      await session.stopScreencast().catch(() => {});
    }
    return this.getStatus(taskId);
  }

  async stopAllScreencasts() {
    await Promise.all([...this.sessions.values()].map(s => s.stopScreencast().catch(() => {})));
  }

  setSessionMode(taskId, { visibleWindow }, outboundOpts = {}) {
    return this._serialize(taskId, async () => {
      const wantVisible = Boolean(visibleWindow);
      this.sessionVisibleOverrides.set(taskId, wantVisible);
      const targetHeadless = (this.forceHeadless || process.env.G0D_FORCE_HEADLESS === '1' || process.env.NODE_ENV === 'test') ? true : !wantVisible;
      const session = this.sessions.get(taskId);
      if (!this._isLive(session)) {
        return this.getStatus(taskId);
      }
      if (session.headless === targetHeadless) return this.getStatus(taskId);
      // Query live location.href before closing so post-login navigation in a visible window is preserved!
      let prevUrl = session.lastUrl;
      try {
        const loc = await session.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, 1500);
        if (typeof loc?.result?.value === 'string' && loc.result.value) prevUrl = loc.result.value;
      } catch {}
      const prevViewport = session.viewport;
      const preservedProfileDir = session.profileDir;
      this.sessions.delete(taskId);
      await session.close({ preserveProfile: true });
      let next;
      try {
        next = await this._launchSession(taskId, prevViewport, { profileDir: preservedProfileDir, headlessOverride: targetHeadless });
        if (prevUrl && prevUrl !== 'about:blank') {
          try {
            assertBrowserUrlAllowed(prevUrl, outboundOpts);
            await next.open({ url: prevUrl, waitMs: 250 }, outboundOpts);
          } catch {}
        } else {
          await next.captureScreenshot().catch(() => {});
        }
        if (this.onEvent) {
          try {
            this.onEvent({
              type: 'browser.status',
              taskId,
              active: true,
              headless: next.headless,
              visibleWindow: !next.headless,
              url: next.lastUrl,
              title: next.lastTitle,
              viewport: next.viewport,
              screencastActive: next.screencastActive,
            });
          } catch {}
        }
      } catch (err) {
        if (preservedProfileDir) await removeBrowserProfile(preservedProfileDir);
        throw err;
      }
      return this.getStatus(taskId);
    });
  }

  async open(taskId, args, outboundOpts, { signal = null } = {}) {
    await this._waitIfTakeover(taskId, signal);
    // Validate URL before even launching a browser process!
    assertBrowserUrlAllowed(args?.url, outboundOpts);
    return this._serialize(taskId, async () => {
      this._assertAgentTurn(taskId, signal);
      const session = await this._launchSession(taskId, args?.viewport);
      this._assertAgentTurn(taskId, signal);
      return await session.open(args, outboundOpts, { assertActive: () => this._assertAgentTurn(taskId, signal) });
    });
  }

  async snapshot(taskId, args, { signal = null } = {}) {
    await this._waitIfTakeover(taskId, signal);
    return this._serialize(taskId, async () => {
      this._assertAgentTurn(taskId, signal);
      const session = this.sessions.get(taskId);
      if (!this._isLive(session)) throw fault('BROWSER_NOT_OPEN', 'No contained browser session is open for this task. Call browser.open first.');
      session.touch();
      const snap = await session.snapshot(args);
      return {
        ok: true,
        ...snap,
        ...(session.screenshotSeq ? { screenshotUrl: `/api/tasks/${encodeURIComponent(taskId)}/browser/screenshot?v=${session.screenshotSeq}` } : {}),
      };
    });
  }

  async reviewTarget(taskId, args, signal) {
    return this._serialize(taskId, async () => {
      this._assertAgentTurn(taskId, signal);
      const session = this.sessions.get(taskId);
      if (!this._isLive(session)) return null;
      return session.reviewTarget(args);
    });
  }

  async act(taskId, args, outboundOpts, { signal = null, reviewedTarget = null, uploadFiles = null } = {}) {
    await this._waitIfTakeover(taskId, signal);
    return this._serialize(taskId, async () => {
      this._assertAgentTurn(taskId, signal);
      const session = this.sessions.get(taskId);
      if (!this._isLive(session)) throw fault('BROWSER_NOT_OPEN', 'No contained browser session is open for this task. Call browser.open first.');
      if (reviewedTarget) {
        const fresh = await session.reviewTarget(args);
        this._assertAgentTurn(taskId, signal);
        if (fresh.fingerprint !== reviewedTarget) throw fault('PERMISSION_DENIED', 'Page or control changed after review. Inspect it again.');
      }
      return await session.act(args, outboundOpts, { assertActive: () => this._assertAgentTurn(taskId, signal), uploadFiles });
    });
  }

  async screenshot(taskId, args, { signal = null } = {}) {
    await this._waitIfTakeover(taskId, signal);
    return this._serialize(taskId, async () => {
      this._assertAgentTurn(taskId, signal);
      const session = this.sessions.get(taskId);
      if (!this._isLive(session)) throw fault('BROWSER_NOT_OPEN', 'No contained browser session is open for this task. Call browser.open first.');
      session.touch();
      const vp = args?.viewport;
      const prevViewport = { ...session.viewport };
      let vpChanged = false;
      if (vp && Number.isInteger(vp.width) && Number.isInteger(vp.height)) {
        const nextVp = {
          width: Math.max(320, Math.min(2560, vp.width)),
          height: Math.max(240, Math.min(2000, vp.height)),
        };
        session.viewport = nextVp;
        vpChanged = true;
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: nextVp.width,
          height: nextVp.height,
          deviceScaleFactor: 1,
          mobile: nextVp.width <= 540,
        }).catch(() => {});
      }
      let shot;
      let captureVp;
      try {
        shot = await session.captureScreenshot(args);
        captureVp = { ...session.viewport };
      } finally {
        if (vpChanged) {
          session.viewport = prevViewport;
          if (session.headless) {
            await session.send('Emulation.setDeviceMetricsOverride', {
              width: prevViewport.width,
              height: prevViewport.height,
              deviceScaleFactor: 1,
              mobile: false,
            }).catch(() => {});
          } else {
            await session.send('Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
          }
        }
      }
      return {
        ok: true,
        url: session.lastUrl,
        title: session.lastTitle,
        viewport: captureVp,
        screenshotUrl: shot.screenshotUrl,
        bytes: shot.bytes,
      };
    });
  }

  async evaluate(taskId, args, outboundOpts = {}, { signal = null, reviewedTarget = null } = {}) {
    await this._waitIfTakeover(taskId, signal);
    return this._serialize(taskId, async () => {
      this._assertAgentTurn(taskId, signal);
      const session = this.sessions.get(taskId);
      if (!this._isLive(session)) throw fault('BROWSER_NOT_OPEN', 'No contained browser session is open for this task. Call browser.open first.');
      if (reviewedTarget) {
        const fresh = await session.reviewTarget(args);
        this._assertAgentTurn(taskId, signal);
        if (fresh.fingerprint !== reviewedTarget) throw fault('PERMISSION_DENIED', 'Page or control changed after review. Inspect it again.');
      }
      return await session.evaluate(args, outboundOpts);
    });
  }

  closeSession(taskId, { resetPreferences = false } = {}) {
    // Immediately unblock Human Takeover and close any live CDP session BEFORE queuing on _serialize,
    // so cancel/close never stalls behind a slow open/navigate/snapshot operation.
    const gateNow = this.takeoverGates.get(taskId);
    if (gateNow) {
      gateNow.active = false;
      this.takeoverGates.delete(taskId);
      try { (gateNow.reject || gateNow.resolve)?.(fault('BROWSER_CLOSED', 'Contained browser session closed during Human Takeover.')); } catch {}
    }
    const liveNow = this.sessions.get(taskId);
    let liveClosePromise = null, closeError;
    if (liveNow) {
      this.sessions.delete(taskId);
      liveClosePromise = liveNow.close().catch(err => { closeError = err; });
    }
    return this._serialize(taskId, async () => {
      if (resetPreferences) {
        this.sessionVisibleOverrides.delete(taskId);
        this.screencastWatchers.delete(taskId);
      }
      if (liveClosePromise) await liveClosePromise;
      const session = this.sessions.get(taskId);
      if (session) {
        this.sessions.delete(taskId);
        await session.close();
      }
      if (closeError) throw closeError;
      return { ok: true, closed: Boolean(liveNow || session) };
    });
  }

  async closeAllSessions() {
    const all = [...new Set([...this.sessions.keys(), ...this.transitions.keys(), ...this.takeoverGates.keys()])];
    const ephemerals = [...this.ephemeralSessions];
    this.ephemeralSessions.clear();
    await Promise.all([
      ...all.map(id => this.closeSession(id, { resetPreferences: true }).catch(() => {})),
      ...ephemerals.map(s => s.close().catch(() => {})),
    ]);
    this.sessionVisibleOverrides?.clear?.();
    this.screencastWatchers?.clear?.();
  }

  async closeAll() {
    clearInterval(this.reapTimer);
    this.reapTimer = null;
    await this.closeAllSessions();
  }
}
