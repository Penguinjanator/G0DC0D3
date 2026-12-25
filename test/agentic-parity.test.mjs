import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { TaskTimerManager } from '../src/task-timers.mjs';

async function waitFor(fn, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test('TaskTimerManager: one-shot, early wakeOn, cancel, and limit guard', async () => {
  const fired = [];
  const events = [];
  const fakeStore = {
    updateTask(_id, mut, type, data) {
      mut({ timers: [] });
      if (type) events.push({ type, data });
    },
  };
  const mgr = new TaskTimerManager({ store: fakeStore, onFire: (tid, payload) => fired.push({ tid, payload }) });
  try {
    // Validation: both durationSeconds and intervalSeconds rejected
    const bad = mgr.schedule('t1', { durationSeconds: 5, intervalSeconds: 10, prompt: 'oops' });
    assert.equal(bad.ok, false);

    // Arm a 60s timer with wakeOn='subagent' and trigger early wake
    const armed = mgr.schedule('t1', { durationSeconds: 60, prompt: 'Check subagent output', wakeOn: 'subagent', label: 'Subagent wait' });
    assert.equal(armed.ok, true);
    assert.equal(mgr.list('t1').length, 1);

    const woken = mgr.notifyEvent('t1', 'subagent', 'Worker w1 completed');
    assert.equal(woken, 1);
    assert.equal(mgr.list('t1').length, 0);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].payload.earlyWake, true);
    assert.equal(fired[0].payload.eventSummary, 'Worker w1 completed');

    // Enforce max 8 timers per task
    for (let i = 0; i < 8; i++) {
      assert.equal(mgr.schedule('t2', { durationSeconds: 300, prompt: `p${i}` }).ok, true);
    }
    const ninth = mgr.schedule('t2', { durationSeconds: 300, prompt: 'p8' });
    assert.equal(ninth.ok, false);
    assert.equal(ninth.error.code, 'TIMER_LIMIT');

    // Cancel all
    const cancelled = mgr.cancel('t2', 'all', 'cleanup');
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelledIds.length, 8);
    assert.equal(mgr.list('t2').length, 0);
  } finally {
    mgr.clearAll();
  }
});

test('End-to-end: task.schedule wait timer wakes idle task, ui.ask pauses & resumes, task.focus updates, workflow.run fans out', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-parity-')));
  const stepMap = new Map();
  let seenQuestionAnswers = null;
  let seenWorkflowResult = null;

  const mockProvider = {
    id: 'mock:parity',
    model: 'parity-model',
    label: 'Parity Model',
    kind: 'http',
    tier: 'frontier',
    available: true,
    async turn(ctx) {
      const task = ctx.task || {};
      const obj = String(task.objective || '');
      const followups = (task.followups || []).map(f => f.message || '').join('\n');
      const all = `${obj}\n${followups}`;
      const n = (stepMap.get(task.id) || 0) + 1;
      stepMap.set(task.id, n);

      // Subagent prompt from workflow.run
      if (obj.startsWith('Analyze module:')) {
        const mod = obj.replace('Analyze module:', '').trim();
        return { type: 'message', text: `Analyzed ${mod}: OK`, finish: 'done' };
      }

      // Scenario A: task.focus + task.schedule(1s) -> finish turn -> reactive wakeup -> complete
      if (all.includes('[TIMER_TEST]')) {
        if (all.includes('[Scheduled Wakeup')) {
          return {
            type: 'message',
            text: 'Woke up cleanly from wait timer and verified deployment.',
            finish: 'done',
          };
        }
        if (n === 1) {
          return {
            type: 'tool',
            calls: [
              { id: 'c_focus_1', name: 'task.focus', args: { focus: 'Arming deployment check timer' } },
              { id: 'c_sched_1', name: 'task.schedule', args: { durationSeconds: 1, label: 'Deploy check', prompt: 'Verify deployment health now.' } },
            ],
          };
        }
        return { type: 'message', text: 'Timer armed; waiting reactively for wakeup.', finish: 'done' };
      }

      // Scenario B: ui.ask -> pause -> user answers -> model receives answers
      if (all.includes('[ASK_TEST]')) {
        const askDone = (ctx.history || []).find(e => e.type === 'tool.completed' && e.data?.name === 'ui.ask');
        if (askDone) {
          seenQuestionAnswers = askDone.data.result;
          return { type: 'message', text: `Configured using ${JSON.stringify(askDone.data.result.answers)}.`, finish: 'done' };
        }
        return {
          type: 'tool',
          calls: [
            {
              id: 'c_ask_1',
              name: 'ui.ask',
              args: {
                title: 'Database Choice',
                questions: [
                  { id: 'db', question: 'Which database should we use?', options: ['SQLite (Recommended)', 'PostgreSQL'], multiSelect: false },
                ],
              },
            },
          ],
        };
      }

      // Scenario C: workflow.run parallel fan-out
      if (all.includes('[WORKFLOW_TEST]')) {
        const wfDone = (ctx.history || []).find(e => e.type === 'tool.completed' && e.data?.name === 'workflow.run');
        if (wfDone) {
          seenWorkflowResult = wfDone.data.result;
          return { type: 'message', text: `Workflow completed ${wfDone.data.result.succeeded}/${wfDone.data.result.total} items.`, finish: 'done' };
        }
        return {
          type: 'tool',
          calls: [
            {
              id: 'c_wf_1',
              name: 'workflow.run',
              args: {
                items: ['auth.mjs', 'billing.mjs', 'router.mjs', 'cache.mjs'],
                promptTemplate: 'Analyze module: {{item}}',
                role: 'explore',
                mode: 'read_only',
                concurrency: 2,
                maxTurnsPerItem: 2,
              },
            },
          ],
        };
      }

      return { type: 'message', text: 'Done.', finish: 'done' };
    },
    async close() {},
  };

  const app = await createApp({ dataDir: dir, providers: new Map([[mockProvider.id, mockProvider]]), auth: false });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const hdr = { 'content-type': 'application/json', 'x-g0d-request': '1' };

  try {
    // 1. Wait Timer + Reactive Wakeup + task.focus
    const r1 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ title: 'Timer Test', objective: '[TIMER_TEST] Wait 1s and verify deploy.', providerIds: [mockProvider.id] }),
    }).then(r => r.json());
    const t1 = r1.task.id;
    await fetch(`${baseUrl}/api/tasks/${t1}/run`, { method: 'POST', headers: hdr, body: '{}' });

    const woken = await waitFor(async () => {
      const d = await fetch(`${baseUrl}/api/tasks/${t1}`).then(r => r.json());
      const hasWakeReply = (d.events || []).some(e => e.type === 'model.response' && String(e.data?.response?.text || '').includes('Woke up cleanly'));
      return d.task.status === 'completed' && hasWakeReply ? d : null;
    }, 8000);
    assert.equal(woken.task.liveFocus, 'Arming deployment check timer');
    assert.equal((woken.events || []).some(e => e.type === 'timer.scheduled'), true);
    assert.equal((woken.events || []).some(e => e.type === 'timer.fired'), true);

    // 2. Structured ui.ask multi-choice pause + POST /question resume
    const r2 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ title: 'Ask Test', objective: '[ASK_TEST] Pick DB.', providerIds: [mockProvider.id] }),
    }).then(r => r.json());
    const t2 = r2.task.id;
    await fetch(`${baseUrl}/api/tasks/${t2}/run`, { method: 'POST', headers: hdr, body: '{}' });

    const waiting = await waitFor(async () => {
      const d = await fetch(`${baseUrl}/api/tasks/${t2}`).then(r => r.json());
      return d.task.status === 'waiting_input' && d.task.pendingQuestion ? d : null;
    }, 6000);
    assert.equal(waiting.task.blocker?.code, 'QUESTION_PENDING');
    assert.equal(waiting.task.pendingQuestion.questions.length, 1);

    const ansRes = await fetch(`${baseUrl}/api/tasks/${t2}/question`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        questionId: waiting.task.pendingQuestion.id,
        answers: [{ id: 'db', selected: [], other: 'PostgreSQL with pgvector' }],
      }),
    }).then(r => r.json());
    assert.equal(ansRes.resumed, true);

    await waitFor(async () => {
      const d = await fetch(`${baseUrl}/api/tasks/${t2}`).then(r => r.json());
      return d.task.status === 'completed' && seenQuestionAnswers ? d : null;
    }, 6000);
    assert.equal(seenQuestionAnswers.answered, true);
    assert.deepEqual(seenQuestionAnswers.answers[0].selected, []);
    assert.equal(seenQuestionAnswers.answers[0].other, 'PostgreSQL with pgvector');

    // 3. workflow.run parallel fan-out
    const r3 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ title: 'Workflow Test', objective: '[WORKFLOW_TEST] Fan out 4 modules.', providerIds: [mockProvider.id] }),
    }).then(r => r.json());
    const t3 = r3.task.id;
    await fetch(`${baseUrl}/api/tasks/${t3}/run`, { method: 'POST', headers: hdr, body: '{}' });

    await waitFor(async () => {
      const d = await fetch(`${baseUrl}/api/tasks/${t3}`).then(r => r.json());
      return d.task.status === 'completed' && seenWorkflowResult ? d : null;
    }, 10000);
    assert.equal(seenWorkflowResult.total, 4);
    assert.equal(seenWorkflowResult.succeeded, 4);
    assert.equal(seenWorkflowResult.failed, 0);
    assert.deepEqual(seenWorkflowResult.results.map(x => x.item), ['auth.mjs', 'billing.mjs', 'router.mjs', 'cache.mjs']);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
