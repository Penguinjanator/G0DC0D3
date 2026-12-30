import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  RELEASES_WEB_URL,
  SITE_URL,
  checkForUpdates,
  compareSemver,
  createUpdateManager,
  parseChecksumForAsset,
  parseSemver,
  pickChecksumAsset,
  pickPlatformAsset,
  sanitizeDownloadUrl,
  sanitizeReleaseUrl,
} from '../src/updates.mjs';
import { createApp } from '../src/server.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('updates: parseSemver and compareSemver handle stable, prerelease, and v-prefixed versions', () => {
  assert.deepEqual(parseSemver('v0.3.1'), { major: 0, minor: 3, patch: 1, prerelease: '' });
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(compareSemver('0.3.1', '0.3.0'), 1);
  assert.equal(compareSemver('0.3.0', '0.3.0'), 0);
  assert.equal(compareSemver('0.2.9', '0.3.0'), -1);
  assert.equal(compareSemver('0.3.1', '0.3.1-rc.1'), 1);
  assert.equal(compareSemver('0.3.1-beta.2', '0.3.1-beta.10'), -1);
});

test('updates: sanitizeReleaseUrl strictly allowlists elder-plinius/G0DC0D3 releases and godcode.gg over HTTPS', () => {
  assert.equal(
    sanitizeReleaseUrl('https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.3.1'),
    'https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.3.1'
  );
  assert.equal(sanitizeReleaseUrl('https://godcode.gg/download'), 'https://godcode.gg/download');
  assert.equal(sanitizeReleaseUrl('http://github.com/elder-plinius/G0DC0D3/releases/tag/v0.3.1'), RELEASES_WEB_URL);
  assert.equal(sanitizeReleaseUrl('https://github.com/attacker/G0DC0D3/releases/tag/v9.9.9'), RELEASES_WEB_URL);
  assert.equal(sanitizeReleaseUrl('https://evil.example/payload.dmg'), RELEASES_WEB_URL);
  assert.equal(sanitizeReleaseUrl('javascript:alert(1)'), RELEASES_WEB_URL);
  assert.equal(sanitizeReleaseUrl('https://user:pass@github.com/elder-plinius/G0DC0D3/releases'), RELEASES_WEB_URL);
});

test('updates: pickPlatformAsset selects matching OS/arch asset and strips untrusted download URLs', () => {
  const assets = [
    { name: 'G0DM0D3-0.3.1-macOS-arm64.dmg.sha256', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.3.1/G0DM0D3-0.3.1-macOS-arm64.dmg.sha256', size: 96 },
    { name: 'G0DM0D3-0.3.1-macOS-arm64.dmg', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.3.1/G0DM0D3-0.3.1-macOS-arm64.dmg', size: 12000000 },
    { name: 'G0DM0D3-0.3.1-evil.dmg', browser_download_url: 'https://evil.test/G0DM0D3.dmg', size: 123 },
    { name: 'G0DM0D3-0.3.1-linux-x64.tar.gz', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.3.1/G0DM0D3-0.3.1-linux-x64.tar.gz', size: 9000000 },
  ];
  const mac = pickPlatformAsset(assets, { platform: 'darwin', arch: 'arm64' });
  assert.equal(mac?.name, 'G0DM0D3-0.3.1-macOS-arm64.dmg');
  const linux = pickPlatformAsset(assets, { platform: 'linux', arch: 'x64' });
  assert.equal(linux?.name, 'G0DM0D3-0.3.1-linux-x64.tar.gz');
  const onlyEvil = pickPlatformAsset([assets[2]], { platform: 'darwin', arch: 'arm64' });
  assert.equal(onlyEvil, null);
});

test('updates: checkForUpdates blocks Local-Only mode with zero network calls and detects available updates cleanly', async () => {
  let called = 0;
  await assert.rejects(
    () => checkForUpdates({
      currentVersion: '0.3.0',
      privacy: { localOnly: true },
      fetchImpl: async () => { called += 1; throw new Error('must not fetch'); },
    }),
    err => err.code === 'PRIVACY_LOCAL_ONLY' && err.status === 403
  );
  assert.equal(called, 0);

  let seenOpts = null;
  const res = await checkForUpdates({
    currentVersion: '0.3.0',
    privacy: { localOnly: false },
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: async (_url, opts) => {
      seenOpts = opts;
      return new Response(JSON.stringify({
        tag_name: 'v0.3.1',
        name: 'G0DC0D3 v0.3.1',
        draft: false,
        prerelease: false,
        published_at: '2026-11-28T00:00:00Z',
        html_url: 'https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.3.1',
        body: '<b>Hardening</b>\n- Security & ACP upgrades',
        assets: [
          { name: 'G0DM0D3-0.3.1-arm64.dmg', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.3.1/G0DM0D3-0.3.1-arm64.dmg', size: 42000 },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(seenOpts.redirect, 'error');
  assert.equal(res.updateAvailable, true);
  assert.equal(res.status, 'update_available');
  assert.equal(res.latestVersion, '0.3.1');
  assert.equal(res.siteUrl, SITE_URL);
  assert.equal(res.downloadAsset?.name, 'G0DM0D3-0.3.1-arm64.dmg');
  assert.ok(!res.notesPreview.includes('<b>'));
});

test('updates: POST /api/updates/check enforces CSRF header and Local-Only mode on live server', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-updates-api-'));
  const app = await createApp({ dataDir: dir, auth: false });
  const baseUrl = await app.listen(0);
  try {
    // Missing x-g0d-request blocked
    const csrfRes = await fetch(`${baseUrl}/api/updates/check`, { method: 'POST', body: '{}' });
    assert.equal(csrfRes.status, 403);

    // Enable Local-Only mode -> POST /api/updates/check must fail closed with 403 PRIVACY_LOCAL_ONLY
    const patchRes = await fetch(`${baseUrl}/api/privacy`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ localOnly: true }),
    });
    assert.equal(patchRes.status, 200);

    const localRes = await fetch(`${baseUrl}/api/updates/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: '{}',
    });
    assert.equal(localRes.status, 403);
    const localJson = await localRes.json();
    assert.equal(localJson.code, 'PRIVACY_LOCAL_ONLY');

    // GET /api/updates/status & PATCH /api/updates/prefs
    const statusRes = await fetch(`${baseUrl}/api/updates/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.prefs.autoCheck, true);
    assert.equal(statusJson.prefs.autoDownload, true);
    assert.equal(statusJson.localOnly, true);

    const prefsRes = await fetch(`${baseUrl}/api/updates/prefs`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: JSON.stringify({ autoDownload: false }),
    });
    assert.equal(prefsRes.status, 200);
    const prefsJson = await prefsRes.json();
    assert.equal(prefsJson.prefs.autoDownload, false);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('updates: UpdateManager downloads, SHA-256 verifies, rejects tampered payloads & blocks untrusted redirects', async () => {
  assert.equal(sanitizeDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123'), 'https://objects.githubusercontent.com/github-production-release-asset/123');
  assert.equal(sanitizeDownloadUrl('https://evil.example/G0DM0D3.dmg'), '');
  assert.equal(sanitizeDownloadUrl('http://objects.githubusercontent.com/file'), '');

  const payload = Buffer.from('fake-dmg-binary-contents-v0.3.7');
  const goodHash = createHash('sha256').update(payload).digest('hex');
  const badHash = '0'.repeat(64);
  const checksumText = `${goodHash}  G0DM0D3-0.3.7-macos-arm64.dmg\n`;
  assert.equal(parseChecksumForAsset(checksumText, 'G0DM0D3-0.3.7-macos-arm64.dmg'), goodHash);

  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-updater-mgr-'));
  try {
    let checksumToServe = checksumText;
    let omitChecksumManifest = false;
    let redirectToEvil = false;
    let openedPath;
    const mockFetch = async (url, opts = {}) => {
      const s = String(url);
      if (s.includes('/releases/latest')) {
        if (opts.headers?.['If-None-Match'] === '"etag-v037"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-v037"' } });
        }
        return new Response(JSON.stringify({
          tag_name: 'v0.3.7',
          name: 'G0DC0D3 v0.3.7',
          draft: false,
          prerelease: false,
          published_at: '2026-12-03T12:00:00Z',
          html_url: 'https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.3.7',
          body: 'Auto-updater & !zen polish',
          assets: [
            { name: 'G0DM0D3-0.3.7-macos-arm64.dmg', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.3.7/G0DM0D3-0.3.7-macos-arm64.dmg', size: payload.length },
            ...(omitChecksumManifest ? [] : [{ name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.3.7/SHA256SUMS.txt', size: checksumToServe.length }]),
          ],
        }), { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-v037"' } });
      }
      if (s === 'https://objects.githubusercontent.com/release-037.dmg') {
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } });
      }
      if (s.endsWith('SHA256SUMS.txt')) {
        return new Response(checksumToServe, { status: 200 });
      }
      if (s.endsWith('.dmg')) {
        return new Response(null, {
          status: 302,
          headers: { location: redirectToEvil ? 'https://evil.example/malware.dmg' : 'https://objects.githubusercontent.com/release-037.dmg' },
        });
      }
      throw new Error(`Unexpected URL: ${s}`);
    };

    const mgr = createUpdateManager({
      dataDir: dir,
      currentVersion: '0.3.6',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: mockFetch,
      initialDelayMs: 0,
      env: {},
      execFileImpl: async (program, args) => {
        assert.equal(program, '/usr/bin/open');
        assert.equal(args.length, 1);
        openedPath = args[0];
      },
    });
    await mgr.start();
    const checkRes = await mgr.check({ manual: true });
    assert.equal(checkRes.updateAvailable, true);
    assert.equal(checkRes.checksumAsset?.name, 'SHA256SUMS.txt');

    // A release without a checksum manifest never stages a usable binary.
    omitChecksumManifest = true;
    await mgr.check({ manual: true }); // Refresh immutable publisher metadata.
    await assert.rejects(() => mgr.download(), err => err.code === 'UPDATE_CHECKSUM_REQUIRED');
    omitChecksumManifest = false;
    await mgr.check({ manual: true });

    // 1. Reject missing/unparseable checksum entry (fail closed) AND verify retry isn't stuck on stale activeDownloadPromise
    checksumToServe = 'not-a-valid-checksum-file\n';
    await assert.rejects(() => mgr.download(), err => err.code === 'UPDATE_CHECKSUM_MISSING');

    // 2. Reject tampered checksum
    checksumToServe = `${badHash}  G0DM0D3-0.3.7-macos-arm64.dmg\n`;
    await assert.rejects(() => mgr.download(), err => err.code === 'UPDATE_CHECKSUM_MISMATCH');

    // 2. Reject untrusted redirect host
    checksumToServe = checksumText;
    redirectToEvil = true;
    await assert.rejects(() => mgr.download(), err => err.code === 'UPDATE_REDIRECT_DENIED');

    // 3. Valid download + SHA-256 verification succeeds and stages file
    redirectToEvil = false;
    const ready = await mgr.download();
    assert.equal(ready.state, 'ready');
    assert.equal(ready.stagedFile?.verifiedSha256, true);
    assert.equal(ready.stagedFile?.sha256, goodHash);
    assert.equal(ready.progress.percent, 100);
    await fs.access(ready.stagedFile.path);

    // A staged binary modified after verification is re-downloaded or rejected
    // at install time; it can never inherit the earlier verification receipt.
    await fs.writeFile(ready.stagedFile.path, Buffer.from('tampered-after-verification'));
    const restaged = await mgr.download();
    assert.equal(restaged.stagedFile?.verifiedSha256, true);
    assert.equal(restaged.stagedFile?.sha256, goodHash);
    await fs.writeFile(restaged.stagedFile.path, Buffer.from('tampered-before-install'));
    await assert.rejects(() => mgr.install(), err => err.code === 'UPDATE_CHECKSUM_MISMATCH');
    assert.equal(mgr.getStatus().state, 'error');
    assert.equal(mgr.getStatus().stagedFile, null);
    await assert.rejects(() => mgr.install(), err => err.code === 'UPDATE_NOT_READY');
    assert.equal(openedPath, undefined);

    const repaired = await mgr.download();
    const installed = await mgr.install();
    assert.equal(installed.mode, 'open_installer');
    try {
      assert.equal(openedPath, installed.stagedPath);
      assert.notEqual(openedPath, repaired.stagedFile.path);
      await fs.writeFile(repaired.stagedFile.path, 'replacement');
      assert.deepEqual(await fs.readFile(openedPath), payload);
    } finally {
      await fs.rm(path.dirname(installed.stagedPath), { recursive: true, force: true });
    }

    // 4. ETag 304 background check succeeds without refetching body
    const bg = await mgr.check({ manual: false });
    assert.equal(bg.latestVersion, '0.3.7');
    mgr.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Windows update opener invokes explorer.exe with verbatim /select,"<path>" so paths with spaces/Unicode work', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-upd-win-'));
  try {
    const payload = Buffer.from('synthetic-windows-zip-payload-v041');
    const goodHash = createHash('sha256').update(payload).digest('hex');
    const checksumText = `${goodHash}  G0DM0D3-0.4.1-windows-x64.zip\n`;

    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v0.4.1',
          name: 'v0.4.1',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/elder-plinius/G0DC0D3/releases/tag/v0.4.1',
          assets: [
            { name: 'G0DM0D3-0.4.1-windows-x64.zip', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.4.1/G0DM0D3-0.4.1-windows-x64.zip', size: payload.length },
            { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v0.4.1/SHA256SUMS.txt', size: checksumText.length },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.endsWith('SHA256SUMS.txt')) return new Response(checksumText, { status: 200 });
      return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } });
    };

    let spawnCall = null;
    let failLaunch = true;
    const mgr = createUpdateManager({
      dataDir: dir,
      currentVersion: '0.4.0',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockFetch,
      initialDelayMs: 0,
      env: {},
      spawnImpl: (program, args, opts) => {
        spawnCall = { program, args, opts };
        const child = new EventEmitter();
        child.unref = () => {};
        queueMicrotask(() => failLaunch ? child.emit('error', new Error('missing Explorer')) : child.emit('spawn'));
        return child;
      },
    });
    await mgr.start();
    await mgr.check({ manual: true });
    await mgr.download();
    await assert.rejects(mgr.install(), { code: 'UPDATE_INSTALL_FAILED' });
    assert.equal(mgr.getStatus().state, 'ready');
    failLaunch = false;
    const installed = await mgr.install();
    assert.equal(installed.showsFolder, true);
    try {
      assert.equal(installed.mode, 'open_installer');
      assert.equal(spawnCall?.program, 'explorer.exe');
      assert.deepEqual(spawnCall?.args, [`/select,"${installed.stagedPath}"`]);
      assert.equal(spawnCall?.opts?.windowsVerbatimArguments, true);
    } finally {
      await fs.rm(path.dirname(installed.stagedPath), { recursive: true, force: true });
      mgr.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('stable updater ignores development tags even when release metadata disagrees', async () => {
  for (const [tag_name, prerelease] of [['v1.0.0-dev.1', false], ['v1.0.0', true]]) {
    const result = await checkForUpdates({
      currentVersion: '0.4.0',
      fetchImpl: async () => Response.json({ tag_name, prerelease }),
    });
    assert.equal(result.updateAvailable, false);
    assert.equal(result.downloadAsset, null);
  }
});

async function updateFixture(t, { onManifest = () => {}, onRedirect = null, version = () => '1.2.3', getPrivacy = () => ({}), onFetch, ...options } = {}) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-update-prefs-'));
  const name = 'G0DM0D3-1.2.3-macos-arm64.dmg';
  const payload = Buffer.from('test data');
  const hash = createHash('sha256').update(payload).digest('hex');
  const requests = [];
  const mgr = createUpdateManager({
    dataDir, currentVersion: '1.2.2', initialDelayMs: 0, platform: 'darwin', arch: 'arm64', env: {}, getPrivacy, ...options,
    fetchImpl: async (url, opts) => {
      if (onFetch) await onFetch(url, opts.signal);
      if (url.endsWith('/latest')) {
        if (opts.headers['If-None-Match'] === '"cached"') return new Response(null, { status: 304 });
        const assets = [name.replace('1.2.3', version()), 'SHA256SUMS.txt'].map(file => ({
          name: file, browser_download_url: 'https://github.com/elder-plinius/G0DC0D3/releases/download/v' + version() + '/' + file,
        }));
        return Response.json({ tag_name: 'v' + version(), assets }, { headers: { etag: '"cached"' } });
      }
      requests.push(path.basename(url));
      if (onRedirect && url.endsWith('.dmg')) {
        onRedirect();
        return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/installer' } });
      }
      if (url.endsWith('.txt')) {
        await onManifest();
        return new Response(hash + '  ' + name);
      }
      return new Response(payload);
    },
  });
  t.after(async () => { mgr.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  await mgr.start();
  await mgr.check({ manual: true });
  return { mgr, requests, name, dataDir };
}

test('rapid update preferences persist in order, recover from a failed save and survive restart', async t => {
  const { mgr, dataDir } = await updateFixture(t);
  const temp = path.join(dataDir, 'update-prefs.json.tmp');
  await fs.mkdir(temp);
  await assert.rejects(mgr.updatePrefs({ autoDownload: false }));
  assert.equal(mgr.getStatus().prefs.autoDownload, true);
  await fs.rmdir(temp);
  const changes = Array.from({ length: 32 }, (_, i) => ({ skippedVersion: 'v1.2.' + i }));
  changes.push({ autoCheck: false }, { autoDownload: false });
  const results = await Promise.all(changes.map(patch => mgr.updatePrefs(patch)));
  assert.equal(results[0].prefs.skippedVersion, '1.2.0');
  mgr.close();
  const restarted = createUpdateManager({ dataDir, initialDelayMs: 0, env: {} });
  t.after(() => restarted.close());
  await restarted.start();
  assert.deepEqual(restarted.getStatus().prefs, { skippedVersion: '1.2.31', autoDownload: false, autoCheck: false });
});

for (const action of ['shutdown', 'disable auto-check', 'tighten privacy']) {
  test('pending background update respects ' + action, async t => {
    let pending;
    const policy = new AbortController();
    const gate = Promise.withResolvers();
    const { mgr, requests } = await updateFixture(t, {
      getPolicySignal: () => policy.signal,
      onFetch: (url, signal) => {
        if (pending) { pending.signal = signal; return gate.promise; }
      },
    });
    pending = {};
    const check = mgr.check();
    if (action === 'shutdown') mgr.close();
    else if (action === 'tighten privacy') policy.abort();
    else await mgr.updatePrefs({ autoCheck: false });
    gate.resolve();
    await check;
    if (action !== 'disable auto-check') assert.equal(pending.signal.aborted, true);
    assert.equal(mgr.getStatus().state, 'available');
    assert.deepEqual(requests, []);
  });
}

test('tightening privacy cancels the active checksum request and prevents the next fetch', async t => {
  const policy = new AbortController();
  const { mgr, requests } = await updateFixture(t, {
    getPolicySignal: () => policy.signal,
    onFetch: (url, signal) => {
      if (!url.endsWith('.txt')) return;
      policy.abort();
      signal.throwIfAborted();
    },
  });
  await assert.rejects(mgr.download(), { code: 'PRIVACY_LOCAL_ONLY' });
  assert.deepEqual(requests, []);
  assert.equal(mgr.getStatus().stagedFile, null);
});

test('failed desktop handoff removes its snapshot and allows retry without downloading again', async t => {
  let failedCopy;
  const { mgr, requests } = await updateFixture(t, {
    execFileImpl: async (_, [file]) => {
      if (!failedCopy) { failedCopy = file; throw new Error('no handler'); }
    },
  });
  await mgr.download();
  await assert.rejects(mgr.install(), { code: 'UPDATE_INSTALL_FAILED' });
  await assert.rejects(fs.access(failedCopy), { code: 'ENOENT' });
  assert.equal(mgr.getStatus().state, 'ready');
  const retry = await mgr.install();
  t.after(() => fs.rm(path.dirname(retry.stagedPath), { recursive: true, force: true }));
  assert.notEqual(retry.stagedPath, failedCopy);
  assert.equal(requests.length, 2);
});

test('a cached release honors the current auto-download and skip preferences', async t => {
  const { mgr, requests, name } = await updateFixture(t);
  await mgr.updatePrefs({ autoDownload: false });
  await mgr.check();
  await mgr.updatePrefs({ autoDownload: true, skippedVersion: '1.2.3' });
  await mgr.check();
  assert.deepEqual(requests, []);
  await mgr.updatePrefs({ skippedVersion: null });
  await mgr.check();
  await waitFor(() => mgr.getStatus().state === 'ready', 'background download after cached release check');
  await mgr.check();
  assert.deepEqual(requests, ['SHA256SUMS.txt', name]);
});

test('switching to Local-Only during checksum lookup prevents the installer request', async t => {
  let localOnly = false;
  const { mgr, requests } = await updateFixture(t, {
    getPrivacy: () => ({ localOnly }), onManifest: () => { localOnly = true; },
  });
  await assert.rejects(mgr.download(), { code: 'PRIVACY_LOCAL_ONLY' });
  assert.deepEqual(requests, ['SHA256SUMS.txt']);
});

test('switching to Local-Only on a redirect stops the next update request', async t => {
  let localOnly = false;
  const { mgr, requests, name } = await updateFixture(t, {
    getPrivacy: () => ({ localOnly }), onRedirect: () => { localOnly = true; },
  });
  await assert.rejects(mgr.download(), { code: 'PRIVACY_LOCAL_ONLY' });
  assert.deepEqual(requests, ['SHA256SUMS.txt', name]);
});

test('a release refresh cannot relabel an in-flight download as a newer installer', async t => {
  let current = '1.2.3';
  const { mgr } = await updateFixture(t, {
    version: () => current,
    onManifest: async () => {
      current = '1.2.4';
      await mgr.check({ manual: true });
    },
  });
  const ready = await mgr.download();
  assert.equal(ready.state, 'ready');
  assert.equal(ready.latest.latestVersion, ready.stagedFile.version);
  const fresh = await mgr.check({ manual: true });
  assert.equal(fresh.latestVersion, '1.2.4');
  assert.equal(fresh.manager.state, 'available');
  assert.equal(fresh.manager.stagedFile, null);
});

test('Mac installer reveals one verified mount, reports Finder failures and preserves signer checks', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'mac-handoff-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'G0DM0D3.app');
  const volume = path.join(dir, 'Mounted Image');
  const app = path.join(volume, 'G0DM0D3.app');
  await fs.mkdir(target);
  await fs.mkdir(app, { recursive: true });
  const payload = Buffer.from('installer');
  const digest = createHash('sha256').update(payload).digest('hex');
  const dmg = 'G0DM0D3-0.5.0-macos-arm64.dmg';
  const adhoc = 'Signature=adhoc\nTeamIdentifier=not set';
  let installed = adhoc, incoming = adhoc, failOpen = true;
  let mounts = 0, detaches = 0, reveals = 0, swaps = 0;
  const manager = createUpdateManager({
    platform: 'darwin', arch: 'arm64', dataDir: dir, currentVersion: '0.4.7', initialDelayMs: 0,
    env: { G0D_APP_BUNDLE: target, G0D_NATIVE_PID: '42' },
    fetchImpl: async url => {
      if (url.endsWith('/latest')) return Response.json({
        tag_name: 'v0.5.0', html_url: RELEASES_WEB_URL + '/tag/v0.5.0',
        assets: [dmg, 'SHA256SUMS.txt'].map(name => ({ name, browser_download_url: RELEASES_WEB_URL + '/download/v0.5.0/' + name })),
      });
      return new Response(url.endsWith('.txt') ? digest : payload);
    },
    spawnImpl: (program, args) => {
      assert.equal(program, '/bin/sh');
      assert.equal(args[3], target);
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => {
        if (++swaps === 1) child.emit('error', new Error('Could not start helper'));
        else child.emit('spawn');
      });
      return child;
    },
    execFileImpl: async (program, args) => {
      if (program.endsWith('/codesign')) {
        if (args[0] === '--verify') { assert.equal(args.at(-1), app); return {}; }
        return { stderr: args.at(-1) === target ? installed : incoming };
      }
      if (program.endsWith('/ditto')) { assert.equal(args[0], app); return {}; }
      if (args[0] === 'attach') {
        mounts++;
        assert.ok(args.includes('-readonly'));
        return { stdout: '<key>mount-point</key><string>' + volume + '</string>' };
      }
      if (args[0] === 'detach') { detaches++; return {}; }
      assert.equal(program, '/usr/bin/open');
      assert.deepEqual(args, ['-R', app]);
      if (failOpen) throw new Error('Finder not available');
      reveals++;
    },
  });
  t.after(() => manager.close());
  await manager.start();
  await manager.check({ manual: true });
  await manager.download();
  assert.equal(manager.getStatus().canAutoInstall, false);
  await assert.rejects(manager.install(), /Finder could not show/);
  assert.equal(manager.getStatus().installerShown, false);
  assert.equal(detaches, 1);
  failOpen = false;
  const first = manager.install();
  await assert.rejects(manager.install(), { code: 'UPDATE_NOT_READY' });
  assert.equal((await first).manualMacInstall, true);
  assert.equal(manager.getStatus().installerShown, true);
  await manager.install();
  assert.equal(reveals, 2);
  assert.equal(mounts, 2); // One failed attempt and one successful mount.
  await fs.rename(app, app + '.ejected');
  await fs.mkdir(app);
  installed = 'Authority=Developer ID Application: Example\nTeamIdentifier=APPTEAM';
  await assert.rejects(manager.install(), /ad-hoc signature/);
  incoming = 'Authority=Developer ID Application: Another\nTeamIdentifier=ANOTHER';
  await assert.rejects(manager.install(), /does not match/);
  assert.equal(reveals, 2);
  assert.equal(detaches, 3);
  assert.equal(swaps, 0);
  incoming = installed;
  await assert.rejects(manager.install(), /Could not start helper/);
  assert.equal(manager.getStatus().state, 'ready');
  assert.equal((await manager.install()).mode, 'auto_relaunch');
  assert.equal(swaps, 2);
});

test('updates: native macOS launcher reports running version mismatch and owner.lock conflicts cleanly', async () => {
  const swift = await fs.readFile(new URL('../native/main.swift', import.meta.url), 'utf8');
  assert.match(swift, /case healthy, absent, versionMismatch\(String\), legacy, incompatible/);
  assert.match(swift, /result = \.versionMismatch\(serverVer\)/);
  assert.match(swift, /case \.versionMismatch\(let runningVersion\):/);
  assert.match(swift, /Another G0DM0D3 version \(\\\(runningVersion\)\) is running/);
  assert.match(swift, /private func activeStoreOwnerPid\(in dataDir: URL, excluding excludedPid: pid_t = 0\) -> pid_t\?/);
  assert.match(swift, /owner\.lock/);
  assert.match(swift, /case \.legacy where self\.environment\["G0D_PORT"\] == nil && self\.port == 4317 && self\.activeStoreOwnerPid\(in: self\.configuredDataDir\(\)\) == nil:/);
  assert.match(swift, /if let ownerPid = self\.activeStoreOwnerPid\(in: dataDir\)/);
  assert.match(swift, /if process\.terminationStatus != 0, let ownerPid = self\.activeStoreOwnerPid\(in: data, excluding: process\.processIdentifier\)/);
});

test('the v0.5.5 stable release upgrades v0.4.4 through v0.5.0 on each desktop and is not offered twice', async () => {
  const variants = [
    ['darwin','arm64','G0DM0D3-0.5.5-macos-arm64.dmg'],
    ['darwin','x64','G0DM0D3-0.5.5-macos-x64.dmg'],
    ['win32','x64','G0DM0D3-0.5.5-windows-x64.zip'],
    ['linux','x64','g0dm0d3-0.5.5-linux-x64.tar.gz'],
    ['linux','arm64','g0dm0d3-0.5.5-linux-arm64.tar.gz'],
  ];
  const names = [...variants.map(v => v[2]),'g0dm0d3_0.5.5_amd64.deb','g0dm0d3_0.5.5_arm64.deb','SHA256SUMS.txt'];
  const assets = names.map(name => ({name,browser_download_url: RELEASES_WEB_URL + '/download/v0.5.5/' + name}));
  const fetchImpl = async () => Response.json({tag_name:'v0.5.5',html_url:RELEASES_WEB_URL + '/tag/v0.5.5',assets});
  for (const [platform,arch,expected] of variants) {
    for (const currentVersion of ['0.4.4', '0.4.5', '0.4.6', '0.4.7', '0.5.0']) {
      const update = await checkForUpdates({currentVersion,platform,arch,fetchImpl});
      assert.equal(update.updateAvailable,true);
      assert.equal(update.latestVersion,'0.5.5');
      assert.equal(update.downloadAsset?.name,expected);
      assert.equal(update.checksumAsset?.name,'SHA256SUMS.txt');
    }
    const current = await checkForUpdates({currentVersion:'0.5.5',platform,arch,fetchImpl});
    assert.equal(current.status,'up_to_date');
    assert.equal(current.updateAvailable,false);
  }
});
