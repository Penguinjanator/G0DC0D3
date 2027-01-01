#!/usr/bin/env node
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promises as fs, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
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
import { execFile } from 'node:child_process';
import { loadDotEnv } from './env-loader.mjs';
import { APP_VERSION } from './version.mjs';
import {
  discoverDesktopSession,
  fuzzyMatchModel,
  parseDurationMinutes,
  readPipedStdin,
  getCliInstallStatus,
  installCliToPath,
  uninstallCliFromPath,
  createDaemonClient,
  defaultDesktopDataDir,
} from './cli-daemon.mjs';

const rawArgv = process.argv.slice(2), command = rawArgv.shift() || 'help';
if (command === '--version' || command === '-v' || command === 'version') {
  process.stdout.write(`G0DM0D3 ${APP_VERSION}\n`);
  process.exit(0);
}
const BOOLEAN_FLAGS = new Set([
  'desktop', 'preview', 'review', 'all', 'plan', 'help', 'h',
  'respect-enabled', 'due-only', 'no-source', 'godmode-off',
  'confirm-live-edit', 'yolo', 'yes', 'json', 'gm', 'standalone'
]);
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
const KNOWN_OPTIONS = new Set([...BOOLEAN_FLAGS,
  'add-dir', 'apply', 'at', 'auto', 'calls', 'cron', 'data', 'dir', 'effort', 'expr', 'fixture', 'for', 'max-cost', 'mode', 'model', 'name', 'objective', 'on-approval', 'output', 'patch', 'preset', 'prompt', 'providers', 'recoveries', 'scenario', 'source', 'sync', 'timeout', 'undo', 'workflow', 'workspace-mode']);
const unknownOption = [...parsedOptions.keys(), ...parsedFlags].find(name => !KNOWN_OPTIONS.has(name));
if (unknownOption !== undefined && !parsedFlags.has('help')) throw new Error(`Unknown option --${unknownOption}. Run \`godmode --help\` to see the options.`);
/** Questions whose yes lasts for the whole chat. */
const lastingGrant = approval => ['helper_access', 'folder_grant', 'command_grant', 'project_connection'].includes(approval?.kind);
let openApp = null;
const option = name => parsedOptions.get(name);
const hasFlag = name => parsedFlags.has(name) || parsedOptions.has(name);
function defaultDirectory() {
  if (command === 'migrate' && hasFlag('desktop')) {
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'G0DC0D3');
    if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'G0DM0D3');
    return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'g0dc0d3');
  }
  const beside = fileURLToPath(new URL('../.g0dc0d3', import.meta.url));
  if (!packaged()) return beside;
  // Replacing or updating an installed app deletes its own folder, so chats must live outside it.
  const own = `${defaultDesktopDataDir()}-cli`;
  if (existsSync(path.join(own, 'state.sqlite')) || !existsSync(path.join(beside, 'state.sqlite'))) return own;
  if (existsSync(path.join(beside, 'owner.lock'))) return beside; // In use, or not closed cleanly. Move it another time.
  let staging;
  try {
    mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
    staging = mkdtempSync(`${own}.moving-`);
    cpSync(beside, staging, { recursive: true, verbatimSymlinks: true });
    const file = path.join(staging, 'state.sqlite');
    if (!lstatSync(file).isFile()) throw new Error('Invalid chat database');
    // Move only managed workspace paths. Prompts and live projects may also mention the old directory.
    const prefix = path.join(beside, 'workspaces') + path.sep;
    const db = new DatabaseSync(file);
    try {
      db.prepare(`UPDATE tasks SET data = json_set(data, '$.workspace', ? || substr(json_extract(data, '$.workspace'), length(?) + 1))
        WHERE json_valid(data) AND instr(json_extract(data, '$.workspace'), ?) = 1`)
        .run(path.join(own, 'workspaces') + path.sep, prefix, prefix);
    } finally { db.close(); }
    renameSync(staging, own);
    staging = undefined;
    process.stderr.write(`Your command-line chats now live in ${own}, so updates to the app keep them.\n`);
    return own;
  } catch {
    if (existsSync(path.join(own, 'state.sqlite'))) return own;
    process.stderr.write('Could not move terminal chats. Back them up before updating the app.\n');
    return beside;
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
/** The packaging scripts add buildCommit. A source checkout does not have it. */
function packaged() {
  try { return Boolean(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).buildCommit); } catch { return false; }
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

/** --yolo covers work in the current project. A new folder always needs the owner. */
const approvesUnasked = approval => Boolean(approval) && !['folder_grant', 'helper_access'].includes(approval.kind) && !approval.pendingGrant;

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
  // A workflow's time limit is a default for hosted models. Local ones may need minutes to start.
  base.explicitRequestTimeout = option('timeout') !== undefined;
  if (option('max-cost') !== undefined) base.maxCostUsd = Number(option('max-cost'));
  return base;
}

/** list, inspect and resume while the app is open: its chats are there, and chats from `godmode run` and `exec` are here. Returns false when the chat is here. */
async function inOpenApp(app) {
  const client = createDaemonClient(app), tasks = (await client.listTasks()).map(task => ({ ...task, place: 'app' }));
  let here = [];
  if (existsSync(path.join(dataDir, 'state.sqlite'))) {
    try {
      const { Store } = await import('./store.mjs'), store = new Store(dataDir);
      try { here = store.listTaskSummaries().filter(task => !task.crewMember).map(task => ({ ...task, place: 'terminal' })); } finally { store.close(); }
    } catch (error) { if (error.code !== 'STORE_LOCKED') throw error; } // The app itself uses this folder.
  }
  const when = task => Date.parse(task.lastMessageAt || task.updatedAt || task.createdAt) || 0;
  const all = [...tasks, ...here].sort((a, b) => when(b) - when(a));
  if (command === 'list') { print(all); return true; }
  const chosen = positionals[0] ? all.find(task => task.id === positionals[0]) : command === 'resume' ? all[0] : null;
  if (!chosen || chosen.place === 'terminal') return false;
  if (command === 'inspect') { print(await client.getTask(chosen.id)); return true; }
  if (option('workflow') !== undefined) throw new Error('--workflow applies only when creating a new task.');
  await client.resume(chosen.id, typedLimits());
  let task;
  do { await new Promise(done => setTimeout(done, 500)); task = (await client.getTask(chosen.id))?.task; } while (['running', 'queued', 'recovering', 'verifying'].includes(task?.status));
  print(task);
  process.exitCode = task?.status === 'completed' || (task?.planMode && task?.blocker?.code === 'PLAN_READY') ? 0 : 1;
  return true;
}

/** The limits the person typed, for a chat that the open app runs. What the app cannot honour stops here, never silently. */
function typedLimits() {
  for (const name of ['workspace-mode', 'add-dir']) {
    if (option(name) !== undefined) throw new Error(`--${name} does not work while the app is open. Add --standalone to run without it.`);
  }
  const limits = {};
  for (const [name, key] of [['calls', 'maxCalls'], ['recoveries', 'maxAttempts'], ['timeout', 'requestTimeoutMs'], ['max-cost', 'maxCostUsd']]) {
    if (option(name) === undefined) continue;
    limits[key] = Number(option(name));
    if (!Number.isFinite(limits[key])) throw new Error(`--${name} needs a number.`);
  }
  if (limits.requestTimeoutMs !== undefined) limits.explicitRequestTimeout = true;
  return limits;
}

function chatHelpText() {
  return [
    'GODMODƎ interactive terminal commands:',
    '  /model [query]    List models or fuzzy-switch (e.g. /model opus, /model kimi)',
    '  /godmode [on|off] Toggle GODMODƎ automatic recovery & failover',
    '  /plan             Switch to read-only Plan Mode',
    '  /build            Switch to Build Mode (allow file edits & commands)',
    '  /compact          Compact context into a fresh-eyes working summary',
    '  /diff             Show workspace git/file diff',
    '  /undo [steps]     Rewind workspace git checkpoints (default 1)',
    '  /verify           Run acceptance evaluator on current workspace',
    '  /status           Show task status, provider, calls, and mode',
    '  /open             Open G0DM0D3.app desktop window',
    '  /boundary         Show workspace scope, approvals, and network grant',
    '  /grant-dir <path> [ro|rw]  Grant an extra directory (default: ro)',
    '  /revoke-dir <alias>        Revoke an extra directory grant',
    '  /clear            Start a fresh conversation',
    '  /help             Show this help message',
    '  /quit             Exit cleanly'
  ].join('\n');
}

/** Open the app window. Resolves to false when nothing could be opened. */
async function openDesktopApp(url) {
  const opens = (file, args) => new Promise(done => execFile(file, args, error => done(!error)));
  if (process.platform === 'darwin') return await opens('open', ['-a', 'G0DM0D3']) || Boolean(url) && await opens('open', [url]);
  if (!url) return false;
  return process.platform === 'win32' ? opens('cmd', ['/c', 'start', '', url]) : opens('xdg-open', [url]);
}
const openedText = (opened, url) => opened ? 'Opened G0DM0D3.' : url ? `Could not open a window. Visit ${url} in your browser.` : 'G0DM0D3 is not running and could not be opened. Start the app, then try again.';

/** A script should see a failure when a one-shot task did not finish. */
const unfinished = task => !task || Boolean(task.pendingApproval) || ['blocked', 'failed', 'paused', 'paused_budget', 'cancelled'].includes(task.status);

function formatPipedPrompt(promptText, pipedInput) {
  if (!pipedInput) return promptText;
  if (!promptText) return pipedInput;
  return `${promptText}\n\n<stdin>\n${pipedInput}\n</stdin>`;
}

function emitJsonEvent(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function runDaemonChat(session, pipedInput = '') {
  const client = createDaemonClient(session);
  const state = await client.getState();
  const availProviders = (state?.providers || []).filter(p => p && p.available !== false);
  const liveProviders = availProviders.filter(p => p.kind !== 'scripted');
  const modelQuery = option('model') || option('providers')?.split(',')[0]?.trim();
  let providerIds = option('providers')?.split(',').map(s => s.trim()).filter(Boolean) || [];
  if (modelQuery && !providerIds.length) {
    const matched = fuzzyMatchModel(modelQuery, availProviders);
    if (!matched) throw new Error(`No connected model matched "${modelQuery}". Run \`godmode status\` to see connected models.`);
    providerIds = [matched, ...liveProviders.map(p => p.id).filter(id => id !== matched)];
  }
  if (!providerIds.length) {
    const defRoute = state?.defaultRoute?.providerIds?.filter(Boolean) || [];
    providerIds = defRoute.length ? defRoute : liveProviders.map(p => p.id);
  }
  if (!providerIds.length) providerIds = ['scripted-primary', 'scripted-fallback'];

  const sourcePath = !hasFlag('no-source') && option('source') ? path.resolve(option('source')) : undefined;
  const planMode = hasFlag('plan');
  const yolo = hasFlag('yolo') || hasFlag('yes');
  const jsonMode = hasFlag('json');
  const rawPrompt = option('prompt')?.trim() || '';
  const oneShotPrompt = formatPipedPrompt(rawPrompt, pipedInput);
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const useColor = isTTY && !process.env.NO_COLOR && !jsonMode;
  const c = {
    dim: s => useColor ? `\x1b[2m${s}\x1b[0m` : s,
    bold: s => useColor ? `\x1b[1m${s}\x1b[0m` : s,
    cyan: s => useColor ? `\x1b[36m${s}\x1b[0m` : s,
    green: s => useColor ? `\x1b[32m${s}\x1b[0m` : s,
    yellow: s => useColor ? `\x1b[33m${s}\x1b[0m` : s,
  };
  const statusOut = line => (oneShotPrompt && !jsonMode ? process.stderr : process.stdout).write(line + '\n');
  const out = line => process.stdout.write(line + '\n');

  let taskId = null;
  let currentPlanMode = planMode;
  let godmodeOn = !hasFlag('godmode-off');
  const promptText = () => `${c.dim(currentPlanMode ? 'plan' : 'build')} ${c.bold('godmode>')} `;

  if (!oneShotPrompt && !jsonMode) {
    const repoLabel = sourcePath ? path.basename(sourcePath) : 'chat';
    out(`${c.bold('GODMODƎ')} ${c.dim(`v${APP_VERSION}`)} · ${c.cyan(providerIds[0])} · ${c.dim(repoLabel)} · ${c.green('desktop')}`);
    out(c.dim('Type /help for commands (/model, /plan, /build, /open, /quit).'));
  }

  async function waitForDaemonTurn(id, seenSeq = 0) {
    let lastSeq = seenSeq;
    let printedText = '';
    for (;;) {
      const detail = await client.getTask(id);
      const t = detail?.task;
      const events = detail?.events || [];
      for (const ev of events) {
        if ((ev.seq || 0) <= lastSeq) continue;
        lastSeq = ev.seq || lastSeq;
        if (ev.type === 'tool.start' || ev.type === 'action.started') {
          const name = ev.data?.name || ev.data?.tool || 'tool';
          const target = ev.data?.args?.path || ev.data?.args?.command || ev.data?.target || '';
          if (jsonMode) emitJsonEvent({ type: 'tool.start', name, target });
          else statusOut(c.dim(`  ▸ ${name}${target ? ' ' + target : ''}`));
        } else if (ev.type === 'model.response' && !ev.data?.superseded && ev.data?.response?.text) {
          printedText = ev.data.response.text.trim();
        }
      }
      if (t?.pendingApproval) {
        if (yolo && approvesUnasked(t.pendingApproval)) {
          await client.resolveApproval(id, { decision: 'always', approvalId: t.pendingApproval.id, argsHash: t.pendingApproval.argsHash, resume: true });
          continue;
        }
        if (isTTY && !jsonMode) {
          const ap = t.pendingApproval;
          const ans = (await rl.question(c.yellow(lastingGrant(ap) ? `${ap.kind === 'command_grant' ? `${ap.display || ap.target}\n` : ''}${ap.reason} [y] allow for this chat / [n] deny: ` : `Approve ${ap.tool} (${ap.display || ap.target || ''})? [y] once / [a] always / [n] deny: `))).trim().toLowerCase();
          const decision = (ans === 'y' || ans === 'yes') ? 'once' : ans === 'a' && !lastingGrant(ap) ? 'always' : 'deny';
          await client.resolveApproval(id, { decision, approvalId: ap.id, argsHash: ap.argsHash, resume: decision !== 'deny' });
          if (decision === 'deny') return { task: t, text: printedText, lastSeq };
          continue;
        }
        return { task: t, text: printedText, lastSeq };
      }
      if (!t || !['running', 'queued', 'recovering'].includes(t.status)) {
        return { task: t, text: printedText, lastSeq };
      }
      await new Promise(r => setTimeout(r, 350));
    }
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY && !oneShotPrompt });
  if (isTTY && !oneShotPrompt && !jsonMode) { rl.setPrompt(promptText()); rl.prompt(); }
  let seenSeq = 0;

  try {
    const lines = oneShotPrompt ? [oneShotPrompt] : rl;
    for await (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line) {
        if (isTTY && !oneShotPrompt) { rl.setPrompt(promptText()); rl.prompt(); }
        continue;
      }
      if (!oneShotPrompt && line.startsWith('/')) {
        const [rawCmd, ...rest] = line.split(/\s+/);
        const cmd = rawCmd.toLowerCase();
        const arg = rest.join(' ').trim();
        if (cmd === '/quit' || cmd === '/exit') break;
        else if (cmd === '/help') out(chatHelpText());
        else if (cmd === '/open') out(openedText(await openDesktopApp(session.baseUrl), session.baseUrl));
        else if (cmd === '/plan') { currentPlanMode = true; out('Switched to Plan Mode.'); }
        else if (cmd === '/build') { currentPlanMode = false; out('Switched to Build Mode.'); }
        else if (cmd === '/clear') { taskId = null; seenSeq = 0; out('Started fresh conversation.'); }
        else if (cmd === '/model') {
          if (!arg) {
            out(`Active: ${providerIds[0]}\nConnected: ${liveProviders.slice(0, 20).map(p => p.id).join(', ')}`);
          } else {
            const matched = fuzzyMatchModel(arg, availProviders);
            if (!matched) out(`No connected model matched "${arg}".`);
            else {
              providerIds = [matched, ...providerIds.filter(id => id !== matched)];
              out(`Switched active model to ${matched}.`);
            }
          }
        } else if (cmd === '/godmode') {
          const norm = arg.toLowerCase();
          godmodeOn = norm === 'off' ? false : norm === 'on' ? true : !godmodeOn;
          out(`GODMODƎ automatic recovery ${godmodeOn ? 'ON' : 'OFF'}.`);
        } else if (cmd === '/status') {
          out(`Desktop daemon: ${session.baseUrl} (pid ${session.pid}) · model=${providerIds[0]} · mode=${currentPlanMode ? 'plan' : 'build'}${taskId ? ` · task=${taskId}` : ''}`);
        } else {
          out(`Unknown command ${cmd}. Type /help for commands.`);
        }
        if ((cmd === '/plan' || cmd === '/build') && arg) line = line.slice(rawCmd.length).trim();
        else {
          if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
          continue;
        }
      }

      if (!taskId) {
        const created = await client.createTask({
          workflow: resolveCliWorkflow()?.name,
          objective: line,
          ...(sourcePath ? { sourcePath } : { workspaceKind: 'conversation' }),
          providerIds,
          planMode: currentPlanMode,
          policy: {
            mode: godmodeOn ? 'adaptive' : 'ask',
            ...(yolo ? { permissionPreset: 'yolo' } : {}),
            ...typedLimits(),
          },
          autoRun: true,
        });
        taskId = created?.task?.id || created?.id;
        if (jsonMode) emitJsonEvent({ type: 'task', taskId, daemon: session.baseUrl, provider: providerIds[0] });
        else if (!oneShotPrompt) statusOut(c.dim(`task ${taskId}`));
      } else {
        await client.sendMessage(taskId, { message: line, providerIds, planMode: currentPlanMode });
      }
      const { task: finished, text, lastSeq } = await waitForDaemonTurn(taskId, seenSeq);
      seenSeq = lastSeq;
      if (oneShotPrompt && unfinished(finished)) process.exitCode = 1;
      if (jsonMode) {
        emitJsonEvent({ type: 'done', taskId, status: finished?.status, provider: finished?.providerId, text });
      } else {
        if (text) out(oneShotPrompt ? text : `\n${text}\n`);
        statusOut(c.dim(`[${finished?.status || 'done'} · ${finished?.providerId || providerIds[0]} · calls ${finished?.calls ?? 0}]`));
        if (finished?.finishWarning) statusOut(c.yellow(finished.finishWarning));
        if (finished?.blocker?.message) statusOut(c.yellow(`Note: ${finished.blocker.message}`));
      }
      if (isTTY && !oneShotPrompt) { rl.setPrompt(promptText()); rl.prompt(); }
    }
  } finally {
    rl.close();
  }
}

async function runChat(runtime, providers, pipedInput = '') {
  const workflow = resolveCliWorkflow();
  const policy = buildCliPolicy(workflow);
  if (hasFlag('godmode-off')) {
    policy.mode = 'ask';
    policy.maxAttempts = 0;
  }
  const yolo = hasFlag('yolo') || hasFlag('yes');
  const jsonMode = hasFlag('json');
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
  const rawPrompt = option('prompt')?.trim() || '';
  const oneShotPrompt = formatPipedPrompt(rawPrompt, pipedInput);
  if (!oneShotPrompt && command === 'tui' && !process.stdin.isTTY) throw new Error('Nothing to do. Give a prompt, as in `godmode "fix the tests"`, or run `godmode` in a terminal.');
  const explicitProviders = option('providers')?.split(',').map(s => s.trim()).filter(Boolean);
  const allAvail = [...providers.values()].filter(p => p && p.available !== false);
  const liveProviders = allAvail.filter(p => p.kind !== 'scripted').map(p => p.id);
  let providerIds = explicitProviders?.length ? explicitProviders : [];
  const modelQuery = option('model');
  if (modelQuery && !providerIds.length) {
    const matched = fuzzyMatchModel(modelQuery, allAvail);
    if (!matched) throw new Error(`No available model matched "${modelQuery}".`);
    providerIds = [matched, ...liveProviders.filter(id => id !== matched)];
  }
  if (!providerIds.length) {
    providerIds = liveProviders.length ? liveProviders : ['scripted-primary', 'scripted-fallback'];
  }
  let planMode = hasFlag('plan');
  let godmodeOn = policy.mode !== 'ask' && (policy.maxAttempts || 0) > 0;
  let task = null;

  const out = line => process.stdout.write(line + '\n');
  const statusOut = line => (oneShotPrompt && !jsonMode ? process.stderr : process.stdout).write(line + '\n');
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const useColor = isTTY && !process.env.NO_COLOR && !jsonMode;
  const c = {
    dim: s => useColor ? `\x1b[2m${s}\x1b[0m` : s,
    bold: s => useColor ? `\x1b[1m${s}\x1b[0m` : s,
    cyan: s => useColor ? `\x1b[36m${s}\x1b[0m` : s,
    magenta: s => useColor ? `\x1b[35m${s}\x1b[0m` : s,
    green: s => useColor ? `\x1b[32m${s}\x1b[0m` : s,
    yellow: s => useColor ? `\x1b[33m${s}\x1b[0m` : s,
  };
  const promptText = () => {
    const modeTag = planMode ? c.yellow('plan') : c.dim('build');
    return `${modeTag} ${c.bold('godmode>')} `;
  };

  if (!oneShotPrompt && !jsonMode) {
    const repoLabel = sourcePath ? path.basename(sourcePath) : 'chat';
    out(`${c.bold('GODMODƎ')} ${c.dim(`v${APP_VERSION}`)} · ${c.cyan(providerIds[0])} · ${godmodeOn ? c.dim('recovery on') : c.dim('direct')} · ${c.dim(repoLabel)}`);
    out(c.dim('Type /help for commands (/model, /plan, /build, /diff, /undo, /open, /quit).'));
    if (!explicitProviders?.length && !liveProviders.length) {
      out(c.yellow('Note: No live provider API keys detected — using offline scripted test doubles. Open G0DM0D3.app or export ANTHROPIC_API_KEY / OPENAI_API_KEY / VENICE_API_KEY / OPENROUTER_API_KEY for live models.'));
    }
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY && !oneShotPrompt });
  if (isTTY && !oneShotPrompt && !jsonMode) { rl.setPrompt(promptText()); rl.prompt(); }

  const printLatestResponse = currentTask => {
    const events = runtime.getRecentEvents(currentTask.id, 30);
    const lastReply = [...events].reverse().find(e => e.type === 'model.response' && !e.data?.superseded && e.data?.response?.text);
    const text = lastReply?.data?.response?.text?.trim() || '';
    if (jsonMode) {
      emitJsonEvent({ type: 'done', taskId: currentTask.id, status: currentTask.status, provider: currentTask.providerId, text });
      return;
    }
    if (text) out(oneShotPrompt ? text : `\n${text}\n`);
    statusOut(c.dim(`[${currentTask.status} · ${currentTask.providerId} · calls ${currentTask.calls}/${currentTask.policy?.maxCalls} · ${currentTask.planMode ? 'plan' : 'build'}]`));
    if (currentTask.finishWarning) statusOut(c.yellow(currentTask.finishWarning));
    if (currentTask.blocker?.message) statusOut(c.yellow(`Note: ${currentTask.blocker.message}`));
  };

  try {
    const lines = oneShotPrompt ? [oneShotPrompt] : rl;
    for await (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line) {
        if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
        continue;
      }
      if (line.startsWith('/')) {
        const [rawCmd, ...rest] = line.split(/\s+/);
        const cmd = rawCmd.toLowerCase();
        let asPrompt = false;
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
          } else if (cmd === '/open') {
            out(openedText(await openDesktopApp()));
          } else if (cmd === '/model') {
            const usable = [...providers.values()].filter(p => p && p.available !== false), real = usable.filter(p => p.kind !== 'scripted');
            const availList = real.length ? real : usable;
            const liveIds = availList.map(p => p.id);
            if (!arg) {
              out(`Active: ${task?.providerId || providerIds[0]}\nAvailable: ${liveIds.slice(0, 20).join(', ')}`);
            } else {
              const matched = fuzzyMatchModel(arg, availList);
              if (!matched) {
                out(`Unavailable or unknown model "${arg}". Available: ${liveIds.slice(0, 15).join(', ')}`);
              } else {
                providerIds = [matched, ...providerIds.filter(id => id !== matched)];
                if (task) task = runtime.setProviders(task.id, providerIds);
                out(`Switched active model to ${matched}.`);
              }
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
          } else if (oneShotPrompt && rest.length) {
            asPrompt = true; // A request such as "/orders returns 500" is work, not a command.
          } else {
            out(`Unknown command ${cmd}. Type /help for available commands.`);
          }
        } catch (err) {
          out(`Error: ${err.message}`);
          if (oneShotPrompt) process.exitCode = 1;
        }
        // "/plan <message>" switches mode and then sends the message.
        if ((cmd === '/plan' || cmd === '/build') && arg) line = line.slice(rawCmd.length).trim();
        else if (!asPrompt) {
          if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
          continue;
        }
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
          if (jsonMode) out(JSON.stringify({ type: 'task', taskId: task.id, workspace: task.workspace }));
          else statusOut(`Task ${task.id} · workspace ${task.workspace}`);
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
            if (jsonMode) out(JSON.stringify({ type: 'tool', name: delta.name, target: String(target) }));
            else statusOut(cyan(`  ⌁ ${delta.name}${target ? ' ' + target : ''}`));
          } else if (delta.type === 'command.chunk' && delta.text) {
            if (!jsonMode) (oneShotPrompt ? process.stderr : process.stdout).write(dim(delta.text));
          } else if (delta.type === 'connection.wait') {
            process.stderr.write(yellow('  Waiting for the connection to ' + task.providerId + '. Check that the model server is running. Retrying for up to 30 minutes.\n'));
          } else if (delta.type === 'hook.blocked') {
            if (jsonMode) out(JSON.stringify({ type: 'hook.blocked', tool: delta.tool, reason: delta.reason || '' }));
            else statusOut(yellow(`  [hook blocked] ${delta.reason || delta.tool}`));
          }
        });
        try {
          task = await runtime.run(task.id);
          while (yolo && approvesUnasked(task.pendingApproval)) {
            const { id: approvalId, argsHash } = task.pendingApproval;
            runtime.resolveApproval(task.id, { decision: 'once', approvalId, argsHash, resume: false });
            runtime.resume(task.id);
            task = await runtime.run(task.id);
          }
        } finally {
          unsub();
        }
        if (streamedAny) process.stdout.write('\n');
        planMode = Boolean(task.planMode);
        if (!streamedAny) printLatestResponse(task);
        else {
          out(dim(`[status=${task.status} provider=${task.providerId} calls=${task.calls}/${task.policy?.maxCalls} mode=${task.planMode ? 'plan' : 'build'}]`));
          if (task.finishWarning) out(yellow(task.finishWarning));
          if (task.blocker?.message) out(yellow(`Note: ${task.blocker.message}`));
        }
        while (task.pendingApproval && isTTY) {
          const ap = task.pendingApproval;
          let rawAns;
          try {
            rawAns = await rl.question(yellow(lastingGrant(ap)
              ? `${ap.kind === 'command_grant' ? `${ap.display || ap.target}\n` : ''}${ap.reason} [y] allow for this chat / [n] deny: `
              : `Approve ${ap.tool} (${ap.display || ap.target || ''})? [y] once / [p] pattern / [a] always / [n] deny: `));
          } catch (qErr) {
            if (qErr?.code === 'ABORT_ERR' || qErr?.code === 'ERR_USE_AFTER_CLOSE') {
              runtime.resolveApproval(task.id, { decision: 'deny', approvalId: ap.id, argsHash: ap.argsHash, resume: false });
              return;
            }
            throw qErr;
          }
          const ans = rawAns.trim().toLowerCase();
          const decision = (ans === 'y' || ans === 'yes') ? 'once' : lastingGrant(ap) ? 'deny' : ans === 'p' ? 'always_pattern' : ans === 'a' ? 'always' : 'deny';
          const resolved = runtime.resolveApproval(task.id, { decision, approvalId: ap.id, argsHash: ap.argsHash, resume: false });
          task = resolved.task;
          if (decision === 'deny') break;
          task = runtime.resume(task.id);
          task = await runtime.run(task.id);
          printLatestResponse(task);
        }
        if (oneShotPrompt && unfinished(task)) process.exitCode = 1;
      } catch (err) {
        if (oneShotPrompt) { process.exitCode = 1; process.stderr.write(`Error: ${err.message}\n`); }
        else out(`Error: ${err.message}`);
      }
      if (isTTY) { rl.setPrompt(promptText()); rl.prompt(); }
    }
  } finally {
    rl.close();
  }
}

if (command === 'help' || command === '--help' || command === '-h' || hasFlag('help') || hasFlag('h') || positionals.includes('-h')) {
  process.stdout.write(`GODMODƎ v${APP_VERSION} — streamlined local AI & coding CLI\n\nUsage:\n  godmode                              Interactive !zen TUI in current repo\n  godmode "fix failing tests"          One-shot run (stderr progress, stdout answer)\n  git diff | godmode "review this"     Pipe stdin directly as context\n  godmode -m <model> -p "plan auth"    Fuzzy model match + Plan Mode\n  godmode auto "polish tests" [1h]     Headless Autopilot loop (default 30m)\n  godmode resume [task-id]             Resume latest or specific task\n  godmode acp [--max-cost USD]         Agent Client Protocol for editors\n  godmode exec [--source DIR] [--json] [--plan] [--max-cost USD] [--calls N] [--on-approval stop|deny] [--patch FILE] PROMPT|-\n  godmode status                       Show Desktop daemon, models & CLI PATH status\n  godmode open                         Focus or launch G0DM0D3.app\n  godmode install [--gm]               Install \`godmode\` (and optional \`gm\`) into PATH\n  godmode uninstall                    Remove installed CLI wrappers\n\nFlags:\n  -m, --model <query>    Fuzzy match model (e.g. opus, deepseek, kimi, local)\n  -p, --plan             Read-only Plan Mode\n  -y, --yolo             Auto-approve tool calls\n  -a, --auto [dur]       Run in Autopilot mode (e.g. 15m, 30m, 1h, 4h)\n      --json             Emit NDJSON event stream\n      --standalone       Use embedded runtime instead of live Desktop daemon\n      --data <dir>       Override state directory\n\nAdvanced:\n  godmode list | inspect <id> | verify <id> | run | cron | migrate | bench | fixtures\n`);
} else if (command === 'install') {
  const result = await installCliToPath({ aliasGm: hasFlag('gm'), binDir: option('dir') });
  if (hasFlag('json')) print(result);
  else {
    process.stdout.write(`Installed \`godmode\` -> ${result.commandPath}\n`);
    if (result.gmPath) process.stdout.write(`Installed \`gm\`      -> ${result.gmPath}\n`);
    if (result.gmSkippedReason) process.stdout.write(`Note: ${result.gmSkippedReason}\n`);
    if (result.pathHint) process.stdout.write(`${result.pathHint}\n`);
  }
} else if (command === 'uninstall') {
  const result = await uninstallCliFromPath({ binDir: option('dir') });
  if (hasFlag('json')) print(result);
  else process.stdout.write(result.removed.length ? `Removed: ${result.removed.join(', ')}\n` : 'No installed godmode CLI wrappers found.\n');
} else if (command === 'open') {
  const session = await discoverDesktopSession();
  const opened = await openDesktopApp(session?.baseUrl);
  (opened ? process.stdout : process.stderr).write(openedText(opened, session?.baseUrl) + '\n');
  if (!opened) process.exitCode = 1;
} else if (command === 'status') {
  const [session, cliInstall] = await Promise.all([
    discoverDesktopSession(),
    getCliInstallStatus(),
  ]);
  let connectedModels = [];
  if (session) {
    try {
      const state = await createDaemonClient(session).getState();
      connectedModels = (state?.providers || []).filter(p => p && p.kind !== 'scripted' && p.available !== false).map(p => p.id);
    } catch {}
  }
  const summary = {
    version: APP_VERSION,
    daemon: session ? { connected: true, url: session.baseUrl, pid: session.pid } : { connected: false },
    cli: { installed: cliInstall.installed, commandPath: cliInstall.commandPath, gmInstalled: cliInstall.gmInstalled, gmPath: cliInstall.gmPath, inPath: cliInstall.inPath },
    connectedModels: connectedModels.slice(0, 20),
    desktopDataDir: defaultDesktopDataDir(),
  };
  if (hasFlag('json')) print(summary);
  else {
    process.stdout.write([
      `GODMODƎ v${APP_VERSION}`,
      `Desktop daemon : ${session ? `connected (${session.baseUrl}, pid ${session.pid})` : 'not running (will run standalone)'}`,
      `CLI installed  : ${cliInstall.installed ? cliInstall.commandPath : 'not in PATH (run `godmode install`)'}${cliInstall.gmInstalled ? ` · alias: ${cliInstall.gmPath}` : ''}`,
      `Live models    : ${connectedModels.length ? connectedModels.slice(0, 8).join(', ') + (connectedModels.length > 8 ? ` (+${connectedModels.length - 8} more)` : '') : 'none detected via daemon'}`,
    ].join('\n') + '\n');
  }
} else if (command === 'auto' || ((command === 'chat' || command === 'tui') && (option('auto') !== undefined || hasFlag('auto')))) {
  const piped = await readPipedStdin();
  const maybeDur = positionals.length > 1 ? parseDurationMinutes(positionals[positionals.length - 1], null) : null;
  const durationMinutes = parseDurationMinutes(option('auto') || option('for') || (maybeDur ? positionals.pop() : null), 30);
  const goal = formatPipedPrompt(option('prompt') || option('objective') || positionals.join(' ').trim(), piped);
  if (!goal) throw new Error('Usage: godmode auto "<goal>" [15m|30m|1h|4h]');
  const session = (!hasFlag('standalone') && !option('data')) ? await discoverDesktopSession() : null;
  if (!session) throw new Error('`godmode auto` attaches to the running G0DM0D3.app daemon. Launch G0DM0D3.app first (or run `godmode open`).');
  const client = createDaemonClient(session);
  const state = await client.getState();
  const avail = (state?.providers || []).filter(p => p && p.available !== false);
  const live = avail.filter(p => p.kind !== 'scripted');
  const modelQuery = option('model');
  let providerIds = [];
  if (modelQuery) {
    const m = fuzzyMatchModel(modelQuery, avail);
    if (!m) throw new Error(`No connected model matched "${modelQuery}".`);
    providerIds = [m, ...live.map(p => p.id).filter(id => id !== m)];
  } else {
    providerIds = state?.defaultRoute?.providerIds?.filter(Boolean) || live.map(p => p.id);
  }
  const sourcePath = !hasFlag('no-source') && option('source') ? path.resolve(option('source')) : undefined;
  const created = await client.createTask({
    workflow: resolveCliWorkflow()?.name,
    objective: goal,
    ...(sourcePath ? { sourcePath } : { workspaceKind: 'conversation' }),
    providerIds,
    planMode: hasFlag('plan'),
    policy: { ...((hasFlag('yolo') || hasFlag('yes')) ? { permissionPreset: 'yolo' } : {}), ...typedLimits() },
    autoRun: false,
  });
  const taskId = created?.task?.id || created?.id;
  const started = await client.startAutopilot(taskId, {
    durationMinutes,
    milestone: goal,
  });
  if (hasFlag('json')) print({ taskId, durationMinutes, autopilot: started });
  else process.stdout.write(`Autopilot started on task ${taskId} for ${durationMinutes}m (goal: "${goal.slice(0, 80)}").\nRun \`godmode open\` to watch live in G0DM0D3.app.\n`);
} else if ((command === 'chat' || command === 'tui') && !hasFlag('standalone') && !option('data') && !option('fixture')) {
  const piped = command === 'chat' && !option('prompt') ? '' : await readPipedStdin();
  const session = await discoverDesktopSession();
  if (session) {
    await runDaemonChat(session, piped);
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
    runtime = new Runtime({ dataDir, providers, evaluator: evaluateTask, catalog, outboundSecrets: allSecrets });
    try {
      await runChat(runtime, providers, piped);
    } finally {
      await runtime.close();
    }
  }
} else if (['list', 'inspect', 'resume'].includes(command) && !hasFlag('standalone') && !option('data') && !process.env.G0D_DATA_DIR && (openApp = await discoverDesktopSession()) && await inOpenApp(openApp)) {
  // Done by inOpenApp.
} else if (command === 'migrate') {
  const source = positionals[0];
  const { previewWorkspace, migrateWorkspace, supportedSource } = await import('./workspace-import.mjs');
  if (!supportedSource(source)) throw new Error('Use godmode migrate <codex|claude|antigravity|gemini|pi> --preview');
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
      await runChat(runtime, providers, command === 'chat' && !option('prompt') ? '' : await readPipedStdin());
    } else if (command === 'exec') {
      const { runExec, readPrompt } = await import('./cli-exec.mjs');
      // The reader left, as in `godmode exec --json | head`. Stop the run and clean up.
      process.stdout.on('error', cause => { if (cause.code !== 'EPIPE') throw cause; handleSignal('SIGPIPE'); });
      const typed = option('prompt') || positionals.join(' ');
      const workflow = resolveCliWorkflow();
      process.exitCode = await runExec({
        runtime, providers, dataDir, workflow,
        prompt: typed && typed !== '-' ? typed : process.stdin.isTTY ? '' : await readPrompt(),
        sourcePath: !hasFlag('no-source') && option('source') ? path.resolve(option('source')) : undefined,
        providerIds: option('providers')?.split(',').map(s => s.trim()).filter(Boolean), modelQuery: option('model'), matchModel: fuzzyMatchModel,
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
      if (!positionals[0]) throw new Error('Provide a task ID: godmode inspect <task-id>');
      print({ task: runtime.getTask(positionals[0]), events: runtime.getEvents(positionals[0]), operations: runtime.getOperations(positionals[0]) });
    }
    else if (command === 'resume') {
      const targetId = positionals[0] || runtime.listTasks()[0]?.id;
      if (!targetId) throw new Error('No tasks found to resume. Start one with `godmode "<prompt>"`.');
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
      if (!positionals[0]) throw new Error('Provide a task ID: godmode verify <task-id>');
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
        if (!targetId) throw new Error('Provide a scheduled job ID: godmode cron run <job-id>');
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
        if (!targetId) throw new Error(`Provide a scheduled job ID: godmode cron ${sub} <job-id>`);
        print(runtime.updateScheduledJob(targetId, { enabled: sub === 'resume' }));
      } else if (sub === 'rm' || sub === 'delete') {
        const targetId = positionals[1];
        if (!targetId) throw new Error('Provide a scheduled job ID: godmode cron rm <job-id>');
        print(runtime.deleteScheduledJob(targetId));
      } else if (sub === 'plist') {
        const targetId = positionals[1];
        if (!targetId) throw new Error('Provide a scheduled job ID: godmode cron plist <job-id>');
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
