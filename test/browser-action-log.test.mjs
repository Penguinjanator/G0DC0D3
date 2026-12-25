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
