// Real Chromium UI, local fixture models only. No user state or paid inference.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loops-ui-'));
const provider = { id: 'mock:loops-ui', label: 'Loops smoke model', kind: 'http', available: true,
  capabilities: { tools: true, nativeTools: true, portableContext: true },
  async turn() { return { type: 'message', text: 'Fixture task verified.', finish: 'done' }; },
  async draft() { return { type: 'message', text: JSON.stringify({ action: 'continue', prompt: 'Check another edge case.', reason: 'Fixture continuation' }) }; },
};
const app = await createApp({ dataDir: dir, auth: false, providers: new Map([[provider.id, provider]]), cliDiscovery: { probes: [] }, startScheduler: false });
const base = await app.listen(0);
const pool = new BrowserPool();
const sid = 'loops-smoke';
const ev = async expression => {
  const value = (await pool.evaluate(sid, { expression })).result;
  try { return JSON.parse(value); } catch { return value; }
};
const click = selector => pool.act(sid, { action: 'click', selector, waitMs: 80 }, { privacy: { localOnly: false } });
const fill = (id, value) => ev(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true; })()`);
const until = async predicate => {
  for (let i = 0; i < 160; i++) { if (await predicate()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('UI state did not settle');
};
const control = (id, action) => `[data-loop-kind="autopilot"][data-loop-id="${id}"][data-loop-control="${action}"]`;
try {
  await pool.open(sid, { url: base, viewport: { width: 1280, height: 900 }, waitMs: 600 }, { privacy: { localOnly: false } });
  await ev(`(() => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); window.__loopErrors = []; addEventListener('error', e => __loopErrors.push(e.message)); addEventListener('securitypolicyviolation', e => __loopErrors.push(e.violatedDirective)); G0DLoops.open(); return true; })()`);
  assert.equal(await ev(`document.querySelector('[data-loops-tab="autopilot"]').getAttribute('aria-selected') === 'true'`), true);
  await click('[data-loops-start-minutes="5"]');
  assert.match(await ev(`document.querySelector('.loops-error-banner').textContent`), /goal/i);
  await ev(`(() => { localStorage.setItem('g0dc0d3.defaults', JSON.stringify({policy: {maxCalls: 17}})); return true; })()`);
  await fill('loops-launch-goal', 'Audit this synthetic task and verify the result.');
  assert.equal(await ev("document.activeElement.id"), 'loops-launch-goal');
  assert.equal(await ev("!!document.querySelector('#loops-launch-error')"), false);
  await fill('loops-launch-driver', 'twin');
  assert.match(await ev("document.querySelector('#loops-supervision').textContent"), /Overseer Twin.*17 of 17 left.*Overwatch/s);
  await click('#loops-supervision > summary');
  assert.equal(await ev("document.querySelector('#loops-review-settings').checkVisibility()"), true);
  await click('[data-loops-start-minutes="5"]');
  await until(() => app.runtime.store.listTaskSummaries().some(t => t.autopilot?.active));
  const taskId = app.runtime.store.listTaskSummaries().find(t => t.autopilot).id;
  await until(() => ev(`!!document.querySelector(${JSON.stringify(control(taskId, 'pause'))})`));
  assert.equal(app.runtime.getTask(taskId).autopilot.useTwin, true);
  assert.equal(app.runtime.getTask(taskId).policy.maxCalls, 17, 'Loops must inherit the normal chat call budget');
  for (const mins of [5, 15, 30, 60]) {
    if (mins !== 5) {
      await click(`[data-loops-start-minutes="${mins}"]`);
      await until(() => app.runtime.getTask(taskId).autopilot.active && app.runtime.getTask(taskId).autopilot.durationMinutes === mins);
      // Existing chats schedule an initial continuation. Let it finish before
      // pausing so resume is checked against a real, nonzero turn count.
      await until(() => app.runtime.getTask(taskId).autopilot.turnsCompleted === 1
        && !app.runtime.runs.has(taskId) && !app.autopilot._inFlight.has(taskId));
    }
    await until(() => ev(`!!document.querySelector(${JSON.stringify(control(taskId, 'pause'))})`));
    await click(control(taskId, 'pause'));
    await until(() => !app.runtime.getTask(taskId).autopilot.active);
    const before = app.runtime.getTask(taskId).autopilot;
    await until(() => !app.runtime.runs.has(taskId) && !app.autopilot._inFlight.has(taskId));
    await click(control(taskId, 'resume'));
    await until(() => app.runtime.getTask(taskId).autopilot.active);
    assert.equal(app.runtime.getTask(taskId).autopilot.turnsCompleted, before.turnsCompleted);
    await click(control(taskId, 'steer'));
    await fill('loops-steer-note', 'Verify before changing anything.');
    await click('#loops-steer-form button[type="submit"]');
    await until(() => app.runtime.getTask(taskId).autopilot.steeringNote === 'Verify before changing anything.');
    if (mins === 5) {
      await click(control(taskId, 'pause'));
      await until(() => app.runtime.getTask(taskId).autopilot.status === 'paused');
    }
    const calls = app.runtime.getTask(taskId).calls;
    await click(control(taskId, 'stop'));
    await until(() => app.runtime.getTask(taskId).autopilot.status === 'stopped_user');
    if (mins === 5) {
      assert.equal(app.runtime.getTask(taskId).calls, calls);
      await until(() => ev("document.querySelector('.loops-item').textContent.includes('Stopped by you')"));
    }
    console.log(`PASS ${mins}m · Twin · pause/resume · steer · stop`);
  }
  await click('#loops-launch-advanced > summary');
  await fill('loops-launch-minutes', '90');
  await fill('loops-launch-turns', '7');
  await fill('loops-launch-driver', 'agent');
  await click('[data-loops-action="start-custom"]');
  await until(() => app.runtime.getTask(taskId).autopilot.durationMinutes === 90);
  assert.equal(app.runtime.getTask(taskId).autopilot.maxTurns, 7);
  assert.equal(app.runtime.getTask(taskId).autopilot.useTwin, false);
  await click(control(taskId, 'stop'));
  await until(() => !app.runtime.getTask(taskId).autopilot.active);
  console.log('PASS custom 90m / 7 turns · goal prompter');
  await ev(`(() => { G0DAutopilot.open(${JSON.stringify(taskId)}, {durationMinutes: 180}); return true; })()`);
  assert.equal(await ev(`Number(document.getElementById('autopilot-minutes').value)`), 180);
  await ev(`(() => { document.getElementById('autopilot-dialog').close(); return true; })()`);

  await click('[data-loops-tab="schedules"]');
  await fill('sched-name', 'Smoke schedule');
  await fill('sched-prompt', 'Summarize the fixture results.');
  await fill('sched-expression', '@daily');
  await click('[data-loops-tab="northstar"]');
  await until(() => ev(`!!document.querySelector('#ns-goal')`));
  await fill('ns-goal', 'Improve a synthetic metric while tests pass.');
  await click('[data-loops-tab="autopilot"]');
  await click('[data-loops-tab="northstar"]');
  assert.equal(await ev(`document.querySelector('#ns-goal').value`), 'Improve a synthetic metric while tests pass.');
  assert.equal(await ev(`document.querySelectorAll('#northstar-runs-anchor').length`), 1);
  await click('[data-loops-tab="schedules"]');
  assert.equal(await ev(`document.querySelector('#sched-name').value`), 'Smoke schedule');
  assert.equal(await ev(`document.querySelectorAll('#sched-form').length`), 1);
  await click('#sched-save-btn');
  await until(() => app.runtime.listScheduledJobs().length === 1);
  await ev(`G0DLoops.refresh().then(() => true)`);
  await click('[data-loops-action="pause-all"]');
  await until(() => !app.runtime.listScheduledJobs()[0].enabled);
  console.log('PASS schedule creation · shared pause-all · editor draft preservation');
  await ev(`openSettings('schedules').then(() => true)`);
  assert.equal(await ev(`!document.getElementById('settings-dialog').open && G0DLoops.isOpen()`), true);
  await ev(`(() => { G0DLoops.open('twin'); return true; })()`);
  assert.equal(await ev(`document.getElementById('loops-twin-profile').open`), true);
  await ev(`(() => { document.getElementById('loops-twin-profile').open = false; return true; })()`);

  for (const width of [1280, 390]) {
    await pool.sessions.get(sid).send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    for (const tab of ['autopilot', 'dreams', 'schedules', 'northstar']) {
      await ev(`(() => { G0DLoops.open(${JSON.stringify(tab)}); return true; })()`);
      assert.ok(await ev(`document.documentElement.scrollWidth <= innerWidth + 2`), `${tab} overflow at ${width}`);
    }
  }
  await ev(`(() => { G0DLoops.open('autopilot'); return true; })()`);
  assert.deepEqual(await ev(`__loopErrors`), []);
  if (process.env.LOOPS_SCREENSHOT_DIR) {
    await fs.mkdir(process.env.LOOPS_SCREENSHOT_DIR, { recursive: true });
    for (const width of [1280, 390]) {
      await ev(`(() => { document.getElementById('loops-view').scrollTop = 0; return true; })()`);
      await pool.screenshot(sid, { viewport: { width, height: 900 } });
      await fs.writeFile(path.join(process.env.LOOPS_SCREENSHOT_DIR, `loops-${width}.png`), pool.sessions.get(sid).latestScreenshot);
    }
  }
  console.log('PASS four workflows at desktop/mobile · zero JS/CSP errors');
} catch (error) {
  console.error('UI diagnostic', await ev(`({ open: G0DLoops.isOpen(), text: document.getElementById('loops-view').innerText.slice(0,4000), errors: __loopErrors })`));
  throw error;
} finally {
  await pool.closeAll();
  await app.close();
  await fs.rm(dir, { recursive: true, force: true });
}
