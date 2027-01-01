/* Extracted Runtime domain module: RuntimeSubagentsConclaveMixin */
import { clipMiddle } from './prompt-text.mjs';
import { queuedMedia } from './attachment-limits.mjs';
import { teamCorrection } from './conclave-threads.mjs';
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256, stableJson } from './broker.mjs';
import { validateTool } from './tool-schema.mjs';
import { createSubagentSession, driveSubagentSession, adoptSubagentWorktree, cleanupSubagentWorktree } from './subagents.mjs';
import { loadBenchmarkMatrix, matchBenchmarkEntry } from './ultra-router.mjs';
import { estimateWorkerTelemetry } from './conclave-roster.mjs';
import { castConclavePersonas, normalizeConclaveRunInput, runConclaveSession } from './conclave-engine.mjs';
import {
  DEFAULT_CONCLAVE_QUOTA_POLICY,
  buildConclaveQuotaSnapshot,
  harnessIdForProvider,
  normalizeConclaveQuotaPolicy,
  parseRateLimitCooldown,
} from './conclave-quotas.mjs';
import {
  CONCLAVE_PLAYBOOKS,
  buildConclaveHarnessManifest,
  buildConclaveOrchestratorDoctrine,
  summarizeConclaveConvergence,
} from './conclave-orchestrator.mjs';
import { active, fault, withFollowups } from './runtime-helpers.mjs';

export class RuntimeSubagentsConclaveMixin {
  async queueWorkerSteer(taskId, workerId, message) {
    const cleanWorkerId = typeof workerId === 'string' ? workerId.trim().slice(0, 128) : '';
    if (!cleanWorkerId) throw fault('INVALID_MESSAGE', 'Worker identifier is required.');
    const text = String(message || '').trim().slice(0, 2000);
    if (!text) throw fault('INVALID_MESSAGE', 'Steer message cannot be empty.');
    const task = this.getTask(taskId);
    const activeMap = this.activeSubagents.get(taskId);
    const existingSession = this._subagentSessions.get(taskId)?.get(cleanWorkerId);
    if (existingSession || activeMap?.has(cleanWorkerId)) {
      const steerItem = { id: randomUUID(), text, state: 'queued', queuedAt: new Date().toISOString(), consumedAt: null };
      let queuedCount = 0;
      if (existingSession) {
        existingSession.steerQueue = Array.isArray(existingSession.steerQueue) ? existingSession.steerQueue : [];
        existingSession.steerQueue.push(steerItem);
        queuedCount = existingSession.steerQueue.filter(item => (typeof item === 'string' || item?.state === 'queued')).length;
      } else {
        const key = `${taskId}:${cleanWorkerId}`;
        const next = [...(this._workerSteers.get(key) || []), steerItem].slice(-12);
        this._workerSteers.set(key, next);
        queuedCount = next.filter(item => (typeof item === 'string' || item?.state === 'queued')).length;
      }
      const worker = activeMap?.get(cleanWorkerId);
      this.store.appendEvent(taskId, 'conclave.steered', { workerId: cleanWorkerId, steerId: steerItem.id, message: text, state: 'queued', target: 'subagent',
        ...(worker?.conclaveRunId ? { conclaveRunId: worker.conclaveRunId, role: worker.role } : {}) });
      this._emitStream(taskId, { type: 'conclave.steered', workerId: cleanWorkerId, steerId: steerItem.id, message: text, state: 'queued', target: 'subagent' });
      return { ok: true, target: 'subagent', workerId: cleanWorkerId, steerId: steerItem.id, state: 'queued', queued: queuedCount };
    }
    const crew = this.crew?.record(taskId);
    if (crew && Object.values(crew.members || {}).includes(cleanWorkerId)) {
      const roleEntry = Object.entries(crew.members || {}).find(([, wid]) => wid === cleanWorkerId);
      const crewRole = roleEntry?.[0] || 'worker';
      if (crewRole === 'verifier') {
        throw fault('INVALID_STEER', 'Independent verifier checks cannot be steered mid-run.');
      }
      const child = this.store.getTask(cleanWorkerId);
      const live = child && active.has(child.status) && this.crew.workerCurrent(child);
      const receipt = live
        ? { target: 'crew_worker', state: 'queued', steerId: randomUUID(), queued: 1 }
        : { target: 'note', state: 'note', queued: 0 };
      if (live) {
        await this.submitMessage(cleanWorkerId, `[Conclave steer → ${crewRole}] ${text}`, receipt.steerId, 'steer');
      }
      const event = { ...receipt, workerId: cleanWorkerId, role: crewRole, message: text, conclaveRunId: crew.id };
      this.store.appendEvent(taskId, 'conclave.steered', event);
      this._emitStream(taskId, { type: 'conclave.steered', ...event });
      return { ok: true, workerId: cleanWorkerId, ...receipt };
    }
    // Never turn a late worker-only message into a team-wide directive.
    if (cleanWorkerId.startsWith('conclave_')) throw fault('CONCLAVE_STALE', 'This attempt has ended. Open the worker to send a follow-up.');
    const activeConclave = this._conclaveRuns.has(taskId)
      || (!['failed', 'cancelled', 'completed'].includes(task.status)
        && task.conclaveState?.nextPhase !== 'done'
        && ['waiting_human', 'paused', 'paused_budget'].includes(task.conclaveState?.status));
    if (activeConclave) {
      const steerItem = {
        id: randomUUID(),
        runId: task.conclaveState?.runId || this._conclaveRuns.get(taskId)?.runId || null,
        workerId: cleanWorkerId,
        message: text,
        state: 'queued',
        queuedAt: new Date().toISOString(),
        consumedAt: null,
      };
      this.store.updateTask(taskId, current => {
        const cs = current.conclaveState || {};
        current.conclaveState = {
          ...cs,
          steers: [...(Array.isArray(cs.steers) ? cs.steers : []), steerItem].slice(-24),
          updatedAt: steerItem.queuedAt,
        };
        return current;
      });
      this.store.appendEvent(taskId, 'conclave.steered', {
        workerId: cleanWorkerId, steerId: steerItem.id, runId: steerItem.runId,
        message: text, state: 'queued', target: 'conclave',
      });
      this._emitStream(taskId, {
        type: 'conclave.steered', workerId: cleanWorkerId, steerId: steerItem.id,
        runId: steerItem.runId, message: text, state: 'queued', target: 'conclave',
      });
      return { ok: true, target: 'conclave', workerId: cleanWorkerId, steerId: steerItem.id, state: 'queued', queued: 1 };
    }
    if (active.has(task.status)) {
      const res = await this.submitMessage(task.id, `[Conclave steer → ${cleanWorkerId}] ${text}`, undefined, 'steer');
      this._emitStream(taskId, { type: 'conclave.steered', workerId: cleanWorkerId, message: text, target: 'orchestrator' });
      return { ok: true, target: 'orchestrator', workerId: cleanWorkerId, queued: res.task?.pendingMessages?.length || 1 };
    }
    this.store.appendEvent(taskId, 'conclave.steered', { workerId: cleanWorkerId, message: text, target: 'note' });
    this._emitStream(taskId, { type: 'conclave.steered', workerId: cleanWorkerId, message: text, target: 'note' });
    return { ok: true, target: 'note', workerId: cleanWorkerId, queued: 1 };
  }
  drainWorkerSteer(taskId, workerId) {
    const key = `${taskId}:${workerId}`;
    const list = this._workerSteers.get(key);
    if (!list?.length) return [];
    const nowIso = new Date().toISOString();
    const out = [];
    for (const item of list) {
      if (typeof item === 'string') {
        out.push(item);
      } else if (item && item.state === 'queued') {
        item.state = 'consumed';
        item.consumedAt = nowIso;
        out.push(item.text);
      }
    }
    return out;
  }
  peekWorkerSteer(taskId, workerId) {
    const key = `${taskId}:${workerId}`;
    const list = this._workerSteers.get(key);
    if (!list?.length) return false;
    return list.some(item => typeof item === 'string' || item?.state === 'queued');
  }
  async castConclavePersonas(input = {}, { signal } = {}) {
    return castConclavePersonas({
      runtime: this,
      mission: input?.mission,
      mode: input?.mode || 'parallel',
      count: input?.count || 3,
      useModel: input?.useModel !== false,
      signal,
    });
  }
  startConclaveRun(taskId, input = {}, { recordUserMessage = true } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(taskId);
    if (task.crewMember) throw fault('CREW_MEMBER', 'Control crew workers through their parent conversation.');
    this.crew.assertIdle(taskId);
    if (this.sourceChanges.busy(taskId)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    if (this.broker.locks.has(taskId)) throw fault('RUN_DRAINING', 'Workspace work is still settling.');
    if (this.runs.has(taskId) || active.has(task.status)) {
      throw Object.assign(new Error('This task is already running — wait for it to finish or pause it before launching a new Conclave.'), { code: 'TASK_BUSY', status: 409 });
    }
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot run a Conclave.');
    const normalized = normalizeConclaveRunInput(input);
    if (normalized.workflowId) {
      const explicitIds = [...normalized.personas.map(p => p.providerId), normalized.synthesisProviderId].filter(Boolean);
      const allowed = this._privacyFilteredProviders();
      for (const pid of explicitIds) {
        const provider = allowed.get(pid);
        if (!provider || provider.available === false || provider.closed || provider.kind === 'scripted') {
          throw Object.assign(new Error(`Workflow model unavailable or blocked by privacy settings: ${pid}`), { code: 'PROVIDER_UNAVAILABLE', status: 400 });
        }
      }
    }
    const controller = new AbortController();
    const entry = { controller, promise: null };
    this.runs.set(taskId, entry);
    entry.promise = runConclaveSession({
      runtime: this,
      taskId,
      mission: normalized.mission,
      agents: normalized.agents,
      personas: normalized.personas,
      autoCast: normalized.autoCast,
      mode: normalized.mode,
      formationName: normalized.formationName,
      workflowId: normalized.workflowId,
      synthesisProviderId: normalized.synthesisProviderId,
      recordUserMessage,
      signal: controller.signal,
    }).catch(err => {
      if (err?.code !== 'cancelled') process.stderr.write(`Conclave ${taskId}: ${err?.message || err}\n`);
      return null;
    }).finally(() => {
      if (this.runs.get(taskId) === entry) this.runs.delete(taskId);
      if (this.closed || controller.signal.aborted) return;
      this._drainPostConclaveQueue(taskId);
    });
    return { task: this.getTask(taskId), promise: entry.promise, ...normalized };
  }
  _drainPostConclaveQueue(taskId) {
    try {
      const finished = this.getTask(taskId);
      const cs = finished.conclaveState || null;
      const conclaveTerminal = !cs || (cs.nextPhase === 'done' && ['completed', 'failed', 'cancelled'].includes(cs.status));
      const hasQueued = Boolean(finished.pendingMessages?.length || finished.deferredMessages?.length);
      if (
        hasQueued &&
        conclaveTerminal &&
        !active.has(finished.status) &&
        finished.status !== 'paused' &&
        finished.status !== 'cancelled' &&
        !this.runs.has(taskId)
      ) {
        const nextQueue = [...(finished.pendingMessages || []), ...(finished.deferredMessages || [])];
        const [nextMsg, ...rest] = nextQueue;
        if (nextMsg) {
          const { attachments: nextAttachments, ...nextRest } = nextMsg;
          const followup = { ...nextRest, appliedAt: new Date().toISOString(), contractVersion: (finished.contractVersion || 1) + 1 };
          const pendingRoute = this._resolvePendingProviders(finished);
          const baseForNext = this._withProviderRoute(finished, pendingRoute);
          const proposed = {
            ...withFollowups(baseForNext, [...(finished.followups || []), followup]),
            pendingMessages: [],
            deferredMessages: rest,
            status: 'queued',
            attachments: queuedMedia(finished.attachments, nextAttachments),
          };
          this.store.updateTask(taskId, () => proposed, 'user.messages.applied', {
            ids: [nextMsg.id],
            contractVersion: proposed.contractVersion,
            source: 'owner',
            ...(pendingRoute ? { providerId: pendingRoute[0], providers: pendingRoute } : {}),
          });
          this.run(taskId).catch(() => {});
        }
      }
    } catch {}
  }
  controlTeamWorker(taskId, body) {
    const task = this.getTask(taskId);
    const live = this._conclaveRuns.get(taskId);
    const cs = task.conclaveState;
    if (this.closed || task.crewMember || task.status !== 'running' || cs?.workflowId !== 'lead-team' ||
        task.epoch !== cs.taskEpoch || live?.runId !== cs.runId || body.runId !== cs.runId ||
        body.revision !== (cs.revision || 0) || !live.controlWorker?.(body.action, body.workerId)) {
      throw fault('CONCLAVE_STALE', 'This worker changed. Refresh the stage and try again.');
    }
    return { ok: true };
  }
  resumeConclaveRun(taskId, correction = null) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(taskId);
    if (task.crewMember) throw fault('CREW_MEMBER', 'Control crew workers through their parent conversation.');
    this.crew.assertIdle(taskId);
    if (this.sourceChanges.busy(taskId)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    if (this.broker.locks.has(taskId)) throw fault('RUN_DRAINING', 'Workspace work is still settling.');
    const cs = correction ? teamCorrection(this, task, correction) : task.conclaveState;
    if (!cs || cs.nextPhase === 'done' || !['waiting_human', 'paused', 'paused_budget', 'running'].includes(cs.status)) {
      throw fault('NO_CONCLAVE_TO_RESUME', 'No paused or gated Conclave run to resume.');
    }
    if (this.runs.has(taskId)) {
      throw Object.assign(new Error('This Conclave is already running.'), { code: 'TASK_BUSY', status: 409 });
    }
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot resume.');
    const controller = new AbortController();
    const entry = { controller, promise: null };
    this.runs.set(taskId, entry);
    entry.promise = runConclaveSession({
      runtime: this,
      taskId,
      mission: cs.mission,
      agents: (cs.specialists || []).map(s => s.slug),
      mode: cs.mode || 'parallel',
      formationName: cs.formationName || null,
      recordUserMessage: false,
      resume: true,
      correctionState: correction ? cs : null,
      signal: controller.signal,
    }).catch(err => {
      if (err?.code !== 'cancelled') process.stderr.write(`Conclave resume ${taskId}: ${err?.message || err}\n`);
      return null;
    }).finally(() => {
      if (this.runs.get(taskId) === entry) this.runs.delete(taskId);
      if (this.closed || controller.signal.aborted) return;
      this._drainPostConclaveQueue(taskId);
    });
    return { task: this.getTask(taskId), promise: entry.promise, resumed: true, runId: cs.runId };
  }
  /** @param {string} taskId @param {{ keepBackground?: boolean }} [options] Background helpers go on after the reply. Pause, cancel and delete stop them too. */
  _abortTaskSubagents(taskId, { keepBackground = false } = {}) {
    for (const spawn of this._subagentSpawns?.values() || []) {
      if (spawn.taskId === taskId) spawn.controller.abort();
    }
    const sessions = this._subagentSessions.get(taskId);
    if (!sessions) return;
    for (const s of sessions.values()) {
      if (keepBackground && s.background && s.status === 'running') continue;
      try { s.controller?.abort(); } catch {}
    }
  }
  /** After a finished reply: drop the helpers' copies, but keep work that still runs or was never merged. */
  async _tidyFinishedSubagents(taskId) {
    const sessions = this._subagentSessions.get(taskId);
    if (!sessions) return;
    const keep = session => session.status === 'running' || (session.mode === 'worktree' && session.lastResult?.filesChanged?.length > 0 && !session.merged);
    if (![...sessions.values()].some(keep)) return this._cleanupTaskSubagents(taskId);
    for (const [workerId, session] of [...sessions]) {
      if (keep(session)) continue;
      await cleanupSubagentWorktree(session).catch(() => {});
      this._workerSteers.delete(`${taskId}:${workerId}`);
      sessions.delete(workerId);
    }
  }
  async _cleanupTaskSubagents(taskId) {
    this._abortTaskSubagents(taskId);
    await Promise.allSettled([...this._subagentSpawns.values()].filter(spawn => spawn.taskId === taskId).map(spawn => spawn.promise));
    const sessions = this._subagentSessions.get(taskId);
    if (sessions) {
      await Promise.allSettled([...sessions.values()].map(s => s.promise).filter(Boolean));
      await Promise.allSettled([...sessions.values()].map(s => cleanupSubagentWorktree(s)));
      for (const wid of sessions.keys()) this._workerSteers.delete(`${taskId}:${wid}`);
      this._subagentSessions.delete(taskId);
    }
    const steerPrefix = `${taskId}:`;
    for (const k of [...this._workerSteers.keys()]) {
      if (k.startsWith(steerPrefix)) this._workerSteers.delete(k);
    }
    const cleanId = String(taskId || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64);
    if (cleanId) {
      const subDir = resolve(this.store.dataDir, 'subagents', cleanId);
      const subRoot = resolve(this.store.dataDir, 'subagents') + sep;
      if (subDir.startsWith(subRoot)) {
        await fs.rm(subDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  async _executeAgentSpawn(id, epoch, call, signal) {
    validateTool('agent.spawn', call.args || {});
    // Snapshot the logical request before the first await. Reserve both the
    // durable ID and its in-process promise before session/worktree setup.
    call = { ...call, id: call.id || `sub-${randomUUID()}`, args: structuredClone(call.args || {}) };
    const spawnOpId = `${id}:${call.id}`;
    const argsHash = sha256(stableJson(call.args));
    const existingOp = this.store.getOperation(spawnOpId);
    if (existingOp) {
      if (existingOp.name !== call.name || existingOp.argsHash !== argsHash) {
        throw fault('OPERATION_ID_COLLISION', 'A tool call ID was reused with different arguments.');
      }
      if (existingOp.result && ['succeeded', 'failed'].includes(existingOp.status)) return { ...existingOp.result, deduplicated: true };
      const pending = this._subagentSpawns.get(spawnOpId);
      if (pending) return { ...await pending.promise, deduplicated: true };
      // An interrupted launch cannot safely be repeated just because its
      // process-local session is gone. Explicit reconciliation is required.
      throw fault('OUTCOME_UNKNOWN', 'A previous subagent launch has an unresolved outcome.');
    }
    const controller = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.store.putOperation({ id: spawnOpId, taskId: id, callId: call.id, name: call.name, args: call.args,
      argsHash, epoch, status: 'prepared', createdAt: new Date().toISOString() }, 'tool.started');
    const entry = { taskId: id, controller, promise: null };
    this._subagentSpawns.set(spawnOpId, entry);
    entry.promise = Promise.resolve().then(() => this._executeReservedAgentSpawn(id, epoch, call, combinedSignal)).catch(error => {
      const result = { ok: false, error: { code: error?.code || 'SUBAGENT_ERROR', message: error?.message || 'Subagent launch failed.' } };
      if (!this.closed) this._recordSubagentOp(id, epoch, call, result);
      return result;
    }).finally(() => {
      if (this._subagentSpawns.get(spawnOpId) === entry) this._subagentSpawns.delete(spawnOpId);
    });
    return entry.promise;
  }
  async _executeReservedAgentSpawn(id, epoch, call, signal) {
    const parentTask = this.getTask(id);
    const mode = call.args?.mode === 'worktree' ? 'worktree' : 'read_only';
    const background = Boolean(call.args?.background);
    if (mode === 'worktree' && parentTask.planMode === true) {
      const result = { ok: false, error: { code: 'PLAN_MODE_READ_ONLY', message: 'Worktree builder subagents are blocked in read-only Plan Mode. Switch to Build Mode or use mode="read_only".' } };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    const existingSessions = this._subagentSessions.get(id);
    const workerId = String(call.id || `sub-${Date.now().toString(36)}`);
    if (existingSessions?.has(workerId)) {
      const result = { ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'A worker with this ID exists without a matching completed launch record.' } };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    const role = String(call.args?.role || 'explore').trim() || 'explore';
    const promptPreview = String(call.args?.prompt || '').slice(0, 400);
    const startedAt = new Date().toISOString();

    let session;
    try {
      session = await createSubagentSession({
        runtime: this,
        parentTask,
        role,
        prompt: call.args?.prompt || '',
        modelHint: call.args?.model,
        harnessHint: call.args?.harness || null,
        dialect: call.args?.dialect || 'auto',
        files: call.args?.files || [],
        constraints: call.args?.constraints || [],
        deliverable: call.args?.deliverable || '',
        mode,
        workerId,
      });
    } catch (err) {
      const result = { ok: false, error: { code: err?.code || 'SUBAGENT_ERROR', message: err?.message || 'Failed to initialize subagent session.' } };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }

    // Re-check cancellation, pause, and epoch ownership AFTER async session/worktree setup
    // so a worker never launches after the parent task has paused or been cancelled.
    const freshParent = (() => { try { return this.getTask(id); } catch { return null; } })();
    const stoppedAfterSetup = Boolean(
      signal?.aborted
      || this.closed
      || !freshParent
      || ['paused', 'cancelled'].includes(freshParent.status)
      || (Number.isInteger(epoch) && freshParent.epoch !== epoch)
      || (mode === 'worktree' && freshParent.planMode === true)
    );
    if (stoppedAfterSetup) {
      await cleanupSubagentWorktree(session).catch(() => {});
      const code = (mode === 'worktree' && freshParent?.planMode === true) ? 'PLAN_MODE_READ_ONLY' : 'SUBAGENT_CANCELLED';
      const result = {
        ok: false,
        aborted: true,
        workerId,
        role: session.role,
        mode,
        status: 'cancelled',
        error: { code, message: code === 'PLAN_MODE_READ_ONLY' ? 'Parent entered Plan Mode before worktree worker could launch.' : 'Parent task paused or cancelled before worker could launch.' }
      };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }

    let taskSessions = this._subagentSessions.get(id);
    if (!taskSessions) { taskSessions = new Map(); this._subagentSessions.set(id, taskSessions); }
    const roleSlug = String(session.role || role || 'worker').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
    const sameRoleCount = [...taskSessions.values()].filter(s => String(s?.role || '').toLowerCase() === String(session.role || '').toLowerCase()).length;
    session.alias = `${roleSlug}-${sameRoleCount + 1}`;
    session.background = background;
    taskSessions.set(workerId, session);

    let activeMap = this.activeSubagents.get(id);
    if (!activeMap) { activeMap = new Map(); this.activeSubagents.set(id, activeMap); }
    const initialState = {
      workerId, callId: call.id, kind: 'subagent', role: session.role, mode, prompt: promptPreview,
      status: 'thinking', providerId: session.providerId, modelLabel: session.modelLabel,
      ...(session.harnessId ? { harnessId: session.harnessId } : {}),
      ...(session.dialect ? { dialect: session.dialect } : {}),
      ...(session.quotaRouting ? { quotaRouting: session.quotaRouting } : {}),
      tool: '', target: '',
      files: [], tools: [], streamTail: '', calls: 0, startedAt, durationMs: 0, background,
    };
    activeMap.set(workerId, initialState);
    this.store.appendEvent(id, 'subagent.started', {
      workerId, callId: call.id, role: session.role, mode, background, prompt: promptPreview, startedAt,
      ...(session.harnessId ? { harnessId: session.harnessId } : {}),
      ...(session.dialect ? { dialect: session.dialect } : {}),
      ...(session.quotaRouting ? { quotaRouting: session.quotaRouting } : {}),
    });
    this._emitStream(id, { type: 'subagent.started', worker: initialState });

    const runDriver = (driveSignal) => {
      let finished = false;
      const p = driveSubagentSession(session, {
        runtime: this,
        parentTask,
        maxTurns: call.args?.maxTurns ?? null,
        signal: driveSignal,
        onProgress: (prog) => {
          if (finished) return;
          const merged = { ...initialState, ...prog, kind: 'subagent', callId: call.id, prompt: promptPreview, mode };
          activeMap.set(workerId, merged);
          this._emitStream(id, { type: 'subagent.progress', worker: merged });
        }
      }).then(result => {
        if (!this.closed) {
          try {
            this.store.appendEvent(id, 'subagent.completed', { workerId, callId: call.id, ...result });
            this.recordConclaveAgentRun(result?.role || role, { ok: Boolean(result?.ok), durationMs: result?.durationMs || 0 });
            this._emitStream(id, { type: 'subagent.completed', worker: { ...initialState, ...result, status: result?.ok ? 'completed' : 'failed' } });
            this.timers?.notifyEvent(id, 'subagent', `Subagent ${workerId} (${initialState.role}) ${result?.ok ? 'completed' : 'failed'}: ${String(result?.ok ? result.summary || '' : result?.error?.message || result?.summary || 'no reason was given').slice(0, 200)}`);
          } catch {}
        }
        return result;
      }).catch(err => {
        const fail = { ok: false, workerId, role: session.role, mode, status: 'failed', providerId: session.providerId, calls: session.totalCalls, durationMs: Date.now() - session.startedMs, summary: '', error: { code: err?.code || 'SUBAGENT_ERROR', message: err?.message || 'Subagent failed.' } };
        session.status = 'failed';
        session.lastResult = fail;
        return fail;
      }).finally(() => {
        finished = true;
        activeMap.delete(workerId);
        if (activeMap.size === 0) this.activeSubagents.delete(id);
      });
      session.promise = p;
      return p;
    };

    if (background) {
      // Launch asynchronously: tied to session.controller (aborted on pause/cancel/purge/close), NOT the parent's current turn signal.
      runDriver(session.controller.signal);
      const result = {
        ok: true,
        workerId,
        role: session.role,
        mode,
        status: 'running',
        background: true,
        providerId: session.providerId || 'auto',
        summary: `Launched ${session.role} (${mode}) in background as workerId="${workerId}". Continue working or call agent.wait / agent.message.`,
      };
      const opId = `${id}:${call.id}`;
      const nowIso = new Date().toISOString();
      this.store.putOperation({
        id: opId, taskId: id, callId: call.id, name: call.name, args: call.args,
        argsHash: sha256(stableJson(call.args || {})), epoch,
        status: 'succeeded', result, createdAt: nowIso, updatedAt: nowIso
      }, 'tool.completed', { operationId: opId, name: call.name, status: 'succeeded', result });
      return result;
    }

    const result = await runDriver(signal);
    const opId = `${id}:${call.id}`;
    const nowIso = new Date().toISOString();
    this.store.putOperation({
      id: opId, taskId: id, callId: call.id, name: call.name, args: call.args,
      argsHash: sha256(stableJson(call.args || {})), epoch,
      status: result?.ok ? 'succeeded' : 'failed', result, createdAt: nowIso, updatedAt: nowIso
    }, 'tool.completed', { operationId: opId, name: call.name, status: result?.ok ? 'succeeded' : 'failed', result });
    return result;
  }
  _resolveSubagentSession(taskId, requestedId) {
    const sessions = this._subagentSessions.get(taskId);
    if (!sessions || !requestedId) return { session: null, workerId: requestedId };
    if (sessions.has(requestedId)) return { session: sessions.get(requestedId), workerId: requestedId };
    const needle = String(requestedId).trim().toLowerCase();
    for (const [wid, s] of sessions.entries()) {
      if (s?.alias && String(s.alias).toLowerCase() === needle) {
        return { session: s, workerId: wid };
      }
    }
    return { session: null, workerId: requestedId };
  }
  _subagentNotFoundResult(taskId, requestedId) {
    const sessions = this._subagentSessions.get(taskId);
    const availableWorkers = sessions
      ? [...sessions.entries()].map(([wid, s]) => ({
          workerId: wid,
          ...(s?.alias ? { alias: s.alias } : {}),
          role: s?.role || 'worker',
          mode: s?.mode || 'read_only',
          status: s?.status || 'unknown',
        }))
      : [];
    const hint = availableWorkers.length
      ? ` Available workers: ${availableWorkers.map(w => `${w.alias ? `${w.alias} (` : ''}${w.workerId}${w.alias ? ')' : ''} [${w.role}, ${w.status}]`).join(', ')}.`
      : ' No subagent workers have been spawned in this task yet.';
    return {
      ok: false,
      availableWorkers,
      error: {
        code: 'SUBAGENT_NOT_FOUND',
        message: `No subagent session found with workerId "${requestedId}".${hint}`,
      },
    };
  }
  async _executeAgentMessage(id, epoch, call, signal) {
    validateTool('agent.message', call.args || {});
    const requestedId = String(call.args.workerId || '').trim();
    const message = String(call.args.message || '').trim();
    const { session, workerId } = this._resolveSubagentSession(id, requestedId);
    if (!session) {
      const result = this._subagentNotFoundResult(id, requestedId);
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    const parentCheck = this.getTask(id);
    if (parentCheck?.planMode === true && session.mode === 'worktree') {
      const result = { ok: false, error: { code: 'PLAN_MODE_READ_ONLY', message: 'Cannot resume or steer a writable worktree subagent while Plan Mode is active. Switch to Build Mode first.' } };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    if (session.status === 'running') {
      session.steerQueue.push(message);
      const result = {
        ok: true,
        workerId,
        role: session.role,
        mode: session.mode,
        status: 'running',
        delivered: 'steered',
        providerId: session.providerId || 'auto',
        calls: session.totalCalls,
        durationMs: Date.now() - session.startedMs,
        summary: `Delivered live steering message to running worker "${workerId}".`,
      };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    // Resume an idle/completed subagent in-place with its full preserved history & worktree!
    const parentTask = this.getTask(id);
    let activeMap = this.activeSubagents.get(id);
    if (!activeMap) { activeMap = new Map(); this.activeSubagents.set(id, activeMap); }
    session.controller = new AbortController();
    let finished = false;
    const resumeState = {
      workerId, callId: call.id, kind: 'subagent', role: session.role, mode: session.mode,
      prompt: message.slice(0, 400), status: 'thinking', providerId: session.providerId, modelLabel: session.modelLabel,
      tool: '', target: '', files: [...session.filesTouched], tools: session.toolsUsed, streamTail: '', calls: session.totalCalls,
      startedAt: session.startedAt, durationMs: Date.now() - session.startedMs,
    };
    activeMap.set(workerId, resumeState);
    this._emitStream(id, { type: 'subagent.progress', worker: resumeState });
    try {
      const p = driveSubagentSession(session, {
        runtime: this,
        parentTask,
        followUpMessage: message,
        maxTurns: call.args?.maxTurns ?? null,
        signal,
        onProgress: (prog) => {
          if (finished) return;
          const merged = { ...resumeState, ...prog, kind: 'subagent', callId: call.id, mode: session.mode };
          activeMap.set(workerId, merged);
          this._emitStream(id, { type: 'subagent.progress', worker: merged });
        }
      });
      session.promise = p;
      const res = await p;
      const result = res?.ok ? { ...res, delivered: 'resumed' } : res;
      if (!this.closed) {
        try {
          this._recordSubagentOp(id, epoch, call, result);
          this.store.appendEvent(id, 'subagent.completed', { workerId, callId: call.id, resumed: true, ...result });
          this._emitStream(id, { type: 'subagent.completed', worker: { ...resumeState, ...result, status: result?.ok ? 'completed' : 'failed' } });
        } catch {}
      }
      return result;
    } finally {
      finished = true;
      activeMap.delete(workerId);
      if (activeMap.size === 0) this.activeSubagents.delete(id);
    }
  }
  async _executeAgentWait(id, epoch, call, signal) {
    validateTool('agent.wait', call.args || {});
    const taskSessions = this._subagentSessions.get(id);
    const requestedIds = Array.isArray(call.args?.workerIds) && call.args.workerIds.length
      ? call.args.workerIds
      : (taskSessions ? [...taskSessions.keys()] : []);
    const timeoutMs = Number.isInteger(call.args?.timeoutMs) ? call.args.timeoutMs : 60000;
    const targets = requestedIds.map(wid => {
      const resolved = this._resolveSubagentSession(id, wid);
      return { wid: resolved?.workerId || wid, session: resolved?.session || null };
    });
    const pendingPromises = targets
      .map(t => t.session)
      .filter(s => s && s.status === 'running' && s.promise)
      .map(s => s.promise);
    if (pendingPromises.length && timeoutMs > 0) {
      const waitAll = Promise.allSettled(pendingPromises);
      let timer = null;
      const timeoutRace = new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      });
      let onAbort = null;
      const abortRace = signal
        ? new Promise(resolve => {
            if (signal.aborted) return resolve();
            onAbort = resolve;
            signal.addEventListener('abort', onAbort, { once: true });
          })
        : new Promise(() => {});
      await Promise.race([waitAll, timeoutRace, abortRace]);
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    const workers = targets.map(({ wid, session }) => {
      if (!session) return { workerId: wid, role: 'unknown', mode: 'read_only', status: 'not_found', providerId: null, calls: 0, durationMs: 0, summary: 'Worker not found.', filesChanged: [], diffStat: '', diffPreview: '' };
      const lr = session.lastResult || {};
      return {
        workerId: session.workerId,
        role: session.role,
        mode: session.mode,
        status: session.status,
        providerId: session.providerId || null,
        calls: session.totalCalls,
        durationMs: Date.now() - session.startedMs,
        ...(session.status !== 'running' && lr.error ? { error: lr.error } : {}),
        summary: session.status !== 'running' && lr.error ? lr.summary || lr.error.message || 'The helper stopped.' : session.summary || lr.summary || (session.status === 'running' ? 'Still running…' : ''),
        filesChanged: Array.isArray(lr.filesChanged) ? lr.filesChanged : [],
        diffStat: lr.diffStat || '',
        diffPreview: lr.diffPreview || '',
      };
    });
    const allSettled = workers.every(w => w.status !== 'running');
    const result = { ok: true, allSettled, workers };
    this._recordSubagentOp(id, epoch, call, result);
    return result;
  }
  async _executeAgentAdopt(id, epoch, call, signal) {
    validateTool('agent.adopt', call.args || {});
    const parentTask = this.getTask(id);
    if (parentTask.planMode === true) {
      const result = { ok: false, error: { code: 'PLAN_MODE_READ_ONLY', message: 'Cannot adopt worktree changes in read-only Plan Mode.' } };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    if (parentTask.workspaceMode === 'live_ro') {
      const result = { ok: false, error: { code: 'WORKSPACE_READ_ONLY', message: 'Cannot adopt worktree changes into a read-only live workspace.', boundaryCategory: 'workspace_scope' } };
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    const requestedId = String(call.args.workerId || '').trim();
    const { session, workerId } = this._resolveSubagentSession(id, requestedId);
    if (!session) {
      const result = this._subagentNotFoundResult(id, requestedId);
      this._recordSubagentOp(id, epoch, call, result);
      return result;
    }
    const result = await adoptSubagentWorktree({
      runtime: this,
      parentTask,
      session,
      paths: call.args?.paths || null,
      signal,
      epoch,
    });
    this._recordSubagentOp(id, epoch, call, result);
    if (result?.ok) {
      const merged = this._subagentSessions.get(id)?.get(workerId);
      if (merged) merged.merged = !result.skippedPaths?.length;
      this.store.appendEvent(id, 'subagent.adopted', { workerId, appliedPaths: result.appliedPaths, deletedPaths: result.deletedPaths, skippedPaths: result.skippedPaths });
      this._emitStream(id, { type: 'conclave.update', kind: 'adopted', workerId, appliedPaths: result.appliedPaths, deletedPaths: result.deletedPaths });
    }
    return result;
  }
  async _executeWorkflowRun(id, epoch, call, signal) {
    try {
      validateTool('workflow.run', call.args || {});
    } catch (valErr) {
      const errRes = { ok: false, error: { code: valErr?.code || 'INVALID_TOOL', message: valErr?.message || 'Invalid workflow.run arguments.' } };
      this._recordSubagentOp(id, epoch, call, errRes);
      return errRes;
    }
    const parentTask = this.getTask(id);
    const items = (call.args.items || []).map(x => String(x));
    const template = String(call.args.promptTemplate || '');
    const role = String(call.args.role || 'explore').trim() || 'explore';
    const mode = parentTask.planMode === true ? 'read_only' : (call.args.mode === 'worktree' ? 'worktree' : 'read_only');
    const concurrency = Math.max(1, Math.min(6, Number(call.args.concurrency) || 3));
    const maxTurns = Math.max(1, Math.min(12, Number(call.args.maxTurnsPerItem) || 6));
    const model = call.args.model ? String(call.args.model) : undefined;
    const t0 = Date.now();
    const results = new Array(items.length);
    let cursor = 0;

    const runOne = async (index) => {
      if (signal?.aborted) {
        results[index] = { item: items[index], ok: false, workerId: null, status: 'cancelled', summary: '', filesChanged: [], error: 'Workflow cancelled.' };
        return;
      }
      const item = items[index];
      const prompt = template.includes('{{item}}')
        ? template.replaceAll('{{item}}', () => item)
        : `${template}\n\nItem: ${item}`;
      const subCall = {
        id: `${call.id}_wf_${index}`,
        name: 'agent.spawn',
        args: {
          role,
          prompt: clipMiddle(prompt, 8000),
          mode,
          background: false,
          maxTurns,
          ...(model ? { model } : {}),
        },
      };
      try {
        const res = await this._executeAgentSpawn(id, epoch, subCall, signal);
        results[index] = {
          item,
          ok: Boolean(res?.ok),
          workerId: res?.workerId || null,
          status: res?.status || (res?.ok ? 'completed' : 'failed'),
          summary: clipMiddle(res?.summary, 2000),
          filesChanged: Array.isArray(res?.filesChanged) ? res.filesChanged : [],
          error: res?.ok ? null : String(res?.error?.message || 'Subagent item failed'),
        };
      } catch (err) {
        results[index] = {
          item,
          ok: false,
          workerId: null,
          status: 'failed',
          summary: '',
          filesChanged: [],
          error: String(err?.message || 'Workflow item failed'),
        };
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        if (signal?.aborted) break;
        const idx = cursor++;
        if (idx >= items.length) break;
        await runOne(idx);
      }
    });
    await Promise.all(workers);

    for (let i = 0; i < items.length; i++) {
      if (!results[i]) {
        results[i] = { item: items[i], ok: false, workerId: null, status: 'cancelled', summary: '', filesChanged: [], error: 'Workflow cancelled.' };
      }
    }
    const succeeded = results.filter(r => r.ok).length;
    const failed = results.length - succeeded;
    const finalResult = {
      ok: true,
      total: results.length,
      succeeded,
      failed,
      durationMs: Date.now() - t0,
      results,
    };
    this._recordSubagentOp(id, epoch, call, finalResult);
    this._emitStream(id, { type: 'workflow.completed', total: finalResult.total, succeeded, failed, durationMs: finalResult.durationMs });
    return finalResult;
  }
  _recordSubagentOp(id, epoch, call, result) {
    const opId = `${id}:${call.id}`;
    const nowIso = new Date().toISOString();
    this.store.putOperation({
      id: opId, taskId: id, callId: call.id, name: call.name, args: call.args,
      argsHash: sha256(stableJson(call.args || {})), epoch,
      status: result?.ok ? 'succeeded' : 'failed', result, createdAt: nowIso, updatedAt: nowIso
    }, 'tool.completed', { operationId: opId, name: call.name, status: result?.ok ? 'succeeded' : 'failed', result });
  }
  setConclaveAutonomy(taskId, level) {
    const clean = ['tight', 'balanced', 'sovereign'].includes(String(level || '').toLowerCase())
      ? String(level).toLowerCase()
      : null;
    if (!clean) throw fault('INVALID_AUTONOMY', 'Autonomy level must be tight, balanced, or sovereign.');
    const task = this.getTask(taskId);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot be modified.');
    const nowIso = new Date().toISOString();
    this.store.updateTask(taskId, current => {
      current.conclaveState = {
        ...(current.conclaveState || {}),
        autonomy: clean,
        updatedAt: nowIso,
      };
      return current;
    });
    this.store.appendEvent(taskId, 'conclave.autonomy', { level: clean, updatedAt: nowIso });
    this._emitStream(taskId, { type: 'conclave.autonomy', level: clean });
    return { ok: true, autonomy: clean };
  }
  setConclaveEndorsement(taskId, input = {}) {
    const sectionId = String(input.sectionId || '').trim().slice(0, 128);
    const workerId = String(input.workerId || 'orchestrator').trim().slice(0, 128);
    const endorsed = input.endorsed !== false;
    if (!sectionId || ['__proto__', 'constructor', 'prototype'].includes(sectionId)) {
      throw fault('INVALID_ENDORSEMENT', 'Valid sectionId is required.');
    }
    const task = this.getTask(taskId);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot be modified.');
    const runId = task.conclaveState?.runId || null;
    const nowIso = new Date().toISOString();
    this.store.updateTask(taskId, current => {
      const cs = current.conclaveState || {};
      const nextEnd = Object.assign(Object.create(null), cs.endorsements && typeof cs.endorsements === 'object' ? cs.endorsements : {});
      if (endorsed) {
        nextEnd[sectionId] = { sectionId, workerId, endorsed: true, runId, updatedAt: nowIso };
      } else {
        delete nextEnd[sectionId];
      }
      current.conclaveState = { ...cs, endorsements: { ...nextEnd }, updatedAt: nowIso };
      return current;
    });
    this.store.appendEvent(taskId, 'conclave.endorsement', { sectionId, workerId, endorsed, runId, updatedAt: nowIso });
    this._emitStream(taskId, { type: 'conclave.endorsement', sectionId, workerId, endorsed, runId });
    return { ok: true, sectionId, endorsed };
  }
  async addConclaveMarginNote(taskId, input = {}) {
    const sectionId = String(input.sectionId || '').trim().slice(0, 128);
    const text = String(input.text || '').trim().slice(0, 1200);
    const quote = String(input.quote || '').trim().slice(0, 240);
    const workerId = String(input.workerId || 'orchestrator').trim().slice(0, 128);
    if (!sectionId) throw fault('INVALID_NOTE', 'sectionId is required.');
    if (!text) throw fault('INVALID_NOTE', 'Margin note text cannot be empty.');
    const task = this.getTask(taskId);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot be modified.');
    const runId = task.conclaveState?.runId || null;
    const note = {
      id: randomUUID(),
      runId,
      sectionId,
      workerId,
      quote,
      text,
      createdAt: new Date().toISOString(),
      resolved: false,
    };
    this.store.updateTask(taskId, current => {
      const cs = current.conclaveState || {};
      current.conclaveState = {
        ...cs,
        marginNotes: [...(Array.isArray(cs.marginNotes) ? cs.marginNotes : []), note].slice(-40),
        updatedAt: note.createdAt,
      };
      return current;
    });
    this.store.appendEvent(taskId, 'conclave.margin_note', note);
    this._emitStream(taskId, { type: 'conclave.margin_note', note });
    return { ok: true, note, steer: null };
  }
  async resolveConclaveDecision(taskId, input = {}) {
    const decisionId = String(input.decisionId || '').trim().slice(0, 128);
    const choice = String(input.choice || '').trim().slice(0, 240);
    const targetWorkerId = String(input.targetWorkerId || 'orchestrator').trim().slice(0, 128);
    const rationale = String(input.rationale || '').trim().slice(0, 600);
    if (!decisionId || !choice || ['__proto__', 'constructor', 'prototype'].includes(decisionId)) {
      throw fault('INVALID_DECISION', 'Valid decisionId and choice are required.');
    }
    const task = this.getTask(taskId);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot be modified.');
    const runId = task.conclaveState?.runId || null;
    const record = {
      decisionId,
      runId,
      choice,
      targetWorkerId,
      rationale,
      resolvedAt: new Date().toISOString(),
    };
    this.store.updateTask(taskId, current => {
      const cs = current.conclaveState || {};
      const nextDecs = Object.assign(Object.create(null), cs.decisions && typeof cs.decisions === 'object' ? cs.decisions : {});
      nextDecs[decisionId] = record;
      const plainDecs = { ...nextDecs };
      let nextPendingGate = cs.pendingGate || null;
      let nextPhaseLabel = cs.phase;
      if (cs.status === 'waiting_human' && nextPendingGate) {
        const remainingForks = (cs.forks || []).filter(f => !plainDecs[f.id]).length;
        nextPendingGate = {
          ...nextPendingGate,
          pendingDecisions: remainingForks,
          reason: remainingForks === 0 && !nextPendingGate.stopSignals
            ? 'All pending decisions resolved — ready to resume council.'
            : nextPendingGate.reason,
        };
        nextPhaseLabel = remainingForks === 0 && !nextPendingGate.stopSignals
          ? 'Ready to Resume'
          : `Waiting for Human · ${remainingForks} decision${remainingForks === 1 ? '' : 's'} remaining`;
      }
      current.conclaveState = {
        ...cs,
        decisions: plainDecs,
        pendingGate: nextPendingGate,
        phase: nextPhaseLabel,
        updatedAt: record.resolvedAt,
      };
      return current;
    });
    this.store.appendEvent(taskId, 'conclave.decision_resolved', record);
    this._emitStream(taskId, { type: 'conclave.decision_resolved', ...record });
    return { ok: true, decision: record, steer: null };
  }
  getConclaveState(taskId) {
    const task = this.getTask(taskId);
    const events = this.store.getRecentEvents(taskId, 300);
    const workersById = new Map();
    const failovers = [];
    const raceEvents = [];
    const providerLabel = (pid) => {
      if (!pid) return null;
      const p = this.providers.get(pid) || this.catalog?.get?.(pid);
      return p?.label || p?.model || pid;
    };

    for (const ev of events) {
      const d = ev.data || {};
      if (ev.type === 'subagent.started') {
        const wId = d.workerId || d.callId || `sa-${ev.seq}`;
        workersById.set(wId, {
          workerId: wId, callId: d.callId || wId, kind: 'subagent', conclaveRunId: d.conclaveRunId || null,
          role: d.role || 'explore', baseRole: d.baseRole || d.role || 'explore',
          displayName: d.displayName || null, sigil: d.sigil || null,
          stance: d.stance || '', veto: d.veto || '', autoCast: Boolean(d.autoCast),
          round: d.round || 1, roundLabel: d.roundLabel || '',
          prompt: d.prompt || '',
          status: 'thinking', providerId: null, modelLabel: null,
          ...(d.harnessId ? { harnessId: d.harnessId } : {}),
          ...(d.dialect ? { dialect: d.dialect } : {}),
          ...(d.quotaRouting ? { quotaRouting: d.quotaRouting } : {}),
          tool: '', target: '', files: [], tools: [], streamTail: '',
          summary: '', calls: 0, startedAt: d.startedAt || ev.time, endedAt: null, durationMs: 0
        });
      } else if (ev.type === 'conclave.worker_paused') {
        workersById.set(d.workerId, { ...workersById.get(d.workerId), ...d, kind: 'subagent', status: 'paused', endedAt: ev.time });
      } else if (ev.type === 'subagent.completed') {
        const wId = d.workerId || d.callId || `sa-${ev.seq}`;
        const prev = workersById.get(wId) || { workerId: wId, kind: 'subagent', role: d.role || 'explore', startedAt: d.startedAt || ev.time };
        workersById.set(wId, {
          ...prev,
          conclaveRunId: d.conclaveRunId || prev.conclaveRunId || null,
          role: d.role || prev.role || 'explore',
          baseRole: d.baseRole || prev.baseRole || d.role || prev.role || 'explore',
          displayName: d.displayName || prev.displayName || null,
          sigil: d.sigil || prev.sigil || null,
          stance: d.stance || prev.stance || '',
          veto: d.veto || prev.veto || '',
          autoCast: Boolean(d.autoCast ?? prev.autoCast),
          round: d.round || prev.round || 1,
          roundLabel: d.roundLabel || prev.roundLabel || '',
          status: d.ok ? 'completed' : 'failed',
          providerId: d.providerId || prev.providerId,
          modelLabel: d.modelLabel || providerLabel(d.providerId) || prev.modelLabel,
          ...((d.harnessId || prev.harnessId) ? { harnessId: d.harnessId || prev.harnessId } : {}),
          ...((d.dialect || prev.dialect) ? { dialect: d.dialect || prev.dialect } : {}),
          ...((d.quotaRouting || prev.quotaRouting) ? { quotaRouting: d.quotaRouting || prev.quotaRouting } : {}),
          files: Array.isArray(d.files) ? d.files : (prev.files || []),
          tools: Array.isArray(d.tools) ? d.tools : (prev.tools || []),
          calls: d.calls || prev.calls || 1,
          ...(d.question ? { question: d.question } : {}),
          summary: d.summary || d.error?.message || '',
          streamTail: String(d.summary || d.error?.message || '').slice(-360),
          startedAt: d.startedAt || prev.startedAt,
          endedAt: d.endedAt || ev.time,
          durationMs: d.durationMs || 0
        });
      } else if (ev.type === 'model.switched' || ev.type === 'routing.reframe_retry') {
        failovers.push({
          type: ev.type, at: ev.time,
          from: d.from || d.providerId || null,
          to: d.to || d.providerId || null,
          reason: d.reason || d.level || 'GODMODƎ recovery'
        });
      } else if (ev.type === 'race.dispatched' || ev.type === 'race.result' || ev.type === 'race.crowned' || (ev.type === 'model.response' && d.scorecard)) {
        raceEvents.push(ev);
      }
    }

    // Recover the current roster even after a long thread pushes its first events out of the window.
    const teamState = task.conclaveState;
    if (teamState?.workflowId === 'lead-team') {
      for (const e of teamState.blackboard || []) {
        if (workersById.has(e.workerId) && !e.paused) continue;
        workersById.set(e.workerId, { workerId: e.workerId, conclaveRunId: teamState.runId, kind: 'subagent',
          role: e.role, displayName: e.agentName, providerId: e.providerId, modelLabel: e.modelLabel,
          status: e.paused ? 'paused' : e.ok ? 'completed' : 'failed', summary: e.content, question: e.question,
          files: [], tools: [], startedAt: e.createdAt, endedAt: e.createdAt, durationMs: e.durationMs || 0 });
      }
    }

    // Overlay live in-flight subagents
    const liveSubs = this.activeSubagents.get(taskId);
    if (liveSubs) {
      for (const [wId, live] of liveSubs.entries()) {
        workersById.set(wId, { ...live, modelLabel: live.modelLabel || providerLabel(live.providerId) });
      }
    }

    // Merge Coding Crew workers if present
    const crewSummary = this.crew?.summary(taskId) || null;
    if (crewSummary?.workers?.length) {
      for (const cw of crewSummary.workers) {
        const wTask = cw.taskId ? this.store.getTask(cw.taskId) : null;
        const canSteer = Boolean(cw.role !== 'verifier' && wTask && active.has(wTask.status) && this.crew.workerCurrent(wTask));
        const phaseRole = crewSummary.phase === 'revision' ? 'solver' : crewSummary.phase;
        const selected = cw.role !== 'verifier' && cw.role === phaseRole && wTask;
        const canResume = Boolean(selected && crewSummary.status === 'paused' && wTask.status === 'paused');
        const targets = canResume && this.crew.record(taskId).assignments && !crewSummary.unresolved.length &&
          crewSummary.calls < crewSummary.maxCalls && wTask.calls < wTask.policy.maxCalls
          ? this.crew.eligibleModels(task).filter(p => p.id !== cw.providerId) : [];
        const steerId = events.findLast(e => e.type === 'conclave.steered' && e.data?.workerId === cw.taskId && e.data.target === 'crew_worker')?.data.steerId;
        let steerState = null;
        if (steerId && wTask) {
          if (wTask.followups?.some(f => f.id === steerId)) steerState = 'applied';
          else if (wTask.pendingMessages?.some(f => f.id === steerId)) steerState = canSteer ? 'queued' : 'not_applied';
        }
        const wEvents = cw.taskId ? this.store.getRecentEvents(cw.taskId, 40) : [];
        const filesSet = new Set();
        let lastTool = '';
        for (const we of wEvents) {
          if (we.type === 'tool.started' || we.type === 'tool.completed') {
            if (we.data?.name) lastTool = we.data.name;
            if (we.data?.path) filesSet.add(we.data.path);
            if (we.data?.result?.path) filesSet.add(we.data.result.path);
          }
        }
        const statusMap = { running: 'streaming', verifying: 'tool', recovering: 'recovering', completed: 'completed', failed: 'failed', cancelled: 'failed', paused: 'paused', queued: 'thinking' };
        const wId = cw.taskId || `crew-${cw.role}`;
        workersById.set(wId, {
          workerId: wId, kind: 'crew', role: cw.role, canSteer, steerState, crewId: crewSummary.id,
          canPause: Boolean(selected && canSteer), canResume, targets, epoch: wTask?.epoch,
          displayName: { solver: 'Builder', challenger: 'Reviewer', verifier: 'Verifier' }[cw.role] || cw.role,
          prompt: { solver: 'Prepare changes in an isolated copy', challenger: 'Review the changes and flag issues', verifier: 'Run the project checks independently' }[cw.role] || cw.role,
          status: statusMap[cw.status] || (cw.status === 'pending' ? 'queued' : cw.status),
          providerId: cw.providerId,
          modelLabel: providerLabel(cw.providerId) || (cw.role === 'verifier' ? 'Project checks' : 'Pending'),
          tool: lastTool, target: '', files: [...filesSet].slice(0, 12), tools: lastTool ? [lastTool] : [],
          streamTail: cw.summary || '', summary: cw.summary || '',
          calls: cw.calls || 0,
          startedAt: wTask?.createdAt || null,
          endedAt: wTask?.completedAt || null,
          durationMs: wTask?.createdAt ? ((wTask.completedAt ? Date.parse(wTask.completedAt) : Date.now()) - Date.parse(wTask.createdAt)) : 0
        });
      }
    }

    // Build Arena Race telemetry if answerRace configured or race events occurred
    let arena = null;
    if (task.answerRace || raceEvents.length) {
      const latestDispatch = [...raceEvents].reverse().find(e => e.type === 'race.dispatched' && e.data?.stage === 'draft');
      const raceId = latestDispatch?.data?.raceId || null;
      const relevantResults = raceEvents.filter(e => e.type === 'race.result' && (!raceId || e.data?.raceId === raceId));
      const latestScorecard = [...raceEvents].reverse().find(e => e.type === 'model.response' && e.data?.scorecard && (!raceId || e.data.scorecard.raceId === raceId))?.data?.scorecard || null;
      const contenderIds = latestDispatch?.data?.models || task.answerRace?.models || [];
      const judgeId = latestScorecard?.judgeId || task.answerRace?.judge || null;
      const contenders = contenderIds.map((pid, idx) => {
        const resEv = relevantResults.find(e => e.data?.stage === 'draft' && e.data?.providerId === pid);
        const grade = latestScorecard?.grades?.find(g => g.providerId === pid) || null;
        return {
          slot: ['A', 'B', 'C', 'D'][idx] || String(idx + 1),
          providerId: pid,
          label: providerLabel(pid) || pid,
          status: resEv ? (resEv.data.status === 'done' ? 'completed' : resEv.data.status) : (active.has(task.status) ? 'streaming' : 'queued'),
          durationMs: resEv?.data?.durationMs || grade?.durationMs || 0,
          grade,
          isWinner: Boolean(latestScorecard?.winnerId && latestScorecard.winnerId === pid)
        };
      });
      const judgeResult = relevantResults.find(e => e.data?.stage === 'grade');
      const judgeDispatched = raceEvents.some(e => e.type === 'race.dispatched' && e.data?.stage === 'grade' && (!raceId || e.data?.raceId === raceId));
      const latestCrown = [...raceEvents].reverse().find(e => e.type === 'race.crowned' && (!raceId || !e.data?.raceId || e.data.raceId === raceId));
      arena = {
        raceId,
        status: latestScorecard ? 'completed' : judgeDispatched ? 'grading' : (latestDispatch && active.has(task.status) ? 'drafting' : 'ready'),
        contenders,
        judge: judgeId ? {
          providerId: judgeId,
          label: providerLabel(judgeId) || judgeId,
          status: latestScorecard ? 'completed' : judgeResult ? judgeResult.data.status : (judgeDispatched ? 'grading' : 'waiting')
        } : null,
        winnerId: latestScorecard?.winnerId || null,
        crownedWinnerId: latestCrown?.data?.winnerId || null,
        note: latestScorecard?.note || null
      };
    }

    const workers = [...workersById.values()];
    const matrix = loadBenchmarkMatrix(this.getRouterSettings().customBenchmarks || {});
    let totalTokens = 0;
    let totalCostUsd = 0;
    for (const w of workers) {
      const prov = w.providerId ? (this.providers.get(w.providerId) || this.catalog?.get?.(w.providerId) || { id: w.providerId, model: w.providerId }) : null;
      const bench = prov ? matchBenchmarkEntry(prov, matrix) : null;
      const tel = estimateWorkerTelemetry({
        prompt: w.prompt || '',
        summary: w.summary || w.streamTail || '',
        calls: w.calls || 0,
        providerId: w.providerId || '',
        costIndex: bench?.costIndex ?? 70
      });
      w.approxTokens = tel.approxTokens;
      w.estimatedCostUsd = tel.estimatedCostUsd;
      w.isMvp = false;
      totalTokens += tel.approxTokens;
      totalCostUsd += tel.estimatedCostUsd;
    }

    const fileOwners = new Map();
    for (const w of workers) {
      for (const f of (w.files || [])) {
        if (!fileOwners.has(f)) fileOwners.set(f, []);
        fileOwners.get(f).push({ workerId: w.workerId, role: w.role });
      }
    }
    const fileConflicts = [...fileOwners.entries()]
      .filter(([, owners]) => owners.length > 1)
      .map(([file, owners]) => ({ file, owners }));

    // Surface Worktree Code Diff Race on the Conclave Stage if this task has a worktree build!
    let worktreeRace = null;
    try {
      const wtApi = this.worktrees;
      if (wtApi) {
        const wtId = task.codeWorkspace?.id || wtApi.list?.().find(p => p.chatId === taskId)?.id || null;
        if (wtId) {
          const proj = wtApi.get?.(wtId);
          if (proj?.candidates?.length) {
            const building = Boolean(wtApi.jobs?.get?.(wtId)?.building);
            const appliedId = proj.review?.applied || null;
            const candidates = proj.candidates.map((c, idx) => {
              // Older saved proposals predate Git's persisted --numstat totals.
              let { additions = 0, deletions = 0 } = c.counts || {};
              if (!c.counts && typeof c.patch === 'string' && c.patch) {
                let inHunk = false;
                for (const line of c.patch.split('\n')) {
                  if (line.startsWith('@@ ')) { inHunk = true; continue; }
                  if (line.startsWith('diff --git ')) { inHunk = false; continue; }
                  if (!inHunk) continue;
                  if (line.startsWith('+')) additions += 1;
                  else if (line.startsWith('-')) deletions += 1;
                }
              }
              const status = appliedId === c.id ? 'applied' : c.patch ? 'ready' : c.error ? 'failed' : building ? 'building' : 'queued';
              return {
                slot: ['A', 'B', 'C', 'D'][idx] || String(idx + 1),
                id: c.id,
                providerId: c.providerId,
                label: c.provider || providerLabel(c.providerId) || c.providerId,
                status,
                elapsedMs: c.elapsedMs || 0,
                files: Array.isArray(c.paths) ? c.paths : [],
                syntax: c.syntax ?? null,
                additions,
                deletions,
                error: c.error || null
              };
            });
            const fileCounts = new Map();
            for (const c of candidates) {
              for (const name of new Set(c.files)) fileCounts.set(name, (fileCounts.get(name) || 0) + 1);
            }
            worktreeRace = {
              sharedFiles: [...fileCounts.values()].filter(count => count > 1).length,
              worktreeId: proj.id,
              repository: proj.repository ? proj.repository.split('/').pop() : 'workspace',
              branch: proj.branch || '',
              objective: proj.review?.objective || '',
              building,
              appliedCandidateId: appliedId,
              lastCheck: appliedId && proj.lastCheck ? {
                command: proj.lastCheck.command,
                exitCode: proj.lastCheck.exitCode,
                ok: proj.lastCheck.exitCode === 0 && !proj.lastCheck.timedOut && !proj.lastCheck.cancelled
              } : null,
              candidates
            };
          }
        }
      }
    } catch {}

    const mode = (arena && (arena.status === 'drafting' || arena.status === 'grading' || (workers.length === 0 && arena.status === 'completed')))
      ? 'arena'
      : crewSummary && (['preparing', 'running', 'verifying', 'ready', 'paused', 'applying'].includes(crewSummary.status)
          || (crewSummary.status === 'applied' && !this._conclaveRuns.has(taskId) &&
              !(Date.parse(task.conclaveState?.startedAt) > Date.parse(this.crew.record(taskId)?.appliedAt))))
        ? 'crew'
        : workers.length > 0
          ? 'swarm'
          : worktreeRace?.candidates?.length
            ? 'diff_race'
            : 'standby';

    const arenaContenders = arena?.contenders || [];
    const arenaActive = arenaContenders.filter(c => ['streaming', 'queued', 'drafting'].includes(c.status)).length + (arena?.judge?.status === 'grading' ? 1 : 0);
    const arenaDone = arenaContenders.filter(c => c.status === 'completed').length + (arena?.judge?.status === 'completed' ? 1 : 0);
    const diffActive = (worktreeRace?.candidates || []).filter(c => c.status === 'building' || c.status === 'queued').length;
    const diffDone = (worktreeRace?.candidates || []).filter(c => c.status === 'ready' || c.status === 'applied').length;
    const activeCount = mode === 'arena'
      ? arenaActive
      : mode === 'diff_race'
        ? diffActive
        : workers.filter(w => ['thinking', 'streaming', 'tool', 'recovering'].includes(w.status)).length;
    const completedCount = mode === 'arena'
      ? arenaDone
      : mode === 'diff_race'
        ? diffDone
        : workers.filter(w => w.status === 'completed').length;
    const failedCount = mode === 'arena'
      ? arenaContenders.filter(c => ['failed', 'declined'].includes(c.status)).length
      : mode === 'diff_race'
        ? (worktreeRace?.candidates || []).filter(c => c.status === 'failed').length
        : workers.filter(w => w.status === 'failed').length;

    // Crown ★ MVP on completed multi-worker swarms (highest signal + fastest delivery)
    if (workers.length >= 2 && activeCount === 0) {
      const doneWorkers = workers.filter(w => w.status === 'completed');
      if (doneWorkers.length >= 2) {
        const mvpScore = (w) => (w.files?.length || 0) * 16 + (w.tools?.length || 0) * 6 + Math.min(45, (w.summary || '').length / 24) - (w.durationMs || 0) / 1400;
        const best = [...doneWorkers].sort((a, b) => mvpScore(b) - mvpScore(a))[0];
        if (best) best.isMvp = true;
      }
    }

    // Surface Conclave multi-round session & Shared Blackboard (live, durable conclaveState, or persisted event)
    let conclaveSession = null;
    const durableCs = task.conclaveState || null;
    const liveConclave = this._conclaveRuns.get(taskId);
    if (liveConclave) {
      conclaveSession = {
        runId: liveConclave.runId,
        revision: durableCs?.revision || 0,
        remainingCalls: Math.max(0, task.policy.maxCalls - task.calls),
        workflowId: liveConclave.workflowId || null,
        mode: liveConclave.mode,
        modeLabel: liveConclave.modeLabel,
        formationName: liveConclave.formationName || null,
        round: liveConclave.round,
        totalRounds: liveConclave.totalRounds,
        phase: liveConclave.phase,
        active: true,
        pendingGate: durableCs?.pendingGate || null,
        specialists: liveConclave.specialists,
        blackboard: liveConclave.blackboard.map(e => ({
          id: e.id, workerId: e.workerId, paused: Boolean(e.paused), round: e.round, roundLabel: e.roundLabel, role: e.role,
          agentName: e.agentName, sigil: e.sigil, modelLabel: e.modelLabel,
          delegatedFrom: e.delegatedFrom, filesRead: e.filesRead,
          kind: e.kind, ok: e.ok, excerpt: String(e.content || '').slice(0, 1200), durationMs: e.durationMs,
        })),
      };
    } else if (durableCs?.runId) {
      conclaveSession = {
        runId: durableCs.runId,
        workflowId: durableCs.workflowId || null,
        revision: durableCs.revision || 0,
        needsSynthesis: Boolean(durableCs.needsSynthesis),
        remainingCalls: Math.max(0, task.policy.maxCalls - task.calls),
        canCorrect: durableCs.workflowId === 'lead-team' && durableCs.taskEpoch === task.epoch &&
          ['completed', 'failed'].includes(task.status) && task.status === durableCs.status &&
          durableCs.nextPhase === 'done' && !task.pendingMessages?.length && !task.deferredMessages?.length &&
          durableCs.blackboard?.some(e => e.kind === 'plan' && e.ok),
        mode: durableCs.mode || 'parallel',
        modeLabel: durableCs.modeLabel || 'Conclave',
        formationName: durableCs.formationName || null,
        round: durableCs.round || 1,
        totalRounds: durableCs.totalRounds || 2,
        phase: durableCs.phase || durableCs.status || 'Completed',
        active: false,
        status: durableCs.status || 'completed',
        pendingGate: durableCs.pendingGate || null,
        specialists: Array.isArray(durableCs.specialists) ? durableCs.specialists : [],
        blackboard: (Array.isArray(durableCs.blackboard) ? durableCs.blackboard : []).map(e => ({
          id: e.id, workerId: e.workerId, paused: Boolean(e.paused), round: e.round, roundLabel: e.roundLabel, role: e.role,
          agentName: e.agentName, sigil: e.sigil, modelLabel: e.modelLabel,
          delegatedFrom: e.delegatedFrom, filesRead: e.filesRead,
          kind: e.kind, ok: e.ok, excerpt: String(e.excerpt || e.content || '').slice(0, 1200), durationMs: e.durationMs,
        })),
      };
    } else {
      const lastDone = [...events].reverse().find(e => e.type === 'conclave.completed');
      if (lastDone?.data) {
        conclaveSession = {
          runId: lastDone.data.conclaveRunId || null,
          mode: lastDone.data.mode || 'parallel',
          modeLabel: lastDone.data.modeLabel || 'Conclave',
          formationName: lastDone.data.formationName || null,
          round: lastDone.data.rounds || 2,
          totalRounds: lastDone.data.rounds || 2,
          phase: 'Completed',
          active: false,
          durationMs: lastDone.data.durationMs || 0,
          specialists: Array.isArray(lastDone.data.specialists) ? lastDone.data.specialists : [],
          blackboard: Array.isArray(lastDone.data.entries) ? lastDone.data.entries : [],
        };
      }
    }

    // Build Chamber HITL state from durable task.conclaveState (run-scoped & survives >300 activity events)
    const activeRunId = conclaveSession?.runId || durableCs?.runId || null;
    let autonomy = durableCs?.autonomy || 'balanced';
    const marginNotes = [];
    const resolvedDecisionMap = new Map();
    const emittedForks = new Map();
    const emittedSignals = [];
    const endorsementMap = durableCs?.endorsements && typeof durableCs.endorsements === 'object'
      ? durableCs.endorsements
      : {};

    if (durableCs) {
      for (const n of (Array.isArray(durableCs.marginNotes) ? durableCs.marginNotes : [])) {
        if (!n?.id) continue;
        if (activeRunId && n.runId && n.runId !== activeRunId) continue;
        marginNotes.push(n);
      }
      const decObj = durableCs.decisions && typeof durableCs.decisions === 'object' ? durableCs.decisions : {};
      for (const [did, rec] of Object.entries(decObj)) {
        if (activeRunId && rec?.runId && rec.runId !== activeRunId) continue;
        resolvedDecisionMap.set(did, rec);
      }
      for (const f of (Array.isArray(durableCs.forks) ? durableCs.forks : [])) {
        if (!f?.id) continue;
        if (activeRunId && f.conclaveRunId && f.conclaveRunId !== activeRunId) continue;
        emittedForks.set(f.id, f);
      }
      for (const s of (Array.isArray(durableCs.signals) ? durableCs.signals : [])) {
        if (!s?.id) continue;
        if (activeRunId && s.conclaveRunId && s.conclaveRunId !== activeRunId) continue;
        emittedSignals.push(s);
      }
    } else {
      for (const ev of events) {
        if (ev.type === 'conclave.autonomy' && ev.data?.level) autonomy = ev.data.level;
        else if (ev.type === 'conclave.margin_note' && ev.data?.id) marginNotes.push(ev.data);
        else if (ev.type === 'conclave.decision_resolved' && ev.data?.decisionId) {
          resolvedDecisionMap.set(ev.data.decisionId, ev.data);
        } else if (ev.type === 'conclave.decision_fork' && ev.data?.id) {
          emittedForks.set(ev.data.id, ev.data);
        } else if (ev.type === 'conclave.signal' && ev.data?.id) {
          emittedSignals.push(ev.data);
        }
      }
    }

    const attachSignalsAndWeight = (sec) => {
      const roleKey = String(sec.role || '').toLowerCase();
      const matched = emittedSignals.filter(s => s.role === roleKey || s.target === roleKey);
      const hasStop = matched.some(s => s.kind === 'stop');
      const hasVerified = matched.some(s => s.kind === 'verified');
      const hasConcreteRef = /`[^`]+`|:\d+|\/[a-z0-9._-]+\.[a-z]{2,4}/i.test(sec.content || '');
      const isEndorsed = Boolean(endorsementMap[sec.id]?.endorsed);
      const signalWeight = (hasVerified ? 3 : 0) + (hasConcreteRef ? 2 : 0) + (sec.content.length > 140 ? 1 : 0) - (hasStop ? 1 : 0);
      return {
        ...sec,
        locked: isEndorsed,
        status: isEndorsed ? 'converged' : (hasStop ? 'tension' : sec.status),
        signals: matched.slice(-4),
        highSignal: signalWeight >= 2 || isEndorsed || sec.status === 'tension' || sec.status === 'streaming',
      };
    };

    const livingArtifact = [];
    const bbEntries = conclaveSession?.blackboard || [];
    if (bbEntries.length) {
      for (const entry of bbEntries) {
        const sid = `bb-${entry.id || `${entry.round}-${entry.role}`}`;
        const isTension = entry.kind === 'critique' || entry.kind === 'challenge' || entry.ok === false;
        livingArtifact.push(attachSignalsAndWeight({
          id: sid,
          heading: `${entry.agentName || entry.role || 'Specialist'} · Round ${entry.round || 1}`,
          author: entry.agentName || entry.role || 'Specialist',
          role: entry.role || 'explore',
          workerId: entry.role || 'orchestrator',
          modelLabel: entry.modelLabel || 'Auto',
          status: isTension ? 'tension' : 'converged',
          content: String(entry.excerpt || entry.content || '').trim(),
          round: entry.round || 1,
          marginNotes: marginNotes.filter(n => n.sectionId === sid),
        }));
      }
    } else if (workers.length) {
      for (const w of workers) {
        const sid = `wk-${w.workerId}`;
        const isLive = ['thinking', 'streaming', 'tool', 'recovering'].includes(w.status);
        const hasConflict = fileConflicts.some(fc => fc.owners.some(o => o.workerId === w.workerId));
        livingArtifact.push(attachSignalsAndWeight({
          id: sid,
          heading: `${String(w.role || 'specialist').replace(/^./, c => c.toUpperCase())}${w.files?.length ? ` · ${w.files[0].split('/').pop()}` : ''}`,
          author: w.role || 'specialist',
          role: w.role || 'explore',
          workerId: w.workerId,
          modelLabel: w.modelLabel || 'Auto',
          status: isLive ? 'streaming' : (hasConflict || w.status === 'failed' ? 'tension' : 'converged'),
          content: String(w.summary || w.streamTail || w.prompt || '').trim(),
          round: 1,
          marginNotes: marginNotes.filter(n => n.sectionId === sid),
        }));
      }
    }

    const decisions = [];
    if (task.pendingApproval) {
      const appr = task.pendingApproval;
      decisions.push({
        id: `appr-${appr.id || 'pending'}`,
        kind: 'approval',
        title: `Approve ${appr.tool || 'tool action'}`,
        detail: (['folder_grant', 'command_grant'].includes(appr.kind) && appr.reason) || appr.display || appr.target || appr.reason || 'Awaiting human confirmation before proceeding.',
        options: [
          { id: 'once', label: ['folder_grant', 'command_grant', 'helper_access', 'project_connection'].includes(appr.kind) ? 'Allow for this chat' : 'Allow once', action: 'approval', value: 'once', primary: true },
          { id: 'deny', label: 'Deny', action: 'approval', value: 'deny', danger: true },
        ],
        resolved: false,
      });
    }
    for (const fork of emittedForks.values()) {
      const existingRes = resolvedDecisionMap.get(fork.id);
      decisions.push({
        id: fork.id,
        kind: fork.kind || 'tension',
        title: fork.title,
        detail: fork.detail || '',
        options: Array.isArray(fork.options) ? fork.options : [],
        resolved: Boolean(existingRes),
        resolvedChoice: existingRes?.choice || null,
      });
    }
    for (const fc of fileConflicts) {
      const dId = `conflict-${fc.file}`;
      const existingRes = resolvedDecisionMap.get(dId);
      const ownerA = fc.owners[0];
      const ownerB = fc.owners[1];
      decisions.push({
        id: dId,
        kind: 'tension',
        title: `File overlap on ${fc.file.split('/').pop()}`,
        detail: `${ownerA?.role || 'Agent A'} and ${ownerB?.role || 'Agent B'} both touched ${fc.file}. Pick who owns the merge.`,
        options: [
          { id: ownerA?.workerId || 'a', label: `Favor ${ownerA?.role || 'Agent A'}`, action: 'decide', targetWorkerId: ownerB?.workerId || 'orchestrator', choice: `Defer edits on ${fc.file} to ${ownerA?.role || 'Agent A'}`, primary: true },
          { id: ownerB?.workerId || 'b', label: `Favor ${ownerB?.role || 'Agent B'}`, action: 'decide', targetWorkerId: ownerA?.workerId || 'orchestrator', choice: `Defer edits on ${fc.file} to ${ownerB?.role || 'Agent B'}` },
        ],
        resolved: Boolean(existingRes),
        resolvedChoice: existingRes?.choice || null,
      });
    }
    if (arena?.contenders?.length >= 2 && arena.status === 'completed' && !arena.crownedWinnerId) {
      decisions.push({
        id: `arena-${arena.raceId || 'latest'}`,
        kind: 'taste',
        title: 'Crown preferred model draft',
        detail: `${arena.contenders.length} contenders finished — pick your preferred direction to train local routing.`,
        options: arena.contenders.slice(0, 3).map((c, idx) => ({
          id: c.providerId,
          label: `Choose ${c.slot} · ${String(c.label || c.providerId).slice(0, 18)}`,
          action: 'crown',
          providerId: c.providerId,
          raceId: arena.raceId || '',
          primary: idx === 0,
        })),
        resolved: false,
      });
    }
    if (worktreeRace?.candidates?.length >= 2 && !worktreeRace.appliedCandidateId) {
      const readyCands = worktreeRace.candidates.filter(c => c.status === 'ready');
      if (readyCands.length) {
        decisions.push({
          id: `diff-${worktreeRace.worktreeId}`,
          kind: 'taste',
          title: `Review patches for ${worktreeRace.repository}`,
          detail: `${readyCands.length} patches available. Review the diff before applying one.`,
          options: readyCands.slice(0, 4).map(c => ({
            id: c.id,
            label: `Review ${c.slot} (+${c.additions}/−${c.deletions})${c.syntax?.issue ? ' · Syntax error' : ''}`,
            action: 'review-patch',
            worktreeId: worktreeRace.worktreeId,
            candidateId: c.id,
            primary: false,
          })),
          resolved: false,
        });
      }
    }

    const convergedCount = livingArtifact.filter(s => s.status === 'converged').length;
    const stopSignalCount = emittedSignals.filter(s => s.kind === 'stop').length;
    const tensionCount = livingArtifact.filter(s => s.status === 'tension').length + decisions.filter(d => !d.resolved && d.kind === 'tension').length;
    const streamingCount = livingArtifact.filter(s => s.status === 'streaming').length;
    const pendingDecisions = decisions.filter(d => !d.resolved).length;
    const convergencePct = livingArtifact.length
      ? Math.round((convergedCount / livingArtifact.length) * 100)
      : (mode === 'standby' ? 0 : 100);
    const quorumReached = livingArtifact.length > 0 && convergencePct >= 67 && pendingDecisions === 0 && stopSignalCount === 0;

    return {
      taskId: task.id,
      title: task.title,
      status: task.status,
      mode,
      conclaveSession,
      chamber: {
        autonomy,
        livingArtifact,
        signals: emittedSignals.slice(-24),
        marginNotes: marginNotes.slice(-40),
        decisions,
        epistemic: {
          convergedCount,
          tensionCount,
          stopSignalCount,
          streamingCount,
          pendingDecisions,
          convergencePct,
          quorumReached,
        },
      },
      orchestrator: {
        providerId: task.providerId,
        modelLabel: providerLabel(task.providerId) || 'Orchestrator',
        status: task.status,
        calls: task.calls || 0,
        maxCalls: task.policy?.maxCalls || 5000,
        recoveries: task.recoveries || 0
      },
      workers,
      crew: crewSummary,
      arena,
      worktreeRace,
      failovers: failovers.slice(-8),
      fileConflicts,
      pendingApproval: task.pendingApproval || null,
      convergence: summarizeConclaveConvergence(workers),
      quotas: this.getConclaveQuotasSync(),
      stats: {
        totalWorkers: mode === 'arena'
          ? (arenaContenders.length + (arena?.judge ? 1 : 0))
          : mode === 'diff_race'
            ? (worktreeRace?.candidates?.length || 0)
            : workers.length,
        activeWorkers: activeCount,
        completedWorkers: completedCount,
        failedWorkers: failedCount,
        totalCalls: task.calls || 0,
        totalTokens,
        totalCostUsd: Number(totalCostUsd.toFixed(5))
      }
    };
  }
  getConclaveQuotaPolicy() {
    const raw = this.store?.getLocalState?.('conclaveQuotaPolicy', DEFAULT_CONCLAVE_QUOTA_POLICY);
    return normalizeConclaveQuotaPolicy(raw || DEFAULT_CONCLAVE_QUOTA_POLICY);
  }
  updateConclaveQuotaPolicy(patch = {}) {
    const current = this.getConclaveQuotaPolicy();
    const merged = normalizeConclaveQuotaPolicy({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
      harnessFloors: {
        ...(current.harnessFloors || {}),
        ...(patch?.harnessFloors && typeof patch.harnessFloors === 'object' ? patch.harnessFloors : {}),
      },
    });
    this.store?.setLocalState?.('conclaveQuotaPolicy', merged);
    return merged;
  }
  recordConclavePlanUsage(usage = {}) {
    if (!usage || typeof usage !== 'object') return;
    this._conclavePlanUsage = { ...(this._conclavePlanUsage || {}), ...usage };
    this._conclavePlanUsageAt = Date.now();
  }
  recordHarnessCooldown(providerOrId, errorOrMessage) {
    const cooldown = parseRateLimitCooldown(errorOrMessage);
    if (!cooldown) return null;
    const provider = typeof providerOrId === 'string'
      ? (this.providers?.get?.(providerOrId) || { id: providerOrId })
      : providerOrId;
    const hid = harnessIdForProvider(provider);
    if (!hid) return null;
    if (!this._harnessCooldowns) this._harnessCooldowns = new Map();
    this._harnessCooldowns.set(hid, cooldown);
    return { harnessId: hid, ...cooldown };
  }
  getConclaveQuotasSync() {
    const policy = this.getConclaveQuotaPolicy();
    const providers = typeof this._privacyFilteredProviders === 'function'
      ? [...this._privacyFilteredProviders().values()]
      : [...(this.providers?.values?.() || [])];
    // Expire cached native plan usage after 15 minutes or privacy tightening
    const ttlFresh = Boolean(this._conclavePlanUsageAt && (Date.now() - this._conclavePlanUsageAt) < 900_000);
    const usageByKind = ttlFresh ? (this._conclavePlanUsage || {}) : {};
    return {
      ...buildConclaveQuotaSnapshot({
        providers,
        usageByKind,
        cooldowns: this._harnessCooldowns || new Map(),
        policy,
        refreshedAt: ttlFresh ? this._conclavePlanUsageAt : null,
      }),
      playbooks: CONCLAVE_PLAYBOOKS,
    };
  }
  async getConclaveQuotas({ refresh = false } = {}) {
    if (refresh && typeof this.nativeSessions?.planUsage === 'function') {
      const usage = await this.nativeSessions.planUsage().catch(() => ({}));
      this.recordConclavePlanUsage(usage);
    }
    return this.getConclaveQuotasSync();
  }
  getConclaveOrchestratorContext() {
    const snapshot = this.getConclaveQuotasSync();
    const manifest = buildConclaveHarnessManifest(snapshot);
    if (!manifest) return { enabled: false, doctrine: '', manifest: '', snapshot };
    return {
      enabled: true,
      doctrine: buildConclaveOrchestratorDoctrine(),
      manifest,
      snapshot,
    };
  }
}
