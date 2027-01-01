import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWindowsPrivatePath } from './win-native.mjs';

// Per-runtime capability, outside every task's command sandbox. Same-user host
// processes are trusted; origin checks and a capability protect browser clients.
export function createSession(enabled = true) {
  const token = randomBytes(32).toString('hex');
  let tokenPath;
  const matches = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(token));
  return {
    enabled,
    accepts(req) {
      if (!enabled) return true;
      const bearer = req.headers.authorization?.replace(/^Bearer /, '');
      // Browsers share cookies between ports of one host, so each copy of the app uses its own name.
      return matches(bearer) || (req.headers.cookie || '').split(';').some(item => matches(/^\s*g0d_session(?:_\d+)?=(.*)$/.exec(item)?.[1]));
    },
    exchange(value, res) {
      if (!enabled || matches(value)) {
        res.setHeader('Set-Cookie', `g0d_session${res.socket?.localPort ? `_${res.socket.localPort}` : ''}=${token}; HttpOnly; SameSite=Strict; Path=/`);
        return true;
      }
      return false;
    },
    accessUrl(base) { return enabled ? `${base}/#session=${token}` : base; },
    async publishToken(port) {
      if (!enabled) return;
      // Keep the Windows private-token directory separate from legacy loose ACLs.
      const directory = path.join(os.tmpdir(), process.platform === 'win32'
        ? 'g0dc0d3-sessions-private-v2' : `g0dc0d3-sessions-${process.getuid?.() ?? 'user'}`);
      if (process.platform === 'win32') await checkWindowsPrivatePath(directory, { directory: true });
      else await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('Unsafe local session directory');
      tokenPath = path.join(directory, `${port}.json`);
      const temporary = `${tokenPath}.${randomBytes(12).toString('hex')}`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ port, pid: process.pid, token }), { mode: 0o600, flag: 'wx' });
        if (process.platform === 'win32') await checkWindowsPrivatePath(temporary);
        await fs.rename(temporary, tokenPath);
      } finally { await fs.unlink(temporary).catch(() => {}); }
    },
    async close() {
      if (!tokenPath) return;
      try { const value = JSON.parse(await fs.readFile(tokenPath, 'utf8')); if (matches(value.token)) await fs.unlink(tokenPath); } catch {}
    },
  };
}
