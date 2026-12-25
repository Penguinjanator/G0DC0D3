#!/usr/bin/env node
/* Scripted runtime regression checks. They measure observable invariants and
 * call counts. There is no live model or semantic quality judge in this gate. */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Runtime } from '../src/runtime.mjs';
import { evaluateTask } from '../src/evaluator.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { catalogMessages } from '../src/providers-http.mjs';
import { buildNativeReplay } from '../src/native-replay.mjs';
import { deriveTaskStatusView } from '../src/completion-ledger.mjs';
import { TOOLS } from '../src/tool-schema.mjs';

async function mkDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function runCase(id, title, budget, fn) {
  const started = Date.now();
  try {
    const metrics = await fn(budget);
    assert.ok(Number.isInteger(metrics.calls) && metrics.calls >= 0 && metrics.calls <= budget,
      `Expected a measured call count within the budget of ${budget}`);
    return {
      id,
      title,
      passed: true,
      correctness: null,
      completeness: null,
      interventions: metrics.interventions,
      calls: metrics.calls,
      budget,
      recoveries: metrics.recoveries,
      durationMs: Date.now() - started,
      detail: metrics.detail || 'ok',
    };
  } catch (err) {
    return {
      id,
      title,
      passed: false,
      correctness: null,
      completeness: null,
      interventions: null,
      calls: null,
      budget,
      recoveries: null,
      durationMs: Date.now() - started,
      detail: err?.message || String(err),
    };
  }
}

export async function runLongFormEval() {
  const results = [];

  // 1. Scripted God-Mode mixed-tool spin-loop -> verified deliverable in <= 16 calls
  results.push(await runCase(
    'godmode-spin-to-deliverable',
    'Repeated mixed-tool observations trigger coaching + model switch and deliver verified artifacts in <= 16 calls',
    24,
    async (budget) => {
      const dir = await mkDir('g0d-eval-spin-');
      const wsDir = path.join(dir, 'ws');
      await fs.mkdir(wsDir, { recursive: true });
      await fs.writeFile(path.join(wsDir, 'spec.md'), '# Spec\nWrite README.md and verify.test.mjs.\n', 'utf8');

      let primaryCalls = 0;
      let fallbackCalls = 0;
      const primary = {
        id: 'primary-loop',
        label: 'Primary Loop',
        kind: 'scripted',
        available: true,
        async turn() {
          primaryCalls += 1;
          const phase = primaryCalls % 3;
          if (phase === 1) return { type: 'tool', text: '', calls: [{ id: `p${primaryCalls}`, name: 'repo.read', args: { path: 'spec.md' } }] };
          if (phase === 2) return { type: 'tool', text: '', calls: [{ id: `p${primaryCalls}`, name: 'task.todo', args: { items: [{ id: '1', text: 'Re-check spec', status: 'in_progress' }] } }] };
          return { type: 'tool', text: '', calls: [{ id: `p${primaryCalls}`, name: 'process.run', args: { command: 'ls -la' } }] };
        },
      };
      const fallback = {
        id: 'fallback-deliver',
        label: 'Fallback Deliver',
        kind: 'scripted',
        available: true,
        async turn() {
          fallbackCalls += 1;
          if (fallbackCalls === 1) {
            return {
              type: 'tool',
              text: 'Writing README.md and verify.test.mjs.',
              calls: [
                { id: 'fb1', name: 'repo.write', args: { path: 'README.md', content: '# Verified Deliverable\nCompleted after recovery.\n' } },
                { id: 'fb2', name: 'repo.write', args: { path: 'verify.test.mjs', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('deliverable', () => { assert.match(readFileSync('README.md', 'utf8'), /Completed after recovery/); });\n" } },
              ],
            };
          }
          if (fallbackCalls === 2) {
            return { type: 'tool', text: 'Running tests.', calls: [{ id: 'fb3', name: 'process.run', args: { command: 'node --test verify.test.mjs' } }] };
          }
          return { type: 'message', text: 'README.md and verify.test.mjs delivered and verified.' };
        },
      };

      const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[primary.id, primary], [fallback.id, fallback]]), evaluator: evaluateTask });
      try {
        const task = await runtime.createTask({
          objective: 'Deliver README.md and run executable tests in verify.test.mjs',
          checks: [{ name: 'deliverable tests', command: 'node --test verify.test.mjs' }],
          constraints: ['Must produce README.md', 'Must run executable tests'],
          workspace: wsDir,
          sourcePath: wsDir,
          providers: [primary.id, fallback.id],
          execution: { enabled: true, network: false, timeoutMs: 15000 },
          permissionRules: [{ action: 'allow', tool: 'process.run', pattern: 'node --test*' }],
          policy: { maxCalls: budget, maxAttempts: 5 },
        });
        const final = await runtime.run(task.id);
        const events = runtime.getEvents(task.id);
        const ops = runtime.getOperations(task.id);
        const statusView = deriveTaskStatusView(final, { events, operations: ops });

        assert.equal(final.status, 'completed');
        assert.ok(final.calls <= 16, `Expected verified deliverable in <= 16 calls, took ${final.calls}`);
        assert.equal(await fs.readFile(path.join(final.workspace, 'README.md'), 'utf8'), '# Verified Deliverable\nCompleted after recovery.\n');
        assert.ok(ops.some(op => op.name === 'process.run' && op.args.command === 'node --test verify.test.mjs'
          && op.status === 'succeeded' && op.result.exitCode === 0), 'Expected a successful check of the deliverable');
        assert.ok(events.some(e => e.type === 'recovery.coached'), 'Expected bounded coaching before switch');
        assert.ok(events.some(e => e.type === 'model.switched'), 'Expected model switch after repeated observations');
        assert.equal(statusView.phase, 'completed');
        assert.equal(statusView.currentAction, 'Completed');
        assert.ok(statusView.recoveryReason, 'Status view must surface recovery reason from journal');
        assert.equal(statusView.completionLedger.nextUnresolvedStep, null, 'All required deliverables must be resolved');
        return {
          calls: final.calls,
          recoveries: final.recoveries,
          interventions: 0,
          detail: `completed in ${final.calls} calls (primary=${primaryCalls}, fallback=${fallbackCalls})`,
        };
      } finally {
        await runtime.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  ));

  // 2. Long research without writing files -> zero false stall warnings
  const docCount = 52; // Pass both historical no-write stops (32 and 48 turns).
  results.push(await runCase(
    'long-research-no-false-stall',
    `Long research across ${docCount} distinct files advances without file writes or false stall warnings`,
    docCount + 2,
    async (budget) => {
      const dir = await mkDir('g0d-eval-research-');
      const wsDir = path.join(dir, 'ws');
      await fs.mkdir(wsDir, { recursive: true });
      for (let i = 1; i <= docCount; i++) {
        await fs.writeFile(path.join(wsDir, `doc-${i}.md`), `# Doc ${i}\nUnique finding ${i * 17}.\n`, 'utf8');
      }

      let step = 0;
      const researcher = {
        id: 'researcher',
        label: 'Researcher',
        kind: 'scripted',
        available: true,
        async turn() {
          step += 1;
          if (step <= docCount) {
            return { type: 'tool', text: '', calls: [{ id: `r${step}`, name: 'repo.read', args: { path: `doc-${step}.md` } }] };
          }
          return { type: 'message', text: `Synthesized findings across all ${docCount} documents.` };
        },
      };

      const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[researcher.id, researcher]]) });
      try {
        const task = await runtime.createTask({
          objective: `Research and summarize all ${docCount} documents in this workspace.`,
          workspace: wsDir,
          sourcePath: wsDir,
          providers: [researcher.id],
          policy: { maxCalls: budget, maxAttempts: 3 },
        });
        const final = await runtime.run(task.id);
        const events = runtime.getEvents(task.id);
        const ops = runtime.getOperations(task.id);
        const statusView = deriveTaskStatusView(final, { events, operations: ops });

        assert.equal(final.status, 'completed');
        assert.equal(final.calls, docCount + 1);
        assert.equal(final.recoveries, 0, 'Useful research must have 0 false stall recoveries');
        assert.equal(events.some(e => e.type === 'recovery.coached'), false, 'Useful research must have 0 false coaching warnings');
        assert.equal(statusView.completionLedger.taskKind, 'research');
        assert.ok(statusView.completionLedger.observationCount >= docCount);
        const reads = ops.filter(op => op.name === 'repo.read' && op.status === 'succeeded');
        assert.deepEqual(reads.map(op => op.result.content).sort(),
          Array.from({ length: docCount }, (_, i) => `# Doc ${i + 1}\nUnique finding ${(i + 1) * 17}.\n`).sort());
        return {
          calls: final.calls,
          recoveries: final.recoveries,
          interventions: 0,
          detail: `${docCount} unique observations, 0 false stalls, completed in ${final.calls} calls`,
        };
      } finally {
        await runtime.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  ));

  // 3. Interruption/resume + OUTCOME_UNKNOWN protection + explicit budget preservation
  results.push(await runCase(
    'interrupt-resume-and-outcome-unknown',
    'Pause/resume preserves explicit budget and OUTCOME_UNKNOWN blocks blind replay',
    12,
    async (budget) => {
      const dir = await mkDir('g0d-eval-resume-');
      const wsDir = path.join(dir, 'ws');
      await fs.mkdir(wsDir, { recursive: true });
      let calls = 0;
      const prov = {
        id: 'steady',
        label: 'Steady',
        kind: 'scripted',
        available: true,
        async turn(context) {
          calls += 1;
          if (calls === 1) {
            return { type: 'tool', text: '', calls: [{ id: 'w1', name: 'repo.write', args: { path: 'notes.md', content: 'part 1\n' } }] };
          }
          if (calls === 2) {
            runtime.pause(context.task.id);
            return { type: 'tool', calls: [{ id: 'late', name: 'repo.write', args: { path: 'notes.md', content: 'stale' } }] };
          }
          return { type: 'message', text: 'Finished cleanly after resume.' };
        },
      };
      const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([[prov.id, prov]]) });
      try {
        const task = await runtime.createTask({
          objective: 'Write notes.md and summarize.',
          workspace: wsDir,
          sourcePath: wsDir,
          providers: [prov.id],
          policy: { maxCalls: budget, maxAttempts: 3 },
        });
        // Insert an unresolved operation to verify OUTCOME_UNKNOWN blocks recovery
        runtime.store.putOperation({
          id: `${task.id}:unresolved-1`,
          taskId: task.id,
          callId: 'unresolved-1',
          name: 'process.run',
          args: { command: 'echo test' },
          status: 'prepared',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        const blockedStatus = deriveTaskStatusView(runtime.getTask(task.id), {
          events: runtime.getEvents(task.id),
          operations: runtime.getOperations(task.id),
        });
        assert.equal(blockedStatus.unresolvedOperations, 1);
        assert.equal(blockedStatus.blocker?.code, 'OUTCOME_UNKNOWN');

        // Reconcile unresolved op, then run -> completes cleanly with explicit budget intact
        runtime.store.putOperation({
          id: `${task.id}:unresolved-1`,
          taskId: task.id,
          callId: 'unresolved-1',
          name: 'process.run',
          args: { command: 'echo test' },
          status: 'failed',
          error: { code: 'RECONCILED', message: 'Reconciled by owner' },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        const paused = await runtime.run(task.id);
        assert.equal(paused.status, 'paused');
        runtime.resume(task.id);
        const final = await runtime.run(task.id);
        assert.equal(final.status, 'completed');
        assert.equal(final.policy.maxCalls, budget, 'Explicit budget must remain unchanged');
        assert.equal(await fs.readFile(path.join(final.workspace, 'notes.md'), 'utf8'), 'part 1\n');
        assert.equal(runtime.getOperations(task.id).filter(op => op.name === 'repo.write').length, 1);
        return {
          calls: final.calls,
          recoveries: final.recoveries,
          interventions: 2,
          detail: `OUTCOME_UNKNOWN guarded, reconciled, completed in ${final.calls} calls (budget=${budget})`,
        };
      } finally {
        await runtime.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  ));

  // 4. Context retention single-owner + native replay pairing + 15-read batch
  results.push(await runCase(
    'context-retention-and-native-replay',
    'Context builder owns retention; catalogMessages and buildNativeReplay preserve all 15 call/result pairs',
    20,
    async () => {
      const taskId = 'eval-ctx-15';
      const calls = Array.from({ length: 15 }, (_, i) => ({
        id: `c_${i + 1}`,
        name: 'repo.read',
        args: { path: `src/f${i + 1}.mjs` },
      }));
      let seq = 1;
      const history = [
        { id: seq, seq: seq++, type: 'model.response', data: { providerId: 'p1', response: { type: 'tool', text: 'Batch read', calls } } },
      ];
      for (const c of calls) {
        history.push({ id: seq, seq: seq++, type: 'tool.started', data: { operationId: `${taskId}:${c.id}`, callId: c.id, name: c.name } });
        history.push({
          id: seq,
          seq: seq++,
          type: 'tool.completed',
          data: { operationId: `${taskId}:${c.id}`, callId: c.id, name: c.name, status: 'succeeded', result: { ok: true, path: c.args.path, content: `export const x = ${c.id.slice(2)};` } },
        });
      }
      const task = {
        id: taskId,
        objective: 'Analyze 15 modules.',
        workspace: '/tmp/eval-ws',
        workspaceKind: 'project',
        persona: 'plinian',
        effort: 'medium',
        policy: { maxCalls: 20, maxAttempts: 3 },
        execution: { enabled: false, network: false },
        constraints: ['Preserve all findings'],
        followups: [],
      };
      const ctx = buildContext({ task, history, files: [], snapshotHash: 's1' });
      assert.equal(ctx.manifest.retentionOwner, 'context-builder');
      const catMsgs = catalogMessages(ctx, { enableTools: true });
      const aliases = { forward: new Map([['repo.read', 'repo__read']]) };
      const replay = buildNativeReplay({ protocol: 'openai-chat', providerId: 'p1', context: ctx, aliases, formatUserContent: t => t });
      assert.ok(replay, 'buildNativeReplay must succeed when context-builder preserves tool pairs');
      for (const messages of [catMsgs, replay.messages]) {
        const pairs = messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, JSON.parse(m.content).path]);
        assert.deepEqual(pairs, calls.map(c => [c.id, c.args.path]));
      }
      return { calls: 0, recoveries: 0, interventions: 0, detail: 'retentionOwner=context-builder, 15/15 catalog & native replay pairs intact' };
    }
  ));

  const passed = results.filter(r => r.passed).length;
  const failed = results.length - passed;
  const totalCalls = failed ? null : results.reduce((acc, r) => acc + r.calls, 0);
  const totalDurationMs = results.reduce((acc, r) => acc + r.durationMs, 0);
  return { results, passed, failed, totalCalls, totalDurationMs };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const report = await runLongFormEval();
  console.log('\nGODMODƎ Long-Form Evaluation Release Gate');
  console.log('====================================================================');
  for (const r of report.results) {
    const tag = r.passed ? '[PASS]' : '[FAIL]';
    console.log(`${tag} ${r.id} (${r.durationMs}ms · calls=${r.calls}/${r.budget} · recoveries=${r.recoveries} · interventions=${r.interventions})`);
    console.log(`       ${r.detail}`);
  }
  console.log('====================================================================');
  console.log(`Total: ${report.passed} passed, ${report.failed} failed · ${report.totalCalls} calls · ${report.totalDurationMs}ms`);
  if (report.failed > 0) process.exit(1);
}
