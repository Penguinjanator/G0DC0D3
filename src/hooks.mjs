import { constants as fsConstants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globMatch, toolTarget } from './permissions.mjs';
import { isSandboxSupportedPlatform, runCommand } from './runner.mjs';

// Tool events match on tool name and target. The others run once per prompt or turn.
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const VALID_EVENTS = new Set([...TOOL_EVENTS, 'SessionStart', 'UserPromptSubmit', 'Stop']);
const MAX_HOOK_INPUT_CHARS = 256 * 1024;
const MAX_TOOL_INPUT_CHARS = 8 * 1024 * 1024; // Above the largest file a tool may write.
const MAX_HOOK_CONTEXT_CHARS = 4000;
const emptyHooks = () => Object.fromEntries([...VALID_EVENTS].map(event => [event, []]));
const MAX_HOOKS_PER_EVENT = 16;
const MAX_HOOK_TIMEOUT_MS = 15000;

function normalizeHookEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const tool = typeof raw.tool === 'string' && raw.tool.trim()
    ? raw.tool.trim()
    : typeof raw.matcher === 'string' && raw.matcher.trim()
      ? raw.matcher.trim()
      : '*';
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (!command || command.length > 4000 || command.includes('\0')) return null;
  const pattern = typeof raw.pattern === 'string' && raw.pattern.trim() ? raw.pattern.trim() : undefined;
  // Claude Code writes `timeout` in seconds.
  const seconds = Number(raw.timeout);
  const timeoutMs = raw.timeoutMs === undefined && seconds > 0 ? Math.max(100, Math.min(MAX_HOOK_TIMEOUT_MS, Math.round(seconds * 1000))) : Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 100 && raw.timeoutMs <= MAX_HOOK_TIMEOUT_MS
    ? raw.timeoutMs
    : 5000;
  return { tool, ...(pattern ? { pattern } : {}), command, timeoutMs };
}

async function resolveNoSymlinkFile(rootDir, segments, { requireOwnerPerms = false, onError = null } = {}) {
  try {
    const rootReal = await fs.realpath(rootDir);
    let current = rootReal;
    for (let i = 0; i < segments.length; i++) {
      current = path.join(current, segments[i]);
      const st = await fs.lstat(current);
      if (st.isSymbolicLink()) { onError?.('Symlink rejected for hooks path.'); return null; }
      const isLast = i === segments.length - 1;
      if (isLast ? !st.isFile() : !st.isDirectory()) return null;
      if (requireOwnerPerms && typeof process.getuid === 'function') {
        const forbiddenBits = isLast ? 0o022 : 0o002;
        if (st.uid !== process.getuid() || (st.mode & forbiddenBits) !== 0) {
          onError?.(`Unsafe owner/permissions on ${segments.join('/')}.`);
          return null;
        }
      }
    }
    const finalReal = await fs.realpath(current);
    if (finalReal !== rootReal && !finalReal.startsWith(rootReal + path.sep)) return null;
    return finalReal;
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') onError?.(err?.message || 'Unable to inspect hooks path.');
    return null;
  }
}

async function readHooksFile(filePath, { requireOwnerPerms = false, onError = null } = {}) {
  let handle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = await handle.stat();
    if (!st.isFile() || st.size > 256 * 1024) { onError?.('Hooks file is not a regular file or exceeds 256 KiB.'); return null; }
    if (requireOwnerPerms && typeof process.getuid === 'function') {
      if (st.uid !== process.getuid() || (st.mode & 0o022) !== 0) { onError?.('Hooks file has unsafe owner or group/world-writable permissions.'); return null; }
    }
    const raw = await handle.readFile('utf8');
    if (raw.length > 256 * 1024) { onError?.('Hooks file exceeds 256 KiB.'); return null; }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { onError?.('Hooks file must contain a JSON object.'); return null; }
    const container = parsed.hooks && typeof parsed.hooks === 'object' ? parsed.hooks : parsed;
    const out = emptyHooks();
    for (const event of VALID_EVENTS) {
      const list = Array.isArray(container[event]) ? container[event] : [];
      for (const item of list) {
        if (out[event].length >= MAX_HOOKS_PER_EVENT) break;
        // Support both flat G0DC0D3 entries and Claude Code nested { matcher, hooks: [{ type:'command', command }] } entries.
        if (Array.isArray(item?.hooks)) {
          for (const inner of item.hooks) {
            if (out[event].length >= MAX_HOOKS_PER_EVENT) break;
            const norm = normalizeHookEntry({ ...inner, matcher: item.matcher || inner?.matcher || '*' });
            if (norm) out[event].push(norm);
          }
        } else {
          const norm = normalizeHookEntry(item);
          if (norm) out[event].push(norm);
        }
      }
    }
    return out;
  } catch (err) {
    onError?.(`Malformed hooks file: ${err?.message || 'parse error'}`);
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function discoverHooks(task, { allowProjectHooks = false } = {}) {
  // Always trust owner's home hooks (~/.g0dc0d3/hooks.json).
  // Untrusted repository hooks NEVER auto-execute on execution.enabled alone; require explicit opt-in
  // and NEVER auto-load from a writable workspace via env var when sourcePath is absent.
  const explicitOptIn = Boolean(allowProjectHooks || task?.allowProjectHooks === true);
  const canLoadSourceHooks = Boolean(
    !task?.planMode &&
    (explicitOptIn || process.env.G0D_ALLOW_PROJECT_HOOKS === '1') &&
    (allowProjectHooks || task?.execution?.enabled === true)
  );
  const candidates = [
    { root: os.homedir(), segments: ['.g0dc0d3', 'hooks.json'], requireOwnerPerms: true, ownerGlobal: true },
    ...(canLoadSourceHooks && task?.sourcePath ? [{ root: task.sourcePath, segments: ['.g0dc0d3', 'hooks.json'], requireOwnerPerms: false, ownerGlobal: false }] : []),
    ...(explicitOptIn && !task?.planMode && !task?.sourcePath && task?.workspace ? [{ root: task.workspace, segments: ['.g0dc0d3', 'hooks.json'], requireOwnerPerms: false, ownerGlobal: false }] : [])
  ];
  const seen = new Set();
  const merged = { ...emptyHooks(), loadErrors: [] };
  for (const { root, segments, requireOwnerPerms, ownerGlobal } of candidates) {
    const onError = ownerGlobal ? (msg => merged.loadErrors.push(msg)) : null;
    const safeFile = await resolveNoSymlinkFile(root, segments, { requireOwnerPerms, onError });
    if (!safeFile || seen.has(safeFile)) continue;
    seen.add(safeFile);
    const loaded = await readHooksFile(safeFile, { requireOwnerPerms, onError });
    if (!loaded) continue;
    for (const event of VALID_EVENTS) {
      for (const hook of loaded[event]) {
        if (merged[event].length < MAX_HOOKS_PER_EVENT) merged[event].push({ ...hook, source: safeFile });
      }
    }
  }
  return merged;
}

export function matchHooks(hooksForEvent, toolName, args = {}) {
  if (!Array.isArray(hooksForEvent) || !hooksForEvent.length) return [];
  const targets = (toolName === 'repo.move' || toolName === 'repo.copy')
    ? [String(args?.from || ''), String(args?.to || '')].filter(Boolean)
    : [toolTarget(toolName, args)];
  return hooksForEvent.filter(hook => {
    if (!hook.tool.split('|').some(name => globMatch(name.trim(), toolName))) return false;
    if (hook.pattern && !targets.some(t => globMatch(hook.pattern, t))) return false;
    return true;
  });
}

/**
 * What a hook receives on stdin. Field names follow Claude Code, so existing hook scripts work.
 * Results and replies are cut and flagged when large. A tool's input never is: a
 * hook checking for secrets must see all of it. Null means it is too big to send.
 */
function hookInput(event, task, toolName, args, extra) {
  const input = {
    hook_event_name: event,
    session_id: String(task.id || ''),
    cwd: task.workspace,
    ...(TOOL_EVENTS.has(event) ? { tool_name: toolName, tool_input: args } : {}),
    ...(event === 'PostToolUse' ? { tool_response: extra.response ?? null } : {}),
    ...(event === 'UserPromptSubmit' ? { prompt: String(extra.prompt || '') } : {}),
    ...(event === 'Stop' ? { stop_hook_active: Boolean(extra.stopHookActive), last_assistant_message: String(extra.reply || '') } : {}),
  };
  const text = JSON.stringify(input);
  if (text.length <= MAX_HOOK_INPUT_CHARS) return text;
  if ((JSON.stringify(input.tool_input ?? null)).length > MAX_TOOL_INPUT_CHARS) return null;
  const cut = value => { const json = JSON.stringify(value) ?? 'null'; return json.length > 60000 ? { truncated: true, preview: json.slice(0, 60000) } : value; };
  return JSON.stringify({ ...input, truncated: true, ...Object.fromEntries(['tool_response', 'last_assistant_message'].filter(key => key in input).map(key => [key, cut(input[key])])) });
}

/**
 * Read a hook's answer. Hooks can stop or annotate work, never widen access:
 * "allow" is ignored because the owner's permission rules already decided.
 */
function hookDecision(event, res) {
  const stdout = String(res.stdout || '').trim(), stderr = String(res.stderr || '').trim();
  if (res.exitCode === 2) return { block: true, reason: stderr || stdout };
  if (res.exitCode !== 0) return {};
  if (!stdout.startsWith('{')) return ['SessionStart', 'UserPromptSubmit'].includes(event) ? { context: stdout } : {};
  let answer;
  try { answer = JSON.parse(stdout); } catch { return { malformed: true }; }
  const specific = answer.hookSpecificOutput && typeof answer.hookSpecificOutput === 'object' ? answer.hookSpecificOutput : {};
  const verdict = String(specific.permissionDecision || answer.decision || '').toLowerCase();
  const reason = String(specific.permissionDecisionReason || answer.reason || answer.stopReason || '').trim();
  // "ask" cannot open a second approval here, so it stops the call and says why.
  const block = ['deny', 'block', 'ask'].includes(verdict) || answer.continue === false || (event === 'PreToolUse' && specific.updatedInput !== undefined);
  return {
    block,
    reason: reason || (verdict === 'ask' ? 'A hook asked for confirmation. Ask the owner before trying this again.'
      : specific.updatedInput !== undefined ? 'Hooks cannot rewrite a call that was already approved.' : ''),
    context: String(specific.additionalContext || '').trim(),
  };
}

/**
 * Run matching hooks inside the OS sandbox with the network off.
 *
 * PreToolUse fails closed: a crash, timeout, unreadable answer, missing sandbox
 * or corrupt owner file blocks the call. Other events record the failure and
 * carry on, because the work they describe has already happened.
 * @returns {Promise<{ blocked: boolean, reason?: string, context: string, results: any[] }>}
 */
export async function runLifecycleHooks(event, task, toolName = '', args = {}, { signal, ...extra } = {}) {
  const none = { blocked: false, context: '', results: [] };
  if (!VALID_EVENTS.has(event) || !task?.workspace) return none;
  const guard = event === 'PreToolUse', label = `${event} hook`;
  const all = await discoverHooks(task);
  if (guard && all.loadErrors.length) return {
    ...none, blocked: true, reason: `PreToolUse owner hooks failed closed (${all.loadErrors[0]}).`,
    results: [{ event, tool: toolName, error: all.loadErrors[0] }],
  };
  const matching = TOOL_EVENTS.has(event) ? matchHooks(all[event], toolName, args) : all[event];
  if (!matching.length) return none;
  if (!isSandboxSupportedPlatform()) return {
    ...none, blocked: guard, ...(guard ? { reason: 'PreToolUse hook failed closed: OS sandbox is unavailable on this platform.' } : {}),
    results: [{ event, tool: toolName, error: 'ISOLATION_UNAVAILABLE' }],
  };
  const target = !TOOL_EVENTS.has(event) ? '' : (toolName === 'repo.move' || toolName === 'repo.copy')
    ? `${String(args?.from || '')} -> ${String(args?.to || '')}`.trim()
    : toolTarget(toolName, args);
  const input = hookInput(event, task, toolName, args, extra);
  if (input === null) return { ...none, blocked: guard, ...(guard ? { reason: 'PreToolUse hook failed closed: this call is too large for a hook to check.' } : {}) };
  const results = [], notes = [];
  const outcome = (blocked, reason) => ({ blocked, ...(blocked ? { reason: reason.slice(0, 600) } : {}), context: notes.filter(Boolean).join('\n').slice(0, MAX_HOOK_CONTEXT_CHARS), results });
  for (const hook of matching) {
    let res;
    try {
      res = await runCommand(
        {
          workspace: task.workspace,
          workspaceMode: task.planMode ? 'live_ro' : task.workspaceMode,
          workspaceIdentity: task.workspaceIdentity,
          execution: { enabled: true, network: false, timeoutMs: hook.timeoutMs },
        },
        { command: hook.command, timeoutMs: hook.timeoutMs },
        {
          signal,
          input,
          extraEnv: {
            G0D_HOOK_EVENT: String(event),
            G0D_HOOK_TOOL: String(toolName),
            G0D_HOOK_TARGET: String(target).slice(0, 2048),
          }
        }
      );
    } catch (err) {
      results.push({ event, tool: toolName, target, command: hook.command, error: err.message });
      if (guard) return outcome(true, `${label} failed closed (${err.message || 'error'}).`);
      if (signal?.aborted) throw err;
      continue;
    }
    results.push({
      event, tool: toolName, target, command: hook.command, exitCode: res.exitCode,
      stdout: (res.stdout || '').slice(0, 2000), stderr: (res.stderr || '').slice(0, 2000), timedOut: Boolean(res.timedOut),
    });
    const answer = hookDecision(event, res);
    if (guard && (res.timedOut || res.cancelled || (res.exitCode !== 0 && res.exitCode !== 2) || answer.malformed)) {
      const detail = res.timedOut ? 'hook timed out' : res.cancelled ? 'hook cancelled' : answer.malformed ? 'hook answer was not valid JSON' : `hook exited ${res.exitCode ?? 'signal ' + (res.signal || 'unknown')}`;
      return outcome(true, `${label} failed closed (${detail})${res.stderr ? ': ' + res.stderr.trim().slice(0, 400) : '.'}`);
    }
    notes.push(answer.context);
    if (answer.block) {
      const reason = answer.reason || `${label} blocked ${toolName || 'this turn'}.`;
      // A finished tool call cannot be undone; its hook's objection becomes feedback.
      if (event === 'PostToolUse' || event === 'SessionStart') notes.push(reason);
      else return outcome(true, reason);
    }
  }
  return outcome(false, '');
}
