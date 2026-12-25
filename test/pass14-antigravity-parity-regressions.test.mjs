import { readAppBundleJs, readWorkspaceBundleCss } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { promises as fs } from 'node:fs';
import { Runtime } from '../src/runtime.mjs';
import { checkProviderPrivacyAllowed } from '../src/privacy.mjs';
import { createApp } from '../src/server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

async function loadBrowserHelper(relPath, extraGlobals = {}) {
  const code = await fs.readFile(path.join(ROOT, relPath), 'utf8');
  const ctx = vm.createContext({ window: {}, document: { documentElement: { dataset: {} } }, ...extraGlobals });
  vm.runInContext(code, ctx, { filename: relPath });
  return ctx;
}

test('message-format: protects \\$ currency without breaking inline math, renders LaTeX fractions/operators, fixes _"..."_ italics, strips PLAN_READY, scrolls tables, balances multiline highlight spans', async () => {
  const ctx = await loadBrowserHelper('public/message-format.js');

  const md = [
    'The attention distribution over $K \\in \\mathbb{R}^{n \\times d_k}$ is:',
    '',
    '$$\\operatorname{Attention}(Q, K, V) = \\operatorname{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right) V$$',
    '',
    'Costing \\$1.50 vs \\$15.00, memory drops from $O(2 L n d)$ to 4-bit. Quoted _"emphasis works"_ while snake_case_ident stays literal.',
    '',
    '| Precision | Memory | Cost |',
    '| --- | --- | --- |',
    '| FP8 | 21 GB | \\$7.50 |',
    '',
    'PLAN_READY',
  ].join('\n');

  const html = ctx.messageMarkdown(md);
  assert.ok(!html.includes('\\$1.50'), 'Escaped dollar signs must not render with literal backslashes');
  assert.ok(html.includes('$1.50') && html.includes('$15.00'), 'Literal currency amounts must render cleanly');
  assert.ok(html.includes('<span class="md-math-inline">O(2 L n d)</span>'), 'Inline math after escaped currency must still parse');
  assert.ok(html.includes('ℝ'), '\\mathbb{R} must render as ℝ');
  assert.ok(html.includes('md-math-frac') && html.includes('md-math-sqrt') && html.includes('md-math-op'), 'Fractions, roots, and operators must render cleanly');
  assert.ok(!html.includes('\\operatorname') && !html.includes('\\frac') && !html.includes('\\left'), 'Raw LaTeX macros should be formatted cleanly');
  assert.ok(html.includes('<em>&quot;emphasis works&quot;</em>'), 'Quoted underscore italics must render as <em>');
  assert.ok(html.includes('snake_case_ident') && !html.includes('snake<em>case</em>ident'), 'snake_case identifiers must not turn into italics');
  assert.ok(!html.includes('PLAN_READY'), 'Raw PLAN_READY protocol marker must be stripped from rendered prose');
  assert.ok(/<div class="md-table-scroll"[^>]*><table>/.test(html), 'Markdown tables must be wrapped in a scrollable container');

  const split = ctx.splitHighlightedLines('<span class="hljs-comment">/* line 1\nline 2 */</span>');
  assert.equal(split.length, 2);
  assert.equal(split[0], '<span class="hljs-comment">/* line 1</span>');
  assert.equal(split[1], '<span class="hljs-comment">line 2 */</span>');
});

test('mermaid-lite: renders sequence Note over boxes and supports light/dark theme palettes', async () => {
  const ctx = await loadBrowserHelper('public/mermaid-lite.js');
  const seq = `sequenceDiagram
  participant C1 as Caller 1
  participant TC as TokenCache
  C1->>TC: getToken("t1")
  Note over TC: Reuses inflight Promise
  TC-->>C1: access_token`;

  const darkSvg = ctx.window.renderMermaidToSvg(seq, { theme: 'dark' });
  assert.ok(darkSvg.includes('Reuses inflight Promise'), 'Sequence Note over text must be rendered');
  assert.ok(darkSvg.includes('#0b0f1a'), 'Dark theme should use dark canvas');

  const lightSvg = ctx.window.renderMermaidToSvg(seq, { theme: 'light' });
  assert.ok(lightSvg.includes('Reuses inflight Promise'), 'Light sequence Note over text must be rendered');
  assert.ok(lightSvg.includes('#faf9f7'), 'Light theme should use light canvas');
  assert.ok(!lightSvg.includes('#0b0f1a'), 'Light theme must not hardcode dark canvas fill');
});

test('runtime & privacy: ZDR provider cards preserve provider label, Airgap message has single Settings path, rewindConversation backfills timestamps', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass14-rt-'));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  const fakeProv = {
    id: 'venice:glm-5-3',
    label: 'GLM 5.3 Flash Uncensored',
    kind: 'http',
    tier: 'cloud',
    baseUrl: 'https://api.example.invalid/v1',
    model: 'glm-5-3',
    available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
  };
  const runtime = new Runtime({ dataDir: dir, providers: new Map([[fakeProv.id, fakeProv]]) });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const priv = runtime.getPrivacy();
  const card = priv.providers.find(p => p.id === 'venice:glm-5-3');
  assert.equal(card.label, 'GLM 5.3 Flash Uncensored', 'Provider label must not be overwritten by posture label');
  assert.equal(card.postureLabel, 'CUSTOM ENDPOINT');

  const gate = checkProviderPrivacyAllowed(fakeProv, { localOnly: true });
  assert.equal(gate.allowed, false);
  assert.match(gate.message, /Settings → Permissions & Privacy/);

  const task = await runtime.createTask({
    title: 'Rewind order test',
    objective: 'Turn 1',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: [fakeProv.id],
    acceptance: { mode: 'owner' },
    execution: { enabled: false, network: false },
  });
  runtime.store.appendEvent(task.id, 'user.message', { id: 'fu-1', message: 'Original turn 2' });
  runtime.store.appendEvent(task.id, 'model.response', { providerId: fakeProv.id, response: { type: 'message', text: 'Reply 2' } });
  runtime.store.updateTask(task.id, cur => {
    cur.followups = [{ id: 'fu-1', message: 'Original turn 2', source: 'owner' }];
    return cur;
  });
  const rewound = runtime.rewindConversation(task.id, { messageId: 'fu-1', message: 'Edited turn 2', revision: 0 });
  assert.equal(rewound.followups[0].message, 'Edited turn 2');
  assert.ok(rewound.followups[0].createdAt, 'Rewound followup must have a valid createdAt timestamp');
  assert.ok(rewound.followups[0].appliedAt, 'Rewound followup must have a valid appliedAt timestamp');
});

test('memory API: canonicalizes symlinked project paths (/tmp vs realpath) cleanly', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass14-mem-'));
  const realRepo = path.join(dir, 'real-repo');
  const linkRepo = path.join(dir, 'link-repo');
  await fs.mkdir(realRepo, { recursive: true });
  await fs.symlink(realRepo, linkRepo);

  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: false, startScheduler: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const saveRes = await fetch(`${baseUrl}/api/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-G0D-Request': '1' },
    body: JSON.stringify({ title: 'Symlink Pattern', content: 'Canonical scope check', scope: `project:${linkRepo}` }),
  });
  assert.equal(saveRes.status, 201);

  const queryRes = await fetch(`${baseUrl}/api/memory?scope=${encodeURIComponent(`project:${realRepo}`)}`, {
    headers: { 'X-G0D-Request': '1' },
  });
  assert.equal(queryRes.status, 200);
  const body = await queryRes.json();
  assert.ok(body.memories.some(m => m.title === 'Symlink Pattern'), 'Memory saved via symlink path must be found via canonical path');
});

test('CSS & frontend polish invariants: surface tokens defined, top-right toast, shared split-diff scroll, RAF ResizeObserver', async () => {
  const [stylesCss, wsCss, appJs] = await Promise.all([
    fs.readFile(path.join(ROOT, 'public', 'styles.css'), 'utf8'),
    readWorkspaceBundleCss(),
    readAppBundleJs(),
  ]);
  assert.match(stylesCss, /--surface-subtle:/);
  assert.match(stylesCss, /--surface-alt:/);
  assert.match(stylesCss, /\.toast\s*\{[^}]*top:\s*12px;/);
  assert.match(wsCss, /\.diff-split-table\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(appJs, /scheduleAdaptive/);
  assert.match(appJs, /latestResizeRaf/);
});
