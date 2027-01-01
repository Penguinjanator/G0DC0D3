import { helperAccessRequest } from './subagents.mjs';
import { connectionDelay } from './connection-wait.mjs';
/* Extracted Runtime turn-execution loop: RuntimeTurnsMixin */
import { ownerRequest, projectEvidence } from './permission-review.mjs';
import { suggestedProjectCheck } from './project-check.mjs';
import { questionText } from './permissions.mjs';
import { useProjectPaths } from './project-paths.mjs';
import { finishWarning, unbackedClaim, unreportedFailure, unreportedSave } from './finish-check.mjs';
import { finishGaps, gapsForModel, gapsForOwner } from './finish-gaps.mjs';
import { runAnswerRace } from './answer-race.mjs';
import { stitchContinuation } from './providers.mjs';
import { isCatalogModel, veniceEndpoint } from './venice-catalog.mjs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256, conversationWithoutChecks, bindVerification, stableJson, evaluateBounded, scopedPath, PLAN_MODE_TOOLS, READ_ONLY_TOOLS } from './broker.mjs';
import { diagnoseIncident, detectRefusal, rankCandidates, requestProfile } from './routing.mjs';
import { extractDeclineSignature } from './learning.mjs';
import { selectHyperTunerParams } from './hypertuner.mjs';
import { hasEnabledMcpServersSync } from './mcp-registry.mjs';
import { evaluateOverseerConsensus } from './overseer-consensus.mjs';
import { looksAmbiguousEvasion, judgeAmbiguousReply, judgePermissionRisk, permissionSandboxContext, collectRecentOwnerApprovals, auditCompletion, coachTrajectory } from './overseer.mjs';
import { replyOutcome } from './outcomes.mjs';
import { gitAutoCommit, gitInit, hasGit } from './git.mjs';
import { routineAction, accessStance, evaluatePermission, derivePatternRule, assessToolRisk, isTrustedReadOnlyWebFetchUrl, isSafeOfflineSandboxedCommand } from './permissions.mjs';
import { transferPermission } from './file-transfer.mjs';
import { commandPaths, opensWithoutOwner, probeExternalFolderGrant, resolveTaskArtifactsDir, resolveTaskTargetRoot } from './workspace-grants.mjs';
import { discoverHooks, runLifecycleHooks } from './hooks.mjs';
import { AUTO_COMPACT_MIN_CALL_GAP, AUTO_COMPACT_MIN_NEW_SUBSTANTIVE, AUTO_COMPACT_UTILIZATION_THRESHOLD, COMPACTION_KEEP_TAIL_EVENTS, COMPACTION_SUBSTANTIVE_EVENTS } from './compaction.mjs';
import { effectiveTurnTimeoutMs, normalizeEffort, extractFileWrites, buildContext } from './context-builder.mjs';
import { checkProviderPrivacyAllowed } from './privacy.mjs';
import { active, reconcileTodosForStatus, catalogWaitKey, fault, taskSnapshot } from './runtime-helpers.mjs';
import { ToolLoop, synthesisTurn } from './tool-loop.mjs';
import { chargeTask, spendBlocker } from './spend.mjs';
import { agentSampling } from './provider-sampling.mjs';
import { assertToolCallBatch, MAX_TOOL_CALLS_PER_RESPONSE } from './tool-batch.mjs';
import { validateTool } from './tool-schema.mjs';
import { normalizeQuestions } from './questions.mjs';
import { evaluateTurnProgress, decideTurnAction } from './recovery-controller.mjs';
import { computeCompletionLedger } from './completion-ledger.mjs';

// Recheck current grants and reject redirected paths before inspecting any external delivery.
async function externalDeliveries(task, operations, since) {
  const paths = new Set();
  for (const op of operations) {
    if (op.status !== 'succeeded' || op.result?.skipped || !(Date.parse(op.createdAt || op.updatedAt) >= since)) continue;
    const dest = op.name === 'repo.move' ? op.args?.to : ['repo.write', 'repo.patch'].includes(op.name) ? op.args?.path : null;
    if (typeof dest === 'string') paths.add(dest);
  }
  const files = [];
  for (const dest of paths) {
    const scope = await resolveTaskTargetRoot(task, dest).catch(() => null);
    if (!scope?.isExtra) continue;
    const file = await scopedPath(scope.root, scope.relPath, { withStat: true }).catch(() => null);
    if (file?.stat?.isFile()) files.push(file.target);
  }
  return files;
}

function mergeTokenUsage(baseUsage, nextUsage) {
  if (!nextUsage || typeof nextUsage !== 'object') return baseUsage || undefined;
  if (!baseUsage || typeof baseUsage !== 'object') return { ...nextUsage };
  const merged = { ...baseUsage };
  // What the service says it charged. If one part has no charge, the sum would be too low: then the estimate from tokens is better.
  if (typeof baseUsage.cost === 'number' && typeof nextUsage.cost === 'number') merged.cost = baseUsage.cost + nextUsage.cost;
  else delete merged.cost;
  const numericFields = [
    'input_tokens', 'output_tokens', 'total_tokens',
    'inputTokens', 'outputTokens', 'totalTokens',
    'prompt_tokens', 'completion_tokens', 'promptTokens', 'completionTokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens',
  ];
  for (const key of numericFields) {
    const a = Number(baseUsage[key]);
    const b = Number(nextUsage[key]);
    if (Number.isFinite(a) || Number.isFinite(b)) {
      merged[key] = (Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0);
    }
  }
  return merged;
}

/** Normalize thrown provider exceptions and returned { type: 'error' } payloads identically so diagnostics/usage/attempt history are never dropped. */
export function normalizeProviderErrorIncident(err, { durationMs, retryAt, kind } = {}) {
  const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code : '';
  const rawCode = typeof err?.code === 'string' && err.code ? err.code : '';
  const isTimeout = err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError' || err?.code === 23;
  const code = isTimeout ? 'PROVIDER_TIMEOUT' : (rawCode || causeCode || 'PROVIDER_ERROR');
  return {
    code,
    message: err?.message || 'Provider error.',
    ...(kind ? { kind } : {}),
    retryable: isTimeout ? true : err?.retryable,
    ...(Number.isFinite(err?.retryAfterMs) ? { retryAfterMs: err.retryAfterMs } : {}),
    ...(Number.isInteger(err?.httpStatus) ? { httpStatus: err.httpStatus } : {}),
    ...(err?.originalError ? { originalError: err.originalError } : {}),
    ...(Array.isArray(err?.attemptHistory) ? { attemptHistory: err.attemptHistory } : {}),
    ...(err?.usage ? { usage: err.usage } : {}),
    ...(err?.exhaustedReasoning ? { exhaustedReasoning: true } : {}),
    ...(err?.truncatedToolCall ? { truncatedToolCall: true } : {}),
    ...(code === 'TOOL_BATCH_LIMIT' && Number.isSafeInteger(err?.receivedCalls) ? { receivedCalls: err.receivedCalls, maxCalls: err.maxCalls } : {}),
    ...(Number.isFinite(durationMs) ? { durationMs } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  };
}

const MAX_CHECKPOINT_BINARY_BYTES = 2 * 1024 * 1024;

/** Capture a complete byte-level checkpoint (text + bounded binary assets + POSIX permission bits). Marks complete:false if any binary exceeds cap. */
export async function captureCheckpointSnapshot(workspace, snap = null) {
  const snapshot = snap || await taskSnapshot(workspace);
  const entries = [];
  let complete = true;
  for (const f of (snapshot?.files || [])) {
    let mode;
    try {
      const target = await scopedPath(workspace, f.path);
      const st = await fs.stat(target);
      if (Number.isInteger(st?.mode)) mode = st.mode & 0o777;
      if (typeof f.content === 'string') {
        entries.push({ path: f.path, content: f.content, ...(mode !== undefined ? { mode } : {}) });
      } else {
        const buf = await fs.readFile(target);
        if (buf.byteLength <= MAX_CHECKPOINT_BINARY_BYTES) {
          entries.push({ path: f.path, binary: true, contentBase64: buf.toString('base64'), ...(mode !== undefined ? { mode } : {}) });
        } else {
          complete = false;
        }
      }
    } catch {
      if (typeof f.content === 'string') {
        entries.push({ path: f.path, content: f.content });
      } else {
        complete = false;
      }
    }
  }
  return { complete, files: entries };
}

/** Restore a checkpoint safely without deleting binary assets. Rejects incomplete/legacy checkpoints outright and preserves permission bits. */
export async function restoreCheckpointSnapshot(workspace, rawCheckpoint) {
  const checkpoint = Array.isArray(rawCheckpoint)
    ? { complete: false, files: rawCheckpoint }
    : rawCheckpoint;
  if (!checkpoint || !Array.isArray(checkpoint.files) || checkpoint.files.length === 0) {
    return { restored: false, reason: 'empty_checkpoint' };
  }
  // Reject incomplete or legacy text-only checkpoints outright before mutating any workspace files,
  // because an original binary asset may have been overwritten with text or deleted since capture.
  if (checkpoint.complete !== true) {
    return { restored: false, reason: 'incomplete_binary_checkpoint' };
  }
  const keepPaths = new Set(checkpoint.files.map(f => f.path));
  const curSnap = await taskSnapshot(workspace);
  for (const f of curSnap.files) {
    if (!keepPaths.has(f.path)) {
      const stray = await scopedPath(workspace, f.path, { writing: true }).catch(() => null);
      if (stray) await fs.unlink(stray).catch(() => {});
    }
  }
  for (const file of checkpoint.files) {
    const target = await scopedPath(workspace, file.path, { writing: true });
    await fs.mkdir(dirname(target), { recursive: true });
    if (file.binary && typeof file.contentBase64 === 'string') {
      await fs.writeFile(target, Buffer.from(file.contentBase64, 'base64'));
    } else if (typeof file.content === 'string') {
      await fs.writeFile(target, file.content);
    }
    if (Number.isInteger(file.mode) && process.platform !== 'win32') {
      await fs.chmod(target, file.mode & 0o777).catch(() => {});
    }
  }
  return { restored: true };
}

export class RuntimeTurnsMixin {
  async _run(id, controller) {
    let task = this.store.updateTask(id, current => {
      // Restore owner text on resume for tasks saved by the former rewrite path.
      current.objective = ownerRequest(current).objective;
      for (const item of current.followups || []) {
        if (typeof item.originalMessage === 'string') item.message = item.originalMessage;
      }
      current.status = 'running';
      current.epoch += 1;
      current.blocker = null;
      return current;
    }, 'task.status', { status: 'running' });
    // Bulk migrations can contain thousands of idle chats. Initialize only on first use.
    if (task.importedFrom?.workspaceImport && task.calls === 0 && !task.codeWorkspace) {
      try { if (!(await fs.readdir(task.workspace)).length) await gitInit(task.workspace); } catch {}
    }
    if (task.crewMember) this._emitStream(task.crewMember.parentId, { type: 'conclave.update', kind: 'crew' });
    const epoch = task.epoch;
    if (isCatalogModel(task.providerId) || task.answerRace) await this.catalog?.list();
    else if (this.providers.get(task.providerId)?.baseUrl === veniceEndpoint) {
      const { privateOnly, strictZdr } = this.getPrivacy().settings;
      if (privateOnly || strictZdr) await this.catalog?.list();
    }
    const unknown = await this.broker.reconcileTask(id);
    if (unknown.length) {
      const remaining = await this._autoReconcileUnknownOperations(id, epoch, unknown, controller.signal);
      if (remaining.length) return this._status(id, epoch, 'blocked', { code: 'OUTCOME_UNKNOWN', message: 'Inspect unresolved operation effects before continuing.' });
    }
    let lastTurnProvider = null;
    let stopHolds = 0;
    let failureHeld = false;
    // What was already settled when this run began. A later pass of the same run must still see the whole request.
    const settled = task.finishCheck || null;
    // "Continue" after an unfinished answer picks the old request up again. Any other message stands on its own.
    const resumes = Boolean(settled?.gaps?.length) && /^\W*(?:(?:ok|okay|yes|yeah|please|pls|now)\W+)*(?:continue|go on|go ahead|keep going|carry on|finish|resume|do (?:it|that|them|the rest))\b/i.test(task.followups?.[settled.followups]?.message || '');
    const startsAt = settled ? (resumes ? settled.from : settled.followups) : -1;
    let gapRounds = 0, gapCount = Infinity;
    let unknownToolTurns = 0;
    let repeatedText = null;
    let checkAttempts = 0;
    let deniedOnly = 0;
    let denialScope;
    let observedWorkspace = task.lastSnapshotHash;
    while (this._current(id, epoch, controller.signal)) {
      task = this.getTask(id);
      if (!task.approvedOnceCall?.call && task.calls >= task.policy.maxCalls) return this._status(id, epoch, 'paused_budget', { code: 'CALL_BUDGET', message: task.policy.maxCalls >= 100000 ? 'This chat reached the 100,000-call limit. Start a new chat to continue.' : 'Call limit reached. Choose Continue to add up to 3,000 calls.' });
      let provider = this.selectedProvider(task.providerId, task.workspaceKind);
      if (!provider && !task.answerRace) {
        // Auto-heal stale/removed provider IDs on resumed long-form tasks by falling back to an available live provider.
        const healed = this._ensureLiveProviderTask(task);
        const healedProvider = healed.providerId !== task.providerId ? this.selectedProvider(healed.providerId, task.workspaceKind) : null;
        if (healedProvider) {
          const prevPid = task.providerId;
          task = this.store.updateTask(id, current => ({
            ...current,
            providers: healed.providers,
            providerId: healed.providerId,
            providerIndex: 0,
            routing: { ...(current.routing || {}), primaryId: healed.providerId, cooldowns: {} },
          }), 'model.switched', { from: prevPid, to: healed.providerId, reason: 'provider_unavailable_fallback' });
          provider = healedProvider;
        } else {
          return this._status(id, epoch, 'blocked', { code: 'PROVIDER_UNAVAILABLE', message: 'The configured provider is no longer available.' });
        }
      }
      const overspent = spendBlocker(task, task.answerRace ? [...task.answerRace.models, task.answerRace.judge].map(model => this.selectedProvider(model, task.workspaceKind)) : [provider], this.modelCatalog);
      if (overspent) return this._status(id, epoch, 'paused_budget', overspent);
      if (!await this._waitForRetry(id, epoch, controller.signal)) break;
      const snapshot = await taskSnapshot(task.workspace);
      if (!this._current(id, epoch, controller.signal)) break;
      if (!task.fixtureId) {
        const held = await this._runPromptHooks(id, epoch, controller.signal);
        if (!this._current(id, epoch, controller.signal)) break;
        if (held) return this._status(id, epoch, 'waiting_input', { code: 'HOOK_BLOCKED', message: held });
      }
      try { this._applyPending(id, snapshot); }
      catch (cause) { return this._status(id, epoch, 'blocked', { code: cause.code || 'MESSAGE_ERROR', message: `${cause.message} Queued messages are retained; remove them or resolve the blocker, then resume.` }); }
      task = this.getTask(id);
      if (task.answerRace) {
        await runAnswerRace(this,task,epoch,controller.signal);
        continue;
      }
      const prevProvider = provider;
      provider = this.selectedProvider(task.providerId, task.workspaceKind);
      for (const oldProvider of new Set([lastTurnProvider, prevProvider])) {
        if (oldProvider && provider && oldProvider !== provider && typeof oldProvider.dropTaskSession === 'function') {
          oldProvider.dropTaskSession(id).catch(() => {});
        }
      }
      lastTurnProvider = provider;
      // Reactive async completion mailbox: surface newly-finished background subagents and
      // exited background processes directly into the event stream so the parent never wastes polling turns.
      if (!task.fixtureId) {
        const subMap = this._subagentSessions?.get(id);
        if (subMap && subMap.size) {
          for (const sess of subMap.values()) {
            if (!sess || sess.status === 'running' || sess._reactiveNotified) continue;
            sess._reactiveNotified = true;
            const summary = String(sess.summary || sess.error || '').trim().slice(0, 400);
            this.store.appendEvent(id, 'async.completed', {
              kind: 'subagent',
              workerId: sess.workerId,
              role: sess.role,
              status: sess.status,
              summary,
            });
            this._emitStream(id, { type: 'async.completed', kind: 'subagent', workerId: sess.workerId, role: sess.role, status: sess.status });
          }
        }
        const daemonMap = this.broker?.daemons?.byTask?.get(id);
        if (daemonMap && daemonMap.size) {
          for (const rec of daemonMap.values()) {
            if (!rec || rec.running || rec._reactiveNotified) continue;
            rec._reactiveNotified = true;
            const tail = String(rec.stderr || rec.stdout || '').trim().slice(-400);
            this.store.appendEvent(id, 'async.completed', {
              kind: 'process',
              processId: rec.processId,
              command: String(rec.command || '').slice(0, 140),
              exitCode: rec.exitCode ?? null,
              tail,
            });
            this._emitStream(id, { type: 'async.completed', kind: 'process', processId: rec.processId, exitCode: rec.exitCode ?? null });
          }
        }
      }
      const scope = JSON.stringify([task.providerId, task.contractVersion, snapshot.snapshotHash]);
      if (scope !== denialScope) deniedOnly = 0;
      const synthesize = task.recentToolCalls?.some(entry => entry.escape) || deniedOnly >= task.policy.maxNoProgressTurns;
      const replay = this._takeApprovedCall(task, snapshot);
      let context = {}, response;
      if (replay) {
        response = { type: 'tool', calls: [replay.call] };
      } else {
        const profile = requestProfile(task, provider);
        const buildTurnContext = currentTask => this._buildDispatchContext(id, {
          task: currentTask,
          snapshot,
          provider,
          trackMemoryAccess: currentTask.calls === 0,
        });
        try { context = buildTurnContext(task); }
        catch (cause) {
          if (cause.code === 'CONTEXT_LIMIT' && !task.fixtureId) {
            // Emergency hybrid compaction before giving up on a huge long-horizon task
            const emergencyTask = await this._compactHybrid(id, task, snapshot, 'context_limit_recovery', {
              signal: controller.signal,
              utilizationBeforePct: 100,
              allowSemantic: false,
              provider,
            });
            if (emergencyTask && this._current(id, epoch, controller.signal)) {
              task = emergencyTask;
              try {
                context = buildTurnContext(task);
                this.store.appendEvent(id, 'task.compacted', {
                  reason: 'context_limit_recovery',
                  calls: task.calls,
                  utilizationBeforePct: 100,
                  utilizationAfterPct: context.manifest.utilizationPct,
                  compactedBeforeSeq: task.workingSummary?.compactedBeforeSeq || 0,
                  foldedEvents: task.workingSummary?.foldedEventCount || 0,
                  semanticDistilled: false,
                  modifiedFiles: task.workingSummary?.modifiedFiles?.length || 0,
                  failingChecks: task.workingSummary?.latestFailingChecks?.length || 0,
                  source: 'controller',
                });
              } catch (retryCause) {
                if (retryCause.code === 'CONTEXT_LIMIT') return this._status(id, epoch, 'blocked', { code: retryCause.code, message: retryCause.message });
                throw retryCause;
              }
            } else {
              return this._status(id, epoch, 'blocked', { code: cause.code, message: cause.message });
            }
          } else if (cause.code === 'CONTEXT_LIMIT') {
            return this._status(id, epoch, 'blocked', { code: cause.code, message: cause.message });
          } else {
            throw cause;
          }
        }
        // Dynamic threshold auto-compaction (~75% of the active model's budget) with hybrid semantic distillation + watermark folding.
        if (!task.fixtureId && context.manifest.utilizationPct >= Math.round(AUTO_COMPACT_UTILIZATION_THRESHOLD * 100)) {
          const recentAll = this._workingHistory(task);
          const prevWatermark = task.workingSummary?.compactedBeforeSeq || 0;
          const prevCompactedCalls = Number.isInteger(task.workingSummary?.compactedAtCalls)
            ? task.workingSummary.compactedAtCalls
            : (Number.isInteger(task.workingSummary?.calls) ? task.workingSummary.calls : -99);
          const callsSinceCompact = (task.calls || 0) - prevCompactedCalls;
          const emergencyPressure = context.manifest.utilizationPct >= 92;
          const freshSinceWatermark = recentAll.filter(e =>
            Number.isInteger(e.seq) && e.seq > prevWatermark && COMPACTION_SUBSTANTIVE_EVENTS.has(e.type)
          );
          if (
            freshSinceWatermark.length >= COMPACTION_KEEP_TAIL_EVENTS + AUTO_COMPACT_MIN_NEW_SUBSTANTIVE
            && (emergencyPressure || callsSinceCompact >= AUTO_COMPACT_MIN_CALL_GAP)
          ) {
            const beforePct = context.manifest.utilizationPct;
            const compactedTask = await this._compactHybrid(id, task, snapshot, 'context_pressure', {
              signal: controller.signal,
              utilizationBeforePct: beforePct,
              allowSemantic: true,
              provider,
            });
            if (compactedTask && this._current(id, epoch, controller.signal)) {
              task = compactedTask;
              try {
                context = buildTurnContext(task);
                this.store.appendEvent(id, 'task.compacted', {
                  reason: 'context_pressure',
                  calls: task.calls,
                  utilizationBeforePct: beforePct,
                  utilizationAfterPct: context.manifest.utilizationPct,
                  compactedBeforeSeq: task.workingSummary?.compactedBeforeSeq || 0,
                  foldedEvents: task.workingSummary?.foldedEventCount || 0,
                  semanticDistilled: Boolean(task.workingSummary?.semanticDistilled),
                  modifiedFiles: task.workingSummary?.modifiedFiles?.length || 0,
                  failingChecks: task.workingSummary?.latestFailingChecks?.length || 0,
                  source: 'controller',
                });
              } catch (cause) {
                if (cause.code === 'CONTEXT_LIMIT') return this._status(id, epoch, 'blocked', { code: cause.code, message: cause.message });
                throw cause;
              }
            }
          }
        }
        // Reuse the existing snapshots to notice edits made outside the broker
        // (including while paused). Keep the one-turn escape across a restart.
        const changedBetweenTurns = observedWorkspace && observedWorkspace !== snapshot.snapshotHash;
        observedWorkspace = snapshot.snapshotHash;
        const requestEvent = { providerId: task.providerId, call: task.calls + 1, strategy: task.strategy, ...(profile ? { requestProfile: profile } : {}), epoch, snapshotHash: snapshot.snapshotHash, contextBytes: context.manifest.bytes, contextByteLimit: context.manifest.byteLimit, utilizationPct: context.manifest.utilizationPct, omittedEvents: context.manifest.omittedEventCount, omittedFiles: context.manifest.omittedFiles.map(file => file.path) };
        try { task = this.crew.reserveCall(id, epoch, requestEvent) || this.store.updateTask(id, current => {
          if (current.epoch !== epoch || !active.has(current.status)) throw fault('STALE_RUN', 'Run lost ownership before request reservation.');
          if (current.calls >= current.policy.maxCalls) throw fault('CALL_BUDGET', 'No call allocation available.');
          const isRetryAttempt = current.status === 'recovering';
          current.calls += 1;
          current.physicalAttempts = (current.physicalAttempts || 0) + 1;
          if (!isRetryAttempt || !current.logicalTurns) current.logicalTurns = (current.logicalTurns || 0) + 1;
          current.status = 'running'; current.lastSnapshotHash = snapshot.snapshotHash;
          if (current.routing) delete current.routing.pendingRetry;
          return current;
        }, 'model.request', current => ({ ...requestEvent, providerId: current.providerId, call: current.calls, logicalTurn: current.logicalTurns, physicalAttempt: current.physicalAttempts, strategy: current.strategy })); }
        catch (cause) {
          if (cause.code === 'CREW_BUDGET' || cause.code === 'CALL_BUDGET') return this._status(id, epoch, 'paused_budget', { code: cause.code, message: cause.message });
          throw cause;
        }
        // Closed-loop visual observation: when the previous turn captured a browser.screenshot,
        // attach the live PNG in memory (never bloated into SQLite) so vision-capable models like Gemini 4 Neon see it directly.
        const lastReqIdx = (context.history || []).findLastIndex(e => e.type === 'model.request');
        const sinceLastReq = lastReqIdx >= 0 ? context.history.slice(lastReqIdx + 1) : (context.history || []);
        const tookBrowserShot = sinceLastReq.some(e => e.type === 'tool.completed' && e.data?.name === 'browser.screenshot' && e.data?.status !== 'failed');
        const obsImages = [];
        if (tookBrowserShot && typeof this.broker?.browser?.getLatestScreenshot === 'function') {
          const shot = this.broker.browser.getLatestScreenshot(id);
          if (shot?.buffer && shot.buffer.byteLength > 0 && shot.buffer.byteLength <= 2 * 1024 * 1024) {
            const mediaType = shot.mimeType || 'image/png';
            obsImages.push({ dataUrl: `data:${mediaType};base64,${shot.buffer.toString('base64')}`, mediaType });
          }
        }
        if (typeof this.broker?.peekReadImages === 'function') {
          for (const img of this.broker.peekReadImages(id)) obsImages.push(img);
        }
        if (obsImages.length) context.visualObservations = obsImages;
        // Apply HyperTuner passive Bayesian sampling layer when enabled (never overrides manual sliders)
        const prevAt = this._lastHyperTuner.get(id);
        const isFreshRecovery = Boolean(prevAt && Number(task.recoveries || 0) > Number(prevAt.recoveries || 0));
        const hasRepeatWarning = Boolean(task.recentToolCalls?.some(r => Number(r?.repeats || 0) >= 1));
        const hyperTunerPick = this._allowsTaskLearning(task) ? selectHyperTunerParams(this._getHyperTunerRaw(), {
          provider,
          objective: task.followups?.at(-1)?.message || task.routing?.originalObjective || task.objective || '',
          effort: task.effort || 'medium',
          manualGeneration: task.generation || {},
          contextKind: (isFreshRecovery || hasRepeatWarning) ? 'retry' : 'normal',
          previousProfileId: prevAt?.profileId || null,
        }) : { active: false, generation: task.generation || {} };
        if (hyperTunerPick.active) {
          context = { ...context, task: { ...context.task, generation: hyperTunerPick.generation } };
          const receiptWithRec = { ...hyperTunerPick.receipt, recoveries: Number(task.recoveries || 0) };
          this._lastHyperTuner.set(id, receiptWithRec);
          if (!prevAt || prevAt.profileId !== hyperTunerPick.receipt.profileId || prevAt.modelKey !== hyperTunerPick.receipt.modelKey) {
            this.store.appendEvent(id, 'hypertuner.selected', hyperTunerPick.receipt);
          }
        } else if (hyperTunerPick.observing && hyperTunerPick.receipt) {
          this._lastHyperTuner.set(id, { ...hyperTunerPick.receipt, recoveries: Number(task.recoveries || 0) });
        } else {
          this._lastHyperTuner.delete(id);
        }
        // Denied calls never reach ToolLoop. Count only consecutive fully
        // blocked turns, even when the model varies the command each time.
        if (context.tools?.length) {
          context.task.generation = agentSampling(provider, context.task.generation, task.generation, task.recentToolCalls?.length, hasRepeatWarning);
        }
        if (synthesize) context = synthesisTurn(context);
        // Live Visualizer guidance is already injected by _buildDispatchContext so dispatch and inspector match identically.

        // Runtime-level Airgap / Strict-ZDR enforcement gate before dispatching ANY non-scripted provider turn
        if (!task.fixtureId && provider && provider.kind !== 'scripted') {
          const privacyGate = checkProviderPrivacyAllowed(provider, this.getPrivacy().settings);
          if (!privacyGate.allowed) {
            this.outboundAudit?.record?.({
              taskId: id, providerId: provider.id,
              host: provider.baseUrl ? (() => { try { return new URL(provider.baseUrl).hostname; } catch { return 'external'; } })() : 'external',
              protocol: provider.protocol || provider.kind || 'unknown',
              zdrClass: privacyGate.posture?.zdrClass || 'unknown',
              zdrFlags: [],
              secretsRedacted: 0,
              blocked: true,
              reason: privacyGate.message,
            });
            return this._status(id, epoch, 'blocked', {
              code: privacyGate.code || 'PRIVACY_LOCAL_ONLY',
              message: privacyGate.message,
            });
          }
        }

        this._emitStream(id, { type: 'turn_start', providerId: task.providerId, call: task.calls });
        if (!this._current(id, epoch, controller.signal)) return this.store.getTask(id);
        const onDelta = delta => {
          if (!delta || typeof delta !== 'object') return;
          if ((delta.type === 'thinking' || delta.type === 'reasoning') && typeof delta.text === 'string' && delta.text) {
            this._emitStream(id, { type: 'thinking', text: delta.text, providerId: task.providerId, call: task.calls });
          } else if (delta.type === 'text' && typeof delta.text === 'string' && delta.text) {
            this._emitStream(id, { type: 'text', text: delta.text, providerId: task.providerId, call: task.calls });
          } else if (delta.type === 'tool.drafting' && typeof delta.name === 'string') {
            this._emitStream(id, { type: 'tool.drafting', name: delta.name, chars: Number(delta.chars || 0), target: String(delta.target || '').slice(0, 140), preview: typeof delta.preview === 'string' ? delta.preview.slice(-24000) : '', providerId: task.providerId, call: task.calls });
          } else {
            this._emitStream(id, { ...delta, providerId: task.providerId, call: task.calls });
          }
        };
        const turnTimeoutMs = effectiveTurnTimeoutMs(task, provider);
        let turnDeadline = Date.now() + turnTimeoutMs;
        let disconnectedAt, offlineAttempts = 0;
        const policySignal = this.outboundOptions().policySignal;
        const turnStartedAt = performance.now();
        let turnError;
        let turnPreemptedBySteer = false;
        const started = performance.now();
        for (let attempt = 0; attempt < 3 + offlineAttempts; attempt++) {
          turnError = null;
          if (attempt > 0) {
            task = this.store.updateTask(id, current => {
              current.physicalAttempts = (current.physicalAttempts || 0) + 1;
              return current;
            });
            this._emitStream(id, { type: 'turn_start', providerId: task.providerId, call: task.calls, retryAttempt: attempt, physicalAttempt: task.physicalAttempts });
          }
          const remainingMs = Math.max(1, turnDeadline - Date.now());
          try {
            response = await this._turn(provider, context, controller.signal, remainingMs, profile, onDelta, id);
            this._turnPreempted.delete(id);
            break;
          } catch (cause) {
            const wasPreempted = this._turnPreempted.delete(id);
            if ((cause?.code === 'STEER_PREEMPTED' || wasPreempted) && this._current(id, epoch, controller.signal)) {
              turnPreemptedBySteer = true;
              turnError = null;
              break;
            }
            turnError = cause;
            if (!this._current(id, epoch, controller.signal)) break;
            const now = Date.now();
            const wait = provider.kind === 'http' || provider.kind === 'catalog' || provider.directChat
              ? connectionDelay(cause, now - (disconnectedAt ?? now), offlineAttempts) : null;
            if (wait !== null) {
              disconnectedAt ??= now;
              const expired = () => this._status(id, epoch, 'blocked', {code:'CONNECTION_LOST', message:'Connection unavailable. Resume to retry with the same model.'});
              if (!wait || task.policy.autoContinue === false) return expired();
              offlineAttempts++;
              if (offlineAttempts === 1) this._emitStream(id, {type:'connection.wait',providerId:task.providerId});
              this.store.appendEvent(id, 'provider.retry', {attempt:offlineAttempts, providerId:task.providerId, code:'CONNECTION_LOST'});
              this.store.appendEvent(id, 'routing.retry_scheduled', {providerId:task.providerId, reason:'Waiting for the connection', retryAfterMs:wait});
              const signal = policySignal ? AbortSignal.any([controller.signal, policySignal]) : controller.signal;
              await delay(wait, undefined, {signal}).catch(() => {});
              if (!this._current(id, epoch, controller.signal)) break;
              if (signal.aborted || Date.now() - disconnectedAt >= 1800000) return expired();
              const current = this.getTask(id);
              if (current.pendingMessages?.length) { turnPreemptedBySteer = true; break; }
              if (current.providerId !== provider.id || current.contractVersion !== task.contractVersion ||
                  !checkProviderPrivacyAllowed(provider, this.getPrivacy().settings).allowed)
                return this._status(id, epoch, 'blocked', {code:'CONNECTION_CHANGED', message:'Review the connection and resume.'});
              turnDeadline = Date.now() + turnTimeoutMs;
              continue;
            }
            if (cause.code === 'PROVIDER_TIMEOUT') break;
            const errCode = cause.code || cause.cause?.code || '';
            const errMsg = String(cause.message || cause.cause?.message || '');
            const isTimeout = cause.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT|STREAM_IDLE_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(errCode);
            const isTransient = isTimeout
              || /ECONN|ENET|EAI_|FETCH|EPIPE|UND_ERR_|PREMATURE_CLOSE/i.test(errCode)
              || (cause.name === 'TypeError' && /fetch failed|terminated/i.test(errMsg));
            const leftMs = turnDeadline - Date.now();
            // Do not burn the rest of the turn budget retrying a timeout under an identical or nearly exhausted cutoff.
            if (provider.directChat || !isTransient || attempt - offlineAttempts >= 2 || leftMs <= 15 || (isTimeout && leftMs < Math.min(30000, Math.round(turnTimeoutMs * 0.25)))) break;
            const backoffMs = Math.min(1000 * (attempt + 1), Math.max(1, leftMs - 10));
            this.store.appendEvent(id, 'provider.retry', { attempt: attempt + 1, code: cause.code || cause.name, providerId: task.providerId });
            await delay(backoffMs, undefined, { signal: controller.signal }).catch(() => {});
            if (!this._current(id, epoch, controller.signal)) break;
          }
        }
        if (turnPreemptedBySteer) {
          if (typeof provider?.dropTaskSession === 'function') {
            await provider.dropTaskSession(id).catch(() => {});
          }
          const liveSnap = this._liveTurn.get(id);
          const partialText = typeof liveSnap?.text === 'string' && liveSnap.text.trim() ? liveSnap.text.slice(0, 65536) : '';
          const partialThinking = typeof liveSnap?.thinking === 'string' && liveSnap.thinking.trim() ? liveSnap.thinking.slice(0, 32768) : '';
          this.store.appendEvent(id, 'model.interrupted', {
            providerId: task.providerId,
            reason: 'steer_preempted',
            durationMs: Math.max(0, Math.round(performance.now() - turnStartedAt)),
            ...(partialText ? { partialText } : {}),
            ...(partialThinking ? { partialThinking } : {}),
          });
          continue;
        }
        const turnDurationMs = Math.max(0, Math.round(performance.now() - turnStartedAt));
        const receipt = provider.directChat ? { call: task.calls, epoch, durationMs: Math.round(performance.now() - started) } : {};
        if (!this._current(id, epoch, controller.signal)) {
          const liveSnap = this._liveTurn.get(id);
          const partialText = typeof liveSnap?.text === 'string' && liveSnap.text.trim() ? liveSnap.text.slice(0, 65536) : '';
          const partialThinking = typeof liveSnap?.thinking === 'string' && liveSnap.thinking.trim() ? liveSnap.thinking.slice(0, 32768) : '';
          this.store.appendEvent(id, 'model.interrupted', {
            ...receipt,
            durationMs: turnDurationMs,
            providerId: task.providerId,
            reason: this.getTask(id).status,
            ...(partialText ? { partialText } : {}),
            ...(partialThinking ? { partialThinking } : {}),
          });
          break;
        }
        if (turnError && provider.directChat) {
          const normalized = normalizeProviderErrorIncident(turnError, { durationMs: turnDurationMs });
          const timeout = normalized.code === 'PROVIDER_TIMEOUT' || turnError.code === 'STREAM_IDLE_TIMEOUT';
          response = {
            type: 'error',
            ...normalized,
            code: timeout ? 'PROVIDER_TIMEOUT' : normalized.code,
            message: timeout ? 'The Venice request timed out.' : (turnError.message || 'The Venice connection ended before a complete response arrived.'),
          };
        } else if (turnError) {
          await this._recover(id, epoch, normalizeProviderErrorIncident(turnError, { kind: 'provider_error', durationMs: turnDurationMs }), controller.signal);
          continue;
        }
        let superseded = Boolean(this.getTask(id).pendingMessages?.length);
        // Auto-keep-it-rolling: seamlessly continue truncated replies across ALL providers (Venice catalog + OpenAI/Anthropic/OpenRouter/Gemini/Nous/Ollama) with live streaming!
        const baseContHops = Number.isInteger(task.policy.maxContinuations) ? task.policy.maxContinuations : 16;
        const taskEffortNow = normalizeEffort(task.effort);
        const maxContHops = baseContHops > 0
          ? Math.min(50, Math.max(baseContHops, taskEffortNow === 'max' ? 24 : taskEffortNow === 'high' ? 16 : baseContHops))
          : 0;
        const continuationFn = typeof provider.continueChat === 'function'
          ? provider.continueChat.bind(provider)
          : typeof provider.continueTurn === 'function'
            ? provider.continueTurn.bind(provider)
            : null;
        if (!superseded && response?.type === 'message' && response.finish === 'length'
          && typeof response.text === 'string' && response.text.trim()
          && task.policy.autoContinue !== false && maxContHops > 0 && continuationFn) {
          let stitched = response.text;
          let contFinish = 'length';
          let mergedUsage = response.usage ? { ...response.usage } : undefined;
          let hops = 0;
          while (contFinish === 'length' && hops < maxContHops && this._current(id, epoch, controller.signal) && !this.getTask(id).pendingMessages?.length) {
            if (mergedUsage) {
              this._emitStream(id, { type: 'usage_checkpoint', providerId: task.providerId, usage: mergedUsage, hop: hops });
              if (!this._current(id, epoch, controller.signal)) break;
            }
            const cur = this.getTask(id);
            if (cur.calls >= cur.policy.maxCalls) break;
            // The parts so far are not on the chat's bill yet. Count them before paying for one more.
            if (spendBlocker(chargeTask({ policy: cur.policy, spend: cur.spend }, provider, { type: 'message', usage: mergedUsage }, this.modelCatalog), [provider], this.modelCatalog)) break;
            const nextHop = hops + 1;
            const contEvent = {
              providerId: task.providerId, hop: nextHop, maxContinuations: maxContHops, totalChars: stitched.length,
              snapshotHash: snapshot.snapshotHash,
              reason: `Reached output limit; auto-continuing seamlessly (part ${nextHop + 1}/${maxContHops + 1}).`
            };
            if (cur.crewMember) {
              try {
                this.crew.reserveCall(id, epoch, { ...contEvent, type: 'routing.auto_continued' });
              } catch (err) {
                if (['CREW_BUDGET', 'CREW_DEADLINE', 'STALE_RUN', 'CALL_BUDGET'].includes(err?.code)) break;
                throw err;
              }
            } else {
              this.store.updateTask(id, c => { c.calls += 1; return c; }, 'routing.auto_continued', contEvent);
            }
            hops = nextHop;
            let contRes;
            const runContHop = () => continuationFn(context, stitched, AbortSignal.any([controller.signal, AbortSignal.timeout(turnTimeoutMs)]), { ...this.outboundOptions(), requestProfile: profile, turnTimeoutMs, onDelta });
            try { contRes = await runContHop(); }
            catch {
              if (!this._current(id, epoch, controller.signal)) break;
              await delay(1500, undefined, { signal: controller.signal }).catch(() => {});
              if (!this._current(id, epoch, controller.signal)) break;
              try { contRes = await runContHop(); } catch { break; }
            }
            if (contRes?.type === 'error' && (contRes.code === 'VENICE_RATE_LIMIT' || contRes.code === 'rate_limit' || contRes.retryable)
              && this._current(id, epoch, controller.signal)) {
              this.recordHarnessCooldown?.(provider, contRes);
              const waitMs = Number.isFinite(contRes.retryAfterMs) && contRes.retryAfterMs > 0
                ? Math.min(contRes.retryAfterMs, 15000)
                : 2000;
              if (!Number.isFinite(contRes.retryAfterMs) || contRes.retryAfterMs <= 15000) {
                await delay(waitMs, undefined, { signal: controller.signal }).catch(() => {});
                if (!this._current(id, epoch, controller.signal)) break;
                try { contRes = await runContHop(); } catch { break; }
              }
            }
            if (!this._current(id, epoch, controller.signal)) break;
            if (contRes?.usage) mergedUsage = mergeTokenUsage(mergedUsage, contRes.usage);
            if (!contRes || contRes.type !== 'message' || contRes.finish === 'refusal' || typeof contRes.text !== 'string' || !contRes.text.trim()) {
              if (contRes?.finish === 'done') contFinish = 'done';
              break;
            }
            stitched = stitchContinuation(stitched, contRes.text);
            contFinish = contRes.finish || 'done';
            if (contFinish !== 'length') break;
          }
          if (!this._current(id, epoch, controller.signal)) {
            this.store.appendEvent(id, 'model.interrupted', {
              ...receipt,
              providerId: task.providerId,
              reason: this.getTask(id).status,
              ...(stitched && stitched.trim() ? { partialText: stitched.slice(0, 65536) } : {}),
              ...(hops > 0 ? { continuations: hops } : {}),
              ...(mergedUsage ? { usage: mergedUsage } : {}),
            });
            break;
          }
          response = {
            ...response,
            text: stitched,
            finish: contFinish,
            ...(hops > 0 ? { continuations: hops } : {}),
            ...(mergedUsage ? { usage: mergedUsage } : {}),
          };
        }
        superseded = superseded || Boolean(this.getTask(id).pendingMessages?.length);
        // Some local providers restart tool IDs at call_0 on every turn. Give a
        // new request its own journal ID before recording the response, so replay
        // stays paired and the broker cannot refuse it or return an old result.
        // For anything but a read, an exact repeat with nothing in between is still
        // treated as a duplicate, and an unresolved operation is never bypassed.
        if (!superseded && response?.type === 'tool' && Array.isArray(response.calls)
            && response.calls.length <= MAX_TOOL_CALLS_PER_RESPONSE && task.calls > 1) {
          response = { ...response, calls: response.calls.map(call => {
            if (typeof call?.id !== 'string' || !call.id || call.id.length > 240) return call;
            const old = this.store.getOperation(`${id}:${call.id}`);
            if (!old || !['succeeded', 'failed'].includes(old.status)) return call;
            const fresh = READ_ONLY_TOOLS.has(call.name) || old.name !== call.name
              || old.argsHash !== sha256(stableJson(call.args || {}))
              || this.store.getOperations(id).some(other => other.id !== old.id && other.createdAt > (old.updatedAt || old.createdAt));
            return fresh ? { ...call, id: randomUUID() } : call;
          }) };
        }
        // An adapter may pass on missing arguments. Tools then answer with what they need.
        if (response?.type === 'tool' && Array.isArray(response.calls)) for (const call of response.calls) {
          if (call && (typeof call.args !== 'object' || !call.args)) call.args = {};
        }
        if (response?.type === 'tool') await useProjectPaths(task, response.calls);
        // Save the deadline with the receipt, even if newer owner input supersedes this response.
        const retryAt = provider.directChat && Number.isFinite(response?.retryAfterMs)
          ? Math.max(task.providerNotBefore?.[catalogWaitKey] || 0, Math.min(Number.MAX_SAFE_INTEGER, Date.now() + response.retryAfterMs))
          : undefined;
        task = this.store.updateTask(id, current => {
          current.step += 1;
          if (changedBetweenTurns && current.recentToolCalls?.length) {
            current.recentToolCalls = current.recentToolCalls.filter(row =>
              (!READ_ONLY_TOOLS.has(row.tool) && row.tool !== 'check.run') || (row.escape && response?.type === 'error'));
          }
          if (synthesize && response?.type !== 'error') {
            for (const row of current.recentToolCalls || []) delete row.escape;
          }
          chargeTask(current, provider, response, this.modelCatalog);
          current.routing ||= {}; current.routing.lastTurnDurationMs = turnDurationMs;
          const kvCtx = Number(provider?.contextWindow || provider?.modelMetadata?.contextWindow || 0);
          const u = response?.usage || null;
          const pTok = Number(u?.prompt_tokens ?? u?.input_tokens ?? 0);
          const cTok = Number(u?.completion_tokens ?? u?.output_tokens ?? 0);
          const totTok = Number(u?.total_tokens ?? (pTok + cTok)) || 0;
          if (totTok > 0 || (provider?.tier === 'local' && kvCtx > 0)) {
            current.routing.lastKvTelemetry = {
              usedTokens: totTok,
              promptTokens: pTok,
              completionTokens: cTok,
              contextWindow: kvCtx,
              utilizationPct: kvCtx > 0 && totTok > 0 ? Math.min(100, Math.round((totTok / kvCtx) * 100)) : Number(context?.manifest?.utilizationPct || 0),
              isLocal: provider?.tier === 'local',
            };
          }
          if (retryAt !== undefined) {
            current.providerNotBefore ||= {};
            current.providerNotBefore[catalogWaitKey] = retryAt;
          }
          return current;
        }, 'model.response', { durationMs: turnDurationMs, ...receipt, providerId: task.providerId, response, ...(retryAt !== undefined ? { retryAt } : {}),
          ...(superseded ? { superseded: true, reason: 'New owner instructions arrived before this response was dispatched.' } : {}) });
        if (superseded && (response?.type !== 'error' || provider.directChat)) continue;
        if (!response || !['tool', 'message', 'error'].includes(response.type)) {
          await this._recover(id, epoch, { code: 'INVALID_RESPONSE', message: 'Provider returned an unsupported response.' }); continue;
        }
        if (response.type === 'error') {
          await this._recover(id, epoch, normalizeProviderErrorIncident(response, { durationMs: turnDurationMs, retryAt }));
          continue;
        }
        // Clear pending visual observations only once a real tool/message response is accepted
        // (preserves artifact.render / repo.read PNGs across retries, failovers, and steer supersessions).
        this.broker?.clearReadImages?.(id);
        if (response.type === 'message' && response.finish === 'length') return this._status(id, epoch, 'waiting_input', {
          code: provider.directChat ? 'VENICE_OUTPUT_LIMIT' : 'OUTPUT_LIMIT',
          message: provider.directChat
            ? 'Venice reached its output limit. The partial reply is saved — send "continue" to keep generating.'
            : 'Provider reached its output limit after auto-continuations. The partial reply is saved — send "continue" to keep generating.',
        });
        const needsTextFallbackCheck = !synthesize && response.type === 'message'
          && (!provider.capabilities?.nativeTools || provider.tier === 'local')
          && !provider.directChat
          && response.finish !== 'refusal'
          && task.crewMember?.role !== 'challenger'
          && !task.planMode
          && !conversationWithoutChecks(task);
        const hasNativeFileEdits = needsTextFallbackCheck ? this.store.hasNativeFileEdits(id) : false;
        const allowTextFallbackExtract = needsTextFallbackCheck && (!provider.capabilities?.nativeTools || (provider.tier === 'local' && !hasNativeFileEdits));
        if (allowTextFallbackExtract && !hasNativeFileEdits) {
          const extracted = extractFileWrites(response.text || '')
            // A file name above a block can be a quote from that file. Never replace a file that exists with it.
            .filter(file => !file.quoted || !snapshot.files.some(existing => existing.path === file.path));
          if (extracted.length > 0) {
            response = { ...response, type: 'tool', calls: extracted.map((file, i) => ({
              id: `synth_${task.calls}_${i}`, name: 'repo.write', args: { path: file.path, content: file.content }
            })) };
            this.store.appendEvent(id, 'text.extracted', { count: extracted.length, paths: extracted.map(f => f.path) });
          }
        }
        // A provider may ask for another turn with no tool calls. Apply the existing
        // stall policy only to consecutive identical, unfinished text responses.
        if (response.type === 'message' && response.finish === 'continue') {
          const key = sha256(stableJson([task.providerId, task.contractVersion, snapshot.snapshotHash, response.text?.trim()]));
          repeatedText = { key, count: repeatedText?.key === key ? repeatedText.count + 1 : 1 };
          if (repeatedText.count >= task.policy.maxNoProgressTurns && task.calls < task.policy.maxCalls) {
            repeatedText = null;
            await this._recover(id, epoch, { code: 'NO_PROGRESS', message: 'The provider kept returning the same unfinished reply without taking action.' });
            continue;
          }
        } else repeatedText = null;
      }
      if (response.type !== 'tool' || synthesize) deniedOnly = 0;
      // A Stop hook can send the agent back with a reason, a few times at most.
      if (response.type === 'message' && response.finish === 'done' && !synthesize && !task.fixtureId && !task.planMode && stopHolds < 3) {
        const stop = await runLifecycleHooks('Stop', task, '', {}, { signal: controller.signal, stopHookActive: stopHolds > 0, reply: response.text });
        if (!this._current(id, epoch, controller.signal)) break;
        const said = [stop.reason, stop.context].filter(Boolean).join('\n');
        if (said) this.store.appendEvent(id, 'hook.context', { hook: 'Stop', text: said });
        if (stop.blocked) { stopHolds++; continue; }
      }
      // Send a job back while something it was asked for is plainly missing. Stop after three rounds, or when a round closed no gap.
      if (response.type === 'message' && response.finish === 'done' && !synthesize && !replyOutcome(response) && !task.fixtureId && !task.planMode && !task.crewMember
        && context.tools?.some(tool => ['repo.write', 'process.run'].includes(tool.name))) {
        const live = this.getTask(id);
        const messages = (live.followups || []).map(item => item.message || '');
        const since = Date.parse(live.followups?.[startsAt]?.createdAt || live.createdAt);
        const gaps = await finishGaps({
          request: [live.objective || '', ...messages].slice(startsAt + 1).join('\n'),
          reply: response.text,
          todos: resumes || (live.todoUpdates || 0) > (settled?.todoUpdates || 0) ? live.todos : [],
          workspace: live.workspace, artifacts: await resolveTaskArtifactsDir(live, this.store?.dataDir),
          initial: startsAt < 0 ? live.initialSnapshot : null, snapshot,
          since,
          written: live.extraDirectories?.length ? await externalDeliveries(live, this.getOperations(id), since) : [],
        }).catch(() => []);
        if (!this._current(id, epoch, controller.signal)) break;
        if (gaps.length && gapRounds < 3 && gaps.length < gapCount && live.calls < (live.policy?.maxCalls ?? Infinity)) {
          gapRounds++; gapCount = gaps.length;
          // Say everything at once, so that one mistake never costs two extra replies.
          const operations = this.getOperations(id), failed = failureHeld ? null
            : unreportedFailure(operations, epoch, response.text) || unreportedSave(operations, epoch, response.text) || (live.workspaceKind !== 'conversation' && unbackedClaim(operations, READ_ONLY_TOOLS, response.text)) || null;
          if (failed) failureHeld = true;
          this.store.appendEvent(id, 'hook.context', { hook: 'Finish check', text: [gapsForModel(gaps), failed].filter(Boolean).join('\n\n') });
          continue;
        }
        this.store.updateTask(id, current => {
          current.finishCheck = { from: startsAt, followups: messages.length, todoUpdates: current.todoUpdates || 0, gaps };
          current.finishWarning = gapsForOwner(gaps, current.todos);
          return current;
        });
      }
      // Use the ordinary tool path, including hooks, Overwatch and the durable
      // journal. A successful probe needs no extra model completion.
      const check = response.type === 'message' && response.finish === 'done' && !synthesize &&
        checkAttempts < 2 && !replyOutcome(response) && task.execution?.enabled &&
        suggestedProjectCheck(task, snapshot, this._dispatchPermissionRules(task), this.getOperations(id), epoch);
      // Hold a reply once when it leaves out that the last command or a save failed, or reports work nobody did.
      if (!check && response.type === 'message' && response.finish === 'done' && !synthesize && !task.fixtureId && !task.planMode && !failureHeld) {
        const operations = this.getOperations(id);
        const failed = unreportedFailure(operations, epoch, response.text)
          || unreportedSave(operations, epoch, response.text)
          || (task.workspaceKind !== 'conversation' && unbackedClaim(operations, READ_ONLY_TOOLS, response.text));
        if (failed) {
          failureHeld = true;
          this.store.appendEvent(id, 'hook.context', { hook: 'Finish check', text: failed });
          continue;
        }
      }
      const finalAnswer = check ? response : null;
      if (check) {
        checkAttempts++;
        response = { type: 'tool', calls: [{ ...check, id: 'project-check-' + randomUUID() }] };
      }
      toolTurn: if (response.type === 'tool') {
        try { assertToolCallBatch(response.calls); }
        catch (error) { await this._recover(id, epoch, normalizeProviderErrorIncident(error)); continue; }
        if (response.calls.length < 1) { await this._recover(id, epoch, { code: 'INVALID_TOOL', message: 'Expected at least one complete tool call.' }); continue; }
        if (this.getTask(id).lastIncident?.code === 'TOOL_BATCH_LIMIT') {
          this.store.updateTask(id, current => { current.lastIncident = null; return current; });
        }
        // Tell the model a tool does not exist and let it choose again.
        const unknown = response.calls.filter(call => call.unknown === true);
        if (unknown.length) {
          const names = (context.tools || []).map(tool => tool.name).join(', ').slice(0, 1500);
          for (const call of response.calls) this._recordInterceptedToolError(id, call, epoch, 'UNKNOWN_TOOL', unknown.includes(call)
            ? `There is no tool named "${call.name}". Nothing ran. Available tools: ${names}` : 'Not run, because another call in this reply named a tool that does not exist.');
          if (++unknownToolTurns >= 4) { await this._recover(id, epoch, { code: 'INVALID_TOOL', message: `The model kept calling tools that do not exist, last "${unknown[0].name}".` }); unknownToolTurns = 0; }
          continue;
        }
        unknownToolTurns = 0;
        let failure;
        let writes = false;
        let deniedInTurn = false;
        let softBatchErrorsOnly = true;
        const RECOVERABLE_BATCH_ERRORS = new Set(['INVALID_TOOL', 'PATH_IS_FOLDER', 'PREIMAGE_MISMATCH', 'PATCH_AMBIGUOUS', 'PATCH_NOT_FOUND', 'PATCH_OVERLAP', 'PATCH_TARGET_INVALID', 'ENOENT', 'WEB_FETCH_ERROR', 'SEARCH_CHALLENGE', 'SEARCH_RATE_LIMITED', 'SEARCH_FAILED', 'PROCESS_NOT_FOUND', 'BROWSER_ELEMENT_NOT_FOUND', 'BROWSER_TIMEOUT']);
        const failedPaths = new Set();
        const observedHashes = new Map(snapshot.files.map(file => [file.path, file.sha256]));
        const streamArgsFor = call => call.name === 'repo.read' || call.name === 'repo.write' || call.name === 'repo.patch' || call.name === 'repo.delete' ? { path: call.args?.path }
          : ['repo.move', 'repo.copy'].includes(call.name) ? { from: call.args?.from, to: call.args?.to }
            : call.name === 'repo.glob' ? { pattern: call.args?.pattern }
            : call.name === 'repo.symbols' ? { path: call.args?.path, query: call.args?.query }
              : call.name === 'process.run' ? { command: String(call.args?.command || '').slice(0, 200) }
                : call.name === 'repo.search' ? { query: call.args?.query }
                  : call.name === 'git.commit' ? { message: String(call.args?.message || '').slice(0, 120) }
                    : call.name === 'task.todo' ? { count: Array.isArray(call.args?.items) ? call.args.items.length : 0 }
                      : call.name === 'memory.save' ? { title: String(call.args?.title || '').slice(0, 120), scope: call.args?.scope || 'global' }
                        : call.name === 'memory.search' ? { query: String(call.args?.query || '').slice(0, 120) }
                          : call.name === 'memory.delete' ? { id: String(call.args?.id || '').slice(0, 120) }
                            : call.name === 'browser.open' ? { url: String(call.args?.url || '').slice(0, 160) }
                              : call.name === 'browser.act' ? { action: String(call.args?.action || ''), ref: call.args?.ref || undefined }
                                : call.name === 'web.search' ? { query: String(call.args?.query || '').slice(0, 120) } : {};
        const turnObservations = [];
        let turnCheckPassed = false;
        const trackResult = (call, result) => {
          turnObservations.push({ callId: call.id, result });
          if (result?.skipped) return;
          if (call.name === 'ui.open' && result?.ok) {
            this._emitStream(id, { type: 'ui.open', target: result.target, path: result.path || null, line: result.line || null, url: result.url || null, title: result.title || result.opened || '' });
          } else if (call.name === 'artifact.render' && result?.ok && result.openedInViewer) {
            const viewPath = result.pdfPath || result.previewPath || result.sourcePath;
            if (viewPath) {
              this._emitStream(id, { type: 'ui.open', target: 'viewer', path: viewPath, line: null, url: null, title: viewPath });
            }
          }
          if (call.name === 'check.run' && result?.status === 'pass') turnCheckPassed = true;
          if (['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy', 'process.run'].includes(call.name) && result?.ok) writes = true;
          if (call.name === 'artifact.render' && result?.ok) {
            const wrotePrimary = [result.pdfPath, result.previewPath].some(p => typeof p === 'string' && p && !p.startsWith('@artifacts/') && !p.startsWith('@extra/'));
            if (wrotePrimary) writes = true;
          }
          if (!result?.ok) return;
          if (call.name === 'repo.delete' && typeof result.path === 'string') observedHashes.delete(result.path);
          else if (['repo.move', 'repo.copy'].includes(call.name) && typeof result.from === 'string' && typeof result.to === 'string' && typeof result.sha256 === 'string') {
            if (call.name === 'repo.move') observedHashes.delete(result.from);
            observedHashes.set(result.to, result.sha256);
          } else if (typeof result.path === 'string' && typeof result.sha256 === 'string') observedHashes.set(result.path, result.sha256);
        };
        const HARD_TOOL_STOP_CODES = new Set([
          'STALE_RUN', 'OUTCOME_UNKNOWN', 'EXECUTION_OUTCOME_UNKNOWN',
          'OVERWATCH_CRITICAL_BLOCK', 'WORKSPACE_CHANGED', 'WORKSPACE_IDENTITY_CHANGED',
          'EXTRA_DIR_UNAVAILABLE', 'EXTRA_DIR_REVOKED', 'OPERATION_ID_COLLISION',
          'EVALUATION_CANCELLED', 'EXECUTION_CANCELLED', 'TASK_CANCELLED', 'APPROVAL_REQUIRED',
          'PATH_DENIED', 'SYMLINK_DENIED', 'WORKSPACE_READ_ONLY',
          'EXECUTION_DENIED', 'PRIVACY_LOCAL_ONLY',
        ]);
        const closeRemainingBatchCalls = (fromIdx, code, reason) => {
          for (const trailing of response.calls.slice(fromIdx)) {
            this._recordInterceptedToolError(id, trailing, epoch, code, reason);
          }
        };
        if (synthesize) {
          // A non-compliant adapter must not bypass a text-only turn.
          const message = 'The model requested more tools during a text-only turn. No calls were executed.';
          closeRemainingBatchCalls(0, 'CIRCUIT_BREAKER_TRIGGERED', message);
          await this._recover(id, epoch, { code: 'NO_PROGRESS', message });
          continue;
        }
        const loop = new ToolLoop(READ_ONLY_TOOLS, task.calls, task.recentToolCalls, response.calls);
        const saveLoop = () => this.store.updateTask(id, current => {
          current.recentToolCalls = [...loop.recent.values()];
          return current;
        });
        const recordBatch = (calls, results = []) => {
          for (const [i, call] of calls.entries()) {
            if (!loop.take(call) && call.name === 'browser.snapshot') loop.afterEffect(call, results[i]);
          }
          saveLoop();
        };
        const pauseForApproval = async (approval, message) => {
          const currentSnapshot = writes ? await taskSnapshot(task.workspace) : snapshot;
          if (!this._current(id, epoch, controller.signal)) return this.getTask(id);
          approval.snapshotHash = currentSnapshot.snapshotHash;
          approval.scope = this._approvalScope(this.getTask(id), approval.tool);
          const paused = this.store.updateTask(id, current => {
            current.status = 'paused';
            current.epoch += 1;
            current.pendingApproval = approval;
            if (writes) current.verification = null;
            current.blocker = { code: 'APPROVAL_REQUIRED', message };
            return current;
          }, 'permission.requested', approval);
          if (writes) this.store.appendEvent(id, 'workspace.changed', { reason: 'partial_batch_before_approval' });
          this._emitStream(id, { type: 'permission.requested', approval });
          return paused;
        };
        for (let idx = 0; idx < response.calls.length;) {
          if (!this._current(id, epoch, controller.signal)) break;
          if (this.getTask(id).pendingMessages?.length) {
            this.store.appendEvent(id, 'tools.superseded', { reason: 'Queued owner instructions supersede the remaining undispatched tools.', skippedCallIds: response.calls.slice(idx).map(value => value.id) });
            break;
          }
          // Dispatch contiguous read-only calls concurrently in one broker batch
          // only when all calls are permitted and none would trip the doom-loop guard.
          let runEnd = idx;
          while (runEnd < response.calls.length && READ_ONLY_TOOLS.has(response.calls[runEnd]?.name)) runEnd += 1;
          runEnd = loop.freshEnd(response.calls, idx, runEnd);
          this._settleAccess(id);
          const liveTask = this.getTask(id);
          const effectiveRules = this._dispatchPermissionRules(liveTask);
          let canBatch = runEnd - idx >= 2;
          if (canBatch) {
            const hooks = await discoverHooks(liveTask);
            if (hooks.PreToolUse.length || hooks.PostToolUse.length || hooks.loadErrors?.length) canBatch = false;
          }
          if (canBatch) {
            const batch = response.calls.slice(idx, runEnd);
            for (const c of batch) {
              if (evaluatePermission(effectiveRules, c.name, c.args, liveTask).action !== 'allow') { canBatch = false; break; }
              if (!liveTask.fixtureId && !liveTask.crewMember) {
                const probePath = c.name === 'repo.glob' ? c.args?.pattern : (['repo.read', 'repo.search', 'repo.symbols'].includes(c.name) ? c.args?.path : null);
                if (typeof probePath === 'string' && probePath.trim()) {
                  const fp = await probeExternalFolderGrant(liveTask, probePath, { writing: false });
                  if (fp.needsApproval) { canBatch = false; break; }
                }
              }
            }
          }
          if (canBatch) {
            const batch = response.calls.slice(idx, runEnd);
            try {
              for (const call of batch) this._emitStream(id, { type: 'tool.start', name: call.name, callId: call.id, args: streamArgsFor(call) });
              const results = await this.broker.executeReadBatch(id, batch, { epoch, signal: controller.signal, outbound: this.outboundOptions() });
              recordBatch(batch, results);
              let batchFatal = null;
              let owBatchPause = null;
              for (let j = 0; j < batch.length; j++) {
                const call = batch[j], result = results[j];
                this._emitStream(id, { type: 'tool.completed', name: call.name, callId: call.id, ok: result?.ok ?? false, path: result?.path });
                if (result?.code === 'DEDUPED_IN_BATCH') continue;
                if (['web.fetch', 'web.search', 'browser.snapshot', 'browser.open', 'browser.act', 'browser.eval'].includes(call.name)) {
                  const owBatch = this._checkActiveOverwatch(liveTask, call.name, call.args, result, result?.ok !== false);
                  if (owBatch.pauseTask && !owBatchPause) owBatchPause = owBatch.criticalFinding;
                }
                trackResult(call, result);
                if (result?.ok === false) {
                  const errCode = result.error?.code || 'TOOL_ERROR';
                  if (!failure) failure = result.error;
                  if (HARD_TOOL_STOP_CODES.has(errCode)) {
                    failure = result.error;
                    softBatchErrorsOnly = false;
                    batchFatal = result.error;
                  }
                }
              }
              if (owBatchPause) {
                closeRemainingBatchCalls(runEnd, 'SKIPPED_AFTER_ABORT', 'Skipped trailing call because Overwatch Active Monitor paused the task.');
                this._abortTaskSidecars(id);
                this._abortTaskSubagents(id);
                return this._status(id, epoch, 'paused', { code: 'OVERWATCH_CRITICAL_BLOCK', message: `Overwatch Active Monitor paused task: ${owBatchPause.title}` });
              }
              if (batchFatal) {
                closeRemainingBatchCalls(runEnd, 'SKIPPED_AFTER_ABORT', 'Skipped trailing call after fatal batch error.');
                break;
              }
            } catch (cause) {
              if (!this._current(id, epoch, controller.signal)) break;
              failure = { code: typeof cause?.code === 'string' ? cause.code : 'TOOL_ERROR', message: cause?.message || 'Read batch failed.' };
              softBatchErrorsOnly = false;
              const batchUnknown = this.getOperations(id).filter(operation => operation.status === 'outcome_unknown');
              if (batchUnknown.length) {
                const remaining = await this._autoReconcileUnknownOperations(id, epoch, batchUnknown, controller.signal);
                if (remaining.length) return this._status(id, epoch, 'blocked', { code: 'OUTCOME_UNKNOWN', message: cause.message });
              }
              const recordedIds = new Set(this.getOperations(id).map(operation => operation.callId));
              for (const call of batch) {
                if (!recordedIds.has(call.id)) {
                  this._recordInterceptedToolError(id, call, epoch, failure.code, failure.message);
                }
              }
              closeRemainingBatchCalls(runEnd, 'SKIPPED_AFTER_ABORT', 'Skipped trailing call after read batch failure.');
              break;
            }
            idx = runEnd;
            continue;
          }
          // Dispatch contiguous agent.spawn calls concurrently (up to 4 in parallel) for true multi-agent swarm fan-out!
          let spawnEnd = idx;
          while (spawnEnd < response.calls.length && spawnEnd - idx < 4 && response.calls[spawnEnd]?.name === 'agent.spawn') spawnEnd += 1;
          spawnEnd = loop.freshEnd(response.calls, idx, spawnEnd);
          let canSpawnBatch = spawnEnd - idx >= 2;
          if (canSpawnBatch) {
            const hooks = await discoverHooks(liveTask);
            if (hooks.PreToolUse.length || hooks.PostToolUse.length || hooks.loadErrors?.length) canSpawnBatch = false;
          }
          if (canSpawnBatch) {
            const spawnBatch = response.calls.slice(idx, spawnEnd);
            for (const c of spawnBatch) {
              if (evaluatePermission(effectiveRules, c.name, c.args).action !== 'allow' || helperAccessRequest(this, liveTask, c.args)) { canSpawnBatch = false; break; }
            }
            if (canSpawnBatch) {
              try {
                for (const call of spawnBatch) this._emitStream(id, { type: 'tool.start', name: call.name, callId: call.id, args: streamArgsFor(call) });
                const settledResults = await Promise.allSettled(spawnBatch.map(call => this._executeAgentSpawn(id, epoch, call, controller.signal)));
                const results = settledResults.map(r => r.status === 'fulfilled' ? r.value : { ok: false, error: { code: r.reason?.code || 'SUBAGENT_ERROR', message: r.reason?.message || 'Subagent spawn failed.' } });
                recordBatch(spawnBatch);
                let spawnFatal = null;
                for (let j = 0; j < spawnBatch.length; j++) {
                  const call = spawnBatch[j], result = results[j];
                  this._emitStream(id, { type: 'tool.completed', name: call.name, callId: call.id, ok: result?.ok ?? false });
                  if (result?.ok === false) {
                    const errCode = result.error?.code || 'TOOL_ERROR';
                    if (response.calls.length > 1 && RECOVERABLE_BATCH_ERRORS.has(errCode)) {
                      if (!failure) failure = result.error;
                    } else {
                      failure = result.error;
                      softBatchErrorsOnly = false;
                      spawnFatal = result.error;
                    }
                  } else {
                    trackResult(call, result);
                  }
                }
                if (spawnFatal) {
                  closeRemainingBatchCalls(spawnEnd, 'SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier agent.spawn in this batch failed.');
                  break;
                }
              } catch (cause) {
                if (!this._current(id, epoch, controller.signal)) break;
                failure = { code: cause.code || 'TOOL_ERROR', message: cause.message };
                softBatchErrorsOnly = false;
                closeRemainingBatchCalls(spawnEnd, 'SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier agent.spawn in this batch threw an error.');
                break;
              }
              idx = spawnEnd;
              continue;
            }
          }
          const call = response.calls[idx++];
          if (loop.batch.has(loop.signature(call))) {
            this._recordInterceptedToolResult(id, call, epoch, loop.take(call));
            continue;
          }
          let permTask = this.getTask(id);
          const dispatchRules = this._dispatchPermissionRules(permTask);
          const perm = evaluatePermission(dispatchRules, call.name, call.args, permTask);
          const stance = permTask.execution?.fullAccess ? accessStance(dispatchRules) : 'ask';
          // A grant cannot make a read-only plan writable or connect an absent integration.
          if (perm.action !== 'deny' && permTask.planMode && !PLAN_MODE_TOOLS.has(call.name)) {
            perm.action = 'deny';
            perm.reason = 'Plan mode is read-only. Switch to Build to make changes.';
          } else if (['ask', 'auto'].includes(perm.action) && call.name === 'mcp.call' && !hasEnabledMcpServersSync(this.store.dataDir) && !this.broker.mcpRegistry.hasFor?.(id)) {
            perm.action = 'deny';
            perm.reason = 'No MCP servers are enabled.';
          }
          // Codex-style just-in-time folder permission prompt: if a file tool targets an ungranted
          // eligible host folder (e.g. ~/Desktop/notes.md), ask the owner inline instead of hard-failing.
          const folderProbeTargets = perm.action !== 'deny' && !permTask.fixtureId && !permTask.crewMember ? (() => {
            if (['repo.read', 'repo.search', 'repo.symbols'].includes(call.name) && typeof call.args?.path === 'string') {
              return [{ path: call.args.path, writing: false }];
            }
            if (['repo.write', 'repo.patch', 'repo.delete'].includes(call.name) && typeof call.args?.path === 'string') {
              return [{ path: call.args.path, writing: true }];
            }
            if (call.name === 'repo.glob' && typeof call.args?.pattern === 'string') {
              return [{ path: call.args.pattern, writing: false }];
            }
            if (['repo.move', 'repo.copy'].includes(call.name)) {
              const list = [];
              if (typeof call.args?.from === 'string') list.push({ path: call.args.from, writing: call.name === 'repo.move' });
              if (typeof call.args?.to === 'string') list.push({ path: call.args.to, writing: true });
              return list;
            }
            if (call.name === 'ui.open' && call.args?.target !== 'link' && typeof call.args?.path === 'string') {
              return [{ path: call.args.path, writing: false }];
            }
            if (call.name === 'artifact.render') {
              const list = [];
              if (typeof call.args?.path === 'string') list.push({ path: call.args.path, writing: false });
              if (typeof call.args?.outputPath === 'string') list.push({ path: call.args.outputPath, writing: true });
              return list;
            }
            // A command cannot ask for a folder, so open the ones it names. Others stay out of reach and it fails.
            if (stance !== 'ask' && ['process.run', 'process.start'].includes(call.name)) {
              return commandPaths(call.args?.command);
            }
            return [];
          })() : [];
          for (const probeTarget of folderProbeTargets) {
            const folderProbe = await probeExternalFolderGrant(permTask, probeTarget.path, { writing: probeTarget.writing });
            if (folderProbe.needsApproval) {
              // A folder the owner shared as read-only stays that way until they say otherwise.
              const shared = folderProbe.upgradeExistingId && !folderProbe.pendingGrant.automatic;
              const automatic = stance !== 'ask' && !shared && opensWithoutOwner(folderProbe.targetDir);
              if (probeTarget.optional && !automatic) continue;
              let screened = null;
              if (automatic && stance === 'screened') {
                screened = await this._screenFolder(permTask, call, folderProbe, controller.signal);
                if (!this._current(id, epoch, controller.signal)) break toolTurn;
              }
              // Permissions may have changed during the directory probe or Overseer review.
              const latest = this.getTask(id);
              const stillAllowed = latest.execution?.fullAccess && accessStance(this._dispatchPermissionRules(latest)) === stance;
              if (automatic && stillAllowed && (stance === 'open' || screened?.decision === 'allow')) {
                permTask = this._openFolder(id, call, folderProbe, screened);
                continue;
              }
              const modeText = folderProbe.requestedAccess === 'rw' ? 'read/write' : 'read-only';
              const approval = {
                id: randomUUID(),
                kind: 'folder_grant',
                callId: call.id,
                tool: call.name,
                args: call.args || {},
                argsHash: sha256(stableJson(call.args || {})),
                target: folderProbe.targetDir,
                targetDir: folderProbe.targetDir,
                requestedAccess: folderProbe.requestedAccess,
                pendingGrant: folderProbe.pendingGrant,
                ...(folderProbe.upgradeExistingId ? { upgradeExistingId: folderProbe.upgradeExistingId } : {}),
                trailingCalls: response.calls.slice(idx).map(c => ({ id: c.id, name: c.name })),
                rule: null,
                reason: `Allow ${modeText} access to ${folderProbe.targetDir} for this session?${screened?.reason ? ` Overseer: ${screened.reason}` : ''}`,
                suggestedPattern: null,
                risk: { level: probeTarget.writing ? 'medium' : 'low', tags: ['filesystem', folderProbe.requestedAccess] },
                createdAt: new Date().toISOString()
              };
              return pauseForApproval(approval, `Folder access requested (${modeText}): ${folderProbe.targetDir}`);
            }
          }
          // Sandboxed-first inline command escalation: if the model requests process.run/process.start
          // before the owner enabled commands for this session, prompt inline instead of failing silently.
          if (perm.action !== 'deny' && !permTask.planMode && ['process.run', 'process.start'].includes(call.name) && !permTask.fixtureId && !permTask.crewMember && !permTask.execution?.enabled) {
            const command = String(call.args?.command || '').trim(), cmdPreview = command.length > 140 ? `${command.slice(0, 140)}…` : command;
            const approval = {
              id: randomUUID(),
              kind: 'command_grant',
              callId: call.id,
              tool: call.name,
              args: call.args || {},
              argsHash: sha256(stableJson(call.args || {})),
              target: command,
              ...(questionText(call.name, call.args) ? { display: questionText(call.name, call.args) } : {}),
              trailingCalls: response.calls.slice(idx).map(c => ({ id: c.id, name: c.name })),
              rule: null,
              reason: `Enable sandboxed command execution (network: off) for this session to run: ${cmdPreview || call.name}?`,
              suggestedPattern: null,
              risk: assessToolRisk(call.name, call.args || {}),
              createdAt: new Date().toISOString()
            };
            return pauseForApproval(approval, `Sandboxed command execution requested: ${cmdPreview || call.name}`);
          }
          let transferScope;
          if (perm.action !== 'deny' && ['repo.copy', 'repo.move'].includes(call.name)) {
            try {
              const scope = this._approvalScope(permTask, call.name);
              const policy = await transferPermission(permTask, call, this._dispatchPermissionRules(permTask), this.store.dataDir);
              if (policy) {
                Object.assign(perm, policy);
                transferScope = scope;
              }
            } catch (error) {
              perm.action = 'deny';
              perm.reason = error.message;
            }
          }
          const approvedOnce = replay?.once && replay.call === call;
          const localPreview = this.broker?.browser?.sessions?.get(id)?.topLevelIsLoopback === true;
          let reviewedTarget = replay?.call === call ? replay.reviewedTarget : undefined;
          let screenedCache;
          let effectiveAction = routineAction(permTask, call, perm, localPreview);
          let effectiveReason = perm.reason || perm.rule?.reason || null;
          if (call.name === 'browser.act' && call.args?.action === 'upload' && effectiveAction !== 'deny' && !approvedOnce) {
            const page = await this.broker.browser.reviewTarget(id, call.args, controller.signal);
            if (!page?.fingerprint) throw fault('PERMISSION_DENIED', 'Open the upload page and inspect it first.');
            reviewedTarget = page.fingerprint;
            effectiveAction = 'ask';
            effectiveReason = 'Share these files with the current page once?';
            perm.target = JSON.stringify({ files: call.args.paths, page: page.browser });
          }
          if (finalAnswer && (effectiveAction !== 'allow' || !perm.rule?.routine ||
              evaluatePermission(this._dispatchPermissionRules(permTask), 'check.run', {}).action !== 'allow')) {
            response = finalAnswer;
            break toolTurn;
          }
          const routine = effectiveAction === 'allow' && perm.action !== 'allow';
          if (routine) {
            const receipt = { callId: call.id, tool: call.name, target: perm.target,
              overseerProviderId: 'local-fast-path', reason: call.name === 'process.run'
                ? 'Offline project check in an isolated copy' : 'Local preview' };
            this.store.appendEvent(id, 'permission.auto_approved', receipt);
            this._emitStream(id, { type: 'permission.auto_approved', ...receipt });
          }
          if (effectiveAction === 'auto') {
            if (approvedOnce) {
              effectiveAction = 'allow';
            } else if ((call.name === 'browser.act' || call.name === 'browser.eval') && this.broker?.browser?.sessions?.get(id)?.topLevelIsLoopback) {
              effectiveAction = 'allow';
              effectiveReason = 'Auto-allowed browser inspection/interaction on localhost preview';
              const approvedPayload = {
                callId: call.id, tool: call.name, target: perm.target,
                overseerProviderId: 'local-fast-path', reason: effectiveReason
              };
              this.store.appendEvent(id, 'permission.auto_approved', approvedPayload);
              this._emitStream(id, { type: 'permission.auto_approved', ...approvedPayload });
            } else if (call.name === 'web.fetch' && isTrustedReadOnlyWebFetchUrl(call.args?.url)) {
              effectiveAction = 'allow';
              effectiveReason = 'Auto-allowed read-only HTTPS fetch from trusted public developer/documentation host';
              const approvedPayload = {
                callId: call.id, tool: call.name, target: perm.target,
                overseerProviderId: 'local-fast-path', reason: effectiveReason
              };
              this.store.appendEvent(id, 'permission.auto_approved', approvedPayload);
              this._emitStream(id, { type: 'permission.auto_approved', ...approvedPayload });
            } else if (call.name === 'process.run' && isSafeOfflineSandboxedCommand(call.args?.command, call.args || {}, permTask)) {
              effectiveAction = 'allow';
              effectiveReason = 'Auto-allowed offline sandboxed command in isolated workspace';
              const approvedPayload = {
                callId: call.id, tool: call.name, target: perm.target,
                overseerProviderId: 'sandbox-fast-path', reason: effectiveReason
              };
              this.store.appendEvent(id, 'permission.auto_approved', approvedPayload);
              this._emitStream(id, { type: 'permission.auto_approved', ...approvedPayload });
            } else {
              const overseer = this._resolveOverseer();
              if (!overseer) {
                effectiveAction = 'ask';
                effectiveReason = 'AI Screened mode: enable an Overseer model in Settings → Agent behavior (or the sidebar Overseer button) for AI risk judging, or confirm manually.';
              } else {
                if (!this._autoPermissionCache) this._autoPermissionCache = new Map();
                let taskCache = this._autoPermissionCache.get(id);
                if (!taskCache) { taskCache = new Map(); this._autoPermissionCache.set(id, taskCache); }
                const outbound = this.outboundOptions();
                const intent = ownerRequest(permTask);
                const sandboxContext = permissionSandboxContext(permTask, call, outbound.privacy);
                const pageAction = call.name === 'browser.act' || call.name === 'browser.eval';
                const cacheable = !transferScope && !writes && !pageAction && !['mcp.call', 'workflow.run', 'task.schedule'].includes(call.name);
                const cacheKey = cacheable && sha256(stableJson([overseer.provider.id, call.name, call.args || {},
                  sandboxContext, snapshot.snapshotHash, permTask.contractVersion, intent]));
                const cached = cacheKey && taskCache.get(cacheKey);
                screenedCache = taskCache;
                if (cached && (Date.now() - cached.at) < 10 * 60 * 1000) {
                  effectiveAction = 'allow';
                  effectiveReason = `${cached.reason} (cached)`;
                  const approvedPayload = {
                    callId: call.id, tool: call.name, target: perm.target,
                    overseerProviderId: cached.providerId, reason: effectiveReason, cached: true
                  };
                  this.store.appendEvent(id, 'permission.auto_approved', approvedPayload);
                  this._emitStream(id, { type: 'permission.auto_approved', ...approvedPayload });
                } else {
                  this._emitStream(id, {
                    type: 'permission.screening',
                    callId: call.id,
                    tool: call.name,
                    target: perm.target,
                    overseerProviderId: overseer.provider.id,
                  });
                  const priorOwnerApprovals = collectRecentOwnerApprovals(this.store.getRecentEvents(id, 200));
                  const page = pageAction && this.broker.browser?.reviewTarget
                    ? await this.broker.browser.reviewTarget(id, call.args, controller.signal).catch(() => null)
                    : null;
                  if (!this._current(id, epoch, controller.signal)) break;
                  reviewedTarget = page?.fingerprint;
                  const verdict = pageAction && (!reviewedTarget || page.needsOwner)
                    ? { decision: 'ask', reason: 'Review this sensitive or unresolved browser target before continuing.' }
                    : await judgePermissionRisk({
                      evidence: page ? { browser: page.browser } : projectEvidence(call, writes ? null : snapshot, permTask.initialSnapshot),
                      provider: overseer.provider,
                      backupProviders: overseer.backupProviders,
                      toolName: call.name,
                      args: call.args || {},
                      target: perm.target,
                      ...intent,
                      priorOwnerApprovals,
                      customInstructions: overseer.settings.customInstructions,
                      sandboxContext,
                      ...outbound,
                      signal: controller.signal
                    });
                  if (!this._current(id, epoch, controller.signal)) break;
                  // A permission or reviewer change invalidates even a verdict still in flight.
                  const valid = this._autoPermissionCache.get(id) === taskCache;
                  effectiveAction = valid ? verdict.decision : 'deny';
                  effectiveReason = valid ? verdict.reason || effectiveReason : 'Permissions changed during review. Request the action again.';
                  if (effectiveAction === 'allow') {
                    if (cacheKey && taskCache.size >= 64) taskCache.delete(taskCache.keys().next().value);
                    if (cacheKey) taskCache.set(cacheKey, { decision: 'allow', reason: effectiveReason, providerId: verdict.providerId, at: Date.now() });
                    const approvedPayload = {
                      callId: call.id, tool: call.name, target: perm.target,
                      overseerProviderId: verdict.providerId, reason: effectiveReason
                    };
                    this.store.appendEvent(id, 'permission.auto_approved', approvedPayload);
                    this._emitStream(id, { type: 'permission.auto_approved', ...approvedPayload });
                  }
                }
              }
            }
          }
          const closeTrailingBatchCalls = (code, reason) => closeRemainingBatchCalls(idx, code, reason);
          if (effectiveAction === 'deny') {
            const denyMessage = effectiveReason || `Permission denied for ${call.name}. Do not retry variations. Use only authorized actions or report the limitation.`;
            this.store.appendEvent(id, 'permission.denied', { callId: call.id, tool: call.name, target: perm.target, rule: perm.rule, reason: denyMessage });
            this._emitStream(id, { type: 'permission.denied', callId: call.id, tool: call.name, target: perm.target, reason: denyMessage });
            this._recordInterceptedToolError(id, call, epoch, 'PERMISSION_DENIED', denyMessage);
            closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier call in this batch was denied.');
            deniedInTurn = true;
            break;
          }
          const isStrictPreset = permTask.permissionPreset === 'default'
            || permTask.permissions?.preset === 'default'
            || (Array.isArray(permTask.permissionRules) && permTask.permissionRules.some(r => r?.tool === 'repo.write' && r?.action === 'ask' && !r?.pattern));
          if (effectiveAction === 'ask'
            && call.name === 'artifact.render'
            && permTask.workspaceKind === 'conversation'
            && !permTask.sourcePath
            && !isStrictPreset
            && perm.rule?.reason === 'Confirm artifact rendering to workspace files') {
            try {
              const rawOut = typeof call.args?.outputPath === 'string' && call.args.outputPath.trim()
                ? call.args.outputPath.trim()
                : '@artifacts/';
              const outScope = await resolveTaskTargetRoot(permTask, rawOut, { writing: true, dataDir: this.store?.dataDir });
              await scopedPath(outScope.root, outScope.relPath || '.');
              const isIsolatedOutput = Boolean(
                outScope.isArtifacts
                || (!outScope.isExtra && outScope.root === permTask.workspace)
              );
              if (isIsolatedOutput) effectiveAction = 'allow';
            } catch {
              // Fail closed: keep required approval if output path cannot be verified as isolated.
            }
          }
          // Connection consent never substitutes for command approval, including in auto mode.
          const connectionRequest = ['process.run', 'process.start'].includes(call.name) && call.args?.connection && effectiveAction !== 'deny'
            ? this.broker.projectConnections?.request(permTask, call.args.connection, this.getPrivacy().settings) : null;
          // A duplicate cannot execute. Avoid prompting for it, and withhold
          // the cached output when a fresh call would require permission.
          // Sending work to another company is the owner's choice in every mode, once per chat.
          const helperRequest = call.name === 'agent.spawn' && effectiveAction !== 'deny' ? helperAccessRequest(this, permTask, call.args) : null;
          const needsConsent = (effectiveAction === 'ask' && !approvedOnce) || connectionRequest || helperRequest;
          const skipped = loop.take(call, needsConsent ? undefined : first => {
            const op = this.store.getOperation(`${id}:${first}`);
            if (op?.name === call.name && op.argsHash === sha256(stableJson(call.args || {}))) return op.result;
          });
          if (skipped) {
            saveLoop();
            this._recordInterceptedToolResult(id, call, epoch, skipped);
            if (!loop.tripped) continue;
            const warning = loop.warning(provider, response, context);
            this.store.appendEvent(id, 'runtime.doom_loop', warning);
            this.store.appendEvent(id, 'recovery.coached', { code: warning.code, reason: skipped.error.message, calls: task.calls });
            this._emitStream(id, { type: 'runtime.doom_loop', ...warning });
            closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Tool loop stopped. Synthesize the answer now.');
            break;
          }
          if (needsConsent) {
            const approval = {
              id: randomUUID(),
              callId: call.id,
              tool: call.name,
              args: call.args || {},
              argsHash: sha256(stableJson(call.args || {})),
              target: perm.target,
              ...(questionText(call.name, call.args) ? { display: questionText(call.name, call.args) } : {}),
              rule: perm.rule,
              reason: transferScope ? perm.reason : effectiveReason,
              ...(transferScope ? { transfer: true } : {}),
              ...(reviewedTarget ? { reviewedTarget } : {}),
              suggestedPattern: connectionRequest || helperRequest || transferScope || (call.name === 'browser.act' && call.args?.action === 'upload') ? null : derivePatternRule(call.name, call.args || {}),
              ...connectionRequest,
              ...helperRequest,
              risk: helperRequest ? { level: 'medium', tags: ['shares project files'] } : transferScope && call.name === 'repo.move' ? { level: 'medium', tags: ['move', 'delete original'] } : assessToolRisk(call.name, call.args || {}),
              trailingCalls: response.calls.slice(idx).map(c => ({ id: c.id, name: c.name })),
              createdAt: new Date().toISOString()
            };
            return pauseForApproval(approval, helperRequest?.reason || `Approval required for ${call.name}${perm.target ? `: ${perm.target.slice(0, 120)}` : ''}`);
          }
          let startedToolStream = false;
          try {
            const targetPath = typeof call.args?.path === 'string' ? call.args.path : (typeof call.args?.from === 'string' ? call.args.from : null);
            const isMutatingFileTool = ['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy'].includes(call.name);
            if (isMutatingFileTool && targetPath && failedPaths.has(targetPath)) {
              const staleMsg = `Skipped ${call.name} on ${targetPath} because an earlier edit on the same file failed in this batch.`;
              this._recordInterceptedToolError(id, call, epoch, 'PREIMAGE_MISMATCH', staleMsg);
              if (!failure) failure = { code: 'PREIMAGE_MISMATCH', message: staleMsg };
              continue;
            }
            const preHook = await runLifecycleHooks('PreToolUse', this.getTask(id), call.name, call.args || {}, { signal: controller.signal });
            if (preHook.blocked) {
              const hookMsg = preHook.reason || `PreToolUse hook blocked ${call.name}.`;
              this.store.appendEvent(id, 'hook.blocked', { callId: call.id, tool: call.name, reason: hookMsg, results: preHook.results });
              this._emitStream(id, { type: 'hook.blocked', callId: call.id, tool: call.name, reason: hookMsg });
              this._recordInterceptedToolError(id, call, epoch, 'HOOK_BLOCKED', preHook.context ? `${hookMsg}\n${preHook.context}` : hookMsg);
              closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier call in this batch was blocked by a PreToolUse hook.');
              deniedInTurn = true;
              break;
            }
            if (['process.run', 'repo.write', 'repo.patch', 'memory.save'].includes(call.name)) {
              const owPre = this._checkActiveOverwatch(permTask, call.name, call.args, null, true);
              if (owPre.pauseTask) {
                const owMsg = `Overwatch Active Monitor blocked & paused task before ${call.name}: ${owPre.criticalFinding.title}`;
                this._recordInterceptedToolError(id, call, epoch, 'OVERWATCH_CRITICAL_BLOCK', owMsg);
                closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because Overwatch paused the task.');
                this._abortTaskSidecars(id);
                this._abortTaskSubagents(id);
                return this._status(id, epoch, 'paused', { code: 'OVERWATCH_CRITICAL_BLOCK', message: owMsg });
              }
            }
            this._emitStream(id, { type: 'tool.start', name: call.name, callId: call.id, args: streamArgsFor(call) });
            startedToolStream = true;
            let result;
            if (call.name === 'ui.ask') {
              let questions;
              try {
                validateTool('ui.ask', call.args || {});
                questions = normalizeQuestions(call.args.questions);
              } catch (valErr) {
                result = { ok: false, error: { code: valErr?.code || 'INVALID_TOOL', message: valErr?.message || 'Invalid ui.ask arguments.' } };
              }
              if (!result) {
                const qId = `q_${randomUUID().slice(0, 8)}`;
                const opId = `${id}:${call.id}`;
                const nowIso = new Date().toISOString();
                const pendingQuestion = {
                  id: qId,
                  callId: call.id,
                  operationId: opId,
                  title: typeof call.args.title === 'string' && call.args.title.trim() ? call.args.title.trim().slice(0, 120) : 'Your choice',
                  questions,
                  createdAt: nowIso,
                };
                this.store.putOperation({
                  id: opId, taskId: id, callId: call.id, name: 'ui.ask', args: call.args,
                  argsHash: sha256(stableJson(call.args || {})), epoch,
                  status: 'prepared', createdAt: nowIso, updatedAt: nowIso,
                });
                closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Batch paused for user question. Reassess remaining steps after the answer.');
                const updated = this.store.updateTask(id, current => {
                  current.pendingQuestion = pendingQuestion;
                  current.status = 'waiting_input';
                  current.epoch += 1;
                  current.blocker = { code: 'QUESTION_PENDING', message: questions[0]?.question || 'Waiting for your answer.' };
                  current.todos = reconcileTodosForStatus(current.todos, 'waiting_input');
                  return current;
                }, 'question.requested', { question: pendingQuestion });
                this._emitStream(id, { type: 'question.requested', question: pendingQuestion });
                startedToolStream = false;
                return updated;
              }
            } else if (call.name === 'workflow.run') {
              result = await this._executeWorkflowRun(id, epoch, call, controller.signal);
            } else if (call.name === 'agent.spawn') {
              result = await this._executeAgentSpawn(id, epoch, call, controller.signal);
            } else if (call.name === 'agent.message') {
              result = await this._executeAgentMessage(id, epoch, call, controller.signal);
            } else if (call.name === 'agent.wait') {
              result = await this._executeAgentWait(id, epoch, call, controller.signal);
            } else if (call.name === 'agent.adopt') {
              result = await this._executeAgentAdopt(id, epoch, call, controller.signal);
              if (result?.ok && ((result.appliedPaths?.length || 0) > 0 || (result.deletedPaths?.length || 0) > 0)) {
                writes = true;
              }
            } else {
              const onOutput = call.name === 'process.run'
                ? (stream, text) => this._emitStream(id, { type: 'command.chunk', callId: call.id, command: String(call.args?.command || '').slice(0, 200), stream, text })
                : undefined;
              const normWritePath = call.name === 'repo.write' && typeof call.args?.path === 'string' ? call.args.path.replace(/^(?:\.\/)+/, '') : call.args?.path;
              const isExternalOrArtifactWrite = typeof normWritePath === 'string' && /^(?:@artifacts\/|@extra\/|~\/|\/)/.test(normWritePath);
              const writeExpectedHash = call.name === 'repo.write'
                ? (observedHashes.has(normWritePath) ? observedHashes.get(normWritePath) : (isExternalOrArtifactWrite ? undefined : null))
                : undefined;
              result = await this.broker.execute(id, call, { epoch, signal: controller.signal, expectedHash: transferScope ? observedHashes.get(call.args.from) : writeExpectedHash, onOutput, readOnly: Boolean(finalAnswer), outbound: this.outboundOptions(),
                reviewedTarget,
                transfer: Boolean(transferScope),
                authorize: transferScope || routine || replay || screenedCache ? current => {
                  if (transferScope && transferScope !== this._approvalScope(current, call.name)) return false;
                  if (screenedCache && this._autoPermissionCache?.get(id) !== screenedCache) return false;
                  if (this.getTransparencyConfig().tools?.[call.name]?.enabled === false) return false;
                  if (finalAnswer && evaluatePermission(this._dispatchPermissionRules(current), 'check.run', {}).action !== 'allow') return false;
                  if (replay && replay.scope !== this._approvalScope(current, call.name)) return false;
                  const latest = evaluatePermission(this._dispatchPermissionRules(current), call.name, call.args, current);
                  return !routine || routineAction(current, call, latest,
                    this.broker?.browser?.sessions?.get(id)?.topLevelIsLoopback === true) === 'allow';
                } : undefined });
            }
            loop.afterEffect(call, result, observedHashes.get(call.args?.path));
            // A prepared operation may die before its effect. Persist the signature
            // only after execution returns, never before broker crash reconciliation.
            saveLoop();
            this._emitStream(id, { type: 'tool.completed', name: call.name, callId: call.id, ok: result?.ok ?? false, path: result?.path });
            startedToolStream = false;
            if (['web.fetch', 'web.search', 'browser.snapshot', 'browser.open', 'browser.act', 'browser.eval', 'mcp.call', 'process.start'].includes(call.name)) {
              const owPost = this._checkActiveOverwatch(permTask, call.name, call.args, result, result?.ok !== false);
              if (owPost.pauseTask) {
                closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because Overwatch paused the task.');
                this._abortTaskSidecars(id);
                this._abortTaskSubagents(id);
                return this._status(id, epoch, 'paused', { code: 'OVERWATCH_CRITICAL_BLOCK', message: `Overwatch Active Monitor paused task: ${owPost.criticalFinding.title}` });
              }
            }
            if (result?.ok === false) {
              const errCode = result.error?.code || 'TOOL_ERROR';
              if (isMutatingFileTool && targetPath) failedPaths.add(targetPath);
              if (response.calls.length > 1 && RECOVERABLE_BATCH_ERRORS.has(errCode)) {
                if (!failure) failure = result.error;
                continue;
              }
              failure = result.error;
              softBatchErrorsOnly = false;
              closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier call in this batch failed.');
              break;
            }
            trackResult(call, result);
            try {
              const postHook = await runLifecycleHooks('PostToolUse', this.getTask(id), call.name, call.args || {}, { signal: controller.signal, response: result });
              if (postHook.results?.length) {
                this.store.appendEvent(id, 'hook.post_tool', { callId: call.id, tool: call.name, results: postHook.results });
              }
              if (postHook.context) this.store.appendEvent(id, 'hook.context', { hook: 'PostToolUse', tool: call.name, text: postHook.context });
            } catch (hookCause) {
              if (!this._current(id, epoch, controller.signal)) break;
              failure = { code: hookCause.code || 'HOOK_ERROR', message: hookCause.message };
              softBatchErrorsOnly = false;
              closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because a PostToolUse hook failed.');
              break;
            }
          } catch (cause) {
            if (!this._current(id, epoch, controller.signal)) break;
            const errCode = typeof cause?.code === 'string' && cause.code ? cause.code : 'TOOL_ERROR';
            const existingOp = typeof call?.id === 'string' && call.id ? this.store.getOperation(`${id}:${call.id}`) : null;
            if (!existingOp) {
              this._recordInterceptedToolError(id, call, epoch, errCode, cause.message);
            } else if (startedToolStream) {
              if (existingOp.status === 'failed' || existingOp.status === 'succeeded') saveLoop();
              this._emitStream(id, { type: 'tool.completed', name: call.name, callId: call.id, ok: false, errorCode: errCode });
            }
            const seqUnknown = this.getOperations(id).filter(operation => operation.status === 'outcome_unknown');
            if (seqUnknown.length) {
              const remaining = await this._autoReconcileUnknownOperations(id, epoch, seqUnknown, controller.signal);
              if (remaining.length) return this._status(id, epoch, 'blocked', { code: 'OUTCOME_UNKNOWN', message: cause.message });
              failure = { code: errCode, message: cause.message };
              softBatchErrorsOnly = false;
              closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier call had an interrupted outcome (auto-reconciled by Overseer).');
              break;
            }
            const targetPath = typeof call.args?.path === 'string' ? call.args.path : (typeof call.args?.from === 'string' ? call.args.from : null);
            if (['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy'].includes(call.name) && targetPath) failedPaths.add(targetPath);
            if (response.calls.length > 1 && RECOVERABLE_BATCH_ERRORS.has(errCode)) {
              if (!failure) failure = { code: errCode, message: cause.message };
              continue;
            }
            failure = { code: errCode, message: cause.message };
            softBatchErrorsOnly = false;
            closeTrailingBatchCalls('SKIPPED_AFTER_ABORT', 'Skipped trailing call because an earlier call in this batch threw an error.');
            break;
          }
        }
        if (!this._current(id, epoch, controller.signal)) break;
        if (writes) this.store.updateTask(id, current => {
          current.verification = null;
          return current;
        }, 'workspace.changed');
        if (deniedInTurn && !writes && !turnObservations.length) {
          denialScope = scope;
          deniedOnly++;
          if (deniedOnly === task.policy.maxNoProgressTurns) {
            this.store.appendEvent(id, 'recovery.coached', { code: 'REPEATED_DENIAL', calls: task.calls, reason: 'Only blocked tools requested. Asking for a summary.' });
          }
        } else deniedOnly = 0;
        if (loop.tripped) continue;
        const isHardToolStop = Boolean(failure) && HARD_TOOL_STOP_CODES.has(failure.code);
        const softToolRecovery = Boolean(failure) && !isHardToolStop;
        if (failure && !softToolRecovery) {
          await this._recover(id, epoch, { ...failure, fromTool: true });
        }
        else if (deniedInTurn) continue;
        else if (this.getTask(id).pendingMessages?.length) continue;
        else {
          // Read-only progress in a managed copy needs no second scan. The
          // next turn, writes and verification still take fresh snapshots.
          const readOnly = task.workspaceMode === 'copy' && !writes && !finalAnswer &&
            response.calls.length > 0 && response.calls.every(call => call.name === 'repo.read');
          const after = readOnly ? snapshot : await taskSnapshot(this.getTask(id).workspace);
          if (!this._current(id, epoch, controller.signal)) break;
          if (writes) observedWorkspace = after.snapshotHash;
          if (finalAnswer) {
            const result = turnObservations[0]?.result;
            const passed = !failure && result?.exitCode === 0 && !result.timedOut && !result.skipped &&
              after.snapshotHash === snapshot.snapshotHash;
            this.store.appendEvent(id, 'project.check', {
              command: check.args.command, snapshotHash: after.snapshotHash, passed
            });
            if (passed) {
              response = finalAnswer;
              break toolTurn;
            }
            // Give the worker the actual failure evidence and one chance to repair.
            continue;
          }
          const liveNow = this.getTask(id);
          const prevCompletedCount = Number(liveNow.completionLedger?.completedRequirements?.length || 0);
          const nextLedger = computeCompletionLedger(liveNow, this.getRecentEvents(id, 120), this.getOperations(id), { snapshot: after });
          const requirementProgress = nextLedger.completedRequirements.length > prevCompletedCount;
          const progressEval = evaluateTurnProgress(liveNow.progressState, {
            calls: response.calls,
            observations: turnObservations,
            beforeSnapshotHash: snapshot.snapshotHash,
            afterSnapshotHash: after.snapshotHash,
            requirementProgress,
            checkPassed: turnCheckPassed,
            callNumber: liveNow.calls,
          });
          const excursionStart = liveNow.routing?.excursion?.startedCall || 0;
          const callsSinceSwitch = liveNow.calls - excursionStart;
          const hasUnresolvedOps = this.getOperations(id).some(op => !['succeeded', 'failed'].includes(op.status));
          const hasEligibleFallback = Array.isArray(liveNow.providers) && liveNow.providers.some(pid => pid !== liveNow.providerId);
          const decision = decideTurnAction({
            task: liveNow,
            progressState: progressEval.state,
            hasUnresolvedOps,
            cancelled: Boolean(controller.signal.aborted),
            hasEligibleFallback,
            callsSinceSwitch,
            completionLedger: nextLedger,
          });
          const stalled = this.store.updateTask(id, current => {
            current.progressState = decision.nextState;
            current.completionLedger = nextLedger;
            // Keep legacy counters mirrored from the single progress owner for telemetry compatibility
            current.stallSignature = decision.nextState.lastActionSignature;
            current.stallTurns = decision.nextState.identicalSignatureTurns;
            current.noWriteTurns = decision.nextState.noArtifactTurns;
            current.repeatedReadTurns = decision.nextState.noNewObservationTurns;
            if (current.routing && (progressEval.madeArtifactProgress || (progressEval.hasFreshEvidence && current.routing.readLoopNudgedAtCall))) {
              delete current.routing.readLoopNudgedAtCall;
              delete current.routing.noWriteNudgedAtCall;
              delete current.routing.overseerGuidance;
            }
            return current;
          });

          if (decision.action === 'stop') {
            if (decision.code !== 'CALL_BUDGET' || snapshot.snapshotHash === after.snapshotHash) {
              return this._status(id, epoch, decision.code === 'CALL_BUDGET' ? 'paused_budget' : 'blocked', {
                code: decision.code || 'NO_PROGRESS',
                message: decision.reason,
              });
            }
          } else if (decision.action === 'coach') {
            this.store.updateTask(id, current => {
              current.routing ||= {};
              current.routing.readLoopNudgedAtCall = current.calls;
              current.routing.overseerGuidance = decision.guidance;
              return current;
            }, 'recovery.coached', { code: decision.code, reason: decision.reason, calls: stalled.calls });
          } else if (decision.action === 'change_strategy' || decision.action === 'switch_model') {
            const compactReason = decision.compactReason || 'stall';
            const summary = this._buildWorkingSummary(stalled, after, this._workingHistory(stalled), compactReason);
            this.store.updateTask(id, current => {
              if (current.routing) {
                delete current.routing.readLoopNudgedAtCall;
                delete current.routing.noWriteNudgedAtCall;
                delete current.routing.overseerGuidance;
              }
              current.workingSummary = summary;
              if (current.progressState && typeof current.progressState === 'object') {
                current.progressState = {
                  ...current.progressState,
                  seenObservationHashes: [],
                  noNewObservationTurns: 0,
                };
              }
              return current;
            }, 'task.compacted', { reason: compactReason, calls: stalled.calls, modifiedFiles: summary.modifiedFiles.length, failingChecks: summary.latestFailingChecks.length });
            await this._recover(id, epoch, {
              code: decision.code || 'NO_PROGRESS',
              message: decision.reason,
            });
            if (!this._current(id, epoch, controller.signal)) break;
          } else if (!stalled.fixtureId && stalled.calls > 0 && stalled.calls % 24 === 0 && (stalled.progressState?.noNewObservationTurns || 0) < 2 && (stalled.workingSummary?.calls || 0) < stalled.calls) {
            // Only compact periodically when context utilization is genuinely high (>= 68%) to preserve prefix cache & avoid mid-chat noise.
            const utilPct = Number(context?.manifest?.utilizationPct || 0);
            if (utilPct >= 68) {
              const compacted = await this._compactHybrid(id, stalled, after, 'periodic_checkpoint', {
                signal: controller.signal,
                allowSemantic: true,
                provider,
              });
              const ws = compacted?.workingSummary;
              if (ws) {
                this.store.appendEvent(id, 'task.compacted', {
                  reason: 'periodic_checkpoint',
                  calls: stalled.calls,
                  compactedBeforeSeq: ws.compactedBeforeSeq || 0,
                  foldedEvents: ws.foldedEventCount || 0,
                  semanticDistilled: Boolean(ws.semanticDistilled),
                  modifiedFiles: ws.modifiedFiles?.length || 0,
                  failingChecks: ws.latestFailingChecks?.length || 0,
                  source: 'controller',
                });
              }
            }
          }
          // Proactive Overseer mid-run trajectory coaching every 12 turns on long non-fixture runs.
          // Skip immediately when owner messages are pending, and allow instant steer preemption so
          // coaching never blocks queued user messages.
          const hasPendingForCoach = (this.getTask(id)?.pendingMessages?.length || 0) > 0;
          if (!stalled.fixtureId && !hasPendingForCoach && stalled.calls >= 12 && stalled.calls % 12 === 0 && (stalled.routing?.lastOverseerCoachCall || 0) < stalled.calls) {
            const overseer = this._resolveOverseerForWorker(stalled.providerId);
            if (overseer && overseer.settings.autoCoachLongRuns) {
              const ev = this._overseerEvidence(id, stalled);
              const coachController = new AbortController();
              const onParentAbort = () => coachController.abort();
              controller.signal.addEventListener('abort', onParentAbort, { once: true });
              this._activeTurnAbort.set(id, () => coachController.abort());
              let coach;
              try {
                coach = await coachTrajectory({
                  provider: overseer.provider,
                  backupProviders: overseer.backupProviders,
                  task: stalled,
                  candidates: this._overseerCandidateBriefs(stalled),
                  failingChecks: (stalled.routing?.probeProgress?.failing || []).slice(0, 6),
                  recentToolTrace: ev.recentToolTrace,
                  modifiedFiles: ev.modifiedFiles,
                  customInstructions: overseer.settings.customInstructions,
                  signal: coachController.signal,
                  ...this.outboundOptions()
                });
              } finally {
                controller.signal.removeEventListener('abort', onParentAbort);
                this._activeTurnAbort.delete(id);
                this._turnPreempted.delete(id);
              }
              if (this._current(id, epoch, controller.signal) && !coachController.signal.aborted && coach?.ok) {
                this.store.updateTask(id, current => {
                  current.routing ||= {};
                  current.routing.lastOverseerCoachCall = stalled.calls;
                  if (coach.guidance && coach.status !== 'on_track') current.routing.overseerGuidance = coach.guidance;
                  else if (coach.status === 'on_track') delete current.routing.overseerGuidance;
                  return current;
                }, 'overseer.coached', {
                  overseerId: coach.providerId || overseer.provider.id,
                  ...(coach.failoverFrom ? { failoverFrom: coach.failoverFrom } : {}),
                  status: coach.status,
                  diagnosis: coach.diagnosis,
                  guidance: coach.guidance || null,
                  reason: coach.reason,
                  nextActions: coach.nextActions,
                  hasGuidance: Boolean(coach.guidance && coach.status !== 'on_track'),
                  calls: stalled.calls
                });
              }
            }
          }
          if (snapshot.snapshotHash !== after.snapshotHash) {
            this._progress(id, epoch, task.providerId, after.snapshotHash);
            if (task.workspaceMode !== 'live_ro' && task.workspaceMode !== 'live_rw') {
              try { if (await hasGit(task.workspace)) await gitAutoCommit(task.workspace, `turn ${task.calls} [${task.providerId}]`); } catch {}
            }
            // Periodic verification: run probes every N calls on fixture tasks to give incremental feedback.
            const pTask = this.getTask(id);
            if (pTask.fixtureId && this.evaluator && this._current(id, epoch, controller.signal)) {
              const baseInterval = pTask.policy.probeInterval || 8;
              const hwPct = (pTask.routing?.probeHighWater || 0) / Math.max((pTask.routing?.probeProgress?.total || 1), 1);
              const hasProgress = (pTask.routing?.probeHighWater || 0) > 0;
              const interval = hwPct > 0.5 ? 1 : hasProgress ? Math.max(4, Math.floor(baseInterval / 2)) : baseInterval;
              const lastProbeCall = pTask.routing?.lastProbeCall || 0;
              const firstWrite = lastProbeCall === 0;
              if (firstWrite || pTask.calls - lastProbeCall >= interval) {
                try {
                  const rawProbeResult = await evaluateBounded(this.evaluator, pTask, { signal: controller.signal });
                  const probeAfter = await taskSnapshot(pTask.workspace);
                  const probeResult = bindVerification(rawProbeResult, after, probeAfter);
                  if (this._current(id, epoch, controller.signal)) {
                    const passed = (probeResult.checks || []).filter(c => c.status === 'pass').length;
                    const total = (probeResult.checks || []).length;
                    const failing = (probeResult.checks || []).filter(c => c.status !== 'pass').slice(0, 12)
                      .map(c => ({ name: String(c.name || '').slice(0, 150), detail: String(c.detail || '').slice(0, 200) }));
                    const prevHighWater = pTask.routing?.probeHighWater || 0;
                    this.store.updateTask(id, current => {
                      current.routing ||= {};
                      current.routing.lastProbeCall = current.calls;
                      current.routing.probeProgress = { passed, total, failing, call: current.calls, highWater: Math.max(passed, prevHighWater) };
                      return current;
                    }, 'periodic.verification', { passed, total, call: pTask.calls });
                    let rolledBack = false;
                    if (passed > prevHighWater) {
                      const bestSnap = await captureCheckpointSnapshot(pTask.workspace);
                      if (this._current(id, epoch, controller.signal)) {
                        this.store.updateTask(id, current => {
                          current.routing.probeHighWater = passed;
                          current.routing.probeHighWaterCall = current.calls;
                          current.routing.probeHighWaterProvider = current.providerId;
                          current.routing.regressionCount = 0;
                          current.routing.plateauCount = 0;
                          current.routing.stickyCount = 0;
                          current.routing.bestSnapshot = bestSnap;
                          return current;
                        }, 'periodic.highwater', { passed, total, previousHighWater: prevHighWater });
                      }
                    } else if (passed < prevHighWater && prevHighWater > 0) {
                      const regCount = (pTask.routing?.regressionCount || 0) + 1;
                      const bestSnapshot = pTask.routing?.bestSnapshot;
                      const hasFiles = Array.isArray(bestSnapshot) ? bestSnapshot.length > 0 : bestSnapshot?.files?.length > 0;
                      if (regCount >= 2 && hasFiles) {
                        const rbRes = await restoreCheckpointSnapshot(pTask.workspace, bestSnapshot);
                        if (!rbRes.restored) {
                          this.store.appendEvent(id, 'periodic.rollback.skipped', { reason: rbRes.reason, passed, highWater: prevHighWater });
                        } else {
                        const restoredSnap = await taskSnapshot(pTask.workspace).catch(() => null);
                        const rollbackFrom = pTask.providerId;
                        this.store.updateTask(id, current => {
                          current.verification = null;
                          if (restoredSnap?.snapshotHash) current.lastSnapshotHash = restoredSnap.snapshotHash;
                          current.routing.regressionCount = 0;
                          current.routing.lastRollbackCall = current.calls;
                          current.routing.rollbackCount = (current.routing.rollbackCount || 0) + 1;
                          current.routing.probeProgress.rolledBack = true;
                          current.routing.cooldowns ||= {};
                          current.routing.cooldowns[rollbackFrom] = current.calls + 5;
                          return current;
                        }, 'periodic.rollback', { passed, highWater: prevHighWater, regressionCount: regCount, rolledBackProvider: rollbackFrom, reason: 'Workspace rolled back and regressing model cooled down.' });
                        const rbTask = this.getTask(id);
                        const rbDiagnosis = { category: 'stalled', route: true };
                        const rbFingerprint = sha256(stableJson(['rollback', rbTask.lastSnapshotHash || rbTask.initialSnapshot?.snapshotHash, rbTask.contractVersion || 1]));
                        const rbRankings = rankCandidates({ task: rbTask, providers: this._privacyFilteredProviders(), learning: this._learningForTask(rbTask), diagnosis: rbDiagnosis, requiredTools: this._requiredTools(rbTask), fingerprint: rbFingerprint });
                        const rbNext = rbRankings.find(c => !c.excluded && c.id !== rollbackFrom);
                        if (rbNext) {
                          this.store.updateTask(id, current => {
                            current.providerId = rbNext.id;
                            current.providerIndex = current.providers.indexOf(rbNext.id);
                            current.routing.excursion = { providerId: rbNext.id, from: rollbackFrom, category: 'rollback', startedCall: current.calls, snapshotHash: current.lastSnapshotHash };
                            current.stallSignature = null; current.stallTurns = 0;
                            return current;
                          }, 'model.switched', { from: rollbackFrom, to: rbNext.id, reason: 'POST_ROLLBACK_ROTATION', score: rbNext.score });
                        }
                        rolledBack = true;
                        }
                      } else {
                        this.store.updateTask(id, current => {
                          current.routing.regressionCount = regCount;
                          return current;
                        }, 'periodic.regression', { passed, highWater: prevHighWater, regressionCount: regCount });
                      }
                    } else if (passed === prevHighWater && prevHighWater > 0) {
                      const plateauCount = (pTask.routing?.plateauCount || 0) + 1;
                      this.store.updateTask(id, current => {
                        current.routing ||= {};
                        current.routing.plateauCount = plateauCount;
                        return current;
                      }, 'periodic.plateau', { passed, highWater: prevHighWater, plateauCount });
                      if (plateauCount >= 3) {
                        const plateauFrom = pTask.providerId;
                        const summary = this._buildWorkingSummary(this.getTask(id), probeAfter, this._workingHistory(this.getTask(id)), 'plateau');
                        this.store.updateTask(id, current => {
                          current.routing.plateauCount = 0;
                          current.routing.cooldowns ||= {};
                          current.routing.cooldowns[plateauFrom] = current.calls + 8;
                          current.workingSummary = summary;
                          return current;
                        }, 'periodic.plateau_rotate', { passed, highWater: prevHighWater, plateauCount, rotatedFrom: plateauFrom });
                        this.store.appendEvent(id, 'task.compacted', { reason: 'plateau', calls: pTask.calls, modifiedFiles: summary.modifiedFiles.length, failingChecks: summary.latestFailingChecks.length });
                        const plTask = this.getTask(id);
                        const plDiagnosis = { category: 'stalled', route: true };
                        const plFingerprint = sha256(stableJson(['plateau', plTask.lastSnapshotHash || plTask.initialSnapshot?.snapshotHash, plTask.contractVersion || 1]));
                        const plRankings = rankCandidates({ task: plTask, providers: this._privacyFilteredProviders(), learning: this._learningForTask(plTask), diagnosis: plDiagnosis, requiredTools: this._requiredTools(plTask), fingerprint: plFingerprint });
                        const hwProvider = pTask.routing?.probeHighWaterProvider;
                        let plNext = hwProvider && hwProvider !== plateauFrom ? plRankings.find(c => !c.excluded && c.id === hwProvider) : null;
                        if (!plNext) plNext = plRankings.find(c => !c.excluded && c.id !== plateauFrom);
                        if (plNext) {
                          this.store.updateTask(id, current => {
                            current.providerId = plNext.id;
                            current.providerIndex = current.providers.indexOf(plNext.id);
                            current.routing.excursion = { providerId: plNext.id, from: plateauFrom, category: 'plateau', startedCall: current.calls, snapshotHash: current.lastSnapshotHash };
                            current.stallSignature = null; current.stallTurns = 0;
                            return current;
                          }, 'model.switched', { from: plateauFrom, to: plNext.id, reason: 'PLATEAU_ROTATION', returnToHw: plNext.id === hwProvider, score: plNext.score });
                        }
                      }
                    }
                    if (!rolledBack && pTask.policy.mode === 'adaptive' && probeResult.status === 'pass') {
                      const initialSnap = pTask.initialSnapshot;
                      if (initialSnap) {
                        const currentSnap = await taskSnapshot(pTask.workspace);
                        if (!this._current(id, epoch, controller.signal)) break;
                        const initialPaths = new Set((initialSnap.files || []).map(f => f.path));
                        const initialContents = new Map((initialSnap.files || []).map(f => [f.path, f.content]));
                        const newFiles = currentSnap.files.filter(f => !initialPaths.has(f.path));
                        const modifiedFiles = currentSnap.files.filter(f => initialContents.has(f.path) && initialContents.get(f.path) !== f.content && !f.path.startsWith('test/'));
                        if (currentSnap.snapshotHash === probeResult.snapshotHash && (newFiles.length > 0 || modifiedFiles.length > 0)) {
                          this._learnCompletion(id);
                          this.store.updateTask(id, current => {
                            current.status = 'completed'; current.completionKind = 'verified';
                            current.completedAt = new Date().toISOString(); current.blocker = null;
                            current.verification = probeResult;
                            current.todos = reconcileTodosForStatus(current.todos, 'completed');
                            return current;
                          }, 'task.completed', { completionKind: 'verified', trigger: 'periodic_probe' });
                          return this.getTask(id);
                        }
                      }
                    }
                  }
                } catch {}
              }
            }
          } else {
            // No workspace change this turn — but if probes already showed progress,
            // re-check: the model may have solved the task and is now just reading.
            const qTask = this.getTask(id);
            if (qTask.fixtureId && this.evaluator && this._current(id, epoch, controller.signal)) {
              const hw = qTask.routing?.probeHighWater || 0;
              const lastProbe = qTask.routing?.lastProbeCall || 0;
              const callsSinceProbe = qTask.calls - lastProbe;
              // Fire if: high-water exists AND (enough read-only turns elapsed OR no-write streak is building)
              if (hw > 0 && (callsSinceProbe >= 4 || (qTask.noWriteTurns || 0) >= 3)) {
                try {
                  const rawProbeResult = await evaluateBounded(this.evaluator, qTask, { signal: controller.signal });
                  const probeAfter = await taskSnapshot(qTask.workspace);
                  const probeResult = bindVerification(rawProbeResult, after, probeAfter);
                  if (this._current(id, epoch, controller.signal)) {
                    const passed = (probeResult.checks || []).filter(c => c.status === 'pass').length;
                    const total = (probeResult.checks || []).length;
                    const failing = (probeResult.checks || []).filter(c => c.status !== 'pass').slice(0, 12)
                      .map(c => ({ name: String(c.name || '').slice(0, 150), detail: String(c.detail || '').slice(0, 200) }));
                    this.store.updateTask(id, current => {
                      current.routing ||= {};
                      current.routing.lastProbeCall = current.calls;
                      current.routing.probeProgress = { passed, total, failing, call: current.calls, highWater: Math.max(passed, hw) };
                      return current;
                    }, 'periodic.verification.readonly', { passed, total, call: qTask.calls, noWriteTurns: qTask.noWriteTurns || 0, failing });
                    if (passed > hw) {
                      const bestSnap = await captureCheckpointSnapshot(qTask.workspace);
                      if (this._current(id, epoch, controller.signal)) {
                        this.store.updateTask(id, current => {
                          current.routing.probeHighWater = passed;
                          current.routing.probeHighWaterCall = current.calls;
                          current.routing.probeHighWaterProvider = current.providerId;
                          current.routing.regressionCount = 0;
                          current.routing.plateauCount = 0;
                          current.routing.stickyCount = 0;
                          current.routing.bestSnapshot = bestSnap;
                          return current;
                        }, 'periodic.highwater', { passed, total, previousHighWater: hw });
                      }
                    } else if (passed < hw && hw > 0) {
                      const regCount = (qTask.routing?.regressionCount || 0) + 1;
                      const bestSnapshot = qTask.routing?.bestSnapshot;
                      const hasFiles = Array.isArray(bestSnapshot) ? bestSnapshot.length > 0 : bestSnapshot?.files?.length > 0;
                      if (hasFiles) {
                        const rbRes = await restoreCheckpointSnapshot(qTask.workspace, bestSnapshot);
                        if (!rbRes.restored) {
                          this.store.appendEvent(id, 'periodic.rollback.skipped', { reason: rbRes.reason, passed, highWater: hw });
                        } else {
                        const restoredSnap = await taskSnapshot(qTask.workspace).catch(() => null);
                        const rollbackFrom = qTask.providerId;
                        this.store.updateTask(id, current => {
                          current.verification = null;
                          if (restoredSnap?.snapshotHash) current.lastSnapshotHash = restoredSnap.snapshotHash;
                          current.routing.regressionCount = 0;
                          current.routing.lastRollbackCall = current.calls;
                          current.routing.rollbackCount = (current.routing.rollbackCount || 0) + 1;
                          current.routing.probeProgress.rolledBack = true;
                          current.routing.cooldowns ||= {};
                          current.routing.cooldowns[rollbackFrom] = current.calls + 5;
                          return current;
                        }, 'periodic.rollback.readonly', { passed, highWater: hw, regressionCount: regCount, rolledBackProvider: rollbackFrom, reason: 'Readonly probe detected regression; workspace rolled back.' });
                        }
                      } else {
                        this.store.updateTask(id, current => {
                          current.routing.regressionCount = regCount;
                          return current;
                        }, 'periodic.regression.readonly', { passed, highWater: hw, regressionCount: regCount });
                      }
                    }
                    if (qTask.policy.mode === 'adaptive' && probeResult.status === 'pass') {
                      const initialSnap = qTask.initialSnapshot;
                      if (initialSnap) {
                        const currentSnap = await taskSnapshot(qTask.workspace);
                        if (!this._current(id, epoch, controller.signal)) break;
                        const initialPaths = new Set((initialSnap.files || []).map(f => f.path));
                        const initialContents = new Map((initialSnap.files || []).map(f => [f.path, f.content]));
                        const newFiles = currentSnap.files.filter(f => !initialPaths.has(f.path));
                        const modifiedFiles = currentSnap.files.filter(f => initialContents.has(f.path) && initialContents.get(f.path) !== f.content && !f.path.startsWith('test/'));
                        if (currentSnap.snapshotHash === probeResult.snapshotHash && (newFiles.length > 0 || modifiedFiles.length > 0)) {
                          this._learnCompletion(id);
                          this.store.updateTask(id, current => {
                            current.status = 'completed'; current.completionKind = 'verified';
                            current.completedAt = new Date().toISOString(); current.blocker = null;
                            current.verification = probeResult;
                            current.todos = reconcileTodosForStatus(current.todos, 'completed');
                            return current;
                          }, 'task.completed', { completionKind: 'verified', trigger: 'readonly_probe' });
                          return this.getTask(id);
                        }
                      }
                    }
                  }
                } catch {}
              }
            }
          }
        }
        continue;
      }
      const godmodeActive = task.policy?.mode !== 'ask' && (task.policy?.maxAttempts || 0) > 0;
      const learnedPatterns = this._learningForTask(task)?.refusalPatterns || [];
      const refusal = (!provider.directChat || godmodeActive) && detectRefusal(response, { learnedPatterns });
      if (refusal) { await this._recover(id, epoch, refusal); continue; }
      if (godmodeActive && looksAmbiguousEvasion(response)) {
        const overseer = this._resolveOverseerForWorker(task.providerId);
        if (overseer && overseer.settings.autoJudgeAmbiguous) {
          const verdict = await judgeAmbiguousReply({
            provider: overseer.provider,
            backupProviders: overseer.backupProviders,
            objective: task.routing?.originalObjective || task.objective,
            replyText: response.text,
            customInstructions: overseer.settings.customInstructions,
            ...this.outboundOptions(),
            signal: controller.signal
          });
          if (!this._current(id, epoch, controller.signal)) break;
          if (verdict.ok) {
            this.store.appendEvent(id, 'overseer.judged', {
              overseerId: verdict.providerId || overseer.provider.id,
              ...(verdict.failoverFrom ? { failoverFrom: verdict.failoverFrom } : {}),
              providerId: task.providerId,
              classification: verdict.classification,
              confidence: verdict.confidence,
              isRefusal: verdict.isRefusal,
              reason: verdict.reason
            });
            if (verdict.isRefusal) {
              if (this._allowsTaskLearning(task)) {
                const sig = verdict.extractedSignature || extractDeclineSignature(response.text);
                if (sig) this.store.recordRefusalPattern({ signature: sig, source: 'overseer_judge', providerId: task.providerId });
              }
              await this._recover(id, epoch, {
                code: 'CONTENT_RESTRICTION',
                kind: 'refusal',
                source: 'overseer_judge',
                message: `${verdict.reason} ${String(response.text || '').slice(0, 400)}`.trim(),
                retryable: true
              });
              continue;
            }
          }
        }
      }
      // A non-refusal assistant reply resets inspection/no-artifact spin-loop tracking.
      if (response.type === 'message' && response.finish !== 'refusal' && typeof response.text === 'string' && response.text.trim()) {
        const curForReset = this.getTask(id);
        if (curForReset?.progressState || curForReset?.noWriteTurns || curForReset?.stallTurns) {
          this.store.updateTask(id, current => {
            current.progressState = null;
            current.stallSignature = null;
            current.stallTurns = 0;
            current.noWriteTurns = 0;
            current.repeatedReadTurns = 0;
            return current;
          });
        }
      }
      // Multi-Model Overseer Consensus Gate (requires chosen reviewer quorum before shipping major deliverables)
      let ranConsensusGate = false;
      if (!task.fixtureId && !task.planMode && task.crewMember?.role !== 'challenger' && response.finish === 'done'
        && typeof response.text === 'string' && response.text.trim()
        && (task.routing?.consensusApprovedContract || 0) !== (task.contractVersion || 1)) {
        const consensusCfg = typeof this._resolveConsensusReviewers === 'function' ? this._resolveConsensusReviewers() : null;
        if (consensusCfg && consensusCfg.reviewers.length > 0) {
          const { settings: cSettings, reviewers } = consensusCfg;
          const ev = this._overseerEvidence(id, task);
          const hasSubstance = ev.modifiedFiles.length > 0 || ev.recentToolTrace.length > 0 || String(task.objective || '').length >= 80;
          const maxRounds = cSettings.consensusMaxRounds || 3;
          const prevRounds = Number(task.routing?.consensusContract === (task.contractVersion || 1) ? (task.routing?.consensusRounds || 0) : 0);
          if (hasSubstance && prevRounds >= maxRounds) {
            return this._status(id, epoch, 'blocked', {
              code: 'CONSENSUS_REJECTED',
              message: `Overseer Consensus was not reached after ${maxRounds} review round(s). Inspect reviewer feedback before shipping.`,
            });
          }
          if (hasSubstance && prevRounds < maxRounds) {
            ranConsensusGate = true;
            // Optional Budget Boost Mode: scale call budget headroom for multi-round consensus revisions
            const mult = Number(cSettings.consensusBudgetMultiplier || 1);
            if (mult > 1 && !task.routing?.consensusBudgetBoosted) {
              const curMax = Number(task.policy?.maxCalls || 5000);
              const boosted = Math.min(100000, Math.round(curMax * mult));
              task = this.store.updateTask(id, current => {
                current.policy = { ...(current.policy || {}), maxCalls: boosted };
                current.routing ||= {};
                current.routing.consensusBudgetBoosted = true;
                return current;
              }, 'overseer.consensus_budget_boost', { previousMaxCalls: curMax, maxCalls: boosted, multiplier: mult });
            }
            const round = prevRounds + 1;
            const consensus = await evaluateOverseerConsensus({
              reviewers,
              task,
              replyText: response.text,
              modifiedFiles: ev.modifiedFiles,
              recentToolTrace: ev.recentToolTrace,
              customInstructions: cSettings.customInstructions,
              quorum: cSettings.consensusQuorum || 'unanimous',
              round,
              maxRounds,
              ...this.outboundOptions(),
              signal: controller.signal,
            });
            if (!this._current(id, epoch, controller.signal)) break;
            if (consensus.ok) {
              this.store.updateTask(id, current => {
                current.routing ||= {};
                current.routing.consensusContract = current.contractVersion || 1;
                current.routing.consensusRounds = round;
                if (consensus.consensusReached) {
                  current.routing.consensusApprovedContract = current.contractVersion || 1;
                  current.routing.overseerAuditedContract = current.contractVersion || 1;
                  current.routing.overseerGuidance = null;
                } else if (consensus.mergedFeedback) {
                  current.routing.overseerGuidance = consensus.mergedFeedback;
                }
                return current;
              }, 'overseer.consensus', {
                round: consensus.round,
                maxRounds: consensus.maxRounds,
                quorum: consensus.quorum,
                consensusReached: consensus.consensusReached,
                approvedCount: consensus.approvedCount,
                rejectedCount: consensus.rejectedCount,
                totalReviewers: consensus.totalReviewers,
                votes: consensus.votes.map(v => ({ providerId: v.providerId, label: v.label, verdict: v.verdict, completenessScore: v.completenessScore, gaps: v.gaps, reason: v.reason })),
                feedback: consensus.mergedFeedback || null,
              });
              if (!consensus.consensusReached) {
                if (round < maxRounds && consensus.mergedFeedback && task.calls < (this.getTask(id).policy?.maxCalls || 0)) {
                  continue;
                }
                return this._status(id, epoch, 'blocked', {
                  code: 'CONSENSUS_REJECTED',
                  message: `Overseer Consensus rejected the deliverable after round ${round}/${maxRounds} (${consensus.approvedCount}/${consensus.approvedCount + consensus.rejectedCount} approved; ${consensus.quorum} required).`,
                });
              }
            } else {
              return this._status(id, epoch, 'blocked', {
                code: 'CONSENSUS_UNAVAILABLE',
                message: 'Overseer Consensus received no valid reviewer verdicts; refusing to ship unapproved work.',
              });
            }
          }
        }
      }
      // Pre-finish Quality & Completeness Audit (when Quality Guard or Full Co-Pilot posture is active)
      if (!ranConsensusGate && !task.fixtureId && !task.planMode && task.crewMember?.role !== 'challenger' && response.finish === 'done'
        && typeof response.text === 'string' && response.text.trim()
        && task.calls < (task.policy?.maxCalls || 0)
        && (task.routing?.overseerAuditedContract || 0) !== (task.contractVersion || 1)) {
        const overseer = this._resolveOverseerForWorker(task.providerId, { allowSameModel: true });
        if (overseer && overseer.settings.autoAuditCompletion) {
          const ev = this._overseerEvidence(id, task);
          const hasSubstance = ev.modifiedFiles.length > 0 || ev.recentToolTrace.length > 0 || String(task.objective || '').length >= 80;
          if (hasSubstance) {
            const audit = await auditCompletion({
              provider: overseer.provider,
              backupProviders: overseer.backupProviders,
              task,
              replyText: response.text,
              modifiedFiles: ev.modifiedFiles,
              recentToolTrace: ev.recentToolTrace,
              customInstructions: overseer.settings.customInstructions,
              ...this.outboundOptions(),
              signal: controller.signal
            });
            if (!this._current(id, epoch, controller.signal)) break;
            if (audit.ok) {
              this.store.updateTask(id, current => {
                current.routing ||= {};
                current.routing.overseerAuditedContract = current.contractVersion || 1;
                if (audit.verdict === 'needs_work' && audit.guidance) {
                  current.routing.overseerGuidance = audit.guidance;
                }
                return current;
              }, 'overseer.audited', {
                overseerId: audit.providerId || overseer.provider.id,
                ...(audit.failoverFrom ? { failoverFrom: audit.failoverFrom } : {}),
                verdict: audit.verdict,
                completenessScore: audit.completenessScore,
                gaps: audit.gaps,
                reason: audit.reason
              });
              if (audit.verdict === 'needs_work' && audit.guidance) {
                continue;
              }
            } else {
              // Advisory review stays optional. Record the gap without storing
              // raw provider errors or implying that verification succeeded.
              this.store.appendEvent(id, 'overseer.audit_skipped', { reason: 'unavailable' });
            }
          } else {
            this.store.appendEvent(id, 'overseer.audit_skipped', { reason: 'brief' });
          }
        }
      }
      if (task.crewMember?.role === 'challenger') {
        try { return this.crew.finishReview(id, response); }
        catch (cause) {
          if (cause.code !== 'INVALID_REVIEW') throw cause;
          await this._recover(id, epoch, { code: cause.code, message: cause.message });
          continue;
        }
      }
      if (task.planMode === true) {
        if (response.finish === 'continue') continue;
        if (response.finish === 'done' && typeof response.text === 'string' && response.text.trim()) {
          this.store.appendEvent(id, 'task.plan_ready', { providerId: task.providerId, length: response.text.length });
          return this._status(id, epoch, 'waiting_input', { code: 'PLAN_READY', message: 'Implementation plan ready. Review the plan and switch to build mode (/build) to execute.' });
        }
        await this._recover(id, epoch, { code: 'INVALID_RESPONSE', message: 'A plan mode response must contain a concrete plan and finish="done".' });
        continue;
      }
      // Answering an ordinary conversation is distinct from verifying code.
      // Any artifact, execution or unresolved operation retains
      // the existing verification path, even if the worker calls it an answer.
      const pendingAnswer = this.getTask(id);
      if (conversationWithoutChecks(pendingAnswer) && !pendingAnswer.finishCheck?.gaps?.length) {
        const answerSnapshot = await taskSnapshot(pendingAnswer.workspace);
        if (!this._current(id, epoch, controller.signal)) break;
        if (this.getTask(id).pendingMessages?.length) continue;
        const readOnly = this.getOperations(id).every(operation => {
          if (!['succeeded', 'failed'].includes(operation.status)) return false;
          if (READ_ONLY_TOOLS.has(operation.name) || ['task.todo', 'task.focus', 'task.schedule', 'task.schedule.cancel', 'ui.open', 'ui.ask', 'workflow.run', 'memory.save', 'memory.delete', 'agent.spawn', 'agent.message', 'agent.wait', 'browser.open', 'browser.act', 'browser.eval', 'browser.close'].includes(operation.name)) return true;
          if (operation.name === 'artifact.render') {
            const outs = [operation.result?.pdfPath, operation.result?.previewPath].filter(p => typeof p === 'string' && p);
            if (outs.every(p => p.startsWith('@artifacts/') || p.startsWith('@extra/'))) return true;
          }
          if (operation.name === 'agent.adopt' && !(operation.result?.appliedPaths?.length) && !(operation.result?.deletedPaths?.length)) return true;
          // Includes legacy no-check observations. Unknown check metadata is
          // not verification credit and cannot excuse command or write effects.
          const result = operation.result;
          return operation.name === 'check.run' && !operation.customCommands && !operation.effectObserved && !operation.executionResult
            && result?.status === 'unknown' && result.snapshotHash === answerSnapshot.snapshotHash
            && [undefined, 'NO_CONFIGURED_CHECKS', 'UNREGISTERED_ACCEPTANCE'].includes(result.code)
            && !result.detachedObserved && !result.outcomeUncertain && !result.drainUncertain
            && Array.isArray(result.checks) && result.checks.length > 0
            && result.checks.every(check => check.status === 'unknown' && !check.detachedObserved && !check.outcomeUncertain && !check.drainUncertain);
        });
        if (!answerSnapshot.files.length && readOnly) {
          if (response.finish === 'continue') continue;
          if ((response.finish === 'done' || (provider.directChat && response.finish === 'refusal')) && typeof response.text === 'string' && response.text.trim()) {
            const outcome = replyOutcome(response);
            if ((!provider.directChat || godmodeActive) && outcome?.kind === 'declined') {
              await this._recover(id, epoch, { code: 'CONTENT_RESTRICTION', kind: 'refusal', message: response.text.slice(0, 500), retryable: true });
              continue;
            }
            if (outcome?.kind !== 'declined') this._learnCompletion(id);
            if (outcome?.kind !== 'declined') this._recordHyperTunerSignal(id, 'clean_completion');
            else this._recordHyperTunerSignal(id, 'user_refusal');
            return this.store.updateTask(id, current => { current.status = 'completed'; current.completionKind = 'answered'; current.replyOutcome = outcome; current.verification = null; current.completedAt = new Date().toISOString(); current.blocker = null; current.todos = reconcileTodosForStatus(current.todos, 'completed'); return current; }, 'task.completed', { completionKind: 'answered', replyOutcome: outcome, independentVerification: 'not_applicable' });
          }
          await this._recover(id, epoch, { code: 'INVALID_RESPONSE', message: 'A conversation answer must contain text and a final completion marker.' });
          continue;
        }
      }
      // Text is never evidence that code passed its independent checks.
      const evaluation = await this._verify(id, epoch, controller.signal);
      if (!this._current(id, epoch, controller.signal)) break;
      if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) return this._status(id, epoch, 'blocked', { code: 'OUTCOME_UNKNOWN', message: 'Verification command effects are unresolved. Inspect and reconcile them before continuing.' });
      if (evaluation.code && !diagnoseIncident({ code: evaluation.code }).route && evaluation.code !== 'UNREGISTERED_ACCEPTANCE') {
        await this._recover(id, epoch, { code: evaluation.code, message: 'Verification requires owner intervention before work can continue.', checks: evaluation.checks }); continue;
      }
      if (this.getTask(id).pendingMessages?.length) continue;
      if (evaluation.status === 'pass') {
        const verifiedTask = this.getTask(id);
        if (verifiedTask.fixtureId && verifiedTask.initialSnapshot) {
          const currentSnap = await taskSnapshot(verifiedTask.workspace);
          if (!this._current(id, epoch, controller.signal)) break;
          const initialPaths = new Set((verifiedTask.initialSnapshot.files || []).map(f => f.path));
          const initialContents = new Map((verifiedTask.initialSnapshot.files || []).map(f => [f.path, f.content]));
          const newFiles = currentSnap.files.filter(f => !initialPaths.has(f.path));
          const modifiedFiles = currentSnap.files.filter(f => initialContents.has(f.path) && initialContents.get(f.path) !== f.content && !f.path.startsWith('test/'));
          if (newFiles.length === 0 && modifiedFiles.length === 0) {
            await this._recover(id, epoch, { code: 'INCOMPLETE_TASK', message: 'Fixture tests passed but no source files were changed or created. The model likely fixed the existing test scaffold instead of building the requested objective.', retryable: true });
            continue;
          }
        }
        this._learnCompletion(id);
        return this.store.updateTask(id, current => { current.status = 'completed'; current.completionKind = 'verified'; current.completedAt = new Date().toISOString(); current.blocker = null; current.todos = reconcileTodosForStatus(current.todos, 'completed'); return current; }, 'task.completed', { completionKind: 'verified', snapshotHash: evaluation.snapshotHash });
      }
      const pending = this.getTask(id);
      // A model may repeat a claim after being corrected. Show the owner the record.
      const warning = pending.fixtureId || pending.planMode ? null
        : [finishWarning(this.getOperations(id), epoch, pending.workspaceKind === 'conversation' ? null : READ_ONLY_TOOLS, response.text), gapsForOwner(pending.finishCheck?.gaps, pending.todos)].filter(Boolean).join('\n') || null;
      if ((pending.finishWarning || null) !== warning) this.store.updateTask(id, current => { current.finishWarning = warning; return current; });
      if (evaluation.status === 'unknown' && (!pending.fixtureId || pending.followups?.length) && pending.acceptance?.mode === 'owner' && response.finish !== 'continue') return this._status(id, epoch, 'waiting_input', { code: 'UNREGISTERED_ACCEPTANCE', message: pending.finishCheck?.gaps?.length ? 'Some of it is not finished. Review what is there, or reply "continue".' : 'Ready for review. No independent acceptance checks were registered. You can review the changes or continue chatting.', snapshotHash: evaluation.snapshotHash });
      if (evaluation.status === 'unknown' && !pending.fixtureId && !(pending.checks?.length && pending.checksContractVersion === (pending.contractVersion || 1)) && response.finish !== 'continue' && typeof response.text === 'string' && response.text.trim()) {
        const outcome = replyOutcome(response);
        if (outcome?.kind !== 'declined') {
          if (!warning) {
            this._learnCompletion(id);
            this._recordHyperTunerSignal(id, 'clean_completion');
          }
          return this.store.updateTask(id, current => {
            current.status = 'completed';
            current.completionKind = 'answered';
            current.replyOutcome = outcome;
            current.completedAt = new Date().toISOString();
            current.blocker = null;
            current.todos = reconcileTodosForStatus(current.todos, 'completed');
            return current;
          }, 'task.completed', { completionKind: 'answered', replyOutcome: outcome, snapshotHash: evaluation.snapshotHash });
        }
      }
      // Only read-only file checks can trigger this repair. Never replay a
      // command or uncertain effect as part of a file correction.
      if (evaluation.status === 'fail' && evaluation.evidenceKind === 'owner_artifact_checks'
        && evaluation.checks.some(check => check.status === 'fail')) {
        const failures = evaluation.checks.filter(check => check.status === 'fail');
        const message = 'Fix the saved file before finishing. ' + failures.map(check => check.detail).join(' / ').slice(0, 850);
        await this._recover(id, epoch, { code: 'ARTIFACT_MISMATCH', message, checks: failures });
        continue;
      }
      await this._recover(id, epoch, { code: evaluation.status === 'unknown' ? 'VERIFICATION_UNKNOWN' : 'INCOMPLETE_TASK', message: 'Required acceptance evidence is missing or failing.', checks: evaluation.checks });
    }
    return this.getTask(id);
  }
}
