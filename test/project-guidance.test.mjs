import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { snapshotWorkspace } from '../src/broker.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { extractProjectGuidance, reachedPaths } from '../src/prompts.mjs';

const file = (name, content) => ({ path: name, content });
const headings = text => [...text.matchAll(/^--- (.+) ---$/gm)].map(match => match[1]);

test('instructions of a folder apply once the work reaches it, most specific last', () => {
  const files = [file('AGENTS.md', 'root'), file('apps/web/AGENTS.md', 'web'), file('apps/web/admin/CLAUDE.md', 'admin'), file('apps/api/AGENTS.md', 'api'), file('apps/website/AGENTS.md', 'site')];
  assert.deepEqual(headings(extractProjectGuidance(files)), ['AGENTS.md']);
  const history = [{ type: 'model.response', data: { response: { calls: [{ name: 'repo.read', args: { path: './apps/web/admin/page.tsx' } }] } } }];
  assert.deepEqual(headings(extractProjectGuidance(files, { reached: reachedPaths({}, history, files) })), ['AGENTS.md', 'apps/web/AGENTS.md · applies to apps/web/', 'apps/web/admin/CLAUDE.md · applies to apps/web/admin/']);
  assert.deepEqual(headings(extractProjectGuidance(files, { reached: reachedPaths({ objective: 'Fix apps/api/users.ts' }, [], files) })), ['AGENTS.md', 'apps/api/AGENTS.md · applies to apps/api/']);
});

test('imports stay inside the project, and nothing is repeated', () => {
  const files = [file('AGENTS.md', 'Shared rules'), file('CLAUDE.md', '@AGENTS.md\n@docs/style.md\n@../../etc/passwd\n@~/.ssh/config\nMail me @home\n```\n@docs/style.md\n```'), file('docs/style.md', 'Two spaces\n@../CLAUDE.md')];
  const text = extractProjectGuidance(files);
  assert.equal(text.split('Shared rules').length, 2);
  assert.equal(text.split('Two spaces').length, 2);
  for (const literal of ['@../../etc/passwd', '@~/.ssh/config', 'Mail me @home', '```\n@docs/style.md\n```']) assert.ok(text.includes(literal), literal);
  assert.deepEqual(headings(extractProjectGuidance([file('AGENTS.md', 'same'), file('CLAUDE.md', 'same')])), ['AGENTS.md']);
});

test('long instructions say what was cut and leave room for the specific ones', () => {
  const files = [file('AGENTS.md', 'r'.repeat(9000)), file('web/AGENTS.md', 'WEB RULES')];
  const text = extractProjectGuidance(files, { reached: ['web/x.js'], limit: 1000 });
  assert.match(text, /AGENTS\.md \(truncated: first 700 of 9000 characters/);
  assert.match(text, /WEB RULES/);
  const guidance = contextWindow => buildContext({ task: { objective: 'x', policy: { maxCalls: 5 }, calls: 0, followups: [] }, history: [], files: [file('AGENTS.md', 'r'.repeat(9000))].map(item => ({ ...item, bytes: 9000, sha256: 'a'.repeat(64) })), snapshotHash: 'h', provider: { id: 'p', contextWindow } }).projectGuidance.length;
  assert.ok(guidance(200000) > 9000);
  assert.ok(guidance(30000) < 6500);
});

test('a project over the file limit keeps its top-level instructions', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-guide-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'aaa'));
  await Promise.all(Array.from({ length: 12 }, (_, index) => fs.writeFile(path.join(dir, 'aaa', `${index}.txt`), 'x')));
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'Rules');
  await fs.writeFile(path.join(dir, 'zzz.txt'), 'x');
  const { files } = await snapshotWorkspace(dir, { maxFiles: 10 });
  assert.equal(files.length, 11);
  assert.ok(files.some(item => item.path === 'CLAUDE.md'));
});
