import { toolSucceeded } from './tool-outcome.mjs';
import { fitAttachmentExcerpts } from './attachment-limits.mjs';
import { isToolUnconditionallyDenied } from './permissions.mjs';
import { activeHistory } from './conversation-controls.mjs';
import { taskTools } from './broker.mjs';
import { learningContext } from './learning.mjs';
import { applyToolOverrides } from './prompt-transparency.mjs';
import { validateExecution, validateChecks } from './runner.mjs';
import { maskToolObservation, resolveContextByteLimit, TOOL_RESULT_CHAR_LIMIT } from './compaction.mjs';
import { selectProgressiveTools } from './tool-selection.mjs';
import { redactDiagnostics } from './privacy.mjs';
import { detectWorkspaceStack, extractProjectGuidance, reachedPaths, scrubPortableEvent } from './prompts.mjs';
export { scrubPortableEvent };

const modes = new Set(['adaptive', 'hybrid', 'switch_model', 'prompt_strategies', 'ask']);
const fault = (code, message) => Object.assign(new Error(message), { code });

export const defaultPolicy = {
  mode: 'adaptive',
  maxAttempts: 40,
  maxCalls: 5000,
  explicitMaxCalls: false,
  strategies: ['continue', 'decompose', 'reproduce-first', 'alternate-approach'],
  requestTimeoutMs: 600000,
  explicitRequestTimeout: false,
  maxNoProgressTurns: 6,
  returnToPrimary: true,
  stickyOnRefusal: true,
  learning: true,
  escalation: 'auto',
  autoContinue: true,
  maxContinuations: 24
};

export function effectiveTurnTimeoutMs(task, provider = null) {
  const base = Number.isInteger(task?.policy?.requestTimeoutMs) ? task.policy.requestTimeoutMs : defaultPolicy.requestTimeoutMs;
  // A saved owner limit is a ceiling, including legacy policies without an intent marker.
  if (Number.isInteger(task?.policy?.requestTimeoutMs) && task.policy.explicitRequestTimeout !== false) return base;
  if (base < 30000) return base;
  const isLocal = Boolean(provider && (provider.tier === 'local' || provider.kind === 'local' || /^(?:local|ollama):/.test(String(provider.id || ''))));
  if (isLocal) return Math.min(1800000, Math.max(base, 900000));
  const effort = normalizeEffort(task?.effort);
  if (effort === 'max') return Math.min(900000, Math.max(base, 600000));
  if (effort === 'high') return Math.min(900000, Math.max(base, 360000));
  return base;
}

export function normalizePolicy(patch = {}, previous = defaultPolicy) {
  const safePatch = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch : {};
  const policy = { ...defaultPolicy, ...previous, ...safePatch };
  if (typeof safePatch.explicitMaxCalls === 'boolean') {
    policy.explicitMaxCalls = safePatch.explicitMaxCalls;
  } else if (safePatch.maxCalls !== undefined) {
    policy.explicitMaxCalls = true;
  } else {
    policy.explicitMaxCalls = Boolean(previous?.explicitMaxCalls);
  }
  if (safePatch.explicitRequestTimeout !== undefined) {
    policy.explicitRequestTimeout = safePatch.explicitRequestTimeout;
  } else if (safePatch.requestTimeoutMs !== undefined) {
    policy.explicitRequestTimeout = true;
  } else {
    policy.explicitRequestTimeout = previous?.explicitRequestTimeout ?? Number.isInteger(previous?.requestTimeoutMs);
  }
  if (!modes.has(policy.mode)) throw fault('INVALID_POLICY', 'Unknown recovery mode.');
  for (const [key, min, max] of [['maxAttempts', 0, 250], ['maxCalls', 1, 100000], ['requestTimeoutMs', 10, 1800000], ['maxNoProgressTurns', 2, 60], ['maxContinuations', 0, 50]]) {
    if (!Number.isInteger(policy[key]) || policy[key] < min || policy[key] > max) {
      throw fault('INVALID_POLICY', `${key} must be an integer from ${min} to ${max}.`);
    }
  }
  if (policy.maxCostUsd === undefined || policy.maxCostUsd === '') policy.maxCostUsd = null;
  if (policy.maxCostUsd !== null && !(typeof policy.maxCostUsd === 'number' && policy.maxCostUsd >= 0.01 && policy.maxCostUsd <= 10000)) {
    throw fault('INVALID_POLICY', 'maxCostUsd must be from 0.01 to 10000, or null for no limit.');
  }
  if (!Array.isArray(policy.strategies) || policy.strategies.length > 20 || policy.strategies.some(value => typeof value !== 'string' || !value || value.length > 1000)) {
    throw fault('INVALID_POLICY', 'Strategies must be a bounded array of strings.');
  }
  for (const key of ['returnToPrimary', 'stickyOnRefusal', 'learning', 'autoContinue', 'explicitMaxCalls', 'explicitRequestTimeout']) {
    if (typeof policy[key] !== 'boolean') throw fault('INVALID_POLICY', `${key} must be a boolean.`);
  }
  if (!['auto', 'off'].includes(policy.escalation)) throw fault('INVALID_POLICY', 'escalation must be "auto" or "off".');
  return policy;
}

export function normalizeExecution(patch = {}, previous = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !['enabled', 'network', 'sshAgent', 'githubAccess', 'projectApi', 'fullAccess', 'timeoutMs'].includes(key))) {
    throw fault('INVALID_EXECUTION', 'Execution accepts enabled, network, sshAgent, githubAccess, projectApi, fullAccess and timeoutMs only.');
  }
  return validateExecution({ enabled: false, network: false, timeoutMs: 120000, ...previous, ...patch });
}

export function normalizeChecks(checks = []) {
  return validateChecks(checks);
}

export function normalizePersona(persona = 'plinian') {
  if (persona === 'sovereign') return 'plinian';
  if (persona === 'surgical') return 'focused';
  if (!['plinian', 'focused'].includes(persona)) throw fault('INVALID_PERSONA', 'Persona must be sovereign (plinian) or surgical (focused).');
  return persona;
}

export const EFFORT_LEVELS = Object.freeze(['fast', 'medium', 'high', 'max']);

export function normalizeEffort(effort = 'medium') {
  const raw = String(effort || 'medium').toLowerCase();
  const val = raw === 'low' ? 'fast' : raw;
  if (!EFFORT_LEVELS.includes(val)) throw fault('INVALID_EFFORT', 'Effort must be fast, medium, high, or max.');
  return val;
}

export const CONTEXT_MODES = Object.freeze(['clean', 'minimal', 'unified', 'full']);

export function normalizeContextMode(mode = 'unified') {
  const value = String(mode || 'unified').trim().toLowerCase();
  if (value === 'balanced') return 'unified';
  if (value === 'deep') return 'full';
  return CONTEXT_MODES.includes(value) ? value : 'unified';
}

export function extractFileWrites(text) {
  if (!text || typeof text !== 'string') return [];
  const fileMap = new Map();
  const add = (path, content, quoted = false) => {
    if (!path || typeof content !== 'string' || !content.trim()) return;
    const norm = path.replace(/^\.\//, '');
    if (!content.includes('\n') && content.includes('\\n')) {
      content = content.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    }
    fileMap.set(norm, { content, quoted });
  };
  const isContextEcho = obj => obj && (obj.ownerChecks || obj.ownerFollowups || obj.contextManifest || (obj.tools && obj.objective && obj.constraints));

  const segments = text.split(/```(\w*)\s*\n/);
  for (let i = 1; i < segments.length; i += 2) {
    const lang = segments[i];
    const raw = segments[i + 1];
    if (!raw) continue;
    const block = raw.split('\n```')[0]?.trim();
    if (!block) continue;

    if (block.startsWith('{') || block.startsWith('[')) {
      try {
        const obj = JSON.parse(block);
        if (isContextEcho(obj)) continue;
        if (obj?.path && typeof obj.content === 'string') { add(obj.path, obj.content); continue; }
        if (Array.isArray(obj?.files)) { for (const f of obj.files) if (f?.path && typeof f.content === 'string') add(f.path, f.content); continue; }
        if (Array.isArray(obj)) { for (const f of obj) if (f?.path && typeof f.content === 'string') add(f.path, f.content); continue; }
      } catch {}
      const pathMatch = block.match(/"path"\s*:\s*"([^"\n]+?)"/);
      if (pathMatch) {
        const cm = block.match(/"content"\s*:\s*"/);
        if (cm) {
          const start = cm.index + cm[0].length;
          const hashIdx = block.indexOf('"expectedHash"', start);
          const endRegion = hashIdx > start ? hashIdx : block.lastIndexOf('}');
          let end = endRegion - 1;
          while (end > start && block[end] !== '"') end--;
          if (end > start) add(pathMatch[1], block.slice(start, end));
        }
      }
      continue;
    }

    const preceding = segments.slice(0, i).join('');
    const fileHint = preceding.match(/(?:\/\/\s*(?:file|filename):\s*|`)([\w./-]+\.\w+)`?\s*$/);
    if (fileHint && (lang === 'js' || lang === 'mjs' || lang === 'javascript' || lang === 'ts' || lang === 'json' || lang === 'css' || lang === 'html' || lang === 'py' || lang === 'python' || lang === '')) {
      add(fileHint[1], block, true);
    }
  }
  return [...fileMap].map(([path, { content, quoted }]) => ({ path, content, ...(quoted ? { quoted } : {}) }));
}

export function formatTranscript({ task, events = [], operations = [], diffStat = '' } = {}) {
  if (!task) throw fault('INVALID_TASK', 'Task is required to format a transcript.');
  const lines = [];
  lines.push(`# ${task.title || 'Untitled Task'}`, '');
  lines.push('## Metadata', '');
  lines.push(`- **Task ID**: \`${task.id}\``);
  lines.push(`- **Status**: ${task.status}${task.completionKind ? ` (${task.completionKind})` : ''}`);
  lines.push(`- **Mode**: ${task.planMode ? 'Plan (read-only)' : 'Build'}`);
  lines.push(`- **Providers**: ${(task.providers || []).join(', ') || '(none)'} (active: \`${task.providerId || 'none'}\`)`);
  lines.push(`- **Source Path**: ${task.sourcePath ? `\`${task.sourcePath}\`` : '_(isolated workspace)_'}`);
  lines.push(`- **Calls / Recoveries**: ${task.calls ?? 0} / ${task.recoveries ?? 0}`);
  if (task.parentTaskId) {
    lines.push(`- **Forked From**: \`${task.parentTaskId}\`${task.forkedFromHash ? ` @ \`${task.forkedFromHash}\`` : ''}`);
  }
  lines.push(`- **Created**: ${task.createdAt || ''}`);
  lines.push(`- **Updated**: ${task.updatedAt || ''}`, '');

  lines.push('## Objective', '', task.objective || '', '');

  if (Array.isArray(task.followups) && task.followups.length) {
    lines.push('### Owner Follow-ups', '');
    for (const f of task.followups) {
      lines.push(`- **${f.createdAt || ''}** (v${f.contractVersion ?? ''}): ${f.message || ''}`);
    }
    lines.push('');
  }

  if (Array.isArray(task.todos) && task.todos.length) {
    lines.push('## Todo Checklist', '');
    for (const item of task.todos) {
      const box = item.status === 'done' ? '[x]' : item.status === 'in_progress' ? '[~]' : '[ ]';
      lines.push(`- ${box} \`${item.id}\` ${item.text}`);
    }
    lines.push('');
  }

  lines.push('## Conversation & Tool Timeline', '');
  const opsById = new Map((operations || []).map(op => [op.id, op]));
  let timelineEntries = 0;
  for (const event of events || []) {
    const time = event.time ? `\`${event.time}\`` : '';
    const d = event.data || {};
    if (event.type === 'user.message') {
      timelineEntries++;
      lines.push(`### [User] ${time}`, '', d.message || '', '');
    } else if (event.type === 'model.response') {
      const resp = d.response || {};
      if (resp.type === 'message' && resp.text) {
        timelineEntries++;
        lines.push(`### [Assistant · ${d.providerId || ''}] ${time}`, '', resp.text.slice(0, 4000), '');
      } else if (resp.type === 'tool' && Array.isArray(resp.calls)) {
        timelineEntries++;
        const summary = resp.calls.map(c => `\`${c.name}\``).join(', ');
        lines.push(`- ${time} **Assistant** (\`${d.providerId || ''}\`) called: ${summary}`);
      } else if (resp.type === 'error') {
        timelineEntries++;
        lines.push(`- ${time} **Provider Error** (\`${d.providerId || ''}\`): ${resp.code || ''} ${resp.message || ''}`);
      }
    } else if (event.type === 'tool.completed') {
      timelineEntries++;
      const op = opsById.get(d.operationId);
      const res = d.result;
      const ok = toolSucceeded(d);
      const detail = !ok
        ? `ERROR \`${res?.error?.code || 'TOOL_ERROR'}\`: ${String(res?.error?.message || '').slice(0, 300)}`
        : res?.path ? `path=\`${res.path}\`` : res?.summary ? String(res.summary).slice(0, 200) : 'ok';
      const argHint = op?.args?.path ? ` \`${op.args.path}\`` : op?.args?.command ? ` \`${String(op.args.command).slice(0, 120)}\`` : '';
      lines.push(`- ${time} **Tool** \`${d.name || ''}\`${argHint}: ${detail}`);
    } else if (event.type === 'permission.requested') {
      timelineEntries++;
      lines.push(`- ${time} **Approval Requested**: \`${d.tool || ''}\` ${d.target ? `(\`${String(d.target).slice(0, 120)}\`)` : ''} — ${d.reason || 'paused for owner approval'}`);
    } else if (event.type === 'permission.resolved') {
      timelineEntries++;
      lines.push(`- ${time} **Approval Resolved**: \`${d.tool || ''}\` -> **${d.decision || ''}**`);
    } else if (event.type === 'permission.denied') {
      timelineEntries++;
      lines.push(`- ${time} **Permission Denied**: \`${d.tool || ''}\` ${d.target ? `(\`${String(d.target).slice(0, 120)}\`)` : ''} — ${d.reason || ''}`);
    } else if (event.type === 'runtime.doom_loop') {
      timelineEntries++;
      lines.push(`- ${time} **Doom-Loop Guard**: intercepted repeated call to \`${d.tool || ''}\``);
    } else if (event.type === 'model.switched') {
      timelineEntries++;
      lines.push(`- ${time} **Model Switched**: \`${d.from || ''}\` -> \`${d.to || ''}\` (${d.reason || ''})`);
    } else if (event.type === 'git.checkpoint') {
      timelineEntries++;
      lines.push(`- ${time} **Git Checkpoint**: \`${d.hash || ''}\` ${d.message || ''}`);
    } else if (event.type === 'task.rewound') {
      timelineEntries++;
      lines.push(`- ${time} **Rewound**: \`${d.fromHash || ''}\` -> \`${d.toHash || ''}\` (${d.summary || ''})`);
    } else if (event.type === 'task.forked') {
      timelineEntries++;
      lines.push(`- ${time} **Forked** from \`${d.parentTaskId || ''}\` (${d.parentTitle || ''})`);
    } else if (event.type === 'evaluation.completed') {
      timelineEntries++;
      lines.push(`- ${time} **Evaluation**: status=\`${d.status || 'unknown'}\` (${Array.isArray(d.checks) ? d.checks.length : 0} checks)`);
    }
  }
  if (!timelineEntries) lines.push('_No recorded timeline events._');
  lines.push('');

  if (task.verification?.checks?.length) {
    lines.push('## Verification & Checks', '');
    lines.push(`- **Overall Status**: \`${task.verification.status}\``);
    for (const check of task.verification.checks) {
      lines.push(`- **${check.name}**: \`${check.status}\`${check.detail ? ` — ${String(check.detail).slice(0, 300)}` : ''}`);
    }
    lines.push('');
  }

  if (typeof diffStat === 'string' && diffStat.trim()) {
    lines.push('## Workspace Diff Stat', '', '```', diffStat.trim(), '```', '');
  }

  return redactDiagnostics(lines.join('\n'));
}

function shorterPage(page, limit) {
  const text = page.content, start = page.offset;
  const room = limit - JSON.stringify({ ...page, content: '', nextOffset: start + text.length, truncated: true }).length;
  let low = 0, high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(text.slice(0, middle)).length - 2 <= room) low = middle; else high = middle - 1;
  }
  const lineEnd = text.lastIndexOf('\n', low - 1) + 1;
  let end = lineEnd > low / 2 ? lineEnd : low;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] || '')) end -= 1;
  const content = text.slice(0, end), wholeLines = content.split('\n').length - 1;
  return {
    ...page, content, nextOffset: start + end, truncated: true,
    ...(Number.isInteger(page.startLine) ? { endLine: page.startLine + Math.max(0, content.endsWith('\n') ? wholeLines - 1 : wholeLines) } : {}),
  };
}

// The model is told to leave expectedHash out, so 64 characters for every file only crowd out other files.
const LISTS = { 'repo.list': 'files', 'repo.glob': 'files', 'repo.search': 'matches' };
function withoutHashes(name, result) {
  const key = LISTS[name];
  return key && Array.isArray(result?.[key]) ? { ...result, [key]: result[key].map(({ sha256: _hash, ...item }) => item) } : result;
}

export function compactToolResultObject(toolName, result, charLimit = TOOL_RESULT_CHAR_LIMIT) {
  const limit = Number.isInteger(charLimit) && charLimit > 0 ? charLimit : TOOL_RESULT_CHAR_LIMIT;
  const raw = JSON.stringify(result);
  if (raw.length <= limit) return null;
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return '[tool result truncated from ' + raw.length + ' chars]';
  }
  const clone = { ...result };
  // Preserve interactive browser refs, URL, title, and consoleErrors while trimming verbose page text first.
  if (toolName && toolName.startsWith('browser.')) {
    if (typeof clone.text === 'string' && clone.text.length > 2600) {
      clone.text = clone.text.slice(0, 2200) + `\n[…truncated ${clone.text.length} chars…]\n` + clone.text.slice(-300);
      clone.truncated = true;
    }
    if (Array.isArray(clone.elements) && clone.elements.length > 45) {
      clone.elementCount = Math.max(clone.elementCount || 0, clone.elements.length);
      clone.elementsTruncated = true;
      clone.elements = clone.elements.slice(0, 45);
    }
    if (Array.isArray(clone.consoleErrors) && clone.consoleErrors.length > 15) {
      clone.consoleErrors = clone.consoleErrors.slice(-15);
    }
    if (JSON.stringify(clone).length <= limit) return clone;
  }
  // A page of a longer text keeps one continuous piece from its start, and says where the next one begins.
  // Cutting out the middle hid part of the file for good: the next page starts after the gap.
  if (typeof clone.content === 'string' && Number.isInteger(clone.offset)) return shorterPage(clone, limit);
  // Structured truncation for process.run, browser.eval, git.diff, etc.
  const strCap = Math.max(3200, Math.floor(limit * 0.65));
  const headCap = Math.floor(strCap * 0.8);
  const tailCap = Math.max(400, strCap - headCap - 40);
  for (const key of ['content', 'stdout', 'stderr', 'text', 'result', 'diff', 'log']) {
    if (typeof clone[key] === 'string' && clone[key].length > strCap) {
      clone[key] = clone[key].slice(0, headCap) + `\n[…${clone[key].length - headCap - tailCap} chars left out here…]\n` + clone[key].slice(-tailCap);
      clone.truncated = true;
    }
  }
  if (Array.isArray(clone.elements) && clone.elements.length > 30) {
    clone.elementCount = Math.max(clone.elementCount || 0, clone.elements.length);
    clone.elementsTruncated = true;
    clone.elements = clone.elements.slice(0, 30);
  }
  if (Array.isArray(clone.matches) && clone.matches.length > 40) clone.matches = clone.matches.slice(0, 40);
  if (Array.isArray(clone.results) && clone.results.length > 10) clone.results = clone.results.slice(0, 10);
  if (toolName?.startsWith('browser.') && Array.isArray(clone.elements)) {
    // Keep refs and outcome metadata structured even when individual controls
    // have long labels/options. Account for the actual serialized budget.
    const elementCount = Math.max(clone.elementCount || 0, clone.elements.length);
    let used = JSON.stringify({ ...clone, elements: [], elementCount, elementsTruncated: true }).length;
    const bounded = [];
    for (const element of clone.elements) {
      const cost = JSON.stringify(element).length + (bounded.length ? 1 : 0);
      if (used + cost > limit) break;
      bounded.push(element); used += cost;
    }
    if (bounded.length < clone.elements.length) {
      clone.elementCount = elementCount;
      clone.elementsTruncated = true;
      clone.elements = bounded;
    }
  }
  if (JSON.stringify(clone).length <= limit) return clone;
  // Budget-aware trimming for structured list tools (repo.list, repo.glob, repo.search, repo.symbols, mcp.list)
  // so oversized lists preserve partial items instead of being wiped out to a placeholder string.
  for (const arrKey of ['overview', 'files', 'matches', 'results', 'symbols', 'references', 'servers', 'toolSchemas']) {
    if (!Array.isArray(clone[arrKey]) || !clone[arrKey].length) continue;
    const totalCount = clone[arrKey].length;
    let used = JSON.stringify({ ...clone, [arrKey]: [], truncated: true, [`${arrKey}Total`]: totalCount }).length;
    const bounded = [];
    for (const item of clone[arrKey]) {
      const cost = JSON.stringify(item).length + (bounded.length ? 1 : 0);
      if (used + cost > limit) break;
      bounded.push(item);
      used += cost;
    }
    if (bounded.length < totalCount) {
      clone[arrKey] = bounded;
      clone[`${arrKey}Total`] = totalCount;
      clone.truncated = true;
    }
    if (JSON.stringify(clone).length <= limit) return clone;
  }
  if (JSON.stringify(clone).length <= limit) return clone;
  return '[tool result truncated from ' + raw.length + ' chars]';
}

function compactNestedArgValue(v, maxArgStr, depth = 0) {
  if (typeof v === 'string') {
    return v.length > maxArgStr ? `${v.slice(0, Math.floor(maxArgStr * 0.7))}…[${v.length} chars]` : v;
  }
  if (depth >= 4 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const cap = Math.min(v.length, 30);
    const out = v.slice(0, cap).map(item => compactNestedArgValue(item, Math.max(256, Math.floor(maxArgStr * 0.5)), depth + 1));
    if (v.length > cap) out.push(`…[${v.length - cap} more items]`);
    return out;
  }
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = compactNestedArgValue(val, maxArgStr, depth + 1);
  }
  return out;
}

function compactToolCallsForHistory(calls, maxArgStr = 1024) {
  if (!Array.isArray(calls)) return undefined;
  return calls.map(c => {
    const rawArgs = c?.args && typeof c.args === 'object' ? c.args : {};
    const compactArgs = compactNestedArgValue(rawArgs, maxArgStr, 0);
    return {
      id: c.id,
      name: c.name,
      args: compactArgs,
      ...(c.extra_content ? { extra_content: c.extra_content } : {}),
      ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
    };
  });
}

// Follow-ups such as "make paragraph 20 funnier" need the model's own reply in full. Only replies
// that would take more than a fifth of the model's room are shortened, and remarks next to tool calls.
// Counted in bytes, because an event over 36 KiB is left out completely.
const REPLY_BYTES = 4096;
export const replyByteLimit = (provider, room = Infinity) => Math.min(30 * 1024, Math.max(REPLY_BYTES, Math.floor(Math.min(room, resolveContextByteLimit(provider)) / 5)));

function shorterReply(text, limit) {
  const bytes = Buffer.byteLength(JSON.stringify(text));
  if (bytes <= limit) return text;
  for (let share = limit / bytes; ; share *= 0.9) {
    const head = Math.floor(text.length * share * 0.65), tail = Math.floor(text.length * share * 0.3);
    const short = `${text.slice(0, head)}\n[…${text.length - head - tail} chars left out here…]\n${text.slice(text.length - tail)}`.toWellFormed();
    if (Buffer.byteLength(JSON.stringify(short)) <= limit || head < 200) return short;
  }
}

const FAILED_TRY = /^(?:recovery\.|routing\.|provider\.retry$|model\.request$)/;

/**
 * Each failed try adds a few kilobytes of notes about itself. When the next try fails as well, and nothing else happened
 * in between, the older notes say nothing new, so only the last ones stay. Without this a run of failures makes every
 * request larger, which is the wrong direction when the model or its server already has trouble.
 */
function withoutRepeatedFailures(events) {
  const drop = new Set();
  let tries = [];
  for (const event of events) {
    if (!FAILED_TRY.test(event.type)) { tries = []; continue; }
    if (event.type === 'recovery.started') {
      const earlier = tries.findIndex(item => item.type === 'recovery.started');
      if (earlier >= 0) for (const item of tries.splice(0)) drop.add(item);
    }
    tries.push(event);
  }
  return drop.size ? events.filter(event => !drop.has(event)) : events;
}

export function compactEvent(event, tier, replyBytes = REPLY_BYTES) {
  if (!event.data || typeof event.data !== 'object') return event;
  // Never leak private/synthetic reasoning or partialThinking blocks into portable model context.
  event = scrubPortableEvent(event);
  // Never leak abandoned/truncated refusal text into fallback model context via recovery/switch metadata.
  if (event.type === 'recovery.started') {
    const inc = event.data.incident;
    const isRefusal = inc?.code === 'CONTENT_RESTRICTION' || inc?.kind === 'refusal'
      || event.data.diagnosis === 'content_restriction' || event.data.diagnosis === 'refusal'
      || event.data.triggerCode === 'CONTENT_RESTRICTION';
    if (isRefusal) {
      const nextData = { ...event.data };
      if (inc && typeof inc === 'object') {
        nextData.incident = { ...inc, message: 'Previous model declined the request; retrying cleanly on an alternate route.' };
      }
      if (typeof nextData.message === 'string') {
        nextData.message = 'Previous model declined the request; retrying cleanly on an alternate route.';
      }
      if (typeof nextData.triggerDetail === 'string') {
        nextData.triggerDetail = 'Previous model declined the request; retrying cleanly on an alternate route.';
      }
      event = { ...event, data: nextData };
    }
  } else if (event.type === 'model.switched') {
    const isRefusal = event.data.reason === 'CONTENT_RESTRICTION' || event.data.code === 'CONTENT_RESTRICTION'
      || event.data.diagnosis === 'content_restriction' || event.data.diagnosis === 'refusal';
    if (isRefusal && typeof event.data.reasonDetail === 'string') {
      event = { ...event, data: { ...event.data, reasonDetail: 'Previous model declined the request; switched to a fresh model.' } };
    }
  }
  // Tier 1: Observation Masking — keep high-signal audit stubs (path, command, query, hash, exitCode, error) instead of bare {name, ok}
  if (tier >= 1) {
    if (event.type === 'tool.completed') return maskToolObservation(event);
    if (event.type === 'model.response') {
      const resp = event.data.response || {};
      const preservedCalls = resp.type === 'tool' && Array.isArray(resp.calls) && resp.calls.length
        ? compactToolCallsForHistory(resp.calls, 512)
        : undefined;
      let preservedText;
      if (typeof resp.text === 'string' && resp.text.trim()) {
        const raw = resp.text;
        preservedText = raw.length > 1200
          ? raw.slice(0, 850) + `\n[…compacted ${raw.length} chars…]\n` + raw.slice(-300)
          : raw;
      }
      return {
        ...event,
        data: {
          providerId: event.data.providerId,
          type: resp.type,
          ...(event.data.superseded ? { superseded: true } : {}),
          response: {
            type: resp.type,
            ...(preservedText !== undefined ? { text: preservedText } : {}),
            ...(resp.finish ? { finish: resp.finish } : {}),
            ...(preservedCalls ? { calls: preservedCalls } : {}),
          },
          _compacted: 'tier1',
        },
      };
    }
    if (event.type === 'model.request') return { ...event, data: { providerId: event.data.providerId, call: event.data.call, strategy: event.data.strategy, _compacted: 'tier1' } };
  }
  // Tier 0: preserve structured tool fields (browser refs, web content, file hashes, stdout) before truncating
  if (tier >= 0 && event.type === 'tool.completed' && event.data.result) {
    const result = event.data.result;
    if (typeof result === 'string') {
      if (result.length > 6144) {
        const truncated = result.slice(0, 3072) + '\n[…truncated ' + result.length + ' chars…]\n' + result.slice(-1024);
        return { ...event, data: { ...event.data, result: truncated, _compacted: 'tier0' } };
      }
    } else {
      const tierLimit = tier === 0 ? Math.max(TOOL_RESULT_CHAR_LIMIT, 28 * 1024) : TOOL_RESULT_CHAR_LIMIT;
      const shown = withoutHashes(event.data.name, result);
      const compacted = compactToolResultObject(event.data.name, shown, tierLimit);
      if (compacted !== null) {
        return { ...event, data: { ...event.data, result: compacted, _compacted: 'tier0' } };
      }
      if (shown !== result) return { ...event, data: { ...event.data, result: shown } };
    }
  }
  // Tier 0: truncate large model response text
  if (tier >= 0 && event.type === 'model.response' && event.data.response?.text) {
    const { text, type } = event.data.response;
    const short = type !== 'tool' ? shorterReply(text, replyBytes) : text.length > REPLY_BYTES ? shorterReply(text, REPLY_BYTES / 2) : text;
    if (short !== text) return { ...event, data: { ...event.data, response: { ...event.data.response, text: short }, _compacted: 'tier0' } };
  }
  return event;
}

export function extractFileMentions(texts = [], files = []) {
  const pathSet = new Set((Array.isArray(files) ? files : []).map(file => typeof file === 'string' ? file : file?.path).filter(Boolean));
  if (!pathSet.size) return [];
  const found = [];
  const seen = new Set();
  const pattern = /(?:^|[\s([{"'`,;])@([A-Za-z0-9._/@+\[\]$~-]+)/g;
  for (const raw of Array.isArray(texts) ? texts : []) {
    if (typeof raw !== 'string' || !raw.includes('@')) continue;
    for (const match of raw.matchAll(pattern)) {
      const candidate = match[1].replace(/[.,:;!?)\]}'"]+$/, '').replace(/^\.\//, '');
      if (candidate && pathSet.has(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        found.push(candidate);
      }
    }
  }
  return found;
}

// Carry short, explicit changes from folded owner text as historical evidence.
// Derive these from the current branch so rewinds never leave stale pins behind.
function foldedOwnerUpdates(followups, kept) {
  const visible = new Set(kept);
  const updates = new Map();
  for (const item of followups) {
    if (item?.source && item.source !== 'owner' && item.source !== 'user') continue;
    const text = String(item?.message || '').slice(0, 1024).split(/```|<attached_file\b/i, 1)[0];
    const lines = text.split(/(?<=[.!?])\s+|[\r\n]+/);
    if (text.length === 1024) lines.pop(); // Avoid quoting a partial decision.
    for (const line of lines) {
      const sentence = line.trim();
      if (sentence.length > 200 || sentence.endsWith('?')) continue;
      const change = sentence.match(/^(?:please\s+)?(?:replace|change|set|switch|update|rename) (?:the )?(.{1,64}?) (?:with|to) .+/i)
        || sentence.match(/^(?:the )?(.{1,64}?) is now .+/i);
      if (!change && !/^(?:correction:|remember |record )/i.test(sentence)) continue;
      const key = (change?.[1] || sentence).toLowerCase();
      updates.delete(key);
      if (!visible.has(item)) updates.set(key, sentence);
    }
  }
  return [...updates.values()].slice(-6);
}

/** Single-owner follow-up retention: returns follow-ups surviving compaction watermark. */
export function retainFollowupsForContext(task, history = []) {
  const anchors = new Map();
  for (const event of history || []) {
    if (!event) continue;
    if (event.type === 'user.message' && event.data?.id) anchors.set(event.data.id, event.seq);
    if (event.type === 'user.messages.applied' && Array.isArray(event.data?.ids)) {
      for (const id of event.data.ids) anchors.set(id, event.seq);
    }
    if (event.type === 'conversation.rewound' && event.data?.messageId) anchors.set(event.data.messageId, event.seq);
  }
  const compactedBeforeSeq = Number(task?.workingSummary?.compactedBeforeSeq || 0);
  const allFollowups = Array.isArray(task?.followups) ? task.followups : [];
  // Preserve the latest owner correction even after many scheduled turns.
  const owner = allFollowups.findLast(f => f?.source !== 'autopilot' && f?.source !== 'import');
  const activeFollowups = compactedBeforeSeq > 0
    ? allFollowups.filter((item, idx) => {
        if (item === owner) return true;
        const seq = anchors.get(item.id);
        if (Number.isInteger(seq)) return seq > compactedBeforeSeq;
        return item.source !== 'import' && idx >= allFollowups.length - 4;
      })
    : allFollowups;
  if (!activeFollowups.length) activeFollowups.push(...allFollowups.slice(-2));
  return { anchors, followups: activeFollowups };
}

/** Byte-bounded observable context with dynamic model-window scaling and watermark folding. */
/** About what the fixed instructions take, sent beside the context. */
const SYSTEM_PROMPT_BYTES = 12 * 1024;

/** The start of a long file or command result, for a model with no room for all of it. Null when it has no text to shorten. */
function shortenResult(event, room) {
  const size = value => Buffer.byteLength(JSON.stringify(value));
  const result = event?.data?.result;
  const key = ['content', 'stdout', 'text'].find(name => typeof result?.[name] === 'string' && result[name].length > 1000);
  if (!key) return null;
  const keep = result[key].length - (size(event) - room) * 1.1 - 300;
  if (keep < 600) return null;
  return { ...event, data: { ...event.data, result: { ...result, [key]: `${result[key].slice(0, Math.floor(keep))}\n[Cut here: this model has room for only ${Math.floor(keep)} of ${result[key].length} characters. Read the next part with a start line or offset.]` } } };
}

export function buildContext({ task, history, files, snapshotHash, learning, memories = [], unifiedContext = null, transparency = null, provider = null, byteLimit = resolveContextByteLimit(provider, task), totalHistoryCount = history.length, hasEnabledMcpServers = true, permissionRules = task.permissionRules, allowChatRecall = true, projectConnections = [], conclaveOrchestrator = null }) {
  history = activeHistory(task, history);
  const compactedBeforeSeq = Number.isInteger(task?.workingSummary?.compactedBeforeSeq) && task.workingSummary.compactedBeforeSeq > 0
    ? task.workingSummary.compactedBeforeSeq
    : 0;
  const size = value => Buffer.byteLength(JSON.stringify(value));
  const visibleHistory = history.filter(event => !['user.message.queued', 'user.message.removed'].includes(event.type));
  const projected = { ...task };
  // This UI/recovery projection is not sent by taskContextData(). Its cached file
  // observations must not consume model context or force unnecessary compaction.
  delete projected.completionLedger;
  let foldedFollowupCount = 0;
  if (compactedBeforeSeq > 0 && Array.isArray(projected.followups) && projected.followups.length) {
    const originalCount = projected.followups.length;
    const { followups: kept } = retainFollowupsForContext(task, visibleHistory);
    foldedFollowupCount = Math.max(0, originalCount - kept.length);
    projected.followups = kept;
    if (foldedFollowupCount) {
      const ownerUpdates = foldedOwnerUpdates(task.followups, kept);
      if (ownerUpdates.length) projected.workingSummary = { ...task.workingSummary, ownerUpdates };
    }
  }
  if (!task.fixtureId && Array.isArray(projected.followups) && projected.followups.length > 6 && projected.followups.some(f => f?.source === 'import')) {
    const importBudget = Math.floor(byteLimit * 0.45);
    if (size(projected.followups) > importBudget) {
      const trimmed = [...projected.followups];
      while (trimmed.length > 6 && size(trimmed) > importBudget) {
        const importIdx = trimmed.findIndex(f => f?.source === 'import');
        if (importIdx < 0) break;
        trimmed.splice(importIdx, 1);
        foldedFollowupCount += 1;
      }
      projected.followups = trimmed;
    }
  }
  const taskAttachments = Array.isArray(projected.attachments) && projected.attachments.length ? projected.attachments : null;
  delete projected.attachments;
  delete projected.initialSnapshot; delete projected.failures; delete projected.routeFailures;
  delete projected.verification; delete projected.lastIncident;
  delete projected.importManifest;
  delete projected.routing;
  delete projected.providerNotBefore;
  delete projected.pendingMessages;
  delete projected.deferredMessages;
  delete projected.historyExclusions;
  delete projected.approvedOnceCall;
  delete projected.recentToolCalls;
  const isRefusalIncident = task.lastIncident && (
    task.lastIncident.code === 'CONTENT_RESTRICTION'
    || task.lastIncident.kind === 'refusal'
    || task.lastIncident.diagnosis === 'content_restriction'
    || task.lastIncident.diagnosis === 'refusal'
  );
  projected.recoverySummary = task.lastIncident ? {
    code: task.lastIncident.code, diagnosis: task.lastIncident.diagnosis,
    message: isRefusalIncident
      ? 'Previous model declined the request; switched to a fresh model.'
      : String(task.lastIncident.message || '').slice(0, 1000),
    failingChecks: (task.lastIncident.checks || []).filter(check => check.status !== 'pass').slice(0, 5)
      .map(check => ({ name: String(check.name || '').slice(0, 150), detail: String(check.detail || '').slice(0, 300) })),
    attemptsUsed: task.recoveries, attemptsRemaining: Math.max(0, task.policy.maxAttempts - task.recoveries)
  } : null;
  if (task.lastIncident?.code === 'ARTIFACT_MISMATCH' && (task.verification?.status !== 'fail'
    || task.verification.snapshotHash !== snapshotHash || task.verification.contractVersion !== task.contractVersion)) {
    projected.recoverySummary = null;
  }
  if (task.routing?.overseerGuidance) {
    projected.overseerGuidance = String(task.routing.overseerGuidance).slice(0, 800);
  }
  if (task.routing?.metacognition?.compiledBrief && !task.fixtureId) {
    projected.metacognitionBrief = String(task.routing.metacognition.compiledBrief).slice(0, 2400);
  }
  projected.execution = normalizeExecution({}, task.execution);
  if (projectConnections.length) {
    projected.projectConnections = projectConnections.map(c => {
      const prefix = c.name.toUpperCase();
      return {
        connection: c.name,
        label: c.label,
        ready: Boolean(task.execution?.network),
        granted: Boolean(c.granted),
        usage: task.execution?.network
          ? `Pass connection: "${c.name}" to process.run or process.start; read ${prefix}_BASE_URL and ${prefix}_API_KEY from env (temporary loopback proxy, POST /chat/completions). Never ask the owner to paste an API key or edit .env.`
          : `Saved in Godmode, but Shell command network is off in this chat. Ask the owner to enable Shell network in Privacy — NEVER ask them to paste an API key or edit .env.`,
      };
    });
  }
  projected.persona = normalizePersona(task.persona);
  if (conclaveOrchestrator?.enabled && conclaveOrchestrator.manifest) {
    projected.conclaveOrchestrator = {
      enabled: true,
      doctrine: conclaveOrchestrator.doctrine || '',
      manifest: conclaveOrchestrator.manifest || '',
    };
  }
  projected.initialSnapshotHash = task.initialSnapshot?.snapshotHash;
  projected.verificationSummary = task.verification ? { status: task.verification.status, snapshotHash: task.verification.snapshotHash } : null;
  // Include periodic probe progress so the model knows which probes pass/fail mid-task.
  const probeProgress = task.routing?.probeProgress;
  if (probeProgress && probeProgress.total > 0) {
    projected.probeProgress = {
      passed: probeProgress.passed, total: probeProgress.total, atCall: probeProgress.call,
      failing: (probeProgress.failing || []).slice(0, 12),
      highWater: probeProgress.highWater || null, rolledBack: probeProgress.rolledBack || false,
      plateauCount: task.routing?.plateauCount || 0
    };
  }
  const manifest = {
    byteLimit,
    bytes: 0,
    utilizationPct: 0,
    ...(compactedBeforeSeq ? { compactedBeforeSeq, compactedEventCount: 0 } : {}),
    ...(foldedFollowupCount ? { foldedFollowupCount } : {}),
    mandatory: ['objective', 'constraints', 'owner follow-ups', 'current task identity'],
    includedFiles: [],
    omittedFiles: [],
    includedEventIds: [],
    omittedEventCount: totalHistoryCount,
    notes: [
      compactedBeforeSeq
        ? `Events through seq ${compactedBeforeSeq} were replaced by workingSummary.`
        : 'Files that are listed without content can be opened when you need them.',
      ...(projectConnections.length
        ? [task.execution?.network
          ? `Saved project API connections available (${projectConnections.map(c => c.name).join(', ')}): pass connection to process.run or process.start and use <PROVIDER>_BASE_URL + <PROVIDER>_API_KEY from env. Never ask the owner for an API key in chat or .env.`
          : `Saved project API connections exist in Godmode (${projectConnections.map(c => c.label).join(', ')}), but Shell network is currently off. If API access is needed, ask the owner to enable Shell network in Privacy — never ask for an API key in chat or .env.`]
        : [])
    ]
  };
  if (task.importManifest) {
    const imported = task.importManifest;
    manifest.import = {
      sourceSnapshotHash: imported.snapshotHash,
      copiedFileCount: imported.files?.length || 0,
      copiedBytes: imported.totalBytes,
      omittedCount: imported.omitted?.length || 0,
      omittedByFolder: Object.entries((imported.omitted || []).reduce((counts, item) => {
        const folder = item.path.includes('/') ? item.path.split('/')[0].slice(0,80) + '/' : './';
        counts[folder] = (counts[folder] || 0) + 1;
        return counts;
      }, Object.create(null))).sort((a,b) => b[1]-a[1]).slice(0,20),
      note: 'Excluded original files are unknown and unavailable through the copied-workspace tools. The owner can inspect the full import manifest saved on the task.'
    };
  }
  const effort = normalizeEffort(task.effort);
  const contextMode = normalizeContextMode(task?.contextMode);
  const isCleanSlate = contextMode === 'clean';
  const rawAdvertisedTools = taskTools(task)
    .filter(tool => allowChatRecall || tool.name !== 'memory.recall_chats')
    .filter(t => !isToolUnconditionallyDenied(permissionRules, t.name))
    .filter(t => hasEnabledMcpServers || (t.name !== 'mcp.list' && t.name !== 'mcp.call'))
    .filter(t => !isCleanSlate || !t.name.startsWith('memory.'))
    .filter(t => contextMode !== 'minimal' || t.name !== 'memory.recall_chats')
    .filter(t => !(effort === 'fast' && task.workspaceKind === 'conversation' && !task.sourcePath && (t.name === 'task.todo' || t.name === 'agent.spawn' || t.name === 'agent.message' || t.name === 'agent.wait' || t.name === 'agent.adopt')))
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  // A command-specific exception can keep the shell visible under a default deny.
  // Never expose rule patterns or hashes. Execution still checks the actual arguments.
  const shell = rawAdvertisedTools.find(tool => tool.name === 'process.run');
  if (shell && Array.isArray(permissionRules) &&
      isToolUnconditionallyDenied(permissionRules.filter(rule => !rule?.pattern && rule?.argsHash === undefined), shell.name)) {
    shell.description = 'Run a shell command from the short list the user allowed. Run each requested check verbatim in its own call, and add no other commands. Check anything else by reading files. Read exitCode: anything but 0 means the command failed.';
  }
  for (const shellTool of rawAdvertisedTools.filter(tool => tool.name === 'process.run' || tool.name === 'process.start')) {
    const properties = { ...shellTool.parameters.properties };
    if (projectConnections.length && task.execution?.network) {
      properties.connection = { type: 'string', enum: projectConnections.map(c => c.name) };
      const names = projectConnections.map(c => `${c.name} (${c.granted ? 'approved' : 'ask owner'})`).join(', ');
      shellTool.description += ` For project API requests only, set connection to ${names}. First use asks permission for this chat. Use the chosen provider's uppercase prefix (VENICE or OPENROUTER) with _BASE_URL and _API_KEY from the command environment for non-streaming POST /chat/completions. Both values are temporary. Never print, save or forward credentials.`;
    } else {
      delete properties.connection;
      if (projectConnections.length) shellTool.description += ` Saved project connections: ${projectConnections.map(c => c.label).join(', ')}. If the owner requests one, ask them to enable Shell command network in Privacy first. Never ask for an API key in chat.`;
    }
    shellTool.parameters = { ...shellTool.parameters, properties };
  }
  const effectiveTransparency = !task.fixtureId ? transparency : null;
  // On small windows avoid paying for a second copy of the action schema.
  // Individual actions remain available, including explicit uploads.
  if (byteLimit < 40 * 1024) {
    const act = rawAdvertisedTools.find(t => t.name === 'browser.act');
    if (act) {
      const { steps, action, ...rest } = act.parameters.properties;
      if (byteLimit <= 32 * 1024) {
        // Keep the small-model contract simple. Point or use a ref for ordinary actions.
        for (const key of ['role','name','toRef','toSelector','toX','toY','paths']) delete rest[key];
      }
      act.parameters = { ...act.parameters, properties: { ...rest, action: { ...action, enum: action.enum.filter(a => a !== 'batch' && (byteLimit > 32 * 1024 || !['drag','upload'].includes(a))) } } };
      act.description = 'Interact with one browser target by ref, selector or coordinates.';
    }
  }
  const advertisedTools = applyToolOverrides(rawAdvertisedTools, effectiveTransparency);
  // Prioritize @path/to/file references from objective & owner follow-ups so they
  // are never dropped in favor of opportunistic files on large repos.
  const prioritizedPaths = extractFileMentions([task.objective, ...(task.followups || []).map(f => f?.message)], files);
  const prioritizedSet = new Set(prioritizedPaths);
  if (prioritizedPaths.length) manifest.prioritizedFiles = prioritizedPaths;
  // For large repos (>150 files), keep context.files bounded to prioritized + top 120 index entries
  // and summarize the remaining directory tree in manifest so 1,000–2,500-file repos never hit Turn-1 CONTEXT_LIMIT.
  const isLargeFileTree = files.length > 150;
  let indexedSourceFiles = files;
  if (isLargeFileTree) {
    const dirCounts = new Map();
    for (const f of files) {
      const slash = f.path.indexOf('/');
      const dirKey = slash >= 0 ? f.path.slice(0, slash + 1) : './';
      dirCounts.set(dirKey, (dirCounts.get(dirKey) || 0) + 1);
    }
    manifest.totalWorkspaceFiles = files.length;
    manifest.directorySummary = Object.fromEntries([...dirCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 32));
    const prioFiles = files.filter(f => prioritizedSet.has(f.path));
    const remainingCap = Math.max(40, 120 - prioFiles.length);
    const nonPrioFiles = files.filter(f => !prioritizedSet.has(f.path)).slice(0, remainingCap);
    indexedSourceFiles = [...prioFiles, ...nonPrioFiles];
    manifest.unindexedFileCount = Math.max(0, files.length - indexedSourceFiles.length);
  }
  // Keep transparency metadata off `context` until after byte-budgeting since taskContextData() never serializes it.
  const context = {
    task: projected,
    history: [],
    files: indexedSourceFiles.map(({ path, sha256, bytes }) => ({ path, sha256, bytes, content: null, omitted: true })),
    tools: advertisedTools,
    strategy: task.strategy,
    remainingCalls: task.policy.maxCalls - task.calls,
    snapshotHash,
    manifest,
    learning: isCleanSlate ? null : learningContext(learning, task.policy.learning !== false),
    memories: !task.fixtureId && !isCleanSlate && Array.isArray(memories) ? [...memories] : [],
    unifiedContext: !task.fixtureId && !isCleanSlate && normalizeContextMode(task.contextMode) !== 'minimal' && unifiedContext ? unifiedContext : null
  };
  if (!task.fixtureId && Array.isArray(files) && files.length) {
    const detectedStack = detectWorkspaceStack(files);
    if (detectedStack.length) context.detectedStack = detectedStack;
    // Long instructions help a large model and drown a small one.
    const projectGuidance = extractProjectGuidance(files, { reached: reachedPaths(task, history, files), limit: Math.max(2000, Math.min(24000, Math.floor(byteLimit * 0.12))) });
    if (projectGuidance) context.projectGuidance = projectGuidance;
  }
  const hotHistory = compactedBeforeSeq
    ? visibleHistory.filter(event => !Number.isInteger(event.seq) || event.seq > compactedBeforeSeq)
    : visibleHistory;
  if (compactedBeforeSeq) {
    manifest.compactedEventCount = Math.max(0, visibleHistory.length - hotHistory.length);
  }
  let recentStart = Math.max(0, hotHistory.length - 120);
  // An append-only provider gets everything since the last summary. Dropping the
  // oldest step each turn would lose work without saying so, and move the start of
  // the history so that nothing after it stays cached. The byte budget decides when
  // to summarize. History from before a model switch stays out, as it did before.
  const breaksReplay = event => event?.type === 'model.switched' || (event?.type === 'model.response' && !event.data?.superseded
    && event.data?.providerId && provider?.id && event.data.providerId !== provider.id);
  if (provider?.capabilities?.nativeToolReplay && !task.fixtureId && !hotHistory.slice(recentStart).some(breaksReplay)) {
    while (recentStart > 0 && !breaksReplay(hotHistory[recentStart - 1])) recentStart--;
  }
  // Never slice a tool batch in half at the start of `recent`: include the parent model.response
  // for any tool.completed present in `recent`.
  const allCallOrigins = new Map();
  for (let i = 0; i < hotHistory.length; i++) {
    const ev = hotHistory[i];
    if (ev?.type === 'model.response' && ev.data?.response?.type === 'tool' && Array.isArray(ev.data.response.calls)) {
      for (const c of ev.data.response.calls) if (c?.id) allCallOrigins.set(c.id, i);
    }
  }
  const extractToolCallId = (ev) => {
    if (ev?.data?.callId) return String(ev.data.callId);
    const opId = ev?.data?.operationId ? String(ev.data.operationId) : '';
    if (!opId) return '';
    const prefix = task?.id ? `${task.id}:` : '';
    return prefix && opId.startsWith(prefix) ? opId.slice(prefix.length) : opId.slice(opId.indexOf(':') + 1);
  };
  for (let i = recentStart; i < hotHistory.length; i++) {
    if (hotHistory[i]?.type === 'tool.completed') {
      const origin = allCallOrigins.get(extractToolCallId(hotHistory[i]));
      if (origin !== undefined && origin < recentStart) recentStart = origin;
    }
  }
  const recent = withoutRepeatedFailures(hotHistory.slice(recentStart));
  const recentCutoff = Math.max(0, recent.length - 30);
  // Preserve every tool result from the most recent completed tool turn verbatim (even for 15–20+ read batches)
  const latestToolBatchCallIds = new Set();
  for (let i = recent.length - 1; i >= 0; i--) {
    const ev = recent[i];
    if (ev?.type === 'model.response' && !ev.data?.superseded && ev.data?.response?.type === 'tool' && Array.isArray(ev.data.response.calls) && ev.data.response.calls.length) {
      for (const c of ev.data.response.calls) if (c?.id) latestToolBatchCallIds.add(c.id);
      break;
    }
  }
  // Preserve strictly append-only tier-0 history for native multi-turn tool replay providers on single-provider streaks
  // so Anthropic/OpenAI prefix caches are never invalidated retroactively and native replay never collapses at Turn 11+.
  const nativePrefixStable = Boolean(
    provider?.capabilities?.nativeToolReplay
    && !task.fixtureId
    && !recent.some(ev => ev?.type === 'model.switched')
    && !recent.some(ev => ev?.type === 'model.response' && !ev.data?.superseded && ev.data?.providerId && provider.id && ev.data.providerId !== provider.id)
  );
  context.nativePrefixStable = nativePrefixStable;
  // Cap optional Deep Recall / Unified Context to ≤25% of byteLimit so small-window models (16K–32K)
  // always retain room for conversation history and workspace files.
  const optionalMemoryBudget = Math.max(2048, Math.floor(byteLimit * 0.25));
  const optionalMemoryBytes = () => size(context.memories) + (context.unifiedContext ? size(context.unifiedContext) : 0);
  if (optionalMemoryBytes() > optionalMemoryBudget) {
    // Gracefully trim tail sessions/excerpts before dropping unifiedContext completely on small windows
    if (context.unifiedContext) {
      context.unifiedContext = {
        ...context.unifiedContext,
        ...(Array.isArray(context.unifiedContext.recentConversations) ? { recentConversations: [...context.unifiedContext.recentConversations] } : {}),
        ...(Array.isArray(context.unifiedContext.relevantConversations) ? { relevantConversations: [...context.unifiedContext.relevantConversations] } : {}),
      };
      while (context.unifiedContext.recentConversations?.length > 10 && optionalMemoryBytes() > optionalMemoryBudget) {
        context.unifiedContext.recentConversations.pop();
      }
      while (context.unifiedContext.relevantConversations?.length > 3 && optionalMemoryBytes() > optionalMemoryBudget) {
        context.unifiedContext.relevantConversations.pop();
      }
    }
    while (context.memories.length > 3 && optionalMemoryBytes() > optionalMemoryBudget) {
      context.memories.pop();
    }
    if (context.unifiedContext && optionalMemoryBytes() > optionalMemoryBudget) {
      context.unifiedContext = null;
    }
    while (context.memories.length > 0 && optionalMemoryBytes() > optionalMemoryBudget) {
      context.memories.pop();
    }
  }
  const included = new Set();
  const replyBytes = replyByteLimit(provider, byteLimit);
  // O(N) incremental byte accounting instead of O(N^2) full-context JSON.stringify per event/file
  let approxBytes = size(context);
  let historyLimit = byteLimit, narrowed = false;
  // On a small window the tool descriptions alone fill the normal budget. Count only the ones that will be sent,
  // and give the conversation the room that is really left: the window without the instructions, this fixed part and a reply.
  const smallWindow = Number(provider?.modelMetadata?.contextWindow || provider?.contextWindow || 0);
  if (!task.fixtureId && smallWindow > 0 && smallWindow <= 32768) {
    narrowed = true;
    context.tools = selectProgressiveTools(context.tools, { ...context, history: recent }, { tier: provider.tier });
    approxBytes = size(context);
    // Leave room for a real reply. The provider counts 3.2 characters a token when it works out how long that may be.
    const reply = Math.min(Number(provider.maxOutputTokens) || 8192, Math.floor(smallWindow / 5));
    historyLimit = Math.max(approxBytes + 4096, Math.min(72 * 1024, Math.floor((smallWindow - reply) * 3.2) - SYSTEM_PROMPT_BYTES));
    byteLimit = Math.max(byteLimit, historyLimit);
    manifest.byteLimit = byteLimit;
  }
  const addEvent = (event, tier) => {
    let compacted = compactEvent(event, tier, replyBytes);
    let delta = size(compacted) + 1;
    const room = historyLimit - 2048 - approxBytes;
    if (delta > room) {
      const short = narrowed ? shortenResult(compacted, room - 512) : null;
      if (!short) return;
      compacted = short;
      delta = size(short) + 1;
      if (delta > room) return;
    }
    context.history.unshift(compacted);
    approxBytes += delta;
    included.add(event);
  };
  // Observation Masking Cascade (The Complexity Trap / Factory.ai SOTA):
  // Keep the freshest 6 retrieval outputs verbatim at tier 0 (deduplicating identical path/slice reads),
  // while masking older bulky retrieval outputs into compact tier-1 audit stubs.
  // Skipped when nativePrefixStable is active so historical tool_result blocks remain byte-identical for KV-cache hits
  // until explicit/auto watermark compaction advances compactedBeforeSeq.
  let keptBrowserSnapshots = 0;
  let keptRetrievals = 0;
  let maskedToolCount = 0;
  const retrievalWindow = 6;
  const seenReadPaths = new Set();
  if (!nativePrefixStable) {
    for (const event of [...recent].reverse()) {
      if (event.type !== 'tool.completed') continue;
      const name = event.data?.name;
      if (['repo.read', 'repo.search', 'repo.glob', 'repo.symbols', 'task.history', 'web.search', 'web.fetch'].includes(name)) {
        const readPath = name === 'repo.read' ? String(event.data?.result?.path || event.data?.args?.path || '') : '';
        const readRes = event.data?.result;
        const readArgs = event.data?.args;
        const readKey = readPath
          ? `${readPath}#${readRes?.startLine ?? readArgs?.startLine ?? ''}:${readRes?.endLine ?? readArgs?.endLine ?? ''}:${readRes?.offset ?? readArgs?.offset ?? 0}`
          : '';
        const isDuplicateRead = Boolean(readKey && seenReadPaths.has(readKey));
        if (readKey) seenReadPaths.add(readKey);
        const cid = extractToolCallId(event);
        const inLatestBatch = Boolean(cid && latestToolBatchCallIds.has(cid));
        const tier = inLatestBatch ? 0 : ((isDuplicateRead || keptRetrievals >= retrievalWindow) ? 1 : 0);
        if (tier === 1) maskedToolCount += 1;
        else if (!inLatestBatch) keptRetrievals += 1;
        addEvent(event, tier);
      } else if (['browser.open', 'browser.act', 'browser.snapshot', 'browser.eval'].includes(name)) {
        const tier = keptBrowserSnapshots < 2 ? 0 : 1;
        if (tier === 1) maskedToolCount += 1;
        addEvent(event, tier);
        keptBrowserSnapshots += 1;
      }
    }
  }
  // Cap opportunistic (unmentioned) files tightly so static repo dumps don't trigger premature auto-compaction.
  const fileIndexByPath = new Map(indexedSourceFiles.map((file, idx) => [file.path, idx]));
  const orderedFileIndices = [
    ...prioritizedPaths.map(p => fileIndexByPath.get(p)).filter(idx => idx !== undefined),
    ...indexedSourceFiles.map((_, idx) => idx).filter(idx => !prioritizedSet.has(indexedSourceFiles[idx].path))
  ];
  // A small project is shown whole. From a larger one, whichever files sort first
  // (a licence, a CI config) say nothing about the request, so only relevant ones go in.
  const unmentionedBytes = indexedSourceFiles.reduce((sum, file) => sum + (prioritizedSet.has(file.path) || file.content === null ? 0 : Buffer.byteLength(file.content)), 0);
  const opportunisticCap = task.fixtureId ? byteLimit * 0.7 : unmentionedBytes > Math.min(24 * 1024, byteLimit * 0.42) ? 0 : byteLimit * 0.42;
  for (const i of orderedFileIndices) {
    const file = indexedSourceFiles[i];
    if (file.content === null) continue;
    const next = { ...file };
    const previous = context.files[i];
    const delta = size(next) - size(previous);
    const cap = prioritizedSet.has(file.path) ? byteLimit * 0.88 : opportunisticCap;
    if (approxBytes + delta <= cap) {
      context.files[i] = next;
      approxBytes += delta;
    }
  }
  const includedToolCallIds = new Set();
  for (const ev of context.history) {
    if (ev?.type === 'tool.completed') {
      const cid = extractToolCallId(ev);
      if (cid) includedToolCallIds.add(cid);
    }
  }
  // Exclude abandoned/refused message replies that immediately preceded a CONTENT_RESTRICTION switch
  // or refusal retry so fallback models start clean instead of recycling truncated/declined HTML.
  const isRefusalDiag = d => d === 'content_restriction' || d === 'refusal';
  const rejectedResponseIndices = new Set();
  for (let i = 0; i < recent.length; i++) {
    const ev = recent[i];
    const isContentSwitch =
      (ev?.type === 'model.switched' && (ev.data?.reason === 'CONTENT_RESTRICTION' || ev.data?.code === 'CONTENT_RESTRICTION' || isRefusalDiag(ev.data?.diagnosis)))
      || (ev?.type === 'recovery.started' && (isRefusalDiag(ev.data?.diagnosis) || ev.data?.incident?.code === 'CONTENT_RESTRICTION' || ev.data?.triggerCode === 'CONTENT_RESTRICTION'))
      || ev?.type === 'reframe.applied'
      || ev?.type === 'routing.reframe_retry'
      || (ev?.type === 'overseer.judged' && ev.data?.isRefusal === true)
      || (ev?.type === 'overseer.audited' && ev.data?.verdict === 'needs_work');
    if (!isContentSwitch) continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = recent[j];
      if (prev?.type === 'model.request' || prev?.type === 'user.messages.applied') break;
      if (prev?.type === 'model.response' && prev.data?.response?.type === 'message') {
        rejectedResponseIndices.add(j);
        break;
      }
    }
  }
  for (let idx = recent.length - 1; idx >= 0; idx--) {
    if (rejectedResponseIndices.has(idx)) continue;
    const event = recent[idx];
    if (included.has(event)) continue;
    const isParentOfIncludedTools = event.type === 'model.response'
      && event.data?.response?.type === 'tool'
      && Array.isArray(event.data.response.calls)
      && event.data.response.calls.some(c => c?.id && includedToolCallIds.has(c.id));
    const tier = (nativePrefixStable || isParentOfIncludedTools) ? 0 : (idx < recentCutoff ? 1 : 0);
    if (tier >= 1 && event.type === 'tool.completed') maskedToolCount += 1;
    let compacted = compactEvent(event, tier, replyBytes);
    let evBytes = size(compacted);
    if (evBytes > 36 * 1024 && isParentOfIncludedTools) {
      compacted = {
        ...compacted,
        data: {
          ...compacted.data,
          response: {
            ...compacted.data.response,
            calls: compactToolCallsForHistory(compacted.data.response.calls, 256),
          },
          _compacted: 'tier0_calls',
        },
      };
      evBytes = size(compacted);
    }
    const isUserMessageEvent = event.type === 'user.message' || event.type === 'code.intent';
    if (evBytes > 36 * 1024 && !isParentOfIncludedTools && !isUserMessageEvent) continue;
    // Let an already included tool result use the estimate's reserve for its
    // parent. Otherwise a new schema can strand the result and lose both.
    // The exact manifest pass below still enforces the original byte limit.
    if (narrowed && event.type === 'tool.completed' && approxBytes + evBytes + 1 > historyLimit - 1024) {
      const short = shortenResult(compacted, historyLimit - 1024 - approxBytes - 256);
      if (short && approxBytes + size(short) + 1 <= historyLimit - 1024) { compacted = short; evBytes = size(short); }
    }
    if (approxBytes + evBytes + 1 > historyLimit - (isParentOfIncludedTools ? 0 : narrowed ? 1024 : 2048)) continue;
    context.history.unshift(compacted);
    if (event.type === 'tool.completed') {
      const cid = extractToolCallId(event);
      if (cid) includedToolCallIds.add(cid);
    }
    approxBytes += evBytes + 1;
    included.add(event);
  }
  context.history.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  if (maskedToolCount > 0) manifest.maskedToolCount = maskedToolCount;
  const originalByPath = new Map(indexedSourceFiles.map(original => [original.path, original]));
  const refreshManifest = () => {
    manifest.includedFiles = context.files.filter(file => !file.omitted && file.content !== null).map(file => file.path);
    const allOmitted = context.files.filter(file => file.omitted || file.content === null).map(file => ({ path: file.path, reason: originalByPath.get(file.path)?.encoding ? 'older text encoding; open it to see the text' : originalByPath.get(file.path)?.content === null ? 'binary content unsupported in model context' : 'context byte budget' }));
    if (isLargeFileTree) {
      manifest.omittedFileCount = allOmitted.length + (manifest.unindexedFileCount || 0);
      manifest.omittedFiles = allOmitted.slice(0, 40);
    } else {
      manifest.omittedFiles = allOmitted;
    }
    manifest.includedEventIds = context.history.map(event => event.id);
    manifest.omittedEventCount = Math.max(0, totalHistoryCount - context.history.length);
  };
  const isToolResultType = (t) => t === 'tool.completed' || t === 'tool.failed' || t === 'tool.reconciled';
  // In native multi-turn replay mode, enforce a strict bijective invariant between
  // model.response(tool) calls and their paired tool.completed / tool.failed / tool.reconciled
  // results (matching both raw callId and `${task.id}:${callId}` operationId across intervening events).
  // Prevents orphaned tool_results AND dangling tool_use calls from collapsing buildNativeReplay().
  const reconcileNativeToolPairs = () => {
    if (!nativePrefixStable || !context.history.length) return;
    const taskPrefix = task?.id ? `${task.id}:` : '';
    const stripPrefix = (raw) => {
      const s = String(raw || '');
      return taskPrefix && s.startsWith(taskPrefix) ? s.slice(taskPrefix.length) : s;
    };
    // Pass 1: drop any model.response(tool) that is missing one or more paired tool results
    const resultIds = new Set();
    for (const ev of context.history) {
      if (!isToolResultType(ev?.type)) continue;
      const opId = String(ev?.data?.callId || ev?.data?.operationId || ev?.data?.id || '');
      if (!opId) continue;
      resultIds.add(opId);
      resultIds.add(stripPrefix(opId));
    }
    context.history = context.history.filter(ev => {
      if (ev?.type !== 'model.response' || ev?.data?.superseded || ev?.data?.response?.type !== 'tool') return true;
      const calls = Array.isArray(ev.data.response.calls) ? ev.data.response.calls
        : (ev.data.response.call ? [ev.data.response.call] : []);
      if (!calls.length) return false;
      return calls.every(c => {
        const cid = c?.id ? String(c.id) : '';
        return Boolean(cid && (resultIds.has(cid) || resultIds.has(stripPrefix(cid))));
      });
    });
    // Pass 2: drop any tool result whose parent model.response(tool) was omitted or pruned
    const survivingCallIds = new Set();
    for (const ev of context.history) {
      if (ev?.type === 'model.response' && !ev?.data?.superseded && ev?.data?.response?.type === 'tool') {
        const calls = Array.isArray(ev.data.response.calls) ? ev.data.response.calls : [];
        for (const c of calls) if (c?.id) survivingCallIds.add(String(c.id));
        if (ev.data.response.call?.id) survivingCallIds.add(String(ev.data.response.call.id));
      }
    }
    context.history = context.history.filter(ev => {
      if (!isToolResultType(ev?.type)) return true;
      const opId = String(ev?.data?.callId || ev?.data?.operationId || ev?.data?.id || '');
      if (!opId) return false;
      return survivingCallIds.has(opId) || survivingCallIds.has(stripPrefix(opId));
    });
    while (context.history.length && isToolResultType(context.history[0]?.type)) {
      context.history.shift();
    }
  };
  reconcileNativeToolPairs();
  refreshManifest();
  let exactBytes = size(context);
  if (exactBytes > byteLimit && context.history.length) {
    while (exactBytes > byteLimit && context.history.length) {
      const removed = context.history.shift();
      exactBytes -= size(removed);
      if (nativePrefixStable && removed?.type === 'model.response' && removed?.data?.response?.type === 'tool') {
        while (context.history.length && isToolResultType(context.history[0]?.type)) {
          const paired = context.history.shift();
          exactBytes -= size(paired);
        }
      }
      if (exactBytes <= byteLimit) {
        reconcileNativeToolPairs();
        refreshManifest();
        exactBytes = size(context);
      }
    }
    reconcileNativeToolPairs();
    refreshManifest();
    exactBytes = size(context);
  }
  if (exactBytes > byteLimit && context.unifiedContext) {
    context.unifiedContext = null;
    refreshManifest();
    exactBytes = size(context);
  }
  if (exactBytes > byteLimit && context.memories.length) {
    while (exactBytes > byteLimit && context.memories.length) {
      context.memories.pop();
      refreshManifest();
      exactBytes = size(context);
    }
  }
  if (exactBytes > byteLimit) {
    for (const file of [...context.files].sort((a, b) => {
      const ap = prioritizedSet.has(a.path) ? 1 : 0;
      const bp = prioritizedSet.has(b.path) ? 1 : 0;
      if (ap !== bp) return ap - bp;
      return (b.content?.length || 0) - (a.content?.length || 0);
    })) {
      if (file.content === null) continue;
      file.content = null; file.omitted = true;
      refreshManifest();
      exactBytes = size(context);
      if (exactBytes <= byteLimit) break;
    }
  }
  function trimFollowup(turns) {
    const auto = turns.findIndex(f => f?.source === 'autopilot');
    turns.splice(auto >= 0 && auto < turns.length - 1 ? auto : 0, 1);
  }
  // If an imported multi-turn conversation's historical followups push mandatory context over budget,
  // trim the oldest imported followups from the projected payload (they remain in SQLite & workingSummary).
  if (exactBytes > byteLimit && Array.isArray(context.task?.followups) && context.task.followups.some(f => f?.source === 'import')) {
    const trimmed = [...context.task.followups];
    while (exactBytes > byteLimit) {
      const importIdx = trimmed.findIndex(f => f?.source === 'import');
      if (importIdx < 0) break;
      trimmed.splice(importIdx, 1);
      context.task.followups = trimmed;
      refreshManifest();
      exactBytes = size(context);
    }
  }
  if (exactBytes > byteLimit && !task.fixtureId && Array.isArray(context.task?.followups) && context.task.followups.length > 1) {
    const trimmed = [...context.task.followups];
    while (exactBytes > byteLimit && trimmed.length > 1) {
      trimFollowup(trimmed);
      context.task.followups = trimmed;
      manifest.foldedFollowupCount = (manifest.foldedFollowupCount || 0) + 1;
      refreshManifest();
      exactBytes = size(context);
    }
  }
  // Account for the manifest's own size field before final byte accounting.
  manifest.retentionOwner = 'context-builder';
  manifest.bytes = exactBytes;
  manifest.utilizationPct = Math.min(100, Math.round((manifest.bytes / Math.max(1, byteLimit)) * 100));
  manifest.bytes = size(context);
  if (manifest.bytes > byteLimit && !task.fixtureId && Array.isArray(context.task?.followups) && context.task.followups.length > 1) {
    const trimmed = [...context.task.followups];
    while (manifest.bytes > byteLimit && trimmed.length > 1) {
      trimFollowup(trimmed);
      context.task.followups = trimmed;
      manifest.foldedFollowupCount = (manifest.foldedFollowupCount || 0) + 1;
      refreshManifest();
      manifest.bytes = size(context);
    }
  }
  manifest.utilizationPct = Math.min(100, Math.round((manifest.bytes / Math.max(1, byteLimit)) * 100));
  if (manifest.bytes > byteLimit && !task.fixtureId && fitAttachmentExcerpts(context.task, manifest.bytes - byteLimit)) {
    manifest.notes.push('Attached files were excerpted to fit the model context. Only the displayed portions are available.');
    manifest.bytes = size(context);
    manifest.utilizationPct = Math.min(100, Math.round(manifest.bytes / byteLimit * 100));
  }
  if (manifest.bytes > byteLimit && !task.fixtureId) {
    // Last-resort head/tail excerpt for oversized raw pasted text in objective / latest followup
    // so massive pastes never crash small-window models with CONTEXT_LIMIT.
    const trimField = (text, excessBytes) => {
      if (typeof text !== 'string' || text.length < 4000) return null;
      const targetLen = Math.max(2000, text.length - Math.ceil(excessBytes * 1.15) - 120);
      if (targetLen >= text.length) return null;
      const head = Math.floor(targetLen * 0.7);
      const tail = Math.max(400, targetLen - head);
      return `${text.slice(0, head)}\n[…${text.length - head - tail} chars omitted to fit context budget…]\n${text.slice(-tail)}`;
    };
    let excerptedRaw = false;
    if (Array.isArray(context.task?.followups) && context.task.followups.length) {
      const last = context.task.followups[context.task.followups.length - 1];
      const nextMsg = trimField(last?.message, manifest.bytes - byteLimit);
      if (nextMsg) {
        context.task.followups = [...context.task.followups.slice(0, -1), { ...last, message: nextMsg }];
        excerptedRaw = true;
      }
    }
    if (size(context) > byteLimit) {
      const nextObj = trimField(context.task?.objective, size(context) - byteLimit);
      if (nextObj) {
        context.task.objective = nextObj;
        excerptedRaw = true;
      }
    }
    if (excerptedRaw) {
      manifest.notes.push('Oversized pasted prompt text was head/tail excerpted to fit the model context window.');
      manifest.bytes = size(context);
      manifest.utilizationPct = Math.min(100, Math.round(manifest.bytes / byteLimit * 100));
    }
  }
  if (manifest.bytes > byteLimit) throw fault('CONTEXT_LIMIT', `Mandatory task context and file manifest exceed the ${Math.round(byteLimit / 1024)} KiB context budget; narrow the task.`);
  if (taskAttachments) context.task.attachments = taskAttachments;
  if (effectiveTransparency) context.transparency = effectiveTransparency;
  // Preserve same-provider interleaved thinking (reasoning_content) ONLY for tool-calling turns
  // within the active user turn. Stored as a non-enumerable Map so portable JSON serialization,
  // inspectPrompt, task.history, and cross-provider handoffs never see or leak it.
  if (provider?.id && Array.isArray(history) && history.length) {
    let lastUserSeq = 0;
    for (const ev of history) {
      if (ev && (ev.type === 'user.message' || ev.type === 'user.messages.applied' || ev.type === 'code.intent')) {
        if (Number.isInteger(ev.seq) && ev.seq > lastUserSeq) lastUserSeq = ev.seq;
      }
    }
    const toolReasoning = new Map();
    for (const ev of history) {
      if (!ev || ev.type !== 'model.response' || ev.data?.superseded) continue;
      if (!Number.isInteger(ev.seq) || ev.seq <= lastUserSeq) continue;
      if (ev.data?.providerId !== provider.id) continue;
      const resp = ev.data?.response;
      if (!resp || resp.type !== 'tool') continue;
      const raw = typeof resp.thinking === 'string' && resp.thinking.trim()
        ? resp.thinking.trim()
        : (typeof resp.reasoning_content === 'string' && resp.reasoning_content.trim() ? resp.reasoning_content.trim() : '');
      if (raw) toolReasoning.set(ev.seq, raw.slice(0, 12000));
    }
    if (toolReasoning.size) {
      Object.defineProperty(context, 'sameProviderToolReasoning', { value: toolReasoning, enumerable: false, configurable: true });
    }
  }
  return context;
}
