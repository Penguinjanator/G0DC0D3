import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolPlaybook, buildCompactFastPlaybook, compileInstructions, formatCompactTurnContext, taskContextData } from '../src/prompts.mjs';
import { compactToolResultObject } from '../src/context-builder.mjs';
import { catalogMessages } from '../src/providers-http.mjs';
import { TOOLS } from '../src/tool-schema.mjs';
import { toolRiskClass } from '../src/permissions.mjs';

test('tool playbooks respect limited memory, file, web and browser capabilities', () => {
  for (const build of [buildToolPlaybook, buildCompactFastPlaybook]) {
    const readOnly = build(['repo.read', 'memory.search']);
    assert.doesNotMatch(readOnly, /repo\.write|repo\.patch|memory\.save|memory\.recall_chats/);
  }
  assert.doesNotMatch(buildToolPlaybook(['web.search']), /web\.fetch|browser\.open/);
  assert.doesNotMatch(buildToolPlaybook(['browser.open']), /browser\.act|browser\.snapshot|browser\.close/);
  const shell = buildToolPlaybook(['process.run'], { execEnabled: true });
  assert.doesNotMatch(shell, /web\.search|web\.fetch|browser\.\*/);
  assert.match(shell, /installs and downloads will fail/);
  assert.match(buildToolPlaybook(['process.run'], { execEnabled: true, networkEnabled: true }), /sites the user allows/);
  const allNames = new Set(TOOLS.map(t => t.name));
  for (const tool of TOOLS) {
    for (const build of [buildToolPlaybook, buildCompactFastPlaybook]) {
      const mentioned = build([tool.name], { execEnabled: true }).match(/[a-z]+\.[a-z_]+(?:\.[a-z_]+)?/g) || [];
      assert.deepEqual(mentioned.filter(n => allNames.has(n) && n !== tool.name), [], `${tool.name} must not recommend unavailable tools`);
    }
  }
});

test('repository reference text stays available outside privileged roles in every prompt layout', () => {
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    for (const nativePrefixStable of [false, true]) {
      const context = { task: { id: 'reference-fixture', objective: 'Inspect a fixture', workspaceKind: 'project', effort },
        tools: [], files: [{ path: 'AGENTS.md', content: 'REPOSITORY_REFERENCE_CANARY' }], history: [], nativePrefixStable };
      assert.doesNotMatch(compileInstructions(context), /REPOSITORY_REFERENCE_CANARY/);
      assert.match(taskContextData(context).projectGuidance, /REPOSITORY_REFERENCE_CANARY/);
      assert.match(formatCompactTurnContext(context), /REPOSITORY_REFERENCE_CANARY/);
      const messages = catalogMessages(context);
      assert.doesNotMatch(JSON.stringify(messages.filter(m => m.role === 'system')), /REPOSITORY_REFERENCE_CANARY/);
      assert.match(JSON.stringify(messages.filter(m => m.role === 'user')), /REPOSITORY_REFERENCE_CANARY/);
    }
  }
});

test('browser compaction discloses omitted controls and preserves outcome warnings without mutating the original', () => {
  const result = { ok: true, url: 'http://fixture.invalid/', title: 'Synthetic', text: 'Long fixture text '.repeat(650),
    actionDispatched: true, observationWarning: { code: 'BROWSER_TIMEOUT', message: 'Refresh the image without repeating input.' },
    scope: { selector: '#receipt' }, elementCount: 80, elementsTruncated: false,
    elements: Array.from({ length: 80 }, (_, i) => ({ ref: `e-${i}`, text: 'Fixture control '.repeat(4), tag: 'button', role: 'button', rect: { x: 0, y: i * 40, w: 120, h: 30 } })) };
  const compact = compactToolResultObject('browser.act', result);
  assert.equal(typeof compact, 'object');
  assert.ok(compact.elements.length < result.elements.length);
  assert.equal(compact.elementsTruncated, true);
  assert.equal(compact.elementCount, 80);
  assert.equal(compact.actionDispatched, true);
  assert.deepEqual(compact.observationWarning, result.observationWarning);
  assert.deepEqual(compact.scope, result.scope);
  assert.equal(result.elements.length, 80);
  assert.equal(result.elementsTruncated, false);
  const dense = { ...result, elements: result.elements.map(e => ({ ...e, text: 'x'.repeat(120), href: 'https://fixture.invalid/' + 'p'.repeat(200), options: Array(12).fill('o'.repeat(60)) })) };
  const bounded = compactToolResultObject('browser.act', dense);
  assert.equal(typeof bounded, 'object', 'dense controls must not erase structured outcome evidence');
  assert.ok(JSON.stringify(bounded).length <= 12288);
  assert.equal(bounded.actionDispatched, true);
  assert.deepEqual(bounded.observationWarning, result.observationWarning);
  assert.ok(bounded.elements.length > 0);
  assert.equal(bounded.elementsTruncated, true);
});

test('live folder scope is described accurately and every advertised tool has an explicit risk class', () => {
  for (const [workspaceMode, expected] of [['live_ro', 'live-folder-read-only'], ['live_rw', 'live-folder-editable'], ['copy', 'task-copy']]) {
    assert.equal(taskContextData({ task: { workspaceMode }, tools: [] }).permissions.scope, expected);
  }
  for (const tool of TOOLS) assert.notEqual(toolRiskClass(tool.name), 'unknown', tool.name);
});

test('legacy browser compaction reserves room for newly added omission metadata', () => {
  const result = { ok: true, url: 'https://fixture.invalid/', title: 'T'.repeat(307), text: 'Fixture', actionDispatched: true,
    elements: Array.from({ length: 20 }, (_, i) => ({ ref: `e-${i}`, text: 'Fixture control '.repeat(8),
      tag: 'button', role: 'button', options: Array(8).fill('o'.repeat(50)), rect: { x: 0, y: i * 40, w: 120, h: 30 } })) };
  const compact = compactToolResultObject('browser.act', result);
  assert.equal(typeof compact, 'object', 'omission metadata must not push the result back into an opaque fallback');
  assert.ok(JSON.stringify(compact).length <= 12288);
  assert.equal(compact.actionDispatched, true);
  assert.equal(compact.elementCount, 20);
  assert.equal(compact.elementsTruncated, true);
  assert.ok(compact.elements.length > 0 && compact.elements.length < 20);
  assert.equal(compact.elements[0].ref, 'e-0');
  assert.equal(result.elements.length, 20);
  assert.equal(result.elementCount, undefined);
});
