import { promises as fs } from 'node:fs';
import path from 'node:path';

const IGNORE_DIRS = new Set(['.git', '.g0dc0d3', 'node_modules', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', 'venv']);
const MAX_SYMBOL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 24 * 1024 * 1024;
const MAX_SCAN_FILES = 1500;

function normalizeTargetPath(targetPath) {
  return targetPath ? String(targetPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '') : '';
}

async function collectCodeFiles(rootDir, targetPath = '') {
  const results = [];
  let totalBytes = 0;
  const normTarget = normalizeTargetPath(targetPath);
  async function walk(relDir) {
    if (results.length >= MAX_SCAN_FILES || totalBytes >= MAX_TOTAL_SCAN_BYTES) return;
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try { entries = await fs.readdir(absDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (results.length >= MAX_SCAN_FILES || totalBytes >= MAX_TOTAL_SCAN_BYTES) return;
      if (ent.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        if (normTarget && !normTarget.startsWith(rel + '/') && !rel.startsWith(normTarget + '/') && rel !== normTarget) continue;
        await walk(rel);
      } else if (ent.isFile()) {
        if (!CODE_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
        if (normTarget && rel !== normTarget && !rel.startsWith(normTarget + '/')) continue;
        const abs = path.join(rootDir, rel);
        try {
          const st = await fs.stat(abs);
          if (st.size > MAX_SYMBOL_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_SCAN_BYTES) continue;
          const content = await fs.readFile(abs, 'utf8');
          if (content.includes('\0')) continue;
          totalBytes += st.size;
          results.push({ path: rel, content });
        } catch {}
      }
    }
  }
  await walk('');
  return results;
}

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.rs', '.go', '.swift', '.java', '.kt',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.sh'
]);

const SKIP_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'typeof', 'delete', 'void', 'await', 'constructor']);

function extractSymbolsFromText(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  if (!CODE_EXTS.has(ext)) return [];
  const lines = content.split(/\r?\n/);
  const symbols = [];
  const isPy = ext === '.py';
  const isRs = ext === '.rs';
  const isGo = ext === '.go';
  const isSwift = ext === '.swift';
  const isJsTs = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = i + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

    let m;
    if (isJsTs) {
      if ((m = raw.match(/^\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/))) {
        symbols.push({ name: m[2], kind: 'function', path: filePath, line, exported: Boolean(m[1]), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s*(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/))) {
        symbols.push({ name: m[2], kind: 'class', path: filePath, line, exported: Boolean(m[1]), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s*(export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)\b/))) {
        const k = /\binterface\b/.test(raw) ? 'interface' : /\benum\b/.test(raw) ? 'enum' : 'type';
        symbols.push({ name: m[2], kind: k, path: filePath, line, exported: Boolean(m[1]), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/))) {
        symbols.push({ name: m[2], kind: 'function', path: filePath, line, exported: Boolean(m[1]), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s{2,4}(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/))) {
        if (!SKIP_NAMES.has(m[1])) {
          symbols.push({ name: m[1], kind: 'method', path: filePath, line, exported: false, signature: trimmed.slice(0, 140) });
        }
      }
    } else if (isPy) {
      if ((m = raw.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/))) {
        symbols.push({ name: m[2], kind: m[1].length ? 'method' : 'function', path: filePath, line, exported: !m[2].startsWith('_'), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s*class\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[1], kind: 'class', path: filePath, line, exported: !m[1].startsWith('_'), signature: trimmed.slice(0, 140) });
      }
    } else if (isRs) {
      if ((m = raw.match(/^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[2], kind: 'function', path: filePath, line, exported: Boolean(m[1]), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s*(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type)\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[3], kind: m[2], path: filePath, line, exported: Boolean(m[1]), signature: trimmed.slice(0, 140) });
      }
    } else if (isGo) {
      if ((m = raw.match(/^func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)\s*\(/))) {
        symbols.push({ name: m[1], kind: 'function', path: filePath, line, exported: /^[A-Z]/.test(m[1]), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^type\s+([A-Za-z_][\w]*)\s+(struct|interface)\b/))) {
        symbols.push({ name: m[1], kind: m[2], path: filePath, line, exported: /^[A-Z]/.test(m[1]), signature: trimmed.slice(0, 140) });
      }
    } else if (isSwift) {
      if ((m = raw.match(/^\s*(?:public\s+|open\s+|internal\s+|private\s+|fileprivate\s+)?(?:static\s+|class\s+)?func\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[1], kind: 'function', path: filePath, line, exported: /\b(public|open)\b/.test(raw), signature: trimmed.slice(0, 140) });
      } else if ((m = raw.match(/^\s*(?:public\s+|open\s+|internal\s+|private\s+)?(?:final\s+)?(class|struct|enum|protocol|actor)\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[2], kind: m[1] === 'protocol' ? 'interface' : m[1], path: filePath, line, exported: /\b(public|open)\b/.test(raw), signature: trimmed.slice(0, 140) });
      }
    } else {
      const bounded = raw.length > 2000 ? raw.slice(0, 2000) : raw;
      if ((m = bounded.match(/^\s*(?:(?:public|private|protected|export|static|async|virtual|inline)\s+)*(?:class|struct|interface|enum)\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[1], kind: 'class', path: filePath, line, exported: true, signature: trimmed.slice(0, 140) });
      } else if ((m = bounded.match(/^\s*(?:def|function|func)\s+([A-Za-z_][\w]*)\b/))) {
        symbols.push({ name: m[1], kind: 'function', path: filePath, line, exported: true, signature: trimmed.slice(0, 140) });
      }
    }
  }
  return symbols;
}

export async function queryWorkspaceSymbols(workspaceOrSnapshot, /** @type {{ path?: string, query?: string, kind?: string, includeReferences?: boolean, limit?: number }} */ { path: targetPath, query, kind, includeReferences = false, limit = 80 } = {}) {
  const files = typeof workspaceOrSnapshot === 'string'
    ? await collectCodeFiles(workspaceOrSnapshot, targetPath)
    : (Array.isArray(workspaceOrSnapshot?.files) ? workspaceOrSnapshot.files : []);
  const maxItems = Math.max(1, Math.min(200, Number(limit) || 80));
  const normPath = normalizeTargetPath(targetPath);
  const q = query ? String(query).trim() : '';
  const qLow = q.toLowerCase();
  const kindLow = kind ? String(kind).trim().toLowerCase() : '';

  const allSymbols = [];
  for (const file of files) {
    if (normPath && file.path !== normPath && !file.path.startsWith(normPath + '/')) continue;
    const extracted = extractSymbolsFromText(file.path, file.content);
    for (const sym of extracted) {
      if (kindLow && sym.kind !== kindLow) continue;
      if (qLow) {
        const nLow = sym.name.toLowerCase();
        if (!nLow.includes(qLow)) continue;
        sym._rank = nLow === qLow ? 0 : nLow.startsWith(qLow) ? 1 : 2;
      } else {
        sym._rank = 0;
      }
      allSymbols.push(sym);
    }
  }

  if (qLow) {
    allSymbols.sort((a, b) => a._rank - b._rank || Number(b.exported) - Number(a.exported) || a.path.localeCompare(b.path) || a.line - b.line);
  }
  const truncated = allSymbols.length > maxItems;
  const symbols = allSymbols.slice(0, maxItems).map(({ _rank, ...rest }) => rest);

  let references = [];
  let referencesTruncated = false;
  if (includeReferences && q && /^[A-Za-z_$][\w$]*$/.test(q)) {
    const defSet = new Set(symbols.map(s => `${s.path}:${s.line}`));
    const re = new RegExp(`(?<![A-Za-z0-9_$])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`);
    const maxRefs = 60;
    for (const file of files) {
      if (typeof file?.content !== 'string') continue;
      if (normPath && file.path !== normPath && !file.path.startsWith(normPath + '/')) continue;
      if (!CODE_EXTS.has(path.extname(file.path).toLowerCase())) continue;
      const lines = file.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const lineNo = i + 1;
        if (defSet.has(`${file.path}:${lineNo}`)) continue;
        if (re.test(lines[i])) {
          references.push({ path: file.path, line: lineNo, text: lines[i].trim().slice(0, 160) });
          if (references.length >= maxRefs) {
            referencesTruncated = true;
            break;
          }
        }
      }
      if (referencesTruncated) break;
    }
  }

  return { ok: true, symbols, truncated, ...(includeReferences ? { references, referencesTruncated } : {}) };
}
