/* Single-owner observation-based progress tracker and recovery decision controller. */
import { READ_ONLY_TOOLS, sha256, stableJson } from './broker.mjs';

const VOLATILE_OBS_KEYS = new Set([
  'durationMs', 'timestamp', 'time', 'startedAt', 'endedAt', 'updatedAt',
  'createdAt', 'pid', 'elapsedMs', 'latencyMs', 'requestId', 'seq', 'id',
]);

const BOOKKEEPING_TOOLS = new Set(['task.todo']);
const ARTIFACT_WRITE_TOOLS = new Set(['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy', 'git.commit']);
const MAX_OBSERVATION_HASHES = 160;

/** Strip volatile timing/id metadata so identical observations hash identically. */
function stripVolatileFields(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 16000 ? `${value.slice(0, 12000)}|${sha256(value)}` : value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const capped = value.length > 60 ? value.slice(0, 60) : value;
    return capped.map(item => stripVolatileFields(item, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE_OBS_KEYS.has(key)) continue;
    out[key] = stripVolatileFields(value[key], depth + 1);
  }
  return out;
}

// Use returned evidence, not changing search terms, call IDs or browser refs.
// Empty results can be informative, but cannot sustain a run indefinitely.
function inspectionEvidence(name, result) {
  if (!result?.ok || result.skipped || result.error) return null;
  if (name === 'repo.read' && result.content?.trim()) {
    return [result.path, result.offset, result.content];
  }
  if (name === 'agent.wait' && result.workers?.length) return result.workers;
  if (name === 'process.logs' && (result.stdout || result.stderr)) return [result.stdout, result.stderr, result.running];
  if (name === 'web.fetch') return result.content?.trim() || null;
  if (name === 'browser.open' || name === 'browser.act' || name === 'browser.snapshot') return result.text?.trim() || null;
  if (name === 'git.diff') return result.diff?.trim() || null;
  if (name === 'git.log') return result.log?.trim() || null;
  if (!READ_ONLY_TOOLS.has(name)) return null;
  const rows = result.matches ?? result.files ?? result.results ?? result.memories ?? result.conversations;
  if (Array.isArray(rows) && rows.length) return rows;
  if (result.symbols?.length || result.references?.length) return [result.symbols, result.references];
  return null;
}

/** Compute a stable observation digest for one executed tool call and its result. */
export function hashToolObservation(call, result, evidence = inspectionEvidence(call?.name, result)) {
  const name = String(call?.name || 'unknown');
  if (evidence !== null) return `${name}:${sha256(stableJson(stripVolatileFields(evidence))).slice(0, 20)}`;
  const args = stripVolatileFields(call?.args || {});
  const obs = stripVolatileFields(result || {});
  return `${name}:${sha256(stableJson([name, args, obs])).slice(0, 20)}`;
}

/** Create or normalize persisted per-task progress state. */
export function normalizeProgressState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const noArtifactTurns = Number.isInteger(s.noArtifactTurns) && s.noArtifactTurns >= 0 ? s.noArtifactTurns : 0;
  return {
    seenObservationHashes: Array.isArray(s.seenObservationHashes) ? s.seenObservationHashes.slice(-MAX_OBSERVATION_HASHES) : [],
    noNewObservationTurns: Number.isInteger(s.noNewObservationTurns) && s.noNewObservationTurns >= 0 ? s.noNewObservationTurns : 0,
    noArtifactTurns,
    noEvidenceTurns: Number.isInteger(s.noEvidenceTurns) && s.noEvidenceTurns >= 0 ? s.noEvidenceTurns : noArtifactTurns,
    identicalSignatureTurns: Number.isInteger(s.identicalSignatureTurns) && s.identicalSignatureTurns >= 0 ? s.identicalSignatureTurns : 0,
    lastActionSignature: typeof s.lastActionSignature === 'string' ? s.lastActionSignature : null,
    coachCount: Number.isInteger(s.coachCount) && s.coachCount >= 0 ? s.coachCount : 0,
    noArtifactCoachCount: Number.isInteger(s.noArtifactCoachCount) && s.noArtifactCoachCount >= 0 ? s.noArtifactCoachCount : 0,
    lastCoachedAtCall: Number.isInteger(s.lastCoachedAtCall) ? s.lastCoachedAtCall : null,
    totalNewObservations: Number.isInteger(s.totalNewObservations) && s.totalNewObservations >= 0 ? s.totalNewObservations : 0,
    lastProgressKind: typeof s.lastProgressKind === 'string' ? s.lastProgressKind : null,
    lastProgressSummary: typeof s.lastProgressSummary === 'string' ? s.lastProgressSummary : null,
    lastProgressCall: Number.isInteger(s.lastProgressCall) ? s.lastProgressCall : 0,
    lastProgressAt: typeof s.lastProgressAt === 'string' ? s.lastProgressAt : null,
  };
}

/**
 * Evaluate a completed tool turn strictly from observable evidence:
 * - workspace snapshot changes (artifact progress)
 * - newly satisfied completion requirements / passing checks
 * - novel tool observations, including substantive inspection results
 */
export function evaluateTurnProgress(rawState, {
  calls = [],
  observations = [],
  beforeSnapshotHash = null,
  afterSnapshotHash = null,
  requirementProgress = false,
  checkPassed = false,
  callNumber = 0,
  nowIso = new Date().toISOString(),
} = {}) {
  const prev = normalizeProgressState(rawState);
  const workspaceChanged = Boolean(beforeSnapshotHash && afterSnapshotHash && beforeSnapshotHash !== afterSnapshotHash);
  const actionSignature = sha256(stableJson([
    beforeSnapshotHash || '',
    calls.map(c => ({ name: c?.name || '', args: c?.args || {} })),
  ]));

  const seen = new Set(prev.seenObservationHashes);
  const newObsHashes = [];
  let nonBookkeepingCount = 0;
  let explicitArtifactWrite = false;
  let hasFreshEvidence = false;

  const obsByCallId = new Map();
  for (const obs of observations) {
    if (obs?.callId) obsByCallId.set(obs.callId, obs);
  }
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const name = String(call?.name || '');
    const obs = obsByCallId.size ? obsByCallId.get(call?.id) : observations[i];
    if (!obs?.result || obs.result.skipped || obs.result.ok === false || obs.result.error) continue;
    // A successful write can be a no-op. Prefer a real snapshot comparison
    // whenever both ends of the turn are available.
    if ((!beforeSnapshotHash || !afterSnapshotHash) && ARTIFACT_WRITE_TOOLS.has(name) && obs.result.ok === true) explicitArtifactWrite = true;
    if (BOOKKEEPING_TOOLS.has(name)) continue;
    nonBookkeepingCount += 1;
    const evidence = inspectionEvidence(name, obs.result);
    const obsHash = hashToolObservation(call, obs.result, evidence);
    if (!seen.has(obsHash)) {
      if (evidence !== null) hasFreshEvidence = true;
      seen.add(obsHash);
      newObsHashes.push(obsHash);
    }
  }

  const hasNewObservation = newObsHashes.length > 0;
  const madeArtifactProgress = workspaceChanged || checkPassed || requirementProgress;
  const madeAnyProgress = madeArtifactProgress || hasNewObservation;

  let next = {
    ...prev,
    seenObservationHashes: [...seen].slice(-MAX_OBSERVATION_HASHES),
    totalNewObservations: prev.totalNewObservations + newObsHashes.length,
  };

  if (madeArtifactProgress) {
    const summary = checkPassed
      ? 'Verification checks passed'
      : workspaceChanged
        ? `Updated workspace artifacts (${calls.map(c => c.name).filter((v, idx, arr) => arr.indexOf(v) === idx).slice(0, 3).join(', ')})`
        : 'Satisfied task requirement';
    next = {
      ...next,
      noNewObservationTurns: 0,
      noArtifactTurns: 0,
      noEvidenceTurns: 0,
      identicalSignatureTurns: 0,
      lastActionSignature: null,
      coachCount: 0,
      noArtifactCoachCount: 0,
      lastCoachedAtCall: null,
      lastProgressKind: checkPassed ? 'verification' : 'artifact',
      lastProgressSummary: summary,
      lastProgressCall: callNumber,
      lastProgressAt: nowIso,
    };
  } else {
    next.identicalSignatureTurns = prev.lastActionSignature === actionSignature ? prev.identicalSignatureTurns + 1 : 1;
    next.lastActionSignature = actionSignature;
    next.noArtifactTurns = explicitArtifactWrite ? 0 : prev.noArtifactTurns + 1;
    // Preserve the real no-write streak for verification probes and telemetry.
    next.noEvidenceTurns = explicitArtifactWrite || hasFreshEvidence ? 0 : prev.noEvidenceTurns + 1;
    if (explicitArtifactWrite || hasFreshEvidence) next.noArtifactCoachCount = 0;
    if (hasFreshEvidence) {
      next.identicalSignatureTurns = 0;
      next.coachCount = 0;
      next.lastCoachedAtCall = null;
    }
    if (hasNewObservation) {
      next.noNewObservationTurns = 0;
      next.lastProgressKind = 'observation';
      next.lastProgressSummary = `Gathered ${newObsHashes.length} new observation${newObsHashes.length === 1 ? '' : 's'} (${calls.filter(c => !BOOKKEEPING_TOOLS.has(c.name)).map(c => c.name).filter((v, idx, arr) => arr.indexOf(v) === idx).slice(0, 3).join(', ')})`;
      next.lastProgressCall = callNumber;
      next.lastProgressAt = nowIso;
    } else {
      // Pure bookkeeping (e.g. task.todo alone) or repeated identical observations do NOT reset stall tracking.
      next.noNewObservationTurns = prev.noNewObservationTurns + 1;
    }
  }

  return {
    state: next,
    workspaceChanged,
    hasNewObservation,
    newObservationCount: newObsHashes.length,
    nonBookkeepingCount,
    hasFreshEvidence,
    madeArtifactProgress,
    madeAnyProgress,
  };
}

/**
 * Single owner of turn-level recovery decisions:
 * returns one action in { continue, coach, change_strategy, switch_model, stop }.
 */
export function decideTurnAction({
  task,
  progressState,
  hasUnresolvedOps = false,
  cancelled = false,
  hasEligibleFallback = false,
  callsSinceSwitch = 0,
  completionLedger = null,
} = {}) {
  const state = normalizeProgressState(progressState);
  const policy = task?.policy || {};
  const calls = Number(task?.calls || 0);
  const maxCalls = Number(policy.maxCalls || 5000);

  if (cancelled) {
    return { action: 'stop', code: 'CANCELLED', reason: 'Task execution was cancelled.', nextState: state };
  }
  if (hasUnresolvedOps) {
    return {
      action: 'stop',
      code: 'OUTCOME_UNKNOWN',
      reason: 'Unresolved tool or command effects require owner reconciliation before retrying or switching models.',
      nextState: state,
    };
  }
  if (calls >= maxCalls) {
    return {
      action: 'stop',
      code: 'CALL_BUDGET',
      reason: `Reached call budget ceiling (${calls}/${maxCalls}).`,
      nextState: state,
    };
  }
  if (task?.planMode) {
    return { action: 'continue', code: null, reason: 'Plan mode active.', nextState: state };
  }

  const maxNoProgress = Math.max(2, Number(policy.maxNoProgressTurns || 6));
  const isFixture = Boolean(task?.fixtureId);
  const coachThreshold = isFixture ? 2 : 3;
  const recoverThreshold = Math.min(maxNoProgress, isFixture ? 4 : 5);
  const mode = String(policy.mode || 'adaptive');
  const autoRecoverAllowed = mode !== 'ask' && Number(policy.maxAttempts ?? 15) > 0;

  // 1. Exact identical call signature repeated without changing workspace
  if (state.identicalSignatureTurns >= maxNoProgress && callsSinceSwitch >= 2) {
    const resetState = { ...state, identicalSignatureTurns: 0, noNewObservationTurns: 0 };
    if (!autoRecoverAllowed) {
      return { action: 'stop', code: 'NO_PROGRESS', reason: 'Equivalent tool actions repeated without changing the project or producing new evidence.', compactReason: 'stall', nextState: resetState };
    }
    const action = (mode === 'switch_model' || (hasEligibleFallback && state.coachCount > 0)) ? 'switch_model' : 'change_strategy';
    return {
      action,
      code: 'NO_PROGRESS',
      reason: 'Equivalent tool actions repeated without changing the project or producing new evidence.',
      compactReason: 'stall',
      nextState: resetState,
    };
  }

  // 2. Repeated observations or bookkeeping-only turns (zero new observations, zero artifact progress)
  if (state.noNewObservationTurns >= recoverThreshold && callsSinceSwitch >= 2) {
    if (!autoRecoverAllowed) {
      return {
        action: 'stop',
        code: 'NO_PROGRESS',
        reason: `No new observations or deliverables after ${state.noNewObservationTurns} turns.`,
        compactReason: 'stall_repeated_observations',
        nextState: { ...state, noNewObservationTurns: 0, identicalSignatureTurns: 0 },
      };
    }
    const shouldSwitch = mode === 'switch_model'
      || (mode === 'adaptive' && !isFixture && hasEligibleFallback)
      || (['adaptive', 'hybrid'].includes(mode) && hasEligibleFallback && state.coachCount >= 1);
    return {
      action: shouldSwitch ? 'switch_model' : 'change_strategy',
      code: 'NO_PROGRESS',
      reason: `Repeated prior observations without new evidence or deliverables for ${state.noNewObservationTurns} turns.`,
      compactReason: 'stall_repeated_observations',
      nextState: { ...state, noNewObservationTurns: 0, identicalSignatureTurns: 0, coachCount: 0, lastCoachedAtCall: null },
    };
  }

  if (state.noNewObservationTurns >= coachThreshold && state.coachCount === 0 && callsSinceSwitch >= 2) {
    const unresolved = completionLedger?.nextUnresolvedStep
      ? ` Next unresolved requirement: ${completionLedger.nextUnresolvedStep}.`
      : '';
    return {
      action: 'coach',
      code: 'STALL_COACH',
      reason: `No new observations in ${state.noNewObservationTurns} consecutive turns; issuing bounded coaching.`,
      guidance: `Your last ${state.noNewObservationTurns} turns repeated prior observations or bookkeeping without new evidence or deliverable changes.${unresolved} Stop repeating identical checks and directly write the next required deliverable or synthesize your final answer now.`,
      nextState: {
        ...state,
        coachCount: state.coachCount + 1,
        lastCoachedAtCall: calls,
      },
    };
  }

  // 3. Bound empty or cosmetic inspections even when arguments keep changing.
  if (!isFixture && callsSinceSwitch >= 2) {
    const isReadOnlyMode = task?.workspaceMode === 'live_ro';
    const stopLimit = isReadOnlyMode ? 48 : 32;
    if (state.noEvidenceTurns >= stopLimit && state.noArtifactCoachCount >= 2) {
      return {
        action: 'stop',
        code: 'NO_PROGRESS',
        reason: `Stopped after ${state.noEvidenceTurns} consecutive inspection turns without new evidence or deliverables.`,
        compactReason: 'stall_no_artifacts',
        nextState: { ...state, noNewObservationTurns: 0, identicalSignatureTurns: 0 },
      };
    }
    if (state.noEvidenceTurns >= 24 && state.noArtifactCoachCount === 1) {
      if (!autoRecoverAllowed) {
        return {
          action: 'stop',
          code: 'NO_PROGRESS',
          reason: `Stopped after ${state.noEvidenceTurns} consecutive inspection turns without new evidence or deliverables.`,
          compactReason: 'stall_no_artifacts',
          nextState: { ...state, noNewObservationTurns: 0, identicalSignatureTurns: 0 },
        };
      }
      const action = (mode === 'switch_model' || (['adaptive', 'hybrid'].includes(mode) && hasEligibleFallback))
        ? 'switch_model'
        : 'change_strategy';
      return {
        action,
        code: 'NO_PROGRESS',
        reason: `Still inspecting without new evidence or deliverables after ${state.noEvidenceTurns} consecutive turns.`,
        compactReason: 'stall_no_artifacts',
        nextState: {
          ...state,
          noNewObservationTurns: 0,
          identicalSignatureTurns: 0,
          noArtifactCoachCount: 2,
          lastCoachedAtCall: calls,
        },
      };
    }
    if (state.noEvidenceTurns >= 14 && state.noArtifactCoachCount === 0) {
      const unresolved = completionLedger?.nextUnresolvedStep
        ? ` Next unresolved requirement: ${completionLedger.nextUnresolvedStep}.`
        : '';
      const directive = isReadOnlyMode
        ? 'Synthesize your findings and respond directly to the user now (or report what is blocking you).'
        : 'Stop gathering more references and either write the requested deliverable to the workspace now or respond directly to the user explaining what is blocking you.';
      return {
        action: 'coach',
        code: 'NO_ARTIFACT_COACH',
        reason: `${state.noEvidenceTurns} consecutive tool turns without new evidence or deliverables.`,
        guidance: `You have executed ${state.noEvidenceTurns} consecutive inspection turns without new evidence or deliverables.${unresolved} ${directive}`,
        nextState: {
          ...state,
          noArtifactCoachCount: 1,
          lastCoachedAtCall: calls,
        },
      };
    }
  }

  // 4. Useful research (new observations every turn!) continues WITHOUT false stall warnings.
  return {
    action: 'continue',
    code: null,
    reason: state.lastProgressSummary || 'Making observable progress.',
    nextState: state,
  };
}
