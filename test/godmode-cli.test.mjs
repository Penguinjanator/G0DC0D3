import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  fuzzyMatchModel,
  parseDurationMinutes,
  installCliToPath,
  getCliInstallStatus,
  uninstallCliFromPath,
} from '../src/cli-daemon.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GODMODE_BIN = path.join(REPO_ROOT, 'bin', 'godmode.mjs');

test('fuzzyMatchModel matches exact, suffix, tokenized, and local shortcuts', () => {
  const models = [
    { id: 'anthropic:claude-opus-4-6', label: 'Claude Opus 4.6', available: true, kind: 'cloud' },
    { id: 'venice:kimi-k2-thinking', label: 'Kimi K2 Thinking', available: true, kind: 'cloud' },
    { id: 'venice:deepseek-v3', label: 'DeepSeek V3', available: true, kind: 'cloud' },
    { id: 'local:qwen3-coder-30b', label: 'Qwen3 Coder 30B', available: true, kind: 'local' },
    { id: 'openai:gpt-5', label: 'GPT-5', available: false, kind: 'cloud' },
  ];
  assert.equal(fuzzyMatchModel('anthropic:claude-opus-4-6', models), 'anthropic:claude-opus-4-6');
  assert.equal(fuzzyMatchModel('kimi-k2-thinking', models), 'venice:kimi-k2-thinking');
  assert.equal(fuzzyMatchModel('opus', models), 'anthropic:claude-opus-4-6');
  assert.equal(fuzzyMatchModel('deepseek', models), 'venice:deepseek-v3');
  assert.equal(fuzzyMatchModel('local', models), 'local:qwen3-coder-30b');
  assert.equal(fuzzyMatchModel('gpt-5', models), null); // unavailable
});

test('parseDurationMinutes parses minutes, hours, and clamps cleanly', () => {
  assert.equal(parseDurationMinutes('15m'), 15);
  assert.equal(parseDurationMinutes('1h'), 60);
  assert.equal(parseDurationMinutes('4h'), 240);
  assert.equal(parseDurationMinutes('1.5h'), 90);
  assert.equal(parseDurationMinutes('45'), 45);
  assert.equal(parseDurationMinutes('999h'), 1440);
  assert.equal(parseDurationMinutes('bogus'), null);
});

test('installCliToPath installs godmode, respects gm collision, and uninstalls cleanly', async () => {
  if (process.platform === 'win32') return;
  const tmpBin = await fs.mkdtemp(path.join(os.tmpdir(), 'godmode-cli-bin-'));
  try {
    // Create a foreign `gm` binary (e.g. GraphicsMagick)
    const foreignGm = path.join(tmpBin, 'gm');
    await fs.writeFile(foreignGm, '#!/bin/sh\necho GraphicsMagick\n', { mode: 0o755 });

    const res = await installCliToPath({ aliasGm: true, binDir: tmpBin });
    assert.equal(res.installed, true);
    assert.equal(res.commandPath, path.join(tmpBin, 'godmode'));
    assert.equal(res.gmPath, null);
    assert.match(res.gmSkippedReason || '', /already exists/i);

    const st = await getCliInstallStatus({ binDir: tmpBin });
    assert.equal(st.installed, true);
    assert.equal(st.gmInstalled, false);
    assert.equal(st.gmConflict, foreignGm);

    // Executing installed wrapper works!
    const { stdout } = await execFileAsync(res.commandPath, ['--version']);
    assert.match(stdout, /^G0DM0D3 /);

    // Uninstall removes only our wrapper, leaves foreign gm intact
    const un = await uninstallCliFromPath({ binDir: tmpBin });
    assert.deepEqual(un.removed, [path.join(tmpBin, 'godmode')]);
    const foreignStillThere = await fs.readFile(foreignGm, 'utf8');
    assert.match(foreignStillThere, /GraphicsMagick/);
  } finally {
    await fs.rm(tmpBin, { recursive: true, force: true });
  }
});

test('bin/godmode.mjs --help, --version, and status --json run cleanly', async () => {
  const [{ stdout: ver }, { stdout: help }, { stdout: stJson }] = await Promise.all([
    execFileAsync(process.execPath, [GODMODE_BIN, '--version']),
    execFileAsync(process.execPath, [GODMODE_BIN, '--help']),
    execFileAsync(process.execPath, [GODMODE_BIN, 'status', '--json']),
  ]);
  assert.match(ver, /^G0DM0D3 /);
  assert.match(help, /godmode "fix failing tests"/);
  assert.doesNotMatch(help, /\bg0d\b/);
  const parsed = JSON.parse(stJson);
  assert.ok(parsed.version);
  assert.equal(typeof parsed.daemon?.connected, 'boolean');
  assert.equal(typeof parsed.cli?.installed, 'boolean');
});
