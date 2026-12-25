import { chmodSync, statSync } from 'node:fs';

// Windows uses ACLs; POSIX mode bits cannot establish its privacy boundary.
export function protectLocalDataPath(file, mode, { optional = false, platform = process.platform, chmod = chmodSync, stat = statSync } = {}) {
  if (platform === 'win32') return;
  try {
    chmod(file, mode);
    const info = stat(file);
    if ((info.mode & 0o777) !== mode || (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
      throw new Error('Owner-only permissions were not established.');
    }
  } catch (cause) {
    if (optional && cause.code === 'ENOENT') return;
    throw Object.assign(new Error('Cannot protect local data permissions. Choose a private data directory owned by your account.', { cause }), { code: 'DATA_PERMISSIONS_UNSAFE' });
  }
}
