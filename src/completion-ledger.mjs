import { isArtifactCheck } from './artifact-checks.mjs';
/* Request-anchored completion ledger and canonical journal-derived task status view. */
import { createHash } from 'node:crypto';

const DELIVERABLE_FILE_RE = /\b([A-Za-z0-9._/-]+\.(?:md|mjs|js|ts|tsx|jsx|py|rs|go|json|yaml|yml|toml|html|css|sh|sql))\b/g;
const RESEARCH_INTENT_RE = /\b(?:research|investigate|audit|analy[sz]e|explain|summari[sz]e|compare|inspect|trace|explore|review|find out|what is|how does|why does)\b/i;
const DELIVERABLE_INTENT_RE = /\b(?:write|create|build|implement|fix|edit|patch|refactor|generate|produce|deliver|add tests?|readme)\b/i;

function normalizePath(p) {
  return String(p || '').trim().replace(/^\.\//, '');
}

/** Extract explicit required deliverables from the owner's objective, constraints, and checks. */
export function buildInitialCompletionLedger(task) {
  const objective = String(task?.objective || '');
  const constraints = Array.isArray(task?.constraints) ? task.constraints.filter(c => typeof c === 'string') : [];
  const followups = Array.isArray(task?.followups) ? task.followups.map(f => String(f?.message || '')) : [];
  const combined = [objective, ...constraints, ...followups.slice(-3)].join('\n');

  const deliverables = [];
  const seen = new Set();
  const addDeliverable = (id, label, kind, target = null) => {
    const key = `${kind}:${id.toLowerCase()}`;
    if (seen.has(key) || deliverables.length >= 12) return;
    seen.add(key);
    deliverables.push({ id, label, kind, target });
  };

  // Explicit file deliverables mentioned in objective/constraints (e.g. README.md, verify.test.mjs)
  for (const m of combined.matchAll(DELIVERABLE_FILE_RE)) {
    const raw = normalizePath(m[1]);
    if (!raw || raw.startsWith('http') || raw.includes('..')) continue;
    // Only treat as a required deliverable when the prompt/constraint asks to write/create/produce/update it
    const idx = m.index || 0;
    const windowText = combined.slice(Math.max(0, idx - 60), Math.min(combined.length, idx + raw.length + 40));
    if (/\b(?:write|create|produce|deliver|include|add|update|fix|edit|patch|must\s+(?:have|include|produce|run)|readme)\b/i.test(windowText)) {
      addDeliverable(raw, `Deliver ${raw}`, 'file', raw);
    }
  }

  // Explicit README requirement
  if (/\breadme\b/i.test(combined) && !deliverables.some(d => /^readme/i.test(d.id))) {
    addDeliverable('README.md', 'Deliver README.md', 'file', 'README.md');
  }

  // Explicit executable test requirement
  if (/\b(?:executable tests?|unit tests?|run tests?|node --test|pytest|npm test)\b/i.test(combined)) {
    addDeliverable('executable-tests', 'Run and pass executable tests', 'test', null);
  }

  // Configured acceptance checks
  if (Array.isArray(task?.checks)) {
    for (const chk of task.checks) {
      const name = String(chk?.name || chk?.command || 'check').slice(0, 100);
      addDeliverable(`check:${name}`, `Pass check: ${name}`, 'check', name);
    }
  }

  const hasDeliverableIntent = deliverables.length > 0 || DELIVERABLE_INTENT_RE.test(combined) || Boolean(task?.checks?.length);
  const isPureResearch = !hasDeliverableIntent && (RESEARCH_INTENT_RE.test(combined) || task?.workspaceKind === 'conversation' || Boolean(task?.planMode));

  return {
    taskKind: isPureResearch ? 'research' : 'deliverable',
    requiredDeliverables: deliverables,
    completedRequirements: [],
    evidence: [],
    nextUnresolvedStep: deliverables[0]?.label || (isPureResearch ? 'Gather evidence and synthesize answer' : null),
  };
}

// A cached observation is reusable only while its operation history and task contract agree.
// Keep content out of this projection; the existing workspace snapshot owns file bytes.
const _opRevisionCache = new WeakMap();
function operationRevision(operations) {
  const cacheable = Array.isArray(operations) && Object.isFrozen(operations);
  if (cacheable) {
    const hit = _opRevisionCache.get(operations);
    if (hit !== undefined) return hit;
  }
  const digest = createHash('sha256').update(JSON.stringify(operations.map(op => [
    op.id, op.name, op.status, op.epoch, op.finishedAt, op.postHash,
    op.args?.path, op.args?.from, op.args?.to,
    op.result?.path, op.result?.sha256, op.result?.status, op.result?.ok,
  ]))).digest('hex');
  if (cacheable) _opRevisionCache.set(operations, digest);
  return digest;
}

function isTestCommand(command) {
  // This recognizes only a registered check's command, never arbitrary process output.
  return /^(?:npm (?:test|run test)|pnpm (?:test|run test)|yarn (?:test|run test)|node --test|pytest|python(?:3)? -m pytest|cargo test|go test|(?:npx )?(?:vitest|jest|mocha))(?:\s|$)/.test(String(command || '').trim());
}

/** Recompute progress from observed files and the current snapshot-bound verification. */
export function computeCompletionLedger(task, events = [], operations = [], { snapshot = null } = {}) {
  const base = buildInitialCompletionLedger(task);
  const contractVersion = task?.contractVersion || 1;
  const revision = operationRevision(operations);
  const cached = task?.completionLedger?.observation;
  const hasUnresolved = operations.some(op => !['succeeded', 'failed'].includes(op.status));
  const observation = snapshot ? {
    contractVersion, epoch: task?.epoch || 0, observedAt: new Date().toISOString(), operationRevision: revision, snapshotHash: snapshot.snapshotHash,
    files: snapshot.files.map(file => ({ path: normalizePath(file.path), sha256: file.sha256 })),
  } : cached?.contractVersion === contractVersion && cached.epoch === (task?.epoch || 0) && cached.operationRevision === revision ? cached : null;
  const files = new Map((observation?.files || []).map(file => [file.path, file]));
  const completedRequirements = [], evidence = [], completedSet = new Set();
  const markComplete = (req, kind, ref, detail, extra = {}) => {
    completedSet.add(req.id);
    completedRequirements.push({ id: req.id, label: req.label, ...extra });
    if (evidence.length < 12) evidence.push({ kind, ref, detail, snapshotHash: observation?.snapshotHash, contractVersion, ...extra });
  };
  const writtenPaths = new Set();
  let observationCount = 0;
  for (const op of operations) {
    if (op.status !== 'succeeded' || op.result?.ok === false || op.result?.skipped) continue;
    if (['repo.delete', 'repo.move'].includes(op.name)) writtenPaths.delete(normalizePath(op.args?.from || op.args?.path));
    if (['repo.write', 'repo.patch', 'repo.move', 'repo.copy'].includes(op.name)) {
      const target = ['repo.move', 'repo.copy'].includes(op.name) ? op.args?.to : op.args?.path;
      if (target) writtenPaths.add(normalizePath(target));
    } else if (!['task.todo', 'check.run', 'repo.delete'].includes(op.name)) observationCount++;
  }
  // Shell-created artifacts also count, but only when observed against the initial snapshot.
  const initial = new Map((task?.initialSnapshot?.files || []).map(file => [normalizePath(file.path), file.sha256]));
  if (task?.initialSnapshot && !hasUnresolved) {
    for (const [name, file] of files) if (!initial.has(name) || (file.sha256 && initial.get(name) !== file.sha256)) writtenPaths.add(name);
  }
  for (const name of writtenPaths) if (!files.has(name) || hasUnresolved) writtenPaths.delete(name);
  for (const req of base.requiredDeliverables) {
    if (req.kind === 'file' && writtenPaths.has(normalizePath(req.target))) {
      markComplete(req, 'file', req.target, 'Present in the observed workspace; content correctness is not established by presence.', { sha256: files.get(normalizePath(req.target)).sha256 });
    }
  }

  // Do not resurrect old pass events or infer tests from words in a shell command.
  // The runtime clears verification on mutation and replaces it after every evaluation.
  const verification = task?.verification;
  const registeredChecks = task?.checks || [];
  const passedChecks = registeredChecks.filter(check => verification?.checks?.some(result =>
    result.name === check.name && result.command === check.command && result.status === 'pass'
    && (isArtifactCheck(check) ? result.kind === (/^\s*@file\b/i.test(check.command) ? 'file' : 'json') && Boolean(result.artifactHash) && result.artifactHash === files.get(result.artifactPath)?.sha256 : result.exitCode === 0)));
  const currentVerification = !hasUnresolved && observation?.snapshotHash
    && verification?.snapshotHash === observation.snapshotHash
    && verification.contractVersion === contractVersion
    && verification.status === 'pass' && verification.checks?.length > 0
    && !verification.detachedObserved && !verification.outcomeUncertain && !verification.drainUncertain
    && verification.checks.every(check => check.status === 'pass' && !check.timedOut && !check.cancelled
      && !check.detachedObserved && !check.outcomeUncertain && !check.drainUncertain)
    && (!registeredChecks.length || (task.checksContractVersion === contractVersion && passedChecks.length === registeredChecks.length));
  let passedTestRun = false;
  if (currentVerification && task.checksContractVersion === contractVersion) {
    for (const req of base.requiredDeliverables) {
      if (req.kind === 'check' && passedChecks.some(check => req.target === check.name)) {
        markComplete(req, 'check', req.target, 'Current registered check passed; coverage is limited to its assertions.');
      }
    }
    passedTestRun = passedChecks.some(check => isTestCommand(check.command));
    const testReq = base.requiredDeliverables.find(req => req.kind === 'test');
    if (testReq && passedTestRun) markComplete(testReq, 'check', 'registered-tests', 'Registered test command passed against this snapshot.');
  }
  if (base.taskKind === 'research' && observationCount > 0) {
    markComplete({ id: 'research-evidence', label: 'Gather supporting research evidence' }, 'observation', `${observationCount} observations`, 'Observations recorded; relevance and synthesis are not independently verified.');
  }
  for (const name of writtenPaths) {
    if (evidence.length >= 12) break;
    if (!evidence.some(item => item.kind === 'file' && item.ref === name)) evidence.push({ kind: 'file', ref: name, detail: 'Observed workspace artifact', snapshotHash: observation.snapshotHash, sha256: files.get(name).sha256 });
  }
  return {
    ...base, completedRequirements, evidence, observation,
    nextUnresolvedStep: base.requiredDeliverables.find(req => !completedSet.has(req.id))?.label
      || (base.taskKind === 'research' && observationCount === 0 ? 'Gather evidence and answer the request' : null),
    writtenFileCount: writtenPaths.size, passedTestRun, passedCheckEval: Boolean(currentVerification), observationCount,
  };
}

/**
 * Derive a canonical, journal-backed status view that always agrees with what the runtime is doing:
 * currentAction, lastMeaningfulProgress, recoveryReason, blocker, and completionLedger.
 */
export function deriveTaskStatusView(task, { events = [], operations = [], liveRun = false, draining = false } = {}) {
  const status = String(task?.status || 'queued');
  const review = status === 'waiting_input' && task.blocker?.code === 'UNREGISTERED_ACCEPTANCE' &&
    !task.pendingApproval && !task.pendingQuestion && !task.pendingMessages?.length && !task.deferredMessages?.length;
  const unresolvedOps = (operations || []).filter(op => !['succeeded', 'failed'].includes(op.status));
  const recentEvents = Array.isArray(events) ? events : [];

  // 1. Recovery reason from journal (most recent recovery.started, model.switched, or stall coaching)
  let recoveryReason = null;
  for (let i = recentEvents.length - 1; i >= 0; i--) {
    const ev = recentEvents[i];
    if (ev?.type === 'recovery.started') {
      recoveryReason = ev.data?.incident?.message || ev.data?.diagnosis || 'Recovery initiated';
      break;
    }
    if (ev?.type === 'model.switched') {
      recoveryReason = ev.data?.reason || `Switched provider to ${ev.data?.to || task?.providerId || 'fallback'}`;
      break;
    }
    if (ev?.type === 'recovery.coached') {
      recoveryReason = ev.data?.reason || 'Issued bounded coaching for repeated observations';
      break;
    }
  }

  // 2. Last meaningful progress from progressState or durable journal
  const ps = task?.progressState;
  let lastMeaningfulProgress = ps?.lastProgressSummary
    ? {
        kind: ps.lastProgressKind || 'observation',
        summary: ps.lastProgressSummary,
        call: ps.lastProgressCall || 0,
        at: ps.lastProgressAt || null,
      }
    : null;
  if (!lastMeaningfulProgress) {
    for (let i = recentEvents.length - 1; i >= 0; i--) {
      const ev = recentEvents[i];
      if (ev?.type === 'evaluation.completed' && ev.data?.status === 'pass') {
        lastMeaningfulProgress = { kind: 'verification', summary: 'Verification checks passed', call: task?.calls || 0, at: ev.time || null };
        break;
      }
      if (ev?.type === 'workspace.changed') {
        lastMeaningfulProgress = { kind: 'artifact', summary: 'Workspace files updated', call: task?.calls || 0, at: ev.time || null };
        break;
      }
      if (ev?.type === 'tool.completed' && !ev.data?.result?.skipped && ev.data?.name && ev.data.name !== 'task.todo') {
        lastMeaningfulProgress = { kind: 'observation', summary: `Completed ${ev.data.name}`, call: task?.calls || 0, at: ev.time || null };
        break;
      }
      if (ev?.type === 'model.response' && ev.data?.response?.type === 'message') {
        lastMeaningfulProgress = { kind: 'response', summary: 'Published assistant response', call: task?.calls || 0, at: ev.time || null };
        break;
      }
    }
  }

  // 3. Current action (guaranteed to agree with live runtime state + journal)
  let currentAction = 'Idle';
  const activeOp = unresolvedOps.at(-1);
  if (task?.pendingApproval) {
    currentAction = `Waiting for owner approval: ${task.pendingApproval.tool || 'tool'}`;
  } else if (status === 'completed') {
    currentAction = 'Completed';
  } else if (status === 'cancelled') {
    currentAction = 'Cancelled';
  } else if (status === 'paused_budget') {
    currentAction = `Paused at call budget (${task?.calls || 0}/${task?.policy?.maxCalls || 0})`;
  } else if (status === 'blocked') {
    currentAction = task?.blocker?.message || 'Blocked';
  } else if (status === 'waiting_input') {
    currentAction = review ? (task.finishCheck?.gaps?.length ? 'Not finished' : 'Ready for review') : task?.blocker?.message || 'Needs input';
  } else if (status === 'paused') {
    currentAction = draining ? 'Pausing (settling active work)' : 'Paused';
  } else if (status === 'verifying') {
    currentAction = 'Running independent verification checks';
  } else if (status === 'recovering') {
    currentAction = recoveryReason ? `Recovering: ${String(recoveryReason).slice(0, 120)}` : 'Recovering from incident';
  } else if (activeOp) {
    currentAction = `Executing ${activeOp.name || 'tool'}`;
  } else if (status === 'running' || liveRun) {
    currentAction = task?.liveFocus
      ? task.liveFocus
      : `Reasoning with ${task?.providerId || 'model'} (call ${task?.calls || 0})`;
  } else if (status === 'queued') {
    currentAction = 'Queued to run';
  }

  const blocker = !review && task?.blocker
    ? { code: task.blocker.code || 'BLOCKED', message: String(task.blocker.message || 'Task blocked').slice(0, 400) }
    : (unresolvedOps.length > 0 && !['running', 'recovering', 'verifying'].includes(status)
        ? { code: 'OUTCOME_UNKNOWN', message: `${unresolvedOps.length} unresolved operation(s) require reconciliation.` }
        : null);

  const completionLedger = computeCompletionLedger(task, recentEvents, operations);

  return {
    phase: review ? 'ready_for_review' : status,
    currentAction,
    lastMeaningfulProgress,
    recoveryReason,
    blocker,
    unresolvedOperations: unresolvedOps.length,
    completionLedger,
  };
}
