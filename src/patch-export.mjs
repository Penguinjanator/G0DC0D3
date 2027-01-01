import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';

const blob = text => {
  if (text === null) return '0'.repeat(40);
  const bytes = Buffer.from(text);
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};
function lines(text) {
  if (!text) return [];
  const result = text.split('\n');
  if (text.endsWith('\n')) result.pop();
  return result;
}

/** Whole-file unified hunks deliberately require the imported base to match.
 * Export only; the controller never applies this patch to the original project.
 */
/** @param {any[]} diff @param {{ prefix?: string }} [options] prefix: where the project lies inside a larger repository, such as "apps/web/". */
export function createGitPatch(diff, { prefix = '' } = {}) {
  return diff.map(({ path, before, after, binary, executable }) => {
    if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\')
      || path.split('/').some(part => {
        const lower = part.toLowerCase();
        return !part || part === '.' || part === '..' || lower === '.git' || lower === '.g0dc0d3';
      })
      || /[\x00-\x1f\x7f]/.test(path)) throw new Error('This filename cannot be exported as a safe Git patch.');
    if (binary) throw new Error(`A patch can only hold text, and ${path} is not. Copy that file from the project copy by hand.`);
    if (![before, after].every(text => text === null || typeof text === 'string' && !text.includes('\0')))
      throw new Error('Patch export supports UTF-8 text changes only.');
    if (before === after) return '';
    const a = JSON.stringify('a/' + prefix + path), b = JSON.stringify('b/' + prefix + path);
    let patch = `diff --git ${a} ${b}\n`;
    if (before === null) patch += `new file mode ${executable ? '100755' : '100644'}\n`;
    if (after === null) patch += 'deleted file mode 100644\n';
    patch += `index ${blob(before)}..${blob(after)}\n`;
    const oldLines = lines(before), newLines = lines(after);
    // Empty-file additions/deletions are fully represented by the mode and index.
    if (!oldLines.length && !newLines.length) return patch;
    patch += `--- ${before === null ? '/dev/null' : a}\n+++ ${after === null ? '/dev/null' : b}\n`;
    patch += `@@ -${oldLines.length ? 1 : 0},${oldLines.length} +${newLines.length ? 1 : 0},${newLines.length} @@\n`;
    for (const [text, list, prefix] of [[before, oldLines, '-'], [after, newLines, '+']]) {
      list.forEach((line, index) => {
        patch += prefix + line + '\n';
        if (index === list.length - 1 && !text.endsWith('\n')) patch += '\\ No newline at end of file\n';
      });
    }
    return patch;
  }).join('');
}

/** Mark new files that can be run, so that a patch keeps the permission. @param {string} workspace @param {any[]} diff */
export async function withExecutable(workspace, diff) {
  if (process.platform === 'win32') return diff;
  return Promise.all(diff.map(async file => {
    if (file.before !== null || file.after === null || file.binary) return file;
    const stat = await fs.lstat(nodePath.join(workspace, file.path)).catch(() => null);
    return stat?.isFile() && (stat.mode & 0o111) ? { ...file, executable: true } : file;
  }));
}

/** Where a folder lies inside its Git repository, such as "apps/web/", or "". Git reads patch paths from the top of the repository. @param {string | null | undefined} folder */
export async function repositoryPrefix(folder) {
  if (!folder) return '';
  for (let dir = nodePath.resolve(folder), up = nodePath.dirname(dir); ; dir = up, up = nodePath.dirname(dir)) {
    if (await fs.lstat(nodePath.join(dir, '.git')).catch(() => null)) return nodePath.relative(dir, nodePath.resolve(folder)).split(nodePath.sep).filter(Boolean).map(part => part + '/').join('');
    if (up === dir) return '';
  }
}
