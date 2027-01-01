import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Windows keeps SQLite's shared-memory file locked until the last connection closes.
export async function auditFolder(t, close, parent = os.tmpdir()) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(parent, 'audit-')));
  t.after(async () => {
    await close?.();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}
