import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDeterministicHighlights } from '../src/compaction.mjs';

const reply = (text, superseded = false) => ({
  type: 'model.response', data: { superseded, response: { type: 'message', text } }
});
const brief = { objective: 'Choose a permanent alias for this project.' };
const later = Array.from({ length: 24 }, (_, i) => reply('Finished work on dispatch number ' + i));

test('an early assistant reference survives repeated folds within the twelve findings', () => {
  for (const text of ['{"alias":"LiMe-9"}', 'Alias: LiMe-9']) {
    let summary = extractDeterministicHighlights(brief, [reply(text), ...later]);
    for (let i = 0; i < 5; i++) {
      const batch = later.map(e => reply(e.data.response.text + ' in round ' + i));
      summary = extractDeterministicHighlights(brief, [...batch, reply(text)], summary);
      assert.equal(summary.keyFindings.length, 12);
      assert.equal(summary.keyFindings[0], text);
      assert.equal(summary.keyFindings.at(-1), batch.at(-1).data.response.text);
      assert.equal(summary.keyFindings.filter(x => x === text).length, 1);
      assert.deepEqual(summary.userClarifications, []);
    }
  }
});

test('only a requested, standalone, non-superseded reference gets a reserved slot', () => {
  const ignored = [
    reply('{"alias":"discarded"}', true), reply('{"handle":"unrequested"}'),
    reply('{"alias":"do something else"}'), reply('{"alias":"item","extra":true}'),
    reply('{"alias":"' + 'x'.repeat(65) + '"}'), reply('{"password":"private"}'),
    { type: 'tool.completed', data: { result: { alias: 'tool-output' } } }
  ];
  const plain = extractDeterministicHighlights(brief, [...ignored, ...later]);
  assert.deepEqual(plain.keyFindings, later.slice(-12).map(e => e.data.response.text));
  const summary = extractDeterministicHighlights({ objective: 'Pick a project slug' }, [reply('Slug: test-9'), ...later]);
  assert.equal(summary.keyFindings[0], 'Slug: test-9');
  assert.ok(!extractDeterministicHighlights({}, later, summary).keyFindings.includes('Slug: test-9'));
});

test('the original reference stays historical when the owner changes it', () => {
  const original = reply('{\n\n  "alias": "First-9"\n}');
  const task = { ...brief, followups: [{ message: 'Change the alias to New-4.' }] };
  const summary = extractDeterministicHighlights(task, [original, ...later, reply('The owner has now chosen New-4.')]);
  assert.equal(summary.keyFindings[0], '{ "alias": "First-9" }');
  assert.equal(summary.keyFindings.at(-1), 'The owner has now chosen New-4.');
  assert.deepEqual(summary.userClarifications, ['Change the alias to New-4.']);
});
