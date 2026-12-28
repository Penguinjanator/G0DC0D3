import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/godmode.mjs', import.meta.url));

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-mistakes-'));
  const asked = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', part => { raw += part; });
    req.on('end', () => {
      if (req.method === 'POST') asked.push(raw);
      const down = raw.includes('REFUSE');
      res.writeHead(down ? 401 : 200, { 'content-type': 'application/json' });
      res.end(down ? '{"error":{"message":"bad key"}}' : '{"choices":[{"message":{"content":"Hello there."},"finish_reason":"stop"}]}');
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  let runs = 0;
  const run = (args, input = '') => new Promise(done => {
    const child = spawn(process.execPath, ['--no-warnings', bin, ...args, '--data', path.join(dir, `data${++runs}`)], {
      cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir, NO_COLOR: '1', G0D_LOCAL_URL: `http://127.0.0.1:${server.address().port}/v1`, G0D_LOCAL_MODEL: 'm', G0D_LOCAL_TIER: 'local' },
    });
    let out = '', err = '';
    child.stdout.on('data', part => { out += part; }); child.stderr.on('data', part => { err += part; });
    child.on('close', code => done({ code, out, err }));
    child.stdin.end(input);
  });
  return { run, asked };
}

test('a mistake in the terminal gets one clear line and a failure code', async t => {
  const { run, asked } = await setup(t);
  for (const [args, expected] of [
    [['inspect'], /Provide a task ID/], [['inspect', 'nope'], /Task not found/], [['resume', 'nope'], /Task not found/],
    [['cron', 'add'], /name is required/], [['migrate', 'nope'], /godmode migrate/], [['hi', '--standalone', '--nosuchflag'], /Unknown option --nosuchflag/],
    [['hi', '--standalone', '--workflow', 'nope'], /Unknown workflow/], [['hi', '--standalone', '-m', 'nope'], /No available model/],
    [['hi', '--standalone', '-m', 'local', '--timeout', 'abc'], /requestTimeoutMs/], [['--standalone'], /Give a prompt/],
  ]) {
    const { code, err } = await run(args);
    assert.equal(code, 1, args.join(' '));
    assert.match(err, expected, args.join(' '));
    assert.doesNotMatch(err, /\n\s+at /, `${args.join(' ')} printed a stack trace`);
  }
  assert.equal(asked.length, 0, 'no model was contacted');
});

test('exec never swaps an unknown model for another one', async t => {
  const { run, asked } = await setup(t);
  const wrong = await run(['exec', 'hi', '-m', 'nope']);
  assert.equal(wrong.code, 2);
  assert.match(wrong.err, /no available model matches "nope"/);
  assert.equal(asked.length, 0);
  const right = await run(['exec', 'hi', '-m', 'local']);
  assert.equal(right.code, 0, right.err);
  assert.match(right.out, /Hello there/);
});

test('a one-shot run that does not finish exits with a failure', async t => {
  const { run } = await setup(t);
  assert.equal((await run(['hi', '--standalone', '-m', 'local'])).code, 0);
  assert.equal((await run(['REFUSE', '--standalone', '-m', 'local'])).code, 1);
});

test('/plan <message> switches mode and sends the message', async t => {
  const { run, asked } = await setup(t);
  const { out, code } = await run(['chat', '--standalone', '-m', 'local'], '/plan sketch the PELICAN page\n/model\n/quit\n');
  assert.equal(code, 0);
  assert.match(out, /Plan Mode/);
  assert.match(asked.join(), /sketch the PELICAN page/);
  assert.doesNotMatch(out, /scripted-primary/, 'test models are not offered next to real ones');
});

test('a one-shot request that starts with a path is sent, but a lone unknown command is not', async t => {
  const { run, asked } = await setup(t);
  await run(['/orders returns the wrong total', '--standalone', '--yolo', '-m', 'local']);
  assert.ok(asked.some(body => body.includes('/orders returns the wrong total')));
  const before = asked.length, typo = await run(['/pln', '--standalone', '-m', 'local']);
  assert.match(typo.out + typo.err, /Unknown command \/pln/);
  assert.equal(asked.length, before);
});
