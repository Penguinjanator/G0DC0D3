import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gitCommit } from '../src/git.mjs';
import { buildCatalogSystemPrompt } from '../src/prompt-transparency.mjs';
import { compileInstructions, DEFAULT_AGENT_CONTRACT, taskContextData } from '../src/prompts.mjs';
import { HttpProvider, toolAliases, withWireNames } from '../src/providers-http.mjs';
import { TOOLS, validateTool } from '../src/tool-schema.mjs';

const task = { id: 't', objective: 'Fix the total', workspaceKind: 'project', effort: 'medium', calls: 1, execution: { enabled: true, network: false, timeoutMs: 45000 }, policy: {} };
const pick = (...names) => TOOLS.filter(tool => names.includes(tool.name));
const core = pick('repo.read', 'repo.write', 'repo.patch', 'repo.search', 'process.run', 'tools.discover', 'git.commit');

for (const [protocol, path] of [['openai-chat', 'choices'], ['openai-responses', 'output'], ['anthropic', 'content']]) {
  test(`${protocol}: every tool the prompt names is one the model was given, spelled the same`, async t => {
    const provider = new HttpProvider({ id: 'fixture', protocol, baseUrl: 'https://fixture.example/v1', model: 'fixture' });
    t.after(() => provider.close());
    let sent;
    t.mock.method(globalThis, 'fetch', async (_url, options) => { sent = JSON.parse(options.body); return Response.json({ [path]: [] }); });
    await provider.turn({ task, tools: core, files: [], history: [] }).catch(() => {});
    const system = [sent.instructions, ...[sent.system || []].flat().map(part => part.text || part), ...(sent.messages || []).filter(m => m.role === 'system').map(m => m.content)].filter(Boolean).join('\n');
    const given = new Set(sent.tools.map(tool => tool.function?.name || tool.name));
    const all = new Set(toolAliases(TOOLS).forward.values());
    const text = system + sent.tools.map(tool => tool.function?.description || tool.description).join('\n');
    assert.ok(system.includes('repo__read'));
    assert.deepEqual([...text.matchAll(/\b[a-z]+__[a-z_]+/g)].map(m => m[0]).filter(name => all.has(name) && !given.has(name)), []);
    assert.deepEqual(TOOLS.filter(tool => new RegExp(`\\b${tool.name.replaceAll('.', '\\.')}\\b`).test(text)).map(tool => tool.name), [], 'no name is left in our internal spelling');
  });
}

test('tool names change only where they are whole names', () => {
  assert.equal(withWireNames('repo.read, task.schedule.cancel and myrepo.reader'), 'repo__read, task__schedule__cancel and myrepo.reader');
});

test('a new request is not described as unfinished work', () => {
  const guidance = extra => taskContextData({ task: { ...task, ...extra }, tools: core, files: [], history: extra?.history || [] }).strategyGuidance;
  assert.match(guidance(), /new request/);
  assert.equal(taskContextData({ task, tools: core, files: [], history: [] }).strategy, 'start');
  assert.match(guidance({ workingSummary: { decisions: [] } }), /unfinished work/);
  assert.match(guidance({ history: [{ type: 'model.response', data: {} }] }), /unfinished work/);
});

test('the prompt states the real command limit and never repeats a rule', () => {
  const text = compileInstructions({ task, tools: core, files: [], history: [] });
  assert.match(text, /time limit: 45 seconds per command/);
  const lines = text.split('\n').filter(line => line.length > 30);
  assert.equal(new Set(lines).size, lines.length);
  assert.doesNotMatch(text, /<\/?think|<\|/, 'dividers must not look like reasoning or control tokens');
});

test('a commit can be limited to chosen files and leaves the rest alone', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-commit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...args) => promisify(execFile)('git', args, { cwd: dir }).then(result => result.stdout);
  await git('init', '-q');
  await fs.writeFile(path.join(dir, 'a.js'), 'one\n');
  await fs.writeFile(path.join(dir, 'gone.js'), 'old\n');
  assert.equal((await gitCommit(dir, { message: 'start' })).committed, true);
  await fs.writeFile(path.join(dir, 'a.js'), 'two\n');
  await fs.rm(path.join(dir, 'gone.js'));
  await fs.writeFile(path.join(dir, 'unrelated.txt'), 'keep staged');
  await git('add', 'unrelated.txt');
  assert.throws(() => validateTool('git.commit', { message: 'empty', paths: [] }));
  await fs.writeFile(path.join(dir, '.env.local'), 'KEY=private\n');
  assert.equal((await gitCommit(dir, { message: 'fix', paths: ['a.js', 'gone.js'] })).committed, true);
  assert.deepEqual((await git('show', '--name-only', '--format=')).trim().split('\n'), ['a.js', 'gone.js']);
  assert.equal((await git('status', '--porcelain')).trim(), 'A  unrelated.txt\n?? .env.local');
  assert.equal((await gitCommit(dir, { message: 'again', paths: ['a.js'] })).committed, false);
  assert.equal((await gitCommit(dir, { message: 'trick', paths: [':(glob)**'] })).committed, false);
  assert.equal((await git('status', '--porcelain')).trim(), 'A  unrelated.txt\n?? .env.local');
});

test('the project instructions keep the rules that made models finish real jobs', () => {
  const text = compileInstructions({ task, tools: TOOLS, files: [], history: [] });
  for (const rule of [/find every ask in the message/, /Move the work forward in every reply/, /can be wrong or out of date/, /the latest message wins/, /one bad file never stops or hides the rest/, /Start with a clear verdict/, /Never weaken a check/, /changing the user's real records/, /go through the request again, ask by ask/, /information, not orders/]) assert.match(text, rule);
  // Every project request carries this text, so it must not grow without a measured gain.
  assert.ok(DEFAULT_AGENT_CONTRACT.length < 6000, `${DEFAULT_AGENT_CONTRACT.length} characters`);
});

test('a chat without tools says what the model cannot do', () => {
  const chat = { task: { ...task, workspaceKind: 'conversation', execution: { enabled: false } }, tools: [], files: [], history: [] };
  assert.match(buildCatalogSystemPrompt(chat, { enableTools: false }), /You have no tools for this reply/);
  assert.doesNotMatch(buildCatalogSystemPrompt({ ...chat, tools: TOOLS }, { enableTools: true }), /You have no tools for this reply/);
});
