import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createLocalWhisperService, whisperVenvPythonPath } from '../src/local-whisper.mjs';

test('local-whisper: whisperVenvPythonPath resolves platform-specific pinned python inside dataDir', () => {
  assert.equal(whisperVenvPythonPath(null, 'mlx-whisper'), null);
  assert.equal(whisperVenvPythonPath('/tmp/g0d', null), null);
  const py = whisperVenvPythonPath('/tmp/g0d', 'mlx-whisper');
  assert.ok(py.startsWith(path.join('/tmp/g0d', 'whisper-venv-mlx-whisper')));
  assert.match(py, process.platform === 'win32' ? /Scripts[\\/]python\.exe$/ : /bin\/python3$/);
});

test('local-whisper: service validates WAV input and dictation.js falls back cleanly on 503/WHISPER_START_FAILED', async () => {
  const svc = createLocalWhisperService({ dataDir: '/tmp/g0d-test-nonexistent', getLocalOnly: () => true });
  await assert.rejects(() => svc.transcribeWav(Buffer.from('short')), err => err.code === 'INVALID_AUDIO');
  svc.close();

  const dictationJs = await fs.readFile(new URL('../public/dictation.js', import.meta.url), 'utf8');
  assert.match(dictationJs, /WHISPER_START_FAILED/);
  assert.match(dictationJs, /Switched to system speech for next dictation/);
});
