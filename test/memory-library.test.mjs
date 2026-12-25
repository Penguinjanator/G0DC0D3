import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { MemoryStore } from '../src/memory.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'g0d-memory-library-'));
  const store = new Store(dir);
  const memory = new MemoryStore(store);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.transaction(() => {
    const insert = store._stmt('INSERT INTO memories(id, scope, title, content, tags, kind, created_at, updated_at, valid_until) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 2105; i++) {
      const id = `library-${String(i).padStart(4, '0')}`;
      insert.run(id, i < 2100 ? 'global' : 'project:/synthetic/late-project',
        i === 2100 ? 'Übertragung library canary' : `Saved note ${i}`,
        `Synthetic library content ${i}.`, '[]', i >= 2100 ? 'decision' : 'fact',
        '2026-01-01T00:00:00.000Z', new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), null);
    }
    insert.run('archived-note', 'global', 'Archived note', 'Excluded archived canary.', '[]', 'fact',
      '2025-01-01', '2025-01-01', '2026-01-01');
  });
  memory.updateControlPolicy({ pinnedIds: ['library-2100'], mutedIds: ['library-2101'] });
  return { memory };
}

test('owner overview counts and searches the complete library before limiting visible results', t => {
  const { memory } = fixture(t);
  const overview = memory.getOverview();
  assert.equal(overview.stats.total, 2105);
  assert.equal(overview.stats.byKind.decision, 5);
  assert.equal(overview.stats.pinnedCount, 1);
  assert.equal(overview.stats.mutedCount, 1);
  assert.equal(overview.memories.length, 100);
  assert.equal(overview.memories[0].id, 'library-2100');
  assert.equal(overview.scopes.find(s => s.scope === 'project:/synthetic/late-project').count, 5);
  assert.match(overview.promptPreview, /Übertragung library canary/);
  const found = memory.getOverview({ query: 'ÜBERTRAGUNG' });
  assert.deepEqual(found.memories.map(m => m.id), ['library-2100']);
  const muted = memory.getOverview({ scope: 'project:/synthetic/late-project', status: 'muted' });
  assert.deepEqual(muted.memories.map(m => m.id), ['library-2101']);
});

test('owner memory pages cover every active note once in a stable library', t => {
  const { memory } = fixture(t);
  const seen = [];
  let offset = 0;
  do {
    const page = memory.getOverview({ limit: 80, offset });
    assert.equal(page.matchingCount, 2105);
    assert.ok(page.memories.length <= 80);
    seen.push(...page.memories.map(m => m.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(seen.length, 2105);
  assert.equal(new Set(seen).size, 2105);
  assert.ok(!seen.includes('archived-note'));
  assert.equal(memory.getOverview({ limit: Infinity, offset: NaN }).memories.length, 100);
});

test('JSON and Markdown exports include every active memory beyond the old export and list caps', t => {
  const { memory } = fixture(t);
  const exported = JSON.parse(memory.exportMemories().body);
  assert.equal(exported.count, 2105);
  assert.equal(exported.memories.length, 2105);
  assert.ok(exported.memories.some(m => m.id === 'library-2104'));
  assert.deepEqual(exported.policy.pinnedIds, ['library-2100']);
  assert.ok(!exported.memories.some(m => m.id === 'archived-note'));
  const md = memory.exportMemories({ format: 'md' }).body;
  assert.match(md, /Synthetic library content 2104/);
  assert.doesNotMatch(md, /Excluded archived canary/);
});
