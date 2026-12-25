import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeQuestions, normalizeQuestionAnswers } from '../src/questions.mjs';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const questions = [
  { id: 'db', question: 'Which database?', options: ['SQLite (Recommended)', 'PostgreSQL'], multiSelect: false },
  { id: 'checks', question: 'Which checks?', options: ['Unit tests', 'Browser smoke'], multiSelect: true },
];
const answers = [
  { id: 'db', selected: ['SQLite (Recommended)'] },
  { id: 'checks', selected: ['Unit tests', 'Browser smoke'], other: 'Also check accessibility' },
];

test('question normalization rejects ambiguous IDs, blank text and duplicate choices', () => {
  assert.deepEqual(normalizeQuestions([{ question: ' Pick one ', options: [' A ', 'B'] }]), [
    { id: 'q1', question: 'Pick one', options: ['A', 'B'], multiSelect: false },
  ]);
  for (const input of [
    [{ ...questions[0], id: ' ' }], [questions[0], questions[0]],
    [{ ...questions[0], question: ' ' }], [{ ...questions[0], options: ['A', ' '] }],
    [{ ...questions[0], options: ['A', ' A '] }],
    [{ ...questions[0], id: 'q2' }, { ...questions[1], id: undefined }],
  ]) assert.throws(() => normalizeQuestions(input), { code: 'INVALID_QUESTION' });
});

test('answers match IDs, preserve custom text separately and never infer consent on Skip', () => {
  const result = normalizeQuestionAnswers(questions, [answers[1], { ...answers[0], question: 'spoofed question' }]);
  assert.deepEqual(result, answers.map((a, i) => ({ ...a, question: questions[i].question })));
  assert.deepEqual(normalizeQuestionAnswers([questions[0]], [{ id: 'db', other: '  DuckDB  ' }]), [
    { id: 'db', question: 'Which database?', selected: [], other: 'DuckDB' },
  ]);
  assert.deepEqual(normalizeQuestionAnswers(questions, answers, true), questions.map(q => ({ id: q.id, question: q.question, selected: [] })));
});

test('invalid or incomplete answers cannot silently become a user decision', () => {
  for (const input of [
    null, [], [answers[0]], [answers[0], answers[0]], [{ ...answers[0], id: 'unknown' }, answers[1]],
    [null, answers[1]], [{ id: 'db' }, answers[1]],
    [{ id: 'db', selected: ['invented'] }, answers[1]],
    [{ id: 'db', selected: questions[0].options }, answers[1]],
    [{ ...answers[0], other: 'conflicting custom answer' }, answers[1]],
    [{ ...answers[0], selected: 'SQLite (Recommended)' }, answers[1]],
    [{ ...answers[0], other: 42 }, answers[1]],
    [{ id: 'db', other: 'a'.repeat(1001) }, answers[1]],
    [answers[0], { id: 'checks', selected: ['Unit tests', 'Unit tests'] }],
    [answers[0], { id: 'checks', selected: [42] }],
  ]) assert.throws(() => normalizeQuestionAnswers(questions, input), { code: 'INVALID_QUESTION' });
});

function providerFor(seen) {
  return {
    id: 'mock:choices', model: 'choices', label: 'Choices test', kind: 'http', tier: 'frontier', available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true },
    async turn(ctx) {
      const completed = ctx.history.find(e => e.type === 'tool.completed' && e.data?.name === 'ui.ask');
      if (completed) {
        seen.set(ctx.task.id, completed.data.result);
        return { type: 'message', text: 'Your preferences are recorded.', finish: 'done' };
      }
      return { type: 'tool', calls: [{ id: 'ask-1', name: 'ui.ask', args: { title: 'Set up your project', questions } }] };
    },
  };
}

async function startApp(dir, seen) {
  const provider = providerFor(seen);
  const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[provider.id, provider]]), cliDiscovery: { probes: [] }, startScheduler: false });
  const root = await app.listen(0);
  const post = async (url, body) => {
    const response = await fetch(root + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const ask = async () => {
    const response = await post('/api/conversations', { title: 'Choose project preferences', objective: 'Ask me to choose a database and checks.', providerIds: [provider.id] });
    assert.equal(response.status, 201);
    const id = response.body.task.id;
    await app.runtime.run(id);
    assert.equal(app.runtime.getTask(id).status, 'waiting_input');
    return app.runtime.getTask(id);
  };
  return { app, root, post, ask };
}

async function until(fn) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for question flow');
}

test('pending questions survive restart; invalid/stale answers and failed persistence leave them intact', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-question-restart-'));
  const seen = new Map();
  let server;
  try {
    server = await startApp(dir, seen);
    const task = await server.ask();
    await server.app.close();
    server = await startApp(dir, seen);
    const { app, post } = server;
    assert.deepEqual(app.runtime.getTask(task.id).pendingQuestion, task.pendingQuestion);
    const url = `/api/tasks/${task.id}/question`;
    for (const body of [
      { answers }, { questionId: 'stale', answers },
      { questionId: task.pendingQuestion.id, answers: [{ id: 'db', selected: ['fake'] }, answers[1]] },
    ]) {
      assert.equal((await post(url, body)).status, 400);
      assert.deepEqual(app.runtime.getTask(task.id).pendingQuestion, task.pendingQuestion);
      assert.equal(app.runtime.getOperations(task.id).find(op => op.name === 'ui.ask').status, 'prepared');
    }
    const store = app.runtime.store;
    const updateTask = store.updateTask;
    store.updateTask = function(id, mutate, type, data) {
      if (type === 'question.answered') throw new Error('injected storage failure');
      return updateTask.call(this, id, mutate, type, data);
    };
    try {
      await assert.rejects(app.runtime.answerQuestion(task.id, { questionId: task.pendingQuestion.id, answers }), /injected storage failure/);
    } finally { store.updateTask = updateTask; }
    assert.equal(app.runtime.getOperations(task.id).find(op => op.name === 'ui.ask').status, 'prepared');
    assert.deepEqual(app.runtime.getTask(task.id).pendingQuestion, task.pendingQuestion);
    const response = await post(url, { questionId: task.pendingQuestion.id, answers });
    assert.equal(response.status, 200);
    await until(() => seen.has(task.id) && app.runtime.getTask(task.id).status === 'completed');
    assert.deepEqual(seen.get(task.id).answers, normalizeQuestionAnswers(questions, answers));
    assert.equal((await post(url, { questionId: task.pendingQuestion.id, answers })).body.code, 'NO_PENDING_QUESTION');
  } finally {
    await server?.app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Chromium: clickable single/multi choices, custom input, refresh, keyboard, Submit and Skip resume the model', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-question-ui-'));
  const seen = new Map();
  const pool = new BrowserPool();
  const sid = 'question-ui';
  let server;
  try {
    server = await startApp(dir, seen);
    // The initial refresh can finish before first-run setup opens. Defer it
    // in this disposable profile before navigation so it cannot cover a radio.
    const setup = await server.post('/api/setup', { version: 1, status: 'deferred' });
    assert.equal(setup.status, 200);
    assert.equal(setup.body.setup.status, 'deferred');
    const task = await server.ask();
    await pool.open(sid, { url: server.root, viewport: { width: 1280, height: 900 }, waitMs: 700 }, { privacy: { localOnly: false } });
    const evaluate = async expression => JSON.parse((await pool.evaluate(sid, { expression })).result);
    const act = async args => {
      const send = () => pool.act(sid, { waitMs: 50, ...args }, { privacy: { localOnly: false } });
      try { return await send(); }
      catch (error) {
        // A refresh or resize can move the question under the sticky footer.
        // Occlusion is reported before dispatch. Never retry an accepted action.
        if (error.code !== 'BROWSER_ELEMENT_OCCLUDED' || !args.selector) throw error;
        await waitFor(() => evaluate(`(() => {
          const field = document.querySelector(${JSON.stringify(args.selector)});
          if (!field || refreshing || field.disabled) return false;
          field.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = field.getBoundingClientRect();
          return field.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        })()`), `uncovered question control ${args.selector}`);
        return send();
      }
    };
    const typeChoice = async (selector, text, clear = false) => {
      const field = `document.querySelector(${JSON.stringify(selector)})`;
      const type = () => act({ action: 'type', selector, text, clear });
      try { await type(); }
      catch (error) {
        // A refresh can move focus between the click and CDP's pre-insert check.
        // Resolve the same empty field once more. Never repeat an insertion.
        if (error.code !== 'BROWSER_ELEMENT_NOT_EDITABLE') throw error;
        await waitFor(() => evaluate(`!refreshing && ${field}?.matches(':enabled')`), `ready choice ${selector}`);
        if (!await evaluate(`${field}.value === ''`)) throw error;
        await type();
      }
      assert.equal(await evaluate(`${field}.value === ${JSON.stringify(text)}`), true, selector);
    };
    await waitFor(() => evaluate(`typeof selectTask === 'function' && Boolean(window.G0DApp && !refreshing && document.querySelector('#connection.online'))`), 'question fixture initial refresh', 30000);
    await evaluate(`(() => { window.__choiceErrors = []; window.addEventListener('error', e => __choiceErrors.push(e.message)); window.addEventListener('unhandledrejection', e => __choiceErrors.push(String(e.reason))); window.addEventListener('securitypolicyviolation', e => __choiceErrors.push(e.violatedDirective)); return true; })()`);
    await evaluate(`selectTask(${JSON.stringify(task.id)}).then(() => true)`);
    await until(() => evaluate(`!document.querySelector('#question-banner').classList.contains('hidden')`));
    // A question first rendered during a load must become interactive after reconnecting.
    await evaluate(`(() => { renderQuestionBanner(null); renderQuestionBanner(selectedData.task, true); renderQuestionBanner(selectedData.task, false); return true; })()`);
    assert.equal(await evaluate(`document.querySelectorAll('#question-banner input:checked').length`), 0);
    assert.equal(await evaluate(`document.querySelector('#question-submit-btn').disabled`), true);
    assert.equal(await evaluate(`document.querySelectorAll('#question-banner fieldset > legend').length`), 2);
    assert.equal(await evaluate(`document.querySelector('#question-banner input[type=radio]').getBoundingClientRect().width <= 20`), true);
    const db = '[data-question-id="db"]';
    const checks = '[data-question-id="checks"]';
    await act({ action: 'click', selector: `${db} input[value="SQLite (Recommended)"]` });
    await typeChoice(`${db} .question-other-input`, 'DuckDB', true);
    assert.equal(await evaluate(`document.querySelectorAll('${db} input:checked').length`), 0);
    await act({ action: 'click', selector: `${db} input[value="SQLite (Recommended)"]` });
    await until(() => evaluate(`Boolean(document.querySelector('${db} input:checked'))`));
    assert.equal(await evaluate(`document.querySelector('${db} .question-other-input').value === ''`), true);
    // CDP clicks on styled radio labels may not place native focus on the
    // radio on all Chromium hosts. Focus the current option before testing navigation.
    await evaluate(`(() => { document.querySelector('${db} input:checked').focus(); return true; })()`);
    await act({ action: 'press', key: 'ArrowRight' });
    await until(() => evaluate(`document.querySelector('${db} input:checked')?.value === 'PostgreSQL'`));
    assert.equal(await evaluate(`document.querySelector('${db} input:checked').value === 'PostgreSQL'`), true);
    await act({ action: 'click', selector: `${checks} input[value="Unit tests"]` });
    await act({ action: 'click', selector: `${checks} input[value="Browser smoke"]` });
    await typeChoice(`${checks} .question-other-input`, 'Also check accessibility');
    await evaluate('refresh().then(() => true)');
    assert.equal(await evaluate(`document.querySelectorAll('#question-banner input:checked').length`), 3);
    assert.equal(await evaluate(`document.querySelector('#question-submit-btn').disabled`), false);
    assert.equal(await evaluate(`document.querySelectorAll('#question-banner [style]').length`), 0);
    if (process.env.G0D_CHOICES_SCREENSHOT) {
      await pool.screenshot(sid, {});
      await fs.writeFile(process.env.G0D_CHOICES_SCREENSHOT, pool.sessions.get(sid).latestScreenshot);
    }
    await act({ action: 'click', selector: '#question-submit-btn' });
    await until(() => seen.has(task.id) && server.app.runtime.getTask(task.id).status === 'completed');
    assert.deepEqual(seen.get(task.id).answers, normalizeQuestionAnswers(questions, [{ id: 'db', selected: ['PostgreSQL'] }, answers[1]]));
    const skipTask = await server.ask();
    await evaluate(`selectTask(${JSON.stringify(skipTask.id)}).then(() => true)`);
    await act({ action: 'click', selector: `${db} input[value="SQLite (Recommended)"]` });
    await act({ action: 'click', selector: '#question-skip-btn' });
    await until(() => seen.has(skipTask.id));
    assert.equal(seen.get(skipTask.id).answered, false);
    assert.equal(seen.get(skipTask.id).skipped, true);
    assert.deepEqual(seen.get(skipTask.id).answers, normalizeQuestionAnswers(questions, [], true));
    assert.deepEqual(await evaluate('window.__choiceErrors'), []);

    // Maximum-sized model-generated content must remain text and fit a narrow viewport.
    const longTask = await server.ask();
    const literal = '<img src=x onerror="window.__choiceInjected=true">';
    server.app.runtime.store.updateTask(longTask.id, current => {
      current.pendingQuestion.questions = Array.from({ length: 4 }, (_, i) => ({
        id: `long-${i}`, question: `${literal} ${'Question text '.repeat(25)}`,
        options: Array.from({ length: 6 }, (_, j) => `${j}: ${'Long option '.repeat(12)}`), multiSelect: false,
      }));
      return current;
    });
    // Resize the live tab like the Conclave narrow-layout smoke test. A second
    // navigation races app startup on Windows and discards the error listeners.
    await pool.sessions.get(sid).send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: false,
    });
    await evaluate('refresh().then(() => true)');
    await waitFor(() => evaluate(`Boolean(innerWidth === 390 && innerHeight === 844 && window.G0DApp &&
      !refreshing && document.querySelector('#connection.online'))`), 'question fixture mobile refresh', 30000);
    await evaluate(`selectTask(${JSON.stringify(longTask.id)}).then(() => true)`);
    assert.equal(await evaluate(`document.querySelectorAll('dialog[open]').length`), 0);
    assert.equal(await evaluate(`document.querySelectorAll('#question-banner img').length`), 0);
    assert.equal(await evaluate(`document.querySelector('#question-banner legend').textContent.includes(${JSON.stringify(literal)})`), true);
    assert.equal(await evaluate(`document.querySelector('#question-banner').scrollWidth <= document.querySelector('#question-banner').clientWidth + 1`), true);
    assert.equal(await evaluate(`document.querySelector('#question-submit-btn').getBoundingClientRect().bottom <= innerHeight`), true);
    await typeChoice('[data-question-id="long-3"] .question-other-input', 'Final custom choice');
    assert.deepEqual(await evaluate('window.__choiceErrors'), []);
    if (process.env.G0D_CHOICES_SCREENSHOT) {
      await pool.screenshot(sid, {});
      await fs.writeFile(process.env.G0D_CHOICES_SCREENSHOT.replace('.png', '-mobile.png'), pool.sessions.get(sid).latestScreenshot);
    }
  } finally {
    await pool.closeAll();
    await server?.app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
