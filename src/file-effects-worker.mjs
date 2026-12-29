// Trusted, fixed-operation worker. Its OS sandbox, not path prechecks, is the
// final containment boundary for every filesystem effect (including cleanup).
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const denied = new Set(['.git', '.g0dc0d3', '.claude', '.opencode', 'node_modules']);
const MAX_BYTES = 16 * 1024 * 1024; // Same limit as MAX_EDITABLE_FILE_BYTES in broker.mjs.
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
async function target(root, relative) {
  if (typeof relative !== 'string' || !relative || /[\\\0]/.test(relative) || path.isAbsolute(relative)) fail('PATH_DENIED', 'Invalid relative file path.');
  const parts = relative.split('/').filter(p => p && p !== '.');
  if (!parts.length || parts.some(p => p === '..' || denied.has(p.toLowerCase()) || p.toLowerCase().startsWith('.g0d-write-'))) fail('PATH_DENIED', 'Protected file path.');
  let filename = root;
  for (let i = 0; i < parts.length; i++) {
    filename = path.join(filename, parts[i]);
    const st = await fs.lstat(filename).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
    if (st?.isSymbolicLink()) fail('SYMLINK_DENIED', 'Symbolic links are not supported by scoped tools.');
    if (st && (i === parts.length - 1 ? !st.isFile() : !st.isDirectory())) fail('PATH_DENIED', 'Expected a regular file and directory parents.');
  }
  return filename;
}
async function verifyHash(filename, expected) {
  if (expected === undefined) return;
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
  let hash = null;
  if (handle) {
    try {
      const st = await handle.stat();
      if (!st.isFile()) fail('PREIMAGE_MISMATCH', 'File changed since preparation.');
      if (st.size > MAX_BYTES) fail('WRITE_LIMIT', 'Files over 16 MiB cannot be edited. Use a command instead.');
      hash = createHash('sha256').update(await handle.readFile()).digest('hex');
    } finally { await handle.close(); }
  }
  if (hash !== expected) fail('PREIMAGE_MISMATCH', 'File changed since preparation.');
}

let attempted = false;
let temporary;
try {
  const chunks = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 96 * 1024 * 1024) fail('INVALID_TOOL', 'File payload is too large.');
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!['write', 'create', 'delete', 'move'].includes(input.op)) fail('INVALID_TOOL', 'Unsupported file effect.');
  let root;
  try {
    root = await fs.realpath(input.root);
  } catch (err) {
    // Inside Windows AppContainer, the sandbox grants access to the leaf workspace root
    // without traverse permissions on parent directories (e.g. C:\Users\...\Temp), causing
    // fs.realpath() to throw EPERM even though applyFileEffect already verified realpath
    // outside the sandbox and CreateProcessW launched us with cwd === canonical root.
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      root = path.resolve(input.root);
    } else {
      throw err;
    }
  }
  const samePath = (a, b) => process.platform === 'win32'
    ? String(a || '').toLowerCase() === String(b || '').toLowerCase()
    : a === b;
  if (!samePath(root, input.root) || !samePath(root, process.cwd())) fail('WORKSPACE_CHANGED', 'File root changed.');
  const filename = await target(root, input.path);
  await verifyHash(filename, input.expectedHash);
  if (input.op === 'write' || input.op === 'create') {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    temporary = path.join(path.dirname(filename), `.g0d-write-${randomUUID()}`);
    const mode = Number.isInteger(input.mode) ? input.mode & 0o777 : 0o644;
    const handle = await fs.open(temporary, 'wx', mode);
    try {
      await handle.writeFile(Buffer.from(input.data, 'base64'));
      if (process.platform !== 'win32') await handle.chmod(mode);
      await handle.sync();
    }
    finally { await handle.close(); }
    await target(root, input.path);
    await verifyHash(filename, input.expectedHash);
    attempted = true;
    if (input.op === 'create') {
      // Publish the synced bytes exclusively. rename() could replace a file that
      // appeared after verification. Both paths are inside this one sandbox.
      try { await fs.link(temporary, filename); }
      catch (cause) {
        if (cause.code === 'EEXIST') {
          attempted = false;
          fail('PATH_EXISTS', 'Destination file already exists.');
        }
        if (['ENOTSUP', 'EPERM', 'EACCES', 'ENOSYS'].includes(cause.code)) {
          attempted = false;
          fail('TRANSFER_UNSUPPORTED', 'Cannot safely create this copy on the destination filesystem. The original was kept.');
        }
        throw cause;
      }
    } else {
      await fs.rename(temporary, filename);
      temporary = null;
    }
  } else if (input.op === 'delete') {
    if (input.identity) {
      const st = await fs.lstat(filename);
      if (st.dev !== input.identity.dev || st.ino !== input.identity.ino) fail('PREIMAGE_MISMATCH', 'The original was replaced. Check both files.');
    }
    attempted = true;
    await fs.unlink(filename);
  } else {
    const destination = await target(root, input.to);
    if (filename === destination) fail('INVALID_TOOL', 'Source and destination must differ.');
    const dst = await fs.lstat(destination).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
    const src = await fs.lstat(filename);
    const caseOnly = dst && src.dev === dst.dev && src.ino === dst.ino && filename.toLowerCase() === destination.toLowerCase();
    if (dst && !caseOnly) fail('PATH_EXISTS', 'Destination file already exists.');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await target(root, input.to);
    await verifyHash(filename, input.expectedHash);
    attempted = true;
    await fs.rename(filename, destination);
  }
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, noEffect: !attempted, error: { code: error.code || 'FILE_EFFECT_FAILED', message: error.message } }));
} finally {
  if (temporary) await fs.unlink(temporary).catch(() => {});
}
