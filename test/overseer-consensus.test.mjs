import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Runtime } from '../src/runtime.mjs';
import { normalizeOverseerSettings } from '../src/overseer.mjs';
import { evaluateOverseerConsensus } from '../src/overseer-consensus.mjs';
import { normalizePolicy } from '../src/context-builder.mjs';
import { gitInit } from '../src/git.mjs';

function mockReviewer(id, label, verdictFn) {
  let calls = 0;
  return {
    id,
    label,
    kind: 'http',
    tier: 'frontier',
    available: true,
    async draft(prompt) {
      calls += 1;
      const out = verdictFn(calls, prompt);
      return { text: JSON.stringify(out) };
    },
  };
}

test('Overseer Consensus settings validate quorum, rounds, models (max 4), budget multiplier, and consensus posture', () => {
  const s = normalizeOverseerSettings({
    enabled: true,
    posture: 'consensus',
    consensusModels: ['m1', 'm2', 'm1', 'm3', 'm4', 'm5'],
    consensusQuorum: 'majority',
    consensusMaxRounds: 4,
    consensusBudgetMultiplier: 2,
  });
  assert.equal(s.enabled, true);
  assert.equal(s.posture, 'consensus');
  assert.equal(s.consensusEnabled, true);
  assert.deepEqual(s.consensusModels, ['m1', 'm2', 'm3', 'm4']);
  assert.equal(s.consensusQuorum, 'majority');
  assert.equal(s.consensusMaxRounds, 4);
  assert.equal(s.consensusBudgetMultiplier, 2);

  assert.throws(() => normalizeOverseerSettings({ consensusQuorum: 'invalid' }), { code: 'INVALID_OVERSEER' });
  assert.throws(() => normalizeOverseerSettings({ consensusMaxRounds: 99 }), { code: 'INVALID_OVERSEER' });
  assert.throws(() => normalizeOverseerSettings({ consensusBudgetMultiplier: 7 }), { code: 'INVALID_OVERSEER' });
});

test('evaluateOverseerConsensus enforces unanimous vs majority quorum and synthesizes dissenter feedback', async () => {
  const r1 = mockReviewer('rev-1', 'Reviewer One', () => ({ verdict: 'approve', completenessScore: 95, gaps: [], guidance: '', reason: 'Looks solid' }));
  const r2 = mockReviewer('rev-2', 'Reviewer Two', () => ({ verdict: 'approve', completenessScore: 90, gaps: [], guidance: '', reason: 'Verified' }));
  const r3 = mockReviewer('rev-3', 'Reviewer Three', () => ({ verdict: 'needs_work', completenessScore: 60, gaps: ['missing null check'], guidance: 'Add null guard in parse()', reason: 'Incomplete' }));

  const task = { id: 't1', objective: 'Implement safe parser with full edge-case handling', followups: [] };
  const unan = await evaluateOverseerConsensus({
    reviewers: [r1, r2, r3],
    task,
    replyText: 'Implemented parse().',
    modifiedFiles: ['src/parse.mjs'],
    quorum: 'unanimous',
    round: 1,
    maxRounds: 3,
  });
  assert.equal(unan.ok, true);
  assert.equal(unan.consensusReached, false);
  assert.equal(unan.approvedCount, 2);
  assert.equal(unan.rejectedCount, 1);
  assert.match(unan.mergedFeedback, /Reviewer Three/);
  assert.match(unan.mergedFeedback, /missing null check/);

  const maj = await evaluateOverseerConsensus({
    reviewers: [r1, r2, r3],
    task,
    replyText: 'Implemented parse().',
    modifiedFiles: ['src/parse.mjs'],
    quorum: 'majority',
    round: 1,
    maxRounds: 3,
  });
  assert.equal(maj.ok, true);
  assert.equal(maj.consensusReached, true);
  assert.equal(maj.approvedCount, 2);
  assert.equal(maj.mergedFeedback, '');
});

test('Runtime Consensus Gate blocks premature ship, boosts call budget, feeds back dissenter critique, and ships once consensus is reached', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-consensus-e2e-')));
  const ws = path.join(dir, 'ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'app.mjs'), 'export const v = 0;\n', 'utf8');
  await gitInit(ws);

  let workerTurns = 0;
  let sawConsensusFeedback = false;
  const worker = {
    id: 'worker-1',
    label: 'Worker Model',
    kind: 'http',
    tier: 'frontier',
    available: true,
    async turn(context) {
      workerTurns += 1;
      if (workerTurns === 1) {
        return {
          type: 'tool',
          calls: [{ id: 'w1', name: 'repo.write', args: { path: 'app.mjs', content: 'export const v = 1;\n' } }],
        };
      }
      if (workerTurns === 2) {
        return { type: 'message', finish: 'done', text: 'Updated app.mjs to v = 1.' };
      }
      if (String(context.task?.overseerGuidance || '').includes('export helper()')) {
        sawConsensusFeedback = true;
      }
      if (workerTurns === 3) {
        return {
          type: 'tool',
          calls: [{ id: 'w2', name: 'repo.write', args: { path: 'app.mjs', content: 'export const v = 1;\nexport const helper = () => true;\n' } }],
        };
      }
      return { type: 'message', finish: 'done', text: 'Updated app.mjs with v = 1 and exported helper().' };
    },
  };

  const revA = mockReviewer('rev-a', 'Claude Reviewer', () => ({
    verdict: 'approve', completenessScore: 95, gaps: [], guidance: '', reason: 'Good',
  }));
  const revB = mockReviewer('rev-b', 'Gemini Reviewer', (callIdx) => (
    callIdx === 1
      ? { verdict: 'needs_work', completenessScore: 65, gaps: ['missing helper export'], guidance: 'Please export helper() in app.mjs before shipping.', reason: 'Missing helper' }
      : { verdict: 'approve', completenessScore: 98, gaps: [], guidance: '', reason: 'All gaps addressed' }
  ));

  const runtime = new Runtime({
    dataDir: path.join(dir, 'state'),
    providers: new Map([['worker-1', worker], ['rev-a', revA], ['rev-b', revB]]),
  });
  t.after(async () => {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  runtime.updateOverseer({
    enabled: true,
    posture: 'consensus',
    providerId: 'rev-a',
    consensusEnabled: true,
    consensusModels: ['rev-a', 'rev-b'],
    consensusQuorum: 'unanimous',
    consensusMaxRounds: 3,
    consensusBudgetMultiplier: 2,
  });

  const task = await runtime.createTask({
    title: 'Consensus E2E',
    objective: 'Update app.mjs with v = 1 and export helper() with verified completeness before shipping.',
    workspace: ws,
    providers: ['worker-1'],
    policy: normalizePolicy({ mode: 'adaptive', maxCalls: 20, maxAttempts: 4 }),
  });

  const done = await runtime.run(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(sawConsensusFeedback, true, 'worker must receive merged consensus feedback on revision round');
  assert.equal(done.policy.maxCalls, 40, 'budget boost multiplier (2x) must scale maxCalls from 20 -> 40');

  const events = runtime.getEvents(task.id);
  const consensusEvents = events.filter(e => e.type === 'overseer.consensus');
  assert.equal(consensusEvents.length, 2, 'should record round 1 rejection and round 2 approval');
  assert.equal(consensusEvents[0].data.consensusReached, false);
  assert.equal(consensusEvents[0].data.approvedCount, 1);
  assert.equal(consensusEvents[0].data.rejectedCount, 1);
  assert.equal(consensusEvents[1].data.consensusReached, true);
  assert.equal(consensusEvents[1].data.approvedCount, 2);

  const finalCode = await fs.readFile(path.join(ws, 'app.mjs'), 'utf8');
  assert.match(finalCode, /export const helper/);
});
