import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findChromiumBinary } from '../src/browser-env.mjs';
import { renderWindowsTaskXml } from '../src/cron.mjs';
import { ProcessDaemonPool } from '../src/process-daemons.mjs';
import { windowsDpapiKeychain } from '../src/provider-settings.mjs';
import { executionBoundaryForPlatform, isSandboxSupportedPlatform, parseWindowsAuthenticatedGh, redactCredentialOutput, runCommand, runReadOnlyWorker } from '../src/runner.mjs';
import { isProtectedDirectoryPath } from '../src/workspace-grants.mjs';
import {
  buildWindowsSandboxManifest,
  buildWindowsWorkerManifest,
  ensureWinSandboxHelper,
  isPathWithin,
  killProcessTree,
  pathsEqual,
  resolveGitBinary,
  resolveSpawnTarget,
  verifyPrebuiltSandboxStamp,
  windowsProtectedSubtrees,
} from '../src/win-native.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const onlyWindows = { skip: process.platform !== 'win32' && 'Windows-only native integration test' };

test('Windows host tools require literal authenticated gh arguments and configured Git', () => {
  assert.deepEqual(parseWindowsAuthenticatedGh('gh pr view 42 --repo owner/project'), ['pr', 'view', '42', '--repo', 'owner/project']);
  assert.equal(parseWindowsAuthenticatedGh('gh pr view 42 --repo "owner/project"'), null);
  assert.equal(parseWindowsAuthenticatedGh('gh pr view 42 --web'), null);
  assert.equal(parseWindowsAuthenticatedGh('gh auth status'), null);
  assert.equal(parseWindowsAuthenticatedGh('gh pr view 42 -ab'), null);
  assert.equal(redactCredentialOutput('start synthetic.value+ end', ['synthetic.value+']), 'start [redacted] end');
  assert.match(redactCredentialOutput('start synthetic.', ['synthetic.value+'], { truncated: true }), /omitted/);
  assert.equal(parseWindowsAuthenticatedGh('gh pr view 42 --repo 100%'), null);
  assert.equal(resolveGitBinary({ ProgramFiles: 'relative', 'ProgramFiles(x86)': 'relative', G0D_GIT_BINARY: 'git.exe' }, 'win32'), null);
});

test('Git discovery resolves only absolute candidates outside the repository', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-git-resolver-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const host = path.join(root, 'host');
  await mkdir(repo, { mode: 0o700 });
  await mkdir(host, { mode: 0o700 });
  const nested = path.join(repo, 'nested');
  const linked = path.join(root, 'linked');
  const metadata = path.join(repo, '.git', 'worktrees', 'linked');
  await mkdir(nested);
  await mkdir(linked);
  await mkdir(metadata, { recursive: true });
  await writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(linked, '.git'), `gitdir: ${metadata}\n`);
  await writeFile(path.join(metadata, 'commondir'), '../..\n');
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const inRepo = path.join(repo, name), outside = path.join(host, name);
  await writeFile(inRepo, 'inert repository fixture', { mode: 0o755 });
  await writeFile(outside, 'inert operator fixture', { mode: 0o755 });
  const env = {
    PATH: ['', '.', 'relative-bin', repo, host].join(path.delimiter),
    ProgramFiles: 'relative', 'ProgramFiles(x86)': 'relative',
  };
  for (const cwd of [repo, nested, linked]) {
    const found = resolveGitBinary(env, process.platform, { cwd });
    assert.equal(found, outside, 'absolute PATH fallback must skip the source and linked repository');
    assert.equal(resolveGitBinary({ ...env, G0D_GIT_BINARY: inRepo }, process.platform, { cwd }), outside);
    assert.equal(resolveGitBinary({ ...env, G0D_GIT_BINARY: outside }, process.platform, { cwd }), outside);
  }
});

test('Windows sandbox manifest & platform classification enforce AppContainer + JobObject defaults', () => {
  assert.equal(isSandboxSupportedPlatform('win32'), true);
  assert.equal(executionBoundaryForPlatform('win32'), 'windows-appcontainer');
  assert.equal(executionBoundaryForPlatform('win32', { readOnly: true }), 'windows-appcontainer-read-only');

  const manifest = buildWindowsSandboxManifest({
    exe: 'C:\\Windows\\System32\\cmd.exe',
    rawCommandLine: 'cmd.exe /d /s /c "echo hello"',
    workspace: 'C:\\Work\\proj',
    cwd: 'C:\\Work\\proj',
    scratch: 'C:\\Temp\\scratch',
    nodeStageDir: 'C:\\Users\\test\\AppData\\Local\\G0DM0D3\\sandbox-runtime',
    network: false,
    timeoutMs: 8000,
    stdinMode: 'cancel-on-eof',
    env: { PATH: 'C:\\Windows\\System32' },
    denyDirs: ['C:\\Work\\proj\\.git', 'C:\\Work\\proj\\.g0dc0d3'],
    readOnlyOverrideDirs: ['C:\\Work\\proj\\.claude'],
    placeholderDirs: ['C:\\Work\\proj\\.g0dc0d3'],
  });

  assert.equal(manifest.network, false);
  assert.equal(manifest.allowLoopback, false);
  assert.equal(manifest.allowChildProcesses, true);
  assert.equal(manifest.stdinMode, 'cancel-on-eof');
  assert.ok(manifest.rwDirs.includes('C:\\Work\\proj'));
  assert.ok(manifest.rwDirs.includes('C:\\Temp\\scratch'));
  assert.ok(manifest.denyDirs.includes('C:\\Work\\proj\\.git'));
  assert.ok(manifest.readOnlyOverrideDirs.includes('C:\\Work\\proj\\.claude'));
  assert.match(manifest.rawCommandLine, /\/d \/s \/c "echo hello"/);

  const workerManifest = buildWindowsWorkerManifest({
    nodeFile: 'C:\\Users\\test\\AppData\\Local\\G0DM0D3\\sandbox-runtime\\node.exe',
    nodeStageDir: 'C:\\Users\\test\\AppData\\Local\\G0DM0D3\\sandbox-runtime',
    files: ['C:\\app\\worker.mjs'],
    entry: 'C:\\app\\worker.mjs',
  });
  assert.equal(workerManifest.network, false);
  assert.equal(workerManifest.allowLoopback, false);
  assert.equal(workerManifest.allowChildProcesses, false);
  assert.equal(workerManifest.rwDirs.length, 0);
  assert.equal(workerManifest.stdinMode, 'pipe');
  assert.ok(workerManifest.args.includes('--disable-proto=throw'));
  assert.ok(workerManifest.args.includes('--preserve-symlinks'));
  assert.ok(workerManifest.roFiles.includes('C:\\app\\worker.mjs'));
});

test('Windows path comparison, protected subtrees, and Task Scheduler XML work cross-platform', () => {
  assert.equal(pathsEqual('C:\\Users\\Dev\\Repo\\', 'c:\\users\\dev\\repo', 'win32'), true);
  assert.equal(pathsEqual('C:/Users/Dev/Repo', 'c:\\users\\dev\\repo', 'win32'), true);
  assert.equal(isPathWithin('C:\\Users\\Dev\\Repo\\src\\a.mjs', 'c:\\users\\dev\\repo', 'win32'), true);
  assert.equal(isPathWithin('C:\\Users\\Dev\\Repo2\\a.mjs', 'c:\\users\\dev\\repo', 'win32'), false);
  assert.equal(pathsEqual('/tmp/Repo', '/tmp/repo', 'linux'), false);

  const winSubtrees = windowsProtectedSubtrees({
    SystemDrive: 'C:',
    SystemRoot: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramData: 'C:\\ProgramData',
    APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
  });
  assert.ok(winSubtrees.some(p => p.toLowerCase().includes('microsoft\\credentials')));
  assert.ok(winSubtrees.some(p => p.toLowerCase() === 'c:\\windows'));

  if (process.platform === 'win32') {
    assert.equal(isProtectedDirectoryPath(process.env.SystemRoot || 'C:\\Windows'), true);
    assert.equal(isProtectedDirectoryPath(path.join(os.homedir(), '.ssh')), true);
  }

  const xml = renderWindowsTaskXml(
    { id: 'job-win-1', name: 'Nightly Audit', expression: '30 2 * * *' },
    { cliPath: 'C:\\G0DM0D3\\bin\\godmode.mjs', nodePath: 'C:\\Program Files\\nodejs\\node.exe' }
  );
  assert.match(xml, /<Task version="1\.2"/);
  assert.match(xml, /G0DM0D3 scheduled job: Nightly Audit/);
  assert.match(xml, /<Interval>PT1M<\/Interval>/);
  assert.match(xml, /&quot;cron&quot; &quot;run&quot; &quot;job-win-1&quot;/);
});

test('Windows resolveSpawnTarget unwraps npm .cmd shims and shebang scripts cleanly', onlyWindows, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-win-spawn-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const jsEntry = path.join(root, 'cli.mjs');
  await writeFile(jsEntry, 'console.log("ok");\n', 'utf8');
  const cmdShim = path.join(root, 'fakecli.cmd');
  await writeFile(
    cmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\cli.mjs" %*\r\n',
    'utf8'
  );

  const unwrapped = resolveSpawnTarget(cmdShim, ['--version']);
  assert.equal(pathsEqual(unwrapped.command, process.execPath), true);
  assert.equal(pathsEqual(unwrapped.args[0], jsEntry), true);
  assert.equal(unwrapped.args[1], '--version');

  const nodeShebang = path.join(root, 'node-script');
  await writeFile(nodeShebang, '#!/usr/bin/env node\nconsole.log("hi");\n', 'utf8');
  const resolvedNode = resolveSpawnTarget(nodeShebang, ['arg1']);
  assert.equal(pathsEqual(resolvedNode.command, process.execPath), true);
  assert.equal(pathsEqual(resolvedNode.args[0], nodeShebang), true);
  assert.equal(resolvedNode.args[1], 'arg1');
});

test('Windows DPAPI vault encrypts secrets at rest and supports read/write/delete', onlyWindows, async t => {
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-win-dpapi-')));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const vault = windowsDpapiKeychain(dataDir);
  const provider = 'openai';
  const record = { apiKey: 'sk-win-dpapi-secret-9876543210' };

  assert.equal(await vault.read(provider), null);
  await vault.write(provider, record);
  assert.deepEqual(await vault.read(provider), record);

  // Confirm ciphertext on disk does NOT contain plaintext secret
  const files = await (await import('node:fs/promises')).readdir(path.join(dataDir, '.vault'));
  const dpapiFile = files.find(f => f.endsWith(`.${provider}.dpapi`));
  assert.ok(dpapiFile, `Expected .dpapi file in ${JSON.stringify(files)}`);
  const rawDisk = await readFile(path.join(dataDir, '.vault', dpapiFile));
  assert.ok(rawDisk.length > 0);
  assert.equal(rawDisk.toString('utf8').includes(record.apiKey), false, 'DPAPI blob must not store plaintext secret');

  await vault.delete(provider);
  assert.equal(await vault.read(provider), null);
});

test('Windows AppContainer blocks .git/.g0dc0d3/sibling/network and allows read-only .claude & workspace RW', onlyWindows, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-win-ac-')));
  const pool = new ProcessDaemonPool();
  const server = http.createServer((_req, res) => { hits++; res.end('pong'); });
  let hits = 0;
  t.after(async () => {
    await pool.closeAll();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  const ws = path.join(root, 'ws');
  await mkdir(path.join(ws, '.git'), { recursive: true });
  await mkdir(path.join(ws, '.g0dc0d3'), { recursive: true });
  await mkdir(path.join(ws, '.claude'), { recursive: true });
  await writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(ws, '.g0dc0d3', 'secret.txt'), 'hidden\n');
  await writeFile(path.join(ws, '.claude', 'settings.json'), '{"ok":true}\n');
  await writeFile(path.join(root, 'sibling.txt'), 'outside-secret\n');

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  await writeFile(path.join(ws, 'probe.cjs'), [
    "const fs = require('node:fs'), assert = require('node:assert/strict');",
    "const denied = e => ['EPERM', 'EACCES', 'ENOENT'].includes(e.code);",
    "assert.throws(() => fs.readFileSync('.git/HEAD'), denied);",
    "assert.throws(() => fs.writeFileSync('.git/HEAD', 'x'), denied);",
    "assert.throws(() => fs.readFileSync('.g0dc0d3/secret.txt'), denied);",
    "assert.throws(() => fs.readFileSync('../sibling.txt'), denied);",
    "assert.equal(JSON.parse(fs.readFileSync('.claude/settings.json', 'utf8')).ok, true);",
    "assert.throws(() => fs.writeFileSync('.claude/pwn.txt', 'x'), denied);",
    "fs.writeFileSync('out.txt', 'ok-from-appcontainer');",
    `fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(2000) }).then(() => {`,
    "  process.exitCode = 1; console.error('Unexpected sandbox network access');",
    "}, () => console.log('network blocked'));",
  ].join('\n'));

  const res = await runCommand(
    { workspace: ws, execution: { enabled: true, network: false, timeoutMs: 10000 } },
    { command: 'node probe.cjs' }
  );
  assert.equal(res.exitCode, 0, res.stderr);
  assert.equal(res.executionBoundary, 'windows-appcontainer');
  assert.equal(res.lifecycleBoundary, 'windows-job-object-kill-on-close');
  assert.equal(await readFile(path.join(ws, 'out.txt'), 'utf8'), 'ok-from-appcontainer');
  assert.match(res.stdout, /network blocked/);
  assert.equal(hits, 0);

  // Also test read-only worker stdin round-trip and browser discovery on Windows
  const workerFile = path.join(root, 'echo-worker.mjs');
  await writeFile(workerFile, 'for await (const c of process.stdin) process.stdout.write(c.toString().toUpperCase());\n');
  const wRes = await runReadOnlyWorker(workerFile, [], 'win-native', { timeoutMs: 8000 });
  assert.equal(wRes.exitCode, 0, wRes.stderr);
  assert.equal(wRes.stdout, 'WIN-NATIVE');

  // Verify ProcessDaemonPool runs and cleans up on Windows with loopback allowed
  await writeFile(path.join(ws, 'daemon.cjs'), [
    "const http = require('node:http');",
    "const server = http.createServer((_req, res) => res.end('sandbox-daemon'));",
    "server.listen(0, '127.0.0.1', () => {",
    "  const port = server.address().port;",
    "  console.log('DAEMON_READY:' + port);",
    `  fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(3000) }).then(r => r.text()).then(t => console.log('HOST_LOOPBACK:' + t)).catch(e => console.error('HOST_LOOPBACK_ERR:' + e.message));`,
    "});",
  ].join('\n'));
  const daemonTask = { id: 'task-win-daemon', workspace: ws, execution: { enabled: true, network: false } };
  const started = await pool.start(
    daemonTask,
    { command: 'node daemon.cjs', waitMs: 500 }
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.running, true);
  assert.ok(started.processId);
  let logs = pool.logs('task-win-daemon', { processId: started.processId });
  const daemonDeadline = Date.now() + 12000;
  while (Date.now() < daemonDeadline && (!/DAEMON_READY:(\d+)/.test(logs.stdout || '') || !/HOST_LOOPBACK:pong/.test(logs.stdout || ''))) {
    await new Promise(r => setTimeout(r, 100));
    logs = pool.logs('task-win-daemon', { processId: started.processId });
  }
  assert.equal(logs.ok, true);
  const daemonPort = /DAEMON_READY:(\d+)/.exec(logs.stdout)?.[1];
  assert.ok(daemonPort, `expected a live loopback listener (running=${logs.running}, exit=${logs.exitCode}, stdout=${JSON.stringify(logs.stdout)}, stderr=${JSON.stringify(logs.stderr)})`);
  assert.match(logs.stdout, /HOST_LOOPBACK:pong/, `expected AppContainer loopback exemption to reach host loopback (stdout=${JSON.stringify(logs.stdout)}, stderr=${JSON.stringify(logs.stderr)})`);
  assert.equal(hits, 1);
  const stopped = await pool.stop('task-win-daemon', { processId: started.processId });
  assert.equal(stopped.stopped, true);

  // Confirm Chromium/Edge discovery works on Windows hosts with browser installed
  const chrome = await findChromiumBinary();
  if (chrome) {
    assert.match(chrome, /\.(exe)$/i);
  }
});

test('verifyPrebuiltSandboxStamp validates matching source+binary hashes and rejects stale or tampered files', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-win-stamp-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeExe = path.join(dir, 'g0d-win-sandbox.exe');
  const binBytes = Buffer.from('synthetic-sandbox-binary-v1');
  const srcSha = createHash('sha256').update('synthetic-sandbox-source-v1').digest('hex');
  const binSha = createHash('sha256').update(binBytes).digest('hex');
  await writeFile(fakeExe, binBytes);

  assert.equal(await verifyPrebuiltSandboxStamp(fakeExe, srcSha), false, 'missing stamp must be rejected');

  await writeFile(`${fakeExe}.sha256`, JSON.stringify({ sourceSha256: srcSha, binarySha256: binSha }));
  assert.equal(await verifyPrebuiltSandboxStamp(fakeExe, srcSha), true, 'matching source+binary stamp must pass');

  const otherSrcSha = createHash('sha256').update('synthetic-sandbox-source-v2').digest('hex');
  assert.equal(await verifyPrebuiltSandboxStamp(fakeExe, otherSrcSha), false, 'stale source hash must be rejected');

  await writeFile(fakeExe, Buffer.from('tampered-binary-bytes'));
  assert.equal(await verifyPrebuiltSandboxStamp(fakeExe, srcSha), false, 'tampered binary must be rejected');

  await writeFile(`${fakeExe}.sha256`, 'not-json');
  assert.equal(await verifyPrebuiltSandboxStamp(fakeExe, srcSha), false, 'malformed stamp must fail closed');
});

test('Windows build scripts and package.json stay compatible with stock Windows PowerShell 5.1 and .NET 8+ SDKs', async () => {
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts['desktop:build:win'], /^powershell\b/i);
  assert.match(pkg.scripts['package:windows'], /^powershell\b/i);

  const buildPs1 = await readFile(path.join(REPO_ROOT, 'scripts', 'build-windows.ps1'), 'utf8');
  const packagePs1 = await readFile(path.join(REPO_ROOT, 'scripts', 'package-windows.ps1'), 'utf8');
  assert.doesNotMatch(buildPs1, /-Encoding\s+utf8NoBOM/i, 'build-windows.ps1 must not use PS7-only utf8NoBOM');
  assert.doesNotMatch(packagePs1, /-Encoding\s+utf8NoBOM/i, 'package-windows.ps1 must not use PS7-only utf8NoBOM');
  assert.match(buildPs1, /Write-Utf8NoBom/);
  assert.match(packagePs1, /Write-Utf8NoBom\s+\$PkgPath/, 'runtime/package.json must be written without UTF-8 BOM');
  assert.match(buildPs1, /G0DM0D3StandaloneLauncher\.cs/);

  const standaloneCs = await readFile(path.join(REPO_ROOT, 'native', 'windows', 'G0DM0D3StandaloneLauncher.cs'), 'utf8');
  assert.doesNotMatch(standaloneCs, /\bselfExe\b/, 'standalone launcher must not reference removed selfExe identifier');
});

test('Windows overlapping AppContainer sandboxes keep protected overrides, placeholders, and Low label alive until last sandbox exits', onlyWindows, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-win-concurrent-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ws = path.join(root, 'ws');
  await mkdir(path.join(ws, '.git'), { recursive: true });
  await mkdir(path.join(ws, '.claude'), { recursive: true });
  await writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(ws, '.claude', 'settings.json'), '{"ok":true}\n');
  // Deliberately do NOT create ws/.g0dc0d3 so the first sandbox creates a placeholder.

  // Sandbox A (creator) signals readiness, waits for Sandbox B to start, then exits FIRST.
  await writeFile(path.join(ws, 'sandbox-a.cjs'), [
    "const fs = require('node:fs');",
    "fs.writeFileSync('a-started.flag', '1');",
    "const deadline = Date.now() + 12000;",
    "const timer = setInterval(() => {",
    "  if (fs.existsSync('b-started.flag') || Date.now() > deadline) {",
    "    clearInterval(timer);",
    "    if (!fs.existsSync('b-started.flag')) { console.error('B never started'); process.exit(1); }",
    "    console.log('A_EXITING_FIRST');",
    "  }",
    "}, 50);",
  ].join('\n'));

  // Sandbox B waits for A to start, announces itself, then waits for host to confirm A exited
  // before verifying .git/.g0dc0d3/.claude protections AND workspace writeability still hold!
  await writeFile(path.join(ws, 'sandbox-b.cjs'), [
    "const fs = require('node:fs'), assert = require('node:assert/strict');",
    "const denied = e => ['EPERM', 'EACCES', 'ENOENT'].includes(e.code);",
    "fs.writeFileSync('b-started.flag', '1');",
    "const deadline = Date.now() + 15000;",
    "const timer = setInterval(() => {",
    "  if (fs.existsSync('a-exited.flag') || Date.now() > deadline) {",
    "    clearInterval(timer);",
    "    if (!fs.existsSync('a-exited.flag')) { console.error('A never exited'); process.exit(1); }",
    "    assert.throws(() => fs.readFileSync('.git/HEAD'), denied);",
    "    assert.throws(() => fs.writeFileSync('.git/HEAD', 'pwn'), denied);",
    "    assert.throws(() => fs.writeFileSync('.g0dc0d3/pwn.txt', 'pwn'), denied);",
    "    assert.equal(JSON.parse(fs.readFileSync('.claude/settings.json', 'utf8')).ok, true);",
    "    assert.throws(() => fs.writeFileSync('.claude/pwn.txt', 'pwn'), denied);",
    "    fs.writeFileSync('after-a-exited.txt', 'still-writable');",
    "    console.log('B_VERIFIED_AFTER_A');",
    "  }",
    "}, 50);",
  ].join('\n'));

  const runA = runCommand(
    { workspace: ws, execution: { enabled: true, network: false, timeoutMs: 20000 } },
    { command: 'node sandbox-a.cjs' }
  );

  // Wait for Sandbox A to be live inside AppContainer before starting Sandbox B
  const startDeadline = Date.now() + 10000;
  while (Date.now() < startDeadline && !existsSync(path.join(ws, 'a-started.flag'))) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(existsSync(path.join(ws, 'a-started.flag')), true, 'Sandbox A should start first');

  const runB = runCommand(
    { workspace: ws, execution: { enabled: true, network: false, timeoutMs: 20000 } },
    { command: 'node sandbox-b.cjs' }
  );

  const resA = await runA;
  assert.equal(resA.exitCode, 0, resA.stderr);
  assert.match(resA.stdout, /A_EXITING_FIRST/);

  // Placeholder .g0dc0d3 must STILL exist while Sandbox B is running!
  assert.equal(existsSync(path.join(ws, '.g0dc0d3')), true, 'placeholder must remain while concurrent Sandbox B runs');
  await writeFile(path.join(ws, 'a-exited.flag'), '1');

  const resB = await runB;
  assert.equal(resB.exitCode, 0, resB.stderr);
  assert.match(resB.stdout, /B_VERIFIED_AFTER_A/);
  assert.equal(await readFile(path.join(ws, 'after-a-exited.txt'), 'utf8'), 'still-writable');

  // Once the last sandbox (B) exits, the placeholder created by A must be cleanly removed.
  assert.equal(existsSync(path.join(ws, '.g0dc0d3')), false, 'placeholder must be deleted after last concurrent sandbox exits');

  // Verify prebuilt helper reuse via matching .sha256 stamp if built in native/windows/bin
  const prebuiltExe = path.join(REPO_ROOT, 'native', 'windows', 'bin', 'g0d-win-sandbox.exe');
  if (existsSync(`${prebuiltExe}.sha256`)) {
    const resolvedHelper = await ensureWinSandboxHelper();
    assert.equal(pathsEqual(resolvedHelper, prebuiltExe), true, `expected prebuilt helper reuse, got ${resolvedHelper}`);
  }
});

test('Windows killProcessTree terminates a live parent+child tree promptly', onlyWindows, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000); console.log("READY");'], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not become ready')), 5000);
    child.stdout.on('data', chunk => {
      if (String(chunk).includes('READY')) { clearTimeout(timer); resolve(undefined); }
    });
    child.once('exit', () => { clearTimeout(timer); resolve(undefined); });
  });
  const exited = new Promise(resolve => child.once('exit', () => resolve(true)));
  killProcessTree(child.pid, 'SIGKILL');
  const done = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(false), 5000))]);
  assert.equal(done, true, 'killProcessTree must terminate the spawned child promptly');
});
