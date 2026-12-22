import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { sanitizeParametersForProviders } from '../src/conversation-controls.mjs';
import { Runtime } from '../src/runtime.mjs';

async function makeTempDir(prefix) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

test('Batch 8 #1: Model picker enforces eligibility (availability, privacy, chats-only, tool-support) and filters stale group IDs', async () => {
  const pickerSrc = await fs.readFile(path.resolve('public/model-picker.js'), 'utf8');
  const appSrc = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.match(pickerSrc, /function modelEligibilityReason\(p, task\)/);
  assert.match(pickerSrc, /aria-disabled="\$\{ineligibleReason \? 'true' : 'false'\}"/);
  assert.match(pickerSrc, /if \(ineligible\) throw new Error/);
  assert.doesNotMatch(pickerSrc, /\ballGroup\b|buildGodmodeLiberatedStack/);
  assert.match(appSrc, /function isProviderPrivacyAllowed\(provider\)/);
  assert.match(appSrc, /group\.route\.filter\(id => liveIds\.has\(id\)\)/);
});

test('Batch 8 #2: Switching to CLI or tighter API model automatically deactivates/clamps incompatible sampling parameters', async () => {
  const cliProvider = { id: 'codex-cli:gpt-5.4', label: 'Codex CLI', kind: 'codex', available: true, capabilities: { tools: true, portableContext: true }, async turn() { return { type: 'message', text: 'ok', finish: 'done' }; } };
  const openaiProvider = { id: 'openai', label: 'OpenAI', kind: 'http', protocol: 'openai-chat', available: true, capabilities: { tools: true, portableContext: true }, async turn() { return { type: 'message', text: 'ok', finish: 'done' }; } };
  const anthropicProvider = { id: 'anthropic', label: 'Anthropic', kind: 'http', protocol: 'anthropic', available: true, capabilities: { tools: true, portableContext: true }, async turn() { return { type: 'message', text: 'ok', finish: 'done' }; } };

  // Unit check: OpenAI Chat -> Anthropic drops seed and clamps temperature 1.5 -> 1
  const clamped = sanitizeParametersForProviders([anthropicProvider], { temperature: 1.5, seed: 42, top_p: 0.9 });
  assert.deepEqual(clamped.deactivated, ['seed']);
  assert.equal(clamped.generation.temperature, 1);
  assert.equal(clamped.generation.top_p, 0.9);
  assert.equal('seed' in clamped.generation, false);

  // Runtime check: createTask with inherited temperature on CLI succeeds and prunes temperature
  const dir = await makeTempDir('g0d-b8-gen-');
  const ws1 = path.join(dir, 'ws1');
  const ws2 = path.join(dir, 'ws2');
  await fs.mkdir(ws1, { recursive: true });
  await fs.mkdir(ws2, { recursive: true });
  const runtime = new Runtime({
    dataDir: path.join(dir, 'data'),
    providers: new Map([
      [openaiProvider.id, openaiProvider],
      [cliProvider.id, cliProvider],
      [anthropicProvider.id, anthropicProvider],
    ]),
  });
  try {
    const cliTask = await runtime.createTask({
      title: 'CLI with inherited temp',
      objective: 'Say hello',
      workspace: ws1,
      workspaceKind: 'conversation',
      providers: [cliProvider.id],
      generation: { temperature: 0.7, top_p: 0.95 },
    });
    assert.deepEqual(cliTask.generation, {}, 'Inherited temperature must be deactivated on CLI task creation');

    // Runtime check: setProviders from OpenAI (with temperature) -> CLI deactivates temperature instead of throwing
    const apiTask = await runtime.createTask({
      title: 'API then switch to CLI',
      objective: 'Say hi',
      workspace: ws2,
      workspaceKind: 'conversation',
      providers: [openaiProvider.id],
      generation: { temperature: 0.8 },
    });
    assert.equal(apiTask.generation.temperature, 0.8);
    const switched = runtime.setProviders(apiTask.id, [cliProvider.id]);
    assert.equal(switched.providerId, cliProvider.id);
    assert.deepEqual(switched.generation, {}, 'Switching to CLI must deactivate incompatible temperature');
    const updatedEv = runtime.getEvents(apiTask.id).find(e => e.type === 'providers.updated');
    assert.deepEqual(updatedEv?.data?.deactivatedParameters, ['temperature']);
  } finally {
    await runtime.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch 8 #3: Cross-conversation approval alert bar and conspicuous sidebar pill are wired', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const appSrc = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const hubSrc = await fs.readFile(path.resolve('public/services-hub.js'), 'utf8');
  assert.match(html, /id="global-approval-bar"/);
  assert.match(appSrc, /function renderGlobalApprovalBar\(\)/);
  assert.match(appSrc, /data-jump-approval-task/);
  assert.match(hubSrc, /is-approval-waiting/);
  assert.match(hubSrc, /task-approval-pill/);
});

test('Batch 8 #4: Recovery and RETURN_TO_PRIMARY model.switched events include effectiveTimeoutMs, lastProgress, and reasonDetail', async () => {
  const dir = await makeTempDir('g0d-b8-rec-');
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'app.txt'), 'v1\n');
  let p1Calls = 0;
  let p2Calls = 0;
  const p1 = {
    id: 'gemini-primary',
    label: 'Gemini Primary',
    kind: 'http',
    protocol: 'openai-chat',
    available: true,
    capabilities: { tools: true, portableContext: true },
    async turn() {
      p1Calls += 1;
      if (p1Calls === 1) {
        return { type: 'error', code: 'PROVIDER_TIMEOUT', message: 'Timed out waiting for response.', retryable: true, durationMs: 45000 };
      }
      return { type: 'message', text: 'Completed on primary after return', finish: 'done' };
    },
  };
  const p2 = {
    id: 'codex-backup',
    label: 'Codex Backup',
    kind: 'http',
    protocol: 'openai-chat',
    available: true,
    capabilities: { tools: true, portableContext: true },
    async turn() {
      p2Calls += 1;
      if (p2Calls === 1) {
        return {
          type: 'tool',
          calls: [{ id: 'c1', name: 'repo.write', args: { path: 'app.txt', content: 'v2\n' } }],
          finish: 'continue',
        };
      }
      return { type: 'message', text: 'Done on backup', finish: 'done' };
    },
  };
  const runtime = new Runtime({
    dataDir: path.join(dir, 'data'),
    providers: new Map([[p1.id, p1], [p2.id, p2]]),
  });
  try {
    const task = await runtime.createTask({
      title: 'Recovery explanation test',
      objective: 'Update app.txt',
      workspace: ws,
      providers: [p1.id, p2.id],
      policy: { mode: 'adaptive', maxAttempts: 4, returnToPrimary: true, requestTimeoutMs: 45000 },
      permissionRules: [{ tool: '*', action: 'allow' }],
    });
    await runtime.run(task.id);
    const switches = runtime.getEvents(task.id).filter(e => e.type === 'model.switched');
    assert.ok(switches.length >= 2, `Expected failover + return switch events, got ${switches.length}`);
    const failover = switches[0].data;
    assert.equal(failover.from, 'gemini-primary');
    assert.equal(failover.to, 'codex-backup');
    assert.equal(failover.effectiveTimeoutMs, 45000);
    assert.match(String(failover.reasonDetail || ''), /deadline 45s/i);
    assert.ok(typeof failover.lastProgress === 'string' && failover.lastProgress.length > 0);

    const returned = switches.find(s => s.data?.reason === 'RETURN_TO_PRIMARY')?.data;
    assert.ok(returned, 'Expected RETURN_TO_PRIMARY switch event');
    assert.equal(returned.from, 'codex-backup');
    assert.equal(returned.to, 'gemini-primary');
    assert.equal(returned.effectiveTimeoutMs, 45000);
    assert.match(String(returned.lastProgress || ''), /repo\.write app\.txt/);
    assert.match(String(returned.reasonDetail || ''), /returning to primary/i);
  } finally {
    await runtime.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch 8 #5: Upleveled Overseer Workflow Advisor keeps live progress, renders change previews, and clears busy before opening Settings', async () => {
  const hubSrc = await fs.readFile(path.resolve('public/services-hub.js'), 'utf8');
  const actionsSrc = await fs.readFile(path.resolve('public/workspace-actions.js'), 'utf8');
  assert.match(hubSrc, /Workflow Advisor/);
  assert.match(hubSrc, /overseer-pop-subcopy/);
  assert.match(hubSrc, /data-advisor-open-panel/);
  assert.match(hubSrc, /advisor-proposal-preview/);
  // Must clear advisorBusy before calling openSettings('advisor')
  const fnStart = hubSrc.indexOf('async function runAdvisorAnalyzeAction');
  const fnSlice = hubSrc.slice(fnStart, fnStart + 1200);
  const busyIdx = fnSlice.indexOf('advisorBusy = false');
  const openIdx = fnSlice.indexOf("openSettings('advisor')");
  assert.ok(busyIdx > 0 && openIdx > busyIdx, 'advisorBusy must clear before opening Settings');
  // Must NOT close popover before runAdvisorAnalyzeAction completes
  assert.match(actionsSrc, /runAdvisorAnalyzeAction\(\{\s*openSettingsAfter:\s*true,\s*closePopoverAfter:\s*true\s*\}\)/);
});
