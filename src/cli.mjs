#!/usr/bin/env node
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Runtime } from './runtime.mjs';
import { defaultPolicy } from './context-builder.mjs';
import { evaluateTask } from './evaluator.mjs';
import { environmentProviders } from './providers.mjs';
import { environmentSecrets } from './privacy.mjs';
import { loadProviderReferences } from './provider-references.mjs';
import { createProviderSettings, linuxSecretToolKeychain, windowsDpapiKeychain } from './provider-settings.mjs';
import { createLocalProviderManager } from './local-providers.mjs';
import { createVeniceCatalog } from './venice-catalog.mjs';
import { createScriptedProviders } from '../bench/scripted.mjs';
import { fixtures } from '../fixtures/index.mjs';
import { createConversationTask, createFixtureTask, createImportedTask, fileDiff } from './workspaces.mjs';
import { resolveWorkflow, WORKFLOW_NAMES } from './workflows.mjs';
import { gitDiff, gitInit, hasGit } from './git.mjs';
import { loadDotEnv } from './env-loader.mjs';
import { APP_VERSION } from './version.mjs';

const rawArgv = process.argv.slice(2), command = rawArgv.shift() || 'help';
if (command === '--version' || command === '-v' || command === 'version') {
  process.stdout.write(`G0DM0D3 ${APP_VERSION}\n`);
  process.exit(0);
}
const BOOLEAN_FLAGS = new Set(['json', 'desktop', 'preview', 'review', 'all', 'plan', 'help', 'h', 'respect-enabled', 'due-only', 'no-source', 'godmode-off', 'confirm-live-edit']);
const parsedOptions = new Map();
const parsedFlags = new Set();
const positionals = [];
for (let i = 0; i < rawArgv.length; i++) {
  const tok = rawArgv[i];
  if (tok === '--') {
    positionals.push(...rawArgv.slice(i + 1));
    break;
  }
  if (tok.startsWith('--')) {
    const eq = tok.indexOf('=');
    if (eq > 2) {
      parsedOptions.set(tok.slice(2, eq), tok.slice(eq + 1));
    } else {
      const name = tok.slice(2);
      if (BOOLEAN_FLAGS.has(name)) {
        parsedFlags.add(name);
      } else if (i + 1 < rawArgv.length && !rawArgv[i + 1].startsWith('--')) {
        parsedOptions.set(name, rawArgv[++i]);
      } else {
        parsedFlags.add(name);
      }
    }
  } else {
    positionals.push(tok);
  }
}
const option = name => parsedOptions.get(name);
const hasFlag = name => parsedFlags.has(name) || parsedOptions.has(name);
function defaultDirectory() {
  if (command === 'migrate' && hasFlag('desktop')) {
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'G0DC0D3');
    if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'G0DM0D3');
    return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'g0dc0d3');
  }
  return fileURLToPath(new URL('../.g0dc0d3', import.meta.url));
}
const dataDir = path.resolve(option('data') || process.env.G0D_DATA_DIR || defaultDirectory());
const print = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');

function resolveCliWorkflow() {
  const name = option('workflow');
  if (!name) return null;
  const preset = resolveWorkflow(name);
  if (!preset) throw new Error(`Unknown workflow "${name}". Available: ${WORKFLOW_NAMES.join(', ')}`);
  return { name, ...preset };
}

function buildCliPolicy(workflow) {
  // Chat inherits the runtime's adaptive defaults. Only batch runs and fixtures
  // start with the smaller fixed budget. Flags and named workflows still win.
  const chat = (command === 'chat' || command === 'tui') && !option('fixture');
  const base = workflow?.policy ? { ...workflow.policy }
    : chat ? { maxAttempts: defaultPolicy.maxAttempts }
      : { maxCalls: 30, maxAttempts: 6, requestTimeoutMs: 120000 };
  if (option('calls') !== undefined) base.maxCalls = Number(option('calls'));
  if (option('recoveries') !== undefined) base.maxAttempts = Number(option('recoveries'));
  if (option('timeout') !== undefined) base.requestTimeoutMs = Number(option('timeout'));
  if (option('max-cost') !== undefined) base.maxCostUsd = Number(option('max-cost'));
  return base;
}

function chatHelpText() {
  return [
    'G0DM0D3 interactive terminal commands:',
    '  /model [id]     List connected models or switch active model',
    '  /godmode [on|off] Toggle GODMODƎ automatic recovery & failover',
    '  /plan           Switch to read-only Plan Mode',
    '  /build          Switch to Build Mode (allow file edits & commands)',
    '  /compact        Compact context into a fresh-eyes working summary',
    '  /diff           Show workspace git/file diff',
    '  /undo [steps]   Rewind workspace git checkpoints (default 1)',
    '  /verify         Run acceptance evaluator on current workspace',
    '  /status         Show task status, provider, tier, calls, and mode',
    '  /boundary       Show workspace scope, action approvals, and network grant',
    '  /grant-dir <path> [ro|rw]  Grant an extra directory to this session (default: ro)',
    '  /revoke-dir <alias>        Revoke an extra directory grant from this session',
    '  /clear          Start a fresh conversation',
    '  /help           Show this help message',
    '  /quit           Exit cleanly'
  ].join('\n');
}

async function runChat(runtime, providers) {
  const workflow = resolveCliWorkflow();
  const policy = buildCliPolicy(workflow);
  if (hasFlag('godmode-off')) {
    policy.mode = 'ask';
    policy.maxAttempts = 0;
  }
  const sourcePath = !hasFlag('no-source') && option('source') ? path.resolve(option('source')) : undefined;
  const rawWsMode = (option('workspace-mode') || 'copy').trim().toLowerCase().replace(/-/g, '_');
  const workspaceMode = ['copy', 'live_ro', 'live_rw'].includes(rawWsMode) ? rawWsMode : 'copy';
  const liveEditConfirmed = hasFlag('confirm-live-edit');
  const cliExtraDirs = (option('add-dir') || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(spec => {
      const m = spec.match(/^(.*):(ro|rw)$/i);
      return m ? { path: path.resolve(m[1]), access: m[2].toLowerCase() } : { path: path.resolve(spec), access: 'ro' };
    });
  const fixtureId = option('fixture');
  const oneShotPrompt = option('prompt')?.trim() || '';
  const explicitProviders = option('providers')?.split(',').map(s => s.trim()).filter(Boolean);
  const liveProviders = [...providers.values()].filter(p => p.kind !== 'scripted' && p.available !== false).map(p => p.id);
  let providerIds = explicitProviders?.length ? explicitProviders : (liveProviders.length ? liveProviders : ['scripted-primary', 'scripted-fallback']);
  let planMode = hasFlag('plan');
  let godmodeOn = policy.mode !== 'ask' && (policy.maxAttempts || 0) > 0;
  let task = null;

  const out = line => process.stdout.write(line + '\n');
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const useColor = isTTY && !process.env.NO_COLOR;
  const c = {
    dim: s => useColor ? `\x1b[2m${s}\x1b[0m` : s,
    bold: s => useColor ? `\x1b[1m${s}\x1b[0m` : s,
    cyan: s => useColor ? `\x1b[36m${s}\x1b[0m` : s,
    magenta: s => useColor ? `\x1b[35m${s}\x1b[0m` : s,
    green: s => useColor ? `\x1b[32m${s}\x1b[0m` : s,
    yellow: s => useColor ? `\x1b[33m${s}\x1b[0m` : s,
  };
  const promptText = () => {
    const modeTag = planMode ? c.yellow('plan') : c.green('build');
    const gmTag = godmodeOn ? c.magenta('GODMODƎ') : c.dim('direct');
    return `[${modeTag}·${gmTag}] ${c.bold('g0d>')} `;
  };

  if (!oneShotPrompt) {
    const repoLabel = sourcePath ? path.basename(sourcePath) : 'chat';
    out(c.bold(`╭─ GODMODƎ v${APP_VERSION} Terminal TUI ─────────────────────────╮`));
    out(`│ ${c.cyan(providerIds[0])} · ${godmodeOn ? c.magenta('GODMODƎ ON') : c.dim('GODMODƎ OFF')} · ${planMode ? c.yellow('Plan') : c.green('Build')} · ${c.dim(repoLabel)}`);
    out(c.bold(`╰──────────────────────────────────────────────────────╯`));
    out(c.dim('Type /help for commands (/model, /godmode, /plan, /diff, /undo, /quit).'));
    if (!explicitProviders?.length && !liveProviders.length) {
      out(c.yellow('Note: No live provider API keys detected — using offline scripted test doubles. Export ANTHROPIC_API_KEY / OPENAI_API_KEY / VENICE_API_KEY / OPENROUTER_API_KEY or set .env for live models.'));
    }
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY });
  if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }

  const printLatestResponse = currentTask => {
    const events = runtime.getRecentEvents(currentTask.id, 30);
    const lastReply = [...events].reverse().find(e => e.type === 'model.response' && !e.data?.superseded && e.data?.response?.text);
    if (lastReply?.data?.response?.text) out('\n' + lastReply.data.response.text.trim() + '\n');
    const summary = `[status=${currentTask.status} provider=${currentTask.providerId} calls=${currentTask.calls}/${currentTask.policy?.maxCalls} mode=${currentTask.planMode ? 'plan' : 'build'}]`;
    out(summary);
    if (currentTask.blocker?.message) out(`Note: ${currentTask.blocker.message}`);
  };

  try {
    const lines = oneShotPrompt ? [oneShotPrompt] : rl;
    for await (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
        continue;
      }
      if (line.startsWith('/')) {
        const [rawCmd, ...rest] = line.split(/\s+/);
        const cmd = rawCmd.toLowerCase();
        const arg = rest.join(' ').trim();
        try {
          if (cmd === '/quit' || cmd === '/exit') { out('Bye.'); break; }
          else if (cmd === '/help') out(chatHelpText());
          else if (cmd === '/plan') {
            planMode = true;
            if (task) task = runtime.setPlanMode(task.id, true);
            out('Switched to Plan Mode (read-only).');
          } else if (cmd === '/build') {
            planMode = false;
            if (task) task = runtime.setPlanMode(task.id, false);
            out('Switched to Build Mode.');
          } else if (cmd === '/compact') {
            if (!task) out('No active task yet. Send a message first.');
            else {
              task = await runtime.compactTask(task.id);
              const ws = task.workingSummary;
              out(`Compacted context: ${ws.modifiedFiles.length} modified file(s), ${ws.latestFailingChecks.length} failing check(s).`);
            }
          } else if (cmd === '/diff') {
            if (!task) out('No active task yet.');
            else {
              const gDiff = await hasGit(task.workspace) ? await gitDiff(task.workspace) : '';
              if (gDiff.trim()) out(gDiff.trim());
              else {
                const snap = await runtime.snapshotTask(task.id);
                const changes = fileDiff(task.initialSnapshot?.files || [], snap.files);
                out(changes.length ? changes.map(c => `${c.before === null ? 'A' : c.after === null ? 'D' : 'M'} ${c.path}`).join('\n') : 'No workspace changes.');
              }
            }
          } else if (cmd === '/undo') {
            if (!task) out('No active task yet.');
            else {
              const target = arg && /^[0-9a-f]{7,40}$/i.test(arg) ? { hash: arg } : (arg ? Number(arg) : 1);
              const { task: updated, rewind } = await runtime.rewindTask(task.id, target);
              task = updated;
              out(`Rewound ${rewind.steps} checkpoint(s): ${rewind.fromHash} -> ${rewind.toHash} (${rewind.summary})`);
            }
          } else if (cmd === '/verify') {
            if (!task) out('No active task yet.');
            else {
              const result = await evaluateTask(runtime.getTask(task.id));
              out(`Verification: ${result.status} (${result.checks?.length || 0} check(s))`);
              for (const check of result.checks || []) out(`  [${check.status}] ${check.name}: ${check.detail || ''}`);
            }
          } else if (cmd === '/model') {
            const liveIds = [...providers.values()].filter(p => p && p.available !== false).map(p => p.id);
            if (!arg) {
              out(`Active: ${task?.providerId || providerIds[0]}\nAvailable: ${liveIds.slice(0, 20).join(', ')}`);
            } else if (!providers.has(arg) || providers.get(arg)?.available === false) {
              out(`Unavailable or unknown model "${arg}". Available: ${liveIds.slice(0, 15).join(', ')}`);
            } else {
              providerIds = [arg, ...providerIds.filter(id => id !== arg)];
              if (task) task = runtime.setProviders(task.id, providerIds);
              out(`Switched active model to ${arg}.`);
            }
          } else if (cmd === '/godmode') {
            const norm = arg.toLowerCase();
            if (norm && norm !== 'on' && norm !== 'off') {
              out('Usage: /godmode [on|off]');
            } else {
              godmodeOn = norm === 'off' ? false : norm === 'on' ? true : !godmodeOn;
              policy.mode = godmodeOn ? 'adaptive' : 'ask';
              policy.maxAttempts = godmodeOn ? Math.max(4, policy.maxAttempts || 6) : 0;
              if (task) task = runtime.updatePolicy(task.id, { mode: policy.mode, maxAttempts: policy.maxAttempts });
              out(`GODMODƎ automatic recovery ${godmodeOn ? 'ON' : 'OFF'}.`);
            }
          } else if (cmd === '/clear') {
            task = null;
            out('Started fresh conversation.');
          } else if (cmd === '/status') {
            if (!task) {
              out(`No task yet · mode=${planMode ? 'plan' : 'build'} · workspaceMode=${workspaceMode} · providers=${providerIds.join(',')}`);
            } else {
              task = runtime.getTask(task.id);
              const prov = providers.get(task.providerId);
              out(`Task ${task.id} · status=${task.status} · mode=${task.planMode ? 'plan' : 'build'} · workspace=${task.workspaceMode || 'copy'} · provider=${task.providerId} (${prov?.tier || 'standard'}) · calls=${task.calls}/${task.policy?.maxCalls} · recoveries=${task.recoveries}/${task.policy?.maxAttempts} · verification=${task.verification?.status || 'none'}`);
            }
          } else if (cmd === '/boundary') {
            if (!task) {
              out(`Workspace: ${sourcePath ? `${workspaceMode} (${sourcePath})` : 'isolated chat'} · Extra dirs: ${cliExtraDirs.length ? cliExtraDirs.map(d => `${d.path} (${d.access})`).join(', ') : 'none'}`);
            } else {
              const b = runtime.getTaskBoundary(task.id);
              out([
                `Workspace Scope: mode=${b.workspaceScope.mode} readOnly=${b.workspaceScope.readOnly} path=${b.workspaceScope.path}`,
                `  Undo: ${b.workspaceScope.undoBehavior}`,
                `  Extra directories: ${b.workspaceScope.extraDirectories.length ? b.workspaceScope.extraDirectories.map(g => `@extra/${g.alias} -> ${g.path} (${g.access})`).join('; ') : 'none'}`,
                `Action Approvals: preset=${b.actionApprovals.preset} (${b.actionApprovals.source}) · rules=${b.actionApprovals.ruleCount}`,
                `Network Grant: commands=${b.networkGrant.commandExecution ? 'enabled' : 'disabled'} · network=${b.networkGrant.effective ? 'allowed' : 'denied'}${b.networkGrant.blockedByLocalOnly ? ' (blocked by Local-Only airgap)' : ''}`,
              ].join('\n'));
            }
          } else if (cmd === '/grant-dir') {
            if (!task) out('No active task yet. Send a message first or pass --add-dir.');
            else if (!arg) out('Usage: /grant-dir <absolute-path> [ro|rw]');
            else {
              const parts = arg.split(/\s+/);
              const maybeAccess = parts.length > 1 && ['ro', 'rw'].includes(parts.at(-1).toLowerCase()) ? parts.pop().toLowerCase() : 'ro';
              const dirPath = path.resolve(parts.join(' '));
              const res = await runtime.grantExtraDirectory(task.id, { path: dirPath, access: maybeAccess });
              task = res.task;
              out(`Granted @extra/${res.grant.alias} -> ${res.grant.path} (${res.grant.access}).`);
            }
          } else if (cmd === '/revoke-dir') {
            if (!task) out('No active task yet.');
            else if (!arg) out('Usage: /revoke-dir <alias-or-id>');
            else {
              const res = runtime.revokeExtraDirectory(task.id, arg);
              task = res.task;
              out(`Revoked extra directory @extra/${res.revoked.alias} (${res.revoked.path}).`);
            }
          } else {
            out(`Unknown command ${cmd}. Type /help for available commands.`);
          }
        } catch (err) {
          out(`Error: ${err.message}`);
        }
        if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
        continue;
      }

      try {
        if (!task) {
          if (sourcePath) {
            task = await createImportedTask(runtime, dataDir, {
              sourcePath, objective: line, providerIds, policy,
              workspaceMode, liveEditConfirmed, extraDirectories: cliExtraDirs,
              execution: workflow?.execution, persona: workflow?.persona, planMode
            });
          } else if (fixtureId) {
            task = await createFixtureTask(runtime, dataDir, {
              fixtureId, objective: line, providerIds, policy,
              execution: workflow?.execution, persona: workflow?.persona, scenario: option('scenario'), planMode
            });
          } else if (providerIds.every(id => { const p = providers.get(id); return p && p.kind !== 'scripted' && p.available !== false; })) {
            task = await createConversationTask(runtime, dataDir, {
              objective: line, providerIds, policy, persona: workflow?.persona, planMode
            });
          } else {
            const workspace = path.join(path.resolve(dataDir), 'workspaces', randomUUID());
            await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
            try { await gitInit(workspace); } catch {}
            task = await runtime.createTask({
              objective: line, workspace, workspaceKind: 'conversation',
              providers: providerIds, policy, execution: workflow?.execution || { enabled: false, network: false },
              persona: workflow?.persona, checks: [], acceptance: { mode: 'owner' }, planMode
            });
          }
          out(`Task ${task.id} · workspace ${task.workspace}`);
        } else {
          await runtime.submitMessage(task.id, line);
        }
        let streamedAny = false;
        const useColor = isTTY && !process.env.NO_COLOR;
        const dim = s => useColor ? `\x1b[2m${s}\x1b[0m` : s;
        const cyan = s => useColor ? `\x1b[36m${s}\x1b[0m` : s;
        const yellow = s => useColor ? `\x1b[33m${s}\x1b[0m` : s;
        const unsub = runtime.subscribeStream(task.id, delta => {
          if (delta.type === 'text' && delta.text) {
            if (!streamedAny) { process.stdout.write('\n'); streamedAny = true; }
            process.stdout.write(delta.text);
          } else if (delta.type === 'tool.start') {
            if (streamedAny) { process.stdout.write('\n'); streamedAny = false; }
            const target = delta.args?.path || delta.args?.command || delta.args?.query || '';
            process.stdout.write(cyan(`  ⌁ ${delta.name}${target ? ' ' + target : ''}\n`));
          } else if (delta.type === 'command.chunk' && delta.text) {
            process.stdout.write(dim(delta.text));
          } else if (delta.type === 'hook.blocked') {
            process.stdout.write(yellow(`  [hook blocked] ${delta.reason || delta.tool}\n`));
          }
        });
        try {
          task = await runtime.run(task.id);
        } finally {
          unsub();
        }
        if (streamedAny) process.stdout.write('\n');
        planMode = Boolean(task.planMode);
        if (!streamedAny) printLatestResponse(task);
        else {
          out(dim(`[status=${task.status} provider=${task.providerId} calls=${task.calls}/${task.policy?.maxCalls} mode=${task.planMode ? 'plan' : 'build'}]`));
          if (task.blocker?.message) out(yellow(`Note: ${task.blocker.message}`));
        }
        while (task.pendingApproval && isTTY) {
          const ap = task.pendingApproval;
          let rawAns;
          try {
            rawAns = await rl.question(yellow(`Approve ${ap.tool} (${ap.target || ''})? [y] once / [p] pattern / [a] always / [n] deny: `));
          } catch (qErr) {
            if (qErr?.code === 'ABORT_ERR' || qErr?.code === 'ERR_USE_AFTER_CLOSE') {
              runtime.resolveApproval(task.id, { decision: 'deny', approvalId: ap.id, argsHash: ap.argsHash, resume: false });
              return;
            }
            throw qErr;
          }
          const ans = rawAns.trim().toLowerCase();
          const decision = (ans === 'y' || ans === 'yes') ? 'once' : ans === 'p' ? 'always_pattern' : ans === 'a' ? 'always' : 'deny';
          const resolved = runtime.resolveApproval(task.id, { decision, approvalId: ap.id, argsHash: ap.argsHash, resume: false });
          task = resolved.task;
          if (decision === 'deny') break;
          task = runtime.resume(task.id);
          task = await runtime.run(task.id);
          printLatestResponse(task);
        }
      } catch (err) {
        out(`Error: ${err.message}`);
      }
      if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
    }
  } finally {
    rl.close();
  }
}

if (command === 'help' || command === '--help' || command === '-h' || hasFlag('help') || hasFlag('h') || positionals.includes('-h')) {
  process.stdout.write(`G0DC0D3 — controlled coding harness\n\n  node src/cli.mjs fixtures\n  node src/cli.mjs run --fixture task-board [--providers scripted-primary,scripted-fallback] [--workflow standard] [--scenario refusal] [--plan]\n  node src/cli.mjs run --source /path/to/repo --objective "..." --providers ... [--workflow high] [--plan]\n  node src/cli.mjs chat [--source DIR] [--providers ...] [--workflow ...] [--calls N] [--timeout MS] [--plan]\n  node src/cli.mjs acp [--max-cost 5]   (agent for editors that speak ACP; see docs/extending.md)\n  node src/cli.mjs exec [--source DIR] [--json] [--plan] [--max-cost USD] [--calls N] [--on-approval stop|deny] [--patch FILE] PROMPT|-\n    One task for scripts and CI. Exit codes: 0 finished, 1 failed, 2 usage, 3 needs you, 4 budget reached.\n  node src/cli.mjs list\n  node src/cli.mjs inspect TASK_ID\n  node src/cli.mjs resume TASK_ID [--calls 30]\n  node src/cli.mjs verify TASK_ID\n  node src/cli.mjs migrate <codex|claude|antigravity|gemini|pi> [--desktop] --preview | --apply REVISION [--all] | --sync REVISION | --undo BATCH\n  node src/cli.mjs cron list|add|run|pause|resume|rm|plist ...\n  node src/cli.mjs bench [--output DIRECTORY]\n\nWorkflows: ${WORKFLOW_NAMES.join(', ')}\nAll task commands accept --data DIRECTORY. G0D_ENABLE_CODEX=1 opts in to the authenticated experimental CLI bridge.\nServer and CLI must use different data directories while running simultaneously.\n`);
} else if (command === 'migrate') {
  const source = positionals[0];
  const { previewWorkspace, migrateWorkspace, supportedSource } = await import('./workspace-import.mjs');
  if (!supportedSource(source)) throw new Error('Use g0d migrate <codex|claude|antigravity|gemini|pi> --preview');
  const revision = option('apply') || option('sync');
  const preview = option('undo') && !hasFlag('review') && !hasFlag('preview') ? null : await previewWorkspace(null, undefined, source);
  if (hasFlag('preview') || hasFlag('review') || (!revision && !option('undo'))) {
    print({ destination: dataDir, ...preview, next: 'Review the plan. Close Godmode before applying to the same data directory. Use --apply REVISION for chats, --all to include skills and paused schedules.' });
  } else {
    if (option('undo') && revision) throw new Error('Choose either apply or undo.');
    const runtime = new Runtime({ dataDir, startScheduler: false });
    try {
      print(await migrateWorkspace(runtime, undefined, option('undo') ? { source, undo: option('undo') } : {
        source, revision, chats: true, preferences: true, planMode: preview.prefs.sandbox_mode === 'read-only',
        skills: hasFlag('all') ? preview.skills : [],
        schedules: hasFlag('all') ? preview.schedules.filter(s => !s.reason).map(s => s.id) : [],
      }));
    } finally { await runtime.close(); }
  }
} else if (command === 'fixtures') print(fixtures.map(({ files, ...fixture }) => ({ ...fixture, files: Object.keys(files) })));
else if (command === 'bench') {
  const { runBenchmark } = await import('../bench/run.mjs');
  const report = await runBenchmark({ dataDir: option('output') || path.join(dataDir, 'benchmarks', Date.now().toString()) });
  print(report);
  process.exitCode = report.summary.failed ? 1 : 0;
} else {
  const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
  await loadDotEnv(envFile);
  const providers = new Map([...createScriptedProviders(), ...environmentProviders()]);
  const referenceSecrets = new Set();
  await loadProviderReferences({ dataDir, providers, secrets: referenceSecrets }).catch(() => {});
  const cliKeychain = process.platform === 'linux'
    ? linuxSecretToolKeychain(dataDir)
    : process.platform === 'win32'
      ? windowsDpapiKeychain(dataDir)
      : undefined;
  const providerSettings = await createProviderSettings(providers, cliKeychain, { dataDir }).catch(() => null);
  const localProviders = await createLocalProviderManager({ dataDir, providers, keychain: cliKeychain }).catch(() => null);
  const allSecrets = () => [
    ...environmentSecrets(),
    ...referenceSecrets,
    ...(providerSettings?.secrets || []),
    ...(localProviders?.secrets?.() || []),
  ];
  let runtime = null;
  const catalog = createVeniceCatalog(providers, undefined, () => runtime?.getPrivacy?.().settings || {});
  // stdout belongs to the editor protocol. Anything else printed there would break it.
  if (command === 'acp') console.log = console.info = console.debug = console.error;
  // Each editor window runs its own agent, and a data folder has one owner at a time.
  const folders = command === 'acp' ? Array.from({ length: 8 }, (_, index) => path.join(dataDir, index ? `editor-${index + 1}` : 'editor')) : [dataDir];
  for (const folder of folders) {
    try { runtime = new Runtime({ dataDir: folder, providers, evaluator: evaluateTask, catalog, outboundSecrets: allSecrets, ...(command === 'acp' ? { startScheduler: false } : {}) }); break; }
    catch (cause) { if (cause.code !== 'STORE_LOCKED' || folder === folders.at(-1)) throw cause; }
  }
  if (command === 'exec' || command === 'acp') {
    // Prices for the spending limit: Venice's own when connected, list prices otherwise.
    const { createModelCatalog } = await import('./model-catalog.mjs');
    runtime.modelCatalog = await createModelCatalog({ dataDir }).catch(() => null);
    if ([...providers.values()].some(provider => /^https:\/\/api\.venice\.ai\//.test(provider.baseUrl || ''))) await catalog.list().catch(() => {});
  }
  let shuttingDown = false;
  const handleSignal = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const exitCode = ({ SIGINT: 130, SIGPIPE: 141 })[sig] || 143;
    Promise.resolve(runtime?.close?.()).catch(() => {}).finally(() => process.exit(exitCode));
  };
  const onSigInt = () => handleSignal('SIGINT');
  const onSigTerm = () => handleSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  try {
    if (command === 'chat' || command === 'tui') {
      await runChat(runtime, providers);
    } else if (command === 'exec') {
      const { runExec, readPrompt } = await import('./cli-exec.mjs');
      // The reader left, as in `g0d exec --json | head`. Stop the run and clean up.
      process.stdout.on('error', cause => { if (cause.code !== 'EPIPE') throw cause; handleSignal('SIGPIPE'); });
      const typed = option('prompt') || positionals.join(' ');
      const workflow = resolveCliWorkflow();
      process.exitCode = await runExec({
        runtime, providers, dataDir, workflow,
        prompt: typed && typed !== '-' ? typed : process.stdin.isTTY ? '' : await readPrompt(),
        sourcePath: !hasFlag('no-source') && option('source') ? path.resolve(option('source')) : undefined,
        providerIds: option('providers')?.split(',').map(s => s.trim()).filter(Boolean),
        policy: { ...buildCliPolicy(workflow), ...(option('calls') === undefined && !workflow ? { maxCalls: 200 } : {}) },
        planMode: hasFlag('plan'), json: hasFlag('json'),
        onApproval: option('on-approval') || 'stop', patchFile: option('patch') ? path.resolve(option('patch')) : '',
      });
    } else if (command === 'acp') {
      const { serveAcp } = await import('./acp-server.mjs');
      process.stdout.on('error', () => handleSignal('SIGPIPE'));
      const maxCostUsd = option('max-cost') === undefined ? undefined : Number(option('max-cost'));
      if (maxCostUsd !== undefined && !(maxCostUsd >= 0.01)) throw new Error('--max-cost must be at least 0.01.');
      await serveAcp({ runtime, providers, dataDir: runtime.store.dataDir, input: process.stdin, output: process.stdout, log: text => process.stderr.write(text + '\n'), policy: maxCostUsd === undefined ? {} : { maxCostUsd } });
    } else if (command === 'run') {
      const workflow = resolveCliWorkflow();
      const policy = buildCliPolicy(workflow);
      const input = {
        sourcePath: option('source'),
        objective: option('objective'),
        fixtureId: option('fixture') || 'task-board',
        providerIds: option('providers')?.split(',').map(s => s.trim()).filter(Boolean),
        scenario: option('scenario'),
        policy,
        execution: workflow?.execution,
        persona: workflow?.persona,
        planMode: hasFlag('plan')
      };
      const task = input.sourcePath ? await createImportedTask(runtime, dataDir, input) : await createFixtureTask(runtime, dataDir, input);
      if (workflow) runtime.store.updateTask(task.id, current => { current.workflow = workflow.name; return current; }, 'workflow.applied', { workflow: workflow.name });
      process.stderr.write(`Task ${task.id}\nWorkspace ${task.workspace}\n`);
      print(await runtime.run(task.id));
      const finalTask = runtime.getTask(task.id);
      process.exitCode = (finalTask.status === 'completed' || (finalTask.planMode && finalTask.blocker?.code === 'PLAN_READY')) ? 0 : 1;
    } else if (command === 'list') print(runtime.listTasks().map(({ initialSnapshot, ...task }) => task));
    else if (command === 'inspect') {
      if (!positionals[0]) throw new Error('Provide a task ID: node src/cli.mjs inspect <task-id>');
      print({ task: runtime.getTask(positionals[0]), events: runtime.getEvents(positionals[0]), operations: runtime.getOperations(positionals[0]) });
    }
    else if (command === 'resume') {
      const targetId = positionals[0];
      if (!targetId) throw new Error('Provide a task ID: node src/cli.mjs resume <task-id>');
      const patch = {};
      if (option('calls') !== undefined) patch.maxCalls = Number(option('calls'));
      if (option('recoveries') !== undefined) patch.maxAttempts = Number(option('recoveries'));
      if (option('timeout') !== undefined) patch.requestTimeoutMs = Number(option('timeout'));
      if (Object.keys(patch).length) runtime.updatePolicy(targetId, patch);
      runtime.resume(targetId);
      const finalTask = await runtime.run(targetId);
      print(finalTask);
      process.exitCode = (finalTask.status === 'completed' || (finalTask.planMode && finalTask.blocker?.code === 'PLAN_READY')) ? 0 : 1;
    } else if (command === 'verify') {
      if (!positionals[0]) throw new Error('Provide a task ID: node src/cli.mjs verify <task-id>');
      const evalResult = await evaluateTask(runtime.getTask(positionals[0]));
      print(evalResult);
      process.exitCode = evalResult.status === 'pass' ? 0 : 1;
    } else if (command === 'cron') {
      const sub = positionals[0] || 'list';
      if (sub === 'list') {
        print({ jobs: runtime.listScheduledJobs(), summary: runtime.getSchedulesSummary() });
      } else if (sub === 'add') {
        const job = runtime.createScheduledJob({
          name: option('name'),
          prompt: option('prompt') || option('objective'),
          kind: option('at') ? 'once' : 'cron',
          expression: option('cron') || option('expr') || '0 9 * * *',
          runAt: option('at'),
          mode: option('mode') || (option('source') ? 'godcode' : 'godmode'),
          sourcePath: option('source') ? path.resolve(option('source')) : null,
          providerIds: option('providers')?.split(',').map(s => s.trim()).filter(Boolean) || [],
          effort: option('effort') || 'medium',
          permissionPreset: option('preset') || 'safe',
          planMode: hasFlag('plan'),
        });
        print(job);
      } else if (sub === 'run') {
        const targetId = positionals[1];
        if (!targetId) throw new Error('Provide a scheduled job ID: node src/cli.mjs cron run <job-id>');
        const respectEnabled = hasFlag('respect-enabled') || hasFlag('due-only');
        let skipNotDue = false;
        if (hasFlag('due-only')) {
          const job = runtime.getScheduledJob(targetId);
          if (!job.enabled || !job.nextRunAt || Date.parse(job.nextRunAt) > Date.now()) {
            print({ skipped: true, reason: 'Not due yet.', job });
            process.exitCode = 0;
            skipNotDue = true;
          }
        }
        if (!skipNotDue) {
          const result = await runtime.runScheduledJobNow(targetId, { wait: true, respectEnabled });
          print(result);
          process.exitCode = (result.skipped || result.run?.status === 'completed') ? 0 : 1;
        }
      } else if (sub === 'pause' || sub === 'resume') {
        const targetId = positionals[1];
        if (!targetId) throw new Error(`Provide a scheduled job ID: node src/cli.mjs cron ${sub} <job-id>`);
        print(runtime.updateScheduledJob(targetId, { enabled: sub === 'resume' }));
      } else if (sub === 'rm' || sub === 'delete') {
        const targetId = positionals[1];
        if (!targetId) throw new Error('Provide a scheduled job ID: node src/cli.mjs cron rm <job-id>');
        print(runtime.deleteScheduledJob(targetId));
      } else if (sub === 'plist') {
        const targetId = positionals[1];
        if (!targetId) throw new Error('Provide a scheduled job ID: node src/cli.mjs cron plist <job-id>');
        process.stdout.write(runtime.getScheduledJobPlist(targetId));
      } else {
        throw new Error(`Unknown cron subcommand "${sub}". Expected list, add, run, pause, resume, rm, or plist.`);
      }
    }
    else throw new Error(`Unknown command ${command}; use help`);
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await runtime.close();
  }
}
