import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePermission, hasEffectOption, insertTaskAllowRule, PERMISSION_PRESETS } from '../src/permissions.mjs';

const action = (command, rules = PERMISSION_PRESETS.safe) => evaluatePermission(rules, 'process.run', { command }).action;

test('read-only commands stop being automatic when an option writes a file or runs a program', () => {
  for (const command of [
    'git diff --output=src/a.js', 'git diff --output src/a.js', 'git diff --outp=a', 'git log --out"put"=a', "git log '--output=a'", 'git show --out\\put=a', 'git diff {--output=a.js,--stat}',
    'git diff --ext-diff', 'git log -p --textconv', 'git diff --ext', 'git diff *', 'tree -o a.js', 'tree -ao a.js',
  ]) assert.equal(action(command), 'ask', command);
  for (const command of [
    'git status', 'git diff', 'git diff --stat HEAD~2', 'git log --oneline -5', 'git log -p -c src/a.js', 'git show HEAD@{1}', 'git diff --text', 'git diff --exit-code', 'git diff -- *.js', 'git log --pages', 'tree -L 2', 'ls -la', 'cat a.js', 'git show --pretty=short',
  ]) assert.equal(action(command), 'allow', command);
});

test('an approved pattern does not cover those options either', () => {
  const rules = insertTaskAllowRule([...PERMISSION_PRESETS.safe], { tool: 'process.run', pattern: 'git log*', action: 'allow' });
  assert.equal(action('git log --output=a', rules), 'ask');
  // An exact approval still stands: the owner saw this very command.
  assert.equal(action('git log --output=a', insertTaskAllowRule([...PERMISSION_PRESETS.safe], { tool: 'process.run', pattern: 'git log --output=a', action: 'allow' })), 'allow');
  assert.equal(hasEffectOption('npm test --output=x'), false);
});
