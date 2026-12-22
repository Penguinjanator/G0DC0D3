import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  createLocalWhisperService,
  detectLocalWhisper,
  whisperVenvPythonPath,
  MLX_WHISPER_REPO,
  FASTER_WHISPER_REPO,
} from '../src/local-whisper.mjs';

test('local-whisper: whisperVenvPythonPath resolves platform-specific pinned python inside dataDir', () => {
  assert.equal(whisperVenvPythonPath(null, 'mlx-whisper'), null);
  assert.equal(whisperVenvPythonPath('/tmp/g0d', null), null);
  const py = whisperVenvPythonPath('/tmp/g0d', 'mlx-whisper');
  assert.ok(py.startsWith(path.join('/tmp/g0d', 'whisper-venv-mlx-whisper')));
  assert.match(py, process.platform === 'win32' ? /Scripts[\\/]python\.exe$/ : /bin\/python3$/);
});

test('local-whisper: detectLocalWhisper handles Apple Silicon, Intel Mac, Windows, Linux, and Python fallback without uv', () => {
  const armInstallable = detectLocalWhisper({
    platform: 'darwin',
    arch: 'arm64',
    findExec: (names) => (names.includes('python3') ? '/usr/bin/python3' : null),
    findSnapshot: () => null,
  });
  assert.equal(armInstallable.available, false);
  assert.equal(armInstallable.installable, true);
  assert.equal(armInstallable.binKind, 'python');
  assert.equal(armInstallable.recommendedEngine, 'mlx-whisper');
  assert.equal(armInstallable.recommendedModel, MLX_WHISPER_REPO);
  assert.equal(armInstallable.engine, 'apple-speech');

  const winReady = detectLocalWhisper({
    platform: 'win32',
    arch: 'x64',
    findExec: (names) => (names.includes('python') ? 'C:\\Python312\\python.exe' : null),
    findSnapshot: (repo) => (repo === FASTER_WHISPER_REPO ? 'C:\\cache\\faster-whisper' : null),
  });
  assert.equal(winReady.available, true);
  assert.equal(winReady.installable, false);
  assert.equal(winReady.engine, 'faster-whisper');
  assert.equal(winReady.model, FASTER_WHISPER_REPO);
  assert.equal(winReady.binKind, 'python');
  assert.equal(winReady.uncensored, true);

  const linuxInstallable = detectLocalWhisper({
    platform: 'linux',
    arch: 'x64',
    findExec: (names) => (names.includes('uv') ? '/usr/local/bin/uv' : null),
    findSnapshot: () => null,
  });
  assert.equal(linuxInstallable.available, false);
  assert.equal(linuxInstallable.installable, true);
  assert.equal(linuxInstallable.binKind, 'uv');
  assert.equal(linuxInstallable.recommendedEngine, 'faster-whisper');
  assert.equal(linuxInstallable.engine, 'browser-speech');

  const noRuntime = detectLocalWhisper({
    platform: 'darwin',
    arch: 'x64',
    findExec: () => null,
    findSnapshot: () => null,
  });
  assert.equal(noRuntime.available, false);
  assert.equal(noRuntime.installable, false);
  assert.equal(noRuntime.binKind, null);
  assert.equal(noRuntime.recommendedEngine, 'faster-whisper');
});

test('local-whisper: service refreshes status dynamically without restart and enforces localOnly on setup', async () => {
  let snapshotReady = false;
  const detect = () => detectLocalWhisper({
    platform: 'darwin',
    arch: 'arm64',
    findExec: (names) => (names.includes('uv') ? '/opt/homebrew/bin/uv' : null),
    findSnapshot: (repo) => (snapshotReady && repo === MLX_WHISPER_REPO ? '/tmp/fake-mlx-snap' : null),
  });

  const svc = createLocalWhisperService({
    dataDir: '/tmp/g0d-test-nonexistent',
    getLocalOnly: () => true,
    detect,
  });

  assert.equal(svc.status().available, false);
  assert.equal(svc.status().installable, true);

  await assert.rejects(
    () => svc.setup(),
    err => err.code === 'PRIVACY_LOCAL_ONLY' && err.status === 403
  );

  // Model appears on disk while service is already running -> status() picks it up immediately.
  snapshotReady = true;
  const st = svc.status();
  assert.equal(st.available, true);
  assert.equal(st.engine, 'mlx-whisper');
  assert.equal(st.model, MLX_WHISPER_REPO);
  assert.equal(st.uncensored, true);

  const already = await svc.setup({ localOnly: true });
  assert.equal(already.ok, true);
  assert.equal(already.alreadyAvailable, true);
  svc.close();

  const noRtSvc = createLocalWhisperService({
    dataDir: '/tmp/g0d-test-nonexistent',
    getLocalOnly: () => false,
    detect: () => detectLocalWhisper({
      platform: 'linux',
      arch: 'x64',
      findExec: () => null,
      findSnapshot: () => null,
    }),
  });
  await assert.rejects(
    () => noRtSvc.setup({ localOnly: false }),
    err => err.code === 'WHISPER_NO_RUNTIME' && err.status === 503
  );
  noRtSvc.close();
});

test('local-whisper: service validates WAV input and dictation.js wires background setup + fallback', async () => {
  const svc = createLocalWhisperService({ dataDir: '/tmp/g0d-test-nonexistent', getLocalOnly: () => true });
  await assert.rejects(() => svc.transcribeWav(Buffer.from('short')), err => err.code === 'INVALID_AUDIO');
  svc.close();

  const dictationJs = await fs.readFile(new URL('../public/dictation.js', import.meta.url), 'utf8');
  assert.match(dictationJs, /WHISPER_START_FAILED/);
  assert.match(dictationJs, /Switched to system speech for next dictation/);
  assert.match(dictationJs, /\/api\/voice\/setup/);
  assert.match(dictationJs, /Setting up local uncensored Whisper in the background/);
});
