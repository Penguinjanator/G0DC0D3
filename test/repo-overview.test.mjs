import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { queryWorkspaceSymbols } from '../src/symbols.mjs';
import { parseGitignore, isIgnored } from '../src/gitignore.mjs';

async function repo(t, files) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-map-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await fs.writeFile(path.join(dir, name), text); }
  return dir;
}

test('overview ranks files by real imports, not shared words', async t => {
  const dir = await repo(t, {
    'src/core.mjs': 'export function parse() {}\nfunction helper() {}\nexport function unused() {}\n',
    'src/decoy.mjs': 'export function run() {}\nexport function parse() {}\n',
    'src/a.mjs': "import { parse } from './core.mjs';\nexport const a = () => parse(run);\n",
    'src/b.ts': "import { parse } from './core.mjs';\nexport function bee() { parse(); run(); }\n",
    'src/c.mjs': "const { parse } = await import('./core.mjs');\nexport function sea() { run(); }\n",
    'test/core.test.mjs': "import { parse } from '../src/core.mjs';\nexport function popular() {}\n",
  });
  const map = await queryWorkspaceSymbols(dir, { overview: true });
  assert.equal(map.overview[0].path, 'src/core.mjs');
  assert.equal(map.overview[0].usedByFiles, 4);
  assert.deepEqual(map.overview[0].symbols.map(symbol => symbol.name), ['parse', 'unused', 'helper']);
  assert.equal(map.overview.find(file => file.path === 'src/decoy.mjs').usedByFiles, 0);
  assert.equal(map.overview.at(-1).path, 'test/core.test.mjs');
  const scoped = await queryWorkspaceSymbols(dir, { overview: true, path: 'test', limit: 1 });
  assert.deepEqual(scoped.overview.map(file => file.path), ['test/core.test.mjs']);
});

test('overview follows Python imports and distinctive names elsewhere', async t => {
  const python = await repo(t, { 'pkg/__init__.py': '', 'pkg/db.py': 'class Database:\n  pass\n', 'pkg/web/views.py': 'from ..db import Database\n', 'pkg/cli.py': 'from pkg.db import Database\n', 'pkg/other.py': 'def get():\n  pass\n' });
  assert.deepEqual((await queryWorkspaceSymbols(python, { overview: true })).overview.slice(0, 1).map(file => [file.path, file.usedByFiles]), [['pkg/db.py', 2]]);
  const go = await repo(t, { 'router.go': 'func NewRouter() {}\nfunc get() {}\n', 'main.go': 'func main() { NewRouter(); get() }\n', 'misc.go': 'func set() {}\n' });
  assert.deepEqual((await queryWorkspaceSymbols(go, { overview: true })).overview[0].symbols[0], { name: 'NewRouter', kind: 'function', line: 1, usedByFiles: 1 });
});

test('symbol search respects .gitignore unless the ignored path is named', async t => {
  const dir = await repo(t, { '.gitignore': 'generated/\n', 'src/a.js': 'function wanted() {}\n', 'generated/a.js': 'function wanted() {}\n', 'src/.gitignore': 'local.js\n', 'src/local.js': 'function wanted() {}\n' });
  assert.deepEqual((await queryWorkspaceSymbols(dir, { query: 'wanted' })).symbols.map(symbol => symbol.path), ['src/a.js']);
  assert.deepEqual((await queryWorkspaceSymbols(dir, { query: 'wanted', path: 'generated' })).symbols.map(symbol => symbol.path), ['generated/a.js']);
});

test('gitignore rules follow Git for anchoring, directories, globs and negation', () => {
  const check = (rules, file, directory = false) => isIgnored(parseGitignore(rules), file, directory);
  for (const [rules, file, expected, directory] of [
    ['*.log', 'a/b.log', true], ['/build', 'build', true, true], ['/build', 'src/build', false, true], ['out/', 'out', false], ['out/', 'x/out', true, true],
    ['docs/*.md', 'docs/a.md', true], ['docs/*.md', 'docs/x/a.md', false], ['**/tmp', 'a/b/tmp', true], ['a/**/z', 'a/z', true], ['a/**/z', 'a/b/c/z', true],
    ['*.js\n!keep.js', 'keep.js', false], ['# note\n\n', 'note', false], ['file?.txt', 'file1.txt', true], ['[ab].c', 'b.c', true], ['[!a].c', 'a.c', false], ['a+b(1)', 'a+b(1)', true], ['\\#x', '#x', true],
  ]) assert.equal(check(rules, file, directory), expected, `${rules} vs ${file}`);
});

test('a hostile .gitignore cannot stall matching', () => {
  const started = performance.now();
  for (const pattern of ['*a'.repeat(240) + '*b', '**/a/'.repeat(90) + 'zz', '[a-z]*'.repeat(80) + '0']) {
    const rules = parseGitignore(pattern);
    for (let i = 0; i < 50; i++) assert.equal(isIgnored(rules, 'a'.repeat(200) + '/a'.repeat(100), false), false);
  }
  assert.ok(performance.now() - started < 2000);
});
