import { readAppBundleJs } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { normalizePrivacySettings, redactDiagnostics, redactOutboundText } from '../src/privacy.mjs';
import { ownerRequest } from '../src/permission-review.mjs';
import { previewWorkspace } from '../src/workspaces.mjs';
import { discoverHarnessChats } from '../src/chat-import.mjs';
import { NORTHSTAR_TEMPLATES, normalizeNorthStarInput, extractMetric } from '../src/northstar.mjs';
import { Runtime } from '../src/runtime.mjs';

test('privacy: localOnly derives lockdown profile and redactDiagnostics scrubs cloud & payment secrets', () => {
  const locked = normalizePrivacySettings({ localOnly: true, strictZdr: false });
  assert.equal(locked.securityProfile, 'lockdown');

  const sample = {
    aws: 'AKIAIOSFODNN7EXAMPLE',
    xai: 'xai-' + 'A'.repeat(32),
    meta: 'LLM|123456789012345|AbCdEfGhIjKlMnOpQrSt',
    stripe: 'sk_live_' + '9'.repeat(28),
    gitlab: 'glpat-' + 'x'.repeat(24),
    doToken: 'dop_v1_' + 'a'.repeat(64),
    sendgrid: 'SG.' + 'B'.repeat(22) + '.' + 'C'.repeat(43),
    safe: 'ordinary diagnostic text',
  };
  const scrubbed = redactDiagnostics(sample);
  assert.equal(scrubbed.safe, 'ordinary diagnostic text');
  for (const key of ['aws', 'xai', 'meta', 'stripe', 'gitlab', 'doToken', 'sendgrid']) {
    assert.ok(!String(scrubbed[key]).includes(sample[key]), `redactDiagnostics must scrub ${key}`);
    assert.match(String(scrubbed[key]), /redacted/i);
  }
  const outbound = redactOutboundText(`key=${sample.aws} x=${sample.xai} s=${sample.stripe}`);
  assert.equal(outbound.count, 3);
  assert.ok(!outbound.text.includes('AKIAIOSFODNN7EXAMPLE'));
});

test('owner requests preserve the original objective and newest correction on legacy tasks', () => {
  const task = { objective: 'retry text', routing: { originalObjective: 'Review only.' },
    followups: [{ message: 'Earlier' }, { originalMessage: 'No edits.', message: 'New retry text' }] };
  assert.deepEqual(ownerRequest(task), { objective: 'Review only.', latestRequest: 'No edits.' });
  task.followups.push({ message: 'Explain the results.' });
  assert.equal(ownerRequest(task).latestRequest, 'Explain the results.');
  assert.deepEqual(ownerRequest({}), { objective: '', latestRequest: '' });
});

test('workspaces: previewWorkspace blocks OS system directories cleanly without EACCES leak', async () => {
  const sysDirs = process.platform === 'win32'
    ? [process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles || 'C:\\Program Files']
    : ['/etc', '/usr'];
  for (const dir of sysDirs) {
    await assert.rejects(
      () => previewWorkspace(dir),
      err => {
        assert.match(err.message, /system directories/i);
        assert.doesNotMatch(err.message, /EACCES|permission denied/i);
        return true;
      }
    );
  }
});

test('chat-import: discoverHarnessChats decodes wrapper entities and preserves counts on empty harness filter', async t => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass13-import-'));
  t.after(() => fs.rm(tmpHome, { recursive: true, force: true }));

  const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo-proj');
  await fs.mkdir(claudeDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'user',
      sessionId: 'sess-entity-1',
      timestamp: '2026-06-01T10:00:00.000Z',
      message: {
        role: 'user',
        content: '&lt;scheduled-task&gt;cron tick&lt;/scheduled-task&gt;\nAnalyze memory fragmentation in our allocator',
      },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-entity-1',
      timestamp: '2026-06-01T10:00:05.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Here is a breakdown of allocator fragmentation causes.' }],
      },
    }),
  ];
  await fs.writeFile(path.join(claudeDir, 'sess-entity-1.jsonl'), lines.join('\n') + '\n', 'utf8');

  const all = await discoverHarnessChats({ homeDir: tmpHome });
  const countById = res => Object.fromEntries(res.harnesses.map(h => [h.id, h.count]));
  assert.equal(countById(all).claude, 1);
  assert.equal(all.sessions.length, 1);
  assert.doesNotMatch(all.sessions[0].title, /scheduled-task|&lt;/i);
  assert.doesNotMatch(all.sessions[0].preview, /scheduled-task|&lt;/i);
  assert.match(all.sessions[0].title, /Analyze memory fragmentation/i);

  // Filtering to an empty harness (gemini) must still report accurate claude count
  const geminiOnly = await discoverHarnessChats({ homeDir: tmpHome, harness: 'gemini' });
  assert.equal(geminiOnly.sessions.length, 0);
  assert.equal(countById(geminiOnly).claude, 1);
  assert.equal(countById(geminiOnly).gemini, 0);
});

test('northstar: all built-in templates and default frontend metric regex pass validation and extract decimals', () => {
  const repoPath = path.join(os.tmpdir(), 'g0d-ns-demo');
  for (const tpl of NORTHSTAR_TEMPLATES) {
    const normalized = normalizeNorthStarInput({
      goal: tpl.goal,
      evalCommand: tpl.evalCommand,
      repoPath,
      metricMode: tpl.metricMode,
      metricPattern: tpl.metricPattern,
      direction: tpl.direction,
    });
    assert.equal(normalized.metricPattern, tpl.metricPattern);
  }
  const uiDefault = '(?:score|ms|val_bpb|loss)[:=\\s]+([0-9.]+)';
  const normUi = normalizeNorthStarInput({
    goal: 'Optimize parser latency',
    evalCommand: 'npm run bench',
    repoPath,
    metricMode: 'regex',
    metricPattern: uiDefault,
    direction: 'minimize',
  });
  assert.equal(normUi.metricPattern, uiDefault);
  assert.equal(extractMetric('bench completed: val_bpb = 1.2475\n', { metricMode: 'regex', metricPattern: uiDefault }), 1.2475);
  assert.equal(extractMetric('elapsed ms: 42.8\n', { metricMode: 'regex', metricPattern: uiDefault }), 42.8);
});

test('runtime: Airgap Lockdown blocks non-local cloud provider turns and logs blocked outboundAudit entry', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass13-airgap-'));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  let cloudCalled = 0;
  const fakeCloudProvider = {
    id: 'openai:gpt-5',
    label: 'OpenAI GPT-5',
    kind: 'http',
    tier: 'cloud',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5',
    available: true,
    async turn() {
      cloudCalled += 1;
      return { type: 'message', finish: 'done', text: 'should never run' };
    },
  };
  const runtime = new Runtime({ dataDir: dir, providers: new Map([[fakeCloudProvider.id, fakeCloudProvider]]) });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  await runtime.updatePrivacy({ applyProfile: 'lockdown' });
  const task = await runtime.createTask({
    title: 'Airgap block test',
    objective: 'Reply hi',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: ['openai:gpt-5'],
    acceptance: { mode: 'owner' },
    execution: { enabled: false, network: false },
  });
  await runtime.run(task.id);

  const after = runtime.getTask(task.id);
  assert.equal(cloudCalled, 0, 'Cloud provider must never be invoked under Airgap Lockdown');
  assert.equal(after.status, 'blocked');
  const audit = runtime.getPrivacy().audit;
  assert.ok(audit.some(e => e.blocked === true && e.providerId === 'openai:gpt-5'), 'Blocked turn must be logged in outboundAudit');
});

test('runtime: forkTask with upToSeq slices history and followups cleanly', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass13-fork-'));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  const dummyProvider = {
    id: 'local-dummy',
    label: 'Local Dummy',
    kind: 'http',
    tier: 'local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'dummy',
    available: true,
    async turn() { return { type: 'message', finish: 'done', text: 'ok' }; },
  };
  const runtime = new Runtime({ dataDir: dir, providers: new Map([[dummyProvider.id, dummyProvider]]) });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const task = await runtime.createTask({
    title: 'Multi-turn thread',
    objective: 'Turn 1 question',
    workspace: ws,
    workspaceKind: 'conversation',
    providers: ['local-dummy'],
    acceptance: { mode: 'owner' },
    execution: { enabled: false, network: false },
  });
  const e2 = runtime.store.appendEvent(task.id, 'model.response', { text: 'Answer 1' });
  const e3 = runtime.store.appendEvent(task.id, 'user.message', { id: 'f-2', message: 'Turn 2 question' });
  runtime.store.appendEvent(task.id, 'model.response', { text: 'Answer 2' });
  runtime.store.updateTask(task.id, cur => {
    cur.followups = [{ id: 'f-2', message: 'Turn 2 question', source: 'owner' }];
    return cur;
  });

  const forkedEarly = await runtime.forkTask(task.id, { upToSeq: e2.seq });
  const forkedHistory = runtime.getEvents(forkedEarly.id);
  assert.ok(forkedHistory.some(e => e.type === 'model.response' && e.data?.text === 'Answer 1'));
  assert.ok(!forkedHistory.some(e => e.data?.message === 'Turn 2 question'));
  assert.equal(forkedEarly.followups.length, 0);

  const forkedMid = await runtime.forkTask(task.id, { upToSeq: e3.seq });
  assert.equal(forkedMid.followups.length, 1);
  assert.equal(forkedMid.followups[0].id, 'f-2');
});

test('frontend invariants: backdrop inside app-shell, airgap pill, strict CSP, SVG data-URL block, no allow-modals', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const [html, appJs] = await Promise.all([
    fs.readFile(path.join(root, 'public', 'index.html'), 'utf8'),
    readAppBundleJs(),
  ]);

  assert.doesNotMatch(html, /\sstyle=/i, 'public/index.html must contain zero inline style= attributes');
  assert.doesNotMatch(html, /♩/, 'public/index.html must not contain legacy music-note placeholder');
  assert.match(html, /id="header-airgap-pill"/);

  const appShellStart = html.indexOf('class="app-shell"');
  const backdropIdx = html.indexOf('id="sidebar-backdrop"');
  assert.ok(appShellStart > 0 && backdropIdx > appShellStart, '#sidebar-backdrop must be placed inside .app-shell');

  assert.match(appJs, /data:image\\\/\(\?:png\|jpe\?g\|webp\|gif\);base64,/);
  assert.doesNotMatch(appJs, /allow-modals/);
});
