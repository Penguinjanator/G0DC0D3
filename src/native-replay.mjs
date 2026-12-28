import { artifactInstructions, isArtifactCheck } from './artifact-checks.mjs';
import { cycleGuidance, RECOVERY_STRATEGIES, detectWorkspaceStack, extractProjectGuidance } from './prompts.mjs';

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const MAX_TOOL_RESULT_CHARS = 32768;
const TOOL_RESULT_HEAD_CHARS = 24000;
const TOOL_RESULT_TAIL_CHARS = 6000;

function boundToolResultText(text) {
  if (typeof text !== 'string' || text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const omitted = text.length - TOOL_RESULT_HEAD_CHARS - TOOL_RESULT_TAIL_CHARS;
  return `${text.slice(0, TOOL_RESULT_HEAD_CHARS)}\n… [truncated ${omitted.toLocaleString()} chars of tool output — narrow query or read specific line range if needed] …\n${text.slice(-TOOL_RESULT_TAIL_CHARS)}`;
}

// Controller bookkeeping on a finished command. Shown only when it says something.
function commandResultForModel(result) {
  const { durationMs, executionBoundary, lifecycleBoundary, networkMode, network, detachedObserved, drainUncertain, ...rest } = result;
  for (const key of ['signal', 'timedOut', 'cancelled', 'truncated', 'stderr']) if (!rest[key]) delete rest[key];
  return { ...rest, ...(detachedObserved ? { detachedObserved } : {}), ...(drainUncertain ? { drainUncertain } : {}), ...(network && result.exitCode ? { network } : {}) };
}

function serializeToolResult(event) {
  let result = event?.data?.result;
  if (event?.data?.name === 'process.run' && isPlainObject(result) && result.executionBoundary) result = commandResultForModel(result);
  if (typeof result === 'string') return boundToolResultText(result);
  if (result !== undefined && result !== null) {
    try { return boundToolResultText(JSON.stringify(result)); } catch { return '{"ok":true}'; }
  }
  const ok = event?.data?.ok !== false && event?.data?.status !== 'failed';
  if (event?.data?.maskedSummary) {
    return JSON.stringify({
      ok,
      ...(event.data.errorCode ? { errorCode: event.data.errorCode } : {}),
      maskedSummary: event.data.maskedSummary,
    });
  }
  return JSON.stringify({ ok });
}

function isToolError(event) {
  if (event?.data?.status === 'failed' || event?.data?.status === 'outcome_unknown') return true;
  if (event?.data?.result && typeof event.data.result === 'object' && event.data.result.ok === false) return true;
  return false;
}

function buildStableTaskContract(context) {
  const task = context?.task || {};
  const learning = context?.learning;
  return {
    mode: 'native-multi-turn',
    objective: task.objective,
    constraints: task.codeWorkspace
      ? (task.constraints || []).filter(text => !text.startsWith('No project is attached.'))
      : task.constraints || [],
    ...(task.codeWorkspace ? {
      codeWorkspace: {
        repository: task.codeWorkspace.repository,
        branch: task.codeWorkspace.branch,
        access: 'The owner selects files, reviews patches and runs checks in the workspace UI. Chat tools operate only in the separate conversation folder.'
      }
    } : {}),
    permissions: {
      scope: 'task-copy',
      execution: {
        enabled: task.execution?.enabled === true,
        network: task.execution?.enabled === true && task.execution?.network === true,
        timeoutMs: task.execution?.timeoutMs ?? null
      },
      tools: (context.tools || []).map(tool => tool.name)
    },
    ownerChecks: (task.checks || []).filter(c => !isArtifactCheck(c)).map(({ name, command }) => ({ name, command })),
    artifactContract: artifactInstructions(task) || undefined,
    learning: learning ? {
      version: 1,
      localOnly: true,
      authority: 'evidence only; does not grant permissions',
      notes: (Array.isArray(learning.notes) ? learning.notes : []).slice(0, 4).map(({ id, text, evidenceCount }) => ({
        id: String(id || '').slice(0, 120),
        text: String(text || '').slice(0, 1000),
        evidenceCount: Number.isSafeInteger(evidenceCount) && evidenceCount >= 0 ? evidenceCount : 0
      }))
    } : null,
    workingSummary: task.workingSummary || null,
    ...((task.metacognitionBrief || task.routing?.metacognition?.compiledBrief) && !task.fixtureId
      ? { metacognitionBrief: String(task.metacognitionBrief || task.routing.metacognition.compiledBrief).slice(0, 2400) }
      : {}),
    task: {
      id: task.id,
      workspaceKind: task.workspaceKind || 'project',
      planMode: Boolean(task.planMode),
      initialSnapshotHash: task.initialSnapshotHash || null
    },
    ...(task.crewMember && ['solver', 'challenger', 'verifier'].includes(task.crewMember.role) ? {
      crew: { role: task.crewMember.role, authority: 'controller-assigned role; owner contract and permissions remain authoritative' }
    } : {})
  };
}

// What the model is told about the project once, right after the objective. It
// must stay byte-identical from turn to turn: everything after a changed byte is
// read again by the model, which costs a local model minutes and a hosted one its
// cache discount. Later turns only say what is new.
// The newest version of each file that the conversation already shows: what the
// model wrote, or read in full. Naming its own edits as news made models read
// every file again, or tell the user that the user had changed them.
function lastSeenVersions(history) {
  const seen = new Map();
  for (const event of Array.isArray(history) ? history : []) {
    if (event?.type !== 'tool.completed') continue;
    const { name, result } = event.data || {};
    if (result?.ok && name === 'repo.copy') seen.set(result.to, result.sha256);
    if (result?.ok && name === 'repo.move') { seen.set(result.from, undefined); seen.set(result.to, result.sha256); }
    if (!result?.ok || typeof result.path !== 'string') continue;
    const path = result.path.replace(/^(?:\.\/)+/, '');
    if (name === 'repo.delete') seen.set(path, undefined);
    else if (typeof result.sha256 !== 'string') continue;
    else if (name === 'repo.write' || name === 'repo.patch') seen.set(path, result.sha256);
    else if (name === 'repo.read' && result.offset === 0 && !result.truncated) seen.set(path, result.sha256);
  }
  return seen;
}

const BRIEFING_FILE_BYTES = 32 * 1024;
const briefings = new Map(); // `${task}|${protocol}` -> { key, value, files }

function projectBriefing(context, protocol) {
  const task = context?.task || {};
  const files = Array.isArray(context?.files) ? context.files : [];
  const stack = Array.isArray(context?.detectedStack) && context.detectedStack.length ? context.detectedStack : detectWorkspaceStack(files);
  const guidance = context?.projectGuidance || extractProjectGuidance(files) || '';
  const recalled = recalledContext(context);
  const slot = `${task.id}|${protocol}`;
  // A deleted memory or changed project rule must not linger in an old briefing.
  const key = JSON.stringify([recalled, task.workingSummary?.compactedBeforeSeq || 0]);
  const saved = briefings.get(slot);
  if (saved && saved.key === key && guidance.startsWith(saved.guidance)) {
    briefings.delete(slot);
    briefings.set(slot, saved);
  } else {
    let room = BRIEFING_FILE_BYTES;
    const shown = files.filter(file => typeof file.content === 'string' && !file.omitted && (room -= Buffer.byteLength(file.content)) >= 0);
    const paths = files.map(file => file.path);
    briefings.delete(slot);
    briefings.set(slot, {
      key, guidance,
      files: new Map(shown.map(file => [file.path, file.sha256])),
      value: {
        ...(stack.length ? { detectedStack: stack } : {}),
        ...(guidance ? { projectGuidance: guidance } : {}),
        ...(paths.length ? { projectFiles: {
          note: 'As it was when this briefing was written. Open other files when you need them.',
          ...(paths.length <= 60 ? { paths } : { count: context.manifest?.totalWorkspaceFiles || paths.length, folders: context.manifest?.directorySummary }),
          ...(shown.length ? { contents: Object.fromEntries(shown.map(file => [file.path, file.content])) } : {}),
        } } : {}),
        ...recalled,
      },
    });
    if (briefings.size > 200) briefings.delete(briefings.keys().next().value);
  }
  const brief = briefings.get(slot);
  const current = new Map(files.map(file => [file.path, file.sha256]));
  const seen = lastSeenVersions(context?.history);
  return {
    value: brief.value,
    changed: [...brief.files].filter(([path, sha256]) => current.get(path) !== (seen.has(path) ? seen.get(path) : sha256)).map(([path]) => path),
    moreGuidance: guidance.slice(brief.guidance.length).trim(),
  };
}

function recalledContext(context) {
  const ctxMode = String(context?.task?.contextMode || 'unified').toLowerCase();
  if (ctxMode === 'clean') return {};
  const memLimit = ctxMode === 'full' ? 60 : ctxMode === 'minimal' ? 3 : 8;
  const memChars = ctxMode === 'full' ? 800 : ctxMode === 'minimal' ? 300 : 400;
  const out = {};
  if (Array.isArray(context?.memories) && context.memories.length) {
    out.memories = context.memories.slice(0, memLimit).map(m => ({
      ...(m?.id ? { id: String(m.id).slice(0, 80) } : {}),
      ...(m?.sourceTaskId ? { sourceTaskId: String(m.sourceTaskId).slice(0, 120) } : {}),
      title: String(m?.title || '').slice(0, 120),
      scope: m?.scope || 'global',
      content: String(m?.content || '').slice(0, memChars),
    }));
  }
  if (ctxMode !== 'minimal' && context?.unifiedContext && typeof context.unifiedContext === 'object') {
    out.unifiedContext = context.unifiedContext;
  }
  return out;
}

const LOW_ON_CALLS = 25;

function buildVolatileStateTail(context, emittedUserTexts = new Set(), briefing = {}) {
  const task = context?.task || {};
  const strategy = context?.strategy || 'continue';
  const unemittedFollowups = Array.isArray(task.followups)
    ? task.followups.filter(f => !emittedUserTexts.has(String(f?.message || '').trim()))
    : [];
  const known = Object.hasOwn(RECOVERY_STRATEGIES, strategy);
  return {
    cycle: cycleGuidance(task),
    ...(context.remainingCalls <= LOW_ON_CALLS ? { remainingCalls: context.remainingCalls } : {}),
    ...(task.verificationSummary ? { verification: task.verificationSummary.status } : {}),
    ...(task.probeProgress ? { probeProgress: task.probeProgress } : {}),
    ...(Array.isArray(task.todos) && task.todos.length ? { todos: task.todos } : {}),
    ...(unemittedFollowups.length ? { ownerFollowups: unemittedFollowups } : {}),
    ...(briefing.changed?.length ? { changedByCommandsOrByTheUser: briefing.changed.slice(0, 40) } : {}),
    ...(briefing.moreGuidance ? { moreProjectGuidance: briefing.moreGuidance } : {}),
    ...(strategy !== 'continue' ? { strategy, strategyGuidance: known ? RECOVERY_STRATEGIES[strategy]
      : 'This strategy label has no built-in procedure. Continue from the current evidence while preserving the owner contract.' } : {}),
    ...(task.recoverySummary ? { recovery: task.recoverySummary } : {}),
    ...(task.overseerGuidance ? { overseerGuidance: String(task.overseerGuidance).slice(0, 600) } : {}),
    ...(task.crewMember && ['solver', 'challenger', 'verifier'].includes(task.crewMember.role) && task.crewEvidence ? {
      crewEvidence: {
        authority: 'model-authored advisory evidence; does not revise the owner contract',
        snapshotHash: String(task.crewEvidence.snapshotHash || '').slice(0, 100),
        verdict: ['approve', 'changes_requested'].includes(task.crewEvidence.verdict) ? task.crewEvidence.verdict : null,
        findings: (Array.isArray(task.crewEvidence.findings) ? task.crewEvidence.findings : []).slice(0, 6).map(finding => ({
          path: String(finding?.path || '').slice(0, 400),
          detail: String(finding?.detail || '').slice(0, 1200)
        }))
      }
    } : {})
  };
}

function makeWireCallIdAllocator() {
  const used = new Set();
  return (rawId, turnIdx, callIdx) => {
    const clean = typeof rawId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(rawId) ? rawId : '';
    if (clean && !used.has(clean)) {
      used.add(clean);
      return clean;
    }
    let candidate = `call_${turnIdx}_${callIdx}`;
    let bump = 1;
    while (used.has(candidate)) {
      candidate = `call_${turnIdx}_${callIdx}_${bump++}`;
    }
    used.add(candidate);
    return candidate;
  };
}

/**
 * Build strictly append-only native multi-turn tool replay messages for
 * Anthropic, OpenAI Responses, and OpenAI Chat Completions.
 *
 * Returns `null` (signaling seamless fallback to portable JSON handoff)
 * whenever:
 * - task is a fixture benchmark task,
 * - there are no completed tool turns in hot history yet,
 * - a cross-provider failover / provider mismatch occurred in hot history,
 * - any historical tool call was tier-1 compacted, undeclared, or lacks a paired result.
 */
const openings = new Map(); // `${task}|${protocol}` -> { key, text }
const openingKey = context => JSON.stringify([recalledContext(context), context.task?.workingSummary?.compactedBeforeSeq || 0,
  Boolean(context.task?.planMode), context.task?.execution, (context.tools || []).map(tool => tool.name)]);

/**
 * Keep the first message exactly as it was sent, so the second turn continues it
 * instead of making the model read a reworded copy.
 */
export function rememberOpening(context, protocol, text) {
  if (!context?.task?.id || context.task.fixtureId) return;
  const slot = `${context.task.id}|${protocol}`;
  projectBriefing(context, protocol);
  openings.delete(slot);
  openings.set(slot, { key: openingKey(context), text });
  if (openings.size > 200) openings.delete(openings.keys().next().value);
}

export function buildNativeReplay({
  protocol,
  providerId,
  context,
  sameProviderToolReasoning = null,
  aliases,
  formatUserContent,
  userAttachments = [],
  visualObservations = []
}) {
  if (!['anthropic', 'openai-responses', 'openai-chat'].includes(protocol)) return null;
  if (!context || context.task?.fixtureId) return null;
  const history = Array.isArray(context.history) ? context.history : [];
  if (!history.length) return null;

  const taskId = String(context.task?.id || '');
  const taskPrefix = taskId ? `${taskId}:` : '';

  // Map every completed/reconciled tool event by operationId and callId.
  const toolResultByOpId = new Map();
  const toolResultByCallId = new Map();
  const allToolResultEvents = [];
  for (const event of history) {
    if (event?.type === 'model.switched') return null;
    if (event?.type === 'tool.completed' || event?.type === 'tool.reconciled') {
      const opId = String(event.data?.operationId || '');
      if (!opId) return null;
      allToolResultEvents.push(event);
      toolResultByOpId.set(opId, event);
      if (taskPrefix && opId.startsWith(taskPrefix)) {
        toolResultByCallId.set(opId.slice(taskPrefix.length), event);
      }
    }
  }

  // Validate single-provider continuity and parse chronological turns.
  const turns = [];
  const consumedResultEvents = new Set();
  const allocateCallId = makeWireCallIdAllocator();
  let toolTurnCount = 0;

  for (let i = 0; i < history.length; i++) {
    const event = history[i];
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'model.response') {
      if (event.data?.superseded) continue;
      const evProvider = event.data?.providerId;
      if (evProvider && providerId && evProvider !== providerId) return null;
      const resp = event.data?.response;
      if (!resp || resp.type === 'error') continue;
      if (resp.type === 'tool') {
        if (event.data?._compacted === 'tier1' || !Array.isArray(resp.calls) || resp.calls.length === 0) {
          return null;
        }
        const pairedCalls = [];
        for (let ci = 0; ci < resp.calls.length; ci++) {
          const call = resp.calls[ci];
          if (!call || typeof call.id !== 'string' || !call.id || typeof call.name !== 'string') return null;
          const wireName = aliases?.forward?.get(call.name) || (/^[\w-]{1,64}$/.test(call.name) ? call.name : null);
          if (!wireName) return null;
          const opKey = taskPrefix ? `${taskPrefix}${call.id}` : call.id;
          const resultEvent = toolResultByOpId.get(opKey) || toolResultByCallId.get(call.id);
          if (!resultEvent) return null;
          consumedResultEvents.add(resultEvent);
          pairedCalls.push({
            wireId: allocateCallId(call.id, toolTurnCount, ci),
            wireName,
            args: isPlainObject(call.args) ? call.args : {},
            ...(call.extra_content ? { extra_content: call.extra_content } : {}),
            ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}),
            resultEvent
          });
        }
        toolTurnCount += 1;
        const reasoningContent = sameProviderToolReasoning instanceof Map
          ? (sameProviderToolReasoning.get(event.seq) || '')
          : '';
        turns.push({
          kind: 'tool',
          text: typeof resp.text === 'string' && resp.text.trim() ? resp.text : '',
          reasoningContent,
          thinkingBlocks: Array.isArray(resp.thinkingBlocks) ? resp.thinkingBlocks : [],
          calls: pairedCalls
        });
      } else if (resp.type === 'message' && typeof resp.text === 'string' && resp.text.trim()) {
        turns.push({
          kind: 'assistant_text',
          text: resp.text,
          thinkingBlocks: Array.isArray(resp.thinkingBlocks) ? resp.thinkingBlocks : []
        });
      }
    } else if (event.type === 'user.message') {
      const msg = typeof event.data?.message === 'string' ? event.data.message.trim() : '';
      if (msg) turns.push({ kind: 'user_text', text: msg });
    } else if (event.type === 'hook.context' && typeof event.data?.text === 'string' && event.data.text.trim()) {
      // Labelled so the model does not mistake a script's output for the owner.
      turns.push({ kind: 'user_text', text: `[Automatic ${event.data.hook} hook output${event.data.tool ? ` for ${event.data.tool}` : ''}, not a message from the owner]\n${event.data.text}` });
    }
  }

  // Engage native replay only when at least one real tool round-trip exists and no orphan results were dropped.
  if (toolTurnCount === 0) return null;
  for (const resEv of allToolResultEvents) {
    if (!consumedResultEvents.has(resEv)) return null;
  }

  const emittedUserTexts = new Set(turns.filter(t => t.kind === 'user_text').map(t => t.text));
  const briefing = projectBriefing(context, protocol);
  const opening = openings.get(`${context.task?.id}|${protocol}`);
  const stableContractText = opening?.key === openingKey(context) ? opening.text
    : JSON.stringify({ ...buildStableTaskContract(context), project: briefing.value });
  // With nothing new to say, the tool result is the last word, as in any normal chat.
  const tail = JSON.stringify(buildVolatileStateTail(context, emittedUserTexts, briefing));
  const needsTail = tail !== '{}' || visualObservations.length > 0 || turns.at(-1).kind !== 'tool';
  const volatileTailText = tail === '{}' ? '{"status":"Continue from the last result."}' : tail;

  if (protocol === 'anthropic') {
    const messages = [];
    const pushMessage = (role, blocks) => {
      const normalized = Array.isArray(blocks) ? blocks : [{ type: 'text', text: String(blocks) }];
      const prev = messages.at(-1);
      if (prev && prev.role === role) {
        prev.content.push(...normalized);
      } else {
        messages.push({ role, content: [...normalized] });
      }
    };

    const initialContent = formatUserContent('anthropic', stableContractText, userAttachments);
    pushMessage('user', Array.isArray(initialContent) ? initialContent : [{ type: 'text', text: initialContent }]);

    let lastToolResultBlock = null;
    let allToolTurnsHaveSignedThinking = true;
    const sanitizeAnthropicThinkingBlocks = (rawBlocks) => {
      if (!Array.isArray(rawBlocks) || !rawBlocks.length) return [];
      const out = [];
      for (const b of rawBlocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && typeof b.signature === 'string' && b.signature.length > 0) {
          out.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
        } else if (b.type === 'redacted_thinking' && typeof b.data === 'string' && b.data.length > 0) {
          out.push({ type: 'redacted_thinking', data: b.data });
        }
      }
      return out;
    };
    for (const turn of turns) {
      if (turn.kind === 'tool') {
        const assistantBlocks = [];
        const validThinking = sanitizeAnthropicThinkingBlocks(turn.thinkingBlocks);
        if (validThinking.length > 0) {
          assistantBlocks.push(...validThinking);
        } else {
          allToolTurnsHaveSignedThinking = false;
        }
        if (turn.text) assistantBlocks.push({ type: 'text', text: turn.text });
        for (const c of turn.calls) {
          assistantBlocks.push({ type: 'tool_use', id: c.wireId, name: c.wireName, input: c.args });
        }
        pushMessage('assistant', assistantBlocks);

        const resultBlocks = turn.calls.map(c => {
          const block = {
            type: 'tool_result',
            tool_use_id: c.wireId,
            content: serializeToolResult(c.resultEvent),
            ...(isToolError(c.resultEvent) ? { is_error: true } : {})
          };
          lastToolResultBlock = block;
          return block;
        });
        pushMessage('user', resultBlocks);
      } else if (turn.kind === 'assistant_text') {
        const validThinking = sanitizeAnthropicThinkingBlocks(turn.thinkingBlocks);
        pushMessage('assistant', [...validThinking, { type: 'text', text: turn.text }]);
      } else if (turn.kind === 'user_text') {
        pushMessage('user', [{ type: 'text', text: turn.text }]);
      }
    }

    // Place Breakpoint #3 strictly BEFORE the volatile tail block so Turns 1..N stay byte-identical
    // in the cached prefix across subsequent turns (total breakpoints: tools(1) + system(1) + history(1) = 3 <= 4).
    if (lastToolResultBlock) {
      lastToolResultBlock.cache_control = { type: 'ephemeral' };
    }

    if (needsTail) {
      const tailContent = formatUserContent('anthropic', volatileTailText, visualObservations);
      pushMessage('user', Array.isArray(tailContent) ? tailContent : [{ type: 'text', text: tailContent }]);
    }

    return {
      mode: 'native-multi-turn',
      protocol,
      toolTurnCount,
      messages,
      allToolTurnsHaveSignedThinking,
      historyCacheBreakpoints: lastToolResultBlock ? 1 : 0
    };
  }

  if (protocol === 'openai-responses') {
    const items = [];
    items.push({ role: 'user', content: formatUserContent('openai-responses', stableContractText, userAttachments) });
    for (const turn of turns) {
      if (turn.kind === 'tool') {
        if (turn.text) {
          items.push({ role: 'assistant', content: [{ type: 'output_text', text: turn.text }] });
        }
        for (const c of turn.calls) {
          items.push({
            type: 'function_call',
            call_id: c.wireId,
            name: c.wireName,
            arguments: JSON.stringify(c.args)
          });
        }
        for (const c of turn.calls) {
          items.push({
            type: 'function_call_output',
            call_id: c.wireId,
            output: serializeToolResult(c.resultEvent)
          });
        }
      } else if (turn.kind === 'assistant_text') {
        items.push({ role: 'assistant', content: [{ type: 'output_text', text: turn.text }] });
      } else if (turn.kind === 'user_text') {
        items.push({ role: 'user', content: turn.text });
      }
    }
    if (needsTail) items.push({ role: 'user', content: formatUserContent('openai-responses', volatileTailText, visualObservations) });
    return {
      mode: 'native-multi-turn',
      protocol,
      toolTurnCount,
      messages: items,
      historyCacheBreakpoints: 0
    };
  }

  // protocol === 'openai-chat'
  const messages = [];
  messages.push({ role: 'user', content: formatUserContent('openai-chat', stableContractText, userAttachments) });
  for (const turn of turns) {
    if (turn.kind === 'tool') {
      messages.push({
        role: 'assistant',
        content: turn.text || null,
        ...(turn.reasoningContent ? { reasoning_content: turn.reasoningContent } : {}),
        tool_calls: turn.calls.map(c => ({
          id: c.wireId,
          type: 'function',
          function: { name: c.wireName, arguments: JSON.stringify(c.args) },
          ...(c.extra_content ? { extra_content: c.extra_content } : {}),
          ...(c.thought_signature ? { thought_signature: c.thought_signature } : {})
        }))
      });
      for (const c of turn.calls) {
        messages.push({
          role: 'tool',
          tool_call_id: c.wireId,
          content: serializeToolResult(c.resultEvent)
        });
      }
    } else if (turn.kind === 'assistant_text') {
      messages.push({ role: 'assistant', content: turn.text });
    } else if (turn.kind === 'user_text') {
      messages.push({ role: 'user', content: turn.text });
    }
  }
  if (needsTail) messages.push({ role: 'user', content: formatUserContent('openai-chat', volatileTailText, visualObservations) });
  return {
    mode: 'native-multi-turn',
    protocol,
    toolTurnCount,
    messages,
    historyCacheBreakpoints: 0
  };
}
