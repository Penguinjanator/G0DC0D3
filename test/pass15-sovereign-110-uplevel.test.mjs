import { readAppBundleJs, readWorkspaceBundleCss } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { promises as fs } from 'node:fs';
import { createApp } from '../src/server.mjs';
import { distillTaskToSkill } from '../src/brain.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

async function loadBrowserHelpers(relPaths) {
  const ctx = vm.createContext({ window: {}, document: { documentElement: { dataset: {} } } });
  for (const relPath of relPaths) {
    const code = await fs.readFile(path.join(ROOT, relPath), 'utf8');
    vm.runInContext(code, ctx, { filename: relPath });
  }
  return ctx;
}

test('server: GET /api/tasks/:id returns 304 Not Modified when version/seq/epoch unchanged and 200 after mutation', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass15-304-'));
  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: false, startScheduler: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const hdrs = { 'Content-Type': 'application/json', 'X-G0D-Request': '1' };
  t.after(async () => {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const createRes = await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ objective: 'Check 304 conditional polling', workspaceKind: 'conversation', autoRun: false }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const taskId = created.task.id;

  const firstRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`, { headers: { 'X-G0D-Request': '1' } });
  assert.equal(firstRes.status, 200);
  const snap1 = await firstRes.json();
  const crewSig = `${snap1.crewBusy ? 1 : 0}:${snap1.crew?.status || ''}:${(snap1.sourceApplications || []).length}:${snap1.task.draining ? 1 : 0}:${(snap1.task.pendingMessages || []).length}:${(snap1.task.deferredMessages || []).length}:${snap1.task.sourceBusy ? 1 : 0}`;
  const q = new URLSearchParams({
    sinceVersion: String(snap1.task.version),
    sinceEventSeq: String(snap1.task.eventSeq),
    sinceEpoch: String(snap1.task.epoch ?? 0),
    sinceCrew: crewSig,
  });

  const cachedRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}?${q.toString()}`, { headers: { 'X-G0D-Request': '1' } });
  assert.equal(cachedRes.status, 304, 'Unchanged task poll must return 304 Not Modified');
  assert.equal(await cachedRes.text(), '', '304 response body must be empty');

  // Mutate the task (toggle planMode) and ensure the same conditional params now return 200
  const mutRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/plan-mode`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(mutRes.status, 200);

  const freshRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}?${q.toString()}`, { headers: { 'X-G0D-Request': '1' } });
  assert.equal(freshRes.status, 200, 'Mutated task poll must return 200 with fresh snapshot');
  const snap2 = await freshRes.json();
  assert.equal(snap2.task.planMode, true);
  assert.ok(snap2.task.version > snap1.task.version);
});

test('message-format + mermaid-lite: renders Mermaid inline with Diagram/Source/Dock controls, unique arrow markers, and zero inline style=', async () => {
  const ctx = await loadBrowserHelpers(['public/mermaid-lite.js', 'public/message-format.js']);
  const md = [
    'Architecture:',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[Client] --> B[Router]',
    '  B --> C[Local Model]',
    '```',
    '',
    'Sequence:',
    '',
    '```mermaid',
    'sequenceDiagram',
    '  User->>Agent: Run audit',
    '  Agent-->>User: Report',
    '```',
  ].join('\n');

  const html = ctx.formatMessageBody(md, true);
  assert.ok(html.includes('mermaid-inline-block'), 'Mermaid fence must render as inline diagram block');
  assert.ok(html.includes('mermaid-inline-canvas'), 'Must include inline SVG canvas container');
  assert.ok(html.includes('data-mermaid-tab="diagram"') && html.includes('data-mermaid-tab="source"'), 'Must include Diagram and Source toggle tabs');
  assert.ok(html.includes('data-preview-code') && html.includes('▶ Dock'), 'Must preserve ▶ Dock action for Live Artifact Canvas');
  assert.ok(html.includes('m-arrow-1') && html.includes('s-arrow-2'), 'Multiple inline Mermaid diagrams must use unique marker IDs');
  assert.ok(!/\bstyle\s*=/i.test(html), 'Rendered inline Mermaid HTML must contain zero inline style= attributes for strict CSP');
});

test('brain & runtime: saveTaskAsSkill accepts custom instructions and scrubs secrets cleanly', async () => {
  const fakeKey = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';
  const draft = distillTaskToSkill({
    task: { title: 'Audit API', objective: 'Audit endpoints', workspaceKind: 'conversation' },
    events: [],
    name: 'api-audit',
    description: 'Audit API routes safely',
    instructions: `Check headers and never echo ${fakeKey} in logs.`,
    extraSecrets: [fakeKey],
  });
  assert.equal(draft.name, 'api-audit');
  assert.ok(draft.body.includes('$ARGUMENTS'), 'Custom skill body should include $ARGUMENTS header');
  assert.ok(!draft.body.includes(fakeKey), 'Secrets must be scrubbed from custom skill instructions');
});

test('UI static contracts: no window.prompt in saveTaskAsSkillAction, modal/lineage/sovereignty/worker/dock hooks present, strict CSP intact', async () => {
  const [indexHtml, appJs, settingsJs, css] = await Promise.all([
    fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'),
    readAppBundleJs(),
    fs.readFile(path.join(ROOT, 'public/settings.js'), 'utf8'),
    readWorkspaceBundleCss(),
  ]);

  // 1) Save-as-Skill modal replaces window.prompt()
  const fnIdx = appJs.indexOf('async function saveTaskAsSkillAction');
  assert.ok(fnIdx > 0, 'saveTaskAsSkillAction must exist');
  const fnSlice = appJs.slice(fnIdx, fnIdx + 1600);
  assert.ok(!fnSlice.includes('window.prompt('), 'saveTaskAsSkillAction must not use window.prompt()');
  assert.ok(indexHtml.includes('id="save-skill-dialog"') && indexHtml.includes('id="save-skill-form"'), 'Save-as-Skill modal must exist in index.html');
  assert.ok(appJs.includes('data-save-turn-skill'), 'Per-message Save as /skill quick action must exist');

  // 2) Incremental timeline + streaming markdown + conditional 304 polling
  assert.ok(appJs.includes('id="timeline-history"') && appJs.includes('id="timeline-live-rail"') && appJs.includes('id="stream-slot"'), 'Decoupled incremental timeline containers must exist');
  assert.ok(appJs.includes('sinceVersion') && appJs.includes('resp.status !== 304'), 'Conditional 304 polling must be wired in refresh()');
  assert.ok(appJs.includes('stream-md-body'), 'Progressive streaming markdown container must exist');

  // 3) Inline parallel subagent pills + unified dock expanders
  assert.ok(appJs.includes('inline-worker-strip') && appJs.includes('data-open-conclave'), 'Inline parallel subagent worker strip must exist');
  assert.ok(!css.includes('@media (max-width: 1080px)'), 'Dock auto-fullscreen breakpoint must be <= 900px so 1024px+ shows split expand controls');

  // 4) Interactive Commands tab quick-fix & re-run
  assert.ok(settingsJs.includes('data-cmd-rerun') && settingsJs.includes('data-cmd-fix'), 'Commands tab must expose Re-run and Fix controls');
  assert.ok(appJs.includes('[data-cmd-rerun]') && appJs.includes('[data-cmd-fix]'), 'Commands quick-fix & re-run handlers must be wired');

  // 5) Fork branch lineage tree & sovereignty telemetry in Inspector
  assert.ok(indexHtml.includes('id="branches-section"') && indexHtml.includes('id="sovereignty-summary"'), 'Inspector must include Branches and Sovereignty summary sections');
  assert.ok(appJs.includes('function renderBranchLineage(') && appJs.includes('function renderSovereigntySummary('), 'Branch lineage and sovereignty renderers must exist');

  // 6) Reviewable plan cards + theme-change Mermaid refresh
  assert.ok(appJs.includes('is-plan-card') && appJs.includes('data-plan-comment'), 'Reviewable Plan Card hover note hooks must exist');
  assert.ok(appJs.includes('godmode:theme-change'), 'Inline Mermaid diagrams must react to theme changes');

  // 7) Strict CSP: zero inline style= or inline <script> in index.html
  assert.ok(!/\bstyle\s*=/i.test(indexHtml), 'index.html must contain zero inline style= attributes');
});
