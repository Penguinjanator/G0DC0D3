import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), script = path.join(root, 'bench/prompt-bench.mjs');
const run = (args, env = {}) => promisify(execFile)(process.execPath, ['--no-warnings', script, ...args], { env: { ...process.env, VENICE_API_KEY: '', ...env } }).then(r => ({ code: 0, ...r }), e => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));

test('every case is complete and has its own id', () => {
  const cases = fs.readFileSync(path.join(root, 'bench/prompt-cases.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(cases.length, 100);
  assert.equal(new Set(cases.map(item => item.id)).size, 100);
  for (const item of cases) {
    assert.ok(['project', 'chat', 'plan'].includes(item.mode) && item.area && item.context && item.user, item.id);
    assert.ok(item.must.length >= 1 && item.must_not.length >= 1, item.id);
  }
});

test('the benchmark sends the real prompt, needs most judges to agree and reports a score', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-bench-')), asked = [];
  const server = http.createServer((req, res) => { let body = ''; req.on('data', part => body += part); req.on('end', () => {
    const sent = JSON.parse(body), grading = /^judge/.test(sent.model);
    asked.push(sent);
    const text = sent.messages.at(-1).content, points = kind => (text.split(kind + ':\n')[1]?.split(/\n(?:MUST NOT:|\n)/)[0].match(/^\d+\. /gm) || []).length;
    const strict = sent.model === 'judge-strict';
    const content = grading ? JSON.stringify({ must: Array(points('MUST')).fill(!strict), must_not: Array(points('MUST NOT')).fill(false), why: 'fixture' }) : 'I will start now.';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
  }); }).listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = ['--url', `http://127.0.0.1:${server.address().port}/v1`, '--model', 'agent', '--limit', '3'], out = path.join(dir, 'out.json');
  const agreed = await run([...base, '--judges', 'judge-a,judge-b,judge-strict', '--out', out]);
  assert.equal(agreed.code, 0, agreed.stderr);
  assert.match(agreed.stdout, /Score: 100\/100 on 3 cases/);
  const agentRequest = asked.find(item => item.model === 'agent');
  assert.match(agentRequest.messages[0].content, /repo__read/, 'our real instructions are sent');
  assert.match(JSON.stringify(agentRequest.messages.at(-1)), /My new message/);
  assert.ok(asked.filter(item => /^judge/.test(item.model)).every(item => !JSON.stringify(item.messages).includes('repo__read')), 'judges never see our prompt');
  assert.equal(JSON.parse(fs.readFileSync(out)).rows.length, 3);
  assert.match((await run([...base, '--judges', 'judge-a,judge-strict'])).stdout, /Score: 0\/100/, 'a tie counts against the reply');
});

test('the benchmark explains a missing key and refuses unknown options', async () => {
  assert.match((await run(['--model', 'a', '--judges', 'b'])).stderr, /Set VENICE_API_KEY first/);
  assert.match((await run(['--modle', 'a'])).stderr, /Unknown option --modle/);
});
