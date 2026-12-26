import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotWorkspace } from '../src/broker.mjs';

test('snapshotWorkspace skips transient files (e.g. sqlite -journal) that vanish mid-scan instead of crashing', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'g0d-snap-enoent-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(join(dir, 'keep.txt'), 'hello\n');
  const journalPath = join(dir, 'ledger.sqlite3-journal');
  await fs.writeFile(journalPath, 'transient');

  const origRealpath = fs.realpath;
  t.after(() => { fs.realpath = origRealpath; });
  fs.realpath = async (p, ...rest) => {
    if (String(p) === journalPath) {
      await fs.unlink(journalPath).catch(() => {});
      const err = new Error(`ENOENT: no such file or directory, realpath '${p}'`);
      err.code = 'ENOENT';
      throw err;
    }
    return origRealpath.call(fs, p, ...rest);
  };

  const snap = await snapshotWorkspace(dir, { expectedRoot: dir });
  assert.deepEqual(snap.files.map(f => f.path), ['keep.txt']);
});
