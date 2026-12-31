import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { withTaskProcess, shellQuote } from './runner.mjs';
import { APP_STORAGE } from './workspace-grants.mjs';

const worker = fileURLToPath(new URL('./file-effects-worker.mjs', import.meta.url));

// Called only after the broker has authorized a fixed file operation and resolved
// its writable root. No model command, ambient credentials, or extra roots enter
// this boundary. File permissions do not implicitly authorize process.run.
/**
 * @param {{root: string, relPath: string, readOnly?: boolean}} scope
 * @param {{op: 'write'|'create'|'delete'|'move', data?: string, mode?: number, expectedHash?: string|null, identity?: { dev: number, ino: number }, to?: string}} effect
 * @param {{signal?: AbortSignal}} [options]
 */
export async function applyFileEffect(scope, effect, { signal } = {}) {
  if (scope.readOnly) throw Object.assign(new Error('Directory is read-only.'), { code: 'WORKSPACE_READ_ONLY' });
  const root = await fs.realpath(scope.root);
  const resolvedScope = path.resolve(scope.root);
  const sameRoot = process.platform === 'win32'
    ? root.toLowerCase() === resolvedScope.toLowerCase()
    : root === resolvedScope;
  if (!sameRoot) throw Object.assign(new Error('Authorized file root was redirected.'), { code: 'WORKSPACE_CHANGED' });
  const st = await fs.stat(root);
  const task = {
    workspace: root, workspaceMode: 'live_rw',
    workspaceIdentity: { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs },
    extraDirectories: [], execution: { enabled: true, network: false },
    // Run from source, the app keeps private copies below `.g0dc0d3`, a name no project may have.
    [APP_STORAGE]: scope[APP_STORAGE] === true,
  };
  const workerCommand = process.platform === 'win32'
    ? `"${process.execPath}" "${worker}"`
    : `exec ${shellQuote(process.execPath)} ${shellQuote(worker)}`;
  const result = await withTaskProcess(task,
    { command: workerCommand, timeoutMs: 30000 },
    { signal, input: JSON.stringify({ ...effect, root, path: scope.relPath }), readFiles: [worker], authenticateGh: false, directExe: process.execPath, directArgs: [worker] });
  // A killed worker may have completed the rename. Let the operation journal
  // record uncertainty rather than automatically retrying a possible effect.
  if (result.cancelled || result.timedOut || result.exitCode !== 0 || result.truncated) {
    throw Object.assign(new Error('File worker did not confirm completion; reconcile before retrying.'), { code: 'FILE_EFFECT_UNCONFIRMED' });
  }
  let reply;
  try { reply = JSON.parse(result.stdout); } catch {}
  if (reply?.ok !== true) {
    throw Object.assign(new Error(reply?.error?.message || 'File worker did not confirm completion.'), {
      code: reply?.error?.code || 'FILE_EFFECT_UNCONFIRMED', noEffect: reply?.noEffect === true,
    });
  }
  return reply;
}
