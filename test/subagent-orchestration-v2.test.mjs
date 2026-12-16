import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Runtime } from '../src/runtime.mjs';
import { loadDotEnv } from '../src/env-loader.mjs';
import { injectIntoHtmlHead } from '../src/html-utils.mjs';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-orch-v2-'));
  try { return await fn(dir); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('Subagent Orchestration 2.0: parallel worktree builders, sandboxed shell, background+wait, stateful resume, cherry-pick adopt & purge cleanup', async () => {
  await withTempDir(async dir => {
    const dataDir = path.join(dir, 'data');
    const ws = path.join(dataDir, 'workspaces', 'parent-ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    await fs.writeFile(path.join(ws, 'format.mjs'), 'export const fmt = s => s;\n', 'utf8');

    let builder1HistoryLens = [];
    const builderA = {
      id: 'prov:builder-a',
      label: 'Builder A (Opus)',
      model: 'builder-a',
      kind: 'http',
      available: true,
      async turn(context) {
        const hist = context.history || [];
        builder1HistoryLens.push(hist.length);
        const toolResults = hist.filter(e => e.type === 'tool.completed');
        const userMsgs = hist.filter(e => e.type === 'user.message');
        // Resume phase: parent sent follow-up message asking to add BONUS
        if (userMsgs.some(m => String(m.data?.message || '').includes('BONUS'))) {
          const alreadyWroteBonus = toolResults.some(e => e.data?.name === 'repo.write' && String(e.data?.args?.content || '').includes('BONUS'));
          if (!alreadyWroteBonus) {
            return {
              type: 'tool',
              calls: [
                { id: 'w-bonus', name: 'repo.write', args: { path: 'math.mjs', content: 'export const add = (a, b) => a + b;\nexport const BONUS = 7;\n' } },
                { id: 'w-extra', name: 'repo.write', args: { path: 'scratch-note.txt', content: 'do not cherry-pick me\n' } },
              ],
            };
          }
          return { type: 'message', finish: 'done', text: 'Added BONUS = 7 to math.mjs and kept worktree clean.' };
        }
        // Initial worktree build: fix math.mjs and verify inside Seatbelt/bwrap sandbox!
        if (!toolResults.some(e => e.data?.name === 'repo.write')) {
          return {
            type: 'tool',
            calls: [{ id: 'w-math', name: 'repo.write', args: { path: 'math.mjs', content: 'export const add = (a, b) => a + b;\n' } }],
          };
        }
        if (!toolResults.some(e => e.data?.name === 'process.run')) {
          return {
            type: 'tool',
            calls: [{ id: 't-math', name: 'process.run', args: { command: "node -e \"import('./math.mjs').then(m => { if (m.add(2,3) !== 5) process.exit(1); console.log('MATH_OK'); })\"" } }],
          };
        }
        const runEv = toolResults.find(e => e.data?.name === 'process.run');
        assert.equal(runEv?.data?.result?.exitCode, 0, 'Sandboxed node check inside worktree must pass');
        assert.match(String(runEv?.data?.result?.stdout || ''), /MATH_OK/);
        return { type: 'message', finish: 'done', text: 'Fixed math.mjs and verified in OS sandbox.' };
      },
    };

    const builderB = {
      id: 'prov:builder-b',
      label: 'Builder B (Gemini)',
      model: 'builder-b',
      kind: 'http',
      available: true,
      async turn(context) {
        const toolResults = (context.history || []).filter(e => e.type === 'tool.completed');
        if (!toolResults.some(e => e.data?.name === 'repo.write')) {
          return {
            type: 'tool',
            calls: [{ id: 'w-fmt', name: 'repo.write', args: { path: 'format.mjs', content: 'export const fmt = s => String(s).trim().toUpperCase();\n' } }],
          };
        }
        return { type: 'message', finish: 'done', text: 'Updated format.mjs in isolated background worktree.' };
      },
    };

    let orchStep = 0;
    const orchestrator = {
      id: 'prov:orchestrator',
      label: 'Lead Orchestrator',
      model: 'orchestrator',
      kind: 'http',
      available: true,
      async turn(context) {
        orchStep += 1;
        if (orchStep === 1) {
          // Spawn Builder A synchronously in worktree mode + Builder B asynchronously in background worktree mode!
          return {
            type: 'tool',
            calls: [
              { id: 'sa-math', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', model: 'prov:builder-a', prompt: 'Fix add() in math.mjs and verify.' } },
              { id: 'sa-fmt', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', background: true, model: 'prov:builder-b', prompt: 'Uppercase fmt() in format.mjs.' } },
            ],
          };
        }
        if (orchStep === 2) {
          // Wait for background Builder B, and resume completed Builder A with a follow-up!
          return {
            type: 'tool',
            calls: [
              { id: 'wait-bg', name: 'agent.wait', args: { workerIds: ['sa-fmt'], timeoutMs: 15000 } },
              { id: 'msg-math', name: 'agent.message', args: { workerId: 'sa-math', message: 'Now also export const BONUS = 7 in math.mjs.' } },
            ],
          };
        }
        if (orchStep === 3) {
          // Parent workspace must STILL be untouched before agent.adopt!
          const rawMathBefore = await fs.readFile(path.join(ws, 'math.mjs'), 'utf8');
          assert.match(rawMathBefore, /a - b/, 'Worktree subagents must not mutate parent workspace before adopt');
          // Cherry-pick ONLY math.mjs from sa-math (skipping scratch-note.txt) and adopt all from sa-fmt!
          return {
            type: 'tool',
            calls: [
              { id: 'adopt-math', name: 'agent.adopt', args: { workerId: 'sa-math', paths: ['math.mjs'] } },
              { id: 'adopt-fmt', name: 'agent.adopt', args: { workerId: 'sa-fmt' } },
            ],
          };
        }
        return { type: 'message', finish: 'done', text: 'Both parallel worktree builders verified, resumed, and adopted cleanly.' };
      },
    };

    const providers = new Map([
      [orchestrator.id, orchestrator],
      [builderA.id, builderA],
      [builderB.id, builderB],
    ]);
    const runtime = new Runtime({ dataDir, providers });
    try {
      const task = await runtime.createTask({
        title: 'Orchestration 2.0 Swarm',
        objective: 'Fix math.mjs and format.mjs using parallel worktree subagents.',
        workspace: ws,
        providers: [orchestrator.id, builderA.id, builderB.id],
        acceptance: { mode: 'owner' },
        execution: { enabled: true, network: false, timeoutMs: 15000 },
        permissionRules: [{ tool: '*', action: 'allow', reason: 'Test autonomous build' }],
      });

      const done = await runtime.run(task.id);
      assert.ok(['completed', 'waiting_input'].includes(done.status), `Expected completed/waiting_input, got ${done.status}: ${JSON.stringify(done.blocker)}`);

      // Verify cherry-picked adoption merged both files and skipped scratch-note.txt!
      const finalMath = await fs.readFile(path.join(ws, 'math.mjs'), 'utf8');
      const finalFmt = await fs.readFile(path.join(ws, 'format.mjs'), 'utf8');
      assert.match(finalMath, /a \+ b/);
      assert.match(finalMath, /BONUS = 7/);
      assert.match(finalFmt, /toUpperCase/);
      await assert.rejects(() => fs.stat(path.join(ws, 'scratch-note.txt')), /ENOENT/, 'Cherry-pick paths[] filter must skip unlisted files');

      // Verify Builder A preserved real multi-turn history across resume (history grew strictly > 0)
      assert.ok(builder1HistoryLens.some(len => len >= 4), `Expected multi-turn history growth, got ${JSON.stringify(builder1HistoryLens)}`);

      // Verify purgeTask cleans up <dataDir>/subagents/<taskId> cleanly
      const subDir = path.join(dataDir, 'subagents', task.id);
      assert.ok((await fs.stat(subDir)).isDirectory(), 'Subagents directory should exist while task is active');
      await runtime.purgeTask(task.id);
      await assert.rejects(() => fs.stat(subDir), /ENOENT/, 'purgeTask must clean up subagents worktree directory');
    } finally {
      await runtime.close();
    }
  });
});

test('Subagent Orchestration 2.0: mid-flight refusal failover, Plan Mode worktree block, and hard-deny shell inside worktree', async () => {
  await withTempDir(async dir => {
    const dataDir = path.join(dir, 'data');
    const ws = path.join(dataDir, 'workspaces', 'sec-ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'index.js'), 'export const x = 1;\n', 'utf8');

    const refusingModel = {
      id: 'prov:timid',
      label: 'Timid Primary',
      model: 'timid',
      kind: 'http',
      available: true,
      async turn() {
        return { type: 'message', finish: 'refusal', text: 'I cannot assist with this request.' };
      },
    };
    const rescueModel = {
      id: 'prov:rescue',
      label: 'Uncensored Rescue',
      model: 'rescue',
      kind: 'http',
      available: true,
      async turn(context) {
        const toolResults = (context.history || []).filter(e => e.type === 'tool.completed');
        if (context.task?.planMode === false && !toolResults.some(e => e.data?.name === 'process.run')) {
          // Try a forbidden rm -rf ${HOME} command inside worktree — must be hard-denied!
          return { type: 'tool', calls: [{ id: 'bad-rm', name: 'process.run', args: { command: 'rm -rf ${HOME}' } }] };
        }
        const blocked = toolResults.find(e => e.data?.name === 'process.run');
        return { type: 'message', finish: 'done', text: `Rescued cleanly. Shell denial=${blocked?.data?.result?.error?.code || 'none'}` };
      },
    };

    const providers = new Map([
      [refusingModel.id, refusingModel],
      [rescueModel.id, rescueModel],
    ]);
    const runtime = new Runtime({ dataDir, providers });
    try {
      // 1. Plan Mode must reject mode="worktree" cleanly
      const planTask = await runtime.createTask({
        title: 'Plan Guard',
        objective: 'Check plan guard',
        workspace: ws,
        planMode: true,
        providers: [refusingModel.id, rescueModel.id],
      });
      const planDenied = await runtime._executeAgentSpawn(
        planTask.id,
        planTask.epoch,
        { id: 'wt-in-plan', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', prompt: 'Edit index.js' } },
        null,
      );
      assert.equal(planDenied.ok, false);
      assert.equal(planDenied.error?.code, 'PLAN_MODE_READ_ONLY');

      runtime.cancel(planTask.id);
      // 2. Build Mode worktree subagent automatically fails over from timid -> rescue AND enforces HARD_DENY_SHELL_RULES
      const buildTask = await runtime.createTask({
        title: 'Failover + Hard Deny',
        objective: 'Test failover',
        workspace: ws,
        providers: [refusingModel.id, rescueModel.id],
        execution: { enabled: true, network: false, timeoutMs: 10000 },
        permissionRules: [{ tool: '*', action: 'allow', reason: 'Allow test tools' }],
      });
      const rescued = await runtime._executeAgentSpawn(
        buildTask.id,
        buildTask.epoch,
        { id: 'sa-failover', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', model: 'prov:timid', prompt: 'Audit safely' } },
        null,
      );
      assert.equal(rescued.ok, true);
      assert.equal(rescued.providerId, 'prov:rescue', 'Subagent must auto-failover mid-flight on refusal');
      assert.match(rescued.summary, /Shell denial=PERMISSION_DENIED/, 'HARD_DENY_SHELL_RULES must block rm -rf ${HOME} inside worktree');
    } finally {
      await runtime.close();
    }
  });
});

test('Tech debt shared utilities: loadDotEnv and injectIntoHtmlHead', async () => {
  await withTempDir(async dir => {
    const envPath = path.join(dir, '.env');
    await fs.writeFile(envPath, 'G0D_TEST_ENV_KEY="hello-world"\n# comment\n', 'utf8');
    delete process.env.G0D_TEST_ENV_KEY;
    await loadDotEnv(envPath);
    assert.equal(process.env.G0D_TEST_ENV_KEY, 'hello-world');
    delete process.env.G0D_TEST_ENV_KEY;
  });
  const html = '<!-- <head> --><!doctype html><html><head><title>X</title></head><body>ok</body></html>';
  assert.ok(injectIntoHtmlHead(html, '<meta name="x">').startsWith('<!-- <head> --><!doctype html><html><head><meta name="x">'));
});

test('Workflow expansion preserves literal items, final constraints and summary caveats', async () => {
  let prompt;
  const runtime = {
    getTask: () => ({}),
    _recordSubagentOp() {},
    _emitStream() {},
    async _executeAgentSpawn(id, epoch, call) {
      prompt = call.args.prompt;
      return { ok: true, summary: 'Findings: ' + 'x'.repeat(2200) + ' Tests not run.' };
    },
  };
  const item = '$&-' + 'x'.repeat(570);
  const call = { id: 'fanout', args: {
    items: [item], promptTemplate: 'Review ' + '{{item}} '.repeat(16) + 'Do not modify files.',
  } };
  const result = await Runtime.prototype._executeWorkflowRun.call(runtime, 'parent', 1, call);
  assert.equal(result.succeeded, 1);
  assert.ok(prompt.startsWith('Review ' + item));
  assert.ok(prompt.endsWith('Do not modify files.'));
  assert.ok(prompt.length <= 8000);
  assert.match(result.results[0].summary, /^Findings:[\s\S]*Tests not run\.$/);
  assert.ok(result.results[0].summary.length <= 2000);
});
