import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { translateRule } from '../src/codex-workspace.mjs';

const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const msg = (role, text) => line('response_item', { type: 'message', role, content: [{ text }] });
const chat = (id, cwd) => line('session_meta', { id, cwd }) + line('turn_context', { model: 'original', effort: 'xhigh' })
  + msg('user', 'Name: Cedar ' + id) + msg('assistant', 'Indigo');
const schedule = 'name = "Standup"\nprompt = "Draft a report."\nrrule = "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=30"\n';

async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-import-')));
  const home = path.join(tmp, 'home'), dataDir = path.join(tmp, 'data');
  const write = async (name, text) => {
    const file = path.join(home, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return file;
  };
  const file = await write('.codex/sessions/2026/01/01/rollout.jsonl', chat('one', tmp));
  const calls = [];
  const providers = new Map(['other','original'].map(id => [id, { id, model: id, kind: 'openai-compatible', available: true,
    capabilities: { contextWindow: 128000, portableContext: true, tools: true, outputTokens: { initial: 4096, max: 8192 } },
    async turn(ctx) { calls.push(JSON.stringify(ctx)); return { type: 'message', text: 'Continued', finish: 'done' }; },
  }]));
  const app = await createApp({ dataDir, providers, auth: false, startScheduler: false, importHomeDir: home });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await fs.rm(tmp, { recursive: true, force: true }); });
  const api = async (route, body, expected = 200) => {
    const response = await fetch(base + '/api/' + route, body ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify(body) } : {});
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result).slice(0, 240));
    return result;
  };
  const submit = (body, status) => api('import/workspace', { source: 'codex', ...body }, status);
  const preview = () => submit({ previewOnly: true });
  const apply = async (opts = {}) => submit({ revision: (await preview()).revision, chats: true, ...opts });
  const history = (suffix = '') => api('import/workspace/history' + suffix);
  return { file, tmp, home, write, api, calls, runtime: app.runtime, submit, preview, apply, history };
}

test('Codex workspace goes beyond the legacy scan cap and pages archives without executing anything', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 130; i++) await f.write('.codex/sessions/' + i + '.jsonl', chat('extra-' + i, f.tmp));
  await f.write('.codex/archived_sessions/archived.jsonl', chat('archived', f.tmp));
  const plan = await f.preview();
  assert.equal(plan.chats, 132);
  assert.equal(plan.archived, 1);
  assert.equal(f.runtime.store.listTaskSummaries().length, 0);
  const result = await f.apply();
  assert.equal(result.imported, 132, JSON.stringify(result.warnings.slice(0, 3)));
  const all = [];
  for (const start of [0,50,100]) all.push(...(await f.history('?offset=' + start)).chats);
  assert.equal(new Set(all.map(c => c.id)).size, 132);
  assert.equal((await f.apply()).existing, 132);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.submit({ undo: result.batch })).removed, 132);
  assert.equal((await f.history()).chats.length, 0);
});

test('Long chat retains middle messages and large text, skips internal events, syncs once and protects continuations', async t => {
  const f = await fixture(t);
  await f.write('.codex/session_index.jsonl', JSON.stringify({ id: 'one', thread_name: 'Renamed in Codex' }));
  const long = 'x'.repeat(70000) + ' end';
  let text = chat('one', f.tmp) + line('response_item', { type: 'function_call_output', output: 'NEVER_COPY' });
  for (let j = 0; j < 99; j++) text += msg('user', 'Q' + j) + msg('assistant', j === 5 ? long : 'A' + j);
  await fs.writeFile(f.file, text);
  const first = await f.apply({ preferences: true });
  const [{ id }] = (await f.history()).chats;
  const task = f.runtime.getTask(id);
  assert.equal(task.title, 'Renamed in Codex');
  assert.equal(task.workspaceKind, 'conversation');
  assert.equal(task.importedFrom.sourceCwd, f.tmp);
  assert.equal(task.execution.enabled, false);
  assert.equal(task.execution.network, false);
  assert.equal(task.providerId, 'original');
  assert.equal(task.effort, 'max');
  const archive = await f.history('?id=' + id);
  assert.equal(archive.total, 200);
  assert.equal(archive.messages[13].text, long);
  assert.ok(!JSON.stringify(archive).includes('NEVER_COPY'));
  await fs.appendFile(f.file, msg('user','Extension') + msg('assistant','Last addition'));
  const update = await f.apply();
  assert.equal(update.updated, 1);
  assert.equal((await f.history('?id=' + id)).total, 202);
  assert.equal((await f.apply()).existing, 1);
  await f.submit({ undo: first.batch }, 409);
  assert.equal((await f.submit({ undo: update.batch })).removed, 1);
  assert.equal((await f.history('?id=' + id)).total, 200);
  assert.equal(f.runtime.store.getEvents(id).length, task.eventSeq);
  assert.equal((await f.apply()).updated, 1);
  await f.api('tasks/' + id + '/message', { message: 'Resume work please.' });
  for (let i = 0; i < 100 && !f.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(f.calls[0], /Last addition/);
  await fs.appendFile(f.file, msg('user','New branch'));
  assert.equal((await f.apply()).conflict, 1);
  assert.equal((await f.submit({ undo: (await f.history()).batch })).kept, 1);
  assert.equal((await f.history('?id=' + id)).total, 202);
});

test('Workspace reviews permissions, imports only selected skills and paused schedules, protects edits and skips links', async t => {
  const f = await fixture(t);
  await f.write('.codex/automations/standup/automation.toml', schedule);
  await f.write('.codex/automations/loop/automation.toml', schedule + 'kind = "heartbeat"\n');
  await f.write('.codex/config.toml', 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n[mcp_servers.demo]\ncommand="NEVER_COPY"\n');
  await f.write('.agents/skills/weekly/SKILL.md', '# Weekly report');
  await f.write('.codex/prompts/helper.md', '# Helper');
  if (process.platform !== 'win32') await fs.symlink(f.file, path.join(f.home, '.codex/sessions/link.jsonl'));
  const p = await f.preview();
  assert.equal(p.chats, 1);
  assert.deepEqual(p.mcp, ['demo']);
  assert.ok(!JSON.stringify(p).includes('NEVER_COPY'));
  assert.equal(p.schedules.find(s => !s.reason).next.length, 3);
  await fs.appendFile(f.file, msg('user', 'New'));
  await f.submit({ chats: true, revision: p.revision }, 409);
  const first = await f.apply({ chats: false, skills: ['weekly','helper'], schedules: ['standup','loop'] });
  assert.equal(first.skills, 2);
  assert.equal(first.schedules, 1);
  const [job] = f.runtime.listScheduledJobs();
  assert.equal(job.enabled, false);
  assert.equal(job.permissionPreset, 'read_only');
  assert.equal(job.expression, '30 9 * * 1,5');
  const local = path.join(f.tmp, 'data/skills/helper.md');
  await fs.writeFile(local, 'edited');
  const redo = await f.apply({ chats: false, skills: ['helper'], schedules: ['standup'] });
  assert.equal(redo.existing, 2);
  assert.equal((await f.submit({ undo: first.batch })).kept, 1);
  assert.equal(f.runtime.listScheduledJobs().length, 0);
  assert.equal(await fs.readFile(local, 'utf8'), 'edited');
  assert.equal(f.calls.length, 0);
});

test('Migration CLI preview is read-only and requires review for apply, then supports undo', async t => {
  const f = await fixture(t);
  const dir = path.join(f.tmp, 'cli');
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../bin/g0d.mjs', import.meta.url)), 'migrate', 'codex', '--data', dir, ...args],
    { encoding: 'utf8', env: { ...process.env, HOME: f.home, USERPROFILE: f.home, CODEX_HOME: path.join(f.home,'.codex') } }));
  const p = call('--preview');
  await assert.rejects(fs.stat(dir));
  const result = call('--apply', p.revision);
  assert.equal(result.imported, 1);
  assert.equal(call('--sync', p.revision).existing, 1);
  assert.equal(call('--undo', result.batch).removed, 1);
});

test('Schedule translation rejects rules that cannot be faithfully represented', () => {
  assert.equal(translateRule('RRULE:FREQ=HOURLY;BYMINUTE=05'), '5 * * * *');
  assert.equal(translateRule('FREQ=DAILY;BYHOUR=10;BYMINUTE=0'), '0 10 * * *');
  for (const rule of ['FREQ=MINUTELY','FREQ=WEEKLY;BYDAY=MO','FREQ=HOURLY;BYMINUTE=1;INTERVAL=7','FREQ=DAILY;BYHOUR=1;BYMINUTE=0;COUNT=3']) assert.equal(translateRule(rule), null);
});

test('A previous single-chat import gains a transcript without replacing its history or deleting it on undo', async t => {
  const f = await fixture(t);
  const original = await f.api('import/discover?harness=codex');
  const single = await f.api('import/sessions', { sessionIds: [original.sessions[0].id] });
  const id = single.results[0].taskId;
  const before = f.runtime.store.getEvents(id);
  const result = await f.apply();
  assert.equal(result.archived, 1);
  assert.equal((await f.history('?id=' + id)).total, 2);
  await f.submit({ undo: result.batch });
  assert.deepEqual(f.runtime.store.getEvents(id), before);
  assert.equal((await f.history('?id=' + id)).total, 0);
});

test('Project permissions stay local, ephemeral mode blocks import, and deletion clears transcripts and receipts', async t => {
  const f = await fixture(t);
  await f.write('.codex/config.toml', 'sandbox_mode = "read-only"\n');
  await f.write('.codex/sessions/partial.jsonl', chat('partial', f.tmp) + '{broken');
  assert.equal((await f.preview()).permission, 'Read-only');
  await f.runtime.updatePrivacy({ ephemeralSession: true });
  await f.submit({ revision: (await f.preview()).revision, chats: true }, 403);
  await f.runtime.updatePrivacy({ ephemeralSession: false });
  const report = await f.apply({ planMode: true });
  assert.equal(report.imported, 1);
  assert.equal(report.warnings.length, 1);
  const [first] = (await f.history()).chats;
  assert.equal(f.runtime.getTask(first.id).planMode, true);
  await f.runtime.purgeTask(first.id);
  assert.equal((await f.history('?id=' + first.id)).total, 0);
  assert.equal((await f.history()).batch, null);
  await f.apply();
  const [second] = (await f.history()).chats;
  await f.runtime.burnSession({ includeTasks: true });
  assert.equal((await f.history('?id=' + second.id)).total, 0);
  assert.equal((await f.history()).batch, null);
  assert.equal(await fs.readFile(f.file, 'utf8'), chat('one', f.tmp));
});
