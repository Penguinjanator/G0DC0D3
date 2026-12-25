import { readAppBundleJs, readWorkspaceBundleCss } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { resolveCatalogEntry } from '../src/model-catalog.mjs';
import { evaluatePermission, derivePatternRule, HARD_DENY_SHELL_RULES } from '../src/permissions.mjs';
import { runCommand } from '../src/runner.mjs';
import { Broker, sha256 } from '../src/broker.mjs';
import { Store } from '../src/store.mjs';
import { adoptSubagentWorktree } from '../src/subagents.mjs';
import { buildFallbackVisualizerHtml } from '../src/visualizer.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('pass20 (OAI & Neon Protocol): model catalog matches gemini-3.1-pro, gemini-3.8-flash, gpt-5.4-codex, gpt-5.4-mini with full context & reasoning', () => {
  const g31 = resolveCatalogEntry({ model: 'gemini-3.1-pro' });
  assert.equal(g31?.contextWindow, 1000000);
  assert.equal(g31?.capabilities?.reasoning, true);
  assert.equal(g31?.capabilities?.vision, true);

  const g38f = resolveCatalogEntry({ model: 'gemini-3.8-flash' });
  assert.equal(g38f?.contextWindow, 1000000);
  assert.equal(g38f?.capabilities?.reasoning, true);

  const codex54 = resolveCatalogEntry({ model: 'gpt-5.4-codex' });
  assert.equal(codex54?.contextWindow, 400000);
  assert.equal(codex54?.maxOutput, 128000);

  const mini54 = resolveCatalogEntry({ model: 'gpt-5.4-mini' });
  assert.equal(mini54?.contextWindow, 200000);
  assert.equal(mini54?.capabilities?.reasoning, true);
});

test('pass20 (OAI & Neon Protocol): wire-protocol guards for Responses reasoning summary, xhigh, prompt_cache_key, Gemini 128KiB thoughtSignature, ACP effort suffix guard, and Codex live reasoning', async () => {
  const [providersHttpMjs, providersCliMjs, compactionMjs, appJs, wsCss, indexHtml] = await Promise.all([
    fs.readFile(path.join(ROOT, 'src/providers-http.mjs'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src/providers-cli.mjs'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src/compaction.mjs'), 'utf8'),
    readAppBundleJs(),
    readWorkspaceBundleCss(),
    fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'),
  ]);
  const providersMjs = `${providersHttpMjs}\n${providersCliMjs}`;

  // Reasoning summaries and Gemini thinking controls are covered at the request
  // boundary in reasoning-policy.test.mjs, independent of helper placement.
  assert.ok(providersMjs.includes("!privacy?.ephemeralSession && !privacy?.strictZdr"), 'prompt_cache_key must check ephemeralSession & strictZdr');
  // Exercise the export used by CodexProvider regardless of helper placement.
  const { formatThinking } = await import('../src/providers-http.mjs');
  assert.deepEqual(formatThinking('done'), { thinking: 'done' });
  assert.deepEqual(formatThinking('   '), {});
  assert.equal(formatThinking('x'.repeat(70000)).thinking.length, 65536);
  assert.ok(!providersMjs.includes('thought_signature.slice(0, 8192)') && !providersMjs.includes('rawSig.slice(0, 8192)'), 'thoughtSignature must not truncate at 8192 bytes');
  assert.ok(providersMjs.includes('const modelHasEffortSuffix = /(?:-(?:low|medium|high|xhigh|minimal))$/i.test'), 'AntigravityCliProvider must not downgrade -high/-xhigh Neon models to medium');
  assert.ok(providersMjs.includes("attachmentsSig !== cached?.attachmentsSig"), 'AntigravityCliProvider must forward Turn 2+ user image attachments to warm ACP sessions');
  assert.ok(providersMjs.includes("imgFlags = imagePaths.flatMap(p => ['--image', p])"), 'CodexProvider must forward images via --image');
  assert.ok(providersMjs.includes("new StringDecoder('utf8')"), 'CodexProvider stdout streaming must use StringDecoder');
  assert.ok(compactionMjs.includes('const targetTokens = isReasoningCompactor ? 2400 : 900;'), 'Compaction must not starve reasoning models at 900 tokens');

  // Verify runner.mjs does NOT mount ~/.cargo root (which contains credentials.toml)
  const runnerMjs = await fs.readFile(path.join(ROOT, 'src/runner.mjs'), 'utf8');
  assert.ok(!runnerMjs.includes("path.join(USER_HOME, '.cargo'),"), 'runner.mjs must never mount ~/.cargo root (credentials.toml risk)');
  assert.ok(runnerMjs.includes("path.join(USER_HOME, '.cargo', 'bin')"), 'runner.mjs must mount ~/.cargo/bin safely');

  // UI & Clarity checks
  assert.ok(appJs.includes('strongest supported reasoning'), 'Effort labels describe requests without promising a universal provider dialect');
  assert.ok(appJs.includes("airgapBlocked ? 'Airgap blocked' : ''"), 'Model picker must badge cloud models when Airgap is active');
  assert.ok(appJs.includes('lastReq?.data?.contextByteLimit'), 'Context meter must use real contextByteLimit, not hardcoded 128 KiB');
  assert.ok(wsCss.includes('.diff-split-cell { display: flex; align-items: baseline; min-width: 0; padding: 1px 6px; white-space: pre-wrap;'), 'Split diff must not put horizontal scrollbars on every line');
  const themesCss = await fs.readFile(path.join(ROOT, 'public/themes.css'), 'utf8');
  assert.ok(themesCss.includes(':root[data-theme-skin="light"]') && themesCss.includes('--scrollbar-thumb'), 'Light theme must style subtle light scrollbars');
  assert.ok(wsCss.includes(':root[data-theme-skin="synthwave"] .message-assistant'), 'Synthwave scrim must target data-theme-skin="synthwave"');
  assert.ok(!/\bstyle\s*=/i.test(indexHtml), 'index.html must keep strict CSP (0 inline style=)');

  const vizHtml = buildFallbackVisualizerHtml({ task: { title: 'Test', status: 'running' } });
  assert.ok(vizHtml.includes(':root[data-theme="light"]'), 'Live Visualizer must support Light theme');
});

test('pass20 (Security): Local-Only Airgap clamps shell network=false, sh -c hard-deny unwraps, and versioned interpreters blocked from wildcards', async () => {
  // 1) Permissions hardening
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'sh -c "rm -rf /"' }).action, 'deny', 'sh -c wrapped destructive rm must be hard-denied');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'sh -c "echo ok" && sh -c "rm -r -f /"' }).action, 'deny', 'chained second sh -c destructive rm must be hard-denied');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'bash -lc "sudo whoami"' }).action, 'deny', 'bash -lc wrapped sudo must be hard-denied');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'git push origin :main' }).action, 'deny', 'git push refspec deletion must be hard-denied');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'git push -uf origin main' }).action, 'deny', 'git push combined -uf flag must be hard-denied');
  assert.equal(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'git push origin -d main' }).action, 'deny', 'git push -d must be hard-denied');
  assert.notEqual(evaluatePermission(HARD_DENY_SHELL_RULES, 'process.run', { command: 'git push --force-with-lease origin feat' }).action, 'deny', '--force-with-lease should not be hard-denied');
  assert.equal(derivePatternRule('process.run', { command: 'python3.12 script.py' }), null, 'Versioned python3.12 must not derive wildcard allow rule');
  assert.equal(derivePatternRule('process.run', { command: 'node20 index.js' }), null, 'Versioned node20 must not derive wildcard allow rule');

  // 2) Airgap localOnly clamps effectiveNetwork=false in runner.mjs
  const ws = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-p20-airgap-')));
  try {
    const res = await runCommand(
      { workspace: ws, execution: { enabled: true, network: true, timeoutMs: 10000 } },
      { command: 'echo airgap-check' },
      { privacy: { localOnly: true } },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.network, false, 'runCommand must clamp network=false when privacy.localOnly is true');
  } finally {
    await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
  }
});

test('pass20 (Capability): repo.patch 3-tier fuzzy matcher handles CRLF/whitespace & distinct PATCH_NOT_FOUND, and subagent adopt deletes files cleanly', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-p20-cap-')));
  const ws = path.join(dir, 'ws');
  const wt = path.join(dir, 'wt');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(wt, { recursive: true });
  try {
    const raw = 'export function hello() {\r\n  return "world";  \r\n}\r\n';
    await fs.writeFile(path.join(ws, 'app.js'), raw);
    await fs.writeFile(path.join(ws, 'obsolete.js'), 'export const old = 1;\n');
    await fs.writeFile(path.join(wt, 'app.js'), raw);
    // wt intentionally deletes obsolete.js!

    const store = new Store(path.join(dir, 'data'));
    const broker = new Broker({ store });
    const task = store.createTask({
      id: 't-p20',
      title: 'Fuzzy patch test',
      objective: 'Patch app.js',
      workspace: ws,
      status: 'running',
      epoch: 1,
      policy: { maxCalls: 10 },
      execution: { enabled: false, network: false },
    });

    // Fuzzy CRLF + trailing space match succeeds cleanly!
    const preHash = sha256(Buffer.from(raw, 'utf8'));
    const patchRes = await broker.execute(task.id, {
      id: 'c1',
      name: 'repo.patch',
      args: { path: 'app.js', expectedHash: preHash, oldText: 'export function hello() {\n  return "world";\n}', newText: 'export function hello() {\n  return "godmode";\n}' },
    }, { epoch: 1 });
    assert.equal(patchRes.ok, true, `3-tier fuzzy matcher must match CRLF/trailing-whitespace hunks cleanly: ${JSON.stringify(patchRes)}`);
    const updated = await fs.readFile(path.join(ws, 'app.js'), 'utf8');
    assert.ok(updated.includes('godmode'));
    assert.ok(updated.includes('return "godmode";\r\n'), 'Fuzzy patch must preserve CRLF line endings in CRLF files');

    // Missing hunk returns distinct PATCH_NOT_FOUND (not PATCH_AMBIGUOUS)
    const missRes = await broker.execute(task.id, {
      id: 'c2',
      name: 'repo.patch',
      args: { path: 'app.js', expectedHash: sha256(Buffer.from(updated, 'utf8')), oldText: 'nonexistentFunction()', newText: 'x()' },
    }, { epoch: 1 });
    assert.equal(missRes.ok, false);
    assert.equal(missRes.error.code, 'PATCH_NOT_FOUND', 'Missing hunk must report PATCH_NOT_FOUND instead of PATCH_AMBIGUOUS');

    // adoptSubagentWorktree must actually delete obsolete.js instead of silently skipping it!
    const adopted = await adoptSubagentWorktree({
      runtime: { _effectivePermissionRules: () => [] },
      parentTask: task,
      session: {
        mode: 'worktree',
        status: 'completed',
        worktreeDir: wt,
        baselineSnapshot: {
          files: [
            { path: 'app.js', content: raw, sha256: preHash, bytes: raw.length },
            { path: 'obsolete.js', content: 'export const old = 1;\n', sha256: sha256(Buffer.from('export const old = 1;\n')), bytes: 22 },
          ],
        },
      },
    });
    assert.equal(adopted.ok, true);
    assert.deepEqual(adopted.deletedPaths, ['obsolete.js'], 'adoptSubagentWorktree must propagate deleted files');
    await assert.rejects(() => fs.access(path.join(ws, 'obsolete.js')), 'obsolete.js must be unlinked from parent workspace');
    store.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
