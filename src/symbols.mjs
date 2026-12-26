import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isIgnored, readGitignore } from './gitignore.mjs';

const IGNORE_DIRS = new Set(['.git', '.g0dc0d3', 'node_modules', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', 'venv']);
const MAX_SYMBOL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 24 * 1024 * 1024;
const MAX_SCAN_FILES = 1500;

function normalizeTargetPath(targetPath) {
  return targetPath ? String(targetPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '') : '';
}

async function collectCodeFiles(rootDir, targetPath = '') {
  const results = [];
  let totalBytes = 0, cut = false;
  const normTarget = normalizeTargetPath(targetPath);
  const full = () => results.length >= MAX_SCAN_FILES || totalBytes >= MAX_TOTAL_SCAN_BYTES;
  async function walk(relDir, inherited) {
    if (full()) { cut = true; return; }
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try { entries = await fs.readdir(absDir, { withFileTypes: true }); } catch { return; }
    const rules = entries.some(ent => ent.name === '.gitignore') ? [...inherited, ...await readGitignore(rootDir, relDir)] : inherited;
    for (const ent of entries) {
      if (full()) { cut = true; return; }
      if (ent.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      // An ignored path is still searched when the caller names it.
      const named = normTarget && (normTarget === rel || normTarget.startsWith(rel + '/') || rel.startsWith(normTarget + '/'));
      if (!named && isIgnored(rules, rel, ent.isDirectory())) continue;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        if (normTarget && !normTarget.startsWith(rel + '/') && !rel.startsWith(normTarget + '/') && rel !== normTarget) continue;
        await walk(rel, rules);
      } else if (ent.isFile()) {
        if (!CODE_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
        if (normTarget && rel !== normTarget && !rel.startsWith(normTarget + '/')) continue;
        const abs = path.join(rootDir, rel);
        try {
          const st = await fs.stat(abs);
          if (st.size > MAX_SYMBOL_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_SCAN_BYTES) { cut = true; continue; }
          const content = await fs.readFile(abs, 'utf8');
          if (content.includes('\0')) continue;
          totalBytes += st.size;
          results.push({ path: rel, content });
        } catch {}
      }
    }
  }
  await walk('', []);
  return { files: results, cut };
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

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec|fixtures?|examples?|bench)\/|[._-](?:test|spec)\.[a-z]+$|\.d\.ts$/i;
const JS_EXTS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '/index.js', '/index.mjs', '/index.ts', '/index.tsx'];
const MAX_DEFINERS = 2;
// Without imports, only names unlikely to be ordinary words can link two files.
const isDistinctive = name => name.length >= 6 && /[a-z][A-Z]|_[A-Za-z]|[A-Z][a-z]+[A-Z]/.test(name);

/** Files this one imports, resolved inside the workspace. Null when the language gives no usable imports. */
function importedFiles(file, byPath) {
  const ext = path.posix.extname(file.path).toLowerCase(), found = new Set();
  if (JS_EXTS.includes(ext)) {
    let any = false;
    for (const [, spec] of file.content.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"\n]{1,300})['"]/g)) {
      any = true;
      if (!spec.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), spec));
      // TypeScript sources import "./x.js" for a file named x.ts.
      const hit = [base, base.replace(/\.[cm]?js$/, '')].flatMap(stem => JS_EXTS.map(suffix => stem + suffix)).find(candidate => byPath.has(candidate));
      if (hit) found.add(hit);
    }
    return any ? found : null;
  }
  if (ext === '.py') {
    let any = false;
    for (const match of file.content.matchAll(/^\s*(?:from\s+(\.*)([\w.]*)\s+import\s+([^\n#]+)|import\s+([\w.]+))/gm)) {
      any = true;
      const parts = (match[2] || match[4] || '').split('.').filter(Boolean);
      const here = path.posix.dirname(file.path).split('/').filter(part => part !== '.');
      const roots = match[1] ? [here.slice(0, here.length - match[1].length + 1)] : [[], ['src'], here];
      const names = (match[3] || '').split(',').map(name => name.trim().split(/\s/)[0].replace(/[()]/g, '')).filter(Boolean);
      for (const root of roots) {
        const stem = [...root, ...parts].join('/');
        for (const candidate of [`${stem}.py`, `${stem}/__init__.py`, ...names.map(name => `${stem ? stem + '/' : ''}${name}.py`)]) if (byPath.has(candidate)) found.add(candidate);
      }
    }
    return any ? found : null;
  }
  return null;
}

/**
 * Rank files by how much other files rely on them. Imports link files where the
 * language has them; elsewhere a distinctive name defined in one or two places
 * does. Importance flows along links (PageRank). This reads text, not a compiled
 * program: a map for deciding what to read first, never proof of a call.
 */
export function rankWorkspace(files, { path: targetPath = '', limit = 30 } = {}) {
  const definitions = files.map(file => extractSymbolsFromText(file.path, file.content));
  const byPath = new Map(files.map((file, index) => [file.path, index]));
  const names = definitions.map(symbols => new Set(symbols.map(symbol => symbol.name)));
  const definers = new Map();
  definitions.forEach((symbols, index) => {
    for (const { name } of symbols) if (isDistinctive(name)) definers.set(name, (definers.get(name) || new Set()).add(index));
  });
  const links = files.map(() => new Map()), users = files.map(() => new Set()), uses = new Map();
  files.forEach((file, from) => {
    const words = new Set(file.content.match(/[A-Za-z_$][\w$]{2,}/g)), imports = importedFiles(file, byPath);
    const link = (to, name) => {
      if (to === from) return;
      links[from].set(to, (links[from].get(to) || 0) + 1);
      users[to].add(from);
      if (name) uses.set(`${to}:${name}`, (uses.get(`${to}:${name}`) || 0) + 1);
    };
    if (imports) for (const target of imports) {
      const to = byPath.get(target);
      link(to, '');
      for (const name of names[to]) if (words.has(name)) link(to, name);
    } else for (const name of words) {
      const list = definers.get(name);
      if (list && list.size <= MAX_DEFINERS && !names[from].has(name)) for (const to of list) link(to, name);
    }
  });
  const size = files.length || 1, totals = links.map(map => [...map.values()].reduce((sum, weight) => sum + weight, 0));
  let rank = files.map(() => 1 / size);
  for (let round = 0; round < 20; round++) {
    const loose = rank.reduce((sum, value, index) => sum + (totals[index] ? 0 : value), 0);
    const next = files.map(() => 0.15 / size + 0.85 * loose / size);
    links.forEach((map, from) => { for (const [to, weight] of map) next[to] += 0.85 * rank[from] * weight / totals[from]; });
    rank = next;
  }
  const scope = normalizeTargetPath(targetPath);
  return files
    .map((file, index) => ({ file, index, score: rank[index] * (TEST_PATH.test(file.path) ? 0.2 : 1) }))
    .filter(({ file, index }) => definitions[index].length && (!scope || file.path === scope || file.path.startsWith(scope + '/')))
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
    .slice(0, limit)
    .map(({ file, index }) => {
      const seen = new Set();
      return {
        path: file.path,
        usedByFiles: users[index].size,
        symbols: definitions[index]
          .filter(symbol => !seen.has(symbol.name) && seen.add(symbol.name))
          .map(symbol => ({ name: symbol.name, kind: symbol.kind, line: symbol.line, usedByFiles: uses.get(`${index}:${symbol.name}`) || 0, exported: symbol.exported }))
          .sort((a, b) => Number(b.exported) - Number(a.exported) || b.usedByFiles - a.usedByFiles || a.line - b.line)
          .slice(0, 6)
          .map(({ exported, ...symbol }) => symbol),
      };
    });
}

/** @returns {Promise<any>} */
export async function queryWorkspaceSymbols(workspaceOrSnapshot, /** @type {{ path?: string, query?: string, kind?: string, includeReferences?: boolean, overview?: boolean, limit?: number }} */ { path: targetPath, query, kind, includeReferences = false, overview = false, limit = overview ? 25 : 80 } = {}) {
  // Ranking needs every file, even when only one folder is listed.
  const scan = typeof workspaceOrSnapshot === 'string'
    ? await collectCodeFiles(workspaceOrSnapshot, overview ? '' : targetPath)
    : { files: Array.isArray(workspaceOrSnapshot?.files) ? workspaceOrSnapshot.files : [], cut: false };
  const { files } = scan;
  // Never let a partial scan read as "this is everything".
  const partial = scan.cut ? { scanIncomplete: true } : {};
  if (overview) {
    const ranked = rankWorkspace(files, { path: targetPath, limit: Math.max(1, Math.min(40, Number(limit) || 25)) });
    return { ok: true, symbols: [], truncated: false, overview: ranked, filesScanned: files.length, ...partial };
  }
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

  return { ok: true, symbols, truncated, ...partial, ...(includeReferences ? { references, referencesTruncated } : {}) };
}
