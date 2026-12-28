import { promises as fs } from 'node:fs';
import path from 'node:path';

const within = (file, root) => { const rel = path.relative(root, file); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); };

/**
 * Models often write "/app.js" for the project's app.js, or the original project's
 * full path while working on a copy. Turn those into project paths. A path whose
 * first folder exists on this computer is left alone, so real outside paths still
 * meet the usual folder rules. Runs before permission rules see the call.
 */
export async function projectPath(task, raw) {
  if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.includes('\0')) return raw;
  const file = path.normalize(raw);
  if (within(file, path.resolve(task.workspace))) return raw;
  if ((task.workspaceMode || 'copy') === 'copy' && task.sourcePath && within(file, path.resolve(task.sourcePath))) {
    return path.relative(path.resolve(task.sourcePath), file).split(path.sep).join('/') || '.';
  }
  if (process.platform === 'win32') return raw;
  const inside = file.replace(/^\/+/, '');
  if (!inside) return raw;
  try { await fs.lstat('/' + inside.split('/')[0]); return raw; } catch (error) { if (error.code !== 'ENOENT') return raw; }
  return inside;
}

const FIELDS = { 'repo.read': ['path'], 'repo.write': ['path'], 'repo.patch': ['path'], 'repo.delete': ['path'], 'repo.move': ['from', 'to'], 'repo.copy': ['from', 'to'], 'repo.list': ['path'], 'repo.search': ['path'], 'repo.glob': ['path'], 'repo.symbols': ['path'], 'process.run': ['cwd'] };

export async function useProjectPaths(task, calls) {
  for (const call of Array.isArray(calls) ? calls : []) {
    for (const field of FIELDS[call?.name] || []) if (call.args?.[field]) call.args[field] = await projectPath(task, call.args[field]);
  }
}
