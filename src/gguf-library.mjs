import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MIN_GGUF_BYTES = 50 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 600; // per root
const MAX_SCAN_DEPTH = 4;
const MAX_MODEL_SHARDS = 128;

function parseShard(filename) {
  const match = /^(.*)-(\d{5})-of-(\d{5})(\.gguf)$/i.exec(filename);
  if (!match) return null;
  const [, stem, index, count, extension] = match;
  return { stem, index: Number(index), count, extension };
}

/** @param {{dataDir?: string, homeDir?: string}} options */
export function getModelRoots({ dataDir, homeDir = os.homedir() }) {
  const roots = [];
  if (dataDir) roots.push({ dir: path.join(dataDir, 'models'), source: 'g0dm0d3' });
  if (homeDir) {
    roots.push({ dir: path.join(homeDir, '.lmstudio', 'models'), source: 'lmstudio' });
    roots.push({ dir: path.join(homeDir, '.cache', 'lm-studio', 'models'), source: 'lmstudio' });
  }
  return roots;
}

export function prettyModelName(filePath) {
  const base = path.basename(filePath, path.extname(filePath));
  const parent = path.basename(path.dirname(filePath));
  if (base.length < 10 && parent && parent !== 'models') {
    return `${parent} · ${base}`.slice(0, 96);
  }
  return base.slice(0, 96);
}

/** @param {{dataDir?: string, homeDir?: string, minBytes?: number}} [options] */
export async function discoverGgufLibrary({ dataDir, homeDir = os.homedir(), minBytes = MIN_GGUF_BYTES } = {}) {
  const roots = getModelRoots({ dataDir, homeDir });
  const results = [];
  const seenPaths = new Set();
  let partial = false;
  let visited = 0;

  async function walk(dir, source, depth) {
    if (depth > MAX_SCAN_DEPTH) { partial = true; return; }
    let entries;
    try {
      entries = await fs.opendir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT' || depth > 0) partial = true;
      return;
    }
    // The iterator closes the directory even on early exit.
    for await (const entry of entries) {
      if (visited >= MAX_SCAN_ENTRIES) { partial = true; break; }
      visited += 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await walk(full, source, depth + 1);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith('.gguf')) continue;
        if (lower.includes('mmproj') || lower.endsWith('.part')) continue;
        // Skip shard 2+ of multi-part GGUFs (llama-server loads shard 00001 automatically)
        const shard = parseShard(entry.name);
        if (shard && shard.index !== 1) continue;
        let st;
        try { st = await fs.stat(full); } catch { partial = true; continue; }
        if (st.size < minBytes) continue;
        const resolved = path.resolve(full);
        if (seenPaths.has(resolved)) continue;
        seenPaths.add(resolved);
        results.push({
          id: createHash('sha256').update(resolved).digest('hex').slice(0, 12),
          name: prettyModelName(resolved),
          fileName: entry.name,
          filePath: resolved,
          sizeBytes: st.size,
          sizeGb: Math.round(st.size / (1024 ** 3) * 10) / 10,
          source,
          modifiedAt: st.mtime.toISOString(),
        });
      }
    }
  }

  for (const root of roots) {
    // A large folder must not consume the next installation's budget.
    visited = 0;
    await walk(root.dir, root.source, 0);
  }
  results.sort((a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime());
  return { models: results, partial };
}

export async function scanLocalGgufModels(options = {}) {
  return (await discoverGgufLibrary(options)).models;
}

export async function getModelFileBytes(modelPath, size) {
  const split = parseShard(path.basename(modelPath));
  if (!split) return size;
  const { stem, index, count, extension } = split;
  const parts = Number(count);
  const invalid = () => Object.assign(new Error('Select the first GGUF shard of a complete model stored in one folder.'), { status: 400, code: 'INVALID_MODEL_SHARDS' });
  if (index !== 1 || parts < 2 || parts > MAX_MODEL_SHARDS) throw invalid();
  let total = size;
  for (let i = 2; i <= parts; i++) {
    const filename = `${stem}-${String(i).padStart(5, '0')}-of-${count}${extension}`;
    const stat = await fs.lstat(path.join(path.dirname(modelPath), filename)).catch(() => null);
    if (!stat?.isFile()) throw invalid();
    total += stat.size;
  }
  return total;
}
