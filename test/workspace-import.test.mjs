import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { translateRule } from '../src/workspace-sources.mjs';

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
  await f.write('custom-claude/projects/sample/one.jsonl', JSON.stringify({ type: 'user', message: { content: 'CLI example' } }));
  const call = (source, ...args) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../bin/godmode.mjs', import.meta.url)), 'migrate', source, '--data', dir, ...args],
    { encoding: 'utf8', env: { ...process.env, HOME: f.home, USERPROFILE: f.home, CODEX_HOME: path.join(f.home,'.codex'), CLAUDE_CONFIG_DIR: path.join(f.home,'custom-claude') } }));
  for (const source of ['codex', 'claude']) {
    const p = call(source, '--preview');
    assert.equal(p.source, source);
    if (source === 'codex') await assert.rejects(fs.stat(dir));
    const result = call(source, '--apply', p.revision);
    assert.equal(result.imported, 1);
    assert.equal(call(source, '--sync', p.revision).existing, 1);
    assert.equal(call(source, '--undo', result.batch).removed, 1);
  }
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

const lines = (...records) => records.map(r => JSON.stringify(r) + '\n').join('');
const secret = 'NEVER_COPY';
const visible = [{ type: 'text', text: 'Visible answer' }, { type: 'thinking', text: secret },
  { type: 'tool_use', text: secret }, { type: 'future_block', text: secret }, { text: secret, thought: true }];

test('Changing source invalidates review. Matching IDs, histories, sync and undo are independent across apps', async t => {
  const f = await fixture(t);
  const codex = await f.apply();
  const files = {
    claude: ['.claude/projects/example/one.jsonl', lines(
      { type: 'user', sessionId: 'one', cwd: f.tmp, message: { content: 'Hello' } },
      { type: 'user', isCompactSummary: true, message: { content: secret } },
      { type: 'assistant', isSidechain: true, message: { content: secret } },
      { type: 'assistant', message: { model: 'original', content: visible } },
      { type: 'custom-title', customTitle: 'Sample Claude' }), { type: 'user', message: { content: 'New' } }],
    antigravity: ['.gemini/antigravity-cli/brain/one/.system_generated/logs/transcript.jsonl', lines(
      { type: 'USER_INPUT', content: '<USER_REQUEST>Hello</USER_REQUEST><ADDITIONAL_METADATA>' + secret + '</ADDITIONAL_METADATA>' },
      { type: 'TOOL_RESPONSE', content: secret },
      { type: 'PLANNER_RESPONSE', model: 'original', content: visible, thinking: secret }),
    { type: 'USER_INPUT', content: 'New' }],
    gemini: ['.gemini/tmp/sample/chats/session-one.jsonl', lines(
      { sessionId: 'one', projectHash: 'sample' },
      { type: 'user', id: 'a', content: 'Hello' },
      { type: 'gemini', id: 'b', model: 'original', content: secret },
      { type: 'user', id: 'c', content: secret },
      { $rewindTo: 'c' },
      { $patch: { updates: [{ id: 'b', content: visible }] } }),
    { type: 'user', id: 'd', content: 'New' }],
    pi: ['.pi/agent/sessions/example/one.jsonl', lines(
      { type: 'session', id: 'one', cwd: f.tmp },
      { type: 'model_change', id: '0', parentId: null, modelId: 'original' },
      { type: 'message', id: '1', parentId: '0', message: { role: 'user', content: 'Hello' } },
      { type: 'message', id: '2', parentId: '1', message: { role: 'assistant', content: secret } },
      { type: 'thinking_level_change', id: '3', parentId: '1', thinkingLevel: 'high' },
      { type: 'message', id: '4', parentId: '3', message: { role: 'toolResult', content: secret } },
      { type: 'message', id: '5', parentId: '4', message: { role: 'assistant', content: visible } },
      { type: 'session_info', id: '6', parentId: '5', name: 'Sample Pi' }),
    { type: 'message', id: '7', parentId: '6', message: { role: 'user', content: 'New' } }],
  };
  for (const [name, text] of Object.values(files)) await f.write(name, text);
  for (const source of ['__proto__','../.claude','constructor',['pi'],null]) await f.submit({ source, previewOnly: true }, 400);
  const batches = [];
  for (const [source,[name,,next]] of Object.entries(files)) {
    const history = () => f.history('?source=' + source);
    const preview = () => f.submit({ source, previewOnly: true });
    const apply = async () => f.submit({ source, revision: (await preview()).revision, chats: true, preferences: true });
    const plan = await preview();
    assert.equal(plan.chats, 1, source);
    assert.equal(plan.source, source);
    assert.doesNotMatch(JSON.stringify(plan), /Hello|NEVER_COPY/);
    await f.submit({ source, revision: (await f.preview()).revision, chats: true }, 409);
    const result = await apply();
    assert.equal(result.imported, 1, JSON.stringify(result));
    batches.push({ source, batch: result.batch });
    assert.equal((await apply()).existing, 1);
    const { chats, batch } = await history();
    assert.equal(chats.length, 1);
    assert.equal(batch, result.batch);
    const { id } = chats[0], task = f.runtime.getTask(id);
    assert.equal(task.importedFrom.importKey, source + ':one');
    assert.equal(task.providerId, 'original');
    if (source === 'pi') assert.equal(task.effort, 'high');
    assert.equal(task.execution.enabled, false);
    assert.equal(task.execution.network, false);
    assert.equal((await f.history('?id=' + id)).total, 0);
    const archive = () => f.history('?source=' + source + '&id=' + id);
    const original = await archive();
    assert.deepEqual(original.messages.map(m => m.text), ['Hello','Visible answer']);
    assert.doesNotMatch(JSON.stringify([original, task, f.runtime.store.getEvents(id)]), /NEVER_COPY/);
    await fs.appendFile(path.join(f.home, name), lines(next));
    const sync = await apply();
    assert.equal(sync.updated, 1, source);
    assert.equal((await archive()).messages[2].text, 'New');
    await f.submit({ source: 'codex', undo: sync.batch }, 409);
    assert.equal((await f.submit({ source, undo: sync.batch })).removed, 1);
    assert.deepEqual(await archive(), original);
  }
  assert.equal(f.runtime.store.listTaskSummaries().length, 5);
  for (const { source, batch } of batches) assert.equal((await f.submit({ source, undo: batch })).removed, 1);
  assert.equal((await f.history()).batch, codex.batch);
  assert.equal(f.calls.length, 0);
});

test('Only reviewed instructions transfer. Prompts do not become active jobs, connections or grants', async t => {
  const f = await fixture(t);
  const config = JSON.stringify({ model: 'original', effortLevel: 'high', permissions: { defaultMode: 'plan', allow: [secret] },
    hooks: { PreToolUse: secret }, mcpServers: { example: { command: secret, env: { TOKEN: secret } } } });
  await f.write('.claude/settings.json', config);
  await f.write('.claude/projects/p/agent-x.jsonl', secret);
  await f.write('.claude/projects/p/session/subagents/sub.jsonl', secret);
  await f.write('.claude/skills/helper/SKILL.md', 'Use a consistent voice.');
  await f.write('.claude/commands/write.md', 'Review my draft.');
  await f.write('.claude/CLAUDE.md', 'Personal instructions');
  await f.write('.claude/scheduled-tasks/daily/SKILL.md', 'Draft a report.');
  await f.write('.gemini/config/workflows/review.md', 'Review a change');
  await f.write('.gemini/antigravity/mcp_config.json', config);
  await f.write('.gemini/antigravity/conversations/private.pb', secret);
  await f.write('.gemini/commands/fetch.toml', 'prompt = "!{echo ' + secret + '}"');
  await f.write('.gemini/commands/brief.toml', 'prompt = "Write a brief"');
  await f.write('.gemini/settings.json', config);
  await f.write('.pi/agent/prompts/revise.md', 'Revise a draft.');
  await f.write('.pi/agent/settings.json', JSON.stringify({ defaultModel: 'original', defaultThinkingLevel: 'high', packages: [secret] }));
  for (const [source,names] of Object.entries({ claude: ['claude-instructions','daily','helper','write'], antigravity: ['review'], gemini: ['brief'], pi: ['revise'] })) {
    const p = await f.submit({ source, previewOnly: true });
    assert.deepEqual(p.skills.sort(), names);
    assert.equal(p.chats, 0);
    assert.doesNotMatch(JSON.stringify(p), /NEVER_COPY|Draft a report/);
    if (source === 'claude') {
      assert.equal(p.permission, 'Read-only');
      assert.match(p.warnings.join(), /Recreate the schedule/);
    }
    if (source === 'antigravity') assert.match(p.warnings.join(), /no readable transcript/);
    if (source === 'pi') assert.equal(p.prefs.model_reasoning_effort, 'high');
    else assert.deepEqual(p.mcp, ['example']);
    const result = await f.submit({ source, revision: p.revision, skills: [names[0]], schedules: ['daily'] });
    assert.equal(result.skills, 1);
    assert.equal(result.schedules, 0);
    assert.equal((await f.submit({ source, undo: result.batch })).removed, 1);
  }
  assert.equal(f.runtime.listScheduledJobs().length, 0);
  assert.equal(f.calls.length, 0);
});

test('Gemini JSON, Antigravity full logs, malformed Pi branches and linked files', async t => {
  const f = await fixture(t);
  await f.write('.gemini/tmp/demo/.project_root', f.tmp);
  await f.write('.gemini/tmp/demo/chats/session-older.json', JSON.stringify({ sessionId: 'older', messages: [
    { type: 'user', content: 'Hi' }, { type: 'gemini', thoughts: [secret], content: visible }] }));
  await f.write('.gemini/antigravity-ide/brain/id/.system_generated/logs/transcript_full.jsonl', lines({ type: 'USER_INPUT', content: 'Hi' }));
  await f.write('.pi/agent/sessions/p/broken.jsonl', lines({ type: 'message', id: 'a', parentId: 'a', message: { role: 'user', content: secret } }));
  await fs.mkdir(path.join(f.home, '.claude/projects/p'), { recursive: true });
  // Windows runners without Developer Mode may not create file symlinks.
  await fs.symlink(f.file, path.join(f.home, '.claude/projects/p/skip.jsonl')).catch(async e => {
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
    await f.write('.claude/projects/p/invalid.jsonl', '{broken');
  });
  for (const source of ['gemini','antigravity','pi','claude']) {
    const p = await f.submit({ source, previewOnly: true });
    const result = await f.submit({ source, revision: p.revision, chats: true });
    if (source === 'pi' || source === 'claude') {
      assert.equal(result.imported, 0);
      assert.equal(result.warnings.length, 1);
    } else {
      assert.equal(result.imported, 1);
      const [chat] = (await f.history('?source=' + source)).chats;
      if (source === 'gemini') assert.equal(chat.project, f.tmp);
      assert.doesNotMatch(JSON.stringify(await f.history('?source=' + source + '&id=' + chat.id)), /NEVER_COPY/);
    }
  }
});

test('Claude Desktop pairs reviewed prompts with local schedules and never imports permissions or follows manifest paths', async t => {
  const f = await fixture(t);
  const source = 'claude';
  const index = 'Library/Application Support/Claude/claude-code-sessions/org/account/scheduled-tasks.json';
  const task = { id: 'daily', cronExpression: '30 7 * * 1-5', filePath: '~/.claude/scheduled-tasks/daily/SKILL.md',
    cwd: f.tmp, enabled: true, permissionMode: 'bypassPermissions', approvedPermissions: [secret] };
  await f.write('.claude/scheduled-tasks/daily/SKILL.md', '---\nname: daily\n---\nDraft a report.');
  await f.write('.claude/scheduled-tasks/unused/SKILL.md', 'Keep as skill');
  const save = row => f.write(index, JSON.stringify({ scheduledTasks: [row] }));
  const preview = () => f.submit({ source, previewOnly: true });
  const select = p => ({ source, revision: p.revision, schedules: p.schedules.map(j => j.id) });
  await save(task);
  const p = await preview();
  assert.doesNotMatch(JSON.stringify(p), /NEVER_COPY|Draft a report|bypassPermissions/);
  assert.deepEqual(p.skills, ['unused']);
  assert.equal(p.schedules.length, 1);
  assert.equal(p.schedules[0].next.length, 3);
  assert.equal(p.schedules[0].sourcePath, f.tmp);
  assert.equal(f.runtime.listScheduledJobs().length, 0);
  await save({ ...task, cronExpression: '0 11 * * *' });
  await f.submit(select(p), 409);
  const plan = await preview();
  assert.equal((await f.submit({ source, revision: plan.revision, chats: true })).schedules, 0);
  const applied = await f.submit(select(plan));
  assert.equal(applied.schedules, 1);
  const [job] = f.runtime.listScheduledJobs();
  assert.equal(job.prompt, 'Draft a report.');
  assert.equal(job.expression, '0 11 * * *');
  assert.equal(job.enabled, false);
  assert.equal(job.permissionPreset, 'read_only');
  assert.doesNotMatch(JSON.stringify(job), /NEVER_COPY|bypassPermissions/);
  assert.equal((await f.submit(select(plan))).existing, 1);
  assert.equal((await f.submit({ source, undo: applied.batch })).removed, 1);
  assert.equal(f.runtime.listScheduledJobs().length, 0);
  for (const patch of [{ filePath: f.file }, { cronExpression: '0 0 31 2 *' }, { timeZone: 'Mars' }, { recurring: false }, { sessionId: 'one' }]) {
    await save({ ...task, ...patch });
    const bad = await preview();
    assert.ok(bad.schedules[0].reason);
    assert.equal((await f.submit(select(bad))).schedules, 0);
  }
  assert.equal(f.calls.length, 0);
});

test('Claude schedule locations, legacy JSON and independent accounts remain separate', async t => {
  const f = await fixture(t);
  const source = 'claude';
  const task = { id: 'weekly', enabled: false, cronExpression: '0 8 * * 1' };
  await f.write('.claude/scheduled-tasks/weekly/SKILL.md', 'Inspect weekly tests');
  for (const path of ['AppData/Roaming/Claude', '.config/Claude']) {
    await f.write(path + '/claude-code-sessions/o/a/scheduled-tasks.json', JSON.stringify({ scheduledTasks: [task] }));
  }
  await f.write('.claude/scheduled_tasks.json', JSON.stringify({ tasks: [
    { id: 'weekly', cron: '0 8 * * 1', recurring: true, prompt: 'Read a summary' },
    { id: 'once', cron: '0 8 * * 1', prompt: 'Do not repeat' },
  ] }));
  const plan = await f.submit({ source, previewOnly: true });
  assert.equal(plan.schedules.length, 4);
  assert.equal(new Set(plan.schedules.map(s => s.id)).size, 4);
  const result = await f.submit({ source, revision: plan.revision, schedules: plan.schedules.map(s => s.id) });
  assert.equal(result.schedules, 3);
  assert.ok(f.runtime.listScheduledJobs().every(j => j.permissionPreset === 'read_only' && !j.enabled));
  assert.equal(f.calls.length, 0);
});

test('Claude Desktop preserves future one-time tasks without repeating missed or ambiguous jobs', async t => {
  const f = await fixture(t);
  const source = 'claude';
  const fireAt = Date.now() + 86400000;
  const rows = [{ fireAt, displayName: 'Friday review' }, { fireAt: Date.now() - 1000 },
    { fireAt, lastRunAt: Date.now() }, { fireAt, cronExpression: '0 7 * * *' }, { fireAt: 'invalid' }];
  for (const i of rows.keys()) await f.write('.claude/scheduled-tasks/task-' + i + '/SKILL.md', 'Read the report');
  await f.write('.claude/scheduled-tasks.json', JSON.stringify({
    scheduledTasks: rows.map((row, i) => ({ ...row, id: 'task-' + i })),
  }));
  const plan = await f.submit({ source, previewOnly: true });
  const valid = plan.schedules.filter(s => !s.reason);
  assert.equal(valid.length, 1);
  assert.deepEqual(valid[0].next, [new Date(fireAt).toISOString()]);
  assert.equal(valid[0].name, 'Friday review');
  const result = await f.submit({ source, revision: plan.revision, schedules: plan.schedules.map(s => s.id) });
  assert.equal(result.schedules, 1);
  const [job] = f.runtime.listScheduledJobs();
  assert.equal(job.kind, 'once');
  assert.equal(job.expression, null);
  assert.equal(job.runAt, new Date(fireAt).toISOString());
  assert.equal(job.enabled, false);
  assert.equal(job.nextRunAt, null);
  assert.equal(job.permissionPreset, 'read_only');
});

async function mockHistory(f) {
  const { AntigravityCliProvider } = await import('../src/providers-cli.mjs');
  const file = await f.write('cli.json', '{}');
  const log = async () => (await fs.readFile(file + '.log', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const provider = new AntigravityCliProvider({ binary: process.execPath, useAcp: true,
    environment: { HOME: f.home, USERPROFILE: f.home, SYSTEMROOT: process.env.SYSTEMROOT, GEMINI_API_KEY: secret } });
  const create = provider.historyClient.bind(provider);
  provider.historyClient = cwd => {
    const client = create(cwd);
    assert.deepEqual(client.args, ['acp', '--sandbox', '--disable-telemetry']);
    assert.ok(!client.env.GEMINI_API_KEY);
    client.args = [fileURLToPath(new URL('./helpers/import-agy.mjs', import.meta.url)), file];
    return client;
  };
  f.runtime.providers.set('antigravity-cli', provider);
  return { log, file, provider };
}

test('Antigravity missing history uses explicit, paged ACP replay with dedup, stale checks, sync and undo', async t => {
  const f = await fixture(t);
  const source = 'antigravity';
  const { log, file } = await mockHistory(f);
  const manifest = { sessions: [{ sessionId: 'older', title: 'Recovered', cwd: f.tmp }, { sessionId: 'unavailable' }] };
  await fs.writeFile(file, JSON.stringify(manifest));
  await f.write('.gemini/antigravity/brain/local/transcript.jsonl', lines({ type: 'USER_INPUT', content: 'Local chat' }));
  await f.write('.gemini/antigravity-cli/conversations/older.db', secret);
  const preview = () => f.submit({ source, previewOnly: true, includeCli: true });
  const local = await f.submit({ source, previewOnly: true });
  assert.equal(local.chats, 1);
  assert.match(local.warnings.join(), /no readable transcript/);
  await assert.rejects(fs.stat(file + '.log'));
  const p = await preview();
  assert.equal(p.chats, 3);
  assert.equal(p.cliChats, 2);
  assert.equal(p.warnings.length, 0);
  assert.deepEqual((await log()).map(m => m.method), ['initialize','session/list','session/list']);
  const apply = p => ({ source, revision: p.revision, chats: true, includeCli: true });
  await f.submit({ ...apply(p), includeCli: false }, 409);
  manifest.sessions[0].updatedAt = '2026-06-27T09:14:00Z';
  await fs.writeFile(file, JSON.stringify(manifest));
  await f.submit(apply(p), 409);
  assert.ok(!(await log()).some(m => m.method === 'session/load'));
  const plan = await preview();
  const result = await f.submit(apply(plan));
  assert.equal(result.imported, 2);
  assert.equal(result.warnings.length, 1);
  const history = () => f.history('?source=antigravity');
  const { id } = (await history()).chats.find(c => c.title === 'Recovered');
  const archive = () => f.history('?source=antigravity&id=' + id);
  assert.deepEqual((await archive()).messages.map(m => m.text), ['Hello again','Visible response']);
  assert.doesNotMatch(JSON.stringify([result, await archive(), f.runtime.store.getEvents(id)]), /NEVER_COPY/);
  assert.equal((await f.submit(apply(plan))).existing, 2);
  await fs.writeFile(file, JSON.stringify({ ...manifest, extended: true }));
  const sync = await f.submit(apply(await preview()));
  assert.equal(sync.updated, 1);
  assert.equal((await archive()).total, 3);
  assert.equal((await f.submit({ source, undo: sync.batch })).removed, 1);
  assert.equal((await archive()).total, 2);
  assert.equal((await f.submit({ source, undo: result.batch })).removed, 2);
  const calls = await log();
  assert.ok(calls.every(m => ['initialize','session/list','session/load'].includes(m.method)));
  for (const { params } of calls.filter(m => m.method === 'session/load')) {
    assert.notEqual(params.sessionId, 'local');
    assert.notEqual(params.cwd, f.tmp);
    assert.deepEqual(params.mcpServers, []);
    await assert.rejects(fs.stat(params.cwd));
  }
  assert.equal(f.calls.length, 0);
});

test('History replay respects disconnected, private, local-only and ephemeral states before starting a CLI', async t => {
  const f = await fixture(t);
  const request = { source: 'antigravity', includeCli: true, previewOnly: true };
  await f.submit(request, 403);
  const { file } = await mockHistory(f);
  for (const setting of ['privateOnly','localOnly','strictZdr','ephemeralSession']) {
    await f.runtime.updatePrivacy({ privateOnly: false, localOnly: false, strictZdr: false, ephemeralSession: false, [setting]: true });
    await f.submit(request, 403);
    assert.equal((await f.submit({ ...request, includeCli: false })).canReplay, false);
  }
  await assert.rejects(fs.stat(file + '.log'));
});

test('Selected project tasks are reviewed as data and cannot supply directory access or grants', async t => {
  const f = await fixture(t);
  const projectTasks = [{ id: 'local-job', prompt: 'Plan the sprint', cron: '30 9 * * 1', recurring: true,
    cwd: f.tmp, enabled: true, permissionPreset: 'yolo', approvedPermissions: [secret] }];
  const request = { source: 'claude', projectTasks };
  const p = await f.submit({ ...request, previewOnly: true });
  assert.equal(p.schedules.length, 1);
  assert.equal(p.schedules[0].sourcePath, null);
  assert.doesNotMatch(JSON.stringify(p), /NEVER_COPY|Plan the sprint/);
  const apply = { ...request, revision: p.revision, schedules: [p.schedules[0].id] };
  await f.submit({ ...apply, projectTasks: [{ ...projectTasks[0], prompt: 'Changed' }] }, 409);
  await f.submit({ ...apply, projectTasks: [] }, 409);
  assert.equal((await f.submit(apply)).schedules, 1);
  const [job] = f.runtime.listScheduledJobs();
  assert.equal(job.mode, 'godmode');
  assert.equal(job.prompt, 'Plan the sprint');
  assert.equal(job.permissionPreset, 'read_only');
  assert.equal(job.enabled, false);
  assert.equal(job.sourcePath, null);
  assert.equal((await f.submit(apply)).existing, 1);
  assert.equal(f.calls.length, 0);
});

test('Tightening privacy during CLI replay stops the import and closes the child', async t => {
  const f = await fixture(t);
  const { file, provider } = await mockHistory(f);
  await fs.writeFile(file, JSON.stringify({ sessions: [{ sessionId: 'older' }] }));
  const request = { source: 'antigravity', includeCli: true };
  const preview = await f.submit({ ...request, previewOnly: true });
  const create = provider.historyClient.bind(provider);
  let client;
  provider.historyClient = cwd => {
    client = create(cwd);
    const send = client.request.bind(client);
    client.request = async (...args) => {
      const result = await send(...args);
      if (args[0] === 'session/load') await f.runtime.updatePrivacy({ privateOnly: true });
      return result;
    };
    return client;
  };
  await f.submit({ ...request, revision: preview.revision, chats: true }, 403);
  assert.equal(client.closed, true);
  assert.equal(f.runtime.store.listTaskSummaries().length, 0);
  assert.equal(f.calls.length, 0);
});

const appId = '8efb5041-b279-4687-9acf-132e4a033000';
async function appHistory(t, { listed = true, native = false } = {}) {
  const f = await fixture(t);
  const { file, log } = await mockHistory(f);
  const { DatabaseSync } = await import('node:sqlite');
  const base = path.join(f.home, '.gemini');
  const dir = path.join(base, 'antigravity-cli/conversations');
  const target = path.join(dir, appId + '.db');
  await fs.mkdir(dir, { recursive: true });
  const source = await f.write('.gemini/antigravity/conversations/' + appId + '.db', '');
  const db = new DatabaseSync(source);
  db.exec("CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(step_type TEXT, step_payload TEXT); INSERT INTO steps VALUES('PLANNER_RESPONSE','First answer')");
  db.close();
  await fs.writeFile(file, JSON.stringify({ sessions: listed ? [{ sessionId: appId, title: 'App chat' }] : [], appId, target, native }));
  const request = { source: 'antigravity', includeCli: true };
  const preview = () => f.submit({ ...request, previewOnly: true });
  const apply = (plan, options = {}, status = 200) => f.submit({ ...request, revision: plan.revision, copyApp: true, ...options }, status);
  return { ...f, DatabaseSync, source, target, dir, log, preview, apply };
}

test('Antigravity App import is opt-in, snapshots committed WAL content and preserves both external copies on undo', async t => {
  const f = await appHistory(t);
  const db = new f.DatabaseSync(f.source);
  try {
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO steps VALUES ('PLANNER_RESPONSE','Answer in WAL')");
    const before = await fs.readFile(f.source);
    const wal = await fs.readFile(f.source + '-wal');
    const p = await f.preview();
    assert.equal(p.appChats, 1);
    assert.equal(p.cliChats, 1); // the synthetic CLI-only 'local' entry
    assert.equal(p.chats, 1);
    assert.doesNotMatch(JSON.stringify(p), /Answer in WAL|\.db|\.gemini/);
    assert.equal((await f.apply(p, { copyApp: false })).imported, 0);
    await assert.rejects(fs.stat(f.target));
    const result = await f.apply(p);
    assert.equal(result.copied, 1, JSON.stringify(result));
    assert.equal(result.imported, 1, JSON.stringify(result));
    assert.deepEqual(await fs.readFile(f.source), before);
    assert.deepEqual(await fs.readFile(f.source + '-wal'), wal);
    const [chat] = (await f.history('?source=antigravity')).chats;
    const archive = await f.history('?source=antigravity&id=' + chat.id);
    assert.deepEqual(archive.messages.map(m => m.text), ['Synthetic App question', 'Answer in WAL']);
    assert.equal((await f.preview()).appChats, 0);
    await f.apply(p, {}, 409);
    const cli = await fs.readFile(f.target);
    const undo = await f.submit({ source: 'antigravity', undo: result.batch });
    assert.equal(undo.removed, 1);
    assert.deepEqual(await fs.readFile(f.target), cli);
    assert.equal((await f.log()).filter(m => m.method === 'session/load').length, 2);
    assert.ok(!(await fs.readdir(f.dir)).some(n => n.startsWith('.godmode-')));
  } finally { db.close(); }
});

test('Unlisted App sessions load by reviewed UUID. Native replay avoids copying when supported', async t => {
  for (const options of [{ listed: false }, { native: true }]) {
    const f = await appHistory(t, options);
    const p = await f.preview();
    const result = await f.apply(p);
    assert.equal(result.imported, 1, JSON.stringify(result));
    assert.equal(result.copied || 0, options.native ? 0 : 1);
    if (options.native) await assert.rejects(fs.stat(f.target));
    else assert.deepEqual(await fs.readFile(f.target), await fs.readFile(f.source));
    const repeat = await f.apply(await f.preview(), { chats: !options.native });
    assert.equal(repeat.imported, 0);
    assert.equal(repeat.existing, 1);
  }
});

test('App imports do not overwrite CLI chats, accept stale reviews or publish malformed databases', async t => {
  const f = await appHistory(t);
  const initial = await f.preview();
  await fs.writeFile(f.target, 'original CLI data');
  await f.apply(initial, {}, 409);
  assert.equal((await f.preview()).appChats, 0);
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original CLI data');
  await fs.unlink(f.target);
  await fs.writeFile(f.source, 'invalid');
  await f.apply(initial, {}, 409);
  const invalid = await f.apply(await f.preview());
  assert.equal(invalid.imported, 0);
  assert.equal(invalid.warnings.length, 1);
  assert.deepEqual(await fs.readdir(f.dir), []);
  await f.runtime.updatePrivacy({ privateOnly: true });
  await f.apply(initial, {}, 403);
  assert.deepEqual(await fs.readdir(f.dir), []);
});

test('Copy checks source and destination again after review, rejects linked inputs and never publishes on cancellation', async t => {
  const f = await appHistory(t, { listed: false });
  const { scanWorkspace, copyAppConversation } = await import('../src/workspace-sources.mjs');
  const scan = () => scanWorkspace(f.home, 'antigravity', { history: { sessions: new Map() } });
  const item = (await scan()).sessions.find(s => s.app);
  const stop = () => { throw Error('Stopped'); };
  await assert.rejects(copyAppConversation(item, stop), /Stopped/);
  await assert.rejects(fs.stat(f.target));
  await fs.writeFile(f.target, 'new CLI chat');
  await assert.rejects(copyAppConversation(item, () => {}), /changed/);
  assert.equal(await fs.readFile(f.target, 'utf8'), 'new CLI chat');
  await fs.unlink(f.target);
  await fs.link(f.source, f.source + '.linked');
  assert.equal((await scan()).appChats, 0);
  await fs.unlink(f.source + '.linked');
  await fs.writeFile(f.target + '-wal', 'unrelated');
  assert.equal((await scan()).appChats, 0);
  await fs.unlink(f.target + '-wal');
  await fs.appendFile(f.source, 'changed');
  await assert.rejects(copyAppConversation(item, () => {}), /changed/);
  assert.deepEqual(await fs.readdir(f.dir), []);
});
