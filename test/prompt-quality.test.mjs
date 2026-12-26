import assert from 'node:assert/strict';
import test from 'node:test';
import { compileInstructions, taskContextData } from '../src/prompts.mjs';
import { HttpProvider, toolAliases, withWireNames } from '../src/providers-http.mjs';
import { TOOLS } from '../src/tool-schema.mjs';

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
