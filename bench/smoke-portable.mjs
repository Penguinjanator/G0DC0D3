// Offline, isolated end-to-end check of the portable suite and its report.
import '../test/helpers/isolated-home.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createApp } from '../src/server.mjs';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'godmode-portable-'));
const turns = new Map();
let calendarRuns = 0;
const provider = {
  id: 'offline', kind: 'http', label: 'Scripted local fixture', available: true, directChat: true,
  async turn({ task }) {
    const turn = (turns.get(task.id) || 0) + 1;
    turns.set(task.id, turn);
    if (turn === 1) return { type: 'tool', calls: [{ id: 'read', name: 'repo.read', args: { path: 'WORKSPACE.md' } }] };
    if (turn === 2) {
      // Omit one slot on the second try. The grader must detect it despite
      // a normal finish, a successful write and the correct file name.
      const files = task.objective.includes('close.json')
        ? { 'close.json': { units: 4, revenueCents: 3 * 199 + 300, refundIds: ['B'] } }
        : task.objective.includes('slots.json')
          ? { 'slots.json': ++calendarRuns === 2 ? ['10:00'] : ['10:00', '11:30'] }
          : { 'queue.json': ['lime', 'mango', 'fig'], 'counts.json': { pending: 3, completed: 1 } };
      return { type: 'tool', calls: Object.entries(files).map(([name, value], i) => ({
        id: `write${i}`, name: 'repo.write', args: { path: name, content: JSON.stringify(value) },
      })) };
    }
    return { type: 'message', finish: 'done', text: 'Created the requested files.' };
  },
};

const app = await createApp({ dataDir: path.join(dir, 'state'), providers: new Map([[provider.id, provider]]), auth: false, startScheduler: false });
try {
  const url = await app.listen(0);
  const output = path.join(dir, 'results');
  await promisify(execFile)(process.execPath, [
    '--import', './test/helpers/isolated-home.mjs', 'bench/godmode-benchmark.mjs', '--url', url,
    '--suite', 'bench/suites/portable.json', '--out-dir', output, '--providers', provider.id,
    '--effort', 'high', '--skip-grade', '--attempts', '3',
  ], { timeout: 180000 });
  const [folder] = await fs.readdir(output);
  const { results, reliability } = JSON.parse(await fs.readFile(path.join(output, folder, 'summary.json'), 'utf8'));
  assert.equal(turns.size, 9);
  assert.ok(results.every(r => r.effort === 'high' && r.calls === 3));
  assert.deepEqual(results.filter(r => !r.requirementsMet).map(r => [r.id, r.attempt, r.checksPassed]), [['slot-finder', 2, '0/1']]);
  assert.deepEqual(reliability.requirements, { passed: 8, failed: 1, unknown: 0, completeCases: 3, all: 2, any: 3, mixed: 1 });
  assert.equal(reliability.graded.unknown, 9);
  console.log('PASS · 9 scripted attempts · detected the one deliberately incomplete answer · no model grades');
} finally {
  await app.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
