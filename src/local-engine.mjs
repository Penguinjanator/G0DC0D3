/**
 * Built-in Zero-Config Local GPU/CPU Compute Engine (llama-server · Metal / CUDA / CPU).
 *
 * Scans existing GGUF models already on disk (~/.lmstudio/models, dataDir/models),
 * manages a local llama-server child process on an ephemeral loopback port,
 * and auto-registers the loaded model directly into G0DM0D3's local providers —
 * zero Ollama, zero LM Studio server setup, zero ports to configure.
 */
import { networkLocked } from './privacy.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, promises as fs, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { killProcessTree, resolveSpawnTarget } from './win-native.mjs';
import { promisify } from 'node:util';
import { normalizeHuggingFaceRef } from './local-providers.mjs';
import { discoverGgufLibrary, getModelFileBytes, getModelRoots, prettyModelName } from './gguf-library.mjs';
export { scanLocalGgufModels } from './gguf-library.mjs';
import receiptSchema from './local-engine-receipt.schema.json' with { type: 'json' };

const execFileAsync = promisify(execFile);
const MAX_CONTEXT_TOKENS = 65536;
const MODEL_DISCOVERY_CACHE_MS = 5000;
const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024;
const GIB = 1024 ** 3;

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10;
}

function isExecutableFile(p) {
  if (!p) return false;
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectLlamaServerBinary({ dataDir, env = process.env } = {}) {
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const candidates = [];
  if (env?.G0D_LLAMA_SERVER) candidates.push(env.G0D_LLAMA_SERVER);
  if (dataDir) candidates.push(path.join(dataDir, 'engines', exe));
  if (process.platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(localAppData, 'llama.cpp', exe),
      path.join(localAppData, 'Programs', 'llama.cpp', exe),
      path.join(pf, 'llama.cpp', exe),
      path.join(os.homedir(), 'scoop', 'shims', exe),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', exe),
    );
  } else {
    candidates.push('/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server', '/usr/bin/llama-server');
  }
  const pathDirs = String(env?.PATH || env?.Path || '').split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) candidates.push(path.join(d, exe));

  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  return null;
}

function detectHomebrewBinary() {
  for (const c of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (isExecutableFile(c)) return c;
  }
  return null;
}

async function allocateLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function resolveConfinedModelPath(targetPath, roots) {
  const realTarget = await fs.realpath(targetPath).catch(() => null);
  if (!realTarget) return null;
  for (const r of roots) {
    const realRoot = await fs.realpath(r.dir).catch(() => null);
    if (!realRoot) continue;
    if (realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)) {
      return realTarget;
    }
  }
  return null;
}

export function createLocalEngineManager({
  dataDir,
  localProviders,
  getPrivacy = () => ({ localOnly: false }),
  getEnabled = () => true,
  homeDir = os.homedir(),
  env = process.env,
  maxModelBytes: requestedMaxModelBytes = Math.floor(os.totalmem() * 0.55),
  detectHomebrew = detectHomebrewBinary,
  detectEngineBinary = detectLlamaServerBinary,
  execFileImpl = execFileAsync,
  spawnImpl = spawn,
} = {}) {
  const maxModelBytes = Number.isSafeInteger(requestedMaxModelBytes) && requestedMaxModelBytes > 0
    ? requestedMaxModelBytes
    : Math.floor(os.totalmem() * 0.55);
  const discoveryCache = { library: null, scannedAt: 0, inFlight: null };
  const receiptPath = dataDir ? path.join(dataDir, 'local-engine-install-receipt.json') : null;
  const managedPath = dataDir ? path.join(dataDir, 'local-engine-managed') : null;
  const pendingPath = dataDir ? path.join(dataDir, 'local-engine-install-pending') : null;
  let verifiedBinary = null;
  let managed = false;
  let pending = false;
  let pendingBinary = null;

  async function markerExists(file) {
    if (!file) return false;
    try { await fs.lstat(file); return true; }
    catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  }

  async function writeMarker(file) {
    if (!file) return;
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    try { await fs.writeFile(file, '', { flag: 'wx', mode: 0o600 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }

  const missingAfterFailureHeader = 'missing-formula-and-rack-after-first-install-failure\n';
  const validMarkerPath = value => path.isAbsolute(value) && !value.endsWith(path.sep) &&
    !/[\r\n\0]/.test(value) && Buffer.byteLength(value, 'utf8') <= 4096;

  async function recordPendingBinary(binaryPath, { cellarRack = null, signal } = {}) {
    if (!validMarkerPath(binaryPath)) throw new Error('Homebrew formula path cannot be recorded.');
    const record = cellarRack ? `${missingAfterFailureHeader}${binaryPath}\n${cellarRack}` : binaryPath;
    if (pendingPath) {
      const temp = `${pendingPath}.${randomUUID()}.tmp`;
      let published = false;
      try {
        await fs.writeFile(temp, record, { mode: 0o600, flag: 'wx' });
        signal?.throwIfAborted();
        await fs.rename(temp, pendingPath);
        published = true;
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
        // If rollback fails, retain the tagged marker and its absence checks.
        // Removing it would let a restart skip unfinished-install verification.
        if (published && signal?.aborted) {
          await recordPendingBinary(binaryPath).catch(() => {});
        }
      }
    }
    signal?.throwIfAborted();
    pendingBinary = { binaryPath, cellarRack };
  }

  async function pendingBinaryIdentity() {
    if (!pendingPath) return pendingBinary;
    let fd;
    try {
      fd = await fs.open(pendingPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
      const stat = await fd.stat();
      if (!stat.isFile() || !stat.size || stat.size > 8193 + missingAfterFailureHeader.length) return null;
      const buf = Buffer.alloc(stat.size);
      if ((await fd.read(buf, 0, buf.length, 0)).bytesRead !== buf.length) return null;
      const record = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
      if (!record.startsWith(missingAfterFailureHeader)) {
        return validMarkerPath(record) ? { binaryPath: record, cellarRack: null } : null;
      }
      const parts = record.slice(missingAfterFailureHeader.length).split('\n');
      if (parts.length !== 2 || !parts.every(validMarkerPath) || path.basename(parts[1]) !== 'llama.cpp') return null;
      return { binaryPath: parts[0], cellarRack: parts[1] };
    } catch { return null; }
    finally { await fd?.close(); }
  }

  async function homebrewPathAbsent(candidate) {
    // Distinguish an absent entry from ENOENT caused by a dangling ancestor.
    for (let entry = candidate; ; entry = path.dirname(entry)) {
      try { await fs.lstat(entry); }
      catch (err) {
        if (err.code !== 'ENOENT' || entry === path.dirname(entry)) return false;
        continue;
      }
      return entry !== candidate && (await fs.stat(entry).catch(() => null))?.isDirectory() === true;
    }
  }

  async function managedPathsAbsent(binaryPath, cellarRack) {
    return Boolean(cellarRack) && await homebrewPathAbsent(binaryPath) && await homebrewPathAbsent(cellarRack);
  }

  async function isManaged() {
    return managed || await markerExists(managedPath) || await markerExists(receiptPath) || await markerExists(pendingPath);
  }

  async function isPending() {
    return pending || await markerExists(pendingPath);
  }

  function binaryVerificationError(message, cause) {
    return Object.assign(new Error(message, { cause }), { status: 409, code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
  }

  async function readInstallReceipt() {
    if (!receiptPath) return verifiedBinary;
    let fd;
    try {
      fd = await fs.open(receiptPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
      const stat = await fd.stat();
      if (!stat.isFile() || !stat.size || stat.size > 32768) throw new Error('Invalid receipt size or type');
      const buf = Buffer.alloc(stat.size);
      if ((await fd.read(buf, 0, buf.length, 0)).bytesRead !== buf.length) throw new Error('Incomplete receipt');
      const receipt = JSON.parse(buf.toString('utf8'));
      if (!receipt || Object.keys(receipt).length !== receiptSchema.required.length ||
          typeof receipt.path !== 'string' || !path.isAbsolute(receipt.path) || receipt.path.length > receiptSchema.properties.path.maxLength ||
          typeof receipt.sha256 !== 'string' || !new RegExp(receiptSchema.properties.sha256.pattern).test(receipt.sha256)) {
        throw new Error('Invalid receipt format');
      }
      return receipt;
    } catch (err) {
      if (err.code === 'ENOENT' && !fd) return null;
      throw binaryVerificationError('Could not verify the managed llama-server installation receipt.', err);
    } finally {
      await fd?.close();
    }
  }

  function resourceLimits() {
    return {
      maxModelBytes,
      maxModelSizeGb: round1(maxModelBytes / GIB),
      maxContextTokens: MAX_CONTEXT_TOKENS,
      maxLoadedModels: 1,
      discoveryCacheMs: MODEL_DISCOVERY_CACHE_MS,
    };
  }

  function disabledStatus() {
    return {
      enabled: false,
      state: 'stopped',
      binaryInstalled: false,
      binaryPath: null,
      binarySha256: null,
      externalOverride: false,
      canAutoInstallEngine: false,
      managed: false,
      running: false,
      port: null,
      activeModel: null,
      ggufModels: [],
      limits: resourceLimits(),
      error: null,
    };
  }

  async function discoverModels({ refresh = false } = {}) {
    if (!refresh && discoveryCache.library && Date.now() - discoveryCache.scannedAt < MODEL_DISCOVERY_CACHE_MS) {
      return discoveryCache.library;
    }
    if (discoveryCache.inFlight) return discoveryCache.inFlight;
    const lookup = discoverGgufLibrary({ dataDir, homeDir }).then(async ({ models, partial }) => {
      const checked = [];
      for (const model of models) {
        try {
          // Share startup's bounded shard validation; display the full model size.
          const sizeBytes = await getModelFileBytes(model.filePath, model.sizeBytes);
          checked.push({ ...model, sizeBytes, sizeGb: round1(sizeBytes / GIB), withinResourceBudget: sizeBytes <= maxModelBytes });
        } catch (err) {
          if (err?.code !== 'INVALID_MODEL_SHARDS') throw err;
          checked.push({ ...model, sizeBytes: null, sizeGb: null, withinResourceBudget: false, unavailableReason: err.message });
        }
      }
      discoveryCache.library = { models: checked, partial };
      discoveryCache.scannedAt = Date.now();
      return discoveryCache.library;
    }).finally(() => {
      if (discoveryCache.inFlight === lookup) discoveryCache.inFlight = null;
    });
    discoveryCache.inFlight = lookup;
    return lookup;
  }

  async function digestBinary(binaryPath) {
    const fd = await fs.open(binaryPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || !stat.size || stat.size > MAX_EXECUTABLE_BYTES) {
        throw binaryVerificationError('Installed llama-server executable has an unexpected size or type.');
      }
      const hash = createHash('sha256');
      const buf = Buffer.alloc(256 * 1024);
      for (let pos = 0; pos < stat.size;) {
        const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, stat.size - pos), pos);
        if (!bytesRead) throw binaryVerificationError('Installed llama-server executable changed during verification.');
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      const after = await fd.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
        throw binaryVerificationError('Installed llama-server executable changed during verification.');
      }
      return hash.digest('hex');
    } finally { await fd.close(); }
  }

  async function fingerprintInstalledBinary(binaryPath) {
    const canonical = await fs.realpath(path.resolve(binaryPath));
    const receipt = { path: canonical, sha256: await digestBinary(canonical) };
    if (receiptPath) {
      const temp = `${receiptPath}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
        await fs.rename(temp, receiptPath);
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
    }
    verifiedBinary = receipt;
  }
  let state = 'stopped'; // stopped | installing | starting | running | error
  let child = null;
  let activePort = null;
  let activeModel = null; // { name, filePath, providerId, baseUrl, sizeGb }
  let lastError = null;
  let installPromise = null;
  let installAbort = null;
  let startPromise = null;
  let startingModelPath = null;
  let stopPromise = null;
  let generation = 0;

  function assertEnabled() {
    if (getEnabled() === false) {
      throw Object.assign(new Error('Direct local model loading is disabled.'), { status: 403, code: 'LOCAL_INFERENCE_DISABLED' });
    }
  }

  function assertCurrent(attempt) {
    assertEnabled();
    if (attempt !== generation) {
      throw Object.assign(new Error('Local engine startup was cancelled.'), { status: 409, code: 'ENGINE_START_CANCELLED' });
    }
  }

  function isLocalOnly() {
    const p = getPrivacy?.();
    return networkLocked(p);
  }

  async function explicitExternalBinary(receipt, managedInstall) {
    const override = String(env?.G0D_LLAMA_SERVER || '');
    if (!override) return null;
    const canonical = override.trim() ? await fs.realpath(path.resolve(override)).catch(() => null) : null;
    if (!isExecutableFile(canonical)) throw binaryVerificationError('G0D_LLAMA_SERVER does not name an executable. Correct or remove the override.');
    if (receipt) {
      const managedCanonical = await fs.realpath(receipt.path).catch(() => null);
      if (canonical === managedCanonical) return null;
      if (managedCanonical) {
        // Keep all 64 bits of the file IDs when checking for hard links.
        const [selected, installed] = await Promise.all([
          fs.stat(canonical, { bigint: true }), fs.stat(managedCanonical, { bigint: true }),
        ]).catch(() => []);
        if (selected?.ino && selected.ino === installed?.ino && selected.dev === installed.dev) return null;
      }
    }
    const sha256 = String(env?.G0D_LLAMA_SERVER_SHA256 || '').trim().toLowerCase();
    if ((managedInstall || sha256) && !/^[a-f0-9]{64}$/.test(sha256)) {
      throw binaryVerificationError('To use a separate G0D_LLAMA_SERVER while managed state exists, set G0D_LLAMA_SERVER_SHA256 to its trusted SHA-256, remove the override to use the managed engine, or connect another local provider.');
    }
    return { canonical, sha256 };
  }

  async function readEngineSelection() {
    // An unreadable receipt cannot distinguish a separate executable from an
    // alias of the managed one. Do not bypass managed verification in that case.
    const receipt = await readInstallReceipt().catch(err => {
      throw binaryVerificationError('The managed llama-server receipt could not be verified. Run Repair Engine or connect another local provider.', err);
    });
    const managedInstall = Boolean(receipt) || await isManaged();
    const external = await explicitExternalBinary(receipt, managedInstall);
    if (external && !receipt && await isPending()) {
      const formula = await pendingBinaryIdentity();
      const partial = formula && await fs.realpath(formula.binaryPath).catch(() => null);
      const [selected, installing] = partial
        ? await Promise.all([fs.stat(external.canonical, { bigint: true }), fs.stat(partial, { bigint: true })]).catch(() => [])
        : [];
      const differentFile = selected?.ino && installing?.ino && external.canonical !== partial &&
        (selected.dev !== installing.dev || selected.ino !== installing.ino);
      const permitted = formula?.cellarRack
        ? !partial && !installAbort?.signal.aborted && await managedPathsAbsent(formula.binaryPath, formula.cellarRack)
        : differentFile;
      if (!permitted) {
        throw binaryVerificationError('Cannot confirm the override is separate from the unfinished managed installation. Run Repair Engine or connect another local provider.');
      }
    }
    return { receipt, external, managedInstall };
  }

  async function verifyPin(binaryPath, sha256, mismatchMessage) {
    const hash = await digestBinary(binaryPath).catch(err => {
      throw binaryVerificationError('The selected llama-server executable could not be verified.', err);
    });
    if (hash !== sha256) throw binaryVerificationError(mismatchMessage);
  }

  const externalMismatch = 'G0D_LLAMA_SERVER does not match G0D_LLAMA_SERVER_SHA256.';
  const managedMismatch = 'Managed llama-server changed. Run Repair Engine before starting.';
  let statusPinCache = null;

  async function fileIdentity(binaryPath) {
    const stat = await fs.lstat(binaryPath, { bigint: true });
    if (!stat.isFile()) throw binaryVerificationError('The selected llama-server executable is not a regular file.');
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  async function verifyStatusPin(binaryPath, sha256, mismatchMessage) {
    const before = await fileIdentity(binaryPath).catch(err => { throw binaryVerificationError('The selected llama-server executable could not be verified.', err); });
    if (statusPinCache?.path === binaryPath && statusPinCache.sha256 === sha256 && statusPinCache.identity === before) return;
    statusPinCache = null;
    await verifyPin(binaryPath, sha256, mismatchMessage);
    const after = await fileIdentity(binaryPath).catch(err => { throw binaryVerificationError('The selected llama-server executable could not be verified.', err); });
    if (before !== after) throw binaryVerificationError('The selected llama-server executable changed during verification.');
    // Cache only successful status reads; launch always hashes independently.
    statusPinCache = { path: binaryPath, sha256, identity: after };
  }

  async function getStatus({ refresh = false } = {}) {
    if (getEnabled() === false) return disabledStatus();
    let binPath = detectEngineBinary({ dataDir, env });
    const brewPath = detectHomebrew();
    const { models: ggufModels, partial: ggufScanPartial } = await discoverModels({ refresh });
    let receipt = null;
    let receiptError = null;
    let managedInstall = false;
    let external = null;
    try {
      managedInstall = await isManaged();
      ({ receipt, external, managedInstall } = await readEngineSelection());
      if (external) {
        if (external.sha256) await verifyStatusPin(external.canonical, external.sha256, externalMismatch);
        binPath = external.canonical;
      } else if (managedInstall && (!receipt || await isPending() || !isExecutableFile(receipt.path))) {
        binPath = null;
        receiptError = 'Managed llama-server needs repair. If Homebrew is unavailable or Local-Only is on, connect another local provider, or configure a separate G0D_LLAMA_SERVER with its trusted SHA-256.';
      } else if (receipt) {
        const canonical = await fs.realpath(receipt.path);
        await verifyStatusPin(canonical, receipt.sha256, managedMismatch);
        binPath = receipt.path;
      }
    } catch (err) { binPath = null; receiptError = err.message; }
    if (getEnabled() === false) return disabledStatus();
    return {
      enabled: true,
      state,
      binaryInstalled: Boolean(binPath),
      binaryPath: binPath,
      binarySha256: binPath ? (external ? external.sha256 || null : receipt?.sha256 || null) : null,
      externalOverride: Boolean(external),
      canAutoInstallEngine: Boolean(brewPath) && !isLocalOnly(),
      managed: managedInstall,
      running: state === 'running' && Boolean(child && !child.killed),
      port: activePort,
      activeModel: activeModel ? { ...activeModel } : null,
      ggufModels, ggufScanPartial,
      limits: resourceLimits(),
      error: receiptError || lastError,
    };
  }

  async function installEngine({ fromStart = false } = {}) {
    assertEnabled();
    if (stopPromise) throw Object.assign(new Error('The local engine is stopping.'), { status: 409, code: 'ENGINE_STOPPING' });
    if (installPromise) return installPromise;
    if (!fromStart && (startPromise || child)) {
      throw Object.assign(new Error('Stop the local model before installing or repairing the engine.'), { status: 409, code: 'ENGINE_BUSY' });
    }
    if (isLocalOnly()) {
      throw Object.assign(
        new Error('Installing the local GPU engine requires network access and is paused in Local-Only privacy mode.'),
        { status: 403, code: 'PRIVACY_LOCAL_ONLY' }
      );
    }
    const controller = new AbortController();
    installAbort = controller;
    installPromise = Promise.resolve().then(async () => {
      try {
        controller.signal.throwIfAborted();
        const wasManaged = await isManaged();
        const existing = detectEngineBinary({ dataDir, env });
        if (existing && !wasManaged) return await getStatus();
        if (fromStart && wasManaged) throw binaryVerificationError('Managed llama-server is unavailable. Explicitly repair the installation before starting.');
        const brewPath = detectHomebrew();
        if (!brewPath) throw Object.assign(new Error('Homebrew was not found. On macOS, install llama.cpp with Homebrew, or configure a separately installed llama-server or local provider such as Ollama.'), { status: 400, code: 'HOMEBREW_NOT_FOUND' });
        state = 'installing';
        lastError = null;
        const options = { timeout: 5 * 60 * 1000, maxBuffer: 16 * 1024 * 1024,
          env: { ...env, HOMEBREW_NO_AUTO_UPDATE: '1' }, signal: controller.signal };
        const formulaBinary = async () => {
          const { stdout } = await execFileImpl(brewPath, ['--prefix', 'llama.cpp'], options);
          const prefix = String(stdout || '').trim();
          if (!path.isAbsolute(prefix) || /[\r\n]/.test(prefix)) throw new Error('Homebrew did not return an absolute llama.cpp formula path.');
          return path.join(prefix, 'bin', 'llama-server');
        };
        const beforeInstall = await formulaBinary();
        // Homebrew can write the rack before linking the prefix. If the rack
        // cannot be established, proceed with install but never grant recovery.
        const cellarRack = wasManaged ? null : await execFileImpl(brewPath, ['--cellar', 'llama.cpp'], options)
          .then(({ stdout }) => {
            const rack = String(stdout || '').trim();
            return validMarkerPath(rack) && path.basename(rack) === 'llama.cpp' ? rack : null;
          }).catch(() => null);
        controller.signal.throwIfAborted();
        await writeMarker(managedPath);
        managed = true;
        // Persist the expected formula path before brew can place any executable.
        // Old empty markers remain conservative: they cannot establish identity.
        await recordPendingBinary(beforeInstall);
        pending = true;
        controller.signal.throwIfAborted();
        const reinstall = wasManaged && isExecutableFile(beforeInstall);
        const originallyAbsent = await managedPathsAbsent(beforeInstall, cellarRack);
        controller.signal.throwIfAborted();
        try {
          await execFileImpl(brewPath, [reinstall ? 'reinstall' : 'install', 'llama.cpp'], options);
        } catch (err) {
          // Only a normal nonzero process exit qualifies, not an exec error,
          // timeout, cancellation, or stdout/stderr overflow.
          if (originallyAbsent && Number.isInteger(err?.code) && err.code > 0 && err.code !== 130 && !err.killed && err.signal == null &&
              !controller.signal.aborted && await managedPathsAbsent(beforeInstall, cellarRack) && !controller.signal.aborted) {
            await recordPendingBinary(beforeInstall, { cellarRack, signal: controller.signal }).catch(() => {});
          }
          throw err;
        }
        controller.signal.throwIfAborted();
        const installedBin = await formulaBinary();
        if (!isExecutableFile(installedBin)) throw new Error('Homebrew did not install an executable llama-server in its formula directory.');
        await fingerprintInstalledBinary(installedBin);
        controller.signal.throwIfAborted();
        if (pendingPath) await fs.unlink(pendingPath).catch(err => { if (err.code !== 'ENOENT') throw err; });
        pending = false;
        pendingBinary = null;
        state = 'stopped';
        return await getStatus();
      } catch (err) {
        if (controller.signal.aborted) {
          state = 'stopped';
          throw Object.assign(new Error('Local engine installation cancelled.'), { status: 409, code: 'ENGINE_INSTALL_CANCELLED' });
        }
        if (err?.code === 'HOMEBREW_NOT_FOUND') throw err;
        lastError = err?.message || 'Failed to install llama.cpp GPU engine.';
        state = 'error';
        if (err?.code === 'ENGINE_BINARY_VERIFICATION_FAILED') throw err;
        throw Object.assign(new Error(lastError, { cause: err }), { status: 502, code: 'ENGINE_INSTALL_FAILED' });
      } finally {
        installAbort = null;
        installPromise = null;
      }
    });
    return installPromise;
  }

  async function stopChild() {
    const proc = child;
    const prevProviderId = activeModel?.providerId || '';
    child = null;
    activePort = null;
    activeModel = null;
    if (state !== 'installing') state = 'stopped';
    if (prevProviderId && localProviders?.remove) {
      await localProviders.remove(prevProviderId).catch(() => {});
    }
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGTERM'); } catch {}
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        timer.unref?.();
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    generation += 1;
    installAbort?.abort();
    stopPromise = Promise.allSettled([stopChild(), installPromise, startPromise])
      .then(() => getStatus()).finally(() => { stopPromise = null; });
    return stopPromise;
  }

  async function start({ modelPath, ctxSize = 16384 } = {}) {
    assertEnabled();
    if (stopPromise) throw Object.assign(new Error('The local engine is stopping.'), { status: 409, code: 'ENGINE_STOPPING' });
    const rawPath = String(modelPath || '').trim();
    if (!rawPath) {
      throw Object.assign(new Error('Select a local .gguf model file to load on your GPU.'), { status: 400, code: 'INVALID_MODEL_PATH' });
    }
    if (startPromise) {
      if (startingModelPath && path.resolve(rawPath) !== startingModelPath) {
        throw Object.assign(new Error('Another local GPU model is currently loading. Please wait a moment.'), { status: 409, code: 'ENGINE_STARTING' });
      }
      return startPromise;
    }
    const attempt = generation;
    startingModelPath = path.resolve(rawPath);
    startPromise = (async () => {
      const roots = getModelRoots({ dataDir, homeDir });
      if (!rawPath.toLowerCase().endsWith('.gguf')) {
        throw Object.assign(new Error('Model path must be a .gguf file inside ~/.lmstudio/models or G0DM0D3 models.'), { status: 403, code: 'MODEL_PATH_DENIED' });
      }
      const st = await fs.stat(rawPath).catch(() => null);
      if (!st || !st.isFile()) {
        throw Object.assign(new Error('Selected .gguf model file was not found on disk.'), { status: 404, code: 'MODEL_NOT_FOUND' });
      }
      const realModelPath = await resolveConfinedModelPath(rawPath, roots);
      if (!realModelPath || !realModelPath.toLowerCase().endsWith('.gguf')) {
        throw Object.assign(new Error('Model path must resolve inside ~/.lmstudio/models or G0DM0D3 models.'), { status: 403, code: 'MODEL_PATH_DENIED' });
      }
      const modelBytes = await getModelFileBytes(realModelPath, st.size);
      if (modelBytes > maxModelBytes) {
        throw Object.assign(new Error(`Model exceeds the ${round1(maxModelBytes / GIB)} GB local model file limit. Choose a smaller model or use an explicitly configured local provider.`), {
          status: 409,
          code: 'MODEL_RESOURCE_LIMIT',
          maxModelBytes,
        });
      }

      assertCurrent(attempt);
      const binPath = await resolveLaunchBinary();
      assertCurrent(attempt);

      // If same model is already running, return immediately
      if (state === 'running' && activeModel?.filePath === realModelPath && child && child.exitCode === null) {
        return await getStatus();
      }

      assertCurrent(attempt);
      await stopChild();
      assertCurrent(attempt);
      const port = await allocateLoopbackPort();
      const alias = prettyModelName(realModelPath);
      const safeCtx = Math.max(2048, Math.min(MAX_CONTEXT_TOKENS, Number(ctxSize) || 16384));
      // Ownership can change while model/binary paths and a loopback port are
      // being resolved. Recheck immediately before spawning the sole process.
      assertCurrent(attempt);
      state = 'starting';
      lastError = null;
      const args = [
        '--model', realModelPath,
        '--host', '127.0.0.1',
        '--port', String(port),
        '--ctx-size', String(safeCtx),
        '--gpu-layers', '99',
        '--jinja',
        '--alias', alias,
      ];

      let stderrTail = '';
      let spawnError = null;
      const target = spawnImpl === spawn ? resolveSpawnTarget(binPath, args, { env }) : { command: binPath, args };
      const proc = spawnImpl(target.command, target.args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...(target.options || {}) });
      child = proc;
      activePort = port;
      proc.once('error', (err) => {
        spawnError = err;
        if (child === proc) {
          child = null;
          activePort = null;
          activeModel = null;
          state = 'error';
          lastError = err?.message || 'Failed to start local GPU engine.';
        }
      });
      proc.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1200);
      });
      proc.once('exit', (code) => {
        if (child === proc) {
          const deadProviderId = activeModel?.providerId || '';
          child = null;
          activePort = null;
          activeModel = null;
          if (deadProviderId && localProviders?.remove) {
            void localProviders.remove(deadProviderId).catch(() => {});
          }
          if (state === 'running' || state === 'starting') {
            state = code === 0 || code === null ? 'stopped' : 'error';
            if (code && code !== 0) lastError = `Local GPU engine exited (code ${code}).`;
          }
        }
      });

      // Poll /health until model finishes loading into GPU/unified memory (up to 60s)
      let healthy = false;
      for (let i = 0; i < 120; i++) {
        if (spawnError || child !== proc || proc.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(600) });
          if (r.ok) {
            const j = await r.json().catch(() => ({}));
            if (j?.status === 'ok' || r.status === 200) { healthy = true; break; }
          }
        } catch {}
        await new Promise(r => setTimeout(r, 500));
      }

      assertCurrent(attempt);
      if (child !== proc || proc.exitCode !== null || !healthy) {
        await stopChild();
        assertCurrent(attempt);
        lastError = spawnError?.message || stderrTail.trim().split(/\r?\n/).slice(-2).join(' ') || 'Local GPU engine failed to load the model in time.';
        state = 'error';
        throw Object.assign(new Error(lastError), { status: 502, code: 'ENGINE_START_FAILED' });
      }

      const baseUrl = `http://127.0.0.1:${port}/v1`;
      let providerId = '';
      if (localProviders?.register) {
        const reg = await localProviders.register({
          baseUrl,
          model: alias,
          label: `${alias} · Local GPU`.slice(0, 120),
          stack: 'llamacpp',
          tier: 'local',
        }, () => child === proc && proc.exitCode === null && !proc.signalCode);
        providerId = reg?.registered?.[0] || reg?.provider?.id || '';
      }

      if (child !== proc) {
        if (providerId && localProviders?.remove) await localProviders.remove(providerId).catch(() => {});
        assertCurrent(attempt);
        throw Object.assign(new Error('Local engine exited during startup.'), { status: 502, code: 'ENGINE_START_FAILED' });
      }
      assertCurrent(attempt);

      activeModel = {
        name: alias,
        filePath: realModelPath,
        sizeGb: round1(modelBytes / GIB),
        baseUrl,
        providerId,
      };
      state = 'running';
      return await getStatus();
    })().finally(() => {
      startPromise = null;
      startingModelPath = null;
    });
    return startPromise;
  }

  async function resolveLaunchBinary() {
    if (installPromise) throw Object.assign(new Error('Wait for llama-server installation to finish before loading a model.'), { status: 409, code: 'ENGINE_INSTALLING' });
    let { receipt, external } = await readEngineSelection();
    if (external) {
      if (external.sha256) await verifyPin(external.canonical, external.sha256, externalMismatch);
      else if (await isManaged()) throw binaryVerificationError('Managed state appeared during selection. Set a trusted G0D_LLAMA_SERVER_SHA256 or retry with the managed engine.');
      return external.canonical;
    }
    if (await isPending()) throw binaryVerificationError('Managed llama-server installation did not finish. Run Repair Engine or connect another local provider.');
    if (!receipt && await isManaged()) throw binaryVerificationError('The managed llama-server receipt is missing. Run Repair Engine, or use a separately configured provider.');
    // A managed installation is selected by its receipt, not by PATH discovery.
    let selection = receipt?.path || detectEngineBinary({ dataDir, env });
    if (!selection) {
      await installEngine({ fromStart: true });
      receipt = await readInstallReceipt();
      selection = receipt?.path || detectEngineBinary({ dataDir, env });
    }
    if (!selection) throw Object.assign(new Error('llama-server GPU engine is not installed.'), { status: 400, code: 'ENGINE_NOT_INSTALLED' });
    const selected = path.resolve(selection);
    const canonical = await fs.realpath(selected).catch(err => { throw binaryVerificationError('The selected llama-server executable is unavailable.', err); });
    if (!receipt && await isManaged()) throw binaryVerificationError('The managed llama-server receipt is missing. Run Repair Engine before starting.');
    if (receipt) {
      // Persist legacy ownership before digest validation so a failed check does
      // not turn into an unpinned discovery path if the receipt is later lost.
      await writeMarker(managedPath).catch(err => {
        throw binaryVerificationError('Could not record the managed llama-server installation. Restore write access to the local engine data directory before starting.', err);
      });
      managed = true;
      // Keep the marker write out of the interval between hashing and spawn.
      await verifyPin(canonical, receipt.sha256, managedMismatch);
    }
    return canonical;
  }

  function assertHuggingFaceNetwork() {
    if (isLocalOnly()) {
      throw Object.assign(new Error('Downloading HuggingFace models requires network access and is paused in Local-Only Airgap Mode.'), { status: 403, code: 'PRIVACY_LOCAL_ONLY' });
    }
  }

  async function startHuggingFace({ ref, filePath = null, revision = null, ctxSize = 16384, recommendedParameters = null } = {}) {
    assertEnabled();
    if (stopPromise) throw Object.assign(new Error('The local engine is stopping.'), { status: 409, code: 'ENGINE_STOPPING' });
    assertHuggingFaceNetwork();
    const parsed = normalizeHuggingFaceRef(ref, { filePath, revision });
    if (parsed.revision && parsed.revision !== 'main') {
      throw Object.assign(
        new Error(`llama-server -hf only supports the default branch (main); revision "${parsed.revision}" cannot be launched automatically.`),
        { status: 400, code: 'UNSUPPORTED_HF_REVISION' }
      );
    }
    const hfSpec = parsed.filePath
      ? `${parsed.repo}#${parsed.filePath}`
      : (parsed.quant ? `${parsed.repo}:${parsed.quant}` : parsed.repo);
    const hfKey = `hf:${hfSpec}`;
    if (startPromise) {
      if (startingModelPath && hfKey !== startingModelPath) {
        throw Object.assign(new Error('Another local GPU model is currently loading. Please wait a moment.'), { status: 409, code: 'ENGINE_STARTING' });
      }
      return startPromise;
    }
    const attempt = generation;
    startingModelPath = hfKey;
    startPromise = (async () => {
      const binPath = await resolveLaunchBinary();
      assertCurrent(attempt);
      assertHuggingFaceNetwork();
      if (state === 'running' && activeModel?.hfSpec === hfSpec && child && child.exitCode === null) {
        return await getStatus();
      }

      await stopChild();
      assertCurrent(attempt);
      const port = await allocateLoopbackPort();
      assertCurrent(attempt);
      assertHuggingFaceNetwork();
      state = 'starting';
      lastError = null;

      const alias = parsed.fileName
        ? parsed.fileName.replace(/\.gguf$/i, '').slice(0, 96)
        : (parsed.quant ? `${parsed.repo.split('/').pop()}:${parsed.quant}`.slice(0, 96) : (parsed.repo.split('/').pop() || parsed.repo).slice(0, 96));
      const safeCtx = Math.max(2048, Math.min(MAX_CONTEXT_TOKENS, Number(ctxSize) || 16384));
      const args = parsed.filePath
        ? [
            '-hf', parsed.repo,
            '--hf-file', parsed.filePath,
            '--host', '127.0.0.1',
            '--port', String(port),
            '--ctx-size', String(safeCtx),
            '--gpu-layers', '99',
            '--jinja',
            '--alias', alias,
          ]
        : [
            '-hf', parsed.quant ? `${parsed.repo}:${parsed.quant}` : parsed.repo,
            '--host', '127.0.0.1',
            '--port', String(port),
            '--ctx-size', String(safeCtx),
            '--gpu-layers', '99',
            '--jinja',
            '--alias', alias,
          ];

      let stderrTail = '';
      let spawnError = null;
      const target = spawnImpl === spawn ? resolveSpawnTarget(binPath, args, { env }) : { command: binPath, args };
      const proc = spawnImpl(target.command, target.args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...(target.options || {}) });
      child = proc;
      activePort = port;
      proc.once('error', (err) => {
        spawnError = err;
        if (child === proc) {
          child = null;
          activePort = null;
          activeModel = null;
          state = 'error';
          lastError = err?.message || 'Failed to launch llama-server for HuggingFace model.';
        }
      });
      proc.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1600);
      });
      proc.once('exit', (code) => {
        if (child === proc) {
          const deadProviderId = activeModel?.providerId || '';
          child = null;
          activePort = null;
          activeModel = null;
          if (deadProviderId && localProviders?.remove) {
            void localProviders.remove(deadProviderId).catch(() => {});
          }
          if (state === 'running' || state === 'starting') {
            state = code === 0 || code === null ? 'stopped' : 'error';
            if (code && code !== 0) lastError = stderrTail.trim().split(/\r?\n/).slice(-2).join(' ') || `Local GPU engine exited (code ${code}).`;
          }
        }
      });

      // Poll /health until HF GGUF download + GPU load completes (up to 10 min)
      let healthy = false;
      for (let i = 0; i < 600; i++) {
        if (spawnError || attempt !== generation || getEnabled() === false || isLocalOnly() || child !== proc || proc.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
          if (r.ok) {
            const j = await r.json().catch(() => ({}));
            if (j?.status === 'ok' || r.status === 200) { healthy = true; break; }
          }
        } catch {}
        await new Promise(r => setTimeout(r, 1000));
      }

      if (attempt === generation && (getEnabled() === false || isLocalOnly())) await stopChild();
      assertCurrent(attempt);
      assertHuggingFaceNetwork();
      if (!healthy || child !== proc || proc.exitCode !== null) {
        await stopChild();
        assertCurrent(attempt);
        lastError = spawnError?.message || stderrTail.trim().split(/\r?\n/).slice(-2).join(' ') || (proc.exitCode !== null ? `llama-server exited before becoming ready (code ${proc.exitCode}).` : 'llama-server failed to download or load this HuggingFace GGUF model.');
        state = 'error';
        throw Object.assign(new Error(lastError), { status: 502, code: 'ENGINE_START_FAILED' });
      }

      const baseUrl = `http://127.0.0.1:${port}/v1`;
      let providerId = '';
      if (localProviders?.register) {
        const reg = await localProviders.register({
          baseUrl,
          model: alias,
          label: `${alias} · HF Local GPU`.slice(0, 120),
          stack: 'llamacpp',
          tier: 'local',
          ...(recommendedParameters ? { recommendedParameters } : {}),
        }, () => child === proc && proc.exitCode === null && !proc.signalCode);
        providerId = reg?.registered?.[0] || reg?.provider?.id || '';
      }

      if (attempt !== generation || getEnabled() === false || isLocalOnly() || child !== proc || proc.exitCode !== null) {
        if (providerId && localProviders?.remove) await localProviders.remove(providerId).catch(() => {});
        if (attempt === generation && child === proc) await stopChild();
        assertCurrent(attempt);
        assertHuggingFaceNetwork();
        throw Object.assign(new Error(lastError || 'llama-server exited during provider registration.'), { status: 502, code: 'ENGINE_START_FAILED' });
      }

      activeModel = {
        name: alias,
        hfSpec,
        filePath: parsed.filePath || null,
        sizeGb: null,
        baseUrl,
        providerId,
      };
      state = 'running';
      return await getStatus();
    })().finally(() => {
      startPromise = null;
      startingModelPath = null;
    });
    return startPromise;
  }

  async function clearSession() {
    await stop();
    await discoveryCache.inFlight?.catch(() => {});
    discoveryCache.library = null;
    discoveryCache.scannedAt = 0;
    lastError = null;
  }

  return {
    getStatus,
    installEngine,
    start,
    startHuggingFace,
    stop,
    clearSession,
    close: clearSession,
  };
}
