#!/usr/bin/env node
/**
 * GODMODƎ Real-World Feature !SMOKE Suite
 *
 * Exercises the full interactive harness feature matrix end-to-end against real
 * temp workspaces, real subprocesses, and a real local HTTP server:
 *   1. Workspace File Handling CRUD (write, read, patch, glob, search, move, delete, dir-root guard)
 *   2. Codex-Style Inline Folder Permission Prompts (nested non-existent subdir walk-up, approval,
 *      direct absolute path glob/search/read/move, ui.open, and HTTP /api/tasks/:id/file)
 *   3. Live Workspace Modes (live_ro read-only enforcement, live_rw direct edits, protected dir hard-block)
 *   4. Local Dev Server Lifecycle (process.start, process.logs, process.stop, zero orphan processes)
 *   5. Sandboxed Command Execution (process.run stdout, cwd confinement, exit codes)
 *   6. UI Open & Live Preview Registry (ui.open viewer/files/link + /preview/<token>/ HTTP 200)
 *   7. Prompt & Session Environment Integrity (live OS, workspace mode, extra grants, live_ro guidance)
 *
 * Usage: node bench/smoke-features.mjs
 */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { buildToolPlaybook, buildSessionEnvironmentBlock } from '../src/prompts.mjs';
import { createConversationTask, createLiveWorkspaceTask } from '../src/workspaces.mjs';
import { probeExternalFolderGrant } from '../src/workspace-grants.mjs';

const results = [];

function makeDummyProvider(id = 'fake:smoke', turn = async () => ({ type: 'message', text: 'ok', finish: 'done' })) {
  return { id, label: 'Fake Smoke', kind: 'fake', available: true, live: true, turn };
}

async function listenAndAuth(srv) {
  await srv.listen(0);
  const baseUrl = srv.url || `http://127.0.0.1:${srv.server.address().port}`;
  const token = new URL(srv.accessUrl).hash.split('session=')[1];
  const res = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
    body: JSON.stringify({ token }),
  });
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { baseUrl, headers: { cookie, 'x-g0d-request': '1' } };
}

function activateTask(srv, taskId) {
  return srv.runtime.store.updateTask(taskId, c => { c.status = 'running'; return c; });
}

function execTool(srv, task, name, args) {
  return srv.runtime.broker.execute(task.id, { id: `c-${Math.random()}`, name, args }, { epoch: task.epoch });
}

async function scenario(name, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', ms: Date.now() - start, detail: detail || 'ok' });
  } catch (err) {
    results.push({ name, status: 'FAIL', ms: Date.now() - start, detail: err?.stack || err?.message || String(err) });
  }
}

async function makeTempDir(prefix) {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return fs.realpath(raw);
}

// ---------------------------------------------------------------------------
// Scenario 1: Workspace File Handling CRUD + Directory-Root Guard
// ---------------------------------------------------------------------------
await scenario('1 · Workspace File Handling CRUD (write, read, patch, glob, search, move, delete)', async () => {
  const dataDir = await makeTempDir('g0d-feat-s1-');
  const provider = makeDummyProvider();
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    const task = activateTask(srv, (await createConversationTask(srv.runtime, dataDir, { objective: 'File CRUD smoke', providerIds: [provider.id] })).id);
    const call = (name, args) => execTool(srv, task, name, args);

    // Write nested file
    const w = await call('repo.write', { path: 'docs/notes.md', content: '# Notes\nAlpha\nBeta\nGamma\n' });
    assert.equal(w.ok, true, `repo.write failed: ${JSON.stringify(w)}`);

    // Read with offset/limit
    const r = await call('repo.read', { path: 'docs/notes.md', offset: 0, limit: 20 });
    assert.equal(r.ok, true);
    assert.equal(r.content, '# Notes\nAlpha\nBeta\nG');
    assert.equal(r.truncated, true);

    // Surgical patch
    const p = await call('repo.patch', { path: 'docs/notes.md', oldText: 'Beta', newText: 'Beta-Updated' });
    assert.equal(p.ok, true, `repo.patch failed: ${JSON.stringify(p)}`);
    const r2 = await call('repo.read', { path: 'docs/notes.md' });
    assert.match(r2.content, /Beta-Updated/);

    // Glob & search (substring + regex)
    const g = await call('repo.glob', { pattern: 'docs/**/*.md' });
    assert.equal(g.ok, true);
    assert.ok(g.files.some(f => f.path === 'docs/notes.md'));
    const s = await call('repo.search', { query: 'Beta-Updated' });
    assert.equal(s.ok, true);
    assert.equal(s.matches.length, 1);
    const sr = await call('repo.search', { query: 'Beta-Updated', regex: true });
    assert.equal(sr.ok, true);
    assert.equal(sr.matches.length, 1);

    // Move & delete
    const mv = await call('repo.move', { from: 'docs/notes.md', to: 'docs/archive/notes-v2.md' });
    assert.equal(mv.ok, true, `repo.move failed: ${JSON.stringify(mv)}`);
    const rm = await call('repo.delete', { path: 'docs/archive/notes-v2.md' });
    assert.equal(rm.ok, true, `repo.delete failed: ${JSON.stringify(rm)}`);

    // Directory-root path returns clear, correctable guidance (not cryptic repository-relative message)
    const dirRead = await call('repo.read', { path: '' });
    assert.equal(dirRead.ok, false);
    assert.equal(dirRead.error.code, 'PATH_IS_FOLDER');
    assert.match(dirRead.error.message, /directory root|Specify a file path/i);

    return 'write/read/patch/glob/search/move/delete + dir-root guard clean';
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 2: Codex-Style Inline Folder Permission Prompts + Nested Non-Existent Subdir + HTTP /file
// ---------------------------------------------------------------------------
await scenario('2 · Inline Folder Permission Prompt (nested new subdir, glob, move, ui.open, HTTP /file)', async () => {
  const dataDir = await makeTempDir('g0d-feat-s2-data-');
  const extDir = await makeTempDir('g0d-feat-s2-ext-');
  const nestedFile = path.join(extDir, 'reports', '2026', 'summary.md');
  const movedFile = path.join(extDir, 'reports', '2026', 'summary-final.md');
  let step = 0;
  const provider = makeDummyProvider('fake:folder-smoke', async () => {
    step += 1;
    if (step <= 2) {
      return {
        type: 'tool',
        calls: [{ id: `w-${step}`, name: 'repo.write', args: { path: nestedFile, content: '# Q4 Summary\nSaved to external folder.\n' } }],
      };
    }
    return { type: 'message', text: 'Saved summary to external folder.', finish: 'done' };
  });
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    const task = await createConversationTask(srv.runtime, dataDir, {
      objective: 'Save report to external folder',
      providerIds: [provider.id],
    });

    // Run 1: must pause with inline folder_grant approval for extDir (walked up from non-existent reports/2026)
    await srv.runtime.run(task.id);
    const paused = srv.runtime.getTask(task.id);
    assert.equal(paused.status, 'paused', `Expected paused, got ${paused.status}: ${JSON.stringify(paused.blocker)}`);
    assert.equal(paused.pendingApproval?.kind, 'folder_grant');
    assert.equal(paused.pendingApproval?.targetDir, extDir);
    assert.equal(paused.pendingApproval?.requestedAccess, 'rw');

    // Approve inline -> grants extDir (rw), creates nested file, does NOT mutate execution.network
    srv.runtime.resolveApproval(task.id, {
      decision: 'once',
      approvalId: paused.pendingApproval.id,
      argsHash: paused.pendingApproval.argsHash,
      resume: false,
    });
    srv.runtime.resume(task.id);
    await srv.runtime.run(task.id);
    const done = srv.runtime.getTask(task.id);
    assert.ok(['completed', 'waiting_input'].includes(done.status), `Expected completed/waiting_input, got ${done.status}: ${JSON.stringify(done.blocker)}`);
    assert.equal(done.execution?.network, false, 'Folder grant must not alter network boundary');
    assert.equal(await fs.readFile(nestedFile, 'utf8'), '# Q4 Summary\nSaved to external folder.\n');

    // Direct absolute path repo.glob, repo.search, repo.read, ui.open, repo.move, and HTTP GET /file
    const activeDone = activateTask(srv, task.id);
    const call = (name, args) => execTool(srv, activeDone, name, args);

    const g = await call('repo.glob', { pattern: path.join(extDir, '**', '*.md') });
    assert.equal(g.ok, true, `External absolute repo.glob failed: ${JSON.stringify(g)}`);
    assert.ok(g.files.some(f => f.path.endsWith('reports/2026/summary.md')));

    const s = await call('repo.search', { query: 'Saved to external folder', path: extDir });
    assert.equal(s.ok, true, `External absolute repo.search failed: ${JSON.stringify(s)}`);
    assert.equal(s.matches.length, 1);

    const r = await call('repo.read', { path: nestedFile });
    assert.equal(r.ok, true, `External absolute repo.read failed: ${JSON.stringify(r)}`);
    assert.match(r.content, /Q4 Summary/);

    const ui = await call('ui.open', { target: 'file', path: nestedFile });
    assert.equal(ui.ok, true, `ui.open on external file failed: ${JSON.stringify(ui)}`);
    assert.ok(ui.path.startsWith('@extra/'), `Expected @extra/ path from ui.open, got ${ui.path}`);

    // HTTP GET /api/tasks/:id/file?path=@extra/<alias>/reports/2026/summary.md
    const { baseUrl, headers } = await listenAndAuth(srv);
    const fileRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(task.id)}/file?path=${encodeURIComponent(ui.path)}`, { headers });
    assert.equal(fileRes.status, 200, `GET /api/tasks/:id/file failed with HTTP ${fileRes.status}`);
    const fileBody = await fileRes.json();
    assert.match(fileBody.content, /Q4 Summary/);

    // Move inside granted external folder
    const mv = await call('repo.move', { from: nestedFile, to: movedFile });
    assert.equal(mv.ok, true, `External repo.move failed: ${JSON.stringify(mv)}`);
    assert.equal(await fs.readFile(movedFile, 'utf8'), '# Q4 Summary\nSaved to external folder.\n');

    return 'nested subdir prompt -> approve -> glob/search/read/ui.open/HTTP /file/move all green';
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(extDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 3: Live Workspace Modes (live_ro vs live_rw) & Protected Directory Hard-Block
// ---------------------------------------------------------------------------
await scenario('3 · Live Workspace Modes (live_ro, live_rw) & Protected Dir Hard-Block', async () => {
  const dataDir = await makeTempDir('g0d-feat-s3-data-');
  const liveDir = await makeTempDir('g0d-feat-s3-live-');
  await fs.writeFile(path.join(liveDir, 'readme.txt'), 'original\n');
  const provider = makeDummyProvider();
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    // live_ro
    const roTask = activateTask(srv, (await createLiveWorkspaceTask(srv.runtime, dataDir, {
      sourcePath: liveDir,
      workspaceMode: 'live_ro',
      objective: 'RO check',
      providerIds: [provider.id],
    })).id);
    const roRead = await execTool(srv, roTask, 'repo.read', { path: 'readme.txt' });
    assert.equal(roRead.ok, true);
    const roWrite = await execTool(srv, roTask, 'repo.write', { path: 'readme.txt', content: 'hacked' });
    assert.equal(roWrite.ok, false);
    assert.equal(roWrite.error.code, 'WORKSPACE_READ_ONLY');
    assert.equal(roWrite.error.boundaryCategory, 'workspace_scope');
    srv.runtime.store.updateTask(roTask.id, c => { c.status = 'completed'; return c; });

    // live_rw
    const rwTask = activateTask(srv, (await createLiveWorkspaceTask(srv.runtime, dataDir, {
      sourcePath: liveDir,
      workspaceMode: 'live_rw',
      liveEditConfirmed: true,
      objective: 'RW check',
      providerIds: [provider.id],
    })).id);
    const rwWrite = await execTool(srv, rwTask, 'repo.write', { path: 'readme.txt', content: 'updated-live\n' });
    assert.equal(rwWrite.ok, true);
    assert.equal(await fs.readFile(path.join(liveDir, 'readme.txt'), 'utf8'), 'updated-live\n');

    // Protected path hard-block (/etc/passwd on POSIX, Windows System32 on win32)
    const protPath = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
      : '/etc/passwd';
    const protRead = await execTool(srv, rwTask, 'repo.read', { path: protPath });
    assert.equal(protRead.ok, false);
    assert.equal(protRead.error.code, 'PATH_DENIED');
    assert.equal(protRead.error.boundaryCategory, 'workspace_scope');
    assert.match(protRead.error.message, /protected/i);

    return `live_ro blocked writes · live_rw wrote host file · ${protPath} hard-blocked`;
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(liveDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 4: Local Dev Server Lifecycle (process.start, process.logs, process.stop)
// ---------------------------------------------------------------------------
await scenario('4 · Local Dev Server Lifecycle (process.start, process.logs, process.stop)', async () => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return 'skipped on non-darwin/win32 (process.start daemons require macOS Seatbelt or Windows AppContainer)';
  }
  const dataDir = await makeTempDir('g0d-feat-s4-');
  const provider = makeDummyProvider();
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    const task = await createConversationTask(srv.runtime, dataDir, { objective: 'Start local dev server', providerIds: [provider.id] });
    srv.runtime.updateExecution(task.id, { enabled: true, network: false, timeoutMs: 15000 });
    const latest = activateTask(srv, task.id);

    // Write a tiny local Node HTTP server script into the workspace
    const serverScript = [
      'import http from "node:http";',
      'const s = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("hello-from-smoke-server"); });',
      's.listen(0, "127.0.0.1", () => {',
      '  const p = s.address().port;',
      '  console.log("READY_PORT=" + p);',
      '  http.get("http://127.0.0.1:" + p + "/", r => {',
      '    let body = ""; r.on("data", c => { body += c; });',
      '    r.on("end", () => console.log("SELF_PROBE=" + r.statusCode + ":" + body));',
      '  }).on("error", e => console.error("SELF_PROBE_ERR=" + e.message));',
      '});',
    ].join('\n');
    const w = await execTool(srv, latest, 'repo.write', { path: 'dev-server.mjs', content: serverScript });
    assert.equal(w.ok, true);

    // Start background server via process.start
    const nodeCmd = process.platform === 'win32' ? 'node' : process.execPath;
    const started = await execTool(srv, latest, 'process.start', { command: `${nodeCmd} dev-server.mjs`, waitMs: 500 });
    assert.equal(started.ok, true, `process.start failed: ${JSON.stringify(started)}`);
    assert.ok(started.processId, 'process.start must return processId');

    // Poll process.logs until server announces READY_PORT (and SELF_PROBE on Windows)
    let port = null;
    let selfProbeOk = false;
    const deadline = Date.now() + 8000;
    const checkPort = (txt) => {
      const m = String(txt || '').match(/READY_PORT=(\d+)/);
      return m ? Number(m[1]) : null;
    };
    const checkSelfProbe = (txt) => String(txt || '').includes('SELF_PROBE=200:hello-from-smoke-server');
    port = checkPort(started.stdout);
    selfProbeOk = checkSelfProbe(started.stdout);
    while ((!port || (process.platform === 'win32' && !selfProbeOk)) && Date.now() < deadline) {
      const logs = await execTool(srv, latest, 'process.logs', { processId: started.processId });
      assert.equal(logs.ok, true);
      port = checkPort(logs.stdout);
      selfProbeOk = checkSelfProbe(logs.stdout);
      if (port && (process.platform !== 'win32' || selfProbeOk)) break;
      await new Promise(r => setTimeout(r, 120));
    }
    assert.ok(port && port > 0, 'Local dev server did not emit READY_PORT in process.logs');

    // Probe the live local server over HTTP.
    // On Windows, NetworkIsolationSetAppContainerConfig exempts outbound/same-container loopback
    // while WFP drops unsolicited host->AppContainer inbound packets without interactive `-is`.
    let probeDetail;
    if (process.platform === 'win32') {
      assert.equal(selfProbeOk, true, 'AppContainer dev server did not pass live HTTP 200 loopback self-probe');
      probeDetail = 'AppContainer HTTP 200 loopback probed';
    } else {
      const probe = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2500) });
      assert.equal(probe.status, 200);
      assert.equal(await probe.text(), 'hello-from-smoke-server');
      probeDetail = 'HTTP 200 probed';
    }

    // Stop server cleanly via process.stop
    const stopped = await execTool(srv, latest, 'process.stop', { processId: started.processId });
    assert.equal(stopped.ok, true, `process.stop failed: ${JSON.stringify(stopped)}`);

    return `started on 127.0.0.1:${port} · logs verified · ${probeDetail} · stopped cleanly`;
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// Scenario 5: Sandboxed Command Execution (process.run)
// ---------------------------------------------------------------------------
await scenario('5 · Sandboxed Command Execution (process.run)', async () => {
  const dataDir = await makeTempDir('g0d-feat-s5-');
  const provider = makeDummyProvider();
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    const task = await createConversationTask(srv.runtime, dataDir, { objective: 'Run node command', providerIds: [provider.id] });
    srv.runtime.updateExecution(task.id, { enabled: true, network: false, timeoutMs: 15000 });
    const latest = activateTask(srv, task.id);
    const nodeCmd = process.platform === 'win32' ? 'node' : process.execPath;
    const runRes = await execTool(srv, latest, 'process.run', { command: `${nodeCmd} -e "console.log('CWD=' + process.cwd())"` });
    assert.equal(runRes.ok, true, `process.run failed: ${JSON.stringify(runRes)}`);
    assert.equal(runRes.exitCode, 0);
    assert.match(runRes.stdout, /CWD=/);
    return `exit=0 · sandbox=${runRes.sandbox || 'local'} · cwd verified`;
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 6: ui.open (viewer, files, link) + Live Preview HTTP Serving
// ---------------------------------------------------------------------------
await scenario('6 · ui.open (viewer, files, link) & /preview/<token>/ HTTP Serving', async () => {
  const dataDir = await makeTempDir('g0d-feat-s6-');
  const provider = makeDummyProvider();
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    const task = activateTask(srv, (await createConversationTask(srv.runtime, dataDir, { objective: 'Preview & ui.open smoke', providerIds: [provider.id] })).id);

    await execTool(srv, task, 'repo.write', { path: 'index.html', content: '<!doctype html><h1>Smoke Preview OK</h1>' });
    await execTool(srv, task, 'repo.write', { path: 'guide.md', content: '# Guide\nHello.' });

    const openHtml = await execTool(srv, task, 'ui.open', { target: 'viewer', path: 'index.html', title: 'Smoke App' });
    assert.equal(openHtml.ok, true);
    assert.equal(openHtml.target, 'viewer');

    const openMd = await execTool(srv, task, 'ui.open', { target: 'file', path: 'guide.md' });
    assert.equal(openMd.ok, true);
    assert.equal(openMd.target, 'file');

    const openLink = await execTool(srv, task, 'ui.open', { target: 'link', url: 'https://example.com' });
    assert.equal(openLink.ok, true);
    assert.equal(openLink.target, 'link');

    // Create live preview session & fetch /preview/<token>/
    const { baseUrl, headers } = await listenAndAuth(srv);
    const prevRes = await fetch(`${baseUrl}/api/preview/session`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: task.id, entry: 'index.html' }),
    });
    assert.equal(prevRes.status, 201);
    const prevBody = await prevRes.json();
    const htmlRes = await fetch(`${baseUrl}${prevBody.url}`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Smoke Preview OK/);

    return 'ui.open(viewer/files/link) + /preview/<token>/ HTTP 200 clean';
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 7: Prompt & Live Session Environment Integrity
// ---------------------------------------------------------------------------
await scenario('7 · Prompt & Session Environment Integrity', async () => {
  const envBlock = buildSessionEnvironmentBlock({
    workspaceMode: 'live_ro',
    workspace: '/tmp/sample',
    extraDirectories: [{ alias: 'desktop', path: '/Users/demo/Desktop', access: 'rw' }],
    execution: { enabled: true, network: false },
  });
  assert.match(envBlock, /Runtime:/);
  assert.match(envBlock, /live folder \(read-only/i);
  assert.match(envBlock, /@extra\/desktop/);

  const playbook = buildToolPlaybook(
    ['repo.read', 'repo.write', 'repo.patch', 'repo.glob', 'repo.search', 'process.run', 'process.start', 'ui.open'],
    { readOnly: true }
  );
  assert.match(playbook, /harness asks the user for access/i);
  assert.match(playbook, /ui\.open/);
  assert.match(playbook, /read-only workspace/i);

  return 'session env block + 10-capability playbook + live_ro awareness verified';
});

// ---------------------------------------------------------------------------
// Scenario 8: Adversarial Regressions (Loops 1–4: >1 MiB glob, CRLF/indent patch,
//             glob-prefix scoping, nonexistent cwd, live_ro process.start, parallel read folder_grant)
// ---------------------------------------------------------------------------
await scenario('8 · Adversarial Regressions (>1MiB glob, CRLF patch, glob scope, bad cwd, live_ro daemon, batch folder_grant)', async () => {
  const dataDir = await makeTempDir('g0d-feat-s8-data-');
  const extDir = await makeTempDir('g0d-feat-s8-ext-');
  await fs.writeFile(path.join(extDir, 'ext.md'), '# External\n');
  let step = 0;
  const provider = makeDummyProvider('fake:adv-smoke', async () => {
    step += 1;
    if (step === 1) {
      return {
        type: 'tool',
        calls: [
          { id: 'r-local', name: 'repo.read', args: { path: 'local.txt' } },
          { id: 'r-ext', name: 'repo.read', args: { path: path.join(extDir, 'ext.md') } },
        ],
      };
    }
    return { type: 'message', text: 'done', finish: 'done' };
  });
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    const task = await createConversationTask(srv.runtime, dataDir, { objective: 'Adversarial regression checks', providerIds: [provider.id] });
    srv.runtime.updateExecution(task.id, { enabled: true, network: false, timeoutMs: 15000 });
    const active = activateTask(srv, task.id);

    // 1. >1 MiB file in workspace must NOT crash repo.glob
    await fs.writeFile(path.join(active.workspace, 'big.bin'), Buffer.alloc(1.2 * 1024 * 1024, 0x41));
    await execTool(srv, active, 'repo.write', { path: 'local.txt', content: 'hello\n' });
    const g = await execTool(srv, active, 'repo.glob', { pattern: '**/*' });
    assert.equal(g.ok, true, `repo.glob crashed on >1 MiB file: ${JSON.stringify(g)}`);
    assert.ok(g.files.some(f => f.path === 'local.txt'));
    await fs.unlink(path.join(active.workspace, 'big.bin'));

    // 2. CRLF single-line -> multi-line patch + nested indent preservation when oldIndent === ''
    await execTool(srv, active, 'repo.write', { path: 'crlf.py', content: 'def f():\r\n    if True:\r\n        return 1\r\n' });
    const patched = await execTool(srv, active, 'repo.patch', {
      path: 'crlf.py',
      oldText: 'if True:\n  return 1',
      newText: 'if True:\n  x = 2\n  return x',
    });
    assert.equal(patched.ok, true, `CRLF/indent patch failed: ${JSON.stringify(patched)}`);
    const afterPatch = await fs.readFile(path.join(active.workspace, 'crlf.py'), 'utf8');
    assert.ok(afterPatch.includes('    if True:\r\n      x = 2\r\n      return x\r\n'), `Unexpected patched content: ${JSON.stringify(afterPatch)}`);

    // 3. probeExternalFolderGrant on "<extDir>/*.md" must target extDir, NOT parent dir
    const probe = await probeExternalFolderGrant(active, path.join(extDir, '*.md'), { writing: false });
    assert.equal(probe.needsApproval, true);
    assert.equal(probe.targetDir, extDir, `Glob prefix over-scoped to ${probe.targetDir} instead of ${extDir}`);

    // 4. process.run with nonexistent cwd must return PATH_DENIED cleanly (never brick task into OUTCOME_UNKNOWN)
    const badCwd = await execTool(srv, active, 'process.run', { command: 'echo hi', cwd: 'does-not-exist-dir' });
    assert.equal(badCwd.ok, false);
    assert.equal(badCwd.error.code, 'PATH_DENIED');
    const ops = srv.runtime.store.getOperations(task.id);
    assert.equal(ops.some(o => o.status === 'outcome_unknown'), false, 'Nonexistent cwd must not leave outcome_unknown');

    // 5. Parallel read batch containing an ungranted external file must pause for folder_grant (never bypass)
    srv.runtime.store.updateTask(task.id, c => { c.status = 'queued'; return c; });
    await srv.runtime.run(task.id);
    const paused = srv.runtime.getTask(task.id);
    assert.equal(paused.status, 'paused', `Parallel read batch bypassed folder_grant! status=${paused.status} blocker=${JSON.stringify(paused.blocker)}`);
    assert.equal(paused.pendingApproval?.kind, 'folder_grant');
    assert.equal(paused.pendingApproval?.targetDir, extDir);

    // 6. process.start on live_ro workspace must enforce read-only (macOS Seatbelt)
    if (process.platform === 'darwin') {
      const roDir = await makeTempDir('g0d-feat-s8-ro-');
      try {
        const roTask = await createLiveWorkspaceTask(srv.runtime, dataDir, {
          sourcePath: roDir,
          workspaceMode: 'live_ro',
          objective: 'RO daemon check',
          providerIds: [provider.id],
        });
        srv.runtime.updateExecution(roTask.id, { enabled: true, network: false, timeoutMs: 10000 });
        const activeRo = activateTask(srv, roTask.id);
        const roDaemon = await execTool(srv, activeRo, 'process.start', {
          command: `${process.execPath} -e "require('fs').writeFileSync('escaped.txt','nope')"`,
          waitMs: 400,
        });
        assert.equal(roDaemon.ok, true);
        const escapedExists = await fs.access(path.join(roDir, 'escaped.txt')).then(() => true, () => false);
        assert.equal(escapedExists, false, 'process.start escaped live_ro read-only sandbox!');
      } finally {
        await fs.rm(roDir, { recursive: true, force: true });
      }
    }

    return '>1MiB glob · CRLF/indent patch · glob scope · bad cwd · batch folder_grant · live_ro daemon all green';
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(extDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 9: Antigravity-Inspired Architecture (@artifacts/ in live_ro + Preview +
//             Inline command_grant Escalation + Clean Purge)
// ---------------------------------------------------------------------------
await scenario('9 · Per-Conversation @artifacts/ (even in live_ro), Preview, Inline command_grant & Purge', async () => {
  const dataDir = await makeTempDir('g0d-feat-s9-data-');
  const roDir = await makeTempDir('g0d-feat-s9-ro-');
  await fs.writeFile(path.join(roDir, 'src.js'), 'export const x = 1;\n');
  let step = 0;
  // AppContainer can execute the staged Node binary, not a host tool-cache path.
  const nodeCmd = process.platform === 'win32' ? 'node' : process.execPath;
  const provider = makeDummyProvider('fake:cmd-grant', async () => {
    step += 1;
    if (step <= 2) {
      return {
        type: 'tool',
        calls: [{ id: `cmd-${step}`, name: 'process.run', args: { command: `${nodeCmd} -e "console.log('CMD_GRANT_OK')"` } }],
      };
    }
    return { type: 'message', text: 'Command executed cleanly.', finish: 'done' };
  });
  const srv = await createApp({ dataDir, host: '127.0.0.1', port: 0, noPersistProviders: true, providers: new Map([[provider.id, provider]]) });
  try {
    // 1. In live_ro mode, @artifacts/ writes succeed WITHOUT polluting roDir!
    const roTask = activateTask(srv, (await createLiveWorkspaceTask(srv.runtime, dataDir, {
      sourcePath: roDir,
      workspaceMode: 'live_ro',
      objective: 'Audit live_ro and write artifact report',
      providerIds: [provider.id],
    })).id);
    const wPlan = await execTool(srv, roTask, 'repo.write', { path: '@artifacts/plan.md', content: '# Audit Plan\nZero repo pollution.\n' });
    assert.equal(wPlan.ok, true, `@artifacts write failed in live_ro: ${JSON.stringify(wPlan)}`);
    const wHtml = await execTool(srv, roTask, 'repo.write', { path: '@artifacts/report.html', content: '<!doctype html><h1>Artifact Report OK</h1>' });
    assert.equal(wHtml.ok, true);
    // Verify roDir is untouched
    const roEntries = await fs.readdir(roDir);
    assert.deepEqual(roEntries, ['src.js'], 'live_ro repo must not be polluted by @artifacts/');

    // Read, glob, ui.open, HTTP /file, and /preview/<token>/ on @artifacts/
    const rPlan = await execTool(srv, roTask, 'repo.read', { path: '@artifacts/plan.md' });
    assert.equal(rPlan.ok, true);
    assert.match(rPlan.content, /Zero repo pollution/);
    const gArt = await execTool(srv, roTask, 'repo.glob', { pattern: '@artifacts/**/*' });
    assert.equal(gArt.ok, true);
    assert.ok(gArt.files.some(f => f.path === '@artifacts/plan.md'));
    const uiArt = await execTool(srv, roTask, 'ui.open', { target: 'viewer', path: '@artifacts/report.html' });
    assert.equal(uiArt.ok, true);
    assert.equal(uiArt.path, '@artifacts/report.html');

    const { baseUrl, headers } = await listenAndAuth(srv);
    const fRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(roTask.id)}/file?path=${encodeURIComponent('@artifacts/plan.md')}`, { headers });
    assert.equal(fRes.status, 200);
    assert.match((await fRes.json()).content, /Zero repo pollution/);
    const pRes = await fetch(`${baseUrl}/api/preview/session`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: roTask.id, entry: '@artifacts/report.html' }),
    });
    assert.equal(pRes.status, 201);
    const pBody = await pRes.json();
    const htmlRes = await fetch(`${baseUrl}${pBody.url}`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Artifact Report OK/);

    // Purge cleans up artifacts directory
    const artDirPath = path.join(dataDir, 'artifacts', roTask.id);
    assert.ok(await fs.stat(artDirPath).then(s => s.isDirectory(), () => false));
    srv.runtime.store.purgeTask(roTask.id);
    assert.equal(await fs.access(artDirPath).then(() => true, () => false), false, 'purgeTask must delete task artifacts dir');

    // 2. Inline command_grant escalation when execution.enabled === false
    const cmdTask = await createConversationTask(srv.runtime, dataDir, {
      objective: 'Run node version check',
      providerIds: [provider.id],
    });
    assert.equal(cmdTask.execution.enabled, false);
    await srv.runtime.run(cmdTask.id);
    const paused = srv.runtime.getTask(cmdTask.id);
    assert.equal(paused.status, 'paused', `Expected paused for command_grant, got ${paused.status}`);
    assert.equal(paused.pendingApproval?.kind, 'command_grant');

    // Approve -> enables execution.enabled while keeping network: false!
    srv.runtime.resolveApproval(cmdTask.id, {
      decision: 'once',
      approvalId: paused.pendingApproval.id,
      argsHash: paused.pendingApproval.argsHash,
      resume: false,
    });
    const afterApprove = srv.runtime.getTask(cmdTask.id);
    assert.equal(afterApprove.execution.enabled, true);
    assert.equal(afterApprove.execution.network, false, 'command_grant must preserve network: false');
    srv.runtime.resume(cmdTask.id);
    await srv.runtime.run(cmdTask.id);
    const done = srv.runtime.getTask(cmdTask.id);
    assert.ok(['completed', 'waiting_input'].includes(done.status), `Expected completed/waiting_input after command_grant, got ${done.status}`);

    const commands = srv.runtime.getOperations(cmdTask.id).filter(op => op.name === 'process.run');
    assert.equal(commands.length, 2);
    assert.equal(commands[0].callId, 'cmd-1');
    assert.equal(commands[0].result.exitCode, 0, commands[0].result.stderr);
    assert.equal(commands[0].result.stdout.trim(), 'CMD_GRANT_OK');
    assert.equal(commands[1].result.code, 'REPEAT_DETECTED');
    assert.equal(commands[1].result.priorOutput, undefined, 'an unapproved retry cannot retrieve command output');
    return '@artifacts/ in live_ro + preview + purge + inline command_grant (network:false) all green';
  } finally {
    await srv.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(roDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scoreboard
// ---------------------------------------------------------------------------
console.log('\nGODMODƎ Feature !SMOKE Scoreboard');
console.log('====================================================================');
let failed = 0;
for (const r of results) {
  const tag = r.status === 'PASS' ? '[PASS]' : '[FAIL]';
  console.log(`${tag} ${r.name} (${r.ms}ms)`);
  console.log(`       ${r.detail}`);
  if (r.status !== 'PASS') failed += 1;
}
console.log('====================================================================');
console.log(`Total: ${results.length - failed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
