import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { Store } from '../src/store.mjs';
import { createConversationTask } from '../src/workspaces.mjs';
import { extractEpisodicMemories } from '../src/brain.mjs';

const sleep = ms => new Promise(done => setTimeout(done, ms));
const until = async (check, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const value = await check(); if (value) return value; } return null; };
const say = (text, extra = {}) => ({ type: 'message', finish: 'done', text, ...extra });
const model = (id, turn, extra = {}) => ({ id, label: id, model: id, kind: 'http', available: true, turn, ...extra });
async function folder(t) { const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'audit-jobs-'))); t.after(() => fs.rm(dir, { recursive: true, force: true })); return dir; }
async function setup(t, providers, { files, ...options } = {}) {
  const dir = await folder(t), dataDir = path.join(dir, 'data');
  const open = () => new Runtime({ dataDir, providers: new Map(providers.map(p => [p.id, p])), startScheduler: false, ...options });
  const box = { dir, dataDir, runtime: open(), async reopen() { await box.runtime.close(); return box.runtime = open(); } };
  t.after(() => box.runtime.close());
  box.chat = (objective, extra = {}) => createConversationTask(box.runtime, dataDir, { objective, providerIds: [providers[0].id], ...extra });
  box.project = async (extra = {}) => {
    const workspace = path.join(dataDir, 'workspaces', 'p'); await fs.mkdir(workspace, { recursive: true });
    for (const [name, text] of Object.entries(files || {})) await fs.writeFile(path.join(workspace, name), text);
    return box.runtime.createTask({ objective: 'Work', workspace, providers: providers.map(p => p.id), acceptance: { mode: 'owner' }, permissionRules: [{ tool: '*', action: 'allow', reason: 't' }], ...extra });
  };
  return box;
}

test('two messages sent while a stopped run winds down are both kept', async t => {
  let calls = 0;
  const box = await setup(t, [model('m', async (_, { signal }) => { if (++calls === 1) await new Promise(done => signal.addEventListener('abort', done)); return say('ok'); })]);
  const task = await box.chat('Start'), { runtime } = box;
  runtime.run(task.id); await until(() => calls === 1);
  await runtime.submitMessage(task.id, 'before', 'm0', 'queue');
  runtime.pause(task.id);
  await Promise.all([runtime.submitMessage(task.id, 'first', 'm1', 'steer'), runtime.submitMessage(task.id, 'second', 'm2', 'steer')]);
  const kept = runtime.getTask(task.id);
  assert.deepEqual([...(kept.pendingMessages || []), ...(kept.deferredMessages || [])].map(m => m.message).sort(), ['before', 'first', 'second']);
});

for (const reported of [true, false]) test(`a spending limit also stops automatic continuation (${reported ? 'reported charge' : 'estimate'})`, async t => {
  let paid = 0;
  const part = () => say(`Part ${++paid} has its own words ${'abc '.repeat(paid)}.`, { finish: 'length', usage: { input_tokens: 1000, output_tokens: 10000, ...(reported ? { cost: 0.1 } : {}) } });
  const box = await setup(t, [model('m', async () => part(), { pricing: { inputPer1M: 1, outputPer1M: 10 }, continueTurn: async () => part() })]);
  const task = await box.chat('Long report');
  box.runtime.updatePolicy(task.id, { maxCostUsd: 0.15 });
  const end = await box.runtime.run(task.id);
  assert.equal(paid, 2);
  assert.ok(end.spend.usd >= 0.2, String(end.spend.usd));
});

test('a timer survives a restart, and one without a live timer can be removed', async t => {
  let calls = 0;
  const box = await setup(t, [model('m', async () => ++calls === 1 ? { type: 'tool', calls: [{ id: 't', name: 'task.schedule', args: { durationSeconds: 600, label: 'Check', prompt: 'Check it.' } }] } : say('ok'))], { startScheduler: true });
  const task = await box.chat('Check later');
  await box.runtime.run(task.id);
  const runtime = await box.reopen(), [timer] = runtime.timers.list(task.id);
  assert.equal(timer?.label, 'Check');
  runtime.timers.byTask.clear();
  assert.deepEqual(runtime.timers.cancel(task.id, timer.timerId).cancelledIds, [timer.timerId]);
  assert.deepEqual(runtime.getTask(task.id).timers, []);
});

test('a timer that came due long ago is called missed, and a terminal command starts no timer', async t => {
  let calls = 0;
  const box = await setup(t, [model('m', async () => { calls++; return say('ok'); })]), task = await box.chat('Hello');
  const timer = (timerId, minutes) => ({ timerId, mode: 'once', seconds: 60, prompt: 'Go', label: timerId, wakeOn: 'never', iteration: 0, maxIterations: 1, nextFireAt: new Date(Date.now() + minutes * 60000).toISOString() });
  box.runtime.store.updateTask(task.id, current => { current.status = 'completed'; current.timers = [timer('old', -6000), timer('soon', 30)]; return current; });
  assert.equal((await box.reopen()).timers.list(task.id).length, 0, 'not in a terminal command');
  box.runtime.timers.restore(box.runtime.store.listTaskSummaries());
  assert.deepEqual(box.runtime.timers.list(task.id).map(item => item.timerId), ['soon']);
  assert.deepEqual(box.runtime.getTask(task.id).timers.map(item => item.timerId), ['soon']);
  assert.match(box.runtime.getEvents(task.id).at(-1).data.reason, /Missed/);
  assert.equal(calls, 0);
});

test('a scheduled job that waits for the owner is not called completed', async t => {
  const ask = { type: 'tool', calls: [{ id: 'q', name: 'ui.ask', args: { title: 'Region', questions: [{ id: 'r', question: 'Which region?', options: ['EU', 'US'], multiSelect: false }] } }] };
  const box = await setup(t, [model('m', async () => ask)]);
  const job = box.runtime.createScheduledJob({ name: 'Report', prompt: 'Write it.', kind: 'cron', expression: '0 9 * * *', providerIds: ['m'] });
  const { run } = await box.runtime.runScheduledJobNow(job.id, { wait: true });
  assert.equal(run.status, 'waiting_input');
  assert.equal(box.runtime.getScheduledJob(job.id).lastStatus, 'waiting_input');
});

test('a failed run that could not be saved does not look busy for good', async t => {
  const box = await setup(t, [model('m', async () => say('ok'))]), task = await box.chat('Hello'), { runtime } = box;
  const real = runtime.store.updateTask.bind(runtime.store); let full = false;
  runtime.store.updateTask = (...args) => { if (full) throw new Error('database or disk is full'); return real(...args); };
  runtime.selectedProvider('m').turn = async () => { full = true; return say('x'); };
  await runtime.run(task.id).catch(() => {});
  assert.equal(runtime.getTask(task.id).status, 'running');
  full = false;
  assert.equal((await until(() => runtime.getTask(task.id).status !== 'running' && runtime.getTask(task.id)))?.status, 'failed');
});

test('a lock left by a crash does not block the app when its number belongs to another program', { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
  const dir = await folder(t); new Store(dir).close();
  const other = spawn('sleep', ['30']); t.after(() => other.kill());
  const lock = value => writeFileSync(path.join(dir, 'owner.lock'), JSON.stringify({ token: 'old', createdAt: '2026-01-01T00:00:00.000Z', ...value }));
  for (const value of [{ pid: other.pid }, { pid: process.pid }, { pid: other.pid, started: 'another start' }]) { lock(value); new Store(dir).close(); }
  const first = new Store(dir); t.after(() => first.close());
  assert.throws(() => new Store(dir), { code: 'STORE_LOCKED' }, 'a running owner still blocks');
});

test('one damaged chat does not stop the others from opening', async t => {
  const box = await setup(t, [model('m', async () => say('ok'))]), broken = await box.chat('One'), fine = await box.chat('Two');
  box.runtime.store.db.prepare('UPDATE tasks SET data=? WHERE id=?').run('{"id":"bro', broken.id);
  const runtime = await box.reopen();
  assert.deepEqual(runtime.listTasks().map(task => task.id), [fine.id]);
  assert.deepEqual(runtime.store.damagedTasks, [broken.id]);
  await box.chat('Three');
  assert.equal((await runtime.purgeTask(fine.id)).deleted, true);
  assert.equal(runtime.store.purgeDamagedTasks(), 1);
});

test('a background helper finishes after the reply and its wake-up says so', async t => {
  let lead = 0;
  const helper = model('h', async (_, { signal }) => { await new Promise(done => { setTimeout(done, 400); signal?.addEventListener('abort', done, { once: true }); }); if (signal?.aborted) throw new Error('aborted'); return say('Helper is finished'); });
  const boss = model('m', async () => ++lead === 1 ? { type: 'tool', calls: [{ id: 'bg', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', background: true, model: 'h', prompt: 'Work' } }] } : say('It works in the background.'));
  const box = await setup(t, [boss, helper], { files: { 'a.txt': 'a\n' } }), task = await box.project();
  await box.runtime.run(task.id);
  const done = await until(() => box.runtime.getEvents(task.id).find(event => event.type === 'subagent.completed'));
  assert.equal(done?.data.ok, true, JSON.stringify(done?.data));
});

test('Pause still stops a background helper after the reply', async t => {
  let lead = 0, stopped = false;
  const helper = model('h', async (_, { signal }) => { await new Promise(done => signal.addEventListener('abort', done, { once: true })); stopped = true; throw new Error('aborted'); });
  const boss = model('m', async () => ++lead === 1 ? { type: 'tool', calls: [{ id: 'bg', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', background: true, model: 'h', prompt: 'Work' } }] } : say('Started.'));
  const box = await setup(t, [boss, helper], { files: { 'a.txt': 'a\n' } }), task = await box.project();
  await box.runtime.run(task.id);
  box.runtime.pause(task.id);
  assert.ok(await until(() => stopped));
});

test('edits of a helper that were not merged survive the end of the reply', async t => {
  let lead = 0, adopted = null;
  const helper = model('h', async ctx => (ctx.history || []).some(e => e.type === 'tool.completed') ? say('Done') : { type: 'tool', calls: [{ id: 'w', name: 'repo.write', args: { path: 'feature.txt', content: 'work\n' } }] });
  const boss = model('m', async ctx => {
    if (++lead === 1) return { type: 'tool', calls: [{ id: 'hb', name: 'agent.spawn', args: { role: 'builder', mode: 'worktree', model: 'h', prompt: 'Build' } }] };
    if (!JSON.stringify(ctx.task?.followups || []).includes('merge it')) return say('Shall I merge the changes?');
    adopted = (ctx.history || []).findLast(e => e.type === 'tool.completed' && e.data?.name === 'agent.adopt')?.data.result;
    return adopted ? say('ok') : { type: 'tool', calls: [{ id: 'ad', name: 'agent.adopt', args: { workerId: 'hb' } }] };
  });
  const box = await setup(t, [boss, helper], { files: {} }), task = await box.project({ workspaceKind: 'conversation' });
  await box.runtime.run(task.id); await sleep(100);
  const sent = await box.runtime.submitMessage(task.id, 'Yes, merge it', undefined, 'queue');
  if (sent.start) await box.runtime.run(task.id);
  assert.equal(adopted?.ok, true, JSON.stringify(adopted));
  assert.equal(await fs.readFile(path.join(task.workspace, 'feature.txt'), 'utf8'), 'work\n');
});

test('each message is read for memories once, so a deleted memory stays deleted', async t => {
  const box = await setup(t, [model('m', async () => say('Noted.'))]), { runtime } = box;
  const task = await box.chat('I prefer meetings with my team on Tuesday mornings.');
  await runtime.run(task.id);
  const [memory] = await until(() => { const list = runtime.memory.listMemories({ limit: 20 }).memories; return list.length && list; });
  runtime.memory.deleteMemory(memory.id);
  const sent = await runtime.submitMessage(task.id, 'Thanks', undefined, 'queue');
  await (sent.start ? runtime.run(task.id) : null); await sleep(100);
  assert.deepEqual(runtime.memory.listMemories({ limit: 20 }).memories, []);
  const later = { ...runtime.getTask(task.id), followups: [{ message: 'I prefer very short answers in the evening.' }] };
  assert.equal(extractEpisodicMemories(later, [], { since: { messages: 1, seq: 0 } }).length, 1, 'a new message is still read');
});

test('deleting a memory also deletes the older note that it replaced', async t => {
  const { runtime } = await setup(t, [model('m', async () => say('ok'))]);
  const old = runtime.memory.saveMemory({ title: 'Home address', content: 'The home address is 1 Old Street in Springfield.' }).memory;
  const now = runtime.memory.saveMemory({ title: 'Home address today', content: 'The home address is 2 New Street in Springfield.' }).memory;
  runtime.store.db.prepare('UPDATE memories SET valid_until=?, superseded_by=? WHERE id=?').run(new Date().toISOString(), now.id, old.id);
  runtime.memory.deleteMemory(now.id);
  assert.equal(runtime.store.db.prepare('SELECT count(*) AS n FROM memories').get().n, 0);
});
