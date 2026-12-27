// What the app tells the model has to be true: the day, the clock, how much of a file it saw, and what a stopped command left behind.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { compactEvent, compactToolResultObject, replyByteLimit } from '../src/context-builder.mjs';
import { localDate, todayLine } from '../src/local-date.mjs';
import { compileInstructions } from '../src/prompts.mjs';
import { runCommand } from '../src/runner.mjs';

const LIMIT = 28 * 1024;
const shown = (name, result) => compactEvent({ type: 'tool.completed', data: { name, result } }, 0).data.result;
const page = (text, extra = {}) => ({ ok: true, path: 'big.js', content: text.slice(0, 32768), sha256: 'a'.repeat(64), offset: 0, totalChars: text.length, nextOffset: text.length > 32768 ? 32768 : null, truncated: text.length > 32768, ...extra });

test('a large file can be read to the end without a gap', () => {
  const text = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} "quoted" \\ ${'x'.repeat(i % 40)}`).join('\n');
  let seen = '', offset = 0;
  for (let turn = 0; offset !== null && turn < 20; turn++) {
    const end = Math.min(offset + 32768, text.length);
    const result = shown('repo.read', { ...page(text), content: text.slice(offset, end), offset, nextOffset: end < text.length ? end : null, truncated: true });
    assert.ok(JSON.stringify(result).length <= LIMIT);
    assert.equal(text.slice(offset, offset + result.content.length), result.content, 'one continuous piece');
    seen += result.content;
    offset = result.nextOffset;
  }
  assert.equal(seen, text);
});

test('a file that fits in one read but not in one message says that there is more', () => {
  const text = 'const a = 1;\n'.repeat(2400), result = shown('repo.read', page(text));
  assert.equal(result.truncated, true);
  assert.equal(result.nextOffset, result.content.length);
  assert.ok(result.content.endsWith('\n'), 'cut at the end of a line');
  assert.deepEqual(shown('repo.read', page('short\n')), page('short\n'), 'small files are untouched');
});

test('a range of lines reports the last line that was shown', () => {
  const lines = Array.from({ length: 750 }, (_, i) => `${i + 101} ${'y'.repeat(60)}`), text = `${lines.join('\n')}\n`;
  const result = shown('repo.read', { ...page(text), content: text, offset: 5000, totalChars: 90000, nextOffset: 5000 + text.length, startLine: 101, endLine: 850, totalLines: 1200 });
  const last = result.content.trimEnd().split('\n').at(-1);
  assert.equal(result.endLine, Number(last.split(' ')[0]));
  assert.equal(result.nextOffset, 5000 + result.content.length);
});

test('one very long line and wide characters are cut safely', () => {
  const result = shown('repo.read', page('😀'.repeat(20000)));
  assert.ok(result.content.length > 5000 && JSON.stringify(result).length <= LIMIT);
  assert.doesNotMatch(result.content, /[\uD800-\uDBFF]$/);
});

test('shortened command output states how much is missing', () => {
  const stdout = 'z'.repeat(60000), result = shown('process.run', { ok: true, exitCode: 0, stdout });
  const left = Number(result.stdout.match(/…(\d+) chars left out here…/)[1]);
  assert.equal(result.stdout.replace(/\n\[….*…\]\n/, '').length + left, stdout.length);
});

test('file lists carry names and sizes, not fingerprints', () => {
  const files = Array.from({ length: 400 }, (_, i) => ({ path: `src/part-${i}.js`, sha256: 'b'.repeat(64), bytes: i }));
  const result = shown('repo.list', { ok: true, files });
  assert.equal(result.files.length, 400);
  assert.deepEqual(result.files[3], { path: 'src/part-3.js', bytes: 3 });
  assert.equal(files[3].sha256.length, 64, 'the saved record keeps them');
  assert.deepEqual(shown('repo.search', { ok: true, matches: [{ path: 'a', line: 1, text: 'x', sha256: 'c' }], truncated: false }).matches, [{ path: 'a', line: 1, text: 'x' }]);
  assert.equal(compactToolResultObject('repo.list', { ok: true, files: files.slice(0, 5) }), null);
});

test("today is the user's own day", async () => {
  const script = "import('./src/local-date.mjs').then(m => { const d = new Date('2026-12-27T02:38:00Z'); console.log(m.localDate(d) + '|' + m.todayLine(d)); })";
  const at = TZ => promisify(execFile)(process.execPath, ['-e', script], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, TZ } }).then(r => r.stdout.trim());
  assert.equal(await at('America/New_York'), '2026-12-26|Saturday 2026-12-26 (America/New_York)');
  assert.equal(await at('Asia/Tokyo'), '2026-12-27|Sunday 2026-12-27 (Asia/Tokyo)');
  const text = compileInstructions({ task: { id: 'day', workspaceKind: 'project' }, tools: ['repo.read'], files: [], history: [] });
  assert.ok(text.includes(todayLine()) && text.includes(localDate()));
});

test('commands see the same clock as the user, and learn when they were stopped', { skip: process.platform === 'win32' }, async t => {
  const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clock-')));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const task = { id: 'clock', workspace, execution: { enabled: true, network: false, timeoutMs: 20000 }, policy: {} };
  let result;
  try { result = await runCommand(task, { command: 'date +%z; node -p "new Date().getTimezoneOffset()"' }, {}); }
  catch (error) { if (/sandbox|unavailable/i.test(`${error.code} ${error.message}`)) return t.skip('no sandbox here'); throw error; }
  const minutes = -new Date().getTimezoneOffset(), sign = minutes < 0 ? '-' : '+', two = n => String(n).padStart(2, '0');
  const [zone, offset] = result.stdout.trim().split('\n');
  assert.equal(zone, `${sign}${two(Math.floor(Math.abs(minutes) / 60))}${two(Math.abs(minutes) % 60)}`);
  assert.equal(Number(offset), -minutes);
});

test('a follow-up about the middle of a long reply can see it', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}. ${'Some words. '.repeat(25)}`).join('\n\n');
  const reply = contextWindow => compactEvent({ type: 'model.response', data: { response: { type: 'final', text } } }, 0, replyByteLimit({ modelMetadata: { contextWindow } })).data.response.text;
  assert.equal(reply(128000), text);
  const small = reply(16000), left = Number(small.match(/…(\d+) chars left out here…/)[1]);
  assert.equal(small.replace(/\n\[….*…\]\n/, '').length + left, text.length);
  // Three bytes a character: still shortened, never dropped for being too big.
  const wide = compactEvent({ type: 'model.response', data: { response: { type: 'final', text: '長い返事。\n'.repeat(8000) } } }, 0, replyByteLimit({ modelMetadata: { contextWindow: 200000 } }));
  assert.ok(Buffer.byteLength(JSON.stringify(wide)) < 36 * 1024 && wide.data.response.text.length > 8000);
});

test('a command stopped at its time limit says that its leftovers are still there', async () => {
  const source = await fs.readFile(new URL('../src/broker.mjs', import.meta.url), 'utf8');
  assert.match(source, /result\.timedOut && !result\.cancelled[\s\S]{0,120}stopped before it finished/);
});
