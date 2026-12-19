import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContext } from '../src/context-builder.mjs';
import { TOOLS } from '../src/tool-schema.mjs';
import { evaluatePermission } from '../src/permissions.mjs';

test('scoped shell hints preserve permissions, private rules and custom tool descriptions', () => {
  const original = TOOLS.find(tool => tool.name === 'process.run').description;
  const deny = { tool: '*', action: 'deny' };
  const allow = { tool: 'process.run', action: 'allow' };
  const rules = [deny, { ...allow, pattern: 'node private-script.mjs' }];
  const get = (permissionRules, options = {}, transparency) => buildContext({
    task: { id: 'trial', objective: 'Fix the project', policy: { maxCalls: 20 }, calls: 1,
      workspaceKind: 'project', execution: { enabled: true }, permissionRules, ...options },
    history: [], files: [], transparency,
  }).tools.find(tool => tool.name === 'process.run')?.description;
  const hint = get(rules);
  assert.match(hint, /verbatim in its own call/);
  assert.ok(hint.length <= original.length);
  assert.doesNotMatch(hint, /private-script/);
  assert.equal(get([deny, { ...allow, argsHash: 'a'.repeat(64) }]), hint);
  assert.equal(get(rules, {}, { tools: { 'process.run': { description: 'Custom' } } }), 'Custom');
  assert.equal(get([deny]), undefined);
  assert.equal(get(rules, { planMode: true }), undefined);
  assert.equal(get(rules, { execution: { enabled: false } }), undefined);
  assert.equal(get([...rules, allow]), original);
  assert.equal(get([]), original);
  assert.equal(evaluatePermission(rules, 'process.run', { command: rules[1].pattern }).action, 'allow');
  assert.equal(evaluatePermission(rules, 'process.run', { command: 'node other.mjs' }).action, 'deny');
});
