import { networkLocked } from './privacy.mjs';
import { createHash } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { APP_VERSION } from './version.mjs';

const execFileAsync = promisify(execFile);

export const UPDATES_REPO = 'elder-plinius/G0DC0D3';
export const RELEASES_API_URL = `https://api.github.com/repos/${UPDATES_REPO}/releases/latest`;
export const RELEASES_WEB_URL = `https://github.com/${UPDATES_REPO}/releases`;
export const SITE_URL = 'https://godcode.gg';

const MAX_RELEASE_BYTES = 256 * 1024;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const ALLOWED_GITHUB_PREFIX = `/${UPDATES_REPO}/releases`;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: match[4] || '' };
}

export function compareSemver(aRaw, bRaw) {
  const a = typeof aRaw === 'string' ? parseSemver(aRaw) : aRaw;
  const b = typeof bRaw === 'string' ? parseSemver(bRaw) : bRaw;
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  const aParts = a.prerelease.split('.');
  const bParts = b.prerelease.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) {
      const diff = Number(ap) - Number(bp);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ap !== bp) {
      return ap > bp ? 1 : -1;
    }
  }
  return 0;
}

export function sanitizeReleaseUrl(rawUrl, fallback = RELEASES_WEB_URL) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return fallback;
    const host = parsed.hostname.toLowerCase();
    if (host === 'github.com' && (parsed.pathname === ALLOWED_GITHUB_PREFIX || parsed.pathname.startsWith(`${ALLOWED_GITHUB_PREFIX}/`))) {
      return parsed.href;
    }
    if (host === 'godcode.gg' || host === 'www.godcode.gg') {
      return parsed.href;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function pickPlatformAsset(assets, { platform = process.platform, arch = process.arch } = {}) {
  if (!Array.isArray(assets) || !assets.length) return null;
  const safe = assets
    .filter(a => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string')
    .map(a => {
      const url = sanitizeReleaseUrl(a.browser_download_url, '');
      return url ? { name: a.name.trim(), url, size: Number.isFinite(Number(a.size)) ? Number(a.size) : null } : null;
    })
    .filter(Boolean);
  if (!safe.length) return null;
  const archTokens = arch === 'arm64' ? ['arm64', 'aarch64', 'apple'] : arch === 'x64' ? ['x64', 'x86_64', 'amd64', 'intel'] : [arch];
  const otherArchTokens = arch === 'arm64' ? ['x64', 'x86_64', 'amd64', 'intel'] : arch === 'x64' ? ['arm64', 'aarch64', 'apple'] : [];
  const score = (asset) => {
    const lower = asset.name.toLowerCase();
    if (lower.endsWith('.sha256') || lower.endsWith('.sig') || lower.endsWith('.asc') || lower.includes('checksum')) return -1;
    if (otherArchTokens.some(tok => lower.includes(tok)) && !archTokens.some(tok => lower.includes(tok)) && !lower.includes('universal')) return -1;
    let s = 0;
    if (platform === 'darwin') {
      if (lower.endsWith('.dmg')) s += 50;
      else if (lower.endsWith('.pkg')) s += 35;
      else if (lower.endsWith('.zip') && (lower.includes('mac') || lower.includes('darwin'))) s += 25;
      else return -1;
    } else if (platform === 'linux') {
      if (lower.endsWith('.appimage') || lower.endsWith('.tar.gz') || lower.endsWith('.deb')) s += 40;
      else return -1;
    } else if (platform === 'win32') {
      if (lower.endsWith('.exe') || lower.endsWith('.msi')) s += 40;
      else if (lower.endsWith('.zip') && !lower.includes('mac') && !lower.includes('darwin') && !lower.includes('linux')) s += 40;
      else return -1;
    } else {
      return -1;
    }
    if (archTokens.some(tok => lower.includes(tok))) s += 15;
    else if (lower.includes('universal')) s += 10;
    return s;
  };
  let best = null;
  let bestScore = -1;
  for (const asset of safe) {
    const sc = score(asset);
    if (sc > bestScore) {
      bestScore = sc;
      best = asset;
    }
  }
  return bestScore >= 0 ? best : null;
}

export function summarizeReleaseNotes(body, maxChars = 480) {
  const cleaned = String(body || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…` : cleaned;
}

async function readBoundedText(response, maxBytes = MAX_RELEASE_BYTES) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('Update metadata response exceeded maximum allowed size.'), { status: 502, code: 'UPDATE_RESPONSE_TOO_LARGE' });
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('Update metadata response exceeded maximum allowed size.'), { status: 502, code: 'UPDATE_RESPONSE_TOO_LARGE' });
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function checkForUpdates({
  currentVersion = APP_VERSION,
  privacy = null,
  fetchImpl = fetch,
  timeoutMs = 8000,
  platform = process.platform,
  arch = process.arch,
  etag = null,
  signal,
} = {}) {
  if (networkLocked(privacy)) {
    throw Object.assign(
      new Error('Update checks are disabled while Local-Only privacy mode is enabled.'),
      { status: 403, code: 'PRIVACY_LOCAL_ONLY' }
    );
  }
  const normalizedCurrent = String(currentVersion || APP_VERSION).trim().replace(/^v/i, '');
  const reqHeaders = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'G0DC0D3-UpdateCheck',
  };
  if (typeof etag === 'string' && etag.trim()) {
    reqHeaders['If-None-Match'] = etag.trim();
  }
  let response;
  try {
    const timeout = AbortSignal.timeout(Math.max(1000, Math.min(20000, Number(timeoutMs) || 8000)));
    response = await fetchImpl(RELEASES_API_URL, {
      method: 'GET',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: reqHeaders,
    });
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw Object.assign(
      new Error(isTimeout ? 'Update check timed out while contacting GitHub Releases.' : 'Could not reach GitHub Releases. Check your network connection or visit godcode.gg.'),
      { status: 502, code: isTimeout ? 'UPDATE_CHECK_TIMEOUT' : 'UPDATE_CHECK_FAILED' }
    );
  }
  if (response.status === 304) {
    await response.body?.cancel?.().catch(() => {});
    return { notModified: true, checkedAt: new Date().toISOString(), etag: response.headers?.get?.('etag') || etag || null };
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    const detail = response.status === 403 || response.status === 429
      ? 'GitHub API rate limit reached. Try again later or check github.com/elder-plinius/G0DC0D3/releases.'
      : `GitHub Releases returned HTTP ${response.status}.`;
    throw Object.assign(new Error(detail), { status: 502, code: 'UPDATE_CHECK_HTTP_ERROR' });
  }
  const responseEtag = response.headers?.get?.('etag') || null;
  let rawText;
  try {
    rawText = await readBoundedText(response, MAX_RELEASE_BYTES);
  } catch (error) {
    if (error?.code === 'UPDATE_RESPONSE_TOO_LARGE') throw error;
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw Object.assign(
      new Error(isTimeout ? 'Update check timed out while reading GitHub Releases metadata.' : 'Failed to read GitHub Releases metadata.'),
      { status: 502, code: isTimeout ? 'UPDATE_CHECK_TIMEOUT' : 'UPDATE_CHECK_FAILED' }
    );
  }
  let release;
  try {
    release = JSON.parse(rawText);
  } catch {
    throw Object.assign(new Error('GitHub Releases returned invalid JSON.'), { status: 502, code: 'UPDATE_CHECK_BAD_JSON' });
  }
  const tagName = String(release?.tag_name || '').trim();
  const parsedLatest = parseSemver(tagName);
  if (!release || typeof release !== 'object' || release.draft || release.prerelease || parsedLatest?.prerelease) {
    return {
      checkedAt: new Date().toISOString(),
      currentVersion: normalizedCurrent,
      latestVersion: normalizedCurrent,
      tagName: `v${normalizedCurrent}`,
      updateAvailable: false,
      status: 'up_to_date',
      releaseName: `v${normalizedCurrent}`,
      publishedAt: null,
      releaseUrl: RELEASES_WEB_URL,
      siteUrl: SITE_URL,
      downloadAsset: null,
      checksumAsset: null,
      notesPreview: '',
      etag: responseEtag,
    };
  }
  if (!parsedLatest) {
    throw Object.assign(new Error('Latest release tag is not a valid semantic version.'), { status: 502, code: 'UPDATE_CHECK_BAD_VERSION' });
  }
  const latestVersion = `${parsedLatest.major}.${parsedLatest.minor}.${parsedLatest.patch}`;
  const cmp = compareSemver(latestVersion, normalizedCurrent);
  const updateAvailable = cmp > 0;
  const status = cmp > 0 ? 'update_available' : cmp < 0 ? 'ahead' : 'up_to_date';
  const downloadAsset = pickPlatformAsset(release.assets, { platform, arch });
  const checksumAsset = downloadAsset ? pickChecksumAsset(release.assets, downloadAsset.name) : null;
  return {
    checkedAt: new Date().toISOString(),
    currentVersion: normalizedCurrent,
    latestVersion,
    tagName: tagName || `v${latestVersion}`,
    updateAvailable,
    status,
    releaseName: String(release.name || tagName || `v${latestVersion}`).trim().slice(0, 120),
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    releaseUrl: sanitizeReleaseUrl(release.html_url, RELEASES_WEB_URL),
    siteUrl: SITE_URL,
    downloadAsset,
    checksumAsset,
    notesPreview: summarizeReleaseNotes(release.body),
    etag: responseEtag,
  };
}

export function sanitizeDownloadUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return '';
    const host = parsed.hostname.toLowerCase();
    if (host === 'github.com') {
      return parsed.pathname.startsWith(`${ALLOWED_GITHUB_PREFIX}/`) ? parsed.href : '';
    }
    if (ALLOWED_DOWNLOAD_HOSTS.has(host)) return parsed.href;
    return '';
  } catch {
    return '';
  }
}

export function pickChecksumAsset(assets, assetName = '') {
  if (!Array.isArray(assets) || !assets.length) return null;
  const targetLower = String(assetName || '').toLowerCase();
  let fallbackSums = null;
  for (const a of assets) {
    if (!a || typeof a.name !== 'string' || typeof a.browser_download_url !== 'string') continue;
    const url = sanitizeReleaseUrl(a.browser_download_url, '');
    if (!url) continue;
    const name = a.name.trim();
    const lower = name.toLowerCase();
    if (targetLower && lower === `${targetLower}.sha256`) {
      return { name, url };
    }
    if (!fallbackSums && (lower === 'sha256sums.txt' || lower === 'sha256sums' || lower === 'checksums.txt')) {
      fallbackSums = { name, url };
    }
  }
  return fallbackSums;
}

export function parseChecksumForAsset(text, assetName) {
  const target = path.basename(String(assetName || '')).toLowerCase();
  if (!target || typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 1 && /^[a-f0-9]{64}$/i.test(lines[0])) {
    return lines[0].toLowerCase();
  }
  for (const line of lines) {
    const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
    if (!m) continue;
    const file = path.basename(m[2].trim()).toLowerCase();
    if (file === target) return m[1].toLowerCase();
  }
  return null;
}

export async function detectAppBundlePath({ env = process.env, execPath = process.execPath, platform = process.platform } = {}) {
  if (platform !== 'darwin') return { bundlePath: null, canAutoInstall: false, reason: 'non_macos' };
  let candidate = typeof env?.G0D_APP_BUNDLE === 'string' && env.G0D_APP_BUNDLE.trim() ? env.G0D_APP_BUNDLE.trim() : null;
  if (!candidate && typeof execPath === 'string') {
    const idx = execPath.indexOf('.app/');
    if (idx > 0) candidate = execPath.slice(0, idx + 4);
  }
  if (!candidate || !candidate.endsWith('.app')) {
    return { bundlePath: null, canAutoInstall: false, reason: 'source_checkout' };
  }
  const resolved = path.resolve(candidate);
  if (resolved.startsWith('/Volumes/')) {
    return { bundlePath: resolved, canAutoInstall: false, reason: 'readonly_volume' };
  }
  try {
    await fs.access(resolved, fs.constants.W_OK);
    await fs.access(path.dirname(resolved), fs.constants.W_OK);
    return { bundlePath: resolved, canAutoInstall: true, reason: 'writable_bundle' };
  } catch {
    return { bundlePath: resolved, canAutoInstall: false, reason: 'not_writable' };
  }
}

async function fetchAllowlistedDownload(startUrl, { fetchImpl = fetch, timeoutMs = 120000, signal = null, isLocalOnly = () => false } = {}) {
  let current = sanitizeDownloadUrl(startUrl);
  if (!current) {
    throw Object.assign(new Error('Update download URL is not on an allowlisted GitHub Releases host.'), { status: 400, code: 'UPDATE_URL_DENIED' });
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Recheck before each network hop, including redirects and the installer
    // request following a potentially slow checksum lookup.
    if (isLocalOnly()) throw Object.assign(new Error('Update downloads are disabled in Local-Only mode.'), { status: 403, code: 'PRIVACY_LOCAL_ONLY' });
    // The limit covers waiting for an answer. A large file on a slow connection may take longer: the reader stops only when nothing arrives.
    const waiting = new AbortController(), timer = setTimeout(() => waiting.abort(new DOMException('The download server did not answer in time.', 'TimeoutError')), timeoutMs);
    let res;
    try {
      res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal,
        headers: { 'User-Agent': 'G0DC0D3-AutoUpdater' },
      });
    } finally { clearTimeout(timer); }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location') || '';
      await res.body?.cancel?.().catch(() => {});
      const nextUrl = sanitizeDownloadUrl(loc ? new URL(loc, current).href : '');
      if (!nextUrl) {
        throw Object.assign(new Error('Update download redirected to a non-allowlisted host.'), { status: 502, code: 'UPDATE_REDIRECT_DENIED' });
      }
      current = nextUrl;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`Update download failed with HTTP ${res.status}.`), { status: 502, code: 'UPDATE_DOWNLOAD_HTTP_ERROR' });
    }
    return res;
  }
  throw Object.assign(new Error('Update download exceeded maximum redirects.'), { status: 502, code: 'UPDATE_TOO_MANY_REDIRECTS' });
}

async function hashFileSha256(filePath, copyTo = null) {
  const hash = createHash('sha256');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fh = await fs.open(filePath, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DOWNLOAD_BYTES) return null;
    const buf = Buffer.allocUnsafe(256 * 1024);
    let remaining = stat.size;
    while (remaining > 0) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, remaining), null);
      if (!bytesRead) return null;
      remaining -= bytesRead;
      hash.update(buf.subarray(0, bytesRead));
      if (copyTo) {
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await copyTo.write(buf, offset, bytesRead - offset);
          if (!bytesWritten) throw new Error('Could not write the verified installer copy.');
          offset += bytesWritten;
        }
      }
    }
    const after = await fh.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) return null;
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

export function parseMacCodesignDetails(rawOutput = '') {
  const text = String(rawOutput || '');
  const adhoc = /(?:^|\n)Signature=adhoc(?:\r?\n|$)/i.test(text);
  const teamMatch = text.match(/(?:^|\n)TeamIdentifier=([^\r\n]+)/);
  const rawTeam = teamMatch ? teamMatch[1].trim() : '';
  const teamId = rawTeam && rawTeam.toLowerCase() !== 'not set' ? rawTeam : null;
  const authorities = [...text.matchAll(/(?:^|\n)Authority=([^\r\n]+)/g)].map(m => m[1].trim());
  const hasDeveloperId = authorities.some(a => a.startsWith('Developer ID Application:'));
  return { adhoc, teamId, authorities, hasDeveloperId };
}

export function verifyMacAppSignature(rawOutput, { requireDeveloperId = true, expectedTeamId = null } = {}) {
  const details = parseMacCodesignDetails(rawOutput);
  if (details.adhoc) {
    throw new Error('Update rejected: macOS bundle has an ad-hoc signature (Developer ID signing is required).');
  }
  if (!details.teamId) {
    throw new Error('Update rejected: macOS bundle is missing a valid Apple TeamIdentifier.');
  }
  if (requireDeveloperId && !details.hasDeveloperId) {
    throw new Error('Update rejected: macOS bundle is not signed with a Developer ID Application certificate.');
  }
  if (expectedTeamId && details.teamId !== expectedTeamId) {
    throw new Error(`Update rejected: macOS bundle TeamIdentifier (${details.teamId}) does not match installed app (${expectedTeamId}).`);
  }
  return details;
}

function parseHdiutilMountPoint(plistXml) {
  const matches = [...String(plistXml || '').matchAll(/<key>mount-point<\/key>\s*<string>([^<]+)<\/string>/g)];
  return matches.length ? matches[matches.length - 1][1].trim() : null;
}

export function createUpdateManager({
  dataDir,
  currentVersion = APP_VERSION,
  getPrivacy = () => ({ localOnly: false }),
  getPolicySignal = () => null,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fetchImpl = fetch,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  checkIntervalMs = 6 * 60 * 60 * 1000,
  initialDelayMs = 12 * 1000,
} = {}) {
  const prefsPath = dataDir ? path.join(dataDir, 'update-prefs.json') : null;
  const updatesDir = dataDir ? path.join(dataDir, 'updates') : null;
  const normalizedCurrent = String(currentVersion || APP_VERSION).trim().replace(/^v/i, '');

  let prefs = { autoCheck: true, autoDownload: true, skippedVersion: null };
  let state = 'idle'; // idle | checking | up_to_date | ahead | available | downloading | verifying | ready | installing | error
  let latest = null;
  let lastCheckedAt = null;
  let lastEtag = null;
  let error = null;
  let progress = { bytesDownloaded: 0, totalBytes: 0, percent: 0 };
  let stagedFile = null; // { path, name, version, sha256, verifiedSha256, size }
  let bundleInfo = { bundlePath: null, canAutoInstall: false, reason: 'unknown' };
  let finder = null;
  let activeCheckPromise = null;
  let activeDownloadPromise = null;
  let installing = false;
  const lifetime = new AbortController();
  function requestSignal() {
    const policy = getPolicySignal();
    return policy ? AbortSignal.any([lifetime.signal, policy]) : lifetime.signal;
  }
  let initialTimer = null;
  let intervalTimer = null;
  let pendingPrefs = Promise.resolve();

  async function inspectBundle() {
    const info = await detectAppBundlePath({ env, platform });
    if (!info.bundlePath) return info;
    // A writable Applications folder alone does not authorize an unattended swap.
    const signed = await execFileImpl('/usr/bin/codesign', ['-dvv', info.bundlePath], { timeout: 15000 });
    const signature = parseMacCodesignDetails([signed.stdout, signed.stderr].join('\n'));
    return { ...info, signature, canAutoInstall: Boolean(info.canAutoInstall && signature.hasDeveloperId &&
      signature.teamId && !signature.adhoc && Number(env?.G0D_NATIVE_PID) > 0) };
  }

  async function loadPrefs() {
    if (!prefsPath) return;
    try {
      const raw = JSON.parse(await fs.readFile(prefsPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.autoCheck === 'boolean') prefs.autoCheck = raw.autoCheck;
        if (typeof raw.autoDownload === 'boolean') prefs.autoDownload = raw.autoDownload;
        if (typeof raw.skippedVersion === 'string' || raw.skippedVersion === null) prefs.skippedVersion = raw.skippedVersion;
      }
    } catch {}
  }

  async function savePrefs(next) {
    if (!prefsPath) return;
    await fs.mkdir(path.dirname(prefsPath), { recursive: true });
    const tmp = `${prefsPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(tmp, prefsPath);
  }

  function isLocalOnly() {
    const p = getPrivacy?.();
    return networkLocked(p);
  }

  function getStatus() {
    return {
      state,
      currentVersion: normalizedCurrent,
      prefs: { ...prefs },
      localOnly: isLocalOnly(),
      lastCheckedAt,
      latest,
      progress: { ...progress },
      stagedFile: stagedFile ? { ...stagedFile } : null,
      canAutoInstall: Boolean(bundleInfo.canAutoInstall),
      manualMacInstall: Boolean(bundleInfo.bundlePath && !bundleInfo.canAutoInstall),
      installerShown: Boolean(finder && finder.receipt === stagedFile),
      showsFolder: platform !== 'darwin',
      installMode: bundleInfo.canAutoInstall ? 'auto_relaunch' : 'open_installer',
      error,
    };
  }

  // Commit patches in order. A failed write must not change the live settings.
  function updatePrefs(patch = {}) {
    const save = pendingPrefs.then(async () => {
      const next = { ...prefs };
      if (typeof patch.autoCheck === 'boolean') next.autoCheck = patch.autoCheck;
      if (typeof patch.autoDownload === 'boolean') next.autoDownload = patch.autoDownload;
      if (patch.skippedVersion === null || typeof patch.skippedVersion === 'string') {
        next.skippedVersion = patch.skippedVersion ? patch.skippedVersion.trim().replace(/^v/i, '').slice(0, 40) : null;
      }
      await savePrefs(next);
      prefs = next;
      return getStatus();
    });
    pendingPrefs = save.catch(() => {});
    return save;
  }

  async function check({ manual = false } = {}) {
    if (lifetime.signal.aborted || (!manual && !prefs.autoCheck)) return getStatus();
    if (isLocalOnly()) {
      const err = Object.assign(
        new Error('Update checks are disabled while Local-Only privacy mode is enabled.'),
        { status: 403, code: 'PRIVACY_LOCAL_ONLY' }
      );
      if (manual) throw err;
      return getStatus();
    }
    // Keep displayed metadata pinned to the installer until its operation ends.
    if (activeDownloadPromise || installing) return { ...latest, manager: getStatus() };
    if (activeCheckPromise) return activeCheckPromise;
    activeCheckPromise = (async () => {
      const previous = state;
      const signal = requestSignal();
      state = 'checking';
      error = null;
      try {
        const checked = await checkForUpdates({
          currentVersion: normalizedCurrent,
          privacy: getPrivacy?.(),
          fetchImpl,
          platform,
          arch,
          etag: manual ? null : lastEtag,
          signal,
        });
        signal.throwIfAborted();
        if (activeDownloadPromise || installing) return { ...latest, manager: getStatus() };
        lastCheckedAt = checked.checkedAt || new Date().toISOString();
        // A 304 reuses the release metadata, but preferences or download
        // state may have changed since the previous check.
        const res = checked.notModified && latest
          ? { ...latest, checkedAt: lastCheckedAt, etag: checked.etag || lastEtag }
          : checked;
        lastEtag = res.etag || null;
        latest = res;
        if (!res.updateAvailable || stagedFile?.version !== res.latestVersion) stagedFile = null;
        if (res.updateAvailable) {
          state = stagedFile ? 'ready' : 'available';
          // Auto-download in background if enabled and not skipped
          if (!manual && prefs.autoCheck && prefs.autoDownload && prefs.skippedVersion !== res.latestVersion && res.downloadAsset && res.checksumAsset && state === 'available' && updatesDir) {
            void download().catch(() => {});
          }
        } else {
          state = res.status === 'ahead' ? 'ahead' : 'up_to_date';
        }
        return { ...res, manager: getStatus() };
      } catch (err) {
        if (signal.aborted) {
          if (state === 'checking') state = previous;
          if (!manual) return getStatus();
          throw Object.assign(new Error('Update check cancelled.'), { status: 409, code: 'UPDATE_CANCELLED' });
        }
        error = err?.message || 'Update check failed.';
        if (state === 'checking') state = 'error';
        if (manual) throw err;
        return getStatus();
      } finally {
        activeCheckPromise = null;
      }
    })();
    return activeCheckPromise;
  }

  async function download() {
    lifetime.signal.throwIfAborted();
    if (isLocalOnly()) {
      throw Object.assign(
        new Error('Update downloads are disabled while Local-Only privacy mode is enabled.'),
        { status: 403, code: 'PRIVACY_LOCAL_ONLY' }
      );
    }
    if (!latest?.updateAvailable || !latest?.downloadAsset?.url) {
      throw Object.assign(new Error('No downloadable update is currently available.'), { status: 400, code: 'NO_UPDATE_AVAILABLE' });
    }
    if (!updatesDir) {
      throw Object.assign(new Error('Update staging directory is unavailable.'), { status: 500, code: 'UPDATES_DIR_UNAVAILABLE' });
    }
    if (installing) throw Object.assign(new Error('An update installation is in progress.'), { status: 409, code: 'UPDATE_INSTALLING' });
    if (activeDownloadPromise) return activeDownloadPromise;
    activeDownloadPromise = (async () => {
      const { latestVersion: targetVersion, downloadAsset: asset, checksumAsset } = latest;
      const safeName = path.basename(asset.name).replace(/[^A-Za-z0-9._-]/g, '_');
      const versionDir = path.join(updatesDir, targetVersion);
      const finalPath = path.join(versionDir, safeName);
      const partPath = `${finalPath}.part`;

      error = null;
      state = 'downloading';
      progress = { bytesDownloaded: 0, totalBytes: Number(asset.size) || 0, percent: 0 };
      const signal = requestSignal();
      try {
        await fs.mkdir(versionDir, { recursive: true });

        // A digest from the same publisher as the binary defends against stale
        // staging and damaged/corrupted assets. No checksum means no download.
        if (!checksumAsset?.url) {
          throw Object.assign(new Error(`Release ${targetVersion} has no SHA-256 checksum file. Refusing to stage an unverified update.`), { status: 502, code: 'UPDATE_CHECKSUM_REQUIRED' });
        }
        let sumText;
        try {
          const sumRes = await fetchAllowlistedDownload(checksumAsset.url, { fetchImpl, timeoutMs: 15000, signal, isLocalOnly });
          let slow;
          sumText = await Promise.race([readBoundedText(sumRes, MAX_CHECKSUM_BYTES), new Promise((_, reject) => { slow = setTimeout(() => { reject(new Error('The checksum did not arrive in time.')); void sumRes.body?.cancel?.().catch(() => {}); }, 15000); })]).finally(() => clearTimeout(slow));
        } catch (err) {
          if (err?.code === 'PRIVACY_LOCAL_ONLY') throw err;
          throw Object.assign(new Error('Could not fetch release SHA256 checksum to verify download integrity.'), { status: 502, code: 'UPDATE_CHECKSUM_FETCH_FAILED' });
        }
        signal.throwIfAborted();
        const expectedSha256 = parseChecksumForAsset(sumText, asset.name);
        if (!expectedSha256) {
          throw Object.assign(new Error(`Release checksum file does not contain a valid SHA-256 entry for ${asset.name}.`), { status: 502, code: 'UPDATE_CHECKSUM_MISSING' });
        }

        // Reuse already-staged verified file if present
        try {
          const st = await fs.lstat(finalPath);
          if (st.isFile() && st.size > 0 && st.size <= MAX_DOWNLOAD_BYTES) {
            const existingHash = await hashFileSha256(finalPath);
            if (existingHash === expectedSha256) {
              stagedFile = { path: finalPath, name: safeName, version: targetVersion, sha256: existingHash, verifiedSha256: true, size: st.size };
              progress = { bytesDownloaded: st.size, totalBytes: st.size, percent: 100 };
              state = 'ready';
              return getStatus();
            }
            await fs.rm(finalPath, { force: true });
          }
        } catch {}

        const res = await fetchAllowlistedDownload(asset.url, { fetchImpl, timeoutMs: 180000, signal, isLocalOnly });
        const headerLen = Number(res.headers?.get?.('content-length')) || Number(asset.size) || 0;
        if (headerLen > MAX_DOWNLOAD_BYTES) {
          await res.body?.cancel?.().catch(() => {});
          throw Object.assign(new Error('Update installer exceeds maximum allowed size.'), { status: 502, code: 'UPDATE_TOO_LARGE' });
        }
        progress.totalBytes = headerLen;

        const hash = createHash('sha256');
        const out = createWriteStream(partPath, { mode: 0o600 });
        let streamError = null;
        let pendingReject = null;
        out.on('error', (err) => {
          streamError = err;
          if (pendingReject) { const fn = pendingReject; pendingReject = null; fn(err); }
        });
        let received = 0;

        try {
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            while (true) {
              signal.throwIfAborted();
              if (streamError) throw streamError;
              if (isLocalOnly()) {
                await reader.cancel().catch(() => {});
                throw Object.assign(new Error('Download cancelled because Local-Only mode was enabled.'), { status: 403, code: 'PRIVACY_LOCAL_ONLY' });
              }
              let idle;
              const { done, value } = await Promise.race([reader.read(), new Promise((_, reject) => {
                idle = setTimeout(() => { reject(Object.assign(new Error('The download stopped: nothing arrived for 60 seconds. Try again.'), { status: 504, code: 'UPDATE_STALLED' })); void reader.cancel().catch(() => {}); }, 60_000);
              })]).finally(() => clearTimeout(idle));
              if (done) break;
              const chunk = Buffer.from(value);
              received += chunk.byteLength;
              if (received > MAX_DOWNLOAD_BYTES) {
                await reader.cancel().catch(() => {});
                throw Object.assign(new Error('Update installer exceeded maximum allowed size.'), { status: 502, code: 'UPDATE_TOO_LARGE' });
              }
              hash.update(chunk);
              if (!out.write(chunk)) {
                await new Promise((resolve, reject) => {
                  if (streamError) return reject(streamError);
                  pendingReject = reject;
                  out.once('drain', () => { pendingReject = null; resolve(); });
                });
              }
              progress.bytesDownloaded = received;
              if (progress.totalBytes > 0) {
                progress.percent = Math.min(99, Math.round((received / progress.totalBytes) * 100));
              }
            }
          } else {
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
              throw Object.assign(new Error('Update installer exceeded maximum allowed size.'), { status: 502, code: 'UPDATE_TOO_LARGE' });
            }
            received = buf.byteLength;
            hash.update(buf);
            out.write(buf);
            progress.bytesDownloaded = received;
          }
          await new Promise((resolve, reject) => {
            if (streamError) return reject(streamError);
            pendingReject = reject;
            out.end(() => { pendingReject = null; resolve(); });
          });
        } catch (err) {
          out.destroy();
          await fs.rm(partPath, { force: true }).catch(() => {});
          throw err;
        }

        state = 'verifying';
        const actualSha256 = hash.digest('hex');
        if (actualSha256 !== expectedSha256) {
          await fs.rm(partPath, { force: true }).catch(() => {});
          throw Object.assign(
            new Error(`SHA-256 verification failed for ${safeName}. Download discarded for your safety.`),
            { status: 502, code: 'UPDATE_CHECKSUM_MISMATCH' }
          );
        }

        await fs.rename(partPath, finalPath);
        // Clean up older version staging folders
        try {
          const entries = await fs.readdir(updatesDir);
          for (const entry of entries) {
            if (entry !== targetVersion) {
              await fs.rm(path.join(updatesDir, entry), { recursive: true, force: true }).catch(() => {});
            }
          }
        } catch {}

        stagedFile = {
          path: finalPath,
          name: safeName,
          version: targetVersion,
          sha256: actualSha256,
          verifiedSha256: true,
          size: received,
        };
        progress = { bytesDownloaded: received, totalBytes: received, percent: 100 };
        state = 'ready';
        return getStatus();
      } catch (err) {
        if (signal.aborted) {
          state = stagedFile ? 'ready' : 'available';
          if (lifetime.signal.aborted) throw lifetime.signal.reason;
          throw Object.assign(new Error('Update download cancelled because privacy settings changed.'), { status: 403, code: 'PRIVACY_LOCAL_ONLY' });
        }
        error = err?.message || 'Update download failed.';
        state = 'error';
        throw err;
      } finally {
        activeDownloadPromise = null;
      }
    })();
    return activeDownloadPromise;
  }

  async function install() {
    if (installing || activeDownloadPromise || state !== 'ready' || !stagedFile?.path) {
      throw Object.assign(new Error('No verified update is staged and ready to install.'), { status: 400, code: 'UPDATE_NOT_READY' });
    }
    const receipt = stagedFile;
    function rejectReceipt(message, code, status) {
      stagedFile = null;
      progress = { bytesDownloaded: 0, totalBytes: 0, percent: 0 };
      state = 'error';
      error = message;
      return Object.assign(new Error(message), { status, code });
    }
    if (receipt.verifiedSha256 !== true || !/^[a-f0-9]{64}$/i.test(receipt.sha256 || '')) {
      throw rejectReceipt('Staged update has no verified SHA-256 digest. Download it again before installing.', 'UPDATE_INTEGRITY_REQUIRED', 400);
    }
    // Hash the exact bytes copied into fresh, private staging. Do not give
    // hdiutil or the opener the original, replaceable download pathname.
    installing = true;
    state = 'installing';
    error = null;
    let installDir;
    let keepSnapshot = false;
    try {
      if (finder?.receipt === receipt) {
        // Only reveal the same mounted app. An ejected volume requires fresh verification.
        const stat = await fs.stat(finder.app).catch(() => null);
        if (stat && stat.dev === finder.dev && stat.ino === finder.ino) {
          return await revealInstaller(finder.app, receipt);
        }
        finder = null;
      }
      installDir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-verified-update-'));
      const targetPath = path.join(installDir, path.basename(receipt.path));
      const copy = await fs.open(targetPath, 'wx', 0o600);
      let actualSha256;
      try {
        actualSha256 = await hashFileSha256(receipt.path, copy).catch(() => null);
        if (platform !== 'win32') await copy.chmod(0o400);
      } finally {
        await copy.close();
      }
      if (actualSha256 !== receipt.sha256) {
        throw rejectReceipt('Staged update changed after verification. Download and verify it again before installing.', 'UPDATE_CHECKSUM_MISMATCH', 409);
      }
      const result = await installVerifiedCopy(targetPath, receipt.version);
      keepSnapshot = Boolean(result.stagedPath);
      return result;
    } finally {
      if (!keepSnapshot && installDir) await fs.rm(installDir, { recursive: true, force: true }).catch(() => {});
      installing = false;
      if (stagedFile === receipt && state === 'installing') state = 'ready';
    }
  }

  async function revealInstaller(app, receipt) {
    const { dev, ino } = await fs.stat(app);
    try {
      await execFileImpl('/usr/bin/open', ['-R', app], { timeout: 15000 });
    } catch {
      throw new Error('Finder could not show the installer. Try again or download it from Release notes.');
    }
    finder = { app, receipt, dev, ino };
    return { ok: true, mode: 'open_installer', manualMacInstall: true, version: receipt.version };
  }

  async function installVerifiedCopy(targetPath, version) {
    // Refresh bundle writability right before installing
    bundleInfo = await inspectBundle();

    if (platform === 'darwin' && bundleInfo.bundlePath && targetPath.toLowerCase().endsWith('.dmg')) {
      state = 'installing';
      error = null;
      let mountPoint = null;
      const stamp = Date.now();
      const targetApp = bundleInfo.bundlePath;
      const stagedApp = path.join(path.dirname(targetApp), `.G0DM0D3.app.update-${stamp}`);
      try {
        const { stdout: plistXml } = await execFileImpl('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-plist', targetPath], { timeout: 60000 });
        mountPoint = parseHdiutilMountPoint(plistXml);
        if (!mountPoint) throw new Error('Could not locate mounted DMG volume.');

        const mountedApp = path.join(mountPoint, 'G0DM0D3.app');
        await fs.access(mountedApp, fs.constants.R_OK);

        // Check the bundle before either revealing it or staging an automatic swap.
        await execFileImpl('/usr/bin/codesign', ['--verify', '--deep', '--strict', mountedApp], { timeout: 30000 });
        const mountedSigRes = await execFileImpl('/usr/bin/codesign', ['-dvv', mountedApp], { timeout: 30000 });
        const mountedSigOut = `${mountedSigRes.stdout || ''}\n${mountedSigRes.stderr || ''}`;
        const installed = bundleInfo.signature;
        const incoming = parseMacCodesignDetails(mountedSigOut);
        const bothAdhoc = installed.adhoc && !installed.teamId && incoming.adhoc && !incoming.teamId;
        if (!bothAdhoc) {
          verifyMacAppSignature(mountedSigOut, { requireDeveloperId: true, expectedTeamId: installed.teamId });
        }
        if (!bundleInfo.canAutoInstall) {
          // Reveal the verified, read-only mount itself. Reopening the DMG
          // detached from this request hid Finder errors and created duplicates.
          return await revealInstaller(mountedApp, stagedFile);
        }

        // Copy bundle cleanly into sibling staging path on same volume (ensures atomic rename)
        await execFileImpl('/usr/bin/ditto', [mountedApp, stagedApp], { timeout: 120000 });
        // Detach mounted DMG immediately now that ditto has copied the bundle
        await execFileImpl('/usr/bin/hdiutil', ['detach', mountPoint, '-quiet']).catch(() => {});
        mountPoint = null;

        const nativePid = Number(env?.G0D_NATIVE_PID) || 0;
        const nodePid = process.pid;
        const backupApp = `${targetApp}.prev-${stamp}`;
        const swapScript = [
          '#!/bin/sh',
          'set -eu',
          'exited=0',
          'i=0',
          'while [ "$i" -lt 150 ]; do',
          nativePid > 0 ? `  if ! kill -0 ${nativePid} 2>/dev/null && ! kill -0 ${nodePid} 2>/dev/null; then exited=1; break; fi` : `  if ! kill -0 ${nodePid} 2>/dev/null; then exited=1; break; fi`,
          '  sleep 0.1',
          '  i=$((i + 1))',
          'done',
          'if [ "$exited" -ne 1 ]; then',
          '  rm -rf "$3" || true',
          '  exit 1',
          'fi',
          'mv "$1" "$2"',
          'if mv "$3" "$1"; then',
          '  rm -rf "$2" || true',
          'else',
          '  mv "$2" "$1" || true',
          '  exit 1',
          'fi',
          'open "$1" || true',
        ].join('\n');

        const child = spawnImpl('/bin/sh', ['-c', swapScript, 'g0d-updater', targetApp, backupApp, stagedApp], {
          detached: true,
          stdio: 'ignore',
        });
        await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('spawn', resolve);
        });
        child.unref();
        return { ok: true, mode: 'auto_relaunch', version, targetApp };
      } catch (err) {
        if (mountPoint) {
          await execFileImpl('/usr/bin/hdiutil', ['detach', mountPoint, '-quiet']).catch(() => {});
        }
        await fs.rm(stagedApp, { recursive: true, force: true }).catch(() => {});
        state = 'ready';
        error = err?.message || 'Automatic install failed. You can still open the downloaded installer manually.';
        throw Object.assign(new Error(error), { status: 500, code: 'UPDATE_INSTALL_FAILED' });
      }
    }

    // Explorer is long-lived. Wait for launch, but not for the window to close.
    try {
      if (platform === 'win32') {
        const child = spawnImpl('explorer.exe', [`/select,"${String(targetPath).replace(/"/g, '')}"`], {
          detached: true, stdio: 'ignore', windowsVerbatimArguments: true,
        });
        await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('spawn', resolve);
        });
        child.unref();
      } else if (platform === 'darwin') {
        await execFileImpl('/usr/bin/open', [targetPath], { timeout: 15000 });
      } else {
        await execFileImpl('xdg-open', [path.dirname(targetPath)], { timeout: 15000 });
      }
    } catch {
      throw Object.assign(new Error('Could not open the update. Try again or download it from Release notes.'), {
        status: 500, code: 'UPDATE_INSTALL_FAILED',
      });
    }
    return { ok: true, mode: 'open_installer', version, stagedPath: targetPath, showsFolder: platform !== 'darwin' };
  }

  async function start() {
    await loadPrefs();
    bundleInfo = await inspectBundle().catch(() => ({ canAutoInstall: false }));
    if (lifetime.signal.aborted || initialDelayMs <= 0) return;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (!lifetime.signal.aborted && prefs.autoCheck && !isLocalOnly()) {
        void check({ manual: false }).catch(() => {});
      }
    }, initialDelayMs);
    initialTimer.unref?.();
    if (checkIntervalMs > 0) {
      intervalTimer = setInterval(() => {
        if (!lifetime.signal.aborted && prefs.autoCheck && !isLocalOnly()) {
          void check({ manual: false }).catch(() => {});
        }
      }, checkIntervalMs);
      intervalTimer.unref?.();
    }
  }

  function close() {
    lifetime.abort();
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  }

  return {
    start,
    close,
    getStatus,
    updatePrefs,
    check,
    download,
    install,
  };
}
