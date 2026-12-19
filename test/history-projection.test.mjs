import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactToolResultObject } from '../src/context-builder.mjs';
import { Store } from '../src/store.mjs';
import { Broker } from '../src/broker.mjs';
import { INTERNAL_REASONING_FIELDS, scrubPortableEvent } from '../src/prompts.mjs';

test('task history applies the portable reasoning projection before matching and excerpting', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'g0d-history-projection-'));
  const store = new Store(root);
  const broker = new Broker({ store });
  const task = store.createTask({ id: 'history-fixture', workspace: root, status: 'running', epoch: 1 });
  t.after(async () => { await broker.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const fields = Object.fromEntries(INTERNAL_REASONING_FIELDS.map(key => [key, `PRIVATE_FIXTURE_${key}`]));
  const event = store.appendEvent(task.id, 'model.response', { ...fields, providerId: 'fixture',
    response: { type: 'message', text: 'Public fixture conclusion: café 界.', ...fields } });
  const call = query => broker.execute(task.id, { id: `query-${query || 'empty'}`, name: 'task.history', args: { query } }, { epoch: 1 });
  for (const query of ['', 'Public fixture conclusion']) {
    const result = await call(query);
    const excerpt = result.events.find(e => e.seq === event.seq);
    assert.ok(excerpt);
    assert.match(excerpt.snippet, /Public fixture conclusion: café 界/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_/);
    if (!query) {
      const projected = JSON.parse(excerpt.snippet);
      assert.deepEqual(projected.data, scrubPortableEvent(event).data);
      assert.equal(excerpt.totalChars, [...excerpt.snippet].length);
    }
  }
  for (const key of INTERNAL_REASONING_FIELDS) {
    const result = await call(`PRIVATE_FIXTURE_${key}`);
    assert.deepEqual(result.events, [], `private ${key} is not a searchable match`);
    assert.equal(result.hasMore, false);
  }
  assert.match(JSON.stringify(store.getEvents(task.id).find(e => e.seq === event.seq)), /PRIVATE_FIXTURE_thinking/,
    'the owner event ledger and same-provider replay retain their source data');
});

test('history still finds ordinary text, preserves task scope, and paginates after projection', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'g0d-history-pages-'));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  store.createTask({ id: 'one', workspace: path.join(root, 'one') });
  store.createTask({ id: 'two', workspace: path.join(root, 'two') });
  const expected = [];
  for (let i = 0; i < 25; i++) expected.push(store.appendEvent('one', 'user.message', { message: `Fixture ${i}: reasoning is an ordinary word in this note.` }).seq);
  store.appendEvent('two', 'user.message', { message: 'FOREIGN_FIXTURE' });
  const found = []; let afterSeq = 0;
  for (;;) {
    const page = store.searchEvents('one', { query: 'reasoning is an ordinary word', afterSeq, limit: 6 });
    assert.ok(page.events.length <= 6);
    assert.doesNotMatch(JSON.stringify(page), /FOREIGN_FIXTURE/);
    found.push(...page.events.map(e => e.seq));
    if (!page.hasMore) break;
    assert.ok(page.nextAfterSeq > afterSeq); afterSeq = page.nextAfterSeq;
  }
  assert.deepEqual(found, expected);
});

test('large history pages survive context assembly without skipping a correction at the boundary', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'g0d-history-fit-'));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  store.createTask({ id: 'large', workspace: root });
  const expected = [];
  for (let i = 0; i < 40; i++) {
    const note = i === 12 ? 'Change the release target to beta.' : 'Status unchanged.';
    const padding = i < 20 ? 'x'.repeat(850) : 'café 界'.repeat(250);
    expected.push(store.appendEvent('large', 'user.message', { message: 'release ' + note + padding }).seq);
  }
  let afterSeq = 0;
  const seen = [];
  do {
    const page = store.searchEvents('large', { query: 'release', afterSeq, limit: 20 });
    assert.equal(compactToolResultObject('task.history', page), null);
    assert.ok(page.nextAfterSeq > afterSeq);
    assert.equal(page.nextAfterSeq, page.events.at(-1).seq);
    seen.push(...page.events);
    if (!page.hasMore) break;
    assert.ok(page.truncated);
    afterSeq = page.nextAfterSeq;
  } while (true);
  assert.deepEqual(seen.map(e => e.seq), expected);
  assert.equal(seen.filter(e => e.snippet.includes('target to beta')).length, 1);
});
