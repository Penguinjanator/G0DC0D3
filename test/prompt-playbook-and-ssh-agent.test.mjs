import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolPlaybook } from '../src/prompts.mjs';
import { selectProgressiveTools } from '../src/tool-selection.mjs';
import { sandboxProfile, validateExecution } from '../src/runner.mjs';
import { normalizeExecution } from '../src/context-builder.mjs';

test('buildToolPlaybook documents tools.discover, browser.eval/screenshot, credential blocks, and sshAgent posture', () => {
  const tools = ['process.run', 'browser.open', 'browser.eval', 'browser.screenshot', 'tools.discover'];
  const off = buildToolPlaybook(tools, { execEnabled: true, networkEnabled: true, sshAgentEnabled: false });
  assert.match(off, /tools\.discover\(\{ group \}\)/);
  assert.match(off, /browser\.eval/);
  assert.match(off, /browser\.screenshot/);
  assert.match(off, /~\/\.ssh/);
  assert.match(off, /ssh sign-in is off/);

  const on = buildToolPlaybook(tools, { execEnabled: true, networkEnabled: true, sshAgentEnabled: true });
  assert.match(on, /ssh works in commands without reading a key file/);
});

test('selectProgressiveTools exposes browser.eval in local plain-chat browser sessions', () => {
  const rawTools = [
    'repo.read', 'repo.write', 'repo.list', 'ui.open', 'artifact.render',
    'web.search', 'web.fetch', 'process.run', 'ui.ask', 'tools.discover',
    'browser.open', 'browser.act', 'browser.snapshot', 'browser.screenshot', 'browser.eval', 'browser.close',
  ].map((name) => ({ name }));
  const selected = selectProgressiveTools(
    rawTools,
    { task: { workspaceKind: 'conversation', objective: 'Open http://127.0.0.1:8789 and inspect the DOM' }, files: [], history: [] },
    { tier: 'local' }
  );
  assert.ok(selected.some((t) => t.name === 'browser.eval'));
});

test('validateExecution and sandboxProfile enforce fail-closed per-chat sshAgent grant without exposing ~/.ssh', () => {
  assert.equal(validateExecution({ enabled: true, network: true, sshAgent: true }).sshAgent, true);
  assert.equal(validateExecution({ enabled: true, network: false, sshAgent: true }).sshAgent, undefined);
  assert.equal(validateExecution({ enabled: false, network: true, sshAgent: true }).sshAgent, undefined);
  assert.equal(normalizeExecution({ enabled: true, network: true, sshAgent: true, timeoutMs: 30000 }).sshAgent, true);
  assert.equal(normalizeExecution({ network: false }, { enabled: true, network: true, sshAgent: true, timeoutMs: 30000 }).sshAgent, undefined);

  const baseArgs = { workspace: '/workspace', scratch: '/scratch', nodeFile: '/usr/bin/node', network: true };
  const withoutSsh = sandboxProfile(baseArgs);
  assert.doesNotMatch(withoutSsh, /unix-socket/);
  assert.doesNotMatch(withoutSsh, /\.ssh/);

  const withSsh = sandboxProfile({ ...baseArgs, sshAuthSock: '/private/tmp/com.apple.launchd.abc/Listeners' });
  assert.match(withSsh, /remote unix-socket \(path-literal "\/private\/tmp\/com\.apple\.launchd\.abc\/Listeners"\)/);
  assert.doesNotMatch(withSsh, /\.ssh/);
});
