import { readAppBundleJs, readWorkspaceBundleCss } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createApp } from '../src/server.mjs';
import { createImportedTask } from '../src/workspaces.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('pass19 (!debug): static & CSS regression guards across unified workspace, thinking box, context menu, and polling', async () => {
  const [indexHtml, appJs, settingsJs, wsCss, serverMjs] = await Promise.all([
    fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'),
    readAppBundleJs(),
    fs.readFile(path.join(ROOT, 'public/settings.js'), 'utf8'),
    readWorkspaceBundleCss(),
    fs.readFile(path.join(ROOT, 'src/server.mjs'), 'utf8'),
  ]);

  // 1) pendingProject cleared on newConversation() & startConversation()
  assert.ok(appJs.includes('function newConversation({ keepPendingProject = false, discard = false, deleted = null } = {})'), 'newConversation must clear pendingProject by default');
  assert.ok(appJs.includes("if (!keepPendingProject && pendingProject)"), 'newConversation must detach stale pendingProject');

  // 2) taskSummary includes codeWorkspace & draining; 304 crewSig includes sourceBusy
  assert.ok(serverMjs.includes('codeWorkspace:cw,draining'), 'taskSummary must include codeWorkspace and draining');
  assert.ok(serverMjs.includes('const sourceBusyNow = Boolean(runtime?.sourceChanges.busy(id));'), '304 crewSig must include sourceBusy');
  assert.ok(appJs.includes(':${curTask.sourceBusy ? 1 : 0}`'), 'client sinceCrew must match server sourceBusy');

  // 3) Command palette click stops immediate propagation so popovers stay open
  assert.ok(appJs.includes('event.stopPropagation(); event.stopImmediatePropagation(); runCommand('), 'Command Palette click must call stopImmediatePropagation');

  // 4) Sidebar context menu fixed viewport positioning + upward flip + capture click-outside + poll guard
  assert.ok(wsCss.includes('.task-row-menu {\n  position: fixed;'), '.task-row-menu must use fixed viewport positioning');
  assert.match(wsCss, /\.task-list\s*\{[^}]*overflow-x:\s*hidden;/, '.task-list must suppress horizontal scrollbar');
  assert.ok(appJs.includes("if (!force && $('#task-list .task-row-menu:not(.hidden)')) return;"), 'renderTasks must not clobber open row menu on poll');
  assert.ok(appJs.includes('if (top + menuH > window.innerHeight - margin)'), 'openTaskRowMenu must flip upward near viewport bottom');

  // 5) Live thinking box: unrestricted vertical drag-resize, Light-theme ↓ Live contrast, live elapsed timer not killed by disconnectStream
  assert.ok(wsCss.includes('.thinking-body:not([style*="height"]) { max-height: 220px; }'), 'Thinking body must allow vertical drag-resize past 220px');
  assert.ok(wsCss.includes(':root[data-theme="light"] .thinking-follow-btn'), 'Light theme must style ↓ Live pill with readable contrast');
  assert.ok(appJs.includes('disconnectStream({ keepPlace: true });\n    streamTaskId = task.id;'), 'manageStream must disconnect before starting liveElapsedTimer');
  assert.ok(appJs.includes('streamTurnStartedAt = Date.now();\n    streamTextStartedAt = 0;\n    syncLiveElapsedTimer(isActive);'), 'liveElapsedTimer must start after disconnectStream');

  // 6) .terminal-live-block taskId scoping + fileJumpTarget cleanup + Save-as-Skill inline validation
  assert.ok(appJs.includes('live.dataset.taskId = task.id;'), '.terminal-live-block must be scoped by taskId');
  assert.ok(settingsJs.includes('el.dataset.taskId !== task?.id'), 'renderTaskSettings must purge foreign-task terminal-live-block');
  assert.ok(indexHtml.includes('<form id="save-skill-form" class="save-skill-form" novalidate>'), 'Save-as-Skill form must use inline validation');
  assert.ok(appJs.includes("Use lowercase letters, numbers, hyphens, or underscores"), 'Save-as-Skill must show inline error on invalid slug');
  assert.ok(!/\bstyle\s*=/i.test(indexHtml), 'index.html must maintain strict CSP (0 inline style=)');
});

test('pass19 (!debug): /api/state taskSummary includes codeWorkspace & draining and /api/tasks/:id 304 respects sourceBusy', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-p19-api-'));
  const repoDir = path.join(dir, 'repo');
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, 'a.js'), 'export const x = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

  const providers = new Map([
    ['ollama:p19', {
      id: 'ollama:p19',
      label: 'Qwen3 P19',
      kind: 'local',
      tier: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen3:latest',
      available: true,
      async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
    }],
  ]);
  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: false, providers, startScheduler: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const ws = path.join(dir, 'chat-ws');
    await fs.mkdir(ws, { recursive: true });
    const wtTask = await app.runtime.createTask({
      title: 'Worktree Chat',
      objective: 'Test worktree summary',
      workspace: ws,
      workspaceKind: 'conversation',
      providers: ['ollama:p19'],
      acceptance: { mode: 'owner' },
      execution: { enabled: false, network: false },
    });
    app.runtime.store.updateTask(wtTask.id, c => {
      c.codeWorkspace = { id: 'cw-1', repository: 'repo', branch: 'feat/test', root: repoDir };
      return c;
    });
    const proj = await createImportedTask(app.runtime, path.join(dir, 'data'), {
      title: 'Copy Proj',
      sourcePath: repoDir,
      objective: 'Inspect',
      providerIds: ['ollama:p19'],
    });

    const stateRes = await fetch(`${baseUrl}/api/state`).then(r => r.json());
    const foundWt = stateRes.tasks.find(t => t.id === wtTask.id);
    assert.ok(foundWt?.codeWorkspace && foundWt.codeWorkspace.repository === 'repo', 'taskSummary must expose codeWorkspace for Git Worktree filtering');
    assert.equal(typeof foundWt.draining, 'boolean', 'taskSummary must expose draining boolean');

    // Verify 304 crewSig includes sourceBusy bit (7-part signature)
    const d1 = await fetch(`${baseUrl}/api/tasks/${proj.id}`).then(r => r.json());
    const v = d1.task.version ?? 0;
    const seq = d1.task.eventSeq ?? 0;
    const ep = d1.task.epoch ?? 0;
    const match304 = await fetch(`${baseUrl}/api/tasks/${proj.id}?sinceVersion=${v}&sinceEventSeq=${seq}&sinceEpoch=${ep}&sinceCrew=0::0:0:0:0:0`);
    assert.equal(match304.status, 304, 'Matching 7-field sinceCrew (sourceBusy=0) must return 304');
    const mismatch200 = await fetch(`${baseUrl}/api/tasks/${proj.id}?sinceVersion=${v}&sinceEventSeq=${seq}&sinceEpoch=${ep}&sinceCrew=0::0:0:0:0:1`);
    assert.equal(mismatch200.status, 200, 'Differing sourceBusy bit in sinceCrew must return 200 instead of stale 304');
  } finally {
    await app.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
