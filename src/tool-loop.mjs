import { sha256, stableJson } from './stable-json.mjs';

const WINDOW = 8;
const COMMANDS = new Set(['process.run', 'mcp.call']);
// These observations can change without a workspace edit or an agent action.
// Deduplicate them within a batch, then let the progress tracker compare actual results.
const LIVE_POLLS = new Set(['agent.wait', 'process.logs', 'browser.snapshot', 'browser.screenshot']);
// Commands that only report on something that moves by itself: a build, a deploy,
// a log. One plain command, with an optional wait first, and no shell operators.
const STATUS_COMMAND = /^(?:sleep \d{1,3}(?:\.\d)?s?\s*(?:&&|;)\s*)?(?:gh run (?:view|list|watch)|gh pr (?:checks|status|view)|gh workflow view|docker (?:ps|logs|inspect|compose (?:ps|logs))|kubectl (?:get|describe|logs|top|rollout status)|systemctl status|tail|ps|pgrep|date|uptime|lsof|curl (?:-[sSfIi]+ )*https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/[\w./-]*)?$)(?![\w-])[^;&|`$<>()\r\n]*$/;
const isStatusCommand = call => call.name === 'process.run' && typeof call.args?.command === 'string' && STATUS_COMMAND.test(call.args.command.trim());
// A status lookup may change between turns. General JS can click or submit,
// so keep the normal repeat guard for calls, assignments and other expressions.
const isLivePoll = call => LIVE_POLLS.has(call.name) || isStatusCommand(call) || (call.name === 'browser.eval' &&
  typeof call.args?.expression === 'string' &&
  /^(?:window|document|globalThis)(?:\??\.[$\w]+)+;?$/.test(call.args.expression.trim()))
  || (call.name === 'browser.act' && (call.args?.action === 'scroll' || (call.args?.action === 'press' && !call.args?.submit)));
// Strictly pure read-only DOM/style/geometry probes still trip the breaker on an
// unchanged page, but automatically clear after an interactive browser.act/open/reload.
// Never classify mutators (click, submit, assignment, fetch, dispatchEvent, etc.) as reads.
const EVAL_MUTATOR_RE = /(?:[^=!<>]=(?![=>])|\+\+|--|\b(?:delete|fetch|XMLHttpRequest|WebSocket|sendBeacon|eval|Function|postMessage|new)\b|\.(?:click|submit|focus|blur|dispatchEvent|remove|append|prepend|appendChild|removeChild|replaceWith|replaceChildren|insertBefore|insertAdjacentHTML|setAttribute|removeAttribute|write|writeln|open|assign|replace|reload|pushState|replaceState|setItem|removeItem|clear)\s*\(|\.(?:classList)\.(?:add|remove|toggle|replace)\s*\(|\bdocument\.cookie\b|\[\s*""\s*\])/;
const EVAL_READ_START_RE = /^(?:(?:window|document)\.(?:querySelector|querySelectorAll|getElementById|getElementsByClassName|getElementsByTagName|body|documentElement|title|activeElement|readyState|getComputedStyle|innerWidth|innerHeight|scrollX|scrollY)|getComputedStyle\s*\(|JSON\.stringify\s*\(|(?:\[\s*\.\.\.\s*document\.querySelectorAll\s*\())/;
const isTextRead = call => {
  if (call.name !== 'browser.eval' || typeof call.args?.expression !== 'string') return false;
  const expr = call.args.expression.trim();
  if (!expr || expr.length > 4000 || expr.includes('`')) return false;
  if (!EVAL_READ_START_RE.test(expr)) return false;
  const stripped = expr.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""');
  return !EVAL_MUTATOR_RE.test(stripped);
};
const PREVIEW_ACTIONS = new Set(['click', 'type', 'select', 'drag', 'upload', 'batch']);
const previewPage = url => typeof url === 'string' && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(url)
  ? sha256(url) : null;
// How often one localhost button may be pressed again after others were used in between.
const MAX_REPRESSES = 8;
const FILE_EDITS = new Set(['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy']);
const EXTERNAL_STATE_TOOLS = new Set(['browser.open', 'browser.act', 'browser.eval', 'process.start', 'process.stop']);
const SYNTHESIZE = 'Tool loop paused because an identical tool call repeated. Your tools and shell/network permissions are NOT disabled — for this reply only, synthesize your progress from prior results without calling tools, and state any remaining uncertainty or next step.';
export const toolSignature = call => sha256(stableJson([call.name, call.args ?? {}]));

// Paging means repeating one search with a new cursor. Different queries are
// separate lookups and never count against each other.
const historySearch = call => call.name === 'task.history' ? String(call.args?.query || '').trim().toLowerCase() : null;
const pageLimit = search => search ? 4 : 2;

export function deduped(firstCallId) {
  return { ok: true, skipped: true, code: 'DEDUPED_IN_BATCH', firstCallId, message: 'Use the first result in this batch.' };
}

// One entry per signature, scoped to the current owner request. Keep pointers,
// never full results, in task state. A batch can contain at most 32 calls.
export class ToolLoop {
  constructor(readOnly, turn, recent = [], calls = []) {
    this.readOnly = readOnly;
    this.turn = turn;
    this.batch = new Map();
    this.signatures = new WeakMap();
    // Only exact ordered replays may reuse results from before a later command.
    this.batchKey = calls.length > 1 && calls.some(c => COMMANDS.has(c.name))
      ? sha256(stableJson(calls.map(c => this.signature(c)))) : null;
    this.recent = new Map(recent.filter(r => r.turn > turn - WINDOW
      && (r.failedCommand || !r.batchKey || r.batchKey === this.batchKey)).map(r => [r.sig, r]));
    this.tripped = null;
  }
  signature(call) {
    if (!this.signatures.has(call)) this.signatures.set(call, toolSignature(call));
    return this.signatures.get(call);
  }
  historyPages(search) {
    let count = 0;
    for (const row of this.recent.values()) if (row.search === search) count++;
    return count;
  }
  // Keep the parallel fast path for independent calls. An intercept is
  // processed in order so every provider call ID gets its own receipt.
  freshEnd(calls, start, end) {
    const seen = new Set(), pages = new Map();
    for (let i = start; i < end; i++) {
      const sig = this.signature(calls[i]);
      // A page over the limit must be stopped before it runs, not after.
      const search = historySearch(calls[i]);
      if (search !== null && !seen.has(sig)) {
        const count = pages.get(search) ?? this.historyPages(search);
        if (count >= pageLimit(search)) return i;
        pages.set(search, count + 1);
      }
      // The read broker coalesces duplicates without serializing unrelated reads.
      if (this.batch.has(sig) || this.recent.has(sig) || (!this.readOnly.has(calls[i].name) && seen.has(sig))) return i;
      seen.add(sig);
    }
    return end;
  }
  // Call in model order. Parallel groups are preflighted with freshEnd.
  take(call, lookup) {
    const sig = this.signature(call);
    if (this.batch.has(sig)) return deduped(this.batch.get(sig).id);
    this.batch.set(sig, call);
    if (isLivePoll(call)) return null;
    const prior = this.recent.get(sig);
    const search = historySearch(call);
    // A reused operation ID can return an old batch skip after an edit.
    // Only a different ID may request the command that never ran.
    const presses = prior?.pressable && (prior.presses || 0) < MAX_REPRESSES ? (prior.presses || 0) + 1 : 0;
    if (!prior || presses || (prior.batchSkipped && prior.callId !== call.id)) {
      const pages = search === null ? 0 : this.historyPages(search);
      if (search !== null && pages >= pageLimit(search)) {
        const entry = { sig, tool: call.name, callId: call.id, turn: this.turn, repeats: pages, search };
        this.recent.set(sig, entry);
        if (pages > pageLimit(search)) {
          entry.escape = true;
          this.tripped = entry;
          return { ok: false, skipped: true, error: { code: 'CIRCUIT_BREAKER_TRIGGERED', message: SYNTHESIZE } };
        }
        return { ok: false, skipped: true, code: 'HISTORY_PAGINATION_LIMIT',
          message: search ? 'Stop paging through this search. Try a more specific query, or act on what you have.'
            : 'Stop paging through unfiltered history. Pass a targeted query, or act on your workingSummary and workspace files.' };
      }
      if (!this.readOnly.has(call.name)) {
        // Live polls are only tracked in the batch. A click, process stop or
        // worker message makes the previous observation stale immediately.
        for (const [key, priorCall] of this.batch) {
          if (isLivePoll(priorCall)) this.batch.delete(key);
        }
        // Unknown tools, shell commands and even failed edits can change state.
        for (const [key, row] of this.recent) {
          if (this.readOnly.has(row.tool)) {
            this.recent.delete(key);
            this.batch.delete(key);
          }
        }
      }
      this.recent.set(sig, { sig, tool: call.name, callId: call.id, turn: this.turn, repeats: 0, ...(presses ? { presses } : {}), ...(search === null ? {} : { search }) });
      return null;
    }
    const repeats = prior.repeats + 1;
    const entry = { ...prior, turn: this.turn, repeats };
    this.recent.set(sig, entry);
    if (repeats >= 2) {
      entry.escape = true;
      this.tripped = entry;
      return { ok: false, skipped: true, error: { code: 'CIRCUIT_BREAKER_TRIGGERED', message: SYNTHESIZE } };
    }
    const output = lookup?.(prior.callId);
    const text = JSON.stringify(output);
    const priorOutput = text?.length > 3000 ? { preview: text.slice(0, 2900), truncated: true } : output;
    return { ok: output?.ok !== false, skipped: true, code: 'REPEAT_DETECTED', firstCallId: prior.callId, priorOutput,
      message: 'Already attempted. Use the prior result. Do not fetch or execute identical arguments again.' };
  }
  afterEffect(call, result, previousHash) {
    if (call.name === 'browser.act' && !result?.skipped) {
      const row = this.recent.get(this.signature(call));
      if (row && result?.error?.code === 'BROWSER_ELEMENT_OCCLUDED' && !result.error.actionDispatched) row.occluded = true;
      if (row && result?.ok && result.dialogChanged) row.dialogOpen = result.dialogOpen;
    }
    if (call.name === 'process.run' && result?.skipped && result.code === 'DEDUPED_IN_BATCH') {
      const row = this.recent.get(this.signature(call));
      if (row?.callId === call.id) row.batchSkipped = true;
    }
    const isFailedCommand = COMMANDS.has(call.name) && !isLivePoll(call) && !result?.skipped
      && (result?.ok === false || (Number.isInteger(result?.exitCode) && result.exitCode !== 0));
    if (isFailedCommand) {
      const row = this.recent.get(this.signature(call));
      if (row) {
        row.failedCommand = true;
        delete row.batchKey;
      }
    }
    if (!result?.ok || result.skipped) return;
    if (isTextRead(call)) {
      const row = this.recent.get(this.signature(call));
      if (row) row.textRead = true;
      return;
    }
    const opened = call.name === 'browser.open' && result.url;
    const closed = call.name === 'browser.close' && result.closed === true;
    const action = call.name === 'browser.act' && call.args?.action;
    if (action && PREVIEW_ACTIONS.has(action) && !call.args.submit) {
      const row = this.recent.get(this.signature(call));
      if (row) row.previewPage = previewPage(result.url);
    }
    if (opened || closed || (action && !['wait', 'hover', 'scroll'].includes(action))) {
      // A new local document needs fresh input. Keep the batch guard, remote
      // actions, failed dispatches and reload itself protected against repeats.
      // Navigating to a different URL makes returning to a previously visited URL
      // stateful rather than an idempotent duplicate, and invalidates prior page evals.
      // A distinct interactive click/type/select on a localhost SPA also changes
      // page state so prior-turn actions on that page (e.g. selecting a second
      // item and re-clicking Submit/Launch) are not blocked as duplicates, while
      // same-turn batch replays and immediate repeats remain caught.
      const currentSig = this.signature(call);
      const page = (opened || action === 'reload') && previewPage(result.url);
      const actPage = action && PREVIEW_ACTIONS.has(action) && previewPage(result.url);
      for (const [key, row] of this.recent) {
        if (row.textRead
            || (closed && row.tool === 'browser.open')
            || (opened && row.tool === 'browser.close')
            || (opened && row.tool === 'browser.open' && key !== currentSig)
            || (opened && row.tool === 'browser.eval')
            || (row.previewPage && row.previewPage === page)) this.recent.delete(key);
        // Pressing something else may have made an earlier press useful again, but not forever.
        else if (actPage && row.previewPage === actPage && key !== currentSig && row.turn < this.turn) row.pressable = true;
      }
    }
    if ((call.name === 'browser.act' || call.name === 'browser.open' || call.name === 'browser.snapshot')
        && typeof result.dialogOpen === 'boolean') {
      // A shared control can keep its ref across openings. Expire a confirmed
      // transition only after observing the opposite state. Leave the batch
      // guard, submissions and ambiguous dispatches intact.
      for (const [key, row] of this.recent) {
        const reversed = row.dialogOpen !== undefined && row.dialogOpen !== result.dialogOpen;
        if (reversed || (row.occluded && result.dialogChanged && !result.dialogOpen)) this.recent.delete(key);
      }
    }
    const currentSig = this.signature(call);
    const edited = (FILE_EDITS.has(call.name) && (result.deleted || result.to || result.sha256 !== previousHash))
      || (call.name === 'agent.adopt' && Boolean(result.appliedPaths?.length || result.deletedPaths?.length));
    const externalChanged = EXTERNAL_STATE_TOOLS.has(call.name) && !isLivePoll(call);
    const command = COMMANDS.has(call.name) && !isLivePoll(call) && !isFailedCommand;
    if (!edited && !externalChanged && !command) return;
    for (const [key, row] of this.recent) {
      if (row.tool === 'check.run') {
        this.recent.delete(key);
        this.batch.delete(key);
      } else if (COMMANDS.has(row.tool) && key !== currentSig) {
        if (row.failedCommand && !edited && !externalChanged) {
          continue;
        }
        if (command && row.turn === this.turn && this.batchKey) {
          this.recent.set(key, { ...row, batchKey: this.batchKey });
        } else {
          this.recent.delete(key);
        }
      }
    }
  }
  warning(provider, response, context) {
    const input = Number(response.usage?.prompt_tokens ?? response.usage?.input_tokens);
    const measured = Number.isFinite(input) && input > 0;
    return { level: 'warn', code: 'CIRCUIT_BREAKER_TRIGGERED', model: response.model || provider.model || provider.id,
      contextTokens: measured ? input : Math.ceil((context.manifest?.bytes || 0) / 4),
      estimated: !measured, tool: this.tripped.tool, repeatCount: this.tripped.repeats };
  }
}

export function synthesisTurn(context) {
  return { ...context, tools: [], toolChoice: 'none',
    task: { ...context.task, overseerGuidance: SYNTHESIZE, recoverySummary: { code: 'CIRCUIT_BREAKER_TRIGGERED', message: SYNTHESIZE } } };
}
