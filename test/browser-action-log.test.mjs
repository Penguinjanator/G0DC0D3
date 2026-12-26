import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = (await fs.readFile(new URL('../public/browser-live.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
const server = await fs.readFile(new URL('../src/browser-env.mjs', import.meta.url), 'utf8');

test('one browser action is one log entry, and repeated clicks each get their own', () => {
  const start = source.indexOf('  function pushAction('), end = source.indexOf('\n  }\n', start) + 5;
  const context = vm.createContext({ recentActions: [] });
  vm.runInContext(source.slice(start, end), context);
  const method = server.slice(server.indexOf('  _reportAction('), server.indexOf('  _emit(evt) {'));
  const session = vm.runInContext(`new (class { constructor() { this.actionSeq = 0; this.lastAction = null; } _emit(event) { pushAction({ ...event, id: event.actionId }); } ${method} })()`, context);
  const click = { action: 'click', label: 'Add', x: 1, y: 2, url: 'http://x/' };
  for (let i = 0; i < 3; i++) { session._reportAction(click); session._reportAction({ ...click, title: 'Cart' }, true); }
  assert.deepEqual(Array.from(context.recentActions, action => [action.id, action.title]), [[3, 'Cart'], [2, 'Cart'], [1, 'Cart']]);
  context.pushAction({ ...session.lastAction });
  assert.equal(context.recentActions.length, 3, 'the status poll adds nothing');
  session._reportAction({ action: 'scroll' }, true);
  assert.equal(context.recentActions.length, 4);
});

test('browser dock preserves text selection across live frames and provides copy-URL button', async () => {
  const css = await fs.readFile(new URL('../public/browser-docks.css', import.meta.url), 'utf8');
  assert.match(css, /\.bl-url-text\s*\{[^}]*user-select:\s*text;/);
  assert.match(css, /\.bl-subtitle\s*\{[^}]*user-select:\s*text;/);
  assert.match(css, /\.bl-log-row code\s*\{[^}]*user-select:\s*text;/);

  // setTextIfChanged must skip writing textContent when the string is unchanged (WebKit wipes selection on write)
  const helperStart = source.indexOf('  function setTextIfChanged(');
  const helperEnd = source.indexOf('\n  }\n', helperStart) + 5;
  const ctx = vm.createContext({});
  vm.runInContext(source.slice(helperStart, helperEnd), ctx);
  let writes = 0;
  let stored = 'http://127.0.0.1:8666/index.html';
  const el = {
    get textContent() { return stored; },
    set textContent(v) { writes++; stored = v; },
  };
  ctx.setTextIfChanged(el, 'http://127.0.0.1:8666/index.html');
  assert.equal(writes, 0, 'identical URL must not rewrite textContent');
  ctx.setTextIfChanged(el, 'http://127.0.0.1:8666/other.html');
  assert.equal(writes, 1, 'changed URL must update textContent');
  assert.equal(stored, 'http://127.0.0.1:8666/other.html');

  assert.match(source, /id="bl-copy-url"/, 'URL bar includes one-click copy button');
  assert.match(source, /setTextIfChanged\(urlEl,\s*nextUrl\)/, 'URL bar uses diff-guarded text update');
  assert.match(source, /setTextIfChanged\(sub,/, 'subtitle uses diff-guarded text update');
  assert.match(source, /if \(nextHtml !== lastConsoleHtml\)/, 'console skips unchanged innerHTML writes');
  assert.match(source, /if \(nextHtml !== lastRibbonHtml\)/, 'ribbon skips unchanged innerHTML writes');
});
