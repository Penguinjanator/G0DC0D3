// The part of .gitignore that decides what is source: patterns, negation,
// anchoring, directory-only rules, ** and nested files. No Git process needed.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_IGNORE_BYTES = 64 * 1024, MAX_RULES = 1000;

// Patterns come from repositories nobody vetted, so matching never backtracks
// more than one step: no regular expression built from a pattern.
/** @param {string} glob One path segment. @returns {Array<string | null | { test(char: string): boolean }>} null is "*". */
function parseSegment(glob) {
  const tokens = [];
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') { if (tokens.at(-1) !== null) tokens.push(null); }
    else if (char === '?') tokens.push({ test: () => true });
    else if (char === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2), negate = /[!^]/.test(glob[i + 1]);
      const body = glob.slice(i + (negate ? 2 : 1), end), ranges = [];
      for (let k = 0; k < body.length; k++) {
        if (body[k + 1] === '-' && k + 2 < body.length) { ranges.push([body[k], body[k + 2]]); k += 2; }
        else ranges.push([body[k], body[k]]);
      }
      tokens.push({ test: (/** @type {string} */ value) => ranges.some(([from, to]) => value >= from && value <= to) !== negate });
      i = end;
    } else if (char === '\\' && i + 1 < glob.length) tokens.push(glob[++i]);
    else tokens.push(char);
  }
  return tokens;
}
/**
 * Greedy wildcard match over characters or path segments.
 * @param {any[]} pattern @param {ArrayLike<string>} value @param {(token: any, item: string) => boolean} same
 */
function matches(pattern, value, same) {
  let p = 0, v = 0, star = -1, restart = 0;
  while (v < value.length) {
    if (p < pattern.length && pattern[p] === null) { star = p++; restart = v; }
    else if (p < pattern.length && same(pattern[p], value[v])) { p++; v++; }
    else if (star >= 0) { p = star + 1; v = ++restart; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === null) p++;
  return p === pattern.length;
}
const sameChar = (/** @type {any} */ token, /** @type {string} */ char) => typeof token === 'string' ? token === char : token.test(char);
const sameSegment = (/** @type {any} */ tokens, /** @type {string} */ segment) => matches(tokens, segment, sameChar);

/** @param {string} glob */
function pathMatcher(glob) {
  /** @type {any[]} */
  const pattern = [];
  for (const part of glob.split('/')) {
    if (part !== '**') pattern.push(parseSegment(part));
    else if (pattern.at(-1) !== null) pattern.push(null);
  }
  // "logs/**" means what is inside logs, not logs itself.
  if (pattern.length > 1 && pattern.at(-1) === null) pattern.push([null]);
  return (/** @type {string} */ rel) => matches(pattern, rel.split('/'), sameSegment);
}

/** @param {string} text @param {string} [base] Folder holding the file, relative to the root. */
export function parseGitignore(text, base = '') {
  const rules = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (rules.length >= MAX_RULES) break;
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const directory = line.endsWith('/');
    if (directory) line = line.slice(0, -1);
    const anchored = line.includes('/');
    line = line.replace(/^\//, '');
    if (!line || line.length > 500) continue;
    rules.push({ negate, directory, base, matches: pathMatcher(anchored ? line : `**/${line}`) });
  }
  return rules;
}
/** Later rules win, as in Git. @param {any[]} rules @param {string} rel @param {boolean} isDirectory */
export function isIgnored(rules, rel, isDirectory) {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (rule.directory && !isDirectory) continue;
    if (rule.base && !rel.startsWith(rule.base + '/')) continue;
    if (rule.matches(rule.base ? rel.slice(rule.base.length + 1) : rel)) return !rule.negate;
  }
  return false;
}
/** @param {string} root @param {string} relDir */
export async function readGitignore(root, relDir) {
  try {
    const file = path.join(root, relDir, '.gitignore'), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_IGNORE_BYTES) return [];
    return parseGitignore(await fs.readFile(file, 'utf8'), relDir);
  } catch { return []; }
}
