import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let resolved = '0.4.6';
let resolvedCommit = '';
try {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (typeof pkg?.version === 'string' && pkg.version.trim()) {
    resolved = pkg.version.trim();
  }
  const pkgCommit = pkg?.buildCommit || pkg?.gitCommit;
  if (typeof pkgCommit === 'string' && /^[0-9a-f]{7,40}$/i.test(pkgCommit.trim())) {
    resolvedCommit = pkgCommit.trim().slice(0, 12).toLowerCase();
  }
} catch {}

// Git worktrees use a .git file plus shared refs in commondir, not .git/HEAD.
export function readRepositoryCommit(root) {
  try {
    let gitDir = resolve(root, '.git');
    if (statSync(gitDir).isFile()) {
      const match = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, 'utf8').trim());
      if (!match) return 'unknown';
      gitDir = resolve(root, match[1]);
    }
    let commonDir = gitDir;
    try { commonDir = resolve(gitDir, readFileSync(resolve(gitDir, 'commondir'), 'utf8').trim()); } catch {}
    const head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40,64}$/i.test(head)) return head.slice(0, 12).toLowerCase();
    const ref = /^ref: (refs\/[^\r\n\0]+)$/.exec(head)?.[1];
    if (!ref || ref.split('/').some(part => part === '..' || part === '.')) return 'unknown';
    for (const directory of new Set([gitDir, commonDir])) {
      try {
        const sha = readFileSync(resolve(directory, ref), 'utf8').trim();
        if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.slice(0, 12).toLowerCase();
      } catch {}
      try {
        for (const line of readFileSync(resolve(directory, 'packed-refs'), 'utf8').split(/\r?\n/)) {
          const [sha, name] = line.trim().split(/\s+/);
          if (name === ref && /^[0-9a-f]{40,64}$/i.test(sha)) return sha.slice(0, 12).toLowerCase();
        }
      } catch {}
    }
  } catch {}
  return 'unknown';
}

function readGitHeadCommit() {
  const envCommit = String(process.env.G0DC0D3_COMMIT || process.env.GIT_COMMIT || '').trim();
  if (/^[0-9a-f]{7,40}$/i.test(envCommit)) return envCommit.slice(0, 12).toLowerCase();
  return resolvedCommit || readRepositoryCommit(fileURLToPath(new URL('..', import.meta.url)));
}

export const APP_VERSION = resolved;
export const APP_COMMIT = readGitHeadCommit();
export const APP_BUILD_INFO = Object.freeze({ version: APP_VERSION, commit: APP_COMMIT });
