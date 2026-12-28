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

test('snapshotWorkspace retries briefly-modified live daemon logs and degrades continuously-written files to volatile instead of failing the task', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'g0d-snap-live-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(join(dir, 'keep.txt'), 'stable\n');
  const logPath = join(dir, 'daemon.log');
  await fs.writeFile(logPath, 'line 1\n');

  // Case 1: file changes once right between lstat and open (brief daemon append) -> retry succeeds with latest bytes
  const origOpen = fs.open;
  t.after(() => { fs.open = origOpen; });
  let mutatedOnce = false;
  fs.open = async (p, ...rest) => {
    if (String(p) === logPath && !mutatedOnce) {
      mutatedOnce = true;
      await fs.appendFile(logPath, 'line 2\n');
    }
    return origOpen.call(fs, p, ...rest);
  };
  const snap1 = await snapshotWorkspace(dir, { expectedRoot: dir });
  const logEntry1 = snap1.files.find(f => f.path === 'daemon.log');
  assert.ok(logEntry1, 'briefly updated daemon log is captured on retry');
  assert.equal(logEntry1.content, 'line 1\nline 2\n');
  assert.notEqual(logEntry1.volatile, true);

  // Case 2: file is continuously appended on every attempt -> non-strict snapshot marks volatile instead of throwing; strict throws
  await fs.appendFile(logPath, 'case2\n');
  fs.open = async (p, ...rest) => {
    if (String(p) === logPath) {
      await fs.appendFile(logPath, 'stream\n');
    }
    return origOpen.call(fs, p, ...rest);
  };
  const snap2 = await snapshotWorkspace(dir, { expectedRoot: dir });
  const logEntry2 = snap2.files.find(f => f.path === 'daemon.log');
  assert.ok(logEntry2?.volatile, 'continuously written log degrades to volatile entry without failing task');
  assert.equal(logEntry2.content, null);
  assert.ok(snap2.files.some(f => f.path === 'keep.txt' && f.content === 'stable\n'));

  await fs.appendFile(logPath, 'case3\n');
  await assert.rejects(
    () => snapshotWorkspace(dir, { expectedRoot: dir, strictSymlinks: true }),
    { code: 'FILE_CHANGED_DURING_READ' },
  );
});
