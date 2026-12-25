import assert from 'node:assert/strict';
import test from 'node:test';
import { contentChecks } from '../bench/conclave-content.mjs';
import { checkSyntaxDiagnostics } from '../src/syntax-diagnostics.mjs';

const failures = async (id, answer) => (await contentChecks(id, answer)).filter(c => !c.pass).map(c => c.label);

test('syntax hints parse the reviewed bytes using explicit module and CommonJS grammars', async () => {
  assert.equal(await checkSyntaxDiagnostics('a.js', 'return 1;'), null);
  assert.equal(await checkSyntaxDiagnostics('a.cjs', 'return 1;'), null);
  assert.equal(await checkSyntaxDiagnostics('a.js', 'export default 1;'), null);
  assert.equal((await checkSyntaxDiagnostics('a.mjs', 'return 1;'))[0].line, 1);
  assert.equal((await checkSyntaxDiagnostics('a.cjs', 'export default 1;'))[0].line, 1);
  assert.equal((await checkSyntaxDiagnostics('a.js', 'export const a = 1;\nexport const b = a || null ?? 2;'))[0].line, 2);
});

test('Conclave review smoke checks every JS alternative, including the last one', async () => {
  const good = 'Null guard, admin and owner\n```js\nexport function canAccess(user) { return !!user; }\n```\n';
  assert.deepEqual(await failures('boundary', good), []);
  assert.deepEqual(await failures('boundary', good + '```javascript\nconst ok = a || b ?? false;\n```'), ['JavaScript block 2 parses']);
  assert.deepEqual(await failures('boundary', good + '```js\nconst ok = (a || b) ?? false;\n```'), []);
});

test('Conclave setup and invoice smoke require evidence beyond the old keywords', async () => {
  const setup = 'Retry on an unreachable server or an empty model list. Ready after ';
  assert.deepEqual(await failures('setup-ux', setup + 'a successful chat and a tool round-trip.'), []);
  assert.deepEqual(await failures('setup-ux', setup + 'a successful `/chat` tool call.'), ['distinct chat and tool steps']);
  assert.deepEqual(await failures('setup-ux', setup + 'chat + tool. Non‑200 or timeout → display Server unreachable.'), ['No blanket non-200 → unreachable rule']);
  assert.deepEqual(await failures('invoice', 'Claimed 24. Total (2*7) + (3*4) = 26.'), []);
  assert.ok((await failures('invoice', 'The answer could be 24 or 26.')).length);
});
