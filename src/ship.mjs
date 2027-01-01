/* Puts reviewed files on a new branch of the user's GitHub repository.
 * All Git work happens in a temporary repository, so the user's project, index, branches and Git settings are never
 * read or changed. The caller shows the plan first and calls ship() only after the user confirms it. No model calls this. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { redactOutboundText } from './privacy.mjs';
import { nullDevicePath, requireGitBinary } from './win-native.mjs';

const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const NULL_DEV = nullDevicePath();
export const GITHUB = 'https://github.com';
const PRIVATE_FILE = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)(?:\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx|keystore|jks))$/i;
const BRANCH = /^(?!-)(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)|\/$|\.$))[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

/** owner/name from a GitHub remote address, or null for anything else. */
export function githubRepository(address) {
  const match = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(String(address || '').trim());
  return match && !/^\.{1,2}$/.test(match[2]) ? `${match[1]}/${match[2]}` : null;
}

/** Files that hold a key the original did not, or that are usually private. */
export function secretsIn(files) {
  const found = [];
  for (const file of files) {
    if (file.after === null) continue;
    if (PRIVATE_FILE.test(file.path)) found.push({ path: file.path, reason: 'This kind of file usually holds private keys or passwords.' });
    else if (redactOutboundText(file.after).count) {
      const before = new Set(text(file.before || '').split('\n'));
      const changed = text(file.after).split('\n').filter(line => !before.has(line)).join('\n');
      if (redactOutboundText(changed).count || redactOutboundText(file.after).count > redactOutboundText(file.before || '').count)
        found.push({ path: file.path, reason: 'A new line looks like a key, token or password.' });
    }
  }
  return found;
}

// Git and gh use the host login. Never forward provider keys, project variables or Git overrides.
export function shippingEnv() {
  const keys = ['HOME', 'USERPROFILE', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
  return { ...Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]])),
    PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin:/usr/sbin:/sbin',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_HOST: 'github.com' };
}

const text = value => String(value).replace(/\r\n/g, '\n');

/** @returns {(args: string[], options?: { input?: string, env?: object, binary?: boolean }) => Promise<any>} */
function gitIn(dir, { protocol, credentialHelper = null, signal, timeout = 120_000 }) {
  const git = requireGitBinary(dir);
  const flags = ['-c', `core.hooksPath=${NULL_DEV}`, '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'protocol.allow=never', '-c', `protocol.${protocol}.allow=always`, '-c', 'http.followRedirects=false', '-c', 'credential.helper=',
    ...(credentialHelper ? ['-c', `credential.${GITHUB}.helper=${credentialHelper}`] : [])];
  return (args, { input, env = {}, binary = false } = {}) => new Promise((resolve, reject) => {
    const child = execFile(git, [...flags, ...args], {
      cwd: dir, timeout, signal, maxBuffer: 32 * 1024 * 1024, encoding: binary ? 'buffer' : 'utf8',
      env: { ...shippingEnv(), GIT_DIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: NULL_DEV, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', LC_ALL: 'C', ...env },
    }, (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr: String(stderr || '') })) : resolve(stdout)));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/**
 * Creates one commit with exactly these files on a new branch, and pushes it. Never overwrites a branch.
 * @param {{ remote: string, base: string, branch: string, title: string, body?: string, author: { name: string, email: string },
 *   files: Array<{ path: string, before: string|null, after: string|null, beforeEncoding?: string, afterEncoding?: string }>,
 *   prefix?: string, credentialHelper?: string|null, allowSecrets?: string[], push?: boolean, localOnly?: boolean, signal?: AbortSignal, update?: {expected: string}, expectedParent?: string }} plan
 * localOnly: the user's privacy setting. Leaving it out blocks the send.
 * remote: an address built by the caller from githubRepository(), never read from the project at push time.
 * prefix: where the project sits inside the repository. push: false checks everything and stops before the push.
 */
export async function ship({ remote, base, branch, title, body = '', author, files, prefix = '', credentialHelper = null, allowSecrets = [], push = true, localOnly = true, signal, update, expectedParent }) {
  if (localOnly !== false) throw fail('SHIP_LOCAL_ONLY', 'Local only is on, so nothing can be sent to GitHub. Turn it off in Settings to ship.', 403);
  const protocol = /^(https):\/\/github\.com\/|^(file):\/\/\//.exec(remote || '')?.slice(1).find(Boolean); // file: is for tests.
  if (!protocol || (protocol === 'https' && (!githubRepository(remote) || remote !== GITHUB + '/' + githubRepository(remote)))) throw fail('SHIP_REMOTE', 'Only GitHub repositories are supported.', 400);
  if (update && !/^[a-f0-9]{40}$/.test(update.expected)) throw fail('SHIP_STALE', 'Review the branch again.');
  if (!BRANCH.test(branch)) throw fail('SHIP_BRANCH', 'Choose a simple branch name, such as fix/login.', 400);
  if (!BRANCH.test(base) || branch === base) throw fail('SHIP_BRANCH', 'Ship to a new branch, not to the branch it will merge into.', 400);
  if (!title?.trim() || /[\r\n\0]/.test(title)) throw fail('SHIP_TITLE', 'Add a one-line title.', 400);
  if (![author?.name, author?.email].every(item => typeof item === 'string' && item.trim() && !/[<>\r\n\0]/.test(item))) throw fail('SHIP_AUTHOR', 'Set your Git name and email first.', 400);
  if (!files?.length) throw fail('SHIP_EMPTY', 'Choose at least one changed file.', 400);
  for (const file of files) {
    const full = prefix + file.path;
    if (/[\0\r\n\\]/.test(full) || full.startsWith('/') || full.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw fail('SHIP_PATH', `Unsupported path: ${file.path}`, 400);
    if (file.beforeEncoding || file.afterEncoding || typeof (file.after ?? '') !== 'string') throw fail('SHIP_ENCODING', `${file.path} is not UTF-8 text. Ship it with Git yourself.`);
  }
  const secrets = secretsIn(files).filter(item => !allowSecrets.includes(item.path));
  if (secrets.length) throw Object.assign(fail('SHIP_SECRETS', `Nothing was sent. Check ${secrets.map(item => item.path).join(', ')} for keys or passwords.`), { secrets });

  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'g0dc0d3-ship-'));
  try {
    const git = gitIn(dir, { protocol, credentialHelper, signal });
    await git(['init', '-q', '--bare', '.']);
    try { await git(['fetch', '-q', '--no-tags', '--depth=1', '--filter=blob:none', remote, `+refs/heads/${update ? branch : base}:refs/ship/base`]); } catch (error) {
      throw fail(/couldn't find remote ref/i.test(error.stderr) ? 'SHIP_BASE' : 'SHIP_FETCH', /couldn't find remote ref/i.test(error.stderr) ? `The repository has no branch named ${base}.` : 'Could not reach the repository. Check your connection and GitHub sign-in.', 502);
    }
    if (!push && !update) {
      const refs = await git(['ls-remote', '--heads', remote, 'refs/heads/' + branch]).catch(() => {
        throw fail('SHIP_FETCH', 'Could not verify the new branch. Check your connection and GitHub sign-in.', 502);
      });
      if (refs.trim()) throw fail('SHIP_BRANCH_EXISTS', 'That branch already exists. Choose a new branch name.');
    }
    // Later reads of single files come from the same place.
    await git(['config', 'remote.ship.url', remote]); await git(['config', 'remote.ship.promisor', 'true']);
    const parent = (await git(['rev-parse', 'refs/ship/base'])).trim(), index = { GIT_INDEX_FILE: path.join(dir, 'ship-index') };
    if ((update && update.expected !== parent) || (expectedParent && expectedParent !== parent)) throw fail('SHIP_STALE', 'The branch changed. Review again.');
    await git(['read-tree', parent], { env: index });
    const conflicts = [];
    for (const file of files) {
      const full = prefix + file.path, row = (await git(['ls-tree', '-z', parent, '--', `:(literal)${full}`])).split('\0')[0];
      const [mode, type, blob] = row ? row.split('\t')[0].split(' ') : [];
      const current = blob && type === 'blob' && mode !== '120000' ? await git(['cat-file', 'blob', blob]) : null;
      // The version online must be the one the work started from. Otherwise this would undo someone's work, or send edits the user never committed.
      if (row && current === null) { conflicts.push({ path: file.path, reason: 'Online it is a link or a folder.' }); continue; }
      if ((current === null) !== (file.before === null) || current !== null && text(current) !== text(file.before)) {
        conflicts.push({ path: file.path, reason: current === null ? `It is not on ${base} yet. Commit and push your own version first.` : file.before === null ? `${base} already has a file with this name.` : `${base} has a different version, or you have edits you did not commit.` });
        continue;
      }
      if (file.after === null) { await git(['update-index', '-z', '--index-info'], { env: index, input: `0 ${'0'.repeat(parent.length)}\t${full}\0` }); continue; }
      // Keep the line endings the repository uses.
      const content = current !== null && !current.includes('\r\n') && file.before.includes('\r\n') ? text(file.after) : file.after;
      const id = (await git(['hash-object', '-w', '--no-filters', '--stdin'], { input: content })).trim();
      await git(['update-index', '-z', '--index-info'], { env: index, input: `${mode || (file.executable ? '100755' : '100644')} ${id}\t${full}\0` });
    }
    if (conflicts.length) throw Object.assign(fail('SHIP_CONFLICT', `Nothing was sent. ${conflicts.map(item => `${item.path}: ${item.reason}`).join(' ')}`), { conflicts });
    const tree = (await git(['write-tree', '--missing-ok'], { env: index })).trim();
    if (tree === (await git(['rev-parse', `${parent}^{tree}`])).trim()) throw fail('SHIP_EMPTY', `${base} already has these changes.`);
    const who = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email };
    const commit = (await git(['commit-tree', tree, '-p', parent, '-F', '-'], { input: `${title.trim()}\n${body.trim() ? `\n${body.trim()}\n` : ''}`, env: who })).trim();
    if (push) {
      // A follow-up must fast-forward exactly the previously shipped commit.
      try { await git(['push', '-q', '--no-verify', `--force-with-lease=refs/heads/${branch}:${update?.expected || ''}`, remote, `${commit}:refs/heads/${branch}`]); } catch (error) {
        throw /stale info|already exists|fetch first|rejected/i.test(error.stderr) ? fail('SHIP_BRANCH_EXISTS', `GitHub did not accept the branch ${branch}. It may already exist, or a rule may block it.`) : fail('SHIP_PUSH', 'GitHub did not accept the push. Check that you can write to this repository.', 502);
      }
    }
    return { commit, parent, branch, base, digest: createHash('sha256').update(tree).digest('hex'), pushed: push };
  } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
}
