/* Local uncensored Whisper voice transcription service (Apple Silicon MLX-Whisper / faster-whisper / whisper-cli).
 * 100% offline, zero profanity censoring, zero ffmpeg dependency (reads 16 kHz mono 16-bit PCM WAV directly). */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { findWindowsExecutableSync } from './win-native.mjs';

const IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
const MAX_WAV_BYTES = 25 * 1024 * 1024;
export const MLX_WHISPER_REPO = 'mlx-community/whisper-large-v3-turbo';
export const FASTER_WHISPER_REPO = 'Systran/faster-whisper-base';

function findExecutable(candidates) {
  if (process.platform === 'win32') {
    for (const name of candidates) {
      const hit = findWindowsExecutableSync(name);
      if (hit) return hit;
    }
    return null;
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extraDirs = [
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const dirs = [...new Set([...extraDirs, ...pathDirs])];
  for (const name of candidates) {
    if (path.isAbsolute(name) && existsSync(name)) return name;
    for (const dir of dirs) {
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function resolveHfHubDir(homeDir = os.homedir()) {
  if (process.env.HF_HUB_CACHE) return process.env.HF_HUB_CACHE;
  if (process.env.HF_HOME) return path.join(process.env.HF_HOME, 'hub');
  return path.join(homeDir, '.cache', 'huggingface', 'hub');
}

function findCachedHfSnapshot(repoSlug, homeDir = os.homedir()) {
  const hubDir = path.join(resolveHfHubDir(homeDir), `models--${repoSlug.replace('/', '--')}`, 'snapshots');
  try {
    const entries = readdirSync(hubDir, { withFileTypes: true }).filter(e => e.isDirectory());
    for (const entry of entries) {
      const snapPath = path.join(hubDir, entry.name);
      try {
        if (readdirSync(snapPath).length > 0) return snapPath;
      } catch {}
    }
  } catch {}
  return null;
}

export function detectLocalWhisper({
  platform = process.platform,
  arch = process.arch,
  homeDir = os.homedir(),
  findExec = findExecutable,
  findSnapshot = (repo) => findCachedHfSnapshot(repo, homeDir),
} = {}) {
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';
  const recommendedEngine = isAppleSilicon ? 'mlx-whisper' : 'faster-whisper';
  const recommendedModel = isAppleSilicon ? MLX_WHISPER_REPO : FASTER_WHISPER_REPO;
  const uvBin = findExec(['uv']);
  const pythonBin = uvBin ? null : findExec(platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']);
  const bin = uvBin || pythonBin || null;
  const binKind = uvBin ? 'uv' : (pythonBin ? 'python' : null);

  const mlxSnap = isAppleSilicon ? findSnapshot(MLX_WHISPER_REPO) : null;
  if (bin && isAppleSilicon && mlxSnap) {
    return {
      available: true,
      installable: false,
      engine: 'mlx-whisper',
      recommendedEngine,
      model: MLX_WHISPER_REPO,
      recommendedModel,
      modelPath: mlxSnap,
      bin,
      binKind,
      uncensored: true,
    };
  }
  const fasterSnap = findSnapshot(FASTER_WHISPER_REPO);
  if (bin && fasterSnap) {
    return {
      available: true,
      installable: false,
      engine: 'faster-whisper',
      recommendedEngine,
      model: FASTER_WHISPER_REPO,
      recommendedModel,
      modelPath: fasterSnap,
      bin,
      binKind,
      uncensored: true,
    };
  }
  return {
    available: false,
    installable: Boolean(bin),
    engine: platform === 'win32' ? 'windows-speech' : platform === 'darwin' ? 'apple-speech' : 'browser-speech',
    recommendedEngine,
    model: null,
    recommendedModel,
    modelPath: null,
    bin,
    binKind,
    uncensored: false,
  };
}

const MLX_WORKER_PY = `
import json, sys, time, wave, numpy as np, mlx_whisper

MODEL_PATH = sys.argv[1]

def read_wav_f32(wav_path):
    with wave.open(wav_path, 'rb') as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    if sw == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sw == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Unsupported sample width: {sw}")
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1)
    if sr != 16000 and len(data) > 0:
        # Linear resample to 16 kHz if caller sent another sample rate
        target_len = max(1, int(round(len(data) * 16000.0 / sr)))
        x_old = np.linspace(0.0, 1.0, len(data), endpoint=False)
        x_new = np.linspace(0.0, 1.0, target_len, endpoint=False)
        data = np.interp(x_new, x_old, data).astype(np.float32)
    return data

sys.stdout.write(json.dumps({"ready": True}) + "\\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    t0 = time.time()
    try:
        req = json.loads(line)
        audio = read_wav_f32(req["wavPath"])
        rms = float(np.sqrt(np.mean(audio * audio))) if len(audio) > 0 else 0.0
        if len(audio) < 800 or rms < 0.0015:
            out = {"ok": True, "text": "", "durationMs": int((time.time() - t0) * 1000)}
        else:
            res = mlx_whisper.transcribe(
                audio,
                path_or_hf_repo=MODEL_PATH,
                condition_on_previous_text=False,
                language=req.get("language") or None,
            )
            text = str(res.get("text") or "").strip()
            out = {"ok": True, "text": text, "durationMs": int((time.time() - t0) * 1000)}
    except Exception as exc:
        out = {"ok": False, "error": str(exc), "durationMs": int((time.time() - t0) * 1000)}
    sys.stdout.write(json.dumps(out) + "\\n")
    sys.stdout.flush()
`;

const FASTER_WORKER_PY = `
import json, sys, time, wave, numpy as np
from faster_whisper import WhisperModel

MODEL_PATH = sys.argv[1]
model = WhisperModel(MODEL_PATH, device="cpu", compute_type="int8", local_files_only=True)

def read_wav_f32(wav_path):
    with wave.open(wav_path, 'rb') as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    if sw == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sw == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Unsupported sample width: {sw}")
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1)
    if sr != 16000 and len(data) > 0:
        target_len = max(1, int(round(len(data) * 16000.0 / sr)))
        x_old = np.linspace(0.0, 1.0, len(data), endpoint=False)
        x_new = np.linspace(0.0, 1.0, target_len, endpoint=False)
        data = np.interp(x_new, x_old, data).astype(np.float32)
    return data

sys.stdout.write(json.dumps({"ready": True}) + "\\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    t0 = time.time()
    try:
        req = json.loads(line)
        audio = read_wav_f32(req["wavPath"])
        rms = float(np.sqrt(np.mean(audio * audio))) if len(audio) > 0 else 0.0
        if len(audio) < 800 or rms < 0.0015:
            out = {"ok": True, "text": "", "durationMs": int((time.time() - t0) * 1000)}
        else:
            segments, _ = model.transcribe(
                audio,
                vad_filter=True,
                condition_on_previous_text=False,
                language=req.get("language") or None,
            )
            text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
            out = {"ok": True, "text": text, "durationMs": int((time.time() - t0) * 1000)}
    except Exception as exc:
        out = {"ok": False, "error": str(exc), "durationMs": int((time.time() - t0) * 1000)}
    sys.stdout.write(json.dumps(out) + "\\n")
    sys.stdout.flush()
`;

const UV_CACHE_MISS_RE = /network connectivity is disabled|needs to be downloaded|not found in the cache|requirements are unsatisfiable/i;

export function whisperVenvPythonPath(dataDir, engine) {
  if (!dataDir || !engine) return null;
  const venvDir = path.join(dataDir, `whisper-venv-${engine}`);
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python3');
}

export function createLocalWhisperService({ dataDir = null, getLocalOnly = null, detect = detectLocalWhisper } = {}) {
  let info = detect();
  let child = null;
  let readyPromise = null;
  let setupPromise = null;
  let setupState = { installing: false, lastError: null };
  let idleTimer = null;
  let lineBuffer = '';
  let pendingQueue = [];
  let closed = false;

  const refreshInfo = () => {
    const latest = detect();
    if (latest.available || !info.available) {
      info = latest;
    }
    return info;
  };

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stopWorker(), IDLE_SHUTDOWN_MS);
    idleTimer.unref?.();
  };

  const failPending = (reason) => {
    const q = pendingQueue;
    pendingQueue = [];
    for (const item of q) item.reject(new Error(reason));
  };

  const stopWorker = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    const proc = child;
    child = null;
    readyPromise = null;
    lineBuffer = '';
    if (proc) {
      try { proc.stdin?.end(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }, 3000);
      killTimer.unref?.();
      proc.once('exit', () => clearTimeout(killTimer));
    }
    failPending('Local Whisper worker stopped.');
  };

  const runCommand = (bin, cmdArgs, timeoutMs = 120000) => new Promise((resolve, reject) => {
    let stderrTail = '';
    const proc = spawn(bin, cmdArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' },
    });
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      reject(new Error(`Whisper environment setup timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    timer.unref?.();
    proc.stderr.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
    });
    proc.on('error', err => { clearTimeout(timer); reject(err); });
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Whisper setup failed (code=${code}, signal=${signal}): ${stderrTail.slice(-300)}`));
    });
  });

  const bootstrapPinnedVenv = async (packages, engine = info.engine) => {
    const baseDir = dataDir || path.join(os.tmpdir(), 'g0dc0d3-whisper');
    const venvPy = whisperVenvPythonPath(baseDir, engine);
    if (!venvPy || !info.bin) return null;
    const pkgList = Array.isArray(packages) ? packages : [packages];
    const venvDir = path.dirname(path.dirname(venvPy));
    await fs.mkdir(baseDir, { recursive: true });
    if (info.binKind === 'uv') {
      if (!existsSync(venvPy)) {
        await runCommand(info.bin, ['venv', '--quiet', venvDir], 60000);
      }
      await runCommand(info.bin, ['pip', 'install', '--quiet', '--python', venvPy, ...pkgList], 240000);
    } else {
      if (!existsSync(venvPy)) {
        await runCommand(info.bin, ['-m', 'venv', venvDir], 90000);
      }
      await runCommand(venvPy, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', ...pkgList], 300000);
    }
    return existsSync(venvPy) ? venvPy : null;
  };

  const spawnWorkerProcess = (bin, args) => new Promise((resolve, reject) => {
    let settled = false;
    let stderrTail = '';
    const proc = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        TOKENIZERS_PARALLELISM: 'false',
      },
    });
    child = proc;
    let procLineBuffer = '';
    const startTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (child === proc) { child = null; readyPromise = null; lineBuffer = ''; }
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error('Local Whisper worker startup timed out after 45s.'));
      }
    }, 45000);
    startTimer.unref?.();

    proc.stderr.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1200);
    });

    proc.stdout.on('data', chunk => {
      if (child !== proc) return;
      procLineBuffer += chunk.toString('utf8');
      let nl;
      while ((nl = procLineBuffer.indexOf('\n')) >= 0) {
        const line = procLineBuffer.slice(0, nl).trim();
        procLineBuffer = procLineBuffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!settled && msg.ready) {
          settled = true;
          clearTimeout(startTimer);
          resetIdle();
          resolve();
          continue;
        }
        const next = pendingQueue.shift();
        if (next) next.resolve(msg);
      }
    });

    proc.on('error', err => {
      clearTimeout(startTimer);
      const isCurrent = child === proc;
      if (isCurrent) { child = null; readyPromise = null; lineBuffer = ''; }
      if (!settled) { settled = true; reject(err); }
      if (isCurrent) failPending(err.message);
    });

    proc.on('exit', (code, signal) => {
      clearTimeout(startTimer);
      const isCurrent = child === proc;
      if (isCurrent) { child = null; readyPromise = null; lineBuffer = ''; }
      const reason = `Local Whisper worker exited (code=${code}, signal=${signal}): ${stderrTail.slice(-300)}`;
      if (!settled) { settled = true; reject(Object.assign(new Error(reason), { stderrTail })); }
      if (isCurrent) failPending(reason);
    });
  });

  const ensureWorker = () => {
    if (!info.available) refreshInfo();
    if (!info.available) throw Object.assign(new Error('Local Whisper is not installed on this machine.'), { status: 503, code: 'WHISPER_UNAVAILABLE' });
    if (closed) throw Object.assign(new Error('Local Whisper service is closed.'), { status: 503, code: 'WHISPER_CLOSED' });
    if (child && readyPromise) { resetIdle(); return readyPromise; }

    const pkg = info.engine === 'mlx-whisper' ? 'mlx-whisper' : 'faster-whisper';
    const pyScript = info.engine === 'mlx-whisper' ? MLX_WORKER_PY : FASTER_WORKER_PY;
    const pinnedPy = whisperVenvPythonPath(dataDir, info.engine);

    readyPromise = (async () => {
      // 1. Prefer the app's own pinned Whisper venv so global `uv`/Python refreshes never break offline dictation.
      if (pinnedPy && existsSync(pinnedPy)) {
        try {
          await spawnWorkerProcess(pinnedPy, ['-u', '-c', pyScript, info.modelPath]);
          return;
        } catch {
          // Fall through if the pinned venv was invalidated (e.g. OS Python upgrade).
        }
      }
      // 2. If `uv` is available, try offline uv cache first (zero network, works in Local-Only Airgap mode).
      if (info.binKind === 'uv') {
        try {
          await spawnWorkerProcess(info.bin, ['run', '--offline', '--with', pkg, 'python3', '-u', '-c', pyScript, info.modelPath]);
          return;
        } catch (offlineErr) {
          const isCacheMiss = UV_CACHE_MISS_RE.test(String(offlineErr?.stderrTail || offlineErr?.message || ''));
          const localOnly = Boolean(typeof getLocalOnly === 'function' ? getLocalOnly() : false);
          if (!isCacheMiss || localOnly) {
            throw Object.assign(offlineErr, { status: 503, code: 'WHISPER_START_FAILED' });
          }
          // 3. When online and uv's global index drifted ahead of cached wheels, bootstrap a pinned local venv once
          //    so this very dictation succeeds and future dictations stay 100% offline.
          const freshPy = await bootstrapPinnedVenv([pkg], info.engine).catch(() => null);
          if (freshPy) {
            await spawnWorkerProcess(freshPy, ['-u', '-c', pyScript, info.modelPath]);
            return;
          }
          await spawnWorkerProcess(info.bin, ['run', '--with', pkg, 'python3', '-u', '-c', pyScript, info.modelPath]);
          return;
        }
      }
      // 3. Standard Python fallback (machines without `uv`): try system python directly first, then bootstrap pinned venv if online.
      try {
        await spawnWorkerProcess(info.bin, ['-u', '-c', pyScript, info.modelPath]);
        return;
      } catch (pyErr) {
        const localOnly = Boolean(typeof getLocalOnly === 'function' ? getLocalOnly() : false);
        if (localOnly) {
          throw Object.assign(pyErr, { status: 503, code: 'WHISPER_START_FAILED' });
        }
        const freshPy = await bootstrapPinnedVenv([pkg], info.engine).catch(() => null);
        if (!freshPy) {
          throw Object.assign(pyErr, { status: 503, code: 'WHISPER_START_FAILED' });
        }
        await spawnWorkerProcess(freshPy, ['-u', '-c', pyScript, info.modelPath]);
      }
    })().catch(err => {
      readyPromise = null;
      throw err;
    });

    return readyPromise;
  };

  let serializeChain = Promise.resolve();

  const buildStatus = () => {
    if (!info.available) refreshInfo();
    return {
      available: info.available,
      installable: Boolean(info.installable),
      installing: Boolean(setupState.installing),
      setupError: setupState.lastError,
      engine: info.engine,
      recommendedEngine: info.recommendedEngine,
      model: info.model,
      recommendedModel: info.recommendedModel,
      binKind: info.binKind,
      uncensored: info.uncensored,
      warm: Boolean(child),
    };
  };

  return {
    status() {
      return buildStatus();
    },
    async setup({ localOnly = null } = {}) {
      if (closed) {
        throw Object.assign(new Error('Local Whisper service is closed.'), { status: 503, code: 'WHISPER_CLOSED' });
      }
      refreshInfo();
      if (info.available) {
        return { ok: true, alreadyAvailable: true, status: buildStatus() };
      }
      const isLocalOnly = localOnly !== null
        ? Boolean(localOnly)
        : Boolean(typeof getLocalOnly === 'function' ? getLocalOnly() : false);
      if (isLocalOnly) {
        throw Object.assign(
          new Error('Local-Only mode is enabled — automatic Whisper model download is disabled.'),
          { status: 403, code: 'PRIVACY_LOCAL_ONLY' }
        );
      }
      if (!info.installable || !info.bin) {
        throw Object.assign(
          new Error('Python 3 or uv is required to install Local Whisper on this machine.'),
          { status: 503, code: 'WHISPER_NO_RUNTIME' }
        );
      }
      if (setupPromise) return setupPromise;

      const targetEngine = info.recommendedEngine || 'faster-whisper';
      const targetRepo = info.recommendedModel || FASTER_WHISPER_REPO;
      const targetPkg = targetEngine === 'mlx-whisper' ? 'mlx-whisper' : 'faster-whisper';

      setupPromise = (async () => {
        setupState = { installing: true, lastError: null };
        try {
          const venvPy = await bootstrapPinnedVenv([targetPkg, 'huggingface_hub'], targetEngine);
          if (!venvPy) {
            throw new Error('Could not create local Whisper Python environment.');
          }
          await runCommand(
            venvPy,
            ['-c', 'import sys; from huggingface_hub import snapshot_download; snapshot_download(sys.argv[1])', targetRepo],
            600000
          );
          refreshInfo();
          if (!info.available) {
            throw new Error(`Whisper model ${targetRepo} downloaded, but no cached snapshot was detected.`);
          }
          return { ok: true, installed: true, status: buildStatus() };
        } catch (err) {
          setupState.lastError = err?.message || 'Local Whisper setup failed.';
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
            status: err?.status || 503,
            code: err?.code || 'WHISPER_SETUP_FAILED',
          });
        } finally {
          setupState.installing = false;
          setupPromise = null;
        }
      })();
      return setupPromise;
    },
    async transcribeWav(wavBuffer, { language = null } = {}) {
      if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
        throw Object.assign(new Error('Valid WAV audio buffer is required.'), { status: 400, code: 'INVALID_AUDIO' });
      }
      if (wavBuffer.length > MAX_WAV_BYTES) {
        throw Object.assign(new Error('Audio clip exceeds 25 MiB limit.'), { status: 413, code: 'AUDIO_TOO_LARGE' });
      }
      const runOne = async () => {
        await ensureWorker();
        const tmpWav = path.join(os.tmpdir(), `g0d-voice-${randomUUID()}.wav`);
        await fs.writeFile(tmpWav, wavBuffer);
        try {
          if (!child || !child.stdin || child.stdin.destroyed) {
            throw new Error('Local Whisper worker is not running.');
          }
          const res = await new Promise((resolve, reject) => {
            const entry = {
              resolve: (val) => { clearTimeout(timer); resolve(val); },
              reject: (err) => { clearTimeout(timer); reject(err); },
            };
            const timer = setTimeout(() => {
              const i = pendingQueue.indexOf(entry);
              if (i >= 0) pendingQueue.splice(i, 1);
              reject(new Error('Local Whisper transcription timed out.'));
              stopWorker();
            }, 60000);
            pendingQueue.push(entry);
            try {
              child.stdin.write(JSON.stringify({ wavPath: tmpWav, language }) + '\n');
            } catch (writeErr) {
              const i = pendingQueue.indexOf(entry);
              if (i >= 0) pendingQueue.splice(i, 1);
              clearTimeout(timer);
              reject(writeErr);
            }
          });
          resetIdle();
          if (!res?.ok) throw Object.assign(new Error(res?.error || 'Whisper transcription failed.'), { status: 500, code: 'WHISPER_ERROR' });
          return {
            ok: true,
            text: String(res.text || '').trim(),
            engine: info.engine,
            model: info.model,
            uncensored: true,
            durationMs: res.durationMs || 0,
          };
        } finally {
          await fs.unlink(tmpWav).catch(() => {});
        }
      };
      const next = serializeChain.then(runOne, runOne);
      serializeChain = next.catch(() => {});
      return next;
    },
    close() {
      closed = true;
      stopWorker();
    },
  };
}
