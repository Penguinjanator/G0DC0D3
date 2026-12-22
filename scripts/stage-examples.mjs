// Desktop and portable downloads include only the general coding examples.
// Keep new research fixtures, probe code and scripted solutions source-only.
import { constants, copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const runtime = process.argv[2];
if (!runtime) throw new Error('Expected a fresh runtime staging directory.');
const files = [
  'fixtures/index.mjs', 'fixtures/dependency-scheduler.mjs', 'fixtures/inventory-ledger.mjs',
  'fixtures/probes/probes-scheduler.mjs', 'fixtures/probes/probes-inventory.mjs',
  'bench/scripted.mjs', 'bench/scheduler-repairs.mjs', 'bench/inventory-repairs.mjs',
  'bench/run.mjs', 'bench/cases.mjs', 'bench/helpers.mjs', 'bench/crash-child.mjs',
];
for (const directory of ['fixtures', 'bench']) {
  const dest = join(runtime, directory);
  await mkdir(dest, { recursive: true });
  if ((await readdir(dest)).length) throw new Error('Expected empty desktop example directories.');
}
await mkdir(join(runtime, 'fixtures/probes'));
for (const file of files) {
  await copyFile(new URL('../' + file, import.meta.url), join(runtime, file), constants.COPYFILE_EXCL);
}
await writeFile(join(runtime, 'fixtures/extended.mjs'), 'export const extendedFixtures = [];\n', { flag: 'wx' });
await writeFile(join(runtime, 'fixtures/probes/probes-extended.mjs'), 'export const extendedProbes = new Map();\n', { flag: 'wx' });
await writeFile(join(runtime, 'bench/fixture-repairs.mjs'), 'export const extraFixtureRepairs = {};\n', { flag: 'wx' });
