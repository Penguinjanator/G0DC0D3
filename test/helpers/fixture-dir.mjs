import { after } from 'node:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// TestContext.after callbacks run in registration order. Remove the directories
// only after all test-level hooks have closed SQLite handles and child processes.
const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

export async function fixtureDir(prefix) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
