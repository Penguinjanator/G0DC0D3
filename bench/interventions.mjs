// Script only model responses. Approvals, file writes, sandbox commands, the
// operation journal and final verification all go through the production path.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { evaluateTask } from '../src/evaluator.mjs';
import { PERMISSION_PRESETS } from '../src/permissions.mjs';
import { deriveTaskStatusView } from '../src/completion-ledger.mjs';

const commands = ['node --check sum.js', 'node test.js', 'node build.js'];
const cases = [
  // preset, reviewer, registered test, expected approvals, expected reviews
  ['safe', false, false, 3, 0],
  ['acceptEdits', false, false, 3, 0],
  ['auto', false, false, 3, 0],
  ['auto', true, false, 0, 3],
  ['permissive', false, false, 0, 0],
  ['review', false, false, 4, 0],
  ['balanced', false, false, 0, 0],
  ['autonomous', true, false, 0, 0],
  ['balanced', false, true, 0, 0],
  ['autonomous', true, true, 0, 0],
];

async function exercise([preset, reviewer, registered, expectedApprovals, expectedScreens]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'g0d-interventions-')));
  let runtime, id, turns = 0, screens = 0, approvals = 0;
  try {
    const workspace = join(root, 'project');
    await mkdir(workspace);
    const source = 'module.exports=(a,b)=>a+b;';
    await writeFile(join(workspace, 'test.js'), 'require("node:assert").equal(require("./sum")(2,3),5)');
    await writeFile(join(workspace, 'build.js'), 'require("node:fs").copyFileSync("sum.js","bundle.js")');
    const provider = {
      id: 'synthetic', kind: 'local', available: true, model: 'fixture',
      async turn() {
        const step = runtime.getOperations(id).filter(o => o.status === 'succeeded').length;
        const callId = 'step-' + (++turns);
        if (step === 0) return { type: 'tool', calls: [{ id: callId, name: 'repo.write',
          args: { path: 'sum.js', content: source, expectedHash: null } }] };
        if (step <= commands.length) return { type: 'tool', calls: [{ id: callId, name: 'process.run',
          args: { command: commands[step - 1] } }] };
        return { type: 'message', text: 'Implemented addition and built bundle.js.', finish: 'done' };
      },
      async draft() {
        screens++;
        return { text: '{"decision":"allow","riskLevel":"low","reason":"Offline fixture command."}' };
      },
    };
    runtime = new Runtime({ dataDir: join(root, 'state'), evaluator: evaluateTask,
      providers: new Map([[provider.id, provider]]), startScheduler: false });
    if (reviewer) runtime.updateOverseer({ enabled: true, providerId: provider.id,
      autoJudgeAmbiguous: false, autoUnblockStuck: false });
    const task = await runtime.createTask({
      objective: 'Implement addition. Check syntax, test and build.', workspace, workspaceMode: 'copy',
      acceptance: { mode: 'owner' }, providers: [provider.id], execution: { enabled: true, network: false },
      policy: { mode: 'adaptive', learning: false, maxCalls: 18 }, permissionRules: PERMISSION_PRESETS[preset],
      checks: registered ? [{ name: 'Addition', command: 'node test.js' }] : [],
    });
    id = task.id;
    for (;;) {
      await runtime.run(id);
      const a = runtime.getTask(id).pendingApproval;
      if (!a) break;
      assert.ok(++approvals <= expectedApprovals, preset + ' unexpected approval for ' + a.target);
      runtime.resolveApproval(id, { decision: 'once', approvalId: a.id, argsHash: a.argsHash, resume: false });
      runtime.resume(id);
    }
    const end = runtime.getTask(id);
    const runs = runtime.getOperations(id).filter(op => op.name === 'process.run');
    assert.deepEqual(runs.map(op => op.args.command), commands);
    assert.ok(runs.every(op => op.result?.exitCode === 0 && op.result?.network === false));
    assert.equal(await readFile(join(workspace, 'bundle.js'), 'utf8'), source);
    assert.equal(turns, 5);
    assert.equal(approvals, expectedApprovals);
    assert.equal(screens, expectedScreens);
    const outcome = deriveTaskStatusView(end).phase;
    assert.equal(outcome, registered ? 'completed' : 'ready_for_review');
    assert.equal(end.verification.status, registered ? 'pass' : 'unknown');
    return { preset, reviewer, registered, approvals, turns, screens, outcome };
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}

const results = [];
for (const scenario of cases) results.push(await exercise(scenario));
console.table(results);

await import('./worker-interventions.mjs');
