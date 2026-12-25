// Four builders share the lead's call budget. Count silent permission failures
// separately from owner prompts, even when the lead can finish the work itself.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { evaluateTask } from '../src/evaluator.mjs';
import { PERMISSION_PRESETS } from '../src/permissions.mjs';
import { deriveTaskStatusView } from '../src/completion-ledger.mjs';

const parts = [
  ['add', 'a+b', 7], ['multiply', 'a*b', 12], ['subtract', 'a-b', 1], ['max', 'Math.max(a,b)', 4],
];
const tool = calls => ({ type: 'tool', calls });
const message = text => ({ type: 'message', finish: 'done', text });
const model = (id, turn) => ({ id, label: id, model: id, kind: 'http', available: true, turn });

async function exercise(mode) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'g0d-workers-')));
  let runtime;
  try {
    const workspace = join(root, 'work');
    await mkdir(workspace);
    const suite = parts.map(([name, , expected]) =>
      `require("node:assert").equal(require("./${name}")(4,3),${expected});`).join('\n');
    await writeFile(join(workspace, 'test.js'), suite);
    let leadTurns = 0, workerTurns = 0, accessStops = 0, checks = 0, questions = 0, approvals = 0;
    const retries = [];
    const workers = parts.map(([name, expression]) => {
      const path = name + '.js';
      const command = 'node --check ' + path;
      const content = 'module.exports=(a,b)=>' + expression + ';';
      let step = 0;
      return model('worker-' + name, async ctx => {
        workerTurns++;
        if (++step === 1) return tool([{ id: 'read-' + name, name: 'repo.read', args: { path: 'test.js' } }]);
        if (step === 2) return tool([{ id: 'write-' + name, name: 'repo.write', args: { path, content } }]);
        if (step === 3) return tool([{ id: 'syntax-' + name, name: 'process.run', args: { command } }]);
        const run = ctx.history.find(e => e.type === 'tool.completed' && e.data.name === 'process.run')?.data.result;
        if (run?.exitCode === 0) {
          checks++;
          return message('Implemented and checked ' + name);
        }
        assert.equal(run?.error?.code, 'PERMISSION_DENIED');
        accessStops++;
        retries.push(command);
        return message('Implemented ' + name + '. Lead must check syntax.');
      });
    });
    const lead = model('lead', async () => {
      if (++leadTurns === 1) return tool(workers.map((worker, i) => ({
        id: 'job-' + i, name: 'agent.spawn',
        args: { mode: 'worktree', role: 'builder', model: worker.id,
          prompt: 'Read the test and implement ' + parts[i][0] + '.js, then check syntax.' },
      })));
      if (leadTurns === 2) return tool(workers.map((_, i) => ({
        id: 'adopt-' + i, name: 'agent.adopt', args: { workerId: 'job-' + i, paths: [parts[i][0] + '.js'] },
      })));
      if (retries.length && mode !== 'deny') {
        return tool([{ id: 'retry-' + leadTurns, name: 'process.run', args: { command: retries.shift() } }]);
      }
      return message('Integrated arithmetic helpers. Run the registered suite.');
    });
    const providers = new Map([lead, ...workers].map(p => [p.id, p]));
    runtime = new Runtime({ dataDir: join(root, 'state'), providers, startScheduler: false, evaluator: evaluateTask });
    const permissionRules = PERMISSION_PRESETS[mode] || [
      ...PERMISSION_PRESETS.balanced, { tool: 'process.run', pattern: 'node --check *', action: mode },
    ];
    const { id } = await runtime.createTask({
      workspace, workspaceMode: 'copy', providers: [...providers.keys()], permissionRules,
      objective: 'Delegate the four arithmetic helpers, verify their syntax and integrate them.',
      policy: { mode: 'adaptive', learning: false, maxCalls: 60 }, execution: { enabled: true, network: false },
      checks: [{ name: 'Arithmetic', command: 'node test.js' }], acceptance: { mode: 'owner' },
    });
    for (;;) {
      await runtime.run(id);
      const state = runtime.getTask(id);
      if (state.pendingQuestion) questions++;
      const a = state.pendingApproval;
      if (!a) break;
      assert.ok(++approvals <= 4 && a.tool === 'process.run' && /^node --check (add|subtract|max|multiply)\.js$/.test(a.args.command));
      runtime.resolveApproval(id, { decision: 'once', argsHash: a.argsHash, approvalId: a.id, resume: false });
      runtime.resume(id);
    }
    const end = runtime.getTask(id);
    const routine = ['balanced', 'autonomous'].includes(mode);
    const retriesByLead = ['safe', 'ask'].includes(mode) ? 4 : 0;
    const runs = runtime.getOperations(id).filter(op => op.name === 'process.run');
    assert.equal(runs.length, retriesByLead);
    assert.ok(runs.every(op => op.result.exitCode === 0 && op.result.network === false));
    assert.equal(end.verification?.status, 'pass');
    assert.equal(checks, routine ? 4 : 0);
    assert.equal(accessStops, routine ? 0 : 4);
    assert.equal(approvals, retriesByLead);
    assert.equal(questions, 0);
    assert.equal(leadTurns, 3 + retriesByLead);
    assert.equal(workerTurns, 16);
    return { mode, leadTurns, workerTurns, accessStops, checks, approvals, questions, phase: deriveTaskStatusView(end).phase };
  } finally {
    await runtime?.close();
    await rm(root, { force: true, recursive: true });
  }
}

const results = [];
for (const mode of ['safe', 'balanced', 'autonomous', 'ask', 'deny']) results.push(await exercise(mode));
console.table(results);
