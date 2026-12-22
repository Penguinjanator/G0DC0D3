import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { extendedFixtures } from '../fixtures/extended.mjs';
import { extendedProbes } from '../fixtures/probes/probes-extended.mjs';

test('source-only case IDs match their independent verifiers', () => {
  assert.ok(extendedFixtures.length > 0);
  assert.deepEqual(extendedFixtures.map(item => item.id), [...extendedProbes.keys()]);
});

test('each installer ships only the five coding examples and their working verifiers', async t => {
  const root = join(import.meta.dirname, '..');
  for (const platform of ['macos.sh', 'linux.sh', 'windows.ps1']) {
    const script = await readFile(join(root, 'scripts', 'package-' + platform), 'utf8');
    assert.match(script, /stage-examples\.mjs/);
    assert.doesNotMatch(script, /cp .*fixtures|cp bench\/\*|'fixtures', 'bench'/);
  }
  // Windows TEMP can use a short path. Import from the same canonical directory the verifier checks.
  const runtime = await realpath(await mkdtemp(join(tmpdir(), 'godmode examples ')));
  t.after(() => rm(runtime, { recursive: true, force: true, maxRetries: 5 }));
  const stage = () => spawnSync(process.execPath, [join(root, 'scripts/stage-examples.mjs'), runtime], { encoding: 'utf8' });
  const staged = stage();
  assert.equal(staged.status, 0, staged.stderr);
  assert.notEqual(stage().status, 0, 'a stale output tree must fail packaging');
  await cp(join(root, 'src'), join(runtime, 'src'), { recursive: true });
  if (process.platform === 'win32') {
    await cp(join(root, 'native/windows'), join(runtime, 'native/windows'), { recursive: true });
  }
  const load = name => import(pathToFileURL(join(runtime, name)));
  const { fixtures } = await load('fixtures/index.mjs');
  const { repairFiles } = await load('bench/scripted.mjs');
  const { materializeFixture, fixtureTask } = await load('bench/helpers.mjs');
  const { evaluateTask } = await load('src/evaluator.mjs');
  const { runBenchmark } = await load('bench/run.mjs');
  assert.equal(typeof runBenchmark, 'function');
  const ids = ['task-board', 'cents-allocation', 'config-parser', 'dependency-scheduler', 'inventory-ledger'];
  assert.deepEqual(fixtures.map(item => item.id), ids);
  assert.deepEqual(Object.keys(repairFiles).sort(), [...ids].sort());
  assert.deepEqual((await readdir(join(runtime, 'fixtures/probes'))).sort(), ['probes-extended.mjs', 'probes-inventory.mjs', 'probes-scheduler.mjs']);
  for (const id of ids) {
    const workspace = join(runtime, 'work', id);
    const fixture = await materializeFixture(id, workspace);
    for (const [file, content] of Object.entries(repairFiles[id])) await writeFile(join(workspace, file), content);
    const result = await evaluateTask(fixtureTask(fixture, workspace));
    assert.equal(result.status, 'pass', id + ' ' + JSON.stringify(result.checks.filter(c => c.status !== 'pass')));
  }
});
