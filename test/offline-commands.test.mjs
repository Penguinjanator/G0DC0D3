import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePermission, PERMISSION_PRESETS, routineAction } from '../src/permissions.mjs';
import { suggestedProjectCheck } from '../src/project-check.mjs';

const offline = { workspaceMode: 'copy', execution: { enabled: true, network: false } };
const { balanced, autonomous, review } = PERMISSION_PRESETS;
function action(command, rules = balanced, task = {}, args = {}) {
  const call = { name: 'process.run', args: { command, ...args } };
  return routineAction({ ...offline, ...task }, call, evaluatePermission(rules, call.name, call.args));
}

test('targeted checks keep owner rules and the offline copy boundary', () => {
  for (const command of ['node --test test/slug.test.js', 'node --test ./src/slug.spec.mjs',
    'node --test tests/unit/math.cjs', 'python3 -m unittest', 'python -m unittest tests.test_money',
    'python3 -m unittest test_money', 'python3 -m unittest discover', 'python3 -m py_compile src/money.py',
    'python -m pytest tests/test_money.py', 'pytest test_money.py']) {
    assert.equal(action(command), 'allow', command);
    assert.equal(action(command, autonomous), 'allow');
    assert.equal(action(command, review), 'ask');
    for (const rule of ['ask','deny'])
      assert.equal(action(command, [...balanced, { tool: 'process.run', pattern: command, action: rule }]), rule);
    for (const task of [{ planMode: true }, { workspaceMode: 'live_rw' }, { extraDirectories: [{}] },
      { execution: { enabled: true, network: true } }, { execution: { enabled: false, network: false } }])
      assert.equal(action(command, balanced, task), 'ask');
    for (const args of [{ connection: 'venice' }, { cwd: 'src' }])
      assert.equal(action(command, balanced, {}, args), 'ask');
  }
});

test('no extra flags, dynamic shell syntax, traversal or arbitrary scripts', () => {
  for (const command of ['node --test ../test.js', 'node --test /test.js', 'node --test tests/../test.js',
    'node --test tests/*.js', 'node --test test.js --watch', 'node --test test.js;echo extra',
    'node --test tests/a.js tests/b.js', 'node --test src/deploy.js', 'node --test test.py',
    'node --test -r.js', 'node --test test.js\n', 'python3 -m py_compile .private/key.py',
    'python3 -m py_compile ../test.py', 'python3 -m unittest discover -s elsewhere',
    'python3 -m unittest deploy', 'python3 -m unittest test_money && echo extra',
    'pytest "$PWD/test.py"', 'pytest C:\\tests\\test_x.py', 'pytest test.py > log'])
    assert.equal(action(command), 'ask', command);
});

test('automatic checks respect equivalent prior attempts and explicit permission overrides', () => {
  const edit = { epoch: 1, name: 'repo.patch', status: 'succeeded' };
  for (const [path, content, aliases] of [
    ['package.json', '{"scripts":{"test":"node test.js"}}', ['npm test','npm run test','node test.js']],
    ['pytest.ini', '[pytest]', ['pytest','python3 -m pytest','python -m pytest']],
  ]) {
    const snapshot = { files: [{ path, content, sha256: 'same' }] };
    const task = { ...offline, acceptance: { mode: 'owner' }, initialSnapshot: snapshot };
    for (const platform of ['darwin','win32']) {
      const select = (rules, ops = [edit]) => suggestedProjectCheck(task, snapshot, rules, ops, 1, platform);
      const expected = path === 'package.json' && platform === 'win32' ? 'node test.js' : aliases[0];
      assert.equal(select(balanced).args.command, expected);
      for (const command of aliases) {
        for (const action of ['ask','deny'])
          assert.equal(select([...balanced, { tool: 'process.run', pattern: command, action }]), null);
        const prior = { name: 'process.run', args: { command }, status: 'succeeded' };
        assert.equal(select(balanced, [edit, prior]), null);
        assert.equal(select(balanced, [prior, edit]).args.command, expected);
        assert.equal(select(balanced, [{ ...prior, status: 'failed' }, edit]), null);
      }
    }
  }
});

test('a model cannot use the other npm spelling to skip an Ask or Deny override', () => {
  for (const policy of ['ask', 'deny']) {
    for (const pattern of ['npm test', 'npm run test']) {
      const rules = [...balanced, { tool:'process.run', pattern, action:policy }];
      assert.equal(action('npm test', rules), policy);
      assert.equal(action('npm run test', rules), policy);
    }
  }
});
