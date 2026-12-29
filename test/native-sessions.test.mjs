import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codexLimits, claudeLimit, antigravityLimits } from '../src/harness-usage.mjs';
import { Runtime } from '../src/runtime.mjs';
import { fakeApps } from './helpers/native-cli-fixture.mjs';

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'g0d-apps-')));
  const dataDir = path.join(dir, 'state');
  const providers = await fakeApps(dir);
  const rt = new Runtime({ dataDir, providers, startScheduler: false, outboundSecrets: () => ['fixture-private-token'] });
  t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const workspace = path.join(dir, 'project');
  await fs.mkdir(workspace);
  const { id } = await rt.createTask({ workspace, providers: ['codex-cli'], objective: 'Private original objective', execution: { enabled: true } });
  const apps = rt.nativeSessions;
  const { project } = await apps.view(id);
  const act = (overrides = {}) => apps.action(id, { project: project.token, confirmed: true, action: 'start', providerId: 'codex-cli', prompt: 'fixture prompt', ...overrides });
  const settle = async row => {
    await apps.running.get(row.id)?.promise;
    const view = await apps.view(id, row.id);
    return { ...view, session: view.sessions.find(s => s.id === row.id) };
  };
  const ready = async row => {
    const deadline = Date.now() + 12000;
    do {
      const s = (await apps.view(id, row.id)).sessions.find(s => s.id === row.id);
      if (s?.steering && (s.kind !== 'antigravity-cli' || s.tool)) return { id: s.id, runId: s.runId };
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.fail('No live controls for ' + row.id);
  };
  return { rt, id, apps, act, settle, dataDir, dir, ready };
}

test('native apps pin the project and resume the identical CLI session without sharing transcripts', async t => {
  const { rt, id, act, settle, dataDir, dir } = await fixture(t);
  const owned = [];
  for (const providerId of ['codex-cli', 'claude-code', 'antigravity-cli']) {
    const row = await act({ providerId, prompt: '--flag fixture prompt fixture-private-token' });
    const first = await settle(row);
    assert.equal(first.session.status, 'done', first.session.error);
    assert.ok(first.session.nativeId);
    assert.equal(first.messages.filter(m => m.role === 'tool').length, 1);
    assert.match(first.messages.at(-1).text, /fixture prompt \[redacted secret\]/);
    assert.doesNotMatch(JSON.stringify(first), /unrelated user|private arguments|Private original|fixture-private-token/);
    const second = await settle(await act({ action: 'send', id: row.id, prompt: 'Continue' }));
    assert.equal(second.session.status, 'done', second.session.error);
    assert.equal(second.session.nativeId, first.session.nativeId);
    assert.equal(second.messages.length, 6);
    assert.match(second.messages.at(-1).text, /Continue/);
    owned.push(row);
  }
  assert.doesNotMatch(JSON.stringify(rt.store.getEvents(id)), /fixture prompt/);
  await rt.close();
  const reopened = new Runtime({ dataDir, providers: await fakeApps(dir), startScheduler: false });
  try {
    assert.equal((await reopened.nativeSessions.view(id, owned[0].id)).messages.length, 6);
    await reopened.nativeSessions.action(id, { action: 'forget', id: owned[0].id });
    assert.equal((await reopened.nativeSessions.view(id)).sessions.length, 2);
    await reopened.burnSession();
    assert.deepEqual((await reopened.nativeSessions.view(id)).sessions, []);
  } finally { await reopened.close(); }
});

test('link only a selected Codex ID from this project, never inject a turn into an imported session', async t => {
  const { act, settle } = await fixture(t);
  await assert.rejects(act({ action: 'link', link: 'codex://threads/new?prompt=foo' }));
  const other = await settle(await act({ action: 'link', link: 'ffffffff-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }));
  assert.equal(other.session.status, 'failed');
  assert.equal(other.session.nativeId, null);
  assert.deepEqual(other.messages, []);
  const linked = await settle(await act({ action: 'link', link: 'codex://threads/11111111-1111-1111-1111-111111111111' }));
  assert.equal(linked.session.status, 'done', linked.session.error);
  assert.deepEqual(linked.messages.map(m => m.role), ['user','assistant']);
  await assert.rejects(act({ action: 'send', id: linked.session.id }));
  const sync = await settle(await act({ action: 'refresh', id: linked.session.id }));
  assert.equal(sync.messages.length, 2);
  assert.ok(sync.session.refreshedAt >= linked.session.refreshedAt);
});

test('consent, active-run locks, owner stop, policy changes, purge and burn prevent stale writes', async t => {
  const { rt, act, settle, id, apps } = await fixture(t);
  await assert.rejects(act({ confirmed: false }), { status: 403 });
  await assert.rejects(act({ model: 'stale-config' }), { status: 409 });
  await assert.rejects(act({ projectTools: false }), { status: 409 });
  await assert.rejects(act({ reviewerId: 'claude-code', shareReply: true, reviewerModel: 'old' }), { status: 409 });
  assert.deepEqual(apps.read(id), []);
  await assert.rejects(act({ project: 'other' }), { status: 409 });
  await assert.rejects(act({ providerId: '/bin/sh' }), { status: 403 });
  const first = await act({ prompt: 'hold' });
  await assert.rejects(act({ action: 'forget', id: first.id }), { status: 409 });
  await assert.rejects(act({ action: 'stop', id: 'other' }), { status: 409 });
  await act({ action: 'stop', id: first.id, runId: apps.running.get(first.id).id });
  assert.equal((await settle(first)).session.status, 'stopped');
  const second = await act({ prompt: 'hold' });
  rt.updatePrivacy({ localOnly: true });
  assert.equal((await settle(second)).session.status, 'stopped');
  await assert.rejects(act(), { status: 403 });
  assert.equal((await apps.view(id)).apps.length, 0);
  rt.updatePrivacy({ localOnly: false });
  await act({ prompt: 'hold' });
  await rt.burnSession();
  assert.equal(apps.running.size, 0);
  assert.deepEqual(apps.read(id), []);
  await act({ prompt: 'hold' });
  await rt.purgeTask(id);
  assert.equal(apps.running.size, 0);
  assert.deepEqual(apps.read(id), []);
});

test('an optional review is one authorized app-to-app hop with a separate conversation', async t => {
  const { act, settle, apps, id } = await fixture(t);
  await assert.rejects(act({ reviewerId: 'claude-code' }), { status: 403 });
  await assert.rejects(act({ reviewerId: 'codex-cli', shareReply: true }), { status: 403 });
  const first = await settle(await act({ reviewerId: 'claude-code', shareReply: true }));
  assert.equal(first.sessions.length, 2);
  const review = await apps.view(id, first.session.reviewId);
  assert.equal(review.sessions[0].reviewOf, first.session.id);
  assert.equal(review.sessions[0].status, 'done');
  assert.notEqual(review.sessions[0].nativeId, first.session.nativeId);
  assert.match(review.messages[0].text, /Proposed answer.*Codex reply/s);
  assert.doesNotMatch(review.messages[0].text, /Command|unrelated|private arguments|Private original/);
  const stopped = await act({ prompt: 'hold', reviewerId: 'claude-code', shareReply: true });
  await act({ action: 'stop', id: stopped.id, runId: apps.running.get(stopped.id).id });
  assert.equal(apps.read(id).length, 3);
});

test('quitting during a native turn preserves its confirmed ID and never replays the prompt on restart', async t => {
  const { act, rt, apps, id, dataDir, dir } = await fixture(t);
  const row = await act({ prompt: 'hold' });
  const deadline = Date.now() + 15000;
  while (!apps.running.get(row.id)?.session.nativeId && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 50));
  const nativeId = apps.running.get(row.id)?.session.nativeId;
  assert.ok(nativeId);
  await rt.close();
  const reopened = new Runtime({ dataDir, providers: await fakeApps(dir), startScheduler: false });
  try {
    const state = await reopened.nativeSessions.view(id, row.id);
    assert.equal(state.running, null);
    assert.equal(state.sessions[0].nativeId, nativeId);
    assert.equal(state.sessions[0].status, 'stopped');
  } finally { await reopened.close(); }
});

test('live controls target one turn, reject late clicks and preserve concurrent sibling updates', async t => {
  const { act, apps, id, ready, settle } = await fixture(t);
  const [one, two, three] = await Promise.all([
    act({ prompt: 'steer me' }), act({ prompt: 'hold' }), act({ prompt: 'hold', providerId: 'antigravity-cli' }),
  ]);
  const [first, second, third] = await Promise.all([one, two, three].map(ready));
  await assert.rejects(act(), { status: 409 });
  const live = await apps.view(id);
  assert.equal(live.sessions.filter(s => s.runId).length, 3);
  assert.ok(live.sessions.some(s => s.tool === 'view_file'));
  assert.deepEqual(live.messages, []);
  await assert.rejects(act({ ...second, runId: first.runId, action: 'stop' }), { status: 409 });
  await assert.rejects(act({ ...first, action: 'steer', prompt: 'reject' }), { status: 409 });
  await act({ ...first, action: 'steer', prompt: 'do this fixture-private-token' });
  const steered = await settle(one);
  assert.deepEqual(steered.messages.filter(m => m.role === 'user').map(m => m.text), ['steer me','do this [redacted secret]']);
  assert.match(steered.messages.at(-1).text, /Steered/);
  await act({ ...second, action: 'stop' });
  await act({ id: two.id, action: 'forget' });
  const again = await act({ id: one.id, action: 'send', prompt: 'hold' });
  const current = await ready(again);
  await assert.rejects(act({ ...first, action: 'steer' }), { status: 409 });
  await assert.rejects(act({ ...first, action: 'stop' }), { status: 409 });
  assert.equal(apps.running.get(three.id).id, third.runId);
  await Promise.all([current,third].map(target => act({ ...target, action: 'stop' })));
  assert.equal(apps.running.size, 0);
  assert.deepEqual(apps.read(id).map(s => s.status), ['stopped', 'stopped']);
  assert.equal((await settle(one)).messages.at(-2).role, 'user');
});

test('queue one explicit next turn, withdraw before send, and clear all chats on privacy changes', async t => {
  const { rt, act, apps, id, ready, settle } = await fixture(t);
  const first = await act({ providerId: 'claude-code', prompt: 'slow' });
  const target = await ready(first);
  await act({ ...target, action: 'queue', prompt: 'withdraw this' });
  await assert.rejects(act({ ...target, action: 'queue' }), { status: 409 });
  await act({ ...target, action: 'unqueue' });
  await act({ ...target, action: 'queue', prompt: 'queued question' });
  const second = await act({ providerId: 'antigravity-cli', prompt: 'hold' });
  await act({ ...await ready(second), action: 'queue', prompt: 'do not run' });
  const done = await settle(first);
  assert.equal(done.session.status, 'done');
  assert.match(done.messages.at(-1).text, /queued question/);
  assert.doesNotMatch(JSON.stringify(done), /withdraw this|do not run/);
  assert.equal(done.messages.filter(m => m.role === 'user').length, 2);
  await act({ prompt: 'hold' });
  rt.updatePrivacy({ localOnly: true });
  await Promise.all(apps.activeFor(id).map(j => j.promise));
  assert.equal(apps.read(id).filter(s => s.status === 'stopped').length, 2);
  assert.doesNotMatch(JSON.stringify(apps.read(id)), /do not run/);
});

test('a review shares a slot, reserves its link and cannot restore anything after Clear Session', async t => {
  const { rt, id, act, apps, settle } = await fixture(t);
  await settle(await act());
  rt.store.setLocalState('nativeSessions:' + id, Array.from({ length: 9 }, (_, i) => ({ ...apps.read(id)[0], id: 'prior-' + i })));
  const first = await act({ prompt: 'slow', reviewerId: 'claude-code', shareReply: true });
  await act({ prompt: 'hold' });
  await assert.rejects(act(), /Unlink/);
  const done = await settle(first);
  assert.equal(done.sessions.length, 12);
  assert.equal(done.sessions.find(s => s.reviewOf === first.id).status, 'done');
  await act({ action: 'send', id: first.id, prompt: 'hold' });
  await rt.burnSession();
  assert.equal(apps.running.size, 0);
  assert.deepEqual(apps.read(id), []);
});

test('Codex model rejection is actionable without exposing raw provider errors', async t => {
  const { act, settle } = await fixture(t);
  const result = await settle(await act({ prompt: 'unsupported model' }));
  assert.equal(result.session.status, 'failed');
  assert.match(result.session.error, /Update the connected CLI/);
  assert.doesNotMatch(result.session.error, /Private vendor detail/);
});

test('optional final answer goes back once, into the original chat, within the chosen limit', async t => {
  const { act, id, apps, settle } = await fixture(t);
  await assert.rejects(act({ minutes: 0 }));
  await assert.rejects(act({ minutes: 31 }));
  await assert.rejects(act({ returnReview: true }), { status: 403 });
  const options = { reviewerId: 'claude-code', shareReply: true };
  const single = await settle(await act(options));
  assert.equal(single.messages.filter(m => m.role === 'assistant').length, 1);
  const row = await act({ ...options, returnReview: true, minutes: 15, prompt: 'slow' });
  const start = (await apps.view(id)).sessions.find(s => s.id === row.id);
  assert.ok(start.startedAt && start.stage === 'draft');
  assert.equal(start.minutes, 15);
  const final = await settle(row);
  assert.equal(final.session.status, 'done', final.session.error);
  assert.deepEqual(final.session.handoff, { stage: 'final', state: 'done', returns: true });
  assert.equal(final.messages.filter(m => m.role === 'assistant').length, 2);
  assert.equal(final.messages.filter(m => m.transfer === 'final').length, 1);
  assert.match(final.messages.filter(m => m.role === 'user')[1].text, /final answer.*\n\nReview\nClaude reply/);
  assert.equal(final.sessions.filter(s => s.reviewOf === row.id).length, 1);
  assert.equal(apps.running.size, 0);
});

test('the lead is reserved during review and stopping the reviewer cancels the final turn', async t => {
  const { act, apps, id, rt } = await fixture(t);
  const lead = await act({ reviewerId: 'claude-code', shareReply: true, returnReview: true, prompt: 'pause-review' });
  const deadline = Date.now() + 12000;
  let review;
  do {
    review = (await apps.view(id)).sessions.find(s => s.reviewOf === lead.id && s.nativeId);
    if (review) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.equal(review.stage, 'review');
  const checkpoint = rt.store.getLocalState('nativeSessions:' + id);
  assert.equal(review.steering, null);
  assert.equal((await apps.view(id)).sessions.find(s => s.id === lead.id).waitingFor, review.id);
  await assert.rejects(act({ id: lead.id, action: 'forget' }), { status: 409 });
  await assert.rejects(act({ id: lead.id, action: 'send' }), { status: 409 });
  await act({ action: 'stop', id: review.id, runId: review.runId });
  assert.equal(apps.running.size, 0);
  const result = await apps.view(id, lead.id);
  assert.equal(result.messages.filter(m => m.role === 'user').length, 1);
  assert.match(result.sessions.find(s => s.id === lead.id).error, /No feedback/);
  assert.equal(result.sessions.find(s => s.id === lead.id).handoff.state, 'stopped');
  rt.store.setLocalState('nativeSessions:' + id, checkpoint);
  const restored = await apps.view(id, lead.id);
  assert.equal(restored.running, null);
  assert.deepEqual(restored.sessions.find(s => s.id === lead.id).handoff,
    { stage: 'review', state: 'interrupted', returns: true });
  assert.equal(restored.messages.filter(m => m.role === 'user').length, 1);
  await act({ action: 'forget', id: review.id });
  assert.equal((await apps.view(id)).sessions[0].handoff, undefined);
});

test('project app history is local, read-only across tasks and scoped to the same directory identity', async t => {
  const { act, rt, id, apps, settle, dir } = await fixture(t);
  const older = await settle(await act({ prompt: 'first folder link' }));
  const workspace = rt.getTask(id).workspace;
  rt.store.updateTask(id, task => ({ ...task, status: 'completed' }));
  const create = workspace => rt.createTask({ workspace, providers: ['codex-cli'], objective: 'New task' });
  const second = await create(workspace);
  const list = await apps.history(second.id);
  assert.deepEqual(list.messages, []);
  assert.equal(list.sessions[0].here, false);
  assert.equal(list.sessions[0].id, older.session.id);
  assert.ok(!('nativeId' in list.sessions[0]));
  assert.equal((await apps.history(second.id, older.session.id)).messages.length, 3);
  assert.equal((await apps.view(second.id, older.session.id)).messages.length, 0);
  const other = path.join(dir, 'other');
  await fs.mkdir(other);
  assert.deepEqual((await apps.history((await create(other)).id, older.session.id)).messages, []);
  rt.store.updateTask(second.id, task => ({ ...task, status: 'completed' }));
  await fs.rename(workspace, path.join(dir, 'former'));
  await fs.mkdir(workspace);
  assert.deepEqual((await apps.history((await create(workspace)).id)).sessions, []);
});

test('a confirmed chat ID is recoverable before a turn finishes without auto-resubmitting work', async t => {
  const { act, rt, id, apps, ready } = await fixture(t);
  const first = await act({ prompt: 'hold' });
  const target = await ready(first);
  const [checkpoint] = rt.store.getLocalState('nativeSessions:' + id);
  assert.equal(checkpoint.status, 'running');
  assert.equal(checkpoint.nativeId, apps.running.get(first.id).session.nativeId);
  await act({ ...target, action: 'stop' });
  rt.store.setLocalState('nativeSessions:' + id, [checkpoint]);
  const recovered = await apps.view(id, first.id);
  assert.equal(recovered.sessions[0].status, 'interrupted');
  assert.equal(recovered.running, null);
});

test('plan windows use provider units and reject unknown, expired or invalid limits', () => {
  const primary = { usedPercent: 100, windowDurationMins: 300 };
  const secondary = { usedPercent: 0, windowDurationMins: 10080, resetsAt: 2000000000 };
  const windows = codexLimits({ rateLimitsByLimitId: { codex: { primary, secondary } } });
  assert.deepEqual(windows.map(w => [w.period, w.remaining, w.resetsAt]), [['5h', 0, null], ['Weekly', 100, 2000000000000]]);
  for (const change of [{ usedPercent: 102 }, { usedPercent: null }, { windowDurationMins: 1440 }, { resetsAt: 42 }])
    assert.deepEqual(codexLimits({ rateLimits: { primary: { ...primary, ...change } } }), []);
  assert.equal(claudeLimit({ rate_limit_type: 'seven_day_opus', utilization: 0.5 }).remaining, 50);
  assert.equal(claudeLimit({ rateLimitType: 'five_hour', utilization: 0 }).period, '5h');
  assert.equal(claudeLimit({ rateLimitType: 'seven_day', utilization: 50 }), null);
  assert.equal(claudeLimit({ rateLimitType: 'seven_day' }), null);
  assert.equal(claudeLimit({ rateLimitType: 'overage', utilization: 0.5 }), null);
  const command = { name: 'usage', data: { groups: [{ name: 'private account', buckets: [
    { window: 'weekly', remaining_fraction: 0 }, { window: 'weekly', remaining_fraction: 4 }, { window: 'daily', remaining_fraction: 1 },
  ] }] } };
  assert.deepEqual(antigravityLimits({ status: 'SUCCESS', command }), [{ period: 'Weekly', group: 'Group 1', remaining: 0, resetsAt: null }]);
  assert.deepEqual(antigravityLimits({ status: 'FAILURE', command }), []);
});

test('plan checks coalesce, isolate subscriptions, never prompt Claude and respect privacy and burn', async t => {
  const { rt, apps, act, settle, id } = await fixture(t);
  const [a, b] = await Promise.all([apps.planUsage(), apps.planUsage()]);
  assert.strictEqual(a, b);
  assert.deepEqual(a.claude, []);
  assert.equal(a.codex[0].remaining, 93);
  assert.deepEqual(a['antigravity-cli'].map(w => w.remaining), [85, 20, 100]);
  assert.equal(a['antigravity-cli'][2].resetsAt, null);
  assert.deepEqual((await apps.view(id)).sessions, []);
  const chat = await settle(await act({ providerId: 'claude-code' }));
  const usage = await apps.planUsage();
  assert.equal(usage.claude[0].remaining, 75);
  assert.doesNotMatch(JSON.stringify([chat, usage]), /private account details/);
  rt.providers.get('codex-cli').available = false;
  assert.equal((await apps.planUsage()).codex, undefined);
  const active = apps.planUsage();
  rt.updatePrivacy({ localOnly: true });
  assert.deepEqual(await active, {});
  assert.deepEqual(await apps.planUsage(), {});
  rt.updatePrivacy({ localOnly: false });
  assert.deepEqual((await apps.planUsage()).claude, []);
  await rt.burnSession();
  assert.equal(apps.claudeUsage, null);
});

test('a plan handed to Godmode is only a draft', { timeout: process.platform === 'win32' ? 90000 : 45000 }, async t => {
  const { BrowserPool, findChromiumBinary } = await import('../src/browser-env.mjs');
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const { createApp } = await import('../src/server.mjs');
  const { createSetup, SETUP_VERSION } = await import('../src/setup.mjs');
  const { waitFor } = await import('./helpers/wait-for.mjs');
  const home = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'godmode-plan-')));
  const pool = new BrowserPool({ forceHeadless: true }), sid = 'handoff';
  const app = await createApp({ dataDir: path.join(home, 'state'), providers: await fakeApps(home),
    auth: false, startScheduler: false, cliDiscovery: { home, environment: { PATH: '' } }, importHomeDir: home, overwatchHomeDir: home });
  t.after(async () => { await pool.closeAll(); await app.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  createSetup(app.runtime.store).acknowledge({ version: SETUP_VERSION, status: 'deferred' });
  const workspace = path.join(home, 'project');
  await fs.mkdir(workspace);
  const { id } = await app.runtime.createTask({ workspace, providers: ['codex-cli'], objective: 'Test draft' });
  const apps = app.runtime.nativeSessions;
  const { project } = await apps.view(id);
  const row = await apps.action(id, { project: project.token, confirmed: true, action: 'start', providerId: 'codex-cli', prompt: 'Check the fixture plan' });
  await apps.running.get(row.id)?.promise;
  await pool.open(sid, { url: await app.listen(0), viewport: { width: 1400, height: 900 } });
  const read = async expression => JSON.parse((await pool.evaluate(sid, { expression: `JSON.stringify((${expression}) ?? null)` })).result);
  const ready = expr => waitFor(() => read(expr), expr, process.platform === 'win32' ? 30000 : 12000);
  await ready(`document.readyState === 'complete' && window.G0DApp?.getSelectedId() === "${id}" &&
    selectedData?.task?.id === "${id}" && !refreshing && !!window.G0DConclave && !!window.G0DNativeApps`);
  await read(`(() => {
    const input = $('#composer-input');
    input.value = 'My draft  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    window.submissions = 0;
    $('#composer-form').addEventListener('submit', e => { e.preventDefault(); window.submissions++; }, true);
    G0DConclave.open({ lens: 'apps' });
  })()`);
  const chat = `$('#na-chats button[data-id="${row.id}"]')`;
  await ready(`!!${chat}`);
  await read(`${chat}.click()`);
  await ready("!!$('#na-target option[value=godmode]')");
  const delegate = `(() => {
    const target = $('#na-target');
    target.value = 'godmode';
    target.dispatchEvent(new Event('change'));
    return $('#composer-input').value;
  })()`;
  await read("$('#na-handoff').click()");
  const limit = await read("$('#composer-input').maxLength");
  await read("$('#composer-input').maxLength = 15");
  assert.equal(await read(delegate), 'My draft  ');
  assert.match(await read("$('#na-error').textContent"), /too long/);
  await read(`$('#composer-input').maxLength = ${limit}`);
  const draft = await read(delegate);
  assert.ok(draft.startsWith('My draft  \n\n'));
  assert.match(draft, /gives no permission/);
  assert.match(draft, /^> .*Check the fixture plan/m);
  assert.equal(await read('window.submissions'), 0);
  assert.equal(app.runtime.getTask(id).followups?.length || 0, 0);
});
